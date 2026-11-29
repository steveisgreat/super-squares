# 031 — Score keeping on Manual boards; keyboard scoring removed

**Date:** 2026-11-29 · **Status:** accepted (Steve chose the defaults 2026-11-29) ·
**Related:** 025 (score pad), 026 (settings after the lock), 030 (smarter near squares), R25 part b

## Context
The Live tab, the Game Day board pulse and the TV pulse follow a live score. On a Manual board
that score is whatever the host last entered. A host who enters scores only at quarter ends gives
a stale score mid-quarter, so "Winning now", the near squares and the pulse would mislead. A host
who taps every score on the pad gives a score as live as a feed. Keyboard scoring on a laptop
(R25 part b) was found not to be needed.

## Decision
- **A Manual board has a "How will you keep score?" setting** (`handScoring`): `quarters`,
  "Quarter ends only" (the default, also what an unset value means), or `every`, "Every score".
  It shows in the New Game form and the Edit settings screen only when Scoring is Manual, is saved
  only for a Manual board (and only when `every`), and is cleared when Scoring changes away from
  Manual. The server refuses it on a Live or Simulation board.
- **The host can change it at any stage**, with no warning: it changes only what screens show,
  nothing that pays.
- **`followsHostScore(game)`** in `public/compute.js` is the one check: Manual and `every`.
  `computeLiveHighlight` returns null for a Manual board unless it holds, so the Live tab, the Game
  Day board, the TV and Party View all follow the setting. With no possession on a hand-kept score,
  the near squares are one "One score away" list.
- **Keyboard scoring is removed**: the switch, the key letters on the pad, the key handler and
  `scoreKeyOp` with its tests. The pad's Undo (`inverseScoreOp`) stays.

## Consequences
- Existing Manual boards read as "Quarter ends only": no pulse and a Quarters-only Live tab until
  the host turns on "Every score". Before this, the TV pulsed on a Manual board's last entered score.
