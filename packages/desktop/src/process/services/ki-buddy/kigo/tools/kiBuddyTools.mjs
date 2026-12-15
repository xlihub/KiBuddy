#!/usr/bin/env node
// Standalone client for manual installation. No credentials or deployment policy belong here.
import { createInterface } from 'node:readline';

const [mode, operation, ...options] = process.argv.slice(2);
const hints = {
  unlinked: 'Verify KiGO in Settings > Account. Never ask for verification codes in chat.',
  expired: 'KiGO sign-in expired. Verify again in Settings > Account. Never request codes in chat.',
  invalid_session: 'No verified active conversation. Start a new conversation in KiBuddy.',
  invalid_request: 'Use only the configured query parameters.',
  tool_error: 'The remote tool reported a failure.',
  denied: 'This operation is not authorized.',
  cancelled: 'The operation was cancelled.',
  unavailable: 'The service is unavailable. Check Settings > Account.',
};
function failure(error) {
  return { ok: false, error, message: hints[error] };
}

async function request(body, signal) {
  const { KIBUDDY_TOOLS_URL: url, KIBUDDY_TOOLS_TOKEN: token } = process.env;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1\/tools$/.test(url) || !/^[0-9a-f]{64}$/.test(token))
    return failure('invalid_session');
  const headers = { 'content-type': 'application/json', 'x-kibuddy-bridge': token };
  for (const key of ['RUNTIME_TOKEN', 'USER_ID', 'CONVERSATION_ID']) {
    const value = process.env['AIONUI_' + key];
    if (value) headers['x-aionui-' + key.toLowerCase().replaceAll('_', '-')] = value;
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
    });
    const result = await response.json();
    if (response.ok && result.ok === true) return result;
    return failure(Object.hasOwn(hints, result.error) ? result.error : 'unavailable');
  } catch {
    return failure(signal.aborted ? 'cancelled' : 'unavailable');
  }
}

const selected = (name) => !options.length || options.includes(name);
const write = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const pending = new Map();

async function handle({ id, method, params }, signal) {
  const result = (value) => write({ jsonrpc: '2.0', id, result: value });
  const error = (code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') {
    const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
    const version = params?.protocolVersion;
    return result({
      protocolVersion: versions.includes(version) ? version : '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'kibuddy-tools', version: '1' },
    });
  }
  if (method === 'ping') return result({});
  if (method === 'tools/list') {
    const response = await request({ kind: 'list', server: operation }, signal);
    if (!response.ok) return error(-32000, response.message);
    return result({ tools: response.tools.filter((tool) => selected(tool.name)) });
  }
  if (method !== 'tools/call') return error(-32601, 'Method not found');
  const response = selected(params?.name)
    ? await request({ kind: 'call', server: operation, name: params?.name, args: params?.arguments ?? {} }, signal)
    : failure('denied');
  return result({ content: [{ type: 'text', text: JSON.stringify(response) }], isError: !response.ok });
}

if (mode === 'api' && operation && options.length <= 1) {
  try {
    const args = JSON.parse(options[0] ?? '{}');
    const response = await request({ kind: 'api', name: operation, args }, new AbortController().signal);
    write(response);
    if (!response.ok) process.exitCode = 1;
  } catch {
    write(failure('invalid_request'));
    process.exitCode = 1;
  }
} else if (mode === 'mcp' && operation) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const parent = process.ppid;
  const watch = setInterval(() => {
    if (process.ppid !== parent || process.ppid <= 1) {
      input.close();
      process.stdin.destroy();
    }
  }, 1000);
  watch.unref();
  input.on('close', () => {
    clearInterval(watch);
    for (const controller of pending.values()) controller.abort();
  });
  input.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (message?.method === 'notifications/cancelled') pending.get(message.params?.requestId)?.abort();
    if (message?.id == null || pending.has(message.id)) return;
    const controller = new AbortController();
    pending.set(message.id, controller);
    void handle(message, controller.signal)
      .catch(() => write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } }))
      .finally(() => pending.delete(message.id));
  });
} else {
  write(failure('invalid_request'));
  process.exitCode = 1;
}
