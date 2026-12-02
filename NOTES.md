# Nonogram solver — design notes (v2)

Entry for make.fun bounty `nonogram-solver-01-run-20261202` ($150, deadline
4 Dec 2026 19:00 WIB). Target: WIN (rank 1), not just beating the house
baseline (line-guess 1.0.0, ≈200.000 on the practice set).

## Current status (v2, 2026-12-02)

- **grade-local: 600.000 / 1.000.000** (6/10 puzzles, 1000 pts each in the
  checker; 1.000.000 per puzzle in competition scoring).
- **Time: 12,7 s / 12,5 s** of the 60 s wall budget (two executions,
  byte-identical — deterministic, L1 regrade reproduced byte for byte).
- **Repo size: 28.012 byte, 3 code files** (limit 1 MiB). Eligible: ranked
  yes, prize yes.
- Solved: i001–i006. Unsolved: i007–i010 (the 60–70 puzzles).

## Design

`main.ts` (thin entrypoint) + `solver.ts` (core). All tuning lives in
`TUNING` at the top of `solver.ts`.

1. **Line solver** — forward/backward DP that *counts* placements
   (Float64). One solve gives the forced cells (probability 0/1) and, for
   every unknown cell, its fill probability. O(K·L) per line. All scratch
   buffers are allocated once; the search loop allocates nothing except
   one grid copy per search node.
2. **Propagation** — dirty queue: only rows/columns that changed are
   re-solved, until a fixed point. Lines that become full are still
   re-solved once (consistency check).
3. **Probing (SAC)** — when propagation stalls, every unknown cell is
   tried both ways (most-constrained cells first, bucket-sorted by
   min(row unknowns, column unknowns)). A contradiction adopts the whole
   surviving trial grid; cells both trials agree on are set at once
   (intersection, computed over the trials' changed-cell lists only).
   **Critical:** after a contradiction-adoption the pass must CONTINUE
   with the updated grid (like the kit's probe). An earlier version
   restarted the pass on every contradiction and probed ~20x fewer
   cells (3.901 vs 75.391 work on i005, 1839 vs 26 unknowns left).
4. **Branching (DFS)** — the line with the fewest unknown cells (MRV),
   then the cell whose fill probability is nearest 1/2, likelier value
   first.
5. **Deterministic budgets** — work is counted in line solves, never wall
   time; nothing reads the clock. Per-puzzle cap = area^1.5 share of
   `TUNING.totalWork`, smallest puzzles first so leftover budget rolls
   over to the big ones.

## Tuning decisions (with reasons)

- `totalWork = 1.000.000`. One line solve costs ~15–28 µs here, so 1M
  solves ≈ 15–28 s of wall time; the measured full run is 12,3 s.
  The first version used 8M — far over the 60 s limit.
- `rootProbePasses = 6, depth1ProbePasses = 3, deepProbePasses = 1,
  deepProbeCellCap = 48`. Full probing at depth 0–1, capped deeper.
- `hardProbeRatio = 0.9, hardExtraWork = 30.000`. If the root probe
  leaves >90% of the unknowns propagation left, probing is (nearly)
  useless on that puzzle: probing is switched off below the root and
  the remaining DFS work is capped at +30k. This is exactly what the
  60–70 practice puzzles look like, and it cut the full run from
  28,8 s to 12,3 s without losing any solved puzzle.

## Measured results (practice set, this machine, Node 24)

| id | size | solved | work | time | unk after prop | unk after probe | nodes | maxDepth |
|----|------|--------|------|------|----------------|-----------------|-------|----------|
| i001 | 22x17 | yes | 131 | ~0,1 s | 8 | — (solved in prop) | 1 | 0 |
| i002 | 23x20 | yes | 672 | ~0,1 s | 18 | 16 | 2 | 1 |
| i003 | 30x24 | yes | 273 | ~0,1 s | 4 | — | 1 | 0 |
| i004 | 26x21 | yes | 256 | ~0,1 s | 8 | 8 | 2 | 1 |
| i005 | 44x43 | yes | 52.902 | 0,8 s | 1874 | 26 | 6 | 5 |
| i006 | 49x40 | yes | 13.935 | 0,3 s | 1851 | 25 | 5 | 4 |
| i007 | 61x66 | no | 69.951 | ~2 s | 4024 | 4023 | 929 | 21 |
| i008 | 60x67 | no | 98.671 | ~2,5 s | 4006 | 3937 | 789 | 27 |
| i009 | 65x69 | no | 52.431 | ~1,5 s | 4484 | 4484 | 839 | 58 |
| i010 | 65x68 | no | 150.498 | ~4 s | 4416 | 4128 | 741 | 34 |

House baseline (kit `search+probe`) for comparison: i005 solved in
75.971 work / 1,7 s, i006 in 8.708 / 0,24 s, **i007 timed out at 300 s**.
My probe on i005 reaches the identical grid as the kit's probe with
less work (52.169 vs 75.391) thanks to the prioritised probing order.

## Why the 60–70 puzzles resist (measured, not guessed)

- Root probing is nearly dead there: i007 finds 1 contradiction in
  4024 probes (unknowns 4024 → 4023); i009 finds 0. Single-cell trials
  propagate only a handful of cells, so there is almost nothing to
  force. (On i005 the same probing leaves 26 unknowns.)
- Cell-DFS: 2M work / 54k nodes / depth 101 on i007, min unknowns
  2617 — the tree is astronomically wide and value ordering cannot
  find a solution path. Probing eats 99% of the work at depth ≥2.
- Greedy (most-certain cell first, no backtrack): contradicts at pick
  76 (i008) / 274 (i007). Per-line marginals are overconfident and
  misleading — row and column marginals ignore their interaction.
- Row-sequential sampling (sample a placement per row, consistent with
  column-feasibility masks; MRV row first; uniform or marginal-tilted):
  dies after 4–7 rows — a random consistent row almost always makes
  some other row/column impossible. Rows must be globally coordinated.
- Single-cell simulated annealing (energy = min-flips distance):
  1830 → ~190 after 1,5M steps, then plateaus; restarts don't help.
  Deep local minima.
- Row-based local search (rows always valid placements, energy =
  column min-flips distance): 900 → ~550 after 6000 moves, still
  far from 0. Uniform candidate placements are too weak.

## Concrete next steps for a v3 round (if rank drops / to chase 10/10)

1. **Belief propagation + decimation** (most principled): generalise
   the line DP to *weighted* counts, iterate row/column marginals
   (loopy BP) until they agree, set the most extreme cells, repeat
   with hard propagation + probing. This is the standard tool for
   random CSPs near the phase transition and directly attacks the
   "marginals are misleading" problem. Needs a weighted `solveLine`.
2. **Smarter local search**: row moves with *guided* candidates
   (weighted-DP sampling tilted by column marginals, not uniform),
   plus the O(K) incremental column-distance evaluation from
   min-plus fwd/bwd tables (recompute tables only on accept). The
   uniform-candidate row-LS above is the baseline to beat.
3. **Faster line solves**: the measured 15–28 µs per solve is mostly
   overhead (subarray views, bounds checks). Passing base+stride
   instead of views and using Int32 counts where safe would buy
   ~2–3x more search per second. Only worth it together with (1)/(2).
4. **Verify the scored set behaves like practice**: the generator
   draws the same tiers, but a scored 60–70 puzzle might probe
   better than practice's — the `hardProbeRatio` adaptivity already
   handles that (a puzzle whose root probe works keeps its full
   budget). If a scored big puzzle probes well, v2 may solve 7–8/10
   with no code change.

## Dev scripts (not part of the entry)

`dev/diag.mjs` (one puzzle, full stats), `dev/verify.mjs` (kit
checker over an output dir), `dev/diag11.mjs` (row local search),
`dev/diag12.mjs` (single-cell annealing). They import `../repo/solver.ts`.
