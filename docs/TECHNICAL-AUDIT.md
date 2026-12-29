# X Bulk Clean technical audit

Baseline: v1.8.1, commit `6872934`. Scope includes the MV3 manifest, service worker, panel, injected scanner and cleanup worker, history, storage, and exports. The existing classic-layout and x-web behaviors remain supported according to their existing capabilities.

## Correctness and stability findings

| Severity | Finding | Change | Verification |
|---|---|---|---|
| Critical | A title observer repeatedly restored its own prefix when X or another script restored the original title (issue #5). | Write on job-state changes only; retain the leave warning. | Bounded real Chrome competing-observer regression. |
| High | Concurrent panel polls could collect the same deltas or race with a job transition. | Single in-flight poll; wait for outstanding reads at transitions. | Concurrent delayed-poll regression. |
| High | User Stop could finalize history before a pending mutation returned. | Wait for the active action to settle; stop before dispatching another item. | Delayed in-flight request regression. |
| High | A second panel could start work while a job was active in a different tab. | Serialize startup through an extension-origin Web Lock and inspect existing job references. | Other-panel worker state regression; live startup. |
| High | Cached results and confirmation were not tied reliably to the account and target set. | Cache owner, confirmation snapshot, account recheck after navigation, and account guards inside the worker. | Live account/selected action checks. |
| High | New-layout pages could finish a zero-result scan before delayed timeline data arrived. | Structural readiness checks; wait for initially hidden/slow timelines; report a partial Following scan if the exact account count is unmet. | Delayed timeline and incomplete Following fixtures; live reruns. |
| High | Classic photo fallback could select an unrelated post menu. | Match the exact post ID and author before destructive action; no generic first-post or arbitrary status-link fallback. | Classic DOM fallback browser fixture and source checks; classic live layout unavailable on the test account. |
| High | A successful HTTP status with an unexpected/invalid response could be incorrectly recorded as success. | Require a recognizable response structure; bound request duration; handle malformed bearer encoding and script-origin checks. | API response regression suite. |
| Medium | Closing/reopening the panel could lose selection state or resurrect a previous scan after cleanup. | Restore selected IDs, remove obsolete scanner state when starting cleanup, and reconstruct selected cleanup targets from the worker. | Session recovery regression; live job/history verification. |
| Medium | Large session caches were silently truncated while labeled complete. | Persist the original count and extra selected IDs, mark partial restored scans as stopped. | Partial session regression. |
| Medium | A running checkpoint could rewrite history after the user cleared it. | Skip unchanged checkpoints; resolve pending writes before finalization; protect history mutations during active cleanup. | Checkpoint and history regression coverage. |
| Medium | CSV fields originating from X may contain spreadsheet formulas. | Prefix formula-like text and retain standard CSV escaping. | Tests for both export implementations. |
| Medium | Record URLs and image sources could be influenced by page data. | Restrict navigable links to HTTPS X/Twitter and images to known X media origins; use lazy image loading and no-referrer where appropriate. | URL and image-origin regression. |
| Medium | Background API script discovery could wait indefinitely or decode malformed input. | Use a discovery deadline and request timeouts; restrict discovered chunks to X script origins. | Token discovery tests. |

## Performance findings

- Selected queue traversal repeatedly rebuilt and filtered the entire selected map. An iterator now consumes each ID once, preserving the existing Safe/Fast limits and network delays.
- Date filtering avoids parsing dates when no date constraint is active. Date sorting parses each record once instead of inside every comparator invocation.
- Row selection updates the existing DOM selection attributes and checkboxes, preserving focus and avoiding reconstruction of the rendered rows. Date formatters are reused.
- Worker-to-panel success notifications use indexed deltas. Idle polls do not reconstruct the full completed-ID set.
- History checkpoints are written only after progress changes. History list construction uses a fragment, avoiding large variadic argument lists.
- New-layout performance mode also hides media rendering without permanently altering video autoplay or preload settings. Scroll steps overlap even in short viewports, and bottom detection requires consecutive idle cycles.

## Benchmark

Run `node tests/benchmark.mjs` from the repository root. Add `--panel` to include real Chrome rendering, selection, and approximate heap measurements. Add `--full` to include the deliberately slow pre-audit 100,000-item queue traversal. Date-sort results compare the actual baseline/current functions and assert equivalent ID ordering. The queue benchmark isolates local algorithm work from network requests and rate-limit pacing.

| Records | Baseline date sort | Current date sort | Baseline queue traversal | Current queue traversal |
|---:|---:|---:|---:|---:|
| 1,000 | 4.3 ms | 0.7 ms | 6.6 ms | 0.1 ms |
| 10,000 | 51.5 ms | 8.6 ms | 704.6 ms | 0.5 ms |
| 100,000 | 731.3 ms | 155.9 ms | 90,951.5 ms | 4.7 ms |

### Real Chrome DOM benchmark

| Total records / rendered rows | Render baseline/current | Select baseline/current | Approx. retained JS heap delta baseline/current |
|---|---:|---:|---:|
| 1,000 / 120 | 12.90 / 2.60 ms | 5.90 / 0.10 ms | 0.14 / 0.10 MiB |
| 10,000 / 120 | 5.10 / 2.00 ms | 5.20 / 0.20 ms | 0.06 / -0.34 MiB |
| 100,000 / 1,000 | 43.70 / 18.00 ms | 53.30 / 1.90 ms | 0.41 / 0.19 MiB |

Heap deltas are GC-sensitive and include the browser harness. A negative delta indicates unrelated memory collected during measurement, and does not prove an extension memory reduction.

Single-machine synthetic measurements; values vary by run. The 100,000-item queue result represents bookkeeping only, not the time to perform remote cleanup.

## Live Chrome Beta verification

Authorized test account `@bie_agi`, x-web layout. A dedicated MCP connection remained open for the later tests. Test observations include the actual panel and isolated-world worker, not just reconstructed markup.

- Original live scan: 8 tweets. One pre-existing test tweet was selected and deleted; the profile count decreased from 10 to 9 and the next scan returned 7 tweets.
- Replies: 0, consistent with X's empty replies screen.
- Reposts: 0, scan completed.
- Media photos: first scan incorrectly returned 0 while a tile later appeared. On rerun, 1 photo was found, matching the visible tile.
- Likes: initial empty scan returned 0. A temporary test post was liked, scanned and unliked through the real API with 1 success and no failures.
- Bookmarks: initial existing bookmark scan found 1. After bookmarking the temporary post, the scan returned 2; removing the temporary bookmark through the actual API succeeded with zero failures.
- Following: first scan incorrectly returned 0 despite 22 following. With the revised scanner and the X tab visible, 22 unique accounts were found and the scan completed in 12 seconds.
- A new temporary test post was created on X and identified by its exact ID in a live scan. The test post was liked, bookmarked, unliked, unbookmarked and deleted. Each of the three cleanup mutations reported one success, no failures, and saved its corresponding History record. After a profile reload, the test post ID was absent and the original seven visible tweets remained.
- A 7.7-second DevTools trace during the Following scan recorded zero layout shift (CLS 0.00). This is a page-level observation and does not isolate CPU or memory consumption attributable to the extension.

Final regression run: `node tests/run.mjs` — **36 passed, 0 failed**. `git diff --check` passed. The final unpacked build was reloaded and scanned the test account again, reporting 7 tweets, no error, and no temporary test post.

## Remaining verification boundaries

- The account uses X's new layout. Classic selected deletion is exercised in a headless Chrome DOM fallback fixture, but the classic layout is unavailable on the currently supplied live account. Live media/repost/unfollow deletion was not exercised; their API routing and mutation parameters are covered by regression tests.
- Large-account results are synthetic. The test account has too few records to provide a real 100,000-record timeline or rate-limit experiment. Rate limits and failures are exercised with controlled API responses.
- The result list still uses progressive rendering with CSS content visibility; previously visited rows remain in the DOM. Selection and search/sort costs are reduced. Replacing this with variable-height windowing merits separate UI and accessibility testing.
- Chrome Beta/macOS live checks cannot establish Brave/Linux-specific memory behavior; the issue #5 loop is reproduced and guarded in headless Chrome.
