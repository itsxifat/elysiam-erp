import type { OrderStatus } from '../orders/state.js';

/**
 * What counts as bought when customers are picked by the sizes they buy (D-1079).
 *
 * In these statuses the parcel has not reached its outcome, so every piece ordered counts. In
 * any other, only what the buyer holds does (the line's delivered quantity, which an exchange or
 * a later return takes its pieces off): a shirt that came back says nothing about the size this
 * person wears, or the opposite. A cancelled order never counts.
 */
export const ON_THE_WAY_STATUSES: readonly OrderStatus[] = [
  'pending',
  'confirmed',
  'on_hold',
  'packed',
  'shipped',
];
