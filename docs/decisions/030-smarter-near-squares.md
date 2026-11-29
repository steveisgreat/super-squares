# 030 — Smarter near squares: who has the ball, the try after a touchdown, and the two-point chart

**Date:** 2026-11-29 · **Status:** accepted (Steve chose the rules 2026-11-29) ·
**Related:** 001 (score providers, the slate), 028 (square highlights)

## Context
The live highlight (`computeLiveHighlight` in `public/compute.js`) marked every square one NFL
score away for either team: +2, +3, +6, +7 and +8. At 7–7 it lit two 7-5 squares for a touchdown
plus a two-point try, which teams attempt on only about one touchdown in ten. ESPN's scoreboard,
which we already fetch, carries a `situation` block during NFL games: the team with the ball
(`possession`) and the last play (`lastPlay`, with `scoreValue` and team). Saved responses from
the 2026-11-23 probe show the touchdown-then-try sequence ("Rushing Touchdown", 6, then "Extra
Point Good", 1, one 15 s refresh later), and one case where the total already held the extra point
while the last play still read "Touchdown". There is no wall-clock time for a score.

## Decision
- **The ESPN adapter keeps a small `play` record** per NFL game in progress:
  `{ possession, lastId, lastSide, touchdown }` (sides `home` / `away`). The slate stamps a
  touchdown with the scorer's total when first seen (`tdScore`, carried while the last play stays
  the same). `applyToGame` adds `liveScore.possession` and `liveScore.tryPending` (`a` / `b`);
  the try is pending only while the scorer's total still equals `tdScore`. Both join the ETag.
- **Two-point chart:** after a touchdown, a team trailing by 2, 5, 9 or 12, or leading by 1 or 5,
  goes for two, counted from the 4th quarter on (overtime included; an unknown quarter counts as
  early).
- **Near squares (NFL):**
  - try pending: only the scorer's +1 square, or its +2 square **instead** when the chart says go
    for two;
  - a team has the ball: its +2, +3, +6, +7 squares are near (+8 in place of +7 when the chart
    says go for two after a touchdown); the other team's squares are **dimmed** (`dimKeys`,
    `.live-dim`: a fainter, slower ping);
  - no ESPN situation (between plays, or the BALLDONTLIE fallback): both teams, +2, +3, +6, +7,
    with +8 in place of +7 under the chart.
- NBA and other leagues are unchanged. Nothing that pays reads any of this.

## Consequences
- Fewer, likelier near squares on the TV, Party View and Game Day. Player View's "Close" list
  shows near squares only, not dimmed ones.
- ESPN lags the broadcast (up to ~40 s in the probe), so the try window can be over before the
  board shows it.
