import { mayLeaveAttachLeftover, mayWorkTakebacks } from '@elysium/domain/takeback';

import { useSession } from '../../auth/session.js';

/**
 * Whether the caller works customer returns and buyer credit (ledger audit W5): the order desk,
 * by the domain's own rule. The hub and marketing hold `update Order` and `update Customer` for
 * other work, so those abilities alone do not offer these actions. The server decides.
 */
export function useMayWorkTakebacks(): boolean {
  const session = useSession();
  return mayWorkTakebacks(session.roles, session.context?.isSuperAdmin === true);
}

/**
 * Whether the caller may attach an old exchange that leaves the buyer something (D-1070, ledger
 * audit W1): a supervisor, by the domain's own rule. The server decides.
 */
export function useMayLeaveAttachLeftover(): boolean {
  const session = useSession();
  return mayLeaveAttachLeftover(session.roles, session.context?.isSuperAdmin === true);
}
