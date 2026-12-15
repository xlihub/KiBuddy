import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validOrigin, validPath } from './deployment';

export type KigoCredential = {
  scope: string;
  email: string;
  userId: string;
  origin: string;
  logout: string;
  token: string;
};

type Keychain = Pick<typeof import('keytar'), 'getPassword' | 'setPassword' | 'deletePassword'>;

/** Binds an Agents deployment and stable identity to one approved deployment revision. */
export function credentialScope(owner: { baseUrl: string; userId: string }, fingerprint: string): string {
  return createHash('sha256')
    .update(JSON.stringify([owner.baseUrl, owner.userId, fingerprint]))
    .digest('hex');
}

/** Stores only an opaque Keychain account name in the profile directory. */
export class KigoStore {
  private readonly service: string;
  private readonly file: string;

  constructor(
    userData: string,
    namespace?: string,
    private readonly vault: () => Promise<Keychain> = async () => (await import('keytar')).default
  ) {
    const profile = createHash('sha256')
      .update(JSON.stringify([userData, namespace]))
      .digest('hex');
    this.service = 'Ki-Buddy KiGO ' + profile;
    this.file = join(userData, 'ki-buddy', 'kigo-session');
  }

  private async account(): Promise<string | null> {
    try {
      const account = await readFile(this.file, 'utf8');
      if (!/^[a-f0-9]{64}:[a-f0-9-]{36}$/.test(account)) throw new Error('Invalid Keychain reference');
      return account;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Returns a record only when both the profile and Keychain agree. */
  async load(): Promise<KigoCredential | null> {
    const account = await this.account();
    if (!account) return null;
    const value = await (await this.vault()).getPassword(this.service, account);
    if (!value) return null;
    const record = JSON.parse(value) as KigoCredential;
    if (
      account.split(':')[0] !== record.scope ||
      !validOrigin(record.origin) ||
      !validPath(record.logout) ||
      typeof record.token !== 'string' ||
      !record.token ||
      typeof record.email !== 'string' ||
      typeof record.userId !== 'string'
    )
      throw new Error('Invalid KiGO credential');
    return record;
  }

  /** Publish a new link only after its credential is securely stored. */
  async save(record: KigoCredential): Promise<void> {
    const vault = await this.vault();
    const account = record.scope + ':' + randomUUID();
    const temporary = this.file + '.' + randomUUID();
    await mkdir(dirname(this.file), { recursive: true });
    await vault.setPassword(this.service, account, JSON.stringify(record));
    try {
      await writeFile(temporary, account, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } catch (error) {
      await Promise.allSettled([vault.deletePassword(this.service, account), unlink(temporary)]);
      throw error;
    }
  }

  /** Remove the reference even if Keychain access has been revoked. */
  async clear(): Promise<void> {
    const account = await this.account();
    if (!account) return;
    try {
      await unlink(this.file);
    } finally {
      await (await this.vault()).deletePassword(this.service, account);
    }
  }
}
