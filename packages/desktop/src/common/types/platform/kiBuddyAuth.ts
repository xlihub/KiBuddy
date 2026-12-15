export type KiBuddyAgentsProfile = {
  userId: string;
  username: string;
  displayName: string;
  email?: string;
  phone?: string;
  organization?: string;
  roles: string[];
  deploymentUrl: string;
};

export type KiBuddyAuthUser = {
  id: string;
  username: string;
  agents: KiBuddyAgentsProfile;
};

export type KiBuddyAuthSession =
  | { status: 'authenticated'; user: KiBuddyAuthUser }
  | { status: 'unauthenticated'; user: null; cleanupRequired?: true };

export type KiBuddyLoginRequest = {
  baseUrl: string;
  loginName: string;
  password: string;
};

export type KiBuddyLoginResult =
  | { success: true; session: Extract<KiBuddyAuthSession, { status: 'authenticated' }> }
  | {
      success: false;
      code: 'invalidCredentials' | 'networkError' | 'serverError' | 'contractError';
      shouldClearCache?: true;
    };

export type KigoAction =
  | { action: 'status' }
  | { action: 'retry' | 'unlink'; revision: string }
  | { action: 'send'; revision: string; email: string }
  | { action: 'verify'; revision: string; email: string; code: string };

export type KigoAccountState = {
  status: 'unconfigured' | 'unlinked' | 'linked' | 'expired' | 'paused' | 'storage';
  revision: string;
  origin?: string;
  email?: string;
  message?: 'sent' | 'reused' | 'invalidCode' | 'rejected' | 'unavailable';
};

export type KigoWarning = 'logout' | 'storage';

export type KiBuddyAuthApi = {
  kigo?: (request: KigoAction) => Promise<KigoAccountState>;
  onKigoWarning?: (listener: (warning: KigoWarning) => void) => () => void;
  onKigoChange?: (listener: () => void) => () => void;
  getSession: () => Promise<KiBuddyAuthSession>;
  login: (request: KiBuddyLoginRequest) => Promise<KiBuddyLoginResult>;
  logout: () => Promise<KiBuddyAuthSession>;
  onSessionInvalidated: (listener: () => void) => () => void;
};
