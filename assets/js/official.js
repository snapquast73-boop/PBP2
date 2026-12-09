/* ============================================================================
 * official.js — official wording, official event time and official game-state
 * capture shared by the Replay Feed, the game page and the scoring log.
 *
 * Everything here is read from the official MLB StatsAPI payload or from the
 * API's own `gameStatus` registry. Nothing is inferred, and nothing is filled
 * in when the payload is silent:
 *
 *   1. wording(code)     official registry wording for a review type
 *                        ("Manager challenge: Force play" / "Force play")
 *                        instead of a raw code dump like
 *                        `reviewType MC · inProgress false · …`.
 *   2. eventTime(...)    the official instant the event happened, from the
 *                        play/pitch `startTime` / `endTime` published by MLB.
 *                        The reader's observation time is never substituted.
 *   3. zoneFor(feed)     the ballpark's official time zone, published by the
 *                        feed itself as gameData.venue.timeZone.id.
 *   4. snapshot(feed)    the official live state at read time: score, outs,
 *                        count, inning, pitcher, batter.
 *   5. provenance(snap)  which fields the payload actually published, so a
 *                        blank stays blank and is labelled as unpublished.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;

  /* Verified copy of GET /api/v1/gameStatus (fetched 2026-12-09; the app also
   * fetches the live registry at runtime, which takes precedence). Only the
   * review codes are kept locally so wording still works before — or without —
   * the registry request. Code -> { detailedState, reason }. */
  var REVIEW_CODES = {
    IH: ['Instant Replay', 'Review'],
    MA: ['Manager challenge: Tag play', 'Tag play'],
    MB: ['Manager challenge: Touching a base', 'Touching a base'],
    MC: ['Manager challenge: Force play', 'Force play'],
    MD: ['Manager challenge: Catch/drop in outfield', 'Catch/drop in outfield'],
    ME: ['Manager challenge: Slide interference', 'Slide interference'],
    MF: ['Manager challenge: Close play at 1st', 'Close play at 1st'],
    MG: ['Manager challenge: Grounds rule', 'Grounds rule'],
    MH: ['Manager challenge: Home run', 'Home run'],
    MI: ['Manager challenge: Hit by pitch', 'Hit by pitch'],
    MJ: ['Player challenge: Pitch Result', 'Pitch Result'],
    MK: ['Manager challenge: Record keeping', 'Record keeping'],
    ML: ['Manager challenge: Multiple issues', 'Multiple issues'],
    MM: ['Manager challenge: Timing play', 'Timing play'],
    MN: ['Manager challenge: Fan interference', 'Fan interference'],
    MO: ['Manager challenge: Fair/foul in outfield', 'Fair/foul in outfield'],
    MP: ['Manager challenge: Home-plate collision', 'Home-plate collision'],
    MQ: ['Manager challenge: Rules check', 'Rules check'],
    MR: ['Manager challenge: Passing runners', 'Passing runners'],
    MS: ['Manager challenge: Stadium boundary call', 'Stadium boundary call'],
    MT: ['Manager challenge: Trap play in outfield', 'Trap play in outfield'],
    MU: ['Manager challenge: Tag-up play', 'Tag-up play'],
    MV: ['Manager challenge: Catchers Interference', 'Catchers Interference'],
    MX: ['Manager challenge', ''],
    NA: ['Umpire review: Tag play', 'Tag play'],
    NB: ['Umpire review: Touching a base', 'Touching a base'],
    NC: ['Umpire review: Force play', 'Force play'],
    ND: ['Umpire review: Catch/drop in outfield', 'Catch/drop in outfield'],
    NE: ['Umpire review: Slide interference', 'Slide interference'],
    NF: ['Umpire review: Close play at 1st', 'Close play at 1st'],
    NG: ['Umpire review: Grounds rule', 'Grounds rule'],
    NH: ['Umpire review: Home run', 'Home run'],
    NI: ['Umpire review: Hit by pitch', 'Hit by pitch'],
    NJ: ['Umpire Challenge: Pitch Result', 'Pitch Result'],
    NK: ['Umpire review: Record keeping', 'Record keeping'],
    NL: ['Umpire review: Multiple issues', 'Multiple issues'],
    NM: ['Umpire review: Timing play', 'Timing play'],
    NN: ['Umpire review: Fan interference', 'Fan interference'],
    NO: ['Umpire review: Fair/foul in outfield', 'Fair/foul in outfield'],
    NP: ['Umpire review: Home-plate collision', 'Home-plate collision'],
    NQ: ['Umpire review: Rules check', 'Rules check'],
    NR: ['Umpire review: Passing runners', 'Passing runners'],
    NS: ['Umpire review: Stadium boundary call', 'Stadium boundary call'],
    NT: ['Umpire review: Trap play in outfield', 'Trap play in outfield'],
    NU: ['Umpire review: Tag-up play', 'Tag-up play'],
    NW: ['Umpire review: Def Shift Violation', 'Def Shift Violation'],
    NX: ['Umpire review', '']
  };

  var registry = null;

  function loadRegistry() {
    if (!MLB || typeof MLB.gameStatusRegistry !== 'function') return Promise.resolve(null);
    return MLB.gameStatusRegistry()
      .then(function (map) { registry = map || null; return registry; })
      .catch(function () { registry = null; return null; });
  }

  function codeInfo(code) {
    var clean = String(code || '').toUpperCase();
    if (!clean) return null;
    var row = registry && registry[clean];
    if (row && (row.detailedState || row.reason)) {
      return { code: clean, detailedState: row.detailedState || '', reason: row.reason || '', source: 'registry' };
    }
    var local = REVIEW_CODES[clean];
    if (local) {
      return { code: clean, detailedState: local[0], reason: local[1], source: 'local' };
    }
    return { code: clean, detailedState: '', reason: '', source: 'unknown' };
  }

  /* The official wording of a review-type code. `detailedState` is the API's
   * own sentence, `reason` the bare reason the registry publishes for it. */
  function wording(code) {
    var info = codeInfo(code);
    if (!info) return { code: '', detailedState: '', reason: '', short: '', source: 'none' };
    return {
      code: info.code,
      detailedState: info.detailedState,
      reason: info.reason,
      short: info.detailedState || info.reason,
      source: info.source
    };
  }

  /* -------------------------------------------------------------- event time */

  function parseInstant(iso) {
    if (!iso) return null;
    var ms = Date.parse(iso);
    return isFinite(ms) ? ms : null;
  }

  /* Official event instant for a play or for one of its pitch/action events,
   * most specific first: the reviewed event's own start time, then its end
   * time, then the plate appearance's official start. Returns null when the
   * payload carries no time — the caller must then say "not published". */
  function eventTime(play, event) {
    var candidates = [];
    if (event) { candidates.push(event.startTime, event.endTime); }
    if (play) {
      var about = play.about || {};
      var events = play.playEvents || [];
      var last = events[events.length - 1];
      candidates.push(about.startTime, last && last.startTime, last && last.endTime, about.endTime);
    }
    for (var i = 0; i < candidates.length; i += 1) {
      var ms = parseInstant(candidates[i]);
      if (ms !== null) {
        return { iso: new Date(ms).toISOString(), ms: ms, raw: candidates[i] };
      }
    }
    return null;
  }

  /* Official ballpark time zone, exactly as the feed publishes it. */
  function zoneFor(feed) {
    var venue = feed && feed.gameData && feed.gameData.venue;
    var tz = venue && venue.timeZone;
    return (tz && tz.id) || '';
  }

  /* "23:54:54 UTC · 18:54:54 local" — UTC always, the ballpark's official local
   * clock when the feed publishes a zone. */
  function clockText(iso, zone) {
    var ms = parseInstant(iso);
    if (ms === null) return '';
    var opts = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'UTC' };
    var text = new Date(ms).toLocaleTimeString('en-GB', opts) + ' UTC';
    if (zone) {
      try {
        text += ' · ' + new Date(ms).toLocaleTimeString('en-GB',
          { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: zone }) + ' local';
      } catch (e) { /* unknown zone: UTC only, never guessed */ }
    }
    return text;
  }

  /* -------------------------------------------------------- game-state capture */

  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }

  /* Official live base occupancy from `liveData.linescore.offense` or
   * `liveData.plays.currentPlay.matchup.postOnFirst/Second/Third` (never guessed). */
  function basesOfOffense(offense) {
    if (!offense || typeof offense !== 'object') return null;
    var hasField = ('first' in offense) || ('second' in offense) || ('third' in offense) ||
      ('postOnFirst' in offense) || ('postOnSecond' in offense) || ('postOnThird' in offense);
    if (!hasField) return null;
    var f = offense.first || offense.postOnFirst || null;
    var s = offense.second || offense.postOnSecond || null;
    var t = offense.third || offense.postOnThird || null;
    return {
      first: (f && f.fullName) || '',
      second: (s && s.fullName) || '',
      third: (t && t.fullName) || ''
    };
  }

  /* The official state of the game when this payload was read. Every value is
   * copied from the payload or left null. */
  function snapshot(feed) {
    var live = (feed && feed.liveData) || {};
    var ls = live.linescore || {};
    var gd = (feed && feed.gameData) || {};
    var teams = gd.teams || {};
    var lsTeams = ls.teams || {};
    var offense = ls.offense || (live.currentPlay && live.currentPlay.matchup) || {};
    var bases = basesOfOffense(offense);
    var awayRuns = (lsTeams.away && typeof lsTeams.away.runs === 'number') ? lsTeams.away.runs
      : ((teams.away && teams.away.score !== undefined) ? teams.away.score : null);
    var homeRuns = (lsTeams.home && typeof lsTeams.home.runs === 'number') ? lsTeams.home.runs
      : ((teams.home && teams.home.score !== undefined) ? teams.home.score : null);
    return {
      capturedAt: new Date().toISOString(),
      status: {
        abstractGameState: (gd.status && gd.status.abstractGameState) || '',
        detailedState: (gd.status && gd.status.detailedState) || '',
        statusCode: (gd.status && gd.status.statusCode) || ''
      },
      score: { away: typeof awayRuns === 'number' ? awayRuns : null, home: typeof homeRuns === 'number' ? homeRuns : null },
      outs: num(ls.outs),
      count: { balls: num(ls.balls), strikes: num(ls.strikes) },
      bases: bases,
      inning: num(ls.currentInning),
      inningState: ls.inningState || '',
      inningOrdinal: ls.currentInningOrdinal || '',
      batter: (offense.batter && offense.batter.fullName) || '',
      pitcher: (offense.pitcher && offense.pitcher.fullName) || '',
      venueId: (gd.venue && gd.venue.id) || null,
      venueName: (gd.venue && gd.venue.name) || '',
      timeZone: zoneFor(feed),
      gameDate: (gd.datetime && gd.datetime.dateTime) || ''
    };
  }

  /* Which snapshot fields the payload actually published. */
  function provenance(snap) {
    if (!snap) return {};
    return {
      score: !!(snap.score && snap.score.away !== null && snap.score.home !== null),
      outs: snap.outs !== null,
      count: !!(snap.count && snap.count.balls !== null && snap.count.strikes !== null),
      inning: snap.inning !== null,
      batter: !!snap.batter,
      pitcher: !!snap.pitcher,
      venue: !!snap.venueName
    };
  }

  /* One-line official state, blanks omitted rather than zero-filled. */
  function stateLine(snap) {
    if (!snap) return '';
    var bits = [];
    if (snap.score && snap.score.away !== null && snap.score.home !== null) {
      bits.push('score ' + snap.score.away + '–' + snap.score.home);
    }
    if (snap.inning !== null) {
      bits.push((snap.inningState ? snap.inningState + ' ' : '') + (snap.inningOrdinal || snap.inning));
    }
    if (snap.outs !== null) bits.push(snap.outs + ' out' + (snap.outs === 1 ? '' : 's'));
    if (snap.count && snap.count.balls !== null && snap.count.strikes !== null) {
      bits.push(snap.count.balls + '-' + snap.count.strikes);
    }
    if (snap.bases) {
      var occ = [];
      if (snap.bases.first) occ.push('1B ' + snap.bases.first);
      if (snap.bases.second) occ.push('2B ' + snap.bases.second);
      if (snap.bases.third) occ.push('3B ' + snap.bases.third);
      bits.push(occ.length ? occ.join(', ') : 'bases empty');
    }
    if (snap.pitcher) bits.push('P ' + snap.pitcher);
    if (snap.batter) bits.push('AB ' + snap.batter);
    return bits.join(' · ');
  }

  global.Official = {
    REVIEW_CODES: REVIEW_CODES,
    loadRegistry: loadRegistry,
    codeInfo: codeInfo,
    wording: wording,
    parseInstant: parseInstant,
    eventTime: eventTime,
    zoneFor: zoneFor,
    clockText: clockText,
    snapshot: snapshot,
    provenance: provenance,
    stateLine: stateLine
  };
}(window));
