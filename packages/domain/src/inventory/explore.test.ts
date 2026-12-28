import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  daysOfStock,
  exploreStock,
  NO_GROUP,
  STOCK_STATES,
  type StockDimension,
  type StockExploreInput,
  type StockFigures,
  type StockPlace,
  type StockVariant,
} from './explore.js';

/** The detailed stock view (D-1076): grouping, counting, the quick filters and the split. */

const SIZE = 'attr-size';
const SIZES = ['S', 'M', 'L'].map((label) => ({ id: `size-${label}`, label }));
const LOCATIONS = [
  { id: 'hub', label: 'Hub', detail: 'WH' },
  { id: 'shop', label: 'Showroom', detail: 'SR' },
  { id: 'transit', label: 'In transit', detail: 'TR' },
];
/** Men → Shirts → Half shirts, and Women on its own. */
const CATEGORIES = [
  { id: 'men', parentId: null, name: 'Men' },
  { id: 'shirts', parentId: 'men', name: 'Shirts' },
  { id: 'half', parentId: 'shirts', name: 'Half shirts' },
  { id: 'women', parentId: null, name: 'Women' },
];

function variant(skuId: string, patch: Partial<StockVariant> = {}): StockVariant {
  return {
    skuId,
    code: skuId.toUpperCase(),
    label: '',
    productId: `p-${skuId}`,
    productName: `Product ${skuId}`,
    categoryId: null,
    onSale: true,
    pricePoisha: 100_000n,
    values: new Map(),
    ...patch,
  };
}

function place(skuId: string, locationId: string, patch: Partial<StockPlace> = {}): StockPlace {
  return {
    skuId,
    locationId,
    sellable: locationId !== 'transit',
    onHand: 0,
    reserved: 0,
    reorderLevel: 0,
    wacPoisha: 40_000n,
    sold: 0,
    returned: 0,
    lastSoldOn: null,
    ...patch,
  };
}

function explore(patch: Partial<StockExploreInput>) {
  return exploreStock({
    variants: [],
    places: [],
    locations: LOCATIONS,
    categories: CATEGORIES,
    attributeValues: new Map([[SIZE, SIZES]]),
    by: { kind: 'category' },
    across: null,
    state: null,
    heldOnly: false,
    days: 30,
    sort: null,
    page: 1,
    pageSize: 100,
    ...patch,
  });
}

const shape = (rows: ReturnType<typeof explore>['rows']) =>
  rows.map((row) => [row.key, row.depth, row.figures.onHand, row.hasChildren]);

describe('by category', () => {
  const variants = [
    variant('a', { categoryId: 'half' }),
    variant('b', { categoryId: 'shirts' }),
    variant('c', { categoryId: 'women' }),
    variant('d'),
  ];
  const places = [
    place('a', 'hub', { onHand: 5 }),
    place('b', 'hub', { onHand: 3 }),
    place('c', 'shop', { onHand: 20 }),
    place('d', 'hub', { onHand: 1 }),
  ];

  it('counts everything below a category in it, and lists its own products beside them', () => {
    const { rows, total, rowsTotal } = explore({ variants, places });
    expect(shape(rows)).toEqual([
      ['women', 0, 20, false],
      ['men', 0, 8, true],
      ['shirts', 1, 8, true],
      ['half', 2, 5, false],
      ['shirts:own', 2, 3, false],
      [NO_GROUP, 0, 1, false],
    ]);
    expect(rowsTotal).toBe(6);
    expect(total.onHand).toBe(29);
    expect(rows.find((row) => row.key === 'shirts:own')).toMatchObject({ id: 'shirts', own: true });
    expect(rows.find((row) => row.key === 'women')?.shareBps).toBe(6897);
  });

  it('puts a chosen category at the top when only its branch is given', () => {
    const branch = CATEGORIES.filter((category) => ['shirts', 'half'].includes(category.id));
    const { rows } = explore({ variants: variants.slice(0, 2), places, categories: branch });
    expect(shape(rows)).toEqual([
      ['shirts', 0, 8, true],
      ['half', 1, 5, false],
      ['shirts:own', 1, 3, false],
    ]);
  });

  it('leaves out a category that holds no product at all', () => {
    expect(explore({ variants: [variants[2]!], places }).rows.map((row) => row.key)).toEqual([
      'women',
    ]);
  });
});

describe('what counts', () => {
  it('keeps on hand, reserved, available and what cannot be sold apart', () => {
    const { total } = explore({
      variants: [variant('a')],
      places: [
        place('a', 'hub', { onHand: 10, reserved: 4 }),
        place('a', 'shop', { onHand: 2 }),
        place('a', 'transit', { onHand: 3 }),
      ],
    });
    expect(total).toMatchObject({
      variants: 1,
      products: 1,
      onHand: 15,
      reserved: 4,
      available: 8,
      unsellable: 3,
      stockValuePoisha: 600_000n,
      retailValuePoisha: 1_500_000n,
    });
  });

  it('calls a variant on sale with nothing to sell out, stocked before or never', () => {
    const { total } = explore({
      variants: [variant('never'), variant('gone'), variant('promised'), variant('there')],
      places: [
        place('gone', 'hub'),
        place('promised', 'hub', { onHand: 2, reserved: 2 }),
        place('there', 'hub', { onHand: 1 }),
      ],
    });
    expect(total).toMatchObject({ variants: 4, inStock: 1, out: 3, low: 0 });
  });

  it('counts a variant no longer on sale only while it is held, and never as out', () => {
    const { total } = explore({
      variants: [
        variant('archived', { onSale: false }),
        variant('left', { onSale: false }),
        variant('held', { onSale: false }),
      ],
      places: [place('left', 'hub'), place('held', 'hub', { onHand: 2, reserved: 2 })],
    });
    expect(total).toMatchObject({ variants: 1, onHand: 2, out: 0, inStock: 0 });
  });

  it('leaves a variant a chosen location never held out of that location', () => {
    const variants = [variant('a'), variant('b')];
    const places = [place('a', 'shop')];
    expect(explore({ variants, places, heldOnly: true }).total).toMatchObject({
      variants: 1,
      out: 1,
    });
    expect(explore({ variants, places }).total).toMatchObject({ variants: 2, out: 2 });
  });
});

describe('the quick filters', () => {
  const variants = ['plenty', 'low', 'out', 'soon', 'idle'].map((id) => variant(id));
  const places = [
    place('plenty', 'hub', { onHand: 100, sold: 30, returned: 0 }),
    place('low', 'hub', { onHand: 40, reorderLevel: 50, sold: 1 }),
    place('out', 'hub', { sold: 9 }),
    // 10 left at (30 − 9) a month: gone in 14 days.
    place('soon', 'hub', { onHand: 10, sold: 30, returned: 9 }),
    place('idle', 'hub', { onHand: 7, returned: 2 }),
  ];
  const keys = (state: (typeof STOCK_STATES)[number]) =>
    explore({ variants, places, by: { kind: 'variant' }, state })
      .rows.map((row) => row.key)
      .sort();

  it('finds what is in stock, low, out, running out and not selling', () => {
    expect(keys('in')).toEqual(['idle', 'low', 'plenty', 'soon']);
    expect(keys('low')).toEqual(['low']);
    expect(keys('out')).toEqual(['out']);
    expect(keys('soon')).toEqual(['soon']);
    expect(keys('idle')).toEqual(['idle']);
  });

  it('works out the days of stock from what left for good', () => {
    expect(daysOfStock(10, 21, 30)).toBe(14);
    expect(daysOfStock(10, 0, 30)).toBeNull();
    expect(daysOfStock(10, -3, 30)).toBeNull();
    expect(daysOfStock(0, 5, 30)).toBe(0);
  });
});

describe('order and pages', () => {
  const variants = ['a', 'b', 'c'].map((id) => variant(id));
  const places = [
    place('a', 'hub', { onHand: 1, sold: 1 }),
    place('b', 'hub', { onHand: 9 }),
    place('c', 'hub', { onHand: 4, sold: 4 }),
  ];
  const by: StockDimension = { kind: 'product' };
  const order = (patch: Partial<StockExploreInput>) =>
    explore({ variants, places, by, ...patch }).rows.map((row) => row.skuId);

  it('shows the most pieces first unless asked otherwise, a page at a time', () => {
    expect(order({})).toEqual(['b', 'c', 'a']);
    expect(order({ sort: { by: 'label', direction: 'asc' } })).toEqual(['a', 'b', 'c']);
    expect(order({ sort: { by: 'label', direction: 'desc' } })).toEqual(['c', 'b', 'a']);
    const second = explore({ variants, places, by, page: 2, pageSize: 2 });
    expect(second.rows.map((row) => row.skuId)).toEqual(['a']);
    expect(second.rowsTotal).toBe(3);
  });

  it('puts what has no days of stock last, whichever way it is sorted', () => {
    expect(order({ sort: { by: 'daysLeft', direction: 'asc' } })).toEqual(['a', 'c', 'b']);
    expect(order({ sort: { by: 'daysLeft', direction: 'desc' } }).at(-1)).toBe('b');
  });

  it('keeps sizes in their own order', () => {
    const sized = [
      variant('l', { values: new Map([[SIZE, 'size-L']]) }),
      variant('s', { values: new Map([[SIZE, 'size-S']]) }),
      variant('plain'),
    ];
    const { rows } = explore({
      variants: sized,
      places: [place('l', 'hub', { onHand: 50 }), place('plain', 'hub', { onHand: 2 })],
      by: { kind: 'attribute', attributeId: SIZE },
    });
    expect(rows.map((row) => row.label)).toEqual(['S', 'L', null]);
  });
});

describe('damaged and in transit', () => {
  const places = [
    place('a', 'hub', { onHand: 10, sold: 30 }),
    place('a', 'transit', { onHand: 15, returned: 15 }),
  ];

  it('is never “out” at a place nothing is sold from', () => {
    const { rows, total } = explore({
      variants: [variant('a')],
      places,
      by: { kind: 'location' },
    });
    expect(rows.map((row) => [row.key, row.figures.out])).toEqual([
      ['transit', 0],
      ['hub', 0],
    ]);
    expect(total.out).toBe(0);
    // Looked at on its own: what is there is listed, and is not out either.
    const there = { variants: [variant('a')], places: places.slice(1), heldOnly: true };
    expect(explore(there).total).toMatchObject({ onHand: 15, available: 0, out: 0 });
    expect(explore({ ...there, state: 'out' }).rows).toEqual([]);
    // All of it on the road: across the brand there is none to sell.
    expect(explore({ ...there, heldOnly: false }).total.out).toBe(1);
    // An empty showroom is out.
    const empty = { places: [place('a', 'shop')], heldOnly: true };
    expect(explore({ ...there, ...empty }).total.out).toBe(1);
  });

  it('does not count a piece that came back damaged as one to sell again', () => {
    const answer = explore({ variants: [variant('a')], places, state: 'soon' });
    // 10 to sell at 30 a month: 10 days, whatever came back broken.
    expect(answer.total).toMatchObject({ sold: 30, returned: 15, daysLeft: 10 });
    expect(answer.rows).toHaveLength(1);
    const resold = explore({
      variants: [variant('a')],
      places: [place('a', 'hub', { onHand: 10, sold: 30, returned: 15 })],
    });
    expect(resold.total.daysLeft).toBe(20);
  });
});

describe('split across', () => {
  it('shows each category’s pieces by size, only the sizes there are', () => {
    const { rows, columns, totalCells } = explore({
      variants: [
        variant('s', { categoryId: 'men', values: new Map([[SIZE, 'size-S']]) }),
        variant('l', { categoryId: 'men', values: new Map([[SIZE, 'size-L']]) }),
        variant('w', { categoryId: 'women' }),
      ],
      places: [
        place('s', 'hub', { onHand: 3, reserved: 1, sold: 2 }),
        place('l', 'hub', { onHand: 4 }),
        place('l', 'transit', { onHand: 1 }),
        place('w', 'hub', { onHand: 6 }),
      ],
      across: { kind: 'attribute', attributeId: SIZE },
    });
    expect(columns).toEqual([
      { key: 'size-S', label: 'S', sellable: true },
      { key: 'size-L', label: 'L', sellable: true },
      { key: NO_GROUP, label: null, sellable: true },
    ]);
    expect(rows.find((row) => row.key === 'men')?.cells).toEqual({
      'size-S': { onHand: 3, available: 2, sold: 2 },
      'size-L': { onHand: 5, available: 4, sold: 0 },
    });
    expect(totalCells[NO_GROUP]).toEqual({ onHand: 6, available: 6, sold: 0 });
  });

  it('says which locations nothing is sold from', () => {
    const { columns, totalCells } = explore({
      variants: [variant('a')],
      places: [place('a', 'hub', { onHand: 2 }), place('a', 'transit', { onHand: 1 })],
      across: { kind: 'location' },
    });
    expect(columns.map((column) => [column.key, column.sellable])).toEqual([
      ['hub', true],
      ['transit', false],
    ]);
    expect(totalCells.transit).toEqual({ onHand: 1, available: 0, sold: 0 });
  });

  it('does not split a view by what it is already grouped by', () => {
    const { columns } = explore({
      variants: [variant('a')],
      places: [place('a', 'hub', { onHand: 1 })],
      by: { kind: 'location' },
      across: { kind: 'location' },
    });
    expect(columns).toEqual([]);
  });
});

describe('any stock at all', () => {
  const arbitrary = fc
    .array(
      fc.record({
        category: fc.constantFrom('men', 'shirts', 'half', 'women', null),
        product: fc.integer({ min: 0, max: 4 }),
        size: fc.constantFrom('S', 'M', 'L', null),
        onSale: fc.boolean(),
        price: fc.bigInt({ min: 0n, max: 10_000_000n }),
        places: fc.uniqueArray(
          fc.record({
            locationId: fc.constantFrom('hub', 'shop', 'transit'),
            onHand: fc.nat(500),
            reservedPart: fc.nat(100),
            reorderLevel: fc.nat(20),
            wacPoisha: fc.bigInt({ min: 0n, max: 5_000_000n }),
            sold: fc.nat(60),
            returned: fc.nat(30),
          }),
          { selector: (entry) => entry.locationId, maxLength: 3 },
        ),
      }),
      { maxLength: 25 },
    )
    .map((entries) => ({
      variants: entries.map((entry, index) =>
        variant(`v${String(index)}`, {
          productId: `p${String(entry.product)}`,
          productName: `Product ${String(entry.product)}`,
          categoryId: entry.category,
          onSale: entry.onSale,
          pricePoisha: entry.price,
          values: entry.size === null ? new Map() : new Map([[SIZE, `size-${entry.size}`]]),
        }),
      ),
      places: entries.flatMap((entry, index) =>
        entry.places.map(({ reservedPart, ...rest }) =>
          place(`v${String(index)}`, rest.locationId, {
            ...rest,
            reserved: Math.floor((rest.onHand * reservedPart) / 100),
          }),
        ),
      ),
    }));
  const ADDITIVE = [
    'onHand',
    'reserved',
    'unsellable',
    'available',
    'sold',
    'returned',
    'stockValuePoisha',
    'retailValuePoisha',
  ] as const satisfies readonly (keyof StockFigures)[];
  const sum = (
    rows: readonly { readonly figures: StockFigures }[],
    key: (typeof ADDITIVE)[number],
  ) => rows.reduce((so, row) => so + BigInt(row.figures[key]), 0n);

  it('adds up to the same total however it is grouped, filtered or split', () => {
    const dimensions: readonly StockDimension[] = [
      { kind: 'category' },
      { kind: 'product' },
      { kind: 'variant' },
      { kind: 'location' },
      { kind: 'attribute', attributeId: SIZE },
    ];
    fc.assert(
      fc.property(
        arbitrary,
        fc.constantFrom(...dimensions),
        fc.constantFrom(null, ...STOCK_STATES),
        ({ variants, places }, by, state) => {
          const answer = explore({
            variants,
            places,
            by,
            state,
            across: { kind: 'attribute', attributeId: SIZE },
          });
          const top = answer.rows.filter((row) => row.depth === 0);
          for (const key of ADDITIVE) {
            expect(sum(top, key), key).toBe(BigInt(answer.total[key]));
          }
          const { total } = answer;
          expect(total.onHand).toBe(total.reserved + total.available + total.unsellable);
          expect(total.unsellable).toBeGreaterThanOrEqual(0);
          for (const row of answer.rows) {
            if (answer.columns.length === 0) continue;
            const split = Object.values(row.cells).reduce((so, cell) => so + cell.onHand, 0);
            expect(split).toBe(row.figures.onHand);
          }
        },
      ),
    );
  });

  it('makes every category the sum of the rows under it', () => {
    fc.assert(
      fc.property(arbitrary, ({ variants, places }) => {
        const { rows } = explore({ variants, places });
        for (const parent of rows.filter((row) => row.hasChildren)) {
          const under = rows.filter((row) => row.parentKey === parent.key);
          for (const key of [...ADDITIVE, 'variants', 'out', 'low', 'inStock'] as const) {
            expect(
              under.reduce((so, row) => so + BigInt(row.figures[key]), 0n),
              `${parent.key} ${key}`,
            ).toBe(BigInt(parent.figures[key]));
          }
        }
      }),
    );
  });
});
