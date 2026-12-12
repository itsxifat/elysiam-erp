import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { validateJournalDraft, type JournalDraft } from '../ledger/index.js';
import { poisha } from '../money/index.js';
import { receiveTakeback, type TakebackLineState } from '../orders/takeback.js';
import { applicableAdvance, computePartialDelivery } from '../orders/totals.js';
import { buyerRefundDraft } from './buyer-refund.js';
import { orderCustomerReturnDraft } from './order-customer-return.js';
import { orderDeliveredDraft } from './order-delivered.js';
import type { PostingAccount } from './supply-received.js';

/**
 * M59's journals (D-1054, D-1055): a customer return's receipt and a buyer's credit paid back.
 * Each balances for random inputs (fast-check), each has a worked example, and the receipt is
 * proved against the books it changes: a delivery of every piece followed by the receipt leaves
 * each account where a delivery of only the kept pieces would, with the charge as delivery
 * income and what is owed in Customer advance.
 */

const TAKEBACK_ID = '5a1b2c3d-4e5f-4061-8172-93a4b5c6d7e8';
const REFUND_ID = '6b2c3d4e-5f60-4172-8293-a4b5c6d7e8f9';
const ORDER_ID = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7f9';
const COURIER_ID = '11111111-2222-3333-4444-555555555556';
const AT = new Date('2026-12-07T19:30:00Z');

let nextAccount = 0;
const accountIds = new Map<string, string>();
function accountIdFor(subtype: string): string {
  const existing = accountIds.get(subtype);
  if (existing !== undefined) return existing;
  nextAccount += 1;
  const id = `cccccccc-0000-4000-8000-${String(nextAccount).padStart(12, '0')}`;
  accountIds.set(subtype, id);
  return id;
}
const account = (subtype: PostingAccount['subtype']): PostingAccount => ({
  accountId: accountIdFor(subtype),
  subtype,
  branchId: null,
});

const A = {
  courierReceivable: account('courier_receivable'),
  salesRevenue: account('sales_revenue'),
  deliveryIncome: account('delivery_charge_income'),
  cogs: account('cogs'),
  goodsInTransit: account('goods_in_transit'),
  inventory: account('inventory'),
  customerAdvance: account('customer_advance'),
  salesDiscounts: account('sales_discounts'),
  bkash: account('wallet_bkash'),
  otherPayable: account('other_payable'),
};

/** Debits less credits on one account, across drafts. */
function net(drafts: readonly JournalDraft[], subtype: string): bigint {
  const id = accountIdFor(subtype);
  let total = 0n;
  for (const draft of drafts) {
    for (const line of draft.lines) {
      if (line.accountId === id) total += BigInt(line.debitPoisha) - BigInt(line.creditPoisha);
    }
  }
  return total;
}

function balanced(draft: JournalDraft): boolean {
  const debit = draft.lines.reduce((sum, line) => sum + BigInt(line.debitPoisha), 0n);
  const credit = draft.lines.reduce((sum, line) => sum + BigInt(line.creditPoisha), 0n);
  return debit === credit && debit > 0n;
}

const receipt = (input: {
  value: bigint;
  charge: bigint;
  cost: bigint;
  share?: bigint;
}): JournalDraft =>
  orderCustomerReturnDraft({
    takebackId: TAKEBACK_ID,
    occurredAt: AT,
    salesRevenue: A.salesRevenue,
    salesDiscounts: A.salesDiscounts,
    customerAdvance: A.customerAdvance,
    deliveryIncome: A.deliveryIncome,
    inventory: A.inventory,
    cogs: A.cogs,
    valuePoisha: poisha(input.value),
    collectionSharePoisha: poisha(input.share ?? 0n),
    chargePoisha: poisha(input.charge),
    costPoisha: poisha(input.cost),
    branchId: null,
    memo: 'Order ELY-2612-00042 customer return',
  });

describe('orderCustomerReturnDraft (D-1054)', () => {
  it('worked example: one Tk 600 kurti back, Tk 130 charge, Tk 470 owed', () => {
    const draft = receipt({ value: 60_000n, charge: 13_000n, cost: 32_000n });
    validateJournalDraft(draft);
    expect(draft.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:received`);
    expect(draft.sourceType).toBe('order_takeback');
    // 01:30 on the 8th in Dhaka.
    expect(draft.businessDate).toBe('2026-12-08');
    expect(net([draft], 'sales_revenue')).toBe(60_000n);
    expect(net([draft], 'customer_advance')).toBe(-47_000n);
    expect(net([draft], 'delivery_charge_income')).toBe(-13_000n);
    expect(net([draft], 'inventory')).toBe(32_000n);
    expect(net([draft], 'cogs')).toBe(-32_000n);
    // The courier collected what it collected: its balance is not this journal's.
    expect(net([draft], 'courier_receivable')).toBe(0n);
  });

  it('worked example: a Tk 100 share of a short collection goes back to Sales discounts', () => {
    const draft = receipt({ value: 60_000n, charge: 13_000n, cost: 32_000n, share: 10_000n });
    validateJournalDraft(draft);
    expect(net([draft], 'sales_revenue')).toBe(60_000n);
    expect(net([draft], 'sales_discounts')).toBe(-10_000n);
    expect(net([draft], 'customer_advance')).toBe(-37_000n);
    expect(net([draft], 'delivery_charge_income')).toBe(-13_000n);
    // An over-collection the other way: the buyer paid Tk 25 more, and gets it back.
    const over = receipt({ value: 60_000n, charge: 13_000n, cost: 0n, share: -2_500n });
    validateJournalDraft(over);
    expect(net([over], 'sales_discounts')).toBe(2_500n);
    expect(net([over], 'customer_advance')).toBe(-49_500n);
  });

  it('owes nothing when the charge takes it all, and leaves out the lines of zero', () => {
    const draft = receipt({ value: 13_000n, charge: 13_000n, cost: 0n });
    validateJournalDraft(draft);
    expect(draft.lines).toHaveLength(2);
    expect(net([draft], 'customer_advance')).toBe(0n);
  });

  it('refuses a charge above the value, a negative amount, a wrong account and a journal of nothing', () => {
    expect(() => receipt({ value: 10n, charge: 11n, cost: 0n })).toThrow(
      /more than the buyer paid/,
    );
    expect(() => receipt({ value: 10n, charge: 5n, cost: 0n, share: 6n })).toThrow(
      /more than the buyer paid/,
    );
    expect(() => receipt({ value: 10n, charge: 0n, cost: 0n, share: 11n })).toThrow(
      /more than they are worth/,
    );
    expect(() =>
      orderCustomerReturnDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        salesRevenue: A.salesRevenue,
        customerAdvance: A.customerAdvance,
        deliveryIncome: A.deliveryIncome,
        inventory: A.inventory,
        cogs: A.cogs,
        valuePoisha: poisha(10n),
        collectionSharePoisha: poisha(2n),
        chargePoisha: poisha(0n),
        costPoisha: poisha(0n),
        branchId: null,
        memo: null,
      }),
    ).toThrow(/Sales discounts/);
    expect(() => receipt({ value: 10n, charge: 0n, cost: -1n })).toThrow(/negative/);
    expect(() => receipt({ value: 0n, charge: 0n, cost: 0n })).toThrow(/no value/);
    expect(() =>
      orderCustomerReturnDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        salesRevenue: A.salesRevenue,
        customerAdvance: A.otherPayable,
        deliveryIncome: A.deliveryIncome,
        inventory: A.inventory,
        cogs: A.cogs,
        valuePoisha: poisha(10n),
        collectionSharePoisha: poisha(0n),
        chargePoisha: poisha(0n),
        costPoisha: poisha(0n),
        branchId: null,
        memo: null,
      }),
    ).toThrow(/customer_advance/);
  });

  it('balances for any amounts', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: -1_000_000n, max: 10_000_000n }),
        (value, chargeRaw, cost, shareRaw) => {
          const share = shareRaw > value ? value : shareRaw;
          const paid = value - share;
          const charge = chargeRaw > paid ? paid : chargeRaw;
          fc.pre(value > 0n || cost > 0n || share !== 0n);
          const draft = receipt({ value, charge, cost, share });
          validateJournalDraft(draft);
          return balanced(draft);
        },
      ),
    );
  });

  /*
   * The proof that matters. A random order delivered in full, with any advance applied, then
   * some of its pieces taken back. "Delivery + receipt" must equal "the delivery of only the kept
   * pieces" on Sales revenue and COGS, leave the courier's balance alone, add the charge to
   * delivery income, owe the buyer N − C in Customer advance, and put the pieces back in stock at
   * the cost they left at (Inventory with Goods in transit, where the delivery took them from).
   */
  it('leaves every account where delivering only the kept pieces would, plus the owed and the charge', () => {
    const line = fc.record({
      qty: fc.integer({ min: 1, max: 4 }),
      unit: fc.bigInt({ min: 1n, max: 300_000n }),
      cost: fc.bigInt({ min: 0n, max: 300_000n }),
      discountShare: fc.integer({ min: 0, max: 100 }),
      backShare: fc.integer({ min: 0, max: 100 }),
    });
    fc.assert(
      fc.property(
        fc.array(line, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 100 }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.integer({ min: 0, max: 100 }),
        fc.bigInt({ min: 0n, max: 40_000n }),
        fc.integer({ min: 0, max: 100 }),
        (raw, orderDiscountShare, delivery, advanceShare, chargeWanted, shortShare) => {
          const lines: TakebackLineState[] = raw.map((entry, index) => {
            const gross = entry.unit * BigInt(entry.qty);
            return {
              orderLineId: `00000000-0000-4000-8000-00000000000${index + 1}`,
              skuId: `sku-${index}`,
              qty: entry.qty,
              deliveredQty: entry.qty,
              returnedQty: 0,
              unitPricePoisha: poisha(entry.unit),
              lineDiscountPoisha: poisha((gross * BigInt(entry.discountShare)) / 400n),
              dispatchUnitCostPoisha: poisha(entry.cost),
            };
          });
          const back = raw
            .map((entry, index) => ({
              orderLineId: lines[index]?.orderLineId ?? '',
              qty: Math.floor((entry.qty * entry.backShare) / 100),
            }))
            .filter((entry) => entry.qty > 0);
          fc.pre(back.length > 0);

          const netLines = lines.reduce(
            (sum, entry) =>
              sum +
              BigInt(entry.unitPricePoisha) * BigInt(entry.qty) -
              BigInt(entry.lineDiscountPoisha ?? 0n),
            0n,
          );
          const orderDiscount = poisha((netLines * BigInt(orderDiscountShare)) / 100n);
          const advance = poisha(((netLines + delivery) * BigInt(advanceShare)) / 100n);

          const deliveredOf = (kept: (line: TakebackLineState) => number) => {
            // Nothing kept is nothing sold, as the receipt's own pricing treats it.
            if (lines.every((entry) => kept(entry) === 0)) {
              return { netItems: 0n, applied: 0n, cost: 0n };
            }
            const totals = computePartialDelivery({
              lines: lines.map((entry) => ({ ...entry, deliveredQty: kept(entry) })),
              orderDiscountPoisha: orderDiscount,
              deliveryChargePoisha: poisha(delivery),
            });
            const netItems = totals.deliveredNetItemsPoisha;
            const applied = applicableAdvance({
              netItemsPoisha: netItems,
              deliveryChargePoisha: poisha(delivery),
              creditPoisha: advance,
            }).appliedPoisha;
            const cost = lines.reduce(
              (sum, entry) => sum + BigInt(entry.dispatchUnitCostPoisha) * BigInt(kept(entry)),
              0n,
            );
            return { netItems, applied, cost };
          };
          const deliver = (
            input: { netItems: bigint; applied: bigint; cost: bigint },
            collected: bigint,
          ) =>
            orderDeliveredDraft({
              orderId: ORDER_ID,
              occurredAt: AT,
              partial: false,
              courierReceivable: A.courierReceivable,
              courierId: COURIER_ID,
              salesRevenue: A.salesRevenue,
              deliveryIncome: A.deliveryIncome,
              cogs: A.cogs,
              goodsInTransit: A.goodsInTransit,
              customerAdvance: A.customerAdvance,
              salesDiscounts: A.salesDiscounts,
              netItemsPoisha: poisha(input.netItems),
              deliveryChargePoisha: poisha(delivery),
              advanceAppliedPoisha: poisha(input.applied),
              collectedPoisha: poisha(collected),
              costPoisha: poisha(input.cost),
              differenceReason: 'kept pieces only',
              branchId: null,
              memo: null,
            });

          const all = deliveredOf((entry) => entry.qty);
          const due = all.netItems + delivery - all.applied;
          // D-1060: the rider may have collected less than the COD (any share of it, up to all).
          const short = (due * BigInt(shortShare)) / 100n;
          const collected = due - short;
          fc.pre(all.netItems + delivery > 0n || all.cost > 0n);
          const delivered = deliver(all, collected);

          const got = receiveTakeback({
            lines,
            takeback: back,
            received: back,
            orderDiscountPoisha: orderDiscount,
            chargePoisha: poisha(chargeWanted),
            collectionDifferencePoisha: poisha(net([delivered], 'sales_discounts')),
          });
          fc.pre(got.valuePoisha > 0n || got.costPoisha > 0n);
          const received = receipt({
            value: got.valuePoisha,
            charge: got.chargePoisha,
            cost: got.costPoisha,
            share: got.collectionSharePoisha,
          });
          validateJournalDraft(received);
          const books = [delivered, received];

          const keptBy = new Map(back.map((entry) => [entry.orderLineId, entry.qty]));
          const kept = deliveredOf((entry) => entry.qty - (keptBy.get(entry.orderLineId) ?? 0));

          // Sales and their cost: as if only the kept pieces had been sold.
          expect(net(books, 'sales_revenue')).toBe(0n - BigInt(kept.netItems));
          expect(net(books, 'cogs')).toBe(kept.cost);
          // The rider's collection, as it was.
          expect(net(books, 'courier_receivable')).toBe(collected);
          // The delivery charge, and the return's charge on top.
          expect(net(books, 'delivery_charge_income')).toBe(-(delivery + got.chargePoisha));
          // The advance applied stays applied; what the buyer is owed is added to Customer advance.
          expect(net(books, 'customer_advance')).toBe(all.applied - got.owedPoisha);
          // The pieces back on the shelf at what they left at.
          expect(net(books, 'inventory') + net(books, 'goods_in_transit')).toBe(
            got.costPoisha - all.cost,
          );
          // The shortfall is the delivery's; the receipt takes back the returned pieces' share.
          expect(net(books, 'sales_discounts')).toBe(short - got.collectionSharePoisha);
          // Never owed more than the buyer paid for the pieces: their value less their share.
          expect(got.owedPoisha + got.chargePoisha).toBe(
            got.valuePoisha - got.collectionSharePoisha,
          );
          if (got.allBack && short <= got.valuePoisha) {
            expect(net(books, 'sales_discounts')).toBe(0n);
          }
        },
      ),
    );
  });
});

describe('buyerRefundDraft (D-1055)', () => {
  const refund = (amount: bigint, wallet: PostingAccount = A.bkash) =>
    buyerRefundDraft({
      refundId: REFUND_ID,
      occurredAt: AT,
      customerAdvance: A.customerAdvance,
      wallet,
      amountPoisha: poisha(amount),
      branchId: null,
      memo: 'Refund of a return',
    });

  it('worked example: Tk 470 of credit sent back by bKash', () => {
    const draft = refund(47_000n);
    validateJournalDraft(draft);
    expect(draft.idempotencyKey).toBe(`buyer_refund:${REFUND_ID}:paid`);
    expect(draft.sourceType).toBe('buyer_refund');
    expect(draft.businessDate).toBe('2026-12-08');
    expect(net([draft], 'customer_advance')).toBe(47_000n);
    expect(net([draft], 'wallet_bkash')).toBe(-47_000n);
  });

  it('refuses nothing, and an account that is not a wallet', () => {
    expect(() => refund(0n)).toThrow(/positive/);
    expect(() => refund(10n, A.otherPayable)).toThrow(/wallet/);
  });

  it('balances for any amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10_000_000_000n }), (amount) => {
        const draft = refund(amount);
        validateJournalDraft(draft);
        return balanced(draft);
      }),
    );
  });
});
