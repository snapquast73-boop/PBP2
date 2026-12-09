/* ============================================================================
 * scoring-log.js — the separate, persistent Official Scoring log.
 *
 * Deliberately isolated from the alert system (FeedLog / reviews-feed.js):
 *
 *   - its own localStorage namespace (`mlbp.scoringlog.<date>`), so writing,
 *     clearing or corrupting this log can never pause, reorder or lose an alert
 *     feed entry, and vice versa;
 *   - its own optional server endpoints (`/api/scoring-log` and
 *     `/api/scoring-log/stream` in server.mjs). On static GitHub Pages those
 *     endpoints do not exist; every request fails open and the page keeps
 *     working from localStorage alone — the same documented degradation the
 *     alert feed uses;
 *   - its own envelope ({ v, date, savedAt, rows, clearedIds });
 *   - rows are sorted by the OFFICIAL event instant (never the moment the page
 *     happened to notice), newest first, then by game and at-bat;
 *   - rows are merged, never overwritten, so a pending ruling keeps its
 *     original pending wording and gains the resolution as `history`, and a
 *     scoring change keeps the first observed call as `before`.
 *
 * Two row kinds, both read from the official MLB StatsAPI payload:
 *   category: 'os_pending'      an at-bat MLB itself flags as awaiting an
 *                               Official Scorer ruling
 *                               (eventType os_ruling_pending_primary /
 *                               os_ruling_pending_prior — GET /api/v1/eventTypes).
 *   category: 'scoring_change'  a completed at-bat whose official
 *                               classification changed between two observations
 *                               (result.eventType / result.isOut / count.outs).
 * ==========================================================================*/
(function (global) {
  'use strict';

  var PREFIX = 'mlbp.scoringlog.';
  var INDEX_KEY = 'mlbp.scoringlog.index';
  var KEEP_DATES = 14;
  var MAX_ROWS = 800;
  var COALESCE_MS = 1200;

  var apiState = { checked: false, available: false, lastError: null };
  var timers = Object.create(null);
  var pending = Object.create(null);
  var listeners = [];
  var stream = null;
  var streamDate = null;

  /* ------------------------------------------------------------- utilities */

  function isoOrNull(value) {
    if (!value) return null;
    var ms = Date.parse(value);
    return isFinite(ms) ? new Date(ms).toISOString() : null;
  }

  function rowInstant(row) {
    var ms = Date.parse(row && row.eventTimeIso);
    return isFinite(ms) ? ms : null;
  }

  /* Newest official event first. Rows without an official instant sort last
   * (never inventing a time to make them sortable). */
  function compareNewestFirst(a, b) {
    var ta = rowInstant(a);
    var tb = rowInstant(b);
    if (ta !== null && tb !== null && tb !== ta) return tb - ta;
    if (ta !== null && tb === null) return -1;
    if (ta === null && tb !== null) return 1;
    var g = Number((b && b.gamePk) || 0) - Number((a && a.gamePk) || 0);
    if (g !== 0) return g;
    var ab = Number((b && b.atBatIndex) || 0) - Number((a && a.atBatIndex) || 0);
    if (ab !== 0) return ab;
    return String((b && b.id) || '').localeCompare(String((a && a.id) || ''));
  }

  function isLoggable(row) {
    return !!(row && (row.category === 'os_pending' || row.category === 'scoring_change') && row.id);
  }

  function emptyLog(date) {
    return { v: 1, date: date, savedAt: Date.now(), rows: [], clearedIds: [] };
  }

  function normalize(payload, date) {
    if (!payload || typeof payload !== 'object') return emptyLog(date);
    var rows = Array.isArray(payload.rows) ? payload.rows.filter(isLoggable) : [];
    var seen = Object.create(null);
    var deduped = [];
    rows.forEach(function (row) {
      if (seen[row.id]) return;
      seen[row.id] = true;
      deduped.push(row);
    });
    deduped.sort(compareNewestFirst);
    var cleared = Array.isArray(payload.clearedIds)
      ? payload.clearedIds.filter(function (id) { return typeof id === 'string' && id; })
      : [];
    return {
      v: 1,
      date: date,
      savedAt: Number(payload.savedAt) || Date.now(),
      rows: deduped.slice(0, MAX_ROWS),
      clearedIds: cleared.slice(-MAX_ROWS)
    };
  }

  /* Merge one row into another. Nothing observed first is ever lost:
   *   - `before` / `pendingWording` come from the earliest observation;
   *   - the resolution (category scoring_change, beforeState/afterState,
   *     official wording) comes from the latest;
   *   - every distinct wording step is kept in `history`.
   */
  function mergeRow(prev, next) {
    var merged = Object.assign({}, prev, next);
    if (prev.category === 'os_pending' && next.category === 'scoring_change') {
      merged.category = 'scoring_change';
      merged.wasPendingRuling = true;
    } else if (prev.category === 'scoring_change') {
      merged.category = 'scoring_change';
      if (next.wasPendingRuling) merged.wasPendingRuling = true;
    }
    if (prev.pendingWording && !merged.pendingWording) merged.pendingWording = prev.pendingWording;
    if (prev.before && !merged.before) merged.before = prev.before;
    if (prev.beforeState && !merged.beforeState) merged.beforeState = prev.beforeState;
    if (prev.initialCall && !merged.initialCall) merged.initialCall = prev.initialCall;
    if (!merged.afterState && next.afterState) merged.afterState = next.afterState;

    /* The official instant of the event is anchored to the earliest
     * observation so a row never drifts forward as it is re-read. */
    var pi = rowInstant(prev);
    var ni = rowInstant(next);
    if (pi !== null && (ni === null || pi <= ni)) {
      merged.eventTimeIso = prev.eventTimeIso;
    } else if (ni !== null) {
      merged.eventTimeIso = next.eventTimeIso;
    }

    var history = [];
    var seen = Object.create(null);
    function pushStep(step) {
      if (!step) return;
      var sig = [step.label || '', step.description || '', step.at || ''].join('|');
      if (!sig.replace(/\|/g, '') || seen[sig]) return;
      seen[sig] = true;
      history.push(step);
    }
    (Array.isArray(prev.history) ? prev.history : []).forEach(pushStep);
    (Array.isArray(next.history) ? next.history : []).forEach(pushStep);
    if (prev.initialCall) pushStep({ label: 'Initial call', description: prev.initialCall, at: prev.observedAt });
    if (next.currentCall) pushStep({ label: 'Official wording', description: next.currentCall, at: next.observedAt });
    if (history.length > 1) merged.history = history.slice(-12);
    return merged;
  }

  function mergeRows(a, b) {
    var byId = Object.create(null);
    (a || []).concat(b || []).forEach(function (row) {
      if (!isLoggable(row)) return;
      byId[row.id] = byId[row.id] ? mergeRow(byId[row.id], row) : row;
    });
    return Object.keys(byId).map(function (k) { return byId[k]; }).sort(compareNewestFirst);
  }

  /* ---------------------------------------------------------- local storage */

  function readLocal(date) {
    try {
      var raw = global.localStorage.getItem(PREFIX + date);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1) {
        global.console && global.console.warn && console.warn('[scoring-log] dropping malformed log for ' + date);
        return null;
      }
      return normalize(parsed, date);
    } catch (e) { return null; }
  }

  function pruneDates() {
    try {
      var dates = [];
      for (var i = 0; i < global.localStorage.length; i += 1) {
        var k = global.localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) dates.push(k.slice(PREFIX.length));
      }
      dates.sort().reverse().slice(KEEP_DATES).forEach(function (d) {
        global.localStorage.removeItem(PREFIX + d);
      });
    } catch (e) { /* ignore */ }
  }

  function writeLocal(log) {
    try {
      global.localStorage.setItem(PREFIX + log.date, JSON.stringify(normalize(log, log.date)));
      pruneDates();
      return true;
    } catch (e) { return false; }
  }

  function savedDates() {
    try {
      var out = [];
      for (var i = 0; i < global.localStorage.length; i += 1) {
        var k = global.localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) {
          var d = k.slice(PREFIX.length);
          if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
            var log = readLocal(d);
            out.push({ date: d, count: log ? log.rows.length : 0 });
          }
        }
      }
      return out.sort(function (a, b) { return b.date.localeCompare(a.date); });
    } catch (e) { return []; }
  }

  /* --------------------------------------------------------- server (optional) */

  function isStaticHost() {
    var host = (global.location && global.location.hostname) || '';
    return /\.github\.io$/i.test(host);
  }

  function serverFetch(path, opts) {
    return fetch(path, Object.assign({ cache: 'no-store', credentials: 'same-origin' }, opts || {}))
      .then(function (res) {
        if (!res.ok) { var err = new Error('HTTP ' + res.status); err.status = res.status; throw err; }
        return res.json();
      });
  }

  function loadServer(date) {
    if (isStaticHost()) { apiState.checked = true; apiState.available = false; return Promise.resolve(null); }
    if (apiState.checked && !apiState.available) return Promise.resolve(null);
    return serverFetch('/api/scoring-log?date=' + encodeURIComponent(date))
      .then(function (data) {
        apiState.checked = true;
        apiState.available = !!(data && data.v === 1 && Array.isArray(data.rows));
        return apiState.available ? normalize(data, date) : null;
      })
      .catch(function (err) {
        apiState.checked = true;
        apiState.available = false;
        apiState.lastError = err;
        return null;
      });
  }

  function postNow(date) {
    var payload = pending[date];
    if (!payload) return Promise.resolve(null);
    pending[date] = null;
    if (isStaticHost()) { apiState.checked = true; apiState.available = false; return Promise.resolve(null); }
    if (apiState.checked && !apiState.available) return Promise.resolve(null);
    return serverFetch('/api/scoring-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) { apiState.available = true; return res; })
      .catch(function (err) { apiState.available = false; apiState.lastError = err; return null; });
  }

  /* -------------------------------------------------------------- public API */

  function load(date) {
    var local = readLocal(date);
    return loadServer(date).then(function (remote) {
      if (!remote && !local) return emptyLog(date);
      if (!remote) return local;
      if (!local) { writeLocal(remote); return remote; }
      var merged = merge(remote, local, date);
      writeLocal(merged);
      return merged;
    });
  }

  function merge(a, b, date) {
    var base = normalize(a, date);
    var add = normalize(b, date);
    var cleared = Object.create(null);
    base.clearedIds.concat(add.clearedIds).forEach(function (id) { cleared[id] = true; });
    var rows = mergeRows(base.rows, add.rows).filter(function (row) { return !cleared[row.id]; });
    return {
      v: 1,
      date: date,
      savedAt: Date.now(),
      rows: rows.slice(0, MAX_ROWS),
      clearedIds: Object.keys(cleared).slice(-MAX_ROWS)
    };
  }

  function save(date, log) {
    var normalized = normalize(log, date);
    writeLocal(normalized);
    pending[date] = normalized;
    if (timers[date]) return normalized;
    timers[date] = setTimeout(function () {
      timers[date] = null;
      postNow(date);
    }, COALESCE_MS);
    return normalized;
  }

  /* Append merged rows to a date's log. Returns the saved envelope. */
  function record(date, rows) {
    if (!Array.isArray(rows) || !rows.length) return readLocal(date) || emptyLog(date);
    var current = readLocal(date) || emptyLog(date);
    var cleared = Object.create(null);
    current.clearedIds.forEach(function (id) { cleared[id] = true; });
    var incoming = rows.filter(isLoggable).filter(function (row) { return !cleared[row.id]; });
    var merged = {
      v: 1,
      date: date,
      savedAt: Date.now(),
      rows: mergeRows(current.rows, incoming).slice(0, MAX_ROWS),
      clearedIds: current.clearedIds
    };
    return save(date, merged);
  }

  /* Clear a date, remembering dismissed ids so the next poll does not put the
   * rows straight back. */
  function clear(date) {
    var current = readLocal(date) || emptyLog(date);
    var dismissed = current.clearedIds.concat(current.rows.map(function (r) { return r.id; }));
    return save(date, { v: 1, date: date, savedAt: Date.now(), rows: [], clearedIds: dismissed });
  }

  function undoClear(date) {
    return save(date, { v: 1, date: date, savedAt: Date.now(), rows: (readLocal(date) || emptyLog(date)).rows, clearedIds: [] });
  }

  function exportJson(date) {
    var log = readLocal(date) || emptyLog(date);
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      source: 'https://statsapi.mlb.com/api/v1/game/<gamePk>/playByPlay',
      date: date,
      rowCount: log.rows.length,
      rows: log.rows
    }, null, 2);
  }

  function exportCsv(date) {
    var log = readLocal(date) || emptyLog(date);
    var head = ['officialEventTimeUtc', 'observedAt', 'category', 'gamePk', 'inning', 'atBatIndex',
      'batter', 'pitcher', 'initialCall', 'currentCall', 'officialWording', 'beforeState', 'afterState', 'sourceUrl'];
    function cell(v) {
      var s = (v === null || v === undefined) ? '' : String(v);
      return '"' + s.replace(/"/g, '""') + '"';
    }
    var lines = [head.join(',')];
    log.rows.forEach(function (r) {
      lines.push([r.eventTimeIso || '', r.observedAt || '', r.category || '', r.gamePk || '',
        r.inningLabel || '', r.atBatIndex === undefined ? '' : r.atBatIndex, r.batter || '', r.pitcher || '',
        r.initialCall || '', r.currentCall || '', r.officialWording || '',
        (r.beforeState && r.beforeState.description) || '', (r.afterState && r.afterState.description) || '',
        r.sourceUrl || ''].map(cell).join(','));
    });
    return lines.join('\n');
  }

  function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function emit(date, log) { listeners.forEach(function (fn) { try { fn(date, log); } catch (e) { /* ignore */ } }); }

  function openStream(date) {
    if (typeof global.EventSource !== 'function' || isStaticHost()) return null;
    if (apiState.checked && !apiState.available) return null;
    closeStream();
    try {
      streamDate = date;
      stream = new global.EventSource('/api/scoring-log/stream?date=' + encodeURIComponent(date));
    } catch (e) { return null; }
    stream.addEventListener('scoring-log', function (evt) {
      try {
        var incoming = normalize(JSON.parse(evt.data), date);
        var merged = merge(readLocal(date) || emptyLog(date), incoming, date);
        writeLocal(merged);
        emit(date, merged);
      } catch (e) { /* ignore malformed frame */ }
    });
    stream.addEventListener('error', function () { apiState.available = false; });
    return stream;
  }

  function closeStream() {
    if (stream) { try { stream.close(); } catch (e) { /* ignore */ } stream = null; streamDate = null; }
  }

  /* Cross-tab sync: another tab wrote this log, so reload it. */
  function onStorageChange(fn) {
    if (typeof global.addEventListener !== 'function' || typeof fn !== 'function') return function () {};
    var handler = function (ev) {
      if (!ev || !ev.key || ev.key.indexOf(PREFIX) !== 0) return;
      var date = ev.key.slice(PREFIX.length);
      fn(date, readLocal(date) || emptyLog(date));
    };
    global.addEventListener('storage', handler);
    return function () { try { global.removeEventListener('storage', handler); } catch (e) { /* ignore */ } };
  }

  global.ScoringLog = {
    PREFIX: PREFIX,
    MAX_ROWS: MAX_ROWS,
    KEEP_DATES: KEEP_DATES,
    emptyLog: emptyLog,
    normalize: normalize,
    mergeRow: mergeRow,
    mergeRows: mergeRows,
    merge: merge,
    compareNewestFirst: compareNewestFirst,
    load: load,
    save: save,
    record: record,
    clear: clear,
    undoClear: undoClear,
    readLocal: readLocal,
    savedDates: savedDates,
    exportJson: exportJson,
    exportCsv: exportCsv,
    onChange: onChange,
    openStream: openStream,
    closeStream: closeStream,
    onStorageChange: onStorageChange,
    state: apiState,
    isoOrNull: isoOrNull
  };
}(window));
