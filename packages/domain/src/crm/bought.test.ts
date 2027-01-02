import { expect, it } from 'vitest';

import { ORDER_STATUSES } from '../orders/state.js';
import { ON_THE_WAY_STATUSES } from './bought.js';

it('places every order status on one side of "on its way"', () => {
  // A status added to the machine must be placed on purpose, not fall on a side by accident.
  expect(ORDER_STATUSES.filter((status) => !ON_THE_WAY_STATUSES.includes(status))).toEqual([
    'delivered',
    'partially_delivered',
    'return_in_transit',
    'returned',
    'cancelled',
    'exchange',
  ]);
  expect(ON_THE_WAY_STATUSES.every((status) => ORDER_STATUSES.includes(status))).toBe(true);
});
