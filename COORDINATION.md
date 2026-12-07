# COORDINATION.md — `snapquast73-boop/PBP2` Shared Task Board

Repository: [`snapquast73-boop/PBP2`](https://github.com/snapquast73-boop/PBP2) · GitHub Pages: [`https://snapquast73-boop.github.io/PBP2/`](https://snapquast73-boop.github.io/PBP2/)  
Upstream source copied: [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP) @ [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) (live reference: [`LIVPBP/reviews.html?date=2026-08-26`](https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26))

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
| `T1` | Copy full baseline from `snapquast73-boop/LIVPBP` @ `5c02527d` into `PBP2`, archiving upstream `COORDINATION.md` to `docs/livpbp-coordination-archive.md` and adapting `/LIVPBP/` repo/Pages URLs to `/PBP2/` | `in progress` | `bd815b0d` | `.github/workflows/*`, `.gitignore`, `.nojekyll`, `404.html`, `LICENSE`, `README.md`, `index.html`, `game.html`, `reviews.html`, `flagged.html`, `package.json`, `package-lock.json`, `server.mjs`, `assets/**`, `audit/**`, `docs/**`, `tests/**`, `tools/**` | [LIVPBP `main` @ `5c02527d`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) · [PBP2 Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |
| `T2` | Line-by-line code review of all HTML, CSS, JS, `server.mjs`, workflows, tests, and docs | `in progress` | `bd815b0d` | All copied files above (read + targeted verified fixes only) | [LIVPBP tree @ `5c02527d`](https://github.com/snapquast73-boop/LIVPBP/tree/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) |
| `T3` | Live verification against official MLB StatsAPI for `2026-08-26`, `2026-08-28`, `2026-12-07`, and upcoming 2027 schedule; verify upcoming game-day behavior | `in progress` | `bd815b0d` | `assets/js/*` (only if confirmed defect), `docs/*`, `flagged.html` | [MLB Schedule `2026-08-26`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-08-26&hydrate=review) · [LIVPBP live `reviews.html?date=2026-08-26`](https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26) |
| `T4` | Audit every table row for official source links, blank unverified values, and publish `PBP2` copy & audit findings on `flagged.html` | `in progress` | `bd815b0d` | `flagged.html`, `docs/*.md`, `tests/README.md`, `README.md` | [MLB StatsAPI `gameStatus`](https://statsapi.mlb.com/api/v1/gameStatus) · [LIVPBP `flagged.html`](https://snapquast73-boop.github.io/LIVPBP/flagged.html) |
| `T5` | Run all automated checks (`restoration-check`, `smoke-test`, `link-check`, `contract-check`, `jsdom-render-test`, `props-provenance-test`, `server.mjs` smoke) | `in progress` | `bd815b0d` | `tests/*`, `tools/*` | [PBP2 repo](https://github.com/snapquast73-boop/PBP2) |
| `T6` | Open PR from `arena/bd815b0d-pbp2` to `main`, confirm CI passes, merge PR, confirm GitHub Pages deploys and live `PBP2` site matches `LIVPBP`, record PR/merge/deploy here | `in progress` | `bd815b0d` | `COORDINATION.md` | [PBP2 Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |

## Cross-Session Change Requests

_None — no other parallel sessions or remote branches existed at claim time (`2026-12-07T23:35Z`)._

## Verification & Deployment Log

| Timestamp (UTC) | Session | Event | Result | Official Source |
| --- | --- | --- | --- | --- |
| 2026-12-07T23:35Z | `bd815b0d` | Initial task claim committed on `arena/bd815b0d-pbp2`; verified no other remote branches or PRs exist on `snapquast73-boop/PBP2` | Claimed `T1`–`T6` | [PBP2 repo](https://github.com/snapquast73-boop/PBP2) · [PBP2 Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |
