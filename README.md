# Nonogram solver — make.fun bounty nonogram-solver-01

Solves all 10 nonograms of a set in one run, well inside the 60-second
budget. Deterministic: two runs are byte-identical.

## How to run

```sh
node main.ts
# or, on the practice set:
MAKEFUN_INPUT_DIR=path/to/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/puzzle.txt` (or `$MAKEFUN_INPUT_DIR`), writes
`/output/<id>/solution.txt` (or `$MAKEFUN_OUTPUT_DIR`).

## Files

- `main.ts` — thin entrypoint: read puzzles, share the work budget across
  them (smallest first, leftover rolls over to the big ones), write answers.
- `solver.ts` — the solver core: counting-DP line solver (with fill
  probabilities), dirty-queue propagation, SAC probing, MRV depth-first
  search. All tuning knobs live in `TUNING` at the top of `solver.ts`.
- `NOTES.md` — design, tuning decisions and measured results per puzzle.
- `LICENSE` — MIT (from the kit starter).

## Method (one paragraph)

Each line is solved exactly by a forward/backward DP that counts
placements, so every solve also gives each unknown cell's fill probability.
Propagation re-solves only dirty rows/columns until a fixed point. When it
stalls, probing tries every unknown cell both ways: a contradiction adopts
the surviving trial wholesale, and cells both trials agree on are set at
once. Branching picks the line with the fewest unknowns, then the cell
whose fill probability is nearest 1/2, trying the likelier value first.
Work is budgeted in line solves (never wall time), so the run is
deterministic and the big puzzles get the leftover budget of the small ones.
