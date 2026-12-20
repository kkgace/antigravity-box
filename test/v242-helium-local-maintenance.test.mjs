import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SUPPORTED_BUNDLES,
  hasChromeI18nCatalog,
  extractUiStringsFromI18nCatalog,
  buildUpstreamI18nDictionary,
} from '../dist/core/bundle.js';
import {
  DEFAULT_DICTIONARY_BASE_URLS,
  DEFAULT_DICTIONARY_MANIFEST_URLS,
  assertAllowedDictionaryFeedUrl,
} from '../dist/core/dictionary-feed.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_URLS,
  matchPricingKeys,
  resolvePricingForTimestamp,
} from '../dist/core/pricing.js';
import {
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
} from '../dist/core/release-update-checker.js';
import { resolveDynamicOrchestratorModel } from '../dist/core/usage-types.js';
import { resolveModelCapacity } from '../dist/core/hud/model-catalog.js';
import { OWN_REPO_SLUG } from '../dist/core/repo-config.js';

const root = join(import.meta.dirname, '..');

test('Antigravity 2.41.1 / 2.41.2 / 2.42.0 指纹、快照与 manifest 完全对齐', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'assets', 'ui-extraction-manifest.json'), 'utf8'));
  assert.equal(SUPPORTED_BUNDLES.get('2.41.1'), manifest.versions['2.41.1'].bundleSha256);
  assert.equal(SUPPORTED_BUNDLES.get('2.41.2'), manifest.versions['2.41.1'].bundleSha256);
  assert.equal(SUPPORTED_BUNDLES.get('2.42.0'), manifest.versions['2.42.0'].bundleSha256);
  assert.equal(existsSync(join(root, 'ui-strings', '2.41.1.json')), true);
  assert.equal(existsSync(join(root, 'ui-strings', '2.42.0.json')), true);
});

test('2.41+ chrome.i18n 消息表解析与官中叠层合成正常工作', () => {
  assert.equal(hasChromeI18nCatalog('const t = chrome.i18n.getMessage("12345");'), true);
  assert.equal(hasChromeI18nCatalog('const t = "Settings";'), false);

  const enCatalog = JSON.stringify({
    '1001': { message: 'Preferences' },
    '1002': { message: 'Add to Chat' },
    '1003': { message: 'Resets in $DURATION$' },
  });
  const zhCatalog = JSON.stringify({
    '1001': { message: '偏好设置' },
    '1002': { message: '添加到对话' },
    '1003': { message: '$DURATION$ 后重置' },
  });

  const extracted = extractUiStringsFromI18nCatalog(enCatalog);
  assert.equal(extracted.some(e => e.text === 'Preferences' && e.kinds.includes('catalog')), true);
  assert.equal(extracted.some(e => e.text === 'Resets in ${DURATION}' && e.kinds.includes('template')), true);

  const overlay = buildUpstreamI18nDictionary(enCatalog, zhCatalog);
  assert.equal(overlay['Preferences'], '偏好设置');
  assert.equal(overlay['Add to Chat'], '添加到对话');
  assert.equal('Resets in $DURATION$' in overlay, false);
});

test('Gemini Helium 定价、M556/gemini-4-helium 别名、无版本号编排器与 HUD 模型名全部适配', () => {
  assert.equal(matchPricingKeys('gemini-helium'), 'gemini-helium');
  assert.equal(matchPricingKeys('gemini-4-helium'), 'gemini-helium');
  assert.equal(matchPricingKeys('gemini-helium-extra'), 'gemini-helium');
  assert.equal(matchPricingKeys('MODEL_PLACEHOLDER_M556'), 'gemini-helium');

  const entry = DEFAULT_API_PRICES['gemini-helium'];
  assert.ok(entry, 'DEFAULT_API_PRICES 应包含 gemini-helium');
  const rate = resolvePricingForTimestamp(entry, Date.parse('2026-12-19T00:00:00Z'));
  assert.ok(rate && rate.input > 0 && rate.output > 0, 'gemini-helium 应具备有效定价');

  assert.equal(
    resolveDynamicOrchestratorModel('gemini-pro-orchestrator-helium', 'Orchestrator (Helium)', ['gemini-helium']),
    'gemini-helium'
  );

  const hudSpec = resolveModelCapacity('gemini-helium');
  assert.equal(hudSpec.displayName, 'Gemini Helium');
  assert.ok(hudSpec.capacityTokens >= 200_000);
});

test('所有运行期远端源与更新检查均已脱离 Enzoo404 并指向自有仓库', () => {
  const urls = [
    ...DEFAULT_DICTIONARY_MANIFEST_URLS,
    ...DEFAULT_DICTIONARY_BASE_URLS,
    ...DEFAULT_PRICING_FEED_URLS,
    GITHUB_LATEST_RELEASE_URL,
    GITHUB_RELEASES_PAGE_URL,
  ];
  for (const url of urls) {
    assert.ok(url.includes(OWN_REPO_SLUG), `URL 应指向自有仓库: ${url}`);
    assert.equal(url.toLowerCase().includes('enzoo404'), false, `URL 不应再依赖 Enzoo404: ${url}`);
  }

  const feed = JSON.parse(readFileSync(join(root, 'assets', 'pricing-feed.json'), 'utf8'));
  assert.ok(feed.source.includes(OWN_REPO_SLUG));
  assert.equal(feed.source.toLowerCase().includes('enzoo404'), false);

  // 白名单应放行自有仓库、拒绝旧上游仓库
  assert.doesNotThrow(() => assertAllowedDictionaryFeedUrl(DEFAULT_DICTIONARY_BASE_URLS[0]));
  assert.throws(() =>
    assertAllowedDictionaryFeedUrl('https://raw.githubusercontent.com/' + 'Enzoo404/gravitybox/main/dict/base.json')
  );
});
