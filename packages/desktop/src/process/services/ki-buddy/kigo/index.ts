import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { KI_BUDDY_AUTH_CHANNELS } from '@/common/platform/kiBuddyAuth';
import type { KigoAccountState, KigoAction, KigoWarning } from '@/common/types/platform/kiBuddyAuth';
import { KigoAccountService } from './account';
import { readDeployment } from './deployment';
import { KigoStore } from './store';

function trustedRenderer(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || !URL.canParse(frame.url)) return false;
  const url = new URL(frame.url);
  url.hash = '';
  url.search = '';
  const dev = !app.isPackaged && process.env['ELECTRON_RENDERER_URL'];
  if (dev && URL.canParse(dev) && new URL(dev).origin === url.origin && /^https?:$/.test(url.protocol)) return true;
  return url.href === pathToFileURL(join(app.getAppPath(), 'out/renderer/index.html')).href;
}

function parseAction(value: unknown): KigoAction | null {
  if (!value || typeof value !== 'object') return null;
  const { action, revision, email, code } = value as Record<string, unknown>;
  if (action === 'status') return { action };
  if (typeof revision !== 'string') return null;
  if (action === 'unlink' || action === 'retry') return { action, revision };
  if (typeof email !== 'string' || email.length > 255 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  if (action === 'send') return { action, revision, email: email.toLowerCase() };
  if (action === 'verify' && typeof code === 'string' && /^\d{6}$/.test(code)) {
    return { action, revision, email: email.toLowerCase(), code };
  }
  return null;
}

function notify(channel: string, warning?: KigoWarning) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, warning);
  }
}

/** Installs KiGO only alongside Ki-Buddy's Agents authentication bridge. */
export function registerKigoAccount(namespace?: string): KigoAccountService {
  const service = new KigoAccountService(
    readDeployment(),
    new KigoStore(app.getPath('userData'), namespace),
    (warning) => notify(KI_BUDDY_AUTH_CHANNELS.kigoWarning, warning),
    () => notify(KI_BUDDY_AUTH_CHANNELS.kigoChange),
    (deployment) => readDeployment()?.fingerprint === deployment.fingerprint
  );
  ipcMain.handle(KI_BUDDY_AUTH_CHANNELS.kigo, async (event, value: unknown): Promise<KigoAccountState> => {
    const request = parseAction(value);
    if (!request || !trustedRenderer(event)) throw new Error('Invalid KiGO action');
    return service.run(request);
  });
  return service;
}
