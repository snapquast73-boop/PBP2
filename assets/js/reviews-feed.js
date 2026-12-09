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

  /* ---- latency model -------------------------------------------------------
   * Two independent tracks, because they answer different questions:
   *
   *  1. The ALERT track watches every live game's play-by-play. An event can
   *     appear any moment, so it holds the fastest cadence used for game data
   *     (`SCAN_MS`, 250 ms) and fetches up to `FETCH_CONCURRENCY` games at once.
   *     `ALERT_SCAN_MS` is a slower mode (still "fast") for when the owner wants
   *     to cut request volume: a challenge/review still lands within a second.
   *     `?speed=fast|balanced|quiet` in the URL, or the Speed button, selects it.
   *
   *  2. The STATUS sweep (`STATUS_SWEEP_MS`, 125 ms) reads only each game's
   *     official status (`/schedule` fields projection, a few KB for the whole
   *     slate), so it is cheap and stays fastest: a game flipping into
   *     "Manager challenge: …" / "Umpire review: …" triggers an immediate
   *     play-by-play fetch instead of waiting for the next scan tick.
   *
   * Both pause while the tab is hidden. The measured, not assumed, round trip
   * is available from the ⏱ Latency button (tools/latency-probe.mjs has the
   * same probe for the command line). */
  var SCAN_MS = 250;
  var ALERT_SCAN_MS = 1000;
  var STATUS_SWEEP_MS = 125;
  var SWEEP_HIDDEN_MS = 1000;
  var FETCH_CONCURRENCY = 6;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  var SOUND_COOLDOWN_MS = 1200;
  var PROBE_GAMES = 3;
  var probe = { running: false, last: null, timer: null };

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
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    scanning: false,
    scanError: null,
    soundOn: false,
    notifyOn: false,
    lastChimeAt: 0,
    lastScanAt: 0,
    timers: { scan: null, sweep: null, countdown: null },
    nextScanAt: 0,
    lastRenderSignature: '',
    counterCache: Object.create(null),
    absFetchedRevCount: Object.create(null),
    lastGameDate: undefined,
    lookingForRecent: false,
    /* Ordering + alert bookkeeping.
     * sortTime  = official MLB event time (ms) per entry, held stable while the
     *             event itself has not changed, so rows never shuffle mid-poll.
     * chimed    = set of entry ids already announced (one chime per event).
     * warned    = runs-at-risk announced (kept on the entry, persisted). */
    sortTime: Object.create(null),
    chimed: Object.create(null),
    speed: 'balanced',
    eventsSeen: 0,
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
     * warning state stays visible but the chime does not fire on restore, and
     * pre-mark every restored event id so a page reload can never replay the
     * alert sound for an event the owner has already been told about. */
    state.entries.forEach(function (e) {
      if (!e) return;
      if (e.review && e.review.runsAtRiskCount > 0) e.warned = true;
      if (e.id) {
        state.chimed['review:' + e.id] = true;
        state.chimed['pending:' + e.id] = true;
        if (e.kind === 'scoring_change') {
          state.chimed['scoring:' + e.id.replace(/:scoring-change$/, '')] = true;
        }
        noteEventClock(e);
      }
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

  /* How often each live game's play-by-play is re-read.  `balanced` (default)
   * keeps the original 250 ms alert track; `quiet` drops to 1 s (still well
   * inside a typical pitch's ~15 s spacing) to cut request volume; the 125 ms
   * status sweep is independent of this and never slows down. */
  function scanInterval() {
    return state.speed === 'quiet' ? ALERT_SCAN_MS : SCAN_MS;
  }

  function shouldFetch(game, now) {
    var status = (game.status && game.status.abstractGameState) || '';
    var pk = game.gamePk;
    if (status === 'Live') {
      state.nextDue[pk] = now + scanInterval();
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

  function fetchGame(game) {
    var prevCount = state.absFetchedRevCount[game.gamePk];
    var status = (game.status && game.status.abstractGameState) || '';
    var pbpPromise = MLB.playByPlay(game.gamePk, { fields: PLAYBYPLAY_FIELDS, retries: 0 });
    var countersPromise = (prevCount === undefined || status === 'Live')
      ? MLB.gameFeed(game.gamePk, { fields: COUNTERS_FIELDS, retries: 0 }).catch(function () { return null; })
      : Promise.resolve(null);
    return Promise.all([pbpPromise, countersPromise])
      .then(function (parts) {
        return { game: game, payload: parts[0], countersPayload: parts[1] };
      })
      .catch(function (err) {
        return { game: game, payload: null, countersPayload: null, error: err };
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
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
      };

      var isNew = upsertEntry(entry);
      /* Always operate on the stored entry: upsertEntry merges into the
       * existing object, so flags like `warned` live there. */
      entry = state.entries.find(function (e) { return e.id === entry.id; }) || entry;

      noteEventClock(entry);

      /* Uploaded reviews.html button title (aef1a74c L39): "a gentle raindrop
       * chime for new challenges/reviews/boundary calls, official-scorer
       * pending rulings and official scoring changes (not ABS), and the same
       * chime whenever an active review could remove a run already on the
       * scoreboard".
       *
       * One alert per event: chimeAlert() keys on the entry id, so an event
       * that MLB keeps re-publishing on every 250 ms poll cannot re-chime, and
       * two browsers sharing a log cannot double-chime. A restored log row was
       * not observed live, so adoptLog() pre-marks every restored id. */
      if (!review.isABS) chimeAlert('review:' + review.id);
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
        eventTimeLabel: row.eventTimeLabel || '',
        review: {
          typeLabel: 'Official Scorer Ruling Pending',
          reason: row.eventType === 'os_ruling_pending_primary' ? 'Primary event ruling pending' : 'Prior event ruling pending',
          inningLabel: row.inningLabel,
          inning: row.inning,
          halfInning: row.halfInning,
          atBatIndex: row.atBatIndex,
          playIndex: null,
          eventTime: row.eventTime || null,
          eventTimeSource: row.eventTime ? 'play' : null,
          code: row.eventType,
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
      var pendingEntry = state.entries.find(function (e) { return e.id === row.id; });
      if (pendingEntry) noteEventClock(pendingEntry);
      chimeAlert('pending:' + row.id);
    });

    /* ---- official scoring changes */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      var isNewChange = upsertEntry({
        id: game.gamePk + ':' + change.atBatIndex + ':scoring-change',
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        change: change,
        eventTime: change.eventTime || null,
        eventTimeLabel: change.eventTimeLabel || '',
        review: {
          typeLabel: 'Official Scoring Change',
          reason: '',
          inningLabel: change.inningLabel,
          inning: change.inning,
          halfInning: change.halfInning,
          atBatIndex: change.atBatIndex,
          playIndex: null,
          /* No separate timestamp is published for the reclassification
           * itself; the honest clock is when this page first observed the
           * changed classification, labelled as such on the row. */
          eventTime: null,
          eventTimeSource: 'observed',
          code: 'scoring_change',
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
      var changeEntry = state.entries.find(function (e) { return e.id === game.gamePk + ':' + change.atBatIndex + ':scoring-change'; });
      if (changeEntry) {
        if (!changeEntry.firstObservedAt) changeEntry.firstObservedAt = Date.now();
        /* Anchor once: a reclassification has no payload timestamp, so the
         * honest "event time" is the first moment this page saw the change. */
        if (!changeEntry.review.eventTime) {
          changeEntry.review.eventTime = new Date(changeEntry.firstObservedAt).toISOString();
        }
        noteEventClock(changeEntry);
      }
      if (isNewChange) chimeAlert('scoring:' + game.gamePk + ':' + change.atBatIndex);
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
  }

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + scanInterval();

    MLB.schedule(scanDate, { ttl: 0, retries: 0 })
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        state.games = flattenGames(payload);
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
        scheduleScan(scanInterval());
      });
  }

  function scheduleScan(delay) {
    clearTimeout(state.timers.scan);
    state.nextScanAt = Date.now() + delay;
    state.timers.scan = setTimeout(scan, delay);
  }

  /* 125 ms official status sweep: catches a review the moment MLB flips it.
   *
   * Honest note on what that buys: the StatsAPI serves these responses with
   * Cache-Control max-age=10, so the payload itself is at most ~10 s old no
   * matter how often we ask. Polling faster than that does not reach further
   * back in time; it only shortens the wait between the API *publishing* a
   * change and this page showing it (and, through the browser's HTTP cache,
   * costs the host little). The measured figure for the rest of the path is the
   * round trip from the ⏱ Latency probe. A hidden tab drops to a 1 s sweep, so
   * a backgrounded window still catches a review quickly without holding a
   * 125 ms loop open. */
  function sweep() {
    if (document.hidden) { scheduleSweep(SWEEP_HIDDEN_MS); return; }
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
    }).catch(function () { /* the scan owns error reporting */ })
      .then(function () { scheduleSweep(STATUS_SWEEP_MS); });
  }

  function scheduleSweep(delay) {
    clearTimeout(state.timers.sweep);
    state.timers.sweep = setTimeout(sweep, delay);
  }

  /* ------------------------------------------------------------- latency probe
   * Measures, rather than assumes, how fresh the data on screen is:
   *
   *   1. round trip — wall-clock time for one real StatsAPI request (the lean
   *      play-by-play projection for a live game, the same request the alert
   *      track makes), best of PROBE_GAMES;
   *   2. payload lag — for each of the last few plays of a finished game, how
   *      long after the play happened the API's own record of it appeared to
   *      this page (observed arrival minus the payload's official endTime).
   *      This is the honest end-to-end staleness figure; the round trip is the
   *      part of it this page controls.
   *
   * Results are shown in the status line and kept in state.latency.  Nothing is
   * estimated or averaged silently — every number is printed with its unit and
   * the sample count. */
  function probeGamePk() {
    var live = state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; });
    var pick = (live.length ? live : state.games)[0];
    return pick ? pick.gamePk : null;
  }

  function timed(fn) {
    var t0 = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
    return fn().then(function (value) {
      var t1 = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
      return { ms: t1 - t0, value: value };
    });
  }

  function runLatencyProbe() {
    if (probe.running) return Promise.resolve(probe.last);
    var pk = probeGamePk();
    var btn = $('latency-btn');
    if (!pk) { statusLine('Latency probe: no game on this date to measure.', false); return Promise.resolve(null); }
    probe.running = true;
    if (btn) btn.disabled = true;
    statusLine('Measuring StatsAPI latency…', false);

    /* noCache forces a real network round trip: StatsAPI responses carry
     * Cache-Control max-age=10, so an ordinary poll may be answered locally.
     * A latency figure from the browser cache would be a false number. */
    return timed(function () {
      return MLB.playByPlay(pk, { fields: 'allPlays,about,startTime,endTime,isComplete', retries: 0, noCache: true });
    }).then(function (rtt) {
      var plays = Reviews.playsOf(rtt.value);
      var arrivedAt = Date.now();
      var lags = [];
      plays.slice(-PROBE_GAMES).forEach(function (p) {
        var about = (p && p.about) || {};
        if (about.isComplete !== true || !about.endTime) return;
        var t = Date.parse(about.endTime);
        if (!isFinite(t)) return;
        /* This response is when the API first reflected the play to us, so the
         * honest lag is arrival minus the play's official end time — never the
         * time of some earlier, unrelated scan. */
        lags.push({ atBatIndex: about.atBatIndex, ms: Math.max(0, arrivedAt - t) });
      });
      /* A lag figure only means something when the game is being played right
       * now: on an archived game the same arithmetic would report hours. */
      var live = state.games.some(function (g) {
        return g.gamePk === pk && g.status && g.status.abstractGameState === 'Live';
      });
      var usable = lags.filter(function (l) { return l.ms <= 10 * 60 * 1000; });
      var result = {
        at: new Date().toISOString(),
        gamePk: pk,
        liveGame: live,
        roundTripMs: Math.round(rtt.ms),
        lagSamples: usable.map(function (l) { return l.ms; }),
        lagMs: live && usable.length
          ? Math.round(usable.reduce(function (a, l) { return a + l.ms; }, 0) / usable.length)
          : null,
        scanMs: scanInterval(),
        sweepMs: STATUS_SWEEP_MS,
      };
      probe.last = result;
      state.latency = result;
      var text = 'StatsAPI probe (cache bypassed): round trip ' + result.roundTripMs + ' ms · payload lag ' +
        (result.lagMs === null
          ? 'not measurable without a live game'
          : result.lagMs + ' ms (avg of ' + result.lagSamples.length + ' completed play(s))') +
        ' · alert scan ' + result.scanMs + ' ms · status sweep ' + result.sweepMs + ' ms';
      statusLine(text, false);
      var out = $('latency-out');
      if (out) {
        out.textContent = text; out.classList.remove('is-hidden');
      }
      return result;
    }).catch(function (err) {
      statusLine('Latency probe failed: ' + (err && err.message ? err.message : 'network error'), true);
      return null;
    }).then(function (result) {
      probe.running = false;
      if (btn) btn.disabled = false;
      return result;
    });
  }

  /* Re-measure on a slow cadence only while the page is open and something is
   * live; purely informational, it never affects alerting. */
  function startProbeLoop() {
    clearInterval(probe.timer);
    probe.timer = setInterval(function () {
      if (document.hidden) return;
      if (!state.games.some(function (g) { return g.status && g.status.abstractGameState === 'Live'; })) return;
      runLatencyProbe();
    }, 60000);
  }

  /* ------------------------------------------------------------- sound/notify */

  var audioCtx = null;

  /* One chime per event, ever (per page session; restored log rows are
   * pre-marked in adoptLog). Returns true when this call actually played. */
  function chimeAlert(key) {
    if (!key) return false;
    if (state.chimed[key]) return false;
    state.chimed[key] = true;
    state.eventsSeen += 1;
    chime('alert:' + key);
    return true;   /* newly claimed: this event had never been announced */
  }

  function chime(reason) {
    if (!state.soundOn) return false;
    var now = Date.now();
    if (now - state.lastChimeAt < SOUND_COOLDOWN_MS) return false;
    state.lastChimeAt = now;
    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
      var t0 = audioCtx.currentTime;
      /* A rain drop: a soft, low-passed noise plink with a slow tail.  Peaks
       * well below full scale (headroom for a phone speaker at the desk) and
       * spans ~3 s so it is pleasant to hear all day, not a sharp alarm. */
      var master = audioCtx.createGain();
      master.gain.value = 0.0001;
      master.connect(audioCtx.destination);
      master.gain.exponentialRampToValueAtTime(0.16, t0 + 0.08);
      master.gain.exponentialRampToValueAtTime(0.0001, t0 + 2.9);

      var echo = audioCtx.createDelay(0.6);
      echo.delayTime.value = 0.28;
      var echoGain = audioCtx.createGain();
      echoGain.gain.value = 0.22;
      master.connect(echo);
      echo.connect(echoGain);
      echoGain.connect(audioCtx.destination);

      function drop(at, freq, dur) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, at);
        osc.frequency.exponentialRampToValueAtTime(freq * 0.9, at + dur);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.6, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(gain);
        gain.connect(master);
        osc.start(at);
        osc.stop(at + dur + 0.05);
      }

      drop(t0 + 0.00, 1046.5, 0.28);   /* C6 — the drop landing */
      drop(t0 + 0.24, 783.99, 0.42);   /* G5 */
      drop(t0 + 0.52, 1174.66, 0.52);  /* D6 */
      drop(t0 + 0.86, 659.25, 1.10);   /* E5 */
      drop(t0 + 0.94, 987.77, 1.05);   /* B5 — the ripple */
      return true;
    } catch (e) { return false; /* audio is a nicety, never a failure path */ }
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

  /* ------------------------------------------------------------- event clock
   * Every tracked event has one official MLB time that never changes for that
   * event: the payload's own startTime for the reviewed pitch/play.  When the
   * event itself is unchanged, the entry keeps the exact instant it was first
   * recorded with (state.sortTime), so a later poll can never shift a row up or
   * down the feed — only the FIRST observation of an event inserts a row, and
   * inserts always land above older events.  When the payload publishes no
   * timestamp the entry falls back to official game chronology (eventOrder),
   * which is still stable, and the row says so.
   *
   * Nothing here uses `lastSeen` (the retrieval time); the row prints that
   * separately and labels it "observed".
   */
  function eventStateKey(entry) {
    var r = (entry && entry.review) || {};
    return [r.outcome, r.inProgress === true ? 1 : 0, r.code, r.atBatIndex, r.playIndex].join('|');
  }

  /* Entry-level eventTime (set by reviews.js for scoring changes and pending
   * rulings) wins; the review-level field covers everything else. */
  function eventTimeMs(entry) {
    var value = entry && (entry.eventTime || (entry.review && entry.review.eventTime));
    if (typeof value !== 'string' || !value) return null;
    var parsed = Date.parse(value);
    return isFinite(parsed) ? parsed : null;
  }

  function noteEventClock(entry) {
    if (!entry || !entry.id) return;
    var prev = state.sortTime[entry.id];
    var next = eventTimeMs(entry);
    var key = eventStateKey(entry);
    if (!prev || prev.key !== key || next === null) {
      /* First sight, or the official outcome flipped (stands -> overturned):
       * re-anchor to the current payload time rather than keep a stale one.
       * A null payload time keeps the previous anchor if we had one, so an
       * event never loses its place on a partial projection. */
      state.sortTime[entry.id] = {
        at: next !== null ? next : (prev ? prev.at : null),
        key: key,
      };
    }
  }

  /* Sort descriptor per row: the held official event time when known, else
   * "unknown" (chronology fallback), with the id as the final tie-break so
   * equal keys cannot swap places between renders. */
  function rowOrder(entry) {
    var clock = entry && state.sortTime[entry.id];
    var t = clock && clock.at !== undefined ? clock.at : eventTimeMs(entry);
    return { t: t === null || t === undefined ? null : t, c: eventOrder(entry) };
  }

  /* Official timestamps drive order when present. A row with no published
   * timestamp follows timestamped rows, then official inning/half/at-bat/event
   * chronology decides — never the retrieval time. */
  function newestEventFirst(a, b) {
    var oa = rowOrder(a);
    var ob = rowOrder(b);
    if (oa.t !== ob.t) {
      if (oa.t === null) return 1;
      if (ob.t === null) return -1;
      return ob.t - oa.t;
    }
    if (oa.c !== ob.c) return ob.c - oa.c;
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

    var trackerHtml = '';
    if (entry.kind === 'review' && (tracker.before || tracker.possible || tracker.actual)) {
      trackerHtml = '<dl class="score-track">' +
        (tracker.before ? scoreLine('Before review', tracker.before) : '') +
        (tracker.possible ? scoreLine('Possible after (conditional)', tracker.possible)
          : (r.isBoundary && !(r.runsAtRiskCount > 0)
            /* README: "A boundary review with no currently credited run says
             * 'score impact pending' and does not invent an alternate score." */
            ? '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>'
            : '')) +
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
      pendingHtml = '<div class="feed-sub">' + UI.esc(entry.pending.description || '') + '</div>';
    }

    /* Irregularity notes that name this entry's id are AUDIT records.  They are
     * deliberately kept off the tracker row (the owner asked for the tracker to
     * stay clean) and are listed in the "Flagged for review" panel at the foot
     * of the feed, in the log, and on flagged.html.  A row that has one gets a
     * small ⚑ marker whose tooltip and text name it, never inline prose. */
    var irregularity = '';
    (state.irregularities[entry.gamePk] || []).some(function (n) {
      if (entry.id && n.indexOf(entry.id) !== -1) { irregularity = n; return true; }
      return false;
    });

    /* ---- the official event clock (never the retrieval time) ---- */
    var eventClock = eventClockHtml(entry);
    var observedLine = 'observed ' + UI.esc(new Date(entry.lastSeen || Date.now()).toLocaleTimeString());

    /* ---- human-readable official details (replaces raw payload dumps) ---- */
    var detailsText = r.officialDetails || (entry.kind === 'review' ? Reviews.officialDetails(r) : '');

    return '<div class="' + cls + '">' +
      '<div class="feed-avatar">' + avatar + '</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.challengerSide && r.challengerSide !== 'unknown' && r.challenger
            ? '<span>Challenged by ' + UI.esc(r.challenger) + (r.challengerRole ? ' (' + UI.esc(r.challengerRole) + ')' : '') + '</span>' : '') +
          eventClock +
          '<span class="observed-note">' + observedLine + '</span>' +
          (irregularity ? '<a class="flag-link" href="#flagged-panel" title="' + UI.esc(irregularity) + '">⚑ flagged</a>' : '') +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        (r.description ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        (detailsText ? '<div class="feed-official">' + UI.esc(detailsText) + '</div>' : '') +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        (counterText ? '<div class="counter-note"' + (counterSummaryTitle ? ' title="' + UI.esc(counterSummaryTitle) + '"' : '') + '>' + UI.esc(counterText) + '</div>' : '') +
        '<div class="feed-chips">' + chips.join('') + '</div>' +
      '</div>' +
    '</div>';
  }

  /* The headline clock on a row: the official MLB time of the event, taken from
   * the payload (`startTime`/`endTime`).  It never shows when this page
   * retrieved the data; that is the muted "observed" note next to it.  When no
   * payload time exists the row says so plainly instead of substituting
   * anything.  Rendered as a semantic <time datetime> with the field it came
   * from (reviewed pitch / reviewed play / first observed change) in the label
   * and the full ISO instant in the tooltip. */
  function eventClockHtml(entry) {
    var r = entry.review || {};
    var t = eventTimeMs(entry);
    if (t === null) {
      return '<time class="event-time event-clock is-unknown" title="The official payload publishes no timestamp for this event">' +
        'Event time not published</time>';
    }
    var iso = new Date(t).toISOString();
    var label = new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    var source = r.eventTimeSource === 'pitch' ? 'reviewed pitch'
      : r.eventTimeSource === 'play' ? 'reviewed play'
        : r.eventTimeSource === 'observed' ? 'first observed change'
          : (entry.eventTimeLabel || 'official payload');
    /* Two classes: `event-time` is the shared contract used by the checks and
     * by other builds' styles, `event-clock` is this build's pill styling. */
    return '<time class="event-time event-clock" datetime="' + UI.esc(iso) + '" title="Official MLB time (' +
      UI.esc(source) + '): ' + UI.esc(iso) + '">' + UI.esc(label) + '</time>';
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
    return state.filter + '|' + state.games.length + '|' + (state.lastGameDate || '') + '|' + state.entries.map(function (e) {
      var t = state.sortTime[e.id];
      return [e.id, e.eventTime || '', e.lastSeen, e.review && e.review.outcome, e.review && e.review.inProgress,
        e.review && e.review.officialDetails,
        t && t.at !== null && t.at !== undefined ? t.at : (e.review && e.review.eventTime) || '',
        e.warned ? 1 : 0,
        e.review && e.review.description || '', e.pending && e.pending.description || '',
        e.change && e.change.to && e.change.to.description || '',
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

  /* A game-level irregularity (a note that names no entry): one row inside the
   * Flagged panel at the foot of the feed.  Flagged for review, never corrected
   * or hidden (uploaded reviews.html footer). */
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
    list.innerHTML = rows.map(renderRow).join('');
    renderFlaggedPanel();
  }

  /* ------------------------------------------------------- flagged-for-review
   * Audit notes live here, not on the tracker rows.  Every note the feed
   * records (a before-score that was never observed, a counter that moved
   * backwards, a play that vanished…) is listed once with its game and its
   * official source link.  Nothing is hidden: the rows stay clean, the audit
   * trail stays complete, and it is also persisted in the feed log and
   * published on flagged.html. */
  function renderFlaggedPanel() {
    var el = $('flagged-panel');
    if (!el) return;
    var items = [];
    var seen = Object.create(null);
    function push(pk, note) {
      var key = pk + '|' + note;
      if (seen[key]) return;
      seen[key] = true;
      items.push({ pk: pk, note: note });
    }
    Object.keys(state.irregularities).forEach(function (pk) {
      (state.irregularities[pk] || []).forEach(function (note) { push(pk, note); });
    });
    if (!items.length) { el.innerHTML = ''; return; }
    var labelFor = function (pk) {
      var e = state.entries.find(function (x) { return String(x.gamePk) === String(pk); });
      return (e && e.matchupLabel) || ('game ' + pk);
    };
    el.innerHTML = '<details class="flagged-panel" id="flagged-panel" open>' +
      '<summary>⚑ Flagged for review <span class="tab-badge">' + items.length + '</span>' +
      ' — audit notes kept out of the tracker (never corrected or hidden)</summary>' +
      '<ul>' + items.map(function (it) {
        return '<li><a href="game.html?gamePk=' + encodeURIComponent(it.pk) + '&date=' + encodeURIComponent(state.date) + '">' +
          UI.esc(labelFor(it.pk)) + '</a> · ' + UI.esc(it.note) +
          ' · <a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(it.pk) + '/playByPlay" target="_blank" rel="noopener">MLB API ↗</a></li>';
      }).join('') + '</ul>' +
      '<p class="flagged-foot">Also persisted in this browser\'s feed log for the date, and summarised on ' +
      '<a href="flagged.html">flagged.html</a>.</p>' +
      '</details>';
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

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    var btn = $('sound-toggle-btn');
    if (btn) {
      btn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      btn.classList.toggle('btn-on', state.soundOn);
    }
    /* Turning sound ON plays the raindrop once as a live test — the owner asked
     * for a toggle that proves the alert system works. */
    if (state.soundOn) { state.lastChimeAt = 0; chime('preview'); }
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

  function urlSpeed() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var v = String(params.get('speed') || '').toLowerCase();
      return v === 'quiet' || v === 'balanced' ? v : null;
    } catch (e) { return null; }
  }

  function applySpeed(speed, announce) {
    state.speed = speed === 'quiet' ? 'quiet' : 'balanced';
    savePref('speedQuiet', state.speed === 'quiet');
    var btn = $('speed-btn');
    if (btn) btn.textContent = state.speed === 'quiet' ? '🐢 Speed: Quiet (1 s)' : '⚡ Speed: Balanced (250 ms)';
    if (announce) {
      statusLine(state.speed === 'quiet'
        ? 'Alert scan set to Quiet: each live game is re-read every 1 s (status sweep stays 125 ms).'
        : 'Alert scan set to Balanced: each live game is re-read every 250 ms.', false);
    }
  }

  function toggleSpeed() {
    applySpeed(state.speed === 'quiet' ? 'balanced' : 'quiet', true);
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
    var refreshBtn = $('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });
    var speedBtn = $('speed-btn');
    if (speedBtn) speedBtn.addEventListener('click', toggleSpeed);
    var latencyBtn = $('latency-btn');
    if (latencyBtn) latencyBtn.addEventListener('click', function () { runLatencyProbe(); });
    applySpeed(urlSpeed() || (loadPref('speedQuiet', false) ? 'quiet' : 'balanced'), false);
    startProbeLoop();

    var tabs = $('feed-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (evt) {
        var btn = evt.target.closest('[data-filter]');
        if (btn) setFilter(btn.getAttribute('data-filter'));
      });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { scan(); scheduleSweep(0); }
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

    scheduleSweep(STATUS_SWEEP_MS);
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
    toggleNotify: toggleNotify,
    toggleSpeed: toggleSpeed,
    runLatencyProbe: runLatencyProbe,
    chime: chime,
    chimeAlert: chimeAlert,
    eventOrder: eventOrder,
    visibleEntries: visibleEntries,
    scan: scan,
    state: state,
    SCAN_MS: SCAN_MS,
    ALERT_SCAN_MS: ALERT_SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
    SOUND_COOLDOWN_MS: SOUND_COOLDOWN_MS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
