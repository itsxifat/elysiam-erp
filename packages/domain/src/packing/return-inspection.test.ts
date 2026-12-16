import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { returnInspectionFinished } from './index.js';

/**
 * D-1071: a customer return is "opened at the hub", and no longer cancelled by its agent, only once
 * every piece it expects is scanned back and the bag is closed.
 */

const A = 'sku-a';
const B = 'sku-b';
const expected = [
  { skuId: A, qty: 1 },
  { skuId: B, qty: 2 },
];
const label = { skuId: null, outcome: 'label' };
const piece = (skuId: string) => ({ skuId, outcome: 'accepted' });
const closed = [{ stopped: true }];

describe('returnInspectionFinished', () => {
  it('is not finished with no bag opened', () => {
    expect(returnInspectionFinished({ expected, scans: [], recordings: [] })).toBe(false);
  });

  it('is not finished while the bag is open, even with every piece in', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(A), piece(B), piece(B)],
        recordings: [{ stopped: false }],
      }),
    ).toBe(false);
  });

  it('is not finished with the bag closed and a piece still missing', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(A), piece(B), label],
        recordings: closed,
      }),
    ).toBe(false);
  });

  it('is not finished when only refused pieces were scanned (the wrong order was named)', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [
          label,
          { skuId: 'sku-other-size', outcome: 'wrong_variant' },
          { skuId: 'sku-other-size', outcome: 'wrong_variant' },
          { skuId: null, outcome: 'unknown_code' },
        ],
        recordings: closed,
      }),
    ).toBe(false);
  });

  it('counts a piece taken back out as not back', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(A), piece(B), piece(B), { skuId: B, outcome: 'removed' }, label],
        recordings: closed,
      }),
    ).toBe(false);
  });

  it('is finished with every piece back and the bag closed', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(B), piece(A), piece(B), label],
        recordings: closed,
      }),
    ).toBe(true);
  });

  it('is finished when a reopened bag is closed again', () => {
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(A), piece(B), label, label, piece(B), label],
        recordings: [{ stopped: true }, { stopped: true }],
      }),
    ).toBe(true);
    expect(
      returnInspectionFinished({
        expected,
        scans: [label, piece(A), piece(B), label, label, piece(B)],
        recordings: [{ stopped: true }, { stopped: false }],
      }),
    ).toBe(false);
  });

  it('adds up two lines of one SKU', () => {
    const twice = [
      { skuId: A, qty: 1 },
      { skuId: A, qty: 1 },
    ];
    expect(
      returnInspectionFinished({ expected: twice, scans: [piece(A)], recordings: closed }),
    ).toBe(false);
    expect(
      returnInspectionFinished({
        expected: twice,
        scans: [piece(A), piece(A)],
        recordings: closed,
      }),
    ).toBe(true);
  });

  it('refuses a quantity that is not a whole number of pieces', () => {
    expect(() =>
      returnInspectionFinished({
        expected: [{ skuId: A, qty: 1.5 }],
        scans: [],
        recordings: closed,
      }),
    ).toThrow(RangeError);
  });

  it('is finished exactly when the bags are closed and each SKU has its pieces back', () => {
    const sku = fc.constantFrom(A, B, 'sku-c');
    fc.assert(
      fc.property(
        fc.array(fc.record({ skuId: sku, qty: fc.integer({ min: 1, max: 3 }) }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.array(
          fc.record({
            skuId: fc.option(sku, { nil: null }),
            outcome: fc.constantFrom('accepted', 'removed', 'wrong_variant', 'over', 'label'),
          }),
          { maxLength: 12 },
        ),
        fc.array(fc.record({ stopped: fc.boolean() }), { maxLength: 3 }),
        (lines, scans, recordings) => {
          const want = new Map<string, number>();
          for (const line of lines) want.set(line.skuId, (want.get(line.skuId) ?? 0) + line.qty);
          const back = new Map<string, number>();
          for (const scan of scans) {
            if (scan.skuId === null) continue;
            const step = scan.outcome === 'accepted' ? 1 : scan.outcome === 'removed' ? -1 : 0;
            back.set(scan.skuId, (back.get(scan.skuId) ?? 0) + step);
          }
          const allBack = [...want].every(([skuId, qty]) => (back.get(skuId) ?? 0) >= qty);
          const bagsClosed =
            recordings.length > 0 && recordings.every((recording) => recording.stopped);
          expect(returnInspectionFinished({ expected: lines, scans, recordings })).toBe(
            allBack && bagsClosed,
          );
        },
      ),
    );
  });
});
