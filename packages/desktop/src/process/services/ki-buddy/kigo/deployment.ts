import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

const DIRECTORY = '/Library/Application Support/KiBuddy';
const CONFIG = DIRECTORY + '/kigo.json';

export type KigoDeployment = {
  origin: string;
  auth: { send: string; verify: string; me: string; logout: string };
  tools: unknown;
  fingerprint: string;
};

/** Accept canonical HTTPS origins only. Never resolve credentials relative to another URL. */
export function validOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value;
}

/** Fixed paths contain no traversal, host override or encoded separators. */
export function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    /^\/(?:[\w.~-]+\/)*[\w.~-]+\/?$/.test(path) &&
    !path.split('/').some((part) => part === '.' || part === '..')
  );
}

/** Validates the non-secret settings installed by an administrator. */
export function parseDeployment(source: string): KigoDeployment | null {
  try {
    const data = JSON.parse(source) as KigoDeployment;
    const { send, verify, me, logout } = data.auth;
    const paths = [send, verify, me, logout];
    if (!validOrigin(data.origin) || !paths.every(validPath) || new Set(paths).size !== 4) return null;
    const fingerprint = createHash('sha256').update(source).digest('hex');
    return { origin: data.origin, auth: { send, verify, me, logout }, tools: data.tools, fingerprint };
  } catch {
    return null;
  }
}

/** Ignores absent, user-editable and symlinked deployments, including their parent directories. */
export function readDeployment(): KigoDeployment | null {
  if (process.platform !== 'darwin') return null;
  try {
    for (const path of ['/Library', '/Library/Application Support', DIRECTORY, CONFIG]) {
      const stat = lstatSync(path);
      if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) return null;
      if (path === CONFIG ? !stat.isFile() || stat.size > 262144 : !stat.isDirectory()) return null;
    }
    return parseDeployment(readFileSync(CONFIG, 'utf8'));
  } catch {
    return null;
  }
}

/** Limit bearer forwarding to configured tool routes, independently of argument validation. */
export function allowedToolRequest(deployment: KigoDeployment, target: string, method: string): boolean {
  const path = target.split('?')[0];
  if (!validPath(path) || target.includes('#') || Object.values(deployment.auth).includes(path)) return false;
  const tools = deployment.tools as { api?: unknown; mcp?: unknown } | null;
  const routes = method === 'GET' ? tools?.api : tools?.mcp;
  if (method !== 'GET' && (target !== path || (method !== 'POST' && method !== 'DELETE'))) return false;
  return (
    Array.isArray(routes) &&
    routes.some(
      (entry: unknown) => typeof entry === 'object' && entry !== null && 'path' in entry && entry.path === path
    )
  );
}
