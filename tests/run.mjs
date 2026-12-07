#!/usr/bin/env node
// Zero-dependency regression & integrity test suite for X Bulk Clean.
// Run before every release: node tests/run.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}
async function runTests() {
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}\n    ${err.message}`);
      failed++;
    }
  }
}

console.log('\nX Bulk Clean — Local Regression Suite\n');

const manifest = JSON.parse(read('src/manifest.json'));
const sidepanelHtml = read('src/sidepanel/sidepanel.html');
const sidepanelJs = read('src/sidepanel/sidepanel.js');
const historyHtml = read('src/history/history.html');
const historyJs = read('src/history/history.js');
const changelog = read('CHANGELOG.md');

// 1. Static & Build Integrity
test('All JS files pass node --check', () => {
  for (const file of [
    'src/background.js',
    'src/content.js',
    'src/theme.js',
    'src/sidepanel/sidepanel.js',
    'src/history/history.js'
  ]) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
  }
});

test('Version is synced across manifest, sidepanel HTML/JS, and CHANGELOG', () => {
  const v = manifest.version;
  assert.match(v, /^\d+\.\d+\.\d+$/);
  assert.ok(sidepanelHtml.includes(`X Bulk Clean v${v}`), `sidepanel.html missing v${v}`);
  assert.ok(sidepanelJs.includes(`|| '${v}'`), `sidepanel.js fallback missing '${v}'`);
  assert.ok(changelog.includes(`## [${v}]`), `CHANGELOG.md missing ## [${v}]`);
});

test('All manifest icons and core assets exist on disk', () => {
  const assets = [
    ...Object.values(manifest.icons || {}),
    'icons/logo.png',
    'icons/sweep.webp',
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    manifest.options_ui.page,
    'theme.js'
  ];
  for (const rel of assets) {
    assert.ok(fs.existsSync(path.join(ROOT, 'src', rel)), `Missing src/${rel}`);
  }
});

test('All DOM IDs and SVG symbols in sidepanel & history resolve', () => {
  const checkRefs = (html, js, label) => {
    const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
    const usedIds = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]));
    const missingIds = [...usedIds].filter(id => !ids.has(id));
    assert.deepEqual(missingIds, [], `${label} missing DOM IDs: ${missingIds.join(', ')}`);

    const syms = new Set([...html.matchAll(/<symbol id="([^"]+)"/g)].map(m => m[1]));
    const usedSyms = new Set([...html.matchAll(/href="#([^"]+)"/g)].map(m => m[1]));
    const missingSyms = [...usedSyms].filter(s => !syms.has(s));
    assert.deepEqual(missingSyms, [], `${label} missing SVG symbols: ${missingSyms.join(', ')}`);
  };
  checkRefs(sidepanelHtml, sidepanelJs, 'sidepanel');
  checkRefs(historyHtml, historyJs, 'history');
});

test('Tab order matches X profile order (Tweets, Replies, Reposts, Media, Likes, Bookmarks, Following)', () => {
  const expected = ['tweets', 'replies', 'reposts', 'media', 'likes', 'bookmarks', 'unfollow'];
  const htmlTabs = [...sidepanelHtml.matchAll(/id="tab-([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(htmlTabs, expected);
  const jsMatch = sidepanelJs.match(/const TYPES = \[([^\]]+)\]/);
  assert.ok(jsMatch, 'TYPES constant not found');
  const jsTabs = [...jsMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(jsTabs, expected);
});

test('CSS guards prevent [hidden] override and horizontal bio overflow regressions', () => {
  assert.ok(sidepanelHtml.includes('[hidden] { display: none !important; }'), 'Missing global [hidden] guard');
  assert.ok(sidepanelHtml.includes('grid-template-columns: minmax(0, 1fr)'), 'Missing minmax(0, 1fr) grid guard');
  assert.ok(sidepanelHtml.includes('overflow-x: hidden;'), 'Missing scroll-body overflow-x: hidden');
});

// 2. Multi-Language Count Parsing
test('Localized parseCount handles EN, TR, JP, ES, DE, KR counts accurately', () => {
  const m = sidepanelJs.match(/const parseCount = \(raw\) => \{[\s\S]*?\n        \};/);
  assert.ok(m, 'parseCount function not found');
  const makeParser = (lang) => {
    const document = { documentElement: { lang } };
    return new Function('document', `${m[0]}; return parseCount;`)(document);
  };
  const en = makeParser('en');
  assert.equal(en('74'), 74);
  assert.equal(en('1,234'), 1234);
  assert.equal(en('5.6K'), 5600);
  assert.equal(en('2.4M'), 2400000);
  assert.equal(en('1.5B'), 1500000000);

  const tr = makeParser('tr');
  assert.equal(tr('1,2 B'), 1200);
  assert.equal(tr('3,5 Mn'), 3500000);

  const ja = makeParser('ja');
  assert.equal(ja('2.5万'), 25000);

  const es = makeParser('es');
  assert.equal(es('1,5 mil'), 1500);

  const de = makeParser('de');
  assert.equal(de('4,2 Tsd'), 4200);

  const ko = makeParser('ko');
  assert.equal(ko('3천'), 3000);
  assert.equal(ko('2만'), 20000);
});

// 3. Language-Independent Delete Menu Item Matcher
test('isDeleteMenuItem matches trash SVG, destructive red, and multi-language labels without false positives', () => {
  const m = sidepanelJs.match(/const isDeleteMenuItem = item => \{[\s\S]*?\n  \};/);
  assert.ok(m, 'isDeleteMenuItem not found');
  const getComputedStyle = (el) => ({ color: el?._color || 'rgb(231, 233, 234)' });
  const isDeleteMenuItem = new Function('getComputedStyle', `${m[0]}; return isDeleteMenuItem;`)(getComputedStyle);

  const makeItem = ({ text = '', d = '', testId = null, svgColor = 'rgb(231, 233, 234)', spanColor = 'rgb(231, 233, 234)', visible = true }) => ({
    offsetParent: visible ? {} : null,
    textContent: text,
    getAttribute: (k) => (k === 'data-testid' ? testId : null),
    querySelector: (sel) => {
      if (sel === 'svg path') return d ? { getAttribute: () => d } : null;
      if (sel === 'svg') return { _color: svgColor };
      if (sel === 'span') return { _color: spanColor };
      return null;
    }
  });

  // Positive cases
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Sil', d: 'M16 6V4.5C16 3.12 14.88 2 13.5 2h-3' })), true);
  assert.equal(isDeleteMenuItem(makeItem({ text: '削除', svgColor: 'rgb(244, 33, 46)' })), true);
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Eliminar' })), true);
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Delete' })), true);

  // Negative cases
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Pin to your profile', testId: 'pin', d: 'M13 21l-1 2' })), false);
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Report', testId: 'report', svgColor: 'rgb(244, 33, 46)' })), false);
  assert.equal(isDeleteMenuItem(makeItem({ text: 'Delete', visible: false })), false);
});

// 4. Issue #2 & v1.6.x Behavioral Guards
test('Critical Issue #2 & v1.6.x guards are present in sidepanel.js', () => {
  assert.ok(sidepanelJs.includes('waitForPrimaryColumn'), 'Missing waitForPrimaryColumn after tab load');
  assert.ok(sidepanelJs.includes('sawLoading'), 'waitForTabLoad must track loading -> complete');
  assert.ok(sidepanelJs.includes('M12\\.04\\s+2\\.54'), 'Missing narrow-viewport photo lightbox expand button matcher');
  assert.ok(sidepanelJs.includes('M3\\s+12c0-1\\.1\\.9-2\\s+2-2'), 'Missing ultra-narrow (<700px) photo viewer 3-dots -> View post fallback');
  assert.ok(sidepanelJs.includes('waitingInitialLoad') && sidepanelJs.includes('waitingSpinner'), 'Missing premature 0-result scan guard');
  assert.ok(sidepanelJs.includes('pollMisses >= 8'), 'Missing resilient pollMisses threshold');
  assert.ok(sidepanelJs.includes("type === 'reposts' ? '/reposts'"), 'Missing dedicated /reposts route');
  assert.ok(sidepanelJs.includes('/(i\\/history\\/likes|[^/]+\\/likes)$/i'), 'Missing /i/history/likes recognition');
  assert.ok(sidepanelJs.includes("button[data-testid$=\"-unfollow\"]"), 'Missing Following -unfollow filter to exclude Who to follow');
  assert.ok(sidepanelJs.includes("scopeRoot = document.querySelector('[data-testid=\"primaryColumn\"]')"), 'Missing primaryColumn scoping');
  assert.ok(sidepanelJs.includes('fromStatus'), 'Missing /status/ authorHandle fallback');
  assert.ok(sidepanelJs.includes('/i/bookmarks'), 'Missing /i/bookmarks navigation target');
  assert.ok(sidepanelJs.includes('/(i\\/bookmarks|i\\/history)$/i'), 'Missing /i/history bookmarks route recognition');
  assert.ok(sidepanelJs.includes('[data-testid="removeBookmark"]'), 'Missing removeBookmark selector');
  assert.ok(historyJs.includes("unbookmark: 'Cleared bookmarks'"), 'Missing unbookmark label in history.js');
  assert.ok(sidepanelJs.includes("'Recently bookmarked'"), 'Missing Recently bookmarked sort label for bookmarks');
  assert.ok(sidepanelJs.includes('updateTabOverflow'), 'Missing tab overflow scroll/fade handler');
  assert.ok(!sidepanelJs.includes('Reversible action'), 'Should not claim Reversible action in confirm sheet');
  assert.ok(sidepanelJs.includes('renderActiveFilterChips'), 'Missing removable active filter chips renderer');
  assert.ok(sidepanelHtml.includes('Filter before scanning'), 'Missing updated pre-scan title');

  const backgroundJs = read('src/background.js');
  assert.ok(!/setOptions\s*\(\s*\{[^}]*\btabId\b/.test(backgroundJs), 'background.js should keep Side Panel window-scoped (no tabId in setOptions)');
});

// 5. X new layout (x-web) support
test('nlDate decodes tweet Snowflake IDs to the same timestamp X shows in <time>', () => {
  const m = sidepanelJs.match(/const nlDate = id => \{[\s\S]*?\n  \};/);
  assert.ok(m, 'nlDate not found');
  const nlDate = new Function(`${m[0]}; return nlDate;`)();
  // Ground truth captured from X's classic <time datetime> on the same posts.
  assert.equal(nlDate('2129955948668055739').slice(0, 19), '2026-12-07T15:07:25');
  assert.equal(nlDate('1865863041285251338').slice(0, 19), '2024-12-08T20:56:29');
  assert.equal(nlDate('not-an-id'), '');
});

test('New X layout is detected in account check, scanner, and cleanup worker', () => {
  const detector = /\\\/x-web\\\/x-web\\\/entry-client/;
  assert.ok((sidepanelJs.match(new RegExp(detector.source, 'g')) || []).length >= 3, 'x-web entry-client detector should appear in detectAccount, scanner, and worker');
  assert.ok(sidepanelJs.includes("return { _status: 'new_layout' }"), 'detectAccount must report new_layout instead of logged_out');
  assert.ok(sidepanelJs.includes("lastDetectStatus === 'new_layout'"), 'Panel must render a new_layout account state');
  assert.ok(sidepanelJs.includes("if (newXLayout && !(mode === 'selected' && API_TYPES.has(type)))"), 'Cleanup worker must refuse non-API jobs in the new layout');
  assert.ok(sidepanelJs.includes("if (P.layout === 'new' && !newLayoutScannable)"), 'Scanner must stop unsupported types in the new layout');
  assert.ok(sidepanelJs.includes("!a.parentElement?.closest('article')"), 'New-layout scan must skip nested quoted-post articles');
  assert.ok(sidepanelJs.includes("'[data-testid=\"primaryColumn\"], main article'"), 'waitForPrimaryColumn must also accept the new layout');
});

// 6. X web API cleanup path
const loadApiAction = (type, responder) => {
  const start = sidepanelJs.indexOf('  const API_FALLBACK_QUERY_IDS = {');
  const endMarker = "    return { error: message };\n  };";
  const end = sidepanelJs.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, 'API block not found');
  const block = sidepanelJs.slice(start, end + endMarker.length);
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return responder(url, init); };
  const document = { cookie: 'a=1; ct0=csrf123; b=2', documentElement: { lang: 'en' }, scripts: [] };
  const fn = new Function('type', 'fetch', 'document', `${block}; xApi.bearer = 'TEST'; xApi.queryIds = { ...API_FALLBACK_QUERY_IDS }; return apiAction;`);
  return { apiAction: fn(type, fetch, document), calls };
};
const jsonResponse = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: k => headers[k.toLowerCase()] ?? null },
  json: async () => body
});

test('API action sends the right GraphQL mutation for each cleanup type', async () => {
  const expect = {
    tweets: ['DeleteTweet', { tweet_id: '42', dark_request: false }],
    replies: ['DeleteTweet', { tweet_id: '42', dark_request: false }],
    media: ['DeleteTweet', { tweet_id: '42', dark_request: false }],
    reposts: ['DeleteRetweet', { source_tweet_id: '42', dark_request: false }],
    likes: ['UnfavoriteTweet', { tweet_id: '42' }],
    bookmarks: ['DeleteBookmark', { tweet_id: '42' }]
  };
  for (const [type, [op, vars]] of Object.entries(expect)) {
    const { apiAction, calls } = loadApiAction(type, () => jsonResponse(200, { data: {} }));
    assert.deepEqual(await apiAction('42'), { ok: true });
    const { url, init } = calls[0];
    assert.match(url, new RegExp(`^/i/api/graphql/[\\w-]+/${op}$`));
    assert.deepEqual(JSON.parse(init.body).variables, vars);
    assert.equal(init.headers['x-csrf-token'], 'csrf123');
    assert.equal(init.headers.authorization, 'Bearer TEST');
    assert.equal(init.credentials, 'include');
  }
});

test('API action classifies rate limits, gone posts, systemic and item errors', async () => {
  const run = async res => (await loadApiAction('tweets', () => res).apiAction('1'));
  const reset = Math.floor(Date.now() / 1000) + 600;
  const rl = await run(jsonResponse(429, null, { 'x-rate-limit-reset': String(reset) }));
  assert.equal(rl.rateLimited, true);
  assert.equal(rl.resetAt, reset * 1000);
  assert.equal((await run(jsonResponse(200, { errors: [{ code: 88, message: 'Rate limit exceeded' }] }))).rateLimited, true);
  assert.deepEqual(await run(jsonResponse(200, { errors: [{ code: 144, message: 'No status found' }] })), { ok: true, gone: true });
  assert.equal((await run(jsonResponse(403, { errors: [{ code: 353, message: 'CSRF' }] }))).systemic, true);
  assert.equal((await run(jsonResponse(404, null))).systemic, true);
  assert.equal((await run(jsonResponse(400, { errors: [{ message: 'Query: Unspecified' }] }))).systemic, true);
  const item = await run(jsonResponse(200, { errors: [{ code: 139, message: 'Some item error' }] }));
  assert.equal(item.systemic, undefined);
  assert.equal(item.error, 'Some item error');
  const net = await loadApiAction('tweets', () => { throw new Error('offline'); }).apiAction('1');
  assert.equal(net.error, 'offline');
});

test('Selected cleanup jobs route through the API path with DOM fallback', () => {
  assert.ok(sidepanelJs.includes('if (apiQueueActive) { await apiTick(); return; }'), 'Worker interval must use the API queue first');
  assert.ok(sidepanelJs.includes('let apiQueueActive = isSelected && API_TYPES.has(type);'), 'API path must be limited to selected jobs of supported types');
  assert.ok(/fallBackToDom = async reason => \{\s*if \(newXLayout\)/.test(sidepanelJs), 'Fallback must stop (not click) in the new layout');
  for (const op of ['DeleteTweet', 'DeleteRetweet', 'UnfavoriteTweet', 'DeleteBookmark']) {
    assert.match(sidepanelJs, new RegExp(`${op}: '[\\w-]{20,24}'`), `Missing fallback query ID for ${op}`);
  }
});

test('Token discovery searches loaded JS files and falls back to the built-in web token', async () => {
  const start = sidepanelJs.indexOf('  const API_FALLBACK_QUERY_IDS = {');
  const endMarker = '    return xApi.ready;\n  };';
  const end = sidepanelJs.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, 'discoverApi block not found');
  const block = sidepanelJs.slice(start, end + endMarker.length);
  const bearer = block.match(/const API_FALLBACK_BEARER = '([^']+)'/)?.[1];
  assert.ok(bearer, 'Missing API_FALLBACK_BEARER');
  const crypto = await import('node:crypto');
  assert.equal(crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 12), 'a3e5e2d0b256', 'Fallback token must match the token both X web apps ship');

  const run = async ({ scripts = [], resources = [], files = {} }) => {
    const fetched = [];
    const fetch = async url => { fetched.push(url); return { ok: url in files, text: async () => files[url] || '' }; };
    const document = { scripts: scripts.map(src => ({ src })), querySelectorAll: () => [] };
    const performance = { getEntriesByType: () => resources.map(name => ({ name })) };
    const X = {};
    const newXLayout = false;
    const discover = new Function('fetch', 'document', 'performance', 'X', 'newXLayout', `${block}; return async () => ({ ok: await discoverApi(), xApi });`)(fetch, document, performance, X, newXLayout);
    return { ...(await discover()), fetched, source: X.apiBearerSource };
  };

  // Nothing readable on the page: still ready, using the built-in token and query IDs.
  const none = await run({});
  assert.equal(none.ok, true);
  assert.equal(none.source, 'fallback');
  assert.equal(none.xApi.bearer, bearer);
  assert.equal(none.xApi.queryIds.DeleteTweet, 'nxpZCY2K-I6QoFHAHeojFQ');

  // Token only in a lazily loaded chunk that no <script> tag links to (signed-in x-web case).
  const chunk = 'https://abs.twimg.com/x-web/x-web/assets/Lazy-abc.js';
  const fromLoaded = await run({
    scripts: ['https://abs.twimg.com/x-web/x-web/entry-client-xyz.js'],
    resources: ['https://pbs.twimg.com/media/a.jpg', chunk],
    files: { [chunk]: 'h.set(`Authorization`,`Bearer AAAAAAAAAAAAAAAAAAAAAPAGEPAGEPAGEPAGEPAGEPAGEPAGEPAGE%3D1234`)' }
  });
  assert.equal(fromLoaded.source, 'page');
  assert.equal(fromLoaded.xApi.bearer, 'AAAAAAAAAAAAAAAAAAAAAPAGEPAGEPAGEPAGEPAGEPAGEPAGEPAGE=1234');
  assert.ok(fromLoaded.fetched.includes(chunk), 'Must fetch JS files the page loaded');
  assert.ok(!fromLoaded.fetched.some(u => u.includes('pbs.twimg.com')), 'Must only fetch X script files');
});

await runTests();
console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
