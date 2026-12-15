import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { KigoGrant } from '../KigoAccountService';
import { conversation, isProbe, type Desktop } from './session';
import {
  approveArgs,
  empty,
  parsePolicy,
  parseRequest,
  project,
  ToolFailure,
  type ToolPolicy,
  type ToolRequest,
} from './policy';
import { catalog, remoteMcp } from './mcp';

const MAX_BODY = 32_768;
const MAX_REPLY = 4 * 1024 * 1024;
const ROUTE = '/v1/tools';

async function readRequest(req: IncomingMessage): Promise<ToolRequest> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ToolFailure('invalid_request');
    parts.push(chunk);
  }
  try {
    return parseRequest(JSON.parse(Buffer.concat(parts).toString('utf8')));
  } catch {
    throw new ToolFailure('invalid_request');
  }
}

function authenticate(req: IncomingMessage, token: string) {
  const provided = req.headers['x-kibuddy-bridge'];
  if (
    req.method !== 'POST' ||
    req.url !== ROUTE ||
    req.headers['content-type'] !== 'application/json' ||
    req.headers.origin ||
    req.headers.cookie ||
    req.headers.authorization ||
    typeof provided !== 'string' ||
    !/^[a-f0-9]{64}$/.test(provided) ||
    !timingSafeEqual(Buffer.from(token), Buffer.from(provided))
  )
    throw new ToolFailure('invalid_session');
}

function approvedServer(policy: ToolPolicy, name: string) {
  const server = policy.mcp.find((item) => item.name === name);
  if (!server) throw new ToolFailure('denied');
  return server;
}

async function invoke(
  policy: ToolPolicy,
  operation: ToolRequest,
  grant: KigoGrant,
  signal: AbortSignal,
  verifyTurn: () => Promise<void>
) {
  if (operation.kind !== 'api') {
    return remoteMcp(approvedServer(policy, operation.server), operation, grant, signal, verifyTurn);
  }
  const api = policy.api.find((item) => item.name === operation.name);
  if (!api) throw new ToolFailure('denied');
  approveArgs(api.parameters, operation.args);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(operation.args)) query.set(key, String(value));
  const path = query.size ? api.path + '?' + query : api.path;
  const response = await grant.request(path, { method: 'GET' });
  const data = response.status === 204 ? null : project(await response.json(), api.fields);
  return { empty: empty(data), data };
}

function limited(response: Response): Response {
  if (!response.body) return response;
  let size = 0;
  const stream = response.body.pipeThrough(
    new TransformStream({
      transform(chunk: Uint8Array, controller) {
        size += chunk.byteLength;
        if (size > MAX_REPLY) throw new ToolFailure('unavailable');
        controller.enqueue(chunk);
      },
    })
  );
  return new Response(stream, { headers: response.headers, status: response.status });
}

function failure(error: unknown) {
  return error instanceof ToolFailure ? error.code : 'unavailable';
}

function send(res: ServerResponse, body: string) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(body);
}

/** Starts an independent, loopback-only interface for manually installed tool clients. */
export async function startKigoTools(desktop: Desktop, getCoreBase: () => string, env = process.env) {
  if (!desktop.kigo) throw new ToolFailure('unavailable');
  const account = desktop.kigo;
  const policy = parsePolicy(account.tools);
  if (!policy.api.length && !policy.mcp.some(({ tools }) => tools.length > 0)) return null;

  const token = randomBytes(32).toString('hex');
  const stopping = new AbortController();
  // Core can reuse helper tokens across sign-ins. Once verified, never rebind a token to another grant.
  const owners = new Map<string, KigoGrant['id']>();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    authenticate(req, token);
    const user = desktop.getCurrentCoreUserId();
    const epoch = desktop.getSessionEpoch();
    const grant = account.currentGrant();
    const coreBase = getCoreBase();
    const operation = await readRequest(req);
    const discovery = operation.kind === 'list';
    const session = discovery && isProbe(req) ? null : conversation(req, user, coreBase);
    if (discovery && (!session || typeof grant === 'string')) {
      const tools = catalog(approvedServer(policy, operation.server));
      send(res, JSON.stringify({ ok: true, tools }));
      return;
    }
    if (!session) throw new ToolFailure('invalid_session');
    if (typeof grant === 'string') throw new ToolFailure(grant);
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    if (res.destroyed) return;
    const signal = AbortSignal.any([grant.signal, disconnected.signal, stopping.signal, AbortSignal.timeout(30_000)]);
    const current = () => {
      if (
        desktop.getSessionEpoch() !== epoch ||
        desktop.getCurrentCoreUserId() !== user ||
        getCoreBase() !== coreBase ||
        !grant.isCurrent() ||
        signal.aborted
      )
        throw new ToolFailure('cancelled');
    };
    const request: KigoGrant['request'] = async (path, init) => {
      current();
      const response = await grant.request(path, {
        ...init,
        signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      current();
      if (!response.ok && !(init.method === 'DELETE' && response.status === 405)) {
        await response.body?.cancel();
        throw new ToolFailure([401, 403].includes(response.status) ? 'denied' : 'unavailable');
      }
      return limited(response);
    };
    // Also revoke a stalled request when the administrator replaces the deployment.
    const watch = setInterval(() => grant.isCurrent(), 1000);
    try {
      current();
      const turn = await session.verify(signal, discovery);
      current();
      const previous = owners.get(session.digest);
      if (previous && previous !== grant.id) throw new ToolFailure('invalid_session');
      owners.set(session.digest, grant.id);
      const verifyTurn = async () => {
        current();
        const checked = await session.verify(signal, discovery);
        current();
        if (!discovery && checked !== turn) throw new ToolFailure('invalid_session');
      };
      const result = await invoke(policy, operation, { ...grant, request }, signal, verifyTurn);
      await verifyTurn();
      current();
      const json = grant.redact(JSON.stringify({ ok: true, ...result }));
      if (Buffer.byteLength(json) > MAX_REPLY) throw new ToolFailure('unavailable');
      send(res, json);
    } catch (error) {
      if (grant.signal.aborted) {
        const access = account.currentGrant();
        throw new ToolFailure(access === 'expired' || access === 'unavailable' ? access : 'cancelled');
      }
      throw error;
    } finally {
      clearInterval(watch);
    }
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch((error) => send(res, JSON.stringify({ ok: false, error: failure(error) })));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new ToolFailure('unavailable');
  }
  const url = 'http://127.0.0.1:' + address.port + ROUTE;
  env.KIBUDDY_TOOLS_URL = url;
  env.KIBUDDY_TOOLS_TOKEN = token;
  return () => {
    stopping.abort();
    owners.clear();
    if (env.KIBUDDY_TOOLS_URL === url) delete env.KIBUDDY_TOOLS_URL;
    if (env.KIBUDDY_TOOLS_TOKEN === token) delete env.KIBUDDY_TOOLS_TOKEN;
    server.close();
    server.closeAllConnections();
  };
}
