# COORDINATION.md — Shared Task Board (`snapquast73-boop/PBP2`)

- **Repository:** [`snapquast73-boop/PBP2`](https://github.com/snapquast73-boop/PBP2)
- **Live GitHub Pages URL:** <https://snapquast73-boop.github.io/PBP2/> (source: `main` / `/`, legacy build; verified via [`GET /repos/snapquast73-boop/PBP2/pages`](https://api.github.com/repos/snapquast73-boop/PBP2/pages))
- **Upstream Source Copied:** [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP) `main` @ [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) (Pages build `built`, `2026-11-22T02:47:32Z`; verified via [`GET /repos/snapquast73-boop/LIVPBP/pages/builds/latest`](https://api.github.com/repos/snapquast73-boop/LIVPBP/pages/builds/latest))
- **Reference URL Requested:** <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>
- **Upstream History:** Historical multi-session log from `LIVPBP` is preserved in [`snapquast73-boop/LIVPBP/COORDINATION.md`](https://github.com/snapquast73-boop/LIVPBP/blob/5c02527d3c7a56ea66c698cfabff80a407b6dfd3/COORDINATION.md).

## Session Note (Branch Constraint)

- **Active Session ID:** `0043cafa`
- **Branch (fixed by Arena):** `arena/0043cafa-pbp2` (branched from `main` @ `8daac996edc119d9e9e2cd99d8d69e8f457ffbe7`).
- **Branch-naming irregularity (logged as `PBP2-F1`):** The repository instructions describe creating branches named `session-<id>/<task>`, while Arena pins each session to a single fixed branch (`arena/0043cafa-pbp2`) and forbids switching, creating, or renaming branches. All work in this session stays on `arena/0043cafa-pbp2`.
- **Parallel sessions checked (`2026-12-07`):** [`GET /repos/snapquast73-boop/PBP2/branches`](https://api.github.com/repos/snapquast73-boop/PBP2/branches) returned only `main`; `gh pr list --state all` returned 0 pull requests. No other active session claims exist.

## Task Board

Statuses: `unclaimed` | `in progress` | `done` | `needs review`

| Task ID | Description | Status | Owner (Session ID) | Branch | Files in Scope | Claimed (UTC) | Official Sources & Verification |
|---|---|---|---|---|---|---|---|
| `PBP2-1` | Inspect and clone upstream `snapquast73-boop/LIVPBP` (`main` @ `5c02527d`), record Pages config and exact file inventory | `in progress` | `0043cafa` | `arena/0043cafa-pbp2` | `COORDINATION.md` | `2026-12-07T23:35Z` | [`LIVPBP` commit `5c02527d`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) · [`LIVPBP` Pages build](https://api.github.com/repos/snapquast73-boop/LIVPBP/pages/builds/latest) · [`PBP2` Pages API](https://api.github.com/repos/snapquast73-boop/PBP2/pages) |
| `PBP2-2` | Copy complete `LIVPBP` site, assets, server, tests, tools, docs, audits, and workflows into `PBP2`, adapting repo-specific `/PBP2/` paths and URLs | `in progress` | `0043cafa` | `arena/0043cafa-pbp2` | `.github/workflows/*`, `.gitignore`, `.nojekyll`, `404.html`, `LICENSE`, `README.md`, `index.html`, `game.html`, `reviews.html`, `package.json`, `package-lock.json`, `server.mjs`, `assets/**`, `audit/**`, `docs/**`, `tests/**`, `tools/**` | `2026-12-07T23:35Z` | Pending verification |
| `PBP2-3` | Line-by-line review of all copied files; verify `2026-08-26` slate, all 10 non-ABS review rows, game statuses, and upcoming `2027` schedule against official `statsapi.mlb.com` endpoints; verify offseason/upcoming game-day readiness | `in progress` | `0043cafa` | `arena/0043cafa-pbp2` | `assets/js/*`, `index.html`, `game.html`, `reviews.html`, `404.html`, `server.mjs`, `docs/*` | `2026-12-07T23:35Z` | Pending verification |
| `PBP2-4` | Update `flagged.html` with `PBP2` copy & verification tables (every table row linked to official source; unconfirmed values left blank) and `PBP2` irregular/unverified flags | `in progress` | `0043cafa` | `arena/0043cafa-pbp2` | `flagged.html`, `docs/verification-report.md` | `2026-12-07T23:35Z` | Pending verification |
| `PBP2-5` | Run all automated checks (`restoration-check`, `smoke-test`, `link-check`, `contract-check`, `jsdom-render-test`, `props-provenance-test`, `run-all`, `server.mjs` API test) and verify local render | `in progress` | `0043cafa` | `arena/0043cafa-pbp2` | `tests/**`, `tools/**` | `2026-12-07T23:35Z` | Pending verification |
| `PBP2-6` | Integration: open PR to `main`, confirm CI passes, merge PR, confirm GitHub Pages deployment + live verification of `https://snapquast73-boop.github.io/PBP2/` (incl. `reviews.html?date=2026-08-26` and upcoming `2027-02-19`), record PR & merge details | `unclaimed` | — | `arena/0043cafa-pbp2` | `COORDINATION.md` | — | Pending `PBP2-1`..`PBP2-5` |

## Cross-Session Change Requests

_None._

## Conflict / Handoff Log

_None._

## Pull Request & Deployment Record

_Pending integration (`PBP2-6`)._
