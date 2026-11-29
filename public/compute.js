// Pure game logic shared by the browser app, the server (for auto-cutoff
// locking and request validation) and test.js. No DOM, no fs — keep it that way
// so it can be require()'d from Node and loaded with a <script> tag.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GameLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const QUARTERS = ['q1', 'q2', 'q3', 'final'];
  const QLABEL = { q1: 'Q1', q2: 'Q2', q3: 'Q3', final: 'FINAL' };
  const STATUSES = ['setup', 'picking', 'started', 'finished'];
  const LEAGUES = ['nfl', 'nba', 'other'];

  // Fisher-Yates. Do NOT replace with arr.sort(() => Math.random() - 0.5) —
  // that is not a uniform shuffle and visibly clusters auto-picked squares.
  // `pick(n)` (optional) returns a whole number from 0 to n - 1; the server passes crypto.randomInt.
  function shuffle(arr, pick) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = pick ? pick(i + 1) : Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function shuffledDigits(pick) {
    return shuffle([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], pick);
  }

  function emptyGrid() {
    return new Array(100).fill(null);
  }

  // The pot as actually collected: squares claimed times the price per square.
  function actualPotOf(game) {
    const filled = game.squares.filter(s => s).length;
    return filled * (parseFloat(game.squarePrice) || 0);
  }

  // The pot shown as "Total Pot" and used to settle the Final payout: a
  // manually-entered whole-dollar override if one is stored, otherwise the
  // actual collected total. Blanking the override (storing null) falls back
  // to the actual amount. Overrides are always whole dollars.
  function potOf(game) {
    const override = game.potOverride;
    if (override !== null && override !== undefined && override !== '') {
      const n = Math.round(Number(override));
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return actualPotOf(game);
  }

  function round2(n) {
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }

  // Payout amounts are always displayed as whole dollars (see money() in
  // ui.js), so rounding here must match that or Q1+Q2+Q3+Final won't add up
  // to the Total Pot shown on screen.
  function roundMoney(n) {
    return Math.round(n);
  }

  function findCol(game, digit) { return game.axisX ? game.axisX.indexOf(digit) : -1; }
  function findRow(game, digit) { return game.axisY ? game.axisY.indexOf(digit) : -1; }

  // Scores are entered as the actual (possibly multi-digit) score, but a
  // square's coordinates are only ever the ones digit of each team's score.
  function lastDigit(n) {
    return ((n % 10) + 10) % 10;
  }

  // Returns computed results per quarter + cell winner map { "row-col": [labels] }.
  //
  // Carry ("push") rules: an unclaimed square in Q1-Q3 rolls its payout into the
  // next quarter that actually resolves. A quarter with no score entered yet
  // displays base + carry (that is what it will pay if it is scored next) but
  // does NOT consume the carry — otherwise backfilling quarters out of order
  // would silently lose the rolled-over money.
  function computeGame(game) {
    const pot = potOf(game);
    const actualPot = actualPotOf(game);
    const basePct = game.payouts || { q1: 25, q2: 25, q3: 25, final: 25 };
    const cellLabels = {}; // key "r-c" -> array of quarter labels
    const out = {};
    let carry = 0;

    // Q1-Q3 always come from the system-calculated (actual) pot, never from a
    // manually-edited Total Pot — a shortage or overage on the edited figure
    // should only ever change what Final pays. Final is whatever is left of
    // the (possibly overridden) Total Pot after Q1-Q3, so all four displayed
    // amounts always sum to exactly the displayed Total Pot.
    const baseAmounts = {};
    let nonFinalSum = 0;
    ['q1', 'q2', 'q3'].forEach(q => {
      const amt = roundMoney(actualPot * (parseFloat(basePct[q]) || 0) / 100);
      baseAmounts[q] = amt;
      nonFinalSum += amt;
    });
    baseAmounts.final = roundMoney(pot) - nonFinalSum;

    QUARTERS.forEach(q => {
      const entry = (game.results && game.results[q]) || {};
      const baseAmount = baseAmounts[q];
      const amount = baseAmount + carry;
      const hasA = entry.a !== null && entry.a !== undefined && entry.a !== '';
      const hasB = entry.b !== null && entry.b !== undefined && entry.b !== '';
      const res = { amount, baseAmount, carryIn: carry, a: hasA ? Number(entry.a) : null, b: hasB ? Number(entry.b) : null, resolved: false, pushed: false, needsDraw: false, winnerName: null, row: null, col: null, autoResolved: false };

      if (hasA && hasB && game.axisX && game.axisY) {
        const row = findRow(game, lastDigit(res.a));
        const col = findCol(game, lastDigit(res.b));
        let winRow = row, winCol = col;
        let autoResolved = false;

        let cell = (row >= 0 && col >= 0) ? game.squares[row * 10 + col] : null;

        if (!cell && q === 'final') {
          // Use stored resolution if it matches the current digit pair; else needs manual re-draw via button.
          const key = `${row}-${col}`;
          const stored = entry.autoResolve;
          if (stored && stored.key === key && typeof stored.row === 'number') {
            winRow = stored.row;
            winCol = stored.col;
            cell = game.squares[winRow * 10 + winCol];
            autoResolved = true;
          } else {
            winRow = null; winCol = null; cell = null;
          }
        }

        if (cell) {
          res.resolved = true;
          res.winnerName = cell.name;
          res.row = winRow;
          res.col = winCol;
          res.autoResolved = autoResolved;
          const key = `${winRow}-${winCol}`;
          if (!cellLabels[key]) cellLabels[key] = [];
          cellLabels[key].push({ label: QLABEL[q], pushed: false });
          carry = 0;
        } else if (q === 'final') {
          res.needsDraw = (row >= 0 && col >= 0);
          res.row = row;
          res.col = col;
          carry = 0; // paid out to the drawn winner; nothing left to roll
        } else {
          res.resolved = true;
          res.pushed = true;
          res.row = row;
          res.col = col;
          carry = amount;
          if (row >= 0 && col >= 0) {
            const key = `${row}-${col}`;
            if (!cellLabels[key]) cellLabels[key] = [];
            cellLabels[key].push({ label: QLABEL[q], pushed: true });
          }
        }
      }
      // Pending quarter: leave `carry` untouched so it survives to whichever
      // quarter is scored next, even if quarters are filled in out of order.

      out[q] = res;
    });

    // A still-blank quarter only advertises the rolled-over money if no later
    // quarter has already collected it. Without this, scoring Q3 while Q2 is
    // blank leaves Q2 showing a rollover that has already been paid out.
    QUARTERS.forEach((q, i) => {
      const res = out[q];
      if (res.resolved || res.needsDraw || res.carryIn === 0) return;
      const collectedLater = QUARTERS.slice(i + 1).some(later => out[later].resolved || out[later].needsDraw);
      if (collectedLater) {
        res.carryIn = 0;
        res.amount = res.baseAmount;
      }
    });

    return { pot, results: out, cellLabels, unallocated: carry };
  }

  // Deltas covering every realistic next scoring play, per league, likeliest first (the
  // Live tab lists near squares in this order).
  // NFL: safety (2), field goal (3), touchdown without the kick (6), touchdown
  // with the kick (7). When going for two is the usual call (goesForTwo), a
  // touchdown plus the two-point try (8) takes the place of 7.
  // NBA: free throw (1), field goal (2), three (3).
  // Other: the sport is unknown, so no near squares, only the current winner.
  const NEAR_SCORE_DELTAS = { nfl: [7, 3, 6, 2], nba: [2, 1, 3], other: [] };

  // A Manual board whose host keeps every score (decision 031): the Live tab and the pulse follow
  // the host's running score. Scored only at quarter ends (the default), there is nothing to follow.
  function followsHostScore(game) {
    return scoringMode(game) === 'manual' && game.handScoring === 'every';
  }

  // The classic two-point chart: after a touchdown, a team trailing by 2, 5, 9 or 12, or
  // leading by 1 or 5, goes for two. Teams follow it mostly late, so it counts only from the
  // 4th quarter on (period 5+ is overtime); an unknown quarter counts as early.
  const GO_FOR_TWO_MARGINS = [-2, -5, -9, -12, 1, 5];
  // An offense this close to its own goal line (or closer) can give up a safety.
  const SAFETY_YARDS = 5;
  function goesForTwo(period, marginAfterTouchdown) {
    return typeof period === 'number' && period >= 4 && GO_FOR_TWO_MARGINS.includes(marginAfterTouchdown);
  }

  // The square that would win right now if the live/simulated score ended
  // exactly as-is, plus every square one probable score away for either
  // team. Used by the TV, Party View and Game Day boards and the Live tab to show where the game is heading
  // before a quarter (or the whole game) actually locks in — returns null
  // whenever there's no live feed in progress or no axis numbers yet.
  //
  // NFL, when the ESPN feed says more (liveScore.tryPending / .possession, 'a' or 'b'):
  //   a touchdown whose try is still to come: only that team's +1 square, or its +2
  //     square instead when the chart says go for two;
  //   a team with the ball: its field goal and touchdown squares (+7, +3, +6) are near; the other
  //     team's touchdown and safety squares (+7, +6, +2: a turnover returned, a safety) are dimKeys
  //     (shown dimmer), except the safety square is near when the offense is inside its own
  //     5-yard line (liveScore.ownYard <= SAFETY_YARDS). Neither side's impossible plays show:
  //     the offense cannot score 2 on a drive, the defense cannot kick a field goal.
  // Otherwise both teams' squares are near.
  function computeLiveHighlight(game) {
    if (!followsHostScore(game) && scoringMode(game) === 'manual') return null;
    const live = game.liveScore;
    if (!live || live.state !== 'in') return null;
    if (live.a === null || live.a === undefined || live.b === null || live.b === undefined) return null;
    if (!game.axisX || !game.axisY) return null;

    const liveRow = findRow(game, lastDigit(live.a));
    const liveCol = findCol(game, lastDigit(live.b));
    if (liveRow < 0 || liveCol < 0) return null;

    const winnerKey = `${liveRow}-${liveCol}`;
    const nearKeys = new Set();
    const dimKeys = new Set();
    // What lands on each near or dimmed square: key -> [{ side: 'a' | 'b', points, play }], so the
    // Live tab can say who to root for and for what. play is a code (playName words it).
    const reasons = new Map();
    const nfl = game.league === 'nfl';
    const score = { a: live.a, b: live.b };
    const other = side => (side === 'a' ? 'b' : 'a');
    // The square `delta` points away for one team, or null when the numbers miss it.
    const keyFor = (side, delta) => {
      if (side === 'a') {
        const row = findRow(game, lastDigit(live.a + delta));
        return row >= 0 ? `${row}-${liveCol}` : null;
      }
      const col = findCol(game, lastDigit(live.b + delta));
      return col >= 0 ? `${liveRow}-${col}` : null;
    };
    const add = (set, side, deltas, playOf) => deltas.forEach(d => {
      const key = keyFor(side, d);
      if (!key || key === winnerKey) return;
      set.add(key);
      const list = reasons.get(key) || [];
      if (!list.some(r => r.side === side && r.points === d)) list.push({ side, points: d, play: (playOf || scorePlay)(d) });
      reasons.set(key, list);
    });
    const scorePlay = d => (nfl
      ? ({ 2: 'safety', 3: 'fieldGoal', 6: 'touchdownNoKick', 7: 'touchdown', 8: 'touchdownTwo' })[d]
      : game.league === 'nba' ? ({ 1: 'freeThrow', 2: 'basket', 3: 'three' })[d] : null) || null;
    const deltasFor = side => {
      const base = NEAR_SCORE_DELTAS[game.league] || NEAR_SCORE_DELTAS.other;
      return nfl && goesForTwo(live.period, score[side] + 6 - score[other(side)]) ? base.map(d => (d === 7 ? 8 : d)) : base;
    };

    const pending = nfl && (live.tryPending === 'a' || live.tryPending === 'b') ? live.tryPending : null;
    const ball = nfl && (live.possession === 'a' || live.possession === 'b') ? live.possession : null;
    if (pending) {
      // The touchdown's 6 is already in the score.
      add(nearKeys, pending, goesForTwo(live.period, score[pending] - score[other(pending)]) ? [2] : [1],
        d => (d === 2 ? 'twoPointTry' : 'extraPoint'));
    } else if (ball) {
      const def = other(ball);
      const backedUp = typeof live.ownYard === 'number' && live.ownYard <= SAFETY_YARDS;
      add(nearKeys, ball, deltasFor(ball).filter(d => d !== 2));
      if (backedUp) add(nearKeys, def, [2]);
      add(dimKeys, def, deltasFor(def).filter(d => d !== 3 && !(backedUp && d === 2)));
      nearKeys.forEach(k => dimKeys.delete(k));
    } else {
      add(nearKeys, 'a', deltasFor('a'));
      add(nearKeys, 'b', deltasFor('b'));
    }

    // A square both near and dimmed stays near, with only its near reasons.
    dimKeys.forEach(k => { if (nearKeys.has(k)) dimKeys.delete(k); });
    return { winnerKey, nearKeys, dimKeys, reasons };
  }

  // A pushed quarter never actually pays anyone — its whole amount rolls
  // into whichever quarter is scored next (see the carry handling above), so
  // every place a quarter's payout figure is shown should read $0 for it
  // rather than the amount that's really just passing through.
  function payoutAmount(res) {
    return res.pushed ? 0 : res.amount;
  }

  // The two axis digits of the square randomly drawn to stand in for an
  // empty winning square (see "Randomly Draw Winner" on the board/phone) —
  // null unless this quarter's result was actually auto-resolved that way.
  // Distinct from the real final score, which is never touched by a draw.
  function drawnDigits(game, res) {
    if (!res || !res.autoResolved) return null;
    if (!game || !game.axisX || !game.axisY) return null;
    if (res.row === null || res.row === undefined || res.col === null || res.col === undefined) return null;
    return { y: game.axisY[res.row], x: game.axisX[res.col] };
  }

  // ---------- Payout tracking (R21) ----------
  // "Paid out" is a note the host keeps; the app never holds or moves money
  // (decision 004). game.paidOut[q] = { name, amount, at } records who the host
  // paid and how much. Whether that still holds is worked out here from the
  // current results, never stored: a score correction, a change to the pot or
  // an earlier quarter's carry that changes a paid quarter's winner or amount
  // turns it to 'needsSettling' until the host settles it (decision 015).
  //
  // States: pending (not scored), pushed (rolled forward, nothing to pay),
  // needsDraw (final on an empty square), unpaid, paid, needsSettling.
  function payoutStatus(game) {
    const results = computeGame(game).results;
    const paidOut = isRecord(game.paidOut) ? game.paidOut : {};
    const out = {};
    QUARTERS.forEach(q => {
      const r = results[q];
      const rec = isRecord(paidOut[q]) ? paidOut[q] : null;
      const payable = r.resolved && !r.pushed && !!r.winnerName;
      const s = {
        quarter: q, label: QLABEL[q],
        name: payable ? r.winnerName : null,
        amount: payable ? payoutAmount(r) : 0,
        paid: rec ? { name: rec.name, amount: rec.amount, at: rec.at || null } : null
      };
      if (payable) {
        if (!rec) s.state = 'unpaid';
        else s.state = (rec.name === s.name && rec.amount === s.amount) ? 'paid' : 'needsSettling';
      } else if (rec) s.state = 'needsSettling';
      else if (r.needsDraw) s.state = 'needsDraw';
      else if (r.pushed) s.state = 'pushed';
      else s.state = 'pending';
      out[q] = s;
    });
    return out;
  }

  // One payout operation, as a pure function like applyScoreOp: returns
  // { game } (a fresh copy) or { error, code } with code 'invalid' (HTTP 400)
  // or 'illegal' (HTTP 409).
  //   paid    unpaid -> paid: record the current winner and amount.
  //   unpaid  paid -> unpaid: undo a mark made by mistake.
  //   settle  needsSettling -> paid to the current winner, or no record when
  //           the quarter owes nothing now. The host has sorted it out off-app.
  function applyPayoutOp(game, op) {
    if (!isRecord(op)) return failure('invalid', 'Payout operation must be an object.');
    if (['paid', 'unpaid', 'settle'].indexOf(op.op) === -1) return failure('invalid', 'Unknown payout operation.');
    if (QUARTERS.indexOf(op.quarter) === -1) return failure('invalid', 'Quarter must be q1, q2, q3 or final.');
    // paid and settle carry the winner and amount the host was shown, so a
    // result that changed after the screen drew (a feed update, another
    // device) is refused instead of recorded against someone the host didn't pay.
    const marks = op.op !== 'unpaid';
    if (marks && (!(op.name === null || typeof op.name === 'string') || !isAmount(op.amount, 1e9))) {
      return failure('invalid', 'Say which winner and amount you paid.');
    }
    if (game.status !== 'started' && game.status !== 'finished') return failure('illegal', 'Payouts open once the board is locked.');

    const q = op.quarter;
    const label = QLABEL[q];
    const s = payoutStatus(game)[q];
    if (marks && (op.name !== s.name || op.amount !== s.amount)) {
      return failure('illegal', `${label} changed since your screen updated. Check it and try again.`);
    }
    const g = JSON.parse(JSON.stringify(game));
    if (!isRecord(g.paidOut)) g.paidOut = {};
    const record = () => { g.paidOut[q] = { name: s.name, amount: s.amount, at: new Date().toISOString() }; };

    if (op.op === 'paid') {
      if (s.state === 'paid') return failure('illegal', `${label} is already marked paid out.`);
      if (s.state === 'needsSettling') return failure('illegal', `${label} needs settling first.`);
      if (s.state !== 'unpaid') return failure('illegal', `${label} has no winner to pay yet.`);
      record();
    } else if (op.op === 'unpaid') {
      if (s.state !== 'paid') return failure('illegal', `${label} is not marked paid out.`);
      delete g.paidOut[q];
    } else {
      if (s.state !== 'needsSettling') return failure('illegal', `${label} does not need settling.`);
      if (s.name) record();
      else delete g.paidOut[q];
    }
    // An emptied record stays as {}: screens merge the saved game into theirs
    // with Object.assign, which would keep a stale paidOut if the key vanished.
    return { game: g };
  }

  // Labels of quarters marked paid out that `after` would turn to needs
  // settling: the UI warns with these before it saves a correction.
  function paidQuartersDisturbed(before, after) {
    const b = payoutStatus(before);
    const a = payoutStatus(after);
    return QUARTERS.filter(q => b[q].state === 'paid' && a[q].state === 'needsSettling').map(q => QLABEL[q]);
  }

  // The game-over "who to pay" list: one row per quarter with someone to pay
  // or a record to settle, totals per current winner, and what is still owed.
  function whoToPay(game) {
    const status = payoutStatus(game);
    const rows = QUARTERS.map(q => status[q]).filter(s => ['unpaid', 'paid', 'needsSettling'].indexOf(s.state) !== -1);
    const byName = new Map();
    let outstanding = 0;
    rows.forEach(r => {
      // The same winner already paid part of a changed amount owes only the
      // difference; below zero means they were paid too much.
      const samePerson = r.state === 'needsSettling' && r.paid && r.name && r.paid.name === r.name;
      const owed = r.state === 'paid' ? 0 : samePerson ? r.amount - r.paid.amount : r.amount;
      outstanding += owed;
      if (!r.name) return;
      const p = byName.get(r.name) || { name: r.name, total: 0, outstanding: 0 };
      p.total += r.amount;
      p.outstanding += owed;
      byName.set(r.name, p);
    });
    return {
      rows, people: Array.from(byName.values()), outstanding,
      needsSettling: rows.filter(r => r.state === 'needsSettling').length
    };
  }

  function invalidPaidOut(paidOut) {
    const bad = 'The paid-out record is not valid.';
    if (!isRecord(paidOut)) return bad;
    for (const q of Object.keys(paidOut)) {
      const r = paidOut[q];
      if (QUARTERS.indexOf(q) === -1 || !isRecord(r)) return bad;
      if (!isPlayerName(r.name) || !isAmount(r.amount, 1e9)) return bad;
      if (!isUnset(r.at) && !(typeof r.at === 'string' && DATETIME_RE.test(r.at))) return bad;
    }
    return null;
  }

  function isDigitPermutation(a) {
    if (!Array.isArray(a) || a.length !== 10) return false;
    const seen = new Set(a);
    if (seen.size !== 10) return false;
    return a.every(n => Number.isInteger(n) && n >= 0 && n <= 9);
  }

  // ---------- Field types ----------
  // Every guest's browser draws what a host saved, and hosts are strangers
  // (decision 012), so any field that reaches markup, a style or a lookup key
  // is held to the exact type the screens expect. The screens escape as well.
  const NUMBER_DRAWS = ['quick', 'animated'];
  // How the host keeps a Manual board's score (decision 031): only at quarter ends (the default),
  // or every score as it happens, which lets the Live tab and the pulse follow the host's score.
  const HAND_SCORINGS = ['quarters', 'every'];
  const PICK_MODES = ['manual', 'auto', 'both'];
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]{4,18}(Z|[+-]\d{2}:?\d{2})?$/;
  const ZONED_RE = /(Z|[+-]\d{2}:?\d{2})$/;
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const MAX_NAME = 40; // the form allows 10 plus a subscript
  const MAX_TEXT = 200;
  const MAX_PLAYERS = 500;
  const MAX_SIM_EVENTS = 200;

  const isUnset = v => v === undefined || v === null;
  const isRecord = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isColor = v => typeof v === 'string' && COLOR_RE.test(v);
  const isText = (v, max) => typeof v === 'string' && v.length <= max;
  const isAmount = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
  const isWhole = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;

  // Names double as keys of game.players, so one that every object already has
  // ("__proto__", "toString") would find something that is not a player.
  function isPlayerName(name) {
    return isText(name, MAX_NAME) && !!name.trim() && !(name in {});
  }

  function invalidPlayers(players) {
    if (!isRecord(players)) return 'Players must be an object.';
    const names = Object.keys(players);
    if (names.length > MAX_PLAYERS) return 'There are too many players.';
    for (const name of names) {
      if (name in {} || name.length > MAX_NAME) return 'A player name is not allowed.';
      const p = players[name];
      if (!isRecord(p)) return 'Each player must be an object.';
      if (p.paid !== undefined && typeof p.paid !== 'boolean') return 'A player can only be paid or unpaid.';
      if (!isUnset(p.color) && !isColor(p.color)) return 'A player color must be a hex color (e.g. #336699).';
      if (p.g !== undefined && !(typeof p.g === 'string' && GUEST_TAG_RE.test(p.g))) return 'A player guest tag is not valid.';
      if (p.paidSquares !== undefined && !isWhole(p.paidSquares, 100)) return 'A player paid-squares count must be a whole number from 0 to 100.';
    }
    return null;
  }

  // The host's switch for guest picks (decision 019 section 3). Exact keys and types:
  // the picking screen of every guest reads it.
  function invalidGuestPick(gp) {
    const bad = 'The guest-pick setting is not valid.';
    if (!isRecord(gp)) return bad;
    if (Object.keys(gp).some(k => ['on', 'max', 'liftAt', 'lifted'].indexOf(k) === -1)) return bad;
    if (typeof gp.on !== 'boolean' || typeof gp.lifted !== 'boolean') return bad;
    if (!Number.isInteger(gp.max) || gp.max < 1 || gp.max > 100) return bad;
    if (!isUnset(gp.liftAt)) {
      if (typeof gp.liftAt !== 'string' || !DATETIME_RE.test(gp.liftAt) || !ZONED_RE.test(gp.liftAt) || isNaN(Date.parse(gp.liftAt))) return bad;
    }
    return null;
  }

  function invalidResults(results) {
    if (!isRecord(results)) return 'Results must be an object.';
    for (const q of QUARTERS) {
      const entry = results[q];
      if (isUnset(entry)) continue;
      if (!isRecord(entry)) return `The ${QLABEL[q]} result must be an object.`;
      for (const side of ['a', 'b']) {
        const v = entry[side];
        if (!isUnset(v) && v !== '' && !isWhole(v, 9999)) return `${QLABEL[q]} scores must be whole numbers from 0 to 9999.`;
      }
      const draw = entry.autoResolve;
      if (isUnset(draw)) continue;
      if (!isRecord(draw) || typeof draw.key !== 'string' || !/^\d-\d$/.test(draw.key)
        || !isWhole(draw.row, 9) || !isWhole(draw.col, 9)
        || (!isUnset(draw.drawnAt) && !isAmount(draw.drawnAt, Number.MAX_SAFE_INTEGER))) return `The ${QLABEL[q]} drawn winner is not valid.`;
    }
    return null;
  }

  function invalidLiveScore(live) {
    if (!isRecord(live)) return 'The live score must be an object.';
    for (const side of ['a', 'b']) {
      if (!isUnset(live[side]) && !isWhole(live[side], 9999)) return 'Live scores must be whole numbers from 0 to 9999.';
    }
    if (!isUnset(live.period) && !isWhole(live.period, 99)) return 'The live score period must be a whole number.';
    for (const key of ['clock', 'state', 'statusName', 'updatedAt']) {
      if (!isUnset(live[key]) && !isText(live[key], 40)) return `The live score ${key} must be short text.`;
    }
    return null;
  }

  // The server adds these points up into liveScore (simLiveState) with no
  // second look, so a bad plan would become a bad score.
  function invalidSimPlan(plan) {
    const bad = 'The simulation plan is not valid.';
    if (!isRecord(plan) || !isText(plan.startedAt, 40) || isNaN(Date.parse(plan.startedAt))) return bad;
    if (!isUnset(plan.quarterMs) && !isAmount(plan.quarterMs, 24 * 60 * 60 * 1000)) return bad;
    if (!Array.isArray(plan.events) || plan.events.length > MAX_SIM_EVENTS) return bad;
    for (const e of plan.events) {
      if (!isRecord(e) || (e.team !== 'a' && e.team !== 'b') || !isAmount(e.atMs, Number.MAX_SAFE_INTEGER) || !isWhole(e.points, 99)) return bad;
    }
    return null;
  }

  // Server-side guard against a malformed client persisting a corrupt game.
  // Returns an error string, or null when the shape is acceptable.
  function validateGame(game) {
    if (!game || typeof game !== 'object' || Array.isArray(game)) return 'Game must be an object.';

    if (!game.gameDate || typeof game.gameDate !== 'string') return 'Game date is required.';
    if (!DATE_RE.test(game.gameDate)) return 'Game date must look like 2026-02-08.';

    for (const [key, label] of [['teamA', 'Team A'], ['teamB', 'Team B'], ['description', 'Description']]) {
      if (!isUnset(game[key]) && !isText(game[key], MAX_TEXT)) return `${label} must be ${MAX_TEXT} characters or fewer.`;
    }

    if (LEAGUES.indexOf(game.league) === -1) return `League must be one of: ${LEAGUES.join(', ')}.`;
    // Checked in every league: the setup form shows these whatever the league.
    for (const [key, label] of [['teamAColor', 'Team A color'], ['teamBColor', 'Team B color']]) {
      if (!isUnset(game[key]) && game[key] !== '' && !isColor(game[key])) return `${label} must be a hex color (e.g. #336699).`;
    }

    if (!isAmount(game.squarePrice, 1e6)) return 'Square price must be a number from 0 to 1000000.';

    if (!isUnset(game.potOverride) && !isWhole(game.potOverride, 1e9)) return 'Total pot must be a whole number of 0 or more.';

    if (!isUnset(game.pickMode) && PICK_MODES.indexOf(game.pickMode) === -1) return `Pick mode must be one of: ${PICK_MODES.join(', ')}.`;
    if (!isUnset(game.numberDraw) && NUMBER_DRAWS.indexOf(game.numberDraw) === -1) return `Number draw must be one of: ${NUMBER_DRAWS.join(', ')}.`;
    if (!isUnset(game.handScoring) && HAND_SCORINGS.indexOf(game.handScoring) === -1) return `Score keeping must be one of: ${HAND_SCORINGS.join(', ')}.`;
    if (!isUnset(game.drawnAt) && !isWhole(game.drawnAt, Number.MAX_SAFE_INTEGER)) return 'The draw time is not valid.';
    for (const [key, label] of [['autoCutoffTime', 'Cutoff'], ['kickoffTime', 'Kickoff']]) {
      const v = game[key];
      if (!isUnset(v) && v !== '' && !(typeof v === 'string' && DATETIME_RE.test(v))) return `${label} must be a date and time.`;
    }

    if (!Array.isArray(game.squares) || game.squares.length !== 100) return 'Squares must be an array of exactly 100 entries.';
    for (const sq of game.squares) {
      if (sq === null) continue;
      if (typeof sq !== 'object' || Array.isArray(sq)) return 'Each square must be null or an object.';
      if (typeof sq.name !== 'string' || !sq.name.trim()) return 'Each claimed square must have a non-empty name.';
      if (!isPlayerName(sq.name)) return 'A player name is not allowed.';
      // When a guest claimed it, in whole seconds since 1970 (decision 019 section 6).
      if (sq.at !== undefined && !isWhole(sq.at, 1e11)) return 'A square claim time is not valid.';
    }

    if (!isRecord(game.payouts)) return 'Payouts are required.';
    let total = 0;
    for (const q of QUARTERS) {
      const v = game.payouts[q];
      if (!isAmount(v, 1000)) return `Payout for ${QLABEL[q]} must be a number of 0 or more.`;
      total += v;
    }
    if (Math.abs(total - 100) > 0.01) return `Quarterly payout percentages must total 100% (got ${total}%).`;

    if (game.scoring !== undefined && SCORING_MODES.indexOf(game.scoring) === -1) return `Scoring must be one of: ${SCORING_MODES.join(', ')}.`;

    if (STATUSES.indexOf(game.status) === -1) return `Status must be one of: ${STATUSES.join(', ')}.`;

    for (const axis of ['axisX', 'axisY']) {
      if (game[axis] === null || game[axis] === undefined) continue;
      if (!isDigitPermutation(game[axis])) return `${axis} must be a permutation of the digits 0-9.`;
    }
    if ((game.status === 'started' || game.status === 'finished') && (!game.axisX || !game.axisY)) return 'A started game must have both axis number rows generated.';

    return (game.results !== undefined && invalidResults(game.results))
      || (game.players !== undefined && invalidPlayers(game.players))
      || (!isUnset(game.liveScore) && invalidLiveScore(game.liveScore))
      || (!isUnset(game.simPlan) && invalidSimPlan(game.simPlan))
      || (!isUnset(game.paidOut) && invalidPaidOut(game.paidOut))
      || (!isUnset(game.guestPick) && invalidGuestPick(game.guestPick))
      || (!isUnset(game.changes) && invalidChanges(game.changes))
      || null;
  }

  // True when picking should be locked because the configured cutoff has passed.
  // autoCutoffTime is an instant with a zone (the setup form saves UTC). Boards saved
  // before that hold a bare local time; only the host's browser knows whose local time
  // it is, so the server (UTC on Vercel) must never lock from one. The picking screen
  // still does (issue #4).
  function cutoffPassed(game, now) {
    if (!game || game.status !== 'picking') return false;
    if (!game.autoCutoffEnabled || !game.autoCutoffTime) return false;
    if (!ZONED_RE.test(game.autoCutoffTime)) return false;
    const t = new Date(game.autoCutoffTime).getTime();
    if (isNaN(t)) return false;
    return (now === undefined ? Date.now() : now) >= t;
  }

  // Mutates `game` into a started game with freshly drawn axis numbers. When
  // the host has turned on Simulation Mode, this is also the moment the fake
  // "live game" begins — its whole trajectory is randomly generated right
  // here and replayed against the wall clock afterward (see simLiveState),
  // rather than re-rolled on every poll, so the score only ever moves forward.
  // Only the server calls this (decision 026): the lock operation, a lock sent by an old page's PUT
  // and the auto cutoff on read. `opts` = { pick, now } (both optional).
  function lockGame(game, opts) {
    const o = opts || {};
    game.axisX = shuffledDigits(o.pick);
    game.axisY = shuffledDigits(o.pick);
    game.status = 'started';
    game.drawnAt = typeof o.now === 'number' ? o.now : Date.now(); // the sync key for the animated reveal (R46)
    // Numbers drawn again after an unlock are shown to players, whichever path locks (the settings op,
    // the cutoff on read, an old page's PUT); a first lock writes nothing. Picking writes no changes,
    // so an unlock's entry is still the last one at the next lock (decision 026, section 5).
    const list = Array.isArray(game.changes) ? game.changes : [];
    const last = list[list.length - 1];
    if (last && last.kind === 'numbers' && last.to && last.to.axisX === null) {
      const at = new Date(typeof o.now === 'number' ? o.now : Date.now()).toISOString();
      game.changes = list.concat({ kind: 'numbers', from: { axisX: null, axisY: null }, to: { axisX: game.axisX, axisY: game.axisY }, at }).slice(-5);
    }
    if (game.simulation) {
      game.simPlan = buildSimPlan(o.now);
      game.liveScore = null;
    }
    return game;
  }

  // ---------- Simulation mode ----------
  // Emulates the shape of the ESPN live-feed polling (see server-livescore.js)
  // without any network access, for testing/demoing without a real game to
  // point at. Quarters are compressed to 2 real minutes each so a full "game"
  // plays out in 8 minutes.
  const SIM_QUARTER_MS = 2 * 60 * 1000;
  const SIM_QUARTERS = 4;
  const SIM_POINT_VALUES = [3, 6, 7, 7, 7, 8]; // FG, TD-no-XP, TD+XP (weighted), TD+2pt

  // Random scoring plays for each team, timestamped (ms offset from kickoff)
  // across the whole simulated game. Sorted so downstream cumulative sums can
  // just filter by offset.
  function buildSimPlan(now) {
    const totalMs = SIM_QUARTER_MS * SIM_QUARTERS;
    const events = [];
    ['a', 'b'].forEach(team => {
      const playCount = 3 + Math.floor(Math.random() * 5); // 3-7 scoring plays
      for (let i = 0; i < playCount; i++) {
        events.push({
          team,
          atMs: Math.floor(Math.random() * totalMs),
          points: SIM_POINT_VALUES[Math.floor(Math.random() * SIM_POINT_VALUES.length)]
        });
      }
    });
    events.sort((x, y) => x.atMs - y.atMs);
    return { startedAt: new Date(typeof now === 'number' ? now : Date.now()).toISOString(), quarterMs: SIM_QUARTER_MS, events };
  }

  function simEventsThrough(plan, team, ms) {
    return plan.events
      .filter(e => e.team === team && e.atMs <= ms)
      .reduce((sum, e) => sum + e.points, 0);
  }

  // Cumulative score for `team` at the end of `quarterNum` (1-4) — used to
  // backfill results.q1/q2/q3/final once that quarter is over.
  function simCumulativeThroughQuarter(plan, team, quarterNum) {
    const quarterMs = plan.quarterMs || SIM_QUARTER_MS;
    return simEventsThrough(plan, team, quarterNum * quarterMs);
  }

  // What ESPN's `situation` block gives a Live board (decision 030), derived from the plan
  // and the clock so it needs nothing stored:
  //   - a touchdown (6, 7 or 8 points; 6 is a failed try) shows as 6 first, with the try
  //     pending, for SIM_TRY_MS (never past the end of its quarter), then the try counts;
  //   - for SIM_KICKOFF_MS after any score nobody has the ball (ESPN sends no possession
  //     between a score and the kickoff);
  //   - otherwise drives alternate every SIM_DRIVE_MS: counted back from each score, the team
  //     that scores it has the ball on the last drive; after the last score, the other team
  //     gets the kickoff and drives alternate from there;
  //   - field position (ownYard, yards from the offense's own goal line): each drive starts at
  //     a spot drawn from its end time (2 to 34, so some start inside the 5) and moves steadily,
  //     to the end zone on a touchdown drive, to about the 30 on a field-goal drive, and about
  //     35 yards on a drive that ends without points.
  const SIM_TRY_MS = 8000;
  const SIM_KICKOFF_MS = 4000;
  const SIM_DRIVE_MS = 30000;
  // Where a drive starts (2-34 yards from the offense's own goal), fixed by when it ends.
  const simDriveStart = endMs => 2 + (Math.floor(endMs / 1000) * 37) % 33;
  const simYard = (start, toward, progress) => Math.round(start + (toward - start) * Math.min(1, Math.max(0, progress)));

  function simSituation(plan, ms) {
    const quarterMs = plan.quarterMs || SIM_QUARTER_MS;
    const events = plan.events;
    const other = t => (t === 'a' ? 'b' : 'a');
    // When a score is complete: a touchdown's try counts SIM_TRY_MS later, within its quarter.
    const doneAt = e => (e.points >= 6 ? Math.min(e.atMs + SIM_TRY_MS, (Math.floor(e.atMs / quarterMs) + 1) * quarterMs) : e.atMs);
    // A touchdown whose try has not counted yet: its extra points are held back from the score.
    for (const e of events) {
      if (e.points < 6 || e.atMs > ms) continue;
      if (ms < doneAt(e)) return { possession: null, tryPending: e.team, heldBack: { team: e.team, points: e.points - 6 } };
    }
    const past = events.filter(e => e.atMs <= ms);
    const last = past[past.length - 1];
    const lastScoreAt = last ? doneAt(last) : null;
    if (last && ms - lastScoreAt < SIM_KICKOFF_MS) return { possession: null, tryPending: null, heldBack: null };
    const next = events.find(e => e.atMs > ms);
    if (next) {
      const drivesBack = Math.floor((next.atMs - ms) / SIM_DRIVE_MS);
      const driveEnd = next.atMs - drivesBack * SIM_DRIVE_MS;
      const start = simDriveStart(driveEnd);
      const progress = 1 - (driveEnd - ms) / SIM_DRIVE_MS;
      const toward = drivesBack > 0 ? start + 35 : next.points >= 6 ? 100 : 70;
      return { possession: drivesBack % 2 === 0 ? next.team : other(next.team), ownYard: simYard(start, toward, progress), tryPending: null, heldBack: null };
    }
    const receiver = last ? other(last.team) : 'a';
    const from = lastScoreAt || 0;
    const drives = Math.floor((ms - from) / SIM_DRIVE_MS);
    const start = simDriveStart(from + (drives + 1) * SIM_DRIVE_MS);
    const progress = ((ms - from) % SIM_DRIVE_MS) / SIM_DRIVE_MS;
    return { possession: drives % 2 === 0 ? receiver : other(receiver), ownYard: simYard(start, start + 35, progress), tryPending: null, heldBack: null };
  }

  function formatClock(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // The simulated equivalent of an ESPN scoreboard "status" + current score,
  // computed purely from elapsed wall-clock time since kickoff so it needs no
  // stored counters and never goes backward.
  function simLiveState(plan, now) {
    const quarterMs = plan.quarterMs || SIM_QUARTER_MS;
    const totalMs = quarterMs * SIM_QUARTERS;
    const elapsed = Math.max(0, (now === undefined ? Date.now() : now) - new Date(plan.startedAt).getTime());
    const completed = elapsed >= totalMs;
    const cappedElapsed = Math.min(elapsed, totalMs);
    const q0 = completed ? SIM_QUARTERS - 1 : Math.min(SIM_QUARTERS - 1, Math.floor(elapsed / quarterMs));
    const msIntoQuarter = completed ? quarterMs : elapsed - q0 * quarterMs;
    const sit = completed ? null : simSituation(plan, cappedElapsed);
    const held = team => (sit && sit.heldBack && sit.heldBack.team === team ? sit.heldBack.points : 0);
    const out = {
      a: simEventsThrough(plan, 'a', cappedElapsed) - held('a'),
      b: simEventsThrough(plan, 'b', cappedElapsed) - held('b'),
      period: q0 + 1,
      clock: formatClock(quarterMs - msIntoQuarter),
      state: completed ? 'post' : 'in',
      completed
    };
    if (sit && sit.possession) {
      out.possession = sit.possession;
      if (typeof sit.ownYard === 'number') out.ownYard = sit.ownYard;
    }
    if (sit && sit.tryPending) out.tryPending = sit.tryPending;
    return out;
  }

  // Once a game is locked (started/finished), its status tracks whether the
  // final score has been entered — set automatically rather than by hand, so
  // clearing the final score puts the game back "in progress" on its own.
  function syncStatus(game) {
    if (game.status !== 'started' && game.status !== 'finished') return game;
    const f = (game.results && game.results.final) || {};
    const hasFinal = f.a !== null && f.a !== undefined && f.a !== '' && f.b !== null && f.b !== undefined && f.b !== '';
    game.status = hasFinal ? 'finished' : 'started';
    return game;
  }

  // ---------- Scoring mode and manual score entry ----------
  const SCORING_MODES = ['manual', 'live', 'simulation'];
  const MAX_SCORE = 999;
  const OT_PERIOD = 5;

  // The one place the legacy rule lives: a stored game with no `scoring`
  // reads as 'simulation' when game.simulation is set, else 'live', which is
  // what every board made before manual mode did.
  function scoringMode(game) {
    if (game && SCORING_MODES.indexOf(game.scoring) !== -1) return game.scoring;
    return game && game.simulation ? 'simulation' : 'live';
  }

  // True when the host can enter the score by hand: a Manual board, or a Live board whose
  // feed is down (the server marks the response with liveFeed.available === false) or
  // whose score the host already holds (liveOverride). The score panel shows on these.
  function manualEntry(game) {
    const mode = scoringMode(game);
    if (mode === 'manual') return true;
    return mode === 'live' && (game.liveOverride === true || !!(game.liveFeed && game.liveFeed.available === false));
  }

  function isScore(n) {
    return Number.isInteger(n) && n >= 0 && n <= MAX_SCORE;
  }

  function hasResult(entry) {
    return !!entry && entry.a !== null && entry.a !== undefined && entry.a !== ''
      && entry.b !== null && entry.b !== undefined && entry.b !== '';
  }

  function failure(code, error) { return { error, code }; }

  // The manual current score; a game nobody has tapped yet reads 0-0, Q1.
  function manualState(game) {
    const live = game.liveScore;
    // A Live board seeds the host's entry from the feed's last score. A feed numbers each
    // overtime as its own period (5, 6, ...); the host has one OT period, so cap it there.
    if (live && (live.manual || scoringMode(game) === 'live')) {
      return {
        a: Number.isFinite(live.a) ? live.a : 0, b: Number.isFinite(live.b) ? live.b : 0,
        period: Math.min(live.period || 1, OT_PERIOD)
      };
    }
    return { a: 0, b: 0, period: 1 };
  }

  // The label of the first ended quarter whose score the current score has
  // fallen below (a likely mis-tap), or null. The UI confirms before ending.
  function belowEndedQuarter(game) {
    const cur = manualState(game);
    for (const q of ['q1', 'q2', 'q3']) {
      const r = game.results && game.results[q];
      if (hasResult(r) && (cur.a < Number(r.a) || cur.b < Number(r.b))) return QLABEL[q];
    }
    return null;
  }

  // Takes a quarter's score off, keeping the final's stored draw.
  function clearScore(g, q) {
    const draw = g.results[q].autoResolve;
    if (draw) g.results[q] = { autoResolve: draw };
    else delete g.results[q];
  }

  function writeLive(g, s, extra) {
    g.liveScore = Object.assign({
      a: s.a, b: s.b, period: s.period, clock: '', state: 'in', completed: false,
      manual: true, updatedAt: new Date().toISOString()
    }, extra || {});
  }

  // What the 'undo' operation would undo right now: 'final', 'ot' (the start of overtime), the
  // newest ended quarter, or null.
  function undoTarget(game) {
    const results = (game && game.results) || {};
    if (hasResult(results.final)) return 'final';
    const s = manualState(game);
    if (s.period === OT_PERIOD) return 'ot';
    for (let n = Math.min(s.period - 1, 3); n >= 1; n--) if (hasResult(results['q' + n])) return 'q' + n;
    return null;
  }

  // `from` on an operation is what the screen was showing when it was tapped. A well-formed one
  // that no longer matches is refused, so a second device never ends the next quarter or types
  // over a score it has not seen. Optional: an operation without it is applied as it stands.
  function badFrom(op) {
    if (op.op === 'undo') return op.expect !== undefined && QUARTERS.concat('ot').indexOf(op.expect) === -1;
    if (op.from === undefined) return false;
    if (op.op === 'edit' && op.from === null) return false;
    if (!isRecord(op.from) || !isScore(op.from.a) || !isScore(op.from.b)) return true;
    return op.from.period !== undefined && !Number.isInteger(op.from.period);
  }
  const MOVED = 'The score changed on another device. Check it and try again.';

  // One manual-score operation, as a pure function: returns { game } (a fresh
  // copy; the input is never mutated) or { error, code } where code is
  // 'invalid' (malformed op, HTTP 400) or 'illegal' (not allowed in the
  // current state, HTTP 409). The server is the authority; the UI calls the
  // same function for optimistic display. Only the server passes `ctx`
  // ({ pick(n): index, now: ms }): 'draw' needs it, so no browser chooses a winner.
  function applyScoreOp(game, op, ctx) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return failure('invalid', 'Score operation must be an object.');
    const name = op.op;
    if (['add', 'set', 'end', 'final', 'undo', 'edit', 'draw', 'resume'].indexOf(name) === -1) return failure('invalid', 'Unknown score operation.');

    // Validate the body before looking at game state, so a bad request is 400
    // whatever state the game is in.
    if (name === 'add') {
      if (op.side !== 'a' && op.side !== 'b') return failure('invalid', 'Side must be "a" or "b".');
      if (!Number.isInteger(op.points) || Math.abs(op.points) > MAX_SCORE) return failure('invalid', 'Points must be a whole number.');
    }
    if (name === 'set' && (!isScore(op.a) || !isScore(op.b))) return failure('invalid', `Scores must be whole numbers from 0 to ${MAX_SCORE}.`);
    if (name === 'edit') {
      if (QUARTERS.indexOf(op.quarter) === -1) return failure('invalid', 'Quarter must be q1, q2, q3 or final.');
      // Both null clears the quarter (Live and Simulation boards only).
      const clears = op.a === null && op.b === null;
      if (!clears && (!isScore(op.a) || !isScore(op.b))) return failure('invalid', `Scores must be whole numbers from 0 to ${MAX_SCORE}.`);
    }
    if (badFrom(op)) return failure('invalid', 'The score this change was made from is not valid.');

    // Fixing a quarter and drawing the final's winner work on every board and never take a
    // Live board's score over from the feed.
    const anyBoard = name === 'edit' || name === 'draw';

    // A Live board takes the host's taps only once the host has chosen to enter the score
    // (decision 001 section 6): the op says so (override: true) or the board already
    // holds a host score (liveOverride). Resume hands the score back to the feed.
    const mode = scoringMode(game);
    const takeover = mode === 'live' && (op.override === true || game.liveOverride === true);
    if (name === 'resume') {
      if (mode !== 'live') return failure('illegal', 'This game does not use a live feed.');
    } else if (mode !== 'manual' && !takeover && !anyBoard) {
      return failure('illegal', 'This game does not use manual scoring.');
    }
    if (game.status !== 'started' && game.status !== 'finished') return failure('illegal', 'Scoring opens once the board is locked.');

    const g = JSON.parse(JSON.stringify(game));
    if (name === 'resume') {
      delete g.liveOverride;
      g.liveScore = null;
      return { game: g };
    }
    if (!g.results) g.results = {};
    const s = manualState(g);
    const finished = hasResult(g.results.final);
    const ended = (q) => hasResult(g.results[q]);

    if (name === 'edit') {
      const q = op.quarter;
      // On a Manual board the quarters and the period move together (End and Undo), so only an
      // ended one can be fixed. Anywhere else a quarter can also be filled in or cleared.
      if (mode === 'manual' && !ended(q)) return failure('illegal', `${QLABEL[q]} has not ended yet.`);
      if (mode === 'manual' && op.a === null) return failure('illegal', 'Use Undo to take back an ended quarter.');
      if (op.from !== undefined) {
        const was = ended(q) ? { a: Number(g.results[q].a), b: Number(g.results[q].b) } : null;
        if (!was !== !op.from || (was && (was.a !== op.from.a || was.b !== op.from.b))) return failure('illegal', MOVED);
      }
      // A stored draw is keyed by grid row-col, and computeGame ignores one
      // that no longer matches, so it stays, as it does for undo.
      if (op.a === null) {
        if (!g.results[q]) return failure('illegal', `${QLABEL[q]} has no score to clear.`);
        clearScore(g, q);
      } else {
        g.results[q] = Object.assign({}, g.results[q], { a: op.a, b: op.b });
      }
      syncStatus(g);
      // A score kept on the board (the host's, or a simulation's) follows the game over and back.
      const kept = g.liveScore && (g.liveScore.manual || mode === 'simulation');
      if (q === 'final' && kept && mode !== 'manual') {
        g.liveScore = Object.assign({}, g.liveScore, op.a === null ? { state: 'in', completed: false } : { state: 'post', completed: true });
      }
      return { game: g };
    }

    if (name === 'draw') {
      const fin = computeGame(g).results.final;
      if (!fin.needsDraw) return failure('illegal', 'The final does not need a draw.');
      const claimed = g.squares.map((sq, i) => (sq ? i : -1)).filter(i => i >= 0);
      if (!claimed.length) return failure('illegal', 'No squares are filled in, so there is no winner to draw.');
      if (!ctx || typeof ctx.pick !== 'function') return failure('illegal', 'The winner is drawn on the server.');
      const idx = claimed[ctx.pick(claimed.length)];
      g.results.final.autoResolve = { key: `${fin.row}-${fin.col}`, row: Math.floor(idx / 10), col: idx % 10, drawnAt: ctx.now };
      return { game: g };
    }

    if (op.from && (op.from.a !== s.a || op.from.b !== s.b || (op.from.period !== undefined && op.from.period !== s.period))) {
      return failure('illegal', MOVED);
    }

    // From here the host holds the score of a Live board: the feed no longer overwrites it.
    if (mode === 'live') g.liveOverride = true;

    if (name === 'undo') {
      const target = undoTarget(g);
      if (!target) return failure('illegal', 'Nothing has ended yet.');
      if (op.expect !== undefined && op.expect !== target) return failure('illegal', MOVED);
      if (target === 'final') {
        // A stored draw stays, so Undo then Final at the same score keeps the
        // drawn winner instead of re-rolling it.
        clearScore(g, 'final');
        syncStatus(g);
        writeLive(g, s);
      } else if (target === 'ot') {
        writeLive(g, Object.assign({}, s, { period: 4 }));
      } else {
        delete g.results[target];
        writeLive(g, Object.assign({}, s, { period: Number(target[1]) }));
      }
      return { game: g };
    }

    if (finished) return failure('illegal', 'The game is already final.');

    if (name === 'add') {
      const key = op.side;
      const next = Math.min(MAX_SCORE, Math.max(0, s[key] + op.points));
      writeLive(g, Object.assign({}, s, { [key]: next }));
      return { game: g };
    }
    if (name === 'set') {
      writeLive(g, Object.assign({}, s, { a: op.a, b: op.b }));
      return { game: g };
    }

    // end / final
    const finish = () => {
      g.results.final = Object.assign({}, g.results.final, { a: s.a, b: s.b });
      writeLive(g, s, { state: 'post', completed: true });
      syncStatus(g);
      return { game: g };
    };
    if (name === 'final') return finish();
    if (s.period <= 3) {
      g.results['q' + s.period] = Object.assign({}, g.results['q' + s.period], { a: s.a, b: s.b });
      writeLive(g, Object.assign({}, s, { period: s.period + 1 }));
      return { game: g };
    }
    if (s.period === 4 && s.a === s.b) {
      writeLive(g, Object.assign({}, s, { period: OT_PERIOD }));
      return { game: g };
    }
    return finish();
  }

  // The plays on the score pad (decision 025 section 6), in the order of its buttons.
  const SCORE_PLAYS = {
    nfl: [
      { label: 'Touchdown', word: 'touchdown', points: 6 },
      { label: 'Extra point', word: 'extra point', points: 1 },
      { label: 'Field goal', word: 'field goal', points: 3 },
      { label: '2-pt or safety', word: 'two points', points: 2 }
    ],
    nba: [
      { label: 'Free throw', word: 'free throw', points: 1 },
      { label: 'Basket', word: 'basket', points: 2 },
      { label: 'Three', word: 'three', points: 3 }
    ],
    other: [{ label: 'Point', word: 'point', points: 1 }]
  };
  const scorePlays = (league) => (hasOwn(SCORE_PLAYS, league) ? SCORE_PLAYS[league] : SCORE_PLAYS.other);

  // The op that undoes `op` after it was applied to `before` and gave `after` (both whole games),
  // or null when there is nothing to undo. An add is undone by the opposite add, for what it really
  // moved (a score clamped at 0 or 999 moved less than asked), so it is safe whatever happened since.
  // A typed score and a fixed quarter put the old numbers back, and an end or a final is undone by
  // the 'undo' op: those say what they expect to find and are refused if it changed. Taking a Live
  // board over, resume, undo and draw are not undone this way.
  function inverseScoreOp(op, before, after) {
    if (!op || typeof op !== 'object' || !before || !after) return null;
    const was = manualState(before);
    const is = manualState(after);
    if (op.op === 'add') {
      if (op.side !== 'a' && op.side !== 'b') return null;
      const moved = is[op.side] - was[op.side];
      return moved === 0 ? null : { op: 'add', side: op.side, points: -moved };
    }
    if (op.op === 'set') {
      if (was.a === is.a && was.b === is.b) return null;
      if (!before.liveOverride && after.liveOverride) return null;
      return { op: 'set', a: was.a, b: was.b, from: { a: is.a, b: is.b } };
    }
    if (op.op === 'edit') {
      const at = (game) => {
        const r = game.results && game.results[op.quarter];
        return hasResult(r) ? { a: Number(r.a), b: Number(r.b) } : null;
      };
      const old = at(before);
      const now = at(after);
      if (JSON.stringify(old) === JSON.stringify(now)) return null;
      return { op: 'edit', quarter: op.quarter, a: old ? old.a : null, b: old ? old.b : null, from: now };
    }
    if (op.op === 'end' || op.op === 'final') {
      const same = JSON.stringify(before.results || {}) === JSON.stringify(after.results || {})
        && JSON.stringify(was) === JSON.stringify(is);
      return same ? null : { op: 'undo', expect: undoTarget(after) };
    }
    return null;
  }

  // ---------- Player colors ----------
  // Bright, saturated colors chosen to stay readable as text against the
  // dark grid background (--panel2 #232e38) — no dim or near-black hues,
  // and nothing too close to the red used for the unpaid-square warning.
  const PLAYER_COLORS = [
    '#feca57', '#48dbfb', '#1dd1a1', '#a29bfe', '#ff9ff3', '#54a0ff',
    '#00d2d3', '#f368e0', '#ff9f43', '#10ac84', '#c56cf0', '#7bed9f',
    '#70a1ff', '#eccc68', '#ffdd59', '#34e7e4'
  ];

  // The color for a player just added to `players` (the entry is already in the map): the
  // first one nobody uses, else a repeat by count. The browser and the server share it.
  function pickPlayerColor(players) {
    const used = new Set(Object.values(players).map(p => p && p.color).filter(Boolean));
    return PLAYER_COLORS.find(c => !used.has(c)) || PLAYER_COLORS[Object.keys(players).length % PLAYER_COLORS.length];
  }

  // ---------- Guest picks (R28, decision 019) ----------
  // A guest claims and releases their own squares from one device. The device's key lives in
  // a cookie; the board holds only its tag (players[name].g). Everything here is pure: the
  // route reads the document, applies one op and writes it conditionally (decision 008).
  const GUEST_TAG_RE = /^[A-Za-z0-9_-]{22}$/;
  // Built on first use, never as literals: an old TV browser that can't parse \p would reject
  // this whole file. Only the server and a guest's phone ever run them.
  const guestRe = {};
  const uni = (source) => guestRe[source] || (guestRe[source] = new RegExp(source, 'gu'));
  const NAME_JUNK = "[^\\p{L}\\p{Nd} .'&-]|\\p{Default_Ignorable_Code_Point}"; // some letters are invisible
  const INVISIBLE = '\\p{Cf}|\\p{Default_Ignorable_Code_Point}';
  const MAX_GUEST_NAME = 10;
  const DEFAULT_GUEST_MAX = 5;
  const SUBSCRIPT_DIGITS_RE = /[₀-₉]/g;

  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const playerOf = (game, name) => (isRecord(game.players) && hasOwn(game.players, name) && isRecord(game.players[name]) ? game.players[name] : null);

  // How taken-ness is judged: ignoring case, spacing, width forms, invisible characters and
  // the host's ₁₂ suffix, so "ann", "Ann ₂" and "ＡＮＮ" are one name.
  function nameKey(name) {
    return String(name).replace(SUBSCRIPT_DIGITS_RE, '').normalize('NFKC').replace(uni(INVISIBLE), '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // R25: the host pastes "name, squares, optional unpaid|paid" lines and adds them all at once.
  // Pure: { rows: [{ line, name, count, paid }], errors: [{ line, message }], total, open }.
  // Only lines with no error are rows. `line` is 1-based over the pasted text (blank lines count);
  // an error about the whole list (does not fit) has line 0. Paid is the default.
  // A name that already has squares is refused, never merged: a merge would change what that
  // person owes. The caller re-runs this on the freshest board before saving.
  const PASTE_MAX_LINES = 100;
  function parsePlayerList(text, game) {
    const squares = (game && game.squares) || [];
    const baseKey = n => String(n).replace(/[₀-₉]+$/, '').toLowerCase();
    const held = Object.create(null);
    let open = 0;
    squares.forEach(sq => {
      if (!sq) { open++; return; }
      const k = baseKey(sq.name);
      held[k] = (held[k] || 0) + 1;
    });
    const out = { rows: [], errors: [], total: 0, open };
    const lines = String(text === undefined || text === null ? '' : text).split(/\r\n|\r|\n/);
    const seen = Object.create(null);
    let nonBlank = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = i + 1;
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      nonBlank++;
      if (nonBlank > PASTE_MAX_LINES) { out.errors.push({ line, message: `Too many lines. Paste ${PASTE_MAX_LINES} players at most.` }); break; }
      const err = message => { out.errors.push({ line, message }); };
      const tokens = trimmed.split(/[\t,\s]+/).filter(Boolean);
      let paid = true;
      const last = tokens[tokens.length - 1].toLowerCase();
      if (last === 'paid' || last === 'unpaid') { paid = last === 'paid'; tokens.pop(); }
      const countTok = tokens.length ? tokens[tokens.length - 1] : '';
      if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(countTok)) { err('Add the number of squares after the name.'); continue; }
      tokens.pop();
      if (!/^\d+$/.test(countTok) || Number(countTok) < 1 || Number(countTok) > 100) { err('The number of squares must be a whole number from 1 to 100.'); continue; }
      const name = tokens.join(' ');
      if (!name) { err('Add a name before the number.'); continue; }
      if (Array.from(name).length > 10) { err('Names can be 10 characters at most.'); continue; }
      if (!isPlayerName(name)) { err('That name is not allowed.'); continue; }
      const key = baseKey(name);
      if (seen[key]) { err(`${name} is already on line ${seen[key]}. List each person once.`); continue; }
      seen[key] = line;
      if (held[key]) { err(`${name} already has ${held[key]} square${held[key] === 1 ? '' : 's'}. Add more under One player.`); continue; }
      out.rows.push({ line, name, count: Number(countTok), paid });
      out.total += Number(countTok);
    }
    if (out.total > open) {
      out.errors.push({ line: 0, message: `That is ${out.total} squares and only ${open} ${open === 1 ? 'is' : 'are'} open.` });
    }
    return out;
  }

  // The typed name as it would be stored, or { error }. 1-10 code points after NFC; letters,
  // digits, space and . ' - & only (no control, invisible or subscript characters).
  function cleanGuestName(raw) {
    if (typeof raw !== 'string' || raw.length > 100) return { error: 'Type a name of 1 to 10 letters or digits.' };
    // Phones type a curly apostrophe.
    const name = raw.normalize('NFC').replace(/[‘’]/g, "'").replace(/^ +| +$/g, '').replace(/ {2,}/g, ' ');
    const length = Array.from(name).length;
    if (!length || length > MAX_GUEST_NAME || name.replace(uni(NAME_JUNK), '') !== name
      || name.search(uni('[\\p{L}\\p{Nd}]')) === -1 || !isPlayerName(name)) {
      return { error: 'Use 1 to 10 letters, digits, spaces or . \' - & in your name.' };
    }
    return { name };
  }

  // The name this device holds on the board: the one whose players entry carries its tag and
  // that still has a square. A name with no squares left is nobody's.
  function guestNameOf(game, tag) {
    if (typeof tag !== 'string' || !GUEST_TAG_RE.test(tag) || !isRecord(game.players) || !Array.isArray(game.squares)) return null;
    const holding = new Set(game.squares.filter(Boolean).map(s => s.name));
    for (const name of Object.keys(game.players)) {
      const p = game.players[name];
      if (isRecord(p) && p.g === tag && holding.has(name)) return name;
    }
    return null;
  }

  // How many squares one guest may hold right now, or Infinity. Judged at write time from the
  // server's clock: there is no timer (decision 007).
  function guestCap(game, now) {
    const gp = isRecord(game.guestPick) ? game.guestPick : {};
    if (gp.lifted === true) return Infinity;
    if (typeof gp.liftAt === 'string' && ZONED_RE.test(gp.liftAt)) {
      const t = Date.parse(gp.liftAt);
      if (!isNaN(t) && (now === undefined ? Date.now() : now) >= t) return Infinity;
    }
    return Number.isInteger(gp.max) && gp.max >= 1 ? gp.max : DEFAULT_GUEST_MAX;
  }

  function squaresOf(game, name) {
    const out = [];
    game.squares.forEach((s, i) => { if (s && s.name === name) out.push(i); });
    return out;
  }

  // How many of a name's squares the host has been paid for. A name marked paid is paid in
  // full; otherwise players[name].paidSquares says how many (decision 019 section 5).
  function paidSquareCount(game, name) {
    const count = squaresOf(game, name).length;
    const p = playerOf(game, name);
    if (p && p.paid) return count;
    return Math.min(p && isWhole(p.paidSquares, 100) ? p.paidSquares : 0, count);
  }

  // Indexes of the squares not paid for. Per name the oldest claims count as paid first
  // (a square with no claim time is the oldest, then by index).
  function unpaidSquares(game) {
    const byName = new Map();
    game.squares.forEach((s, i) => {
      if (!s) return;
      if (!byName.has(s.name)) byName.set(s.name, []);
      byName.get(s.name).push({ i, at: typeof s.at === 'number' ? s.at : -1 });
    });
    const out = new Set();
    byName.forEach((list, name) => {
      list.sort((a, b) => a.at - b.at || a.i - b.i);
      list.slice(paidSquareCount(game, name)).forEach(x => out.add(x.i));
    });
    return out;
  }

  // What each name holds and what is still owed for it: only the unpaid squares are charged
  // (decision 019 section 5). With no paidSquares anywhere this is count * price, as before.
  // { [name]: { count, paidCount, unpaidCount, owed, paid } }; `paid` means nothing is owed.
  function owedSummary(game) {
    const price = parseFloat(game.squarePrice) || 0;
    const out = Object.create(null);
    (game.squares || []).forEach(s => { if (s) out[s.name] = out[s.name] || { count: 0 }; if (s) out[s.name].count++; });
    Object.keys(out).forEach(name => {
      const o = out[name];
      o.paidCount = paidSquareCount(game, name);
      o.unpaidCount = o.count - o.paidCount;
      o.owed = o.unpaidCount * price;
      o.paid = o.unpaidCount === 0;
    });
    return out;
  }

  // The paid fields of a name after the host adds squares with Already paid ticked or
  // not: only the added squares become paid. { paid, paidSquares } where paidSquares is
  // undefined for none. `beforePaid` and `beforeCount` are read before the squares are added.
  function paidAfterAdd(beforePaid, beforeCount, added, ticked) {
    const total = beforeCount + added;
    const paid = Math.min(beforePaid + (ticked ? added : 0), total);
    if (paid >= total) return { paid: true, paidSquares: undefined };
    return { paid: false, paidSquares: paid > 0 ? paid : undefined };
  }

  // The color themes a host can choose (decision 021); the first is the default. The colors are in
  // styles.css, under [data-theme].
  const THEMES = ['classic', 'cyan', 'blue', 'slate', 'indigo', 'emerald'];
  const isTheme = (id) => typeof id === 'string' && THEMES.indexOf(id) >= 0;

  // The host's own word on how many of a name's squares are paid for (0 to all of them). Returns
  // false, and changes nothing, for a name with no squares or a number that does not fit.
  function setPaidCount(game, name, n) {
    const count = squaresOf(game, name).length;
    if (!count || !isWhole(n, count)) return false;
    writePaid(game, name, n, count);
    return true;
  }

  // Paid in full is `paid` alone; `paidSquares` is there only for a part-paid name.
  function writePaid(game, name, n, count) {
    const next = Object.assign({}, playerOf(game, name), { paid: n >= count });
    if (n > 0 && n < count) next.paidSquares = n; else delete next.paidSquares;
    game.players[name] = next;
  }

  // The one way the host puts squares under a name: stamps the time (`at`, epoch seconds) and
  // charges right. Already paid (`ticked`) speaks only for the squares added here, for every name
  // (decision 020). A name with no squares yet starts clean: an old phone's tag or an old paid
  // mark must not come with it. The caller gives the name its color.
  function hostAddSquares(game, name, indexes, ticked, at) {
    if (!game.players) game.players = {};
    const beforeCount = squaresOf(game, name).length;
    const beforePaid = paidSquareCount(game, name);
    const p = playerOf(game, name);
    if (!beforeCount && p) {
      const clean = Object.assign({}, p, { paid: false });
      delete clean.g;
      delete clean.paidSquares;
      game.players[name] = clean;
    }
    indexes.forEach(i => { game.squares[i] = { name, at }; });
    const count = squaresOf(game, name).length;
    const r = paidAfterAdd(beforePaid, beforeCount, count - beforeCount, !!ticked);
    writePaid(game, name, r.paid ? count : r.paidSquares || 0, count);
  }

  // A name left with no squares must not keep its players entry: its tag would give an old
  // phone the squares someone types under that name later.
  function pruneEmptyPlayers(game) {
    if (!isRecord(game.players)) return game;
    const holding = new Set((game.squares || []).filter(Boolean).map(s => s.name));
    Object.keys(game.players).forEach(n => { if (!holding.has(n)) delete game.players[n]; });
    return game;
  }

  // Squares a guest picked and has not paid for, and how many people hold them. A guest's
  // name is the one whose players entry carries a tag.
  function unpaidGuestPicks(game) {
    const unpaid = unpaidSquares(game);
    const squares = [];
    const people = new Set();
    game.squares.forEach((s, i) => {
      const p = s && playerOf(game, s.name);
      if (s && p && typeof p.g === 'string' && unpaid.has(i)) { squares.push(i); people.add(s.name); }
    });
    return { squares, people: people.size };
  }

  const validSquareList = (v) => Array.isArray(v) && v.length >= 1 && v.length <= 100
    && v.every(n => Number.isInteger(n) && n >= 0 && n <= 99) && new Set(v).size === v.length;

  // One guest operation. Returns { game, name, changed } (a fresh copy; the input is never
  // mutated; `name` is the name the device holds afterward, null for none) or
  // { error, code } with code 'invalid' (HTTP 400) or 'illegal' (409). A refusal over taken
  // squares also carries `taken`. ctx = { tag, now (ms), random (optional, for tests) }.
  //   claim   { name, squares }       all or nothing; one already yours counts as done
  //   claim   { name, count, have }   random open squares; `have` makes a retry safe
  //   release { squares }             own squares only, never below the paid ones
  // Only `squares` and `players` ever change.
  function applyGuestOp(game, op, ctx) {
    const c = ctx || {};
    const now = typeof c.now === 'number' ? c.now : Date.now();
    const random = typeof c.random === 'function' ? c.random : Math.random;
    const refuse = (error, extra) => Object.assign(failure('illegal', error), extra);

    if (!isRecord(op)) return failure('invalid', 'Pick operation must be an object.');
    if (op.op !== 'claim' && op.op !== 'release') return failure('invalid', 'Unknown pick operation.');
    if (typeof c.tag !== 'string' || !GUEST_TAG_RE.test(c.tag)) return failure('invalid', 'This device has no pick key.');
    const release = op.op === 'release';
    const bySquares = op.squares !== undefined;
    const byCount = op.count !== undefined;
    if (release && (!bySquares || byCount || op.have !== undefined)) return failure('invalid', 'Say which squares to release.');
    if (!release && bySquares === byCount) return failure('invalid', 'Pick squares, or a count of squares.');
    if (bySquares && !validSquareList(op.squares)) return failure('invalid', 'Pick from 1 to 100 different squares of the grid.');
    if (byCount && (!Number.isInteger(op.count) || op.count < 1 || op.count > 100 || !Number.isInteger(op.have) || op.have < 0 || op.have > 100)) {
      return failure('invalid', 'The count must be a whole number from 1 to 100.');
    }

    if (!game || game.status !== 'picking' || cutoffPassed(game, now)) return refuse('Picking is closed.');
    if (!isRecord(game.guestPick) || game.guestPick.on !== true) return refuse('The host has not opened picking to players.');
    if (!release) {
      const mode = game.pickMode || 'both';
      if (byCount && mode === 'manual') return refuse('This board is Manual Only: pick your squares one by one.');
      if (bySquares && mode === 'auto') return refuse('This board is Auto Only: ask for a number of squares.');
    }

    const g = JSON.parse(JSON.stringify(game));
    if (!isRecord(g.players)) g.players = {};
    const bound = guestNameOf(g, c.tag);
    const mine = bound ? squaresOf(g, bound) : [];

    if (release) {
      if (!bound) return refuse('You have no squares on this board.');
      const own = new Set(mine);
      const drop = op.squares.filter(i => g.squares[i] !== null);
      if (drop.some(i => !own.has(i))) return refuse('You can only release your own squares.');
      if (!drop.length) return { game: g, name: bound, changed: false };
      const left = mine.length - drop.length;
      if (left < paidSquareCount(g, bound)) return refuse('Those squares are paid for. Ask the host.');
      drop.forEach(i => { g.squares[i] = null; });
      if (left === 0) {
        delete g.players[bound];
        return { game: g, name: null, changed: true };
      }
      return { game: g, name: bound, changed: true };
    }

    // A claim: a bound device keeps its name whatever the op says.
    let name = bound;
    if (!name) {
      const clean = cleanGuestName(op.name);
      if (clean.error) return failure('invalid', clean.error);
      const key = nameKey(clean.name);
      if (g.squares.some(s => s && nameKey(s.name) === key)) return refuse('That name is taken. Add a last initial, or ask the host.');
      name = clean.name;
    }

    let fresh;
    if (bySquares) {
      const taken = op.squares.filter(i => g.squares[i] && g.squares[i].name !== name);
      if (taken.length) return refuse('Some of those squares were just taken.', { taken });
      fresh = op.squares.filter(i => g.squares[i] === null);
    } else {
      if (op.have !== mine.length) return refuse('Your squares changed since your screen updated. Check them and try again.');
      const open = [];
      g.squares.forEach((s, i) => { if (!s) open.push(i); });
      if (op.count > open.length) return refuse(open.length ? `Only ${open.length} squares are open.` : 'No squares are open.');
      for (let i = 0; i < op.count; i++) {
        const j = i + Math.floor(random() * (open.length - i));
        [open[i], open[j]] = [open[j], open[i]];
      }
      fresh = open.slice(0, op.count);
    }
    if (!fresh.length) return { game: g, name, changed: false };

    const cap = guestCap(g, now);
    if (mine.length + fresh.length > cap) {
      const room = Math.max(0, cap - mine.length);
      return refuse(`You can pick up to ${cap} squares. ${room ? `You have room for ${room} more.` : 'You have all of them.'}`);
    }

    const paidBefore = bound ? paidSquareCount(g, name) : 0;
    const at = Math.floor(now / 1000);
    fresh.forEach(i => { g.squares[i] = { name, at }; });
    if (bound) {
      // More squares than were paid for: the paid ones stay paid, the new ones are owed.
      const p = g.players[name];
      p.paid = false;
      if (paidBefore > 0) p.paidSquares = paidBefore; else delete p.paidSquares;
    } else {
      // A fresh entry. Nothing a name left behind (a mark, a count, a tag) carries over.
      Object.keys(g.players).forEach(n => { if (isRecord(g.players[n]) && g.players[n].g === c.tag) delete g.players[n]; });
      g.players[name] = { paid: false, g: c.tag };
      g.players[name].color = pickPlayerColor(g.players);
    }
    return { game: g, name, changed: true };
  }

  // ---------- Squares manager (R38, decision 025) ----------
  // One operation by the host's helper (or the host). Returns { game, name, changed } (a fresh copy;
  // the input is never mutated), with `removed` indexes for removeUnpaid, or { error, code } with code
  // 'invalid' (HTTP 400) or 'illegal' (409); a refusal over taken squares carries `taken`.
  // ctx = { now (ms), random (optional, for tests) }.
  //   claim        { name, squares, have }              all or nothing; all already theirs counts as done
  //   claim        { name, count, have }                random open squares
  //   removeUnpaid { name, have, unpaid }               exactly the squares not paid for
  //   paid         { name, paidSquares, have, was }     how many of their squares are paid for
  //   picks        { on, max }                          either one, or both
  // `have` is how many squares the screen shows for that name, `unpaid` and `was` how many of them are
  // unpaid and paid: anything else now is refused, so a retry or a stale screen never acts twice.
  // Everything but `paid` is before lock only. Only `squares`, `players` and `guestPick` ever change,
  // and whoever asks needs no name or square of their own.
  function applySquaresOp(game, op, ctx) {
    const c = ctx || {};
    const now = typeof c.now === 'number' ? c.now : Date.now();
    const random = typeof c.random === 'function' ? c.random : Math.random;
    const refuse = (error, extra) => Object.assign(failure('illegal', error), extra);
    const moved = 'This board changed since your screen updated. Check it and try again.';

    if (!isRecord(op)) return failure('invalid', 'Squares operation must be an object.');
    const known = ['claim', 'removeUnpaid', 'paid', 'picks'];
    if (known.indexOf(op.op) === -1) return failure('invalid', 'Unknown squares operation.');
    const bySquares = op.squares !== undefined;
    if (op.op === 'picks') {
      if (op.on === undefined && op.max === undefined) return failure('invalid', 'Say what to change.');
      if (op.on !== undefined && typeof op.on !== 'boolean') return failure('invalid', 'Player picks are on or off.');
      if (op.max !== undefined && (!Number.isInteger(op.max) || op.max < 1 || op.max > 100)) return failure('invalid', 'The limit must be a whole number from 1 to 100.');
    } else {
      if (typeof op.name !== 'string') return failure('invalid', 'Say who the squares are for.');
      if (!isWhole(op.have, 100)) return failure('invalid', 'Say how many squares they have.');
      if (op.op === 'claim') {
        if (bySquares === (op.count !== undefined)) return failure('invalid', 'Pick squares, or a count of squares.');
        if (bySquares && !validSquareList(op.squares)) return failure('invalid', 'Pick from 1 to 100 different squares of the grid.');
        if (!bySquares && (!isWhole(op.count, 100) || op.count < 1)) return failure('invalid', 'The count must be a whole number from 1 to 100.');
      }
      if (op.op === 'removeUnpaid' && (!isWhole(op.unpaid, 100) || op.unpaid < 1)) return failure('invalid', 'Say how many squares are not paid for.');
      if (op.op === 'paid' && (!isWhole(op.paidSquares, 100) || !isWhole(op.was, 100))) return failure('invalid', 'Say how many squares are paid for.');
    }

    if (!game || !Array.isArray(game.squares)) return refuse('That board is not ready.');
    if (op.op !== 'paid' && (game.status !== 'picking' || cutoffPassed(game, now))) {
      return refuse(game.status === 'setup' ? "Picking isn't open yet." : "The board is locked, so squares can't move. You can still mark people paid.");
    }

    const g = JSON.parse(JSON.stringify(game));
    if (!isRecord(g.players)) g.players = {};

    if (op.op === 'picks') {
      const before = Object.assign({ on: false, max: DEFAULT_GUEST_MAX, liftAt: null, lifted: false }, isRecord(g.guestPick) ? g.guestPick : null);
      g.guestPick = Object.assign({}, before);
      if (op.on !== undefined) g.guestPick.on = op.on;
      if (op.max !== undefined) g.guestPick.max = op.max;
      return { game: g, name: null, changed: g.guestPick.on !== before.on || g.guestPick.max !== before.max };
    }

    const held = squaresOf(g, op.name);

    if (op.op === 'paid') {
      if (!held.length || op.have !== held.length || op.paidSquares > held.length) return refuse(moved);
      const current = paidSquareCount(g, op.name);
      if (current === op.paidSquares) return { game: g, name: op.name, changed: false };
      if (current !== op.was) return refuse(moved);
      writePaid(g, op.name, op.paidSquares, held.length);
      return { game: g, name: op.name, changed: true };
    }

    if (op.op === 'removeUnpaid') {
      const unpaid = unpaidSquares(g);
      const drop = held.filter(i => unpaid.has(i));
      if (!drop.length || op.have !== held.length || op.unpaid !== drop.length) return refuse(moved);
      const left = held.length - drop.length;
      drop.forEach(i => { g.squares[i] = null; });
      if (left) writePaid(g, op.name, left, left); else delete g.players[op.name];
      return { game: g, name: op.name, changed: true, removed: drop };
    }

    const mode = g.pickMode || 'both';
    if (!bySquares && mode === 'manual') return refuse('This board is Manual Only: pick the squares one by one.');
    if (bySquares && mode === 'auto') return refuse('This board is Auto Only: add a number of squares.');

    // Someone already on the board, by exactly that name, or someone new whose name nobody could
    // mistake for theirs.
    let name = op.name;
    if (!held.length) {
      const clean = cleanGuestName(op.name);
      if (clean.error) return failure('invalid', clean.error);
      name = clean.name;
      const key = nameKey(name);
      const same = g.squares.find(s => s && s.name !== name && nameKey(s.name) === key);
      if (same) return refuse(`${same.name} already has squares. Choose ${same.name} to add to theirs, or add a last initial.`);
    }
    const mine = squaresOf(g, name);

    let fresh;
    if (bySquares) {
      const taken = op.squares.filter(i => g.squares[i] && g.squares[i].name !== name);
      if (taken.length) return refuse('Some of those squares were just taken.', { taken });
      fresh = op.squares.filter(i => g.squares[i] === null);
      if (!fresh.length) return { game: g, name, changed: false };
    }
    if (op.have !== mine.length) return refuse(op.have ? moved : `${name} already has squares. Choose ${name} to add to theirs, or add a last initial.`);
    if (!bySquares) {
      const open = [];
      g.squares.forEach((s, i) => { if (!s) open.push(i); });
      if (op.count > open.length) return refuse(!open.length ? 'No squares are open.' : open.length === 1 ? 'Only 1 square is open.' : `Only ${open.length} squares are open.`);
      for (let i = 0; i < op.count; i++) {
        const j = i + Math.floor(random() * (open.length - i));
        [open[i], open[j]] = [open[j], open[i]];
      }
      fresh = open.slice(0, op.count);
    }
    hostAddSquares(g, name, fresh, false, Math.floor(now / 1000));
    if (!g.players[name].color) g.players[name].color = pickPlayerColor(g.players);
    return { game: g, name, changed: true };
  }

  // ---------- Settings after the lock (R40, decision 026) ----------
  // Only the host edits a board's settings, and three lines close things off in order: the lock
  // (numbers drawn), the game starting, and the first quarter ending. The server judges every
  // save here, so a stale screen or an old cached page can't write past a line.

  const EDIT_FIELDS = ['description', 'teamA', 'teamB', 'teamAColor', 'teamBColor', 'swap', 'league', 'gameDate', 'kickoffTime',
    'autoCutoffEnabled', 'autoCutoffTime', 'squarePrice', 'payouts', 'potOverride', 'pickMode', 'numberDraw', 'guestPick', 'scoring', 'handScoring'];
  // What a whole-document PUT may not change once the board is locked: settings go through edit.
  const LOCKED_FIELDS = EDIT_FIELDS.filter(k => k !== 'swap').concat('simulation');
  const FIELD_LABEL = {
    description: 'The description', teamA: 'Team A', teamB: 'Team B', teamAColor: 'Team A color', teamBColor: 'Team B color',
    swap: 'Rows and columns', league: 'The league', gameDate: 'The date', kickoffTime: 'The kickoff', autoCutoffEnabled: 'Auto cutoff',
    autoCutoffTime: 'The cutoff time', squarePrice: 'The square price', payouts: 'The payout split', potOverride: 'Total pot',
    pickMode: 'Pick mode', numberDraw: 'Number draw', guestPick: 'Player picks', scoring: 'The scoring', handScoring: 'Score keeping', simulation: 'Simulation'
  };
  const QUARTER_WORDS = { q1: 'Q1', q2: 'Q2', q3: 'Q3', final: 'the Final' };
  const CHANGE_KINDS = ['price', 'payouts', 'pot', 'swap', 'teams', 'game', 'numbers'];
  const MAX_CHANGES = 5;

  // game.changes (section 7): what the host changed after the first lock, for players to see. The last
  // five, each { kind, from, to, at }, held to exact types like every field a guest's screen draws.
  function invalidChanges(changes) {
    const bad = 'The list of changes is not valid.';
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES) return bad;
    const keysAre = (v, keys) => Object.keys(v).sort().join() === keys;
    const pair = v => Array.isArray(v) && v.length === 2 && v.every(t => isText(t, MAX_TEXT));
    const split = v => isRecord(v) && keysAre(v, 'final,q1,q2,q3') && QUARTERS.every(q => isAmount(v[q], 1000));
    const linked = v => isRecord(v) && keysAre(v, 'gameDate,kickoffTime,league,teamA,teamB')
      && isText(v.teamA, MAX_TEXT) && isText(v.teamB, MAX_TEXT) && LEAGUES.indexOf(v.league) !== -1
      && typeof v.gameDate === 'string' && DATE_RE.test(v.gameDate)
      && (v.kickoffTime === null || (typeof v.kickoffTime === 'string' && DATETIME_RE.test(v.kickoffTime)));
    const axes = v => isRecord(v) && keysAre(v, 'axisX,axisY')
      && (v.axisX === null || isDigitPermutation(v.axisX)) && (v.axisY === null || isDigitPermutation(v.axisY));
    const types = { price: v => isAmount(v, 1e6), payouts: split, pot: v => isAmount(v, 1e9), swap: pair, teams: pair, game: linked, numbers: axes };
    for (const c of changes) {
      if (!isRecord(c) || !keysAre(c, 'at,from,kind,to') || CHANGE_KINDS.indexOf(c.kind) === -1) return bad;
      if (typeof c.at !== 'string' || !DATETIME_RE.test(c.at) || !ZONED_RE.test(c.at) || isNaN(Date.parse(c.at))) return bad;
      if (!types[c.kind](c.from) || !types[c.kind](c.to)) return bad;
    }
    return null;
  }

  // An instant the server can read (it has a zone), in ms, else null. A bare local time is only the
  // host's browser's to read, as with the cutoff.
  function zonedMs(v) {
    if (typeof v !== 'string' || !DATETIME_RE.test(v) || !ZONED_RE.test(v)) return null;
    const t = Date.parse(v);
    return isNaN(t) ? null : t;
  }

  // Line 3: the first quarter has ended, known from the document alone (a recorded result or a
  // paid-out record), once the caller has merged the slate.
  function firstQuarterEnded(game) {
    const results = isRecord(game.results) ? game.results : {};
    if (QUARTERS.some(q => hasResult(results[q]))) return true;
    const paid = isRecord(game.paidOut) ? game.paidOut : {};
    return QUARTERS.some(q => isRecord(paid[q]));
  }

  const pastNil = (s) => isRecord(s) && ((Number(s.a) || 0) > 0 || (Number(s.b) || 0) > 0 || (Number(s.period) || 1) > 1);

  // Line 2: has the real game started? Pure, worked out on each request, never stored (section 3).
  // `feed` is the Live feed's latest reading of this game, { state, at (ms), available }, or null when the
  // feed is down, stale or has not matched the game.
  function gameUnderWay(game, now, feed) {
    if (!game) return false;
    if (firstQuarterEnded(game)) return true;
    const mode = scoringMode(game);
    if (mode === 'simulation') return game.status === 'started' || game.status === 'finished';
    const t = typeof now === 'number' ? now : Date.now();
    const kick = zonedMs(game.kickoffTime);
    const kickoffPassed = kick !== null && t >= kick;
    if (mode === 'live') {
      const held = game.liveOverride === true || !!(game.liveScore && game.liveScore.manual);
      if (held && pastNil(game.liveScore)) return true;
      if (isRecord(feed) && feed.available !== false && typeof feed.state === 'string') {
        if (feed.state === 'in' || feed.state === 'break' || feed.state === 'post') return true;
        // "Not started" read after the kickoff time (a late start, a postponement) is believed.
        if (feed.state === 'pre' && kick !== null && typeof feed.at === 'number' && feed.at >= kick) return false;
      }
      return kickoffPassed;
    }
    return pastNil(game.liveScore) || kickoffPassed;
  }

  // 'picking' (setup too), 'locked' (before kickoff), 'underWay' or 'over'.
  function settingsStage(game, now, feed) {
    if (game.status === 'finished') return 'over';
    if (game.status !== 'started') return 'picking';
    return gameUnderWay(game, now, feed) ? 'underWay' : 'locked';
  }

  // A setting as it reads, so an echoed '' or a missing key is the same as its default.
  function settingOf(game, k) {
    const v = game[k];
    if (k === 'scoring') return scoringMode(game);
    if (k === 'simulation' || k === 'autoCutoffEnabled') return v === true;
    if (k === 'pickMode') return v || 'both';
    if (k === 'numberDraw') return v || 'quick';
    if (k === 'handScoring') return v || 'quarters';
    if (k === 'guestPick') return Object.assign({ on: false, max: DEFAULT_GUEST_MAX, liftAt: null, lifted: false }, isRecord(v) ? v : null);
    return v === undefined || v === '' ? null : v;
  }
  function canon(v) {
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    if (isRecord(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  const sameValue = (a, b) => canon(a) === canon(b);

  // A spelling fix (case, spaces, punctuation, or the same team by the server's team list) is not a
  // different team. `teamKey(name, league)` is optional.
  const teamNorm = (s) => String(s || '').toLowerCase().replace(uni('[^\\p{L}\\p{Nd}]'), '');
  function sameTeam(a, leagueA, b, leagueB, teamKey) {
    if (teamNorm(a) === teamNorm(b) && (teamNorm(a) || String(a || '').trim() === String(b || '').trim())) return true;
    if (typeof teamKey !== 'function') return false;
    const k = teamKey(a, leagueA);
    return !!k && k === teamKey(b, leagueB);
  }

  function paidSquaresTotal(game) {
    let n = 0;
    new Set((game.squares || []).filter(Boolean).map(s => s.name)).forEach(name => { n += paidSquareCount(game, name); });
    return n;
  }

  const dollars = (n) => (n < 0 ? '-' : '') + '$' + String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

  function lowestQuarter(game) {
    const res = computeGame(game).results;
    let low = null;
    QUARTERS.forEach(q => { if (!low || res[q].baseAmount < low.amount) low = { quarter: q, amount: res[q].baseAmount }; });
    return low;
  }

  // No save may make a quarter's amount negative. A board already below zero (saved before this
  // rule) may still be put right, so only a save that makes it worse is refused. Returns the words, or null.
  function negativeWords(before, after) {
    const a = lowestQuarter(after);
    if (a.amount >= 0 || a.amount >= lowestQuarter(before).amount) return null;
    const res = computeGame(after).results;
    const early = res.q1.baseAmount + res.q2.baseAmount + res.q3.baseAmount;
    return `That would make ${QUARTER_WORDS[a.quarter]} pay ${dollars(a.amount)}. The pot has to cover Q1 to Q3 (${dollars(early)}).`;
  }

  function changeEntries(before, after, changed, teamsDiffer, at) {
    const has = (k) => changed.indexOf(k) !== -1;
    const out = [];
    const four = (p) => ({ q1: p.q1, q2: p.q2, q3: p.q3, final: p.final });
    const teams = (g) => [String(g.teamA || ''), String(g.teamB || '')];
    if (has('squarePrice')) out.push({ kind: 'price', from: before.squarePrice, to: after.squarePrice, at });
    if (has('payouts')) out.push({ kind: 'payouts', from: four(before.payouts), to: four(after.payouts), at });
    if (has('potOverride')) out.push({ kind: 'pot', from: potOf(before), to: potOf(after), at });
    if (has('swap')) out.push({ kind: 'swap', from: teams(before), to: teams(after), at });
    if (scoringMode(before) === 'live') {
      if (teamsDiffer || has('league') || has('gameDate') || has('kickoffTime')) {
        const linked = (g) => ({ teamA: String(g.teamA || ''), teamB: String(g.teamB || ''), league: g.league, gameDate: g.gameDate, kickoffTime: g.kickoffTime || null });
        out.push({ kind: 'game', from: linked(before), to: linked(after), at });
      }
    } else if (teamsDiffer) {
      out.push({ kind: 'teams', from: teams(before), to: teams(after), at });
    }
    return out;
  }

  // One settings operation, as a pure function like applyScoreOp. Returns { game, warnings, changed }
  // (a fresh copy; the input is never mutated) or { error, code } where code is
  //   invalid   a malformed operation or value (HTTP 400)
  //   illegal   not allowed at this stage, or a quarter would go negative; `field` names it (409)
  //   conflict  a stored value differs from the one the host saw; `field` and its `value` now (409)
  //   unacked   warnings the host has not confirmed; `warnings` lists them all (409)
  //   marks     the price changes and someone is marked paid: keep or clear the marks; `paidSquares` (409)
  // ctx = { now (ms), feed (see gameUnderWay), pick(n) (the server's draw), teamKey(name, league) }.
  //   lock                                  the server draws the numbers (and plans a Simulation)
  //   edit { set, saw, ack, marks }         only the changed fields, each with the value the host saw
  //   unlock { ack }                        before the game starts: numbers thrown away, picking again (section 5)
  //   relink { game, ack }                  Live, the wrong game: the five linked fields, results cleared (section 5)
  function applySettingsOp(game, op, ctx) {
    const c = ctx || {};
    const now = typeof c.now === 'number' ? c.now : Date.now();
    if (!isRecord(op)) return failure('invalid', 'Settings operation must be an object.');
    if (op.op === 'lock') {
      if (Object.keys(op).length !== 1) return failure('invalid', 'A lock carries nothing else: the server draws the numbers.');
      if (!game || (game.status !== 'picking' && game.status !== 'setup')) return failure('illegal', 'This board is already locked.');
      const g = JSON.parse(JSON.stringify(game));
      lockGame(g, { pick: c.pick, now });
      return { game: g, warnings: [], changed: true };
    }
    if (op.op === 'unlock' || op.op === 'relink') {
      const keys = op.op === 'unlock' ? ['op', 'ack'] : ['op', 'game', 'ack'];
      if (Object.keys(op).some(k => keys.indexOf(k) === -1)) return failure('invalid', `${op.op === 'unlock' ? 'An unlock' : 'A wrong-game fix'} carries ${keys.slice(1).join(' and ')} only.`);
      if (op.ack !== undefined && !(Array.isArray(op.ack) && op.ack.length <= 20 && op.ack.every(a => typeof a === 'string'))) return failure('invalid', 'ack is a list of warnings.');
      return op.op === 'unlock' ? applyUnlock(game, op, c, now) : applyRelink(game, op, c, now);
    }
    if (op.op !== 'edit') return failure('invalid', 'Unknown settings operation.');
    return applyEdit(game, op, c, now);
  }

  const asked = (warnings, ack) => (warnings.some(w => (ack || []).indexOf(w.code) === -1)
    ? Object.assign(failure('unacked', 'Check these changes and confirm them.'), { warnings }) : null);

  // Unlock (section 5): only before the game starts. Squares, paid marks and picks stay; auto cutoff
  // goes off, or the next read would lock the board again. New numbers come at the next lock.
  function applyUnlock(game, op, c, now) {
    if (!game || game.status !== 'started') return failure('illegal', game && game.status === 'finished' ? 'The game is over, so the numbers stay.' : 'This board is not locked.');
    if (settingsStage(game, now, c.feed) !== 'locked') return failure('illegal', "The game has started, so the numbers can't be drawn again.");
    const words = ['The numbers will be reset and the board reopens for square selection. Squares already picked and paid marks stay. New numbers are drawn when you lock it again.'];
    if (game.autoCutoffEnabled === true) words.push('Auto cutoff is turned off: lock the board yourself when it is ready.');
    const stop = asked([{ code: 'unlock', field: null, text: words.join(' ') }], op.ack);
    if (stop) return stop;
    const g = JSON.parse(JSON.stringify(game));
    g.status = 'picking';
    g.axisX = null;
    g.axisY = null;
    delete g.drawnAt;
    g.autoCutoffEnabled = false;
    g.changes = (Array.isArray(game.changes) ? game.changes : [])
      .concat({ kind: 'numbers', from: { axisX: game.axisX, axisY: game.axisY }, to: { axisX: null, axisY: null }, at: new Date(now).toISOString() })
      .slice(-MAX_CHANGES);
    return { game: g, warnings: [], changed: true };
  }

  // Wrong game (section 5, Live): teams, league, date and kickoff together; the results, the score, a
  // host-held score and any drawn winner are cleared. Not with a quarter paid out, nor once final.
  const LINKED = ['teamA', 'teamB', 'league', 'gameDate', 'kickoffTime'];
  function applyRelink(game, op, c, now) {
    const to = op.game;
    if (!isRecord(to) || Object.keys(to).sort().join() !== LINKED.slice().sort().join()) return failure('invalid', `Say the game: ${LINKED.join(', ')}.`);
    if (!isText(to.teamA, MAX_TEXT) || !isText(to.teamB, MAX_TEXT) || !to.teamA.trim() || !to.teamB.trim()) return failure('invalid', 'Both teams need a name.');
    if (!game || !Array.isArray(game.squares)) return failure('illegal', 'That board is not ready.');
    const draft = Object.assign(JSON.parse(JSON.stringify(game)), to);
    const invalid = validateGame(draft);
    if (invalid) return failure('invalid', invalid);
    if (scoringMode(game) !== 'live') return failure('illegal', 'Wrong game is for a board that follows a live game.');
    if (game.status === 'finished') return failure('illegal', 'The game is over, so the live game is fixed.');
    if (game.status !== 'started') return failure('illegal', 'The board is still filling: change the game in Edit game.');
    const paid = isRecord(game.paidOut) ? game.paidOut : {};
    if (QUARTERS.some(q => isRecord(paid[q]))) return failure('illegal', 'A quarter is marked paid out, so the live game is fixed. Undo the payout first.');
    if (LINKED.every(k => sameValue(settingOf(to, k), settingOf(game, k)))) return { game: JSON.parse(JSON.stringify(game)), warnings: [], changed: false };

    const results = isRecord(game.results) ? game.results : {};
    const entered = QUARTERS.filter(q => hasResult(results[q])).map(q => QLABEL[q]);
    const words = [`The board follows ${to.teamA} @ ${to.teamB} instead.`];
    words.push(entered.length ? `Scores already in (${entered.join(', ')}) are cleared; the new game's score comes from the feed.` : "The new game's score comes from the feed.");
    const stop = asked([{ code: 'wrongGame', field: null, text: words.join(' ') }], op.ack);
    if (stop) return stop;

    const g = JSON.parse(JSON.stringify(game));
    LINKED.forEach(k => { g[k] = to[k]; });
    // As the form's game picker does: listed teams wear their own colors, and a description that
    // only named the old game follows the new one.
    g.teamAColor = null;
    g.teamBColor = null;
    if (game.description === `${game.teamA} @ ${game.teamB}`) g.description = `${to.teamA} @ ${to.teamB}`;
    g.results = {};
    g.liveScore = null;
    delete g.liveOverride;
    const linked = (x) => ({ teamA: String(x.teamA || ''), teamB: String(x.teamB || ''), league: x.league, gameDate: x.gameDate, kickoffTime: x.kickoffTime || null });
    g.changes = (Array.isArray(game.changes) ? game.changes : [])
      .concat({ kind: 'game', from: linked(game), to: linked(g), at: new Date(now).toISOString() }).slice(-MAX_CHANGES);
    return { game: g, warnings: [], changed: true };
  }

  function applyEdit(game, op, c, now) {
    const set = op.set;
    const saw = op.saw;
    if (Object.keys(op).some(k => ['op', 'set', 'saw', 'ack', 'marks'].indexOf(k) === -1)) return failure('invalid', 'An edit carries set, saw, ack and marks only.');
    if (!isRecord(set) || !Object.keys(set).length) return failure('invalid', 'Say what to change.');
    if (!isRecord(saw)) return failure('invalid', 'Say what your screen showed.');
    const unknown = Object.keys(set).find(k => EDIT_FIELDS.indexOf(k) === -1);
    if (unknown) return failure('invalid', `${unknown} can't be changed here.`);
    if (op.ack !== undefined && !(Array.isArray(op.ack) && op.ack.length <= 20 && op.ack.every(a => typeof a === 'string'))) return failure('invalid', 'ack is a list of warnings.');
    if (op.marks !== undefined && op.marks !== 'keep' && op.marks !== 'clear') return failure('invalid', 'Paid marks are kept or cleared.');
    const swap = set.swap !== undefined;
    if (swap && set.swap !== true) return failure('invalid', 'Swap is true, or left out.');
    if (swap && ['teamA', 'teamB', 'teamAColor', 'teamBColor'].some(k => k in set)) return failure('invalid', 'Swap the sides, or change the teams, not both at once.');
    if (!game || !Array.isArray(game.squares)) return failure('illegal', 'That board is not ready.');

    // Every value is held to the field's exact type before anything else is judged.
    const draft = JSON.parse(JSON.stringify(game));
    Object.keys(set).forEach(k => { if (k !== 'swap') draft[k] = set[k]; });
    const invalid = validateGame(draft);
    if (invalid) return failure('invalid', invalid);

    const changed = Object.keys(set).filter(k => k === 'swap' || !sameValue(settingOf(set, k), settingOf(game, k)));
    if (!changed.length) return { game: JSON.parse(JSON.stringify(game)), warnings: [], changed: false };

    for (const k of changed) {
      for (const seen of (k === 'swap' ? ['teamA', 'teamB'] : [k])) {
        if (!(seen in saw)) return failure('invalid', `Say what your screen showed for ${seen}.`);
        if (!sameValue(settingOf({ [seen]: saw[seen] }, seen), settingOf(game, seen))) {
          return Object.assign(failure('conflict', `${FIELD_LABEL[seen]} was changed on another device.`), { field: seen, value: settingOf(game, seen) });
        }
      }
    }

    const stage = settingsStage(game, now, c.feed);
    const picking = stage === 'picking';
    const line3 = firstQuarterEnded(game);
    const mode = scoringMode(game);
    const paidBefore = paidSquaresTotal(game);
    const has = (k) => changed.indexOf(k) !== -1;
    const differs = (side) => has(side) && !sameTeam(game[side], game.league, set[side], has('league') ? set.league : game.league, c.teamKey);
    const teamsDiffer = differs('teamA') || differs('teamB');
    const warnings = [];
    const warn = (code, field) => { if (!warnings.some(w => w.code === code)) warnings.push({ code, field }); return null; };
    const STARTED = 'The game has started';

    // Each changed field: null to save (perhaps with a warning), or the reason it is blocked.
    const liveGame = (k) => (picking ? null : stage === 'locked' ? warn('liveGame', k)
      : stage === 'over' ? 'The game is over, so the live game is fixed.' : `${STARTED}, so the live game can't change here.`);
    const rule = (k) => {
      switch (k) {
        case 'description': case 'teamAColor': case 'teamBColor': return null;
        case 'teamA': case 'teamB':
          if (!differs(k)) return null;
          return mode === 'live' ? liveGame(k) : picking ? null : warn('team', k);
        case 'league': case 'gameDate':
          return mode === 'live' ? liveGame(k) : null;
        case 'kickoffTime':
          if (mode === 'live') return liveGame(k);
          if (mode !== 'manual' || stage !== 'underWay') return null;
          return line3 || pastNil(game.liveScore) ? `${STARTED} and has a score, so the kickoff is fixed.` : warn('kickoff', k);
        case 'swap':
          return picking ? null : stage === 'locked' ? warn('swap', k) : "Rows and columns can't be swapped once the game starts.";
        case 'autoCutoffEnabled': case 'autoCutoffTime':
          if (!picking) return 'Auto cutoff is over once the board is locked.';
          return cutoffPassed(Object.assign({}, game, { autoCutoffEnabled: draft.autoCutoffEnabled, autoCutoffTime: draft.autoCutoffTime }), now) ? warn('cutoffPast', k) : null;
        case 'squarePrice': case 'payouts':
          if (picking) return paidBefore > 0 ? warn('money', k) : null;
          if (stage === 'over' || line3) return 'Price and payouts are fixed once a quarter has ended.';
          return warn('money', k);
        case 'potOverride':
          return picking ? 'Total pot is set once the board is locked.' : warn('pot', k);
        case 'numberDraw':
          return picking ? null : 'The number draw is set once the board is locked.';
        case 'pickMode': case 'guestPick':
          return picking ? null : 'Picks are closed once the board is locked.';
        case 'scoring': {
          const to = settingOf(set, 'scoring');
          if (picking) return null;
          if (to === 'simulation' || mode === 'simulation') return "Simulation can't be turned on or off once the board is locked.";
          if (stage === 'locked') return warn('scoring', k);
          if (stage === 'over') return 'The game is over, so the scoring is fixed.';
          // Under way, either direction warns. Live to Manual is the way out of a feed that is
          // wrong (the wrong game, stuck), and keeps the score as it stands.
          return warn('scoring', k);
        }
        case 'handScoring':
          // Any time: it changes only what screens show. A Manual board's setting only.
          return (has('scoring') ? settingOf(set, 'scoring') : mode) === 'manual' ? null : 'Score keeping is a Manual scoring setting.';
        default: return 'That field is not a setting.';
      }
    };
    for (const k of changed) {
      const blocked = rule(k);
      if (blocked) return Object.assign(failure('illegal', blocked), { field: k });
    }

    const g = JSON.parse(JSON.stringify(game));
    changed.forEach(k => { if (k !== 'swap') g[k] = JSON.parse(JSON.stringify(set[k])); });
    if (swap) {
      const put = (k, v) => { if (v === undefined) delete g[k]; else g[k] = v; };
      put('teamA', game.teamB); put('teamB', game.teamA);
      put('teamAColor', game.teamBColor); put('teamBColor', game.teamAColor);
    }
    if (has('scoring')) {
      g.simulation = g.scoring === 'simulation';
      if (g.scoring !== 'manual') delete g.handScoring; // a Manual setting only
      g.liveScore = null;
      delete g.liveOverride;
      // Live to Manual once the game is under way: the host's pad starts from the score as it stands.
      if (mode === 'live' && g.scoring === 'manual' && stage !== 'picking' && isRecord(game.liveScore) && pastNil(game.liveScore)) {
        const cur = manualState(game);
        g.liveScore = { a: cur.a, b: cur.b, period: cur.period, clock: '', state: 'in', manual: true };
      }
    }

    const negative = negativeWords(game, g);
    if (negative) return Object.assign(failure('illegal', negative), { field: ['potOverride', 'squarePrice', 'payouts'].find(has) || null });

    warnings.forEach(w => { w.text = warningText(w.code, game, g, paidBefore); });
    const ack = op.ack || [];
    if (warnings.some(w => ack.indexOf(w.code) === -1)) {
      return Object.assign(failure('unacked', 'Check these changes and confirm them.'), { warnings });
    }

    if (has('squarePrice') && paidBefore > 0) {
      if (!op.marks) {
        return Object.assign(failure('marks', `${paidBefore} square${paidBefore === 1 ? ' is' : 's are'} marked paid at ${dollars(game.squarePrice)}. Keep the marks and settle the difference, or clear them.`), { paidSquares: paidBefore });
      }
      if (op.marks === 'clear') {
        Object.keys(g.players || {}).forEach(n => {
          if (!isRecord(g.players[n])) return;
          g.players[n].paid = false;
          delete g.players[n].paidSquares;
        });
      }
    }

    if (!picking) {
      const entries = changeEntries(game, g, changed, teamsDiffer, new Date(now).toISOString());
      if (entries.length) g.changes = (Array.isArray(game.changes) ? game.changes : []).concat(entries).slice(-MAX_CHANGES);
    }
    return { game: g, warnings, changed: true };
  }

  function warningText(code, before, after, paidBefore) {
    switch (code) {
      case 'team': return 'A different team: scores already entered stay with that side of the board.';
      case 'liveGame': return 'This follows a different live game. Players see the change on the board.';
      case 'swap': return 'Swapping rows and columns changes what every square means.';
      case 'kickoff': return 'The game has started. Moving the kickoff can reopen settings that had closed.';
      case 'cutoffPast': return 'That cutoff has passed: the board locks as soon as this saves.';
      case 'money': {
        const parts = [`The pot goes from ${dollars(potOf(before))} to ${dollars(potOf(after))}.`];
        const a = computeGame(before).results;
        const b = computeGame(after).results;
        const moved = QUARTERS.filter(q => a[q].baseAmount !== b[q].baseAmount);
        if (moved.length) parts.push(moved.map(q => `${QLABEL[q]} ${dollars(a[q].baseAmount)} → ${dollars(b[q].baseAmount)}`).join(', ') + '.');
        if (paidBefore > 0) parts.push(`${paidBefore} square${paidBefore === 1 ? ' is' : 's are'} marked paid at ${dollars(before.squarePrice)}.`);
        return parts.join(' ');
      }
      case 'pot': return `Total pot goes from ${dollars(potOf(before))} to ${dollars(potOf(after))}. Only the Final changes: it pays ${dollars(computeGame(after).results.final.baseAmount)}.`;
      case 'scoring': return scoringMode(after) === 'live'
        ? 'The score will come from the live feed. Quarters already entered stay.'
        : 'You will enter the score yourself from now on.';
      default: return 'Check this change.';
    }
  }

  // The guards on PUT /api/game/:id (section 4), for screens that still save the whole board and pages
  // cached from before. `stored` is the board as stored (its slate merged); the caller has already
  // matched updatedAt. Returns { game } (the document to write) or { error, code, field }.
  //   - game.changes is the server's.
  //   - A save that locks a board keeps none of the client's numbers: the server draws them.
  //   - On a locked board the numbers, the status going back to picking and every setting stay; an
  //     empty square stays empty; moving and removing squares follow the table; a rename replaces a
  //     name everywhere at once, and only the matching paid-out names may follow it.
  function guardPut(stored, body, ctx) {
    const c = ctx || {};
    const now = typeof c.now === 'number' ? c.now : Date.now();
    const refuse = (error, field) => Object.assign(failure('illegal', error), { field: field || null });
    if (!isRecord(body)) return failure('invalid', 'Game must be an object.');
    if (!Array.isArray(body.squares) || body.squares.length !== 100) return failure('invalid', 'Squares must be an array of exactly 100 entries.');
    const g = JSON.parse(JSON.stringify(body));
    const keep = (k) => { if (stored[k] === undefined) delete g[k]; else g[k] = JSON.parse(JSON.stringify(stored[k])); };
    keep('changes');

    const wasLocked = stored.status === 'started' || stored.status === 'finished';
    if (!wasLocked) {
      keep('simPlan');
      keep('drawnAt');
      if (g.status === 'started' || g.status === 'finished') lockGame(g, { pick: c.pick, now });
      else { g.axisX = stored.axisX === undefined ? null : stored.axisX; g.axisY = stored.axisY === undefined ? null : stored.axisY; }
      const negative = negativeWords(stored, g);
      const field = ['potOverride', 'squarePrice', 'payouts'].find(k => !sameValue(settingOf(g, k), settingOf(stored, k))) || null;
      return negative ? refuse(negative, field) : { game: g };
    }

    if (g.status !== 'started' && g.status !== 'finished') return refuse("This board is locked, so it can't go back to picking.", 'status');
    for (const k of ['axisX', 'axisY', 'simPlan', 'drawnAt']) {
      if (!sameValue(g[k], stored[k])) return refuse("The numbers can't change once they're drawn.", k);
    }
    for (const k of LOCKED_FIELDS) {
      if (!sameValue(settingOf(g, k), settingOf(stored, k))) return refuse(`${FIELD_LABEL[k]} changes through Edit game once the board is locked.`, k);
    }

    // Squares: what became of each stored name.
    const nameAt = (s) => (isRecord(s) && typeof s.name === 'string' ? s.name : null);
    const count = (squares, name) => squares.filter(s => nameAt(s) === name).length;
    const to = new Map(); // old name -> Map(new name -> squares)
    let filled = false;
    let removed = false;
    stored.squares.forEach((s, i) => {
      const a = nameAt(s);
      const b = nameAt(g.squares[i]);
      if (!a && g.squares[i]) filled = true;
      else if (a && !g.squares[i]) removed = true;
      else if (a && b && a !== b) {
        if (!to.has(a)) to.set(a, new Map());
        to.get(a).set(b, (to.get(a).get(b) || 0) + 1);
      }
    });
    const renames = new Map();
    const targets = new Map();
    to.forEach(news => news.forEach((n, nw) => targets.set(nw, (targets.get(nw) || 0) + 1)));
    let moved = false;
    to.forEach((news, old) => {
      const [nw, n] = news.size === 1 ? Array.from(news.entries())[0] : [null, 0];
      const whole = nw !== null && n === count(stored.squares, old) && !count(g.squares, old)
        && !count(stored.squares, nw) && targets.get(nw) === 1;
      if (whole) renames.set(old, nw); else moved = true;
    });
    const stage = settingsStage(stored, now, c.feed);
    if (filled) return refuse('An empty square stays empty once the board is locked.', 'squares');
    if (moved && stage !== 'locked') return refuse("Squares can't move to someone else once the game starts.", 'squares');
    if (removed && (stage === 'over' || firstQuarterEnded(stored))) return refuse("Nobody's squares can be removed once a quarter has ended.", 'squares');

    // Paid-out records: the same records, a renamed person's name excepted.
    const before = isRecord(stored.paidOut) ? stored.paidOut : {};
    const after = isRecord(g.paidOut) ? g.paidOut : {};
    if (!sameValue(Object.keys(before).sort(), Object.keys(after).sort())) return refuse('Payouts are marked through Paid out.', 'paidOut');
    for (const q of Object.keys(before)) {
      const r = before[q];
      const renamed = isRecord(r) && renames.has(r.name) ? Object.assign({}, r, { name: renames.get(r.name) }) : r;
      if (!sameValue(after[q], r) && !sameValue(after[q], renamed)) return refuse('Payouts are marked through Paid out.', 'paidOut');
    }

    const negative = negativeWords(stored, g);
    return negative ? refuse(negative, null) : { game: g };
  }

  return {
    PLAYER_COLORS, pickPlayerColor,
    applyGuestOp, applySquaresOp, guestCap, DEFAULT_GUEST_MAX, guestNameOf, paidSquareCount, unpaidSquares, cleanGuestName, nameKey,
    THEMES, isTheme, owedSummary, paidAfterAdd, hostAddSquares, setPaidCount, pruneEmptyPlayers, unpaidGuestPicks, parsePlayerList,
    QUARTERS, QLABEL, STATUSES, LEAGUES, SCORING_MODES,
    scoringMode, manualEntry, applyScoreOp, scorePlays, inverseScoreOp, undoTarget, belowEndedQuarter, manualState, hasResult,
    shuffle, shuffledDigits, emptyGrid,
    potOf, actualPotOf, findCol, findRow, computeGame, computeLiveHighlight, followsHostScore, payoutAmount, drawnDigits,
    payoutStatus, applyPayoutOp, paidQuartersDisturbed, whoToPay,
    validateGame, isPlayerName, isColor, isDigitPermutation, syncStatus,
    cutoffPassed, lockGame,
    EDIT_FIELDS, gameUnderWay, settingsStage, firstQuarterEnded, applySettingsOp, guardPut,
    SIM_QUARTER_MS, buildSimPlan, simLiveState, simCumulativeThroughQuarter
  };
});
