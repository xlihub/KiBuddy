import { randomUUID } from 'node:crypto';
import type { KigoAccountState, KigoAction, KigoWarning } from '@/common/types/platform/kiBuddyAuth';
import { logout, requestTool, sendCode, validate, verify } from './client';
import { credentialScope, type KigoCredential, type KigoStore } from './KigoStore';
import type { KigoDeployment } from './deployment';

export type KigoGrant = {
  id: symbol;
  origin: string;
  isCurrent: () => boolean;
  revalidate: () => Promise<void>;
  signal: AbortSignal;
  request: (path: string, init: RequestInit) => Promise<Response>;
  redact: (text: string) => string;
};

type Access = KigoGrant | 'unlinked' | 'expired' | 'unavailable';
type Owner = { baseUrl: string; userId: string };
type Storage = Pick<KigoStore, 'load' | 'save' | 'clear'>;
type Association = {
  scope: string;
  revision: string;
  grantId: symbol;
  controller: AbortController;
  status: KigoAccountState['status'];
  credential?: KigoCredential;
  challenge?: string;
  busy?: boolean;
  check?: Promise<void>;
};

/** Owns a single optional association independently from Core's user projection. */
export class KigoAccountService {
  private current: Association | null = null;
  private generation = 0;
  private ready = Promise.resolve();
  private pendingStorage = Promise.resolve();

  constructor(
    private deployment: KigoDeployment | null,
    private readonly store: Storage,
    private readonly warn: (warning: KigoWarning) => void,
    private readonly changed: () => void = () => {},
    private readonly approved: (deployment: KigoDeployment) => boolean = () => true
  ) {}

  /** Non-secret, administrator-approved tool settings. */
  get tools(): unknown {
    return this.deployment?.tools;
  }

  private storage<T>(task: () => Promise<T>): Promise<T> {
    const result = this.pendingStorage.then(task);
    this.pendingStorage = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  private replace(scope: string | null, status: Association['status'] = 'unlinked') {
    const previous = this.current;
    this.current = scope
      ? { scope, status, revision: randomUUID(), grantId: Symbol(), controller: new AbortController() }
      : null;
    previous?.controller.abort();
    return this.current;
  }

  // Cancel in-flight requests but retain ownership of conversations using this credential.
  private pause(association: Association) {
    const next = this.replace(association.scope, 'paused')!;
    next.grantId = association.grantId;
    next.credential = association.credential;
    return next;
  }

  /** Bind immediately, then validate saved credentials without blocking Agents sign-in. */
  activate(owner: Owner): void {
    this.generation++;
    const scope = credentialScope(owner, this.deployment?.fingerprint ?? '');
    const association = this.replace(scope, 'paused')!;
    this.ready = this.restore(association);
  }

  private async restore(association: Association): Promise<void> {
    try {
      const saved = await this.storage(() => this.store.load());
      if (this.current !== association) return;
      const deployment = this.deployment;
      if (deployment && !this.policyCurrent(deployment)) return;
      if (
        !deployment ||
        !saved ||
        saved.scope !== association.scope ||
        saved.origin !== deployment.origin ||
        saved.logout !== deployment.auth.logout
      ) {
        association.status = deployment ? 'unlinked' : 'unconfigured';
        association.credential = undefined;
        if (saved) await this.discard(saved);
        return;
      }
      const prior = association.credential;
      if (prior && (saved.token !== prior.token || saved.userId !== prior.userId || saved.email !== prior.email))
        association.grantId = Symbol();
      association.credential = saved;
      await this.revalidate(association, deployment, saved);
    } catch {
      if (this.current === association) association.status = 'storage';
    }
  }

  private async revoke(credential: KigoCredential) {
    if (!(await logout(credential))) this.warn('logout');
  }

  private async discard(known?: KigoCredential): Promise<void> {
    const saved = await this.storage(async () => {
      let credential = known;
      try {
        credential ??= (await this.store.load()) ?? undefined;
      } catch {
        this.warn('logout');
      }
      try {
        await this.store.clear();
      } catch {
        this.warn('storage');
      }
      return credential;
    });
    if (saved) void this.revoke(saved);
  }

  /** Abort all requests before waiting for secure storage. Remote logout never blocks local sign-out. */
  deactivate(): Promise<void> {
    this.generation++;
    const previous = this.current;
    this.replace(null);
    this.ready = this.discard(previous?.credential);
    return this.ready;
  }

  private policyCurrent(deployment: KigoDeployment) {
    if (this.deployment !== deployment) return false;
    if (this.approved(deployment)) return true;
    this.deployment = null;
    void this.deactivate();
    this.changed();
    return false;
  }

  private async revalidate(association: Association, deployment: KigoDeployment, record: KigoCredential) {
    if (association.check) return association.check;
    const check = async () => {
      const result = await validate(deployment, record, association.controller.signal);
      if (association !== this.current || !this.policyCurrent(deployment)) return;
      if (result === 'expired') {
        this.replace(association.scope, 'expired');
        await this.storage(() => this.store.clear()).catch(() => this.warn('storage'));
      } else if (result === 'paused') {
        this.pause(association);
      } else {
        if (association.status === 'linked') return;
        association.status = 'linked';
      }
      this.changed();
    };
    association.check = check().finally(() => {
      association.check = undefined;
    });
    return association.check;
  }

  /** Capture one request lifetime independently of the credential's grant identity. */
  currentGrant(): Access {
    const association = this.current;
    const deployment = this.deployment;
    if (!association || !deployment || association.status === 'unconfigured') return 'unlinked';
    if (association.status === 'unlinked' || association.status === 'expired') return association.status;
    const record = association.credential;
    if (association.status !== 'linked' || !record) return 'unavailable';
    const signal = association.controller.signal;
    const isCurrent = () => !signal.aborted && this.policyCurrent(deployment);
    const revalidate = async () => {
      if (isCurrent()) await this.revalidate(association, deployment, record);
    };
    return {
      id: association.grantId,
      origin: deployment.origin,
      isCurrent,
      revalidate,
      signal,
      redact: (value) =>
        value
          .replaceAll(JSON.stringify(record.token).slice(1, -1), '[redacted]')
          .replaceAll(record.token, '[redacted]'),
      request: async (path, init) => {
        if (!isCurrent()) throw new Error('KiGO grant ended');
        const response = await requestTool(deployment, record, path, init, signal);
        if (response.status === 401 || response.status === 403) await revalidate();
        if (!isCurrent()) throw new Error('KiGO grant ended');
        return response;
      },
    };
  }

  private state(message?: KigoAccountState['message']): KigoAccountState {
    const association = this.current;
    return {
      status: association?.status ?? 'unconfigured',
      revision: association?.revision ?? '',
      origin: this.deployment?.origin,
      email: association?.credential?.email,
      message,
    };
  }

  /** Dispatches account UI operations. Revision checks reject stale renderer actions. */
  async run(request: KigoAction): Promise<KigoAccountState> {
    const generation = this.generation;
    const result = await this.dispatch(request);
    return generation === this.generation ? result : { status: 'unconfigured', revision: '' };
  }

  private async dispatch(request: KigoAction): Promise<KigoAccountState> {
    await this.ready;
    const association = this.current;
    const deployment = this.deployment;
    if (!association || !deployment || !this.policyCurrent(deployment) || request.action === 'status')
      return this.state();
    if (request.revision !== association.revision) return this.state('unavailable');
    if (request.action === 'unlink') {
      this.replace(association.scope);
      this.ready = this.discard(association.credential);
      await this.ready;
      this.changed();
      return this.state();
    }
    if (association.busy) return this.state('unavailable');
    if (request.action === 'retry') {
      if (association.status === 'paused' || association.status === 'storage') {
        this.ready = this.restore(this.pause(association));
      }
      await this.ready;
      return this.state();
    }
    if (association.status !== 'unlinked' && association.status !== 'expired') return this.state('unavailable');
    association.busy = true;
    const signal = association.controller.signal;
    try {
      if (request.action === 'send') {
        const message = await sendCode(deployment, request.email, signal);
        if (message === 'sent' || message === 'reused') association.challenge = request.email;
        return this.state(message);
      }
      if (request.action !== 'verify' || association.challenge !== request.email) return this.state('invalidCode');
      const credential = await verify(deployment, association.scope, request.email, request.code, signal);
      if (typeof credential === 'string') return this.state(credential);
      if (signal.aborted || !this.policyCurrent(deployment)) {
        void this.revoke(credential);
        return this.state('unavailable');
      }
      try {
        await this.storage(() => this.store.save(credential));
      } catch {
        void this.revoke(credential);
        association.status = 'storage';
        return this.state();
      }
      if (!signal.aborted && this.policyCurrent(deployment)) {
        const linked = this.replace(association.scope, 'linked')!;
        linked.credential = credential;
        this.changed();
      }
      return this.state();
    } catch {
      return this.state('unavailable');
    } finally {
      association.busy = false;
    }
  }
}
