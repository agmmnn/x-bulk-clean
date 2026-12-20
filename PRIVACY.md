# Privacy

X Bulk Clean does not collect, sell, or transmit personal data to the project's developers.

The extension reads and interacts with pages on `x.com` and `twitter.com` only when needed to perform an action selected by the user. To remove items you selected, it sends the same requests X's own website sends (for example "delete post" or "unlike") directly to `x.com` from your signed-in X tab, using your existing X session. To find the current request format, it reads X's own website scripts (served from `x.com` / `abs.twimg.com`). Your session and these requests never pass through any other server. Preferences (such as theme, speed, and performance mode), your never-unfollow whitelist, job history, affected-record details, and CSV backup data are stored locally through Chrome's extension storage until you remove individual jobs or use **Clear local data** in Settings. CSV exports are created locally and downloaded by the browser. A short diagnostics log (layout detected, scan and cleanup counts, error messages, with your handle replaced by a random label and no post content) is also kept locally; it leaves your browser only if you choose **Copy diagnostics** in Settings and paste it somewhere yourself.

Preview scan results remain locally in the active X tab, side panel, and Chrome's in-memory session storage (`chrome.storage.session`) while the browser session is active. They are never transmitted to the project's developers or an external service.

The extension has no analytics, advertising, payment processing, license validation, telemetry, or project-operated backend. X itself may process activity performed on its website under its own privacy policy.

If a future contribution introduces data collection or a new external service, this document and the extension permissions must be updated before release.
