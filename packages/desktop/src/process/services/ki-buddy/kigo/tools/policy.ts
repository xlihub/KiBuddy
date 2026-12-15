import { z } from 'zod';
import { validPath } from '../deployment';

export type Failure =
  | 'invalid_request'
  | 'invalid_session'
  | 'unlinked'
  | 'expired'
  | 'unavailable'
  | 'denied'
  | 'tool_error'
  | 'cancelled';

/** Only these stable protocol codes may cross the loopback boundary. */
export class ToolFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
    this.name = 'ToolFailure';
  }
}

const name = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/);
const secret =
  /token|password|secret|authorization|credential|cookie|apikey|sessionid|bearer|^auth(?:entication)?$|^jwt$|^proto$|^constructor$|^prototype$/i;
const reserved =
  /^(?:url|uri|host|origin|endpoint|destination|target|path|method|operation|action|command|headers?|body|auth|identity|profile|account|email|principal|user|userid|uid|username|owner|ownerid|employeeid|conversationid|role|session|tenant|tenantid|impersonate|asuser)$/;
const normalize = (key: string) => key.toLowerCase().replace(/[-_.]/g, '');
const parameter = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
  .refine((key) => !secret.test(normalize(key)) && !reserved.test(normalize(key)));
const path = z.string().refine(validPath);
const parameters = z
  .array(parameter)
  .max(64)
  .refine((values) => new Set(values).size === values.length);
const read = z.object({ name, parameters, fields: z.array(name).nonempty().optional() });
const api = read.extend({ path }).strict();
const tool = read
  .extend({
    readOnly: z.literal(true),
    description: z.string().max(1024).optional(),
    parameterTypes: z.record(parameter, z.enum(['string', 'integer', 'number', 'boolean'])).optional(),
  })
  .strict()
  .refine((t) => Object.keys(t.parameterTypes ?? {}).every((key) => t.parameters.includes(key)));
const unique = (items: { name: string }[]) => new Set(items.map((item) => item.name)).size === items.length;
const mcp = z.object({ name, path, tools: z.array(tool).refine(unique) }).strict();
const policy = z
  .object({
    api: z.array(api).refine(unique).default([]),
    mcp: z.array(mcp).refine(unique).default([]),
  })
  .strict();
export type McpRoute = z.infer<typeof mcp>;
export type ApprovedTool = z.infer<typeof tool>;
export type ToolPolicy = z.infer<typeof policy>;

/** Invalid tool policy disables forwarding without interfering with sign-in. */
export function parsePolicy(value: unknown): ToolPolicy {
  const parsed = policy.safeParse(value);
  return parsed.success ? parsed.data : { api: [], mcp: [] };
}

const args = z.record(
  parameter,
  z.union([
    z
      .string()
      .max(4096)
      .refine((s) => Array.from(s).every((ch) => ch >= ' ' && ch !== '\u007f')),
    z.number().finite(),
    z.boolean(),
  ])
);
const request = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('api'), name, args }).strict(),
  z.object({ kind: z.literal('list'), server: name }).strict(),
  z.object({ kind: z.literal('call'), server: name, name, args }).strict(),
]);
export type ToolRequest = z.infer<typeof request>;

/** A tool process can identify an operation and submit scalar business values only. */
export function parseRequest(value: unknown): ToolRequest {
  const parsed = request.safeParse(value);
  if (!parsed.success) throw new ToolFailure('invalid_request');
  return parsed.data;
}

/** Require every key in the local administrator's allowlist, including optional parameters. */
export function approveArgs(allowed: string[], values: z.infer<typeof args>) {
  if (Object.keys(values).some((key) => !allowed.includes(key))) throw new ToolFailure('invalid_request');
}

/** Remove credential-shaped fields at every depth and optionally project top-level response fields. */
export function project(value: unknown, fields?: string[]): unknown {
  if (Array.isArray(value)) return value.map((entry) => project(entry, fields));
  if (!value || typeof value !== 'object') {
    if (fields) throw new ToolFailure('unavailable');
    return value;
  }
  const entries = Object.entries(value).filter(
    ([key]) => !secret.test(normalize(key)) && (!fields || fields.includes(key))
  );
  if (fields && !entries.length) throw new ToolFailure('unavailable');
  return Object.fromEntries(entries.map(([key, entry]) => [key, project(entry)]));
}

/** An empty collection is a successful query and must not be confused with an access error. */
export function empty(value: unknown): boolean {
  if (value == null || value === '') return true;
  if (Array.isArray(value)) return !value.length;
  if (typeof value !== 'object') return false;
  return Object.keys(value).length === 0 || ('items' in value && Array.isArray(value.items) && !value.items.length);
}
