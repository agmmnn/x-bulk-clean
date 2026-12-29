const X_URL = /^https:\/\/(x\.com|twitter\.com)\//;
const TYPES = ['tweets', 'replies', 'reposts', 'media', 'likes', 'bookmarks', 'unfollow'];
const RENDER_BATCH = 120;
const SESSION_KEY = 'xbcPanelSessionV2';

const $ = (id) => document.getElementById(id);

let activeTab = null;
let activeAccount = null;
let cacheOwner = null;
let accountProbe = 0;
let jobStarting = false;
let currentType = 'tweets';
let viewMode = 'idle'; // 'idle' | 'scanning' | 'paused' | 'stopped' | 'review' | 'deleting' | 'done'
let activeScanType = null;
let cleanupRunning = false;
let cleanupPaused = false;
let cleanupType = null;
let pollTimer = null;
let pollInFlight = null;
let pollMisses = 0;
let cleanupJob = null;      // { type, mode, items, succeeded: Set } for the running cleanup
let lastScannerType = null; // which type's scanner is loaded in the X tab (only that one can resume)
let previousScanTabId = null;
let jobMarkKey = null;      // what the X tab is currently marked with (see setJobMarker)
let doneCollapseTimer = null;
let renderedCount = RENDER_BATCH;

let whitelist = new Set();
let profileMetaCache = {};
let settingsOpen = false;
let accountRetryTimer = null;
let accountRetryIndex = 0;
let lastDetectStatus = null; // null | 'loading' | 'logged_out' | 'error' | 'new_layout'
let defaultAutoCsv = true;
let defaultCleanupSpeed = 'safe';
let currentSort = 'newest';
function emptyTabCache() {
  return Object.fromEntries(TYPES.map(t => [t, {
    items: [],
    estimatedTotal: null,
    scannedAt: null,
    scanDurationSec: null,
    replyScope: 'fast',
    mediaScope: 'photo',
    scanState: 'idle'
  }]));
}
let tabCache = emptyTabCache();

// Filter & selection state
let datePreset = 'all';
let preDatePreset = 'all';
let filterNotFollowingBack = false;
let filterNoAvatar = false;
let lastClickedIndex = null;
let cachedFiltered = [];

// Bottom sheet & Done state
let sheetContext = null;
let requireTypedDelete = false;
let lastDoneResult = null; // { jobId, type, succeeded, failedItems, backup }

// X is rolling out a new web app (x-web) without the data-testid markup this
// extension relies on. Tweets/Replies can be scanned there, and selected items are
// cleaned up through X's web API, which doesn't depend on the page markup.
const NEW_LAYOUT_ISSUES_URL = 'https://github.com/agmmnn/x-bulk-clean/issues';
const NEW_LAYOUT_ACCOUNT_MSG = `X is showing this tab in its new layout, and X Bulk Clean can't read your account from it yet. Support is in progress. Please report it at ${NEW_LAYOUT_ISSUES_URL}.`;
const NEW_LAYOUT_REPLIES_NOTE = "Couldn't tell replies from posts in X's new layout, so this list includes all your posts from that page. Review it before deleting.";

const isPermanentType = (type = currentType) => type === 'tweets' || type === 'replies' || type === 'media';
const isFollowingType = (type = currentType) => type === 'unfollow';
const isMediaType = (type = currentType) => type === 'media';
const currentCache = (type = currentType) => tabCache[type];
const selectedReplyScope = () => document.querySelector('input[name="replyScope"]:checked')?.value || 'fast';
const selectedMediaScope = () => document.querySelector('input[name="mediaScope"]:checked')?.value || 'photo';
const activeMediaScope = () => (viewMode === 'idle' ? selectedMediaScope() : (currentCache('media')?.mediaScope || selectedMediaScope()));
const isPhotoMediaView = (type = currentType) => type === 'media' && activeMediaScope() === 'photo';
const selectedSpeed = () => document.querySelector('input[name="cleanupSpeed"]:checked')?.value || 'safe';

// === Local diagnostics ===
// A short event log kept only in this browser. Nothing is sent anywhere: the
// user copies it from Settings and pastes it into a GitHub issue. It never holds
// post text or IDs, and never any part of a handle.
const DIAG_KEY = 'diagLog';
const DIAG_MAX = 200;
let diagWrite = Promise.resolve();
let lastDiagDetect = '';
let lastDiagError = '';

// Handles become a short label (user#3fa2) from a random salt that never leaves this browser:
// the same account always gets the same label, so a report still shows when the detected
// account changes, but the label can't be turned back into the handle.
const DIAG_SALT_KEY = 'diagSalt';
let diagSalt = '';

async function loadDiagSalt() {
  try {
    const stored = await chrome.storage.local.get(DIAG_SALT_KEY);
    if (typeof stored[DIAG_SALT_KEY] === 'string' && stored[DIAG_SALT_KEY]) diagSalt = stored[DIAG_SALT_KEY];
  } catch (_) {}
}

function maskHandle(handle) {
  const h = String(handle || '').replace(/^@/, '').toLowerCase();
  if (!h) return '';
  if (!diagSalt) {
    diagSalt = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    chrome.storage.local.set({ [DIAG_SALT_KEY]: diagSalt }).catch?.(() => {});
  }
  let hash = 0x811c9dc5; // FNV-1a
  for (const ch of `${diagSalt}:${h}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return `user#${(hash & 0xffff).toString(16).padStart(4, '0')}`;
}

function diag(event, data = {}) {
  const entry = { t: Date.now(), e: event };
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null || v === '') continue;
    entry[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  diagWrite = diagWrite.then(async () => {
    const stored = await chrome.storage.local.get(DIAG_KEY);
    const log = Array.isArray(stored[DIAG_KEY]) ? stored[DIAG_KEY] : [];
    log.push(entry);
    if (log.length > DIAG_MAX) log.splice(0, log.length - DIAG_MAX);
    await chrome.storage.local.set({ [DIAG_KEY]: log });
  }).catch(() => {});
}

function diagDetect(result) {
  const summary = result?.username
    ? { status: 'ok', layout: result.layout, via: result.detectedVia, user: maskHandle(result.username) }
    : { status: result?._status || 'no_tab', error: result?._error };
  const key = JSON.stringify(summary);
  if (key === lastDiagDetect) return; // only log changes; detection runs often
  lastDiagDetect = key;
  diag('account', summary);
}

// Runs in the X tab when the user copies diagnostics. Page structure only.
function diagPageProbe() {
  const reservedPath = /^(home|explore|notifications|messages|i|search|compose|settings)$/i;
  const parts = location.pathname.split('/');
  if (parts[1] && !reservedPath.test(parts[1])) parts[1] = '<user>';
  const scripts = Array.from(document.scripts).map(s => s.src || '');
  const outside = sel => Array.from(document.querySelectorAll(sel)).filter(el => !el.closest('main, aside, article')).length;
  return {
    path: parts.join('/'),
    lang: document.documentElement.lang || '',
    width: window.innerWidth,
    hidden: document.hidden,
    classicMarkup: !!document.querySelector('[data-testid="primaryColumn"]'),
    xWebScripts: scripts.filter(s => /\/x-web\//.test(s)).length,
    xWebLoggedOut: scripts.some(s => /\/x-web\/.*logged-out/.test(s)),
    classicTweets: document.querySelectorAll('article[data-testid="tweet"]').length,
    mainArticles: document.querySelectorAll('main article').length,
    accountMenuAvatars: outside('button[aria-haspopup="menu"] img[alt^="@"]'),
    asideAvatars: document.querySelectorAll('aside img[alt^="@"]').length,
    profileLinkLabel: !!document.querySelector('[data-testid="AppTabBar_Profile_Link"], a[aria-label="Profile"]'),
    navLinks: document.querySelectorAll('nav a[href^="/"]').length,
    csrfCookie: /(?:^|;\s*)ct0=/.test(document.cookie)
  };
}

async function buildDiagnosticsReport() {
  const manifest = chrome.runtime.getManifest?.() || {};
  const stored = await chrome.storage.local.get(DIAG_KEY);
  const log = Array.isArray(stored[DIAG_KEY]) ? stored[DIAG_KEY] : [];
  const tab = await findActiveXTab().catch(() => null);
  let page = null;
  if (tab) {
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: diagPageProbe });
      page = res?.[0]?.result || null;
    } catch (err) {
      page = { error: err?.message || 'probe failed' };
    }
  }
  const chrome_ = (navigator.userAgent.match(/Chrome\/[\d.]+/) || [''])[0];
  const fmt = obj => Object.entries(obj || {}).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
  const lines = [
    'X Bulk Clean diagnostics',
    `version: ${manifest.version || '?'} · ${chrome_} · ${navigator.platform || ''} · ui ${navigator.language || ''}`,
    `generated: ${new Date().toISOString()}`,
    `panel: view=${viewMode} type=${currentType} account=${activeAccount?.username ? maskHandle(activeAccount.username) : lastDetectStatus || 'none'}`,
    `x tab: ${tab ? fmt(page) : 'no X tab open'}`,
    '',
    `events (${log.length}, oldest first):`,
    ...log.map(({ t, e, ...rest }) => `${new Date(t).toISOString().slice(5, 19).replace('T', ' ')} ${e} ${fmt(rest)}`.trimEnd())
  ];
  return lines.join('\n');
}

function typeNoun(type, count = 2) {
  const one = count === 1;
  if (type === 'unfollow') return one ? 'account' : 'accounts';
  if (type === 'likes') return one ? 'like' : 'likes';
  if (type === 'bookmarks') return one ? 'bookmark' : 'bookmarks';
  if (type === 'reposts') return one ? 'repost' : 'reposts';
  if (type === 'replies') return one ? 'reply' : 'replies';
  if (type === 'media') {
    const kind = activeMediaScope() === 'video' ? 'video' : 'photo';
    return one ? kind : `${kind}s`;
  }
  return one ? 'tweet' : 'tweets';
}

function actionVerb(type, tense = 'imperative') {
  if (tense === 'past') {
    if (type === 'unfollow') return 'unfollowed';
    if (type === 'likes') return 'unliked';
    if (type === 'reposts' || type === 'bookmarks') return 'removed';
    return 'deleted';
  }
  if (tense === 'ing') {
    if (type === 'unfollow') return 'Unfollowing';
    if (type === 'likes') return 'Unliking';
    if (type === 'reposts' || type === 'bookmarks') return 'Removing';
    return 'Deleting';
  }
  if (type === 'unfollow') return 'Unfollow';
  if (type === 'likes') return 'Unlike';
  if (type === 'reposts' || type === 'bookmarks') return 'Remove';
  return 'Delete';
}

function destructiveLabel(count, type = currentType) {
  if (!count) return 'Select items to continue';
  const n = count.toLocaleString();
  if (type === 'replies' && currentCache('replies').replyScope === 'all') {
    return `Delete ${n} ${count === 1 ? 'post/reply' : 'posts & replies'}`;
  }
  return `${actionVerb(type)} ${n} ${typeNoun(type, count)}`;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const hrs = Math.round(diffMin / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

const itemDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function formatItemDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return itemDateFormatter.format(d);
}

// === Session & Whitelist Storage ===

let saveSessionTimer = null;
let sessionSaveChain = Promise.resolve();
function scheduleSessionSave() {
  clearTimeout(saveSessionTimer);
  saveSessionTimer = setTimeout(() => {
    sessionSaveChain = sessionSaveChain.then(async () => {
      const compactTabs = {};
      for (const t of TYPES) {
        const c = tabCache[t];
        const selectedIds = [...(c.restoredSelectedIds || [])];
        for (let i = 2500; i < c.items.length; i++) {
          if (c.items[i].selected) selectedIds.push(c.items[i].id);
        }
        compactTabs[t] = {
          items: (c.items || []).slice(0, 2500),
          itemCount: c.restoredItemCount ?? c.items.length,
          selectedIds,
          estimatedTotal: c.estimatedTotal,
          scannedAt: c.scannedAt,
          scanDurationSec: c.scanDurationSec ?? null,
          replyScope: c.replyScope,
          mediaScope: c.mediaScope || 'photo',
          scanState: c.scanState,
          stopReason: c.stopReason || null
        };
      }
      await chrome.storage.session.set({
        [SESSION_KEY]: {
          currentType,
          cacheOwner,
          profileMetaCache,
          tabCache: compactTabs,
          lastDoneResult: lastDoneResult ? {
            jobId: lastDoneResult.jobId,
            type: lastDoneResult.type,
            succeeded: lastDoneResult.succeeded,
            failedItems: (lastDoneResult.failedItems || []).slice(0, 500),
            interrupted: lastDoneResult.interrupted || null
          } : null
        }
      });
    }).catch(() => {});
  }, 250);
}

async function restoreSession() {
  try {
    const stored = await chrome.storage.session.get([SESSION_KEY]);
    const saved = stored?.[SESSION_KEY];
    if (!saved) return;
    if (saved.currentType && TYPES.includes(saved.currentType)) currentType = saved.currentType;
    if (saved.profileMetaCache && typeof saved.profileMetaCache === 'object') {
      profileMetaCache = saved.profileMetaCache;
    }
    const knownHandles = Object.keys(profileMetaCache);
    cacheOwner = saved.cacheOwner || (knownHandles.length === 1 ? knownHandles[0] : null);
    if (saved.tabCache) {
      for (const t of TYPES) {
        if (saved.tabCache[t]) {
          const savedCache = saved.tabCache[t];
          const items = Array.isArray(savedCache.items) ? savedCache.items : [];
          const truncated = savedCache.itemCount > items.length;
          tabCache[t] = {
            items,
            estimatedTotal: saved.tabCache[t].estimatedTotal ?? null,
            scannedAt: saved.tabCache[t].scannedAt ?? null,
            scanDurationSec: saved.tabCache[t].scanDurationSec ?? null,
            replyScope: saved.tabCache[t].replyScope || 'fast',
            mediaScope: saved.tabCache[t].mediaScope || 'photo',
            scanState: truncated ? 'stopped' : savedCache.scanState || 'idle',
            stopReason: truncated ? 'Only part of the previous scan is cached. Scan again to recover the full list.' : savedCache.stopReason || null,
            ...(truncated ? { restoredItemCount: savedCache.itemCount, restoredSelectedIds: savedCache.selectedIds || [] } : {})
          };
        }
      }
    }
    if (saved.lastDoneResult) lastDoneResult = saved.lastDoneResult;
  } catch (_) {}
}

async function loadWhitelist() {
  const stored = await chrome.storage.local.get(['unfollowWhitelist']);
  const arr = Array.isArray(stored.unfollowWhitelist) ? stored.unfollowWhitelist : [];
  whitelist = new Set(arr.map(h => String(h).replace(/^@/, '').toLowerCase()).filter(Boolean));
  renderWhitelistTags();
}

async function saveWhitelist() {
  await chrome.storage.local.set({ unfollowWhitelist: Array.from(whitelist) });
  // Ensure protected items are never selected
  tabCache.unfollow.items.forEach(item => {
    if (whitelist.has((item.username || item.id || '').toLowerCase())) item.selected = false;
  });
  renderWhitelistTags();
  if (viewMode === 'review' || viewMode === 'scanning' || viewMode === 'paused' || viewMode === 'stopped') {
    refreshList();
  }
}

function renderWhitelistTags() {
  const box = $('whitelistTags');
  if (!box) return;
  box.replaceChildren();
  if (!whitelist.size) {
    const empty = document.createElement('span');
    empty.className = 'wl-empty-hint';
    empty.textContent = 'No protected accounts yet. Tap the shield icon on any account in the Following tab to protect them.';
    box.appendChild(empty);
    return;
  }
  for (const handle of Array.from(whitelist).sort()) {
    const tag = document.createElement('span');
    tag.className = 'wl-tag';
    tag.append(document.createTextNode(`@${handle}`));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.setAttribute('aria-label', `Remove @${handle} from whitelist`);
    btn.addEventListener('click', () => {
      whitelist.delete(handle);
      saveWhitelist();
    });
    tag.appendChild(btn);
    box.appendChild(tag);
  }
}

// === Tab & Account Detection ===

async function findActiveXTab() {
  // While a job runs, stay on its tab even if the user switches to another X tab.
  if ((cleanupRunning || activeScanType) && activeTab?.id != null) {
    const jobTab = await chrome.tabs.get(activeTab.id).catch(() => null);
    if (jobTab?.url && X_URL.test(jobTab.url)) return jobTab;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url && X_URL.test(tab.url)) return tab;

  const pickBest = (list) => {
    if (!list.length) return null;
    const isLogin = (t) => /\/(i\/flow\/)?login\b/i.test(t.url || '');
    return list.find(t => !t.discarded && !isLogin(t))
      || list.find(t => !t.discarded)
      || list.find(t => !isLogin(t))
      || list[0];
  };

  const inWin = await chrome.tabs.query({ currentWindow: true, url: ['https://x.com/*', 'https://twitter.com/*'] });
  const winMatch = pickBest(inWin);
  if (winMatch) return winMatch;

  const all = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  return pickBest(all);
}

async function waitForPrimaryColumn(tabId, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId },
        // `main article` covers X's new (x-web) layout, which has no data-testid attributes.
        func: () => document.readyState === 'complete' && !!document.querySelector('[data-testid="primaryColumn"], main article, main section[aria-labelledby], main li [role="link"], main a[href*="/photo/"], main a[href*="/video/"]')
      });
      if (res?.[0]?.result) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 350));
  }
  return false;
}

function waitForTabLoad(tabId, timeoutMs = 15000) {
  return new Promise(resolve => {
    let done = false;
    let sawLoading = false;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      await waitForPrimaryColumn(tabId, 6000);
      setTimeout(resolve, 600);
    };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      else if (info.status === 'complete' && sawLoading) finish();
    };
    // Fallback if Chrome completes navigation before emitting a loading event (e.g. SPA or cached)
    const fallbackTimer = setTimeout(async () => {
      if (done || sawLoading) return;
      try {
        const t = await chrome.tabs.get(tabId);
        if (t?.status === 'complete') finish();
      } catch (_) {
        finish();
      }
    }, 1800);
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function detectAccount(tab) {
  if (!tab) return null;
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const parseCount = (raw) => {
          const s = (raw || '').trim().replace(/\u00a0/g, ' ');
          if (!s) return null;
          const m = s.match(/(\d+(?:[.,]\d+)*)\s*(mil|Mio|Tsd|Mn|Mr|K|M|B|万|億|천|만)?/i);
          if (!m) return null;
          let numStr = m[1];
          const unit = (m[2] || '').toLowerCase();
          if (unit) {
            // Decimal comma or dot when followed by unit (e.g. "1,2 B" or "5.6K")
            numStr = numStr.replace(',', '.');
          } else if (/^\d{1,3}([.,]\d{3})+$/.test(numStr)) {
            numStr = numStr.replace(/[.,]/g, '');
          } else {
            numStr = numStr.replace(/,/g, '');
          }
          const num = parseFloat(numStr);
          if (Number.isNaN(num)) return null;
          if (unit === 'k' || unit === 'mil' || unit === 'tsd' || unit === '천') return Math.round(num * 1000);
          if (unit === 'b') {
            const lang = (document.documentElement?.lang || '').toLowerCase();
            return Math.round(num * (lang.startsWith('tr') ? 1000 : 1000000000));
          }
          if (unit === '万' || unit === '만') return Math.round(num * 10000);
          if (unit === 'm' || unit === 'mn' || unit === 'mio') return Math.round(num * 1000000);
          if (unit === 'mr') return Math.round(num * 1000000000);
          if (unit === '億') return Math.round(num * 100000000);
          return Math.round(num);
        };

        const readInitialStateUser = () => {
          try {
            for (const sc of document.scripts) {
              const t = sc.textContent || '';
              const idx = t.indexOf('window.__INITIAL_STATE__=');
              if (idx === -1) continue;
              const start = idx + 'window.__INITIAL_STATE__='.length;
              const end = t.indexOf(';window.__META_DATA__', start);
              const raw = end !== -1 ? t.slice(start, end) : t.slice(start).replace(/;?\s*$/, '');
              const obj = JSON.parse(raw);
              const uid = obj?.session?.user_id;
              const u = uid ? obj?.entities?.users?.entities?.[uid] : null;
              if (u?.screen_name) return u;
            }
          } catch (_) {}
          return null;
        };

        const extractAvatarTestIdHandle = (root) => {
          const el = root?.querySelector?.('[data-testid^="UserAvatar-Container-"]');
          const tid = el?.getAttribute('data-testid') || '';
          const h = tid.replace(/^UserAvatar-Container-/, '');
          return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : null;
        };

        const reserved = /^(home|explore|notifications|messages|i|search|compose|settings|login|signup)$/i;
        const link = document.querySelector('[data-testid="AppTabBar_Profile_Link"]') ||
          document.querySelector('a[aria-label="Profile"]') ||
          document.querySelector('nav[role="navigation"] a[href*="/"][role="link"][aria-label*="Profile" i]');
        const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        const dashBtn = document.querySelector('[data-testid="DashButton_ProfileIcon_Link"]');
        const href = link?.getAttribute('href') || '';
        const hrefHandle = href.replace(/^\//, '').split('/')[0];
        const texts = Array.from(switcher?.querySelectorAll('span') || [])
          .filter(span => span.children.length === 0)
          .map(span => (span.textContent || '').trim()).filter(Boolean);
        const textHandle = texts.find(text => /^@[A-Za-z0-9_]{1,15}$/.test(text))?.slice(1) || null;
        const switcherAvatarHandle = extractAvatarTestIdHandle(switcher);
        const dashAvatarHandle = extractAvatarTestIdHandle(dashBtn);
        const composerRoot = document.querySelector('[data-testid="primaryColumn"] [data-testid="tweetTextarea_0"]')?.closest('[data-testid="cellInnerDiv"], form, div[role="region"]');
        const composerAvatarHandle = extractAvatarTestIdHandle(composerRoot);

        // X's new (x-web) layout: Tailwind markup, no data-testid attributes.
        const xWebScripts = Array.from(document.scripts).map(s => s.src || '').filter(src => /\/x-web\/x-web\/entry-client/.test(src));
        const isNewLayout = !document.querySelector('[data-testid="primaryColumn"], article[data-testid="tweet"]')
          && (xWebScripts.length > 0 || !!document.querySelector('main article'));
        const newLayoutLoggedOut = xWebScripts.some(src => /logged-out/.test(src));
        // Signed-in account in the new layout, independent of the UI language.
        // Never read avatars from <aside> or posts: "Who to follow" and timeline
        // avatars use the same alt="@handle" markup.
        const xWebOwnHandle = () => {
          const valid = h => /^[A-Za-z0-9_]{1,15}$/.test(h || '') && !/^(home|explore|notifications|messages|i|search|compose|settings|login|signup|jobs|tos|privacy)$/i.test(h);
          for (const img of document.querySelectorAll('button[aria-haspopup="menu"] img[alt^="@"]')) {
            if (img.closest('main, aside, article, [role="dialog"]')) continue;
            const h = img.getAttribute('alt').slice(1);
            if (valid(h)) return { handle: h, source: 'account_menu', avatar: img };
          }
          const navHandles = new Set();
          for (const a of document.querySelectorAll('nav a[href^="/"]')) {
            if (a.closest('main, aside')) continue;
            const m = (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
            if (m && valid(m[1])) navHandles.add(m[1]);
          }
          if (navHandles.size === 1) return { handle: [...navHandles][0], source: 'nav_profile_link', avatar: null };
          return null;
        };
        const xWebOwn = (isNewLayout && !newLayoutLoggedOut) ? xWebOwnHandle() : null;
        const newLayoutHandle = xWebOwn?.handle || null;

        const domUsername =
          newLayoutHandle
            || ((/^[A-Za-z0-9_]{1,15}$/.test(hrefHandle) && !reserved.test(hrefHandle)) ? hrefHandle : null)
            || switcherAvatarHandle
            || dashAvatarHandle
            || textHandle
            || composerAvatarHandle
            || null;

        const hasLoginPrompt = newLayoutLoggedOut || !!document.querySelector('[data-testid="loginButton"], a[href="/i/flow/login"]');
        const stateUser = readInitialStateUser();
        const stateMatchesDom = stateUser && (!domUsername || stateUser.screen_name.toLowerCase() === domUsername.toLowerCase());

        const username = domUsername || (!hasLoginPrompt && stateUser?.screen_name ? stateUser.screen_name : null);
        if (!username) {
          if (isNewLayout && !hasLoginPrompt) return { _status: 'new_layout' };
          const hasNav =!!document.querySelector('nav[role="navigation"], [data-testid="primaryColumn"], [data-testid="BottomBar"]');
          return { _status: (!hasLoginPrompt && !hasNav) ? 'loading' : 'logged_out' };
        }

        const avatar = switcher?.querySelector('img[src]') || dashBtn?.querySelector('img[src]') || link?.querySelector('img[src]')
          || (xWebOwn?.avatar?.getAttribute('src') ? xWebOwn.avatar : null);
        const rawAvatar = avatar?.currentSrc || avatar?.src || (stateMatchesDom ? stateUser.profile_image_url_https : '') || '';
        const avatarUrl = rawAvatar ? rawAvatar.replace(/_normal(\.[a-z]+)$/i, '_200x200$1') : '';
        const alt = (avatar?.alt || '').trim();
        const displayName =
          (alt && !alt.startsWith('@') && !/^(image|profile photo)$/i.test(alt) ? alt : '')
          || texts.find(text => text !== `@${username}` && !text.startsWith('@') && text.length <= 60)
          || Array.from(xWebOwn?.avatar?.closest('button')?.querySelectorAll('*') || [])
            .filter(el => el.children.length === 0)
            .map(el => (el.textContent || '').trim())
            .find(text => text && !text.startsWith('@') && text.length <= 60)
          || (stateMatchesDom ? stateUser.name : '')
          || username;

        let verified = !!switcher?.querySelector('[data-testid="icon-verified"]')
          || Boolean(stateMatchesDom && (stateUser.is_blue_verified || stateUser.verified));
        let bannerUrl = (stateMatchesDom && stateUser.profile_banner_url) || '';
        let posts = (stateMatchesDom && typeof stateUser.statuses_count === 'number') ? stateUser.statuses_count : null;
        let following = (stateMatchesDom && typeof stateUser.friends_count === 'number') ? stateUser.friends_count : null;
        let followers = (stateMatchesDom && typeof stateUser.followers_count === 'number') ? stateUser.followers_count : null;

        const pathLower = (location.pathname || '').toLowerCase();
        const onOwnProfile = pathLower === `/${username.toLowerCase()}` || pathLower.startsWith(`/${username.toLowerCase()}/`);
        if (onOwnProfile) {
          const userNameBlock = document.querySelector('[data-testid="UserName"]');
          if (userNameBlock?.querySelector('[data-testid="icon-verified"]')) verified = true;
          const bannerImg = document.querySelector('a[href$="/header_photo"] img[src], img[src*="profile_banners"]');
          if (bannerImg) bannerUrl = bannerImg.currentSrc || bannerImg.src || bannerUrl;

          if (posts == null) {
            const h2 = document.querySelector('[data-testid="primaryColumn"] h2');
            const subline = h2?.parentElement?.querySelector('div[dir="auto"]:not(:has(h2))')
              || Array.from(h2?.parentElement?.children || []).find(el => el !== h2 && /\d/.test(el.textContent || ''));
            const parsedPosts = parseCount(subline?.textContent || '');
            if (parsedPosts != null) posts = parsedPosts;
          }

          const followingLink = document.querySelector(`a[href="/${username}/following" i] span, a[href$="/following"] span`);
          const domFollowing = followingLink ? parseCount(followingLink.textContent) : null;
          if (domFollowing != null) following = domFollowing;

          const followersLink = document.querySelector(`a[href="/${username}/verified_followers" i] span, a[href="/${username}/followers" i] span, a[href$="/verified_followers"] span, a[href$="/followers"] span`);
          const domFollowers = followersLink ? parseCount(followersLink.textContent) : null;
          if (domFollowers != null) followers = domFollowers;
        }

        const detectedVia = newLayoutHandle ? xWebOwn.source
          : (/^[A-Za-z0-9_]{1,15}$/.test(hrefHandle) && !reserved.test(hrefHandle)) ? 'profile_link'
            : switcherAvatarHandle ? 'account_switcher'
              : dashAvatarHandle ? 'dash_button'
                : textHandle ? 'switcher_text'
                  : composerAvatarHandle ? 'composer'
                    : 'initial_state';

        return {
          username,
          layout: isNewLayout ? 'new' : 'classic',
          detectedVia,
          displayName,
          avatarUrl,
          verified,
          bannerUrl,
          stats: { posts, following, followers }
        };
      }
    });
    const info = result?.[0]?.result || null;
    if (info?.username) {
      const key = info.username.toLowerCase();
      const prev = profileMetaCache[key] || { bannerUrl: '', verified: false, stats: {} };
      const merged = {
        bannerUrl: info.bannerUrl || prev.bannerUrl || '',
        verified: Boolean(info.verified || prev.verified),
        stats: {
          posts: info.stats?.posts ?? prev.stats?.posts ?? null,
          following: info.stats?.following ?? prev.stats?.following ?? null,
          followers: info.stats?.followers ?? prev.stats?.followers ?? null
        }
      };
      profileMetaCache[key] = merged;
      info.bannerUrl = merged.bannerUrl;
      info.verified = merged.verified;
      info.stats = merged.stats;
      scheduleSessionSave();
    }
    diagDetect(info);
    return info;
  } catch (err) {
    const failed = { _status: 'error', _error: err?.message || 'Could not access X tab' };
    diagDetect(failed);
    return failed;
  }
}

function formatCompactStat(n) {
  if (n == null) return '';
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return n.toLocaleString();
}

function formatReachedMonth(items) {
  let oldest = Infinity;
  for (const item of items || []) {
    if (!item?.date) continue;
    const t = new Date(item.date).getTime();
    if (!Number.isNaN(t) && t < oldest) oldest = t;
  }
  if (!Number.isFinite(oldest)) return '';
  return `reached ${new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' }).format(new Date(oldest))}`;
}

function formatOldestDate(items) {
  let oldest = Infinity;
  for (const item of items || []) {
    if (!item?.date) continue;
    const t = new Date(item.date).getTime();
    if (!Number.isNaN(t) && t < oldest) oldest = t;
  }
  if (!Number.isFinite(oldest)) return '';
  return `oldest: ${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(oldest))}`;
}

function setAccountIssue(text = '') {
  const pill = $('accountIssuePill');
  const dot = $('profileOnlineDot');
  if (!pill || !dot) return;
  if (text) {
    pill.textContent = text;
    pill.hidden = false;
    dot.style.background = 'var(--amber)';
  } else {
    pill.hidden = true;
    dot.style.background = '';
  }
}

function clearAccountRetry() {
  if (accountRetryTimer) {
    clearTimeout(accountRetryTimer);
    accountRetryTimer = null;
  }
  accountRetryIndex = 0;
}

function scheduleAccountRetry() {
  if (accountRetryTimer || cleanupRunning || activeScanType) return;
  const delays = [900, 1800, 3200, 5500];
  if (accountRetryIndex >= delays.length) return;
  const delay = delays[accountRetryIndex++];
  accountRetryTimer = setTimeout(async () => {
    accountRetryTimer = null;
    if (cleanupRunning || activeScanType || activeAccount?.username) return;
    await syncAccountStatus(true);
  }, delay);
}

function syncAccountChrome() {
  const ready = !!activeAccount?.username;
  $('accountSlot').hidden = settingsOpen;
  $('signedOutStrip').hidden = ready;
  $('profileCard').hidden = !ready;
  $('profileCard').classList.toggle('compact', viewMode !== 'idle');
  $('idleBottomBar').hidden = settingsOpen || viewMode !== 'idle' || !ready;
}

function renderAccount(accountResult, hasXTab = false) {
  const ready = !!accountResult?.username;
  if (ready) {
    const owner = accountResult.username.toLowerCase();
    if (cacheOwner !== owner) {
      if (cacheOwner || TYPES.some(type => tabCache[type].items.length)) {
        tabCache = emptyTabCache();
        cachedFiltered = [];
        lastDoneResult = null;
        lastScannerType = null;
        lastClickedIndex = null;
        $('confirmSheet').close();
        setView('idle');
      }
      cacheOwner = owner;
      scheduleSessionSave();
    }
  }
  activeAccount = ready ? accountResult : null;
  lastDetectStatus = ready ? null : (accountResult?._status || (hasXTab ? 'logged_out' : null));

  if (ready) {
    clearAccountRetry();
  } else if (hasXTab && (lastDetectStatus === 'loading' || lastDetectStatus === 'logged_out' || lastDetectStatus === 'new_layout')) {
    scheduleAccountRetry();
  }

  $('signedOutStrip').textContent =
    lastDetectStatus === 'loading' ? 'Waiting for X to load…'
      : lastDetectStatus === 'error' ? 'Cannot access X tab'
        : lastDetectStatus === 'new_layout' ? "X's new layout detected"
          : 'Not signed in';
  $('accountIssuePill').hidden = true;
  $('profileOnlineDot').style.background = '';

  if (ready) {
    $('profileDisplayName').textContent = activeAccount.displayName || activeAccount.username;
    $('profileHandle').textContent = `@${activeAccount.username}`;
    $('profileVerified').hidden = !activeAccount.verified;
    $('profileInitials').textContent = (activeAccount.displayName || activeAccount.username || 'X').slice(0, 2);

    const pAvatar = $('profileAvatar');
    const avatarUrl = safeMediaUrl(activeAccount.avatarUrl);
    if (avatarUrl) {
      pAvatar.onload = () => { pAvatar.classList.add('visible'); $('profileInitials').hidden = true; };
      pAvatar.onerror = () => { pAvatar.classList.remove('visible'); $('profileInitials').hidden = false; };
      pAvatar.referrerPolicy = 'no-referrer';
      if (pAvatar.src !== avatarUrl) pAvatar.src = avatarUrl;
    } else {
      pAvatar.classList.remove('visible');
      pAvatar.removeAttribute('src');
      $('profileInitials').hidden = false;
    }

    const bannerEl = $('profileBanner');
    const bannerUrl = safeMediaUrl(activeAccount.bannerUrl);
    bannerEl.style.backgroundImage = bannerUrl ? `url("${bannerUrl.replace(/"/g, '%22')}")` : '';

    const s = activeAccount.stats || {};
    const hasPosts = s.posts != null;
    const hasFollowing = s.following != null;
    const hasFollowers = s.followers != null;
    $('statPostsWrap').hidden = !hasPosts;
    $('statFollowingWrap').hidden = !hasFollowing;
    $('statFollowersWrap').hidden = !hasFollowers;
    if (hasPosts) $('statPosts').textContent = formatCompactStat(s.posts);
    if (hasFollowing) $('statFollowing').textContent = formatCompactStat(s.following);
    if (hasFollowers) $('statFollowers').textContent = formatCompactStat(s.followers);
    $('profileStats').hidden = !(hasPosts || hasFollowing || hasFollowers);
  }

  $('noAccountEmpty').hidden = ready || settingsOpen;
  if (!ready) {
    if (lastDetectStatus === 'loading') {
      $('noAccountTitle').textContent = 'Waiting for X to load…';
      $('noAccountCopy').textContent = 'Your X tab is still loading. Your account will connect automatically in a moment, or tap Check again.';
    } else if (lastDetectStatus === 'new_layout') {
      $('noAccountTitle').textContent = "X's new layout isn't fully supported yet";
      $('noAccountCopy').textContent = NEW_LAYOUT_ACCOUNT_MSG;
    } else if (lastDetectStatus === 'error') {
      $('noAccountTitle').textContent = "Can't read this X tab";
      $('noAccountCopy').textContent = 'Reload the X tab or make sure X Bulk Clean has site access to x.com in Chrome extension settings, then tap Check again.';
    } else {
      $('noAccountTitle').textContent = 'Sign in to X to start';
      $('noAccountCopy').textContent = hasXTab
        ? 'Sign in to your X account in this tab — or if you are already signed in, tap Check again.'
        : 'Open x.com and sign in to detect your account and unlock cleanup tools.';
    }
  }

  $('startScan').disabled = !ready;
  $('startBulkAll').disabled = !ready;
  syncAccountChrome();
  if (viewMode === 'idle') syncIdleViewForType();
}

async function openX() {
  clearAccountRetry();
  const existing = await findActiveXTab();
  if (existing) {
    const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
    const alreadyFocused = cur?.id === existing.id;
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true });

    const detected = await detectAccount(existing);
    if (detected?.username) {
      activeTab = existing;
      renderAccount(detected, true);
      return;
    }
    if (alreadyFocused || /\/(i\/flow\/)?login\b|\/settings\b/i.test(existing.url || '')) {
      await chrome.tabs.update(existing.id, { url: 'https://x.com/home', active: true });
    }
    scheduleAccountRetry();
  } else {
    await chrome.tabs.create({ url: 'https://x.com/home' });
    scheduleAccountRetry();
  }
}

function showError(msg) {
  if (msg && msg !== lastDiagError) diag('message', { text: msg });
  lastDiagError = msg || '';
  const el = $('errorBanner');
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function ensurePreviewPage(type, scopeOverride = null) {
  if (!activeTab) activeTab = await findActiveXTab();
  if (!activeTab || !activeAccount?.username) return null;
  const domain = activeTab.url.includes('twitter.com') ? 'twitter.com' : 'x.com';
  const mScope = scopeOverride || currentCache('media')?.mediaScope || selectedMediaScope();
  const path =
    type === 'replies' ? '/with_replies'
      : type === 'media' ? `/media?filter=${mScope === 'video' ? 'video' : 'photo'}`
        : type === 'likes' ? '/likes'
          : type === 'reposts' ? '/reposts'
            : type === 'unfollow' ? '/following'
              : '';
  const target = type === 'bookmarks'
    ? `https://${domain}/i/bookmarks`
    : `https://${domain}/${activeAccount.username}${path}`;
  const current = type === 'media'
    ? (activeTab.url || '').replace(/#.*$/, '').replace(/\/$/, '')
    : (activeTab.url || '').replace(/[?#].*$/, '').replace(/\/$/, '');
  const alreadyOnLikes = type === 'likes' && (current.toLowerCase() === target.toLowerCase() || /\/i\/history\/likes$/i.test(current));
  const alreadyOnBookmarks = type === 'bookmarks' && /\/(i\/bookmarks|i\/history)$/i.test(current);
  let alreadyOnMediaPhotos = false;
  if (type === 'media' && mScope !== 'video' && new RegExp(`/${activeAccount.username}/media(\\?filter=photo)?$`, 'i').test(current)) {
    try {
      const hasTiles = await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        func: () => !!(document.querySelector('[data-testid="primaryColumn"] li a[href*="/status/"], [data-testid="primaryColumn"] a[href*="/photo/"]'))
      });
      alreadyOnMediaPhotos = !!hasTiles?.[0]?.result;
    } catch (_) {}
  }
  if (current.toLowerCase() !== target.toLowerCase() && !alreadyOnLikes && !alreadyOnBookmarks && !alreadyOnMediaPhotos) {
    const loaded = waitForTabLoad(activeTab.id);
    await chrome.tabs.update(activeTab.id, { url: target, active: true });
    await loaded;
  }
  return chrome.tabs.get(activeTab.id);
}

// Runs in the page's own JS world (world: 'MAIN'). X's new layout has no reply or repost
// markers in its HTML, but each post's React props carry X's own data for it. This copies
// what the scanner needs onto the post's DOM node as data-xbc-* attributes, which the
// scanner (in the extension's isolated world) can read. The scanner asks for a fresh pass
// by dispatching "xbc:tag-posts"; dispatchEvent is synchronous, so tags are ready on return.
function installPostTagger() {
  if (window.__xbcPostTagger) {
    window.__xbcPostTagger.tagPosts(true);
    window.__xbcPostTagger.tagPeople(true);
    return true;
  }
  let fiberKey = null;
  const fiberOf = el => {
    if (fiberKey && el[fiberKey]) return el[fiberKey];
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    if (key) fiberKey = key;
    return key ? el[key] : null;
  };
  // The nearest timeline result for this post: { rest_id, permalink: { restId }, result: { reply_to_results } }.
  // rest_id is the timeline entry (a repost's own ID); permalink.restId is the post shown.
  const tweetResultsFor = article => {
    let fiber = fiberOf(article);
    for (let i = 0; i < 40 && fiber; i++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      for (const tr of [props.tweetResults, props.timelineTweet?.tweet_results]) {
        if (tr && typeof tr.rest_id === 'string' && tr.result && typeof tr.result === 'object' && 'reply_to_results' in tr.result) return tr;
      }
    }
    return null;
  };
  const tagPosts = (force = false) => {
    for (const article of document.querySelectorAll('main article')) {
      if (article.parentElement?.closest('article')) continue; // quoted post
      const host = article.closest('[data-href*="/status/"]') || article;
      const shownId = (host.getAttribute('data-href') || location.pathname).match(/\/status\/(\d+)/)?.[1] || '';
      if (!shownId || (!force && host.dataset.xbcShown === shownId && host.dataset.xbcKind)) continue;
      let tr = null;
      try { tr = tweetResultsFor(article); } catch (_) {}
      const resultShownId = tr?.permalink?.restId || tr?.rest_id;
      if (!tr || resultShownId !== shownId) {
        delete host.dataset.xbcKind; // recycled node or unreadable data: leave untagged
        continue;
      }
      host.dataset.xbcKind = tr.rest_id !== shownId ? 'repost' : tr.result.reply_to_results ? 'reply' : 'post';
      host.dataset.xbcEntry = tr.rest_id;
      host.dataset.xbcShown = shownId;
    }
  };
  // People lists (Following): the cell's props carry { id, is_viewer_follows_user, is_user_follows_viewer }.
  const followFieldsFor = cell => {
    let fiber = fiberOf(cell);
    for (let i = 0; i < 30 && fiber; i++, fiber = fiber.return) {
      const fields = fiber.memoizedProps?.fields;
      if (fields && typeof fields.id === 'string' && typeof fields.is_viewer_follows_user === 'boolean') return fields;
    }
    return null;
  };
  const tagPeople = (force = false) => {
    for (const cell of document.querySelectorAll('main li [role="link"][data-href]')) {
      const handle = (cell.getAttribute('data-href') || '').match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1];
      if (!handle || (!force && cell.dataset.xbcUserHandle === handle)) continue;
      let fields = null;
      try { fields = followFieldsFor(cell); } catch (_) {}
      if (!fields) {
        delete cell.dataset.xbcUserHandle;
        continue;
      }
      cell.dataset.xbcUserId = fields.id;
      cell.dataset.xbcFollowing = fields.is_viewer_follows_user ? '1' : '0';
      cell.dataset.xbcFollowsYou = fields.is_user_follows_viewer ? '1' : '0';
      cell.dataset.xbcUserHandle = handle;
    }
  };
  const tagAll = event => {
    if (event?.detail === 'people') tagPeople();
    else if (event?.detail === 'posts') tagPosts();
    else { tagPosts(); tagPeople(); }
  };
  document.addEventListener('xbc:tag-posts', tagAll);
  window.__xbcPostTagger = { tagPosts, tagPeople };
  tagAll();
  return true;
}

async function injectPostTagger() {
  if (!activeTab) return false;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, func: installPostTagger, world: 'MAIN' });
    return !!res?.[0]?.result;
  } catch (_) {
    return false;
  }
}

async function executeInTab(func, args = []) {
  if (!activeTab) return null;
  try {
    const result = await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, func, args });
    return result?.[0]?.result;
  } catch (_) {
    return null;
  }
}

// Another window can have its own panel. Inspect its job before changing tabs or starting work.
async function otherJobRunning() {
  const refs = await chrome.storage.local.get(['activeTabId', 'activePreviewSession']);
  for (const [id, kind] of [[refs.activeTabId, 'cleanup'], [refs.activePreviewSession?.tabId, 'scan']]) {
    if (id == null) continue;
    if (kind === 'cleanup' && cleanupRunning && activeTab?.id === id) continue;
    if (kind === 'scan' && activeScanType && activeTab?.id === id) continue;
    try {
      const tab = await chrome.tabs.get(id);
      if (!X_URL.test(tab.url || '')) continue;
      if (tab.status === 'loading') return true;
      const result = await chrome.scripting.executeScript({ target: { tabId: id }, func: jobKind => {
        const job = jobKind === 'cleanup' ? window.__xCleaner : window.__xbcPreview;
        return !!((job?.interval && (jobKind === 'cleanup' || !job.paused)) || job?.busy || (jobKind === 'cleanup' && job?.historySaved && !job.historyPersisted && !job.historySaveError));
      }, args: [kind] });
      if (result?.[0]?.result) return true;
    } catch (_) {
      // A closed tab may have left a stale reference. A live inaccessible tab may still be working.
      if (await chrome.tabs.get(id).catch(() => null)) return true;
    }
  }
  return false;
}

// === Injected job marker (runs in X tab) ===
// Mark the X tab's title when a job changes state, and warn before closing or reloading it.
// Let the page change its own title between job state changes to avoid competing title writes.
function setJobMarker(label) {
  const M = window.__xbcMarker || (window.__xbcMarker = {});
  const prefix = /^(?:🧹|⏸) [^·]{1,20} · /;
  const apply = () => {
    const base = document.title.replace(prefix, '');
    const want = M.label ? `${M.label === 'Paused' ? '⏸' : '🧹'} ${M.label} · ${base}` : base;
    if (document.title !== want) document.title = want;
  };
  M.clear = () => {
    M.label = '';
    if (M.onLeave) window.removeEventListener('beforeunload', M.onLeave);
    M.onLeave = null;
    apply();
  };
  if (!label) {
    M.clear();
    return true;
  }
  M.label = label;
  if (!M.onLeave) {
    M.onLeave = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', M.onLeave);
  }
  apply();
  return true;
}

// === Injected Live Preview Scanner (runs in X tab — self-contained!) ===

function startPreviewScanner(type, account, performanceMode, replyScope = 'fast') {
  if (window.__xCleaner?.interval) return { ok: false, error: 'A cleanup job is already running.' };
  const previous = window.__xbcPreview;
  if (previous?.interval) clearInterval(previous.interval);
  if (previous?.style) previous.style.remove();

  // X's new (x-web) layout has no data-testid attributes. Only Tweets/Replies can be read from it so far.
  const isNewXLayout = () => !document.querySelector('[data-testid="primaryColumn"], article[data-testid="tweet"]')
    && (Array.from(document.scripts).some(s => /\/x-web\/x-web\/entry-client/.test(s.src || '')) || !!document.querySelector('main article'));

  const parseCountText = (raw) => {
    const s = (raw || '').trim().replace(/\u00a0/g, ' ');
    if (!s) return 0;
    const m = s.match(/(\d+(?:[.,]\d+)*)\s*(mil|Mio|Tsd|Mn|Mr|K|M|B|万|億|천|만)?/i);
    if (!m) return 0;
    let numStr = m[1];
    const unit = (m[2] || '').toLowerCase();
    if (unit) {
      numStr = numStr.replace(',', '.');
    } else if (/^\d{1,3}([.,]\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/[.,]/g, '');
    } else {
      numStr = numStr.replace(/,/g, '');
    }
    const num = parseFloat(numStr);
    if (Number.isNaN(num)) return 0;
    if (unit === 'k' || unit === 'mil' || unit === 'tsd' || unit === '천') return Math.round(num * 1000);
    if (unit === 'b') {
      const lang = (document.documentElement?.lang || '').toLowerCase();
      return Math.round(num * (lang.startsWith('tr') ? 1000 : 1000000000));
    }
    if (unit === '万' || unit === '만') return Math.round(num * 10000);
    if (unit === 'm' || unit === 'mn' || unit === 'mio') return Math.round(num * 1000000);
    if (unit === 'mr') return Math.round(num * 1000000000);
    if (unit === '億') return Math.round(num * 100000000);
    return Math.round(num);
  };

  const extractProfileTotal = () => {
    // Only use profile counts where they represent an accurate/approx upper bound:
    // Following count is exact; Posts count is approx upper bound for "Posts + replies" mode only.
    if (type === 'replies' && replyScope === 'all') {
      if (typeof account?.stats?.posts === 'number' && account.stats.posts > 0) return account.stats.posts;
      const h2 = document.querySelector('[data-testid="primaryColumn"] h2');
      const subline = Array.from(h2?.parentElement?.children || []).find(el => el !== h2 && /\d/.test(el.textContent || ''));
      const val = parseCountText(subline?.textContent || '');
      if (val > 0) return val;
    }
    if (type === 'unfollow') {
      if (typeof account?.stats?.following === 'number' && account.stats.following > 0) return account.stats.following;
      const link = document.querySelector('a[href$="/following"] span');
      if (link) {
        const val = parseCountText(link.textContent);
        if (val > 0) return val;
      }
    }
    return null;
  };

  const P = window.__xbcPreview = {
    type,
    replyScope,
    account,
    performanceMode: !!performanceMode,
    estimatedTotal: extractProfileTotal(),
    items: [],
    seen: new Set(),
    running: true,
    paused: false,
    done: false,
    issue: null,
    rateLimitUntil: 0,
    interval: null,
    style: null,
    busy: false,
    emptyCycles: 0,
    startedAt: Date.now(),
    lastAddedAt: Date.now(),
    layout: isNewXLayout() ? 'new' : 'classic',
    // New layout: how many ticks saw posts but could read none of X's post data.
    nlUntaggedTicks: 0,
    nlTagsMissing: false
  };

  const ownHandle = () => {
    const link = document.querySelector('[data-testid="AppTabBar_Profile_Link"]') || document.querySelector('a[aria-label="Profile"]');
    const fromLink = link?.getAttribute('href')?.replace(/^\//, '').split('/')[0].toLowerCase();
    if (fromLink && /^[a-z0-9_]{1,15}$/.test(fromLink)) return fromLink;
    const avatarEl = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"] [data-testid^="UserAvatar-Container-"], [data-testid="DashButton_ProfileIcon_Link"] [data-testid^="UserAvatar-Container-"]');
    const fromAvatar = (avatarEl?.getAttribute('data-testid') || '').replace(/^UserAvatar-Container-/, '').toLowerCase();
    if (fromAvatar && /^[a-z0-9_]{1,15}$/.test(fromAvatar)) return fromAvatar;
    // New layout: the account menu avatar, else the single profile link in the nav.
    // Never <aside> ("Who to follow") or post avatars. Language independent.
    for (const img of document.querySelectorAll('button[aria-haspopup="menu"] img[alt^="@"]')) {
      if (img.closest('main, aside, article, [role="dialog"]')) continue;
      const h = (img.getAttribute('alt') || '').slice(1).toLowerCase();
      if (/^[a-z0-9_]{1,15}$/.test(h)) return h;
    }
    const navHandles = new Set();
    for (const a of document.querySelectorAll('nav a[href^="/"]')) {
      if (a.closest('main, aside')) continue;
      const m = (a.getAttribute('href') || '').toLowerCase().match(/^\/([a-z0-9_]{1,15})\/?$/);
      if (m && !/^(home|explore|notifications|messages|i|search|compose|settings|login|signup|jobs|tos|privacy)$/.test(m[1])) navHandles.add(m[1]);
    }
    if (navHandles.size === 1) return [...navHandles][0];
    return (account?.username || '').toLowerCase() || null;
  };
  const me = ownHandle();
  const tweetId = article => article.querySelector('a[href*="/status/"]')?.getAttribute('href')?.match(/\/status\/(\d+)/)?.[1] || null;
  const authorHandle = article => {
    const fromUserName = article.querySelector('[data-testid="User-Name"] a[href^="/"]')?.getAttribute('href')?.replace(/^\//, '').split('/')[0];
    if (fromUserName && /^[A-Za-z0-9_]{1,15}$/.test(fromUserName)) return fromUserName.toLowerCase();
    const fromStatus = article.querySelector('a[href*="/status/"]')?.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})\/status\//)?.[1];
    return fromStatus ? fromStatus.toLowerCase() : null;
  };
  const userHandle = cell => {
    for (const link of cell.querySelectorAll('a[role="link"][href^="/"]')) {
      const handle = link.getAttribute('href')?.replace(/^\//, '').split('/')[0];
      if (/^[A-Za-z0-9_]{1,15}$/.test(handle || '')) return handle;
    }
    return null;
  };
  const extractLikeCount = (article) => {
    const btn = article.querySelector('[data-testid="like"], [data-testid="unlike"]');
    if (!btn) return 0;
    const textVal = parseCountText(btn.textContent || '');
    if (textVal > 0) return textVal;
    const label = btn.getAttribute('aria-label') || '';
    return parseCountText(label);
  };
  const findReplyBannerHandle = (article) => {
    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    const tweetTextEl = article.querySelector('[data-testid="tweetText"]');
    const socialEl = article.querySelector('[data-testid="socialContext"]');
    for (const a of article.querySelectorAll('a[role="link"][href^="/"]')) {
      if (userNameEl?.contains(a) || tweetTextEl?.contains(a) || socialEl?.contains(a)) continue;
      if (a.closest('[data-testid="Tweet-User-Avatar"]')) continue;
      // Ignore links inside a nested quoted tweet card
      const quoteCard = a.closest('[tabindex="0"][role="link"]');
      if (quoteCard && quoteCard !== article && article.contains(quoteCard)) continue;
      const txt = (a.textContent || '').trim();
      if (!/^@[A-Za-z0-9_]{1,15}$/.test(txt)) continue;
      if (userNameEl && !(userNameEl.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (tweetTextEl && !(a.compareDocumentPosition(tweetTextEl) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      return txt;
    }
    return '';
  };
  const findParentTweetAuthor = (article) => {
    const cell = article.closest('[data-testid="cellInnerDiv"]');
    let prev = cell?.previousElementSibling;
    for (let hops = 0; prev && hops < 4; hops++, prev = prev.previousElementSibling) {
      const prevTweet = prev.querySelector?.('article[data-testid="tweet"]');
      if (prevTweet) {
        if (!hasConnector(prev)) return '';
        const h = authorHandle(prevTweet);
        return h ? `@${h}` : '@';
      }
    }
    return '';
  };
  const extractReplyingTo = (article) => {
    const fromBanner = findReplyBannerHandle(article);
    if (fromBanner) return fromBanner;
    const fromParent = findParentTweetAuthor(article);
    if (fromParent && fromParent !== '@') return fromParent;
    const m = (article.textContent || '').slice(0, 320).match(/Replying to\s+(@[A-Za-z0-9_]{1,15})/i);
    return m ? m[1] : '';
  };
  const hasExternalLink = (article, text) => {
    if (article.querySelector('a[href^="https://t.co/"], [data-testid="card.wrapper"]')) return true;
    return /https?:\/\/\S+/i.test(text || '');
  };
  const isMine = article => !me || authorHandle(article) === me;
  const hasConnector = cell => {
    if (!cell) return false;
    const divs = cell.querySelectorAll('div');
    for (let i = 0; i < Math.min(divs.length, 160); i++) {
      const el = divs[i], width = el.offsetWidth, height = el.offsetHeight;
      if (width >= 1 && width <= 3 && height >= 18) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return true;
      }
    }
    return false;
  };
  const isReply = article => {
    if (findReplyBannerHandle(article)) return true;
    if (findParentTweetAuthor(article)) return true;
    return /Replying to/i.test((article.textContent || '').slice(0, 300));
  };
  const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240;

  // --- X new layout (x-web) readers ---
  // Posts are <article> elements wrapped in div[role=link][data-href="/user/status/ID"].
  // Quoted posts are nested <article>s and must be skipped. There is no <time>, so the
  // date is decoded from the Snowflake ID.
  const nlTopArticles = root => Array.from(root.querySelectorAll('article')).filter(a => !a.parentElement?.closest('article'));
  const nlStatusPath = article => {
    const href = article.closest('[data-href*="/status/"]')?.getAttribute('data-href');
    if (href) return href;
    // The open post on a /status/ page is the only post without a data-href wrapper
    // (it still sits in a list item, like the replies under it).
    const statusPath = location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/\d+/)?.[0];
    if (!statusPath) return '';
    const unwrapped = nlTopArticles(document.querySelector('main') || document).filter(a => !a.closest('[data-href*="/status/"]'));
    return unwrapped[0] === article ? statusPath : '';
  };
  const nlTweetId = article => nlStatusPath(article).match(/\/status\/(\d+)/)?.[1] || null;
  const nlAuthor = article => {
    const fromPath = nlStatusPath(article).match(/^\/([A-Za-z0-9_]{1,15})\/status\//)?.[1];
    if (fromPath) return fromPath.toLowerCase();
    for (const a of nlOwn(article, 'a[href^="/"]')) {
      const t = (a.textContent || '').trim();
      if (/^@[A-Za-z0-9_]{1,15}$/.test(t)) return t.slice(1).toLowerCase();
    }
    return null;
  };
  // A repost is an outer "You reposted" frame whose content is a direct child <article>.
  // Quoted posts sit deeper inside the content, so they are never a direct child.
  const nlContent = article => article.querySelector(':scope > article') || article;
  const nlOwn = (article, selector) => {
    const content = nlContent(article);
    return Array.from(content.querySelectorAll(selector)).filter(el => el.closest('article') === content);
  };
  const nlDate = id => {
    try { return new Date(Number((BigInt(id) >> 22n) + 1288834974657n)).toISOString(); } catch (_) { return ''; }
  };
  // The post body is the element whose id ends in "-text"; X's translations drop the lang attribute.
  const nlText = article => (nlOwn(article, '[id$="-text"]')[0] || nlOwn(article, 'div[dir="auto"][lang]')[0])?.textContent || '';
  const nlLikeButton = article => nlOwn(article, '[data-engagement-action="like"] button')[0] || null;
  const nlLikes = article => {
    const btn = nlLikeButton(article);
    if (!btn) return 0;
    const exact = (btn.getAttribute('aria-label') || '').match(/^\s*([\d.,\s]+)/)?.[1]?.replace(/[^\d]/g, '');
    return exact ? Number(exact) : parseCountText(btn.textContent || '');
  };
  const nlIsReply = article => /Replying to\s+@/i.test((nlContent(article).textContent || '').slice(0, 300));
  // 'post' | 'reply' | 'repost', from X's own post data (see installPostTagger), or null.
  const nlKind = (article, id) => {
    const host = article.closest('[data-href*="/status/"]') || article;
    return host.dataset.xbcShown === id ? (host.dataset.xbcKind || null) : null;
  };
  const nlRequestTags = () => {
    try { document.dispatchEvent(new CustomEvent('xbc:tag-posts', { detail: type === 'unfollow' ? 'people' : 'posts' })); } catch (_) {}
  };
  const nlItem = (article, id, author, kind = null) => {
    const text = nlText(article);
    // X's own data decides; the "Replying to" text is only a fallback (the reply box under an
    // open post says "Replying to" too).
    const reply = kind ? kind === 'reply' : nlIsReply(article);
    const avatar = nlOwn(article, '.x-avatar img[src], img[src*="profile_images"]')[0];
    const rawAvatar = avatar?.getAttribute('src') || '';
    return {
      id,
      type: type === 'likes' ? 'like' : type === 'bookmarks' ? 'bookmark' : kind === 'repost' ? 'repost' : reply ? 'reply' : type === 'replies' ? 'post' : 'tweet',
      classification: type === 'replies' ? (reply ? 'definite' : 'standalone') : type,
      text,
      date: nlDate(id),
      author: author || me || '',
      avatarUrl: rawAvatar && !rawAvatar.includes('default_profile') ? rawAvatar : '',
      replyingTo: reply ? ((nlContent(article).textContent || '').slice(0, 300).match(/Replying to\s+(@[A-Za-z0-9_]{1,15})/i)?.[1] || '') : '',
      url: `/${author || me || ''}/status/${id}`,
      likes: nlLikes(article),
      hasMedia: nlOwn(article, 'video, img[src*="pbs.twimg.com/media/"], img[src*="video_thumb"]').length > 0,
      hasLinks: nlOwn(article, 'a[href^="https://t.co/"]').length > 0 || /https?:\/\/\S+/i.test(text),
      layout: 'new',
      selected: false,
      discoveredAt: Date.now()
    };
  };

  const detectRateLimit = () => {
    const toast = document.querySelector('[data-testid="toast"]') || document.querySelector('[role="alert"]');
    const text = (toast?.textContent || '').trim();
    return /rate.?limit|too many requests|please wait a few moments|429|hız sınır|çok fazla istek|birkaç dakika bekle|制限|しばらく待|límite|demasiadas solicitudes|limite de débit|trop de requêtes|zu viele anfragen/i.test(text);
  };

  const applyPerfStyle = () => {
    if (!P.performanceMode || P.style) return;
    if (type === 'media' && replyScope === 'photo') return;
    const style = document.createElement('style');
    style.id = '__xbcPreviewPerformance';
    style.textContent = type === 'media'
      ? 'article[data-testid="tweet"] video,main article video{visibility:hidden!important}'
      : 'article[data-testid="tweet"] [data-testid="tweetPhoto"],article[data-testid="tweet"] [data-testid="videoPlayer"],article[data-testid="tweet"] video{display:none!important}main article video,main article img[src*="pbs.twimg.com/media/"],main article img[src*="video_thumb"]{visibility:hidden!important}';
    (document.head || document.documentElement).appendChild(style);
    P.style = style;
    document.querySelectorAll('article[data-testid="tweet"] video, main article video').forEach(v => { if (!v.paused) v.pause(); });
  };

  const finish = (reason, done = false) => {
    if (P.interval) clearInterval(P.interval);
    P.interval = null;
    P.running = false;
    P.paused = false;
    P.done = done;
    P.issue = reason || null;
    P.style?.remove();
    P.style = null;
    window.__xbcMarker?.clear?.();
  };

  const scanTick = () => {
    if (P.busy || P.paused || !P.interval) return;
    if (account?.username && ownHandle() !== account.username.toLowerCase()) {
      finish('The active X account changed. Scan again on the correct account.');
      return;
    }
    if (P.rateLimitUntil && Date.now() < P.rateLimitUntil) return;
    P.rateLimitUntil = 0;
    if (detectRateLimit()) {
      P.rateLimitUntil = Date.now() + 30000;
      return;
    }
    if (!P.estimatedTotal) P.estimatedTotal = extractProfileTotal();

    P.busy = true;
    try {
      let added = 0;
      let waitingTags = false;
      if (P.layout !== 'new' && isNewXLayout()) P.layout = 'new';
      const scopeRoot = document.querySelector('[data-testid="primaryColumn"]') || (P.layout === 'new' && document.querySelector('main')) || document;
      if (P.layout === 'new' && type === 'unfollow') {
        // People cells: div[role=link][data-href="/handle"]. Follow state comes from X's own
        // data (installPostTagger), else from the "Following" button, which opens the unfollow dialog.
        nlRequestTags();
        for (const cell of scopeRoot.querySelectorAll('li [role="link"][data-href]')) {
          const username = (cell.getAttribute('data-href') || '').match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1];
          const id = username?.toLowerCase();
          if (!id || P.seen.has(id)) continue;
          const tagged = cell.dataset.xbcUserHandle === username;
          const following = tagged ? cell.dataset.xbcFollowing === '1' : !!cell.querySelector('button[aria-haspopup="dialog"]');
          if (!following) continue;
          const displayName = Array.from(cell.querySelectorAll('a[href]'))
            .filter(a => (a.getAttribute('href') || '').replace(/^\//, '').split(/[/?#]/)[0].toLowerCase() === id)
            .map(a => (a.textContent || '').trim())
            .find(t => t && !t.startsWith('@')) || username;
          const bio = Array.from(cell.querySelectorAll('[dir="auto"]'))
            .filter(el => !el.closest('a, button'))
            .map(el => (el.textContent || '').trim())
            .filter(Boolean)
            .at(-1) || '';
          const avatar = Array.from(cell.querySelectorAll('img[src*="profile_images"]'))
            .find(img => (img.getAttribute('alt') || '').toLowerCase() === `@${id}`) || cell.querySelector('img[src*="profile_images"]');
          const avatarUrl = avatar?.getAttribute('src') || '';
          P.seen.add(id);
          P.items.push({
            id,
            type: 'account',
            classification: 'unfollow',
            text: `${displayName} @${username}`,
            displayName,
            username,
            userId: tagged ? (cell.dataset.xbcUserId || '') : '',
            bio,
            avatarUrl,
            followsYou: tagged && cell.dataset.xbcFollowsYou === '1',
            noAvatar: !avatarUrl || /default_profile/i.test(avatarUrl),
            date: '',
            author: username,
            url: `/${username}`,
            likes: 0,
            hasMedia: false,
            hasLinks: false,
            replyingTo: '',
            layout: 'new',
            selected: false,
            discoveredAt: Date.now()
          });
          added++;
        }
      } else if (P.layout === 'new' && type === 'media') {
        // The Media tab is a grid of tiles (<a href="/user/status/ID/photo/1"><img>, or /video/1
        // with a video thumbnail). The Photos grid can include videos, so each tile's kind is read
        // from the tile itself. Timeline-style posts with media are read too, in case X renders them.
        const scopeKind = replyScope === 'video' ? 'video' : 'photo';
        const kindOf = (href, img, video) => (video || /\/video\/\d/.test(href) || /video_thumb/.test(img?.getAttribute('src') || '') ? 'video'
          : /\/photo\/\d/.test(href) || /pbs\.twimg\.com\/media\//.test(img?.getAttribute('src') || '') ? 'photo' : scopeKind);
        const tiles = new Map();
        for (const a of scopeRoot.querySelectorAll('a[href*="/status/"]')) {
          if (a.closest('article')) continue;
          const m = (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
          const img = a.querySelector('img[src]');
          const video = a.querySelector('video');
          if (!m || (!img && !video)) continue;
          if (!tiles.has(m[2])) tiles.set(m[2], { author: m[1].toLowerCase(), img, video, kind: kindOf(a.getAttribute('href') || '', img, video), text: (img?.getAttribute('alt') || '').trim() });
        }
        for (const article of nlTopArticles(scopeRoot)) {
          const id = nlTweetId(article);
          if (!id || tiles.has(id)) continue;
          const video = nlOwn(article, 'video')[0];
          const img = nlOwn(article, 'img[src*="pbs.twimg.com/media/"], img[src*="video_thumb"]')[0];
          if (!video && !img) continue;
          tiles.set(id, { author: nlAuthor(article), img, video, kind: kindOf('', img, video), text: nlText(article) });
        }
        for (const [id, tile] of tiles) {
          if (P.seen.has(id)) continue;
          if (me && tile.author !== me) continue;
          const thumbUrl = tile.video?.getAttribute('poster') || tile.img?.getAttribute('src') || '';
          const text = /^(image|photo|video|görsel|resim|fotoğraf|imagen|bild)$/i.test(tile.text) ? '' : tile.text;
          P.seen.add(id);
          P.items.push({
            id,
            type: tile.kind,
            classification: tile.kind,
            mediaKind: tile.kind,
            thumbUrl,
            text,
            date: nlDate(id),
            author: tile.author || me || '',
            replyingTo: '',
            url: `/${tile.author || me || ''}/status/${id}`,
            likes: 0,
            hasMedia: true,
            hasLinks: false,
            layout: 'new',
            selected: false,
            discoveredAt: Date.now()
          });
          added++;
        }
      } else if (P.layout === 'new') {
        // The new layout has no reply/repost markers in its HTML: the Posts tab also lists
        // replies, and the Replies tab shows the posts being replied to. Each post is
        // classified from X's own data instead (installPostTagger). Likes and Bookmarks use
        // the pressed state of the post's own like/bookmark button.
        nlRequestTags();
        const needsKind = type === 'tweets' || type === 'replies' || type === 'reposts';
        const articles = nlTopArticles(scopeRoot);
        let unreadable = 0;
        for (const article of articles) {
          const id = nlTweetId(article);
          if (!id || P.seen.has(id)) continue;
          const kind = nlKind(article, id);
          const author = nlAuthor(article);
          if (needsKind && !kind && !P.nlTagsMissing) {
            if (type === 'reposts' || (author && author === me)) unreadable++;
            continue;
          }
          if (type === 'likes' || type === 'bookmarks') {
            const action = type === 'likes' ? 'like' : 'bookmark';
            if (!nlOwn(article, `[data-engagement-action="${action}"] button[aria-pressed="true"]`).length) continue;
          } else if (type === 'reposts') {
            // Only your reposts are listed on your Reposts page. The ID is the original post's,
            // which is what undoing a repost needs.
            if (kind !== 'repost') continue;
          } else {
            if (kind === 'repost') continue;
            if (me && author !== me) continue;
            if (type === 'tweets' && (kind ? kind === 'reply' : nlIsReply(article))) continue;
            if (type === 'replies' && replyScope === 'fast' && kind && kind !== 'reply') continue;
          }
          P.seen.add(id);
          P.items.push(nlItem(article, id, author, kind));
          added++;
        }
        if (!needsKind || P.nlTagsMissing || !unreadable) {
          P.nlUntaggedTicks = 0;
        } else {
          // Posts are on screen but X's data can't be read (X changed something). Tweets and
          // Replies fall back to listing every own post with a warning; Reposts can't be told apart.
          waitingTags = true;
          P.nlUntaggedTicks++;
          if (P.nlUntaggedTicks >= 10) {
            if (type === 'reposts') {
              finish("Couldn't read reposts in X's new layout. Please report it from Settings → Report a problem.", false);
              return;
            }
            P.nlTagsMissing = true;
          }
        }
      } else if (type === 'unfollow') {
        for (const cell of scopeRoot.querySelectorAll('[data-testid="UserCell"]')) {
          // Only include accounts actually being followed (excludes "Who to follow" suggestions)
          if (!cell.querySelector('button[data-testid$="-unfollow"]')) continue;
          const username = userHandle(cell);
          const id = username?.toLowerCase();
          if (!id || P.seen.has(id)) continue;
          const profileLinks = Array.from(cell.querySelectorAll('a[role="link"][href^="/"]'))
            .filter(a => (a.getAttribute('href') || '').replace(/^\//, '').split('/')[0].toLowerCase() === id);
          const displayName = profileLinks
            .map(a => (a.textContent || '').trim())
            .find(t => t && !t.startsWith('@')) || username;

          // Exclude elements referenced via aria-describedby (localized "Click to Unfollow ...")
          const describedIds = new Set();
          for (const el of cell.querySelectorAll('[aria-describedby]')) {
            (el.getAttribute('aria-describedby') || '').split(/\s+/).forEach(x => { if (x) describedIds.add(x); });
          }
          const bio = Array.from(cell.querySelectorAll('div[dir="auto"]'))
            .filter(el => {
              if (el.id && describedIds.has(el.id)) return false;
              if (el.closest('a[role="link"], [data-testid="userFollowIndicator"], button[data-testid$="-unfollow"], button[data-testid$="-follow"]')) return false;
              return true;
            })
            .map(el => (el.textContent || '').trim())
            .filter(Boolean)
            .at(-1) || '';
          const avatar = cell.querySelector('[data-testid^="UserAvatar-Container"] img[src], img[src*="profile_images"]');
          const avatarUrl = avatar?.currentSrc || avatar?.src || '';
          const followsYou = !!cell.querySelector('[data-testid="userFollowIndicator"]');
          const noAvatar = !avatarUrl || /default_profile/i.test(avatarUrl);

          P.seen.add(id);
          P.items.push({
            id,
            type: 'account',
            classification: 'unfollow',
            text: `${displayName} @${username}`,
            displayName,
            username,
            bio,
            avatarUrl,
            followsYou,
            noAvatar,
            date: '',
            author: username,
            url: `/${username}`,
            likes: 0,
            hasMedia: false,
            hasLinks: false,
            replyingTo: '',
            selected: false,
            discoveredAt: Date.now()
          });
          added++;
        }
      } else if (type === 'media' && replyScope === 'photo') {
        for (const a of scopeRoot.querySelectorAll('li a[href*="/status/"], a[href*="/photo/"]')) {
          const href = a.getAttribute('href') || '';
          const id = href.match(/\/status\/(\d+)/)?.[1] || null;
          const author = href.match(/^(?:https:\/\/(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\//)?.[1]?.toLowerCase();
          if (!author || author !== me) continue;
          if (!id || P.seen.has(id)) continue;
          const img = a.querySelector('img[src]');
          const thumbUrl = img?.currentSrc || img?.src || '';
          const altRaw = (img?.alt || '').trim();
          const altText = altRaw && !/^(image|photo|görsel|resim|fotoğraf|imagen|bild)$/i.test(altRaw) ? altRaw : '';
          const hrefAuthor = href.replace(/^\//, '').split('/')[0] || me || '';
          P.seen.add(id);
          P.items.push({
            id,
            type: 'photo',
            classification: 'photo',
            mediaKind: 'photo',
            thumbUrl,
            text: altText,
            date: '',
            author: hrefAuthor,
            replyingTo: '',
            url: `/${hrefAuthor}/status/${id}`,
            likes: 0,
            hasMedia: true,
            hasLinks: false,
            selected: false,
            discoveredAt: Date.now()
          });
          added++;
        }
      } else {
        for (const article of scopeRoot.querySelectorAll('article[data-testid="tweet"]')) {
          const id = tweetId(article);
          if (!id || P.seen.has(id)) continue;
          const repost = !!article.querySelector('[data-testid="unretweet"]');
          const liked = !!article.querySelector('[data-testid="unlike"]');
          const bookmarked = !!article.querySelector('[data-testid="removeBookmark"]');
          const reply = (type === 'reposts' || type === 'likes' || type === 'bookmarks' || type === 'media') ? false : isReply(article);

          if (type === 'likes') {
            if (!liked) continue;
          } else if (type === 'bookmarks') {
            if (!bookmarked) continue;
          } else if (type === 'reposts') {
            if (!repost) continue;
          } else if (type === 'media') {
            if (!isMine(article) || repost) continue;
          } else {
            if (!isMine(article)) continue;
            if (type === 'replies' && repost) continue;
            if (type === 'tweets' && reply) continue;
            if (type === 'replies' && replyScope === 'fast' && !reply) continue;
          }

          const link = article.querySelector(`a[href*="/status/${id}"]`) || article.querySelector('a[href*="/status/"]');
          const tweetText = article.querySelector('[data-testid="tweetText"]')?.textContent || '';
          const avatarEl = article.querySelector('[data-testid="Tweet-User-Avatar"] img[src], img[src*="profile_images"]');
          const rawAvatar = avatarEl?.getAttribute('src') || avatarEl?.currentSrc || '';
          const avatarUrl = rawAvatar && !rawAvatar.includes('default_profile') ? rawAvatar : '';
          const videoPoster = type === 'media'
            ? (article.querySelector('video')?.getAttribute('poster') || article.querySelector('[data-testid="videoPlayer"] img[src], [data-testid="tweetPhoto"] img[src]')?.currentSrc || '')
            : '';
          P.seen.add(id);
          P.items.push({
            id,
            type: type === 'likes' ? 'like' : type === 'bookmarks' ? 'bookmark' : type === 'reposts' ? 'repost' : type === 'media' ? 'video' : reply ? 'reply' : type === 'replies' ? 'post' : 'tweet',
            classification: type === 'replies' ? (reply ? 'definite' : 'standalone') : type === 'media' ? 'video' : type,
            ...(type === 'media' ? { mediaKind: 'video', thumbUrl: videoPoster } : {}),
            text: tweetText,
            date: article.querySelector('time')?.getAttribute('datetime') || '',
            author: authorHandle(article) || me || '',
            avatarUrl,
            replyingTo: reply ? extractReplyingTo(article) : '',
            url: link?.getAttribute('href') || '',
            likes: extractLikeCount(article),
            hasMedia: type === 'media' || !!article.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], video'),
            hasLinks: hasExternalLink(article, tweetText),
            selected: false,
            discoveredAt: Date.now()
          });
          added++;
        }
      }

      if (added > 0) P.lastAddedAt = Date.now();
      const loadingSpinner = !!scopeRoot.querySelector('[role="progressbar"]');
      const hasEmptyState = !!scopeRoot.querySelector('[data-testid="emptyState"]') ||
        (P.layout === 'new' && !!scopeRoot.querySelector('section > h2 + div > h2 + p'));
      const elapsed = Date.now() - P.startedAt;
      // Following has an exact account count. A slow or backgrounded timeline must not
      // report a successful empty scan while that account is known to follow people.
      const expectingPeople = type === 'unfollow' && P.estimatedTotal > 0 && P.items.length === 0;
      const waitingTimeline = P.layout === 'new' && P.items.length === 0 && !hasEmptyState &&
        !scopeRoot.querySelector('article, section ul li, section ol li, [role="list"] [role="listitem"]');
      if ((expectingPeople || waitingTimeline) && !document.hidden && elapsed >= 60000) {
        finish('X did not load the list. Scan again when the page is ready.');
        return;
      }
      const waitingInitialLoad = P.items.length === 0 && (expectingPeople || waitingTimeline || (!hasEmptyState && (elapsed < 15000 || document.hidden)));
      const waitingSpinner = loadingSpinner && (Date.now() - P.lastAddedAt) < 25000;

      if (!added && atBottom() && !waitingInitialLoad && !waitingSpinner && !waitingTags) P.emptyCycles++;
      else P.emptyCycles = 0;
      if (P.emptyCycles >= 6) {
        if (type === 'unfollow' && P.estimatedTotal && P.items.length < P.estimatedTotal) {
          finish('X did not display the entire following list. Scan again to check for missing accounts.');
        } else {
          finish('Scan complete', true);
        }
        return;
      }
      if (!waitingInitialLoad && !waitingTags) window.scrollBy(0, Math.max(120, window.innerHeight * 0.78));
    } catch (_) {
      finish('Scan paused by an unexpected page error. Try scanning again.');
    } finally {
      P.busy = false;
    }
  };

  const startLoop = (scrollTop = false) => {
    if (P.interval) clearInterval(P.interval);
    P.running = true;
    P.paused = false;
    P.done = false;
    P.issue = null;
    P.emptyCycles = 0;
    applyPerfStyle();
    if (scrollTop) window.scrollTo({ top: 0, behavior: 'auto' });
    P.interval = setInterval(scanTick, 1400);
  };

  window.__xbcPreviewStop = () => finish('Scan stopped by user', false);
  window.__xbcPreviewResume = () => {
    if (P.interval) P.paused = false;
    else if (!P.done) startLoop(false);
  };

  startLoop(true);
  return { ok: true };
}

function readPreviewState(sinceIndex = 0) {
  const P = window.__xbcPreview;
  if (!P) return null;
  return {
    type: P.type,
    replyScope: P.replyScope,
    account: P.account,
    estimatedTotal: P.estimatedTotal,
    running: !!P.interval,
    paused: !!P.paused,
    done: !!P.done,
    issue: P.issue,
    startedAt: P.startedAt,
    tabHidden: document.hidden || document.visibilityState === 'hidden',
    rateLimitSec: P.rateLimitUntil > Date.now() ? Math.ceil((P.rateLimitUntil - Date.now()) / 1000) : 0,
    count: P.items.length,
    layout: P.layout || 'classic',
    nlTagsMissing: !!P.nlTagsMissing,
    newItems: P.items.slice(sinceIndex)
  };
}

function controlPreviewScanner(command, expectedType = null) {
  const P = window.__xbcPreview;
  if (!P) return null;
  if (expectedType && P.type !== expectedType) return null; // the tab holds another type's scan
  if (command === 'pause') P.paused = true;
  if (command === 'resume') window.__xbcPreviewResume?.();
  if (command === 'stop') window.__xbcPreviewStop?.();
  if (command === 'reset') {
    if (P.interval) clearInterval(P.interval);
    P.style?.remove();
    document.getElementById('__xbcPreviewPerformance')?.remove();
    delete window.__xbcPreview;
    delete window.__xbcPreviewStop;
    delete window.__xbcPreviewResume;
    return null;
  }
  return { paused: P.paused, running: !!P.interval, done: !!P.done, count: P.items.length };
}

// === Injected Unified Cleanup Worker (Safe/Fast speed, Whitelist skip, Failed items tracking) ===

function readCleanupState(succeededSince = 0, includeTargets = false) {
  const X = window.__xCleaner;
  if (!X) return null;
  const now = Date.now();
  const pausedMs = (X.pausedTotalMs || 0) + (X.paused && X.pauseStartedAt ? (now - X.pauseStartedAt) : 0);
  const activeMs = Math.max(0, (X.completedAt || now) - (X.startedAt || now) - pausedMs);
  return {
    jobId: X.jobId,
    action: X.action,
    mode: X.mode || 'selected',
    type: X.type || 'tweets',
    account: X.account || null,
    ...(includeTargets ? { targetItems: X.targetItems || [] } : {}),
    running: !!X.interval,
    paused: !!X.paused,
    issue: X.issue,
    tabHidden: document.hidden || document.visibilityState === 'hidden',
    rateLimitSec: X.rateLimitUntil > now ? Math.ceil((X.rateLimitUntil - now) / 1000) : 0,
    successCount: X.successCount || 0,
    failedItems: X.failedItems || [],
    totalTarget: X.totalTarget || 0,
    activeMs,
    historyPersisted: !!X.historyPersisted,
    historySaveError: X.historySaveError || null,
    via: X.via || 'dom',
    apiBearerSource: X.apiBearerSource || null,
    lastApiError: X.lastApiError || null,
    // IDs done so far, from succeededSince on, so the panel still knows them if the tab closes.
    succeededCount: X.succeededIds ? X.succeededIds.size : 0,
    newSucceeded: X.succeededOrder ? X.succeededOrder.slice(succeededSince)
      : X.succeededIds && X.succeededIds.size > succeededSince ? Array.from(X.succeededIds).slice(succeededSince) : []
  };
}

function controlCleanupWorker(command) {
  if (command === 'pause') window.__xCleanerPause?.();
  if (command === 'resume') window.__xCleanerResume?.();
  if (command === 'stop') window.__xCleanerStop?.();
  return true;
}

function runCleanupWorker(mode, type, selectedItems, account, performanceMode, replyScope = 'fast', speed = 'safe', whitelistArr = []) {
  const previousJob = window.__xCleaner;
  if (previousJob?.interval || previousJob?.busy || (previousJob?.historySaved && !previousJob.historyPersisted && !previousJob.historySaveError)) {
    return { ok: false, error: 'Another cleanup is already running or saving its results.' };
  }
  // X's new (x-web) layout: the post menu and confirm dialog differ and aren't mapped yet.
  // Refuse up front instead of running a job that silently deletes nothing.
  const newXLayout = !document.querySelector('[data-testid="primaryColumn"], article[data-testid="tweet"]')
    && (Array.from(document.scripts).some(s => /\/x-web\/x-web\/entry-client/.test(s.src || '')) || !!document.querySelector('main article'));
  // Selected-item jobs run through X's own web API (layout-independent), so they work there.
  const API_TYPES = new Set(['tweets', 'replies', 'media', 'likes', 'bookmarks', 'reposts', 'unfollow']);
  if (newXLayout && !(mode === 'selected' && API_TYPES.has(type))) {
    return { ok: false, error: "X is showing this tab in its new layout. There, scan first and clean up the items you select. Removing everything without a scan isn't supported in this layout yet. Nothing was changed." };
  }
  if (window.__xbcPreview?.interval) clearInterval(window.__xbcPreview.interval);
  window.__xbcPreview?.style?.remove();
  delete window.__xbcPreview;
  delete window.__xbcPreviewStop;
  delete window.__xbcPreviewResume;

  const isSelected = mode === 'selected';
  const fast = speed === 'fast';
  const protectedSet = new Set((whitelistArr || []).map(h => String(h).toLowerCase()));
  const action =
    type === 'replies' ? 'deleteReplies'
      : type === 'media' ? 'deleteMedia'
        : type === 'likes' ? 'unlike'
          : type === 'bookmarks' ? 'unbookmark'
            : type === 'reposts' ? 'unrepost'
              : type === 'unfollow' ? 'bulkUnfollow'
                : 'delete';

  const filteredSelected = (selectedItems || []).filter(item => {
    if (type === 'unfollow' && protectedSet.has((item.username || item.id || '').toLowerCase())) return false;
    return true;
  });
  const selected = new Map(filteredSelected.map(item => [item.id, item]));
  const totalTarget = isSelected ? selected.size : 0;

  const X = window.__xCleaner = {
    action,
    mode,
    type,
    account,
    targetItems: isSelected ? filteredSelected : [],
    totalTarget,
    backup: { tweets: [], replies: [], media: [], unliked: [], unbookmarked: [], unreposted: [], follows: [], unfollows: [] },
    processed: new Set(),
    succeededIds: new Set(),
    succeededOrder: [],
    failedItems: [],
    interval: null,
    keepAlive: null,
    busy: false,
    paused: false,
    pausedTotalMs: 0,
    pauseStartedAt: null,
    rateLimitUntil: 0,
    issue: null,
    emptyCycles: 0,
    successCount: 0,
    startedAt: Date.now(),
    historySaved: false,
    historyPersisted: false,
    jobId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    overlayHost: null,
    overlayTimer: null,
    performanceStyle: null
  };

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ownHandle = () => {
    const fromLink = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href')?.replace(/^\//, '').split('/')[0].toLowerCase();
    if (fromLink && /^[a-z0-9_]{1,15}$/.test(fromLink)) return fromLink;
    const avatarEl = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"] [data-testid^="UserAvatar-Container-"], [data-testid="DashButton_ProfileIcon_Link"] [data-testid^="UserAvatar-Container-"]');
    const fromAvatar = (avatarEl?.getAttribute('data-testid') || '').replace(/^UserAvatar-Container-/, '').toLowerCase();
    if (fromAvatar && /^[a-z0-9_]{1,15}$/.test(fromAvatar)) return fromAvatar;
    // New layout: the account menu avatar, else the single profile link in the nav.
    // Never <aside> ("Who to follow") or post avatars. Language independent.
    for (const img of document.querySelectorAll('button[aria-haspopup="menu"] img[alt^="@"]')) {
      if (img.closest('main, aside, article, [role="dialog"]')) continue;
      const h = (img.getAttribute('alt') || '').slice(1).toLowerCase();
      if (/^[a-z0-9_]{1,15}$/.test(h)) return h;
    }
    const navHandles = new Set();
    for (const a of document.querySelectorAll('nav a[href^="/"]')) {
      if (a.closest('main, aside')) continue;
      const m = (a.getAttribute('href') || '').toLowerCase().match(/^\/([a-z0-9_]{1,15})\/?$/);
      if (m && !/^(home|explore|notifications|messages|i|search|compose|settings|login|signup|jobs|tos|privacy)$/.test(m[1])) navHandles.add(m[1]);
    }
    if (navHandles.size === 1) return [...navHandles][0];
    return (account?.username || '').toLowerCase() || null;
  };
  const me = ownHandle();
  const tweetId = article => article.querySelector('a[href*="/status/"]')?.getAttribute('href')?.match(/\/status\/(\d+)/)?.[1] || null;
  const authorHandle = article => {
    const fromUserName = article.querySelector('[data-testid="User-Name"] a[href^="/"]')?.getAttribute('href')?.replace(/^\//, '').split('/')[0];
    if (fromUserName && /^[A-Za-z0-9_]{1,15}$/.test(fromUserName)) return fromUserName.toLowerCase();
    const fromStatus = article.querySelector('a[href*="/status/"]')?.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})\/status\//)?.[1];
    return fromStatus ? fromStatus.toLowerCase() : null;
  };
  const userHandle = cell => {
    for (const link of cell.querySelectorAll('a[role="link"][href^="/"]')) {
      const handle = link.getAttribute('href')?.replace(/^\//, '').split('/')[0];
      if (/^[A-Za-z0-9_]{1,15}$/.test(handle || '')) return handle.toLowerCase();
    }
    return null;
  };
  const tweetSnap = article => {
    const a = article.querySelector('a[href*="/status/"]');
    return {
      id: tweetId(article),
      date: article.querySelector('time')?.getAttribute('datetime') || '',
      text: article.querySelector('[data-testid="tweetText"]')?.textContent || '',
      author: authorHandle(article) || '',
      url: a?.getAttribute('href') || ''
    };
  };
  const userSnap = cell => {
    const links = Array.from(cell.querySelectorAll('a[role="link"][href^="/"]'));
    const username = links.map(a => a.getAttribute('href')?.replace(/^\//, '').split('/')[0]).find(h => /^[A-Za-z0-9_]{1,15}$/.test(h || '')) || '';
    const displayName = links
      .filter(a => (a.getAttribute('href') || '').replace(/^\//, '').split('/')[0].toLowerCase() === username.toLowerCase())
      .map(a => (a.textContent || '').trim())
      .find(t => t && !t.startsWith('@')) || username;
    return { username, displayName, profileUrl: `/${username}` };
  };
  const hasConnector = cell => {
    const divs = cell?.querySelectorAll('div') || [];
    for (let i = 0; i < Math.min(divs.length, 160); i++) {
      const el = divs[i];
      if (el.offsetWidth >= 1 && el.offsetWidth <= 3 && el.offsetHeight >= 18) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return true;
      }
    }
    return false;
  };
  const hasReplyBanner = article => {
    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    const tweetTextEl = article.querySelector('[data-testid="tweetText"]');
    const socialEl = article.querySelector('[data-testid="socialContext"]');
    for (const a of article.querySelectorAll('a[role="link"][href^="/"]')) {
      if (userNameEl?.contains(a) || tweetTextEl?.contains(a) || socialEl?.contains(a)) continue;
      if (a.closest('[data-testid="Tweet-User-Avatar"]')) continue;
      const quoteCard = a.closest('[tabindex="0"][role="link"]');
      if (quoteCard && quoteCard !== article && article.contains(quoteCard)) continue;
      const txt = (a.textContent || '').trim();
      if (!/^@[A-Za-z0-9_]{1,15}$/.test(txt)) continue;
      if (userNameEl && !(userNameEl.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (tweetTextEl && !(a.compareDocumentPosition(tweetTextEl) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      return true;
    }
    return false;
  };
  const isReply = article => {
    if (hasReplyBanner(article)) return true;
    const cell = article.closest('[data-testid="cellInnerDiv"]');
    let prev = cell?.previousElementSibling;
    for (let i = 0; prev && i < 4; i++, prev = prev.previousElementSibling) {
      if (prev.querySelector?.('article[data-testid="tweet"]')) return hasConnector(prev);
    }
    return /Replying to/i.test((article.textContent || '').slice(0, 300));
  };
  const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240;
  const clickConfirm = async testId => {
    for (let i = 0; i < 10; i++) {
      const button = document.querySelector(`[data-testid="${testId}"]`);
      if (button && button.offsetParent !== null) { button.click(); return true; }
      await sleep(fast ? 130 : 200);
    }
    return false;
  };
  const isDeleteMenuItem = item => {
    if (!item || item.offsetParent === null) return false;
    // 1. Language-independent: X's trash-can SVG icon path
    const pathD = item.querySelector('svg path')?.getAttribute('d') || '';
    if (/^M16\s+6V4\.5C16\s+3\.12/i.test(pathD)) return true;
    // 2. Language-independent: destructive red color (#F4212E) on own post menu item
    const testId = item.getAttribute('data-testid') || '';
    if (!testId) {
      const svg = item.querySelector('svg');
      const span = item.querySelector('span');
      const isRed = (el) => el && getComputedStyle(el).color === 'rgb(244, 33, 46)';
      if (isRed(svg) || isRed(span)) return true;
    }
    // 3. Multi-language text fallback
    const label = (item.textContent || '').trim();
    return /^(delete( post| tweet| reply)?|sil|削除|eliminar|supprimer|löschen|elimina|excluir|удалить|삭제|删除|حذف)$/i.test(label);
  };
  const clickDeleteMenu = async () => {
    for (let i = 0; i < 9; i++) {
      const items = document.querySelectorAll('[role="menuitem"]');
      const button = Array.from(items).find(isDeleteMenuItem);
      if (button) { button.click(); return true; }
      await sleep(fast ? 110 : 160);
    }
    return false;
  };
  const detectIssue = () => {
    const toast = document.querySelector('[data-testid="toast"]') || document.querySelector('[role="alert"]');
    const text = (toast?.textContent || '').trim();
    if (/rate.?limit|too many requests|please wait a few moments|429|hız sınır|çok fazla istek|birkaç dakika bekle|制限|しばらく待|límite|demasiadas solicitudes|limite de débit|trop de requêtes|zu viele anfragen/i.test(text)) {
      return 'Rate limited by X — wait a few moments before starting another job';
    }
    if (/try again|something went wrong|unable|locked|restrict|exceeded|bir hata oluştu|tekrar dene|kısıtlan|kilitlen|エラー|もう一度|algo salió mal|inténtalo de nuevo|une erreur|réessayer|etwas ist schief|erneut versuchen/i.test(text)) {
      return text.slice(0, 200);
    }
    return null;
  };
  const stopIfIssue = async (waitMs = 0) => {
    const deadline = Date.now() + waitMs;
    do {
      const issue = detectIssue();
      if (issue) { await stop(issue); return true; }
      if (Date.now() >= deadline) break;
      await sleep(100);
    } while (X.interval);
    return false;
  };

  // === X web API path (layout-independent) ===
  // X's web app (classic and new x-web) performs these actions with GraphQL mutations
  // authenticated by the signed-in session cookie + ct0 CSRF token and the public
  // web-client bearer token shipped in X's own JS bundle. Using them directly means
  // selected-item jobs don't depend on X's markup. Query IDs are read from X's bundle
  // at runtime; these are fallbacks captured from the web client (Dec 2026).
  const API_FALLBACK_QUERY_IDS = {
    DeleteTweet: 'nxpZCY2K-I6QoFHAHeojFQ',
    DeleteRetweet: 'ZyZigVsNiFO6v1dEks1eWg',
    UnfavoriteTweet: 'ZYKSe-w7KEslx3JhSIk5LA',
    DeleteBookmark: 'Wlmlj2-xzyS1GN3a6cj-mQ'
  };
  // X's public web-client bearer token: the same constant ships in every visitor's copy of
  // both the classic and new x-web bundles (it identifies the web app, not the user). Used
  // only if it can't be read from the page's own scripts.
  const API_FALLBACK_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs=1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const API_OPS = {
    tweets: { op: 'DeleteTweet', vars: id => ({ tweet_id: id, dark_request: false }) },
    replies: { op: 'DeleteTweet', vars: id => ({ tweet_id: id, dark_request: false }) },
    media: { op: 'DeleteTweet', vars: id => ({ tweet_id: id, dark_request: false }) },
    reposts: { op: 'DeleteRetweet', vars: id => ({ source_tweet_id: id, dark_request: false }) },
    likes: { op: 'UnfavoriteTweet', vars: id => ({ tweet_id: id }) },
    bookmarks: { op: 'DeleteBookmark', vars: id => ({ tweet_id: id }) },
    // Unfollow is a REST call. user_id comes from X's own data when it was readable.
    unfollow: {
      rest: '/i/api/1.1/friendships/destroy.json',
      body: (id, item) => (item?.userId ? `user_id=${encodeURIComponent(item.userId)}` : `screen_name=${encodeURIComponent(item?.username || id)}`)
    }
  };
  const xApi = { bearer: null, queryIds: {}, ready: null };
  const discoverApi = () => {
    if (xApi.ready) return xApi.ready;
    xApi.ready = (async () => {
      const wanted = Object.keys(API_FALLBACK_QUERY_IDS);
      // Start with <script> tags (classic main.js holds everything), then every JS file the
      // page actually loaded. The new x-web app lazy-loads chunks whose import chain differs
      // between the logged-out and signed-in builds, so following imports alone can miss them.
      const isXScript = src => /^https:\/\/(abs\.twimg\.com|x\.com|twitter\.com)\/[^?#]+\.js(?:[?#]|$)/.test(src || '');
      const loaded = [
        ...Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="preload"][as="script"]')).map(l => l.href),
        ...(performance.getEntriesByType?.('resource') || []).map(e => e.name)
      ];
      const queued = new Set([...Array.from(document.scripts).map(sc => sc.src || ''), ...loaded].filter(isXScript));
      const queue = [...queued];
      let fetched = 0;
      let cursor = 0;
      const deadline = Date.now() + 8000;
      while (cursor < queue.length && fetched < 150 && Date.now() < deadline) {
        // The new x-web bundle doesn't embed query IDs in this form, so there the built-in
        // IDs are used and the search can stop as soon as the token is found.
        if (xApi.bearer && (newXLayout || wanted.every(op => xApi.queryIds[op]))) break;
        const url = queue[cursor++];
        let text = '';
        fetched++;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
          if (!res.ok) continue;
          text = await res.text();
        } catch (_) { continue; }
        if (!xApi.bearer) {
          const m = text.match(/AAAAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]{30,}/);
          if (m) {
            try { xApi.bearer = decodeURIComponent(m[0]); } catch (_) {}
          }
        }
        for (const op of wanted) {
          if (xApi.queryIds[op]) continue;
          const m = text.match(new RegExp(`queryId:"([\\w-]+)",operationName:"${op}"`));
          if (m) xApi.queryIds[op] = m[1];
        }
        // The new x-web app splits its code into lazily imported chunks.
        if (/\/x-web\//.test(url)) {
          const dir = url.slice(0, url.lastIndexOf('/') + 1);
          for (const c of text.match(/(?:\.\/|assets\/)[\w-]+\.js/g) || []) {
            try {
              const candidate = new URL(c, dir).href;
              if (isXScript(candidate) && !queued.has(candidate)) {
                queued.add(candidate);
                queue.push(candidate);
              }
            } catch (_) {}
          }
        }
      }
      for (const op of wanted) if (!xApi.queryIds[op]) xApi.queryIds[op] = API_FALLBACK_QUERY_IDS[op];
      X.apiBearerSource = xApi.bearer ? 'page' : 'fallback';
      if (!xApi.bearer) xApi.bearer = API_FALLBACK_BEARER;
      return !!xApi.bearer;
    })();
    return xApi.ready;
  };
  const csrfToken = () => document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/)?.[1] || '';
  // Returns { ok } | { ok, gone } | { rateLimited, resetAt } | { systemic, error } | { error }
  const apiAction = async (id, item = null) => {
    const spec = API_OPS[type];
    const headers = {
      authorization: `Bearer ${xApi.bearer}`,
      'x-csrf-token': csrfToken(),
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': document.documentElement.lang || 'en'
    };
    let res;
    try {
      if (spec.rest) {
        res = await fetch(spec.rest, {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          credentials: 'include',
          headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
          body: spec.body(id, item)
        });
      } else {
        const queryId = xApi.queryIds[spec.op];
        res = await fetch(`/i/api/graphql/${queryId}/${spec.op}`, {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          credentials: 'include',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ variables: spec.vars(id), queryId })
        });
      }
    } catch (err) {
      return { error: err?.message || 'Network error' };
    }
    let json = null;
    try { json = await res.json(); } catch (_) {}
    const errors = Array.isArray(json?.errors) ? json.errors : [];
    const codes = errors.map(e => e?.code);
    if (res.status === 429 || codes.includes(88)) {
      const reset = Number(res.headers.get('x-rate-limit-reset')) * 1000;
      return { rateLimited: true, resetAt: reset > Date.now() ? reset : Date.now() + 15 * 60 * 1000 };
    }
    if (res.ok && !errors.length) {
      if (json && typeof json === 'object' && (spec.rest ? typeof json.screen_name === 'string' : json.data && typeof json.data === 'object')) return { ok: true };
      return { error: 'Unexpected response from X' };
    }
    // 144 / 34 / 50: the post or account no longer exists, which is the outcome the user asked for.
    if (codes.includes(144) || codes.includes(34) || codes.includes(50)) return { ok: true, gone: true };
    const message = errors[0]?.message || `HTTP ${res.status}`;
    // Auth/CSRF failures or an unknown query ID affect every item, not just this one.
    if ([401, 403, 404].includes(res.status) || codes.includes(32) || codes.includes(353) || /query|validation/i.test(message)) {
      return { systemic: true, error: message };
    }
    return { error: message };
  };
  const recordSuccess = (id, snap) => {
    const actionAt = new Date().toISOString();
    const base = {
      id, date: snap?.date || '', text: snap?.text || '', author: snap?.author || me || '',
      url: snap?.url || `/${me || ''}/status/${id}`
    };
    if (type === 'unfollow') {
      X.backup.unfollows.push({
        username: snap?.username || id,
        displayName: snap?.displayName || snap?.text || id,
        profileUrl: `https://x.com/${snap?.username || id}`,
        action: 'unfollowed',
        actionAt
      });
    } else if (type === 'likes') X.backup.unliked.push({ ...base, action: 'unliked', actionAt });
    else if (type === 'bookmarks') X.backup.unbookmarked.push({ ...base, action: 'unbookmarked', actionAt });
    else if (type === 'reposts') X.backup.unreposted.push({ ...base, action: 'unreposted', actionAt });
    else if (type === 'media') {
      const mediaKind = snap?.mediaKind || (replyScope === 'photo' ? 'photo' : 'video');
      X.backup.media.push({ ...base, mediaKind, action: mediaKind === 'photo' ? 'deleted_photo' : 'deleted_video', actionAt });
    } else {
      const standalone = type === 'replies' && snap?.classification === 'standalone';
      const row = { ...base, classification: snap?.classification || '', action: type === 'replies' && !standalone ? 'deleted_reply' : 'deleted', actionAt };
      if (type === 'replies' && !standalone) X.backup.replies.push(row);
      else X.backup.tweets.push(row);
    }
    X.succeededIds.add(id);
    X.succeededOrder.push(id);
    X.successCount++;
    updateOverlay();
  };
  // Selected jobs work straight from the list of IDs: no scrolling or clicking needed.
  let apiQueueActive = isSelected && API_TYPES.has(type);
  const apiQueue = selected.values();
  let apiQueueDone = false;
  X.via = apiQueueActive ? 'api' : 'dom';
  const fallBackToDom = async reason => {
    if (newXLayout) {
      await stop(`X's web API is unavailable (${reason}). Nothing more was changed.`);
      return;
    }
    apiQueueActive = false;
    X.via = 'dom';
    X.apiFallbackReason = reason;
  };
  const apiTick = async () => {
    if (!(await discoverApi())) { await fallBackToDom('could not read X session settings'); return; }
    let handled = 0;
    const perCycle = fast ? 4 : 2;
    while (X.interval && !X.paused && apiQueueActive && !X.stopRequested) {
      if (account?.username && ownHandle() !== account.username.toLowerCase()) {
        await stop('The active X account changed. Cleanup stopped.');
        return;
      }
      const next = apiQueue.next();
      if (next.done) { apiQueueDone = true; break; }
      const item = next.value;
      if (X.processed.has(item.id)) continue;
      X.processed.add(item.id);
      const result = await apiAction(item.id, item);
      if (result.rateLimited) {
        X.processed.delete(item.id);
        X.rateLimitUntil = result.resetAt;
        await stop('Rate limited by X — wait a few moments before starting another job');
        return;
      }
      if (result.systemic) {
        X.processed.delete(item.id);
        X.lastApiError = result.error;
        await fallBackToDom(result.error);
        return;
      }
      if (result.ok) recordSuccess(item.id, item);
      else X.lastApiError = result.error;
      if (++handled >= perCycle || X.processed.size === selected.size || X.stopRequested) break;
      await sleep(stepDelay(900));
    }
    if (X.interval && !X.stopRequested && (apiQueueDone || X.processed.size === selected.size)) {
      await stop(`Finished — ${X.successCount} ${progressVerb}`);
    }
  };

  const progressVerb = type === 'unfollow' ? 'unfollowed' : type === 'likes' ? 'unliked' : (type === 'reposts' || type === 'bookmarks') ? 'removed' : 'deleted';
  const counts = () => ({
    tweets: X.backup.tweets.length,
    replies: X.backup.replies.length,
    media: X.backup.media.length,
    unliked: X.backup.unliked.length,
    unbookmarked: X.backup.unbookmarked.length,
    unreposted: X.backup.unreposted.length,
    follows: 0,
    unfollows: X.backup.unfollows.length
  });

  // Progress is saved to History while the job runs, so closing or reloading the X tab
  // mid-job still leaves a record (and backup) of everything done so far.
  let saveChain = Promise.resolve();
  let checkpointTimer = null;
  let checkpointCount = 0;
  const writeCheckpoint = async () => {
    if (X.historySaved || X.successCount === checkpointCount) return;
    const completedAt = Date.now(), jobCounts = counts();
    const total = jobCounts.tweets + jobCounts.replies + jobCounts.media + jobCounts.unliked + jobCounts.unbookmarked + jobCounts.unreposted + jobCounts.unfollows;
    const summary = {
      id: X.jobId, action, account,
      startedAt: X.startedAt, completedAt,
      durationMs: completedAt - X.startedAt,
      status: 'interrupted', statusText: "Didn't finish: the X tab was closed or reloaded",
      total, counts: jobCounts,
      ...(isSelected ? { selectedTotal: selected.size, skipped: Math.max(0, selected.size - X.succeededIds.size) } : {})
    };
    try {
      const stored = await chrome.storage.local.get(['jobHistory']);
      if (X.historySaved) return;
      const history = Array.isArray(stored.jobHistory) ? stored.jobHistory : [];
      await chrome.storage.local.set({
        jobHistory: [summary, ...history.filter(job => job?.id !== X.jobId)],
        [`job_${X.jobId}`]: { ...summary, backup: X.backup }
      });
      checkpointCount = total;
    } catch (_) {}
  };
  const scheduleCheckpoint = () => {
    if (checkpointTimer || X.historySaved) return;
    checkpointTimer = setTimeout(() => {
      checkpointTimer = null;
      saveChain = saveChain.then(writeCheckpoint);
    }, 1500);
  };

  const persist = async reason => {
    if (X.historySaved) return;
    X.historySaved = true;
    clearTimeout(checkpointTimer);
    await saveChain;
    if (isSelected) {
      X.failedItems = Array.from(selected.values()).filter(item => !X.succeededIds.has(item.id));
    }
    const completedAt = Date.now(), jobCounts = counts();
    const total = jobCounts.tweets + jobCounts.replies + jobCounts.media + jobCounts.unliked + jobCounts.unbookmarked + jobCounts.unreposted + jobCounts.unfollows;
    const status = /rate.?limit/i.test(reason || '') ? 'rate_limited' : /^Finished/i.test(reason || '') ? 'completed' : /Stopped by user/i.test(reason || '') ? 'stopped' : 'interrupted';
    const summary = {
      id: X.jobId, action, account,
      startedAt: X.startedAt, completedAt,
      durationMs: completedAt - X.startedAt,
      status, statusText: reason || 'Action finished',
      total, counts: jobCounts,
      ...(isSelected ? { selectedTotal: selected.size, skipped: X.failedItems.length } : {})
    };
    try {
      const stored = await chrome.storage.local.get(['jobHistory']);
      const history = Array.isArray(stored.jobHistory) ? stored.jobHistory : [];
      await chrome.storage.local.set({
        jobHistory: [summary, ...history.filter(job => job?.id !== X.jobId)],
        [`job_${X.jobId}`]: { ...summary, backup: X.backup }
      });
      X.historyPersisted = true;
    } catch (error) {
      X.historySaveError = error?.message || 'History save failed';
    }
  };

  const formatEtaText = () => {
    if (X.paused) return 'Paused';
    if (!totalTarget) {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - X.startedAt - X.pausedTotalMs) / 1000));
      return `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}`;
    }
    const remaining = Math.max(0, totalTarget - X.successCount);
    if (!remaining) return '0s left';
    if (X.successCount < 2) return 'Estimating…';
    const activeMs = Math.max(1000, Date.now() - X.startedAt - X.pausedTotalMs);
    const etaSec = Math.max(1, Math.round((activeMs / X.successCount) * remaining / 1000));
    if (etaSec < 60) return `~${etaSec}s left`;
    const m = Math.floor(etaSec / 60), s = etaSec % 60;
    return s ? `~${m}m ${s}s left` : `~${m}m left`;
  };

  const verb = type === 'unfollow' ? 'Unfollowing' : type === 'likes' ? 'Unliking' : (type === 'reposts' || type === 'bookmarks') ? 'Removing' : 'Deleting';
  const object = type === 'unfollow' ? 'accounts' : type;
  const runningLabel = `${verb} ${object}`;

  const updateOverlay = () => {
    if (X.successCount > checkpointCount) scheduleCheckpoint();
    const shadow = X.overlayHost?.shadowRoot;
    if (!shadow) return;
    const card = shadow.querySelector('.c');
    const pct = totalTarget ? Math.min(100, Math.round((X.successCount / totalTarget) * 100)) : 0;
    shadow.getElementById('count').textContent = totalTarget
      ? `${X.successCount} of ${totalTarget} ${progressVerb} (${pct}%)`
      : `${X.successCount} ${progressVerb}`;
    shadow.getElementById('eta').textContent = X.completedAt ? 'Completed' : formatEtaText();
    if (totalTarget) shadow.getElementById('fill').style.width = `${pct}%`;
    const pauseBtn = shadow.getElementById('pause');
    if (pauseBtn && X.interval) pauseBtn.textContent = X.paused ? 'Resume' : 'Pause';
    const kicker = shadow.querySelector('.k');
    if (kicker && X.interval) kicker.textContent = X.paused ? 'Cleanup paused' : runningLabel;
    if (card && X.interval) card.dataset.state = X.paused ? 'paused' : 'running';
  };

  const createOverlay = () => {
    document.getElementById('__xbcJobOverlay')?.remove();
    const host = document.createElement('div');
    host.id = '__xbcJobOverlay';
    host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'open' });
    const bgMatch = (getComputedStyle(document.body || document.documentElement).backgroundColor || '').match(/\d+/g);
    const isDarkPage = bgMatch && bgMatch.length >= 3
      ? ((Number(bgMatch[0]) * 299 + Number(bgMatch[1]) * 587 + Number(bgMatch[2]) * 114) / 1000) < 128
      : window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    shadow.innerHTML = `<style>
      *{box-sizing:border-box}
      .c{--bg:#ffffff;--surface:#f5f6f8;--border:rgba(24,24,27,.11);--border-s:rgba(24,24,27,.18);--ink:#18181b;--ink-2:#4b4e57;--meta:#5e626e;--accent:#2f4fd0;--green:#15803d;--danger:#dc2626;--danger-bg:#fef2f2;--danger-b:rgba(220,38,38,.28);--amber:#b45309;width:288px;padding:12px 13px;border:1px solid var(--border-s);border-radius:12px;background:var(--bg);color:var(--ink);box-shadow:0 12px 34px rgba(0,0,0,.18);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
      .c[data-theme="dark"]{--bg:#111317;--surface:#191c22;--border:rgba(255,255,255,.11);--border-s:rgba(255,255,255,.18);--ink:#f4f5f7;--ink-2:#b8bcc8;--meta:#979cab;--accent:#7f9cff;--green:#4ade80;--danger:#f87171;--danger-bg:rgba(248,113,113,.14);--danger-b:rgba(248,113,113,.34);--amber:#fbbf24;box-shadow:0 14px 38px rgba(0,0,0,.42)}
      .top{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .eye{display:flex;align-items:center;gap:7px;min-width:0;font-size:11.5px;font-weight:700;color:var(--accent)}
      .c[data-state="paused"] .eye,.c[data-state="rate"] .eye{color:var(--amber)}
      .c[data-state="done"] .eye{color:var(--green)}
      .k{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dot{width:8px;height:8px;border-radius:999px;background:currentColor;flex:none;position:relative}
      .c[data-state="running"] .dot::after{content:"";position:absolute;inset:-3px;border-radius:inherit;border:2px solid currentColor;opacity:.5;animation:pr 1.4s ease-out infinite}
      @keyframes pr{0%{transform:scale(.75);opacity:.7}100%{transform:scale(1.75);opacity:0}}
      .a{color:var(--meta);font-size:11px;font-weight:500;white-space:nowrap;flex:none}
      .cnt{margin-top:4px;font-size:13px;font-weight:650;color:var(--ink);font-variant-numeric:tabular-nums}
      .bar{height:4px;margin:10px 0 8px;overflow:hidden;border-radius:999px;background:var(--border)}
      .fill{height:100%;width:0%;border-radius:inherit;background:var(--accent);transition:width 220ms cubic-bezier(.23,1,.32,1),background-color 180ms ease}
      .c[data-state="done"] .fill{background:var(--green);width:100%}
      .c[data-state="paused"] .fill,.c[data-state="rate"] .fill{background:var(--amber)}
      .c.indet[data-state="running"] .fill{width:100%;background:linear-gradient(90deg,transparent 0%,var(--accent) 45%,#38bdf8 55%,transparent 100%);background-size:200% 100%;animation:sh 1.3s linear infinite}
      @keyframes sh{from{background-position:200% 0}to{background-position:-200% 0}}
      .foot{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .eta{color:var(--meta);font-size:11.5px;font-variant-numeric:tabular-nums}
      .btns{display:flex;gap:6px;flex:none}
      button{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border-s);background:var(--bg);color:var(--ink);font:650 11.5px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;cursor:pointer;transition:background-color 120ms ease}
      button:hover:not(:disabled){background:var(--surface)}
      button.danger{border-color:var(--danger-b);background:var(--danger-bg);color:var(--danger)}
      button.danger:hover:not(:disabled){filter:brightness(.96)}
      button[hidden]{display:none}
      button:disabled{opacity:.5;cursor:default}
      .review{margin-top:10px;padding:9px 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface);display:grid;gap:7px}
      .review[hidden]{display:none}
      .review-copy{margin:0;color:var(--ink-2);font-size:11.5px;line-height:1.4}
      .review-cta{width:100%;height:30px;padding:0 10px;display:inline-flex;align-items:center;justify-content:center;gap:5px;border-radius:8px;background:#2f4fd0;color:#ffffff;font:650 11.5px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-decoration:none}
      .review-cta:hover{background:#243fb3}
      @media(prefers-reduced-motion:reduce){.dot::after,.fill{animation:none!important;transition:none!important}}
    </style>
    <section class="c ${totalTarget ? '' : 'indet'}" data-theme="${isDarkPage ? 'dark' : 'light'}" data-state="running" role="status" aria-live="polite">
      <div class="top">
        <div class="eye"><span class="dot" aria-hidden="true"></span><span class="k">${runningLabel}</span></div>
        <span class="a"></span>
      </div>
      <div id="count" class="cnt">0 ${progressVerb}</div>
      <div class="bar"><div id="fill" class="fill"></div></div>
      <div class="foot">
        <span id="eta" class="eta">Estimating…</span>
        <div id="btns" class="btns">
          <button id="pause" type="button">Pause</button>
          <button id="stop" class="danger" type="button">Stop</button>
        </div>
      </div>
      <div id="jobReview" class="review" hidden>
        <p id="jobReviewCopy" class="review-copy"></p>
        <a id="jobReviewLink" class="review-cta" href="https://chromewebstore.google.com/detail/bcpkijoolaciolfegopiaifmoedbolgg/reviews" target="_blank" rel="noopener noreferrer">★ Rate on Chrome Web Store</a>
      </div>
    </section>`;
    shadow.querySelector('.a').textContent = account?.username ? `@${account.username}` : 'Active account';
    shadow.getElementById('jobReviewLink').addEventListener('click', () => {
      chrome.storage.local.set({ reviewPromptStatus: 'clicked' }).catch(() => {});
      setTimeout(() => X.overlayHost?.remove(), 300);
    });
    shadow.getElementById('pause').addEventListener('click', () => {
      if (X.paused) window.__xCleanerResume?.();
      else window.__xCleanerPause?.();
    });
    shadow.getElementById('stop').addEventListener('click', () => {
      if (!X.interval) {
        const box = shadow.getElementById('jobReview');
        if (box && !box.hidden) chrome.storage.local.set({ reviewPromptStatus: 'dismissed' }).catch(() => {});
        X.overlayHost?.remove();
      } else {
        window.__xCleanerStop?.();
      }
    });
    (document.body || document.documentElement).appendChild(host);
    X.overlayHost = host;
    updateOverlay();
    X.overlayTimer = setInterval(updateOverlay, 500);
  };

  window.__xCleanerPause = () => {
    if (!X.interval || X.paused) return;
    X.paused = true;
    X.pauseStartedAt = Date.now();
    X.overlayHost?.shadowRoot?.querySelector('.c')?.classList.add('paused');
    updateOverlay();
  };
  window.__xCleanerResume = () => {
    if (!X.interval || !X.paused) return;
    X.paused = false;
    if (X.pauseStartedAt) X.pausedTotalMs += (Date.now() - X.pauseStartedAt);
    X.pauseStartedAt = null;
    X.overlayHost?.shadowRoot?.querySelector('.c')?.classList.remove('paused');
    updateOverlay();
  };

  const stop = async reason => {
    if (X.completedAt) return;
    X.completedAt = Date.now();
    if (X.paused && X.pauseStartedAt) X.pausedTotalMs += X.completedAt - X.pauseStartedAt;
    X.pauseStartedAt = null;
    if (X.interval) clearInterval(X.interval);
    if (X.keepAlive) clearInterval(X.keepAlive);
    if (X.overlayTimer) clearInterval(X.overlayTimer);
    X.interval = null;
    X.keepAlive = null;
    X.paused = false;
    X.issue = reason;
    X.performanceStyle?.remove();
    window.__xbcMarker?.clear?.();
    updateOverlay();
    const historySave = persist(reason);
    const shadow = X.overlayHost?.shadowRoot;
    if (shadow) {
      const card = shadow.querySelector('.c');
      const isRateLimit = /rate.?limit/i.test(reason || '');
      if (card) card.dataset.state = isRateLimit ? 'rate' : 'done';
      shadow.querySelector('.k').textContent = isRateLimit
        ? 'X rate limit reached'
        : /^Finished/i.test(reason || '') ? 'Cleanup complete' : (reason || 'Cleanup stopped');
      shadow.getElementById('eta').textContent = isRateLimit ? 'Paused · try again later' : 'Completed';
      shadow.getElementById('pause').hidden = true;
      const stopBtn = shadow.getElementById('stop');
      stopBtn.classList.remove('danger');
      stopBtn.textContent = 'Dismiss';
      stopBtn.disabled = false;

      if (!isRateLimit) {
        const c = counts();
        const total = c.tweets + c.replies + c.media + c.unliked + c.unbookmarked + c.unreposted + c.unfollows;
        const eligible = (/^Finished/i.test(reason || '') && total >= 5) || (/Stopped by user/i.test(reason || '') && total >= 10);
        let promptStatus = null;
        if (eligible) {
          try { promptStatus = (await chrome.storage.local.get(['reviewPromptStatus'])).reviewPromptStatus || null; } catch {}
        }
        if (eligible && !promptStatus) {
          const label = type === 'unfollow' ? 'Unfollowed' : (type === 'likes' || type === 'bookmarks') ? 'Cleared' : type === 'reposts' ? 'Removed' : 'Deleted';
          const noun = type === 'unfollow' ? 'accounts' : type;
          shadow.getElementById('jobReviewCopy').textContent = `${label} ${total.toLocaleString()} ${noun} for free. Saved you time?`;
          shadow.getElementById('jobReview').hidden = false;
        } else {
          setTimeout(() => X.overlayHost?.remove(), 2200);
        }
      }
    }
    await historySave;
  };
  window.__xCleanerStop = () => {
    if (!X.interval || X.stopRequested) return;
    X.stopRequested = true;
    if (!X.busy) return stop('Stopped by user');
  };

  if (performanceMode && !(type === 'media' && replyScope === 'photo')) {
    const style = document.createElement('style');
    style.textContent = type === 'media'
      ? 'article[data-testid="tweet"] video,main article video{visibility:hidden!important}'
      : 'article[data-testid="tweet"] [data-testid="tweetPhoto"],article[data-testid="tweet"] [data-testid="videoPlayer"],article[data-testid="tweet"] video{display:none!important}main article video,main article img[src*="pbs.twimg.com/media/"],main article img[src*="video_thumb"]{visibility:hidden!important}';
    (document.head || document.documentElement).appendChild(style);
    X.performanceStyle = style;
  }

  createOverlay();
  window.scrollTo({ top: 0, behavior: 'auto' });
  X.keepAlive = setInterval(() => document.body?.setAttribute('data-xbc-keepalive', String(Date.now())), 25000);

  const cycleMs = fast ? 1500 : 2400;
  const stepDelay = (base) => (fast ? Math.round(base * 0.55) : base);

  X.interval = setInterval(async () => {
    if (X.busy || X.paused || !X.interval || X.stopRequested) return;
    X.busy = true;
    try {
      // API jobs read each result from X's response. An error banner on the page (X's new layout
      // can keep "Something went wrong. Try reloading." on the Media grid) says nothing about them.
      if (apiQueueActive) { await apiTick(); return; }
      const issue = detectIssue();
      if (issue) { await stop(issue); return; }
      const candidates = [];
      const scopeRoot = document.querySelector('[data-testid="primaryColumn"]') || document;

      if (type === 'unfollow') {
        for (const cell of scopeRoot.querySelectorAll('[data-testid="UserCell"]')) {
          const id = userHandle(cell);
          if (!id || X.processed.has(id) || protectedSet.has(id)) continue;
          if (isSelected && !selected.has(id)) continue;
          const control = Array.from(cell.querySelectorAll('button')).find(button => {
            const testId = button.getAttribute('data-testid') || '';
            return testId.endsWith('-unfollow') || /^following$/i.test((button.textContent || '').trim());
          });
          if (control && control.offsetParent !== null) candidates.push({ cell, id, control });
        }
      } else if (type === 'media' && replyScope === 'photo') {
        for (const a of scopeRoot.querySelectorAll('li a[href*="/status/"], a[href*="/photo/"]')) {
          const href = a.getAttribute('href') || '';
          const id = href.match(/\/status\/(\d+)/)?.[1] || null;
          if (!id || X.processed.has(id)) continue;
          if (isSelected && !selected.has(id)) continue;
          if (a.offsetParent !== null) candidates.push({ id, control: a, href });
        }
      } else {
        for (const article of scopeRoot.querySelectorAll('article[data-testid="tweet"]')) {
          const id = tweetId(article);
          if (!id || X.processed.has(id)) continue;
          if (isSelected && !selected.has(id)) continue;

          if (type === 'likes') {
            const control = article.querySelector('[data-testid="unlike"]');
            if (control) candidates.push({ article, id, control });
          } else if (type === 'bookmarks') {
            const control = article.querySelector('[data-testid="removeBookmark"]');
            if (control) candidates.push({ article, id, control });
          } else if (type === 'reposts') {
            const control = article.querySelector('[data-testid="unretweet"]');
            if (control) candidates.push({ article, id, control });
          } else {
            if (me && authorHandle(article) !== me) continue;
            const selectedItem = isSelected ? selected.get(id) : null;
            if (type === 'replies') {
              const allowStandalone = isSelected
                ? ['orphan', 'standalone'].includes(selectedItem?.classification)
                : replyScope === 'all';
              if (!allowStandalone && !isReply(article)) continue;
            }
            if (type === 'tweets' && isReply(article)) continue;
            const control = article.querySelector('[data-testid="caret"]');
            if (control) candidates.push({ article, id, control });
          }
        }
      }

      let handled = 0;
      const maxPerCycle = fast ? 5 : ((type === 'likes' || type === 'bookmarks') ? 4 : (type === 'media' && replyScope === 'photo' ? 2 : 3));
      for (const { id, control, article, cell, href } of candidates) {
        if (!X.interval || X.paused || X.stopRequested) break;
        if (account?.username && ownHandle() !== account.username.toLowerCase()) {
          await stop('The active X account changed. Cleanup stopped.');
          return;
        }
        if (X.processed.has(id) || !control.isConnected) continue;
        X.processed.add(id);
        const snap = isSelected ? selected.get(id) : (type === 'unfollow' ? userSnap(cell) : article ? tweetSnap(article) : { id, url: href || `/${me || ''}/status/${id}` });

        if (type === 'likes') {
          control.click();
          if (await stopIfIssue(stepDelay(480))) break;
          X.backup.unliked.push({ id, date: snap?.date || '', text: snap?.text || '', author: snap?.author || '', url: snap?.url || '', action: 'unliked', actionAt: new Date().toISOString() });
          X.succeededIds.add(id);
          X.succeededOrder.push(id);
          X.successCount++;
          updateOverlay();
          await sleep(stepDelay(550));
        } else if (type === 'bookmarks') {
          control.click();
          if (await stopIfIssue(stepDelay(480))) break;
          X.backup.unbookmarked.push({ id, date: snap?.date || '', text: snap?.text || '', author: snap?.author || '', url: snap?.url || '', action: 'unbookmarked', actionAt: new Date().toISOString() });
          X.succeededIds.add(id);
          X.succeededOrder.push(id);
          X.successCount++;
          updateOverlay();
          await sleep(stepDelay(550));
        } else if (type === 'unfollow') {
          control.click();
          await sleep(stepDelay(550));
          const confirmed = await clickConfirm('confirmationSheetConfirm');
          if (await stopIfIssue(confirmed ? stepDelay(850) : 0)) break;
          if (confirmed) {
            X.backup.unfollows.push({
              username: snap?.username || id,
              displayName: snap?.displayName || snap?.text || id,
              profileUrl: snap?.url?.startsWith('/') ? `https://x.com${snap.url}` : snap?.profileUrl || snap?.url || `https://x.com/${id}`,
              action: 'unfollowed',
              actionAt: new Date().toISOString()
            });
            X.succeededIds.add(id);
            X.succeededOrder.push(id);
            X.successCount++;
            updateOverlay();
          }
          await sleep(stepDelay(800));
        } else if (type === 'reposts') {
          control.click();
          await sleep(stepDelay(500));
          if (await clickConfirm('unretweetConfirm')) {
            if (await stopIfIssue(stepDelay(500))) break;
            X.backup.unreposted.push({ id, date: snap?.date || '', text: snap?.text || '', author: snap?.author || '', url: snap?.url || '', action: 'unreposted', actionAt: new Date().toISOString() });
            X.succeededIds.add(id);
            X.succeededOrder.push(id);
            X.successCount++;
            updateOverlay();
          }
          await sleep(stepDelay(650));
        } else if (type === 'media' && replyScope === 'photo') {
          control.click();
          let dialog = null;
          let modalCaret = null;
          let expandedTried = false;
          let openedPostPage = false;

          const findStatusPostCaret = () => {
            const arts = Array.from(document.querySelectorAll('[data-testid="primaryColumn"] article[data-testid="tweet"]'));
            const match = arts.find(a => tweetId(a) === id && authorHandle(a) === me);
            const c = match?.querySelector('[data-testid="caret"]') || null;
            return (c && c.offsetParent !== null) ? { caret: c, article: match } : null;
          };

          for (let w = 0; w < 24; w++) {
            if (openedPostPage) {
              const found = findStatusPostCaret();
              if (found) { modalCaret = found.caret; break; }
              await sleep(stepDelay(180));
              continue;
            }
            dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
            modalCaret = dialog?.querySelector('[data-testid="caret"]') || null;
            if (modalCaret && modalCaret.offsetParent !== null) break;

            if (w >= 3 && !expandedTried) {
              const container = dialog || document;
              const btns = Array.from(container.querySelectorAll('button, [role="button"]')).filter(b => b.offsetParent !== null);
              // Case A (700–999px): double-chevron expand button inside lightbox reveals tweet sidebar + caret
              const expandBtn = btns.find(b => {
                const d = b.querySelector('svg path')?.getAttribute('d') || '';
                return /^M12\.04\s+2\.54/i.test(d) || /^view post$/i.test((b.getAttribute('aria-label') || '').trim());
              });
              if (expandBtn) {
                expandBtn.click();
                expandedTried = true;
                await sleep(stepDelay(260));
                continue;
              }
              // Case B (<700px): full-screen photo viewer has top-right 3-dots ("More") -> <a role="menuitem" href="/.../status/<id>">
              const moreDots = btns.find(b => {
                const d = b.querySelector('svg path')?.getAttribute('d') || '';
                return /^M3\s+12c0-1\.1\.9-2\s+2-2/i.test(d) && !b.closest('[data-testid="primaryColumn"] article');
              });
              if (moreDots) {
                expandedTried = true;
                moreDots.click();
                await sleep(stepDelay(450));
                const viewPostLink = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => {
                  const h = el.getAttribute('href') || '';
                  return h.match(/\/status\/(\d+)/)?.[1] === id;
                });
                if (viewPostLink) {
                  viewPostLink.click();
                  openedPostPage = true;
                  await sleep(stepDelay(400));
                  continue;
                }
              }
            }
            await sleep(stepDelay(180));
          }

          if (modalCaret) {
            const modalArticle = openedPostPage
              ? (findStatusPostCaret()?.article || null)
              : (dialog?.querySelector('article[data-testid="tweet"]') || null);
            const visibleId = modalArticle ? tweetId(modalArticle) : location.pathname.match(/\/status\/(\d+)/)?.[1];
            if (visibleId !== id || (modalArticle && authorHandle(modalArticle) !== me)) {
              await stop('Could not verify the photo post. Cleanup stopped before deleting it.');
              return;
            }
            const modalDate = modalArticle?.querySelector('time')?.getAttribute('datetime') || snap?.date || '';
            const modalText = modalArticle?.querySelector('[data-testid="tweetText"]')?.textContent || snap?.text || '';
            modalCaret.click();
            await sleep(stepDelay(500));
            if (await clickDeleteMenu()) {
              await sleep(stepDelay(450));
              if (await clickConfirm('confirmationSheetConfirm')) {
                if (await stopIfIssue(stepDelay(600))) break;
                X.backup.media.push({
                  id, date: modalDate, text: modalText, author: snap?.author || me || '',
                  url: snap?.url || `/${me || ''}/status/${id}`, mediaKind: 'photo',
                  action: 'deleted_photo', actionAt: new Date().toISOString()
                });
                X.succeededIds.add(id);
                X.succeededOrder.push(id);
                X.successCount++;
                updateOverlay();
              }
            }
          }
          await sleep(stepDelay(700));
          // Return cleanly back to /media?filter=photo via SPA (without hard reload)
          for (let backStep = 0; backStep < 3; backStep++) {
            const onMediaGrid = /\/media\b/i.test(location.pathname) && !/\/photo\//i.test(location.pathname);
            const stillDialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
            if (onMediaGrid && !stillDialog) break;
            if (stillDialog) {
              const closeBtn = stillDialog.querySelector('[data-testid="app-bar-close"]')
                || Array.from(stillDialog.querySelectorAll('button, [role="button"]')).find(b => /^M10\.59\s+12L4\.54\s+5\.96/i.test(b.querySelector('svg path')?.getAttribute('d') || ''));
              if (closeBtn) closeBtn.click();
              else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } else {
              const closeFull = Array.from(document.querySelectorAll('button, [role="button"]')).find(b => b.offsetParent !== null && /^M10\.59\s+12L4\.54\s+5\.96/i.test(b.querySelector('svg path')?.getAttribute('d') || ''));
              if (closeFull && /\/photo\//i.test(location.pathname)) closeFull.click();
              else history.back();
            }
            await sleep(stepDelay(450));
          }
        } else {
          control.click();
          await sleep(stepDelay(500));
          if (await clickDeleteMenu()) {
            await sleep(stepDelay(450));
            if (await clickConfirm('confirmationSheetConfirm')) {
              if (await stopIfIssue(stepDelay(600))) break;
              const standalone = type === 'replies' && snap?.classification === 'standalone';
              const row = {
                id, date: snap?.date || '', text: snap?.text || '', author: snap?.author || me || '',
                url: snap?.url || '', classification: snap?.classification || '',
                ...(type === 'media' ? { mediaKind: 'video' } : {}),
                action: type === 'media' ? 'deleted_video' : type === 'replies' && !standalone ? 'deleted_reply' : 'deleted',
                actionAt: new Date().toISOString()
              };
              if (type === 'media') X.backup.media.push(row);
              else if (type === 'replies' && !standalone) X.backup.replies.push(row);
              else X.backup.tweets.push(row);
              X.succeededIds.add(id);
              X.succeededOrder.push(id);
              X.successCount++;
              updateOverlay();
            }
          }
          await sleep(stepDelay(750));
        }
        handled++;
        if (handled >= maxPerCycle) break;
      }

      if (X.stopRequested) return;
      if (isSelected && X.successCount >= selected.size) {
        await stop(`Finished — ${X.successCount} ${progressVerb}`);
        return;
      }
      const cleanupLoading = !!scopeRoot.querySelector('[role="progressbar"]');
      const cleanupWaitingInit = X.successCount === 0 && (Date.now() - X.startedAt) < 12000;
      if (!candidates.length && atBottom() && !cleanupLoading && !cleanupWaitingInit) X.emptyCycles++;
      else X.emptyCycles = 0;
      if (X.emptyCycles >= 6) {
        await stop(`Finished — ${X.successCount} ${progressVerb}`);
        return;
      }
      if (candidates.length <= handled && !(type === 'bookmarks' && handled > 0) && !cleanupWaitingInit) window.scrollBy(0, Math.max(120, window.innerHeight * 0.75));
    } catch (_) {
      await stop('Cleanup stopped after an unexpected page error. Review failed items before retrying.');
    } finally {
      X.busy = false;
      if (X.stopRequested && X.interval) await stop('Stopped by user');
    }
  }, cycleMs);

  return { ok: true };
}

// === UI View & Tab Rendering ===

function updateTabBadges() {
  for (const t of TYPES) {
    const badge = $(`badge-${t}`);
    const count = tabCache[t].items.length;
    if (badge) {
      badge.textContent = count > 999 ? '999+' : String(count);
      badge.hidden = !count;
    }
  }
}

function updateTabWarning() {
  const warn = $('otherTabWarning');
  const activeWorkType = cleanupRunning ? cleanupType : activeScanType;
  if (activeWorkType && activeWorkType !== currentType) {
    const label = activeWorkType === 'unfollow' ? 'Following' : activeWorkType[0].toUpperCase() + activeWorkType.slice(1);
    $('otherTabWarningText').textContent = cleanupRunning
      ? `Cleaning ${label} in progress.`
      : `Scanning ${label} in progress.`;
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }
}

function updateTabOverflow() {
  const list = $('categoryTabs');
  const wrap = $('categoryTabsWrap');
  if (!list || !wrap || wrap.hidden) return;
  const left = list.scrollLeft > 4;
  const right = list.scrollLeft + list.clientWidth < list.scrollWidth - 4;
  wrap.dataset.overflowLeft = left ? 'true' : 'false';
  wrap.dataset.overflowRight = right ? 'true' : 'false';
  const leftBtn = $('tabsScrollLeft');
  const rightBtn = $('tabsScrollRight');
  if (leftBtn) leftBtn.hidden = !left;
  if (rightBtn) rightBtn.hidden = !right;
}

function sortOptionsForType() {
  if (isFollowingType()) return [['newest', 'Default order'], ['az', 'A – Z'], ['notback', 'Not following back']];
  if (isPhotoMediaView()) return [['newest', 'Default order']];
  if (currentType === 'bookmarks') return [['recent', 'Recently bookmarked'], ['newest', 'Newest tweets'], ['oldest', 'Oldest tweets'], ['likes', 'Most liked']];
  return [['newest', 'Newest'], ['oldest', 'Oldest'], ['likes', 'Most liked']];
}

function renderSortMenu() {
  const opts = sortOptionsForType();
  if (!opts.some(([v]) => v === currentSort)) currentSort = opts[0][0];
  const activeOpt = opts.find(([v]) => v === currentSort) || opts[0];
  $('sortBtnLabel').textContent = activeOpt[1];

  const menu = $('sortMenu');
  menu.replaceChildren();
  for (const [val, label] of opts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sort-option';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', val === currentSort ? 'true' : 'false');
    const txt = document.createElement('span');
    txt.textContent = label;
    const chk = document.createElement('span');
    chk.className = 'sort-check';
    chk.textContent = '✓';
    btn.append(txt, chk);
    btn.addEventListener('click', () => {
      currentSort = val;
      renderSortMenu();
      menu.hidePopover();
      $('scrollBody').scrollTop = 0;
      refreshList();
    });
    menu.appendChild(btn);
  }
}

function syncToolbarForType() {
  const isFollow = isFollowingType();
  const isPhotoGrid = isPhotoMediaView();
  $('postChips').hidden = isFollow || isPhotoGrid;
  $('followingChips').hidden = !isFollow;
  $('postFilterFields').hidden = isFollow || isPhotoGrid;
  $('followingFilterFields').hidden = !isFollow;
  $('filterDateNote').hidden = currentType !== 'bookmarks';
  $('filterToggle').hidden = isPhotoGrid;
  if (isPhotoGrid) {
    $('filterDrawer').hidden = true;
    $('filterToggle').setAttribute('aria-expanded', 'false');
  }
  $('resultSearch').placeholder = isFollow
    ? 'Filter by name, @handle, or bio…'
    : isPhotoGrid ? 'Filter by alt text or status ID…' : 'Filter by keyword or @author…';
  renderSortMenu();
}

function syncIdleViewForType() {
  const type = currentType;
  const isReplies = type === 'replies';
  const isMedia = isMediaType(type);
  const isPhotoGrid = isMedia && selectedMediaScope() === 'photo';
  const isFollow = isFollowingType(type);
  $('replyScope').hidden = !isReplies;
  $('replyScopeNote').hidden = !(isReplies && selectedReplyScope() === 'all');
  $('mediaScope').hidden = !isMedia;
  $('prescanBox').hidden = isPhotoGrid;
  $('prescanDateChips').hidden = isFollow || isPhotoGrid;
  $('prescanDateNote').hidden = type !== 'bookmarks';
  $('prescanKeyword').placeholder = isFollow ? 'Name, @handle, or bio…' : 'Keyword or @author…';

  const noun = typeNoun(type, 2);
  const otherScan = activeScanType && activeScanType !== type ? scanName(activeScanType) : '';
  $('startScan').textContent = otherScan
    ? `Stop ${otherScan} scan & scan ${scanName(type)}`
    : `Scan ${scanName(type)}`;
  const busyNote = $('scanBusyNote');
  busyNote.hidden = !(otherScan || cleanupRunning);
  busyNote.textContent = cleanupRunning
    ? 'A cleanup is running in the X tab. You can scan when it finishes.'
    : otherScan ? `A ${otherScan} scan is running in the X tab. Only one scan runs at a time.` : '';
  $('startScan').disabled = !activeAccount?.username || cleanupRunning;

  const bulkBtn = $('startBulkAll');
  bulkBtn.textContent =
    type === 'unfollow' ? 'Unfollow all without preview…'
      : type === 'likes' ? 'Clear likes without preview…'
        : type === 'bookmarks' ? 'Clear bookmarks without preview…'
          : type === 'reposts' ? 'Remove reposts without preview…'
            : `Delete ${noun} without preview…`;

  const cache = currentCache(type);
  const hasCached = cache.items.length > 0 && !!cache.scannedAt;
  const ready = !!activeAccount?.username;
  const lastCard = $('lastScanCard');
  if (hasCached) {
    $('lastScanText').textContent = `Last scan · ${formatRelativeTime(cache.scannedAt)}`;
    lastCard.hidden = false;
  } else {
    lastCard.hidden = true;
  }

  const showFirstEmpty = ready && !hasCached;
  $('firstScanEmpty').hidden = !showFirstEmpty;
  const mascot = $('profileMascot');
  if (mascot) mascot.hidden = showFirstEmpty;
  if (showFirstEmpty) {
    const tips = {
      tweets: 'Scan your profile to preview, filter by date or likes, and choose which tweets to delete.',
      replies: 'Scan your replies tab to review threads and pick only the replies you want removed.',
      media: selectedMediaScope() === 'video'
        ? 'Scan your video posts to preview thumbnails and choose which videos to delete.'
        : 'Scan your photo grid to preview thumbnails and delete selected photo posts in place.',
      likes: 'Scan your likes to search by keyword or date and unlike selected posts.',
      bookmarks: 'Scan your bookmarks to filter by keyword or date and remove selected saved posts.',
      reposts: 'Scan your reposts tab to review reposts and undo only the ones you choose.',
      unfollow: 'Scan your following list to find one-way follows and protect favorites before unfollowing.'
    };
    $('firstScanTip').textContent = tips[type] || tips.tweets;
  }
}

function openSettings(scrollToId = null) {
  settingsOpen = true;
  $('openSettingsBtn').classList.add('active');
  $('settingsNewDot').hidden = true;
  const ver = chrome.runtime.getManifest?.().version || '1.8.2';
  chrome.storage.local.set({ lastSeenSettingsVersion: ver }).catch(() => {});
  $('headerBrand').hidden = true;
  $('settingsBackBtn').hidden = false;
  $('categoryTabsWrap').hidden = true;
  $('otherTabWarning').hidden = true;
  $('statusBar').hidden = true;
  $('reviewToolbar').hidden = true;
  $('bottomBar').hidden = true;
  $('idleBottomBar').hidden = true;
  $('noAccountEmpty').hidden = true;
  $('idleView').hidden = true;
  $('listView').hidden = true;
  $('doneView').hidden = true;
  $('settingsView').hidden = false;
  // Report steps start fresh each visit.
  for (const [stepId, icon, label] of [['reportStepCopy', '#i-copy', 'Copy'], ['reportStepOpen', '#i-external', 'Open']]) {
    $(stepId).classList.remove('done');
    $(stepId).querySelector('.step-btn use')?.setAttribute('href', icon);
    $(stepId).querySelector('.step-btn span').textContent = label;
  }
  syncAccountChrome();
  if (scrollToId) {
    const target = $(scrollToId);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (scrollToId === 'whitelistSection') $('whitelistInput')?.focus();
  } else {
    $('scrollBody').scrollTop = 0;
  }
}

function closeSettings() {
  if (!settingsOpen) return;
  settingsOpen = false;
  $('openSettingsBtn').classList.remove('active');
  $('headerBrand').hidden = false;
  $('settingsBackBtn').hidden = true;
  $('settingsView').hidden = true;
  $('categoryTabsWrap').hidden = false;
  $('noAccountEmpty').hidden = !!activeAccount?.username;
  setView(viewMode);
  requestAnimationFrame(updateTabOverflow);
}

function setView(nextMode) {
  viewMode = nextMode;
  if (settingsOpen) return;
  const isIdle = nextMode === 'idle';
  const isDone = nextMode === 'done';
  const showList = nextMode === 'scanning' || nextMode === 'paused' || nextMode === 'stopped' || nextMode === 'review';

  $('idleView').hidden = !isIdle;
  $('doneView').hidden = !isDone;
  $('listView').hidden = !showList;
  $('statusBar').hidden = isIdle || isDone;
  $('reviewToolbar').hidden = !showList;
  $('bottomBar').hidden = !showList;

  if (isIdle) syncIdleViewForType();
  if (showList) {
    syncToolbarForType();
    refreshList();
  }
  syncAccountChrome();
  updateTabBadges();
  updateTabWarning();
}

function selectCategoryTab(type, focusTab = false) {
  currentType = TYPES.includes(type) ? type : 'tweets';
  renderedCount = RENDER_BATCH;
  const defaultOpts = sortOptionsForType();
  currentSort = defaultOpts[0][0];
  const tabs = Array.from(document.querySelectorAll('#categoryTabs [role="tab"]'));
  for (const tab of tabs) {
    const active = tab.dataset.type === currentType;
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
    if (active) {
      tab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
      if (focusTab) tab.focus();
    }
  }
  requestAnimationFrame(updateTabOverflow);
  setTimeout(updateTabOverflow, 260);
  lastClickedIndex = null;
  $('scrollBody').scrollTop = 0;

  if (cleanupRunning && cleanupType === currentType) {
    setView('deleting');
  } else if (activeScanType === currentType) {
    setView('scanning');
  } else {
    const cache = currentCache(currentType);
    if (cache.items.length && cache.scanState !== 'idle') {
      renderCachedStatusBar(cache);
      setView(cache.scanState === 'done' ? 'review' : cache.scanState);
    } else {
      setView('idle');
    }
  }
  scheduleSessionSave();
}

function collapseDoneBanner() {
  clearTimeout(doneCollapseTimer);
  const bar = $('statusBar');
  if (!bar || bar.dataset.state !== 'done') return;
  const cache = currentCache();
  const n = cache.items.length;
  const noun = typeNoun(currentType, n);
  const parts = ['Scan complete', `${n.toLocaleString()} ${noun}`];
  if (cache.scanDurationSec != null) parts.push(formatClock(cache.scanDurationSec));
  $('statusEyebrow').textContent = parts.join(' · ');
  bar.classList.add('done-compact');
}

function showDoneBanner(type, cache, autoCollapse = true) {
  clearTimeout(doneCollapseTimer);
  const n = cache.items.length;
  const noun = typeNoun(type, n);
  const parts = ['Scan complete', `${n.toLocaleString()} ${noun}`];
  if (cache.scanDurationSec != null) parts.push(formatClock(cache.scanDurationSec));
  const oldest = type === 'unfollow' ? '' : formatOldestDate(cache.items);
  $('statusBar').classList.remove('done-compact');
  updateStatusBarUI({
    state: 'done',
    progressMode: 'determinate',
    percent: 100,
    eyebrow: parts.join(' · '),
    countText: oldest,
    action: { text: 'New scan', variant: 'secondary' }
  });
  $('statusCountText').parentElement.hidden = !oldest;
  if (autoCollapse) {
    doneCollapseTimer = setTimeout(collapseDoneBanner, 3500);
  } else {
    collapseDoneBanner();
  }
}

function updateStatusBarUI({ state, progressMode = 'shimmer', percent = 0, eyebrow, countText, note = '', noteWarn = false, action = null, subLink = null }) {
  const bar = $('statusBar');
  if (state !== 'done') {
    clearTimeout(doneCollapseTimer);
    bar.classList.remove('done-compact');
  }
  bar.dataset.state = state;
  bar.dataset.progress = progressMode;
  $('statusDoneIcon').hidden = state !== 'done';
  $('statusEyebrow').textContent = eyebrow;
  $('statusCountText').textContent = countText;
  $('statusCountText').parentElement.hidden = !countText;

  const track = $('statusProgressTrack');
  const fill = $('statusProgressFill');
  track.hidden = state === 'review' || state === 'done';
  if (progressMode === 'determinate') {
    const p = Math.max(0, Math.min(100, percent));
    fill.style.width = `${p}%`;
    track.setAttribute('aria-valuenow', String(p));
  } else {
    fill.style.width = '';
    track.removeAttribute('aria-valuenow');
  }

  const noteEl = $('statusNote');
  noteEl.textContent = note;
  noteEl.classList.toggle('warn', !!noteWarn);
  noteEl.hidden = !note;

  const btn = $('statusActionBtn');
  if (action) {
    btn.hidden = false;
    btn.textContent = action.text;
    btn.disabled = !!action.disabled;
    btn.className = `status-action-btn ${action.variant || 'secondary'}`;
  } else {
    btn.hidden = true;
  }

  const sub = $('statusSubLink');
  if (subLink) {
    sub.hidden = false;
    sub.textContent = subLink;
  } else {
    sub.hidden = true;
  }
}

function scanProgressDescriptor(type, cache, elapsedSec = null) {
  const n = cache.items.length;
  const noun = typeNoun(type, n);
  const est = cache.estimatedTotal;
  const isFollowing = type === 'unfollow';
  const isPostsPlusReplies = type === 'replies' && cache.replyScope === 'all';
  const hasDeterminate = (isFollowing || isPostsPlusReplies) && est && est > 0;
  const pct = hasDeterminate ? Math.min(100, Math.round((n / est) * 100)) : 0;

  let countText;
  if (isFollowing && hasDeterminate) {
    countText = `${n.toLocaleString()} / ${est.toLocaleString()} ${noun} found`;
  } else if (isPostsPlusReplies && hasDeterminate) {
    countText = `${n.toLocaleString()} / ~${est.toLocaleString()} approx. found`;
  } else {
    const parts = [`${n.toLocaleString()} ${noun} found`];
    if (elapsedSec != null) parts.push(formatClock(elapsedSec));
    const reached = formatReachedMonth(cache.items);
    if (reached) parts.push(reached);
    countText = parts.join(' · ');
  }

  if (hasDeterminate && elapsedSec != null) {
    countText += ` · ${formatClock(elapsedSec)}`;
  }

  return { hasDeterminate, pct, countText };
}

function renderCachedStatusBar(cache) {
  const desc = scanProgressDescriptor(currentType, cache, null);
  if (cache.scanState === 'done') {
    showDoneBanner(currentType, cache, false);
    return;
  }
  const canResume = !cache.stopReason && lastScannerType === currentType;
  const paused = cache.scanState === 'paused' && canResume;
  const actionText = canResume ? 'Resume' : 'Scan again';
  const otherScan = activeScanType && activeScanType !== currentType ? scanName(activeScanType) : '';
  const note = otherScan
    ? `A ${otherScan} scan is running. ${actionText} stops it.`
    : cache.stopReason ? `${cache.stopReason} What it found is kept.` : '';
  updateStatusBarUI({
    state: paused ? 'paused' : 'stopped',
    progressMode: desc.hasDeterminate ? 'determinate' : 'shimmer',
    percent: desc.pct,
    eyebrow: paused ? 'Scan paused' : (cache.stopReason || cache.scanState === 'paused') ? 'Scan stopped' : 'Scan stopped by user',
    countText: desc.countText,
    note,
    noteWarn: !!note,
    action: { text: actionText, variant: 'primary' },
    subLink: 'New scan'
  });
}

// Marks the job's X tab (title prefix + leave warning) and refreshes hints that depend on
// whether a job is running. Cheap to call often: it only acts when something changed.
async function syncJobMark() {
  const label = cleanupRunning ? (cleanupPaused ? 'Paused' : actionVerb(cleanupType, 'ing'))
    : activeScanType ? 'Scanning' : '';
  const key = label ? `${activeTab?.id}:${label}` : '';
  if (key === jobMarkKey) return;
  jobMarkKey = key;
  if (activeTab) await executeInTab(setJobMarker, [label]);
  if (viewMode === 'idle') syncIdleViewForType();
  else if ((viewMode === 'paused' || viewMode === 'stopped') && !(cleanupRunning && cleanupType === currentType)) {
    renderCachedStatusBar(currentCache());
  }
}

// === Filtering, Sorting & Virtualized List ===

function localIsoDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function applyDatePreset(preset) {
  datePreset = preset || 'all';
  const now = Date.now();
  if (datePreset === '30d') {
    $('dateFrom').value = localIsoDate(now - 30 * 86400000);
    $('dateTo').value = '';
  } else if (datePreset === '90d') {
    $('dateFrom').value = localIsoDate(now - 90 * 86400000);
    $('dateTo').value = '';
  } else if (datePreset === 'older1y') {
    $('dateFrom').value = '';
    $('dateTo').value = localIsoDate(now - 365 * 86400000);
  } else {
    datePreset = 'all';
    $('dateFrom').value = '';
    $('dateTo').value = '';
  }
  document.querySelectorAll('#postChips .chip').forEach(c => c.setAttribute('aria-pressed', c.dataset.preset === datePreset ? 'true' : 'false'));
}

function resetFilters() {
  applyDatePreset('all');
  filterNotFollowingBack = false;
  filterNoAvatar = false;
  $('resultSearch').value = '';
  $('minLikes').value = '';
  $('filterMediaOnly').checked = false;
  $('filterHasLinks').checked = false;
  $('filterHideProtected').checked = false;
  $('chipNotFollowingBack').setAttribute('aria-pressed', 'false');
  $('chipNoAvatar').setAttribute('aria-pressed', 'false');
}

function countActiveFilters() {
  let c = 0;
  if (isFollowingType()) {
    if (filterNotFollowingBack) c++;
    if (filterNoAvatar) c++;
    if ($('filterHideProtected').checked) c++;
  } else {
    if ($('dateFrom').value || $('dateTo').value) c++;
    if ($('minLikes').value.trim() !== '' && Number($('minLikes').value) > 0) c++;
    if ($('filterMediaOnly').checked) c++;
    if ($('filterHasLinks').checked) c++;
  }
  return c;
}

function resolveDateRange() {
  if (isFollowingType()) return { from: null, to: null };
  const from = $('dateFrom').value ? new Date(`${$('dateFrom').value}T00:00:00`).getTime() : null;
  const to = $('dateTo').value ? new Date(`${$('dateTo').value}T23:59:59`).getTime() : null;
  return { from, to };
}

function renderActiveFilterChips() {
  const row = $('activeFiltersRow');
  if (!row) return;
  row.replaceChildren();
  if (isPhotoMediaView()) { row.hidden = true; return; }

  const chips = [];
  if (isFollowingType()) {
    if (filterNotFollowingBack) chips.push({ label: "Doesn't follow back", clear: () => { filterNotFollowingBack = false; $('chipNotFollowingBack').setAttribute('aria-pressed', 'false'); } });
    if (filterNoAvatar) chips.push({ label: 'No profile photo', clear: () => { filterNoAvatar = false; $('chipNoAvatar').setAttribute('aria-pressed', 'false'); } });
    if ($('filterHideProtected').checked) chips.push({ label: 'Hide protected', clear: () => { $('filterHideProtected').checked = false; } });
  } else {
    const df = $('dateFrom').value;
    const dt = $('dateTo').value;
    if (df || dt) {
      let label = '';
      if (datePreset === '30d') label = 'Last 30d';
      else if (datePreset === '90d') label = 'Last 90d';
      else if (datePreset === 'older1y') label = 'Older than 1y';
      else if (df && dt) label = `${formatItemDate(`${df}T12:00:00`)} – ${formatItemDate(`${dt}T12:00:00`)}`;
      else if (df) label = `From ${formatItemDate(`${df}T12:00:00`)}`;
      else label = `Before ${formatItemDate(`${dt}T12:00:00`)}`;
      chips.push({ label, clear: () => applyDatePreset('all') });
    }
    const minRaw = $('minLikes').value.trim();
    if (minRaw !== '' && Number(minRaw) > 0) {
      chips.push({ label: `♥ ≥${Number(minRaw).toLocaleString()}`, clear: () => { $('minLikes').value = ''; } });
    }
    if ($('filterMediaOnly').checked) chips.push({ label: 'Media only', clear: () => { $('filterMediaOnly').checked = false; } });
    if ($('filterHasLinks').checked) chips.push({ label: 'Has links', clear: () => { $('filterHasLinks').checked = false; } });
  }

  for (const ch of chips) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'active-filter-chip';
    btn.setAttribute('aria-label', `Remove filter ${ch.label}`);
    const lbl = document.createElement('span');
    lbl.textContent = ch.label;
    const x = document.createElement('span');
    x.className = 'chip-x';
    x.setAttribute('aria-hidden', 'true');
    x.textContent = '✕';
    btn.append(lbl, x);
    btn.addEventListener('click', () => {
      ch.clear();
      $('scrollBody').scrollTop = 0;
      refreshList();
    });
    row.appendChild(btn);
  }
  row.hidden = chips.length === 0;
}

function computeFilteredAndSorted() {
  const items = currentCache().items || [];
  const query = $('resultSearch').value.trim().toLowerCase();
  const isFollow = isFollowingType();
  const { from, to } = resolveDateRange();
  const minLikesRaw = isFollow ? '' : $('minLikes').value.trim();
  const minLikes = minLikesRaw === '' ? null : Math.max(0, Number(minLikesRaw) || 0);
  const mediaOnly = !isFollow && $('filterMediaOnly').checked;
  const hasLinksOnly = !isFollow && $('filterHasLinks').checked;
  const hideProtected = isFollow && $('filterHideProtected').checked;
  const photoView = isPhotoMediaView();

  const list = items.filter(item => {
    if (query) {
      const hay = [item.id, item.text, item.displayName, item.username, item.author, item.bio, item.replyingTo].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (isFollow) {
      if (filterNotFollowingBack && item.followsYou) return false;
      if (filterNoAvatar && !item.noAvatar) return false;
      if (hideProtected && whitelist.has((item.username || item.id || '').toLowerCase())) return false;
      return true;
    }
    if (photoView) return true;
    if (from || to) {
      const time = item.date ? Date.parse(item.date) : null;
      if (from && (!time || time < from)) return false;
      if (to && (!time || time > to)) return false;
    }
    if (minLikes !== null && (Number(item.likes) || 0) < minLikes) return false;
    if (mediaOnly && !item.hasMedia) return false;
    if (hasLinksOnly && !item.hasLinks) return false;
    return true;
  });

  // Live stream while scanning: show most recently discovered at the top!
  if (viewMode === 'scanning') {
    list.sort((a, b) => (b.discoveredAt || 0) - (a.discoveredAt || 0));
    return list;
  }

  const sort = currentSort;
  if (isFollow) {
    if (sort === 'az') list.sort((a, b) => (a.displayName || a.username || '').localeCompare(b.displayName || b.username || ''));
    else if (sort === 'notback') list.sort((a, b) => Number(!!a.followsYou) - Number(!!b.followsYou));
  } else if (!photoView) {
    if (sort === 'recent') {
      // Preserve X's bookmark order (most recently bookmarked first)
    } else if (sort === 'likes') list.sort((a, b) => (b.likes || 0) - (a.likes || 0));
    else {
      const dates = new Map(list.map(item => [item, new Date(item.date || 0).getTime()]));
      const order = sort === 'oldest' ? 1 : -1;
      list.sort((a, b) => order * (dates.get(a) - dates.get(b)));
    }
  }
  return list;
}

function isSelectable(item) {
  if (!item || item.classification === 'unresolved') return false;
  if (isFollowingType() && whitelist.has((item.username || item.id || '').toLowerCase())) return false;
  return true;
}

function updateSelectionUI() {
  const allItems = currentCache().items || [];
  const selectedTotal = allItems.filter(i => i.selected && isSelectable(i)).length;
  const filteredSelectable = cachedFiltered.filter(isSelectable);
  const filteredSelected = filteredSelectable.filter(i => i.selected).length;

  const cb = $('selectAllCheckbox');
  cb.disabled = !filteredSelectable.length;
  cb.checked = filteredSelectable.length > 0 && filteredSelected === filteredSelectable.length;
  cb.indeterminate = filteredSelected > 0 && filteredSelected < filteredSelectable.length;
  $('selectAllLabel').textContent = `${selectedTotal.toLocaleString()} of ${cachedFiltered.length.toLocaleString()}`;
  const tipEl = $('selectionTip');
  if (tipEl) tipEl.hidden = selectedTotal !== 1 || cachedFiltered.length < 2;

  const protEl = $('protectedCounter');
  if (isFollowingType()) {
    const protCount = allItems.filter(i => whitelist.has((i.username || i.id || '').toLowerCase())).length;
    protEl.textContent = `${protCount.toLocaleString()} protected`;
    protEl.hidden = protCount === 0;
  } else {
    protEl.hidden = true;
  }

  const cta = $('actionCta');
  cta.dataset.tone = 'danger';
  cta.disabled = !selectedTotal || cleanupRunning;
  cta.textContent = destructiveLabel(selectedTotal);

  const fCount = countActiveFilters();
  const badge = $('filterBadge');
  badge.textContent = String(fCount);
  badge.hidden = !fCount;
  $('filterToggle').classList.toggle('active', fCount > 0);
  renderActiveFilterChips();
}

function toggleItemSelection(item, index, shiftKey) {
  if (!isSelectable(item)) return;
  const nextVal = !item.selected;
  if (shiftKey && lastClickedIndex !== null && lastClickedIndex < cachedFiltered.length) {
    const start = Math.min(lastClickedIndex, index);
    const end = Math.max(lastClickedIndex, index);
    for (let i = start; i <= end; i++) {
      if (isSelectable(cachedFiltered[i])) cachedFiltered[i].selected = nextVal;
    }
  } else {
    item.selected = nextVal;
  }
  lastClickedIndex = index;
  if (nextVal && $('statusBar').dataset.state === 'done') collapseDoneBanner();
  updateRenderedSelection();
  updateSelectionUI();
  scheduleSessionSave();
}

function createRowElement(item, index) {
  const isFollow = item.type === 'account';
  const isMediaItem = item.mediaKind === 'photo' || item.mediaKind === 'video';
  const handleLower = (item.username || item.id || '').toLowerCase();
  const isProtected = isFollow && whitelist.has(handleLower);
  const selectable = isSelectable(item);
  const avatarUrl = safeMediaUrl(item.avatarUrl);
  const thumbUrl = safeMediaUrl(item.thumbUrl);

  const card = document.createElement('div');
  card.className = `row-card${isFollow ? ' account-row' : ''}${isMediaItem ? ' media-row' : ''}${item.selected && selectable ? ' selected' : ''}${isProtected ? ' protected' : ''}${!selectable && !isProtected ? ' unverified' : ''}`;
  card.setAttribute('role', 'option');
  card.setAttribute('aria-selected', item.selected && selectable ? 'true' : 'false');
  if (isProtected) card.title = 'Skipped during unfollow';
  card.tabIndex = 0;

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'row-check';
  cb.checked = !!(item.selected && selectable);
  cb.disabled = !selectable;
  cb.tabIndex = -1;
  cb.setAttribute('aria-label', isFollow ? `Select @${item.username}` : 'Select item');
  cb.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleItemSelection(item, index, e.shiftKey);
  });

  card.addEventListener('click', (e) => {
    if (e.target.closest('.row-hit')) return;
    toggleItemSelection(item, index, e.shiftKey);
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === ' ') {
      e.preventDefault();
      toggleItemSelection(item, index, e.shiftKey);
    }
  });

  card.appendChild(cb);

  if (isFollow) {
    const av = document.createElement('div');
    av.className = 'row-avatar';
    if (avatarUrl && !item.noAvatar) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = avatarUrl;
      img.addEventListener('error', () => { img.remove(); av.textContent = (item.displayName || item.username || '?').slice(0, 2); });
      av.appendChild(img);
    } else {
      av.textContent = (item.displayName || item.username || '?').slice(0, 2);
    }
    card.appendChild(av);
  } else if (isMediaItem) {
    const thumb = document.createElement('div');
    thumb.className = 'row-thumb';
    if (thumbUrl) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = thumbUrl;
      img.addEventListener('error', () => {
        img.remove();
        thumb.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-image"/></svg>';
      });
      thumb.appendChild(img);
    } else {
      thumb.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-image"/></svg>';
    }
    if (item.mediaKind === 'video') {
      const play = document.createElement('span');
      play.className = 'row-thumb-play';
      play.setAttribute('aria-hidden', 'true');
      play.textContent = '▶';
      thumb.appendChild(play);
    }
    card.appendChild(thumb);
  } else {
    const av = document.createElement('div');
    av.className = 'row-avatar post-avatar';
    const fallbackLetters = (item.author || activeAccount?.username || '?').slice(0, 2);
    if (avatarUrl) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = avatarUrl;
      img.addEventListener('error', () => { img.remove(); av.textContent = fallbackLetters; });
      av.appendChild(img);
    } else {
      av.textContent = fallbackLetters;
    }
    card.appendChild(av);
  }

  const body = document.createElement('div');
  body.className = 'row-body';

  if (isFollow) {
    const titleLine = document.createElement('div');
    titleLine.className = 'row-title-line';
    const disp = document.createElement('span');
    disp.className = 'row-display';
    disp.textContent = item.displayName || item.username;
    const hnd = document.createElement('span');
    hnd.className = 'row-handle-sub';
    hnd.textContent = `@${item.username}`;
    titleLine.append(disp, hnd);
    body.appendChild(titleLine);

    if (item.bio) {
      const bio = document.createElement('div');
      bio.className = 'row-bio';
      bio.textContent = item.bio;
      body.appendChild(bio);
    }

    const meta = document.createElement('div');
    meta.className = 'row-meta';
    if (item.followsYou) {
      const fy = document.createElement('span');
      fy.className = 'pill follows-you';
      fy.textContent = 'Follows you';
      meta.appendChild(fy);
    }
    if (isProtected) {
      const pr = document.createElement('span');
      pr.className = 'pill protected-pill';
      pr.textContent = 'Protected';
      pr.title = 'Skipped during unfollow';
      meta.appendChild(pr);
    }
    if (item.noAvatar) {
      const na = document.createElement('span');
      na.className = 'pill';
      na.textContent = 'No photo';
      meta.appendChild(na);
    }
    if (meta.childNodes.length) body.appendChild(meta);
  } else {
    const authorName = item.author || activeAccount?.username || '';
    const dateStr = formatItemDate(item.date);
    if (!isMediaItem && (authorName || dateStr)) {
      const byline = document.createElement('div');
      byline.className = 'row-byline';
      if (authorName) {
        const auth = document.createElement('span');
        auth.className = 'row-author';
        auth.textContent = `@${authorName}`;
        byline.appendChild(auth);
      }
      if (dateStr) {
        if (authorName) byline.append(document.createTextNode('·'));
        const dt = document.createElement('span');
        dt.textContent = dateStr;
        byline.appendChild(dt);
      }
      body.appendChild(byline);
    }

    const text = document.createElement('div');
    text.className = 'row-text';
    text.textContent = item.text || (item.mediaKind === 'photo' ? 'Photo post' : item.mediaKind === 'video' ? 'Video post' : '(No text content)');
    body.appendChild(text);

    const meta = document.createElement('div');
    meta.className = 'row-meta';
    const contextStr = item.type === 'reply'
      ? (item.replyingTo ? `Replying to ${item.replyingTo}` : 'Reply')
      : item.mediaKind === 'photo'
        ? [dateStr, `Photo · #${String(item.id || '').slice(-6)}`].filter(Boolean).join(' · ')
        : item.mediaKind === 'video'
          ? [dateStr, 'Video'].filter(Boolean).join(' · ')
          : '';
    if (contextStr) meta.append(document.createTextNode(contextStr));

    if (item.likes > 0 || $('minLikes').value !== '') {
      const lk = document.createElement('span');
      lk.className = 'row-likes';
      lk.textContent = `♥ ${(item.likes || 0).toLocaleString()}`;
      meta.appendChild(lk);
    }
    if (item.hasMedia && !isMediaItem) {
      const md = document.createElement('span');
      md.className = 'pill';
      md.textContent = 'Media';
      meta.appendChild(md);
    }
    if (meta.childNodes.length) body.appendChild(meta);
  }

  card.appendChild(body);

  // Separate hit targets (external link + whitelist shield on Following)
  const actions = document.createElement('div');
  actions.className = 'row-actions';
  const itemUrl = safeXUrl(item.url);
  if (itemUrl) {
    const link = document.createElement('a');
    link.className = 'row-hit';
    link.href = itemUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = 'Open on X';
    link.setAttribute('aria-label', 'Open on X');
    link.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-external"/></svg>';
    link.addEventListener('click', e => e.stopPropagation());
    actions.appendChild(link);
  }
  if (isFollow) {
    const shield = document.createElement('button');
    shield.type = 'button';
    shield.className = `row-hit${isProtected ? ' active' : ''}`;
    shield.title = isProtected ? 'Remove from never-unfollow whitelist' : 'Never unfollow (protect)';
    shield.setAttribute('aria-label', isProtected ? `Unprotect @${item.username}` : `Protect @${item.username} from unfollow`);
    shield.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-shield"/></svg>';
    shield.addEventListener('click', (e) => {
      e.stopPropagation();
      if (whitelist.has(handleLower)) whitelist.delete(handleLower);
      else whitelist.add(handleLower);
      saveWhitelist();
    });
    actions.appendChild(shield);
  }
  if (actions.childNodes.length) card.appendChild(actions);

  return card;
}

function renderVirtualWindow(appendOnly = false) {
  const win = $('virtualWindow');
  const total = cachedFiltered.length;

  $('emptyResults').hidden = total > 0 || viewMode === 'scanning';
  if (!total) {
    win.replaceChildren();
    if (viewMode !== 'scanning') {
      const hasAny = currentCache().items.length > 0;
      $('emptyResultsText').textContent = hasAny ? 'No matching items' : `No ${typeNoun(currentType, 2)} found yet`;
      $('emptyClearFilters').hidden = !hasAny;
    }
    return;
  }

  const targetCount = Math.min(total, renderedCount);
  if (appendOnly) {
    const existing = win.childElementCount;
    if (existing >= targetCount) return;
    const frag = document.createDocumentFragment();
    for (let i = existing; i < targetCount; i++) {
      frag.appendChild(createRowElement(cachedFiltered[i], i));
    }
    win.appendChild(frag);
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < targetCount; i++) {
    frag.appendChild(createRowElement(cachedFiltered[i], i));
  }
  win.replaceChildren(frag);
}

function updateRenderedSelection() {
  const rows = $('virtualWindow').children;
  for (let i = 0; i < rows.length; i++) {
    const item = cachedFiltered[i];
    const row = rows[i];
    const selected = !!(item?.selected && isSelectable(item));
    row.classList.toggle('selected', selected);
    row.setAttribute('aria-selected', String(selected));
    const checkbox = row.querySelector('.row-check');
    if (checkbox) checkbox.checked = selected;
  }
}

function refreshList() {
  cachedFiltered = computeFilteredAndSorted();
  lastClickedIndex = null;
  renderedCount = Math.max(RENDER_BATCH, Math.min(renderedCount, cachedFiltered.length || RENDER_BATCH));
  renderVirtualWindow(false);
  updateSelectionUI();
}

// === Scan Lifecycle ===

async function startScan() {
  if (jobStarting) return;
  const requestedType = currentType;
  const requestedScope = requestedType === 'media' ? selectedMediaScope() : selectedReplyScope();
  const requestedKeyword = $('prescanKeyword').value.trim();
  const requestedDatePreset = preDatePreset;
  jobStarting = true;
  ++accountProbe;
  try {
    await navigator.locks.request('xbc:job-start', { ifAvailable: true }, async lock => {
      if (!lock) {
        showError('Another X Bulk Clean job is starting. Try again in a moment.');
        return;
      }
      await pollInFlight;
      if (await otherJobRunning()) {
        showError('Another X Bulk Clean job is running in a different panel.');
        return;
      }
      showError('');
      activeTab = await findActiveXTab();
      if (cleanupRunning) {
        showError('A cleanup job is currently running. Stop it before starting a scan.');
        return;
      }
      if (activeScanType === requestedType) return;
      if (activeScanType && activeScanType !== requestedType) {
        await stopActiveScan(`Stopped to scan ${scanName(requestedType)} instead.`);
      }
      const detected = await detectAccount(activeTab);
      renderAccount(detected, !!activeTab);
      if (!activeTab || !activeAccount) {
        showError(detected?._status === 'error'
          ? 'Could not access the X tab. Reload x.com and try again.'
          : 'Open x.com and sign in before scanning.');
        return;
      }

      const type = requestedType;
      const scope = requestedScope;
      const cache = currentCache(type);
      cache.items = [];
      delete cache.restoredItemCount;
      delete cache.restoredSelectedIds;
      const profileStats = activeAccount?.stats || {};
      // Exact total for Following; approx upper bound for Posts + replies only; none for Tweets/Replies-only/Media/Reposts/Likes
      cache.estimatedTotal =
        type === 'unfollow' ? (profileStats.following ?? null)
          : (type === 'replies' && scope === 'all') ? (profileStats.posts ?? null)
            : null;
      cache.scannedAt = Date.now();
      cache.replyScope = type === 'replies' ? scope : cache.replyScope;
      if (type === 'media') cache.mediaScope = scope;
      cache.scanState = 'idle';

      // Carry over pre-scan filters cleanly
      if (currentType === type) {
        resetFilters();
        if (requestedKeyword && !(type === 'media' && scope === 'photo')) $('resultSearch').value = requestedKeyword;
        if (!isFollowingType(type) && !(type === 'media' && scope === 'photo') && requestedDatePreset !== 'all') {
          applyDatePreset(requestedDatePreset);
        }
      }

      const expectedOwner = activeAccount.username.toLowerCase();
      activeTab = await ensurePreviewPage(type, type === 'media' ? scope : null);
      const refreshed = await detectAccount(activeTab);
      if (!refreshed?.username || refreshed.username.toLowerCase() !== expectedOwner) {
        showError('The active X account changed or could not be verified. Try again.');
        return;
      }
      if (refreshed?.username) {
        renderAccount(refreshed, true);
        if (!cache.estimatedTotal) {
          const s = refreshed.stats || {};
          cache.estimatedTotal =
            type === 'unfollow' ? (s.following ?? null)
              : (type === 'replies' && scope === 'all') ? (s.posts ?? null)
                : null;
        }
      }
      await injectPostTagger();
      const res = await executeInTab(startPreviewScanner, [type, activeAccount, $('previewPerformance').checked, scope]);
      if (!res?.ok) {
        diag('scan_refused', { type, scope });
        showError(res?.error || 'Could not start scan.');
        return;
      }
      diag('scan_start', { type, scope });

      activeScanType = type;
      lastScannerType = type;
      previousScanTabId = activeTab.id;
      cache.stopReason = null;
      // A paused scan of another type was replaced in the tab, so it can't resume any more.
      for (const t of TYPES) if (t !== type && tabCache[t].scanState === 'paused') tabCache[t].scanState = 'stopped';
      pollMisses = 0;
      setAccountIssue('');
      await chrome.storage.local.set({
        activePreviewSession: { tabId: activeTab.id, type, replyScope: scope, account: activeAccount, startedAt: Date.now() }
      }).catch(() => {});

      const desc = scanProgressDescriptor(type, cache, 0);
      updateStatusBarUI({
        state: 'running',
        progressMode: desc.hasDeterminate ? 'determinate' : 'shimmer',
        percent: desc.pct,
        eyebrow: `Scanning ${type === 'unfollow' ? 'following' : typeNoun(type, 2)}`,
        countText: desc.countText,
        note: 'Keep the X tab open to continue scanning.',
        action: { text: 'Stop', variant: 'secondary' }
      });
      if (currentType === type) setView('scanning');
      else selectCategoryTab(currentType);
      startPolling();
    });
  } catch (_) {
    showError('Could not start the scan. Check that the X tab is open and try again.');
  } finally {
    jobStarting = false;
  }
}

async function pollLoop() {
  if (pollInFlight) return pollInFlight;
  pollInFlight = (async () => {
    try {
      await pollJob();
      await syncJobMark();
    } catch (_) {
      // A later poll can recover from transient storage or tab errors.
    } finally {
      pollInFlight = null;
    }
  })();
  return pollInFlight;
}

// Was the job lost from its X tab, or did the tab just not answer this time?
async function jobStatusInTab(globalName) {
  const liveTab = await chrome.tabs.get(activeTab.id).catch(() => null);
  if (!liveTab) return 'closed';
  if (!X_URL.test(liveTab.url || '')) return 'left';
  if (liveTab.status === 'loading') return 'loading';
  const present = await executeInTab(name => !!window[name], [globalName]);
  return present === false ? 'gone' : 'no_answer';
}

const TAB_LOST_REASON = {
  closed: 'The X tab was closed.',
  left: 'The X tab left x.com.',
  gone: 'The X tab was reloaded.'
};

async function pollJob() {
  if (!activeTab) return;

  if (cleanupRunning) {
    const state = await executeInTab(readCleanupState, [cleanupJob?.succeeded.size || 0]);
    if (!state) {
      const status = await jobStatusInTab('__xCleaner');
      if (status === 'loading') return;
      pollMisses++;
      // A closed tab is certain at once; a reload is confirmed over a few polls.
      if (status === 'closed' || status === 'left' || (status === 'gone' && pollMisses >= 3)) {
        await endInterruptedCleanup(TAB_LOST_REASON[status]);
        return;
      }
      if (pollMisses >= 8 && cleanupType === currentType) {
        setAccountIssue('Disconnected');
        updateStatusBarUI({
          state: 'stopped',
          progressMode: 'shimmer',
          eyebrow: 'Connection lost',
          countText: 'X tab is not responding',
          note: 'Keep the X tab open. Progress updates when it answers again.',
          noteWarn: true,
          subLink: 'Stop'
        });
      }
      return;
    }
    pollMisses = 0;
    setAccountIssue('');
    if (cleanupJob) {
      for (const id of state.newSucceeded || []) cleanupJob.succeeded.add(id);
      cleanupJob.lastCount = state.successCount || 0;
      cleanupJob.jobId = state.jobId;
    }
    cleanupPaused = !!state.paused;
    const count = state.successCount || 0;
    const total = state.totalTarget || 0;
    const verb = actionVerb(state.type, 'past');

    if (!state.running && (state.historyPersisted || state.historySaveError)) {
      cleanupRunning = false;
      cleanupPaused = false;
      clearInterval(pollTimer);
      pollTimer = null;
      await chrome.storage.local.remove(['activeAction', 'activeTabId', 'startTime']);

      diag('cleanup_end', {
        type: state.type, mode: state.mode, via: state.via, token: state.apiBearerSource, apiError: state.lastApiError,
        ok: count, failed: (state.failedItems || []).length, sec: Math.round((state.activeMs || 0) / 1000),
        issue: state.issue, saveError: state.historySaveError
      });
      const cache = tabCache[state.type];
      if (cache && state.mode === 'selected') {
        cache.items = cache.items.filter(item => !cleanupJob?.succeeded.has(item.id));
        cache.items.forEach(i => { i.selected = false; });
      }
      lastDoneResult = {
        jobId: state.jobId,
        type: state.type,
        succeeded: count,
        failedItems: state.failedItems || []
      };
      cleanupType = null;
      cleanupJob = null;
      renderDoneView();
      setView('done');
      await renderReviewBanner();
      scheduleSessionSave();
      return;
    }

    if (cleanupType === currentType) {
      const pct = total ? Math.min(100, Math.round((count / total) * 100)) : 0;
      const elapsedSec = Math.floor((state.activeMs || 0) / 1000);
      let etaPart = formatClock(elapsedSec);
      if (total && count >= 2 && !state.paused) {
        const rem = Math.max(0, total - count);
        const etaSec = Math.max(1, Math.round((state.activeMs / count) * rem / 1000));
        etaPart = `${formatClock(elapsedSec)} · ~${etaSec < 60 ? `${etaSec}s` : `${Math.floor(etaSec / 60)}m`} left`;
      } else if (state.paused) {
        etaPart = 'Paused';
      }
      const note = state.tabHidden
        ? 'X tab is in background — keep it visible for steady progress.'
        : 'Keep the X tab open until cleanup finishes.';
      updateStatusBarUI({
        state: state.paused ? 'paused' : 'running',
        progressMode: total ? 'determinate' : 'shimmer',
        percent: pct,
        eyebrow: state.paused ? 'Cleanup paused' : `${actionVerb(state.type, 'ing')} ${typeNoun(state.type, 2)}`,
        countText: total
          ? `${count.toLocaleString()} / ${total.toLocaleString()} ${verb} (${pct}%) · ${etaPart}`
          : `${count.toLocaleString()} ${verb} · ${etaPart}`,
        note,
        noteWarn: !!state.tabHidden,
        action: { text: state.paused ? 'Resume' : 'Pause', variant: state.paused ? 'primary' : 'secondary' },
        subLink: 'Stop'
      });
    }
    return;
  }

  if (!activeScanType) return;
  const cache = tabCache[activeScanType];
  const state = await executeInTab(readPreviewState, [cache.items.length]);
  if (!state) {
    const status = await jobStatusInTab('__xbcPreview');
    if (status === 'loading') return;
    pollMisses++;
    if (status === 'closed' || status === 'left' || (status === 'gone' && pollMisses >= 3)) {
      await endInterruptedScan(TAB_LOST_REASON[status]);
      return;
    }
    if (pollMisses >= 8 && activeScanType === currentType) {
      setAccountIssue('Disconnected');
      const desc = scanProgressDescriptor(activeScanType, cache, null);
      updateStatusBarUI({
        state: 'stopped',
        progressMode: desc.hasDeterminate ? 'determinate' : 'shimmer',
        percent: desc.pct,
        eyebrow: 'Connection lost',
        countText: desc.countText,
        note: 'X tab is not responding. Keep it open.',
        noteWarn: true,
        action: { text: 'Stop', variant: 'secondary' }
      });
    }
    return;
  }
  pollMisses = 0;

  if (state.estimatedTotal && (activeScanType === 'unfollow' || (activeScanType === 'replies' && cache.replyScope === 'all'))) {
    cache.estimatedTotal = state.estimatedTotal;
  }
  if (state.newItems?.length) {
    cache.items.push(...state.newItems);
    cache.scannedAt = Date.now();
    updateTabBadges();
    if (activeScanType === currentType) refreshList();
    scheduleSessionSave();
  }

  const isRunning = state.running && !state.paused;
  const isPaused = state.running && state.paused;
  const isDone = !state.running && state.done;
  const isStopped = !state.running && !state.done;

  const count = cache.items.length;
  const noun = typeNoun(activeScanType, count);
  const elapsedSec = Math.max(0, Math.floor((Date.now() - (state.startedAt || Date.now())) / 1000));
  const desc = scanProgressDescriptor(activeScanType, cache, elapsedSec);

  if (isRunning) {
    cache.scanState = 'idle';
    if (activeScanType === currentType) {
      let note = 'Keep the X tab open to continue scanning.';
      let noteWarn = false;
      if (state.rateLimitSec > 0) {
        note = `Rate limited by X — waiting ${state.rateLimitSec}s…`;
        noteWarn = true;
        setAccountIssue('Rate limited');
      } else if (state.tabHidden) {
        note = 'X tab is in background — scanning may pause.';
        noteWarn = true;
        setAccountIssue('');
      } else {
        setAccountIssue('');
      }
      updateStatusBarUI({
        state: 'running',
        progressMode: desc.hasDeterminate ? 'determinate' : 'shimmer',
        percent: desc.pct,
        eyebrow: `Scanning ${activeScanType === 'unfollow' ? 'following' : typeNoun(activeScanType, 2)}`,
        countText: desc.countText,
        note,
        noteWarn,
        action: { text: 'Stop', variant: 'secondary' }
      });
    }
  } else if (isPaused) {
    cache.scanState = 'paused';
    activeScanType = null;
    clearInterval(pollTimer);
    pollTimer = null;
    setAccountIssue('');
    if (state.type === currentType) {
      renderCachedStatusBar(cache);
      setView('paused');
    }
    scheduleSessionSave();
  } else if (isStopped) {
    cache.scanState = 'stopped';
    activeScanType = null;
    clearInterval(pollTimer);
    pollTimer = null;
    setAccountIssue('');
    diag('scan_end', { type: state.type, result: 'stopped', layout: state.layout, items: cache.items.length, sec: elapsedSec, issue: state.issue });
    if (state.layout === 'new' && state.issue && !/stopped by user/i.test(state.issue)) showError(state.issue);
    if (state.type === currentType) {
      renderCachedStatusBar(cache);
      setView('stopped');
    }
    scheduleSessionSave();
  } else if (isDone) {
    cache.scanState = 'done';
    cache.scanDurationSec = elapsedSec;
    const finishedType = activeScanType;
    activeScanType = null;
    clearInterval(pollTimer);
    pollTimer = null;
    setAccountIssue('');
    await chrome.storage.local.remove(['activePreviewSession']);
    diag('scan_end', { type: finishedType, result: 'done', layout: state.layout, items: cache.items.length, sec: elapsedSec, postDataMissing: state.nlTagsMissing || undefined });
    if (state.layout === 'new' && state.nlTagsMissing && (finishedType === 'replies' || finishedType === 'tweets')) showError(NEW_LAYOUT_REPLIES_NOTE);
    if (finishedType === currentType) {
      showDoneBanner(finishedType, cache, true);
      setView('review');
    }
    scheduleSessionSave();
  }
}

function startPolling() {
  clearInterval(pollTimer);
  pollLoop();
  pollTimer = setInterval(pollLoop, 800);
}

async function resetCurrentScan() {
  // Clearing this type's list must not touch a scan or cleanup running for another type.
  const busyElsewhere = cleanupRunning || (activeScanType && activeScanType !== currentType);
  if (!busyElsewhere) {
    clearInterval(pollTimer);
    pollTimer = null;
    await pollInFlight;
    activeScanType = null;
    setAccountIssue('');
    await executeInTab(controlPreviewScanner, ['reset', currentType]);
    await chrome.storage.local.remove(['activePreviewSession']);
  }
  const cache = currentCache();
  cache.scanState = 'idle';
  cache.stopReason = null;
  setView('idle');
  scheduleSessionSave();
  await syncJobMark();
}

function scanName(type) {
  return type === 'unfollow' ? 'following' : typeNoun(type, 2);
}

// One scan at a time: the X tab can only be on one page. Stops the running scan, keeps what
// it found, and notes why it stopped.
async function stopActiveScan(reason) {
  const type = activeScanType;
  if (!type) return;
  await executeInTab(controlPreviewScanner, ['stop', type]);
  await pollInFlight;
  await pollLoop(); // collects the last items and marks the scan stopped
  if (activeScanType === type) {
    clearInterval(pollTimer);
    pollTimer = null;
    activeScanType = null;
    tabCache[type].scanState = 'stopped';
  }
  tabCache[type].stopReason = reason;
  jobMarkKey = null; // the next job marks the tab again
  scheduleSessionSave();
}

async function endInterruptedScan(reason) {
  const type = activeScanType;
  const cache = tabCache[type];
  clearInterval(pollTimer);
  pollTimer = null;
  activeScanType = null;
  lastScannerType = null;
  setAccountIssue('');
  cache.scanState = 'stopped';
  cache.stopReason = reason;
  await chrome.storage.local.remove(['activePreviewSession']);
  diag('scan_end', { type, result: 'interrupted', items: cache.items.length, issue: reason });
  if (type === currentType) {
    renderCachedStatusBar(cache);
    setView('stopped');
  }
  scheduleSessionSave();
}

// The cleanup's tab is gone, so the worker can't report back. Finish the job in the panel from
// what it already saw. The worker saves progress to History as it goes.
async function endInterruptedCleanup(reason) {
  const job = cleanupJob || { type: cleanupType, mode: 'all', items: [], succeeded: new Set() };
  cleanupRunning = false;
  cleanupPaused = false;
  clearInterval(pollTimer);
  pollTimer = null;
  setAccountIssue('');
  await chrome.storage.local.remove(['activeAction', 'activeTabId', 'startTime']);
  const failedItems = job.mode === 'selected' ? job.items.filter(item => !job.succeeded.has(item.id)) : [];
  const succeeded = Math.max(job.succeeded.size, job.lastCount || 0);
  diag('cleanup_end', { type: job.type, mode: job.mode, ok: succeeded, failed: failedItems.length, issue: reason });
  const cache = tabCache[job.type];
  if (cache && job.succeeded.size) {
    cache.items = cache.items.filter(item => !job.succeeded.has(item.id));
    updateTabBadges();
  }
  lastDoneResult = { jobId: job.jobId, type: job.type, succeeded, failedItems, interrupted: reason };
  cleanupType = null;
  cleanupJob = null;
  renderDoneView();
  setView('done');
  scheduleSessionSave();
}

async function handleStatusAction() {
  if (cleanupRunning && cleanupType === currentType) {
    await executeInTab(controlCleanupWorker, [cleanupPaused ? 'resume' : 'pause']);
    await pollLoop();
    return;
  }
  if (viewMode === 'scanning') {
    await executeInTab(controlPreviewScanner, ['stop', activeScanType]);
    await pollLoop();
    return;
  }
  if (viewMode === 'paused' || viewMode === 'stopped') {
    if (cleanupRunning) {
      showError('A cleanup job is currently running. Stop it before starting a scan.');
      return;
    }
    // Only the scanner still loaded in the X tab can pick up where it left off.
    if (!currentCache().stopReason && lastScannerType === currentType && !activeScanType) {
      await injectPostTagger();
      const res = await executeInTab(controlPreviewScanner, ['resume', currentType]);
      if (res) {
        activeScanType = currentType;
        setView('scanning');
        startPolling();
        return;
      }
    }
    await startScan();
    return;
  }
  // 'review' / 'done' -> New scan
  await resetCurrentScan();
}

async function handleStatusSubLink() {
  if (cleanupRunning && cleanupType === currentType) {
    await executeInTab(controlCleanupWorker, ['stop']);
    await pollLoop();
    return;
  }
  await resetCurrentScan();
}

// === Done Summary View ===

function renderDoneView() {
  if (!lastDoneResult) return;
  const { type, succeeded, failedItems, interrupted } = lastDoneResult;
  const failed = (failedItems || []).length;
  const verb = actionVerb(type, 'past');
  if (interrupted) {
    $('doneTitle').textContent = 'Cleanup stopped early';
    $('doneSummary').textContent = `${succeeded.toLocaleString()} ${typeNoun(type, succeeded)} ${verb}`
      + `${failed ? `, ${failed.toLocaleString()} not done` : ''}. ${interrupted}`
      + `${succeeded ? ' What was done is saved in History.' : ''}`;
  } else {
    $('doneTitle').textContent = failed ? 'Cleanup finished with some skipped' : 'Cleanup complete';
    $('doneSummary').textContent = failed
      ? `${succeeded.toLocaleString()} ${verb}, ${failed.toLocaleString()} failed`
      : `${succeeded.toLocaleString()} ${typeNoun(type, succeeded)} ${verb}`;
  }
  $('doneIcon').classList.toggle('has-failures', failed > 0 || !!interrupted);
  $('doneRetryFailed').hidden = failed === 0;
  if (failed > 0) $('doneRetryText').textContent = `Retry ${failed.toLocaleString()} ${interrupted ? 'not done' : 'failed'}`;
}

// === CSV Export Helpers ===

function safeXUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value, 'https://x.com');
    return url.protocol === 'https:' && ['x.com', 'twitter.com'].includes(url.hostname) && !url.username && !url.password ? url.href : '';
  } catch (_) { return ''; }
}

function safeMediaUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['pbs.twimg.com', 'abs.twimg.com', 'video.twimg.com', 'x.com', 'twitter.com'].includes(url.hostname) && !url.username && !url.password ? url.href : '';
  } catch (_) { return ''; }
}

function csvEscape(value) {
  let text = value == null ? '' : String(value);
  // Spreadsheet apps treat formula-like CSV cells as executable expressions.
  if (typeof value === 'string' && /^(?:[\t\r\n]|\s*[=+\-@])/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadItemsCsv(items, type, prefix = 'backup') {
  if (!items.length) return;
  const headers = ['Type', 'Date', 'Content', 'Author/Username', 'Display Name', 'Likes', 'URL'];
  const lines = [headers.join(',')];
  for (const item of items) {
    const fullUrl = item.url?.startsWith('/') ? `https://x.com${item.url}` : item.url || '';
    lines.push([
      item.type || type,
      item.date || '',
      item.type === 'account' ? (item.bio || '') : (item.text || ''),
      item.username || item.author || '',
      item.displayName || '',
      item.likes ?? 0,
      fullUrl
    ].map(csvEscape).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `x_bulk_clean_${prefix}_${type}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function downloadLastJobCsv() {
  if (!lastDoneResult?.jobId) return;
  const stored = await chrome.storage.local.get([`job_${lastDoneResult.jobId}`]);
  const job = stored[`job_${lastDoneResult.jobId}`];
  if (!job?.backup) return;
  const rows = [['Type', 'Date', 'Content', 'Author/Username', 'Display Name', 'URL', 'Action', 'Action Date']];
  const addPost = (t, item) => rows.push([t, item.date || '', item.text || '', item.author || '', '', item.url || '', item.action || '', item.actionAt || '']);
  const addUser = (t, item) => rows.push([t, item.actionAt || '', '', item.username || '', item.displayName || '', item.profileUrl || '', item.action || '', item.actionAt || '']);
  (job.backup.tweets || []).forEach(i => addPost('Deleted tweet', i));
  (job.backup.replies || []).forEach(i => addPost('Deleted reply', i));
  (job.backup.media || []).forEach(i => addPost(i.mediaKind === 'video' ? 'Deleted video' : 'Deleted photo', i));
  (job.backup.unliked || []).forEach(i => addPost('Unliked post', i));
  (job.backup.unbookmarked || []).forEach(i => addPost('Removed bookmark', i));
  (job.backup.unreposted || []).forEach(i => addPost('Removed repost', i));
  (job.backup.unfollows || []).forEach(i => addUser('Unfollowed', i));
  const csv = rows.map(r => r.map(csvEscape).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `x_bulk_clean_report_${job.action || 'job'}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// === Bottom Sheet Confirmation ===

function syncSheetConfirmButton() {
  if (!requireTypedDelete) {
    $('sheetConfirm').disabled = false;
    return;
  }
  $('sheetConfirm').disabled = ($('deleteConfirmInput').value || '').trim() !== 'DELETE';
}

function syncSpeedHint() {
  const hint = $('speedHint');
  if (!hint) return;
  const isFast = selectedSpeed() === 'fast';
  hint.classList.toggle('warn', isFast);
  hint.textContent = isFast
    ? 'Fast uses shorter delays — higher X rate-limit risk.'
    : 'Safe: steady pacing · Fast: higher rate-limit risk';
}

function openConfirmSheet(mode) {
  if (jobStarting || cleanupRunning || !activeAccount?.username) return;
  const type = mode === 'retry' && lastDoneResult ? lastDoneResult.type : currentType;
  sheetContext = {
    mode, type, owner: activeAccount.username.toLowerCase(),
    scope: type === 'media' ? (mode === 'bulkAll' ? selectedMediaScope() : currentCache('media').mediaScope) : currentCache(type).replyScope
  };
  const perm = isPermanentType(type);
  $('deleteConfirmInput').value = '';
  $('sheetBackupCheck').checked = defaultAutoCsv;
  const speedRadio = document.querySelector(`input[name="cleanupSpeed"][value="${defaultCleanupSpeed}"]`);
  if (speedRadio) speedRadio.checked = true;
  syncSpeedHint();

  const confirmBtn = $('sheetConfirm');
  confirmBtn.dataset.tone = 'danger';
  $('sheetAccount').textContent = `@${activeAccount?.username || 'unknown'}`;

  if (mode === 'bulkAll') {
    requireTypedDelete = true;
    $('sheetTitle').textContent = `${actionVerb(type)} all ${typeNoun(type, 2)}?`;
    $('sheetDesc').textContent = perm
      ? 'Permanent deletion — scrolls your profile and deletes items without preview. Deleted posts cannot be restored from X.'
      : 'Scrolls your list and removes items without preview. X has no bulk undo — scan first if you want a CSV backup.';
    $('sheetCount').textContent = `All ${typeNoun(type, 2)}`;
    $('sheetBackupOption').hidden = true;
    $('typedConfirmBox').hidden = false;
    confirmBtn.textContent = `${actionVerb(type)} all`;
    syncSheetConfirmButton();
    $('confirmSheet').showModal();
    return;
  }

  const targetItems = mode === 'retry'
    ? (lastDoneResult?.failedItems || [])
    : currentCache(type).items.filter(i => i.selected && isSelectable(i));
  if (!targetItems.length) return;
  sheetContext.items = targetItems.slice();

  const selectableCount = currentCache(type).items.filter(isSelectable).length;
  requireTypedDelete = perm && (targetItems.length >= 25 || (targetItems.length === selectableCount && selectableCount >= 10));

  $('sheetTitle').textContent = `${destructiveLabel(targetItems.length, type)}?`;
  $('sheetDesc').textContent = perm
    ? 'Permanent deletion — deleted posts cannot be restored from X. Your CSV backup keeps a local copy.'
    : isFollowingType(type)
      ? 'X has no bulk undo. Your CSV backup saves profile links so you can re-follow accounts manually if needed.'
      : 'X has no bulk undo. Your CSV backup saves post links so you can re-add items manually if needed.';
  $('sheetCount').textContent = `${targetItems.length.toLocaleString()} ${typeNoun(type, targetItems.length)}`;
  $('sheetBackupOption').hidden = false;
  $('typedConfirmBox').hidden = !requireTypedDelete;
  confirmBtn.textContent = destructiveLabel(targetItems.length, type);
  syncSheetConfirmButton();
  $('confirmSheet').showModal();
}

async function startConfirmedCleanup() {
  if (jobStarting || !sheetContext || !$('confirmSheet').open) return;
  const confirmed = sheetContext;
  jobStarting = true;
  ++accountProbe;
  try {
    await navigator.locks.request('xbc:job-start', { ifAvailable: true }, async lock => {
      if (!lock) {
        showError('Another X Bulk Clean job is starting. Try again in a moment.');
        return;
      }
      await pollInFlight;
      if (await otherJobRunning()) {
        showError('Another X Bulk Clean job is running in a different panel.');
        return;
      }
      if (requireTypedDelete && ($('deleteConfirmInput').value || '').trim() !== 'DELETE') return;
      if (cleanupRunning || !activeAccount?.username || cacheOwner !== activeAccount.username.toLowerCase()) return;
      const expectedOwner = confirmed.owner;
      if (expectedOwner !== cacheOwner) return;
      const speed = selectedSpeed();
      const downloadFirst = $('sheetBackupCheck').checked;
      const { mode, type } = confirmed;
      const targetItems = confirmed.items || [];

      $('confirmSheet').close('confirm');
      showError('');

      if (mode !== 'bulkAll' && !targetItems.length) return;
      if (mode !== 'bulkAll' && downloadFirst) {
        downloadItemsCsv(targetItems, type, 'backup');
      }

      activeTab = await findActiveXTab();
      const currentAccount = await detectAccount(activeTab);
      if (!currentAccount?.username || currentAccount.username.toLowerCase() !== expectedOwner) {
        showError(currentAccount?._status === 'error'
          ? 'Could not access the X tab. Reload x.com and try again.'
          : 'The active X account changed. Switch back to the original account first.');
        return;
      }

      if (activeScanType) await stopActiveScan('Stopped so the cleanup could run.');
      await chrome.storage.local.remove(['activePreviewSession']);
      const activeScope = confirmed.scope || (type === 'media' ? 'photo' : 'fast');
      activeTab = await ensurePreviewPage(type, type === 'media' ? activeScope : null);
      const verifiedAccount = await detectAccount(activeTab);
      if (!verifiedAccount?.username || verifiedAccount.username.toLowerCase() !== expectedOwner) {
        showError('The active X account changed or could not be verified. Try again.');
        return;
      }

      const action =
        type === 'replies' ? 'deleteReplies'
          : type === 'media' ? 'deleteMedia'
            : type === 'likes' ? 'unlike'
              : type === 'bookmarks' ? 'unbookmark'
                : type === 'reposts' ? 'unrepost'
                  : type === 'unfollow' ? 'bulkUnfollow'
                    : 'delete';
      await chrome.storage.local.set({ activeAction: action, activeTabId: activeTab.id, startTime: Date.now() });

      const res = await executeInTab(runCleanupWorker, [
        mode === 'bulkAll' ? 'all' : 'selected',
        type,
        targetItems,
        activeAccount,
        $('previewPerformance').checked,
        activeScope,
        speed,
        Array.from(whitelist)
      ]);

      const jobMode = mode === 'bulkAll' ? 'all' : 'selected';
      if (!res?.ok) {
        await chrome.storage.local.remove(['activeAction', 'activeTabId', 'startTime']);
        diag('cleanup_refused', { type, mode: jobMode, items: targetItems.length });
        showError(res?.error || 'Could not start cleanup.');
        return;
      }
      diag('cleanup_start', { type, mode: jobMode, retry: mode === 'retry' || undefined, items: targetItems.length, speed });

      cleanupRunning = true;
      lastScannerType = null;
      cleanupPaused = false;
      cleanupType = type;
      cleanupJob = { type, mode: jobMode, items: jobMode === 'selected' ? targetItems : [], succeeded: new Set() };
      pollMisses = 0;
      setView('deleting');
      startPolling();
    });
  } catch (_) {
    showError('Could not start the cleanup. Check that the X tab is open and try again.');
  } finally {
    jobStarting = false;
  }
}

// === CWS Review Banner ===

async function renderReviewBanner() {
  const banner = $('reviewBanner');
  if (!banner) return;
  const stored = await chrome.storage.local.get(['jobHistory', 'reviewPromptStatus']);
  if (stored.reviewPromptStatus) { banner.hidden = true; return; }
  const history = Array.isArray(stored.jobHistory) ? stored.jobHistory : [];
  const latest = history[0];
  if (!latest || latest.status === 'rate_limited' || latest.status === 'interrupted') { banner.hidden = true; return; }
  const totalCleaned = history
    .filter(j => j && (j.status === 'completed' || j.status === 'stopped'))
    .reduce((sum, j) => sum + (Number(j.total) || 0), 0);
  if (totalCleaned < 5) { banner.hidden = true; return; }
  $('reviewBannerCopy').textContent =
    `Cleaned ${totalCleaned.toLocaleString()} items locally for free. X Bulk Clean is open source — a quick review helps others find it.`;
  banner.hidden = false;
}

// === Theme Switch (System / Light / Dark via <meta name="color-scheme">) ===

const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

function currentStoredTheme() {
  try {
    const v = localStorage.getItem('color-scheme');
    return (v === 'light' || v === 'dark') ? v : 'system';
  } catch (_) {
    return 'system';
  }
}

function applyThemeMode(mode) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const normalized = (mode === 'light' || mode === 'dark') ? mode : 'system';
  if (meta) meta.content = normalized === 'system' ? 'light dark' : normalized;
  try {
    if (normalized === 'system') localStorage.removeItem('color-scheme');
    else localStorage.setItem('color-scheme', normalized);
  } catch (_) {}
  syncThemeUI(normalized);
}

function syncThemeUI(mode = currentStoredTheme()) {
  const radio = document.querySelector(`input[name="themeMode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  const sysLabel = darkMedia.matches ? 'dark' : 'light';
  const hint = $('themeSystemHint');
  if (hint) hint.textContent = mode === 'system' ? `Following OS (${sysLabel})` : `OS is ${sysLabel}`;
}

// === Bootstrap ===

async function syncAccountStatus(fromRetry = false) {
  if (cleanupRunning || activeScanType || jobStarting) return;
  const probe = ++accountProbe;
  if (!fromRetry) clearAccountRetry();
  const tab = await findActiveXTab();
  const account = tab ? await detectAccount(tab) : null;
  if (probe !== accountProbe || cleanupRunning || activeScanType || jobStarting) return;
  activeTab = tab;
  if (lastScannerType && activeTab?.id !== previousScanTabId) lastScannerType = null;
  renderAccount(account, !!tab);
}

async function initialize() {
  await loadDiagSalt();
  diag('panel_open', { version: chrome.runtime.getManifest?.().version });
  await loadWhitelist();
  await restoreSession();

  // A job keeps running in its own X tab while the panel is closed. Reopen on that tab, not
  // whichever X tab happens to be in front.
  const jobRefs = await chrome.storage.local.get(['activeTabId', 'activePreviewSession']);
  const jobTabId = jobRefs.activeTabId ?? jobRefs.activePreviewSession?.tabId;
  const jobTab = jobTabId != null ? await chrome.tabs.get(jobTabId).catch(() => null) : null;
  activeTab = jobTab?.url && X_URL.test(jobTab.url) ? jobTab : await findActiveXTab();
  const detected = activeTab ? await detectAccount(activeTab) : null;
  renderAccount(detected, !!activeTab);

  const settings = await chrome.storage.local.get(['performanceMode', 'defaultAutoCsv', 'defaultSpeed', 'activeAction', 'lastSeenSettingsVersion', 'lastSeenChangelogVersion']);
  $('previewPerformance').checked = settings.performanceMode ?? true;
  defaultAutoCsv = settings.defaultAutoCsv ?? true;
  $('defaultAutoCsv').checked = defaultAutoCsv;
  defaultCleanupSpeed = settings.defaultSpeed === 'fast' ? 'fast' : 'safe';
  const defSpeedRadio = document.querySelector(`input[name="defaultSpeed"][value="${defaultCleanupSpeed}"]`);
  if (defSpeedRadio) defSpeedRadio.checked = true;

  const currentVer = chrome.runtime.getManifest?.().version || '1.8.2';
  const hasNewSettings = settings.lastSeenSettingsVersion !== currentVer;
  const hasNewChangelog = settings.lastSeenChangelogVersion !== currentVer;
  $('settingsNewDot').hidden = !hasNewSettings;
  $('changelogNewPill').hidden = !hasNewChangelog;
  await renderReviewBanner();

  if (settings.activeAction && activeTab) {
    const cleanup = await executeInTab(readCleanupState, [0, true]);
    if (cleanup && activeAccount?.username && (!cleanup.account || cleanup.account.username?.toLowerCase() === cacheOwner)) {
      cleanupRunning = true;
      cleanupType = cleanup.type || currentType;
      cleanupJob = {
        type: cleanupType,
        mode: cleanup.mode || 'all',
        items: cleanup.mode === 'selected' ? (cleanup.targetItems?.length ? cleanup.targetItems : currentCache(cleanupType).items.filter(i => i.selected)) : [],
        succeeded: new Set()
      };
      selectCategoryTab(cleanupType);
      setView('deleting');
      startPolling();
      return;
    }
    await chrome.storage.local.remove(['activeAction', 'activeTabId', 'startTime']);
  }

  if (activeTab) {
    const state = await executeInTab(readPreviewState, [0]);
    if (state?.account?.username?.toLowerCase() === cacheOwner && activeAccount?.username) {
      const c = tabCache[state.type] || tabCache.tweets;
      lastScannerType = state.type;
      previousScanTabId = activeTab.id;
      const selectedIds = new Set(c.items.filter(item => item.selected).map(item => item.id).concat(c.restoredSelectedIds || []));
      c.items = state.newItems || [];
      for (const item of c.items) item.selected = selectedIds.has(item.id);
      if (c.restoredItemCount != null) c.stopReason = null;
      delete c.restoredItemCount;
      delete c.restoredSelectedIds;
      c.estimatedTotal = state.estimatedTotal ?? c.estimatedTotal;
      c.scannedAt = Date.now();
      if (state.type === 'media') c.mediaScope = state.replyScope === 'video' ? 'video' : 'photo';
      else c.replyScope = state.replyScope || 'fast';
      if (state.running && !state.paused) {
        activeScanType = state.type;
        c.scanState = 'idle';
        selectCategoryTab(state.type);
        setView('scanning');
        startPolling();
        return;
      }
      c.scanState = state.done ? 'done' : state.paused ? 'paused' : 'stopped';
      selectCategoryTab(state.type);
      return;
    }
  }

  selectCategoryTab(currentType);
}

document.addEventListener('DOMContentLoaded', () => {
  // Theme selector
  syncThemeUI();
  document.querySelectorAll('input[name="themeMode"]').forEach(r => {
    r.addEventListener('change', () => applyThemeMode(r.value));
  });
  darkMedia.addEventListener('change', () => syncThemeUI());
  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme' || e.key === null) syncThemeUI();
  });

  // Header & Settings
  $('openHistory').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('openSettingsBtn').addEventListener('click', () => (settingsOpen ? closeSettings() : openSettings()));
  $('settingsBackBtn').addEventListener('click', closeSettings);
  $('openXButton').addEventListener('click', openX);
  $('recheckAccountBtn').addEventListener('click', async () => {
    const btn = $('recheckAccountBtn');
    btn.disabled = true;
    await syncAccountStatus(false);
    btn.disabled = false;
  });
  $('previewPerformance').addEventListener('change', () => {
    chrome.storage.local.set({ performanceMode: $('previewPerformance').checked });
  });
  $('defaultAutoCsv').addEventListener('change', () => {
    defaultAutoCsv = $('defaultAutoCsv').checked;
    chrome.storage.local.set({ defaultAutoCsv });
  });
  document.querySelectorAll('input[name="defaultSpeed"]').forEach(r => {
    r.addEventListener('change', () => {
      defaultCleanupSpeed = r.value === 'fast' ? 'fast' : 'safe';
      chrome.storage.local.set({ defaultSpeed: defaultCleanupSpeed });
    });
  });
  $('settingsRateLink').addEventListener('click', () => {
    chrome.storage.local.set({ reviewPromptStatus: 'clicked' });
    $('reviewBanner').hidden = true;
  });
  $('settingsChangelogLink').addEventListener('click', () => {
    const ver = chrome.runtime.getManifest?.().version || '1.8.2';
    chrome.storage.local.set({ lastSeenChangelogVersion: ver, lastSeenSettingsVersion: ver });
    $('changelogNewPill').hidden = true;
    $('settingsNewDot').hidden = true;
  });
  $('reviewBannerLink').addEventListener('click', () => {
    chrome.storage.local.set({ reviewPromptStatus: 'clicked' });
    $('reviewBanner').hidden = true;
  });
  $('reviewBannerDismiss').addEventListener('click', () => {
    chrome.storage.local.set({ reviewPromptStatus: 'dismissed' });
    $('reviewBanner').hidden = true;
  });

  // Whitelist add
  const addWhitelistHandle = () => {
    const raw = ($('whitelistInput').value || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,15}$/.test(raw)) return;
    whitelist.add(raw);
    $('whitelistInput').value = '';
    saveWhitelist();
  };
  $('whitelistAddBtn').addEventListener('click', addWhitelistHandle);
  $('whitelistInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addWhitelistHandle(); } });

  // Category tabs + keyboard navigation
  const tabs = Array.from(document.querySelectorAll('#categoryTabs [role="tab"]'));
  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => selectCategoryTab(tab.dataset.type));
    tab.addEventListener('keydown', (e) => {
      let next = null;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next !== null) { e.preventDefault(); selectCategoryTab(tabs[next].dataset.type, true); }
    });
  });

  $('returnToActiveTab').addEventListener('click', () => {
    const target = cleanupRunning ? cleanupType : activeScanType;
    if (target) selectCategoryTab(target);
  });

  // Tab bar overflow scroll buttons & observers
  const tabListEl = $('categoryTabs');
  $('tabsScrollLeft').addEventListener('click', () => tabListEl.scrollBy({ left: -140, behavior: 'smooth' }));
  $('tabsScrollRight').addEventListener('click', () => tabListEl.scrollBy({ left: 140, behavior: 'smooth' }));
  tabListEl.addEventListener('scroll', updateTabOverflow, { passive: true });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateTabOverflow).observe(tabListEl);
  window.addEventListener('resize', updateTabOverflow, { passive: true });
  requestAnimationFrame(updateTabOverflow);

  // Idle controls
  document.querySelectorAll('input[name="replyScope"]').forEach(r => r.addEventListener('change', syncIdleViewForType));
  document.querySelectorAll('input[name="mediaScope"]').forEach(r => r.addEventListener('change', syncIdleViewForType));
  document.querySelectorAll('#prescanDateChips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      preDatePreset = chip.dataset.prePreset;
      document.querySelectorAll('#prescanDateChips .chip').forEach(c => c.setAttribute('aria-pressed', c === chip ? 'true' : 'false'));
    });
  });
  $('openCachedScan').addEventListener('click', () => {
    const c = currentCache();
    if (!c.items.length) return;
    if (c.scanState === 'idle') c.scanState = 'done';
    renderCachedStatusBar(c);
    setView(c.scanState === 'done' ? 'review' : c.scanState);
  });
  $('startScan').addEventListener('click', startScan);
  $('startBulkAll').addEventListener('click', () => openConfirmSheet('bulkAll'));

  // Report a problem: 1) copy diagnostics, 2) open the issue form, 3) paste.
  const markReportStep = (stepId, done, label = null) => {
    const step = $(stepId);
    step.classList.toggle('done', done);
    step.querySelector('.step-btn use')?.setAttribute('href', done ? '#i-check-circle' : (stepId === 'reportStepCopy' ? '#i-copy' : '#i-external'));
    if (label) step.querySelector('.step-btn span').textContent = label;
  };
  $('copyDiagnosticsBtn').addEventListener('click', async () => {
    try {
      const report = await buildDiagnosticsReport();
      await navigator.clipboard.writeText(report);
      markReportStep('reportStepCopy', true, 'Copied');
    } catch (_) {
      markReportStep('reportStepCopy', false, 'Try again');
    }
  });
  $('openIssueBtn').addEventListener('click', () => markReportStep('reportStepOpen', true));

  // Clear local data (job history + whitelist + cached scans)
  $('openClearDataBtn').addEventListener('click', () => $('clearDataDialog').showModal());
  $('clearDataCancel').addEventListener('click', () => $('clearDataDialog').close('cancel'));
  $('clearDataDialog').addEventListener('close', () => { $('clearDataDialog').returnValue = ''; });
  $('clearDataConfirm').addEventListener('click', async () => {
    $('clearDataDialog').close('confirm');
    if (cleanupRunning || activeScanType || jobStarting) {
      showError('Stop the active job before clearing local data.');
      return;
    }
    jobStarting = true;
    ++accountProbe;
    try {
      await navigator.locks.request('xbc:job-start', { ifAvailable: true }, async lock => {
        if (!lock || await otherJobRunning()) {
          showError('Stop the active job before clearing local data.');
          return;
        }
        clearTimeout(saveSessionTimer);
        await sessionSaveChain;
        await diagWrite;
        await executeInTab(controlPreviewScanner, ['reset']);
        lastScannerType = null;
        const stored = await chrome.storage.local.get(['jobHistory']);
        const hist = Array.isArray(stored.jobHistory) ? stored.jobHistory : [];
        const jobKeys = hist.map(j => `job_${j.id}`);
        if (jobKeys.length) await chrome.storage.local.remove(jobKeys);
        await chrome.storage.local.set({ jobHistory: [], unfollowWhitelist: [] });
        await chrome.storage.local.remove([DIAG_KEY, DIAG_SALT_KEY, 'activePreviewSession']);
        diagSalt = '';
        lastDiagDetect = '';
        whitelist.clear();
        renderWhitelistTags();
        tabCache = emptyTabCache();
        profileMetaCache = {};
        lastDoneResult = null;
        cachedFiltered = [];
        setView('idle');
        await chrome.storage.session.remove([SESSION_KEY]);
        updateTabBadges();
        await renderReviewBanner();
      });
    } catch (_) {
      showError('Could not clear local data. Try again.');
    } finally {
      jobStarting = false;
    }
  });

  // Status bar actions
  $('statusActionBtn').addEventListener('click', handleStatusAction);
  $('statusSubLink').addEventListener('click', handleStatusSubLink);

  // Tri-state Select All & Overflow menu
  $('selectAllCheckbox').addEventListener('change', () => {
    const checked = $('selectAllCheckbox').checked;
    cachedFiltered.forEach(item => { if (isSelectable(item)) item.selected = checked; });
    if (checked && $('statusBar').dataset.state === 'done') collapseDoneBanner();
    updateRenderedSelection();
    updateSelectionUI();
    scheduleSessionSave();
  });
  $('menuInvert').addEventListener('click', () => {
    cachedFiltered.forEach(item => { if (isSelectable(item)) item.selected = !item.selected; });
    $('selectionMenu').hidePopover();
    updateRenderedSelection();
    updateSelectionUI();
    scheduleSessionSave();
  });
  $('menuClear').addEventListener('click', () => {
    currentCache().items.forEach(item => { item.selected = false; });
    $('selectionMenu').hidePopover();
    updateRenderedSelection();
    updateSelectionUI();
    scheduleSessionSave();
  });
  $('menuOpenSettings').addEventListener('click', () => {
    $('selectionMenu').hidePopover();
    openSettings('whitelistSection');
  });

  // Filters
  const closeFilterDrawer = () => {
    $('filterDrawer').hidden = true;
    $('filterToggle').setAttribute('aria-expanded', 'false');
  };
  $('filterToggle').addEventListener('click', () => {
    const drawer = $('filterDrawer');
    const open = drawer.hidden;
    drawer.hidden = !open;
    $('filterToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  $('applyFilters').addEventListener('click', () => {
    closeFilterDrawer();
    $('scrollBody').scrollTop = 0;
    refreshList();
  });
  document.querySelectorAll('#postChips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      applyDatePreset(chip.dataset.preset);
      $('scrollBody').scrollTop = 0;
      refreshList();
    });
  });
  $('chipNotFollowingBack').addEventListener('click', () => {
    filterNotFollowingBack = !filterNotFollowingBack;
    $('chipNotFollowingBack').setAttribute('aria-pressed', String(filterNotFollowingBack));
    $('scrollBody').scrollTop = 0;
    refreshList();
  });
  $('chipNoAvatar').addEventListener('click', () => {
    filterNoAvatar = !filterNoAvatar;
    $('chipNoAvatar').setAttribute('aria-pressed', String(filterNoAvatar));
    $('scrollBody').scrollTop = 0;
    refreshList();
  });
  ['dateFrom', 'dateTo'].forEach(id => {
    $(id).addEventListener('input', () => {
      const hasCustom = !!($('dateFrom').value || $('dateTo').value);
      datePreset = hasCustom ? 'custom' : 'all';
      document.querySelectorAll('#postChips .chip').forEach(c => c.setAttribute('aria-pressed', !hasCustom && c.dataset.preset === 'all' ? 'true' : 'false'));
      refreshList();
    });
  });
  ['resultSearch', 'minLikes'].forEach(id => $(id).addEventListener('input', refreshList));
  ['filterMediaOnly', 'filterHasLinks', 'filterHideProtected'].forEach(id => $(id).addEventListener('change', refreshList));

  const doClearFilters = () => { resetFilters(); refreshList(); };
  $('clearFilters').addEventListener('click', doClearFilters);
  $('emptyClearFilters').addEventListener('click', doClearFilters);

  // Progressive infinite-scroll rendering paired with CSS content-visibility: auto
  $('scrollBody').addEventListener('scroll', () => {
    if ($('listView').hidden) return;
    const sb = $('scrollBody');
    if (renderedCount < cachedFiltered.length && sb.scrollTop + sb.clientHeight >= sb.scrollHeight - 400) {
      renderedCount = Math.min(cachedFiltered.length, renderedCount + RENDER_BATCH);
      renderVirtualWindow(true);
    }
  }, { passive: true });

  // Global keyboard shortcuts: Esc closes Settings, Ctrl/Cmd+A selects all filtered items
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && settingsOpen && !$('confirmSheet').open && !$('clearDataDialog').open) {
      closeSettings();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ($('listView').hidden) return;
      e.preventDefault();
      const selectable = cachedFiltered.filter(isSelectable);
      const allChecked = selectable.length > 0 && selectable.every(i => i.selected);
      selectable.forEach(i => { i.selected = !allChecked; });
      updateRenderedSelection();
      updateSelectionUI();
      scheduleSessionSave();
    }
  });

  // Bottom bar & Bottom sheet confirmation
  $('actionCta').addEventListener('click', () => openConfirmSheet('selected'));
  document.querySelectorAll('input[name="cleanupSpeed"]').forEach(r => {
    r.addEventListener('change', syncSpeedHint);
  });
  $('deleteConfirmInput').addEventListener('input', syncSheetConfirmButton);
  $('sheetCancel').addEventListener('click', () => $('confirmSheet').close('cancel'));
  $('sheetConfirm').addEventListener('click', startConfirmedCleanup);
  $('confirmSheet').addEventListener('close', () => {
    sheetContext = null;
    $('confirmSheet').returnValue = '';
    $('deleteConfirmInput').value = '';
  });

  // Done screen buttons
  $('doneDownloadCsv').addEventListener('click', downloadLastJobCsv);
  $('doneRetryFailed').addEventListener('click', () => openConfirmSheet('retry'));
  $('doneBackStart').addEventListener('click', () => {
    currentCache().scanState = 'idle';
    setView('idle');
    scheduleSessionSave();
  });

  // Live storage & tab synchronization
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.performanceMode) $('previewPerformance').checked = changes.performanceMode.newValue ?? true;
    if (changes.jobHistory || changes.reviewPromptStatus) renderReviewBanner();
  });
  chrome.tabs.onActivated.addListener(() => syncAccountStatus(false));
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if ((info.status === 'complete' || info.url) && (tabId === activeTab?.id || X_URL.test(tab.url || ''))) syncAccountStatus(false);
  });
  window.addEventListener('focus', () => syncAccountStatus(false));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncAccountStatus(false);
  });

  initialize().finally(() => syncJobMark());
});
