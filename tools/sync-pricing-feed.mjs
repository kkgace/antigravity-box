import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/**
 * Deliberately self-mapped raw `response_model` variant IDs (per commit 8e89394 &
 * `native/Presentation.swift#ModelDisplayName`): preserved verbatim as raw slugs
 * instead of folding into their base display names.
 */
export const RAW_RESPONSE_MODEL_VARIANTS = new Set([
  'gemini-3.8-flash-control',
  'gemini-3.8-flash-n',
  'gemini-3.8-flash-tiered',
  'gemini-3.8-flash-exp-a',
  'gemini-3.7-flash-tiered',
  'gemini-3.7-flash-safety-le',
  'gemini-3.6-flash-tiered',
  'gemini-3.6-flash-exp-a',
  'gemini-3-flash-a',
  'gemini-4-argon-trial',
  'gemini-4-carbon-trial',
]);

/**
 * Validates internal metadata integrity of `assets/model-catalog.json`:
 * every priced model must have a display name (non-whitelisted models may not degrade
 * to raw slug ID, while whitelisted raw `response_model` variants must remain verbatim)
 * and a valid Antigravity host-bounded context capacity (never a blind 1M/2M API window).
 */
export function validateCatalogMetadata(catalog) {
  const prices = catalog?.prices ?? {};
  const names = catalog?.names ?? {};
  const capacities = catalog?.capacities ?? {};
  const errors = [];
  for (const key of Object.keys(prices)) {
    const name = names[key];
    const isRawVariant = RAW_RESPONSE_MODEL_VARIANTS.has(key);
    if (typeof name !== 'string' || !name.trim()) {
      errors.push(`计价模型缺少展示名称 names[${key}]`);
    } else if (isRawVariant && name.trim() !== key) {
      errors.push(`白名单 raw response_model 变体不得折叠为基座名：names[${key}] === "${name}"`);
    } else if (!isRawVariant && name.trim() === key) {
      errors.push(`计价模型展示名称退化为原始 ID：names[${key}] === "${key}"`);
    }
    const cap = capacities[key];
    const hostCeiling = /^(?:gpt-|o(?:[1-9]|[1-9]\d+)(?:$|[-_]))/i.test(key) ? 128_000 : 512_000;
    if (!Number.isSafeInteger(cap) || cap < 4_096 || cap > hostCeiling) {
      errors.push(`计价模型容量缺失或越界 capacities[${key}]=${String(cap)}（允许 4096..${hostCeiling}）`);
    }
    const priceEntry = prices[key];
    const intervals = Array.isArray(priceEntry) ? priceEntry : (Array.isArray(priceEntry?.intervals) ? priceEntry.intervals : null);
    if (intervals) {
      for (let i = 0; i < intervals.length; i += 1) {
        const iv = intervals[i];
        const fMs = iv?.validFrom ? Date.parse(iv.validFrom) : null;
        const uMs = iv?.validUntil ? Date.parse(iv.validUntil) : null;
        if (iv?.validFrom && !Number.isFinite(fMs)) errors.push(`无效区间起点 prices[${key}].intervals[${i}].validFrom`);
        if (iv?.validUntil && !Number.isFinite(uMs)) errors.push(`无效区间终点 prices[${key}].intervals[${i}].validUntil`);
        if (fMs !== null && uMs !== null && Number.isFinite(fMs) && Number.isFinite(uMs) && fMs > uMs) {
          errors.push(`倒挂区间 prices[${key}].intervals[${i}]: validFrom > validUntil`);
        }
      }
    }
  }
  for (const [aliasKey, target] of Object.entries(catalog?.aliases ?? {})) {
    if (typeof target !== 'string' || (!Object.hasOwn(prices, target) && !Object.hasOwn(names, target))) {
      errors.push(`别名指向不存在的目标模型：aliases[${aliasKey}] -> ${String(target)}`);
    }
  }
  for (const [key, name] of Object.entries(names)) {
    const isRawVariant = RAW_RESPONSE_MODEL_VARIANTS.has(key);
    if (typeof name !== 'string' || !name.trim()) {
      errors.push(`目录名称为空或无效：names[${key}]`);
    } else if (isRawVariant && name.trim() !== key) {
      errors.push(`白名单 raw response_model 变体不得折叠为基座名：names[${key}] === "${name}"`);
    } else if (!isRawVariant && name.trim() === key) {
      errors.push(`目录名称无效或退化为原始 ID：names[${key}]`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`模型目录元数据完整性校验失败：\n- ${errors.join('\n- ')}`);
  }
}

export function buildPricingFeed(catalog) {
  const prices = {};
  const models = {};
  for (const key of catalog.feedModels ?? []) {
    const price = catalog.prices[key];
    if (!price) throw Error('公开价格表引用了不存在的模型：' + key);
    prices[key] = Array.isArray(price)
      ? price
      : Array.isArray(price.intervals)
        ? price.intervals.map((iv) => ({
            ...iv,
            ...(iv.cacheWrite === undefined && price.cacheWrite !== undefined ? { cacheWrite: price.cacheWrite } : {}),
            ...(iv.contextTiers === undefined && Array.isArray(price.contextTiers) ? { contextTiers: price.contextTiers } : {}),
          }))
        : [{ model: price.model, validFrom: price.provenance?.validFrom ?? null, validUntil: price.provenance?.validUntil ?? null,
            input: price.input, output: price.output, cached: price.cached, ...(price.cacheWrite !== undefined ? { cacheWrite: price.cacheWrite } : {}), ...(Array.isArray(price.contextTiers) ? { contextTiers: price.contextTiers } : {}), provenance: price.provenance }];
    const displayName = catalog.names?.[key];
    const capacityTokens = catalog.capacities?.[key];
    if ((typeof displayName === 'string' && displayName) || (Number.isSafeInteger(capacityTokens) && capacityTokens > 0)) {
      models[key] = {
        ...(typeof displayName === 'string' && displayName ? { displayName } : {}),
        ...(Number.isSafeInteger(capacityTokens) && capacityTokens > 0 ? { capacityTokens } : {}),
      };
    }
  }
  const hasActiveModels = Array.isArray(catalog.activeModels) && catalog.activeModels.length > 0;
  const feedModelSet = new Set(Array.isArray(catalog.feedModels) ? catalog.feedModels : []);
  if (hasActiveModels) {
    for (const key of catalog.activeModels) {
      if (!Object.hasOwn(catalog.prices ?? {}, key)) throw Error('活跃模型列表引用了不存在的模型：' + key);
      if (feedModelSet.size > 0 && !feedModelSet.has(key)) {
        throw Error('活跃模型列表引用了未包含在 feedModels 中的模型：' + key);
      }
    }
  }
  const hasAliases = Boolean(catalog.aliases && typeof catalog.aliases === 'object' && Object.keys(catalog.aliases).length > 0);
  const hasModels = Object.keys(models).length > 0;
  const hasFeedModels = Array.isArray(catalog.feedModels) && catalog.feedModels.length > 0;
  return {
    version: catalog.pricingVersion,
    schema: 1,
    updatedAt: catalog.pricingUpdatedAt,
    source: 'https://raw.githubusercontent.com/' + 'kkgace/antigravity-box' + '/main/assets/pricing-feed.json',
    ...(hasAliases ? { aliases: catalog.aliases } : {}),
    ...(hasActiveModels ? { activeModels: catalog.activeModels } : {}),
    ...(hasFeedModels ? { feedModels: [...catalog.feedModels] } : {}),
    ...(hasModels ? { models } : {}),
    prices,
  };
}
async function main() {
  const catalog = JSON.parse(await readFile(new URL('../assets/model-catalog.json', import.meta.url), 'utf8'));
  validateCatalogMetadata(catalog);
  const file = new URL('../assets/pricing-feed.json', import.meta.url);
  const text = JSON.stringify(buildPricingFeed(catalog), null, 2) + '\n';
  if (process.argv.includes('--write')) await writeFile(file, text);
  else if (await readFile(file, 'utf8') !== text) throw Error('价格资产不同步，请审阅模型目录后显式运行 node tools/sync-pricing-feed.mjs --write');
  console.log('模型目录与公开价格表一致');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
