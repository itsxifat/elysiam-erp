import { describe, expect, it, vi } from 'vitest';

import type { StockGroupRow } from './api.js';
import {
  chosenSort,
  drillInto,
  exploreParams,
  exploreSearchSchema,
  visibleRows,
} from './explore-search.js';

const ID = '0a000000-0000-4000-8000-000000000001';
const row = (key: string, patch: Partial<StockGroupRow> = {}): StockGroupRow =>
  ({ key, id: key, parentKey: null, own: false, productId: null, ...patch }) as StockGroupRow;

describe('the detailed stock view’s URL (D-1076)', () => {
  it('opens by category over the last thirty days', () => {
    expect(exploreSearchSchema.parse({})).toMatchObject({
      by: 'category',
      show: 'available',
      days: '30',
      page: 1,
    });
  });

  it('falls back on anything it does not know rather than breaking the page', () => {
    const search = exploreSearchSchema.parse({
      by: 'colour',
      across: 'product',
      state: 'lots',
      days: 12,
      category: 'shirts',
      sort: 'onHand',
      page: -4,
    });
    expect(search).toMatchObject({ by: 'category', days: '30', page: 1 });
    expect([search.across, search.state, search.category, search.sort]).toEqual(
      Array(4).fill(undefined),
    );
  });

  it('reads the numbers a router makes of a barcode and the days', () => {
    const search = exploreSearchSchema.parse({ q: 890123456789, days: 90 });
    expect(search).toMatchObject({ q: '890123456789', days: '90' });
  });

  it('asks the server for categories whole, and anything else a page at a time', () => {
    const search = exploreSearchSchema.parse({ category: ID, page: 3 });
    expect(exploreParams(search)).toMatchObject({ categoryId: ID, page: undefined });
    expect(exploreParams({ ...search, by: 'product' })).toMatchObject({ page: 3 });
  });

  it('shows the most pieces first as the sort in force, and none for sizes', () => {
    const search = exploreSearchSchema.parse({});
    expect(chosenSort(search)).toBe('onHand:desc');
    expect(chosenSort({ ...search, by: `attribute:${ID}` })).toBeUndefined();
    expect(chosenSort({ ...search, sort: 'out:desc' })).toBe('out:desc');
  });
});

describe('looking inside a row', () => {
  const into = (by: string, patch: Partial<StockGroupRow> = {}) => {
    const open = vi.fn();
    drillInto(exploreSearchSchema.parse({ by, across: 'location' }), row(ID, patch), open)?.();
    return open.mock.calls[0]?.[0] as unknown;
  };

  it('goes from a category to its products, a product to its variants, and so on', () => {
    expect(into('category')).toMatchObject({ category: ID, by: 'product' });
    expect(into('product')).toMatchObject({ product: ID, by: 'variant' });
    expect(into(`attribute:${ID}`)).toMatchObject({ value: ID, by: 'product' });
    // One location split by location says nothing: the split goes.
    expect(into('location')).toMatchObject({ location: ID, by: 'category', across: undefined });
  });

  it('stops where there is nothing further in', () => {
    expect(into('variant')).toBeUndefined();
    expect(into('category', { id: null })).toBeUndefined();
    expect(into('category', { own: true })).toBeUndefined();
  });
});

describe('the tree', () => {
  const rows = [
    row('men'),
    row('shirts', { parentKey: 'men' }),
    row('half', { parentKey: 'shirts' }),
    row('women'),
  ];
  const keys = (open: string[]) => visibleRows(rows, new Set(open)).rows.map((entry) => entry.key);

  it('shows a row only while every category above it is open', () => {
    expect(keys([])).toEqual(['men', 'women']);
    expect(keys(['men'])).toEqual(['men', 'shirts', 'women']);
    expect(keys(['men', 'shirts'])).toEqual(['men', 'shirts', 'half', 'women']);
    // Open under a closed parent stays hidden with it.
    expect(keys(['shirts'])).toEqual(['men', 'women']);
  });
});
