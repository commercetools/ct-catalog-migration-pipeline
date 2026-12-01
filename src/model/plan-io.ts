/**
 * How the plan is read and written: as collections that can be walked, not as
 * one value held in memory.
 *
 * Every stage after `plan` used to take a `MigrationPlan`, the whole catalog as
 * one object. That caps the catalog at what `JSON.stringify` and `JSON.parse`
 * can hold in a single string, and at the heap. A `PlanReader` gives the stages
 * the same data one record at a time, so a storage that streams (one NDJSON
 * file per collection) can sit behind it without a stage noticing.
 *
 * The iterables are **synchronous** on purpose. Reading a local file in chunks
 * keeps memory bounded without making every consumer, and every caller of a
 * consumer, asynchronous; nothing in this tool needs the event loop while it
 * reads a plan from disk.
 *
 * What stays in memory is what is small and read everywhere: the counts, the
 * load order, the prerequisites and the provenance (`PlanMeta`), plus the sets
 * of keys and SKUs a check builds for itself while it walks.
 *
 * This module imports types only, so `model/plan.ts` can use it without a cycle.
 */

import type {
  CategoryImport,
  CustomerImport,
  InventoryImport,
  LoadStage,
  MappingDecision,
  MigrationPlan,
  OrderImport,
  ProductDraftImport,
  ProductSelectionImport,
  ProductTypeImport,
  StandalonePriceImport,
  VariantImport,
} from './plan.js';

/** The collections a plan holds, in the order `plan.json` writes them. */
export const PLAN_KINDS = [
  'productTypes',
  'categories',
  'products',
  'variants',
  'standalonePrices',
  'productSelections',
  'inventory',
  'customers',
  'orders',
] as const;

export type PlanKind = (typeof PLAN_KINDS)[number];

/** The key map's three sections: source identifier to commercetools key. */
export const KEY_MAP_KINDS = ['categories', 'products', 'variants'] as const;

export type KeyMapKind = (typeof KEY_MAP_KINDS)[number];

/** What a plan says about itself without walking a collection. */
export interface PlanMeta {
  /** Records per collection. `variants` counts `VariantImport` resources only. */
  counts: Record<PlanKind, number>;
  /**
   * Variants nested in product drafts (Classic). Add `counts.variants` for the
   * total a catalog holds, whichever model it uses.
   */
  embeddedVariants: number;
  loadOrder: readonly LoadStage[];
  prerequisites: MigrationPlan['prerequisites'];
  provenance?: MigrationPlan['provenance'];
}

/** Read access to a plan. Each call returns a fresh walk from the first record. */
export interface PlanReader {
  meta(): PlanMeta;
  productTypes(): Iterable<ProductTypeImport>;
  categories(): Iterable<CategoryImport>;
  products(): Iterable<ProductDraftImport>;
  variants(): Iterable<VariantImport>;
  standalonePrices(): Iterable<StandalonePriceImport>;
  productSelections(): Iterable<ProductSelectionImport>;
  inventory(): Iterable<InventoryImport>;
  customers(): Iterable<CustomerImport>;
  orders(): Iterable<OrderImport>;
  decisions(): Iterable<MappingDecision>;
  /** `[source identifier, commercetools key]` pairs of one section. */
  keyMap(kind: KeyMapKind): Iterable<[string, string]>;
}

/** What a writer is told when it is closed: the parts that are not collections. */
export type PlanWriteMeta = Pick<PlanMeta, 'loadOrder' | 'prerequisites' | 'provenance'>;

/** Write access to a plan, one record at a time. */
export interface PlanWriter {
  write(kind: PlanKind | 'decisions', record: unknown): void;
  mapKey(kind: KeyMapKind, source: string, key: string): void;
  close(meta: PlanWriteMeta): void;
}

/**
 * What a stage accepts. A `MigrationPlan` is wrapped on entry, so a caller that
 * already holds the whole plan, such as `plan` just after the mapper ran, needs
 * no conversion.
 */
export type PlanSource = MigrationPlan | PlanReader;

export function isPlanReader(source: PlanSource): source is PlanReader {
  return typeof (source as PlanReader).meta === 'function';
}

/** The reader for a source: the source itself, or an in-memory reader over it. */
export function planReader(source: PlanSource): PlanReader {
  return isPlanReader(source) ? source : memoryPlanReader(source);
}

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

const EMPTY_PREREQUISITES: MigrationPlan['prerequisites'] = {
  channels: [],
  customerGroups: [],
  stores: [],
};

/**
 * A reader over a plan held in memory.
 *
 * A plan written before a collection existed, or built by hand, lacks the
 * field, so an absent one reads as empty here once, instead of in every stage.
 */
export function memoryPlanReader(plan: MigrationPlan): PlanReader {
  const productTypes = plan.productTypes ?? [];
  const categories = plan.categories ?? [];
  const products = plan.products ?? [];
  const variants = plan.variants ?? [];
  const standalonePrices = plan.standalonePrices ?? [];
  const productSelections = plan.productSelections ?? [];
  const inventory = plan.inventory ?? [];
  const customers = plan.customers ?? [];
  const orders = plan.orders ?? [];
  const decisions = plan.decisions ?? [];
  const keyMap = plan.keyMap ?? { categories: {}, products: {}, variants: {} };

  let meta: PlanMeta | undefined;
  return {
    meta() {
      meta ??= {
        counts: {
          productTypes: productTypes.length,
          categories: categories.length,
          products: products.length,
          variants: variants.length,
          standalonePrices: standalonePrices.length,
          productSelections: productSelections.length,
          inventory: inventory.length,
          customers: customers.length,
          orders: orders.length,
        },
        embeddedVariants: products.reduce(
          (n, p) => n + (p.masterVariant ? 1 : 0) + (p.variants?.length ?? 0),
          0,
        ),
        loadOrder: plan.loadOrder,
        prerequisites: plan.prerequisites ?? EMPTY_PREREQUISITES,
        ...(plan.provenance ? { provenance: plan.provenance } : {}),
      };
      return meta;
    },
    productTypes: () => productTypes,
    categories: () => categories,
    products: () => products,
    variants: () => variants,
    standalonePrices: () => standalonePrices,
    productSelections: () => productSelections,
    inventory: () => inventory,
    customers: () => customers,
    orders: () => orders,
    decisions: () => decisions,
    keyMap: (kind) => Object.entries(keyMap[kind] ?? {}),
  };
}

/**
 * A writer that keeps everything in memory and hands back the plan on `close`.
 *
 * It is the writer every caller uses today, and the reference a streaming
 * writer has to agree with.
 */
export class MemoryPlanWriter implements PlanWriter {
  private readonly collections: { [K in PlanKind]: unknown[] } = {
    productTypes: [],
    categories: [],
    products: [],
    variants: [],
    standalonePrices: [],
    productSelections: [],
    inventory: [],
    customers: [],
    orders: [],
  };
  private readonly decisionList: MappingDecision[] = [];
  private readonly keys: MigrationPlan['keyMap'] = { categories: {}, products: {}, variants: {} };
  private closed: PlanWriteMeta | undefined;

  write(kind: PlanKind | 'decisions', record: unknown): void {
    this.assertOpen();
    if (kind === 'decisions') this.decisionList.push(record as MappingDecision);
    else this.collections[kind].push(record);
  }

  mapKey(kind: KeyMapKind, source: string, key: string): void {
    this.assertOpen();
    this.keys[kind][source] = key;
  }

  close(meta: PlanWriteMeta): void {
    this.assertOpen();
    this.closed = meta;
  }

  /** The plan written so far. Only after `close`: before it the plan is incomplete. */
  plan(): MigrationPlan {
    if (!this.closed) throw new Error('The plan writer is not closed yet.');
    const c = this.collections;
    return {
      productTypes: c.productTypes as ProductTypeImport[],
      categories: c.categories as CategoryImport[],
      products: c.products as ProductDraftImport[],
      variants: c.variants as VariantImport[],
      standalonePrices: c.standalonePrices as StandalonePriceImport[],
      productSelections: c.productSelections as ProductSelectionImport[],
      inventory: c.inventory as InventoryImport[],
      customers: c.customers as CustomerImport[],
      orders: c.orders as OrderImport[],
      prerequisites: this.closed.prerequisites,
      decisions: this.decisionList,
      ...(this.closed.provenance ? { provenance: this.closed.provenance } : {}),
      keyMap: this.keys,
      loadOrder: this.closed.loadOrder,
    };
  }

  reader(): PlanReader {
    return memoryPlanReader(this.plan());
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The plan writer is closed.');
  }
}

/** Walk a plan and write every record of it: how one storage is copied into another. */
export function copyPlan(source: PlanSource, writer: PlanWriter): void {
  const reader = planReader(source);
  for (const kind of PLAN_KINDS) {
    for (const record of reader[kind]()) writer.write(kind, record);
  }
  for (const decision of reader.decisions()) writer.write('decisions', decision);
  for (const kind of KEY_MAP_KINDS) {
    for (const [from, to] of reader.keyMap(kind)) writer.mapKey(kind, from, to);
  }
  const { loadOrder, prerequisites, provenance } = reader.meta();
  writer.close({ loadOrder, prerequisites, ...(provenance ? { provenance } : {}) });
}

/**
 * The same plan with parts of it replaced: how a stage works on a narrowed plan
 * (fewer load stages, only the orders still to send) without copying the rest.
 */
export function overlayPlan(
  base: PlanSource,
  patch: {
    loadOrder?: readonly LoadStage[];
    orders?: () => Iterable<OrderImport>;
  },
): PlanReader {
  const inner = planReader(base);
  return {
    ...inner,
    meta() {
      const meta = inner.meta();
      const orders = patch.orders ? countOf(patch.orders()) : meta.counts.orders;
      return {
        ...meta,
        counts: { ...meta.counts, orders },
        ...(patch.loadOrder ? { loadOrder: patch.loadOrder } : {}),
      };
    },
    ...(patch.orders ? { orders: patch.orders } : {}),
  };
}

// ---------------------------------------------------------------------------
// Walking helpers
// ---------------------------------------------------------------------------

/** A set built while walking, which holds the keys and not the records. */
export function setOf<T, K>(items: Iterable<T>, key: (item: T) => K): Set<K> {
  const set = new Set<K>();
  for (const item of items) set.add(key(item));
  return set;
}

/** How many records satisfy `test`, or how many there are. */
export function countOf<T>(items: Iterable<T>, test?: (item: T) => boolean): number {
  let n = 0;
  for (const item of items) if (test === undefined || test(item)) n++;
  return n;
}

/** The first record that satisfies `test`; stops walking there. */
export function findOf<T>(items: Iterable<T>, test: (item: T) => boolean): T | undefined {
  for (const item of items) if (test(item)) return item;
  return undefined;
}

/** The records that satisfy `test`, as they are walked. */
export function* filterOf<T>(items: Iterable<T>, test: (item: T) => boolean): Generator<T> {
  for (const item of items) if (test(item)) yield item;
}
