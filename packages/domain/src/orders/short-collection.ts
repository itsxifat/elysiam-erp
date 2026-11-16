/** `part` is at most `ceilingBps` of `whole`, by cross-multiplication: nothing is rounded. */
function within(part: bigint, whole: bigint, ceilingBps: number): boolean {
  if (part <= 0n) return true;
  if (whole <= 0n) return ceilingBps >= 10_000;
  return part * 10_000n <= BigInt(ceilingBps) * whole;
}

/** Who is asking, as the request context holds it. */
export interface OrderPricingAuthority {
  readonly isSuperAdmin: boolean;
  readonly roles: readonly string[];
}

/**
 * How much of the cash on delivery a person may write off at the door, by role (D-365).
 *
 * The order desk itself has no ceiling (D-1033): whoever may work an order prices it as they
 * and the buyer agree. This one is about cash, not price: what the rider brought back against
 * what the order says is due, on a delivery a person records by hand. Warehouse has a row
 * because it records parcels' deliveries by hand; with none it could record no shortfall at
 * all, not even a buyer short by the change, and an org admin would have to record every one.
 */
export const SHORT_COLLECTION_CEILING_BPS: Readonly<Record<string, number>> = {
  org_admin: 10_000,
  branch_manager: 2_000,
  sales: 2_000,
  warehouse: 2_000,
};

export function shortCollectionCeilingBps(authority: OrderPricingAuthority): number {
  if (authority.isSuperAdmin) return 10_000;
  let best = 0;
  for (const role of authority.roles) {
    best = Math.max(best, SHORT_COLLECTION_CEILING_BPS[role] ?? 0);
  }
  return best;
}

/**
 * Whether a person may record this short collection (M30, D-365): at the desk, or on a
 * parcel's manual status.
 *
 * Less than the cash on delivery posts the difference to Sales discounts (§7), so a typed
 * shortfall is money written off at the door, after the order's price was agreed. The
 * courier's own figure arrives through the parcel and is checked by the settlement instead.
 */
export function shortCollectionAllowed(input: {
  readonly expectedPoisha: bigint;
  readonly collectedPoisha: bigint;
  readonly ceilingBps: number;
}): boolean {
  const shortfall = input.expectedPoisha - input.collectedPoisha;
  return within(shortfall, input.expectedPoisha, input.ceilingBps);
}

/** Basis points as a percentage for a message, in integer arithmetic: 2_000 → "20". */
export function basisPointsAsPercent(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const rest = bps % 100;
  return rest === 0 ? String(whole) : `${String(whole)}.${String(rest).padStart(2, '0')}`;
}
