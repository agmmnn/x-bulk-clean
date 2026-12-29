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
  assert.ok(sidepanelJs.includes('/\\/i\\/history\\/likes$/i'), 'Missing /i/history/likes recognition');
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
  assert.ok(!sidepanelJs.includes('NEW_LAYOUT_UNSUPPORTED'), 'Every tab must scan in the new layout');
  for (const branch of ["if (P.layout === 'new' && type === 'unfollow')", "if (P.layout === 'new' && type === 'media')"]) {
    assert.ok(sidepanelJs.includes(branch), `Missing new-layout scan branch: ${branch}`);
  }
  assert.ok(sidepanelJs.includes('[data-engagement-action="${action}"] button[aria-pressed="true"]'), 'Likes/Bookmarks must use the pressed state, not localized labels');
  assert.ok(sidepanelJs.includes("const nlContent = article => article.querySelector(':scope > article') || article;"), 'Repost text must be read from the inner post');
  assert.ok(sidepanelJs.includes("!a.parentElement?.closest('article')"), 'New-layout scan must skip nested quoted-post articles');
  assert.ok(sidepanelJs.includes("'[data-testid=\"primaryColumn\"], main article,"), 'waitForPrimaryColumn must also accept the new layout');
});

test('New-layout account detection ignores "Who to follow" and works in any UI language', () => {
  const start = sidepanelJs.indexOf('const xWebOwnHandle = () => {');
  const end = sidepanelJs.indexOf('\n        const xWebOwn = ', start);
  assert.ok(start > 0 && end > start, 'xWebOwnHandle not found in detectAccount');
  const fnSrc = sidepanelJs.slice(start, end);
  // Minimal fake DOM: each node knows which landmark it sits in.
  const node = (where, attrs) => ({
    getAttribute: k => attrs[k] ?? null,
    closest: sel => (where && sel.split(',').map(s => s.trim()).includes(where)) ? {} : null
  });
  const run = ({ menuImgs = [], navLinks = [] }) => {
    const document = {
      querySelectorAll: sel => sel.startsWith('button[aria-haspopup="menu"]') ? menuImgs : sel.startsWith('nav a') ? navLinks : []
    };
    return new Function('document', `${fnSrc}; return xWebOwnHandle();`)(document);
  };
  const asideImg = node('aside', { alt: '@PhysicsToday' });
  const postMenuImg = node('article', { alt: '@someone' });
  const accountImg = node(null, { alt: '@bie_agi' });
  const nav = ['/home', '/explore', '/notifications', '/i/chat', '/i/history', '/compose/articles', '/bie_agi'].map(href => node(null, { href, 'aria-label': 'Perfil' }));

  assert.equal(run({ menuImgs: [asideImg, postMenuImg, accountImg], navLinks: nav })?.handle, 'bie_agi');
  assert.equal(run({ menuImgs: [asideImg, accountImg] })?.source, 'account_menu');
  const viaNav = run({ menuImgs: [asideImg], navLinks: nav });
  assert.equal(viaNav?.handle, 'bie_agi', 'Falls back to the nav profile link (language independent)');
  assert.equal(viaNav?.source, 'nav_profile_link');
  assert.equal(run({ menuImgs: [asideImg, postMenuImg], navLinks: [nav[0], node('aside', { href: '/PhysicsToday' })] }), null, 'Must not guess from aside or posts');
  assert.equal(run({ navLinks: [...nav, node(null, { href: '/other' })] }), null, 'Ambiguous nav links must not guess');

  const probe = sidepanelJs.slice(sidepanelJs.indexOf('function diagPageProbe()'), sidepanelJs.indexOf('async function buildDiagnosticsReport()'));
  assert.equal(sidepanelJs.split('aside img[alt^="@"]').length - 1, probe.split('aside img[alt^="@"]').length - 1,
    'Only the diagnostics probe may count <aside> avatars; no code may read a handle from them');
  const menuSel = /button\[aria-haspopup="menu"\] img\[alt\^="@"\]/g;
  assert.equal((sidepanelJs.match(menuSel) || []).length - (probe.match(menuSel) || []).length, 3, 'detectAccount, scanner, and worker must all use the account menu avatar');
});

test('Diagnostics log is local, capped, masks handles, and is wired into the panel', async () => {
  const start = sidepanelJs.indexOf('const DIAG_KEY');
  const end = sidepanelJs.indexOf('// Runs in the X tab when the user copies diagnostics.');
  assert.ok(start > 0 && end > start, 'Diagnostics block not found');
  const store = {};
  const chrome = { storage: { local: {
    get: async k => ({ [k]: store[k] }),
    set: async obj => Object.assign(store, obj)
  } } };
  const api = new Function('chrome', `${sidepanelJs.slice(start, end)}; return { diag, diagDetect, maskHandle, flush: () => diagWrite };`)(chrome);

  const masked = api.maskHandle('bie_agi');
  assert.match(masked, /^user#[0-9a-f]{4}$/, 'Handles become a label with no letters of the handle');
  assert.equal(api.maskHandle('@BIE_AGI'), masked, 'The same account always gets the same label');
  assert.notEqual(api.maskHandle('someone_else'), masked, 'A different account gets a different label');
  assert.match(store.diagSalt, /^[0-9a-f]{32}$/, 'The salt is random and kept locally');
  assert.equal(api.maskHandle(''), '');
  for (let i = 0; i < 230; i++) api.diag('message', { text: `m${i}` });
  await api.flush();
  assert.equal(store.diagLog.length, 200, 'Log is capped at 200 entries');
  assert.equal(store.diagLog.at(-1).text, 'm229');

  const before = store.diagLog.length;
  api.diagDetect({ username: 'bie_agi', layout: 'new', detectedVia: 'account_menu' });
  api.diagDetect({ username: 'bie_agi', layout: 'new', detectedVia: 'account_menu' });
  await api.flush();
  const last = store.diagLog.at(-1);
  assert.equal(last.e, 'account');
  assert.equal(last.user, masked);
  assert.ok(!JSON.stringify(store.diagLog).includes('bie_agi'), 'Full handles must never be stored');
  assert.equal(store.diagLog.length, Math.min(200, before + 1), 'Unchanged detection results are not logged twice');

  const report = sidepanelHtml.slice(sidepanelHtml.indexOf('id="reportSection"'), sidepanelHtml.indexOf('<div class="settings-about">'));
  assert.ok(sidepanelHtml.indexOf('About &amp; support') < sidepanelHtml.indexOf('id="reportSection"'), 'Report a problem sits below About & support');
  assert.ok(report.includes('id="copyDiagnosticsBtn"'), 'Report a problem must start with Copy diagnostics');
  assert.ok(report.includes('id="openIssueBtn"') && report.includes('issues/new?template=bug_report.yml'), 'Step 2 must open the issue template');
  assert.ok(report.indexOf('copyDiagnosticsBtn') < report.indexOf('openIssueBtn'), 'Copy comes before opening the issue');
  assert.ok(fs.existsSync(path.join(ROOT, '.github/ISSUE_TEMPLATE/bug_report.yml')), 'Issue template must exist');
  for (const ev of ["diag('scan_start'", "diag('scan_end'", "diag('cleanup_start'", "diag('cleanup_end'", "diag('cleanup_refused'", 'diagDetect(info)']) {
    assert.ok(sidepanelJs.includes(ev), `Missing diagnostics hook: ${ev}`);
  }
  assert.match(sidepanelJs, /await chrome\.storage\.local\.remove\(\[DIAG_KEY, DIAG_SALT_KEY(?:, [^\]]+)?\]\)/, 'Clear local data must also clear diagnostics');
});

test('New-layout post tagger classifies posts, replies, and reposts from X\'s own post data', () => {
  const start = sidepanelJs.indexOf('function installPostTagger() {');
  const end = sidepanelJs.indexOf('\nasync function injectPostTagger()', start);
  assert.ok(start > 0 && end > start, 'installPostTagger not found');
  const src = sidepanelJs.slice(start, end);

  // Fake article whose React fiber chain carries X's timeline result a few levels up.
  const makePost = (href, tr, { quoted = false } = {}) => {
    const host = { dataset: {}, getAttribute: k => (k === 'data-href' ? href : null) };
    const fiber = { memoizedProps: { className: 'x' }, return: { memoizedProps: {}, return: { memoizedProps: tr ? { tweetResults: tr } : {}, return: null } } };
    return {
      host,
      article: {
        '__reactFiber$test': fiber,
        parentElement: { closest: () => (quoted ? {} : null) },
        closest: () => host
      }
    };
  };
  const result = (restId, shownId, replyTo = null) => ({ rest_id: restId, permalink: { restId: shownId }, result: { rest_id: restId, reply_to_results: replyTo } });
  const post = makePost('/me/status/100', result('100', '100'));
  const reply = makePost('/me/status/200', result('200', '200', { rest_id: '100' }));
  const repost = makePost('/someone/status/300', result('999', '300'));
  const recycled = makePost('/me/status/400', result('401', '401')); // node reused for another post
  const noData = makePost('/me/status/500', null);
  const quoted = makePost('/q/status/600', result('600', '600'), { quoted: true });
  const all = [post, reply, repost, recycled, noData, quoted];

  // Following cells: props carry { id, is_viewer_follows_user, is_user_follows_viewer }.
  const makeCell = (href, fields) => {
    const fiber = { memoizedProps: {}, return: { memoizedProps: fields ? { fields } : {}, return: null } };
    return { dataset: {}, '__reactFiber$test': fiber, getAttribute: k => (k === 'data-href' ? href : null) };
  };
  const followed = makeCell('/ChatGPT', { id: '42', is_viewer_follows_user: true, is_user_follows_viewer: true });
  const notFollowed = makeCell('/Someone', { id: '43', is_viewer_follows_user: false, is_user_follows_viewer: false });
  const unreadable = makeCell('/NoData', null);

  const listeners = {};
  const document = {
    querySelectorAll: sel => (sel === 'main article' ? all.map(p => p.article) : sel.startsWith('main li') ? [followed, notFollowed, unreadable] : []),
    addEventListener: (name, fn) => { listeners[name] = fn; }
  };
  const window = {};
  const location = { pathname: '/me' };
  new Function('window', 'document', 'location', `${src}; return installPostTagger();`)(window, document, location);

  assert.equal(post.host.dataset.xbcKind, 'post');
  assert.equal(reply.host.dataset.xbcKind, 'reply');
  assert.equal(repost.host.dataset.xbcKind, 'repost');
  assert.equal(repost.host.dataset.xbcEntry, '999', 'A repost keeps its own entry ID');
  assert.equal(repost.host.dataset.xbcShown, '300', 'A repost is identified by the original post ID');
  assert.equal(recycled.host.dataset.xbcKind, undefined, 'Data for a different post must not tag this node');
  assert.equal(noData.host.dataset.xbcKind, undefined, 'Posts without readable data stay untagged');
  assert.equal(quoted.host.dataset.xbcKind, undefined, 'Quoted posts are skipped');
  assert.equal(typeof listeners['xbc:tag-posts'], 'function', 'Scanner must be able to request a fresh pass');
  assert.ok(window.__xbcPostTagger, 'Tagger installs once per page');
  assert.deepEqual({ ...followed.dataset }, { xbcUserId: '42', xbcFollowing: '1', xbcFollowsYou: '1', xbcUserHandle: 'ChatGPT' });
  assert.equal(notFollowed.dataset.xbcFollowing, '0');
  assert.equal(unreadable.dataset.xbcUserHandle, undefined, 'Cells without readable data stay untagged');

  // Scanner rules that depend on the tags.
  assert.ok(sidepanelJs.includes("if (type === 'tweets' && (kind ? kind === 'reply' : nlIsReply(article))) continue;"), 'Tweets scan must skip replies');
  assert.ok(sidepanelJs.includes("if (type === 'replies' && replyScope === 'fast' && kind && kind !== 'reply') continue;"), 'Replies scan must skip the posts being replied to');
  assert.ok(sidepanelJs.includes("if (kind !== 'repost') continue;"), 'Reposts scan must keep only reposts');
  assert.ok(sidepanelJs.includes("if (needsKind && !kind && !P.nlTagsMissing) {"), 'Untagged posts wait for the next tick instead of being guessed');
  assert.ok(sidepanelJs.includes("world: 'MAIN'"), 'Tagger must run in the page world to read X\'s post data');
  assert.equal((sidepanelJs.match(/await injectPostTagger\(\);/g) || []).length, 2, 'Tagger must be injected on scan start and resume');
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

  // Unfollow is X's REST friendships/destroy: user_id when known, else screen_name.
  const unfollow = loadApiAction('unfollow', () => jsonResponse(200, { screen_name: 'ChatGPT', following: false }));
  assert.deepEqual(await unfollow.apiAction('chatgpt', { username: 'ChatGPT', userId: '42' }), { ok: true });
  assert.equal(unfollow.calls[0].url, '/i/api/1.1/friendships/destroy.json');
  assert.equal(unfollow.calls[0].init.body, 'user_id=42');
  assert.equal(unfollow.calls[0].init.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(unfollow.calls[0].init.headers['x-csrf-token'], 'csrf123');
  await unfollow.apiAction('someone', { username: 'Someone' });
  assert.equal(unfollow.calls[1].init.body, 'screen_name=Someone');
  const goneUser = loadApiAction('unfollow', () => jsonResponse(404, { errors: [{ code: 50, message: 'User not found.' }] }));
  assert.deepEqual(await goneUser.apiAction('x', { username: 'x' }), { ok: true, gone: true });
  assert.ok(sidepanelJs.includes("const API_TYPES = new Set(['tweets', 'replies', 'media', 'likes', 'bookmarks', 'reposts', 'unfollow']);"), 'Selected unfollows go through the API');
  assert.ok(sidepanelJs.includes('const result = await apiAction(item.id, item);'), 'The worker must pass the item so unfollow can use its user ID');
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
  assert.equal((await run(jsonResponse(200, null))).error, 'Unexpected response from X');
  assert.equal((await run(jsonResponse(200, {}))).error, 'Unexpected response from X');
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

// ── New-layout fixtures ─────────────────────────────────────────────────────
// Sanitized copies of real x-web pages (tests/fixtures/new-layout). Each one is served at its
// original X path and the real tagger + scanner run on it in headless Chrome, with X's React
// post/user data attached the way X attaches it. Skipped when no Chrome is installed.
const findChrome = () => [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].find(p => p && fs.existsSync(p));

const topLevelFunction = name => {
  let start = sidepanelJs.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = sidepanelJs.indexOf(`\nasync function ${name}(`);
  assert.ok(start >= 0, `Missing function ${name}`);
  const next = sidepanelJs.slice(start + 1).search(/\n(async )?function |\nconst |\nlet /);
  return sidepanelJs.slice(start + 1, next < 0 ? undefined : start + 1 + next);
};

async function scanFixture(chrome, port, name, type, scope = 'fast') {
  const { execFile } = await import('node:child_process');
  const os = await import('node:os');
  const html = read(`tests/fixtures/new-layout/${name}.html`);
  const meta = JSON.parse(html.match(/<script type="application\/json" id="fixture">([\s\S]*?)<\/script>/)[1]);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xbc-fixture-'));
  const url = `http://127.0.0.1:${port}${meta.path}?fixture=${name}&type=${type}&scope=${scope}`;
  try {
    const dom = await new Promise((resolve, reject) => execFile(chrome, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...(process.env.CI ? ['--no-sandbox'] : []),
      `--user-data-dir=${profile}`, '--virtual-time-budget=6000', '--dump-dom', url
    ], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))));
    const raw = dom.match(/<pre id="xbc-out">([\s\S]*?)<\/pre>/)?.[1];
    assert.ok(raw, `${name}: the harness produced no result`);
    return JSON.parse(raw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

test('New-layout fixtures: every tab scans the right items from real X markup (headless Chrome)', async () => {
  const chrome = findChrome();
  if (!chrome) {
    console.log('    (skipped: no Chrome found; set CHROME_PATH to run it)');
    return;
  }
  const http = await import('node:http');
  const harness = `${topLevelFunction('installPostTagger')}
${topLevelFunction('startPreviewScanner')}
${topLevelFunction('readPreviewState')}
(() => {
  const params = new URLSearchParams(location.search);
  const meta = JSON.parse(document.getElementById('fixture').textContent);
  // Attach X's React data the way x-web does: a fiber expando on the element.
  for (const el of document.querySelectorAll('[data-fixture-key]')) {
    const key = el.getAttribute('data-fixture-key');
    const post = meta.data.posts[key];
    const person = meta.data.people[key];
    if (post) el.__reactFiber$fixture = { memoizedProps: {}, return: { memoizedProps: { tweetResults: post }, return: null } };
    if (person) el.__reactFiber$fixture = { memoizedProps: {}, return: { memoizedProps: { fields: person }, return: null } };
  }
  installPostTagger();
  const start = startPreviewScanner(params.get('type'), null, false, params.get('scope'));
  setTimeout(() => {
    const out = document.createElement('pre');
    out.id = 'xbc-out';
    out.textContent = JSON.stringify({ start, state: readPreviewState(0) });
    document.body.appendChild(out);
  }, 4500);
})();`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/x-web/x-web/entry-client')) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(''); return; }
    if (url.pathname === '/__harness.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(harness); return; }
    const name = url.searchParams.get('fixture');
    if (!name || !/^[a-z-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
    const body = read(`tests/fixtures/new-layout/${name}.html`);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><head><script src="/x-web/x-web/entry-client-fixture.js"></script></head><body>${body}<script src="/__harness.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const cases = {
      posts: ['posts', 'tweets'],
      reposts: ['reposts', 'reposts'],
      media: ['media', 'media', 'photo'],
      likes: ['likes', 'likes'],
      bookmarks: ['bookmarks', 'bookmarks'],
      following: ['following', 'unfollow'],
      statusTweets: ['status-replies', 'tweets'],
      statusReplies: ['status-replies', 'replies'],
      repliesEmpty: ['replies-empty', 'replies']
    };
    const results = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([key, args]) => [key, await scanFixture(chrome, port, ...args)])));
    for (const [key, r] of Object.entries(results)) {
      assert.deepEqual(r.start, { ok: true }, `${key}: scanner refused to start`);
      assert.equal(r.state.layout, 'new', `${key}: must be detected as the new layout`);
    }
    const ids = key => results[key].state.newItems.map(i => i.id);
    const only = key => results[key].state.newItems;

    // Posts: own posts with text, no replies.
    assert.deepEqual(ids('posts'), ['1865863041285251338', '1865567158173868176', '1865531346921148610']);
    assert.ok(only('posts').every(i => i.type === 'tweet' && i.text.startsWith('Sample text') && i.author === 'me_test'));

    // Reposts: the shown post's ID (what undoing needs), text and avatar from the inner post.
    assert.deepEqual(ids('reposts'), ['2133453966558322854', '2133951793193419064']);
    for (const item of only('reposts')) {
      assert.equal(item.type, 'repost');
      assert.match(item.text, /^Sample text/, 'Repost text must come from the inner post');
      assert.ok(item.avatarUrl.includes('profile_images'), 'Repost avatar must come from the inner post');
      assert.ok(item.hasMedia);
    }

    // Media: grid tiles; the video tile on the Photos grid is labeled as a video; empty cells skipped.
    assert.deepEqual(only('media').map(i => [i.id, i.mediaKind]), [
      ['2130822681620893944', 'photo'], ['2130773889240440918', 'photo'], ['2130424188087533570', 'video'], ['2123850915061104735', 'photo']
    ]);
    assert.ok(only('media').every(i => i.thumbUrl && i.date.startsWith('20')));

    // Likes / Bookmarks: the pressed button decides, whoever wrote the post.
    assert.deepEqual(only('likes').map(i => [i.id, i.type]), [['2033901350652940300', 'like']]);
    assert.deepEqual(only('bookmarks').map(i => [i.id, i.type]), [['2033901350652940300', 'bookmark']]);

    // Following: everyone followed, with user ID for the unfollow request, bio and avatar.
    assert.deepEqual(only('following').map(i => [i.username, i.userId, i.followsYou]), [['user_1', '9001', false], ['user_2', '9002', false], ['user_4', '9003', false]]);
    const withBio = only('following').find(i => i.username === 'user_2');
    assert.equal(withBio.displayName, 'Display user_2');
    assert.equal(withBio.bio, 'Sample text 1');
    assert.ok(!withBio.noAvatar);

    // A post page: Tweets never lists the reply or someone else's (promoted) post;
    // Replies lists only your reply.
    assert.deepEqual(ids('statusTweets'), ['2133923505636847695'], 'The open post itself is listed under Tweets');
    assert.ok(!ids('statusTweets').includes('2134007272309223773'), 'A reply must not be listed under Tweets');
    assert.ok(!ids('statusTweets').includes('2128553913356083263'), "Someone else's post must not be listed");
    assert.deepEqual(only('statusReplies').map(i => [i.id, i.type]), [['2134007272309223773', 'reply']]);

    assert.equal(results.repliesEmpty.state.count, 0);
  } finally {
    server.close();
  }
});

// Issue #4: in the new layout an X error banner ("Something went wrong. Try reloading.") can sit on
// the Media page. Selected items are removed through X's API, so a banner on the page must not stop
// the job before a single request is sent.
// Runs the real cleanup worker on a fixture page in headless Chrome, with DeleteTweet stubbed.
// `run` is page JS that starts the worker; whatever it puts in window.__xbcOut after
// `waitMs` comes back parsed.
async function runWorkerPage({ run, extraHtml = '', waitMs = 15000, fixture = 'media', fixtureHtml = null, deleteResponse = null }) {
  const chrome = findChrome();
  if (!chrome) return null;
  const http = await import('node:http');
  const { execFile } = await import('node:child_process');
  const os = await import('node:os');
  const deleted = [];
  const harness = `window.__store = {}; window.__historyWrites = [];
window.chrome = { storage: { local: {
  get: async keys => Object.fromEntries([].concat(keys).map(k => [k, window.__store[k]])),
  set: async obj => { Object.assign(window.__store, obj); if (obj.jobHistory) window.__historyWrites.push(obj.jobHistory[0]); }
} }, runtime: {} };
${topLevelFunction('readCleanupState')}
${topLevelFunction('runCleanupWorker')}
(() => {
${run}
  setTimeout(() => {
    const out = document.createElement('pre');
    out.id = 'xbc-out';
    out.textContent = JSON.stringify(window.__xbcOut);
    document.body.appendChild(out);
  }, ${waitMs});
})();`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname.endsWith('/DeleteTweet')) {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        deleted.push(JSON.parse(body).variables.tweet_id);
        res.writeHead(deleteResponse?.status || 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(deleteResponse?.body || { data: { delete_tweet: { tweet_results: {} } } }));
      });
      return;
    }
    if (url.pathname.startsWith('/x-web/x-web/entry-client')) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(''); return; }
    if (url.pathname === '/__harness.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(harness); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><head><script src="/x-web/x-web/entry-client-fixture.js"></script></head><body>${fixtureHtml ?? read(`tests/fixtures/new-layout/${fixture}.html`)}${extraHtml}<script src="/__harness.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xbc-worker-'));
  try {
    const dom = await new Promise((resolve, reject) => execFile(chrome, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...(process.env.CI ? ['--no-sandbox'] : []),
      `--user-data-dir=${profile}`, `--virtual-time-budget=${waitMs + 5000}`, '--dump-dom',
      `http://127.0.0.1:${server.address().port}/me_test/media`
    ], { timeout: 90000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))));
    const raw = dom.match(/<pre id="xbc-out">([\s\S]*?)<\/pre>/)?.[1];
    assert.ok(raw, 'The harness produced no result');
    return { deleted, out: JSON.parse(raw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) };
  } finally {
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

const WORKER_ITEMS = `[
    { id: '2130822681620893944', type: 'photo', mediaKind: 'photo', author: 'me_test', url: '/me_test/status/2130822681620893944' },
    { id: '2130424188087533570', type: 'video', mediaKind: 'video', author: 'me_test', url: '/me_test/status/2130424188087533570' }
  ]`;

test('Selected cleanup goes through the API even when an X error banner is on the page (issue #4)', async () => {
  const result = await runWorkerPage({
    extraHtml: '<div role="alert">Something went wrong. Try reloading.</div>',
    run: `  const start = runCleanupWorker('selected', 'media', ${WORKER_ITEMS}, { username: 'me_test' }, false, 'photo', 'fast', []);
  setTimeout(() => { window.__xbcOut = { start, state: readCleanupState() }; }, 14000);`
  });
  if (!result) return console.log('    (skipped: no Chrome found; set CHROME_PATH to run it)');
  const { deleted, out: { start, state } } = result;
  assert.equal(start?.ok, true, `Worker refused to start: ${start?.error}`);
  assert.equal(state.via, 'api');
  assert.deepEqual(deleted.sort(), ['2130424188087533570', '2130822681620893944'], `Both items must be sent to DeleteTweet (job stopped with: ${state.issue})`);
  assert.equal(state.successCount, 2);
  assert.deepEqual(state.failedItems, []);
});

test('Classic layout selected cleanup falls back to the visible post menu after an API failure', async () => {
  const fixtureHtml = `
    <nav><a data-testid="AppTabBar_Profile_Link" href="/me_test">Profile</a></nav>
    <main data-testid="primaryColumn"><article data-testid="tweet">
      <div data-testid="User-Name"><a href="/me_test">@me_test</a></div>
      <a href="/me_test/status/42"><time datetime="2026-12-20">Dec 20</time></a>
      <div data-testid="tweetText">Test post</div><button data-testid="caret">More</button>
    </article></main>`;
  const result = await runWorkerPage({ fixtureHtml, deleteResponse: { status: 403, body: { errors: [{ code: 353, message: 'CSRF' }] } }, run: `
    const article = document.querySelector('article');
    article.querySelector('[data-testid="caret"]').addEventListener('click', () => {
      const menu = document.createElement('button');
      menu.setAttribute('role', 'menuitem'); menu.textContent = 'Delete';
      document.body.appendChild(menu);
      menu.addEventListener('click', () => {
        menu.remove();
        const confirm = document.createElement('button');
        confirm.setAttribute('data-testid', 'confirmationSheetConfirm'); confirm.textContent = 'Confirm';
        document.body.appendChild(confirm);
        confirm.addEventListener('click', () => { confirm.remove(); article.remove(); });
      });
    });
    runCleanupWorker('selected', 'tweets', [{ id: '42', author: 'me_test', text: 'Test post', url: '/me_test/status/42' }], { username: 'me_test' }, false, 'fast', 'fast', []);
    setTimeout(() => { window.__xbcOut = { state: readCleanupState(), articlePresent: !!document.querySelector('article') }; }, 14000);
  ` });
  if (!result) return;
  assert.deepEqual(result.deleted, ['42']);
  assert.equal(result.out.state.via, 'dom');
  assert.equal(result.out.state.successCount, 1);
  assert.deepEqual(result.out.state.failedItems, []);
  assert.equal(result.out.articlePresent, false);
});

test('A running cleanup saves its progress to History, so closing the X tab mid-job keeps a record', async () => {
  const result = await runWorkerPage({
    // Safe speed sends two per cycle, so the third lands after the first checkpoint.
    run: `  const items = ${WORKER_ITEMS};
  items.push({ id: '2130000000000000003', type: 'photo', mediaKind: 'photo', author: 'me_test', url: '/me_test/status/2130000000000000003' });
  const start = runCleanupWorker('selected', 'media', items, { username: 'me_test' }, false, 'photo', 'safe', []);
  setTimeout(() => {
    window.__xbcOut = { start, writes: window.__historyWrites, all: readCleanupState(0).newSucceeded, since1: readCleanupState(1).newSucceeded };
  }, 14000);`
  });
  if (!result) return console.log('    (skipped: no Chrome found; set CHROME_PATH to run it)');
  const { out: { start, writes, all, since1 } } = result;
  assert.equal(start?.ok, true, `Worker refused to start: ${start?.error}`);
  const firstCheckpoint = writes.find(w => w.status === 'interrupted');
  assert.ok(firstCheckpoint, `No progress was saved before the job ended (writes: ${writes.map(w => w.status).join(', ')})`);
  assert.ok(firstCheckpoint.counts.media >= 1 && firstCheckpoint.counts.media < 3, 'The checkpoint holds what was done so far');
  assert.match(firstCheckpoint.statusText, /closed or reloaded/);
  assert.equal(writes.at(-1).status, 'completed', 'The final save replaces the checkpoint');
  assert.equal(new Set(writes.map(w => w.id)).size, 1, 'Checkpoints and the final save are one History entry');
  assert.equal(all.length, 3, 'The panel can read every deleted ID');
  assert.equal(since1.length, 2, 'and only the new ones since its last read');
});

test('Job tab marker updates the title on state changes, warns before leaving, and clears', () => {
  const listeners = {};
  const doc = { title: 'Home / X', head: {}, documentElement: {} };
  const win = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener: (type, fn) => { if (listeners[type] === fn) delete listeners[type]; }
  };
  const setJobMarker = new Function('window', 'document', `${topLevelFunction('setJobMarker')}; return setJobMarker;`)(win, doc);

  setJobMarker('Scanning');
  assert.equal(doc.title, '🧹 Scanning · Home / X');
  assert.ok(listeners.beforeunload, 'Closing the tab asks first while a job runs');
  const ev = { preventDefault() { this.prevented = true; } };
  listeners.beforeunload(ev);
  assert.ok(ev.prevented);

  doc.title = '(2) Notifications / X'; // X changes the title on its own

  setJobMarker('Paused');
  assert.equal(doc.title, '⏸ Paused · (2) Notifications / X');
  setJobMarker('Deleting');
  assert.equal(doc.title, '🧹 Deleting · (2) Notifications / X', 'Changing the label does not stack prefixes');

  win.__xbcMarker.clear(); // what the scanner and worker call when they finish
  assert.equal(doc.title, '(2) Notifications / X');
  assert.ok(!listeners.beforeunload, 'No leave warning once the job is over');
});

test('Job tab marker does not fight a page that restores its title (issue #5)', async () => {
  const result = await runWorkerPage({ waitMs: 100, run: `
    ${topLevelFunction('setJobMarker')}
    document.title = 'Home / X';
    let restorations = 0;
    // Bound the competing observer so a regression fails the assertion instead of hanging Chrome.
    const restoreTitle = new MutationObserver(() => {
      if (document.title !== 'Home / X' && restorations < 100) {
        restorations++;
        document.title = 'Home / X';
      }
    });
    restoreTitle.observe(document.head, { subtree: true, childList: true, characterData: true });
    setJobMarker('Scanning');
    setTimeout(() => {
      window.__xbcOut = { restorations, title: document.title };
      restoreTitle.disconnect();
      window.__xbcMarker.clear();
    }, 50);
  ` });
  if (!result) return;
  assert.deepEqual(result.out, { restorations: 1, title: 'Home / X' });
});

test('Stopping an in-flight cleanup records the completed request and leaves other items retryable', async () => {
  const result = await runWorkerPage({ run: `
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).includes('/DeleteTweet')) {
        window.__xCleanerStop();
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return originalFetch(...args);
    };
    runCleanupWorker('selected', 'media', ${WORKER_ITEMS}, { username: 'me_test' }, false, 'photo', 'fast', []);
    setTimeout(() => {
      window.__xbcOut = { state: readCleanupState(), history: window.__historyWrites.at(-1) };
    }, 14000);
  ` });
  if (!result) return;
  assert.equal(result.deleted.length, 1);
  assert.equal(result.out.state.successCount, 1);
  assert.equal(result.out.state.failedItems.length, 1);
  assert.equal(result.out.history.total, 1);
  assert.equal(result.out.history.status, 'stopped');
});

test('A delayed X timeline cannot complete as an empty scan before its records arrive', async () => {
  const result = await runWorkerPage({ waitMs: 38000, run: `
    ${topLevelFunction('startPreviewScanner')}
    ${topLevelFunction('readPreviewState')}
    const main = document.querySelector('main');
    const contents = [...main.childNodes];
    main.replaceChildren();
    startPreviewScanner('media', { username: 'me_test' }, false, 'photo');
    setTimeout(() => main.append(...contents), 26000);
    setTimeout(() => { window.__xbcOut = readPreviewState(0); }, 37000);
  ` });
  if (!result) return;
  assert.equal(result.out.count, 4);
  assert.equal(result.out.done, true);
});

test('A scan waits for an unreadable post on a partially tagged timeline', async () => {
  const result = await runWorkerPage({ fixture: 'posts', waitMs: 22000, run: `
    ${topLevelFunction('installPostTagger')}
    ${topLevelFunction('startPreviewScanner')}
    ${topLevelFunction('readPreviewState')}
    const meta = JSON.parse(document.getElementById('fixture').textContent);
    const posts = [...document.querySelectorAll('[data-fixture-key]')].filter(el => meta.data.posts[el.getAttribute('data-fixture-key')]);
    const attach = el => { el.__reactFiber$fixture = { memoizedProps: { tweetResults: meta.data.posts[el.getAttribute('data-fixture-key')] }, return: null }; };
    posts.slice(0, -1).forEach(attach);
    installPostTagger();
    startPreviewScanner('tweets', { username: 'me_test' }, false);
    setTimeout(() => attach(posts.at(-1)), 10000);
    setTimeout(() => { window.__xbcOut = readPreviewState(0); }, 21000);
  ` });
  if (!result) return;
  assert.equal(result.out.count, 3);
  assert.equal(result.out.nlTagsMissing, false);
  assert.equal(result.out.done, true);
});

test('Following reports an incomplete scan when X exposes fewer accounts than its exact count', async () => {
  const result = await runWorkerPage({ fixture: 'following', waitMs: 17000, run: `
    ${topLevelFunction('installPostTagger')}
    ${topLevelFunction('startPreviewScanner')}
    ${topLevelFunction('readPreviewState')}
    const meta = JSON.parse(document.getElementById('fixture').textContent);
    for (const el of document.querySelectorAll('[data-fixture-key]')) {
      const person = meta.data.people[el.getAttribute('data-fixture-key')];
      if (person) el.__reactFiber$fixture = { memoizedProps: { fields: person }, return: null };
    }
    installPostTagger();
    startPreviewScanner('unfollow', { username: 'me_test', stats: { following: 5 } }, false);
    setTimeout(() => { window.__xbcOut = readPreviewState(0); }, 16000);
  ` });
  if (!result) return;
  assert.equal(result.out.count, 3);
  assert.equal(result.out.done, false);
  assert.equal(result.out.running, false);
  assert.match(result.out.issue, /entire following list/);
});

test('Panel polling coalesces concurrent calls while a read is pending', async () => {
  let reads = 0, markers = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const pollLoop = new Function('pollJob', 'syncJobMark', `let pollInFlight = null; ${topLevelFunction('pollLoop')}\nreturn pollLoop;`)(
    async () => { reads++; await gate; }, async () => { markers++; }
  );
  const calls = [pollLoop(), pollLoop(), pollLoop()];
  assert.equal(reads, 1);
  release();
  await Promise.all(calls);
  assert.equal(markers, 1);
  await pollLoop();
  assert.equal(reads, 2);
});

test('Completed cleanup time is frozen and success polling returns only new IDs', () => {
  const worker = { startedAt: 1000, completedAt: 7000, pausedTotalMs: 1000, succeededIds: new Set(['a', 'b', 'c']), succeededOrder: ['a', 'b', 'c'] };
  const read = new Function('window', 'document', 'Date', `${topLevelFunction('readCleanupState')}\nreturn readCleanupState;`)(
    { __xCleaner: worker }, { hidden: false, visibilityState: 'visible' }, { now: () => 90000 }
  );
  assert.equal(read(1).activeMs, 5000);
  assert.deepEqual(read(1).newSucceeded, ['b', 'c']);
  assert.deepEqual(read(3).newSucceeded, []);
});

test('Job startup recognizes a cleanup or scan belonging to another panel', async () => {
  const makeCheck = (refs, job, ownScan = false, tabExists = true) => {
    const chrome = {
      storage: { local: { get: async () => refs } },
      tabs: { get: async id => {
        if (!tabExists) throw new Error('Closed');
        return { id, url: 'https://x.com/me_test', status: 'complete' };
      } },
      scripting: { executeScript: async ({ func, args }) => {
        const window = { __xCleaner: job, __xbcPreview: job };
        const run = new Function('window', `return (${func.toString()});`)(window);
        return [{ result: run(...args) }];
      } }
    };
    return new Function('chrome', 'activeScanType', `
      const cleanupRunning = false, activeTab = { id: 1 }, X_URL = /^https:\\/\\/x\\.com\\//;
      ${topLevelFunction('otherJobRunning')}
      return otherJobRunning;
    `)(chrome, ownScan ? 'tweets' : null);
  };
  assert.equal(await makeCheck({ activeTabId: 2 }, { interval: 1 })(), true);
  assert.equal(await makeCheck({ activeTabId: 2 }, { historySaved: true })(), true);
  assert.equal(await makeCheck({ activeTabId: 2 }, { historySaved: true, historyPersisted: true })(), false);
  assert.equal(await makeCheck({ activeTabId: 2 }, { interval: 1 }, false, false)(), false);
  assert.equal(await makeCheck({ activePreviewSession: { tabId: 2 } }, { interval: 1 })(), true);
  assert.equal(await makeCheck({ activePreviewSession: { tabId: 1 } }, { interval: 1 }, true)(), false);
});

test('Restoring a partial session marks its cached scan incomplete and remembers extra selections', async () => {
  const saved = {
    cacheOwner: 'me_test', currentType: 'tweets', profileMetaCache: {},
    tabCache: { tweets: { items: [{ id: '1', selected: true }], itemCount: 3, selectedIds: ['3'], scanState: 'done' } }
  };
  const chrome = { storage: { session: { get: async () => ({ session: saved }) } } };
  const restore = new Function('chrome', `
    const SESSION_KEY = 'session', TYPES = ['tweets'];
    let currentType = 'tweets', profileMetaCache = {}, cacheOwner = null, tabCache = {}, lastDoneResult = null;
    ${topLevelFunction('restoreSession')}
    return async () => { await restoreSession(); return { cacheOwner, tabCache }; };
  `)(chrome);
  const { cacheOwner, tabCache } = await restore();
  assert.equal(cacheOwner, 'me_test');
  assert.equal(tabCache.tweets.scanState, 'stopped');
  assert.equal(tabCache.tweets.restoredItemCount, 3);
  assert.deepEqual(tabCache.tweets.restoredSelectedIds, ['3']);
  assert.match(tabCache.tweets.stopReason, /Only part/);
});

test('CSV exports escape spreadsheet formulas and preserve ordinary CSV quoting', () => {
  for (const source of [sidepanelJs, historyJs]) {
    const match = source.match(/function csvEscape\(value\) \{[\s\S]*?\n\}/);
    const escape = new Function(`${match[0]}; return csvEscape;`)();
    assert.equal(escape('=1+1'), "'=1+1");
    assert.equal(escape(' +1'), "' +1");
    assert.equal(escape('@handle'), "'@handle");
    assert.equal(escape(-1), '-1');
    assert.equal(escape('hello, world'), '"hello, world"');
    assert.equal(escape('say "hi"'), '"say ""hi"""');
  }
});

test('Links from scanned records and history are restricted to HTTPS X URLs', () => {
  for (const source of [sidepanelJs, historyJs]) {
    const match = source.match(/function safeXUrl\(value\) \{[\s\S]*?\n\}/);
    const safe = new Function(`${match[0]}; return safeXUrl;`)();
    assert.equal(safe('/user/status/42'), 'https://x.com/user/status/42');
    assert.equal(safe('https://twitter.com/user/status/42'), 'https://twitter.com/user/status/42');
    for (const url of ['javascript:alert(1)', '//example.com', 'https://x.com.evil.test', 'http://x.com', 'https://evil.test@x.com']) assert.equal(safe(url), '');
  }
  const mediaMatch = sidepanelJs.match(/function safeMediaUrl\(value\) \{[\s\S]*?\n\}/);
  const media = new Function(`${mediaMatch[0]}; return safeMediaUrl;`)();
  assert.equal(media('https://pbs.twimg.com/media/photo.jpg'), 'https://pbs.twimg.com/media/photo.jpg');
  assert.equal(media('https://abs.twimg.com/profile_images/photo.jpg'), 'https://abs.twimg.com/profile_images/photo.jpg');
  assert.equal(media('https://example.com/avatar.jpg'), '');
  assert.equal(media('data:image/svg+xml,hello'), '');
});

test('Selection updates preserve rendered row and checkbox identity', () => {
  const checked = [];
  const attrs = [];
  const rows = [false, false].map((_, index) => {
    const checkbox = { checked: false };
    return {
      checkbox, classList: { toggle: (name, value) => { assert.equal(name, 'selected'); checked[index] = value; } },
      setAttribute: (name, value) => { assert.equal(name, 'aria-selected'); attrs[index] = value; },
      querySelector: () => checkbox
    };
  });
  const update = new Function('$', 'cachedFiltered', 'isSelectable', `${topLevelFunction('updateRenderedSelection')}\nreturn updateRenderedSelection;`)(
    () => ({ children: rows }), [{ selected: true }, { selected: true, protected: true }], item => !item.protected
  );
  update();
  assert.deepEqual(checked, [true, false]);
  assert.deepEqual(attrs, ['true', 'false']);
  assert.deepEqual(rows.map(row => row.checkbox.checked), [true, false]);
});

test('One scan at a time: switching types stops the running scan, and only its own scanner resumes', () => {
  const P = { type: 'tweets', items: [], paused: false, interval: 1 };
  const win = { __xbcPreview: P, __xbcPreviewResume: () => { P.resumed = true; } };
  const control = new Function('window', `${topLevelFunction('controlPreviewScanner')}; return controlPreviewScanner;`)(win);
  assert.equal(control('resume', 'replies'), null, 'A replies resume must not resume the tweets scanner');
  assert.ok(!P.resumed);
  assert.ok(control('resume', 'tweets'));
  assert.ok(P.resumed);
  assert.equal(control('reset', 'replies'), null);
  assert.ok(win.__xbcPreview, 'Clearing the replies list must not reset the tweets scanner');

  const startScan = topLevelFunction('startScan');
  assert.ok(startScan.indexOf('stopActiveScan(') > 0 && startScan.indexOf('stopActiveScan(') < startScan.indexOf('startPreviewScanner'), 'startScan stops the other scan before starting');
  assert.ok(topLevelFunction('startConfirmedCleanup').includes('stopActiveScan('), 'A cleanup also stops a running scan the same way');
  assert.ok(topLevelFunction('resetCurrentScan').includes('busyElsewhere'), 'New scan on one tab leaves another tab\'s job alone');
  assert.ok(sidepanelHtml.includes('id="scanBusyNote"'), 'The idle view says when another scan is running');
  const syncIdle = topLevelFunction('syncIdleViewForType');
  assert.ok(syncIdle.includes('Stop ${otherScan} scan & scan'), 'The Scan button says it will stop the other scan');
  const find = topLevelFunction('findActiveXTab');
  assert.ok(find.indexOf('cleanupRunning || activeScanType') < find.indexOf("active: true"), 'While a job runs the panel stays on its tab');
  for (const fn of ['runCleanupWorker', 'startPreviewScanner']) {
    assert.ok(topLevelFunction(fn).includes('window.__xbcMarker?.clear?.()'), `${fn} clears the tab marker when it ends`);
  }
  const poll = topLevelFunction('pollJob');
  assert.ok(poll.includes('endInterruptedCleanup(') && poll.includes('endInterruptedScan('), 'A closed tab ends the job in the panel');
});

await runTests();
console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
