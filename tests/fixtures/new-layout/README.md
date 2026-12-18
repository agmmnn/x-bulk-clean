# New-layout fixtures

Copies of X's new web app ("x-web") pages, captured on 2026-12-19 from a test account. `tests/run.mjs` serves each one at its original X path and runs the real post tagger and scanner on it in headless Chrome (skipped if Chrome isn't installed; set `CHROME_PATH` to point at one).

| File | X page | What it covers |
| --- | --- | --- |
| `posts.html` | `/<you>` (Posts) | Own posts |
| `reposts.html` | `/<you>/reposts` | "You reposted" frame with the post in a child `<article>` |
| `media.html` | `/<you>/media` (Photos) | Grid tiles, including a video tile and unloaded cells |
| `bookmarks.html` | `/i/history` | Bookmark button pressed |
| `likes.html` | `/i/history/likes` | Derived from `bookmarks.html` (no likes were left on the test account); like button pressed |
| `following.html` | `/<you>/following` | People cells with "Following" buttons |
| `status-replies.html` | `/<user>/status/<id>` | Open post (in a list item, with the reply box), your reply, and a promoted post |
| `replies-empty.html` | `/<you>/with_replies` | Empty Replies tab |

## What was changed from the real page

- Handles are renamed (`me_test` is the signed-in account, others are `user_1`, `user_2`…). Names, post text, bios and profile header text are replaced with placeholders.
- Image and video URLs point to placeholders; classes, ids (except the post body's `…-text` id), `svg` contents and most attributes are removed.
- X's React data isn't in the HTML. The `<script id="fixture">` block holds the part the extension reads, keyed by `data-fixture-key`: `tweetResults` for posts (`rest_id`, `permalink.restId`, `reply_to_results`) and `fields` for people (`id`, `is_viewer_follows_user`, `is_user_follows_viewer`). The test attaches it to the element as a `__reactFiber$` property, the way X does.
- Post IDs are real, public IDs.

## Refreshing

When X changes its markup, capture the page again from a test account: clone `main`, keep only the attributes listed above, rename handles and replace text, and record each post's and person's React data next to it. Keep the files small: a few items per page is enough.
