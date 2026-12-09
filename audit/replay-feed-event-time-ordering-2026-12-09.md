# Replay feed event-time ordering verification

Date: `2026-12-09` · Session: `arena/e2215029-pbp2` · Repository branch: [`arena/e2215029-pbp2`](https://github.com/snapquast73-boop/PBP2/tree/arena/e2215029-pbp2)

## Official API evidence

Inspected MLB's official `GET /api/v1/game/823088/playByPlay` response with the selected fields `allPlays,about,atBatIndex,startTime,endTime,playEvents,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId`:

| Record | Official fields observed | Verification / limit | Official source |
| --- | --- | --- | --- |
| `gamePk 823088`, `atBatIndex 66`, matching the supplied `823088:66:p:MC` | `about.startTime`: `2026-09-10T22:38:53.691Z`; `about.endTime`: `2026-09-10T22:40:35.578Z`; play-level `reviewDetails`: `reviewType: MC`, `inProgress: false`, `isOverturned: false`, `challengeTeamId: 140` | Confirmed in MLB's returned JSON. The play-level `reviewDetails` object contains no separate timestamp for when the challenge or ruling occurred. The site's row therefore labels the supplied official `about.endTime` as **Play end**, not as the exact review instant. The exact review/ruling timestamp is unverified and is flagged for manual review. | [Official StatsAPI response](https://statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,about,atBatIndex,startTime,endTime,playEvents,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId) |
| Official timestamp field shapes | `about.startTime` / `about.endTime` on plate appearances; `playEvents[].startTime` / `playEvents[].endTime` on individual events | Confirmed in the same official response. Individual-event reviews can use that event's start time; play-level review details only identify the containing play. | [Official StatsAPI response](https://statsapi.mlb.com/api/v1/game/823088/playByPlay?fields=allPlays,about,atBatIndex,startTime,endTime,playEvents,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId) |

## Implemented behavior

- Replay rows and the Under-Review strip sort newest-first by the parsed official timestamp, not `lastSeen` / browser retrieval time. Rows without a valid official timestamp are kept after timestamped rows and display `Event time unavailable`; no substitute clock value is invented.
- Individual review events use the official `playEvents[index].startTime` (or that event's `endTime` only when a start time is absent). Play-level reviews, scorer-pending rows, and scoring changes use the official play timestamp and identify it as `Play end` (or `Play start` only if end time is absent).
- For `823088:66:p:MC`, the displayed time is the official play end at `2026-09-10T22:40:35.578Z`, visibly labeled **Play end**. This is not asserted to be the exact instant the review happened.
- A missing before-review score remains blank. The previous routine note `Before-review score was not observed ... (page opened after the ruling)` is neither created nor rendered; that legacy note is filtered when loading existing logs. No missing score is inferred.
- The dedicated **Scoring Log** view includes both pending official-scorer rulings and detected scoring changes; rows continue to use the existing per-date persistent feed log. The UI suppresses internal event-type/source-code payload details.

## Verification performed

- MLB source reviewed directly through the Arena page-fetch tool; the exact sample values and timestamp limitation above were read from the returned official JSON.
- Regression coverage added to `tools/smoke-test.mjs` for timestamp extraction, stable newest-first ordering independent of `lastSeen`, no fabricated timestamp, omission of the unobserved-before-score note, and inclusion of both pending and changed rulings in Scoring Log.
- Full local test commands and results are recorded in `COORDINATION.md` after execution.

## Flagged item

`PBP2-014` on [`flagged.html`](../flagged.html): MLB's inspected play-level review shape does not expose the exact review/ruling timestamp as a separate field. Until MLB exposes one, the page accurately labels the containing play's official end time rather than presenting it as the exact review instant.

## Follow-up (2026-12-09 session): official snapshot timecodes

- `https://statsapi.mlb.com/api/v1.1/game/823088/feed/live/timestamps` returns the official UTC snapshot timecode array for the game (verified: `20260910_174004` … `20260910_224320`).
- `https://statsapi.mlb.com/api/v1.1/game/823088/feed/live/diffPatch?startTimecode=20260910_224025` streams official RFC 6902 patches; the MC `reviewDetails` for play 66 first appears at timecode **`20260910_224035`** — 3 s after the play end time `22:40:35.578Z`. This is the official publication instant of the review details, recorded as evidence for PBP2-014/PBP2-018; not wired into polling.
- Full review: `audit/line-by-line-review-2026-12-09.md`.
