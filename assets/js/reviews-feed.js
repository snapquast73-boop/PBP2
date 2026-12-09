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

  var SCAN_MS = 250;
  var STATUS_SWEEP_MS = 125;
  var FETCH_CONCURRENCY = 6;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  /* The raindrop alert itself lasts ~3 s; a shorter cooldown would let a
   * second alert start while the first is still audible. */
  var SOUND_COOLDOWN_MS = 3500;

  /* Lean schedule projection for the 250 ms feed scan: exactly the fields the
   * feed reads (identity, status, teams, official review counters) — no
   * probablePitcher/linescore/decisions hydrations. Verified against the live
   * official endpoint (flagged.html §18, E-4). */
  var FEED_SCHEDULE_FIELDS = 'dates,date,totalGames,games,gamePk,gameDate,officialDate,' +
    'status,abstractGameState,codedGameState,detailedState,statusCode,reason,startTimeTBD,' +
    'teams,away,home,team,id,name,review,hasChallenges,used,remaining';

  var PLAYBYPLAY_FIELDS = 'allPlays,about,atBatIndex,hasReview,isComplete,inning,halfInning,isTopInning,isScoringPlay,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,id,fullName,pitcher,' +
    'postOnFirst,postOnSecond,postOnThird,playEvents,details,call,reviewDetails,additionalReviews,isOverturned,inProgress,reviewType,index,challengeTeamId,runners,' +
    'isScoringEvent,playIndex,movement,originBase,start,end,outBase,index,isPitch,pitchNumber,type,hasOutcome,' +
    /* Official event instants. `fields` is a projection: any field left out is
     * stripped from the response, so the play/pitch start & end times used for
     * the official clock MUST be requested explicitly. */
    'startTime,endTime';

  var COUNTERS_FIELDS = 'gameData,review,absChallenges,hasChallenges,away,home,used,remaining,usedSuccessful,usedFailed,' +
    /* venue carries the ballpark's official time zone used by the event clock;
     * liveData.linescore carries live score/outs/count/offense for Official.snapshot. */
    'venue,id,name,timeZone,liveData,linescore,currentInning,currentInningOrdinal,inningState,teams,runs,offense,first,second,third';

  var FILTERS = [
    { id: 'all', label: 'All' },
    { id: 'abs', label: 'ABS' },
    { id: 'challenges', label: 'Challenges' },
    { id: 'reviews', label: 'Reviews' },
    { id: 'boundary', label: 'Boundary Calls' },
    { id: 'under', label: 'Under Review' },
    { id: 'risk', label: '⚠️ Runs at Risk' },
    { id: 'scoring', label: '✏️ Scoring Log' },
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
    gameStates: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    scanning: false,
    scanError: null,
    soundOn: false,
    notifyOn: false,
    lastChimeAt: 0,
    chimeQueued: false,
    chimeTimer: null,
    bootstrapped: false,
    lastScheduleAt: 0,
    lastScanAt: 0,
    /* False until the first full scan of the selected date completes: a first
     * visit must not fire a chime for every event already in the payload —
     * only reviews that are actively in progress alert during that scan. */
    primed: false,
    timers: { scan: null, sweep: null, countdown: null },
    nextScanAt: 0,
    lastRenderSignature: '',
    counterCache: Object.create(null),
    absFetchedRevCount: Object.create(null),
    timeStampByPk: Object.create(null),
    payloadCacheByPk: Object.create(null),
    lastGameDate: undefined,
    lookingForRecent: false,
    flaggedOpen: false,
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
    if (prev.scoreTracker && entry.scoreTracker) {
      merged.scoreTracker = Object.assign({}, prev.scoreTracker, entry.scoreTracker);
      /* Never overwrite an observed "before" score with a later guess. */
      if (prev.scoreTracker.before && !entry.scoreTracker.before) {
        merged.scoreTracker.before = prev.scoreTracker.before;
      }
    }
    /* Event time comes from MLB's play-by-play. Preserve a known official
     * timestamp if a later partial payload omits it; never replace it with the
     * time this browser happened to retrieve the update. */
    if (!entry.eventTime) {
      merged.eventTime = prev.eventTime || null;
      merged.eventTimeLabel = prev.eventTimeLabel || '';
    }
    state.entries[index] = merged;
    return false;
  }

  /* Bump the tracked entry in state.entries so renderIfChanged() sees the
   * change (upsertEntry merges a copy, so direct field edits need this). */
  function reindexEntry(entry) {
    var idx = state.entries.indexOf(entry);
    if (idx === -1) return;
    entry.lastSeen = Date.now();
    state.entries[idx] = entry;
    state.lastRenderSignature = '';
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
    state.log.gameStates = state.gameStates || Object.create(null);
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
    state.gameStates = log.gameStates || Object.create(null);
    /* Older builds saved this routine missing-baseline note as an irregularity.
     * Drop that historical noise from the visible log; no score is inferred. */
    Object.keys(state.irregularities).forEach(function (gamePk) {
      var notes = Array.isArray(state.irregularities[gamePk]) ? state.irregularities[gamePk] : [];
      state.irregularities[gamePk] = notes.filter(function (note) {
        return !(typeof note === 'string' && /^Before-review score was not observed for .* \(page opened after the ruling\)\.$/.test(note));
      });
      if (!state.irregularities[gamePk].length) delete state.irregularities[gamePk];
    });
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

  /* Official game state of the payload that produced these entries. Captured
   * for every game on every scan, including a replay of an earlier moment, and
   * keyed by the official event instant it accompanies. */
  function captureGameState(game, feed, scanAt) {
    var Official = global.Official;
    if (!Official || typeof Official.snapshot !== 'function') return null;
    if (!state.gameStates) state.gameStates = Object.create(null);
    var snap = Official.snapshot(feed);
    if (!snap) return null;
    snap.gamePk = game.gamePk;
    snap.scanAt = scanAt || Date.now();
    snap.status = snap.status || {};
    if (!snap.status.abstractGameState) {
      snap.status.abstractGameState = (game.status && game.status.abstractGameState) || '';
    }
    state.gameStates[game.gamePk] = snap;
    return snap;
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

  function fetchGame(game, opts) {
    opts = opts || {};
    var pk = game.gamePk;
    var prevCount = state.absFetchedRevCount[pk];
    var status = (game.status && game.status.abstractGameState) || '';
    var knownTs = !opts.force && state.timeStampByPk[pk];
    var cachedRes = state.payloadCacheByPk[pk];

    function pullFull(nextTs) {
      /* Conditional GET: if StatsAPI exposed validators we last saw, the request
       * is revalidated and an unchanged game costs a 304 with no body. Fails open
       * to a plain GET when the host publishes no validators. */
      var pbpPromise = MLB.playByPlay(pk, { fields: PLAYBYPLAY_FIELDS, retries: 0, conditional: true });
      /* The ABS counters only live in the full live feed, so that extra request is
       * made once per game and then again only for a live game. */
      var countersPromise = (prevCount === undefined || status === 'Live')
        ? MLB.gameFeed(pk, { fields: COUNTERS_FIELDS, retries: 0, conditional: true }).catch(function () { return null; })
        : Promise.resolve(null);
      return Promise.all([pbpPromise, countersPromise])
        .then(function (parts) {
          if (nextTs) state.timeStampByPk[pk] = nextTs;
          var res = { game: game, payload: parts[0], countersPayload: parts[1] };
          state.payloadCacheByPk[pk] = res;
          return res;
        })
        .catch(function (err) {
          return { game: game, payload: null, countersPayload: null, error: err };
        });
    }

    if (knownTs && cachedRes && typeof MLB.gameTimeStamp === 'function') {
      return MLB.gameTimeStamp(pk)
        .then(function (tsDoc) {
          var liveTs = tsDoc && tsDoc.metaData && tsDoc.metaData.timeStamp;
          if (liveTs && liveTs === knownTs) {
            return { game: game, payload: cachedRes.payload, countersPayload: cachedRes.countersPayload, unchanged: true };
          }
          return pullFull(liveTs || null);
        })
        .catch(function () {
          return pullFull(null);
        });
    }

    if (status === 'Live' && typeof MLB.gameTimeStamp === 'function') {
      return MLB.gameTimeStamp(pk)
        .then(function (tsDoc) {
          var liveTs = tsDoc && tsDoc.metaData && tsDoc.metaData.timeStamp;
          return pullFull(liveTs || null);
        })
        .catch(function () {
          return pullFull(null);
        });
    }

    return pullFull(null);
  }

  /* ------------------------------------------------- official scoring log bridge
   * Mirrors official-scorer pending rulings and scoring changes into the
   * separate scoring log (assets/js/scoring-log.js). One-way and wrapped in a
   * try/catch: the alert feed never reads this log back, so a scoring-log
   * failure (quota, corrupt storage, blocked endpoint) cannot affect alerts.
   * ------------------------------------------------------------------------- */
  function mirrorScoringRows(pendingRows, changeRows, teams, gameState, zone) {
    var Log = global.ScoringLog;
    if (!Log) return;
    var rows = [];
    pendingRows.forEach(function (row) {
      rows.push({
        id: row.id,
        category: 'os_pending',
        gamePk: row.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        inningLabel: row.inningLabel,
        atBatIndex: row.atBatIndex,
        batter: row.batter,
        pitcher: row.pitcher,
        eventTimeIso: row.eventTimeIso || null,
        venueTimeZone: zone || '',
        observedAt: new Date().toISOString(),
        initialCall: row.description || '',
        currentCall: row.description || '',
        pendingWording: row.description || '',
        officialWording: 'Official Scorer Ruling Pending',
        beforeState: {
          description: row.description || '',
          eventType: row.eventType || '',
          outs: row.eventState ? row.eventState.outs : null,
          score: row.score || null
        },
        afterState: null,
        gameState: gameState || null,
        sourceUrl: 'https://statsapi.mlb.com/api/v1/game/' + row.gamePk + '/playByPlay',
        sourceNote: 'eventType ' + (row.eventType || '') + ' — GET /api/v1/eventTypes "Official Scorer Ruling Pending"'
      });
    });
    /* A scoring change that ends a previously pending ruling must merge into
     * that pending row (so its original pending wording and a wasPendingRuling
     * marker survive). The pending row's id is looked up in the isolated log —
     * read-only, the feed never takes data back from it. */
    var priorPending = Object.create(null);
    try {
      var existingLog = Log.readLocal(state.date);
      (existingLog && existingLog.rows || []).forEach(function (row) {
        if (row.category !== 'os_pending') return;
        priorPending[row.gamePk + ':' + row.atBatIndex] = row;
      });
    } catch (e) { /* isolated log unreadable: fall back to a fresh row id */ }

    changeRows.forEach(function (change) {
      var prior = priorPending[change.gamePk + ':' + change.atBatIndex];
      rows.push({
        id: prior ? prior.id : change.id,
        category: 'scoring_change',
        gamePk: change.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        inningLabel: change.inningLabel,
        atBatIndex: change.atBatIndex,
        batter: change.batter,
        pitcher: '',
        eventTimeIso: change.eventTimeIso || null,
        venueTimeZone: zone || '',
        observedAt: new Date().toISOString(),
        initialCall: (change.from && change.from.description) || '',
        currentCall: (change.to && change.to.description) || '',
        officialWording: change.officialWording || '',
        wasPendingRuling: !!prior,
        pendingWording: prior ? prior.pendingWording || (prior.beforeState && prior.beforeState.description) || '' : '',
        beforeState: {
          description: (change.from && change.from.description) || '',
          eventType: (change.from && change.from.eventType) || '',
          outs: (change.from && change.from.outs !== undefined) ? change.from.outs : null,
          score: (change.from && change.from.awayScore !== null && change.from.awayScore !== undefined)
            ? { away: change.from.awayScore, home: change.from.homeScore } : null
        },
        afterState: {
          description: (change.to && change.to.description) || '',
          eventType: (change.to && change.to.eventType) || '',
          outs: (change.to && change.to.outs !== undefined) ? change.to.outs : null,
          score: change.scoreAfter || null
        },
        gameState: gameState || null,
        sourceUrl: 'https://statsapi.mlb.com/api/v1/game/' + change.gamePk + '/playByPlay'
      });
    });
    if (!rows.length) return;
    try {
      Log.record(state.date, rows);
    } catch (e) {
      global.console && global.console.warn && console.warn('[scoring-log] mirror failed (alert feed unaffected)', e);
    }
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

  /* Official game-state snapshot for before/after capture (2026-12-09 note):
   * score, pitch count, outs, batter, pitcher and the official play wording,
   * each stamped to the second (client capture clock) alongside MLB's own
   * event timestamp when the payload publishes one. Only official payload
   * fields are copied — nothing inferred, absent fields stay absent. */
  function captureState(source, phase, officialTime) {
    if (!source) return null;
    var batter = source.batter;
    var pitcher = source.pitcher;
    var score = (phase === 'after' && source.scoreAfter) ? source.scoreAfter : (source.score || null);
    if (score && (typeof score.away !== 'number' || typeof score.home !== 'number')) score = null;
    var count = (source.count && typeof source.count === 'object') ? source.count : null;
    var outs = null;
    if (count && typeof count.outs === 'number') outs = count.outs;
    else if (typeof source.outs === 'number' && isFinite(source.outs)) outs = source.outs;
    return {
      /* Capture clock, truncated to the second (the user-visible stamp). */
      at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      /* MLB's own event/play timestamp for this record, when published. */
      officialTime: officialTime || null,
      score: score,
      count: count && (typeof count.balls === 'number' || typeof count.strikes === 'number')
        ? { balls: count.balls, strikes: count.strikes }
        : null,
      outs: outs,
      batter: typeof batter === 'string' ? batter : ((batter && batter.name) || ''),
      pitcher: typeof pitcher === 'string' ? pitcher : ((pitcher && pitcher.name) || ''),
      inningLabel: source.inningLabel || '',
      wording: source.playDescription || source.description || '',
    };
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
    if (result.unchanged) return;
    var game = result.game;
    var plays = Reviews.playsOf(result.payload);
    var teams = teamsOf(game);
    /* The full live feed (gameData + linescore) is the authoritative source for
     * the game state; the play-by-play payload carries no gameData. When the
     * counter request was skipped or failed, fall back to whatever payload we
     * do have and leave unpublished fields null. */
    var stateFeed = result.countersPayload || result.payload;
    var gameState = captureGameState(game, stateFeed);
    var zone = (global.Official && global.Official.zoneFor) ? global.Official.zoneFor(stateFeed) : '';
    if (zone) teams.timeZone = zone;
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
      };

      if (review.inProgress) {
        /* Call-on-field score while the review is still open = the score the
         * review is deciding on.  Taken from the official linescore/result. */
        scoreTracker.before = review.score || before;
      } else {
        scoreTracker.actual = review.scoreAfter || null;
        /* If the page first observed this after resolution, leave the before
         * score blank; do not create a routine tracker warning or infer a value. */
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
        eventTime: review.eventTime || null,
        eventTimeLabel: review.eventTimeLabel || '',
        scoreTracker: scoreTracker,
        /* Official instant of the reviewed event and the official state we
         * captured with it (score/outs/count/pitcher/batter). */
        eventTimeIso: review.eventTimeIso || null,
        gameState: gameState,
        /* Stored on the entry itself too: the row renderer, the persisted log
         * and the mirrored scoring rows all read these top-level fields. */
        eventState: review.eventState || null,
        gameStateAtEvent: review.eventState || null,
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
      };

      var wasInProgress = !!(existing && existing.review && existing.review.inProgress);
      var prevOutcome = existing && existing.review ? existing.review.outcome : null;
      var isNew = upsertEntry(entry);
      /* Always operate on the stored entry: upsertEntry merges into the
       * existing object, so flags like `warned` live there. */
      entry = state.entries.find(function (e) { return e.id === entry.id; }) || entry;

      /* Before/after game-state capture: the first observation while the
       * review is still open is the "before" state (call on field), the first
       * observation after resolution is the "after" state. Persisted with the
       * entry, so a refresh restores both. */
      if (review.inProgress) {
        if (!entry.stateBefore) entry.stateBefore = captureState(review, 'before', entry.eventTime);
      } else if (!entry.stateAfter) {
        entry.stateAfter = captureState(review, 'after', entry.eventTime);
      }

      /* Alert sound (2026-12-09 user note): every event kind that shows up in
       * the alert feed chimes — challenges, reviews, boundary calls, ABS
       * pitch challenges, official-scorer pending rulings and official scoring
       * changes — plus the runs-at-risk condition below. Exception: the very
       * first scan of a date only chimes reviews that are actively in
       * progress, so opening the page over a finished slate never fires a
       * barrage of alerts for events that already happened. */
      if (isNew && (state.primed || review.inProgress)) chime('review');
      else if ((wasInProgress && !review.inProgress) ||
               (prevOutcome && review.outcome && prevOutcome !== review.outcome)) {
        /* A live outcome change (Stands → Overturned etc.) is an alerted event
         * too; the first scan of an archived date stays silent. */
        if (state.primed) chime('resolution');
      }
      if (review.runsAtRiskCount > 0 && !entry.warned) {
        /* "whenever an active review could remove a run" — chime the moment
         * the condition first becomes visible (including mid-review), then
         * mark the entry so it never re-chimes. Restored rows are pre-marked
         * in adoptLog (not observed live). First-scan rows follow the same
         * in-progress-only rule as the review chime. */
        entry.warned = true;
        if (state.primed || review.inProgress) {
          chime('risk');
          notifyRunAtRisk(review, teams);
        }
      }
    });

    /* ---- official-scorer pending rulings */
    var pending = Reviews.pendingRulings(plays, meta);
    var mirroredChanges = [];

    /* Pending → ruled: a tracked pending entry whose at-bat is complete and no
     * longer flagged pending has been decided. The row is kept (history, not
     * deletion) and labelled with the official wording now published. */
    var pendingIds = Object.create(null);
    pending.forEach(function (row) { pendingIds[row.atBatIndex] = true; });
    plays.forEach(function (play) {
      var about = (play && play.about) || {};
      if (about.isComplete !== true || pendingIds[about.atBatIndex]) return;
      var id = game.gamePk + ':' + about.atBatIndex + ':pending';
      var entry = state.entries.find(function (e) { return e.id === id; });
      if (!entry || entry.pendingResolved) return;
      entry.pendingResolved = true;
      entry.pendingResolvedAt = new Date().toISOString();
      entry.resolvedWording = (play.result && play.result.description) || '';
      if (entry.review) entry.review.outcome = 'Ruled';
      reindexEntry(entry);
    });
    pending.forEach(function (row) {
      var isNewPending = upsertEntry({
        id: row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        pending: row,
        eventTime: row.eventTime || null,
        eventTimeLabel: row.eventTimeLabel || '',
        eventTimeIso: row.eventTimeIso || null,
        gameState: gameState,
        eventState: row.eventState || null,
        gameStateAtEvent: row.eventState || null,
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
      if (isNewPending && state.primed) chime('pending');
      /* Before-state of the pending ruling, captured the moment it is seen. */
      var pendingEntry = state.entries.find(function (e) { return e.id === row.id; });
      if (pendingEntry && !pendingEntry.stateBefore) {
        pendingEntry.stateBefore = captureState(row, 'before', pendingEntry.eventTime);
      }
    });

    /* Pending ruling resolved: the payload no longer reports the pending event
     * type for that at-bat. Capture the official after-state (score, count,
     * outs, players, final wording) from the play itself — one shot per entry. */
    var pendingNow = Object.create(null);
    pending.forEach(function (p) { pendingNow[p.id] = true; });
    state.entries.forEach(function (e) {
      if (!e || e.kind !== 'pending' || e.gamePk !== game.gamePk || e.stateAfter) return;
      if (pendingNow[e.id]) return;
      var target = e.pending && Number(e.pending.atBatIndex);
      if (!isFinite(target)) return;
      var play = null;
      for (var pi = 0; pi < plays.length; pi += 1) {
        var about = plays[pi] && plays[pi].about;
        if (about && Number(about.atBatIndex) === target) { play = plays[pi]; break; }
      }
      if (!play) return;
      var finalDesc = (play.result && play.result.description) || '';
      e.stateAfter = captureState({
        score: Reviews.scoreOf(play, result.payload),
        count: Reviews.countOf(play),
        batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
        pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
        inningLabel: e.pending.inningLabel || '',
        description: finalDesc,
        playDescription: finalDesc,
      }, 'after', e.eventTime);
    });

    /* ---- official scoring changes */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      change.id = game.gamePk + ':' + change.atBatIndex + ':scoring-change';
      var changeId = change.id;
      change.gamePk = game.gamePk;
      change.officialWording = change.from && change.from.eventType
        ? (change.from.eventType.replace(/_/g, ' ') + ' → ' + String(change.to && change.to.eventType || '').replace(/_/g, ' '))
        : '';
      mirroredChanges.push(change);
      var isNewChange = upsertEntry({
        id: changeId,
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        change: change,
        eventTime: change.eventTime || null,
        eventTimeLabel: change.eventTimeLabel || '',
        /* The change itself has no advertised instant; the official instant of
         * the play it reclassifies is published, so that is what is shown —
         * labelled as the play's time, never as the ruling's time. */
        eventTimeIso: change.eventTimeIso || null,
        gameState: gameState,
        gameStateAtEvent: { scoreBefore: change.from, scoreAfter: change.to },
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
      if (isNewChange && state.primed) chime('scoring');
      /* Before/after state for a scoring change comes straight from the
       * official classification diff: initial call vs final ruling, with each
       * side's score, outs, batter and exact official wording. */
      var changeEntry = state.entries.find(function (x) { return x.id === game.gamePk + ':' + change.atBatIndex + ':scoring-change'; });
      if (changeEntry && !changeEntry.stateBefore) {
        changeEntry.stateBefore = captureState({
          score: (typeof change.from.awayScore === 'number' && typeof change.from.homeScore === 'number')
            ? { away: change.from.awayScore, home: change.from.homeScore } : null,
          outs: change.from.outs,
          batter: change.from.batter || '',
          inningLabel: change.from.inningLabel || '',
          description: change.from.description || '',
        }, 'before', changeEntry.eventTime);
        changeEntry.stateAfter = captureState({
          score: change.scoreAfter || null,
          outs: change.to.outs,
          batter: change.to.batter || '',
          inningLabel: change.to.inningLabel || '',
          description: change.to.description || '',
          scoreAfter: change.scoreAfter || null,
        }, 'after', changeEntry.eventTime);
      }
      if (state.log) {
        state.log.grace = state.log.grace || {};
        state.log.grace[game.gamePk] = Date.now();
      }
    });


    diff.edits.forEach(function (edit) {
      noteIrregularity(game.gamePk, 'Play ' + edit.atBatIndex + ' edited without reclassification (' +
        edit.inningLabel + ') — flagged, not corrected.');
    });
    diff.vanished.forEach(function (gone) {
      noteIrregularity(game.gamePk, 'Play ' + gone.atBatIndex + ' (' + gone.inningLabel +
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
        noteIrregularity(game.gamePk, 'Official counter ' + note + ' — flagged, not corrected.');
      });
    }
    state.counterCache[game.gamePk] = {
      manager: reviewCounters,
      abs: absCounters,
      awayAbbr: UI.abbr(teams.away),
      homeAbbr: UI.abbr(teams.home),
    };

    /* Separate official-scoring log (never read back into the alert feed). */
    mirrorScoringRows(pending, mirroredChanges, teams, gameState, zone);
  }

  /* Fetch priority: a game with a review under way (or an official review
   * status) is polled before routine live games, so challenge/review/scoring
   * alerts get the fastest possible path through the concurrency pool. */
  function reviewPriority(game) {
    var pk = game && game.gamePk;
    var active = state.entries.some(function (e) {
      return e && e.gamePk === pk && e.review && e.review.inProgress;
    });
    if (active) return 2;
    if (game && Reviews.statusReview(game.status)) return 1;
    return 0;
  }

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    /* Lean fields projection (FEED_SCHEDULE_FIELDS + hydrate=review): the scan
     * only needs identity/status/teams/official counters, so the 250 ms poll
     * carries a much smaller payload than the scoreboard's full hydration —
     * less bytes on the wire every cycle (latency work, flagged §18 E-4). */
    MLB.schedule(scanDate, { ttl: 0, retries: 0, hydrate: 'review', fields: FEED_SCHEDULE_FIELDS })
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
        due.sort(function (a, b) { return reviewPriority(b) - reviewPriority(a); });
        state.scanError = null;
        if (!due.length) {
          state.primed = true;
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
          /* First full scan of this date is complete: from the next scan on,
           * every newly observed event chimes normally. */
          state.primed = true;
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
        /* First completed scan of a date: from here on, new events may chime
         * (the opening scan of an archived slate stays silent). */
        state.primed = true;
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
      var countersChanged = false;
      games.forEach(function (g) {
        /* AU-4: merge the lean status into the throttled hydrated slate in
         * place, so the 250 ms scan sees fresh Live/Final/Preview states
         * between full schedule refreshes without re-downloading it. */
        var known = state.games.find(function (x) { return x.gamePk === g.gamePk; });
        if (known) known.status = g.status;
        /* Official manager-challenge counters arrive in the same slate payload,
         * so they stay fresh at no extra request. */
        if (g.review) {
          var cached = state.counterCache[g.gamePk];
          var next = Reviews.managerCounters(g.review);
          if (next) {
            var before = cached && cached.manager ? JSON.stringify(cached.manager) : '';
            if (JSON.stringify(next) !== before) {
              var hydratedTeams = (state.games.find(function (x) { return x.gamePk === g.gamePk; }) || {}).teams;
              state.counterCache[g.gamePk] = {
                manager: next,
                abs: cached ? cached.abs : null,
                awayAbbr: cached ? cached.awayAbbr : (hydratedTeams ? UI.abbr(hydratedTeams.away) : ''),
                homeAbbr: cached ? cached.homeAbbr : (hydratedTeams ? UI.abbr(hydratedTeams.home) : ''),
              };
              countersChanged = true;
            }
          }
        }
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
            fetchGame(target, { force: true }).then(function (result) {
              if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
              ingestGame(result, sweepSeq, sweepDate);
              persist(sweepSeq, sweepDate);
              renderIfChanged();
              updateChrome();
            });
          }
        }
      });
      if (countersChanged) renderIfChanged();
    }).catch(function () { /* the scan owns error reporting */ });
  }

  /* ------------------------------------------------------------- sound/notify */

  var audioCtx = null;

  /* ------------------------------------------------------------- raindrop cue
   * A short (~2.6 s) rain-shower texture: soft water-drop sine plinks with a
   * gentle downward pitch bend, a low-pass "shhh" rain bed underneath and a
   * slow decay. Deliberately quiet and consonant — it is meant to be heard all
   * day, not to startle. Pure Web Audio, no asset download, so it works on a
   * static GitHub Pages host and can be auditioned at any time via the
   * "Test sound" button (toggle-independent, so it also verifies the system).
   * ------------------------------------------------------------------------- */
  var CUE_MS = 2600;
  var CUE_COOLDOWN_MS = 800;

  function ensureAudio() {
    var Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
    return audioCtx;
  }

  function playRaindrop() {
    var ctx = ensureAudio();
    if (!ctx) return false;
    var t0 = ctx.currentTime;

    var master = ctx.createGain();
    master.gain.value = 0.0001;
    master.gain.exponentialRampToValueAtTime(0.16, t0 + 0.06);
    master.gain.exponentialRampToValueAtTime(0.0001, t0 + CUE_MS / 1000);
    master.connect(ctx.destination);

    /* rain bed: filtered noise, very low in the mix */
    try {
      var frames = Math.floor(ctx.sampleRate * (CUE_MS / 1000));
      var buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      var data = buffer.getChannelData(0);
      for (var i = 0; i < frames; i += 1) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
      }
      var noise = ctx.createBufferSource();
      noise.buffer = buffer;
      var lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1400;
      var noiseGain = ctx.createGain();
      noiseGain.gain.value = 0.06;
      noise.connect(lp);
      lp.connect(noiseGain);
      noiseGain.connect(master);
      noise.start(t0);
    } catch (e) { /* noise is optional texture */ }

    /* water drops: two voices per plink (fundamental + soft fifth) */
    function plink(at, freq, dur, level) {
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, at);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.82, at + dur);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(level, at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      osc.connect(gain);
      gain.connect(master);
      osc.start(at);
      osc.stop(at + dur + 0.02);

      var harm = ctx.createOscillator();
      var harmGain = ctx.createGain();
      harm.type = 'sine';
      harm.frequency.setValueAtTime(freq * 1.5, at);
      harmGain.gain.setValueAtTime(0.0001, at);
      harmGain.gain.exponentialRampToValueAtTime(level * 0.25, at + 0.02);
      harmGain.gain.exponentialRampToValueAtTime(0.0001, at + dur * 0.8);
      harm.connect(harmGain);
      harmGain.connect(master);
      harm.start(at);
      harm.stop(at + dur);
    }

    plink(t0 + 0.02, 1046.5, 0.42, 0.30);
    plink(t0 + 0.30, 880.0, 0.36, 0.24);
    plink(t0 + 0.62, 1318.5, 0.30, 0.18);
    plink(t0 + 1.10, 784.0, 0.55, 0.16);
    plink(t0 + 1.45, 1174.7, 0.40, 0.12);
    return true;
  }

  /* Manual test: plays even when the toggle is off, so the user can confirm
   * the browser can actually make sound, then reports the result in the
   * status line. */
  function testSound() {
    var played = playRaindrop();
    state.lastCueAt = Date.now();
    if (!played) {
      statusLine('This browser does not expose the Web Audio API — the alert sound cannot play here.', true);
      return false;
    }
    statusLine('🔊 Raindrop alert sound played (' + (CUE_MS / 1000).toFixed(1) + ' s). ' +
      (state.soundOn ? 'Alerts are ON.' : 'Alerts are OFF — turn them on to hear new events.'));
    return true;
  }

  /* Chime gate: every alerted event makes a sound. Events that arrive while a
   * chime is already playing are queued (one follow-up) instead of dropped, so
   * two alerts never overlap into one muddy sound and no alert is silent. */
  function chime(reason, opts) {
    opts = opts || {};
    var force = opts.force === true;
    if (!force && !state.soundOn) return;
    var now = Date.now();
    if (!force && now - state.lastChimeAt < SOUND_COOLDOWN_MS) {
      state.chimeQueued = true;
      if (!state.chimeTimer) {
        state.chimeTimer = setTimeout(function () {
          state.chimeTimer = null;
          if (state.chimeQueued) {
            state.chimeQueued = false;
            if (state.soundOn) {
              state.lastChimeAt = Date.now();
              state.lastChimeReason = reason || '';
              playRaindrop();
            }
          }
        }, SOUND_COOLDOWN_MS);
      }
      return;
    }
    state.lastChimeAt = Date.now();
    state.lastChimeReason = reason || '';
    playRaindrop();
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
    if (filter === 'scoring') return entry.kind === 'scoring_change' || entry.kind === 'pending';
    return true;
  }

  function eventOrder(entry) {
    var review = entry && entry.review || {};
    var inning = Number(review.inning) || 0;
    var half = String(review.halfInning || '').toLowerCase().indexOf('bottom') === 0 ? 1 : 0;
    var atBat = Number(review.atBatIndex);
    if (!isFinite(atBat)) atBat = Number(entry && entry.pending && entry.pending.atBatIndex);
    if (!isFinite(atBat)) atBat = Number(entry && entry.change && entry.change.atBatIndex);
    var event = Number(review.eventIndex);
    if (!isFinite(atBat)) atBat = 0;
    if (!isFinite(event)) event = review.playIndex === null ? 999 : (Number(review.playIndex) || 0);
    return inning * 1000000000 + half * 100000000 + atBat * 10000 + event;
  }

  function eventTimeMs(entry) {
    var value = entry && (entry.eventTime || (entry.review && entry.review.eventTime));
    if (typeof value !== 'string' || !value) return null;
    var parsed = Date.parse(value);
    return isFinite(parsed) ? parsed : null;
  }

  function newestEventFirst(a, b) {
    var timeA = eventTimeMs(a);
    var timeB = eventTimeMs(b);
    /* Official timestamps drive order when present; do not substitute retrieval
     * time. Unknown timestamps follow timestamped rows, then use official inning,
     * half-inning, at-bat and event chronology for a stable fallback. */
    if (timeA !== null && timeB === null) return -1;
    if (timeA === null && timeB !== null) return 1;
    if (timeA !== null && timeB !== null && timeA !== timeB) return timeB - timeA;
    var orderDelta = eventOrder(b) - eventOrder(a);
    if (orderDelta) return orderDelta;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  }

  function visibleEntries() {
    return state.entries.filter(function (e) { return entryMatches(e, state.filter); })
      .sort(newestEventFirst);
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
    });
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
      .sort(newestEventFirst);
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

  function scoreLine(label, score) {
    if (!score) return '';
    return '<dt>' + UI.esc(label) + '</dt><dd>' + UI.esc(score.away) + '–' + UI.esc(score.home) + '</dd>';
  }

  /* One before/after game-state line: official score, count, outs, inning,
   * players and (when it differs from the row's current description) the exact
   * official wording captured at that moment — all stamped to the second. */
  function stateSnapHtml(label, snap, currentWording) {
    if (!snap) return '';
    var bits = [];
    if (snap.score && typeof snap.score.away === 'number' && typeof snap.score.home === 'number') {
      bits.push(snap.score.away + '–' + snap.score.home);
    }
    if (snap.count && typeof snap.count.balls === 'number' && typeof snap.count.strikes === 'number') {
      bits.push('count ' + snap.count.balls + '-' + snap.count.strikes);
    }
    if (typeof snap.outs === 'number') bits.push(snap.outs + ' out' + (snap.outs === 1 ? '' : 's'));
    if (snap.inningLabel) bits.push(snap.inningLabel);
    var when = '';
    if (snap.at) {
      var d = new Date(snap.at);
      if (!isNaN(d.getTime())) {
        when = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      }
    }
    var players = '';
    if (snap.batter || snap.pitcher) {
      players = (snap.batter || '—') + (snap.pitcher ? ' vs ' + snap.pitcher : '');
    }
    var html = '<div class="state-snap"><span class="state-snap-label">' + UI.esc(label) + '</span>' +
      (when ? ' · <time datetime="' + UI.esc(snap.at) + '" title="Captured to the second (browser clock)">' +
        UI.esc(when) + '</time>' : '') +
      (snap.officialTime ? ' · <time class="state-snap-official" datetime="' + UI.esc(snap.officialTime) +
        '" title="Official MLB event timestamp">' + UI.esc(snap.officialTime) + '</time>' : '') +
      (bits.length ? ' · ' + UI.esc(bits.join(' · ')) : '') +
      (players ? ' · ' + UI.esc(players) : '') +
      '</div>';
    /* Exact official wording — shown when it differs from the row's current
     * description, so before/after wording changes are both visible without
     * repeating the same sentence twice. */
    if (snap.wording && snap.wording !== (currentWording || '')) {
      html += '<div class="state-snap-wording">“' + UI.esc(snap.wording) + '”</div>';
    }
    return html;
  }

  /* Official instant of the tracked event, never the moment we noticed it.
   * The observation time is kept as a separate, clearly labelled field so the
   * two can never be confused while reading the feed.
   *
   * `eventTimeIso` is the normalised instant produced by Official.eventTime();
   * `eventTime` is the raw payload string carried through by session
   * arena-15109517. Either is an official MLB timestamp; the poll clock is not. */
  function entryEventTime(entry) {
    var iso = (entry && (entry.eventTimeIso || entry.eventTime ||
      (entry.review && (entry.review.eventTimeIso || entry.review.eventTime)))) || null;
    if (!iso) return null;
    var ms = Date.parse(iso);
    return isFinite(ms) ? { iso: new Date(ms).toISOString(), ms: ms } : null;
  }

  function eventTimeCell(entry) {
    var at = entryEventTime(entry);
    var zone = (entry && entry.teams && entry.teams.timeZone) || '';
    var observed = new Date(entry.lastSeen || Date.now()).toLocaleTimeString();
    if (!at) {
      return '<time class="event-time is-missing" title="The official payload carries no timestamp for this event">' +
        'Event time not published · observed ' + UI.esc(observed) + '</time>';
    }
    var text = (global.Official && global.Official.clockText)
      ? global.Official.clockText(at.iso, zone)
      : new Date(at.iso).toISOString();
    return '<time class="event-time" datetime="' + UI.esc(at.iso) + '" title="Official MLB event time (UTC' +
      (zone ? ' and ' + UI.esc(zone) + ' local' : '') + '), not the time this page retrieved it">' +
      'Event ' + UI.esc(text) + ' · observed ' + UI.esc(observed) + '</time>';
  }

  /* Compact official game-state line (AU-6): score · count · outs · inning ·
   * batter vs pitcher, all from the payload, stamped with the official event
   * time (already shown in the row header) — never with the poll clock. */
  function stateEventText(s) {
    if (!s) return '';
    var bits = [];
    if (s.score && typeof s.score.away === 'number' && typeof s.score.home === 'number') {
      bits.push(s.score.away + '–' + s.score.home);
    }
    var countBits = [];
    if (s.count && typeof s.count.balls === 'number' && typeof s.count.strikes === 'number') {
      countBits.push(s.count.balls + '-' + s.count.strikes + ' count');
    }
    var outs = typeof s.outs === 'number' ? s.outs
      : (s.count && typeof s.count.outs === 'number' ? s.count.outs : null);
    if (outs !== null) countBits.push(outs + ' out' + (outs === 1 ? '' : 's'));
    if (countBits.length) bits.push(countBits.join(' · '));
    if (s.inningLabel) bits.push(s.inningLabel);
    if (s.batter) bits.push(s.batter + (s.pitcher ? ' vs ' + s.pitcher : ''));
    return bits.join(' · ');
  }

  function stateLineHtml(entry) {
    var out = '';
    var beforeText = stateEventText(entry.stateBefore);
    if (beforeText) {
      out += '<div class="feed-sub state-line">State at event: ' + UI.esc(beforeText) + '</div>';
    }
    var after = entry.stateAfter;
    if (after) {
      var afterBits = [];
      if (after.score && typeof after.score.away === 'number' && typeof after.score.home === 'number') {
        afterBits.push(after.score.away + '–' + after.score.home);
      }
      if (after.outcome) afterBits.push(after.outcome);
      var observed = '';
      if (after.observedAt) {
        var d = new Date(after.observedAt);
        if (!isNaN(d.getTime())) {
          observed = ' (observed ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) + ')';
        }
      }
      if (afterBits.length) {
        out += '<div class="feed-sub state-line">After ruling: ' + UI.esc(afterBits.join(' · ')) +
          UI.esc(observed) + '</div>';
      }
    }
    return out;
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
    /* Official registry sentence ("Manager challenge: Force play") instead of a
     * raw payload dump ("reviewType MC · inProgress false · …"). */
    if (r.officialWording) chips.push(UI.chip(r.officialWording, 'chip-review'));
    else if (r.reason) chips.push(UI.chip(r.reason, 'chip-review'));
    if (r.isBoundary) chips.push(UI.chip('Boundary call', 'chip-warn'));
    if (r.inProgress) chips.push(UI.chip('Under review', 'chip-warn'));
    else if (r.outcome) chips.push(UI.chip(r.outcome, r.outcome === 'Overturned' ? 'chip-ok' : ''));
    if (r.runsAtRiskCount) chips.push(UI.chip('⚠️ ' + r.runsAtRiskCount + ' run(s) at risk', 'chip-danger'));

    /* Score tracker: values only. A pre-ruling score that was never observed is
     * left blank (a plain em dash) — the reason is a provenance note that lives
     * on flagged.html, not tracker text repeated on every row. */
    var trackerHtml = '';
    if (entry.kind === 'review' && (tracker.before || tracker.possible || tracker.actual)) {
      trackerHtml = '<dl class="score-track">' +
        (tracker.before ? scoreLine('Before review', tracker.before) : '<dt>Before review</dt><dd>—</dd>') +
        (tracker.possible ? scoreLine('Possible after (conditional)', tracker.possible)
          : (r.isBoundary && !(r.runsAtRiskCount > 0)
            /* README: "A boundary review with no currently credited run says
             * 'score impact pending' and does not invent an alternate score." */
            ? '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>'
            : (r.runsAtRiskCount > 0
              ? '<dt>Possible after (conditional)</dt><dd>—</dd>'
              : ''))) +
        scoreLine('Actual after (official)', tracker.actual) +
        '</dl>';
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
          UI.esc(entry.change.scoreAfter.away) + '–' + UI.esc(entry.change.scoreAfter.home) + '</div>' : '') +
        '<div class="feed-irregular">Attribution: ' + UI.esc(entry.change.attribution || '') + '</div>';
    }

    var pendingHtml = '';
    if (entry.kind === 'pending' && entry.pending) {
      pendingHtml = '<div class="feed-sub">' + UI.esc(entry.pending.description || '') + '</div>' +
        '<div class="feed-irregular">Source: ' + UI.esc(entry.pending.source || '') + '</div>' +
        (entry.pendingResolved
          ? '<div class="feed-sub"><b>Ruled</b> — official wording now published: ' +
            (entry.resolvedWording ? UI.esc(entry.resolvedWording) : '<span class="scoring-missing" ' +
              'title="The payload has not published new wording yet">not published</span>') + '</div>'
          : '');
    }

    /* Provenance notes (for example "before-review score was not observed")
     * are NOT tracker text: they are collected in the collapsed flagged strip
     * by renderFlaggedStrip() and published on flagged.html, so the alert row
     * itself only ever carries official values. */

    return '<div class="' + cls + '">' +
      '<div class="feed-avatar">' + avatar + '</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.challengerSide && r.challengerSide !== 'unknown' && r.challenger
            ? '<span>Challenged by ' + UI.esc(r.challenger) + (r.challengerRole ? ' (' + UI.esc(r.challengerRole) + ')' : '') + '</span>' : '') +
          eventTimeCell(entry) +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        (r.description ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        stateSnapHtml('State before', entry.stateBefore, r.description) +
        stateSnapHtml('State after', entry.stateAfter, r.description) +
        (counterText ? '<div class="counter-note"' + (counterSummaryTitle ? ' title="' + UI.esc(counterSummaryTitle) + '"' : '') + '>' + UI.esc(counterText) + '</div>' : '') +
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

  /* Render signature: every field the visible DOM depends on, in row order.
   * `lastSeen` is deliberately excluded — it changes on every poll for every
   * row, and repainting on it made the feed jump around even when nothing the
   * user could see had changed. A poll that adds nothing new is invisible. */
  function entriesSignature() {
    /* Content-based render signature: re-render only when tracked data actually
     * changed (never on polling alone), but include every field a row shows —
     * entries, captured game-state snapshots, counter cache and flagged notes. */
    var counters = Object.keys(state.counterCache).sort().map(function (pk) {
      var c = state.counterCache[pk] || {};
      return pk + ':' + JSON.stringify(c.manager || null) + '/' + JSON.stringify(c.abs || null);
    }).join('|');
    var notes = Object.keys(state.irregularities).sort().map(function (pk) {
      return pk + ':' + (state.irregularities[pk] || []).join(';');
    }).join('|');
    return state.filter + '|' + state.games.length + '|' + (state.lastGameDate || '') + '|' +
      'c:' + counters + '|n:' + notes + '|' + state.entries.map(function (e) {
      return [e.id, e.eventTime || '', e.review && e.review.outcome, e.review && e.review.inProgress,
        e.review && e.review.description || '', e.pending && e.pending.description || '',
        e.change && e.change.to && e.change.to.description || '',
        e.scoreTracker && e.scoreTracker.actual ? e.scoreTracker.actual.away + '-' + e.scoreTracker.actual.home : '',
        e.scoreTracker && e.scoreTracker.before ? e.scoreTracker.before.away + '-' + e.scoreTracker.before.home : '',
        e.stateBefore ? e.stateBefore.at : '', e.stateAfter ? e.stateAfter.at : ''].join(':');
    }).join('|');
  }

  function renderIfChanged() {
    var sig = entriesSignature();
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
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
    list.innerHTML = rows.map(renderRow).join('');
    renderFlaggedStrip(rows);
  }

  /* Bounded, collapsed list of provenance notes. It lives BELOW the alert
   * stream (its own container, capped height) so a long list of notes can
   * never push alerts around or re-order the feed, and it can be collapsed
   * away entirely while a game is being watched. Notes are never deleted —
   * they are also published on flagged.html. */
  var FLAGGED_VISIBLE_MAX = 25;

  function renderFlaggedStrip(rows) {
    var el = $('flagged-strip');
    if (!el) return;
    var games = Object.create(null);
    rows.forEach(function (e) { if (e && e.gamePk) games[e.gamePk] = e; });
    var items = [];
    Object.keys(games).forEach(function (pk) {
      var notes = state.irregularities[pk] || [];
      notes.forEach(function (n) {
        var namesEntry = state.entries.some(function (x) {
          return x && x.gamePk === Number(pk) && x.id && n.indexOf(x.id) !== -1;
        });
        items.push({ note: n, gamePk: Number(pk), entry: games[pk], onRow: namesEntry });
      });
    });
    if (!items.length) {
      el.innerHTML = '';
      el.classList.remove('is-open');
      return;
    }
    var overflow = Math.max(0, items.length - FLAGGED_VISIBLE_MAX);
    el.innerHTML = '<details class="flagged-details"' + (state.flaggedOpen ? ' open' : '') + '>' +
      '<summary>🚩 ' + items.length + ' provenance / irregularity note' + (items.length === 1 ? '' : 's') +
        ' — kept out of the alert rows (see <a href="flagged.html">Flagged for Review</a>)</summary>' +
      '<ul class="flagged-list">' +
        items.slice(0, FLAGGED_VISIBLE_MAX).map(function (item) {
          return '<li><a href="game.html?gamePk=' + encodeURIComponent(item.gamePk) + '&date=' +
            encodeURIComponent(state.date) + '">' + UI.esc(item.entry.matchupLabel || ('game ' + item.gamePk)) + '</a> ' +
            UI.esc(item.note) + (item.onRow ? '' : ' <span class="scoring-sub">(game-level)</span>') + '</li>';
        }).join('') +
        (overflow ? '<li>… and ' + overflow + ' more (published on flagged.html)</li>' : '') +
      '</ul></details>';
    el.classList.add('is-open');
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
        ' · ' + (MLB.state.requests || 0) + ' request(s)' +
        (MLB.state.notModified ? ', ' + MLB.state.notModified + ' unchanged (304)' : '') +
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
    state.gameStates = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.counterCache = Object.create(null);
    state.absFetchedRevCount = Object.create(null);
    state.timeStampByPk = Object.create(null);
    state.payloadCacheByPk = Object.create(null);
    state.lastGameDate = undefined;
    state.lookingForRecent = false;
    state.primed = false;
    state.log = null;
    state.lastRenderSignature = '';
    /* A new date is a fresh slate: the opening scan of an archived date stays
     * silent (see the first-scan guard) and any queued cooldown alert is dropped. */
    state.primed = false;
    state.chimeQueued = false;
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

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    var btn = $('sound-toggle-btn');
    if (btn) {
      btn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      btn.classList.toggle('btn-on', state.soundOn);
    }
    /* Audition the cue when switching on, so the user knows what an alert
     * sounds like without waiting for a real event. */
    if (state.soundOn) playRaindrop();
    statusLine(state.soundOn
      ? '🔊 Alert sound on — the raindrop cue plays for new challenges, reviews, boundary calls, ABS pitch challenges, official-scorer pending rulings, scoring changes and runs-at-risk.'
      : '🔇 Alert sound off. Use “Test sound” at any time to check the browser can play it.');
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
    state.notifyOn = loadPref('notify', false);

    FeedLog.onChange(function (pushed) {
      if (pushed && pushed.date === state.date) {
        adoptLog(FeedLog.mergePayloads(state.log, pushed, state.date));
        render();
      }
    });

    var soundBtn = $('sound-toggle-btn');
    if (soundBtn) {
      soundBtn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      soundBtn.classList.toggle('btn-on', state.soundOn);
      soundBtn.addEventListener('click', toggleSound);
    }
    var notifyBtn = $('notify-toggle-btn');
    if (notifyBtn) {
      notifyBtn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      notifyBtn.classList.toggle('btn-on', state.notifyOn);
      notifyBtn.addEventListener('click', toggleNotify);
    }
    var testBtn = $('sound-test-btn');
    if (testBtn) testBtn.addEventListener('click', testSound);
    var refreshBtn = $('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });

    var flaggedEl = $('flagged-strip');
    if (flaggedEl) {
      flaggedEl.addEventListener('toggle', function (evt) {
        if (evt.target && evt.target.tagName === 'DETAILS') state.flaggedOpen = evt.target.open;
      }, true);
    }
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
    testSound: testSound,
    toggleNotify: toggleNotify,
    scan: scan,
    sweep: sweep,
    state: state,
    SCAN_MS: SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
    SOUND_COOLDOWN_MS: SOUND_COOLDOWN_MS,
    FEED_SCHEDULE_FIELDS: FEED_SCHEDULE_FIELDS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
