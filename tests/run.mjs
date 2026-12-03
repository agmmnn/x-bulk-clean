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

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.message}`);
    failed++;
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

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
