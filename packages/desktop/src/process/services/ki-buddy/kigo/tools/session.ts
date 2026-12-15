import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AgentsAuthService } from '@process/ki-buddy/AgentsAuthService';
import { ToolFailure } from './policy';

export type Desktop = Pick<AgentsAuthService, 'getCurrentCoreUserId' | 'getSessionEpoch' | 'kigo'>;
const TOKEN = 'x-aionui-runtime-token';
const USER = 'x-aionui-user-id';
const CONVERSATION = 'x-aionui-conversation-id';
const ID = /^[A-Za-z0-9_-]{1,256}$/;

/** Never send a desktop cookie or JWT. Core must authenticate the helper token itself. */
export function conversation(req: IncomingMessage, user: string | null, coreBase: string) {
  const id = req.headers[CONVERSATION];
  const token = req.headers[TOKEN];
  if (
    !user ||
    !ID.test(user) ||
    req.headers[USER] !== user ||
    typeof id !== 'string' ||
    !ID.test(id) ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(token) ||
    !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(coreBase)
  )
    throw new ToolFailure('invalid_session');
  const headers = { [TOKEN]: token, [USER]: user, [CONVERSATION]: id };
  return {
    digest: createHash('sha256').update(token).digest('hex'),
    async verify(signal: AbortSignal, discovery: boolean) {
      const response = await fetch(coreBase + '/api/conversations/' + encodeURIComponent(id), {
        headers,
        signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new ToolFailure(response.status >= 500 ? 'unavailable' : 'invalid_session');
      }
      const { success, data } = await response.json();
      if (success !== true || data?.id !== id) throw new ToolFailure('invalid_session');
      // The MCP handshake can precede task registration. Calls require a running task.
      const runtime = data.runtime;
      if (!discovery && (runtime?.has_task !== true || runtime.state !== 'running'))
        throw new ToolFailure('invalid_session');
      const turn: unknown = runtime?.turn_id;
      if (turn != null && (typeof turn !== 'string' || !turn)) throw new ToolFailure('invalid_session');
      return turn ?? null;
    },
  };
}

/** Connection tests have no runtime credentials. Partial headers are never a probe. */
export function isProbe(req: IncomingMessage) {
  return [TOKEN, USER, CONVERSATION].every((key) => req.headers[key] === undefined);
}
