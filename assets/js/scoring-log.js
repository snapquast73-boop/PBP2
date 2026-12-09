/* ============================================================================
 * scoring-log.js — the Official Scoring Pending / Scoring Changes log
 * (scoring.html)
 *
 * This is a SEPARATE system from the Replay Feed alert system, on purpose:
 *
 *   - it has its own scan loop, its own storage keys and its own page, so a
 *     slow or failing scoring-log request can never delay an alert, and an
 *     alert burst can never make the log skip a poll;
 *   - it records only what MLB itself publishes about official scoring:
 *       1. pending rulings — the API's own event types
 *          `os_ruling_pending_primary` / `os_ruling_pending_prior`
 *          (GET /api/v1/eventTypes, "Official Scorer Ruling Pending"),
 *          plus the resolution when MLB finally publishes a ruling;
 *       2. scoring changes — a completed play whose official classification
 *          (eventType / out / outs) changes between two observations of the
 *          same game, i.e. the official scorer re-deciding the play.
 *   - it is persistent: every record is written to localStorage
 *     (`mlbp.scoringlog.<date>`, newest 14 dates kept) and, when the optional
 *     Node server is running, to `POST /api/scoring-log` as well.  A refresh,
 *     or a different browser on the same machine, keeps the whole record.
 *
 * Nothing here is inferred. A value MLB does not publish stays blank and the
 * row is marked unverified; the row always carries a link to the exact
 * official request it was read from.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var Reviews = global.Reviews;

  var KEY_PREFIX = 'mlbp.scoringlog.';
  var INDEX_KEY = 'mlbp.scoringlog.index';
  var AUDIT_KEY_PREFIX = 'mlbp.scoringlog.audit.';
  var KEEP_DATES = 14;
  var MAX_ENTRIES = 800;
  var TICK_MS = 2000;          /* deliberately slower than the alert feed */
  var WRITE_COALESCE_MS = 1200;

  /* Exactly the play fields this log reads, verified 2026-12-09 on
   * /api/v1/game/824960/playByPlay?fields=allPlays,about,atBatIndex,
   *   startTime,endTime,isComplete,inning,halfInning,result,eventType,
   *   description,awayScore,homeScore,isOut,count,outs,matchup,batter,pitcher
   * (that request returned about.startTime/endTime with milliseconds, plus
   * result.eventType/description/awayScore/homeScore). */
  var FIELDS = 'allPlays,about,atBatIndex,startTime,endTime,isComplete,inning,halfInning,isTopInning,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,' +
    'matchup,batter,id,fullName,pitcher';

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    games: [],
    entries: [],
    snapshots: Object.create(null),
    audit: [],
    scanning: false,
    lastScanAt: 0,
    nextScanAt: 0,
    error: null,
    timers: { tick: null, countdown: null },
    server: { checked: false, available: false },
    lastSignature: '',
  };

  function $(id) { return document.getElementById(id); }

  function esc(text) {
    return String(text === null || text === undefined ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ------------------------------------------------------------- storage */

  function storageGet(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { global.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  function readIndex() {
    try {
      var raw = storageGet(INDEX_KEY);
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
    storageSet(INDEX_KEY, JSON.stringify(sorted));
  }

  function emptyPayload(date) {
    return { v: 1, date: date, savedAt: Date.now(), entries: [], snapshots: {}, audit: [] };
  }

  function save() {
    var payload = {
      v: 1,
      date: state.date,
      savedAt: Date.now(),
      entries: state.entries.slice(0, MAX_ENTRIES),
      snapshots: state.snapshots,
      audit: state.audit.slice(-400),
    };
    if (storageSet(KEY_PREFIX + state.date, JSON.stringify(payload))) {
      var index = readIndex();
      if (index.indexOf(state.date) === -1) { index.push(state.date); writeIndex(index); }
    }
    storageSet(AUDIT_KEY_PREFIX + state.date, JSON.stringify(payload.audit));
    postToServer(payload);
  }

  function loadLocal(date) {
    var raw = storageGet(KEY_PREFIX + date);
    if (!raw) return emptyPayload(date);
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1) return emptyPayload(date);
      return {
        v: 1,
        date: date,
        savedAt: Number(parsed.savedAt) || Date.now(),
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
        snapshots: (parsed.snapshots && typeof parsed.snapshots === 'object') ? parsed.snapshots : {},
        audit: Array.isArray(parsed.audit) ? parsed.audit : [],
      };
    } catch (e) {
      global.console && global.console.warn && global.console.warn('[scoring-log] dropping malformed log for ' + date);
      return emptyPayload(date);
    }
  }

  /* ------------------------------------------------------ optional server */

  function isStaticHost() {
    var host = (global.location && global.location.hostname) || '';
    return /\.github\.io$/i.test(host);
  }

  function postToServer(payload) {
    if (isStaticHost() || typeof fetch !== 'function') return;
    if (state.server.checked && !state.server.available) return;
    fetch('/api/scoring-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(function (res) {
      state.server.checked = true;
      state.server.available = !!res.ok;
    }).catch(function () {
      state.server.checked = true;
      state.server.available = false;
    });
  }

  function load() {
    var local = loadLocal(state.date);
    if (isStaticHost() || typeof fetch !== 'function') return Promise.resolve(local);
    return fetch('/api/scoring-log?date=' + encodeURIComponent(state.date), {
      credentials: 'same-origin', cache: 'no-store',
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (remote) {
      state.server.checked = true;
      state.server.available = true;
      if (!remote || !Array.isArray(remote.entries)) return local;
      /* Union by id: a record observed by either side is kept, newest wins. */
      var map = Object.create(null);
      local.entries.concat(remote.entries).forEach(function (e) {
        if (!e || !e.id) return;
        var prev = map[e.id];
        if (!prev) { map[e.id] = e; return; }
        var pick = (Number(e.lastObservedAt || 0) >= Number(prev.lastObservedAt || 0)) ? e : prev;
        map[e.id] = Object.assign({}, prev, pick, {
          firstObservedAt: prev.firstObservedAt && e.firstObservedAt
            ? (String(prev.firstObservedAt) < String(e.firstObservedAt) ? prev.firstObservedAt : e.firstObservedAt)
            : (prev.firstObservedAt || e.firstObservedAt),
        });
      });
      var merged = Object.keys(map).map(function (k) { return map[k]; });
      return {
        v: 1,
        date: state.date,
        savedAt: Date.now(),
        entries: merged,
        snapshots: Object.assign({}, local.snapshots, remote.snapshots || {}),
        audit: (local.audit || []).concat(remote.audit || []).slice(-400),
      };
    }).catch(function () {
      state.server.checked = true;
      state.server.available = false;
      return local;
    });
  }

  /* ------------------------------------------------------- audit records */

  /* Called by reviews-feed.js (noteAudit) so the observation trail lives in
   * the same persistent, refresh-surviving record — without the alert feed
   * ever rendering it. */
  function noteAudit(record) {
    if (!record || !record.text) return;
    var at = record.at || new Date().toISOString();
    var exists = state.audit.some(function (a) { return a && a.text === record.text && a.gamePk === record.gamePk; });
    if (exists) return;
    state.audit.push({ at: at, gamePk: record.gamePk || null, text: String(record.text) });
    state.audit = state.audit.slice(-400);
    save();
  }

  /* ------------------------------------------------------------- capture */

  function gameKey(game) {
    return String(game.gamePk);
  }

  function sourceUrl(gamePk, atBatIndex) {
    return 'https://statsapi.mlb.com/api/v1/game/' + gamePk + '/playByPlay?fields=' +
      'allPlays,about,atBatIndex,startTime,endTime,result,eventType,description';
  }

  function findEntry(id) {
    for (var i = 0; i < state.entries.length; i += 1) {
      if (state.entries[i].id === id) return state.entries[i];
    }
    return null;
  }

  function upsert(entry) {
    var existing = findEntry(entry.id);
    if (!existing) {
      state.entries.push(entry);
      state.entries.sort(function (a, b) {
        return String(b.eventTime || '').localeCompare(String(a.eventTime || ''));
      });
      state.entries = state.entries.slice(0, MAX_ENTRIES);
      return true;
    }
    var merged = Object.assign({}, existing, entry);
    merged.firstObservedAt = existing.firstObservedAt || entry.firstObservedAt;
    merged.lastObservedAt = entry.lastObservedAt || existing.lastObservedAt;
    var idx = state.entries.indexOf(existing);
    state.entries[idx] = merged;
    return false;
  }

  /* One game's play-by-play → pending records, resolutions and changes. */
  function ingest(game, payload, observedAt) {
    var key = gameKey(game);
    var plays = Reviews.playsOf(payload);
    var matchup = '';
    if (game.teams && game.teams.away && game.teams.home) {
      matchup = (game.teams.away.team && game.teams.away.team.name ? game.teams.away.team.name : '') +
        ' @ ' + (game.teams.home.team && game.teams.home.team.name ? game.teams.home.team.name : '');
    }

    /* ---- 1. official scoring pending rulings (API event types) ---- */
    Reviews.pendingRulings(plays, { gamePk: game.gamePk, teams: game.teams, feed: payload })
      .forEach(function (row) {
        upsert({
          id: 'pending:' + game.gamePk + ':' + row.atBatIndex,
          kind: 'pending',
          gamePk: game.gamePk,
          matchup: matchup,
          atBatIndex: row.atBatIndex,
          inningLabel: row.inningLabel || '',
          batter: row.batter || '',
          pitcher: row.pitcher || '',
          eventTime: row.eventTime || null,
          officialEventType: row.eventType,
          officialWording: row.description || '',
          score: row.score || null,
          status: 'pending',
          firstObservedAt: observedAt,
          lastObservedAt: observedAt,
          sourceUrl: sourceUrl(game.gamePk, row.atBatIndex),
        });
      });

    /* ---- 2. resolution of a pending ruling we already logged ---- */
    state.entries.forEach(function (entry) {
      if (entry.gamePk !== game.gamePk || entry.kind !== 'pending' || entry.status !== 'pending') return;
      var play = plays.find(function (p) {
        return p && p.about && Number(p.about.atBatIndex) === Number(entry.atBatIndex);
      });
      if (!play) return;
      var type = (play.result && play.result.eventType) || '';
      if (!type || Reviews.isPendingRuling(play)) return;
      var updated = Object.assign({}, entry, {
        status: 'resolved',
        resolvedAt: observedAt,
        resolvedEventType: type,
        resolvedWording: (play.result && play.result.description) || '',
        lastObservedAt: observedAt,
      });
      var idx = state.entries.indexOf(entry);
      state.entries[idx] = updated;
    });

    /* ---- 3. official scoring changes (reclassification) ---- */
    var snap = Reviews.snapshotPlays(plays);
    var prev = state.snapshots[key];
    if (prev) {
      Object.keys(snap).forEach(function (atBatIndex) {
        var before = prev[atBatIndex];
        var after = snap[atBatIndex];
        if (!before) return;
        var reclassified = before.eventType !== after.eventType ||
          before.isOut !== after.isOut ||
          (before.outs !== null && after.outs !== null && before.outs !== after.outs);
        if (!reclassified) return;
        upsert({
          id: 'change:' + game.gamePk + ':' + atBatIndex + ':' + before.eventType + '>' + after.eventType,
          kind: 'change',
          gamePk: game.gamePk,
          matchup: matchup,
          atBatIndex: Number(atBatIndex),
          inningLabel: after.inningLabel || '',
          batter: after.batter || '',
          eventTime: after.eventTime || null,
          initialEventType: before.eventType,
          initialWording: before.description || '',
          finalEventType: after.eventType,
          finalWording: after.description || '',
          scoreAfter: { away: after.awayScore, home: after.homeScore },
          status: 'logged',
          firstObservedAt: observedAt,
          lastObservedAt: observedAt,
          sourceUrl: sourceUrl(game.gamePk, atBatIndex),
        });
      });
    }
    state.snapshots[key] = snap;
  }

  /* ----------------------------------------------------------- scan cycle */

  /* Only games MLB has actually started publish scoring rulings. */
  function shouldScan(game) {
    var abstract = (game.status && game.status.abstractGameState) || '';
    return abstract === 'Live' || abstract === 'Final';
  }

  function tick() {
    if (document.hidden || state.scanning) return;
    var seq = state.dateSeq;
    var date = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + TICK_MS;
    MLB.schedule(date, { ttl: 0, retries: 0 })
      .then(function (payload) {
        if (seq !== state.dateSeq || date !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var games = state.games.filter(shouldScan);
        state.error = null;
        return runLimited(games, 6, function (game) {
          if (seq !== state.dateSeq || date !== state.date) return Promise.resolve();
          return MLB.playByPlay(game.gamePk, { fields: FIELDS, retries: 0 })
            .then(function (pbp) {
              if (seq !== state.dateSeq || date !== state.date) return;
              ingest(game, pbp, new Date().toISOString());
            })
            .catch(function () { /* one game failing must not stop the log */ });
        });
      })
      .catch(function (err) {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.error = err;
      })
      .then(function () {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanning = false;
        state.lastScanAt = Date.now();
        save();
        renderIfChanged();
        updateChrome();
      });
  }

  function flattenGames(payload) {
    var out = [];
    ((payload && payload.dates) || []).forEach(function (d) {
      (d.games || []).forEach(function (g) { out.push(g); });
    });
    return out;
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
          worker(item).then(function () { active -= 1; next(); });
        }
      }
      next();
    });
  }

  function scheduleTick(delay) {
    clearTimeout(state.timers.tick);
    state.nextScanAt = Date.now() + delay;
    state.timers.tick = setTimeout(tick, delay);
  }

  /* -------------------------------------------------------------- render */

  function dash(value) {
    if (value === null || value === undefined || value === '') {
      return '<span class="unverified" title="Not published by MLB — left blank on purpose, never filled in">— unverified</span>';
    }
    return esc(value);
  }

  function timeCell(iso) {
    if (!iso) return dash(null);
    return '<span title="Official event clock from the MLB payload">' + esc(MLB.formatEventStamp(iso)) + '</span>';
  }

  function observedCell(iso) {
    if (!iso) return dash(null);
    var d = new Date(iso);
    if (isNaN(d.getTime())) return dash(null);
    return '<span class="muted" title="When this page recorded the record">' + esc(d.toLocaleTimeString()) + '</span>';
  }

  function sourceCell(url) {
    if (!url) return dash(null);
    return '<a href="' + esc(url) + '" target="_blank" rel="noopener">official source ↗</a>';
  }

  function pendingRows() {
    return state.entries.filter(function (e) { return e.kind === 'pending'; })
      .sort(function (a, b) { return String(b.eventTime || '').localeCompare(String(a.eventTime || '')); });
  }

  function changeRows() {
    return state.entries.filter(function (e) { return e.kind === 'change'; })
      .sort(function (a, b) { return String(b.eventTime || '').localeCompare(String(a.eventTime || '')); });
  }

  function renderTables() {
    var pendingWrap = $('pending-table');
    var changeWrap = $('change-table');
    var auditWrap = $('audit-table');

    if (pendingWrap) {
      var p = pendingRows();
      pendingWrap.innerHTML = p.length
        ? '<table class="data-table"><thead><tr>' +
            '<th>Official event time</th><th>Game</th><th>Inning</th><th>Batter</th>' +
            '<th>Official wording</th><th>Status</th><th>Ruling</th><th>Observed</th><th>Source</th>' +
          '</tr></thead><tbody>' +
          p.map(function (e) {
            return '<tr>' +
              '<td>' + timeCell(e.eventTime) + '</td>' +
              '<td><a href="game.html?gamePk=' + esc(e.gamePk) + '&date=' + esc(state.date) + '">' + dash(e.matchup) + '</a></td>' +
              '<td>' + dash(e.inningLabel) + '</td>' +
              '<td>' + dash(e.batter) + '</td>' +
              '<td class="wrap">' + dash(e.officialWording) + '</td>' +
              '<td>' + (e.status === 'resolved'
                ? '<span class="pill pill-ok">Ruled</span>'
                : '<span class="pill pill-open">Pending</span>') + '</td>' +
              '<td class="wrap">' + (e.status === 'resolved'
                ? dash(e.resolvedWording) + (e.resolvedEventType ? ' <code>' + esc(e.resolvedEventType) + '</code>' : '')
                : '<span class="muted">MLB has not published a ruling yet</span>') + '</td>' +
              '<td>' + observedCell(e.firstObservedAt) + '</td>' +
              '<td>' + sourceCell(e.sourceUrl) + '</td>' +
            '</tr>';
          }).join('') + '</tbody></table>'
        : '<div class="empty-note">No official-scorer pending rulings recorded for this date yet. ' +
          'This log fills in as MLB publishes <code>os_ruling_pending_primary</code> / <code>os_ruling_pending_prior</code> plays ' +
          '(<a href="https://statsapi.mlb.com/api/v1/eventTypes" target="_blank" rel="noopener">eventTypes registry</a>).</div>';
    }

    if (changeWrap) {
      var c = changeRows();
      changeWrap.innerHTML = c.length
        ? '<table class="data-table"><thead><tr>' +
            '<th>Official event time</th><th>Game</th><th>Inning</th><th>Batter</th>' +
            '<th>Initial call</th><th>Final ruling</th><th>Score after</th><th>Observed</th><th>Source</th>' +
          '</tr></thead><tbody>' +
          c.map(function (e) {
            return '<tr>' +
              '<td>' + timeCell(e.eventTime) + '</td>' +
              '<td><a href="game.html?gamePk=' + esc(e.gamePk) + '&date=' + esc(state.date) + '">' + dash(e.matchup) + '</a></td>' +
              '<td>' + dash(e.inningLabel) + '</td>' +
              '<td>' + dash(e.batter) + '</td>' +
              '<td class="wrap">' + dash(e.initialWording) + ' <code>' + esc(e.initialEventType || '') + '</code></td>' +
              '<td class="wrap">' + dash(e.finalWording) + ' <code>' + esc(e.finalEventType || '') + '</code></td>' +
              '<td>' + (e.scoreAfter && e.scoreAfter.away !== null && e.scoreAfter.home !== null
                ? esc(e.scoreAfter.away + '–' + e.scoreAfter.home) : dash(null)) + '</td>' +
              '<td>' + observedCell(e.firstObservedAt) + '</td>' +
              '<td>' + sourceCell(e.sourceUrl) + '</td>' +
            '</tr>';
          }).join('') + '</tbody></table>'
        : '<div class="empty-note">No official scoring changes recorded for this date yet. A row appears the moment a completed ' +
          'play\'s official classification (hit / error / out / RBI) changes between two observations.</div>';
    }

    if (auditWrap) {
      var a = state.audit.slice().reverse();
      auditWrap.innerHTML = a.length
        ? '<table class="data-table"><thead><tr><th>Recorded</th><th>Game</th><th>Observation</th></tr></thead><tbody>' +
          a.map(function (row) {
            return '<tr>' +
              '<td>' + observedCell(row.at) + '</td>' +
              '<td>' + (row.gamePk ? '<a href="game.html?gamePk=' + esc(row.gamePk) + '&date=' + esc(state.date) + '">' + esc(row.gamePk) + '</a>' : dash(null)) + '</td>' +
              '<td class="wrap">' + dash(row.text) + '</td>' +
            '</tr>';
          }).join('') + '</tbody></table>'
        : '<div class="empty-note">No observation notes recorded for this date.</div>';
    }
  }

  function renderStats() {
    var el = $('log-stats');
    if (!el) return;
    var p = pendingRows();
    var c = changeRows();
    var tiles = [
      { n: p.filter(function (e) { return e.status === 'pending'; }).length, label: 'Pending now' },
      { n: p.filter(function (e) { return e.status === 'resolved'; }).length, label: 'Rulings recorded' },
      { n: c.length, label: 'Scoring changes' },
      { n: state.audit.length, label: 'Observation notes' },
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<div class="stat-tile"><div class="stat-num">' + t.n + '</div>' +
        '<div class="stat-label">' + esc(t.label) + '</div></div>';
    }).join('');
  }

  function renderIfChanged() {
    var sig = state.date + '|' + state.entries.length + '|' +
      state.entries.map(function (e) { return e.id + ':' + e.status; }).join(',') + '|' + state.audit.length;
    if (sig === state.lastSignature) return;
    state.lastSignature = sig;
    renderTables();
    renderStats();
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    var status = $('status-line');
    if (!status) return;
    var live = state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; }).length;
    if (state.error) {
      status.textContent = 'Log scan problem: ' + (state.error.message || 'network error') + ' — retrying.';
      status.classList.add('is-error');
      return;
    }
    status.classList.remove('is-error');
    status.textContent = state.games.length + ' game(s) on ' + MLB.formatDateLabel(state.date) +
      ' · ' + live + ' live · ' + state.entries.length + ' record(s) kept · scanned ' +
      new Date(state.lastScanAt || Date.now()).toLocaleTimeString() +
      (state.server.available ? ' · server log connected' : ' · local storage (survives refresh)');
  }

  /* ------------------------------------------------------------------ nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    var seq = state.dateSeq;
    clearTimeout(state.timers.tick);
    state.date = clean;
    state.entries = [];
    state.snapshots = Object.create(null);
    state.audit = [];
    state.games = [];
    state.lastSignature = '';
    syncNav();
    save();
    load().then(function (payload) {
      if (seq !== state.dateSeq) return;
      state.entries = payload.entries || [];
      state.snapshots = payload.snapshots || Object.create(null);
      state.audit = payload.audit || [];
      renderTables();
      renderStats();
      tick();
    });
  }

  function syncNav() {
    var picker = $('date-picker');
    if (picker && picker.value !== state.date) picker.value = state.date;
    var label = $('date-label');
    if (label) label.textContent = MLB.formatDateLabel(state.date);
  }

  function urlDate() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      return MLB.isValidISODate(d) ? d : null;
    } catch (e) { return null; }
  }

  function exportJson() {
    var payload = { v: 1, date: state.date, entries: state.entries, audit: state.audit, snapshots: state.snapshots };
    var blob;
    try {
      blob = new global.Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var url = global.URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'scoring-log-' + state.date + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      global.setTimeout(function () { global.URL.revokeObjectURL(url); }, 1000);
    } catch (e) { /* download is a convenience */ }
  }

  function init() {
    state.date = urlDate() || MLB.todayISO();
    state.lastScanAt = 0;
    if (typeof Reviews.loadRegistry === 'function') Reviews.loadRegistry();
    syncNav();

    var picker = $('date-picker');
    if (picker) picker.value = state.date;
    var refresh = $('refresh-btn');
    if (refresh) refresh.addEventListener('click', function () { tick(); });
    var exportBtn = $('export-btn');
    if (exportBtn) exportBtn.addEventListener('click', exportJson);

    load().then(function (payload) {
      state.entries = payload.entries || [];
      state.snapshots = payload.snapshots || Object.create(null);
      state.audit = payload.audit || [];
      renderTables();
      renderStats();
      tick();
    });

    state.timers.countdown = setInterval(updateChrome, 250);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) tick();
    });
    global.addEventListener('beforeunload', save);
  }

  global.ScoringLog = {
    init: init,
    tick: tick,
    noteAudit: noteAudit,
    setDate: setDate,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      var picker = $('date-picker');
      setDate(picker && picker.value ? picker.value : state.date);
    },
    exportJson: exportJson,
    state: state,
    TICK_MS: TICK_MS,
    FIELDS: FIELDS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
