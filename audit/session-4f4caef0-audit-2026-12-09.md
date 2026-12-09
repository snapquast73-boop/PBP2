# Session `4f4caef0` Verification, Latency Gate & Field-Projection Audit (`2026-12-09`)

Date: `2026-12-09` · Session: `arena/4f4caef0-pbp2` · Base: [`0956c43`](https://github.com/snapquast73-boop/PBP2/commit/0956c43) (`main`)

## 1. Parallel-Session Integration Summary

Before making final edits, we fetched `origin/main` (`0956c43`) and inspected the newly merged work from:
- `arena/15109517-pbp2` (PRs [#15](https://github.com/snapquast73-boop/PBP2/pull/15) / [#16](https://github.com/snapquast73-boop/PBP2/pull/16))
- `arena/e2215029-pbp2` (PRs [#17](https://github.com/snapquast73-boop/PBP2/pull/17) / [#18](https://github.com/snapquast73-boop/PBP2/pull/18))
- `arena/90f895b4-pbp2` (PRs [#19](https://github.com/snapquast73-boop/PBP2/pull/19) / [#20](https://github.com/snapquast73-boop/PBP2/pull/20))

To honor `COORDINATION.md` and avoid duplicate UI pages (`scoring.html`, `findings.html`) or duplicate globals (`Official`, `ScoringLog`, `ScoringPage`), we preserved all upstream features intact and fixed three concrete gaps uncovered by our line-by-line inspection against live MLB StatsAPI responses.

## 2. Line-by-Line Findings & Additive Fixes

| ID | File / Line | Finding | Fix Applied | Live Latency Today (`2026-12-09`) | Official Source |
| --- | --- | --- | --- | --- | --- |
| `PBP2-015a` | `assets/js/reviews-feed.js` (`COUNTERS_FIELDS`) | `COUNTERS_FIELDS` requested only `gameData,review,absChallenges,venue…`, stripping `liveData.linescore` from `result.countersPayload`. Consequently, `Official.snapshot(stateFeed)` saw `score: {away:null, home:null}`, `outs: null`, `count: {balls:null, strikes:null}`, `inning: null`, and blank `batter`/`pitcher` on every live Replay Feed poll! | Added `liveData,linescore,currentInning,currentInningOrdinal,inningState,teams,runs,offense,first,second,third` to `COUNTERS_FIELDS` and added `bases` (`1B`/`2B`/`3B` runner names) to `Official.snapshot` and `Official.stateLine`. | | [StatsAPI 823088 feed/live](https://statsapi.mlb.com/api/v1.1/game/823088/feed/live?fields=gameData,review,absChallenges,hasChallenges,away,home,used,remaining,usedSuccessful,usedFailed,venue,id,name,timeZone,liveData,linescore,currentInning,currentInningOrdinal,inningState,teams,runs,offense,first,second,third) |
| `PBP2-015b` | `assets/js/reviews-feed.js` (`PLAYBYPLAY_FIELDS`) & `assets/js/reviews.js` | `PLAYBYPLAY_FIELDS` omitted `additionalReviews`, `postOnFirst`, `postOnSecond`, `postOnThird`, `originBase`, `start`, `end`, `outBase`, causing StatsAPI's `fields=` projection to strip multi-review play records and post-play base occupancy (`1B Jake Burger` on `823088:66:p:MC`). | Added those fields to `PLAYBYPLAY_FIELDS`, extracted `play.additionalReviews[]` in `Reviews.extractReviews`, and recorded `eventState.basesAfter`. | | [StatsAPI 823088 playByPlay](https://statsapi.mlb.com/api/v1/game/823088/playByPlay) |
| `PBP2-016` | `assets/js/api.js` & `assets/js/reviews-feed.js` (`fetchGame`) | Between pitches in a live game, polling `/playByPlay` + `/feed/live` every 250 ms re-downloads full game payloads even when MLB's `metaData.timeStamp` has not advanced (and CORS validator exposure for HTTP `304` is unverified). | Added `MLB.gameTimeStamp(gamePk)` (~90 B `metaData,timeStamp,wait` probe) and `MLB.gameDiffPatch(gamePk, startTimecode)` in `api.js`; gated repeat live polls in `fetchGame()` so unchanged timecodes skip full re-downloads while `sweep()` forces immediate fetches on review-flag transitions. | | [StatsAPI 823088 timeStamp](https://statsapi.mlb.com/api/v1.1/game/823088/feed/live?fields=metaData,timeStamp,wait) · [StatsAPI 823088 diffPatch](https://statsapi.mlb.com/api/v1.1/game/823088/feed/live/diffPatch?startTimecode=20260910_224025) |
| `PBP2-017` | Architecture / Post-game scoring changes | MLB's StatsAPI overwrites `allPlays[].result.eventType` in place without a historical `scoringChangeDetails` array, and days-later Elias Sports Bureau / club-review rulings are published on `mlb.com/official-information/scoring-changes` (no browser CORS header). | Documented two-tier tracking architecture: (1) continuous `server.mjs` (`scoring-log` + `feed-log`) polling during live games + 30-min post-Final grace window, plus (2) server-side scheduled reconciliation against MLB's Official Scoring Changes bulletin for multi-day rulings. | | [MLB Official Scoring Changes](https://www.mlb.com/official-information/scoring-changes) · [StatsAPI eventTypes](https://statsapi.mlb.com/api/v1/eventTypes) |

## 3. Verification Transcript

- `npm test` (`node tools/smoke-test.mjs`) → **86 passed, 0 failed** (including new `PBP2-015` and `PBP2-016` regression assertions).
- `node tests/run-all.mjs` → **ALL PASS** (`syntax`, `link-check`, `contract-check`, `jsdom-render-test`, `props-provenance-test`).
- `node tools/restoration-check.mjs` → **ALL CHECKS PASSED** (static pages including `/scoring.html` and `/findings.html`, JS syntax, `/api/health`, `/api/feed-log`, `/api/scoring-log`, and `/.git/HEAD` 403).
