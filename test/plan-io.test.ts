/**
 * The plan reader and writer: the seam between the stages and where the plan
 * is kept.
 *
 * These tests pin what any storage behind the interface has to agree with: the
 * in-memory reader and writer are the reference.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateFeed } from '../src/contract/validate.js';
import { loadConfig } from '../src/model/config.js';
import { deriveProductTypes } from '../src/derive/product-types.js';
import { buildPlan } from '../src/map/plan.js';
import { renderPayloads, writePlan } from '../src/map/report.js';
import { auditPlan } from '../src/audit/gate.js';
import { planBatches } from '../src/load/batches.js';
import { reconcile, type ProjectSnapshot } from '../src/verify/reconcile.js';
import { keysOutsidePrefix } from '../src/teardown/run.js';
import {
  KEY_MAP_KINDS,
  MemoryPlanWriter,
  PLAN_KINDS,
  copyPlan,
  countOf,
  filterOf,
  findOf,
  isPlanReader,
  memoryPlanReader,
  overlayPlan,
  planReader,
  setOf,
  type PlanReader,
} from '../src/model/plan-io.js';
import { LOAD_ORDER, indexVariants, type MigrationPlan } from '../src/model/plan.js';

function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(resolve(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error('Could not locate the package root');
    dir = parent;
  }
  return dir;
}

const ROOT = packageRoot();
const SCHEMA = resolve(ROOT, 'schema', 'catalog-feed.schema.json');

function plan(fixture: string): MigrationPlan {
  const { config, feedDir } = loadConfig(resolve(ROOT, 'fixtures', fixture, 'migration.config.json'));
  const { feed } = validateFeed(feedDir, SCHEMA, config);
  return buildPlan(feed, deriveProductTypes(feed, config), config).plan;
}

test('reader: the counts are the collections, and the embedded variants are counted apart', () => {
  const p = plan('stores');
  const meta = memoryPlanReader(p).meta();
  assert.equal(meta.counts.products, p.products.length);
  assert.equal(meta.counts.categories, p.categories.length);
  assert.equal(meta.counts.productSelections, p.productSelections.length);
  assert.equal(
    meta.embeddedVariants,
    p.products.reduce((n, x) => n + (x.masterVariant ? 1 : 0) + (x.variants?.length ?? 0), 0),
  );
  assert.deepEqual(meta.loadOrder, p.loadOrder);
  assert.deepEqual(meta.prerequisites, p.prerequisites);
});

test('reader: every kind walks the same records as the plan holds, and walks again from the start', () => {
  const p = plan('modular-standalone');
  const r = memoryPlanReader(p);
  for (const kind of PLAN_KINDS) {
    assert.deepEqual([...r[kind]()], p[kind] ?? [], kind);
    assert.deepEqual([...r[kind]()], [...r[kind]()], `${kind} twice`);
  }
  assert.ok(r.meta().counts.variants > 0, 'a Modular plan keeps its variants as resources of their own');
  assert.deepEqual([...r.decisions()], p.decisions);
  for (const kind of KEY_MAP_KINDS) assert.deepEqual([...r.keyMap(kind)], Object.entries(p.keyMap[kind]));
});

test('reader: a plan written before a collection existed reads that collection as empty', () => {
  const p = plan('stores');
  const old = { ...p } as Partial<MigrationPlan>;
  delete old.customers;
  delete old.orders;
  delete old.variants;
  delete old.inventory;
  delete old.prerequisites;
  delete old.keyMap;
  const r = memoryPlanReader(old as MigrationPlan);
  assert.deepEqual([...r.customers()], []);
  assert.deepEqual([...r.orders()], []);
  assert.deepEqual([...r.variants()], []);
  assert.deepEqual([...r.keyMap('products')], []);
  assert.deepEqual(r.meta().prerequisites, { channels: [], customerGroups: [], stores: [] });
  assert.equal(r.meta().counts.orders, 0);
});

test('planReader: a plan is wrapped, a reader is returned as it is', () => {
  const p = plan('stores');
  const r = memoryPlanReader(p);
  assert.ok(!isPlanReader(p));
  assert.ok(isPlanReader(r));
  assert.equal(planReader(r), r);
  assert.deepEqual([...planReader(p).products()], p.products);
});

test('copy: reading a plan into the in-memory writer gives the same records, decisions, keys and meta', () => {
  for (const fixture of ['stores', 'modular-standalone', 'classic-standalone']) {
    const p = plan(fixture);
    const w = new MemoryPlanWriter();
    copyPlan(p, w);
    const out = memoryPlanReader(w.plan());
    const src = memoryPlanReader(p);
    for (const kind of PLAN_KINDS) assert.deepEqual([...out[kind]()], [...src[kind]()], `${fixture} ${kind}`);
    assert.deepEqual([...out.decisions()], [...src.decisions()], `${fixture} decisions`);
    for (const kind of KEY_MAP_KINDS) assert.deepEqual([...out.keyMap(kind)], [...src.keyMap(kind)], `${fixture} ${kind} keys`);
    assert.deepEqual(out.meta(), src.meta(), `${fixture} meta`);
  }
});

test('writer: the plan is available only once closed, and nothing is written after', () => {
  const w = new MemoryPlanWriter();
  w.write('categories', { key: 'a' });
  assert.throws(() => w.plan(), /not closed/);
  w.close({ loadOrder: LOAD_ORDER, prerequisites: { channels: [], customerGroups: [], stores: [] } });
  assert.deepEqual(w.plan().categories, [{ key: 'a' }]);
  assert.throws(() => w.write('categories', { key: 'b' }), /closed/);
  assert.throws(() => w.mapKey('products', 'x', 'y'), /closed/);
  assert.throws(() => w.close({ loadOrder: [], prerequisites: { channels: [], customerGroups: [], stores: [] } }), /closed/);
});

test('overlay: a narrowed load order or order list replaces only that, counts included', () => {
  const p = plan('stores');
  const base = memoryPlanReader(p);
  const narrowed = overlayPlan(p, { loadOrder: ['product-type', 'category'] });
  assert.deepEqual(narrowed.meta().loadOrder, ['product-type', 'category']);
  assert.deepEqual([...narrowed.products()], p.products);
  assert.deepEqual(narrowed.meta().counts, base.meta().counts);

  const order = { orderNumber: '1' } as never;
  const withOrders = overlayPlan(p, { orders: () => [order, order] });
  assert.equal(withOrders.meta().counts.orders, 2);
  assert.deepEqual([...withOrders.orders()], [order, order]);
  assert.deepEqual(withOrders.meta().loadOrder, p.loadOrder);
});

test('indexVariants: a reader and a plan give the same index, in either catalog model', () => {
  for (const fixture of ['stores', 'modular-standalone']) {
    const p = plan(fixture);
    const fromPlan = indexVariants(p);
    const fromReader = indexVariants(memoryPlanReader(p));
    assert.deepEqual([...fromReader], [...fromPlan], fixture);
  }
});

test('helpers: setOf, countOf, findOf and filterOf walk once and stop where they can', () => {
  let walked = 0;
  function* numbers(): Generator<number> {
    for (const n of [1, 2, 3, 4]) {
      walked++;
      yield n;
    }
  }
  assert.deepEqual([...setOf(numbers(), (n) => n % 2)], [1, 0]);
  assert.equal(countOf(numbers()), 4);
  assert.equal(countOf(numbers(), (n) => n > 2), 2);
  walked = 0;
  assert.equal(findOf(numbers(), (n) => n === 2), 2);
  assert.equal(walked, 2, 'findOf stops at the first match');
  assert.deepEqual([...filterOf(numbers(), (n) => n > 3)], [4]);
});

// ---------------------------------------------------------------------------
// Consumers behind a reader that is not an array
// ---------------------------------------------------------------------------

/**
 * A reader whose collections are generators: each call is a fresh walk, and
 * nothing can take a length, index or map them. A stage that still treats a
 * collection as an array throws here, which is what a storage that streams
 * would do to it.
 */
function lazyReader(p: MigrationPlan): PlanReader {
  const inner = memoryPlanReader(p);
  const walk = <T>(items: () => Iterable<T>) =>
    function* (): Generator<T> {
      yield* items();
    };
  return {
    meta: () => inner.meta(),
    productTypes: walk(() => inner.productTypes()),
    categories: walk(() => inner.categories()),
    products: walk(() => inner.products()),
    variants: walk(() => inner.variants()),
    standalonePrices: walk(() => inner.standalonePrices()),
    productSelections: walk(() => inner.productSelections()),
    inventory: walk(() => inner.inventory()),
    customers: walk(() => inner.customers()),
    orders: walk(() => inner.orders()),
    decisions: walk(() => inner.decisions()),
    keyMap: (kind) => walk(() => inner.keyMap(kind))(),
  };
}

function built(fixture: string) {
  const { config, feedDir } = loadConfig(resolve(ROOT, 'fixtures', fixture, 'migration.config.json'));
  const { feed } = validateFeed(feedDir, SCHEMA, config);
  return { plan: buildPlan(feed, deriveProductTypes(feed, config), config).plan, config };
}

const CONSUMER_FIXTURES = ['stores', 'modular-standalone', 'classic-standalone', 'plan-edges'];

function emptySnapshot(): ProjectSnapshot {
  return {
    productTypes: new Map(), categories: new Map(), products: new Map(), variants: new Map(),
    standalonePrices: new Map(), productSelections: new Map(), inventory: new Map(), stores: new Map(),
    categoryKeyById: new Map(), productTypeKeyById: new Map(), productSelectionKeyById: new Map(),
  };
}

test('consumers: audit gives the same findings and counts behind a generator reader as on the plan', () => {
  for (const fixture of CONSUMER_FIXTURES) {
    const { plan: p, config } = built(fixture);
    assert.deepEqual(auditPlan(lazyReader(p), config), auditPlan(p, config), fixture);
  }
});

test('consumers: the batch planner and the prefix check agree behind a generator reader', () => {
  for (const fixture of CONSUMER_FIXTURES) {
    const { plan: p, config } = built(fixture);
    assert.deepEqual(planBatches(lazyReader(p), config), planBatches(p, config), `${fixture} batches`);
    assert.deepEqual(keysOutsidePrefix(lazyReader(p), 'nope-'), keysOutsidePrefix(p, 'nope-'), `${fixture} prefix`);
  }
});

test('consumers: reconcile agrees behind a generator reader, whatever the project holds', () => {
  for (const fixture of CONSUMER_FIXTURES) {
    const { plan: p, config } = built(fixture);
    assert.deepEqual(reconcile(lazyReader(p), emptySnapshot(), config), reconcile(p, emptySnapshot(), config), fixture);
  }
});

test('consumers: the written artefacts are byte for byte the same behind a generator reader', () => {
  for (const fixture of CONSUMER_FIXTURES) {
    const { plan: p } = built(fixture);
    const a = mkdtempSync(join(tmpdir(), 'ct-plan-io-a-'));
    const b = mkdtempSync(join(tmpdir(), 'ct-plan-io-b-'));
    const fromPlan = writePlan(a, p, true);
    const fromReader = writePlan(b, lazyReader(p), true);
    for (const key of ['planPath', 'keyMapPath', 'decisionsPath', 'payloadsPath'] as const) {
      assert.equal(readFileSync(fromReader[key]!, 'utf8'), readFileSync(fromPlan[key]!, 'utf8'), `${fixture} ${key}`);
    }
    assert.equal(renderPayloads(lazyReader(p)), renderPayloads(p), `${fixture} payloads`);
  }
});
