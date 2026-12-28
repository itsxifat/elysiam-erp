import { availableQty, isBelowReorderLevel } from './levels.js';

/**
 * The detailed stock view (D-1076): what the brand holds, grouped any way a person wants to look
 * at it. By category (each with everything below it), product, variant, location or any
 * attribute (a size, a colour), optionally split across the locations or an attribute's values,
 * and narrowed to what is out, low, running out or not selling.
 *
 * Pure: the caller reads the variants and what each location holds of them, and this groups,
 * counts, sorts and pages. Quantities and money add up; variants and products are counted, so a
 * variant held at two locations is one variant in the total and one in each location's row.
 *
 * Two words are kept apart throughout. **On hand** is every piece the books count, wherever it
 * is, so it agrees with the Stock page and with 1300 Inventory. **Available** is what can be sold
 * now: on hand at a warehouse or a showroom, less what orders have reserved. The pieces between
 * the two that no order holds are damaged or in transit, and are said to be (`unsellable`).
 */

export type StockDimension =
  | { readonly kind: 'category' | 'product' | 'variant' | 'location' }
  | { readonly kind: 'attribute'; readonly attributeId: string };

export type StockSplit = Extract<StockDimension, { kind: 'attribute' }> | { kind: 'location' };

/** What a variant's stock is like: the view's quick filters. */
export const STOCK_STATES = ['in', 'low', 'out', 'soon', 'idle'] as const;
export type StockState = (typeof STOCK_STATES)[number];

/** "Running out": at the pace of the chosen days, gone within this many. */
export const RUNNING_OUT_DAYS = 14;

export const STOCK_EXPLORE_SORTS = [
  'label',
  'variants',
  'onHand',
  'reserved',
  'available',
  'low',
  'out',
  'sold',
  'returned',
  'daysLeft',
  'stockValuePoisha',
  'retailValuePoisha',
] as const;
export type StockExploreSort = (typeof STOCK_EXPLORE_SORTS)[number];

export interface StockVariant {
  readonly skuId: string;
  readonly code: string;
  /** Size, colour… as one label; empty for a plain product. */
  readonly label: string;
  readonly productId: string;
  readonly productName: string;
  readonly categoryId: string | null;
  /** The variant and its product are both active. One that is not counts only while it is held. */
  readonly onSale: boolean;
  readonly pricePoisha: bigint;
  /** The variant's value of each attribute it has: attribute id to value id. */
  readonly values: ReadonlyMap<string, string>;
}

/** What one location holds of one variant, and what left and came back there in the window. */
export interface StockPlace {
  readonly skuId: string;
  readonly locationId: string;
  /** A warehouse or a showroom; false for damaged and in transit. */
  readonly sellable: boolean;
  readonly onHand: number;
  readonly reserved: number;
  readonly reorderLevel: number;
  readonly wacPoisha: bigint;
  readonly sold: number;
  readonly returned: number;
  /** `YYYY-MM-DD`, or null when it did not sell here in the time looked at. */
  readonly lastSoldOn: string | null;
}

export interface StockCategoryNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
}

export interface StockNamed {
  readonly id: string;
  readonly label: string;
  readonly detail?: string | null;
}

export interface StockExploreInput {
  readonly variants: readonly StockVariant[];
  readonly places: readonly StockPlace[];
  /** In the order they are shown. */
  readonly locations: readonly StockNamed[];
  /** Every category of the brand, in the order they are shown. */
  readonly categories: readonly StockCategoryNode[];
  /** Each attribute's values, in the order they are shown (S before M before L). */
  readonly attributeValues: ReadonlyMap<string, readonly StockNamed[]>;
  readonly by: StockDimension;
  readonly across: StockSplit | null;
  readonly state: StockState | null;
  /** One location was chosen: a variant it never held is not its concern, not "out" there. */
  readonly heldOnly: boolean;
  /** The days `sold` and `returned` cover. */
  readonly days: number;
  readonly sort: { readonly by: StockExploreSort; readonly direction: 'asc' | 'desc' } | null;
  readonly page: number;
  readonly pageSize: number;
}

export interface StockFigures {
  readonly products: number;
  readonly variants: number;
  /** Variants with a piece to sell; `low` are among them, `out` are on sale with none. */
  readonly inStock: number;
  readonly low: number;
  readonly out: number;
  readonly onHand: number;
  readonly reserved: number;
  /** Damaged or in transit, and promised to nobody. */
  readonly unsellable: number;
  readonly available: number;
  readonly sold: number;
  readonly returned: number;
  /** Days until the available pieces are gone at the window's net pace; null when none left net. */
  readonly daysLeft: number | null;
  readonly lastSoldOn: string | null;
  readonly stockValuePoisha: bigint;
  readonly retailValuePoisha: bigint;
}

export interface StockCell {
  readonly onHand: number;
  readonly available: number;
  readonly sold: number;
}

/** Variants with no category, or no value of the attribute. */
export const NO_GROUP = 'none';

export interface StockGroupRow {
  /** Unique in the answer: the group's id, `none`, or `<category>:own`. */
  readonly key: string;
  /** The category, product, variant, location or value; null for `none`. */
  readonly id: string | null;
  /** Null for `none`: the screen says it in words. */
  readonly label: string | null;
  readonly detail: string | null;
  /** Categories only: how deep, under which row, and whether rows sit under this one. */
  readonly depth: number;
  readonly parentKey: string | null;
  readonly hasChildren: boolean;
  /** A category's own products, beside its sub-categories. */
  readonly own: boolean;
  /** A variant to picture the row with, for a product or a variant. */
  readonly skuId: string | null;
  readonly productId: string | null;
  readonly figures: StockFigures;
  /** This row's part of all the pieces on hand, in hundredths of a percent. */
  readonly shareBps: number;
  readonly cells: Readonly<Record<string, StockCell>>;
}

export interface StockColumn {
  readonly key: string;
  readonly label: string | null;
  /** False for a location nothing is sold from: damaged, in transit. */
  readonly sellable: boolean;
}

export interface StockExploreResult {
  readonly total: StockFigures;
  readonly totalCells: Readonly<Record<string, StockCell>>;
  /** The split's columns that hold anything, in their own order. */
  readonly columns: readonly StockColumn[];
  readonly rows: readonly StockGroupRow[];
  /** All the rows there are; categories come whole, everything else a page at a time. */
  readonly rowsTotal: number;
}

/** Days until `available` is gone when `net` pieces left in `days`; null when none did. */
export function daysOfStock(available: number, net: number, days: number): number | null {
  if (net <= 0) return null;
  return Math.floor((Math.max(available, 0) * days) / net);
}

interface VariantStanding {
  readonly available: number;
  readonly onHand: number;
  readonly reserved: number;
  readonly sold: number;
  readonly returned: number;
  /** Sold less what came back to be sold again: a piece that came back damaged is gone too. */
  readonly gone: number;
  readonly low: boolean;
  readonly inStock: boolean;
  readonly out: boolean;
}

/**
 * One variant over some of its places. `here` when the question is about one location: a variant
 * is not "out" at a place nothing is ever sold from (damaged, in transit). Across the brand it is,
 * when that is all there is of it.
 */
function standing({ variant, places, here }: Held): VariantStanding {
  let available = 0;
  let onHand = 0;
  let reserved = 0;
  let sold = 0;
  let returned = 0;
  let gone = 0;
  let below = false;
  for (const place of places) {
    onHand += place.onHand;
    reserved += place.reserved;
    sold += place.sold;
    returned += place.returned;
    gone += place.sold;
    if (!place.sellable) continue;
    gone -= place.returned;
    available += availableQty(place);
    if (isBelowReorderLevel(place, place.reorderLevel)) below = true;
  }
  const inStock = available > 0;
  const sellsHere = !here || places.some((place) => place.sellable);
  return {
    available,
    onHand,
    reserved,
    sold,
    returned,
    gone,
    inStock,
    low: inStock && below,
    out: !inStock && variant.onSale && sellsHere,
  };
}

function inState(at: VariantStanding, state: StockState, days: number): boolean {
  switch (state) {
    case 'in':
      return at.inStock;
    case 'low':
      return at.low;
    case 'out':
      return at.out;
    case 'soon': {
      const left = daysOfStock(at.available, at.gone, days);
      return at.inStock && left !== null && left <= RUNNING_OUT_DAYS;
    }
    case 'idle':
      return at.inStock && at.sold === 0;
  }
}

/** A row's running figures. */
class Tally {
  private readonly products = new Set<string>();
  private variants = 0;
  private inStock = 0;
  private low = 0;
  private out = 0;
  private onHand = 0;
  private reserved = 0;
  private available = 0;
  private sold = 0;
  private returned = 0;
  private gone = 0;
  private lastSoldOn: string | null = null;
  private stockValue = 0n;
  private retailValue = 0n;
  private readonly cellsByKey = new Map<
    string,
    { onHand: number; available: number; sold: number }
  >();

  add(held: Held): void {
    const { variant, places } = held;
    const at = standing(held);
    this.products.add(variant.productId);
    this.variants += 1;
    if (at.inStock) this.inStock += 1;
    if (at.low) this.low += 1;
    if (at.out) this.out += 1;
    this.onHand += at.onHand;
    this.reserved += at.reserved;
    this.available += at.available;
    this.sold += at.sold;
    this.returned += at.returned;
    this.gone += at.gone;
    this.retailValue += variant.pricePoisha * BigInt(at.onHand);
    for (const place of places) {
      this.stockValue += place.wacPoisha * BigInt(place.onHand);
      if (place.lastSoldOn !== null && (this.lastSoldOn ?? '') < place.lastSoldOn) {
        this.lastSoldOn = place.lastSoldOn;
      }
    }
  }

  addCell(key: string, place: StockPlace): void {
    const cell = this.cellsByKey.get(key) ?? { onHand: 0, available: 0, sold: 0 };
    cell.onHand += place.onHand;
    cell.sold += place.sold;
    if (place.sellable) cell.available += availableQty(place);
    this.cellsByKey.set(key, cell);
  }

  cells(): Record<string, StockCell> {
    return Object.fromEntries(this.cellsByKey);
  }

  figures(days: number): StockFigures {
    return {
      products: this.products.size,
      variants: this.variants,
      inStock: this.inStock,
      low: this.low,
      out: this.out,
      onHand: this.onHand,
      reserved: this.reserved,
      unsellable: this.onHand - this.reserved - this.available,
      available: this.available,
      sold: this.sold,
      returned: this.returned,
      daysLeft: daysOfStock(this.available, this.gone, days),
      lastSoldOn: this.lastSoldOn,
      stockValuePoisha: this.stockValue,
      retailValuePoisha: this.retailValue,
    };
  }
}

interface Held {
  readonly variant: StockVariant;
  readonly places: readonly StockPlace[];
  /** These places are one location, looked at on its own. */
  readonly here: boolean;
}

/** The variants the view is about, each with what its locations hold. */
function selected(input: StockExploreInput): Held[] {
  const bySku = new Map<string, StockPlace[]>();
  for (const place of input.places) {
    const list = bySku.get(place.skuId);
    if (list === undefined) bySku.set(place.skuId, [place]);
    else list.push(place);
  }
  const held: Held[] = [];
  for (const variant of input.variants) {
    const places = bySku.get(variant.skuId) ?? [];
    if (input.heldOnly && places.length === 0) continue;
    const item: Held = { variant, places, here: input.heldOnly };
    const at = standing(item);
    if (!variant.onSale && at.onHand === 0 && at.reserved === 0) continue;
    if (input.state !== null && !inState(at, input.state, input.days)) continue;
    held.push(item);
  }
  return held;
}

/** Which column of the split a variant's place falls in. */
function columnOf(across: StockSplit, variant: StockVariant, place: StockPlace): string {
  return across.kind === 'location'
    ? place.locationId
    : (variant.values.get(across.attributeId) ?? NO_GROUP);
}

export function exploreStock(input: StockExploreInput): StockExploreResult {
  const held = selected(input);
  const across = sameDimension(input.by, input.across) ? null : input.across;
  const total = new Tally();
  const groups = new Map<string, Tally>();
  const members = new Map<string, StockVariant>();

  const put = (key: string, item: Held) => {
    const { variant, places } = item;
    let tally = groups.get(key);
    if (tally === undefined) {
      tally = new Tally();
      groups.set(key, tally);
      members.set(key, variant);
    }
    tally.add(item);
    if (across !== null) {
      for (const place of places) tally.addCell(columnOf(across, variant, place), place);
    }
  };

  const tree = input.by.kind === 'category' ? categoryTree(input.categories) : null;
  for (const item of held) {
    const { variant, places } = item;
    total.add(item);
    if (across !== null) {
      for (const place of places) total.addCell(columnOf(across, variant, place), place);
    }
    switch (input.by.kind) {
      case 'category':
        for (const key of tree?.keysFor(variant.categoryId) ?? []) put(key, item);
        break;
      case 'product':
        put(variant.productId, item);
        break;
      case 'variant':
        put(variant.skuId, item);
        break;
      case 'location':
        // Each location is its own row, so the variant stands there by what is held there.
        for (const place of places) {
          put(place.locationId, { variant, places: [place], here: true });
        }
        break;
      case 'attribute':
        put(variant.values.get(input.by.attributeId) ?? NO_GROUP, item);
        break;
    }
  }

  const totals = total.figures(input.days);
  const share = (onHand: number) =>
    totals.onHand === 0 ? 0 : Math.round((onHand * 10_000) / totals.onHand);
  const row = (
    key: string,
    names: Partial<Omit<StockGroupRow, 'key' | 'figures' | 'cells' | 'shareBps'>>,
  ): StockGroupRow | null => {
    const tally = groups.get(key);
    if (tally === undefined) return null;
    const figures = tally.figures(input.days);
    return {
      key,
      id: key === NO_GROUP ? null : key,
      label: null,
      detail: null,
      depth: 0,
      parentKey: null,
      hasChildren: false,
      own: false,
      skuId: null,
      productId: null,
      ...names,
      figures,
      shareBps: share(figures.onHand),
      cells: tally.cells(),
    };
  };

  const compare = comparator(input.sort, input.by.kind === 'attribute');
  let rows: StockGroupRow[];
  let page: readonly StockGroupRow[];
  if (tree !== null) {
    rows = tree.rows(row, compare);
    page = rows;
  } else {
    const present = (list: readonly StockNamed[]) =>
      [...list, { id: NO_GROUP, label: '' }].flatMap((entry) => {
        const found = row(
          entry.id,
          entry.id === NO_GROUP ? {} : { label: entry.label, detail: entry.detail ?? null },
        );
        return found === null ? [] : [found];
      });
    if (input.by.kind === 'location') {
      rows = present(input.locations);
    } else if (input.by.kind === 'attribute') {
      rows = present(input.attributeValues.get(input.by.attributeId) ?? []);
    } else {
      const variantRows = input.by.kind === 'variant';
      rows = [...members].flatMap(([key, variant]) => {
        const found = row(key, {
          label: variant.productName,
          detail: variantRows ? [variant.label, variant.code].filter(Boolean).join(' · ') : null,
          skuId: variant.skuId,
          productId: variant.productId,
        });
        return found === null ? [] : [found];
      });
    }
    rows = compare === null ? rows : [...rows].sort(compare);
    page = rows.slice((input.page - 1) * input.pageSize, input.page * input.pageSize);
  }

  const totalCells = total.cells();
  return {
    total: totals,
    totalCells,
    columns: across === null ? [] : columnsOf(across, input, totalCells),
    rows: page,
    rowsTotal: rows.length,
  };
}

function sameDimension(by: StockDimension, across: StockSplit | null): boolean {
  if (across?.kind === 'attribute') {
    return by.kind === 'attribute' && by.attributeId === across.attributeId;
  }
  return across?.kind === by.kind;
}

function columnsOf(
  across: StockSplit,
  input: StockExploreInput,
  cells: Readonly<Record<string, StockCell>>,
): StockColumn[] {
  const names =
    across.kind === 'location'
      ? input.locations
      : (input.attributeValues.get(across.attributeId) ?? []);
  const away = new Set(
    across.kind === 'location'
      ? input.places.filter((place) => !place.sellable).map((place) => place.locationId)
      : [],
  );
  const columns: readonly StockColumn[] = [
    ...names.map((name) => ({ key: name.id, label: name.label, sellable: !away.has(name.id) })),
    { key: NO_GROUP, label: null, sellable: true },
  ];
  return columns.filter((column) => cells[column.key] !== undefined);
}

type Compare = (a: StockGroupRow, b: StockGroupRow) => number;

/**
 * The rows' order: the asked-for figure, then the name. With none asked for, the most pieces
 * first, except an attribute's values, which keep their own (S, M, L). A row with no figure to
 * sort by (no days of stock) comes last either way.
 */
function comparator(sort: StockExploreInput['sort'], ownOrder: boolean): Compare | null {
  if (sort === null && ownOrder) return null;
  const by = sort?.by ?? 'onHand';
  const sign = (sort?.direction ?? 'desc') === 'asc' ? 1 : -1;
  const byName: Compare = (a, b) =>
    (a.label === null ? 1 : 0) - (b.label === null ? 1 : 0) ||
    (a.label ?? '').localeCompare(b.label ?? '', 'en', { numeric: true }) ||
    (a.detail ?? '').localeCompare(b.detail ?? '', 'en', { numeric: true }) ||
    a.key.localeCompare(b.key);
  if (by === 'label')
    return (a, b) => (a.label === null || b.label === null ? 1 : sign) * byName(a, b);
  return (a, b) => {
    const left = a.figures[by];
    const right = b.figures[by];
    if (left === null || right === null) {
      return left === right ? byName(a, b) : left === null ? 1 : -1;
    }
    if (left === right) return byName(a, b);
    return left < right ? -sign : sign;
  };
}

/** The categories as a tree: which rows a variant counts in, and the rows in reading order. */
function categoryTree(categories: readonly StockCategoryNode[]) {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const children = new Map<string | null, StockCategoryNode[]>();
  for (const category of categories) {
    // A parent that is not in the list (it never should be) leaves its child at the top.
    const parent =
      category.parentId !== null && byId.has(category.parentId) ? category.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), category]);
  }
  const ownKey = (id: string) => `${id}:own`;

  return {
    /** A category's row, every row above it, and its own-products row. */
    keysFor(categoryId: string | null): string[] {
      if (categoryId === null || !byId.has(categoryId)) return [NO_GROUP];
      const keys: string[] = [ownKey(categoryId)];
      const seen = new Set<string>();
      let at: string | null = categoryId;
      while (at !== null && !seen.has(at)) {
        seen.add(at);
        keys.push(at);
        at = byId.get(at)?.parentId ?? null;
        if (at !== null && !byId.has(at)) at = null;
      }
      return keys;
    },
    /** Each level sorted among itself, a category's rows right under it. */
    rows(
      row: (
        key: string,
        names: Partial<Omit<StockGroupRow, 'key' | 'figures' | 'cells' | 'shareBps'>>,
      ) => StockGroupRow | null,
      compare: Compare | null,
    ): StockGroupRow[] {
      const out: StockGroupRow[] = [];
      const walk = (parentKey: string | null, depth: number) => {
        const level: StockGroupRow[] = [];
        for (const category of children.get(parentKey) ?? []) {
          const found = row(category.id, { label: category.name, depth, parentKey });
          if (found !== null) level.push(found);
        }
        if (parentKey === null) {
          const none = row(NO_GROUP, {});
          if (none !== null) level.push(none);
        } else if (level.length > 0) {
          // Its own products, once it has sub-categories to tell them apart from.
          const own = row(ownKey(parentKey), {
            id: parentKey,
            label: byId.get(parentKey)?.name ?? null,
            depth,
            parentKey,
            own: true,
          });
          if (own !== null) level.push(own);
        }
        if (compare !== null) level.sort(compare);
        for (const entry of level) {
          const at = out.length;
          out.push(entry);
          if (entry.own || entry.id === null) continue;
          walk(entry.id, depth + 1);
          if (out.length > at + 1) out[at] = { ...entry, hasChildren: true };
        }
      };
      walk(null, 0);
      return out;
    },
  };
}
