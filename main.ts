// Nonogram solver entrypoint (thin): read puzzles, solve each with the
// core in solver.ts, write solutions. See NOTES.md for the design and the
// measured results. Run with plain `node main.ts` (Node 22+).
//
// Contract (kit starter): reads /input/<id>/puzzle.txt (or
// $MAKEFUN_INPUT_DIR), writes /output/<id>/solution.txt (or
// $MAKEFUN_OUTPUT_DIR), creating the directory. Deterministic: budgets are
// counted in line solves (see TUNING in solver.ts), never in wall time.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Solver, TUNING, gridText, readPuzzle } from './solver.ts';

const DEBUG = process.env.NONO_DEBUG === '1';
function dbg(...args: unknown[]): void {
  if (DEBUG) console.error(...args);
}

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  const puzzles = ids.map((id) => readPuzzle(id, readFileSync(join(I, id, 'puzzle.txt'), 'utf8')));
  // Solve smallest first so leftover budget rolls over to the big puzzles.
  const order = [...puzzles].sort((a, b) => a.width * a.height - b.width * b.height || (a.id < b.id ? -1 : 1));
  const weights = order.map((p) => Math.pow(p.width * p.height, 1.5));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map((w) => Math.floor((TUNING.totalWork * w) / wSum));
  let pool = TUNING.totalWork;
  const results = new Map<string, { grid: Int8Array; solved: boolean; work: number }>();
  for (let i = 0; i < order.length; i++) {
    const p = order[i]!;
    const reservedAfter = shares.slice(i + 1).reduce((a, b) => a + b, 0);
    const cap = Math.max(0, pool - reservedAfter);
    const solver = new Solver(p, cap);
    const { grid, solved } = solver.solve();
    dbg(
      `${p.id} ${p.width}x${p.height} solved=${solved} work=${solver.work} cap=${cap} ` +
        `budgetOut=${solver.budgetOut} unkProp=${solver.rootUnknownAfterProp} ` +
        `unkProbe=${solver.rootUnknownAfterProbe} probeWork=${solver.probeWork} ` +
        `nodes=${solver.nodes} maxDepth=${solver.maxDepth}`,
    );
    pool -= solver.work;
    results.set(p.id, { grid, solved, work: solver.work });
  }
  for (const p of puzzles) {
    const r = results.get(p.id)!;
    mkdirSync(join(O, p.id), { recursive: true });
    writeFileSync(join(O, p.id, 'solution.txt'), gridText(p, r.grid));
  }
}

main();
