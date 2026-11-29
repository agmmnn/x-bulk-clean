// Reserved for extension lifecycle tasks. X Bulk Clean does not send analytics,
// perform license checks, or open an uninstall survey.

const X_URL = /^https:\/\/(x\.com|twitter\.com)\//;

function configurePanelBehavior() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.sidePanel.setOptions({ path: 'sidepanel/sidepanel.html', enabled: true }).catch(() => {});
}

configurePanelBehavior();
chrome.runtime.onInstalled.addListener(configurePanelBehavior);
chrome.runtime.onStartup.addListener(configurePanelBehavior);

async function clearSessionIfLeftX(tabId, url) {
  try {
    if (!X_URL.test(url || '')) {
      const stored = await chrome.storage.local.get(['activePreviewSession']);
      if (stored.activePreviewSession?.tabId === tabId) await chrome.storage.local.remove(['activePreviewSession']);
    }
  } catch (_) {}
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.status === 'complete') clearSessionIfLeftX(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const stored = await chrome.storage.local.get(['activePreviewSession']);
  if (stored.activePreviewSession?.tabId === tabId) await chrome.storage.local.remove(['activePreviewSession']);
});
