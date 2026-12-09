#!/usr/bin/env node
/* ============================================================================
 * tools/latency-probe.mjs — measure the real StatsAPI latency, don't assume it
 *
 *   node tools/latency-probe.mjs                 # today's slate
 *   node tools/latency-probe.mjs 2026-09-10      # a specific date
 *   node tools/latency-probe.mjs --samples 5     # more round-trip samples
 *
 * What it measures (every number printed with its unit; nothing estimated):
 *
 *   1. status sweep round trip — GET /api/v1/schedule with the lean status
 *      projection, the request the 125 ms review-status sweep makes.
 *   2. play-by-play round trip — GET /api/v1/game/<pk>/playByPlay with the
 *      lean event projection, the request the 250 ms alert scan makes, for
 *      each live game (or the first game of a finished slate).
 *   3. payload lag — for completed plays in that response, how long after the
 *      play's official `about.endTime` the API reflected it, i.e. arrival
 *      time minus endTime.  Measured during a live game this is the honest
 *      end-to-end staleness of the feed itself; on a finished game it is not
 *      meaningful and is reported as such.
 *
 * Exit code is 0 when every request succeeded, 1 otherwise (so it can be used
 * as a check).  No dependencies.
 * ==========================================================================*/
const API = 'https://statsapi.mlb.com/api';

const args = process.argv.slice(2);
const sampleFlag = args.indexOf('--samples');
const SAMPLES = sampleFlag !== -1 ? Math.max(1, Number(args[sampleFlag + 1]) || 3) : 3;
const date = args.find((a, i) => /^\d{4}-\d{2}-\d{2}$/.test(a) && !(sampleFlag !== -1 && i === sampleFlag + 1)) ||
  new Date().toISOString().slice(0, 10);

const STATUS_FIELDS = 'dates,games,gamePk,status,abstractGameState,codedGameState,detailedState,statusCode,reason';
const PBP_FIELDS = 'allPlays,about,atBatIndex,startTime,endTime,isComplete,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId';

async function timedJson(url) {
  const t0 = performance.now();
  const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  const body = await res.json();
  const ms = performance.now() - t0;
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return { ms, body };
}

function stat(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    n: samples.length,
    min: Math.round(sorted[0]),
    median: Math.round(sorted[Math.floor(sorted.length / 2)]),
    avg: Math.round(avg),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

function fmt(s) {
  return `min ${s.min} ms · median ${s.median} ms · mean ${s.avg} ms · max ${s.max} ms (n=${s.n})`;
}

let failures = 0;

console.log(`latency-probe: ${date} — ${new Date().toISOString()}`);

/* 1. status sweep ---------------------------------------------------------- */
const statusUrl = `${API}/v1/schedule?sportId=1&date=${encodeURIComponent(date)}&fields=${encodeURIComponent(STATUS_FIELDS)}`;
const statusSamples = [];
let games = [];
for (let i = 0; i < SAMPLES; i += 1) {
  try {
    const r = await timedJson(statusUrl);
    statusSamples.push(r.ms);
    if (!games.length) {
      games = ((r.body && r.body.dates) || []).flatMap((d) => d.games || []);
    }
  } catch (err) {
    failures += 1;
    const hint = /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT/.test(String(err.message))
      ? ' (no network path to statsapi.mlb.com from this machine)'
      : '';
    console.log(`  status sweep: FAILED — ${err.message}${hint}`);
  }
}
console.log(`  status sweep (125 ms review-status request): ${statusSamples.length ? fmt(stat(statusSamples)) : 'no samples'}`);

if (!games.length) {
  console.log('  no games on this date — nothing further to measure.');
  process.exit(failures ? 1 : 0);
}

const live = games.filter((g) => g.status && g.status.abstractGameState === 'Live');
const targets = (live.length ? live : games.slice(0, 1)).slice(0, 4);
console.log(`  games on slate: ${games.length} (live: ${live.length})`);

/* 2/3. play-by-play round trip + payload lag ------------------------------- */
const rtSamples = [];
const lagSamples = [];
for (const g of targets) {
  const url = `${API}/v1/game/${g.gamePk}/playByPlay?fields=${encodeURIComponent(PBP_FIELDS)}`;
  try {
    const r = await timedJson(url);
    const arrivedAt = Date.now();
    rtSamples.push(r.ms);
    const plays = (r.body && r.body.allPlays) || [];
    for (const p of plays.slice(-10)) {
      const about = (p && p.about) || {};
      if (about.isComplete !== true || !about.endTime) continue;
      const t = Date.parse(about.endTime);
      if (!Number.isFinite(t)) continue;
      lagSamples.push(Math.max(0, arrivedAt - t));
    }
    console.log(`  game ${g.gamePk} play-by-play: ${Math.round(r.ms)} ms · ${plays.length} plays`);
  } catch (err) {
    failures += 1;
    console.log(`  game ${g.gamePk} play-by-play: FAILED — ${err.message}`);
  }
}
if (rtSamples.length) {
  console.log(`  play-by-play round trip (250 ms alert request): ${fmt(stat(rtSamples))}`);
}
if (lagSamples.length) {
  console.log(`  payload lag (arrival − official endTime, completed plays): ${fmt(stat(lagSamples))}`);
  if (!live.length) {
    console.log('  NOTE: no game is live right now, so these lag figures describe archived plays,');
    console.log('        not live freshness. Re-run during a live game for the meaningful number.');
  }
} else {
  console.log('  payload lag: not measurable (no completed play carried an endTime in this sample).');
}

console.log('  cadences in the app: alert scan 250 ms (balanced) / 1000 ms (quiet) · status sweep 125 ms');
process.exit(failures ? 1 : 0);
