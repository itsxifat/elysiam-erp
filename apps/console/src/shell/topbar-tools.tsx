import { lazy, Suspense } from 'react';

import { useAbility } from '../auth/session.js';
import { NotificationInbox } from './notifications.js';

/** The dial pad (D-1075), with the phone's strings: its own chunk, only for who may call. */
const DialPadButton = lazy(() =>
  import('../routes/calls/dial-pad.js').then((module) => ({ default: module.DialPadButton })),
);

/**
 * What the top bar gains once the first screen is up: the dial pad and the notifications. One
 * lazy chunk, so neither adds to the first download (the console's budget has no room left).
 */
export function TopbarTools() {
  const ability = useAbility();
  return (
    <>
      {ability.can('create', 'PhoneCall') ? (
        <Suspense fallback={null}>
          <DialPadButton place="topbar" />
        </Suspense>
      ) : null}
      <NotificationInbox />
    </>
  );
}
