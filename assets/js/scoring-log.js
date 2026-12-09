/* ============================================================================
 * scoring-log.js — the standalone Official Scoring Log page (scoring.html)
 *
 * Keeps official-scorer pending rulings and official scoring changes in their
 * own persistent section, deliberately separate from the Replay Feed's alert
 * system:
 *   - this file loads NO sound/notification code, and shares NO log keys with
 *     feed-log.js (own `mlbp.scoringlog.*` localStorage namespace), so alert-
 *     system changes cannot disrupt this log and vice versa;
 *   - persistence: one localStorage log per date (newest seven kept, 500 most
 *     recent rows), restored before the first scan so a page refresh never
 *     loses rows — the documented graceful degradation on static hosting
 *     (GitHub Pages), same model as the Replay Feed's local log;
 *   - data: GET /api/v1/schedule (lean, hydrate=review) every 250 ms + each
 *     game's /api/v1/game/<pk>/playByPlay, parsed by the shared Reviews
 *     parser (pendingRulings + play-classification diff). The payload carries
 *     no scoring-change marker, so initial call vs final ruling come from
 *     consecutive observations — never inferred.
 * ==========================================================================*/(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var Reviews = global.Reviews;

  var SCAN_MS = 250;
  var STATUS_SWEEP_MS = 125;
  var FETCH_CONCURRENCY = 6;
  var FINAL_GRACE_MS = 30 * 60 * 1000;

  /* Own namespace — never touches `mlbp.feedlog.*` or `mlbp.pref.*`. */
  var KEY_PREFIX = 'mlbp.scoringlog.';
  var INDEX_KEY = 'mlbp.scoringlog.index';
  var KEEP_DATES = 7;
  var MAX_ROWS = 500;
  var SAVE_COALESCE_MS = 1000;

  /* Same proven play-byPlay projection as the Replay Feed (every field the
   * shared Reviews parser reads: about, result, count, matchup, runners). */
  var PLAYBYPLAY_FIELDS = 'allPlays,about,atBatIndex,hasReview,isComplete,inning,halfInning,isTopInning,isScoringPlay,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,id,fullName,pitcher,' +
    'playEvents,details,call,reviewDetails,isOverturned,inProgress,reviewType,challengeTeamId,runners,' +
    'isScoringEvent,playIndex,movement,index,isPitch,pitchNumber,type,startTime,endTime,hasOutcome';

  var FEED_SCHEDULE_FIELDS = 'dates,date,totalGames,games,gamePk,gameDate,officialDate,' +
    'status,abstractGameState,codedGameState,detailedState,statusCode,reason,startTimeTBD,' +
    'teams,away,home,team,id,name,review,hasChallenges,used,remaining';

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    games: [],
    entries: [],
    snapshots: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    scanning: false,
    scanError: null,
    lastScanAt: 0,
    nextScanAt: 0,
    timers: { scan: null, sweep: null, save: null, countdown: null },
    dirty: false,
    loaded: false,
    lastRenderSignature: '',
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('status-line');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  /* ------------------------------------------------------------- date nav */

  function urlDate() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      return MLB.isValidISODate(d) ? d : null;
    } catch (e) { return null; }
  }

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
    syncUrl();
  }

  function parseDate() {
    var fromUrl = urlDate();
    if (fromUrl) return fromUrl;
    var input = $('date-picker');
    var value = input && input.value;
    return MLB.isValidISODate(value) ? value : MLB.todayISO();
  }

  /* ---------------------------------------------------- own log persistence */

  function emptyPayload(date) {
    return { v: 1, date: date, savedAt: Date.now(), entries: [], snapshots: {} };
  }

  function normalize(payload, date) {
    if (!payload || typeof payload !== 'object' || payload.v !== 1) return emptyPayload(date);
    return {
      v: 1,
      date: date,
      savedAt: Number(payload.savedAt) || Date.now(),
      entries: Array.isArray(payload.entries)
        ? payload.entries.filter(function (e) { return e && e.id; })
        : [],
      snapshots: (payload.snapshots && typeof payload.snapshots === 'object') ? payload.snapshots : {},
    };
  }

  function readIndex() {
    try {
      var raw = global.localStorage.getItem(INDEX_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }

  function writeIndex(dates) {
    var sorted = dates.slice().sort();
    while (sorted.length > KEEP_DATES) {
      var drop = sorted.shift();
      try { global.localStorage.removeItem(KEY_PREFIX + drop); } catch (e) { /* ignore */ }
    }
    try { global.localStorage.setItem(INDEX_KEY, JSON.stringify(sorted)); } catch (e) { /* ignore */ }
  }

  function loadLocal(date) {
    var raw = null;
    try { raw = global.localStorage.getItem(KEY_PREFIX + date); } catch (e) { return null; }
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1) return null;
      return normalize(parsed, date);
    } catch (e) {
      global.console && global.console.warn && global.console.warn('[scoring-log] dropping malformed log for ' + date);
      return null;
    }
  }

  function saveLocal(date, payload) {
    try {
      var ok = global.localStorage.setItem(KEY_PREFIX + date, JSON.stringify(payload));
      if (ok !== false) {
        var index = readIndex();
        if (index.indexOf(date) === -1) index.push(date);
        writeIndex(index);
      }
    } catch (e) { /* quota or private mode — keep running from memory */ }
  }

  function persist(expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    state.dirty = false;
    var payload = {
      v: 1,
      date: state.date,
      savedAt: Date.now(),
      entries: state.entries.slice(0, MAX_ROWS),
      snapshots: state.snapshots,
    };
    saveLocal(state.date, payload);
  }

  /* Coalesced save: at most one localStorage write per second. */
  function schedulePersist(seq, date) {
    state.dirty = true;
    if (state.timers.save) return;
    state.timers.save = setTimeout(function () {
      state.timers.save = null;
      persist(seq, date);
    }, SAVE_COALESCE_MS);
  }

  function adoptLog(log) {
    if (!log) return;
    if (log.date && log.date !== state.date) return;
    state.entries = Array.isArray(log.entries) ? log.entries.slice(0, MAX_ROWS) : [];
    state.snapshots = (log.snapshots && typeof log.snapshots === 'object') ? log.snapshots : Object.create(null);
    state.loaded = true;
  }

  /* --------------------------------------------------------------- scan */

  function flattenGames(payload) {
    var out = [];
    ((payload && payload.dates) || []).forEach(function (d) {
      (d.games || []).forEach(function (g) { out.push(g); });
    });
    return out;
  }

  function teamsOf(game) {
    return {
      away: game.teams && game.teams.away && game.teams.away.team ? game.teams.away.team : null,
      home: game.teams && game.teams.home && game.teams.home.team ? game.teams.home.team : null,
    };
  }

  function matchupLabel(game) {
    var t = teamsOf(game);
    return (t.away ? UI.abbr({ id: t.away.id, name: t.away.name }) : '?') + ' @ ' +
      (t.home ? UI.abbr({ id: t.home.id, name: t.home.name }) : '?');
  }

  function finalGraceDelay(elapsed) {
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
      state.nextDue[pk] = now + finalGraceDelay(elapsed);
      return true;
    }
    return false;
  }

  /* Single lean playByPlay request per due game — this page needs no counter
   * payloads, so every poll is one small call. */
  function fetchGame(game) {
    return MLB.playByPlay(game.gamePk, { fields: PLAYBYPLAY_FIELDS, retries: 0 })
      .then(function (payload) { return { game: game, payload: payload }; })
      .catch(function (err) { return { game: game, payload: null, error: err }; });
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

  function upsert(entry) {
    if (!entry || !entry.id) return false;
    for (var i = 0; i < state.entries.length; i += 1) {
      if (state.entries[i].id === entry.id) {
        var merged = Object.assign({}, state.entries[i], entry);
        /* First observation wins for official timestamps and first-seen time. */
        if (!merged.eventTime) merged.eventTime = state.entries[i].eventTime || null;
        merged.firstSeen = state.entries[i].firstSeen || entry.firstSeen || Date.now();
        merged.lastSeen = Date.now();
        state.entries[i] = merged;
        return false;
      }
    }
    entry.firstSeen = entry.firstSeen || Date.now();
    entry.lastSeen = Date.now();
    state.entries.push(entry);
    if (state.entries.length > MAX_ROWS) {
      state.entries.sort(function (a, b) { return sortKey(b) - sortKey(a); });
      state.entries = state.entries.slice(0, MAX_ROWS);
    }
    return true;
  }

  function ingest(result, expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!result || !result.payload) return;
    var game = result.game;
    var plays = Reviews.playsOf(result.payload);
    var teams = teamsOf(game);
    var label = matchupLabel(game);
    var changed = false;

    /* ---- official-scorer pending rulings */
    var pending = Reviews.pendingRulings(plays, { gamePk: game.gamePk, teams: { away: teams.away, home: teams.home } });
    var pendingNow = Object.create(null);
    pending.forEach(function (row) {
      pendingNow[row.id] = true;
      var isNew = upsert({
        id: row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: label,
        eventTime: row.eventTime || null,
        eventTimeLabel: row.eventTimeLabel || '',
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
        pending: {
          inningLabel: row.inningLabel,
          eventType: row.eventType,
          description: row.description,
          batter: row.batter,
          pitcher: row.pitcher,
          score: row.score,
          count: row.count,
          atBatIndex: row.atBatIndex,
        },
      });
      if (isNew) changed = true;
      var stored = state.entries.find(function (e) { return e.id === row.id; });
      if (stored && !stored.stateBefore) {
        stored.stateBefore = snapOf({
          score: row.score, count: row.count, batter: row.batter, pitcher: row.pitcher,
          inningLabel: row.inningLabel, description: row.description,
        }, 'before', stored.eventTime);
        changed = true;
      }
    });

    /* Pending ruling resolved: capture the official after-state from the play. */
    state.entries.forEach(function (e) {
      if (!e || e.kind !== 'pending' || e.gamePk !== game.gamePk || e.resolved) return;
      if (pendingNow[e.id]) return;
      var target = e.pending && Number(e.pending.atBatIndex);
      if (!isFinite(target)) return;
      var play = null;
      for (var i = 0; i < plays.length; i += 1) {
        var about = plays[i] && plays[i].about;
        if (about && Number(about.atBatIndex) === target) { play = plays[i]; break; }
      }
      if (!play) return;
      var finalDesc = (play.result && play.result.description) || '';
      e.resolved = true;
      e.resolvedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      e.stateAfter = snapOf({
        score: Reviews.scoreOf(play, result.payload),
        count: Reviews.countOf(play),
        batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
        pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
        inningLabel: e.pending.inningLabel || '',
        description: finalDesc,
      }, 'after', e.eventTime);
      changed = true;
    });

    /* ---- official scoring changes (classification diff between polls) */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      var id = game.gamePk + ':' + change.atBatIndex + ':scoring-change';
      var isNew = upsert({
        id: id,
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: label,
        eventTime: change.eventTime || null,
        eventTimeLabel: change.eventTimeLabel || '',
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
        change: {
          atBatIndex: change.atBatIndex,
          inningLabel: change.inningLabel,
          batter: change.batter,
          from: change.from,
          to: change.to,
          scoreAfter: change.scoreAfter,
          attribution: change.attribution,
        },
      });
      if (isNew) changed = true;
      var stored = state.entries.find(function (x) { return x.id === id; });
      if (stored && !stored.stateBefore) {
        stored.stateBefore = snapOf({
          score: (typeof change.from.awayScore === 'number' && typeof change.from.homeScore === 'number')
            ? { away: change.from.awayScore, home: change.from.homeScore } : null,
          outs: change.from.outs,
          batter: change.from.batter || '',
          inningLabel: change.from.inningLabel || '',
          description: change.from.description || '',
        }, 'before', stored.eventTime);
        stored.stateAfter = snapOf({
          score: change.scoreAfter || null,
          outs: change.to.outs,
          batter: change.to.batter || '',
          inningLabel: change.to.inningLabel || '',
          description: change.to.description || '',
          scoreAfter: change.scoreAfter || null,
        }, 'after', stored.eventTime);
        changed = true;
      }
    });

    if (changed) schedulePersist(expectedSeq, expectedDate);
  }

  /* Same snapshot shape as the Replay Feed's before/after capture: official
   * fields only, stamped to the second (browser capture clock) plus MLB's own
   * event timestamp when published. */
  function snapOf(source, phase, officialTime) {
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
      at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      officialTime: officialTime || null,
      score: score,
      count: count && (typeof count.balls === 'number' || typeof count.strikes === 'number')
        ? { balls: count.balls, strikes: count.strikes } : null,
      outs: outs,
      batter: typeof batter === 'string' ? batter : ((batter && batter.name) || ''),
      pitcher: typeof pitcher === 'string' ? pitcher : ((pitcher && pitcher.name) || ''),
      inningLabel: source.inningLabel || '',
      wording: source.playDescription || source.description || '',
    };
  }

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var seq = state.dateSeq;
    var date = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    MLB.schedule(date, { ttl: 0, retries: 0, hydrate: 'review', fields: FEED_SCHEDULE_FIELDS })
      .then(function (payload) {
        if (seq !== state.dateSeq || date !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
        state.scanError = null;
        if (!due.length) { renderIfChanged(); updateChrome(); return null; }
        return runLimited(due, FETCH_CONCURRENCY, function (game) {
          if (seq !== state.dateSeq || date !== state.date) return Promise.resolve();
          return fetchGame(game).then(function (result) { ingest(result, seq, date); });
        }).then(function () {
          if (seq !== state.dateSeq || date !== state.date) return;
          renderIfChanged();
          updateChrome();
        });
      })
      .catch(function (err) {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanError = err;
        updateChrome();
      })
      .then(function () {
        if (seq !== state.dateSeq || date !== state.date) return;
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

  /* 125 ms official status sweep: when MLB flips a game into a review state,
   * fetch its play-by-play immediately instead of waiting for the next scan. */
  function sweep() {
    if (document.hidden) return;
    var seq = state.dateSeq;
    var date = state.date;
    if (!state.games.some(function (g) { return g.status && g.status.abstractGameState === 'Live'; })) return;
    MLB.slateStatus(date).then(function (payload) {
      if (seq !== state.dateSeq || date !== state.date) return;
      flattenGames(payload).forEach(function (g) {
        var review = Reviews.statusReview(g.status);
        var prev = state.statusByPk[g.gamePk];
        var nextKey = review ? review.code + '|' + review.reason : '';
        if (prev !== nextKey) {
          state.statusByPk[g.gamePk] = nextKey;
          if (review) {
            var hydrated = state.games.find(function (x) { return x.gamePk === g.gamePk; });
            var target = hydrated ? Object.assign({}, hydrated, { status: g.status }) : g;
            fetchGame(target).then(function (result) {
              if (seq !== state.dateSeq || date !== state.date) return;
              ingest(result, seq, date);
              renderIfChanged();
              updateChrome();
            });
          }
        }
      });
    }).catch(function () { /* the scan owns error reporting */ });
  }

  /* --------------------------------------------------------------- render */

  function sortKey(entry) {
    var value = entry && entry.eventTime;
    if (typeof value === 'string' && value) {
      var parsed = Date.parse(value);
      if (isFinite(parsed)) return parsed;
    }
    return Number(entry && entry.firstSeen) || 0;
  }

  function visibleEntries() {
    return state.entries.slice().sort(function (a, b) {
      var delta = sortKey(b) - sortKey(a);
      if (delta) return delta;
      return String(b.id || '').localeCompare(String(a.id || ''));
    });
  }

  function timeHtml(entry) {
    var value = entry.eventTime;
    var parsed = typeof value === 'string' && value ? Date.parse(value) : NaN;
    if (!isFinite(parsed)) {
      var observed = entry.firstSeen ? new Date(entry.firstSeen) : null;
      return '<time class="event-time unavailable" title="The official payload publishes no timestamp for this record; the observation time is shown instead">' +
        (observed ? 'Observed · ' + UI.esc(observed.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })) : '—') + '</time>';
    }
    var iso = new Date(parsed).toISOString();
    var local = new Date(parsed).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    var label = entry.eventTimeLabel || 'Event';
    return '<time class="event-time" datetime="' + UI.esc(iso) + '" title="Official MLB timestamp: ' + UI.esc(iso) + '">' +
      UI.esc(label) + ' · ' + UI.esc(local) + '</time>';
  }

  function scoreText(score) {
    if (!score || typeof score.away !== 'number') return '—';
    return score.away + '–' + score.home;
  }

  function rowHtml(entry) {
    var type = entry.kind === 'pending'
      ? '📝 ' + (entry.pending && entry.pending.eventType === 'os_ruling_pending_primary'
        ? 'Scorer ruling pending (primary)' : 'Scorer ruling pending (prior)')
      : '✏️ Official scoring change';
    var detail = '';
    var score = '—';
    if (entry.kind === 'pending' && entry.pending) {
      detail = UI.esc(entry.pending.description || '');
      if (entry.resolved && entry.stateAfter && entry.stateAfter.wording) {
        detail += '<div class="feed-sub">Resolved · ' + UI.esc(entry.stateAfter.wording) + '</div>';
      }
      score = scoreText(entry.pending.score);
    } else if (entry.change) {
      detail = 'Initial: ' + UI.esc(entry.change.from && entry.change.from.description || '—') +
        '<div class="feed-sub">Final: ' + UI.esc(entry.change.to && entry.change.to.description || '—') + '</div>';
      score = scoreText(entry.change.scoreAfter);
    }
    var players = '';
    if (entry.kind === 'pending' && entry.pending) {
      players = UI.esc(entry.pending.batter || '—') +
        (entry.pending.pitcher ? '<div class="feed-sub">' + UI.esc(entry.pending.pitcher) + '</div>' : '');
    } else if (entry.change) {
      players = UI.esc(entry.change.batter || '—');
    }
    return '<tr' + (entry.kind === 'scoring_change' ? ' class="is-scoring-change"' : '') + '>' +
      '<td>' + timeHtml(entry) + '</td>' +
      '<td class="wrap"><a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) +
        '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a></td>' +
      '<td>' + UI.esc((entry.pending && entry.pending.inningLabel) || (entry.change && entry.change.inningLabel) || '') + '</td>' +
      '<td class="wrap">' + type + '</td>' +
      '<td class="wrap">' + players + '</td>' +
      '<td class="wrap">' + detail + '</td>' +
      '<td>' + UI.esc(score) + '</td>' +
      '<td class="wrap"><a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) +
        '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a></td>' +
      '</tr>';
  }

  function statsFor() {
    var pending = 0;
    var pendingOpen = 0;
    var changes = 0;
    state.entries.forEach(function (e) {
      if (e.kind === 'pending') { pending += 1; if (!e.resolved) pendingOpen += 1; }
      else if (e.kind === 'scoring_change') changes += 1;
    });
    return { pending: pending, pendingOpen: pendingOpen, changes: changes };
  }

  function renderStats() {
    var el = $('scoring-stats');
    if (!el) return;
    var s = statsFor();
    var tiles = [
      { n: s.pendingOpen, label: 'Pending now', cls: '' },
      { n: s.pending, label: 'Pending rulings', cls: '' },
      { n: s.changes, label: 'Scoring changes', cls: '' },
      { n: state.games.length, label: 'Games on slate', cls: '' },
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<div class="stat-tile ' + t.cls + '"><div class="stat-num">' + t.n + '</div>' +
        '<div class="stat-label">' + UI.esc(t.label) + '</div></div>';
    }).join('');
  }

  function signature() {
    return state.entries.map(function (e) {
      return [e.id, e.eventTime || '', e.resolved ? 'r' : '', e.stateAfter ? e.stateAfter.at : '',
        e.pending && e.pending.description || '',
        e.change && e.change.to && e.change.to.description || ''].join(':');
    }).join('|');
  }

  function renderIfChanged() {
    var sig = signature();
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
  }

  function render() {
    renderStats();
    var body = $('scoring-rows');
    var empty = $('scoring-empty');
    if (!body) return;
    var rows = visibleEntries();
    if (!rows.length) {
      body.innerHTML = '';
      if (empty) {
        empty.hidden = false;
        empty.textContent = 'No official-scorer pending rulings or official scoring changes tracked for ' +
          MLB.formatDateLabel(state.date) + ' yet. New rows appear here live as official scoring ' +
          'decisions are published for any game on the slate.';
      }
      return;
    }
    if (empty) empty.hidden = true;
    body.innerHTML = rows.map(rowHtml).join('');
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    var dot = $('live-dot');
    if (dot) dot.style.opacity = state.scanError ? '0.3' : '1';
    var s = statsFor();
    if (state.scanError) {
      statusLine('Scan problem: ' + (state.scanError.message || 'network error') + ' — retrying.', true);
    } else {
      var live = state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; }).length;
      statusLine(state.games.length + ' game(s) on ' + MLB.formatDateLabel(state.date) +
        ' · ' + live + ' live · ' + s.pending + ' pending ruling(s) · ' + s.changes +
        ' scoring change(s) · scanned ' + new Date(state.lastScanAt || Date.now()).toLocaleTimeString() +
        ' · local log only (per-browser)');
    }
  }

  /* ----------------------------------------------------------------- nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    var seq = state.dateSeq;
    clearTimeout(state.timers.scan);
    if (state.timers.save) { clearTimeout(state.timers.save); state.timers.save = null; persist(); }
    state.scanning = false;
    state.date = clean;
    state.games = [];
    state.entries = [];
    state.snapshots = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.loaded = false;
    state.lastRenderSignature = '';
    syncNav();
    render();
    var local = loadLocal(clean);
    if (local) adoptLog(local);
    render();
    scan();
  }

  function init() {
    state.date = urlDate() || parseDate();
    syncNav();

    var refreshBtn = $('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) scan();
    });

    Reviews.loadRegistry();

    var seq = state.dateSeq;
    var date = state.date;
    var local = loadLocal(date);
    if (local) adoptLog(local);
    render();
    updateChrome();
    scan();

    state.timers.sweep = setInterval(sweep, STATUS_SWEEP_MS);
    state.timers.countdown = setInterval(updateChrome, 200);
    /* Flush a pending save on unload so a refresh never loses the last row. */
    global.addEventListener('pagehide', function () {
      if (state.dirty && state.timers.save) {
        clearTimeout(state.timers.save);
        state.timers.save = null;
        persist();
      }
    });
  }

  global.ScoringLog = {
    init: init,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      var input = $('date-picker');
      var value = input && input.value;
      setDate(MLB.isValidISODate(value) ? value : state.date);
    },
    setDate: setDate,
    scan: scan,
    state: state,
    SCAN_MS: SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
    KEY_PREFIX: KEY_PREFIX,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
