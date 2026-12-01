/**
 * Feed + derived model → commercetools drafts.
 *
 * This stage constructs; it does not verify. Anything that has to be *resolved*
 * happens here — slugs, order hints, master variants, minor units — and the
 * audit gate then checks the result against the invariants the API enforces at
 * write time. Keeping the two apart means the audit can be trusted: it reads
 * the plan, not the intentions behind it.
 */

import type { PipelineConfig } from '../model/config.js';
import { fractionDigitsFor } from '../model/config.js';
import type {
  AttributeValue,
  CatalogFeed,
  FeedAsset,
  FeedPrice,
  FeedVariant,
} from '../model/feed.js';
import { taxRateScope, type FeedCustomer, type FeedOrder } from '../model/feed.js';
import {
  attributeDefinitionsOf,
  LOAD_ORDER,
  typedAttribute,
  variantsOf,
  type Asset,
  type Attribute,
  type AttributeDefinition,
  type AttributeType,
  type CategoryImport,
  type CategoryKeyReference,
  type CustomerImport,
  type DerivedModel,
  type OrderImport,
  type Image,
  type InventoryImport,
  type MappingDecision,
  type MigrationPlan,
  type Money,
  type PlannedTaxCategory,
  type PlannedTaxRate,
  type PriceDraftImport,
  type PriceTier,
  type ProductDraftImport,
  type ProductVariantDraftImport,
  type ProductKeyReference,
  type ProductSelectionAssignment,
  type ProductSelectionImport,
  type ProductSelectionMode,
  type StandalonePriceImport,
  type VariantImport,
} from '../model/plan.js';
import type { Diagnostic } from '../contract/validate.js';
import { allocateSlug, chooseMasterSku, orderHint, resourceKey } from './identity.js';
import { toTypedMoney } from './money.js';
import { noProgress, pollEvery, type Progress } from '../progress/progress.js';

/** Soft project limit on Categories. */
const MAX_CATEGORIES = 10000;

export interface PlanResult {
  plan: MigrationPlan;
  diagnostics: Diagnostic[];
}

export function buildPlan(
  feed: CatalogFeed,
  model: DerivedModel,
  config: PipelineConfig,
  progress: Progress = noProgress,
): PlanResult {
  const diagnostics: Diagnostic[] = [];
  const decisions: MappingDecision[] = [];

  // The 'native' strategy puts invariant attributes at Product level, which is
  // a different write shape than replicating them across variants. Refusing is
  // honest; silently writing them to the wrong place is not.
  if (config.productTypes.productLevelStrategy === 'native') {
    diagnostics.push({
      severity: 'error',
      code: 'native-product-level-not-mapped',
      message:
        "productTypes.productLevelStrategy is 'native', which derive supports but plan " +
        'does not yet: writing values to native Product-level attributes is a different ' +
        "shape from replicating them across variants. Use 'sameForAll' for now.",
    });
  }

  const categories = mapCategories(feed, config, decisions, diagnostics);
  const activity = progress.activity('plan');
  const pulse = pollEvery(progress);
  let mapped = 0;
  const totalProducts = feed.products.size;
  activity.status(
    () => `mapping products: ${mapped.toLocaleString('en-US')}/${totalProducts.toLocaleString('en-US')}`,
  );
  const { products, variants, standalonePrices } = mapProducts(
    feed,
    model,
    config,
    decisions,
    diagnostics,
    () => {
      mapped++;
      pulse();
    },
  );
  activity.done();

  // Recorded once with a count rather than per image: the decision is the host,
  // and it is the kind of thing that is only visibly wrong on a storefront.
  // Asset sources resolve against the same base, so they count too: a feed
  // whose only relative URLs were asset sources (dogfood run 5) recorded no
  // decision at all.
  if (config.media?.baseUrl !== undefined) {
    const relative = (urls: string[]) => urls.filter((u) => !isAbsoluteUrl(u)).length;
    const sources = (assets: { sources: { uri: string }[] }[] | undefined) =>
      (assets ?? []).flatMap((a) => a.sources.map((s) => s.uri));
    let images = 0;
    let assets = 0;
    for (const v of feed.variants.values()) {
      images += relative((v.images ?? []).map((i) => i.url));
      assets += relative(sources(v.assets));
    }
    for (const c of feed.categories.values()) assets += relative(sources(c.assets));
    if (images + assets > 0) {
      const counts = [
        ...(images > 0 ? [`${images} relative image URL(s)`] : []),
        ...(assets > 0 ? [`${assets} relative asset source URI(s)`] : []),
      ].join(' and ');
      decisions.push({
        subject: 'media',
        outcome: `${counts} resolved against ${config.media.baseUrl}`,
        rationale:
          'The source stored media paths relative to its own site and kept the host ' +
          'elsewhere, so the host came from the configuration rather than the export. ' +
          'commercetools serves these URLs verbatim: if this base is wrong, every one of ' +
          'those files 404s and nothing in the pipeline or the project can detect it. ' +
          'Whoever owns the storefront or CDN should confirm the value, and one loaded ' +
          'image should be opened before the catalog is published.',
        review: true,
      });
    }
  }

  // The master-variant choice is recorded per product by `mapProducts`, but
  // under Modular it cannot be *expressed*: a Modular Product has
  // `defaultVariant` instead of a master variant, and `defaultVariant` appears
  // nowhere in the Import API. So the choice is made, logged, and then not
  // written — which is information loss, and has to be declared as such rather
  // than left for someone to notice a storefront defaulting arbitrarily.
  if (config.target.catalogModel === 'Modular' && variants.length > 0) {
    decisions.push({
      subject: 'defaultVariant',
      outcome: `not set on ${products.length} product(s)`,
      rationale:
        'Modular replaces the master variant with Product.defaultVariant, and the Import ' +
        'API has no field for it — so the deterministic choice this pipeline makes cannot ' +
        'be imported. Products load with no default variant, and a storefront picking one ' +
        'arbitrarily is the visible symptom. Setting them needs a pass over the HTTP API ' +
        'after the load, which this pipeline does not do.',
      lossy: true,
      review: true,
    });
  }

  // Recorded once rather than per price: the consequence is a scope, and it is
  // the kind of thing that surfaces as a 403 an hour into a load otherwise.
  if (config.target.priceMode === 'standalone') {
    decisions.push({
      subject: 'pricing',
      outcome: `${standalonePrices.length} Standalone Price(s); product priceMode 'Standalone'`,
      rationale:
        'target.priceMode is standalone, so prices are written as StandalonePrice resources ' +
        'keyed by SKU rather than inside the variants. The load needs the ' +
        'manage_standalone_prices scope, which manage_products does not grant. Price ' +
        'selection reads Standalone Prices only for products whose priceMode says so, ' +
        'which is why it is set explicitly on every product draft.',
      review: true,
    });
  }

  if (categories.length > MAX_CATEGORIES) {
    diagnostics.push({
      severity: 'warning',
      code: 'category-limit',
      message:
        `${categories.length} categories exceed the soft project limit of ${MAX_CATEGORIES}. ` +
        'Arrange a limit increase before the load.',
    });
  }

  const keyMap = {
    categories: Object.fromEntries(categories.map((c) => [stripPrefix(c.key, config), c.key])),
    products: Object.fromEntries(products.map((p) => [stripPrefix(p.key, config), p.key])),
    // Both shapes: under Modular the variants are not inside the products, and
    // a key map missing them would leave a teardown unable to find what this
    // migration created.
    variants: Object.fromEntries([
      ...products.flatMap((p) => variantsOf(p).map((v) => [v.sku ?? v.key, v.key] as const)),
      ...variants.map((v) => [v.sku, v.key] as const),
    ]),
  };

  // Keys verbatim, not prefixed: a price references the project's own channel
  // key, and the channel was created by whoever set up the stores — long
  // before this migration ran. Prefixing would point every price at a channel
  // that does not exist.
  const prerequisites = {
    channels: [...feed.channels.values()].map((c) => ({
      key: c.code,
      roles: [...c.roles],
      ...(c.name ? { name: c.name } : {}),
    })),
    customerGroups: [...feed.customerGroups.values()].map((g) => ({
      key: g.code,
      name: g.name ?? g.code,
    })),
    // Verbatim like channels: a tax category is usually shared with shipping
    // methods and belongs to whoever owns tax, not to this migration.
    taxCategories: buildTaxCategories(feed, decisions),
    // Verbatim for the same reason as channels: a store's key belongs to the
    // project, not to this migration. Its *selections*, by contrast, are
    // resources the migration creates, so those references are prefixed.
    stores: [...feed.stores.values()].map((st) => ({
      key: st.code,
      ...(st.name ? { name: st.name } : {}),
      ...(st.languages ? { languages: [...st.languages] } : {}),
      ...(st.countries ? { countries: [...st.countries] } : {}),
      distributionChannels: [...(st.distributionChannels ?? [])],
      supplyChannels: [...(st.supplyChannels ?? [])],
      productSelections: (st.productSelections ?? []).map((x) => ({
        key: resourceKey(config.keys.prefix, x.code),
        active: x.active ?? true,
      })),
    })),
  };

  const productSelections = buildProductSelections(feed, config, decisions);
  const inventory = buildInventory(feed, config, decisions);
  const customers = buildCustomers(feed, config, decisions);
  const orders = buildOrders(feed, config, decisions, diagnostics);

  for (const group of feed.customerGroups.values()) {
    if (group.name === undefined) {
      decisions.push({
        subject: `customerGroup:${group.code}`,
        outcome: 'name taken from the code',
        rationale:
          'CustomerGroup.name is required by the API and the feed supplied none, so the ' +
          'code stands in. Only visible if this pipeline ever creates the group — today ' +
          'it only verifies that the project already holds it.',
        lossy: true,
      });
    }
  }

  return {
    plan: {
      productTypes: [...model.productTypes.values()],
      categories,
      products,
      variants,
      standalonePrices,
      productSelections,
      inventory,
      ...(customers.length > 0 ? { customers } : {}),
      ...(orders.length > 0 ? { orders } : {}),
      prerequisites,
      decisions: [...model.decisions, ...decisions],
      keyMap,
      loadOrder: LOAD_ORDER,
    },
    diagnostics,
  };
}

/**
 * Feed tax categories into the drafts `load` creates when one is missing.
 *
 * Recorded per category for review, because this is the one prerequisite
 * whose content changes what a shopper pays: `includedInPrice` decides whether
 * every price is read as gross or net. The decision states the rates plainly
 * and says what happens when the category already exists — nothing — so the
 * sign-off is on the right thing.
 *
 * Two names can be missing and both are derived: the category's, from its
 * code, and each rate's, from country and amount. A rate's name is printed on
 * orders as the tax portion, so a derived one is flagged rather than slipped
 * onto invoices unannounced.
 */
function buildTaxCategories(
  feed: CatalogFeed,
  decisions: MappingDecision[],
): PlannedTaxCategory[] {
  const out: PlannedTaxCategory[] = [];

  for (const category of feed.taxCategories.values()) {
    const derivedNames: string[] = [];
    const rates: PlannedTaxRate[] = (category.rates ?? []).map((rate) => {
      const name = rate.name ?? `${taxRateScope(rate)} ${formatPercent(rate.amount)}`;
      if (rate.name === undefined) derivedNames.push(name);
      return {
        name,
        amount: rate.amount,
        includedInPrice: rate.includedInPrice,
        ...(rate.taxRoundingTarget !== undefined
          ? { taxRoundingTarget: rate.taxRoundingTarget }
          : {}),
        country: rate.country,
        ...(rate.state !== undefined ? { state: rate.state } : {}),
        ...(rate.subRates !== undefined
          ? { subRates: rate.subRates.map((s) => ({ name: s.name, amount: s.amount })) }
          : {}),
      };
    });

    out.push({
      key: category.code,
      name: category.name ?? category.code,
      ...(category.description !== undefined ? { description: category.description } : {}),
      rates,
    });

    decisions.push({
      subject: `taxCategory:${category.code}`,
      outcome:
        rates.length === 0
          ? 'no rates'
          : rates
              .map(
                (r) =>
                  `${taxRateScope(r)} ${formatPercent(r.amount)} ` +
                  (r.includedInPrice ? 'included' : 'added') +
                  (r.taxRoundingTarget ? `, rounds the ${r.taxRoundingTarget === 'Tax' ? 'tax amount' : 'net price'}` : '') +
                  (r.subRates
                    ? ` (${r.subRates.map((s) => `${s.name} ${formatPercent(s.amount)}`).join(' + ')})`
                    : ''),
              )
              .join('; '),
      rationale:
        (rates.length === 0
          ? 'No rates: right for External or ExternalAmount tax mode, where an outside ' +
            'service supplies them; under Platform no cart can tax these products. '
          : '"Included" means prices are gross for that country and tax is derived out ' +
            'of them; "added" means they are net and tax goes on top. Backwards, every ' +
            'price is off by the rate. ') +
        'These rates are used only if the project lacks the category: an existing one ' +
        "is never modified, so the project's rates apply and preflight names any " +
        'difference.' +
        (category.name === undefined ? ' Name taken from the code.' : '') +
        (derivedNames.length > 0
          ? ` Rate name(s) derived — ${derivedNames.map((n) => `'${n}'`).join(', ')} — ` +
            'and a rate name is printed on orders as the tax portion.'
          : ''),
      review: true,
    });
  }

  return out;
}

/**
 * Feed customers into `CustomerImport` resources.
 *
 * Empty unless the config opts in; `validate` has already refused customer
 * records without it, so the check here only guards a plan built by other
 * means.
 *
 * Every customer is imported with `authenticationMode: 'ExternalAuth'`, which
 * is what lets the API take a customer with no password. The feed has no
 * password field, so there is nothing else to send, and a random password
 * generated here would sit in `plan.json` and `load-requests.json`.
 *
 * The feed names addresses by code; the Import API takes positions in the
 * address array. The positions are computed here from the order the addresses
 * are written in, so the code-to-index mapping lives in one place.
 *
 * The decision recorded for review carries counts only. `MODEL-REVIEW.md` is
 * read, shared and committed by people who should not receive a customer list.
 */
function buildCustomers(
  feed: CatalogFeed,
  config: PipelineConfig,
  decisions: MappingDecision[],
): CustomerImport[] {
  if (feed.customers.size === 0 || config.entities?.customers !== true) return [];

  const out: CustomerImport[] = [];
  let storeScoped = 0;
  let withAddresses = 0;
  for (const customer of feed.customers.values()) {
    out.push(customerImport(customer, config.keys.prefix));
    if (customer.stores !== undefined) storeScoped++;
    if ((customer.addresses ?? []).length > 0) withAddresses++;
  }

  decisions.push({
    subject: 'customers',
    outcome:
      `${out.length} customer(s), ${storeScoped} Store-specific, ${withAddresses} with ` +
      'addresses; authenticationMode ExternalAuth, no passwords',
    rationale:
      'No source password hash can be imported, so customers are created without a ' +
      'password, under ExternalAuth. Signing in afterwards is up to the implementation: ' +
      'an external identity provider, or a password reset the implementation sends. ' +
      'Every customer is keyed on its source code, never its email. plan.json and ' +
      'load-requests.json now hold personal data.',
    review: true,
  });

  return out;
}

function customerImport(customer: FeedCustomer, prefix: string): CustomerImport {
  const addresses = customer.addresses ?? [];
  const index = new Map(addresses.map((a, i) => [a.code, i]));
  const at = (code: string) => index.get(code)!;
  const { code, _type, addresses: _a, stores, customerGroup, defaultShippingAddress,
    defaultBillingAddress, shippingAddresses, billingAddresses, ...fields } = customer;

  return {
    key: resourceKey(prefix, code),
    ...fields,
    authenticationMode: 'ExternalAuth',
    ...(customerGroup !== undefined
      ? { customerGroup: { typeId: 'customer-group' as const, key: customerGroup } }
      : {}),
    ...(stores !== undefined
      ? { stores: stores.map((key) => ({ typeId: 'store' as const, key })) }
      : {}),
    ...(addresses.length > 0
      ? { addresses: addresses.map(({ code: addressCode, ...rest }) => ({ key: addressCode, ...rest })) }
      : {}),
    ...(defaultShippingAddress !== undefined
      ? { defaultShippingAddress: at(defaultShippingAddress) }
      : {}),
    ...(defaultBillingAddress !== undefined
      ? { defaultBillingAddress: at(defaultBillingAddress) }
      : {}),
    ...(shippingAddresses !== undefined ? { shippingAddresses: shippingAddresses.map(at) } : {}),
    ...(billingAddresses !== undefined ? { billingAddresses: billingAddresses.map(at) } : {}),
  };
}

/**
 * Feed orders into `OrderImport` resources.
 *
 * Empty unless the config opts in. Three choices are made here and recorded:
 *
 * - **The order number is kept verbatim** and is the resource's identity,
 *   because customers and support quote it. Orders are therefore outside
 *   `keys.prefix`.
 * - **A SKU the feed does not declare becomes a custom line item.** History
 *   names products that no longer exist; a line item would resolve against no
 *   variant and fail the whole order. A custom line item keeps name, price,
 *   quantity and tax, and loses only the product link — counted as lossy.
 * - **`inventoryMode` and `store` are never set.** Any inventory mode
 *   decrements stock for orders fulfilled long ago, and a store silently drops
 *   prices, languages and stock outside its configuration.
 *
 * Amounts are converted on the digit string as everywhere else; an amount
 * `validate` would have refused is skipped here with an error rather than
 * guessed at, in case the plan is built without it.
 */
function buildOrders(
  feed: CatalogFeed,
  config: PipelineConfig,
  decisions: MappingDecision[],
  diagnostics: Diagnostic[],
): OrderImport[] {
  if (feed.orders.size === 0 || config.entities?.orders !== true) return [];

  const out: OrderImport[] = [];
  let customLines = 0;
  let guest = 0;
  let withShipping = 0;
  const unknownSkus = new Set<string>();

  for (const order of feed.orders.values()) {
    const built = orderImport(order, feed, config);
    if (!built.ok) {
      diagnostics.push({ severity: 'error', code: 'order-not-planned', message: built.reason });
      continue;
    }
    out.push(built.order);
    customLines += built.customLines.length;
    for (const sku of built.customLines) unknownSkus.add(sku);
    if (order.customer === undefined) guest++;
    if (order.shipping !== undefined) withShipping++;
  }

  decisions.push({
    subject: 'orders',
    outcome:
      `${out.length} order(s), ${guest} without a customer account; order numbers verbatim; ` +
      'inventoryMode and store not set',
    rationale:
      'Imported as snapshots: totals as given, never recomputed. The order number is kept ' +
      'because customers and support quote it, so orders are the one collection outside ' +
      'keys.prefix. Importing emits OrderImported for every order, which any subscription ' +
      'listening for it receives. plan.json and load-requests.json now hold personal data.',
    review: true,
  });
  if (out.length > 0) {
    decisions.push({
      subject: 'orders:shipping',
      outcome:
        `${withShipping} of ${out.length} order(s) carry a shipping charge, with the method named ` +
        'and not referenced; no deliveries, parcels, tracking or returns are loaded',
      rationale:
        'The charge and the method name are what an order history prints, and they make the ' +
        'order total add up. The method is not referenced because a shipping method the project ' +
        'does not hold would leave the whole order unresolved until it expires, and a method an ' +
        'order references cannot be deleted. Deliveries, parcels and returns name their line ' +
        'items by a platform-generated id, which the import cannot set, so they are not carried: ' +
        'an imported order shows no tracking and no return, whatever the source held.',
      lossy: true,
    });
  }
  if (customLines > 0) {
    decisions.push({
      subject: 'orders:custom-line-items',
      outcome: `${customLines} line(s) for ${unknownSkus.size} SKU(s) the feed does not declare became custom line items`,
      rationale:
        'Their SKUs match no variant in the feed, usually discontinued products, and a line ' +
        'item for a variant that does not exist fails the whole order. As custom line items ' +
        'they keep name, unit price, quantity and tax rate, and lose the link to a product.',
      lossy: true,
    });
  }
  return out;
}

type BuiltOrder =
  | { ok: true; order: OrderImport; customLines: string[] }
  | { ok: false; reason: string };

function orderImport(order: FeedOrder, feed: CatalogFeed, config: PipelineConfig): BuiltOrder {
  const digits = config.market.currencyFractionDigits[order.currency];
  if (digits === undefined) {
    return { ok: false, reason: `Order '${order.orderNumber}': ${order.currency} has no fractionDigits.` };
  }
  let failure: string | undefined;
  const money = (amount: string): Money => {
    const r = toTypedMoney(amount, order.currency, digits);
    if (!r.ok) {
      failure ??= `Order '${order.orderNumber}': ${r.reason}`;
      return { type: 'centPrecision', currencyCode: order.currency, centAmount: 0, fractionDigits: digits };
    }
    return r.money;
  };
  const times = (m: Money, n: number): Money => ({ ...m, centAmount: m.centAmount * n });

  const lineItems: NonNullable<OrderImport['lineItems']>[number][] = [];
  const customLineItems: NonNullable<OrderImport['customLineItems']>[number][] = [];
  const customLines: string[] = [];
  order.lineItems.forEach((line, i) => {
    const unit = money(line.price);
    const taxRate = line.taxRate ? { ...line.taxRate } : undefined;
    const variant = feed.variants.get(line.sku);
    if (variant) {
      lineItems.push({
        product: { typeId: 'product', key: resourceKey(config.keys.prefix, variant.product) },
        name: line.name,
        // The SKU alone is refused ("invalid product variant identification information");
        // the key reference names the same variant the plan creates under variantKey().
        variant: {
          sku: line.sku,
          productVariant: { typeId: 'product-variant', key: variantKey(config.keys.prefix, line.sku) },
        },
        price: { value: unit },
        quantity: line.quantity,
        ...(taxRate ? { taxRate } : {}),
      });
    } else {
      customLines.push(line.sku);
      customLineItems.push({
        name: line.name,
        money: unit,
        totalPrice: times(unit, line.quantity),
        quantity: line.quantity,
        // Unique within the order: two lines may carry the same old SKU.
        slug: `${slugSafeSku(line.sku) || 'line'}-${i + 1}`,
        ...(taxRate ? { taxRate } : {}),
      });
    }
  });

  const built: OrderImport = {
    orderNumber: order.orderNumber,
    totalPrice: money(order.totalPrice),
    ...(lineItems.length > 0 ? { lineItems } : {}),
    ...(customLineItems.length > 0 ? { customLineItems } : {}),
    ...(order.customer !== undefined
      ? { customer: { typeId: 'customer' as const, key: resourceKey(config.keys.prefix, order.customer) } }
      : {}),
    ...(order.customerEmail !== undefined ? { customerEmail: order.customerEmail } : {}),
    ...(order.customerGroup !== undefined
      ? { customerGroup: { typeId: 'customer-group' as const, key: order.customerGroup } }
      : {}),
    ...(order.country !== undefined ? { country: order.country } : {}),
    ...(order.completedAt !== undefined ? { completedAt: order.completedAt } : {}),
    ...(order.orderState !== undefined ? { orderState: order.orderState } : {}),
    ...(order.shipmentState !== undefined ? { shipmentState: order.shipmentState } : {}),
    ...(order.paymentState !== undefined ? { paymentState: order.paymentState } : {}),
    ...(order.shippingAddress !== undefined ? { shippingAddress: { ...order.shippingAddress } } : {}),
    ...(order.billingAddress !== undefined ? { billingAddress: { ...order.billingAddress } } : {}),
    ...(order.shipping !== undefined
      ? {
          shippingInfo: {
            shippingMethodName: order.shipping.methodName,
            price: money(order.shipping.price),
            // Required by the API. The charge as sold is the only rate known here.
            shippingRate: { price: money(order.shipping.price) },
            ...(order.shipping.taxRate !== undefined ? { taxRate: { ...order.shipping.taxRate } } : {}),
          },
        }
      : {}),
    ...(order.taxedPrice !== undefined
      ? {
          taxedPrice: {
            totalNet: money(order.taxedPrice.totalNet),
            totalGross: money(order.taxedPrice.totalGross),
            taxPortions: order.taxedPrice.taxPortions.map((p) => ({
              ...(p.name !== undefined ? { name: p.name } : {}),
              rate: p.rate,
              amount: money(p.amount),
            })),
          },
        }
      : {}),
  } as OrderImport;

  return failure ? { ok: false, reason: failure } : { ok: true, order: built, customLines };
}

/** 0.2 → "20%", 0.075 → "7.5%" — without the float noise 0.07 * 100 carries. */
function formatPercent(fraction: number): string {
  return `${Number((fraction * 100).toFixed(4))}%`;
}

/**
 * Feed stock into `InventoryImport` resources.
 *
 * The only real decision here is the key, which the Import API requires and
 * the feed does not supply. It is derived from the identity pair — SKU, plus
 * supply channel where there is one — for the same reason a price key is
 * derived from its scope: a second run over refreshed stock has to resolve to
 * the same key, or it creates a parallel entry for a `(sku, supplyChannel)`
 * that already has one and the API rejects it.
 *
 * Sanitising the SKU is what makes two SKUs able to collide on one key
 * (`A/1` and `A-1` both become `A-1`), so the collision is checked rather
 * than assumed away: the alternative is one silently overwriting the other's
 * stock.
 */
function buildInventory(
  feed: CatalogFeed,
  config: PipelineConfig,
  decisions: MappingDecision[],
): InventoryImport[] {
  if (feed.inventoryEntries.size === 0) return [];

  const entries: InventoryImport[] = [];
  const byKey = new Map<string, string>();
  let channelScoped = 0;

  for (const [id, entry] of feed.inventoryEntries) {
    const parts = [slugSafeSku(entry.sku)];
    if (entry.supplyChannel !== undefined) {
      parts.push(slugSafeSku(entry.supplyChannel));
      channelScoped++;
    }
    const key = resourceKey(config.keys.prefix, parts.join('-')).slice(0, 256);

    const clash = byKey.get(key);
    if (clash !== undefined && clash !== id) {
      decisions.push({
        subject: `inventoryEntry:${id}`,
        outcome: `key collision with ${clash}; entry skipped`,
        rationale:
          `Both identities sanitise to the key '${key}'. Importing both would leave ` +
          'whichever arrived last holding the stock for both, so neither is guessed at. ' +
          'Give the SKUs keys that differ in [A-Za-z0-9_-], or supply stock for them ' +
          'separately.',
        lossy: true,
      });
      continue;
    }
    byKey.set(key, id);

    entries.push({
      key,
      sku: entry.sku,
      quantityOnStock: entry.quantityOnStock,
      ...(entry.supplyChannel !== undefined
        ? { supplyChannel: { typeId: 'channel' as const, key: entry.supplyChannel } }
        : {}),
      ...(entry.restockableInDays !== undefined
        ? { restockableInDays: entry.restockableInDays }
        : {}),
      ...(entry.expectedDelivery !== undefined
        ? { expectedDelivery: entry.expectedDelivery }
        : {}),
    });
  }

  decisions.push({
    subject: 'inventory',
    outcome: `${entries.length} InventoryEntry resource(s), ${channelScoped} channel-scoped`,
    rationale:
      'Stock is loaded as InventoryEntry resources keyed on (sku, supplyChannel), so a ' +
      'later run over refreshed stock updates rather than duplicating. quantityOnStock is ' +
      'taken as overall stock including anything reserved; availableQuantity is computed ' +
      'by the platform and is not importable.',
  });

  return entries;
}

/**
 * Inverts product-side membership into `ProductSelectionImport` resources.
 *
 * The feed authors membership on the product (`selections: [...]`) because one
 * record per line is the contract's defining property. The Import API wants
 * the opposite: assignments are a field *on the selection*.
 *
 * The inversion is not merely convenience. The Import API removes omitted
 * fields on update, so a selection's assignments cannot be split across
 * resources — the last resource for a key would silently drop everything the
 * others carried. Each selection therefore emits exactly **one** resource with
 * its complete list, however long that is.
 */
function buildProductSelections(
  feed: CatalogFeed,
  config: PipelineConfig,
  decisions: MappingDecision[],
): ProductSelectionImport[] {
  if (feed.productSelections.size === 0) return [];

  const assignments = new Map<string, ProductSelectionAssignment[]>();

  // Feed order, so a re-run produces a byte-identical resource. An assignment
  // list whose order drifts would make every plan diff noise.
  for (const product of feed.products.values()) {
    for (const m of product.selections ?? []) {
      if (!feed.productSelections.has(m.code)) continue; // already an error in validate
      const list = assignments.get(m.code) ?? [];
      const productRef = {
        typeId: 'product' as const,
        key: resourceKey(config.keys.prefix, product.code),
      };
      const mode = feed.productSelections.get(m.code)!.mode ?? 'Individual';

      // `variantSelection` and `variantExclusion` are mutually exclusive, and
      // which one an `excludeSkus` list becomes depends on the selection's
      // mode: under Individual it means "all this product's variants except
      // these", under IndividualExclusion it means "exclude these".
      if (m.includeSkus && m.includeSkus.length > 0) {
        list.push({
          product: productRef,
          variantSelection: { type: 'includeOnly', skus: [...m.includeSkus] },
        });
      } else if (m.excludeSkus && m.excludeSkus.length > 0) {
        list.push(
          mode === 'IndividualExclusion'
            ? { product: productRef, variantExclusion: { skus: [...m.excludeSkus] } }
            : {
                product: productRef,
                variantSelection: { type: 'includeAllExcept', skus: [...m.excludeSkus] },
              },
        );
      } else {
        list.push({ product: productRef });
      }
      assignments.set(m.code, list);
    }
  }

  const out: ProductSelectionImport[] = [];
  for (const selection of feed.productSelections.values()) {
    const list = assignments.get(selection.code) ?? [];
    const mode = (selection.mode ?? 'Individual') as ProductSelectionMode;

    decisions.push({
      subject: `productSelection:${selection.code}`,
      outcome: `mode ${mode}, ${list.length} assignment(s)`,
      rationale:
        `A selection's mode is fixed when it is created — there is no update action that ` +
        `changes it — so ${mode} is permanent for this key. ` +
        (mode === 'Individual'
          ? 'As an allowlist, only the assigned products are offered in any store using it.'
          : 'As a denylist, every product *except* the assigned ones is offered.'),
      irreversible: true,
      review: true,
    });

    // Worth saying out loud rather than discovering at load time: the whole
    // list travels in one resource, so a large assortment is one large
    // request. The 20-resources-per-request cap does not help here.
    if (list.length > LARGE_SELECTION) {
      decisions.push({
        subject: `productSelection:${selection.code}`,
        outcome: `${list.length} assignments in a single import resource`,
        rationale:
          'A selection carries its assignments as one field, and the Import API replaces ' +
          'omitted fields, so they cannot be split across resources. This one request ' +
          'will be large — measure it before relying on it.',
        review: true,
      });
    }

    out.push({
      key: resourceKey(config.keys.prefix, selection.code),
      name: selection.name,
      mode,
      ...(list.length > 0 ? { assignments: list } : {}),
    });
  }
  return out;
}

/** Above this, a selection's single-resource assignment list is worth flagging. */
const LARGE_SELECTION = 1000;

function stripPrefix(key: string, config: PipelineConfig): string {
  const prefix = `${config.keys.prefix}-`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

function mapCategories(
  feed: CatalogFeed,
  config: PipelineConfig,
  decisions: MappingDecision[],
  diagnostics: Diagnostic[],
): CategoryImport[] {
  const locales = config.market.requiredLocales;
  const takenSlugs = new Map<string, Set<string>>();

  // Siblings are ordered together, so group by parent first. Sorting by code
  // within a group keeps the result stable when the source gives no ordering.
  const byParent = new Map<string, string[]>();
  for (const cat of feed.categories.values()) {
    const parent = cat.parent ?? '';
    const siblings = byParent.get(parent) ?? [];
    siblings.push(cat.code);
    byParent.set(parent, siblings);
  }

  const hints = new Map<string, string>();
  for (const [, siblings] of byParent) {
    const ordered = [...siblings].sort((a, b) => {
      const oa = feed.categories.get(a)?.sourceOrder;
      const ob = feed.categories.get(b)?.sourceOrder;
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      if (oa !== undefined && ob === undefined) return -1;
      if (oa === undefined && ob !== undefined) return 1;
      return a.localeCompare(b);
    });
    ordered.forEach((code, i) => hints.set(code, orderHint(i + 1, ordered.length)));
  }

  // Deterministic emission order, parents before children, so the import can be
  // streamed in this order even though KeyReferences would resolve either way.
  const drafts: CategoryImport[] = [];
  const emitted = new Set<string>();

  const emit = (code: string): void => {
    if (emitted.has(code)) return;
    const cat = feed.categories.get(code);
    if (!cat) return;
    if (cat.parent && !emitted.has(cat.parent)) emit(cat.parent);
    emitted.add(code);

    const { slug, derived, disambiguated } = allocateSlug(
      cat.code,
      cat.name,
      cat.slug,
      locales,
      takenSlugs,
    );

    if (derived.length > 0) {
      decisions.push({
        subject: `category:${cat.code}`,
        outcome: `slug derived from name for ${derived.join(', ')}`,
        rationale:
          'The feed supplied no slug for those locales, so one was generated from the ' +
          'category name. Slugs are part of the storefront URL, so whoever owns SEO ' +
          'should see these before go-live.',
        review: true,
      });
    }

    for (const d of disambiguated) {
      decisions.push({
        subject: `category:${cat.code}`,
        outcome: `slug disambiguated to '${d.slug}' in ${d.locale}`,
        rationale:
          'Category slugs are unique across the whole Project per locale, and another ' +
          'category already claimed the natural slug. The source code was appended so ' +
          'the result stays traceable. This changes the URL the migration produces.',
        lossy: true,
        review: true,
      });
    }

    const explicitHint = cat.orderHint;
    if (explicitHint === undefined && cat.sourceOrder === undefined) {
      decisions.push({
        subject: `category:${cat.code}`,
        outcome: `orderHint '${hints.get(cat.code)}' assigned by code order`,
        rationale:
          'The feed gave neither an orderHint nor a sourceOrder, so siblings were ordered ' +
          'by their source code. Navigation order is a merchandising decision, not a ' +
          'migration one — confirm it or supply sourceOrder in the adapter.',
        review: true,
      });
    }

    drafts.push({
      key: resourceKey(config.keys.prefix, cat.code),
      name: cat.name,
      slug,
      ...(cat.description ? { description: cat.description } : {}),
      ...(cat.parent
        ? {
            parent: {
              typeId: 'category',
              key: resourceKey(config.keys.prefix, cat.parent),
            } satisfies CategoryKeyReference,
          }
        : {}),
      orderHint: explicitHint ?? hints.get(cat.code)!,
      // Preserved separately from the key so downstream systems — ERP, feeds,
      // analytics — can still join on the original identifier.
      externalId: cat.externalId ?? cat.code,
      ...(() => {
        const assets = mapAssets(
          cat.assets,
          `category:${cat.code}`,
          config,
          decisions,
          diagnostics,
        );
        return assets.length > 0 ? { assets } : {};
      })(),
    });
  };

  for (const code of [...feed.categories.keys()].sort()) emit(code);
  return drafts;
}

// ---------------------------------------------------------------------------
// Products and variants
// ---------------------------------------------------------------------------

interface MappedProducts {
  products: ProductDraftImport[];
  /** Modular only, and empty under Classic. */
  variants: VariantImport[];
  /** Empty unless priceMode is 'standalone'. */
  standalonePrices: StandalonePriceImport[];
}

function mapProducts(
  feed: CatalogFeed,
  model: DerivedModel,
  config: PipelineConfig,
  decisions: MappingDecision[],
  diagnostics: Diagnostic[],
  onProduct?: () => void,
): MappedProducts {
  const locales = config.market.requiredLocales;
  const takenSlugs = new Map<string, Set<string>>();
  const drafts: ProductDraftImport[] = [];
  const variants: VariantImport[] = [];
  const standalonePrices: StandalonePriceImport[] = [];
  const embedded = config.target.priceMode === 'embedded';
  const modular = config.target.catalogModel === 'Modular';

  for (const code of [...feed.products.keys()].sort()) {
    onProduct?.();
    const product = feed.products.get(code)!;
    const productTypeKey = model.assignment.get(code);
    if (!productTypeKey) {
      diagnostics.push({
        severity: 'error',
        code: 'no-product-type',
        message: `Product '${code}' was not assigned a ProductType by derive.`,
      });
      continue;
    }

    const { slug, derived, disambiguated } = allocateSlug(
      code,
      product.name,
      product.slug,
      locales,
      takenSlugs,
    );

    if (derived.length > 0) {
      decisions.push({
        subject: `product:${code}`,
        outcome: `slug derived from name for ${derived.join(', ')}`,
        rationale:
          'No slug was supplied for those locales, so one was generated from the product ' +
          'name. This is the product URL.',
        review: true,
      });
    }
    for (const d of disambiguated) {
      decisions.push({
        subject: `product:${code}`,
        outcome: `slug disambiguated to '${d.slug}' in ${d.locale}`,
        rationale:
          'Product slugs are unique across the Project per locale and the natural slug was ' +
          'already taken. The source code was appended to keep it traceable, which changes ' +
          'the URL this product will have.',
        lossy: true,
        review: true,
      });
    }

    const skus = feed.variantsByProduct.get(code) ?? [];
    const claimed = skus.find((sku) => feed.variants.get(sku)?.isMaster === true);
    const { sku: masterSku, byFallback } = chooseMasterSku(skus, claimed);

    if (byFallback && skus.length > 1) {
      decisions.push({
        subject: `product:${code}`,
        outcome: `masterVariant is '${masterSku}' (lowest SKU)`,
        rationale:
          'No variant claimed isMaster, so the lowest SKU was chosen. The choice has to be ' +
          'deterministic: the master variant is what a storefront shows by default, and a ' +
          'feed-order-dependent choice would silently change it between runs.',
        review: true,
      });
    }

    // The attribute discriminator ('text', 'lenum', 'number-set', …) comes from
    // the ProductType, not from the value: a string could legitimately be text,
    // enum, lenum, date, datetime or time.
    const productType = model.productTypes.get(productTypeKey);
    const definitions = new Map<string, AttributeDefinition>(
      productType ? attributeDefinitionsOf(productType).map((d) => [d.name, d]) : [],
    );

    const variantDrafts = new Map<string, ProductVariantDraftImport>();
    for (const sku of [...skus].sort()) {
      const variant = feed.variants.get(sku);
      if (!variant) continue;
      const mapped = mapVariant(
        variant,
        product.attributes,
        definitions,
        config,
        decisions,
        diagnostics,
      );

      // The same price drafts go one of two places, never both.
      variantDrafts.set(
        sku,
        embedded ? { ...mapped.draft, prices: mapped.prices } : mapped.draft,
      );
      if (!embedded) {
        for (const price of mapped.prices) {
          standalonePrices.push(toStandalonePrice(sku, price));
        }
      }
    }

    const master = variantDrafts.get(masterSku);
    if (!master) continue;

    drafts.push({
      key: resourceKey(config.keys.prefix, code),
      productType: { typeId: 'product-type', key: productTypeKey },
      name: product.name,
      slug,
      ...(product.description ? { description: product.description } : {}),
      categories: (product.categories ?? [])
        .slice()
        .sort()
        .map(
          (c) =>
            ({
              typeId: 'category',
              key: resourceKey(config.keys.prefix, c),
            }) satisfies CategoryKeyReference,
        ),
      // Modular products must carry NO variant data: the API refuses
      // `masterVariant` and `variants` on a Modular product, because a Variant
      // is a resource in its own right there. The product becomes a container
      // for the shared fields and the variants are emitted separately below.
      ...(modular
        ? {}
        : {
            masterVariant: master,
            variants: [...variantDrafts.entries()]
              .filter(([sku]) => sku !== masterSku)
              .map(([, v]) => v),
          }),
      // Stated rather than defaulted: priceMode decides whether price selection
      // reads Embedded or Standalone prices, and an unset value is assumed to
      // mean Embedded.
      priceMode: config.target.priceMode === 'embedded' ? 'Embedded' : 'Standalone',
      // Import staged and publish deliberately, so the model can be reviewed in
      // the Merchant Center before anything reaches a storefront.
      publish: false,
      // Product-level in both catalog models, so the Modular container carries
      // it too. Verbatim, like the prerequisite it points at.
      ...(product.taxCategory
        ? { taxCategory: { typeId: 'tax-category' as const, key: product.taxCategory } }
        : {}),
    });

    if (modular) {
      const productKeyRef: ProductKeyReference = {
        typeId: 'product',
        key: resourceKey(config.keys.prefix, code),
      };
      for (const [sku, draft] of variantDrafts) {
        variants.push(toVariantImport(sku, draft, productKeyRef));
      }
    }
  }

  return { products: drafts, variants, standalonePrices };
}

/**
 * A variant draft as a Modular Variant resource.
 *
 * Everything carries over except `prices`, which `VariantImport` does not
 * have: Modular pricing is exclusively Standalone, so the prices have already
 * been emitted as StandalonePrice resources by the caller. The key is
 * unchanged, so a re-run updates the same Variant rather than adding a second.
 *
 * `publish: false` for the same reason the product is staged — and note the
 * ordering the API imposes at publish time, which is not this pipeline's
 * concern but is the next person's: a Variant can only be published once its
 * parent Product already is.
 */
function toVariantImport(
  sku: string,
  draft: ProductVariantDraftImport,
  product: ProductKeyReference,
): VariantImport {
  return {
    key: draft.key,
    sku,
    product,
    ...(draft.attributes ? { attributes: draft.attributes } : {}),
    ...(draft.images ? { images: draft.images } : {}),
    ...(draft.assets ? { assets: draft.assets } : {}),
    publish: false,
  };
}

/**
 * A variant draft plus its prices, kept apart.
 *
 * `priceMode` decides where the prices go, and that decision belongs to the
 * product, not the variant — so `mapVariant` converts them and lets the caller
 * place them.
 */
interface MappedVariant {
  draft: ProductVariantDraftImport;
  prices: PriceDraftImport[];
}

/**
 * What the Import API wants as the value, from what the feed carries.
 *
 * Only money differs: the feed carries `{currency, amount}` with a decimal
 * string, as a price does, and the Import API wants cent-precision `TypedMoney`.
 * The conversion is the price one, on the digit string, in the currency's own
 * fraction digits, so an amount with more places than the currency allows is
 * refused rather than rounded. Every other type is passed through.
 *
 * Returns undefined after reporting a diagnostic, so the attribute is dropped
 * rather than sent wrong.
 */
function importAttributeValue(
  sku: string,
  name: string,
  declared: AttributeType,
  value: unknown,
  config: PipelineConfig,
  diagnostics: Diagnostic[],
): { value: unknown } | undefined {
  const isSet = declared.name === 'set';
  const element = declared.name === 'set' ? declared.elementType : declared;
  if (element.name !== 'money') return { value };

  const shape = '{currency, amount}, the amount a decimal string';
  const items = isSet ? (Array.isArray(value) ? value : [value]) : [value];
  const converted: Money[] = [];
  for (const item of items) {
    if (!isFeedMoney(item)) {
      diagnostics.push({
        severity: 'error',
        code: 'attribute-type-mismatch',
        message:
          `Variant '${sku}', attribute '${name}': declared money, but the value is not ` +
          `${shape}.`,
      });
      return undefined;
    }
    const digits = config.market.currencyFractionDigits[item.currency];
    if (digits === undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'unknown-currency',
        message:
          `Variant '${sku}', attribute '${name}' is in ${item.currency}, which has no ` +
          'market.currencyFractionDigits entry. Defaulting to 2 would multiply a 0-digit ' +
          'currency like JPY by 100, so this is refused.',
      });
      return undefined;
    }
    const money = toTypedMoney(item.amount, item.currency, digits);
    if (!money.ok) {
      diagnostics.push({
        severity: 'error',
        code: 'money-precision',
        message: `Variant '${sku}', attribute '${name}': ${money.reason}`,
      });
      return undefined;
    }
    converted.push(money.money);
  }
  return { value: isSet ? converted : converted[0] };
}

function isFeedMoney(value: unknown): value is { currency: string; amount: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    Object.keys(v).length === 2 &&
    typeof v.currency === 'string' &&
    typeof v.amount === 'string'
  );
}

function mapVariant(
  variant: FeedVariant,
  productAttributes: Record<string, AttributeValue> | undefined,
  definitions: Map<string, AttributeDefinition>,
  config: PipelineConfig,
  decisions: MappingDecision[],
  diagnostics: Diagnostic[],
): MappedVariant {
  const attributes: Attribute[] = [];

  const add = (name: string, value: AttributeValue | string): void => {
    const definition = definitions.get(name);
    if (!definition) {
      // The audit gate reports undeclared attributes against the plan; emitting
      // an untyped one here would produce a payload the API cannot parse at all,
      // so it is dropped and the gate names it.
      diagnostics.push({
        severity: 'error',
        code: 'attribute-not-declared',
        message:
          `Variant '${variant.sku}' sets '${name}', which its ProductType does not ` +
          'declare. An Import API attribute needs a type from the declaration, so it ' +
          'cannot be written at all.',
      });
      return;
    }
    const imported = importAttributeValue(
      variant.sku,
      name,
      definition.type,
      value,
      config,
      diagnostics,
    );
    if (imported === undefined) return;
    const attribute = typedAttribute(name, definition.type, imported.value);
    if (!attribute) {
      diagnostics.push({
        severity: 'error',
        code: 'attribute-type-unmappable',
        message:
          `Variant '${variant.sku}', attribute '${name}': the declared type ` +
          `'${definition.type.name}' has no representation the feed contract can carry ` +
          '(nested and set-of-nested attributes are out of scope).',
      });
      return;
    }
    attributes.push(attribute);
  };

  // Product-level attributes carry the SameForAll constraint, which means the
  // value has to be present on every variant — the constraint enforces that
  // they agree, it does not distribute them.
  for (const [name, value] of Object.entries(productAttributes ?? {})) {
    add(name, value);
  }

  // Axis codes are ordinary attribute values on the variant. For enum and lenum
  // attributes the value written is the key, which is exactly what axisValues
  // holds — axisLabels never reach the variant.
  for (const [axis, key] of Object.entries(variant.axisValues ?? {})) {
    add(axis, key);
  }

  for (const [name, value] of Object.entries(variant.attributes ?? {})) {
    add(name, value);
  }

  attributes.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

  const prices: PriceDraftImport[] = [];
  for (const price of variant.prices ?? []) {
    const digits = config.market.currencyFractionDigits[price.currency];
    if (digits === undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'unknown-currency',
        message:
          `Variant '${variant.sku}' has a price in ${price.currency}, which has no ` +
          'market.currencyFractionDigits entry. Defaulting to 2 would multiply a ' +
          '0-digit currency like JPY by 100, so this is refused.',
      });
      continue;
    }

    const converted = toTypedMoney(price.amount, price.currency, digits);
    if (!converted.ok) {
      diagnostics.push({
        severity: 'error',
        code: 'money-precision',
        message: `Variant '${variant.sku}': ${converted.reason}`,
      });
      continue;
    }

    // Tiers are money too, so they go through the same digit-string conversion
    // in the base price's currency. One bad tier refuses the whole price: a
    // price loaded without its quantity breaks would be wrong in a way nothing
    // reports.
    let tiers: PriceTier[] | undefined;
    if (price.tiers !== undefined) {
      tiers = [];
      let tierFailed = false;
      for (const tier of price.tiers) {
        const tierMoney = toTypedMoney(tier.amount, price.currency, digits);
        if (!tierMoney.ok) {
          tierFailed = true;
          diagnostics.push({
            severity: 'error',
            code: 'money-precision',
            message:
              `Variant '${variant.sku}', ${price.currency} price, tier from quantity ` +
              `${tier.minimumQuantity}: ${tierMoney.reason}`,
          });
          continue;
        }
        tiers.push({ minimumQuantity: tier.minimumQuantity, value: tierMoney.money });
      }
      if (tierFailed) continue;
    }

    prices.push({
      // Required by PriceDraftImport, and deterministic so a re-run updates the
      // same price rather than adding a second one in the same scope.
      key: priceKey(config.keys.prefix, variant.sku, price),
      value: converted.money,
      ...(tiers && tiers.length > 0 ? { tiers } : {}),
      ...(price.country ? { country: price.country } : {}),
      ...(price.customerGroup
        ? {
            customerGroup: {
              typeId: 'customer-group' as const,
              key: price.customerGroup,
            },
          }
        : {}),
      ...(price.channel
        ? { channel: { typeId: 'channel' as const, key: price.channel } }
        : {}),
      ...(price.validFrom ? { validFrom: price.validFrom } : {}),
      // The feed calls it validTo; the API field is validUntil.
      ...(price.validTo ? { validUntil: price.validTo } : {}),
    });
  }

  const images: Image[] = (variant.images ?? []).map((image) => {
    if (image.width === undefined || image.height === undefined) {
      decisions.push({
        subject: `variant:${variant.sku}`,
        outcome: `image dimensions defaulted to 0x0 for ${image.url}`,
        rationale:
          'commercetools requires dimensions on an image and the feed supplied none. ' +
          'Zero is accepted but a storefront that reserves layout space from the declared ' +
          'size will not be able to. Emit real dimensions from the adapter if the source ' +
          'has them.',
        lossy: true,
      });
    }
    return {
      url: resolveMediaUrl(image.url, config, variant.sku, diagnostics),
      dimensions: { w: image.width ?? 0, h: image.height ?? 0 },
      ...(image.label ? { label: image.label } : {}),
    };
  });

  const assets = mapAssets(
    variant.assets,
    `variant:${variant.sku}`,
    config,
    decisions,
    diagnostics,
  );

  return {
    draft: {
      key: variantKey(config.keys.prefix, variant.sku),
      sku: variant.sku,
      attributes,
      images,
      ...(assets.length > 0 ? { assets } : {}),
    },
    prices,
  };
}

/**
 * The same price, as a project-level resource instead of part of a variant.
 *
 * Every field carries over unchanged, including the key: it is already derived
 * from the SKU and the scope, which is exactly the tuple a StandalonePrice has
 * to be unique on (SKU, currency, country, customerGroup, channel, validFrom,
 * validUntil). A second run therefore updates the same price rather than
 * colliding with it.
 *
 * `sku` is a plain string here, not a reference, and the Import API does not
 * validate that a variant with that SKU exists — a typo produces an orphan
 * price that no storefront will ever read and nothing will report. The audit
 * gate checks it against the plan's own variants instead.
 */
function toStandalonePrice(sku: string, price: PriceDraftImport): StandalonePriceImport {
  return {
    key: price.key,
    sku,
    value: price.value,
    ...(price.country ? { country: price.country } : {}),
    ...(price.customerGroup ? { customerGroup: price.customerGroup } : {}),
    ...(price.channel ? { channel: price.channel } : {}),
    ...(price.validFrom ? { validFrom: price.validFrom } : {}),
    ...(price.validUntil ? { validUntil: price.validUntil } : {}),
    ...(price.tiers ? { tiers: price.tiers } : {}),
  };
}

/**
 * Feed assets as commercetools Assets.
 *
 * Three things are resolved here rather than left to the adapter:
 *
 *   - **The key**, prefixed like every other resource so a teardown scoped to
 *     `keys.prefix` finds it. `Asset.key` is required by the API.
 *   - **Source URIs**, through the same resolution images get — assets are
 *     media, and a second media path with different rules is how one of them
 *     ends up wrong.
 *   - **The name**, required by the API. Derived from the code when the feed
 *     supplies none, and recorded: a Merchant Center showing `hero-shot-01`
 *     where a merchandiser expected "Hero shot" is a small loss, but it is a
 *     loss and nobody reviews what they were not told about.
 */
function mapAssets(
  assets: FeedAsset[] | undefined,
  owner: string,
  config: PipelineConfig,
  decisions: MappingDecision[],
  diagnostics: Diagnostic[],
): Asset[] {
  return (assets ?? []).map((asset) => {
    let name = asset.name;
    if (name === undefined) {
      name = { [config.market.defaultLocale]: asset.code };
      decisions.push({
        subject: owner,
        outcome: `asset '${asset.code}' named from its code`,
        rationale:
          'commercetools requires a name on an asset and the feed supplied none, so the ' +
          'code stands in. It is what the Merchant Center will show. Emit a name from the ' +
          'adapter if the source has one.',
        lossy: true,
        review: true,
      });
    }

    return {
      key: resourceKey(config.keys.prefix, asset.code),
      name,
      ...(asset.description ? { description: asset.description } : {}),
      ...(asset.tags ? { tags: asset.tags } : {}),
      sources: asset.sources.map((source) => ({
        uri: resolveMediaUrl(source.uri, config, owner, diagnostics),
        ...(source.key ? { key: source.key } : {}),
        ...(source.contentType ? { contentType: source.contentType } : {}),
        ...(source.width !== undefined && source.height !== undefined
          ? { dimensions: { w: source.width, h: source.height } }
          : {}),
      })),
    };
  });
}

/** Absolute means it has a scheme; anything else resolves against a base. */
function isAbsoluteUrl(url: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) || url.startsWith('//');
}

/**
 * A relative image URL resolved against `media.baseUrl`.
 *
 * Absolute URLs are returned untouched — a feed may legitimately mix, with
 * some assets already on a CDN and some still site-relative.
 *
 * Resolution goes through `new URL`, which implements RFC 3986 rather than
 * string concatenation: a root-relative `/medias/x.jpg` correctly ignores any
 * path on the base, and a path-relative `medias/x.jpg` correctly resolves
 * against it. The base is given a trailing slash first, because without one
 * RFC 3986 discards its last segment — `medias/x` against
 * `https://cdn.example.com/assets` yields `/medias/x`, not `/assets/medias/x`,
 * which is technically right and almost never what was meant.
 *
 * `validate` has already refused a feed with relative URLs and no base, so
 * reaching here without one means a hand-edited config or a replayed plan. It
 * is an error rather than a silent pass-through: leaving the URL relative
 * would load a catalog whose images resolve against whatever page renders
 * them.
 */
function resolveMediaUrl(
  url: string,
  config: PipelineConfig,
  sku: string,
  diagnostics: Diagnostic[],
): string {
  if (isAbsoluteUrl(url)) return url;

  const base = config.media?.baseUrl;
  if (base === undefined) {
    diagnostics.push({
      severity: 'error',
      code: 'media-base-url-required',
      message:
        `Variant '${sku}' has the relative image URL '${url}' and no media.baseUrl is ` +
        'configured to resolve it against. `validate` refuses this, so the config has ' +
        'changed since the feed was validated.',
    });
    return url;
  }

  try {
    return new URL(url, base.endsWith('/') ? base : `${base}/`).toString();
  } catch {
    diagnostics.push({
      severity: 'error',
      code: 'media-url-unresolvable',
      message:
        `Variant '${sku}': image URL '${url}' could not be resolved against ` +
        `media.baseUrl '${base}'.`,
    });
    return url;
  }
}

/**
 * A resource key is restricted to [A-Za-z0-9_-] while a SKU is not, so a key
 * derived from a SKU has to be sanitised. The SKU itself is written unchanged:
 * it is the permanent identifier that inventory, orders and fulfilment join on.
 */
function slugSafeSku(sku: string): string {
  return sku.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The key of a variant draft. Everything that refers to a variant by key (an order
 * line, today) has to call this, so the reference and the variant cannot drift apart.
 */
function variantKey(prefix: string, sku: string): string {
  return resourceKey(prefix, slugSafeSku(sku));
}

/**
 * A deterministic key for a price, built from its SKU and scope.
 *
 * `PriceDraftImport` requires a key, and it has to be a function of the scope
 * rather than a counter: on a second run the same price must resolve to the
 * same key, or the import adds a duplicate in a scope that already has one —
 * which the API then rejects. Timestamps are compacted because a key may only
 * contain [A-Za-z0-9_-].
 *
 * Including the SKU is what lets the same key serve a Standalone Price, whose
 * uniqueness is project-wide rather than per variant.
 */
function priceKey(prefix: string, sku: string, price: FeedPrice): string {
  const parts = [
    slugSafeSku(sku),
    price.currency,
    price.country ?? '',
    price.customerGroup ?? '',
    price.channel ?? '',
    compactTimestamp(price.validFrom),
    compactTimestamp(price.validTo),
  ].filter((part) => part !== '');
  return resourceKey(prefix, parts.join('-')).slice(0, 256);
}

function compactTimestamp(value: string | undefined): string {
  return value === undefined ? '' : value.replace(/[^0-9]/g, '').slice(0, 8);
}
