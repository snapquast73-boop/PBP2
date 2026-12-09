/* ============================================================================
 * scoring-page.js — the Official Scoring Pending / Changes page (scoring.html)
 *
 * Read-only view over ScoringLog. It answers three questions and nothing else:
 *   1. which at-bats does MLB currently flag as awaiting an Official Scorer
 *      ruling?  (eventType os_ruling_pending_primary / os_ruling_pending_prior)
 *   2. which at-bats did the Official Scorer reclassify, and what were the exact
 *      official words before and after?
 *   3. what did we actually see, and when?
 *
 * It is deliberately independent of the alert feed: it reads its own log
 * namespace, its own endpoints and its own storage, so nothing here can
 * disturb the live alert stream. Every row shows the official index time (the
 * MLB instant of the play) and the official source URL for manual review.
 * Values the payload did not publish are rendered as an em dash with a
 * "not published" title — never guessed.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var ScoringLog = global.ScoringLog;

  var TABS = [
    { id: 'pending', label: '⏳ Pending rulings' },
    { id: 'changes', label: '✏️ Scoring changes' },
    { id: 'resolved', label: '✅ Pending → resolved' },
    { id: 'all', label: 'All rows' }
  ];

  var state = {
    date: MLB.todayISO(),
    tab: 'all',
    log: null,
    filterText: '',
    lastImportError: ''
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('scoring-status');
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

  function syncUrl() {
    try {
      var url = new URL(global.location.href);
      if (url.searchParams.get('date') === state.date) return;
      url.searchParams.set('date', state.date);
      global.history.replaceState(null, '', url.toString());
    } catch (e) { /* ignore */ }
  }

  function syncNav() {
    var picker = $('scoring-date-picker');
    if (picker && picker.value !== state.date) picker.value = state.date;
    var label = $('scoring-date-label');
    if (label) label.textContent = MLB.formatDateLabel(state.date);
    syncUrl();
  }

  /* --------------------------------------------------------------- rendering */

  function matchesTab(row) {
    if (state.tab === 'pending') return row.category === 'os_pending';
    if (state.tab === 'changes') return row.category === 'scoring_change';
    if (state.tab === 'resolved') return row.category === 'scoring_change' && row.wasPendingRuling === true;
    return true;
  }

  function matchesText(row) {
    var q = state.filterText.trim().toLowerCase();
    if (!q) return true;
    return [row.gamePk, row.matchupLabel, row.batter, row.pitcher, row.initialCall, row.currentCall,
      row.officialWording, row.inningLabel].join(' ').toLowerCase().indexOf(q) !== -1;
  }

  function dash(value, why) {
    if (value === null || value === undefined || value === '') {
      return '<span class="scoring-missing" title="' + UI.esc(why || 'Not published in the official payload') + '">—</span>';
    }
    return UI.esc(value);
  }

  function officialTime(row) {
    var ms = Date.parse(row.eventTimeIso);
    if (!isFinite(ms)) {
      return '<span class="scoring-missing" title="The official payload carries no timestamp for this play">not published</span>';
    }
    var utc = new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    var zone = row.venueTimeZone || '';
    var local = '';
    if (zone) {
      try {
        local = new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: zone });
      } catch (e) { local = ''; }
    }
    return '<span class="scoring-time">' + UI.esc(utc) + '</span>' +
      (local ? '<div class="scoring-sub">' + UI.esc(local) + ' local</div>' : '');
  }

  function stateCells(row) {
    var before = row.beforeState || {};
    var after = row.afterState || {};
    function line(label, state, why) {
      return '<div class="scoring-state"><span class="scoring-state-label">' + UI.esc(label) + '</span> ' +
        dash(state.description, why) + '</div>' +
        (state.eventType ? '<div class="scoring-sub">eventType ' + UI.esc(state.eventType) +
          (state.outs !== null && state.outs !== undefined ? ' · outs ' + UI.esc(state.outs) : '') +
          (state.score ? ' · score ' + UI.esc(state.score.away) + '–' + UI.esc(state.score.home) : '') + '</div>' : '');
    }
    return '<td class="scoring-before">' +
        (row.category === 'os_pending'
          ? line('Official wording (pending)', before, 'The pending event publishes its wording in result.description')
          : line('Before (first observed official wording)', before, 'No earlier wording was observed for this play'))
      + '</td><td class="scoring-after">' +
        (row.afterState
          ? line('After (current official wording)', after, '')
          : dash('', 'No later official wording has been observed yet'))
      + '</td>';
  }

  function sourceCell(row) {
    var url = row.sourceUrl ||
      ('https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(row.gamePk || '') + '/playByPlay');
    return '<a href="' + UI.esc(url) + '" target="_blank" rel="noopener">MLB API ↗</a>';
  }

  function rowHtml(row) {
    var badge = row.category === 'os_pending'
      ? '<span class="chip chip-warn">Pending ruling</span>'
      : (row.wasPendingRuling
        ? '<span class="chip chip-ok">Resolved</span>'
        : '<span class="chip chip-review">Scoring change</span>');
    var history = Array.isArray(row.history) && row.history.length > 1
      ? '<div class="scoring-history">' + row.history.map(function (step) {
          return '<div><b>' + UI.esc(step.label || '') + '</b> ' + UI.esc(step.description || '') +
            (step.at ? ' <span class="scoring-sub">' + UI.esc(String(step.at).slice(0, 19).replace('T', ' ') + ' UTC') + '</span>' : '') + '</div>';
        }).join('') + '</div>'
      : '';
    return '<tr>' +
      '<td class="scoring-time-cell">' + officialTime(row) + '</td>' +
      '<td>' + badge +
        '<div class="scoring-game"><a href="game.html?gamePk=' + encodeURIComponent(row.gamePk || '') +
          '&date=' + encodeURIComponent(state.date) + '">' + dash(row.matchupLabel, 'Matchup not stored for this row') + '</a></div>' +
        '<div class="scoring-sub">gamePk ' + dash(row.gamePk, 'gamePk not published') + ' · ' + dash(row.inningLabel, 'Inning not stored') + '</div>' +
      '</td>' +
      '<td>' + dash(row.batter, 'Batter not published for this play') + '<div class="scoring-sub">vs ' +
        dash(row.pitcher, 'Pitcher not published for this play') + '</div>' +
        (row.atBatIndex !== undefined && row.atBatIndex !== null
          ? '<div class="scoring-sub">atBatIndex ' + UI.esc(row.atBatIndex) + '</div>' : '') +
      '</td>' +
      stateCells(row) +
      '<td>' + dash(row.officialWording, 'No official registry wording for this code') + history + '</td>' +
      '<td class="scoring-observed">' + dash(row.observedAt ? String(row.observedAt).slice(0, 19).replace('T', ' ') + ' UTC' : '',
        'The row was not time-stamped when recorded') + '</td>' +
      '<td>' + sourceCell(row) + '</td>' +
    '</tr>';
  }

  function renderStats() {
    var el = $('scoring-stats');
    if (!el) return;
    var rows = (state.log && state.log.rows) || [];
    var pending = rows.filter(function (r) { return r.category === 'os_pending'; }).length;
    var changes = rows.filter(function (r) { return r.category === 'scoring_change'; }).length;
    var resolved = rows.filter(function (r) { return r.category === 'scoring_change' && r.wasPendingRuling; }).length;
    var tiles = [
      { n: pending, label: 'Pending rulings' },
      { n: changes, label: 'Scoring changes' },
      { n: resolved, label: 'Pending → resolved' },
      { n: rows.length, label: 'Rows logged' }
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<div class="stat-tile"><div class="stat-num">' + t.n + '</div><div class="stat-label">' + UI.esc(t.label) + '</div></div>';
    }).join('');
  }

  function renderTabs() {
    var nav = $('scoring-tabs');
    if (!nav) return;
    var rows = (state.log && state.log.rows) || [];
    nav.innerHTML = TABS.map(function (t) {
      var count = rows.filter(function (r) {
        var saved = state.tab;
        state.tab = t.id;
        var ok = matchesTab(r);
        state.tab = saved;
        return ok;
      }).length;
      return '<button class="tab-btn' + (state.tab === t.id ? ' tab-on' : '') + '" data-tab="' + t.id + '">' +
        UI.esc(t.label) + (count ? ' <span class="tab-badge">' + count + '</span>' : '') + '</button>';
    }).join('');
  }

  function renderTable() {
    var wrap = $('scoring-table-wrap');
    if (!wrap) return;
    var rows = ((state.log && state.log.rows) || []).filter(matchesTab).filter(matchesText);
    if (!rows.length) {
      wrap.innerHTML = '<div class="panel" style="text-align:center;color:var(--muted)">' +
        'No official-scoring rows logged for ' + UI.esc(MLB.formatDateLabel(state.date)) + ' in this view yet.' +
        '<div class="feed-empty">Rows appear here as the Replay Feed observes MLB publishing an official-scorer ' +
        'pending ruling or reclassifying a completed play. This log is stored in this browser and survives a refresh.</div></div>';
      return;
    }
    wrap.setAttribute('data-rows', String(rows.length));
    wrap.setAttribute('data-latest', rows[0] && rows[0].eventTimeIso ? rows[0].eventTimeIso : '');
    wrap.innerHTML = '<table class="scoring-table"><thead><tr>' +
      '<th>Official event time</th><th>Game / inning</th><th>At bat</th>' +
      '<th>Before (official wording)</th><th>After (official wording)</th>' +
      '<th>Official type wording</th><th>Observed by this site</th><th>Source</th>' +
      '</tr></thead><tbody>' + rows.map(rowHtml).join('') + '</tbody></table>';
  }

  function render() {
    renderStats();
    renderTabs();
    renderTable();
    var saved = ScoringLog.savedDates();
    var el = $('scoring-saved-dates');
    if (el) {
      el.innerHTML = saved.length
        ? 'Saved dates in this browser: ' + saved.map(function (s) {
            return '<button class="btn btn-ghost" onclick="ScoringPage.setDate(\'' + s.date + '\')">' +
              UI.esc(s.date) + ' <span class="scoring-sub">(' + s.count + ')</span></button>';
          }).join(' ')
        : 'No scoring-log dates saved in this browser yet.';
    }
  }

  /* ------------------------------------------------------------------- nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date && state.log) { render(); return; }
    state.date = clean;
    syncNav();
    ScoringLog.closeStream();
    var loaded = ScoringLog.load(clean);
    if (loaded && typeof loaded.then === 'function') {
      loaded.then(function (log) {
        state.log = log;
        render();
        ScoringLog.openStream(clean);
      });
    } else {
      state.log = loaded;
      render();
      ScoringLog.openStream(clean);
    }
  }

  function download(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (e) {
      statusLine('Download failed in this browser: ' + (e && e.message), true);
    }
  }

  function exportJson() {
    download('official-scoring-log-' + state.date + '.json', ScoringLog.exportJson(state.date), 'application/json');
    statusLine('Exported ' + state.date + ' as JSON.');
  }

  function exportCsv() {
    download('official-scoring-log-' + state.date + '.csv', ScoringLog.exportCsv(state.date), 'text/csv');
    statusLine('Exported ' + state.date + ' as CSV.');
  }

  function clearDay() {
    if (!global.confirm('Clear the official-scoring log for ' + state.date +
      '? The alert feed is not affected. Imported/JSON exports still hold a copy.')) return;
    state.log = ScoringLog.clear(state.date);
    render();
    statusLine('Cleared ' + state.date + ' in this browser. The alert feed was untouched.');
  }

  function importFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var parsed = JSON.parse(String(reader.result));
        var rows = Array.isArray(parsed.rows) ? parsed.rows : (Array.isArray(parsed.entries) ? parsed.entries : null);
        if (!rows) throw new Error('JSON must contain a rows[] array (exported from this page).');
        var date = MLB.isValidISODate(parsed.date) ? parsed.date : state.date;
        state.log = ScoringLog.record(date, rows);
        state.date = date;
        syncNav();
        render();
        statusLine('Imported ' + rows.length + ' row(s) into ' + date + '.');
      } catch (e) {
        statusLine('Import failed: ' + (e && e.message), true);
      }
    };
    reader.readAsText(file);
  }

  function init() {
    if (!global.ScoringLog) return;
    state.date = urlDate() || state.date;
    syncNav();

    var tabs = $('scoring-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (evt) {
        var btn = evt.target.closest('[data-tab]');
        if (!btn) return;
        state.tab = btn.getAttribute('data-tab');
        render();
      });
    }
    var search = $('scoring-search');
    if (search) {
      search.addEventListener('input', function () {
        state.filterText = search.value || '';
        renderTable();
      });
    }
    var prev = $('scoring-prev');
    if (prev) prev.addEventListener('click', function () { setDate(MLB.shiftISODate(state.date, -1)); });
    var next = $('scoring-next');
    if (next) next.addEventListener('click', function () { setDate(MLB.shiftISODate(state.date, 1)); });
    var today = $('scoring-today');
    if (today) today.addEventListener('click', function () { setDate(MLB.todayISO()); });
    var picker = $('scoring-date-picker');
    if (picker) picker.addEventListener('change', function () { setDate(picker.value); });
    var jsonBtn = $('scoring-export-json');
    if (jsonBtn) jsonBtn.addEventListener('click', exportJson);
    var csvBtn = $('scoring-export-csv');
    if (csvBtn) csvBtn.addEventListener('click', exportCsv);
    var clearBtn = $('scoring-clear');
    if (clearBtn) clearBtn.addEventListener('click', clearDay);
    var importInput = $('scoring-import');
    if (importInput) {
      importInput.addEventListener('change', function () {
        importFile(importInput.files && importInput.files[0]);
        importInput.value = '';
      });
    }

    ScoringLog.onChange(function (date, log) {
      if (date !== state.date) return;
      state.log = log;
      render();
    });
    ScoringLog.onStorageChange(function (date, log) {
      if (date !== state.date) return;
      state.log = log;
      render();
    });

    setDate(state.date);
    statusLine('This page reads its own isolated log. The Replay Feed alert system is unaffected by anything done here.');
  }

  global.ScoringPage = {
    init: init,
    setDate: setDate,
    render: render,
    exportJson: exportJson,
    exportCsv: exportCsv,
    state: state
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
