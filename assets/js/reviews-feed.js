/* ============================================================================
 * reviews-feed.js — the all-games Replay Feed (reviews.html)
 *
 * Scans every game on the slate for review events and renders them as a live,
 * chat-style feed:
 *   - manager challenges (M*), umpire/crew-chief reviews (N*), instant replay
 *     (IH), boundary calls (umpire-side home run / fair-foul / stadium-boundary
 *     reviews; charged manager challenges of those plays stay challenges)
 *   - ABS pitch challenges (MJ/NJ) with count before/after
 *   - official-scorer pending rulings (os_ruling_pending_*)
 *   - official scoring changes, detected by diffing each completed play's
 *     classification between polls
 *
 * Every tracked entry is persisted through feed-log.js (localStorage + the
 * optional server store) and restored on the next visit.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var Reviews = global.Reviews;
  var FeedLog = global.FeedLog;

  /* --- latency -------------------------------------------------------------
   * Every game on a live slate is polled continuously, and a game whose
   * official status flips to a review is fetched out of band the moment the
   * 125 ms status sweep sees it.  `PLAYBYPLAY_FIELDS` is a projection, so a
   * whole game's play-by-play costs a few tens of KB; raising the parallelism
   * keeps a 15-game slate inside the same second. */
  var SCAN_MS = 200;            /* full play-by-play rescan cadence, live games */
  var STATUS_SWEEP_MS = 125;    /* official status-code sweep */
  var STATE_MS = 1000;          /* official game-state snapshot (to the second) */
  /* The slate itself is re-read once a second: the game list and the
   * review/ABS counters do not change between pitches, and holding them in
   * memory leaves the 200 ms scan to do nothing but the per-game play-by-play
   * that actually carries the event. */
  var SLATE_MS = 1000;
  var FETCH_CONCURRENCY = 10;   /* parallel per-game fetches */
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  /* The chime is a short, pleasant notification, not a once-a-minute alarm:
   * coalescing is only there to stop a burst of rows from stacking a dozen
   * sounds on top of each other. */
  var SOUND_COOLDOWN_MS = 600;

  /* `startTime`/`endTime` (official event clock, second precision) are part of
   * the projection on both `about` and `playEvents` — verified 2026-12-09 on
   * /api/v1/game/824960/playByPlay and /api/v1/game/823109/playByPlay. */
  var PLAYBYPLAY_FIELDS = 'allPlays,about,atBatIndex,hasReview,isComplete,inning,halfInning,isTopInning,isScoringPlay,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,id,fullName,pitcher,' +
    'playEvents,details,call,reviewDetails,isOverturned,inProgress,reviewType,challengeTeamId,runners,' +
    'isScoringEvent,playIndex,movement,index,isPitch,pitchNumber,type,startTime,endTime,hasOutcome';

  var COUNTERS_FIELDS = 'gameData,review,absChallenges,hasChallenges,away,home,used,remaining,usedSuccessful,usedFailed';

  var FILTERS = [
    { id: 'all', label: 'All' },
    { id: 'abs', label: 'ABS' },
    { id: 'challenges', label: 'Challenges' },
    { id: 'reviews', label: 'Reviews' },
    { id: 'boundary', label: 'Boundary Calls' },
    { id: 'under', label: 'Under Review' },
    { id: 'risk', label: '⚠️ Runs at Risk' },
    { id: 'scoring', label: '✏️ Scoring Changes' },
  ];

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    filter: 'all',
    games: [],
    log: null,
    entries: [],
    snapshots: Object.create(null),
    irregularities: Object.create(null),
    /* Internal observation notes (payload-key level). Persisted, audited, and
     * never rendered in the product feed. */
    audit: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    scanning: false,
    scanError: null,
    soundOn: false,
    /* ABS pitch challenges are routine (several per game) and were deliberately
     * silent in the original product; the chime for them is opt-in and
     * persisted, so the owner can decide rather than having it forced. */
    absSoundOn: false,
    notifyOn: false,
    lastChimeAt: 0,
    lastScanAt: 0,
    timers: { scan: null, sweep: null, state: null, countdown: null },
    /* Official game state, captured to the second, per gamePk:
     *   observed[] = [{t, state}] newest last (bounded ring, survives saves)
     *   alertState[] = [{eventId, before, after}] one capture per alert */
    gameState: Object.create(null),
    nextScanAt: 0,
    lastRenderSignature: '',
    counterCache: Object.create(null),
    absFetchedRevCount: Object.create(null),
    lastGameDate: undefined,
    lookingForRecent: false,
    slateAt: 0,
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('status-line');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  function urlDate() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      return MLB.isValidISODate(d) ? d : null;
    } catch (e) { return null; }
  }

  /* Keep the address bar in step with the selected date (shareable links).
   * Guarded: history.replaceState is not writable in every embedding context. */
  function syncUrl() {
    try {
      var url = new URL(global.location.href);
      if (url.searchParams.get('date') === state.date) return;
      url.searchParams.set('date', state.date);
      global.history.replaceState(null, '', url.toString());
    } catch (e) { /* ignore */ }
  }

  function syncNav() {
    var picker = $('date-picker');
    if (picker && picker.value !== state.date) picker.value = state.date;
    var label = $('date-label');
    if (label) label.textContent = MLB.formatDateLabel(state.date);
    var backLink = document.querySelector('a.btn[href^="index.html"]');
    if (backLink) backLink.setAttribute('href', 'index.html?date=' + encodeURIComponent(state.date));
    syncUrl();
  }

  function parseDate() {
    /* A ?date=YYYY-MM-DD deep link (reviews.html?date=2026-10-28) wins over the
     * picker, so a shared or bookmarked URL always opens the date it names. */
    var fromUrl = urlDate();
    if (fromUrl) return fromUrl;
    var input = $('date-picker');
    var value = input && input.value;
    return MLB.isValidISODate(value) ? value : MLB.todayISO();
  }

  /* ------------------------------------------------------------ log helpers */

  function upsertEntry(entry) {
    if (!entry || !entry.id) return false;
    var index = -1;
    for (var i = 0; i < state.entries.length; i += 1) {
      if (state.entries[i].id === entry.id) { index = i; break; }
    }
    var now = Date.now();
    if (index === -1) {
      entry.firstSeen = entry.firstSeen || now;
      entry.lastSeen = now;
      state.entries.push(entry);
      return true;
    }
    var prev = state.entries[index];
    var merged = Object.assign({}, prev, entry);
    merged.firstSeen = prev.firstSeen || now;
    merged.lastSeen = now;
    /* The official event clock belongs to the event, not to this poll: keep the
     * first value that was published for the id so a later, partial payload
     * cannot move the row in the ordering. */
    if (prev.eventTime && !entry.eventTime) merged.eventTime = prev.eventTime;
    if (prev.eventStartTime && !entry.eventStartTime) merged.eventStartTime = prev.eventStartTime;
    if (prev.scoreTracker && entry.scoreTracker) {
      merged.scoreTracker = Object.assign({}, prev.scoreTracker, entry.scoreTracker);
      /* Never overwrite an observed "before" score with a later guess. */
      if (prev.scoreTracker.before && !entry.scoreTracker.before) {
        merged.scoreTracker.before = prev.scoreTracker.before;
      }
    }
    state.entries[index] = merged;
    return false;
  }

  /* ------------------------------------------------- official game state
   *
   * The official state of a game at one instant, read from the same
   * feed/live linescore the rest of the site uses.  Field paths verified
   * 2026-12-09 on
   *   /api/v1.1/game/824960/feed/live?fields=gameData,...liveData,linescore,...
   * Every field is copied as published; anything absent stays null so the UI
   * can leave it blank instead of guessing. */
  function snapshotState(gamePk, payload, atISO) {
    var gd = (payload && payload.gameData) || {};
    var ls = (payload && payload.liveData && payload.liveData.linescore) || null;
    var status = gd.status || {};
    if (!ls && !status.abstractGameState) return null;
    var teams = (ls && ls.teams) || {};
    var awayRuns = teams.away && typeof teams.away.runs === 'number' ? teams.away.runs : null;
    var homeRuns = teams.home && typeof teams.home.runs === 'number' ? teams.home.runs : null;
    var offense = (ls && ls.offense) || {};
    var defense = (ls && ls.defense) || {};
    function nameOf(node) { return (node && node.fullName) || null; }
    return {
      at: atISO || new Date().toISOString(),
      gamePk: gamePk,
      status: status.abstractGameState || null,
      statusCode: status.statusCode || null,
      statusDetail: status.detailedState || null,
      inning: ls && typeof ls.currentInning === 'number' ? ls.currentInning : null,
      inningOrdinal: (ls && ls.currentInningOrdinal) || null,
      half: (ls && (ls.inningState || ls.inningHalf)) || null,
      isTop: ls && typeof ls.isTopInning === 'boolean' ? ls.isTopInning : null,
      balls: ls && typeof ls.balls === 'number' ? ls.balls : null,
      strikes: ls && typeof ls.strikes === 'number' ? ls.strikes : null,
      outs: ls && typeof ls.outs === 'number' ? ls.outs : null,
      awayRuns: awayRuns,
      homeRuns: homeRuns,
      score: (awayRuns === null || homeRuns === null) ? null : { away: awayRuns, home: homeRuns },
      batter: nameOf(offense.batter),
      pitcher: nameOf(defense.pitcher),
      onFirst: nameOf(offense.first),
      onSecond: nameOf(offense.second),
      onThird: nameOf(offense.third),
    };
  }

  /* Official pitch counts are not part of the linescore; MLB publishes them in
   * the box score (`teams.{away,home}.teamStats.pitching.numberOfPitches`,
   * verified 2026-12-09 on /api/v1/game/824960/boxscore?fields=teams,...).
   * That document is far heavier than the state projection, so it is read on a
   * slower cadence and stamped with its OWN observation time — the row never
   * implies the counts were observed at the same second as the other fields. */
  var PITCHES_MS = 10000;

  function pitchSnapshot(gamePk, box, atISO) {
    if (!box || !box.teams) return null;
    function teamPitches(side) {
      var ts = box.teams[side] && box.teams[side].teamStats;
      var n = ts && ts.pitching && ts.pitching.numberOfPitches;
      return typeof n === 'number' && isFinite(n) ? n : null;
    }
    /* The pitcher of record for each side is the LAST entry of that side's
     * `pitchers[]` array — the arm currently on the mound, as ordered by MLB. */
    function currentPitcher(side) {
      var team = box.teams[side] || {};
      var ids = Array.isArray(team.pitchers) ? team.pitchers : [];
      var id = ids.length ? ids[ids.length - 1] : null;
      if (id === null) return null;
      var p = team.players && team.players['ID' + id];
      if (!p) return { id: id, name: null, pitches: null };
      var st = p.stats && p.stats.pitching;
      var n = st && st.numberOfPitches;
      return {
        id: id,
        name: (p.person && p.person.fullName) || null,
        pitches: typeof n === 'number' && isFinite(n) ? n : null,
      };
    }
    var awayP = currentPitcher('away');
    var homeP = currentPitcher('home');
    return {
      at: atISO,
      away: teamPitches('away'),
      home: teamPitches('home'),
      awayPitcher: awayP,
      homePitcher: homeP,
    };
  }

  /* Human-readable official state line. Absent values print as "—" and are
   * never substituted. */
  function stateLine(state, pitches) {
    if (!state) return '';
    var bits = [];
    if (state.score) bits.push('Score ' + state.score.away + '–' + state.score.home);
    else bits.push('Score —');
    if (state.inning) bits.push(String(state.half || '').trim() + ' ' + (state.inningOrdinal || state.inning));
    if (state.balls !== null && state.strikes !== null) bits.push('Count ' + state.balls + '-' + state.strikes);
    bits.push(state.outs === null ? 'Outs —' : state.outs + ' out' + (state.outs === 1 ? '' : 's'));
    bits.push('Batter ' + (state.batter || '—'));
    bits.push('Pitcher ' + (state.pitcher || '—'));
    var bases = [state.onFirst ? '1B ' + state.onFirst : null, state.onSecond ? '2B ' + state.onSecond : null,
      state.onThird ? '3B ' + state.onThird : null].filter(Boolean);
    bits.push(bases.length ? bases.join(', ') : 'Bases empty');
    if (state.statusDetail) bits.push(state.statusDetail);
    if (pitches && (pitches.away !== null || pitches.home !== null)) {
      var countText = 'Pitches ' + (pitches.away === null ? '—' : pitches.away) + '–' +
        (pitches.home === null ? '—' : pitches.home);
      /* The fielding team is the home side in the top half, the away side in the
       * bottom half — exactly the linescore's `isTopInning`. */
      var pitcher = state.isTop ? pitches.homePitcher : pitches.awayPitcher;
      if (pitcher && pitcher.pitches !== null && pitcher.name) {
        countText += ' (' + pitcher.name + ' ' + pitcher.pitches + ')';
      }
      bits.push(countText + ' as of ' + MLB.formatEventTime(pitches.at));
    }
    return bits.join(' · ');
  }

  /* Ring of observed official states for one game (bounded so a nine-inning
   * game cannot grow the saved log without limit). */
  var OBSERVED_MAX = 60;

  function rememberState(gamePk, state) {
    if (!gamePk || !state) return;
    var bucket = state_bucket(gamePk);
    var last = bucket.observed[bucket.observed.length - 1];
    /* Only record a change: an unchanged state every second would be noise. */
    if (last && last.signature === stateSignature(state)) return;
    bucket.observed.push({ t: state.at, signature: stateSignature(state), state: state });
    while (bucket.observed.length > OBSERVED_MAX) bucket.observed.shift();
  }

  function stateSignature(st) {
    return [st.status, st.statusCode, st.inning, st.half, st.balls, st.strikes, st.outs,
      st.awayRuns, st.homeRuns, st.batter, st.pitcher, st.onFirst, st.onSecond, st.onThird,
      st.statusDetail].join('|');
  }

  function state_bucket(gamePk) {
    var key = String(gamePk);
    if (!state.gameState[key]) state.gameState[key] = { observed: [], alerts: [] };
    if (!Array.isArray(state.gameState[key].alerts)) state.gameState[key].alerts = [];
    if (!Array.isArray(state.gameState[key].observed)) state.gameState[key].observed = [];
    return state.gameState[key];
  }

  /* Latest official pitch counts for a game (own stamp; see pitchSnapshot). */
  function rememberPitches(gamePk, pitches) {
    if (!gamePk || !pitches) return;
    state_bucket(gamePk).pitches = pitches;
  }

  function latestPitchSnapshot(gamePk) {
    var bucket = state.gameState[String(gamePk)];
    return (bucket && bucket.pitches) || null;
  }

  function latestState(gamePk) {
    var bucket = state.gameState[String(gamePk)];
    if (!bucket || !bucket.observed.length) return null;
    return bucket.observed[bucket.observed.length - 1].state;
  }

  /* The official state immediately before `isoTime`: the newest observation
   * stamped at or before it.  Never interpolated, never guessed. */
  function stateBefore(gamePk, isoTime) {
    var bucket = state.gameState[String(gamePk)];
    if (!bucket || !bucket.observed.length) return null;
    var target = Reviews.timeOf(isoTime);
    var observed = bucket.observed;
    if (target === null) return null;
    var found = null;
    for (var i = 0; i < observed.length; i += 1) {
      var t = Reviews.timeOf(observed[i].t);
      if (t !== null && t <= target) found = observed[i].state;
    }
    return found;
  }

  /* Capture before/after for one alert.  `before` is the last observed state
   * at or before the event's official clock; `after` is the current official
   * state when the alert was raised.  Stored per event so a refresh shows the
   * same pair instead of a new one. */
  function captureAlertState(entryId, gamePk, eventTime) {
    if (!entryId || !gamePk) return null;
    var bucket = state_bucket(gamePk);
    var existing = bucket.alerts.find(function (a) { return a.eventId === entryId; });
    if (existing) return existing;
    var capture = {
      eventId: entryId,
      capturedAt: new Date().toISOString(),
      eventTime: eventTime || null,
      before: stateBefore(gamePk, eventTime) || latestState(gamePk) || null,
      after: latestState(gamePk) || null,
    };
    bucket.alerts.push(capture);
    while (bucket.alerts.length > 120) bucket.alerts.shift();
    return capture;
  }

  function alertStateFor(entryId) {
    var keys = Object.keys(state.gameState);
    for (var i = 0; i < keys.length; i += 1) {
      var found = (state.gameState[keys[i]].alerts || []).find(function (a) { return a.eventId === entryId; });
      if (found) return found;
    }
    return null;
  }

  /* ------------------------------------------------------------ event clock */

  /* The official time an entry happened.  Ordering, the row timestamp and the
   * "observed vs. event" wording all come from this one value. */
  function entryEventTime(entry) {
    if (!entry) return null;
    if (entry.review && entry.review.eventTime) return entry.review.eventTime;
    if (entry.pending && entry.pending.eventTime) return entry.pending.eventTime;
    if (entry.change && entry.change.eventTime) return entry.change.eventTime;
    return null;
  }

  function entryEventMs(entry) {
    return Reviews.timeOf(entryEventTime(entry));
  }

  /* Newest event first, ordered by the official event clock and nothing else.
   * Ties are broken by the stable parts of the entry id (game, at-bat, event),
   * never by when this browser happened to see the row — that was the cause of
   * rows shuffling up and down as polls landed. */
  function compareByEventTime(a, b) {
    var ta = entryEventMs(a);
    var tb = entryEventMs(b);
    if (ta !== null && tb !== null && ta !== tb) return tb - ta;
    if (ta !== null && tb === null) return -1;
    if (ta === null && tb !== null) return 1;
    var ga = Number(a && a.gamePk) || 0;
    var gb = Number(b && b.gamePk) || 0;
    if (ga !== gb) return gb - ga;
    var ia = a && a.review && typeof a.review.atBatIndex === 'number' ? a.review.atBatIndex : -1;
    var ib = b && b.review && typeof b.review.atBatIndex === 'number' ? b.review.atBatIndex : -1;
    if (ia !== ib) return ib - ia;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  }

  /* Two different kinds of note, deliberately kept apart:
   *
   *   noteAudit()        internal observation, persisted in the log and
   *                      published on flagged.html.  It is NOT part of the
   *                      product UI: a row never prints payload keys or
   *                      database ids ("Before-review score was not observed
   *                      for 823088:66:p:MC …" was exactly that).
   *   noteIrregularity() the rare, user-actionable disagreement between two
   *                      official sources; it may be shown, in plain words,
   *                      on the row it belongs to.
   *
   * Both are persisted under the same `irregularities` key so an existing log
   * keeps merging, and both are pushed to the scoring/audit record. */
  function noteAudit(gamePk, text) {
    if (!gamePk || !text) return;
    var list = state.audit[gamePk] || [];
    if (list.indexOf(text) === -1) {
      list.push(text);
      state.audit[gamePk] = list.slice(-120);
    }
    if (global.ScoringLog && typeof global.ScoringLog.noteAudit === 'function') {
      global.ScoringLog.noteAudit({ gamePk: gamePk, text: text, at: new Date().toISOString() });
    }
  }

  function noteIrregularity(gamePk, text) {
    if (!gamePk || !text) return;
    var list = state.irregularities[gamePk] || [];
    if (list.indexOf(text) === -1) {
      list.push(text);
      state.irregularities[gamePk] = list.slice(-30);
    }
  }

  function persist(expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!state.log) state.log = FeedLog.emptyPayload(state.date);
    state.log.entries = state.entries.slice();
    state.log.snapshots = state.snapshots;
    state.log.irregularities = state.irregularities;
    state.log.gameState = state.gameState;
    state.log.audit = state.audit;
    state.log.savedAt = Date.now();
    FeedLog.save(state.date, state.log);
  }

  function adoptLog(log) {
    if (!log) return;
    if (log.date && MLB.isValidISODate(log.date) && log.date !== state.date) return;
    state.log = log;
    state.entries = Array.isArray(log.entries)
      ? log.entries.filter(function (e) {
          return !e || !e.officialDate || e.officialDate === state.date;
        })
      : [];
    state.snapshots = log.snapshots || Object.create(null);
    state.irregularities = log.irregularities || Object.create(null);
    /* Restored second-level state captures: the alert's before/after pair is
     * part of the record, so a refresh keeps showing the pair that was
     * actually observed rather than inventing a new one. */
    state.gameState = log.gameState && typeof log.gameState === 'object' ? log.gameState : Object.create(null);
    state.audit = log.audit && typeof log.audit === 'object' ? log.audit : Object.create(null);
    /* Restored rows were not observed live: pre-mark runs-at-risk rows so the
     * warning state stays visible but the chime does not fire on restore. */
    state.entries.forEach(function (e) {
      if (e && e.review && e.review.runsAtRiskCount > 0) e.warned = true;
    });
  }

  /* ------------------------------------------------------------- scan cycle */

  function flattenGames(payload) {
    var out = [];
    ((payload && payload.dates) || []).forEach(function (d) {
      (d.games || []).forEach(function (g) { out.push(g); });
    });
    return out;
  }

  function teamsOf(game) {
    return {
      away: {
        id: game.teams && game.teams.away && game.teams.away.team ? game.teams.away.team.id : null,
        name: game.teams && game.teams.away && game.teams.away.team ? game.teams.away.team.name : '',
      },
      home: {
        id: game.teams && game.teams.home && game.teams.home.team ? game.teams.home.team.id : null,
        name: game.teams && game.teams.home && game.teams.home.team ? game.teams.home.team.name : '',
      },
    };
  }

  function finalGraceDelay(finalFirstSeen, elapsed) {
    if (elapsed < 2 * 60 * 1000) return 1000;
    if (elapsed < 5 * 60 * 1000) return 2500;
    return 15000;
  }

  function shouldFetch(game, now) {
    var status = (game.status && game.status.abstractGameState) || '';
    var pk = game.gamePk;
    if (status === 'Live') {
      state.nextDue[pk] = now + SCAN_MS;
      return true;
    }
    if (status === 'Final') {
      if (!state.finalSeen[pk]) state.finalSeen[pk] = now;
      var elapsed = now - state.finalSeen[pk];
      if (elapsed > FINAL_GRACE_MS) return false;
      var due = state.nextDue[pk] || 0;
      if (now < due) return false;
      state.nextDue[pk] = now + finalGraceDelay(state.finalSeen[pk], elapsed);
      return true;
    }
    return false;
  }

  /* One round-trip per game per scan: the play-by-play and the official game
   * state (status + review/ABS counters + linescore) are requested together,
   * so a review is never delayed waiting for a second request. */
  function fetchGame(game) {
    var status = (game.status && game.status.abstractGameState) || '';
    var prevCount = state.absFetchedRevCount[game.gamePk];
    var pbpPromise = MLB.playByPlay(game.gamePk, { fields: PLAYBYPLAY_FIELDS, retries: 0 });
    /* The state projection is small and carries the counters, so it replaces
     * the old separate counters request during live play. */
    var stateWanted = status === 'Live' || prevCount === undefined || prevCount > 0;
    var statePromise = stateWanted
      ? MLB.liveState(game.gamePk).catch(function () { return null; })
      : Promise.resolve(null);
    return Promise.all([pbpPromise, statePromise])
      .then(function (parts) {
        return { game: game, payload: parts[0], statePayload: parts[1], countersPayload: parts[1] };
      })
      .catch(function (err) {
        return { game: game, payload: null, statePayload: null, countersPayload: null, error: err };
      });
  }

  function runLimited(items, limit, worker) {
    var index = 0;
    var active = 0;
    return new Promise(function (resolve) {
      if (!items.length) { resolve(); return; }
      function next() {
        if (index >= items.length && active === 0) { resolve(); return; }
        while (active < limit && index < items.length) {
          var item = items[index];
          index += 1;
          active += 1;
          worker(item).then(function () {
            active -= 1;
            next();
          });
        }
      }
      next();
    });
  }

  function ingestGame(result, expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!result || !result.payload) {
      if (result && result.error && !(result.error && result.error.quiet)) {
        state.scanError = result.error;
      }
      return;
    }
    var game = result.game;
    var plays = Reviews.playsOf(result.payload);
    var teams = teamsOf(game);

    /* Official game state first, so the before/after capture for any alert
     * raised below is stamped with the state observed in this same poll. */
    if (result.statePayload) {
      var observedState = snapshotState(game.gamePk, result.statePayload, new Date().toISOString());
      if (observedState) rememberState(game.gamePk, observedState);
    } else if (result.payload) {
      /* playByPlay alone has no linescore; skip rather than fill in. */
    }

    var meta = { gamePk: game.gamePk, teams: teams, feed: result.payload };

    /* ---- reviews */
    var reviews = Reviews.extractReviews(plays, meta);
    reviews.forEach(function (review) {
      var existing = state.entries.find(function (e) { return e.id === review.id; });
      var before = existing && existing.scoreTracker && existing.scoreTracker.before ? existing.scoreTracker.before : null;

      var scoreTracker = {
        before: before,
        possible: null,
        actual: null,
        /* Why a cell is blank, in plain words, only where it is blank. A row
         * that simply was not open before the ruling shows a dash on the
         * Before line instead of a database-key note in the middle of the
         * feed row (that note is still kept in the log for audit and on
         * flagged.html, it just is not part of the product UI). */
        beforeNote: '',
      };

      if (review.inProgress) {
        /* Call-on-field score while the review is still open = the score the
         * review is deciding on.  Taken from the official linescore/result. */
        scoreTracker.before = review.score || before;
      } else {
        scoreTracker.actual = review.scoreAfter || null;
        if (!scoreTracker.before) {
          scoreTracker.beforeNote = 'not observed — this page opened after the ruling';
          noteAudit(game.gamePk, 'Before-review score was not observed for ' + review.id + ' (page opened after the ruling).');
        }
      }
      if (scoreTracker.before && review.runsAtRiskCount > 0) {
        scoreTracker.possible = {
          away: scoreTracker.before.away,
          home: scoreTracker.before.home,
        };
        scoreTracker.possible[review.battingSide] = Math.max(0, scoreTracker.possible[review.battingSide] - review.runsAtRiskCount);
      }

      var entry = {
        id: review.id,
        kind: 'review',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        review: review,
        scoreTracker: scoreTracker,
        /* Official clock of the event (never the fetch time). */
        eventTime: review.eventTime || null,
        eventStartTime: review.eventStartTime || null,
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
      };

      var isNew = upsertEntry(entry);
      if (isNew) captureAlertState(review.id, game.gamePk, review.eventTime);
      /* Always operate on the stored entry: upsertEntry merges into the
       * existing object, so flags like `warned` live there. */
      entry = state.entries.find(function (e) { return e.id === entry.id; }) || entry;

      /* Uploaded reviews.html button title (aef1a74c L39): "a gentle raindrop
       * chime for new challenges/reviews/boundary calls, official-scorer
       * pending rulings and official scoring changes (not ABS), and the same
       * chime whenever an active review could remove a run already on the
       * scoreboard". */
      if (isNew && (!review.isABS || state.absSoundOn)) chime('review');
      if (review.runsAtRiskCount > 0 && !entry.warned) {
        /* "whenever an active review could remove a run" — chime the moment
         * the condition first becomes visible (including mid-review), then
         * mark the entry so it never re-chimes. Restored rows are pre-marked
         * in adoptLog (not observed live). */
        entry.warned = true;
        chime('risk');
        notifyRunAtRisk(review, teams);
      }
    });

    /* ---- official-scorer pending rulings */
    var pending = Reviews.pendingRulings(plays, meta);
    pending.forEach(function (row) {
      var isNewPending = upsertEntry({
        id: row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        pending: row,
        eventTime: row.eventTime || null,
        eventStartTime: row.eventStartTime || null,
        review: {
          typeLabel: 'Official Scorer Ruling Pending',
          reason: row.eventType === 'os_ruling_pending_primary' ? 'Primary event ruling pending' : 'Prior event ruling pending',
          inningLabel: row.inningLabel,
          description: row.description,
          batter: { name: row.batter },
          pitcher: { name: row.pitcher },
          outcome: 'Pending',
          isABS: false,
          isBoundary: false,
          runsAtRiskCount: 0,
          family: 'pending',
        },
      });
      if (isNewPending) {
        captureAlertState(row.id, game.gamePk, row.eventTime);
        chime('pending');
      }
    });

    /* ---- official scoring changes */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      var changeId = game.gamePk + ':' + change.atBatIndex + ':scoring-change';
      var isNewChange = upsertEntry({
        id: changeId,
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        change: change,
        eventTime: change.eventTime || null,
        eventStartTime: change.eventStartTime || null,
        review: {
          typeLabel: 'Official Scoring Change',
          reason: '',
          inningLabel: change.inningLabel,
          description: 'Initial call: ' + (change.from.description || '') + ' → Final: ' + (change.to.description || ''),
          batter: { name: change.batter },
          pitcher: { name: '' },
          outcome: 'Reclassified',
          isABS: false,
          isBoundary: false,
          runsAtRiskCount: 0,
          family: 'scoring',
        },
      });
      if (isNewChange) {
        captureAlertState(changeId, game.gamePk, change.eventTime);
        chime('scoring');
      }
      if (state.log) {
        state.log.grace = state.log.grace || {};
        state.log.grace[game.gamePk] = Date.now();
      }
    });

    diff.edits.forEach(function (edit) {
      noteAudit(game.gamePk, 'Play ' + edit.atBatIndex + ' edited without reclassification (' +
        edit.inningLabel + ') — flagged, not corrected.');
    });
    diff.vanished.forEach(function (gone) {
      noteAudit(game.gamePk, 'Play ' + gone.atBatIndex + ' (' + gone.inningLabel +
        ') disappeared from the payload after being observed — flagged, not corrected.');
    });

    /* ---- counter regressions & official MGR / ABS counters */
    state.counterCache = state.counterCache || Object.create(null);
    var prevCached = state.counterCache[game.gamePk] || null;
    var gdCounters = (result.countersPayload && result.countersPayload.gameData) || null;
    var rawMgr = (gdCounters && gdCounters.review) || result.payload.review || (game.review || null);
    var rawAbs = (gdCounters && gdCounters.absChallenges) || result.payload.absChallenges || null;
    var reviewCounters = Reviews.managerCounters(rawMgr) || (prevCached && prevCached.manager) || null;
    var absCounters = Reviews.absCounters(rawAbs) || (prevCached && prevCached.abs) || null;
    state.absFetchedRevCount[game.gamePk] = reviews.length;

    var regression = Reviews.counterRegression(prevCached, {
      manager: reviewCounters, abs: absCounters,
    });
    if (regression) {
      regression.forEach(function (note) {
        noteAudit(game.gamePk, 'Official counter ' + note + ' — flagged, not corrected.');
      });
    }
    state.counterCache[game.gamePk] = {
      manager: reviewCounters,
      abs: absCounters,
      awayAbbr: UI.abbr(teams.away),
      homeAbbr: UI.abbr(teams.home),
    };
  }

  /* ------------------------------------------------------ official state pass
   *
   * Separate from the alert scan and deliberately cheap: one projected
   * feed/live per live game per second, recorded only when something changed.
   * This is what makes "before" and "after" real observations at second
   * resolution instead of guesses reconstructed later. */
  function statePass() {
    if (document.hidden) return;
    var seq = state.dateSeq;
    var date = state.date;
    var live = state.games.filter(function (g) {
      return g && g.status && g.status.abstractGameState === 'Live';
    });
    if (!live.length) return;

    /* The lightweight state every second… */
    runLimited(live, FETCH_CONCURRENCY, function (game) {
      if (seq !== state.dateSeq || date !== state.date) return Promise.resolve();
      return MLB.liveState(game.gamePk).catch(function () { return null; }).then(function (payload) {
        if (!payload) return;
        if (seq !== state.dateSeq || date !== state.date) return;
        var st = snapshotState(game.gamePk, payload, new Date().toISOString());
        if (st) rememberState(game.gamePk, st);
      });
    }).then(function () {
      if (seq !== state.dateSeq || date !== state.date) return;
      persist(seq, date);
      renderIfChanged();
    });

    /* …and the official pitch counts on a slower cadence (heavier document,
     * stamped with its own observation time). */
    var now = Date.now();
    var pitchDue = live.filter(function (game) {
      var bucket = state.gameState[String(game.gamePk)];
      return !bucket || !bucket.pitches || (now - (Reviews.timeOf(bucket.pitches.at) || 0)) >= PITCHES_MS;
    });
    if (!pitchDue.length) return;
    runLimited(pitchDue, 4, function (game) {
      if (seq !== state.dateSeq || date !== state.date) return Promise.resolve();
      return MLB.boxscore(game.gamePk).catch(function () { return null; }).then(function (box) {
        if (!box || seq !== state.dateSeq || date !== state.date) return;
        var snap = pitchSnapshot(game.gamePk, box, new Date().toISOString());
        if (snap) rememberPitches(game.gamePk, snap);
      });
    }).then(function () {
      if (seq !== state.dateSeq || date !== state.date) return;
      persist(seq, date);
      renderIfChanged();
    });
  }

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    /* Re-read the slate at most once a second; otherwise work from the copy
     * already in memory so the 200 ms cycle is per-game play-by-play only. */
    var slateAge = Date.now() - (state.slateAt || 0);
    var slatePromise = (state.games.length && slateAge < SLATE_MS)
      ? Promise.resolve(null)
      : MLB.schedule(scanDate, { ttl: 0, retries: 0 });

    slatePromise
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        if (payload) {
          state.games = flattenGames(payload);
          state.slateAt = Date.now();
        }
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
        state.scanError = null;
        if (!due.length) {
          updateChrome();
          renderIfChanged();
          return null;
        }
        return runLimited(due, FETCH_CONCURRENCY, function (game) {
          if (scanSeq !== state.dateSeq || scanDate !== state.date) return Promise.resolve();
          return fetchGame(game).then(function (result) {
            ingestGame(result, scanSeq, scanDate);
          });
        }).then(function () {
          if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
          persist(scanSeq, scanDate);
          renderIfChanged();
          updateChrome();
        });
      })
      .catch(function (err) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanError = err;
        updateChrome();
      })
      .then(function () {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanning = false;
        state.lastScanAt = Date.now();
        scheduleScan(SCAN_MS);
      });
  }

  function scheduleScan(delay) {
    clearTimeout(state.timers.scan);
    state.nextScanAt = Date.now() + delay;
    state.timers.scan = setTimeout(scan, delay);
  }

  /* 125 ms official status sweep: catches a review the moment MLB flips it. */
  function sweep() {
    if (document.hidden) return;
    var sweepSeq = state.dateSeq;
    var sweepDate = state.date;
    if (!state.games.some(function (g) { return g.status && g.status.abstractGameState === 'Live'; })) return;
    MLB.slateStatus(sweepDate).then(function (payload) {
      if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
      var games = flattenGames(payload);
      games.forEach(function (g) {
        var review = Reviews.statusReview(g.status);
        var prev = state.statusByPk[g.gamePk];
        var nextKey = review ? review.code + '|' + review.reason : '';
        if (prev !== nextKey) {
          state.statusByPk[g.gamePk] = nextKey;
          if (review) {
            /* Out-of-band fetch: merge the hydrated slate entry (teams/gameDate/review
             * counters) because slateStatus omits those fields, then fetch immediately. */
            var hydrated = state.games.find(function (x) { return x.gamePk === g.gamePk; });
            var target = hydrated ? Object.assign({}, hydrated, { status: g.status }) : g;
            fetchGame(target).then(function (result) {
              if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
              ingestGame(result, sweepSeq, sweepDate);
              persist(sweepSeq, sweepDate);
              renderIfChanged();
              updateChrome();
            });
          }
        }
      });
    }).catch(function () { /* the scan owns error reporting */ });
  }

  /* ------------------------------------------------------------- sound/notify */

  /* ---------------------------------------------------------------- sound
   *
   * A ~3 s rain-drop: a filtered noise "patter" bed with a handful of soft
   * sine drops falling through it, echo-tails included.  It is deliberately
   * quiet, low-mid frequency and non-startling, because it is meant to be
   * listened to all season.
   *
   * Every chime is generated live (no audio files, nothing to download) and
   * every alert event in the feed gets exactly one: challenges, manager
   * challenges, umpire/crew-chief reviews, boundary calls, official-scorer
   * pending rulings, official scoring changes, and the moment a review puts
   * runs at risk. */
  var audioCtx = null;

  /* Shared 3 s raindrop.  `when` lets callers schedule it slightly in the
   * future; every node is disconnected on completion so a full day of alerts
   * cannot leak audio nodes. */
  function playRaindrop(gainScale) {
    var Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
    var t0 = audioCtx.currentTime + 0.02;
    var scale = (typeof gainScale === 'number' && isFinite(gainScale)) ? gainScale : 1;
    var stopAt = t0 + 3.0;

    var master = audioCtx.createGain();
    master.gain.setValueAtTime(0.0001, t0);
    master.gain.exponentialRampToValueAtTime(0.16 * scale, t0 + 0.25);
    master.gain.setValueAtTime(0.16 * scale, t0 + 1.9);
    master.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    master.connect(audioCtx.destination);

    /* Small room: one short echo so the drops bloom instead of clicking. */
    var echo = audioCtx.createDelay(0.5);
    echo.delayTime.value = 0.24;
    var echoGain = audioCtx.createGain();
    echoGain.gain.value = 0.22;
    master.connect(echo);
    echo.connect(echoGain);
    echoGain.connect(audioCtx.destination);

    /* 1. Rain "patter": band-limited noise, slowly modulated. */
    var seconds = 3.0;
    var frames = Math.floor(audioCtx.sampleRate * seconds);
    var buffer = audioCtx.createBuffer(1, frames, audioCtx.sampleRate);
    var data = buffer.getChannelData(0);
    var last = 0;
    for (var i = 0; i < frames; i += 1) {
      var white = Math.random() * 2 - 1;
      /* one-pole low-pass keeps it soft; the mix keeps a little air */
      last = last + 0.18 * (white - last);
      data[i] = (last * 0.55 + white * 0.06);
    }
    var noise = audioCtx.createBufferSource();
    noise.buffer = buffer;
    var noiseFilter = audioCtx.createBiquadFilter();
    noiseFilter.type = 'lowpass';
    noiseFilter.frequency.value = 2400;
    var noiseGain = audioCtx.createGain();
    noiseGain.gain.setValueAtTime(0.0001, t0);
    noiseGain.gain.exponentialRampToValueAtTime(0.32, t0 + 0.35);
    noiseGain.gain.exponentialRampToValueAtTime(0.02, t0 + 1.6);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    noise.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(master);

    /* 2. Drops: soft sines with a fast pitch fall (a drop "lands"). */
    var drops = [
      { at: 0.00, f: 1046.50, dur: 0.55, g: 0.40 },
      { at: 0.18, f: 880.00, dur: 0.60, g: 0.30 },
      { at: 0.41, f: 1318.51, dur: 0.70, g: 0.26 },
      { at: 0.72, f: 783.99, dur: 0.85, g: 0.24 },
      { at: 1.05, f: 1174.66, dur: 0.80, g: 0.20 },
      { at: 1.44, f: 659.25, dur: 1.00, g: 0.20 },
      { at: 1.86, f: 987.77, dur: 1.05, g: 0.16 },
      { at: 2.25, f: 587.33, dur: 0.70, g: 0.12 },
    ];

    drops.forEach(function (d) {
      var osc = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      osc.type = 'sine';
      var at = t0 + d.at;
      osc.frequency.setValueAtTime(d.f * 1.06, at);
      osc.frequency.exponentialRampToValueAtTime(d.f * 0.82, at + d.dur * 0.55);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(d.g * scale, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, at + d.dur);
      osc.connect(g);
      g.connect(master);
      osc.start(at);
      osc.stop(at + d.dur + 0.06);
      osc.onended = function () {
        try { osc.disconnect(); g.disconnect(); } catch (e) { /* ignore */ }
      };
    });

    noise.start(t0);
    noise.stop(stopAt + 0.05);
    noise.onended = function () {
      try {
        noise.disconnect(); noiseFilter.disconnect(); noiseGain.disconnect();
        echo.disconnect(); echoGain.disconnect(); master.disconnect();
      } catch (e) { /* ignore */ }
    };
  }

  /* One chime per alerted event.  The short cooldown only stops a burst of
   * rows from stacking sounds; it is short enough that two different games
   * alerting a second apart are both heard. */
  function chime(reason) {
    if (!state.soundOn) return;
    var now = Date.now();
    if (now - state.lastChimeAt < SOUND_COOLDOWN_MS) return;
    state.lastChimeAt = now;
    try {
      playRaindrop(1);
      if (global.console && global.console.debug) {
        global.console.debug('[replay-feed] raindrop chime for ' + (reason || 'alert'));
      }
    } catch (e) { /* audio is a nicety, never a failure path */ }
  }

  /* The toggle doubles as a test: turning it on plays the chime, and the
   * separate Test button plays it on demand without changing the setting. */
  function testSound() {
    try { playRaindrop(1); } catch (e) { /* ignore */ }
    state.lastChimeAt = Date.now();
  }

  function notifyRunAtRisk(review, teams) {
    if (!state.notifyOn) return;
    if (typeof global.Notification !== 'function') return;
    if (global.Notification.permission !== 'granted') return;
    try {
      var title = '⚠️ Run at risk — ' + UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home);
      var body = review.typeLabel + (review.reason ? ' (' + review.reason + ')' : '') +
        ' · ' + review.inningLabel + ' — ' + review.runsAtRiskCount + ' run(s) credited to the reviewed play.';
      new global.Notification(title, { body: body, tag: review.id });
    } catch (e) { /* ignore */ }
  }

  function loadPref(key, fallback) {
    try {
      var raw = global.localStorage.getItem('mlbp.pref.' + key);
      return raw === null ? fallback : raw === '1';
    } catch (e) { return fallback; }
  }

  function savePref(key, value) {
    try { global.localStorage.setItem('mlbp.pref.' + key, value ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ render */

  function entryMatches(entry, filter) {
    if (!entry) return false;
    if (filter === 'all') return (entry.kind === 'review' || entry.kind === 'pending' || entry.kind === 'scoring_change') && !(entry.review && entry.review.isABS);
    if (filter === 'abs') return entry.review && entry.review.isABS;
    if (filter === 'challenges') return entry.review && entry.review.family === 'manager';
    if (filter === 'reviews') return entry.review && (entry.review.family === 'umpire' || entry.review.family === 'replay');
    if (filter === 'boundary') return entry.review && entry.review.isBoundary;
    if (filter === 'under') return entry.review && entry.review.inProgress;
    if (filter === 'risk') return entry.review && entry.review.runsAtRiskCount > 0;
    if (filter === 'scoring') return entry.kind === 'scoring_change';
    return true;
  }

  /* Newest official event first. Sorting happens on every render from the
   * official clock, so a row can never drift up or down because a poll landed
   * late: the event time is fixed by MLB, not by this browser. */
  function visibleEntries() {
    return state.entries
      .filter(function (e) { return entryMatches(e, state.filter); })
      .sort(compareByEventTime);
  }

  function statsFor() {
    var s = { total: 0, manager: 0, umpire: 0, abs: 0, boundary: 0, under: 0, risk: 0, scoring: 0 };
    state.entries.forEach(function (e) {
      if (e.kind === 'scoring_change') { s.scoring += 1; return; }
      if (e.kind !== 'review') return;
      var r = e.review;
      if (!r) return;
      if (r.isABS) s.abs += 1; else s.total += 1;
      if (r.family === 'manager') s.manager += 1;
      if (r.family === 'umpire' || r.family === 'replay') s.umpire += 1;
      if (r.isBoundary) s.boundary += 1;
      if (r.inProgress) s.under += 1;
      if (r.runsAtRiskCount > 0) s.risk += 1;
    });
    return s;
  }

  function renderTabs() {
    var nav = $('feed-tabs');
    if (!nav) return;
    nav.innerHTML = FILTERS.map(function (f) {
      var count = state.entries.filter(function (e) { return entryMatches(e, f.id); }).length;
      return '<button class="tab-btn' + (state.filter === f.id ? ' tab-on' : '') + '" data-filter="' + f.id + '">' +
        UI.esc(f.label) + (count ? ' <span class="tab-badge">' + count + '</span>' : '') + '</button>';
    }).join('');
  }

  function renderStats() {
    var el = $('feed-stats');
    if (!el) return;
    var s = statsFor();
    var tiles = [
      { n: s.total, label: 'Reviews', cls: '' },
      { n: s.manager, label: 'Challenges', cls: '' },
      { n: s.umpire, label: 'Umpire reviews', cls: '' },
      { n: s.abs, label: 'ABS challenges', cls: '' },
      { n: s.boundary, label: 'Boundary calls', cls: '' },
      { n: s.under, label: 'Under review', cls: '' },
      { n: s.risk, label: 'Runs at risk', cls: 'is-risk' },
      { n: s.scoring, label: 'Scoring changes', cls: '' },
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<div class="stat-tile ' + t.cls + '"><div class="stat-num">' + t.n + '</div>' +
        '<div class="stat-label">' + UI.esc(t.label) + '</div></div>';
    }).join('');
  }

  function renderBanner() {
    var el = $('banner');
    if (!el) return;
    var atRisk = state.entries.filter(function (e) {
      return e.review && e.review.inProgress && e.review.runsAtRiskCount > 0;
    }).sort(compareByEventTime);
    if (!atRisk.length) { el.innerHTML = ''; return; }
    el.innerHTML = atRisk.map(function (e) {
      var r = e.review;
      return '<div class="banner-item">' +
        '⚠️ <strong>' + UI.esc(r.runsAtRiskCount + ' run' + (r.runsAtRiskCount === 1 ? '' : 's') + ' at risk') + '</strong>' +
        ' — <a class="banner-link" href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '&date=' + encodeURIComponent(state.date) + '">' +
        UI.esc(e.matchupLabel || '') + '</a> · ' + UI.esc(r.typeLabel + (r.reason ? ': ' + r.reason : '')) +
        (r.inningLabel ? ' (' + UI.esc(r.inningLabel) + ')' : '') +
      '</div>';
    }).join('');
  }

  function renderActiveStrip() {
    var el = $('active-strip');
    if (!el) return;
    var active = state.entries.filter(function (e) { return e.review && e.review.inProgress; })
      .sort(compareByEventTime);
    if (!active.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<div class="active-strip"><h3>Under review</h3><div class="active-items">' +
      active.map(function (e) {
        var r = e.review;
        var cached = state.counterCache && state.counterCache[e.gamePk];
        var bothSummary = cached ? Reviews.countersSummary(cached) : '';
        return '<div class="active-item">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(e.matchupLabel || '') + '</b></a>' +
          UI.chip(r.typeLabel + (r.reason ? ': ' + r.reason : ''), r.isABS ? 'chip-abs' : 'chip-review') +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.runsAtRiskCount ? UI.chip('⚠️ ' + r.runsAtRiskCount + ' run(s) at risk', 'chip-danger') : '') +
          (bothSummary ? '<span class="counter-note">' + UI.esc(bothSummary) + '</span>' : '') +
          '</div>';
      }).join('') + '</div></div>';
  }

  function scoreText(score) {
    if (!score || score.away === null || score.away === undefined) return '—';
    return score.away + '–' + score.home;
  }

  /* The timestamp on a row is the moment the EVENT happened, from the official
   * payload clock.  The moment this browser observed it is kept as a tooltip
   * (useful when checking latency) and never printed as the row time. */
  function eventStampHtml(entry) {
    var iso = entryEventTime(entry);
    var label = MLB.formatEventStamp(iso);
    if (!label) {
      var observed = entry.lastSeen ? new Date(entry.lastSeen).toLocaleTimeString() : '';
      return '<span class="feed-time feed-time-unknown" title="MLB has not published a clock for this event yet; the time shown is when it was first observed">' +
        UI.esc(observed ? observed + ' (observed)' : 'time not published') + '</span>';
    }
    var observedNote = entry.lastSeen
      ? 'Observed by this page at ' + new Date(entry.lastSeen).toLocaleTimeString() + ' — the time shown is the official event clock.'
      : 'Official event clock';
    return '<span class="feed-time" title="' + UI.esc(observedNote) + '">' +
      UI.esc(label) + '</span>';
  }

  function renderRow(entry) {
    var r = entry.review || {};
    var tracker = entry.scoreTracker || {};
    var cls = 'feed-row';
    if (r.inProgress) cls += ' is-live';
    if (r.runsAtRiskCount) cls += ' is-at-risk';

    var avatar = r.isABS ? '🎯' : r.isBoundary ? '📏' : entry.kind === 'scoring_change' ? '✏️' : entry.kind === 'pending' ? '📝' : '🚨';

    var chips = [];
    chips.push(UI.chip(r.typeLabel || 'Review', r.isABS ? 'chip-abs' : 'chip-review'));
    if (r.reason) chips.push(UI.chip(r.reason, 'chip-review'));
    if (r.isBoundary) chips.push(UI.chip('Boundary call', 'chip-warn'));
    if (r.inProgress) chips.push(UI.chip('Under review', 'chip-warn'));
    else if (r.outcome) chips.push(UI.chip(r.outcome, r.outcome === 'Overturned' ? 'chip-ok' : ''));
    if (r.runsAtRiskCount) chips.push(UI.chip('⚠️ ' + r.runsAtRiskCount + ' run(s) at risk', 'chip-danger'));

    /* Score tracker.  A value that was not observed is a plain dash: no
     * database id, no payload key, no sentence explaining the page's own
     * bookkeeping. */
    var trackerHtml = '';
    if (entry.kind === 'review' && (tracker.before || tracker.possible || tracker.actual)) {
      var beforeCell = tracker.before ? scoreText(tracker.before) : '—';
      var possibleHtml = '';
      if (tracker.possible) possibleHtml = '<dt>Possible after (conditional)</dt><dd>' + UI.esc(scoreText(tracker.possible)) + '</dd>';
      else if (r.isBoundary && !(r.runsAtRiskCount > 0)) possibleHtml = '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>';
      trackerHtml = '<dl class="score-track">' +
        '<dt>Before review</dt><dd>' + UI.esc(beforeCell) + '</dd>' +
        possibleHtml +
        (tracker.actual ? '<dt>Actual after (official)</dt><dd>' + UI.esc(scoreText(tracker.actual)) + '</dd>' : '') +
        '</dl>';
    }

    /* Official game state at the second this alert was raised, captured live:
     * before = newest official state at or before the event clock,
     * after  = official state when the alert fired. */
    var stateHtml = '';
    var captured = (entry.kind === 'review' || entry.kind === 'pending' || entry.kind === 'scoring_change')
      ? alertStateFor(entry.id) : null;
    if (captured && (captured.before || captured.after)) {
      /* The pitch counts carry their own observation stamp, so they are only
       * attached to the "after" line (the state observed when the alert fired). */
      var pitchesNow = latestPitchSnapshot(entry.gamePk);
      var beforeText = captured.before ? stateLine(captured.before, null) : '—';
      var afterText = captured.after ? stateLine(captured.after, pitchesNow) : '—';
      stateHtml = '<dl class="state-track">' +
        '<dt>State before</dt><dd>' + UI.esc(beforeText) + '</dd>' +
        '<dt>State after</dt><dd>' + UI.esc(afterText) + '</dd>' +
        '</dl>';
      if (!captured.before) {
        /* No observation exists at or before the event clock (the page opened
         * later). A dash says that; nothing is reconstructed. */
        stateHtml = stateHtml.replace('<dd>—</dd>', '<dd title="Not observed: this page had not seen the game before the event">—</dd>');
      }
    }

    var absLine = '';
    if (r.isABS && r.absCountBefore) {
      absLine = '<div class="feed-sub">Pitch ' + UI.esc(r.absPitchNumber) +
        ' · count before ' + r.absCountBefore.balls + '-' + r.absCountBefore.strikes +
        (r.absCountAfter ? ' · after ' + r.absCountAfter.balls + '-' + r.absCountAfter.strikes : '') + '</div>';
    }

    var counterText = '';
    var counterSummaryTitle = '';
    var cached = state.counterCache && state.counterCache[entry.gamePk];
    /* README counter examples prefix the challenging team's abbreviation
     * ("CIN: 2 ABS challenges left now (…)" / "PIT: 1 manager challenge left
     * now (0 used)"). */
    var challengerLabel = (r.challengerSide && entry.teams && entry.teams[r.challengerSide])
      ? UI.abbr(entry.teams[r.challengerSide]) : '';
    if (cached) {
      counterSummaryTitle = Reviews.countersSummary(cached);
      if (r.family === 'manager' && r.challengerSide && cached.manager && cached.manager[r.challengerSide]) {
        counterText = Reviews.counterLine({ manager: cached.manager, side: r.challengerSide, label: challengerLabel });
      }
      if (r.isABS && r.challengerSide && cached.abs && cached.abs[r.challengerSide]) {
        counterText = Reviews.counterLine({ abs: cached.abs, side: r.challengerSide, label: challengerLabel });
      }
      if (!counterText && counterSummaryTitle) {
        counterText = counterSummaryTitle;
      }
    }

    var changeHtml = '';
    if (entry.kind === 'scoring_change' && entry.change) {
      changeHtml = '<div class="feed-sub">Initial call: ' + UI.esc(entry.change.from && entry.change.from.description ? entry.change.from.description : '') +
        '</div><div class="feed-sub">Final ruling: ' + UI.esc(entry.change.to && entry.change.to.description ? entry.change.to.description : '') + '</div>' +
        (entry.change.scoreAfter ? '<div class="feed-sub">Official score after the play: ' +
          UI.esc(entry.change.scoreAfter.away) + '–' + UI.esc(entry.change.scoreAfter.home) + '</div>' : '');
    }

    var pendingHtml = '';
    if (entry.kind === 'pending' && entry.pending) {
      pendingHtml = '<div class="feed-sub">' + UI.esc(entry.pending.description || '') + '</div>' +
        '<div class="feed-sub">Official scorer has not ruled yet — MLB publishes this play as an ' +
        'undecided ruling while it is reviewed.</div>';
    }

    /* Irregularity notes that name this entry's id belong on this row only —
     * never repeat a game's first note on every row. Game-level notes (no
     * entry id) render once as flagged rows in renderList. */
    var irregularity = '';
    (state.irregularities[entry.gamePk] || []).some(function (n) {
      if (entry.id && n.indexOf(entry.id) !== -1) { irregularity = n; return true; }
      return false;
    });

    return '<div class="' + cls + '">' +
      '<div class="feed-avatar">' + avatar + '</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.challengerSide && r.challengerSide !== 'unknown' && r.challenger
            ? '<span>Challenged by ' + UI.esc(r.challenger) + (r.challengerRole ? ' (' + UI.esc(r.challengerRole) + ')' : '') + '</span>' : '') +
          eventStampHtml(entry) +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        /* A pending row's official wording is printed once, by pendingHtml. */
        (r.description && entry.kind !== 'pending' ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        stateHtml +
        (counterText ? '<div class="counter-note"' + (counterSummaryTitle ? ' title="' + UI.esc(counterSummaryTitle) + '"' : '') + '>' + UI.esc(counterText) + '</div>' : '') +
        (irregularity ? '<div class="feed-irregular">⚠️ ' + UI.esc(irregularity) + '</div>' : '') +
        '<div class="feed-chips">' + chips.join('') + '</div>' +
      '</div>' +
    '</div>';
  }

  /* Same idea as the scoreboard: only touch the DOM when the tracked data
   * actually changed, so a 250 ms scan does not re-create identical rows. */
  function offerRecentDate() {
    if (state.lastGameDate !== undefined || state.lookingForRecent) return;
    state.lookingForRecent = true;
    var reqSeq = state.dateSeq;
    var reqDate = state.date;
    var from = MLB.shiftISODate(reqDate, -180);
    MLB.scheduleRange(from, reqDate)
      .then(function (payload) {
        if (reqSeq !== state.dateSeq || reqDate !== state.date) return;
        var dates = ((payload && payload.dates) || []).filter(function (d) {
          return d && d.totalGames > 0;
        });
        state.lastGameDate = dates.length ? dates[dates.length - 1].date : null;
      })
      .catch(function () {
        if (reqSeq === state.dateSeq && reqDate === state.date) state.lastGameDate = null;
      })
      .then(function () {
        if (reqSeq !== state.dateSeq || reqDate !== state.date) return;
        state.lookingForRecent = false;
        if (state.lastGameDate) render();
      });
  }

  function entriesSignature() {
    return state.filter + '|' + state.games.length + '|' + (state.lastGameDate || '') + '|' +
      state.entries.map(function (e) {
      return [e.id, e.eventTime || '', entryEventMs(e) || '', alertStateFor(e.id) ? 1 : 0,
        e.review && e.review.outcome, e.review && e.review.inProgress,
        e.scoreTracker && e.scoreTracker.actual ? e.scoreTracker.actual.away + '-' + e.scoreTracker.actual.home : '',
        e.scoreTracker && e.scoreTracker.before ? e.scoreTracker.before.away + '-' + e.scoreTracker.before.home : ''].join(':');
    }).join('|');
  }

  function renderIfChanged() {
    var sig = entriesSignature();
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
  }

  /* One flagged row for a game-level irregularity (a note that names no
   * entry). Rendered once per note above the entry rows: flagged for review,
   * never corrected or hidden (uploaded reviews.html footer). */
  function flaggedRowHtml(entry, note) {
    return '<div class="feed-row flagged-row">' +
      '<div class="feed-avatar">🚩</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>Flagged for review</span>' +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-irregular">⚠️ ' + UI.esc(note) + '</div>' +
        '<div class="feed-chips">' + UI.chip('Irregularity', 'chip-warn') + UI.chip('Source data', 'chip-review') + '</div>' +
      '</div>' +
    '</div>';
  }

  function render() {
    renderBanner();
    renderTabs();
    renderStats();
    renderActiveStrip();
    var list = $('feed-list');
    if (!list) return;
    var rows = visibleEntries();
    if (!rows.length) {
      var emptyNote = 'No tracked events for this date and filter yet. New challenges, reviews, boundary calls, ABS challenges, official-scorer pending rulings and official scoring changes appear here live.';
      if (!state.games.length && !state.entries.length) {
        list.innerHTML = '<div class="panel" style="text-align:center;color:var(--muted)">' +
          'No games scheduled for ' + UI.esc(MLB.formatDateLabel(state.date)) + '.' +
          '<div class="feed-empty">' + UI.esc(emptyNote) + '</div>' +
          (state.lastGameDate
            ? '<div style="margin-top:10px">Most recent date with games: ' +
              UI.esc(MLB.formatDateLabel(state.lastGameDate)) + ' ' +
              '<button class="btn" onclick="ReplayFeed.setDate(\'' + state.lastGameDate + '\')">Show it</button></div>'
            : '') +
          '</div>';
        offerRecentDate();
      } else {
        list.innerHTML = '<div class="feed-empty">' + UI.esc(emptyNote) + '</div>';
      }
      return;
    }
    var flagged = [];
    var seenGames = Object.create(null);
    rows.forEach(function (e) {
      if (!e || seenGames[e.gamePk]) return;
      seenGames[e.gamePk] = true;
      (state.irregularities[e.gamePk] || []).forEach(function (n) {
        var namesEntry = state.entries.some(function (x) {
          return x && x.gamePk === e.gamePk && x.id && n.indexOf(x.id) !== -1;
        });
        if (!namesEntry) flagged.push(flaggedRowHtml(e, n));
      });
    });
    /* Flagged rows live in their own labelled block above the event list, so
     * they can never be mistaken for an out-of-order event. */
    var flaggedBlock = flagged.length
      ? '<div class="flagged-group"><div class="flagged-head">⚑ Flagged for review — ' +
        flagged.length + ' note' + (flagged.length === 1 ? '' : 's') + ' on this date</div>' +
        flagged.join('') + '</div>'
      : '';
    list.innerHTML = flaggedBlock + rows.map(renderRow).join('');
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    var dot = $('live-dot');
    if (dot) dot.style.opacity = state.scanError ? '0.3' : '1';
    if (state.scanError) {
      statusLine('Scan problem: ' + (state.scanError.message || 'network error') + ' — retrying.', true);
    } else {
      var live = state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; }).length;
      statusLine(state.games.length + ' game(s) on ' + MLB.formatDateLabel(state.date) +
        ' · ' + live + ' live · ' + state.entries.length + ' tracked entr' + (state.entries.length === 1 ? 'y' : 'ies') +
        ' · scanned ' + new Date(state.lastScanAt || Date.now()).toLocaleTimeString() +
        (FeedLog.state.available ? ' · shared log connected' : ' · local log only'));
    }
  }

  /* -------------------------------------------------------------------- nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    var seq = state.dateSeq;
    clearTimeout(state.timers.scan);
    state.scanning = false;
    state.date = clean;
    state.games = [];
    state.entries = [];
    state.snapshots = Object.create(null);
    state.irregularities = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.counterCache = Object.create(null);
    state.absFetchedRevCount = Object.create(null);
    state.gameState = Object.create(null);
    state.audit = Object.create(null);
    state.slateAt = 0;
    state.lastGameDate = undefined;
    state.lookingForRecent = false;
    state.log = null;
    state.lastRenderSignature = '';
    syncNav();
    render();
    FeedLog.closeStream();
    FeedLog.load(clean).then(function (log) {
      if (seq !== state.dateSeq || state.date !== clean) return;
      adoptLog(log);
      render();
      FeedLog.openStream(clean);
      scan();
    });
  }

  function setFilter(filter) { state.filter = filter; render(); }

  function syncSoundButton() {
    var btn = $('sound-toggle-btn');
    if (!btn) return;
    btn.textContent = state.soundOn ? '🔊 Alert Sound On' : '🔇 Alert Sound Off';
    btn.classList.toggle('btn-on', state.soundOn);
    btn.setAttribute('aria-pressed', state.soundOn ? 'true' : 'false');
    btn.title = state.soundOn
      ? 'Alert sound is ON — a 3-second raindrop plays once for every new alerted event. Click to mute.'
      : 'Alert sound is OFF. Click to unmute (it plays the raindrop so you can hear it), or use Test.';
  }

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    syncSoundButton();
    /* Turning it on is also the test: you hear it immediately. */
    if (state.soundOn) chime('preview');
  }

  function syncAbsButton() {
    var btn = $('abs-sound-btn');
    if (!btn) return;
    btn.textContent = state.absSoundOn ? '🎯 ABS Sound On' : '🎯 ABS Sound Off';
    btn.classList.toggle('btn-on', state.absSoundOn);
    btn.setAttribute('aria-pressed', state.absSoundOn ? 'true' : 'false');
    btn.title = state.absSoundOn
      ? 'ABS pitch challenges also chime. Click to keep them silent (challenges, reviews, boundary calls, pending rulings and scoring changes still chime).'
      : 'ABS pitch challenges are silent (several happen every game). Click to chime them too.';
  }

  function toggleAbsSound() {
    state.absSoundOn = !state.absSoundOn;
    savePref('absSound', state.absSoundOn);
    syncAbsButton();
    if (state.absSoundOn) { state.soundOn = true; savePref('sound', true); syncSoundButton(); chime('abs-preview'); }
  }

  function toggleNotify() {
    state.notifyOn = !state.notifyOn;
    savePref('notify', state.notifyOn);
    var btn = $('notify-toggle-btn');
    if (btn) {
      btn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      btn.classList.toggle('btn-on', state.notifyOn);
    }
    if (state.notifyOn && typeof global.Notification === 'function' &&
      global.Notification.permission === 'default') {
      global.Notification.requestPermission();
    }
  }

  function init() {
    state.date = urlDate() || parseDate();
    syncNav();
    state.soundOn = loadPref('sound', false);
    state.absSoundOn = loadPref('absSound', false);
    state.notifyOn = loadPref('notify', false);

    FeedLog.onChange(function (pushed) {
      if (pushed && pushed.date === state.date) {
        adoptLog(FeedLog.mergePayloads(state.log, pushed, state.date));
        render();
      }
    });

    syncSoundButton();
    var soundBtn = $('sound-toggle-btn');
    if (soundBtn) soundBtn.addEventListener('click', toggleSound);
    var soundTest = $('sound-test-btn');
    if (soundTest) soundTest.addEventListener('click', testSound);
    syncAbsButton();
    var absBtn = $('abs-sound-btn');
    if (absBtn) absBtn.addEventListener('click', toggleAbsSound);
    var notifyBtn = $('notify-toggle-btn');
    if (notifyBtn) {
      notifyBtn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      notifyBtn.classList.toggle('btn-on', state.notifyOn);
      notifyBtn.addEventListener('click', toggleNotify);
    }
    var refreshBtn = $('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });

    var tabs = $('feed-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (evt) {
        var btn = evt.target.closest('[data-filter]');
        if (btn) setFilter(btn.getAttribute('data-filter'));
      });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { scan(); }
    });

    Reviews.loadRegistry();

    var initSeq = state.dateSeq;
    var initDate = state.date;
    FeedLog.load(initDate).then(function (log) {
      if (initSeq !== state.dateSeq || state.date !== initDate) return;
      adoptLog(log);
      render();
      FeedLog.openStream(initDate);
      scan();
    });

    state.timers.sweep = setInterval(sweep, STATUS_SWEEP_MS);
    state.timers.state = setInterval(statePass, STATE_MS);
    state.timers.countdown = setInterval(updateChrome, 200);
  }

  global.ReplayFeed = {
    init: init,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      /* The picker is the user's own choice; a ?date= deep link seeds the first
       * view but must not override a later pick. */
      var input = $('date-picker');
      var value = input && input.value;
      setDate(MLB.isValidISODate(value) ? value : state.date);
    },
    setDate: setDate,
    setFilter: setFilter,
    toggleSound: toggleSound,
    toggleAbsSound: toggleAbsSound,
    testSound: testSound,
    toggleNotify: toggleNotify,
    scan: scan,
    state: state,
    SCAN_MS: SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    STATE_MS: STATE_MS,
    stateLine: stateLine,
    snapshotState: snapshotState,
    entryEventTime: entryEventTime,
    compareByEventTime: compareByEventTime,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
