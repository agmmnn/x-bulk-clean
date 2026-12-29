# Changelog 📋

## [1.8.2] - 2026-12-30 ✨

### Fixed 🐛

- 🧊 Fixed an infinite tab-title loop that could freeze or crash X tabs during active jobs ([#5](https://github.com/agmmnn/x-bulk-clean/issues/5)). The tab title now updates only on job state transitions while keeping the leave/reload warning.
- ⏱️ Fixed slow or backgrounded X timelines finishing scans early with 0 results, and reported incomplete Following scans when X exposes fewer accounts than your profile count.
- 🛑 Fixed Stopping a cleanup mid-request from dropping the in-flight item from History, and prevented concurrent panel polls or multiple Side Panel windows from racing or starting overlapping jobs.
- 🔐 Strengthened account isolation across tab/account switches, restricted exported links and preview images to trusted X HTTPS origins, and escaped spreadsheet formulas in CSV backups.
- 🗂️ Preserved selected IDs across Side Panel close/reopen and marked truncated large session caches as partial instead of complete.

### Improved ⚡

- 🚀 Replaced O(n²) selected-item queue traversal with O(n) iteration, pre-parsed dates during sorting, switched selection toggles to in-place DOM updates, and sent indexed success deltas during polling — making 10k–100k item lists significantly faster and smoother.

## [1.8.1] - 2026-12-20 ✨

### Added 🚀

- 🏷️ The X tab a scan or cleanup is running in now shows it in its title (🧹 Scanning…, 🧹 Deleting…), and asks before you close or reload it.
- 🔒 The panel stays with that tab while the job runs, even if you switch to another X tab.

### Fixed 🐛

- 🚪 Closing or reloading the X tab mid-cleanup no longer loses the job: what was already done is saved in History, and the panel shows what's left to retry. A scan cut short keeps what it found.
- 🔀 Starting a scan on another tab while one is running used to cut the first one short without saying so. Now only one scan runs at a time: the Scan button says it will stop the other one, and the stopped scan says why.

- 🖼️ Fixed deleting selected Media (and other items) failing with "Something went wrong" in X's new layout. An error message X showed on the page stopped the job before anything was sent ([#4](https://github.com/agmmnn/x-bulk-clean/issues/4)).
- 🩺 Diagnostics now include the last error X returned, so problems are easier to track down.
- 🔒 Diagnostics no longer show any letters of your handle. It's replaced by a random label that only shows whether the detected account changed.

## [1.8.0] - 2026-12-19 ✨

X is moving accounts to its redesigned web app. This release is about making X Bulk Clean work properly there.

### Added 🚀

- 🆕 **Better support for X's new layout**: The right account is detected, Tweets, Replies, and Reposts are told apart using X's own post data, and selected items are removed through X's own requests.
- 🧭 **Every tab in the new layout**: Reposts, Media, Likes, Bookmarks, and Following can now be scanned and cleaned up there too.
- ⚡ **Faster unfollowing**: Selected accounts are unfollowed directly instead of by clicking through menus, in both layouts.
- 🩺 **Report a problem**: Settings walks you through copying a short diagnostics report and opening a GitHub issue. The report stays in your browser until you copy it, and holds no posts or messages.

### Fixed 🐛

- 👤 Fixed X Bulk Clean showing a random suggested account instead of yours in the new layout, mostly in non-English languages.
- 🧹 In the new layout, Tweets no longer lists your replies, and Replies no longer lists the posts you replied to.
- 💬 Reposts and translated posts no longer show as "(No text content)" in the new layout.
- 🎞️ In the new layout, videos in the Photos grid are labeled as videos, and the open post on a post's own page is found too.

## [1.7.2] - 2026-12-08 ✨

### Fixed 🐛

- 🔧 Fixed "X's web API is unavailable" when deleting selected items in X's new layout ([#3](https://github.com/agmmnn/x-bulk-clean/issues/3)).

## [1.7.1] - 2026-12-07 ✨

### Added 🚀

- ⚡ **Faster, sturdier cleanup**: Selected items are now removed directly instead of by clicking through menus, so cleanup keeps working when X changes its design.
- 🆕 **X's new layout support**: Tweets and Replies can be scanned and deleted in X's redesigned web app. Replies aren't marked there, so review the Replies list before deleting.

### Fixed 🐛

- 🛑 Features not yet supported in X's new layout now show a clear message instead of silently finding nothing.

## [1.7.0] - 2026-12-03 ✨

### Added 🚀

- 🔖 **Bookmarks tab**: Scan your X Bookmarks (supports both `/i/bookmarks` and `/i/history`), filter by keyword, `@author`, tweet publish date, likes, media, or links, and bulk-remove selected bookmarks with CSV backup & Job History support.
- 🏷️ **Removable active filter chips & Apply button**: Applying filters collapses the Filters drawer and surfaces active filters (`Last 30d ✕`, `♥ ≥10 ✕`, `Media only ✕`, etc.) directly under the search bar for one-click removal.
- 👤 **Author avatars & `@handle` in post rows**: Every post row now displays a compact author avatar and `@handle · date` byline for faster scanning and review.

### Improved 🎨

- 🧭 **Tab bar overflow navigation**: Added smooth edge fades, scroll arrows (`‹` / `›`), and centered `scrollIntoView` so active tabs (like Bookmarks and Following) are never clipped.
- 📅 **Unified date filters & honest Bookmarks sort**: Preset chips (`All time`, `Last 30d`, `Last 90d` | `Older than 1y`) now directly populate `From` / `To` date fields as a single model, Bookmarks defaults to `Recently bookmarked` order with a clear note that date filters match tweet publish date.
- 🎯 **Consistent visual hierarchy & honest confirmation copy**: Unified primary actions to one blue family and destructive/removal actions to one red family, replaced "Reversible action" with an honest explanation that X has no bulk undo (with CSV link backups), added a constant Safe/Fast pacing hint, neutralized row like counts, surfaced a Shift+Click range-selection tip, and improved footer contrast.

## [1.6.1] - 2026-11-29 ✨

### Fixed 🐛

- 🔄 Fixed a navigation race condition where refreshing the X tab could wipe out an active scan/cleanup worker and falsely report "X tab was closed or navigated away".
- 🖼️ Fixed photo deletion in Media tab across all narrow/Side-Panel viewports: expands X's collapsed lightbox sidebar (`700–999px`) and falls back to `More → View post` SPA navigation on ultra-narrow viewports (`< 700px`) before deleting.
- ⏱️ Prevented scans from finishing early with 0 posts/replies while X's timeline is still loading, and added a `/status/` URL fallback for author detection.
- 📌 Kept the Side Panel persistent across tab switches (window-scoped instead of resetting per tab) so ongoing scans and cleanups remain visible while you browse other tabs.

## [1.6.0] - 2026-11-27 ✨

### Added 🚀

- 🖼️ **Media tab (Photos & Videos)**: Scan your X **Photos** (`?filter=photo`) and **Videos** (`?filter=video`) with visual thumbnail previews, delete selected photos in-place from the lightbox or delete video posts directly, with full CSV backup & Job History support.
- 🌐 **Full multi-language X support**: Tweet/reply/media deletion, reply detection, profile stats, likes, reposts, and following scans now work across all X display languages (no longer requires English).

### Fixed 🐛

- 🔐 **Reliable account detection**: Fixed false "Sign in to X" prompts after logging in or reloading X by adding `__INITIAL_STATE__` & compact-layout detection, automatic hydration retries, smart tab selection, and a **Check again** button.
- 🔁 **Updated X routes & UI polish**: Navigated Reposts to X's dedicated `/reposts` tab, recognized `/i/history/likes`, excluded "Who to follow" sidebar suggestions from Following scans, fixed horizontal bio overflow, fixed `Retry failed` button visibility when 0 items fail, and refreshed the Chrome Web Store review card.

## [1.5.2] - 2026-11-24 ✨

- 🌐 Added a dismissable notice in the Side Panel when X's display language isn't set to English, with a one-click link to X language settings.
- 📝 Noted the English display language requirement in the README.

## [1.5.1] - 2026-11-24 ✨

- 🎨 Minor Side Panel UI polish (compact Settings header & mascot sizing).
- 🐛 Fixed mascot background transparency in Dark Mode.

## [1.5.0] - 2026-11-24 ✨

### Added 🚀

- 🧩 **Direct Side Panel experience**: Clicking the toolbar icon now opens the unified Side Panel directly (even before signing in to X), removing the redundant popup step.
- ❤️ **Likes tab in Preview & Select**: Scan, filter, and selectively unlike posts alongside Tweets, Replies, Reposts, and Following.
- 🛡️ **Never-unfollow whitelist**: Protect accounts directly from any Following row or manage protected `@handles` in Settings; protected accounts are automatically skipped during unfollow.
- 🌗 **Theme switcher & Dark Mode**: Full System / Light / Dark theme support across the Side Panel and Job History, with FOUC-free startup and WCAG AA contrast.
- 🔎 **Upgraded filters & sorting**: Consistent quick date chips (**All time / Last 30d / Last 90d / Older than 1 year**), Following-specific filters (**Doesn't follow back**, **No profile photo**), collapsible **Filters** drawer (**From/To dates**, **Min. likes**, **Media only**, **Has links**), and a custom sort menu (**Newest / Oldest / Most liked**).
- 📋 **Bottom-sheet confirmation & speed controls**: Pre-selected CSV backup download before deletion, **Safe / Fast** speed selector with rate-limit warning, and typed `DELETE` confirmation for bulk/permanent actions.
- 🔁 **Live streaming, Pause/Resume, ETA & Retry**: Items stream live during scans, cleanup jobs support Pause/Resume and ETA, and the Done summary offers one-click CSV export and **Retry failed**.
- ⚙️ **Full-panel Settings & session persistence**: Scalable Settings view with Cleanup defaults, **Clear local data**, Changelog badge, and `chrome.storage.session` state restoration.
- ⭐ **Non-intrusive Chrome Web Store review prompts**: Shown once after successful cleanups with permanent dismiss/click persistence.

### Changed 🎨

- 👤 **Morphing Profile Card**: Rich 52px profile card with banner, verified badge, and local `posts / following / followers` stats sits above the tabs in Idle and smoothly collapses into a compact strip during scanning and review.
- 🎯 **Cleaner scan progress & layout**: Accurate total rules (determinate bar on Following and approx. upper bound on Posts + replies; shimmer + elapsed time + oldest date reached on Tweets/Replies/Reposts/Likes), single-button status bar with auto-collapse on completion, tri-state Select All checkbox, Shift+Click range selection, Space & Ctrl/Cmd+A shortcuts, and compact content-hugging result cards.
- 🧹 **Job History polish**: Replaced the empty-state logo with the transparent `sweep.webp` mascot illustration and switched header links to clean icon buttons (Star + GitHub).
- 🏷️ **Chrome Web Store metadata**: Updated manifest title (`X Bulk Clean: Delete Tweets, Likes & Unfollow for Twitter`), added `short_name`, and tightened the store summary.

### Fixed 🐛

- 📏 Fixed inconsistent native date input sizing, pale-pink disabled action buttons, red error-like Tweet summary cards, and duplicate signed-out prompts.
- ⏱️ Fixed scan completion vs. user-stopped status bar states so stopped scans no longer appear finished.

## [1.4.0] - 2026-07-11 🚀

### Added ✨

- 🧭 Preview & Select in Chrome's Side Panel for tweets, replies, reposts, and Following accounts.
- 💬 Reply scan choices: **Replies only** or **Posts + replies** for one-pass manual review of standalone posts and possible orphan replies.
- 👥 Selected-only bulk unfollow, including profile photos, bios, search, confirmation, progress, local backup, and CSV export data.
- 🛡️ Active-account display, destructive-action confirmations, job locking, and an in-page progress overlay with stop control.
- 📦 Persistent job history with per-job details, individual CSV downloads, and a single **Download all CSV** export.
- ⚡ Performance mode for reducing media rendering while scans and cleanup jobs run.
- 🔗 Quick access to the GitHub repository from the popup header.

### Changed 🎨

- 🧩 Reworked popup, Side Panel, and History UI around safer review-first cleanup flows.
- ✨ Improved interaction feedback, accessibility focus states, reduced-motion support, and restrained state-transition animations.
- 🚪 The popup closes after a cleanup worker starts successfully.

### Fixed 🐛

- 🔓 Quick Clean actions now end an existing Preview session only after confirmation instead of becoming blocked by a stale preview lock.
- 🧠 Reply cleanup no longer needs a second main-profile scan; the Posts + replies mode keeps standalone items available for manual selection.
- ⏸️ Rate Limit Guard stops follow and unfollow jobs immediately when X reports a rate limit, avoids counting failed actions, and records the job as rate limited.
