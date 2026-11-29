// Framework-free API handler shared by the local dev server (server.js) and the
// Vercel serverless entry point (api/[...path].js).
'use strict';

const crypto = require('crypto');
const GameLogic = require('../public/compute.js');
const TeamData = require('../public/teams.js');
const LiveScore = require('../server-livescore.js');
const Slate = require('./scores/slate.js');
const Changes = require('./changes.js');
const store = require('./store.js');
const auth = require('./auth.js');
const mailer = require('./mailer.js');
const JoinCode = require('./joincode.js');
const { appVersion } = require('./version.js');
const AdminStats = require('./admin-stats.js');
const AdminServices = require('./admin-services.js');

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // Everything but a single game (sendGame) depends on who is asking.
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

// Every polling screen re-fetches the same game every few seconds. The plain read is cached at
// Vercel's edge for everyone watching the board (decision 023): for 3 s a copy is served as is,
// for 2 s more it is served while one call replaces it, so no copy is over about 5 s old. The
// browser revalidates every time, and the edge answers its 304s. A plain read must therefore never
// depend on who is asking: no cookie read, no Set-Cookie. `?fresh=1` skips the edge (own cache
// key, never stored) for a screen that is about to act on what it reads.
const EDGE_CACHE = 'public, s-maxage=3, stale-while-revalidate=2';
const BROWSER_CACHE = 'public, max-age=0, must-revalidate';

// A live board's score is merged from the shared slate on read and is NOT written to the
// game, so updatedAt alone would answer 304 to a changed score. The merged fields join
// the tag.
function gameETag(game) {
  const l = game.liveScore;
  const live = l ? [l.a, l.b, l.period, l.clock, l.state, l.statusName, l.updatedAt, l.possession, l.ownYard, l.tryPending].join(',') : '';
  const feed = game.liveFeed ? (game.liveFeed.available ? 'up' : 'down') : '';
  // joinCode is a column, not part of the document, so a code assigned later
  // changes the response without changing updatedAt.
  const tag = crypto.createHash('sha1')
    .update(`${game.id}:${game.updatedAt || ''}:${live}:${feed}:${game.joinCode || ''}`)
    .digest('hex');
  return `W/"${tag}"`;
}

// `fresh` is the uncached read. Only it answers 304: the edge keeps only whole 200 responses, so
// a 304 from here would leave it with nothing to share and every poll would reach this function.
function sendGameResponse(req, res, game, fresh) {
  const etag = gameETag(game);
  const headers = fresh
    ? { 'ETag': etag, 'Cache-Control': 'private, no-cache' }
    : { 'ETag': etag, 'Cache-Control': BROWSER_CACHE, 'Vercel-CDN-Cache-Control': EDGE_CACHE };
  if (fresh && req.headers && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const body = JSON.stringify(game);
  res.writeHead(200, Object.assign(headers, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }));
  res.end(body);
}

// About twice a full board, with guest-pick fields too: see test-accounts.js, which measures one.
const MAX_GAME_BODY = 40 * 1024;
const MAX_OP_BODY = 4 * 1024;
const MAX_LOGIN_BODY = 4 * 1024;
// Past a limit the rest is read and thrown away, so the 413 can be delivered.
// Past this much the connection is cut.
const MAX_DRAIN = 512 * 1024;

// Always resolves to a plain object. Chunks are joined as bytes before
// decoding: a name with an accent can straddle two of them.
function readBody(req, limit = MAX_GAME_BODY) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    const tooLarge = () => {
      chunks = [];
      reject(Object.assign(new Error('Payload too large'), { tooLarge: true }));
    };
    req.on('data', chunk => {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) {
        tooLarge();
        if (size > MAX_DRAIN) req.destroy();
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      if (size > limit) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Not an object');
        resolve(body);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function denyBadBody(res, e) {
  if (e.tooLarge) return deny(res, 413, 'That is too much data for one request.');
  return deny(res, 400, 'Invalid JSON');
}

// Authorization lives here, at the route layer, and deliberately NOT in the
// store: GET /api/game/:id is public, and the writes it triggers on the
// server's own initiative (a newly completed quarter, and applyAutoCutoff
// inside the store) must keep working for an anonymous reader. See lib/auth.js
// for the modes.
function deny(res, status, error, extra) {
  sendJSON(res, status, Object.assign({ error }, extra));
  return true;
}

// Resolves to true once it has sent a refusal. `caller` is auth.identify(req).
async function denyUnlessSignedIn(res, caller) {
  const refused = denyUnlessClaimed(res, caller);
  if (refused || caller.all) return refused;
  const host = await store.getHost(caller.hostId);
  return denyUnlessCurrent(res, caller, host && host.sessionVersion);
}

// Like denyUnlessSignedIn, and the board must be the caller's. One query
// answers both questions. A board with no owner belongs to nobody.
async function denyUnlessOwner(res, caller, id) {
  const refused = denyUnlessClaimed(res, caller);
  if (refused || caller.all) return refused;
  const access = await store.getGameAccess(id, caller.hostId);
  if (denyUnlessCurrent(res, caller, access.sessionVersion)) return true;
  if (!access.exists) return deny(res, 404, 'Not found');
  // 403, not 401: signing in again would not help, so no prompt.
  if (!access.ownerId || access.ownerId !== caller.hostId) return deny(res, 403, 'This board belongs to another host.');
  return false;
}

function denyUnlessClaimed(res, caller) {
  if (caller) return false;
  if (auth.authMode() === 'misconfigured') return deny(res, 503, 'Sign-in is not set up on this server.');
  return deny(res, 401, 'Host sign-in required.', { authRequired: true });
}

// Like denyUnlessOwner, but answers instead of refusing. Used where a stranger
// is welcome and only the owner gets something extra.
async function isOwner(caller, id) {
  if (!caller) return false;
  if (caller.all) return true;
  const access = await store.getGameAccess(id, caller.hostId);
  return access.exists && access.sessionVersion === caller.sessionVersion
    && !!access.ownerId && access.ownerId === caller.hostId;
}

// A helper's phone holds one or two jobs on one board and nothing else (decision 025). Costs a
// query only when the request carries the cookie. A broken sign-in setup lets nobody in, and a
// database without migration 010 has no helpers.
async function helperOf(req, id) {
  const mode = auth.authMode();
  const sessionHash = auth.helperSessionHash(req);
  if (mode === 'misconfigured' || !sessionHash) return null;
  try {
    return await store.helperAccess({ gameId: id, sessionHash, accounts: mode === 'accounts' });
  } catch (e) {
    if (!missingTable(e)) throw e;
    return null;
  }
}

const missingTable = (e) => !!e && e.code === '42P01'; // undefined_table: a migration is not applied

// `job` is 'canScore' or 'canSquares'. Called by the routes a helper may use, and no others.
// Resolves to null once it has sent a refusal, else to { helper }: the helper whose job let the
// request in, or null when the owner's sign-in did.
async function allowOwnerOrHelper(req, res, caller, id, job) {
  const helper = await helperOf(req, id);
  if (helper && helper[job] === true) return { helper };
  return await denyUnlessOwner(res, caller, id) ? null : { helper: null };
}

// Recent changes (R39). Called after the operation is stored; nothing in here may fail it. A signed-in
// owner whose phone also holds a code is the host. With sign-in off every device is "the host", so
// there the helper's cookie is what says who it was. `text` is a function so that wording it is
// covered too.
async function noteChange(caller, id, helper, text) {
  try {
    const owner = !!helper && auth.authMode() !== 'off' && await isOwner(caller, id);
    const who = owner ? null : helper;
    await store.logChange({ gameId: id, helperId: who ? who.id : null, label: who ? who.label : null, text: text() });
  } catch (e) {
    console.error(`Change log write failed: ${e.message}`);
  }
}

function denyUnlessCurrent(res, caller, sessionVersion) {
  if (sessionVersion === caller.sessionVersion) return false;
  return deny(res, 401, 'Host sign-in required.', { authRequired: true });
}

// Ownership is a column in the store. It never travels in a document.
function dropOwnerFields(game) {
  delete game.owner_id;
  delete game.ownerId;
  return game;
}

// Sign-in and account routes. Returns false when `pathname` isn't one.
async function handleSession(req, res, pathname, caller) {
  const mode = auth.authMode();

  if (pathname === '/api/session' && req.method === 'GET') {
    const body = { authRequired: auth.authRequired(), host: !!caller, mode, version: appVersion() };
    if (mode === 'accounts' && caller) {
      const host = await store.getHost(caller.hostId);
      body.host = !!host && host.sessionVersion === caller.sessionVersion;
      if (body.host) {
        body.email = host.email;
        // Optional: a failure here never fails the session check.
        try {
          if (await store.getHeardAsk(caller.hostId)) body.askHeard = true;
        } catch (e) {
          console.error(`Heard-about-us check failed: ${e.message}`);
        }
      }
    }
    return sendJSON(res, 200, body);
  }

  if (pathname === '/api/session' && req.method === 'DELETE') {
    auth.clearSessionCookie(res, req);
    return sendJSON(res, 200, { authRequired: auth.authRequired(), host: !auth.authRequired() });
  }

  // Password sign-in. Off mode keeps its old answer for the LAN client.
  if (pathname === '/api/session' && req.method === 'POST') {
    if (mode === 'misconfigured') return denyUnlessClaimed(res, null);
    if (mode === 'accounts') return deny(res, 404, 'Not found');
    let body;
    try {
      body = await readBody(req, MAX_LOGIN_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    if (mode === 'off') return sendJSON(res, 200, { authRequired: false, host: true });
    if (!auth.checkPassword(body.password)) {
      // A fixed delay on failure. Serverless instances share no memory, so a
      // real attempt counter would need a table; this plus a long random
      // password is the accepted trade (decision 009; docs/archive/migration-plan.md, Phase 4.1).
      await sleep(400);
      return deny(res, 401, 'That password is not right.', { authRequired: true });
    }
    auth.setSessionCookie(res, req);
    return sendJSON(res, 200, { authRequired: true, host: true });
  }

  if (req.method !== 'POST') return false;
  if (!['/api/login', '/api/login/verify', '/api/session/revoke-all'].includes(pathname)) return false;
  if (mode === 'misconfigured') return denyUnlessClaimed(res, null);
  if (mode !== 'accounts') return deny(res, 404, 'Not found');

  if (pathname === '/api/session/revoke-all') {
    if (denyUnlessClaimed(res, caller)) return;
    if (!await store.revokeSessions(caller.hostId, caller.sessionVersion)) return denyUnlessClaimed(res, null);
    auth.clearSessionCookie(res, req);
    return sendJSON(res, 200, { authRequired: true, host: false });
  }

  let body;
  try {
    body = await readBody(req, MAX_LOGIN_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }

  if (pathname === '/api/login') {
    const email = auth.normalizeEmail(body.email);
    if (!email) return deny(res, 400, 'Enter a valid email address.');
    const login = auth.newLogin();
    // Every answer below is the same for an address with an account and one
    // without: nothing here looks at the hosts table.
    const stored = await store.createLoginRequest({
      id: login.requestId,
      email,
      tokenHash: login.tokenHash,
      codeHash: login.codeHash,
      perEmail: auth.LOGINS_PER_EMAIL_PER_HOUR,
      perSite: auth.loginEmailsPerHour(),
      ref: auth.normalizeRef(body.ref),
      src: auth.normalizeSrc(body.src)
    });
    if (!stored) {
      await store.bumpUsage('mail:refused');
      return deny(res, 429, 'Too many sign-in emails. Try again in an hour.');
    }
    try {
      await mailer.sendLoginEmail({ to: email, link: login.link, code: login.code, requestId: login.requestId });
    } catch (e) {
      console.error(`Sign-in email failed: ${e.message}`);
      await store.bumpUsage('mail:sent', { failed: true });
      return deny(res, 502, 'The sign-in email could not be sent. Try again.');
    }
    // Off Vercel with no key the link went to the console, not through Resend.
    if (process.env.RESEND_API_KEY) await store.bumpUsage('mail:sent');
    return sendJSON(res, 200, { requestId: login.requestId });
  }

  // /api/login/verify. One answer for wrong, used, expired and out of tries.
  // Consent comes with the proof, never with the request for an email: whoever proves they own the
  // address is the one who ticked the box (decision 024).
  const proof = auth.loginProof(body);
  const consent = auth.loginConsent(body);
  const host = proof && (proof.tokenHash
    ? await store.useLoginToken(proof.tokenHash, consent)
    : await store.useLoginCode(proof.requestId, proof.codeHash, auth.MAX_CODE_TRIES, consent));
  if (!host) return deny(res, 401, 'That link or code is wrong or has expired.');
  await store.bumpUsage(proof.tokenHash ? 'login:link' : 'login:code');
  auth.setAccountCookie(res, req, host);
  return sendJSON(res, 200, { authRequired: true, host: true, mode, email: host.email });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A started board whose score comes from a feed or a simulation: the score is merged on read, and
// the row is written only when a quarter newly completes. A write that loses to a newer document
// is dropped: the next read finds the same quarter still unfilled and tries again, and the
// response is built from the newer document.
async function readMerged(game, writeOpts) {
  let merged = await mergeScore(game);
  if (merged.filled.length || merged.resumed) {
    const saved = await store.updateGame(game.id, withRowLiveScore(merged.game, game), game.updatedAt || null, writeOpts);
    if (saved.ok) {
      merged = Object.assign({}, merged, { game: Object.assign(saved.game, { liveScore: merged.game.liveScore }) });
    } else if (saved.game) {
      // Someone wrote first. Answer from their document (no slate refresh).
      merged = mergesScore(saved.game) ? await mergeScore(saved.game, { readOnly: true }) : { game: saved.game, feed: null };
    }
  }
  return merged.feed ? Object.assign(merged.game, { liveFeed: merged.feed }) : merged.game;
}

// Is this board's score merged on read?
function mergesScore(game) {
  return game.status === 'started' && GameLogic.scoringMode(game) !== 'manual';
}

function mergeScore(game, opts) {
  return GameLogic.scoringMode(game) === 'simulation' ? mergeSimulation(game) : mergeSlate(game, opts);
}

// A simulated score is a pure function of the clock and the plan drawn at lock time.
function mergeSimulation(game) {
  const g = JSON.parse(JSON.stringify(game));
  LiveScore.applySimulatedData(g);
  const filled = ['q1', 'q2', 'q3', 'final'].filter(q => GameLogic.hasResult((g.results || {})[q])
    && !GameLogic.hasResult((game.results || {})[q]));
  if (filled.length) GameLogic.syncStatus(g);
  return { game: g, feed: null, filled };
}

// The slate merged into a board ({ game, feed, filled }). A slate that cannot be read (for
// example migration 003 not applied yet) must not take the board down: it reads as "feed
// unavailable" and the host can still enter the score.
async function mergeSlate(game, opts) {
  try {
    return await Slate.readForGame(game, opts);
  } catch (e) {
    console.error(`Live slate read failed: ${e.message}`);
    return Object.assign({ filled: [] }, Slate.applyToGame(game, null, Date.now()));
  }
}

// The feed's score is merged on read and never stored; a host-entered (manual) one is, and so is
// a simulated one when its row is written anyway (it costs nothing and holds the final score).
// Returns `next` with the stored row's own liveScore in place of a feed one, except a host score
// the feed has just taken back (the merge dropped liveOverride): that one is cleared.
function withRowLiveScore(next, stored) {
  if (GameLogic.scoringMode(next) === 'simulation') return next;
  if (next.liveScore && !next.liveScore.manual) {
    const released = GameLogic.scoringMode(next) === 'live' && next.liveOverride !== true
      && !!(stored.liveScore && stored.liveScore.manual);
    return Object.assign({}, next, { liveScore: released || stored.liveScore === undefined ? null : stored.liveScore });
  }
  return next;
}

// A Live board's write response looks like its GET: the feed's score and status put back
// on the saved row, so the client keeps the score panel and the offline bar.
function liveResponse(saved, next, feed) {
  if (!feed) return saved;
  if (next.liveScore && !next.liveScore.manual) saved.liveScore = next.liveScore;
  saved.liveFeed = feed;
  return saved;
}

// The document a Live or Simulation board's write starts from: the stored row with its score
// merged (read only, no slate refresh), plus the feed status to hand back with the response.
async function liveBase(stored) {
  if (!mergesScore(stored)) return { game: stored, feed: null };
  const merged = await mergeScore(stored, { readOnly: true });
  return { game: merged.game, feed: merged.feed };
}

// The Live feed's own reading of a board's game for GameLogic.gameUnderWay: { state, at } from the slate
// (read only), whoever holds the score, or null when the feed is down or has not matched the game.
async function feedReading(stored) {
  if (GameLogic.scoringMode(stored) !== 'live' || stored.status !== 'started') return null;
  const probe = Object.assign({}, stored, { liveScore: null });
  delete probe.liveOverride;
  const r = await mergeSlate(probe, { readOnly: true });
  const live = r.game && r.game.liveScore;
  if (!r.feed || !r.feed.available || !r.feed.fetchedAt || !live || !live.state) return null;
  return { state: live.state, at: Date.parse(r.feed.fetchedAt) };
}

// The server's draw for the numbers (decision 026): never Math.random.
const serverPick = (n) => crypto.randomInt(n);

// The context every settings rule is judged in (decision 026): the server's clock, its draw and its team list.
async function settingsContext(stored) {
  return {
    now: Date.now(),
    feed: await feedReading(stored),
    pick: serverPick,
    teamKey: (name, league) => { const m = TeamData.findTeamMeta(name, league); return m ? m.abbr : null; }
  };
}

const TV_TOKEN_RE = /^[A-Za-z0-9_-]{43,128}$/;
const GAME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The pairing's owner: the caller's account id, null when auth is off (caller.all).
const tvOwner = (caller) => (caller.all ? null : caller.hostId);

// Returns false when `pathname` isn't a TV route.
async function handleTv(req, res, pathname, caller) {
  // The TV asks for a pairing. Anonymous by nature; the store caps how many wait.
  if (pathname === '/api/tv' && req.method === 'POST') {
    const token = crypto.randomBytes(32).toString('base64url');
    const code = await store.createTvPairing(auth.sha256(token));
    if (!code) return deny(res, 503, 'Too many TVs are waiting. Try again in a few minutes.');
    return sendJSON(res, 201, { code, token });
  }

  // How many TVs follow the caller's boards (Game Day uses it to decide on /follow).
  if (pathname === '/api/tv/mine' && req.method === 'GET') {
    if (await denyUnlessSignedIn(res, caller)) return;
    return sendJSON(res, 200, { count: await store.countTvs(tvOwner(caller)) });
  }

  if ((pathname === '/api/tv/pair' || pathname === '/api/tv/follow') && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req, MAX_OP_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    const gameId = body && typeof body.gameId === 'string' ? body.gameId.trim().toLowerCase() : '';
    if (!GAME_ID_RE.test(gameId)) return deny(res, 400, 'That is not a board.');
    const code = pathname === '/api/tv/pair' ? JoinCode.normalize(body.code) : null;
    if (pathname === '/api/tv/pair' && !code) return deny(res, 400, 'That is not a TV code. It has six letters and numbers.');
    if (await denyUnlessOwner(res, caller, gameId)) return true;
    // denyUnlessOwner skips the lookup for the one host (password and off modes).
    if (caller.all && !await store.getGame(gameId)) return deny(res, 404, 'Not found');
    if (pathname === '/api/tv/pair') {
      // One conditional write: an unknown, expired or already-paired code changes nothing.
      if (!await store.pairTv(code, gameId, tvOwner(caller))) {
        return deny(res, 404, 'That code is not waiting. It may have expired: look at the TV for a new one.');
      }
    } else {
      await store.followTv(tvOwner(caller), gameId);
    }
    return sendJSON(res, 200, { count: await store.countTvs(tvOwner(caller)) });
  }

  // The TV reads its own pairing; the token is the only key.
  const tvMatch = pathname.match(/^\/api\/tv\/([^/]+)$/);
  if (tvMatch && req.method === 'GET') {
    if (!TV_TOKEN_RE.test(tvMatch[1])) return deny(res, 404, 'Not found');
    const row = await store.getTvPairing(auth.sha256(tvMatch[1]));
    if (!row) return deny(res, 404, 'Not found');
    return sendJSON(res, 200, row.gameId ? { state: 'paired', gameId: row.gameId } : { state: 'waiting', code: row.code });
  }

  return false;
}

const MAX_HELPERS = 5;
const HELPER_CODE_SECONDS = 5 * 60;       // the QR code on the host's screen
const HELPER_LINK_SECONDS = 24 * 60 * 60; // the link the host texts

// Helpers (decision 025). Returns false when `pathname` isn't one of its routes. Without migration
// 010 only these routes fail.
async function handleHelpers(req, res, pathname, caller) {
  try {
    return await helperRoutes(req, res, pathname, caller);
  } catch (e) {
    if (!missingTable(e)) throw e;
    return deny(res, 503, 'Helpers are not set up on this server yet.');
  }
}

async function helperRoutes(req, res, pathname, caller) {
  // The phone spends its one-time code. One answer for wrong, used, expired, cancelled and ended.
  if (pathname === '/api/helper' && req.method === 'POST') {
    const mode = auth.authMode();
    if (mode === 'misconfigured') return denyUnlessClaimed(res, null);
    let body;
    try {
      body = await readBody(req, MAX_LOGIN_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    const tokenHash = auth.secretHash(body.token);
    const session = auth.newSecret();
    const helper = tokenHash && await store.useHelperToken({
      tokenHash, sessionHash: auth.sha256(session), accounts: mode === 'accounts'
    });
    if (!helper) return deny(res, 401, 'That code is wrong, used or expired. Ask the host for a new one.');
    auth.setHelperCookie(res, req, helper.gameId, session);
    // The helper did this, whatever else the phone is signed in as, so no caller is passed.
    await noteChange(null, helper.gameId, helper, () => `Helper ${helper.label} joined`);
    return sendJSON(res, 200, { gameId: helper.gameId });
  }

  // What this device may do on the board. Public; it names only the asking phone's own helper row.
  const roleMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/role$/i);
  if (roleMatch) {
    const id = roleMatch[1].toLowerCase();
    if (!GAME_ID_RE.test(id)) return deny(res, 404, 'Not found');
    if (req.method !== 'GET') return false;
    const helper = await helperOf(req, id);
    const body = { role: await isOwner(caller, id) ? 'host' : helper ? 'helper' : 'none' };
    if (helper) Object.assign(body, { label: helper.label, canScore: helper.canScore, canSquares: helper.canSquares });
    return sendJSON(res, 200, body);
  }

  // Recent changes (R39): the owner's alone, never a helper's.
  const changesMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/changes$/i);
  if (changesMatch) {
    const id = changesMatch[1].toLowerCase();
    if (!GAME_ID_RE.test(id)) return deny(res, 404, 'Not found');
    if (req.method !== 'GET') return false;
    if (await denyUnlessOwner(res, caller, id)) return true;
    return sendJSON(res, 200, { changes: await store.listChanges(id) });
  }

  const m = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/helpers(?:\/([0-9a-f-]{36})(\/code)?)?$/i);
  if (!m) return false;
  const id = m[1].toLowerCase();
  const helperId = m[2] ? m[2].toLowerCase() : null;
  const code = !!m[3];
  if (!GAME_ID_RE.test(id) || (helperId && !GAME_ID_RE.test(helperId))) return deny(res, 404, 'Not found');
  const allowed = code ? ['POST'] : helperId ? ['PATCH', 'DELETE'] : ['GET', 'POST'];
  if (!allowed.includes(req.method)) return false;
  if (await denyUnlessOwner(res, caller, id)) return true;
  const hostVersion = caller.all ? null : caller.sessionVersion;

  if (req.method === 'GET') return sendJSON(res, 200, { helpers: await store.listHelpers(id, hostVersion) });
  if (req.method === 'DELETE') {
    // Already gone is what the host asked for. The name is read first, for the change log.
    const gone = (await store.listHelpers(id, hostVersion)).find(h => h.id === helperId);
    if (await store.removeHelper({ gameId: id, id: helperId }) && gone) {
      await noteChange(caller, id, null, () => `Removed helper ${gone.label}`);
    }
    return sendJSON(res, 200, { helpers: await store.listHelpers(id, hostVersion) });
  }

  let body;
  try {
    body = await readBody(req, MAX_OP_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }

  if (req.method === 'PATCH') {
    if (typeof body.canScore !== 'boolean' || typeof body.canSquares !== 'boolean') return deny(res, 400, 'Choose the jobs.');
    const was = (await store.listHelpers(id, hostVersion)).find(h => h.id === helperId);
    const known = await store.setHelperJobs({ gameId: id, id: helperId, hostVersion, canScore: body.canScore, canSquares: body.canSquares });
    if (!known) return deny(res, 404, 'That helper was removed.');
    if (was && (was.canScore !== body.canScore || was.canSquares !== body.canSquares)) {
      await noteChange(caller, id, null, () => `Changed jobs of ${was.label}: ${Changes.jobsText(body)}`);
    }
    return sendJSON(res, 200, { helpers: await store.listHelpers(id, hostVersion) });
  }

  const game = await store.getGame(id);
  if (!game) return deny(res, 404, 'Not found');
  // The same rule the stores apply to a job (decision 025 section 7).
  if (game.status === 'finished' && Date.now() - Date.parse(game.updatedAt) >= 24 * 60 * 60 * 1000) {
    return deny(res, 409, 'This game is over, so it has no more helpers.');
  }
  const token = auth.newSecret();
  const tokenSeconds = body.link === true ? HELPER_LINK_SECONDS : HELPER_CODE_SECONDS;
  if (code) {
    const known = await store.newHelperCode({ gameId: id, id: helperId, hostVersion, tokenHash: auth.sha256(token), tokenSeconds });
    if (!known) return deny(res, 404, 'That helper was removed.');
    return sendJSON(res, 201, { id: helperId, token, expiresInSeconds: tokenSeconds });
  }
  const label = helperLabel(body.label);
  if (!label) return deny(res, 400, 'Give the helper a name of 1 to 10 letters.');
  const jobs = { canScore: body.canScore === true, canSquares: body.canSquares === true };
  if (!jobs.canScore && !jobs.canSquares) return deny(res, 400, 'Choose at least one job.');
  const made = await store.createHelper(Object.assign({
    gameId: id, hostVersion, label, tokenHash: auth.sha256(token), tokenSeconds, max: MAX_HELPERS
  }, jobs));
  if (!made) return deny(res, 409, `A board can have ${MAX_HELPERS} helpers. Remove one to add another.`);
  await noteChange(caller, id, null, () => `Added helper ${label} (${Changes.jobsText(jobs)})`);
  return sendJSON(res, 201, { id: made, token, expiresInSeconds: tokenSeconds });
}

// For the host's list (and later the log). It authorizes nothing and is always escaped. Null when
// it can't be one.
function helperLabel(raw) {
  if (typeof raw !== 'string' || raw.length > 100) return null;
  const label = raw.normalize('NFC').replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim();
  return label && Array.from(label).length <= 10 ? label : null;
}

const GUEST_TRIES = 8;

// Guest picks (R28, decision 019). Anyone with the board id may ask whether they hold a
// name (POST, which also hands out their device key); a device with a key may claim and
// release its own squares (PATCH). No accounts table is read, so all three auth modes behave
// alike. Returns false when `pathname` isn't one of its routes.
async function handleGuest(req, res, pathname, writeOpts) {
  const m = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/guest$/i);
  if (!m || (req.method !== 'POST' && req.method !== 'PATCH')) return false;
  if (auth.authMode() === 'misconfigured') return deny(res, 503, 'Sign-in is not set up on this server.');
  const id = m[1].toLowerCase();
  if (!GAME_ID_RE.test(id)) return deny(res, 404, 'Not found');

  if (req.method === 'POST') {
    // getGame applies a passed cutoff first, so a board that just locked answers 409.
    const game = await store.getGame(id);
    if (!game) return deny(res, 404, 'Not found');
    if (game.status !== 'picking' || !game.guestPick || game.guestPick.on !== true) {
      return deny(res, 409, 'Player picks are not open on this board.');
    }
    let key = auth.guestKey(req);
    if (!key) {
      key = auth.newSecret();
      auth.setGuestCookie(res, req, id, key);
    }
    return sendJSON(res, 200, { name: GameLogic.guestNameOf(game, auth.guestTag(id, key)) });
  }

  // 401 without authRequired: this must never open the host sign-in prompt.
  const key = auth.guestKey(req);
  if (!key) return deny(res, 401, 'This device has no pick key. Tap Pick squares first.');
  let op;
  try {
    op = await readBody(req, MAX_OP_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }
  const tag = auth.guestTag(id, key);
  let latest = null;
  for (let attempt = 0; attempt < GUEST_TRIES; attempt++) {
    // A short random wait so a crowd on one link does not retry in step.
    if (attempt) await sleep(20 + Math.floor(Math.random() * 100));
    const stored = await store.getGame(id);
    if (!stored) return deny(res, 404, 'Not found');
    const applied = GameLogic.applyGuestOp(stored, op, { tag, now: Date.now() });
    if (applied.error) {
      if (applied.code !== 'illegal') return sendJSON(res, 400, { error: applied.error });
      return sendJSON(res, 409, { error: applied.error, taken: applied.taken, game: stored });
    }
    if (!applied.changed) return sendJSON(res, 200, { game: stored, name: applied.name });
    const next = dropOwnerFields(applied.game);
    const invalid = GameLogic.validateGame(next);
    if (invalid) return sendJSON(res, 400, { error: invalid });
    const result = await store.updateGame(id, next, stored.updatedAt || null, writeOpts);
    if (result.ok) return sendJSON(res, 200, { game: result.game, name: applied.name });
    if (!result.game) return deny(res, 404, 'Not found');
    latest = result.game;
  }
  return sendJSON(res, 409, { error: 'Many people are picking right now. Try again.', conflict: true, game: latest });
}

// The host's color theme (decision 021). Reading a board's theme needs only the board id, like the
// board itself. A host's own theme is read and changed by that host alone, under a key taken from
// the session and never from the request. The database may be behind (migration 007 not applied):
// a read then answers the default, and a change says it could not be saved.
async function handleTheme(req, res, pathname, caller) {
  const shown = (theme) => (GameLogic.isTheme(theme) ? theme : GameLogic.THEMES[0]);
  const missing = missingTable;

  const m = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/theme$/i);
  if (m) {
    if (req.method !== 'GET') return deny(res, 405, 'Method not allowed');
    let row;
    try {
      row = await store.getGameTheme(m[1].toLowerCase(), { accounts: auth.authMode() === 'accounts' });
    } catch (e) {
      if (!missing(e)) throw e;
      row = { theme: null };
    }
    if (!row) return deny(res, 404, 'Not found');
    return sendJSON(res, 200, { theme: shown(row.theme) });
  }

  if (pathname !== '/api/theme') return false;
  if (req.method !== 'GET' && req.method !== 'PUT') return deny(res, 405, 'Method not allowed');
  if (await denyUnlessSignedIn(res, caller)) return;
  const key = caller.all ? 'site' : caller.hostId;

  if (req.method === 'GET') {
    let theme = null;
    try {
      theme = await store.getTheme(key);
    } catch (e) {
      if (!missing(e)) throw e;
    }
    return sendJSON(res, 200, { theme: shown(theme) });
  }

  let body;
  try {
    body = await readBody(req, MAX_OP_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }
  if (!body || !GameLogic.isTheme(body.theme)) return deny(res, 400, 'Choose one of the themes.');
  try {
    await store.setTheme(key, body.theme);
  } catch (e) {
    if (!missing(e)) throw e;
    return deny(res, 503, 'Themes are not set up on this server yet.');
  }
  return sendJSON(res, 200, { theme: body.theme });
}

// News about next season (R34): the signed-in host's own choice, accounts mode only.
async function handleNews(req, res, pathname, caller) {
  if (pathname !== '/api/news') return false;
  if (req.method !== 'GET' && req.method !== 'PUT') return deny(res, 405, 'Method not allowed');
  if (await denyUnlessSignedIn(res, caller)) return;
  if (caller.all) return deny(res, 404, 'Not found'); // no account to keep it on
  if (req.method === 'GET') return sendJSON(res, 200, { news: await store.getNews(caller.hostId) });
  let body;
  try {
    body = await readBody(req, MAX_OP_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }
  if (typeof body.news !== 'boolean') return deny(res, 400, 'Choose on or off.');
  await store.setNews(caller.hostId, body.news);
  return sendJSON(res, 200, { news: body.news });
}

// "Where did you hear about us?" (R45c, decision 027 section 5): the signed-in host's one answer, or
// `skip`. Accounts mode only; the first answer stands.
async function handleHeard(req, res, pathname, caller) {
  if (pathname !== '/api/heard') return false;
  if (req.method !== 'PUT') return deny(res, 405, 'Method not allowed');
  if (await denyUnlessSignedIn(res, caller)) return;
  if (caller.all) return deny(res, 404, 'Not found'); // no account to keep it on
  let body;
  try {
    body = await readBody(req, MAX_OP_BODY);
  } catch (e) {
    return denyBadBody(res, e);
  }
  const answer = auth.HEARD_ANSWERS.indexOf(body.answer) !== -1 ? body.answer : null;
  if (!answer) return deny(res, 400, 'Choose an answer or Skip.');
  let other = null;
  if (answer === 'other' && typeof body.other === 'string') {
    // Cut by characters, not UTF-16 units, so an emoji at the limit is never split in half.
    other = Array.from(body.other.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).slice(0, auth.HEARD_OTHER_MAX).join('').trim() || null;
  }
  await store.setHeard(caller.hostId, answer, other);
  return sendJSON(res, 200, { ok: true });
}

// The admin usage page (R45a, decision 027). Admins are accounts in ADMIN_EMAILS, signed in with a
// current session, in accounts mode only: password and off modes have no email to check, so nobody is
// an admin there. Every refusal is the same 403, signed in or not, so the route says nothing about
// who is an admin.
function adminEmails() {
  return String(process.env.ADMIN_EMAILS || '').split(',').map(e => auth.normalizeEmail(e)).filter(Boolean);
}

async function isAdmin(caller) {
  if (auth.authMode() !== 'accounts' || !caller || caller.all || !caller.hostId) return false;
  const allowed = adminEmails();
  if (!allowed.length) return false;
  const host = await store.getHost(caller.hostId);
  return !!host && host.sessionVersion === caller.sessionVersion && allowed.indexOf(auth.normalizeEmail(host.email)) !== -1;
}

// GET /api/admin/stats?range=7d|30d|season: counts only (lib/admin-stats.js). `&reveal=<host id>`
// answers that one host's full email instead, for the page's tap-to-show.
async function handleAdmin(req, res, pathname, query, caller) {
  if (pathname !== '/api/admin/stats') return false;
  if (req.method !== 'GET') return false;
  if (!await isAdmin(caller)) return deny(res, 403, 'Admins only.');
  const reveal = query.get('reveal');
  if (reveal !== null) {
    const email = await store.getHostEmail(reveal);
    return email ? sendJSON(res, 200, { email }) : deny(res, 404, 'Not found');
  }
  const range = AdminStats.RANGES.indexOf(query.get('range')) !== -1 ? query.get('range') : '7d';
  const now = Date.now();
  const since = AdminStats.rangeStart(range, now);
  const sinceIso = new Date(since).toISOString();
  const [facts, usage, outside] = await Promise.all([
    store.adminFacts({ since: sinceIso, now, etToday: AdminStats.etDate(now) }),
    // The month's mail count needs the whole month even on a 7-day range.
    store.listUsage(new Date(Math.min(since, Date.parse(new Date(now).toISOString().slice(0, 7) + '-01T00:00:00Z'))).toISOString().slice(0, 10)),
    // The Database and Hosting cards (R45c): read-only calls to Neon and Vercel, admins only.
    AdminServices.read(process.env, () => store.tableRows())
  ]);
  const inRange = usage.filter(r => r.day >= sinceIso.slice(0, 10) || r.key === 'mail:sent');
  const answer = AdminStats.build(facts, inRange, { range, now, since, refreshMs: Slate.REFRESH_MS });
  answer.database = { neon: outside.neon, tables: outside.tables };
  answer.hosting = { vercel: outside.vercel };
  return sendJSON(res, 200, answer);
}

async function handleApi(req, res, pathname, query) {
  if (auth.foreignOrigin(req)) return deny(res, 403, 'Cross-site request refused.');

  // Status check (R11). Plain: the function runs, no database. `?db=1` also asks the database,
  // which wakes a suspended Neon compute: use it by hand or from an alert, never on a timer.
  if (pathname === '/api/health' && req.method === 'GET') {
    const body = { ok: true, version: appVersion() };
    if (query && query.get('db') === '1') {
      const t0 = Date.now();
      try {
        await store.ping();
        body.db = 'ok';
        body.dbMs = Date.now() - t0;
      } catch (e) {
        console.error('health: database check failed:', e && e.message);
        return sendJSON(res, 503, { ok: false, version: body.version, db: 'down' });
      }
    }
    return sendJSON(res, 200, body);
  }

  const caller = auth.identify(req);
  // Accounts mode never creates a board by saving one (see store.js).
  const writeOpts = { mustExist: auth.authMode() === 'accounts' };

  if (await handleSession(req, res, pathname, caller) !== false) return;
  if (await handleTheme(req, res, pathname, caller) !== false) return;
  if (await handleNews(req, res, pathname, caller) !== false) return;
  if (await handleHeard(req, res, pathname, caller) !== false) return;
  if (await handleAdmin(req, res, pathname, query, caller) !== false) return;

  // Enumerating every game anyone ever created is the one endpoint that had
  // to close regardless of which access model won.
  if (pathname === '/api/games' && req.method === 'GET') {
    if (await denyUnlessSignedIn(res, caller)) return;
    return sendJSON(res, 200, await store.listGames(caller.all ? { all: true } : { ownerId: caller.hostId }));
  }

  // Feeds the "Games" picker on the New Game setup screen. It reads the shared
  // live slate (decision 001), so it costs no provider call of its own. null
  // distinctly means no feed has answered (502), vs. a real empty schedule
  // ([], 200) — the client shows different text for each.
  if (pathname === '/api/todays-games' && req.method === 'GET') {
    // Host-only: only the New Game setup screen uses it, and leaving it open
    // would publish a free score proxy on the deploy's shared IPs.
    if (await denyUnlessSignedIn(res, caller)) return;
    let games = null;
    try {
      games = await Slate.listGames(query.get('league'), query.get('date'));
    } catch (e) {
      console.error(`Live slate read failed: ${e.message}`);
    }
    if (games === null) return sendJSON(res, 502, { error: 'Score feed not available' });
    return sendJSON(res, 200, { games });
  }

  // TV pairing (R23). A TV holds a secret token and shows a short code; the host types
  // the code to point that TV at a board. Nothing here gives a TV a session, a cookie or
  // any way to write: the responses carry only `code`, `state` and `gameId`.
  if (pathname.startsWith('/api/tv')) {
    const handled = await handleTv(req, res, pathname, caller);
    if (handled !== false) return;
  }

  if (await handleHelpers(req, res, pathname, caller) !== false) return;

  if (await handleGuest(req, res, pathname, writeOpts) !== false) return;

  // A join code opens the guest view. Public, and a read capability exactly like
  // a game id (decisions 009, 012, 016): it names one board and authorizes
  // nothing but reading it.
  const joinMatch = pathname.match(/^\/api\/join\/([^/]+)$/);
  if (joinMatch && req.method === 'GET') {
    let raw = joinMatch[1];
    try { raw = decodeURIComponent(raw); } catch (e) { /* stays malformed */ }
    const code = JoinCode.normalize(raw);
    if (!code) return sendJSON(res, 400, { error: 'That is not a join code.' });
    const id = await store.getGameIdByJoinCode(code);
    if (!id) return sendJSON(res, 404, { error: 'Not found' });
    return sendJSON(res, 200, { id });
  }

  const gameMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})$/i);
  // Public by design: the id is the read capability. It's on the player QR
  // code and the TV deep link, so every guest holds it — which is exactly
  // why it authorizes reading one game and nothing else.
  if (gameMatch && req.method === 'GET') {
    const id = gameMatch[1].toLowerCase();
    const fresh = query.get('fresh') === '1';
    let game = await store.getGame(id);
    if (!game) return sendJSON(res, 404, { error: 'Not found' });

    // Boards made before join codes get one the first time their owner opens them. On the
    // uncached read only: the cached one is the same for every caller.
    if (fresh && !game.joinCode && await isOwner(caller, id)) {
      try {
        game.joinCode = await store.assignJoinCode(id) || undefined;
      } catch (e) {
        console.error(`Join code assignment failed: ${e.message}`);
      }
    }
    // A write in here hands back a document without a just-assigned code.
    const code = game.joinCode;
    if (mergesScore(game)) game = await readMerged(game, writeOpts);
    if (code) game.joinCode = code;
    return sendGameResponse(req, res, game, fresh);
  }

  if (gameMatch && req.method === 'DELETE') {
    if (await denyUnlessOwner(res, caller, gameMatch[1].toLowerCase())) return;
    const ok = await store.deleteGame(gameMatch[1].toLowerCase());
    if (!ok) return sendJSON(res, 404, { error: 'Not found' });
    return sendJSON(res, 200, { ok: true });
  }

  if (pathname === '/api/game' && req.method === 'POST') {
    if (await denyUnlessSignedIn(res, caller)) return;
    let body;
    try {
      body = await readBody(req, MAX_GAME_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    body.id = crypto.randomUUID();
    delete body.joinCode;
    delete body.changes;
    delete body.drawnAt; // the server's lock time (R46)
    // A board made already locked gets the server's numbers, never the browser's (decision 026).
    if (body.status === 'started' || body.status === 'finished') {
      delete body.simPlan;
      GameLogic.lockGame(body, { pick: serverPick, now: Date.now() });
      GameLogic.syncStatus(body);
    }
    const invalid = GameLogic.validateGame(body);
    if (invalid) return sendJSON(res, 400, { error: invalid });
    const game = await store.createGame(dropOwnerFields(body), caller.all ? null : caller.hostId);
    try {
      const code = await store.assignJoinCode(game.id);
      if (code) game.joinCode = code;
    } catch (e) {
      // The board exists; the first owner read assigns a code.
      console.error(`Join code assignment failed: ${e.message}`);
    }
    return sendJSON(res, 201, game);
  }

  // Host-only, and never a helper: a whole-document write can wipe the grid.
  if (gameMatch && req.method === 'PUT') {
    if (await denyUnlessOwner(res, caller, gameMatch[1].toLowerCase())) return;
    let body;
    try {
      body = await readBody(req, MAX_GAME_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJSON(res, 400, { error: 'Game must be an object.' });
    const clientUpdatedAt = body.updatedAt || null;
    // Lowercase ONCE, and use that same value as both the document's id and
    // the store key. The route regex is case-insensitive, and the two stores
    // disagree about what that means: Postgres normalizes a `uuid` column,
    // while the fs backend uses the string verbatim as a filename. Passing the
    // raw match here let an upper-case URL write `ABC….json` holding
    // `id: "abc…"` — one game with two identities, on a case-sensitive
    // filesystem two separate games.
    const id = gameMatch[1].toLowerCase();
    body.id = id;
    // Response-only and merged-on-read fields never go back into the row: the client
    // echoes the whole document it was shown. A host-entered score (manual) stays.
    delete body.liveFeed;
    delete body.joinCode;
    if (GameLogic.scoringMode(body) === 'live' && body.liveScore && !body.liveScore.manual) body.liveScore = null;

    // The guards of decision 026 section 4: a board that exists is judged against what is stored, and
    // a save needs the version it was made from. The write below stays conditional on that version.
    let doc = body;
    const stored = await store.getGame(id);
    if (stored) {
      const base = await liveBase(stored);
      const shown = () => liveResponse(dropOwnerFields(base.game), base.game, base.feed);
      if (stored.updatedAt && clientUpdatedAt !== stored.updatedAt) {
        return sendJSON(res, 409, { error: 'This game was changed on another device.', conflict: true, game: shown() });
      }
      const guarded = GameLogic.guardPut(base.game, body, await settingsContext(stored));
      if (guarded.error) return sendJSON(res, guarded.code === 'invalid' ? 400 : 409, { error: guarded.error, code: guarded.code, field: guarded.field, game: shown() });
      doc = guarded.game;
    } else {
      // A PUT that creates a board (password and off modes) is held to the POST rules.
      delete doc.changes;
      delete doc.drawnAt;
      if (doc.status === 'started' || doc.status === 'finished') {
        delete doc.simPlan;
        GameLogic.lockGame(doc, { pick: serverPick, now: Date.now() });
      }
    }
    GameLogic.syncStatus(doc);

    const invalid = GameLogic.validateGame(doc);
    if (invalid) return sendJSON(res, 400, { error: invalid });

    const result = await store.updateGame(id, dropOwnerFields(doc), clientUpdatedAt, writeOpts);
    if (!result.ok && !result.game && writeOpts.mustExist) return deny(res, 404, 'Not found');
    if (!result.ok) {
      return sendJSON(res, 409, {
        error: 'This game was changed on another device.',
        conflict: true,
        game: result.game
      });
    }
    return sendJSON(res, 200, result.game);
  }

  // Manual score entry. The body is an operation ({op:'add'|'set'|'end'|
  // 'final'|'undo'|'edit'|'draw'|'resume', ...}), not a document, so a tap on the phone never
  // rewrites the grid or collides with a square pick. The owner, or a helper
  // who keeps score on this board (decision 025).
  // The server reads the current document, applies the op through GameLogic
  // and writes with that document's own updatedAt; if another write lands in
  // between, it re-reads and applies the op again (bounded).
  const scoreMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/score$/i);
  if (scoreMatch && req.method === 'PATCH') {
    const allowed = await allowOwnerOrHelper(req, res, caller, scoreMatch[1].toLowerCase(), 'canScore');
    if (!allowed) return;
    let op;
    try {
      op = await readBody(req, MAX_OP_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    const id = scoreMatch[1].toLowerCase();
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await store.getGame(id);
      if (!stored) return sendJSON(res, 404, { error: 'Not found' });
      // A Live board's current score lives in the slate, so the host's tap starts from
      // that (read only: no refresh). Quarters the feed settled are filled in here and are
      // written with the tap, as the next read would have written them anyway.
      const base = await liveBase(stored);
      const current = base.game;
      // Only here is there a draw to make: the pick and its time never come from a browser.
      const applied = GameLogic.applyScoreOp(current, op, { pick: (n) => crypto.randomInt(n), now: Date.now() });
      if (applied.error) return sendJSON(res, applied.code === 'illegal' ? 409 : 400, { error: applied.error });
      const next = applied.game;
      GameLogic.syncStatus(next);
      const invalid = GameLogic.validateGame(next);
      if (invalid) return sendJSON(res, 400, { error: invalid });
      const result = await store.updateGame(id, withRowLiveScore(next, stored), current.updatedAt || null, writeOpts);
      if (result.ok) {
        await noteChange(caller, id, allowed.helper, () => Changes.scoreText(current, next, op));
        return sendJSON(res, 200, liveResponse(result.game, next, base.feed));
      }
    }
    return sendJSON(res, 409, { error: 'This game was changed on another device. Try again.', conflict: true });
  }

  // Payout tracking (R21, decision 015): {op:'paid'|'unpaid'|'settle', quarter}.
  // A record the host keeps; no money moves (decision 004). Host-only, and
  // applied to the current document with the same bounded retry as /score.
  const payoutMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/payout$/i);
  if (payoutMatch && req.method === 'PATCH') {
    if (await denyUnlessOwner(res, caller, payoutMatch[1].toLowerCase())) return;
    let op;
    try {
      op = await readBody(req, MAX_OP_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    const id = payoutMatch[1].toLowerCase();
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await store.getGame(id);
      if (!stored) return sendJSON(res, 404, { error: 'Not found' });
      // A Live board's settled quarters may still be only in the slate; pay against
      // what the host sees, and write those quarters with the mark (as /score does).
      const base = await liveBase(stored);
      const current = base.game;
      const applied = GameLogic.applyPayoutOp(current, op);
      if (applied.error) return sendJSON(res, applied.code === 'illegal' ? 409 : 400, { error: applied.error });
      const next = applied.game;
      GameLogic.syncStatus(next);
      const invalid = GameLogic.validateGame(next);
      if (invalid) return sendJSON(res, 400, { error: invalid });
      const result = await store.updateGame(id, withRowLiveScore(next, stored), current.updatedAt || null, writeOpts);
      if (result.ok) return sendJSON(res, 200, liveResponse(result.game, next, base.feed));
    }
    return sendJSON(res, 409, { error: 'This game was changed on another device. Try again.', conflict: true });
  }

  // Settings (R40, decision 026): {op:'lock'} or {op:'edit', set, saw, ack, marks}. The owner only, never a
  // helper. Every rule is judged in the document the write is conditional on, so a line crossed
  // between the read and the write is judged again on the retry.
  const settingsMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/settings$/i);
  if (settingsMatch && req.method === 'PATCH') {
    const id = settingsMatch[1].toLowerCase();
    if (await denyUnlessOwner(res, caller, id)) return;
    let op;
    try {
      op = await readBody(req, MAX_OP_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await store.getGame(id);
      if (!stored) return sendJSON(res, 404, { error: 'Not found' });
      const base = await liveBase(stored);
      const current = base.game;
      const applied = GameLogic.applySettingsOp(current, op, await settingsContext(stored));
      if (applied.error) {
        const out = { error: applied.error, code: applied.code };
        ['field', 'value', 'warnings', 'paidSquares'].forEach(k => { if (applied[k] !== undefined) out[k] = applied[k]; });
        if (applied.code !== 'invalid') out.game = liveResponse(dropOwnerFields(current), current, base.feed);
        if (applied.code === 'conflict') out.conflict = true;
        return sendJSON(res, applied.code === 'invalid' ? 400 : 409, out);
      }
      const next = dropOwnerFields(applied.game);
      if (!applied.changed) return sendJSON(res, 200, liveResponse(next, next, base.feed));
      GameLogic.syncStatus(next);
      const invalid = GameLogic.validateGame(next);
      if (invalid) return sendJSON(res, 400, { error: invalid });
      const result = await store.updateGame(id, withRowLiveScore(next, stored), current.updatedAt || null, writeOpts);
      if (result.ok) {
        await noteChange(caller, id, null, () => Changes.settingsText(current, next, op));
        return sendJSON(res, 200, liveResponse(result.game, next, base.feed));
      }
      if (!result.game) return sendJSON(res, 404, { error: 'Not found' });
    }
    return sendJSON(res, 409, { error: 'This game was changed on another device. Try again.', conflict: true });
  }

  // Squares manager (R38, decision 025): {op:'claim'|'removeUnpaid'|'paid'|'picks', ...}. The owner,
  // or a helper who manages squares on this board. Every rule is judged in the document the write is
  // conditional on, so a lock that lands in between refuses it. Tried as often as a guest's pick:
  // the board is filling while this is used.
  const squaresMatch = pathname.match(/^\/api\/game\/([0-9a-f-]{36})\/squares$/i);
  if (squaresMatch && req.method === 'PATCH') {
    const id = squaresMatch[1].toLowerCase();
    const allowed = await allowOwnerOrHelper(req, res, caller, id, 'canSquares');
    if (!allowed) return;
    let op;
    try {
      op = await readBody(req, MAX_OP_BODY);
    } catch (e) {
      return denyBadBody(res, e);
    }
    for (let attempt = 0; attempt < GUEST_TRIES; attempt++) {
      if (attempt) await sleep(20 + Math.floor(Math.random() * 100));
      const stored = await store.getGame(id);
      if (!stored) return sendJSON(res, 404, { error: 'Not found' });
      // A paid mark on a Live board keeps its score on screen, as /score and /payout do.
      const base = await liveBase(stored);
      const current = base.game;
      const applied = GameLogic.applySquaresOp(current, op, { now: Date.now() });
      if (applied.error) return sendJSON(res, applied.code === 'illegal' ? 409 : 400, { error: applied.error, taken: applied.taken });
      const next = dropOwnerFields(applied.game);
      if (!applied.changed) return sendJSON(res, 200, { game: base.feed ? Object.assign(next, { liveFeed: base.feed }) : next, name: applied.name });
      GameLogic.syncStatus(next);
      const invalid = GameLogic.validateGame(next);
      if (invalid) return sendJSON(res, 400, { error: invalid });
      const result = await store.updateGame(id, withRowLiveScore(next, stored), current.updatedAt || null, writeOpts);
      if (result.ok) {
        await noteChange(caller, id, allowed.helper, () => Changes.squaresText(current, next, op, applied.name));
        return sendJSON(res, 200, { game: liveResponse(result.game, next, base.feed), name: applied.name });
      }
      if (!result.game) return sendJSON(res, 404, { error: 'Not found' });
    }
    return sendJSON(res, 409, { error: 'Many people are changing this board right now. Try again.', conflict: true });
  }

  sendJSON(res, 404, { error: 'Not found' });
}

module.exports = { handleApi, sendJSON, readBody };
