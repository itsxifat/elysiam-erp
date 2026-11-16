import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { addDays, toIsoDate, type IsoDate } from '../dates/index.js';
import { summariseSales, type SalesRow } from './sales.js';

const d = (value: string): IsoDate => toIsoDate(value);

describe('summariseSales: what the staff sold each day (D-1032)', () => {
  const days = [d('2026-11-14'), d('2026-11-15'), d('2026-11-16')];

  it('folds per-day, per-person rows into the total, each day and each person', () => {
    const rows: SalesRow[] = [
      { businessDate: d('2026-11-14'), userId: 'usr_a', orders: 2, valuePoisha: 300_000n },
      { businessDate: d('2026-11-14'), userId: 'usr_b', orders: 1, valuePoisha: 500_000n },
      { businessDate: d('2026-11-16'), userId: 'usr_a', orders: 3, valuePoisha: 450_000n },
      { businessDate: d('2026-11-16'), userId: null, orders: 1, valuePoisha: 100_000n },
    ];
    const summary = summariseSales(rows, days);
    expect(summary.total).toEqual({ orders: 7, valuePoisha: 1_350_000n });
    expect(summary.byDay).toEqual([
      { date: '2026-11-14', orders: 3, valuePoisha: 800_000n },
      { date: '2026-11-15', orders: 0, valuePoisha: 0n },
      { date: '2026-11-16', orders: 4, valuePoisha: 550_000n },
    ]);
    // The highest value first.
    expect(summary.byUser).toEqual([
      { userId: 'usr_a', orders: 5, valuePoisha: 750_000n },
      { userId: 'usr_b', orders: 1, valuePoisha: 500_000n },
    ]);
    expect(summary.unattributed).toEqual({ orders: 1, valuePoisha: 100_000n });
  });

  it('leaves a row dated outside the period out of everything', () => {
    const summary = summariseSales(
      [{ businessDate: d('2026-11-13'), userId: 'usr_a', orders: 9, valuePoisha: 9_000_000n }],
      days,
    );
    expect(summary.total).toEqual({ orders: 0, valuePoisha: 0n });
    expect(summary.byUser).toEqual([]);
    expect(summary.byDay.every((day) => day.orders === 0)).toBe(true);
  });

  it('breaks a tie in value by user id, so the list does not reshuffle between loads', () => {
    const summary = summariseSales(
      [
        { businessDate: d('2026-11-14'), userId: 'usr_b', orders: 1, valuePoisha: 100n },
        { businessDate: d('2026-11-14'), userId: 'usr_a', orders: 1, valuePoisha: 100n },
      ],
      days,
    );
    expect(summary.byUser.map((row) => row.userId)).toEqual(['usr_a', 'usr_b']);
  });

  it('for any rows: the total is the sum of the days, and of the people plus the unattributed', () => {
    const row = fc.record({
      offset: fc.integer({ min: -2, max: 12 }),
      userId: fc.option(fc.constantFrom('usr_a', 'usr_b', 'usr_c'), { nil: null }),
      orders: fc.integer({ min: 0, max: 500 }),
      valuePoisha: fc.bigInt({ min: 0n, max: 10_000_000_000n }),
    });
    fc.assert(
      fc.property(fc.array(row, { maxLength: 60 }), fc.integer({ min: 1, max: 10 }), (raw, n) => {
        const start = d('2026-11-01');
        const period = Array.from({ length: n }, (_, index) => addDays(start, index));
        const rows: SalesRow[] = raw.map((item) => ({
          businessDate: addDays(start, item.offset),
          userId: item.userId,
          orders: item.orders,
          valuePoisha: item.valuePoisha,
        }));
        const summary = summariseSales(rows, period);

        const inside = rows.filter((item) => period.includes(item.businessDate));
        const value = inside.reduce((total, item) => total + item.valuePoisha, 0n);
        const orders = inside.reduce((total, item) => total + item.orders, 0);
        expect(summary.total).toEqual({ orders, valuePoisha: value });

        expect(summary.byDay.map((day) => day.date)).toEqual(period);
        expect(summary.byDay.reduce((total, day) => total + day.valuePoisha, 0n)).toBe(value);
        expect(summary.byDay.reduce((total, day) => total + day.orders, 0)).toBe(orders);

        const people = summary.byUser.reduce((total, person) => total + person.valuePoisha, 0n);
        expect(people + summary.unattributed.valuePoisha).toBe(value);
        const peopleOrders = summary.byUser.reduce((total, person) => total + person.orders, 0);
        expect(peopleOrders + summary.unattributed.orders).toBe(orders);
      }),
    );
  });
});
