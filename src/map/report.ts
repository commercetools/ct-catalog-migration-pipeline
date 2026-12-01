/**
 * Writing the plan out.
 *
 * `plan.json` is what the load stage consumes. `key-map.json` is split out
 * deliberately: it is the artefact a delta run and a rollback need, it is small,
 * and it should survive even if the plan is regenerated.
 */

import { join } from 'node:path';
import { makePrivateDir, writePrivateFile } from '../model/private-file.js';

import {
  indexVariants,
  pricesOf,
  type MigrationPlan,
  type PriceDraftImport,
  type StandalonePriceImport,
} from '../model/plan.js';
import { KEY_MAP_KINDS, planReader, setOf, type PlanSource } from '../model/plan-io.js';
import { fromTypedMoney } from './money.js';
import { stringifyArtefact } from '../model/artefact.js';

export interface PlanArtefacts {
  planPath: string;
  keyMapPath: string;
  decisionsPath: string;
  payloadsPath?: string;
}

/**
 * Writes `plan.json`, `key-map.json` and `decisions.json`.
 *
 * The plan is read through a reader, but `plan.json` is still one JSON
 * document, so it is assembled whole here: this is the write that caps a plan
 * at the longest string V8 holds, and the one a streaming writer replaces.
 */
export function writePlan(
  outDir: string,
  source: PlanSource,
  includePayloads: boolean,
): PlanArtefacts {
  makePrivateDir(outDir);
  const plan = planReader(source);
  const meta = plan.meta();

  const planPath = join(outDir, 'plan.json');
  writePrivateFile(
    planPath,
    stringifyArtefact(
      {
        loadOrder: meta.loadOrder,
        productTypes: [...plan.productTypes()],
        categories: [...plan.categories()],
        products: [...plan.products()],
        variants: [...plan.variants()],
        standalonePrices: [...plan.standalonePrices()],
        productSelections: [...plan.productSelections()],
        inventory: [...plan.inventory()],
        // Only when present: personal data, and absent from a catalog-only plan.
        ...(meta.counts.customers > 0 ? { customers: [...plan.customers()] } : {}),
        ...(meta.counts.orders > 0 ? { orders: [...plan.orders()] } : {}),
        prerequisites: meta.prerequisites,
        // Last, so a human skimming the file sees the catalog first — but
        // written unconditionally, because a plan with no provenance is one the
        // gate cannot vouch for.
        provenance: meta.provenance,
      },
      {
        artefact: 'plan.json',
        counts: {
          'variant(s)': meta.embeddedVariants + meta.counts.variants,
          'category(ies)': meta.counts.categories,
          'product(s)': meta.counts.products,
          'standalone price(s)': meta.counts.standalonePrices,
          'product selection(s)': meta.counts.productSelections,
          'inventory entry(ies)': meta.counts.inventory,
          'customer(s)': meta.counts.customers,
          'order(s)': meta.counts.orders,
          'tax category(ies)': meta.prerequisites.taxCategories?.length ?? 0,
          'product type(s)': meta.counts.productTypes,
        },
      },
    ),
  );

  const keyMapPath = join(outDir, 'key-map.json');
  const keyMap = Object.fromEntries(
    KEY_MAP_KINDS.map((kind) => [kind, Object.fromEntries(plan.keyMap(kind))]),
  );
  writePrivateFile(keyMapPath, JSON.stringify(keyMap, null, 2) + '\n');

  const decisionsPath = join(outDir, 'decisions.json');
  writePrivateFile(decisionsPath, JSON.stringify([...plan.decisions()], null, 2) + '\n');

  if (!includePayloads) return { planPath, keyMapPath, decisionsPath };

  // One product of each shape, rendered readably. Eyeballing a real payload
  // catches things a summary cannot — a price in the wrong currency, an
  // attribute that never got a value, a slug nobody would want in a URL.
  const payloadsPath = join(outDir, 'sample-payloads.md');
  writePrivateFile(payloadsPath, renderPayloads(plan));
  return { planPath, keyMapPath, decisionsPath, payloadsPath };
}

/**
 * One product per variant-count shape, written as the load will send it.
 *
 * "As it will be sent" means every resource that carries the product's data,
 * not just the product draft: under Modular the variants are their own
 * `VariantImport` resources, and under `priceMode: 'standalone'` the prices are
 * `StandalonePriceImport` resources keyed by SKU. Rendering only the product
 * left both out — so in standalone mode, the mode Modular forces, the file had
 * no prices in it and the money check it exists for could not be done.
 *
 * Exported for the tests.
 */
export function renderPayloads(source: PlanSource): string {
  const plan = planReader(source);
  const lines: string[] = ['# Sample payloads', ''];
  lines.push(
    'One product per variant-count shape, as it will be sent. Check the money values ' +
      'against the source before loading: minor-unit conversion is the defect that looks ' +
      'most like success.',
  );
  lines.push('');
  const standaloneCount = plan.meta().counts.standalonePrices;
  lines.push(
    standaloneCount > 0
      ? `Prices are Standalone Prices (${standaloneCount} in the plan), each a ` +
          'separate `StandalonePriceImport` keyed by SKU and loaded after the products.'
      : 'Prices are embedded in the variant drafts.',
  );
  lines.push('');

  // Through the index so a Modular plan, whose products carry no variants at
  // all, still groups by variant count rather than collapsing to one shape.
  const variantsByProduct = indexVariants(plan);
  const byShape = new Map<number, MigrationPlan['products'][number]>();
  for (const product of plan.products()) {
    const count = (variantsByProduct.get(product.key) ?? []).length;
    if (!byShape.has(count)) byShape.set(count, product);
  }

  // Indexed once: per-product filtering would be quadratic on exactly the
  // catalogs that are large enough to need standalone pricing.
  const standaloneBySku = new Map<string, StandalonePriceImport[]>();
  for (const price of plan.standalonePrices()) {
    const group = standaloneBySku.get(price.sku) ?? [];
    group.push(price);
    standaloneBySku.set(price.sku, group);
  }

  const detached = setOf(plan.variants(), (v) => v.key);

  for (const count of [...byShape.keys()].sort((a, b) => a - b)) {
    const product = byShape.get(count)!;
    const variants = variantsByProduct.get(product.key) ?? [];
    lines.push(`## \`${product.key}\` — ${count} variant(s)`);
    lines.push('');
    pushJson(lines, product);

    const ownVariants = variants.filter((v) => detached.has(v.key));
    if (ownVariants.length > 0) {
      lines.push(`Its ${ownVariants.length} \`VariantImport\` resource(s):`);
      lines.push('');
      for (const v of ownVariants) pushJson(lines, v);
    }

    const rows: { sku: string; kind: string; price: PriceDraftImport | StandalonePriceImport }[] =
      [];
    // A tier is money too, so it gets its own row, decoded back like the base
    // price: the minor-unit conversion is as easy to get wrong there.
    const pushWithTiers = (
      sku: string,
      kind: string,
      price: PriceDraftImport | StandalonePriceImport,
    ) => {
      rows.push({ sku, kind, price });
      for (const tier of price.tiers ?? []) {
        rows.push({
          sku,
          kind: `${kind} tier from ${tier.minimumQuantity}`,
          price: { ...price, value: tier.value, tiers: undefined },
        });
      }
    };
    for (const v of variants) {
      for (const p of pricesOf(v)) pushWithTiers(v.sku ?? v.key, 'embedded', p);
      for (const p of v.sku ? (standaloneBySku.get(v.sku) ?? []) : []) {
        pushWithTiers(v.sku!, 'standalone', p);
      }
    }

    const sampleStandalone = rows.find((r) => r.kind === 'standalone');
    if (sampleStandalone) {
      lines.push('One of its `StandalonePriceImport` resources:');
      lines.push('');
      pushJson(lines, sampleStandalone.price);
    }

    if (rows.length > 0) {
      lines.push('Prices decoded back from minor units:');
      lines.push('');
      lines.push('| SKU | Kind | Currency | Minor units | Decimal | Scope |');
      lines.push('| :--- | :--- | :--- | ---: | ---: | :--- |');
      for (const { sku, kind, price: p } of rows) {
        const scope = [
          p.country ? `country=${p.country}` : null,
          p.customerGroup ? `group=${p.customerGroup.key}` : null,
          p.channel ? `channel=${p.channel.key}` : null,
          p.validFrom || p.validUntil ? `valid ${p.validFrom ?? '-'}..${p.validUntil ?? '-'}` : null,
        ]
          .filter(Boolean)
          .join(', ');
        lines.push(
          `| \`${sku}\` | ${kind} | ${p.value.currencyCode} | ${p.value.centAmount} | ` +
            `${fromTypedMoney(p.value)} | ${scope || 'base'} |`,
        );
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function pushJson(lines: string[], value: unknown): void {
  lines.push('```json');
  lines.push(JSON.stringify(value, null, 2));
  lines.push('```');
  lines.push('');
}
