import type { KigoWarning } from '@/common/types/platform/kiBuddyAuth';
import { KigoAccountService } from './KigoAccountService';
import { KigoStore } from './KigoStore';
import { readDeployment } from './deployment';

export type { KigoAccountService };

/** Bind the account service to the approved deployment and this profile's secure storage. */
export function createKigoAccount(options: {
  userData: string;
  namespace?: string;
  warn: (warning: KigoWarning) => void;
  changed: () => void;
}): KigoAccountService {
  return new KigoAccountService(
    readDeployment(),
    new KigoStore(options.userData, options.namespace),
    options.warn,
    options.changed,
    (deployment) => readDeployment()?.fingerprint === deployment.fingerprint
  );
}
