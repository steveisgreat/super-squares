// ESPN scoreboard adapter (decision 001 §1). Unofficial, keyless endpoint; one
// request returns every game of an ET date.
'use strict';

const TeamData = require('../../public/teams.js');
const { toOurAbbr } = require('./abbr.js');
const { getJson } = require('./http.js');

const BASE = 'https://site.api.espn.com/apis/site/v2/sports';
const BREAK_NAMES = new Set(['STATUS_END_PERIOD', 'STATUS_HALFTIME']);

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapState(type) {
  const name = type.name || '';
  if (BREAK_NAMES.has(name)) return 'break';
  if (type.state === 'post') {
    // Postponed and canceled games also report state 'post'; only a FINAL status pays.
    return type.completed && name.startsWith('STATUS_FINAL') ? 'post' : 'pre';
  }
  if (type.state === 'in') return 'in';
  return 'pre';
}

function side(competitor, league, state) {
  const lines = Array.isArray(competitor.linescores) ? competitor.linescores : [];
  const byPeriod = n => {
    const l = lines.find(x => x && x.period === n);
    return l ? num(l.value) : null;
  };
  const quarters = [1, 2, 3, 4].map(byPeriod);
  const otLines = lines.filter(x => x && x.period > 4 && num(x.value) !== null);
  const ot = otLines.length ? otLines.reduce((s, x) => s + num(x.value), 0) : null;
  const raw = num(competitor.score);
  // A missing score is 0 only while the game is on: a final never invents one.
  const score = state === 'pre' || (raw === null && state === 'post') ? null : (raw === null ? 0 : raw);
  return {
    abbr: toOurAbbr(competitor.team && competitor.team.abbreviation, league),
    score,
    quarters: state === 'pre' ? [null, null, null, null] : quarters,
    ot: state === 'pre' ? null : ot
  };
}

// Pure. NFL only: who has the ball and what the last play was, from the in-game `situation`
// block, as { possession, ownYard, lastId, lastSide, touchdown } with sides 'home' / 'away' (or
// null). ownYard is how far the ball is from the offense's own goal line (0-100), read from
// `possessionText` ("WSH 32", "CIN 18", "50"), or null when ESPN sends none (kickoffs).
// Null when the game is not on or ESPN sent no situation. It shapes the TV's near squares
// only (compute.js computeLiveHighlight); nothing that pays reads it.
function playOf(comp, league, state, home, away) {
  const s = comp.situation;
  if (league !== 'nfl' || state !== 'in' || !s || typeof s !== 'object') return null;
  const sideOf = id => {
    if (id === null || id === undefined) return null;
    if (String(id) === String(home.id || (home.team && home.team.id))) return 'home';
    if (String(id) === String(away.id || (away.team && away.team.id))) return 'away';
    return null;
  };
  const lp = s.lastPlay && typeof s.lastPlay === 'object' ? s.lastPlay : null;
  const possession = sideOf(s.possession);
  return {
    possession,
    ownYard: ownYardOf(s.possessionText, possession === 'home' ? home : possession === 'away' ? away : null),
    lastId: lp && lp.id ? String(lp.id) : null,
    lastSide: lp ? sideOf(lp.team && lp.team.id) : null,
    touchdown: !!lp && num(lp.scoreValue) === 6
  };
}

// "WSH 32" with WSH on offense is 32 from its own goal; "CIN 18" is 82; "50" is 50. Null otherwise.
function ownYardOf(text, offense) {
  const m = /^\s*(?:([A-Za-z]{2,4})\s+)?(\d{1,2})\s*$/.exec(String(text || ''));
  if (!m || !offense) return null;
  const n = Number(m[2]);
  if (n > 50) return null;
  if (!m[1] || n === 50) return 50;
  const abbr = String((offense.team && offense.team.abbreviation) || '').toUpperCase();
  return m[1].toUpperCase() === abbr ? n : 100 - n;
}

// Pure. Returns [LiveGame]; throws if the body is not an ESPN scoreboard.
function normalize(body, league, etDate, fetchedAt) {
  if (!body || !Array.isArray(body.events)) throw new Error('no events array');
  const stamp = fetchedAt || new Date().toISOString();
  const games = [];
  for (const ev of body.events) {
    const comp = ev && ev.competitions && ev.competitions[0];
    const status = comp && (comp.status || ev.status);
    if (!comp || !status || !status.type || !Array.isArray(comp.competitors)) continue;
    const home = comp.competitors.find(c => c.homeAway === 'home');
    const away = comp.competitors.find(c => c.homeAway === 'away');
    if (!home || !away) continue;
    const state = mapState(status.type);
    const period = num(status.period);
    const play = playOf(comp, league, state, home, away);
    games.push(Object.assign({
      provider: 'espn',
      providerGameId: String(ev.id),
      league,
      etDate,
      home: side(home, league, state),
      away: side(away, league, state),
      state,
      period: state === 'pre' || !period ? null : period,
      clock: state === 'pre' ? null : (status.displayClock || null),
      startsAt: ev.date || comp.date || null,
      providerUpdatedAt: null,
      fetchedAt: stamp
    }, play ? { play } : {}));
  }
  return games;
}

async function fetchSlate(league, etDate, opts) {
  const o = opts || {};
  const started = Date.now();
  const sport = TeamData.LEAGUE_SPORT[league];
  if (!sport) return { ok: false, games: [], ms: 0, error: `unsupported league: ${league}` };
  const url = `${BASE}/${sport}/${league}/scoreboard?dates=${String(etDate).replace(/-/g, '')}`;
  const r = await getJson(url, { fetchImpl: o.fetch, timeoutMs: o.timeoutMs });
  const ms = Date.now() - started;
  if (!r.ok) return { ok: false, games: [], ms, error: r.error };
  try {
    return { ok: true, games: normalize(r.body, league, etDate, new Date().toISOString()), ms, error: null };
  } catch (e) {
    return { ok: false, games: [], ms, error: `unexpected response: ${e.message}` };
  }
}

module.exports = { name: 'espn', capabilities: { period: true, clock: true }, fetchSlate, normalize };
