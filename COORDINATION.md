# COORDINATION.md — `snapquast73-boop/PBP2` Shared Task Board

Repository: [`snapquast73-boop/PBP2`](https://github.com/snapquast73-boop/PBP2) · GitHub Pages: [`https://snapquast73-boop.github.io/PBP2/`](https://snapquast73-boop.github.io/PBP2/)  
Upstream source copied: [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP) @ [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) (live reference: [`LIVPBP/reviews.html?date=2026-08-26`](https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26), Pages build `1391550299`)  
Archived upstream task board: [`docs/livpbp-coordination-archive.md`](docs/livpbp-coordination-archive.md)

> **Branch Policy Note (Flagged `PBP2-001`):** The Arena session harness binds this session to a single fixed branch (`arena/bd815b0d-pbp2`, branched from `main` @ `8daac996edc119d9e9e2cd99d8d69e8f457ffbe7`) and prohibits switching to, creating, or pushing any other branch. Accordingly, all work and PRs for session `bd815b0d` live on `arena/bd815b0d-pbp2` rather than a `session-<id>/<task>` branch.

## How to Coordinate

- Read this file before editing any other file.
- Claim an unclaimed task by writing your session ID, timestamp (UTC), branch, and non-overlapping file scope below, then commit and push immediately (`git pull --rebase` before every push).
- Never edit a file owned by another active session (claims expire after 60 minutes without commits).
- Status values: `unclaimed`, `in progress`, `done`, `needs review` (`needs review` means published on [`flagged.html`](flagged.html) and non-blocking).
- Every verified row must carry an official source URL. Leave unconfirmed values blank and flag them as unverified.

## Active Sessions

| Session ID | Branch | Base Commit | Claimed (UTC) | Status | Source |
| --- | --- | --- | --- | --- | --- |
| `bd815b0d` | `arena/bd815b0d-pbp2` | `8daac996edc119d9e9e2cd99d8d69e8f457ffbe7` | 2026-12-07T23:35Z | active | [PBP2 `main` initial commit](https://github.com/snapquast73-boop/PBP2/commit/8daac996edc119d9e9e2cd99d8d69e8f457ffbe7) |

## Task Board

| Task ID | Description | Status | Owner Session | File Scope | Official Source(s) |
| --- | --- | --- | --- | --- | --- |
| `T1` | Copy full 40-file baseline from `snapquast73-boop/LIVPBP` @ `5c02527d` into `PBP2` (SHA-256 verified), archive upstream `COORDINATION.md` to `docs/livpbp-coordination-archive.md`, and adapt `/LIVPBP/` Pages/metadata URLs to `/PBP2/` | `done` | `bd815b0d` | `.github/workflows/*`, `.gitignore`, `.nojekyll`, `404.html`, `LICENSE`, `README.md`, `index.html`, `game.html`, `reviews.html`, `flagged.html`, `package.json`, `package-lock.json`, `server.mjs`, `assets/**`, `audit/**`, `docs/**`, `tests/**`, `tools/**` | [LIVPBP `main` @ `5c02527d`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) · [PBP2 Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |
| `T2` | Line-by-line code review of all core HTML pages, all 8 `assets/js/*.js` modules, `server.mjs`, workflows, tests, and docs; apply targeted live-readiness fixes (`PBP2-003`…`PBP2-009`) | `done` | `bd815b0d` | `assets/js/{reviews,feed-log,scoreboard,reviews-feed,game,props}.js`, `server.mjs`, `tools/smoke-test.mjs` | [LIVPBP tree @ `5c02527d`](https://github.com/snapquast73-boop/LIVPBP/tree/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) · [MLB StatsAPI `gameStatus`](https://statsapi.mlb.com/api/v1/gameStatus) |
| `T3` | Live verification against official MLB StatsAPI for `2026-08-26` (all 15 games + all 10 non-ABS reviews + `823180`/`823506` counters + `823180` linescore), `2026-12-07` offseason, `2026-10-28` latest slate, and `2027-02-19` upcoming Spring Training slate | `done` | `bd815b0d` | Verification + `flagged.html` §15a | [MLB Schedule `2026-08-26`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-08-26&hydrate=review) · [MLB Schedule `2027-02-19`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2027-02-19&hydrate=review) · [LIVPBP live `reviews.html?date=2026-08-26`](https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26) |
| `T4` | Audit every HTML and non-archive Markdown table row for explicit `https://` source links (fixed 18 rows in `audit/reference-parity-2026-11-22.md`) and publish `PBP2-001`…`PBP2-013` on `flagged.html` §15 | `needs review` | `bd815b0d` | `flagged.html`, `audit/reference-parity-2026-11-22.md`, `tests/README.md`, `README.md` | [PBP2 `flagged.html`](https://snapquast73-boop.github.io/PBP2/flagged.html) · [MLB StatsAPI `teams`](https://statsapi.mlb.com/api/v1/teams?sportId=1&fields=teams,id,name,abbreviation) |
| `T5` | Run all automated checks (`restoration-check`, `smoke-test` 69/69, `link-check`, `contract-check`, `jsdom-render-test` 47/47, `props-provenance-test` 5/5, table-link audit) and wire `props-provenance-test` into `tests/run-all.mjs` | `done` | `bd815b0d` | `tests/run-all.mjs`, `tools/smoke-test.mjs` | [PBP2 repo](https://github.com/snapquast73-boop/PBP2) |
| `T6` | Open PR from `arena/bd815b0d-pbp2` to `main`, confirm CI passes, merge PR, confirm GitHub Pages deploys and live `PBP2` site matches `LIVPBP`, record PR/merge/deploy here | `in progress` | `bd815b0d` | `COORDINATION.md` | [PBP2 Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |

## Flagged Irregularities (Published on [`flagged.html` §15](flagged.html#pbp2-audit))

| ID | Summary | Status | Source |
| --- | --- | --- | --- |
| `PBP2-001` | Session harness uses fixed branch `arena/bd815b0d-pbp2` instead of `session-<id>/<task>` | `needs review` (operational) | [PBP2 `main`](https://github.com/snapquast73-boop/PBP2) |
| `PBP2-002` | Hardcoded `/LIVPBP/` `<base href>` in `404.html` and repo URLs in `package.json`/`README.md`/`tests/`; `props-provenance-test.mjs` missing from `tests/run-all.mjs` | Fixed (`a6493cb`) | [LIVPBP@`5c02527d`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) |
| `PBP2-003` | `Reviews.counterRegression` flagged normal lost live challenges (`used: 0→1, remaining: 1→0` and `usedFailed: 0→1, remaining: 2→1`) as regressions | Fixed (`9b20f8f`) | [`823180` counters](https://statsapi.mlb.com/api/v1.1/game/823180/feed/live?fields=gameData,review,absChallenges,hasChallenges,away,home,used,usedSuccessful,usedFailed,remaining) |
| `PBP2-004` | `FeedLog.openStream()` / `postNow()` lacked `isStaticHost()` guard, triggering 404 SSE request on `*.github.io` | Fixed (`9b20f8f`) | [PBP2 `feed-log.js`](https://github.com/snapquast73-boop/PBP2/blob/main/assets/js/feed-log.js) |
| `PBP2-005` | `status.startTimeTBD: true` rendered StatsAPI placeholder `08:33:00Z` as `3:33 AM` on `2027-02-19` games `868344` & `868575` | Fixed (`9b20f8f`) | [MLB Schedule `2027-02-19`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2027-02-19&hydrate=review) |
| `PBP2-006` | `Props.getForecast` Form driver `points` started from `preSeason` instead of `prob`, double-counting Platoon delta in display | Fixed (`9b20f8f`) | [PBP2 `props.js`](https://github.com/snapquast73-boop/PBP2/blob/main/assets/js/props.js) |
| `PBP2-007` | `823180` `atBatIndex:84` (`2026-08-26`) has `reviewDetails.additionalReviews: [{reviewType:"NE", isOverturned:false}]`; kept single-row parity (`10 Reviews`) | `needs review` (non-blocking) | [`823180` `playByPlay`](https://statsapi.mlb.com/api/v1/game/823180/playByPlay) |
| `PBP2-008` | `game.js` `watchStatus()` polled `gameStatusLean` at 125 ms even on `Final` / `Preview` games | Fixed (`9b20f8f`) | [PBP2 `game.js`](https://github.com/snapquast73-boop/PBP2/blob/main/assets/js/game.js) |
| `PBP2-009` | `reviews-feed.js` `sweep()` passed unhydrated `slateStatus` game to `fetchGame()`; `server.mjs` `!e.review` guard, `tooLarge` flag, `HEAD` 404 body | Fixed (`9b20f8f`) | [PBP2 `reviews-feed.js`](https://github.com/snapquast73-boop/PBP2/blob/main/assets/js/reviews-feed.js) |
| `PBP2-010` | `reviews-feed.js` keeps 250 ms `schedule` scan on idle/offseason/final slates (preserved for `LIVPBP` parity) | `needs review` (non-blocking) | [MLB Schedule `2026-12-07`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-12-07&hydrate=review) |
| `PBP2-011` | Upstream git tag `v1.0.0-stable-checkpoint` exists on `LIVPBP` (`5a06fef`), not on `PBP2` | `needs review` (non-blocking) | [LIVPBP tags](https://github.com/snapquast73-boop/LIVPBP/tags) |
| `PBP2-012` | 18 table rows in `audit/reference-parity-2026-11-22.md` lacked clickable `https://` source links | Fixed | [PBP2 `audit/reference-parity-2026-11-22.md`](https://github.com/snapquast73-boop/PBP2/blob/main/audit/reference-parity-2026-11-22.md) |
| `PBP2-013` | Mid-PA pitch-level review uses `play.result` end-of-PA score; umpire/boundary row shows both-teams counter summary fallback (preserved for `LIVPBP` parity) | `needs review` (non-blocking) | [`823180` `playByPlay`](https://statsapi.mlb.com/api/v1/game/823180/playByPlay) |

## Cross-Session Change Requests & Conflict Log

_None — no other parallel sessions, remote branches, or merge conflicts encountered._

## Verification & Deployment Log

| Timestamp (UTC) | Session | Event | Result | Official Source |
| --- | --- | --- | --- | --- |
| 2026-12-07T23:35Z | `bd815b0d` | Initial task claim (`b1863fa`) pushed on `arena/bd815b0d-pbp2`; verified no other remote branches or PRs | Claimed `T1`–`T6` | [PBP2 repo](https://github.com/snapquast73-boop/PBP2) |
| 2026-12-07 | `bd815b0d` | Verbatim 40-file copy (`b234aa2`) from `LIVPBP@5c02527d` (SHA-256 verified) + baseline tests | PASS (64/64 smoke, 47/47 jsdom, 5/5 props) | [LIVPBP@`5c02527d`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) |
| 2026-12-07 | `bd815b0d` | Official MLB StatsAPI parity audit (`2026-08-26` all 15 games + 10 non-ABS reviews + `823180` linescore/counters + `823506` counters; `2026-12-07`; `2026-10-28`; `2027-02-19` 17 games; `teams`, `gameStatus`, `eventTypes`) | 100% match; caught `startTimeTBD` `3:33 AM` bug & `823180:84` `additionalReviews` | [`2026-08-26` schedule](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-08-26&hydrate=review) · [`823180` linescore](https://statsapi.mlb.com/api/v1/game/823180/linescore) |
| 2026-12-07 | `bd815b0d` | `PBP2` path updates (`a6493cb`) + live-readiness fixes (`9b20f8f`) + regression tests | PASS (`restoration-check`, `smoke-test` 69/69, `link-check` 42/42, `contract-check` 8/8, `jsdom` 47/47, `props-provenance` 5/5, table links 284/284) | [PBP2 `arena/bd815b0d-pbp2`](https://github.com/snapquast73-boop/PBP2/tree/arena/bd815b0d-pbp2) |
| 2026-12-07 | `bd815b0d` | Source-link audit & `flagged.html` §15 publication | _Pending PR #1 + merge + live Pages check_ | [PBP2 Pages](https://snapquast73-boop.github.io/PBP2/) |
