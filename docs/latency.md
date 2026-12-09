# Latency: how the Replay Feed gets the fastest official signal

This page documents **what the page requests, how often, and why**, and separates what has been
measured from what is still unverified. Nothing here is a published latency figure: the
2026-12 season is over, so no in-game measurement was possible on 2026-12-09.

## Polling plan

| Loop | Interval | Request | Why |
|---|---|---|---|
| Slate sweep | **125 ms** | `GET /api/v1/schedule?sportId=1&date=…&hydrate=review&fields=…status…review…` | This is the *earliest* official signal: the moment MLB flips a game's `statusCode` to a review code (`MC`, `MF`, `IH`, …) it appears here, typically before the play-by-play is written, and triggers an immediate forced per-game fetch. The sweep also carries the official manager-challenge counters. |
| 90-byte `timeStamp` gate | **250 ms** while `Live` | `GET /api/v1.1/game/{gamePk}/feed/live?fields=metaData,timeStamp,wait` (~90 B, e.g. `"20260910_224035"`) | Verified on [game 823088](https://statsapi.mlb.com/api/v1.1/game/823088/feed/live?fields=metaData,timeStamp,wait): advances down to the second on every pitch, review, or scorer update. While `timeStamp` matches the last ingested snapshot, `fetchGame()` skips re-downloading and re-parsing `/playByPlay` and `/feed/live`. |
| Game scan (on `timeStamp` advance) | Only when `metaData.timeStamp` changes (or forced by sweep) | `GET /api/v1/game/{gamePk}/playByPlay` per live game (≤ 6 concurrent) | Carries `reviewDetails`, `additionalReviews`, `about.startTime`/`endTime`, `postOnFirst/Second/Third`, `playEvents[].count` and per-play classifications for scoring-change detection. `MLB.gameDiffPatch(pk, startTimecode)` is also exposed in `api.js` for [RFC-6902 diffPatch inspection](https://statsapi.mlb.com/api/v1.1/game/823088/feed/live/diffPatch?startTimecode=20260910_224025). |
| Counter refresh | once per game, then per scan while `Live` | `GET /api/v1.1/game/{gamePk}/feed/live?fields=gameData,review,absChallenges,venue…` | ABS counters exist **only** here (verified 2026-12-09: `/playByPlay` returns `{}` for `absChallenges`, and the schedule does not hydrate them). |
| Final grace | 1 s → 2.5 s → 15 s for 30 min after `Final` | same as the game scan | Catches rulings and reclassifications published after the last out. |

## What was removed or made cheaper (2026-12-09)

1. **Per-game counter request for finished games** — counters are fetched once and then only
   while the game is `Live`.
2. **Slate counters** — the 125 ms sweep now refreshes manager-challenge counters for free
   (verified: `schedule?hydrate=review` returns the same `review{away{used,remaining},home{…}}`
   block as `feed/live`'s `gameData.review`).
3. **Conditional GET** — repeat polls send `If-None-Match` / `If-Modified-Since` and reuse the
   previous body on `304`. **Unverified** (MLB does not document exposing validators over CORS);
   the code fails open to a plain `GET`, so behaviour is never worse than before.
4. **Exact projections** — each loop asks only for the fields it needs. Three compact fields
   were *added* (`startTime`, `endTime`, `playEvents.index`) because a `fields=` projection
   strips anything unrequested, and the official event clock requires them.

## Request budget (approximate)

| Slate | Live games | Requests per second (steady state) |
|---|---|---|
| 1 | 1 | ≈ 8 (slate) + 4 (PBP) + 4 (feed/live) ≈ **16** |
| 1 | 15 | ≈ 8 (slate) + 60 (PBP, serialised 6 at a time) + 60 (counters) ≈ **128** |

The feed never *fabricates* an instant. If a payload has no timestamp the row says
"Event time not published" and keeps the observation time in its own labelled field.

## What is still unverified (also on `flagged.html` §16)

* Any comparison against mlb.com Gameday end-to-end latency — needs a live game.
* Whether the `304` path actually triggers in a browser (see above).
* Whether MLB's CDN caches `/playByPlay` per game for an extended period; the page sends
  `cache: 'no-store'` and a cache-busting-free URL, so any staleness is the CDN's, not ours.
