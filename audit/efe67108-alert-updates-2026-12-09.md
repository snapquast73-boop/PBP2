# PBP2 alert-update pass (session `efe67108`) — line-by-line verification, 2026-12-09

Session `arena-efe67108-pbp2` · tasks `E1`–`E11` claimed in [`COORDINATION.md`](../COORDINATION.md)
· merged with session `arena-90f895b4`'s parallel pass (PRs #19/#20) — both sessions' work kept.

Rule applied throughout: **every value below was read from an official source or from fixtures
copied verbatim from official StatsAPI responses; anything that could not be verified is left
blank and flagged on [`flagged.html`](../flagged.html) §19 — nothing is inferred.**

## Official endpoints used (all fetched 2026-12-09)

| Endpoint | What it verified |
|---|---|
| [`statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-12-09&hydrate=review&fields=dates,date,totalGames,games,gamePk,…,review,hasChallenges`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-12-09&hydrate=review&fields=dates,date,totalGames,games,gamePk,gameDate,officialDate,status,abstractGameState,detailedState,statusCode,startTimeTBD,teams,away,home,id,name,abbreviation,review,hasChallenges) | The lean projection the 250 ms feed scan now requests returns every field the feed reads (`review`, `hasChallenges`) without `probablePitcher`/`linescore`/`decisions` (E4). |
| [`statsapi.mlb.com/api/v1/eventTypes`](https://statsapi.mlb.com/api/v1/eventTypes) | `os_ruling_pending_primary` / `os_ruling_pending_prior` both publish the official wording **“Official Scorer Ruling Pending”** — used verbatim in the scoring log and feed. |
| [`statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,atBatIndex,about,startTime,endTime,count,outs,result,description,playEvents`](https://statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,atBatIndex,about,startTime,endTime,count,outs,result,description,playEvents) | The game-state capture reads only published official fields: `about.startTime`/`about.endTime` (event instants), `count.outs`, per-pitch `playEvents[].count`, `result.description` (official wording). Fields absent from a projection are left blank, never inferred (E6). |
| [`statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,atBatIndex,startTime,endTime,playEvents,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId`](https://statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,atBatIndex,startTime,endTime,playEvents,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId) | Play-level `reviewDetails` (`MC`, not overturned, `challengeTeamId: 140`) carry **no separate review timestamp** — exact challenge instant remains unverified (cross-ref `PBP2-014`). |
| [`statsapi.mlb.com/api/v1/gameStatus`](https://statsapi.mlb.com/api/v1/gameStatus) | Official review/ruling registry wording (47/47 entries) — the only source for tracker labels; raw payload dumps are never rendered. |

Fixture provenance: [`docs/verification-report.md`](../docs/verification-report.md) — payload
fixtures copied verbatim from official StatsAPI responses (2026-11-20); smoke suite replays them.

## Task-by-task result

| Task | Shipped | Verification |
|---|---|---|
| `E1` Claim first | Claim pushed before any other work (`61edb7e`) | Board record in `COORDINATION.md` |
| `E2` Ordering & timestamps | Sort key = official event timestamp, else `firstSeen`, never `lastSeen`; rows show the official event time, observed time secondary (built on R1's `eventTimeCell`) | smoke [15] `E-2` (timestamped rows first, untimestamped follow) + pre-existing “Newest official event” check |
| `E3` Tracker bloat / legacy note | Raw `reviewDetails` dumps never rendered (registry wording only); the “Before-review score was not observed …” sentence is absent from product text **and** dropped from persisted legacy logs on restore | smoke `E-3` ×2 (emission + restore-drop), `R3` |
| `E4` Latency | 250 ms feed scan polls the lean schedule projection (`hydrate=review` + explicit `fields`); 125 ms status sweep unchanged; conditional-`GET`/`304` and request budget documented in [`docs/latency.md`](../docs/latency.md) (session 90f895b4) | live schedule fetch above; smoke `E-4`, `R5`, `R5b` |
| `E5` Alert sound | Pleasant raindrop cue (soft sine plinks + low-pass rain bed, ~2.6 s, synthesized — no asset), on/off toggle persists, 3.5 s cooldown, cue for **every** event kind shown in the alert feed incl. ABS, first-scan suppression, independent Test-sound button | smoke `E-5` (ABS chimes; first scan suppresses already-resolved events), `G-3` ×4, `R6`, `R6b` — pleasantness itself is subjective → flagged `E19-2` (§20) |
| `E6` Game-state capture | Before/after snapshots to the second (`score · count · outs · inning · batter vs pitcher` + exact official wording when it differs), persisted with the entry through refresh; per-event capture (`stateBefore`/`stateAfter`) layered with session 90f895b4's `Official.snapshot` (`gameState`/`eventState`) | live playByPlay field check above; smoke `E-6` ×2, `R7` |
| `E7` Official Scoring Log | [`scoring.html`](../scoring.html) renders pending rulings + scoring changes with an official source link per row; own `mlbp.scoringlog.*` namespace, survives refresh, separate from the alert system (session 90f895b4's integrated log + `server.mjs` endpoint kept) | smoke `R8`, `R8b`, `R8c`, `R8d`; isolation (no `mlbp.feedlog.*`/`mlbp.pref.*` keys written by the scoring page) |
| `E8` Site organization | Dashboard landing ([`index.html`](../index.html)) + category pages ([`findings.html`](../findings.html), [`reviews.html`](../reviews.html), [`scoring.html`](../scoring.html), [`flagged.html`](../flagged.html)); nav buttons (Scoring Log, Findings, Flagged) on the top bars | `tests/link-check` 58 refs, `tests/contract-check`, `tools/restoration-check` (all pages + static assets) |
| `E9` Verification | This document + [`flagged.html`](../flagged.html) **§20** (`E19-1…E19-5`; §19 is session 4f4caef0's) | every row carries an `https://` source or is explicitly marked unverified |
| `E10` Tests | `npm test` → **91 passed, 0 failed**; `node tests/run-all.mjs` → syntax / link / contract / jsdom-render / props-provenance all PASS; `node tools/restoration-check.mjs` → ALL CHECKS PASSED | 2026-12-09, this branch |
| `E11` Integration | PR → `main`, merged, Pages confirmed, recorded in `COORDINATION.md` | see board |

## Merge with session `arena-90f895b4` (both sides kept)

`origin/main` advanced with PRs #19/#20 (official event time, official game state, isolated
scoring log, findings hub) while this branch was in flight. Conflicts resolved without
discarding either session's work:

- `assets/js/reviews-feed.js` — kept their audio engine (`playRaindrop`, Test-sound semantics,
  `Official.snapshot`/`captureGameState`, `eventTimeCell`), kept this session's lean scan,
  first-scan suppression, `captureState` before/after rows, ordering pins; single
  `sound-test-btn` listener; chime call sites include ABS per the 2026-12-09 note.
- `scoring.html` / `assets/js/scoring-log.js` — theirs (integrated with `server.mjs`, findings
  hub and R8 tests) supersedes this session's standalone draft.
- `tests/contract-check.mjs`, `tools/smoke-test.mjs` — their `scoring-page` load-order rule and
  R2–R8 checks kept; this session's [15] section kept; suite green as one (91 checks).
- `COORDINATION.md`, nav HTML — both sessions' claims and buttons kept.

## Irregularities (no inference — see flagged.html §20)

1. The literal tracker strings quoted in the brief — `Official payload: reviewType MC ·
   inProgress false · isOverturned false · challengeTeamId 140` and `Before-review score was
   not observed for 823088:66:p:MC (page opened after the ruling)` — do **not** exist in this
   repository's git history (`git log --all -S`, 2026-12-09) nor in full clones of `LIVPBP` /
   `LIVPBP2`. The underlying payload (`reviewDetails` on play 66 of game 823088) and the
   `823088:66:p:MC` id are real (official link above; `PBP2-014`), so the strings came from a
   build outside this history. Left flagged; nothing reconstructed.
2. Alert sound for ABS pitch challenges implements the 2026-12-09 note (“all events … that
   shows up in the alert feed”) and deviates from the uploaded README's “(not ABS)” Test Sound
   description — confirm if the old rule is wanted back.
3. First-scan suppression (no chime for events already resolved when the page opened) is a
   deliberate design choice to keep page-open quiet; confirm if page-open should alert for
   every historical event on the date.
