import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { KigoGrant } from '../KigoAccountService';
import { approveArgs, empty, project, ToolFailure, type ApprovedTool, type McpRoute, type ToolRequest } from './policy';

function description(rule: ApprovedTool, remote?: Tool) {
  const schema = remote?.inputSchema;
  const properties = Object.fromEntries(
    rule.parameters.flatMap((key) => {
      if (!schema) return [[key, { type: rule.parameterTypes?.[key] ?? 'string' }]];
      if (!schema.properties || !Object.hasOwn(schema.properties, key)) return [];
      return [[key, project(schema.properties[key])]];
    })
  );
  return {
    name: rule.name,
    description: rule.description ?? remote?.description ?? rule.name,
    inputSchema: { type: 'object' as const, properties, required: schema?.required ?? [], additionalProperties: false },
    annotations: { readOnlyHint: true },
  };
}

/** Static connection tests never query employee data or imply authorization. */
export function catalog(route: McpRoute) {
  return route.tools.map((rule) => description(rule));
}

async function discover(client: Client, route: McpRoute, signal: AbortSignal) {
  const tools: ReturnType<typeof description>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    // Each page supplies the cursor required for the next one.
    // oxlint-disable-next-line no-await-in-loop
    const response = await client.listTools(cursor ? { cursor } : undefined, { signal });
    for (const tool of response.tools) {
      const rule = route.tools.find((entry) => entry.name === tool.name);
      if (
        !rule ||
        tool.annotations?.readOnlyHint === false ||
        tool.annotations?.destructiveHint ||
        tool.inputSchema.required?.some((key) => !rule.parameters.includes(key))
      )
        continue;
      if (tools.some((entry) => entry.name === tool.name)) throw new ToolFailure('unavailable');
      tools.push(description(rule, tool));
    }
    cursor = response.nextCursor;
    if (!cursor) return tools;
  }
  throw new ToolFailure('unavailable');
}

function readText(text: string, fields?: string[]) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    if (fields) throw new ToolFailure('unavailable');
    return text;
  }
  return project(json, fields);
}

/** Perform fresh discovery and at most one call using a single, non-reusable remote session. */
export async function remoteMcp(
  route: McpRoute,
  operation: Exclude<ToolRequest, { kind: 'api' }>,
  grant: KigoGrant,
  signal: AbortSignal,
  verifyTurn: () => Promise<void>
) {
  const approved = operation.kind === 'call' ? route.tools.find((entry) => entry.name === operation.name) : undefined;
  if (operation.kind === 'call') {
    if (!approved) throw new ToolFailure('denied');
    approveArgs(approved.parameters, operation.args);
  }
  const transport = new StreamableHTTPClientTransport(new URL(route.path, grant.origin), {
    fetch: async (_url, init) => {
      // No server-initiated stream or arbitrary SDK requests. Only this fixed route may receive a bearer.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method === 'POST' && typeof init.body === 'string') {
        const { method } = JSON.parse(init.body);
        if (!['initialize', 'notifications/initialized', 'tools/list', 'tools/call'].includes(method))
          throw new ToolFailure('denied');
      } else if (init?.method !== 'DELETE') throw new ToolFailure('denied');
      return grant.request(route.path, init);
    },
  });
  const client = new Client({ name: 'ki-buddy', version: '1' });
  try {
    await client.connect(transport, { signal });
    const tools = await discover(client, route, signal);
    if (operation.kind === 'list') return { tools };
    const tool = tools.find((entry) => entry.name === operation.name);
    if (!tool) throw new ToolFailure('denied');
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
    if (!validate(operation.args).valid) throw new ToolFailure('invalid_request');
    await verifyTurn();
    const result = CallToolResultSchema.parse(
      await client.callTool({ name: tool.name, arguments: operation.args }, undefined, { signal })
    );
    if (result.isError) {
      const code = result.structuredContent?.code;
      if (code === 401 || code === 403 || code === '401' || code === '403') {
        await grant.revalidate();
        throw new ToolFailure('denied');
      }
      if (code === 'access_denied' || code === 'forbidden') throw new ToolFailure('denied');
      throw new ToolFailure('tool_error');
    }
    const fields = approved?.fields;
    if (result.structuredContent) {
      const data = project(result.structuredContent, fields);
      return { data, empty: empty(data) };
    }
    const text = result.content.flatMap((part) => (part.type === 'text' ? [readText(part.text, fields)] : []));
    if (!text.length && result.content.length) throw new ToolFailure('unavailable');
    const data = text.length === 1 ? text[0] : text;
    return { data, empty: empty(data) };
  } finally {
    try {
      if (!signal.aborted) await transport.terminateSession();
    } catch {
      // The query must never be replayed to clean up a session.
      console.warn('[Ki-Buddy] MCP session cleanup failed');
    }
    await client.close();
  }
}
