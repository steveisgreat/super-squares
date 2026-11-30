// Game Day on an iPad (mocks: docs/working/mockups/gameday-ipad-locked.html upright,
// gameday-ipad-landscape.html sideways).
// The header carries the matchup and the score on one line; four tiles show the quarter and clock
// (with a live dot while the game is on), the scoring mode, the pot and what is unpaid; one info strip under them always says the
// most useful thing right now, colored by kind. screen-gameday.js places these pieces.
(function () {
  'use strict';

  const SBS = window.SBS = window.SBS || {};
  const { el, escapeHtml, money, teamBadge } = SBS.ui;
  const GL = window.GameLogic;

  const num = (v) => Number.isFinite(v);

  // Where the game is: { a, b, phase: 'pre' | 'live' | 'half' | 'final', period, clock }.
  // A score typed by hand has no clock. Halftime on a hand-kept board is the 2nd quarter ended and
  // nothing scored since.
  function now(g) {
    const ls = g.liveScore;
    if (g.status === 'finished') {
      const f = g.results && g.results.final;
      if (GL.hasResult(f)) return { a: Number(f.a), b: Number(f.b), phase: 'final' };
      if (ls && num(ls.a) && num(ls.b)) return { a: ls.a, b: ls.b, phase: 'final' };
      return { a: null, b: null, phase: 'final' };
    }
    if (GL.manualEntry(g)) {
      const m = GL.manualState(g);
      const r = g.results || {};
      const half = GL.hasResult(r.q2) && !GL.hasResult(r.q3) && m.period === 3 && m.a === Number(r.q2.a) && m.b === Number(r.q2.b);
      return { a: m.a, b: m.b, phase: half ? 'half' : 'live', period: m.period, clock: '' };
    }
    if (ls && ls.state !== 'pre' && num(ls.a) && num(ls.b)) {
      if (ls.completed) return { a: ls.a, b: ls.b, phase: 'final' };
      return { a: ls.a, b: ls.b, phase: ls.statusName === 'STATUS_HALFTIME' ? 'half' : 'live', period: ls.period || 1, clock: ls.clock || '' };
    }
    return { a: null, b: null, phase: 'pre' };
  }

  const feedDown = (g) => GL.scoringMode(g) === 'live' && !!(g.liveFeed && g.liveFeed.available === false);

  // The last score each board showed, so a score that went up bumps even across a full redraw.
  const lastScore = {};

  // ---- Header: badge, score, score, badge, on one line ----
  // No status tag: the Quarter tile shows a live dot (quarterTile's live) and already says Halftime
  // and Final, so the screen below gets the height.
  // onType(side) opens the score typing sheet; the numbers are buttons only while the host keeps score.
  function header(game, onType) {
    const box = el('div', 'gdi-match');
    const line = el('div', 'gdi-scoreline badge-fit');
    const pts = {};
    const mk = (side) => {
      const b = el('button', 'gdi-pts');
      b.type = 'button';
      b.addEventListener('click', () => { if (!b.disabled) onType(side); });
      pts[side] = b;
      return b;
    };
    line.append(
      el('span', 'gdi-team is-a', teamBadge(game, 'A', { logoSize: 22, cls: 'team-badge-sm' })),
      mk('a'), el('span', 'gdi-dash', '–'), mk('b'),
      el('span', 'gdi-team is-b', teamBadge(game, 'B', { logoSize: 22, cls: 'team-badge-sm' })));
    box.append(line);

    // The dash sits in the middle of the bar: both pills take the wider one's width, and both
    // numbers the wider score's width (a 2-digit score against a 1-digit one stays balanced).
    function balance() {
      if (!line.isConnected) return;
      const pills = Array.from(line.querySelectorAll('.team-badge'));
      pills.forEach(p => { p.style.minWidth = ''; });
      const w = Math.max(...pills.map(p => p.getBoundingClientRect().width));
      if (w > 0) pills.forEach(p => { p.style.minWidth = Math.ceil(w) + 'px'; });
    }
    let balanceTimer = null;
    const balanceSoon = () => { clearTimeout(balanceTimer); balanceTimer = setTimeout(balance, 200); };
    window.addEventListener('resize', balanceSoon);
    // fitTeamBadges clears the shared width while it measures: set it again for the new names.
    const refitted = () => { if (!line.isConnected) { document.removeEventListener('sbs:badges-fitted', refitted); return; } requestAnimationFrame(balance); };
    document.addEventListener('sbs:badges-fitted', refitted);
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', balanceSoon);
    requestAnimationFrame(balance);

    function update(g) {
      const n = now(g);
      const typing = g.status === 'started' && GL.manualEntry(g);
      const prev = lastScore[g.id];
      ['a', 'b'].forEach(side => {
        const v = n[side];
        const b = pts[side];
        b.textContent = v === null ? '–' : String(v);
        const other = n[side === 'a' ? 'b' : 'a'];
        b.classList.toggle('is-trail', v !== null && other !== null && v < other);
        b.disabled = !typing;
        const name = side === 'a' ? g.teamA : g.teamB;
        b.setAttribute('aria-label', `${name} ${v === null ? 'no score' : v}${typing ? '. Tap to type it' : ''}`);
        if (prev && v !== null && prev[side] !== null && v !== prev[side]) {
          b.classList.remove('gdi-bump');
          void b.offsetWidth; // restart the animation
          b.classList.add('gdi-bump');
        }
      });
      lastScore[g.id] = { a: n.a, b: n.b };
      line.style.setProperty('--gdi-digits', String(Math.max(1, String(n.a === null ? '' : n.a).length, String(n.b === null ? '' : n.b).length)));
    }
    return { el: box, update, balance };
  }

  // ---- Tiles 1 and 2: the quarter and clock, the scoring mode ----
  function quarterTile(g) {
    const n = now(g);
    if (n.phase === 'final') return { val: 'Final', sub: 'Game over' };
    if (n.phase === 'half') return { val: 'Half', sub: 'Halftime' };
    if (n.phase === 'pre') {
      const when = SBS.ui.formatKickoffTime(g.kickoffTime);
      return { val: 'Pregame', sub: when || 'Not started' };
    }
    return { val: n.period >= 5 ? 'OT' : 'Q' + n.period, sub: gameTime(g, n), live: true };
  }
  // The time to show under the quarter: the game clock when a feed gives one (its last reading
  // while the host holds the score or the feed is down), else the kickoff time.
  function gameTime(g, n) {
    if (n.clock) return n.clock + ' left';
    const ls = g.liveScore;
    if (ls && !ls.manual && ls.clock && ls.state !== 'pre') return ls.clock + ' left';
    const k = g.kickoffTime ? new Date(g.kickoffTime) : null;
    if (k && !isNaN(k.getTime())) return 'Kickoff ' + k.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return '';
  }

  function scoringTile(g) {
    const mode = GL.scoringMode(g);
    if (mode === 'simulation') return { val: 'Simulation', sub: 'Practice scores', kind: 'sim' };
    if (mode === 'manual') return g.handScoring === 'every'
      ? { val: 'Manual', sub: 'Every score', kind: 'info' }
      : { val: 'Manual', sub: 'Each quarter', kind: 'warn' };
    if (g.status === 'finished') return { val: 'Live', sub: 'Score feed', kind: 'good' };
    if (feedDown(g)) return { val: 'Live', sub: 'Feed offline', kind: 'bad' };
    if (g.liveOverride) return { val: 'Live', sub: 'You hold the score', kind: 'warn' };
    return { val: 'Live', sub: 'Score feed', kind: 'good' };
  }

  // ---- The info strip: the one thing most worth saying now ----
  // kind: bad (red), warn (amber), good (green), info (accent), sim (violet).
  function info(g) {
    const n = now(g);
    const mode = GL.scoringMode(g);
    const c = GL.computeGame(g);
    if (c.results.final.needsDraw) return { kind: 'bad', title: 'The Final square is empty', sub: 'Draw the winner on the Score tab.' };
    if (g.status === 'started' && feedDown(g)) return { kind: 'bad', title: 'Live scoring is offline', sub: 'Enter the score by hand until the feed comes back. It takes over again on its own.' };
    const pays = GL.payoutStatus(g);
    const settle = GL.QUARTERS.filter(q => pays[q].state === 'needsSettling');
    if (settle.length) return { kind: 'bad', title: `${settle.map(q => pays[q].label).join(', ')} needs settling`, sub: 'A score changed after you paid it out. Sort it out on the Score tab.' };
    if (g.status === 'finished') {
      const w = GL.whoToPay(g);
      if (w.outstanding > 0) return { kind: 'warn', title: `Game over. ${money(w.outstanding)} still to pay`, sub: 'Pay the winners yourself, then mark each quarter paid out.' };
      return { kind: 'good', title: 'Game over. Everyone is paid out', sub: '' };
    }
    if (n.phase === 'half') {
      const q2 = c.results.q2;
      return { kind: 'warn', title: 'Halftime', sub: q2.winnerName ? `${q2.winnerName} wins the 2nd quarter, ${money(GL.payoutAmount(q2))}.` : q2.pushed ? 'Nobody had the 2nd quarter square. It rolls over.' : '' };
    }
    const owed = GL.QUARTERS.filter(q => pays[q].state === 'unpaid');
    if (owed.length) {
      const p = pays[owed[owed.length - 1]];
      return { kind: 'warn', title: `${p.name} won ${p.label}, ${money(p.amount)}`, sub: 'Pay them, then tap Mark paid out on the Score tab.' };
    }
    if (mode === 'simulation') return { kind: 'sim', title: 'Simulation', sub: 'A practice game with made-up scores. Each quarter fills in on its own.' };
    if (mode === 'manual') return g.handScoring === 'every'
      ? { kind: 'info', title: 'You keep the score', sub: 'Tap each score on the Score tab as it happens.' }
      : { kind: 'info', title: 'You enter the score each quarter', sub: 'When a quarter ends, end it on the Score tab.' };
    if (g.liveOverride) return { kind: 'warn', title: 'You are keeping the score', sub: 'The live feed is paused for this board until you hand it back.' };
    if (n.phase === 'pre') {
      const when = SBS.ui.formatKickoffTime(g.kickoffTime);
      return { kind: 'info', title: 'Live scoring starts at kickoff', sub: when ? `Kickoff ${when}. The score fills in on its own.` : 'The score fills in on its own.' };
    }
    return { kind: 'good', title: 'Live scoring is on', sub: 'The score and each quarter update on their own.' };
  }

  function infoStrip() {
    const node = el('div', 'gdi-info');
    node.setAttribute('role', 'status');
    let sig = null;
    return {
      el: node,
      update(g) {
        const m = info(g);
        const next = JSON.stringify(m);
        if (next === sig) return;
        sig = next;
        node.className = 'gdi-info is-' + m.kind;
        node.innerHTML = `<span class="gdi-info-dot" aria-hidden="true"></span><span class="gdi-info-text"><b>${escapeHtml(m.title)}</b>${m.sub ? `<span>${escapeHtml(m.sub)}</span>` : ''}</span>`;
      }
    };
  }

  // Who holds the square for the score now, and what the quarter would pay: { name, amount, q, final },
  // { name: null } for an empty square, or null before kickoff and at halftime.
  function winning(g) {
    const n = now(g);
    if (n.a === null || n.phase === 'half' || n.phase === 'pre') return null;
    const final = n.phase === 'final';
    const q = final ? 'final' : (n.period <= 3 ? 'q' + Math.max(n.period || 1, 1) : 'final');
    let src = g;
    if (!final) {
      src = JSON.parse(JSON.stringify(g));
      src.results = src.results || {};
      src.results[q] = Object.assign({}, src.results[q], { a: n.a, b: n.b });
    }
    const r = GL.computeGame(src).results[q];
    if (r.winnerName) return { name: r.winnerName, amount: GL.payoutAmount(r), q, final };
    return r.pushed || r.needsDraw ? { name: null, q, final } : null;
  }

  // The Live tab shows where who is winning moves with every score: the feed, a simulation, or a
  // host who keeps every score.
  function showsLiveTab(g) {
    const mode = GL.scoringMode(g);
    return mode !== 'manual' || g.handScoring === 'every';
  }

  SBS.gdIpad = { now, header, quarterTile, scoringTile, infoStrip, showsLiveTab, winning };
})();
