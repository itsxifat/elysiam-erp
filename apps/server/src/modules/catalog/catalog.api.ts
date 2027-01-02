import type { RequestContext, Tx } from '@elysium/db';
import { poisha, variantKey, type StockVariant } from '@elysium/domain';
import { importSlug, type ImportProduct, type SkusRefs } from '@elysium/domain/migration';

import { assertNotInternal, nextInternalBarcodes } from './barcodes.js';
import * as picker from './catalog-picker.repository.js';
import * as pricing from './catalog-pricing.repository.js';
import * as repo from './catalog.repository.js';
import * as web from './catalog-web.repository.js';

/**
 * What other modules may ask the catalog (invariant 12).
 *
 * Modules talk through `*.api.ts` interfaces or events, never through each other's
 * tables. M07 needs to know a SKU exists before it moves stock; M10 needs the
 * selling price when it prices an order line; M23's POS needs to resolve a scanned
 * barcode. Each of those is a question, and each one is answered here rather than
 * by a join into `catalog.skus` from somebody else's repository.
 *
 * **The interface has no cost in it and cannot grow one.** Invariant 5: a caller
 * that wants a unit cost is asking inventory or supply, not the catalog. That is
 * the boundary this file is drawn to protect — a `CatalogApi.costOf(sku)` would be
 * the single change that made invariant 5 unenforceable, because every module
 * would then have a legitimate-looking way to read cost through the catalog.
 */

/** One SKU, as another module sees it. */
export interface CatalogSku {
  readonly id: string;
  readonly productId: string;
  readonly code: string;
  readonly productName: string;
  /**
   * The product's category, or null when it has none.
   *
   * Here so a caller that scopes by category — a promo code limited to Sarees (M16) —
   * can do it without reading `catalog.products` itself, which is what invariant 12
   * forbids and `module-boundaries.test.ts` fails the build over.
   */
  readonly categoryId: string | null;
  /** The **selling** price, in integer poisha. */
  readonly pricePoisha: bigint;
  readonly status: 'active' | 'archived';
}

/** A SKU's values by kind (M43): `M`, `Navy`, and the rest joined (`Long sleeve`). */
export interface VariantParts {
  readonly size: string | null;
  readonly colour: string | null;
  readonly other: string | null;
}

/** A size the brand sells, for picking customers by it (D-1079). */
export interface CatalogSize {
  /** The value's code (`XL`, `32`), the same size in every size list. */
  readonly code: string;
  readonly label: string;
}

/** What `stockCatalog` reads for the detailed stock view (D-1076). */
export interface StockCatalog {
  readonly categories: readonly {
    readonly id: string;
    readonly parentId: string | null;
    readonly name: string;
    readonly depth: number;
  }[];
  /** The chosen category and those below it, or null when none was chosen. */
  readonly branch: readonly string[] | null;
  readonly attributes: readonly {
    readonly id: string;
    readonly name: string;
    readonly values: readonly { readonly id: string; readonly label: string }[];
  }[];
  readonly variants: readonly StockVariant[];
}

export interface CatalogApi {
  /**
   * Resolve SKU ids inside an existing transaction.
   *
   * Takes the `tx` rather than opening its own, so a caller posting a journal and
   * pricing its lines does both in one transaction — and so a SKU cannot be
   * archived between the price this returns and the row that used it.
   */
  skusByIds(tx: Tx, orgId: string, ids: readonly string[]): Promise<CatalogSku[]>;

  /** Resolve a scanned code or barcode to one SKU, or nothing (M23's POS). */
  skuByCode(tx: Tx, orgId: string, code: string): Promise<CatalogSku | undefined>;

  /**
   * What a scanned sticker is (M38a, D-605): the SKU by its barcode or its code, with its
   * product, its variant in words and its selling price. Never a cost (invariant 5).
   */
  lookupCode(tx: Tx, orgId: string, code: string): Promise<CodeLookup | undefined>;

  /**
   * What a sticker prints for each SKU (M38a, D-604): product name, variant in words,
   * selling price, barcode and code. Never a cost.
   */
  stickerData(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<StickerSku[]>;

  /**
   * Active SKUs of active products, ordered by code, after `afterCode` (exclusive).
   *
   * The till's offline price list (M23, §14): a showroom scans with no connection,
   * so the PWA keeps every sellable SKU and refreshes it when it is online. Keyset
   * paged, because a brand's catalog is thousands of rows and an offset page shifts
   * under a concurrent edit.
   */
  sellableSkus(
    tx: Tx,
    orgId: string,
    page: { readonly afterCode: string | null; readonly limit: number },
  ): Promise<SellableSku[]>;

  /**
   * Each SKU's category name and size label, for the buyer profile's favourites (M16).
   *
   * The size is the label of the SKU's value for an attribute of kind `size`, as the
   * catalog defines it, not a guess from the code. A SKU with no size, or a product with no
   * category, comes back with null there; an unknown id is simply absent.
   */
  skuFacets(tx: Tx, orgId: string, ids: readonly string[]): Promise<SkuFacets[]>;

  /**
   * Every size some SKU has, in the order the brand lists them (D-1079). A code in two size
   * lists (men's `M` and women's `M`) is one size here. An archived size stays while a SKU
   * carries it: it is still in what people bought.
   */
  sizes(tx: Tx, orgId: string): Promise<CatalogSize[]>;

  /** The SKUs, of any status, whose size is one of these codes (D-1079). */
  skuIdsBySizes(tx: Tx, orgId: string, codes: readonly string[]): Promise<string[]>;

  /** SKU ids by code, any status (M14a's opening stock). An unknown code is absent. */
  skusByCodes(tx: Tx, orgId: string, codes: readonly string[]): Promise<Map<string, string>>;

  /**
   * What M14a's SKU importer checks a file against: the codes, barcodes and product names
   * already in use, the categories by code, and the size and colour attributes with their
   * values by code and by label. Read inside the caller's transaction, so the commit is
   * checked against the catalog it writes into.
   */
  importRefs(tx: Tx, orgId: string): Promise<SkusRefs>;

  /**
   * Create a brand's opening catalog (M14a, D-219), inside the caller's transaction.
   *
   * Every product is `active` and keeps the SKU codes the file named, because they are
   * printed on labels already on the shelves. Products, SKUs, their variant values and
   * their barcodes go in together or, with the caller's transaction, not at all. The
   * review in `@elysium/domain/migration` has already refused anything this would
   * otherwise have to refuse; the database's unique indexes are the backstop.
   */
  importProducts(
    tx: Tx,
    actor: { readonly orgId: string; readonly userId: string },
    products: readonly ImportProduct[],
  ): Promise<{ readonly products: number; readonly skus: number }>;

  /**
   * Each SKU's size, colour and other values as one label (`M / Red`), for the stock
   * screens (D-427). A SKU with no values is absent from the map.
   */
  variantLabels(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<Map<string, string>>;

  /**
   * Each SKU's size, colour and any other values, apart (M43): the order documents print size
   * and colour in their own columns. A SKU with no values is absent from the map.
   */
  variantParts(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<Map<string, VariantParts>>;

  /**
   * The catalog as the detailed stock view needs it (D-1076): every category in reading order,
   * the attributes in use with their values, and the variants the filters leave. Any status: the
   * view itself decides that an archived variant counts only while pieces of it are held.
   */
  stockCatalog(
    tx: Tx,
    orgId: string,
    filters: {
      readonly q?: string | undefined;
      readonly categoryId?: string | undefined;
      readonly productId?: string | undefined;
      readonly valueId?: string | undefined;
    },
  ): Promise<StockCatalog>;

  /** A category's id and every id below it; empty when the brand has no such category. */
  categorySubtree(tx: Tx, orgId: string, categoryId: string): Promise<string[]>;

  /**
   * Each category with itself and every category above it, nearest first (M35a): a discount
   * scoped to a category covers its sub-categories. An unknown id is absent from the map.
   */
  categoryLineage(
    tx: Tx,
    orgId: string,
    categoryIds: readonly string[],
  ): Promise<Map<string, string[]>>;

  // --- the brand's website (M33, D-500, D-501, D-506) -----------------------------------------

  /** A product's website fields, or nothing when the brand has no such product. */
  productWebFields(tx: Tx, orgId: string, productId: string): Promise<ProductWebFields | undefined>;

  /** Write the product page's Website card; absent fields are left as they are. */
  setProductWebFields(
    tx: Tx,
    orgId: string,
    productId: string,
    patch: web.ProductWebPatch,
  ): Promise<ProductWebFields | undefined>;

  /**
   * Write a category's website fields. The caller has checked a picture is a stored public
   * upload made for category images (the files module's question, not the catalog's); the
   * composite foreign key keeps it inside the brand.
   */
  setCategoryWebFields(
    tx: Tx,
    orgId: string,
    categoryId: string,
    patch: web.CategoryWebPatch,
  ): Promise<WebCategory | undefined>;

  /** Every category with its website fields; the storefront decides what is visible. */
  webCategories(tx: Tx, orgId: string): Promise<WebCategory[]>;

  /** One page of the shop: shown, active products with an active SKU, filtered and sorted. */
  webProductPage(
    tx: Tx,
    orgId: string,
    filter: web.WebFilter,
    page: Parameters<typeof web.webProductPage>[3],
  ): Promise<WebCard[]>;

  webProductCount(tx: Tx, orgId: string, filter: web.WebFilter): Promise<number>;

  /** The product shown at this address, a redirect to where it moved, or nothing. */
  webProductBySlug(tx: Tx, orgId: string, slug: string): Promise<WebProductLookup>;

  /** The active SKUs of these products, with their sizes, colours and selling prices. */
  webSkus(tx: Tx, orgId: string, productIds: readonly string[]): Promise<WebSku[]>;

  /**
   * SKUs by id as the website's cart sees them (M34): selling price, product, size and colour,
   * and whether the website may sell it now. Ids not of this brand are absent.
   */
  webSkuFacts(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<WebSkuFact[]>;

  /**
   * Products by id with their first photo (M42, D-741), for the inbox's product interests. Any
   * status, so an interest in a product since archived still shows what it was. Ids not of
   * this brand are absent.
   */
  productSummaries(tx: Tx, orgId: string, productIds: readonly string[]): Promise<ProductSummary[]>;

  /**
   * Each SKU's photo (D-929): its colour's, else its product's first, else null; any status. For
   * every screen that shows a product line. Ids not of this brand are absent.
   */
  skuImages(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<{ skuId: string; productId: string; name: string; fileId: string | null }[]>;

  /** These products' images, in order, each with the colour it shows (M39b, D-643) or null. */
  webImages(
    tx: Tx,
    orgId: string,
    productIds: readonly string[],
  ): Promise<
    { productId: string; fileId: string; altText: string | null; colour: string | null }[]
  >;

  /** How many products point at a size chart (a chart in use is not deleted). */
  productsUsingSizeChart(tx: Tx, orgId: string, sizeChartId: string): Promise<number>;

  /**
   * The products that show a size chart, counted, with a few by name for the website's
   * "Empty and delete" (M39a, D-628). Any status: an archived product keeps its chart.
   */
  sizeChartProducts(
    tx: Tx,
    orgId: string,
    sizeChartId: string,
  ): Promise<{
    readonly count: number;
    readonly examples: readonly { id: string; label: string }[];
  }>;

  /**
   * Give every product showing one size chart another (or none), in the caller's
   * transaction; the ids moved. The website module checks the replacement is its own.
   */
  reassignSizeChart(tx: Tx, orgId: string, fromId: string, toId: string | null): Promise<string[]>;

  /**
   * M35b (D-553): what the ncom.bd marketplace may list — active products with an active size,
   * on the website (`active`) or, when asked, not yet on it (`draft`) — paged by id. Selling
   * prices come with `webSkus`; nothing here is a cost.
   */
  marketplaceProducts(
    tx: Tx,
    orgId: string,
    filter: web.MarketplaceFilter,
    limit: number,
  ): Promise<MarketplaceProduct[]>;

  marketplaceProductCount(tx: Tx, orgId: string, filter: web.MarketplaceFilter): Promise<number>;

  /** A product's id by its slug or a slug it used to have. */
  marketplaceProductIdBySlug(tx: Tx, orgId: string, slug: string): Promise<string | undefined>;

  // --- M39b (D-639, D-642, D-645, D-638) -----------------------------------------------------

  /**
   * Each SKU's weight for a courier (D-645): its own, else its product's, null when neither
   * has one. An unknown id is absent.
   */
  skuWeights(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<Map<string, number | null>>;

  /**
   * Archive or restore many SKUs in the caller's transaction (D-639), after the caller has
   * checked what may stop them (stock held for orders is inventory's question). Returns the
   * SKUs whose status changed; ids not of this brand are refused by the caller's count.
   */
  setSkuStatuses(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
    status: 'active' | 'archived',
  ): Promise<readonly { readonly id: string; readonly code: string }[]>;

  /** These SKUs with their code, product and status, locked for the caller's transaction. */
  skusForStatusChange(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<readonly { readonly id: string; readonly code: string; readonly status: string }[]>;

  /**
   * Every SKU (or one product's) with its product's name and variant in words, for the supply
   * module's standard buying price spreadsheet and receipt grid (D-638). Never a price.
   */
  skuDirectory(
    tx: Tx,
    orgId: string,
    filter: { readonly productId?: string | undefined; readonly activeOnly: boolean },
  ): Promise<readonly DirectorySku[]>;

  // --- M44b: selling from the chat (D-772) ----------------------------------------------------

  /**
   * The inbox's product picker: active products for what an agent typed (a name, a SKU or
   * parent SKU, a barcode, a website slug), best first, or these ids in their order. Each with
   * its size chart, first photo and, for an exact SKU or barcode, the SKU it named. No price
   * (`webSkus` has the selling prices) and never a cost. A search is paged (M49, D-890): `offset`
   * is the previous page's `nextOffset`, null when nothing follows.
   */
  pickerProducts(
    tx: Tx,
    orgId: string,
    query:
      | { readonly q: string; readonly limit: number; readonly offset?: number }
      | { readonly ids: readonly string[]; readonly limit: number },
  ): Promise<{ readonly items: PickerProduct[]; readonly nextOffset: number | null }>;

  /** The brand's colour names, for reading a colour in a chat. */
  colourNames(tx: Tx, orgId: string): Promise<string[]>;
}

/** A product as the inbox's picker lists it (M44b): no price, no cost. */
export interface PickerProduct {
  readonly id: string;
  readonly name: string;
  readonly imageFileId: string | null;
  readonly sizeChartId: string | null;
  /** The SKU an exact code or barcode named, so the picker can choose that size at once. */
  readonly matchedSkuId: string | null;
}

/** A product as the marketplace connector serialises it (M35b). */
export interface MarketplaceProduct {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly categoryId: string | null;
  readonly webVisible: boolean;
  readonly material: string | null;
  readonly gender: string | null;
  readonly tags: readonly string[];
  readonly updatedAt: Date;
}

/** One SKU as the supply module's spreadsheet names it (D-638). */
export interface DirectorySku {
  readonly id: string;
  readonly code: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantLabel: string;
  readonly status: string;
}

export type {
  MarketplaceFilter,
  WebFilter,
  ProductWebPatch,
  CategoryWebPatch,
  Change,
} from './catalog-web.repository.js';
import * as deletes from './catalog-deletes.repository.js';

export interface ProductWebFields {
  readonly webVisible: boolean;
  readonly featured: boolean;
  readonly newArrival: boolean;
  readonly gender: string | null;
  readonly material: string | null;
  readonly careInstructions: string | null;
  readonly tags: readonly string[];
  readonly sizeChartId: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  /** Old addresses that redirect here, newest first (written by the slug trigger). */
  readonly previousSlugs: readonly string[];
}

export interface WebCategory {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly slug: string;
  readonly position: number;
  readonly isActive: boolean;
  readonly webVisible: boolean;
  readonly featured: boolean;
  readonly gender: string | null;
  readonly description: string | null;
  readonly imageFileId: string | null;
  /** The size chart a new product filed here starts with (M39b, D-646). */
  readonly defaultSizeChartId: string | null;
}

export interface WebCard {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly categoryId: string | null;
  readonly gender: string | null;
  readonly tags: readonly string[];
  readonly featured: boolean;
  readonly newArrival: boolean;
  readonly createdKey: string;
  readonly nameKey: string;
  readonly minPricePoisha: bigint;
  readonly maxPricePoisha: bigint;
}

export interface WebProduct extends WebCard {
  readonly description: string | null;
  readonly material: string | null;
  readonly careInstructions: string | null;
  readonly sizeChartId: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
}

export type WebProductLookup =
  | { readonly kind: 'product'; readonly product: WebProduct }
  | { readonly kind: 'redirect'; readonly slug: string }
  | { readonly kind: 'none' };

export interface WebSku {
  readonly id: string;
  readonly productId: string;
  readonly code: string;
  /** The **selling** price. */
  readonly pricePoisha: bigint;
  /** The regular ("was") price, above the selling price, or null (M39b, D-640). */
  readonly compareAtPoisha: bigint | null;
  readonly values: readonly {
    readonly kind: string;
    readonly name: string;
    readonly label: string;
    readonly position: number;
  }[];
}

/** A product as the inbox's interests show it (M42, D-741): no price, no cost. */
export interface ProductSummary {
  readonly id: string;
  readonly name: string;
  readonly status: 'draft' | 'active' | 'archived';
  /** The first photo's file, read through `GET /v1/files/:id/download`. */
  readonly imageFileId: string | null;
}

/** One SKU as the website's cart sees it (M34, D-520). Selling price only, never a cost. */
export interface WebSkuFact extends WebSku {
  readonly productName: string;
  readonly productSlug: string;
  readonly categoryId: string | null;
  /** An active SKU of an active product shown on the website. */
  readonly sellable: boolean;
}

export interface SkuFacets {
  readonly skuId: string;
  readonly categoryName: string | null;
  readonly sizeLabel: string | null;
}

/** One row of the till's price list. Selling price only: no field a cost could use. */
export interface SellableSku {
  readonly id: string;
  readonly code: string;
  readonly barcode: string | null;
  readonly productName: string;
  readonly pricePoisha: bigint;
}

/** A scanned code, resolved (M38a). */
export interface CodeLookup {
  readonly skuId: string;
  readonly skuCode: string;
  readonly barcode: string | null;
  readonly skuStatus: 'active' | 'archived';
  /** The **selling** price, integer poisha as a decimal string (§23). */
  readonly pricePoisha: string;
  /** `M / Red`, or empty for a product with no sizes or colours. */
  readonly variantLabel: string;
  readonly productId: string;
  readonly productName: string;
  readonly productStatus: string;
}

/** One SKU's sticker text (M38a). */
export interface StickerSku {
  readonly skuId: string;
  readonly skuCode: string;
  readonly barcode: string | null;
  readonly productName: string;
  readonly variantLabel: string;
  readonly pricePoisha: string;
}

export const CATALOG_API = Symbol('CatalogApi');

/** The implementation. Registered under `CATALOG_API` by `CatalogModule`. */
export class CatalogApiService implements CatalogApi {
  async skusByIds(tx: Tx, orgId: string, ids: readonly string[]): Promise<CatalogSku[]> {
    const rows = await repo.skusByIds(tx, orgId, ids);
    return rows.map(toSku);
  }

  async skuByCode(tx: Tx, orgId: string, code: string): Promise<CatalogSku | undefined> {
    const rows = await repo.searchSkus(tx, orgId, { code, limit: 2 });
    // Two rows means a barcode collides with a code. The unique indexes make that
    // impossible within either column, so returning nothing rather than guessing
    // is the honest answer if it ever happens.
    return rows.length === 1 && rows[0] !== undefined ? toSku(rows[0]) : undefined;
  }

  async lookupCode(tx: Tx, orgId: string, code: string): Promise<CodeLookup | undefined> {
    const row = await repo.lookupSku(tx, orgId, code);
    if (row === undefined) return undefined;
    const labels = await repo.variantLabels(tx, orgId, [row.id]);
    return {
      skuId: row.id,
      skuCode: row.code,
      barcode: row.barcode,
      skuStatus: row.status === 'archived' ? 'archived' : 'active',
      pricePoisha: row.price_poisha,
      variantLabel: labels.get(row.id) ?? '',
      productId: row.product_id,
      productName: row.product_name,
      productStatus: row.product_status,
    };
  }

  async stickerData(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<StickerSku[]> {
    const [rows, labels] = await Promise.all([
      repo.skusByIds(tx, orgId, skuIds),
      repo.variantLabels(tx, orgId, skuIds),
    ]);
    return rows.map((row) => ({
      skuId: row.id,
      skuCode: row.code,
      barcode: row.barcode,
      productName: row.product_name,
      variantLabel: labels.get(row.id) ?? '',
      pricePoisha: row.price_poisha,
    }));
  }

  async sellableSkus(
    tx: Tx,
    orgId: string,
    page: { readonly afterCode: string | null; readonly limit: number },
  ): Promise<SellableSku[]> {
    const rows = await repo.sellableSkus(tx, orgId, page);
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      barcode: row.barcode,
      productName: row.product_name,
      pricePoisha: BigInt(row.price_poisha),
    }));
  }

  async skuFacets(tx: Tx, orgId: string, ids: readonly string[]): Promise<SkuFacets[]> {
    const rows = await repo.skuFacets(tx, orgId, ids);
    return rows.map((row) => ({
      skuId: row.sku_id,
      categoryName: row.category_name,
      sizeLabel: row.size_label,
    }));
  }

  async sizes(tx: Tx, orgId: string): Promise<CatalogSize[]> {
    return repo.sizesInUse(tx, orgId);
  }

  async skuIdsBySizes(tx: Tx, orgId: string, codes: readonly string[]): Promise<string[]> {
    return repo.skuIdsBySizes(tx, orgId, [...new Set(codes)]);
  }

  async skusByCodes(tx: Tx, orgId: string, codes: readonly string[]): Promise<Map<string, string>> {
    const rows = await repo.skusByCodes(tx, orgId, [...new Set(codes)]);
    return new Map(rows.map((row) => [row.code, row.id]));
  }

  async importRefs(tx: Tx, orgId: string): Promise<SkusRefs> {
    const [skus, products, categories, attributes] = await Promise.all([
      repo.allSkuCodesAndBarcodes(tx, orgId),
      repo.productNamesAndSlugs(tx, orgId),
      repo.listCategories(tx, orgId),
      repo.listAttributes(tx, orgId),
    ]);
    const axis = (kind: 'size' | 'colour') =>
      attributes.find((attribute) => attribute.kind === kind && attribute.is_variant);
    const size = axis('size');
    const colour = axis('colour');
    const values = await repo.listAttributeValues(
      tx,
      orgId,
      [size?.id, colour?.id].filter((id): id is string => id !== undefined),
    );
    const valuesOf = (attributeId: string | undefined) => {
      if (attributeId === undefined) return null;
      const byText = new Map<string, string>();
      for (const value of values.filter((row) => row.attribute_id === attributeId)) {
        byText.set(value.code.toLowerCase(), value.id);
        byText.set(value.label.toLowerCase(), value.id);
      }
      return { attributeId, values: byText };
    };

    return {
      existingCodes: new Set(skus.map((row) => row.code)),
      existingBarcodes: new Set(
        skus.map((row) => row.barcode).filter((code): code is string => code !== null),
      ),
      existingProductNames: new Set(products.map((row) => row.name)),
      categories: new Map(categories.map((row) => [row.code.toLowerCase(), row.id])),
      size: valuesOf(size?.id),
      colour: valuesOf(colour?.id),
    };
  }

  async importProducts(
    tx: Tx,
    actor: { readonly orgId: string; readonly userId: string },
    products: readonly ImportProduct[],
  ): Promise<{ readonly products: number; readonly skus: number }> {
    // The file's parser refuses these already; a barcode in the ERP's own range could equal
    // a number handed to another SKU of this same import (D-603).
    for (const product of products) {
      for (const sku of product.skus) assertNotInternal(sku.barcode, null);
    }
    const slugs = new Set(
      (await repo.productNamesAndSlugs(tx, actor.orgId)).map((row) => row.slug),
    );
    let skuCount = 0;

    for (const product of products) {
      const { sequence } = await repo.takeSequence(tx, actor.orgId);
      const slug = importSlug(product.name, sequence, slugs);
      slugs.add(slug);

      const row = await repo.insertProduct(tx, actor.orgId, {
        categoryId: product.categoryId,
        sequence,
        name: product.name,
        slug,
        description: null,
        status: 'active',
        createdBy: actor.userId,
      });

      // A supplier's barcode when the file carries one, otherwise the brand's next internal
      // EAN-13 (D-603): the SKU is born with it.
      const internal = await nextInternalBarcodes(
        tx,
        actor.orgId,
        product.skus.filter((sku) => sku.barcode === null).length,
      );
      let nextInternal = 0;
      const created = await repo.insertSkus(
        tx,
        actor.orgId,
        product.skus.map((sku, index) => {
          const pairs = sku.valueIds.map((valueId, axis) => ({
            attributeId: product.axisAttributeIds[axis] ?? '',
            valueId,
          }));
          const barcode = sku.barcode ?? internal[nextInternal++] ?? null;
          return {
            productId: row.id,
            code: sku.code,
            variantKey: variantKey(pairs),
            pricePoisha: poisha(sku.pricePoisha),
            position: index,
            barcode,
            values: pairs,
          };
        }),
      );
      skuCount += created.length;
    }

    return { products: products.length, skus: skuCount };
  }

  async variantLabels(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<Map<string, string>> {
    return repo.variantLabels(tx, orgId, skuIds);
  }

  async variantParts(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<Map<string, VariantParts>> {
    return repo.variantParts(tx, orgId, skuIds);
  }

  async stockCatalog(
    tx: Tx,
    orgId: string,
    filters: {
      readonly q?: string | undefined;
      readonly categoryId?: string | undefined;
      readonly productId?: string | undefined;
      readonly valueId?: string | undefined;
    },
  ): Promise<StockCatalog> {
    const categoryIds =
      filters.categoryId === undefined
        ? undefined
        : await repo.categorySubtree(tx, orgId, filters.categoryId);
    const categories = await repo.listCategories(tx, orgId);
    const inUse = await repo.attributesInUse(tx, orgId);
    const variants = await repo.stockVariants(tx, orgId, {
      q: filters.q,
      categoryIds,
      productId: filters.productId,
      valueId: filters.valueId,
    });
    const attributes = new Map<
      string,
      { id: string; name: string; values: { id: string; label: string }[] }
    >();
    for (const row of inUse) {
      const attribute = attributes.get(row.attribute_id) ?? {
        id: row.attribute_id,
        name: row.attribute_name,
        values: [],
      };
      attribute.values.push({ id: row.value_id, label: row.value_label });
      attributes.set(row.attribute_id, attribute);
    }
    return {
      categories: categories.map((row) => ({
        id: row.id,
        parentId: row.parent_id,
        name: row.name,
        depth: row.depth,
      })),
      branch: categoryIds ?? null,
      attributes: [...attributes.values()],
      variants: variants.map((row) => ({
        skuId: row.id,
        code: row.code,
        label: row.label,
        productId: row.product_id,
        productName: row.product_name,
        categoryId: row.category_id,
        onSale: row.on_sale,
        pricePoisha: BigInt(row.price_poisha),
        values: new Map(Object.entries(row.attribute_values)),
      })),
    };
  }

  async categorySubtree(tx: Tx, orgId: string, categoryId: string): Promise<string[]> {
    return repo.categorySubtree(tx, orgId, categoryId);
  }

  async categoryLineage(
    tx: Tx,
    orgId: string,
    categoryIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    return repo.categoryLineage(tx, orgId, categoryIds);
  }

  // --- the brand's website (M33) --------------------------------------------------------------

  async productWebFields(
    tx: Tx,
    orgId: string,
    productId: string,
  ): Promise<ProductWebFields | undefined> {
    const row = await web.webFieldsOf(tx, orgId, productId);
    return row === undefined ? undefined : toWebFields(row);
  }

  async setProductWebFields(
    tx: Tx,
    orgId: string,
    productId: string,
    patch: web.ProductWebPatch,
  ): Promise<ProductWebFields | undefined> {
    const row = await web.setWebFields(tx, orgId, productId, patch);
    return row === undefined ? undefined : toWebFields(row);
  }

  async setCategoryWebFields(
    tx: Tx,
    orgId: string,
    categoryId: string,
    patch: web.CategoryWebPatch,
  ): Promise<WebCategory | undefined> {
    const row = await web.setCategoryWebFields(tx, orgId, categoryId, patch);
    return row === undefined ? undefined : toWebCategory(row);
  }

  async webCategories(tx: Tx, orgId: string): Promise<WebCategory[]> {
    return (await web.webCategories(tx, orgId)).map(toWebCategory);
  }

  async webProductPage(
    tx: Tx,
    orgId: string,
    filter: web.WebFilter,
    page: Parameters<typeof web.webProductPage>[3],
  ): Promise<WebCard[]> {
    return (await web.webProductPage(tx, orgId, filter, page)).map(toWebCard);
  }

  async webProductCount(tx: Tx, orgId: string, filter: web.WebFilter): Promise<number> {
    return web.webProductCount(tx, orgId, filter);
  }

  async webProductBySlug(tx: Tx, orgId: string, slug: string): Promise<WebProductLookup> {
    const row = await web.webProductBySlug(tx, orgId, slug);
    if (row !== undefined) {
      return {
        kind: 'product',
        product: {
          ...toWebCard(row),
          description: row.description,
          material: row.material,
          careInstructions: row.care_instructions,
          sizeChartId: row.size_chart_id,
          seoTitle: row.seo_title,
          seoDescription: row.seo_description,
        },
      };
    }
    const moved = await web.webRedirectFor(tx, orgId, slug);
    return moved === undefined || moved === slug
      ? { kind: 'none' }
      : { kind: 'redirect', slug: moved };
  }

  async marketplaceProducts(
    tx: Tx,
    orgId: string,
    filter: web.MarketplaceFilter,
    limit: number,
  ): Promise<MarketplaceProduct[]> {
    return (await web.marketplaceProducts(tx, orgId, filter, limit)).map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      categoryId: row.category_id,
      webVisible: row.web_visible,
      material: row.material,
      gender: row.gender,
      tags: row.tags,
      updatedAt: new Date(row.updated_at),
    }));
  }

  async marketplaceProductCount(
    tx: Tx,
    orgId: string,
    filter: web.MarketplaceFilter,
  ): Promise<number> {
    return web.marketplaceProductCount(tx, orgId, filter);
  }

  async marketplaceProductIdBySlug(
    tx: Tx,
    orgId: string,
    slug: string,
  ): Promise<string | undefined> {
    return web.marketplaceProductIdBySlug(tx, orgId, slug);
  }

  async webSkus(tx: Tx, orgId: string, productIds: readonly string[]): Promise<WebSku[]> {
    return (await web.webSkusOf(tx, orgId, productIds)).map((row) => ({
      id: row.id,
      productId: row.product_id,
      code: row.code,
      pricePoisha: BigInt(row.price_poisha),
      compareAtPoisha: row.compare_at_poisha === null ? null : BigInt(row.compare_at_poisha),
      values: row.attrs,
    }));
  }

  async webSkuFacts(tx: Tx, orgId: string, skuIds: readonly string[]): Promise<WebSkuFact[]> {
    return (await web.webSkuFactsOf(tx, orgId, [...new Set(skuIds)])).map((row) => ({
      id: row.id,
      productId: row.product_id,
      code: row.code,
      pricePoisha: BigInt(row.price_poisha),
      compareAtPoisha: row.compare_at_poisha === null ? null : BigInt(row.compare_at_poisha),
      values: row.attrs,
      productName: row.product_name,
      productSlug: row.product_slug,
      categoryId: row.category_id,
      sellable: row.sellable,
    }));
  }

  async productSummaries(
    tx: Tx,
    orgId: string,
    productIds: readonly string[],
  ): Promise<ProductSummary[]> {
    return (await repo.productSummariesOf(tx, orgId, [...new Set(productIds)])).map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status as ProductSummary['status'],
      imageFileId: row.image_file_id,
    }));
  }

  async skuImages(tx: Tx, orgId: string, skuIds: readonly string[]) {
    return (await repo.skuImagesOf(tx, orgId, [...new Set(skuIds)])).map((row) => ({
      skuId: row.sku_id,
      productId: row.product_id,
      name: row.name,
      fileId: row.file_id,
    }));
  }

  async webImages(
    tx: Tx,
    orgId: string,
    productIds: readonly string[],
  ): Promise<
    { productId: string; fileId: string; altText: string | null; colour: string | null }[]
  > {
    return (await web.webImagesOf(tx, orgId, productIds)).map((row) => ({
      productId: row.product_id,
      fileId: row.file_id,
      altText: row.alt_text,
      colour: row.colour,
    }));
  }

  async productsUsingSizeChart(tx: Tx, orgId: string, sizeChartId: string): Promise<number> {
    return web.productsUsingSizeChart(tx, orgId, sizeChartId);
  }

  sizeChartProducts(tx: Tx, orgId: string, sizeChartId: string) {
    return deletes.sizeChartProducts(tx, orgId, sizeChartId);
  }

  reassignSizeChart(tx: Tx, orgId: string, fromId: string, toId: string | null) {
    return deletes.reassignSizeChart(tx, orgId, fromId, toId);
  }

  // --- M39b -----------------------------------------------------------------------------------

  async skuWeights(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<Map<string, number | null>> {
    return pricing.skuWeights(tx, orgId, [...new Set(skuIds)]);
  }

  async setSkuStatuses(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
    status: 'active' | 'archived',
  ): Promise<readonly { readonly id: string; readonly code: string }[]> {
    return (await pricing.setSkuStatuses(tx, orgId, [...new Set(skuIds)], status)).map((row) => ({
      id: row.id,
      code: row.code,
    }));
  }

  async skusForStatusChange(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
  ): Promise<readonly { readonly id: string; readonly code: string; readonly status: string }[]> {
    return (await pricing.skuOwners(tx, orgId, [...new Set(skuIds)])).map((row) => ({
      id: row.id,
      code: row.code,
      status: row.status,
    }));
  }

  async skuDirectory(
    tx: Tx,
    orgId: string,
    filter: { readonly productId?: string | undefined; readonly activeOnly: boolean },
  ): Promise<readonly DirectorySku[]> {
    const rows = await pricing.skuDirectory(tx, orgId, filter);
    const labels = await repo.variantLabels(
      tx,
      orgId,
      rows.map((row) => row.id),
    );
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      productId: row.product_id,
      productName: row.product_name,
      variantLabel: labels.get(row.id) ?? '',
      status: row.status,
    }));
  }

  async pickerProducts(
    tx: Tx,
    orgId: string,
    query:
      | { readonly q: string; readonly limit: number; readonly offset?: number }
      | { readonly ids: readonly string[]; readonly limit: number },
  ): Promise<{ readonly items: PickerProduct[]; readonly nextOffset: number | null }> {
    const offset = 'q' in query ? (query.offset ?? 0) : 0;
    const found =
      'q' in query
        ? await picker.pickerProductIds(tx, orgId, query.q, query.limit, offset)
        : {
            ids: [...new Set(query.ids)].slice(0, query.limit),
            matchedSkus: new Map<string, string>(),
            more: false,
          };
    const rows = await picker.pickerProductsByIds(tx, orgId, found.ids);
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        imageFileId: row.image_file_id,
        sizeChartId: row.size_chart_id,
        matchedSkuId: found.matchedSkus.get(row.id) ?? null,
      })),
      nextOffset: found.more ? offset + query.limit : null,
    };
  }

  colourNames(tx: Tx, orgId: string): Promise<string[]> {
    return picker.colourNames(tx, orgId);
  }
}

function toWebFields(row: web.ProductWebRow): ProductWebFields {
  return {
    webVisible: row.web_visible,
    featured: row.featured,
    newArrival: row.new_arrival,
    gender: row.gender,
    material: row.material,
    careInstructions: row.care_instructions,
    tags: row.tags,
    sizeChartId: row.size_chart_id,
    seoTitle: row.seo_title,
    seoDescription: row.seo_description,
    previousSlugs: row.previous_slugs,
  };
}

function toWebCategory(row: web.CategoryWebRow): WebCategory {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    slug: row.slug,
    position: row.position,
    isActive: row.is_active,
    webVisible: row.web_visible,
    featured: row.featured,
    gender: row.gender,
    description: row.description,
    imageFileId: row.image_file_id,
    defaultSizeChartId: row.default_size_chart_id,
  };
}

function toWebCard(row: web.WebCardRow): WebCard {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    categoryId: row.category_id,
    gender: row.gender,
    tags: row.tags,
    featured: row.featured,
    newArrival: row.new_arrival,
    createdKey: row.created_key,
    nameKey: row.name_key,
    minPricePoisha: BigInt(row.min_price),
    maxPricePoisha: BigInt(row.max_price),
  };
}

function toSku(
  row: repo.SkuRow & { product_name: string; category_id: string | null },
): CatalogSku {
  return {
    id: row.id,
    productId: row.product_id,
    code: row.code,
    categoryId: row.category_id,
    productName: row.product_name,
    // The driver hands `bigint` back as a decimal string; callers inside the server
    // want a bigint, and §23's string is the *wire* format, not the internal one.
    pricePoisha: BigInt(row.price_poisha),
    status: row.status === 'archived' ? 'archived' : 'active',
  };
}

/** For the rare caller that has a `RequestContext` but no transaction. */
export type CatalogContext = RequestContext;
