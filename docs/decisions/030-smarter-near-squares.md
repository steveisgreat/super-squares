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
  `{ possession, ownYard, lastId, lastSide, touchdown }` (sides `home` / `away`; `ownYard` is the
  ball's distance from the offense's own goal line, read from `possessionText`). The slate stamps a
  touchdown with the scorer's total when first seen (`tdScore`, carried while the last play stays
  the same). `applyToGame` adds `liveScore.possession`, `liveScore.ownYard` and `liveScore.tryPending` (`a` / `b`);
  the try is pending only while the scorer's total still equals `tdScore`. All three join the ETag.
- **Two-point chart:** after a touchdown, a team trailing by 2, 5, 9 or 12, or leading by 1 or 5,
  goes for two, counted from the 4th quarter on (overtime included; an unknown quarter counts as
  early).
- **Near squares (NFL):**
  - try pending: only the scorer's +1 square, or its +2 square **instead** when the chart says go
    for two;
  - a team has the ball: its +7, +3, +6 squares are near (+8 in place of +7 when the chart
    says go for two after a touchdown); the other team's +7, +6 (a turnover returned) and +2 (a
    safety) are **dimmed** (`dimKeys`, `.live-dim`: a fainter, slower ping). **When the offense
    is inside its own 5-yard line, the safety square is near**, and the Live tab says a safety is
    in play. Impossible plays never show: the offense cannot score 2 on a drive, the defense
    cannot kick a field goal;
  - no ESPN situation (between plays, or the BALLDONTLIE fallback): both teams, +2, +3, +6, +7,
    with +8 in place of +7 under the chart.
- **Simulation mode plays the same signals** (`simSituation` in `public/compute.js`, from the plan and
  the clock, nothing stored): a touchdown shows as 6 with the try pending for 8 s (never past its
  quarter, so the try counts in the quarter it was scored), nobody has the ball for 4 s after a score,
  and drives alternate every 30 s, the scoring team holding the ball on the drive before its score.
  Field position is simulated too: each drive starts 2 to 34 yards from the offense's goal (fixed by
  when it ends, so some start inside the 5) and moves to the end zone, about the 30 for a field goal,
  or about 35 yards for a drive without points.
- NBA and other leagues are unchanged. Nothing that pays reads any of this.

## Consequences
- Fewer, likelier near squares on the TV, Party View and Game Day. The Game Day board (wide and
  phone) shows the same pulse, except on a board scored by hand; wide Game Day has a Live tab once
  the grid is locked.
- **Player View's Live tab groups them by likelihood:** "Likely next" (the team with the ball, or
  the try after a touchdown, with a line saying which) and "Could happen" (the dimmed squares,
  marked "Long shot" on My Squares). With no possession it stays one "One score away" list.
  Near squares are listed likeliest first: NFL +7, +3, +6, +2; NBA +2, +1, +3.
- **Each near square says who and what to root for** (`reasons` from `computeLiveHighlight`):
  "Commanders +3 field goal", "Bengals +2 safety", "Bengals +7 defensive touchdown".
- ESPN lags the broadcast (up to ~40 s in the probe), so the try window can be over before the
  board shows it.
