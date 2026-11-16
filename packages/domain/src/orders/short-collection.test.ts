import { describe, expect, it } from 'vitest';

import {
  basisPointsAsPercent,
  shortCollectionAllowed,
  shortCollectionCeilingBps,
} from './short-collection.js';

describe('a short collection typed at the door (M30, D-365)', () => {
  it('holds the shortfall to the role’s share of the cash on delivery', () => {
    const allowed = (collected: bigint, ceilingBps: number) =>
      shortCollectionAllowed({ expectedPoisha: 156_000n, collectedPoisha: collected, ceilingBps });
    expect(allowed(150_000n, 2_000)).toBe(true);
    expect(allowed(124_800n, 2_000)).toBe(true);
    expect(allowed(124_799n, 2_000)).toBe(false);
    expect(allowed(0n, 2_000)).toBe(false);
    expect(allowed(0n, 10_000)).toBe(true);
    // Collecting more than the order says is never a write-off.
    expect(allowed(200_000n, 0)).toBe(true);
  });

  it('gives each role its own allowance, the best of the caller’s roles', () => {
    expect(shortCollectionCeilingBps({ isSuperAdmin: false, roles: ['sales'] })).toBe(2_000);
    expect(shortCollectionCeilingBps({ isSuperAdmin: false, roles: ['branch_manager'] })).toBe(
      2_000,
    );
    // Warehouse records deliveries by hand, so it has the agents' tolerance at the door.
    expect(shortCollectionCeilingBps({ isSuperAdmin: false, roles: ['warehouse'] })).toBe(2_000);
    expect(shortCollectionCeilingBps({ isSuperAdmin: false, roles: ['hr'] })).toBe(0);
    expect(shortCollectionCeilingBps({ isSuperAdmin: false, roles: ['sales', 'org_admin'] })).toBe(
      10_000,
    );
    expect(shortCollectionCeilingBps({ isSuperAdmin: true, roles: [] })).toBe(10_000);
  });

  it('formats basis points without dividing money', () => {
    expect(basisPointsAsPercent(2_000)).toBe('20');
    expect(basisPointsAsPercent(2_050)).toBe('20.50');
    expect(basisPointsAsPercent(5)).toBe('0.05');
  });
});
