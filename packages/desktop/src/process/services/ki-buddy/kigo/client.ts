import { allowedToolRequest, type KigoDeployment } from './deployment';
import type { KigoCredential } from './KigoStore';

type Envelope = Record<string, unknown>;
const TOOL_HEADERS = new Set(['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']);

async function authRequest(
  origin: string,
  path: string,
  method: 'GET' | 'POST',
  options: {
    token?: string;
    body?: Record<string, string>;
    signal?: AbortSignal;
  }
) {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'POST' && options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
  });
  const body: Envelope = response.ok ? await response.json() : {};
  return { response, body };
}

/** Requests a login code. Reuse may mean no new email was sent. */
export async function sendCode(deployment: KigoDeployment, email: string, signal: AbortSignal) {
  const { response, body } = await authRequest(deployment.origin, deployment.auth.send, 'POST', {
    body: { email, purpose: 'login' },
    signal,
  });
  if (response.ok && body.email === email) {
    if (body.sent === true) return 'sent';
    if (body.reused === true) return 'reused';
  }
  return response.status >= 400 && response.status < 500 ? 'rejected' : 'unavailable';
}

/** Accepts only the identity verified by this email challenge. */
export async function verify(
  deployment: KigoDeployment,
  scope: string,
  email: string,
  code: string,
  signal: AbortSignal
): Promise<KigoCredential | 'invalidCode' | 'rejected' | 'unavailable'> {
  const { response, body } = await authRequest(deployment.origin, deployment.auth.verify, 'POST', {
    body: { email, code },
    signal,
  });
  if ([400, 401, 422].includes(response.status)) return 'invalidCode';
  if (response.status >= 400 && response.status < 500) return 'rejected';
  if (
    !response.ok ||
    body.authenticated !== true ||
    body.email !== email ||
    typeof body.userid !== 'string' ||
    !body.userid.trim() ||
    typeof body.token !== 'string' ||
    !body.token.trim() ||
    body.token === email
  )
    return 'unavailable';
  return {
    scope,
    origin: deployment.origin,
    logout: deployment.auth.logout,
    email,
    userId: body.userid,
    token: body.token,
  };
}

/** Only definitive identity or session loss clears an existing link. */
export async function validate(deployment: KigoDeployment, record: KigoCredential, signal: AbortSignal) {
  try {
    const { response, body } = await authRequest(deployment.origin, deployment.auth.me, 'GET', {
      token: record.token,
      signal,
    });
    if (response.status === 401 || response.status === 403 || body.authenticated === false) return 'expired';
    if (
      !response.ok ||
      body.authenticated !== true ||
      typeof body.email !== 'string' ||
      typeof body.userid !== 'string'
    )
      return 'paused';
    return body.email === record.email && body.userid === record.userId ? 'linked' : 'expired';
  } catch {
    return 'paused';
  }
}

/** Uses the original credential's endpoint even after a deployment change. */
export async function logout(record: KigoCredential): Promise<boolean> {
  try {
    const { response, body } = await authRequest(record.origin, record.logout, 'POST', { token: record.token });
    return response.status === 401 || (response.ok && body.ok === true);
  } catch {
    return false;
  }
}

/** Adds credentials only after matching the approved method and target. */
export async function requestTool(
  deployment: KigoDeployment,
  record: KigoCredential,
  path: string,
  init: RequestInit,
  signal: AbortSignal
): Promise<Response> {
  const method = init.method ?? 'GET';
  const headers = new Headers(init.headers);
  if (
    !allowedToolRequest(deployment, path, method) ||
    (method === 'DELETE' && !headers.get('mcp-session-id')) ||
    (init.body != null && (method !== 'POST' || typeof init.body !== 'string'))
  )
    throw new Error('Invalid tool request');
  for (const name of headers.keys()) {
    if (!TOOL_HEADERS.has(name)) throw new Error('Invalid tool header');
  }
  headers.set('Authorization', 'Bearer ' + record.token);
  return fetch(record.origin + path, {
    headers,
    method,
    body: init.body,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
}
