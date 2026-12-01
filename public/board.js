// The 10x10 grid itself, in its two forms: the pick-time preview (numbers still
// hidden, empty squares tappable) and the full board (axis numbers, winner and
// push badges) used on game day and on the TV.
(function () {
  'use strict';

  const SBS = window.SBS = window.SBS || {};
  const { el, escapeHtml, isColor, teamLogoTag, teamColor, teamEdge, readableTextColor, teamBadge, teamStyle } = SBS.ui;

  // "Qn" for regulation, "OT" (or "2OT", etc.) once the game runs past four
  // quarters — ESPN numbers overtime periods 5, 6, ...
  function periodLabel(period) {
    if (!period) return '';
    if (period <= 4) return `Q${period}`;
    const otNum = period - 4;
    return otNum > 1 ? `${otNum}OT` : 'OT';
  }

  // "Push, rolls to Q2" for a pushed quarter, read from computeGame(...).results. As compute.js
  // carries it: the money passes through later pushes to the next quarter that pays (or is waiting
  // for the final draw), else, with none scored yet, to the first one still to be scored.
  // `short` gives "Push → Q2", for a narrow phone-portrait TV chip.
  function pushText(results, q, short) {
    const { QUARTERS, QLABEL } = window.GameLogic;
    const later = QUARTERS.slice(QUARTERS.indexOf(q) + 1);
    const to = later.find(k => !results[k].pushed && (results[k].resolved || results[k].needsDraw))
      || later.find(k => !results[k].resolved);
    const toLabel = to ? (to === 'final' ? 'Final' : QLABEL[to]) : '';
    if (short) return to ? `Push → ${toLabel}` : 'Push';
    return to ? `Push, rolls to ${toLabel}` : 'Push';
  }

  // "updated 3 min ago" for a manual score. The text is refreshed in place
  // every 20 seconds by the client-side timer below, so it stays honest
  // between polls without any server work.
  function updatedAgo(iso) {
    const mins = Math.floor((Date.now() - Date.parse(iso)) / 60000);
    if (!(mins >= 1)) return 'updated just now';
    return mins === 1 ? 'updated 1 min ago' : `updated ${mins} min ago`;
  }
  setInterval(() => {
    document.querySelectorAll('.live-updated[data-updated]').forEach(n => { n.textContent = updatedAgo(n.dataset.updated); });
  }, 20000);

  // Small "LIVE" banner above the grid, fed by the server's ESPN score poll
  // (see server-livescore.js). Only shown once we actually have a score to
  // report, and hidden again once the final score has been entered — at that
  // point the grid's own FINAL badge tells the story.
  function renderLiveScoreBar(game) {
    const live = game.liveScore;
    // A Live board whose feed is down says so, with the last score if there is one.
    // A host-entered score (manual) has its own bar and needs no warning.
    if (game.liveFeed && game.liveFeed.available === false && game.status === 'started' && !(live && live.manual)) {
      const off = el('div', 'live-score-bar badge-fit offline');
      const hasScore = live && live.a !== null && live.a !== undefined && live.b !== null && live.b !== undefined && live.state !== 'pre';
      off.innerHTML = `
        <span class="live-flag">
          <span class="live-dot" aria-hidden="true"></span>
          <span class="live-label">FEED OFFLINE</span>
        </span>
        <span class="live-center">
          ${hasScore ? `${teamBadge(game, 'A', { cls: 'team-badge-sm' })}<span class="live-score-digits">${escapeHtml(live.a)}–${escapeHtml(live.b)}</span>${teamBadge(game, 'B', { cls: 'team-badge-sm' })}` : ''}
          <span class="live-updated">Live feed unavailable. The host can enter the score.</span>
        </span>
      `;
      return off;
    }
    if (!live || live.a === null || live.a === undefined || live.b === null || live.b === undefined) return null;
    if (live.state === 'pre') return null;
    if (game.status === 'finished') return null;

    const bar = el('div', 'live-score-bar badge-fit' + (live.simulation ? ' simulation' : '') + (live.manual ? ' manual' : ''));
    const clockTxt = live.completed ? 'FINAL' : [periodLabel(live.period), live.clock].filter(Boolean).join(' · ');
    bar.innerHTML = `
      <span class="live-flag">
        <span class="live-dot" aria-hidden="true"></span>
        <span class="live-label">${live.simulation ? 'SIMULATION' : live.manual ? 'MANUAL' : 'LIVE'}</span>
      </span>
      <span class="live-center">
        ${teamBadge(game, 'A', { logoSize: 16, cls: 'team-badge-sm' })}
        <span class="live-score-digits">${escapeHtml(live.a)}–${escapeHtml(live.b)}</span>
        ${teamBadge(game, 'B', { logoSize: 16, cls: 'team-badge-sm' })}
        <span class="live-period">${escapeHtml(clockTxt)}</span>
        ${live.manual && live.updatedAt ? `<span class="live-updated" data-updated="${escapeHtml(live.updatedAt)}">${updatedAgo(live.updatedAt)}</span>` : ''}
      </span>
    `;
    return bar;
  }

  // Shown instead of the word "FINAL" inside a winning cell's ribbon, so the
  // overall winner reads at a glance instead of blending in with quarterly
  // wins.
  // Which corner a quarter takes on a phone-width board: Q1 top-left ... Final bottom-right.
  const QCORNER = { Q1: 1, Q2: 2, Q3: 3, FINAL: 4 };
  const TROPHY_SVG = `<svg viewBox="0 0 16 16" width="8" height="8" fill="currentColor" aria-hidden="true" style="vertical-align:-1px;">
    <path d="M4 2h8v3a4 4 0 0 1-8 0V2z"/>
    <path d="M4 3H2a2 2 0 0 0 2 3" stroke="currentColor" stroke-width="1.2" fill="none"/>
    <path d="M12 3h2a2 2 0 0 1-2 3" stroke="currentColor" stroke-width="1.2" fill="none"/>
    <rect x="7" y="9" width="2" height="2"/>
    <rect x="5" y="12" width="6" height="1.4" rx="0.5"/>
  </svg>`;

  // The axis bars use a gradient that peaks at the team color in the middle
  // and fades to transparent at both ends, rather than a flat fill.
  function badgeStyle(game, side, axis) {
    const bg = teamColor(game, side);
    const fade = bg + '00';
    const gradientDir = axis === 'x' ? 'to right' : 'to bottom';
    const edge = teamEdge(game, side);
    return `--team:${bg};${edge ? ` --edge:${edge};` : ''} background:linear-gradient(${gradientDir}, ${fade}, ${bg}, ${fade}); color:${readableTextColor(bg)};`;
  }

  // A square is flagged when the person holding it still owes for it, so the
  // host can see at a glance who to chase without opening the payments list.
  // By square, not by name: a guest who paid for some squares and claimed more owes only for
  // the newer ones (decision 019). With nothing part-paid this flags exactly what it used to.
  function unpaidChecker(game) {
    const unpaid = window.GameLogic.unpaidSquares(game);
    return (idx) => unpaid.has(idx);
  }

  function nameTxt(game, name) {
    const players = game.players || {};
    const color = players[name] && players[name].color;
    const style = isColor(color) ? ` style="--nc:${color};"` : '';
    return `<div class="name-txt"${style}>${nameSpans(name, initials(name))}</div>`;
  }

  // Both forms are in the square; the CSS shows initials on a phone-width board.
  function nameSpans(full, short) {
    return `<span class="nm-full">${escapeHtml(full)}</span><span class="nm-init" aria-hidden="true">${escapeHtml(short)}</span>`;
  }

  // Two characters for a phone-width square: the first letters of the first and last words ("Ann Lee"
  // -> "AL"), else the first two letters or digits; a name with neither keeps its first two characters.
  function initials(name) {
    const text = String(name || '').trim();
    const words = text.split(/\s+/).map(w => (w.match(/[\p{L}\p{N}]/u) || [])[0]).filter(Boolean);
    if (words.length > 1) return (words[0] + words[words.length - 1]).toUpperCase();
    const letters = text.match(/[\p{L}\p{N}]/gu) || Array.from(text);
    return letters.slice(0, 2).join('').toUpperCase();
  }

  // The width at which styles.css swaps names for initials.
  const compactBoard = window.matchMedia('(max-width: 479px)');

  // "Won Q1, Final" or "Push Q2" for a square, from what renderFullBoard left on it.
  function quarterText(cell) {
    return [cell.dataset.won && `Won ${cell.dataset.won}`, cell.dataset.push && `Push ${cell.dataset.push}`].filter(Boolean).join(' \u00b7 ');
  }

  // A phone-width board shows initials, so a tap on a square names it in a small label (again, or
  // elsewhere in `root`, to hide it). The label is added to `root`, which must outlive redraws.
  function tapNames(root) {
    const tip = el('div', 'mirror-label');
    tip.setAttribute('role', 'status');
    root.appendChild(tip);
    let shown = null;
    const hide = () => { shown = null; tip.textContent = ''; tip.classList.remove('is-on'); };
    root.addEventListener('click', (e) => {
      const cell = e.target.closest('.cell[data-who]');
      // Only where the square shows initials (styles.css decides, by width and screen).
      const init = cell && cell.querySelector('.nm-init');
      if (!cell || cell === shown || !init || !init.offsetWidth) return hide();
      shown = cell;
      const quarters = quarterText(cell);
      tip.replaceChildren(SBS.ui.textEl('strong', '', cell.dataset.who));
      if (quarters) tip.appendChild(SBS.ui.textEl('span', '', quarters));
      tip.classList.add('is-on');
      const r = cell.getBoundingClientRect();
      const w = tip.offsetWidth, h = tip.offsetHeight;
      tip.style.left = `${Math.min(Math.max(4, r.left + r.width / 2 - w / 2), window.innerWidth - w - 4)}px`;
      tip.style.top = `${r.top - h - 6 >= 4 ? r.top - h - 6 : r.bottom + 6}px`;
      window.addEventListener('scroll', hide, { once: true, capture: true });
    });
  }

  // The grid's frame: a 2x2 grid where teamB's bar sits over the numbered columns (top-right) and
  // teamA's bar sits beside the numbered rows (bottom-left), starting flush with the top of the
  // grid's own blank corner cell — not stretched up alongside teamB's bar, which used to leave it
  // starting a row too low. mount() puts it in `holder` with the grid and fits the names.
  function boardFrame(game, zoom) {
    const outer = el('div', 'board-grid-outer');
    const teamALabel = el('div', 'teamA-label', `<span class="teamA-label-text">${escapeHtml(game.teamA)}</span>${teamLogoTag(game, 'A', 32)}`);
    teamALabel.style.cssText = badgeStyle(game, 'A', 'y');
    outer.appendChild(teamALabel);

    const teamBLabel = el('div', 'teamB-label', `${teamLogoTag(game, 'B', 32)}<span>${escapeHtml(game.teamB)}</span>`);
    teamBLabel.style.cssText = badgeStyle(game, 'B', 'x');
    outer.appendChild(teamBLabel);

    // Full team names (e.g. "Washington Commanders") routinely don't fit in
    // these narrow axis bars — teamA's runs vertically up a column-width
    // strip, teamB's horizontally across a row-height one. Fall back to the
    // same abbreviation the rest of the app already uses for tight spaces,
    // but only once the full name actually overflows its bar (checked
    // after layout, since that's the only reliable way to know).
    // The full and short names ride on the text element, so a resize or a phone turned
    // sideways can fit it again (fitAxisLabels below).
    function fitAxisLabel(labelEl, textEl, side, vertical) {
      textEl.dataset.full = side === 'A' ? game.teamA : game.teamB;
      textEl.dataset.abbr = teamStyle(game, side).abbr;
      labelEl.dataset.vertical = vertical ? '1' : '';
      refitAxisLabel(labelEl, textEl);
    }

    function mount(holder, scroll) {
      outer.appendChild(scroll);
      // On a phone the grid can be pinched larger (pinch-zoom.js); the zoom lives on the holder, which
      // outlives every redraw. Anywhere else the frame goes in as it always did.
      if (zoom && SBS.pinchZoom && SBS.pinchZoom.enabled()) {
        const viewport = el('div', 'pz-viewport');
        viewport.appendChild(outer);
        holder.appendChild(viewport);
        SBS.pinchZoom.attach(viewport, outer, holder);
      } else {
        holder.appendChild(outer);
      }
      syncCornerInsets(holder);
      fitAxisLabel(teamALabel, teamALabel.querySelector('.teamA-label-text'), 'A', true);
      fitAxisLabel(teamBLabel, teamBLabel.querySelector('span'), 'B', false);
      watchFit(holder);
    }

    return { mount };
  }

  // Step 2 preview. `state` is { selecting, selected, target, pickColor, onFilled, onOpen }.
  // onFilled(idx): tap on a claimed square. onOpen(idx): tap on an open one (the screen decides
  // whether that starts a selection or toggles a square); with neither, the squares are inert.
  // Every tappable square is one stop in a roving-tabindex grid: Tab enters and leaves it once,
  // the arrow keys, Home and End move inside it, Enter and Space tap.
  function renderPickBoard(holder, game, state) {
    // A redraw (a poll, a tap) must leave the keyboard where it was.
    const act = document.activeElement;
    const hadFocus = !!(act && holder.contains(act) && act.dataset && act.dataset.i);
    let rove = hadFocus ? Number(act.dataset.i) : (holder._rove === undefined ? -1 : holder._rove);
    holder.innerHTML = '';
    const isUnpaid = unpaidChecker(game);
    const scroll = el('div', 'board-scroll');
    const table = el('div', 'board-table');
    const tappable = [];

    table.appendChild(el('div', 'cell head corner', ''));
    // "?" until the lock draws the numbers, in the same header square the numbers use.
    const head = (axis) => el('div', `cell head ${axis} pending`, '?');
    for (let c = 0; c < 10; c++) table.appendChild(head('x'));

    for (let r = 0; r < 10; r++) {
      table.appendChild(head('y'));
      for (let c = 0; c < 10; c++) {
        const idx = r * 10 + c;
        const sq = game.squares[idx];
        const where = `Row ${r + 1} column ${c + 1}`;
        let cls = 'cell';
        let label = '';
        if (sq) {
          cls += ' filled';
          label = nameTxt(game, sq.name);
          if (isUnpaid(idx)) {
            cls += ' is-unpaid';
          }
        } else {
          cls += ' empty-pick';
          if (state.selected.includes(idx)) cls += ' selected';
        }
        const cell = el('div', cls, label);
        cell.dataset.i = String(idx);
        const who = sq && (game.players || {})[sq.name];
        if (who && isColor(who.color)) cell.style.setProperty('--who', who.color);
        let handler = null;
        if (sq && state.onFilled) {
          // The host taps a claimed square to see who has it (and remove or reassign it).
          cell.classList.add('is-tappable');
          cell.setAttribute('aria-label', `${where}, ${sq.name}`);
          handler = state.onFilled;
        } else if (!sq && state.onOpen) {
          const picked = state.selected.includes(idx);
          cell.setAttribute('aria-label', `${where}, open${picked ? ', selected' : ''}`);
          if (state.selecting) cell.setAttribute('aria-pressed', String(picked));
          if (state.pickColor) cell.style.setProperty('--pick-color', state.pickColor);
          handler = state.onOpen;
        }
        if (handler) {
          cell.setAttribute('role', 'button');
          cell.tabIndex = -1;
          cell.addEventListener('click', () => { holder._rove = idx; handler(idx); });
          cell.addEventListener('focus', () => { holder._rove = idx; });
          cell.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); holder._rove = idx; handler(idx); return; }
            const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -10, ArrowDown: 10 }[e.key];
            let to = -1;
            if (step) {
              for (let j = idx + step; j >= 0 && j < 100; j += step) { if (Math.abs(step) === 1 && Math.floor(j / 10) !== Math.floor(idx / 10)) break; if (tappable[j]) { to = j; break; } }
            } else if (e.key === 'Home' || e.key === 'End') {
              const row = Math.floor(idx / 10);
              for (let j = e.key === 'Home' ? row * 10 : row * 10 + 9; j >= row * 10 && j < row * 10 + 10; j += e.key === 'Home' ? 1 : -1) { if (tappable[j]) { to = j; break; } }
            } else return;
            e.preventDefault();
            if (to >= 0) focusPickCell(holder, tappable, to);
          });
          tappable[idx] = cell;
        }
        table.appendChild(cell);
      }
    }

    scroll.appendChild(table);
    boardFrame(game, state.zoom).mount(holder, scroll);
    fitNames(holder);

    // The one tab stop: where the keyboard last was if that square can still be tapped, else the
    // first that can.
    if (!tappable[rove]) rove = tappable.findIndex(Boolean);
    if (rove >= 0) {
      tappable[rove].tabIndex = 0;
      holder._rove = rove;
      if (hadFocus) tappable[rove].focus({ preventScroll: true });
    }
  }

  function focusPickCell(holder, tappable, idx) {
    tappable.forEach(c => { if (c) c.tabIndex = -1; });
    tappable[idx].tabIndex = 0;
    holder._rove = idx;
    tappable[idx].focus();
  }

  // Step 3 / TV board, with axis numbers and per-quarter badges. `liveHighlight`
  // (the TV, Party View and Game Day boards — see compute.js computeLiveHighlight) overlays the
  // live-projected winner and its near-miss squares on top of whatever
  // quarter badges a cell already has; it never replaces them.
  function renderFullBoard(holder, game, computed, liveHighlight, opts) {
    holder.innerHTML = '';
    const isUnpaid = unpaidChecker(game);

    // liveBar 'live': only the feed's LIVE bar (Game Day says Offline above its tabs, and a score
    // the host keeps needs no MANUAL bar there).
    // liveBar 'none': no bar (an upright iPad's Game Day has the score in its header).
    let liveBar = opts && opts.liveBar === 'none' ? null : renderLiveScoreBar(game);
    if (liveBar && opts && opts.liveBar === 'live' && liveBar.matches('.manual, .offline')) liveBar = null;
    if (liveBar) holder.appendChild(liveBar);

    const frame = boardFrame(game, opts && opts.zoom);

    const scroll = el('div', 'board-scroll');
    const table = el('div', 'board-table');

    table.appendChild(el('div', 'cell head corner', ''));
    // --who carries the player's color; the phone grid tints its squares with it.
    const head = (axis, nums, i) => el('div', `cell head ${axis}` + (nums ? '' : ' pending'), nums ? escapeHtml(nums[i]) : '–');
    for (let c = 0; c < 10; c++) table.appendChild(head('x', game.axisX, c));

    for (let r = 0; r < 10; r++) {
      table.appendChild(head('y', game.axisY, r));
      for (let c = 0; c < 10; c++) {
        const sq = game.squares[r * 10 + c];
        const labels = computed.cellLabels[`${r}-${c}`] || [];
        const hasWin = labels.some(l => !l.pushed);
        const hasPush = labels.some(l => l.pushed);

        let cls = 'cell';
        if (sq) cls += ' filled';
        if (hasWin) cls += ' winner';
        else if (hasPush) cls += ' pushed';

        if (liveHighlight) {
          const key = `${r}-${c}`;
          if (liveHighlight.winnerKey === key) cls += ' live-winner';
          else if (liveHighlight.nearKeys.has(key)) cls += ' live-near';
          else if (liveHighlight.dimKeys && liveHighlight.dimKeys.has(key)) cls += ' live-near live-dim';
        }

        // The TV never shows who hasn't paid (R22 design rule); the host's own
        // board keeps the flag.
        const owing = sq && !document.body.classList.contains('tv-mode') && isUnpaid(r * 10 + c);
        if (owing) cls += ' is-unpaid';

        const inner = sq ? nameTxt(game, sq.name) : (hasPush ? `<div class="name-txt">${nameSpans('PUSH', '\u2014')}</div>` : '');
        const badges = !labels.length ? '' : `<div class="badges">${labels.map(l => `<span class="badge">${l.label === 'FINAL' ? TROPHY_SVG : l.label}</span>`).join('')}</div>`;
        // Phone-width boards show each quarter as its own corner (styles.css, under 480 px).
        const corners = !labels.length ? '' : `<span class="qcorners" aria-hidden="true">${labels.map(l => `<span class="qc q${QCORNER[l.label]}${l.pushed ? ' is-push' : ''}"></span>`).join('')}</span>`;

        const cellEl = el('div', cls, badges + corners + inner);
        const who = sq && (game.players || {})[sq.name];
        if (who && isColor(who.color)) cellEl.style.setProperty('--who', who.color);
        if (sq || hasPush) cellEl.dataset.who = sq ? sq.name : 'PUSH';
        const quarters = (pushed) => labels.filter(l => !!l.pushed === pushed).map(l => l.label === 'FINAL' ? 'Final' : l.label).join(', ');
        if (hasWin) cellEl.dataset.won = quarters(false);
        if (hasPush) cellEl.dataset.push = quarters(true);
        if (sq && !document.body.classList.contains('tv-mode')) cellEl.title = sq.name; // full name on tap/hover; TV view stays as it was
        table.appendChild(cellEl);
      }
    }

    scroll.appendChild(table);
    frame.mount(holder, scroll);
    applyDrawReveal(holder, game);
  }

  // ---------- Animated number draw (R46, decision 026) ----------
  // The server drew the digits at the lock (lockGame) and stamped game.drawnAt. Here they are only
  // revealed, one at a time: the columns left to right, then the rows top to bottom. Every screen
  // works the reveal out from the same drawnAt and the clock, so a screen that learns of the lock on
  // a later poll joins mid-sequence and ends with the others. Nothing here picks a digit.
  const DRAW_STEP_MS = 400;
  const DRAW_TOTAL_MS = 20 * DRAW_STEP_MS;
  const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const drawHolders = new Set();
  let drawTimer = null;
  const skipKey = (game) => `sbs-draw-skip:${game.id}:${game.drawnAt}`;
  const skippedDraws = new Set();

  function drawSkipped(game) {
    if (skippedDraws.has(skipKey(game))) return true;
    try { return sessionStorage.getItem(skipKey(game)) === '1'; } catch (e) { return false; }
  }

  // When this screen's reveal starts. On the server's clock (drawnAt) when the screen saw the draw in
  // time to keep step with the others. A screen that learns of it late (the TV and Party View poll every
  // 8 s, guests every 15 s, plus the edge cache) but within DRAW_CATCHUP_MS plays the whole reveal from
  // the moment it saw it. So does a screen whose clock runs behind the server's, so it never sits on
  // "?" for the lag. Remembered per tab, so a reload carries on rather than replaying.
  const DRAW_CATCHUP_MS = 30000;
  const drawStarts = new Map();
  function drawStart(game) {
    const key = `sbs-draw-start:${game.id}:${game.drawnAt}`;
    if (drawStarts.has(key)) return drawStarts.get(key);
    let start = NaN;
    try { start = Number(sessionStorage.getItem(key)); } catch (e) { /* private mode */ }
    if (!start) {
      const now = Date.now();
      const lag = now - game.drawnAt;
      start = lag > DRAW_CATCHUP_MS ? game.drawnAt : (lag < 0 || lag > DRAW_TOTAL_MS ? now : game.drawnAt);
      try { sessionStorage.setItem(key, String(start)); } catch (e) { /* in-memory only */ }
    }
    drawStarts.set(key, start);
    return start;
  }

  // How many of the 20 digits show now: 20 when there is nothing to play (a quick-pick board, a draw
  // already over, a skip, reduced motion).
  function digitsShown(game) {
    if (!game || game.numberDraw !== 'animated' || !game.axisX || !game.axisY) return 20;
    if (!Number.isFinite(game.drawnAt) || game.status !== 'started' && game.status !== 'finished') return 20;
    const elapsed = Math.max(0, Date.now() - drawStart(game));
    if (elapsed >= DRAW_TOTAL_MS || reduceMotion.matches || drawSkipped(game)) return 20;
    return Math.floor(elapsed / DRAW_STEP_MS);
  }

  function paintDraw(holder) {
    const game = holder._drawGame;
    const outer = holder.querySelector('.board-grid-outer');
    if (!game || !outer) return false;
    const shown = digitsShown(game);
    const cells = [].concat(
      Array.prototype.slice.call(holder.querySelectorAll('.cell.head.x')).map((n, i) => [n, game.axisX[i], i]),
      Array.prototype.slice.call(holder.querySelectorAll('.cell.head.y')).map((n, i) => [n, game.axisY[i], 10 + i]));
    cells.forEach(([n, digit, order]) => {
      const on = order < shown;
      const text = on ? String(digit) : '?';
      if (n.textContent !== text) {
        n.textContent = text;
        if (on && order === shown - 1) { n.classList.remove('landed'); void n.offsetWidth; n.classList.add('landed'); }
      }
      n.classList.toggle('drawing', !on);
    });
    let title = outer.querySelector('.draw-title');
    if (shown >= 20) { if (title) title.remove(); return false; }
    if (!title) {
      title = el('div', 'draw-title', 'Drawing the numbers');
      title.setAttribute('role', 'status');
      outer.appendChild(title);
    }
    return true;
  }

  function tickDraw() {
    let live = false;
    drawHolders.forEach(h => {
      if (!h.isConnected) { drawHolders.delete(h); return; }
      if (paintDraw(h)) live = true; else drawHolders.delete(h);
    });
    if (!live) { clearInterval(drawTimer); drawTimer = null; }
  }

  function skipDraw() {
    drawHolders.forEach(h => {
      const g = h._drawGame;
      if (!g || digitsShown(g) >= 20) return;
      skippedDraws.add(skipKey(g));
      try { sessionStorage.setItem(skipKey(g), '1'); } catch (e) { /* private mode: in-memory only */ }
    });
    tickDraw();
  }
  document.addEventListener('click', (e) => { if (drawHolders.size && e.target.closest && e.target.closest('.board-grid-outer')) skipDraw(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawHolders.size) skipDraw(); });

  // Called after every render of the full board, so a poll's re-render carries on where the clock is.
  function applyDrawReveal(holder, game) {
    holder._drawGame = game;
    if (digitsShown(game) >= 20) { drawHolders.delete(holder); return; }
    drawHolders.add(holder);
    paintDraw(holder);
    if (!drawTimer) drawTimer = setInterval(tickDraw, 100);
  }

  // Both team bars span their full grid cell by default, which includes the
  // blank corner cell's column/row. Inset them by exactly the corner cell's
  // measured size so they start at the first number cell and end at the
  // last, rather than at the table's outer edge. Pixel-based (not CSS),
  // so it's stale after anything that resizes the grid without rebuilding
  // it — a fullscreen toggle, a window resize — until re-run; callers doing
  // that should call this again rather than assume the initial run holds.
  function syncCornerInsets(holder) {
    const corner = holder.querySelector('.cell.head.corner');
    const teamALabel = holder.querySelector('.teamA-label');
    const teamBLabel = holder.querySelector('.teamB-label');
    if (!corner || !teamALabel || !teamBLabel) return;
    const cw = corner.offsetWidth;
    const ch = corner.offsetHeight;
    teamBLabel.style.marginLeft = cw + 'px';
    teamBLabel.style.width = `calc(100% - ${cw}px)`;
    teamALabel.style.marginTop = ch + 'px';
    teamALabel.style.height = `calc(100% - ${ch}px)`;
  }

  // A holder marked data-fit (wide Game Day and wide picking, R35) holds a board that fills the room
  // it is given: when that room changes (a window resize, the layout switching, a tab) the axis bars
  // and the names are fitted again. One observer per holder, which survives its redraws.
  function watchFit(holder) {
    if (!holder.dataset.fit || holder._fitWatch || !window.ResizeObserver) return;
    let frame = 0;
    holder._fitWatch = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { syncCornerInsets(holder); fitAxisLabels(holder); fitNames(holder); });
    });
    holder._fitWatch.observe(holder);
  }

  // Full name first; the short one only when the full one overflows its axis bar.
  function refitAxisLabel(labelEl, textEl) {
    if (!textEl || !textEl.dataset.full) return;
    textEl.textContent = textEl.dataset.full;
    const overflowing = labelEl.dataset.vertical
      ? labelEl.scrollHeight > labelEl.clientHeight + 1
      : labelEl.scrollWidth > labelEl.clientWidth + 1;
    if (overflowing) textEl.textContent = textEl.dataset.abbr;
  }

  function fitAxisLabels(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll('.teamA-label, .teamB-label'), labelEl => {
      refitAxisLabel(labelEl, labelEl.querySelector('[data-full]'));
    });
  }

  // Phone Party View, phone Game Day and the picking board: a name never breaks inside a word. One too wide for its square gets smaller, down
  // to MIN_NAME_PX; past that the CSS cuts it with an ellipsis. Widths are read in one pass and
  // sizes written in another, so 100 squares cost one layout.
  const MIN_NAME_PX = 7;
  const BIG_MIN_NAME_PX = 10;
  // Party View on a phone held sideways is read from across a room: cut a long name rather than go under 11 px.
  const SIDEWAYS_MIN_NAME_PX = 11;
  const sideways = window.matchMedia('(min-width: 480px) and (max-height: 479px)');
  function fitNames(root) {
    const names = Array.prototype.slice.call((root || document).querySelectorAll('.mirror-screen .name-txt, .pick-fill .name-txt, .glass-board .name-txt, .gd-phone .name-txt'));
    if (!names.length) return;
    // Party View on its side: a two-word name may wrap at the space onto two lines (never inside a
    // word) before it is cut; the check after the sizes are set puts a name that still won't fit back.
    const wrapSideways = sideways.matches && !compactBoard.matches;
    names.forEach(n => {
      n.style.fontSize = '';
      const full = n.querySelector('.nm-full');
      const wrap = wrapSideways && n.closest('.mirror-screen') && /\s/.test(((full || n).textContent || '').trim());
      n.style.whiteSpace = wrap ? 'normal' : '';
      n.style.lineHeight = wrap ? '1' : ''; // two 11 px lines fit a 24 px square
      n.style.paddingTop = wrap ? '0' : '';
    });
    if (compactBoard.matches) return; // initials have a fixed size (styles.css)
    const sizes = names.map(n => {
      // 1 px off each: the browser rounds these. Height matters for two words in a short square.
      const room = n.parentElement.clientHeight;
      // The text's own width against the room inside the name's padding: a name box as wide as its
      // square reports no scroll overflow while CSS cuts the text with an ellipsis, so scrollWidth
      // alone can miss it. 1 px spare: the browser rounds these.
      const ncs = window.getComputedStyle(n);
      const avail = n.clientWidth - parseFloat(ncs.paddingLeft) - parseFloat(ncs.paddingRight);
      const range = document.createRange();
      range.selectNodeContents(n);
      // The range is measured on screen (after a zoom or a running scale animation); the box is not.
      const shown = n.getBoundingClientRect().width / (n.offsetWidth || 1) || 1;
      const textW = Math.max(range.getBoundingClientRect().width / shown, n.scrollWidth - (n.clientWidth - avail));
      const w = textW > avail - 1 ? (avail - 1) / textW : 1;
      const h = room && n.offsetHeight > room ? (room - 1) / n.offsetHeight : 1;
      if (!n.clientWidth || (w === 1 && h === 1)) return 0;
      const px = parseFloat(window.getComputedStyle(n).fontSize) * Math.min(w, h);
      // An upright iPad's Game Day keeps names readable: a longer one is cut short (its square's tap names it).
      const min = sideways.matches && n.closest('.mirror-screen') ? SIDEWAYS_MIN_NAME_PX : n.closest('.gd-big') ? BIG_MIN_NAME_PX : MIN_NAME_PX;
      return Math.max(min, Math.floor(px * 10) / 10);
    });
    names.forEach((n, i) => { if (sizes[i]) n.style.fontSize = sizes[i] + 'px'; });
    if (wrapSideways) {
      names.forEach(n => {
        if (n.style.whiteSpace !== 'normal') return;
        const room = n.parentElement.clientHeight;
        if (n.scrollWidth > n.clientWidth + 1 || (room && n.offsetHeight > room)) { n.style.whiteSpace = ''; n.style.lineHeight = ''; n.style.paddingTop = ''; }
      });
    }
  }

  // A resize or a turn of the phone changes how much room the axis bars have (one listener for
  // the page, as ui.js does for the team badges).
  let axisResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(axisResizeTimer);
    axisResizeTimer = setTimeout(() => { document.querySelectorAll('.pick-fill .board-grid-outer').forEach(syncCornerInsets); fitAxisLabels(document); fitNames(document); }, 120);
  });

  // The key under a full board: one entry for each border or corner mark the board can draw.
  // won: the yellow frame of a square that won a quarter (its tag names which, or on phone
  // widths its corner does). corners: the phone-width quarter corners and the red push corner;
  // styles.css shows them only where the grid draws corners. unpaid: the red dashed ring.
  function legend(opts) {
    const o = opts || {};
    const item = (cls, chip, words) => `<span class="lg ${cls}"><span class="legend-chip ${chip}" aria-hidden="true"></span>${words}</span>`;
    const parts = [];
    // Where the corner chips show (an iPhone), "Won" is enough: the chips after it name the quarter.
    if (o.won) parts.push(item('lg-won', 'is-won', o.corners ? '<span class="lg-long">Won a quarter</span><span class="lg-short">Won</span>' : 'Won a quarter'));
    if (o.corners) {
      [['1', 'Q1'], ['2', 'Q2'], ['3', 'Q3'], ['4', 'Final']].forEach(([n, words]) => parts.push(item('lg-corner', `is-corner c${n}`, words)));
      parts.push(item('lg-corner', 'is-corner c1 is-push', 'Push'));
    }
    if (o.live) parts.push(item('lg-live', 'is-live', 'Winning now'));
    if (o.live) parts.push(item('lg-near', 'is-near', 'One score away'));
    if (o.unpaid) parts.push(item('lg-unpaid', '', o.corners ? '<span class="lg-long">Not paid yet</span><span class="lg-short">Not paid</span>' : 'Not paid yet'));
    const box = document.createElement('div');
    box.className = 'board-legend';
    box.innerHTML = parts.join('');
    return box;
  }

  SBS.board = { tapNames, quarterText, renderPickBoard, renderFullBoard, renderLiveScoreBar, syncCornerInsets, fitAxisLabels, fitNames, periodLabel, pushText, legend };
})();
