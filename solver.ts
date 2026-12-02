// Nonogram solver core: counting-DP line solver + SAC probing + MRV depth-first search.
//
// Own implementation, written from scratch for this entry. See NOTES.md for
// the design, the tuning decisions and the measured results.
//
//  - Every line is solved exactly by a forward/backward dynamic program that
//    *counts* placements (Float64), so each solve also yields, for every
//    unknown cell, the probability that it is filled. Forced cells are the
//    ones with probability 0 or 1.
//  - Propagation runs on a dirty queue: only rows/columns that changed are
//    re-solved, until a fixed point.
//  - Probing (singleton arc consistency): when propagation stalls, each
//    unknown cell is tried both ways on a copy; a contradiction rules the
//    tried value out (the whole surviving trial grid is adopted), and cells
//    both trials agree on are set at once (intersection).
//  - Branching picks the line with the fewest unknown cells (MRV), then the
//    cell whose fill probability is nearest 1/2, trying the more likely
//    value first.
//  - Determinism: the work budget is counted in line solves, never in wall
//    time; nothing here reads the clock. Two runs are byte-identical.
//  - All scratch buffers are allocated once; the search loop allocates
//    nothing except one grid copy per search node.
//
// All tuning lives in TUNING below: one place, easy to change per round.
export const UNKNOWN = 0;
export const FILLED = 1;
export const EMPTY = 2;

// Propagation / probing / search outcomes.
export const STUCK = 0;
export const SOLVED = 1;
export const CONTRA = 2;
export const BUDGET = 3;

/** All tuning knobs in one place. Change here, re-run, compare. */
export const TUNING = {
  /** Total line-solve budget for the whole run (all puzzles together).
   *  Calibrated so the whole run stays ~20 s on this machine: one line
   *  solve costs ~15-28 us here, so 1M solves ~= 15-28 s. The big puzzles
   *  cannot be solved by this search anyway, so extra budget there only
   *  burns wall time; the small/medium puzzles need <70k between them. */
  totalWork: 1_000_000,
  /** Probing passes at the search root (depth 0). */
  rootProbePasses: 6,
  /** Probing passes one level down (depth 1). */
  depth1ProbePasses: 3,
  /** Probing passes deeper than depth 1. */
  deepProbePasses: 1,
  /** Max probed cells per pass deeper than depth 1 (Infinity at depth 0-1). */
  deepProbeCellCap: 48,
  /** If the root probe leaves more than this fraction of the unknowns that
   *  propagation left, probing is (nearly) useless on this puzzle: turn
   *  probing off below the root and cap the remaining DFS work. This is
   *  what the 60-70 practice puzzles look like (root probe moves ~0-6%),
   *  while the solvable ones move >95%. */
  hardProbeRatio: 0.9,
  /** Extra DFS work allowed on a "hard" puzzle after the root probe. */
  hardExtraWork: 30000,
};

export interface Puzzle {
  id: string;
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

export function readPuzzle(id: string, text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    id,
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

export function gridText(p: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

/**
 * Solver for one puzzle. Owns every scratch buffer; all solving is
 * sequential, so one set of buffers is shared by propagation, probing and
 * search. `cap` is this puzzle's line-solve budget; `work` counts them.
 */
export class Solver {
  W: number;
  H: number;
  rows: number[][];
  cols: number[][];
  cap: number;
  work = 0;
  budgetOut = false;
  // Status/unknowns of the most recent propagate/probe call.
  pUnknown = 0;
  // Probing knobs for the current node, set by dfs() per depth.
  probePasses = TUNING.rootProbePasses;
  probeCellCap = 1e9;
  // Diagnostics (read-only for callers; not used for decisions).
  nodes = 0;
  maxDepth = 0;
  probeWork = 0;
  rootUnknownAfterProp = -1;
  rootUnknownAfterProbe = -1;
  traceProbe = false;
  probeTrace: string[] = [];
  minUnknown = Infinity; // smallest unknown count ever seen at a dfs node (after probing)
  probeOff = false; // set when the root probe proves (nearly) useless on this puzzle

  // --- scratch (allocated once) ---
  S1: number; // fwd stride (Lmax + 1)
  S2: number; // bwd stride (Lmax + 2)
  fwd: Float64Array;
  bwd: Float64Array;
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  diff: Float64Array;
  colBuf: Int8Array; // one column copied out of the grid
  outBuf: Int8Array; // one solved line
  probBuf: Float64Array; // one line's fill probabilities
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  tRowDirty: Uint8Array; // trial propagation dirty sets
  tColDirty: Uint8Array;
  trialA: Int8Array;
  trialB: Int8Array;
  chA: Int32Array; // cells changed by trial A / B
  chB: Int32Array;
  chN = 0; // changed count of the most recent propagate()
  interList: Int32Array; // intersection cells found by probing
  rowUnk: Int32Array;
  colUnk: Int32Array;
  order: Int32Array; // probing order scratch
  bucketHead: Int32Array;
  bucketNext: Int32Array;

  constructor(p: Puzzle, cap: number) {
    this.W = p.width;
    this.H = p.height;
    this.rows = p.rows;
    this.cols = p.cols;
    this.cap = cap;
    const Lmax = Math.max(p.width, p.height);
    let kMax = 0;
    for (const c of p.rows) kMax = Math.max(kMax, c.length);
    for (const c of p.cols) kMax = Math.max(kMax, c.length);
    this.S1 = Lmax + 1;
    this.S2 = Lmax + 2;
    this.fwd = new Float64Array((kMax + 1) * this.S1);
    this.bwd = new Float64Array((kMax + 1) * this.S2);
    this.emptyBefore = new Int32Array(Lmax + 1);
    this.filledBefore = new Int32Array(Lmax + 1);
    this.diff = new Float64Array(Lmax + 1);
    this.colBuf = new Int8Array(Lmax);
    this.outBuf = new Int8Array(Lmax);
    this.probBuf = new Float64Array(Lmax);
    this.rowDirty = new Uint8Array(p.height);
    this.colDirty = new Uint8Array(p.width);
    this.tRowDirty = new Uint8Array(p.height);
    this.tColDirty = new Uint8Array(p.width);
    const N = p.width * p.height;
    this.trialA = new Int8Array(N);
    this.trialB = new Int8Array(N);
    this.chA = new Int32Array(N);
    this.chB = new Int32Array(N);
    this.interList = new Int32Array(N);
    this.rowUnk = new Int32Array(p.height);
    this.colUnk = new Int32Array(p.width);
    this.order = new Int32Array(N);
    this.bucketHead = new Int32Array(Lmax + 2);
    this.bucketNext = new Int32Array(N);
  }

  /**
   * Solve one line exactly. `line` (length L) holds UNKNOWN/FILLED/EMPTY,
   * `clue` its block lengths. Writes every cell all consistent placements
   * agree on into `out` (UNKNOWN where they disagree); when `prob` is
   * given, also writes each unknown cell's fill probability. Returns false
   * when no placement fits (contradiction).
   */
  solveLine(line: Int8Array, clue: number[], out: Int8Array, prob: Float64Array | null): boolean {
    const L = line.length;
    const k = clue.length;
    const S1 = this.S1;
    const S2 = this.S2;
    const fwd = this.fwd;
    const bwd = this.bwd;
    const emptyBefore = this.emptyBefore;
    const filledBefore = this.filledBefore;
    emptyBefore[0] = 0;
    filledBefore[0] = 0;
    for (let i = 0; i < L; i++) {
      emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
      filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
    }
    // fwd[j * S1 + i]: ways to place blocks 0..j-1 inside [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = filledBefore[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * S1;
      const prev = (j - 1) * S1;
      fwd[base] = 0;
      for (let i = 1; i <= L; i++) {
        let v = 0;
        if (line[i - 1] !== FILLED) v += fwd[base + i - 1];
        const s = i - len;
        if (s >= 0 && emptyBefore[i] - emptyBefore[s] === 0) {
          if (j === 1) v += fwd[s];
          else if (s >= 1 && line[s - 1] !== FILLED) v += fwd[prev + s - 1];
        }
        fwd[base + i] = v;
      }
    }
    const total = fwd[k * S1 + L];
    if (total === 0) return false;
    // bwd[j * S2 + i]: ways to place blocks j..k-1 inside [i, L).
    for (let i = 0; i <= L; i++) bwd[k * S2 + i] = filledBefore[L] - filledBefore[i] === 0 ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j]!;
      const base = j * S2;
      const next = (j + 1) * S2;
      bwd[base + L] = 0;
      for (let i = L - 1; i >= 0; i--) {
        let v = 0;
        if (line[i] !== FILLED) v += bwd[base + i + 1];
        const e = i + len;
        if (e <= L && emptyBefore[e] - emptyBefore[i] === 0) {
          if (j === k - 1) v += bwd[k * S2 + e];
          else if (e < L && line[e] !== FILLED) v += bwd[next + e + 1];
        }
        bwd[base + i] = v;
      }
    }
    // Fill counts per cell, via a difference array over block placements.
    const diff = this.diff;
    for (let c = 0; c <= L; c++) diff[c] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      const fj = j * S1;
      const bj = (j + 1) * S2;
      for (let s = 0; s + len <= L; s++) {
        if (emptyBefore[s + len] - emptyBefore[s] !== 0) continue;
        let left: number;
        if (j === 0) left = fwd[s];
        else {
          if (s < 1 || line[s - 1] === FILLED) continue;
          left = fwd[fj + s - 1];
        }
        if (left === 0) continue;
        const e = s + len;
        let right: number;
        if (j === k - 1) right = bwd[k * S2 + e];
        else {
          if (e >= L || line[e] === FILLED) continue;
          right = bwd[bj + e + 1];
        }
        if (right === 0) continue;
        const w = left * right;
        diff[s] += w;
        diff[e] -= w;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += diff[c];
      const fillCnt = run;
      const cell = line[c]!;
      if (cell === FILLED) {
        out[c] = FILLED;
        if (prob) prob[c] = 1;
        continue;
      }
      if (cell === EMPTY) {
        out[c] = EMPTY;
        if (prob) prob[c] = 0;
        continue;
      }
      let emptyCnt = 0;
      for (let j = 0; j <= k; j++) emptyCnt += fwd[j * S1 + c] * bwd[j * S2 + c + 1];
      if (fillCnt === 0 && emptyCnt === 0) return false;
      if (fillCnt === 0) {
        out[c] = EMPTY;
        if (prob) prob[c] = 0;
      } else if (emptyCnt === 0) {
        out[c] = FILLED;
        if (prob) prob[c] = 1;
      } else {
        out[c] = UNKNOWN;
        if (prob) prob[c] = fillCnt / (fillCnt + emptyCnt);
      }
    }
    return true;
  }

  /**
   * Line solving to a fixed point on `grid` (changed in place), starting
   * from the dirty rows/columns given. `unknown` is the grid's unknown
   * count on entry; on return this.pUnknown holds the count after. When
   * `changed` is given, every cell set is appended to it (this.chN counts
   * them). Returns STUCK / SOLVED / CONTRA / BUDGET. On return the dirty
   * arrays are all zero.
   */
  propagate(
    grid: Int8Array,
    rowDirty: Uint8Array,
    colDirty: Uint8Array,
    unknown: number,
    changed: Int32Array | null,
  ): number {
    const W = this.W;
    const H = this.H;
    let unk = unknown;
    this.chN = 0;
    for (;;) {
      let more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        const base = y * W;
        if (++this.work > this.cap) {
          this.pUnknown = unk;
          return BUDGET;
        }
        if (!this.solveLine(grid.subarray(base, base + W), this.rows[y]!, this.outBuf, null)) {
          this.pUnknown = unk;
          return CONTRA;
        }
        for (let x = 0; x < W; x++) {
          const v = this.outBuf[x]!;
          if (v !== grid[base + x]) {
            grid[base + x] = v;
            colDirty[x] = 1;
            more = true;
            unk--;
            if (changed) changed[this.chN++] = base + x;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + x]!;
        if (++this.work > this.cap) {
          this.pUnknown = unk;
          return BUDGET;
        }
        if (!this.solveLine(this.colBuf.subarray(0, H), this.cols[x]!, this.outBuf, null)) {
          this.pUnknown = unk;
          return CONTRA;
        }
        for (let y = 0; y < H; y++) {
          const v = this.outBuf[y]!;
          if (v !== grid[y * W + x]) {
            grid[y * W + x] = v;
            rowDirty[y] = 1;
            more = true;
            unk--;
            if (changed) changed[this.chN++] = y * W + x;
          }
        }
      }
      if (!more) break;
    }
    this.pUnknown = unk;
    return unk === 0 ? SOLVED : STUCK;
  }

  /** One trial: copy `grid`, set `cell` to `value`, propagate from that cell's row/column only. */
  trial(grid: Int8Array, cell: number, value: number, outGrid: Int8Array, chList: Int32Array, unknown: number): number {
    outGrid.set(grid);
    outGrid[cell] = value;
    this.tRowDirty.fill(0);
    this.tColDirty.fill(0);
    this.tRowDirty[(cell / this.W) | 0] = 1;
    this.tColDirty[cell % this.W] = 1;
    return this.propagate(outGrid, this.tRowDirty, this.tColDirty, unknown - 1, chList);
  }

  /**
   * Probing on `grid` (changed in place, must already be at a fixed
   * point). Tries every unknown cell both ways (most constrained cells
   * first); a contradiction adopts the surviving trial wholesale, and
   * cells both trials agree on are set at once. Returns STUCK / SOLVED /
   * CONTRA / BUDGET; this.pUnknown is updated.
   */
  probe(grid: Int8Array, unknown: number): number {
    const W = this.W;
    const H = this.H;
    const work0 = this.work;
    let unk = unknown;
    for (let pass = 0; pass < this.probePasses; pass++) {
      if (unk === 0) {
        this.pUnknown = 0;
        this.probeWork += this.work - work0;
        return SOLVED;
      }
      // Unknown counts per row/column, then cells ordered by
      // min(row unknowns, column unknowns), ascending (bucket sort).
      this.rowUnk.fill(0);
      this.colUnk.fill(0);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (grid[y * W + x] === UNKNOWN) {
            this.rowUnk[y]++;
            this.colUnk[x]++;
          }
        }
      }
      const maxKey = Math.max(W, H) + 1;
      for (let b = 0; b <= maxKey; b++) this.bucketHead[b] = -1;
      let orderN = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (grid[y * W + x] !== UNKNOWN) continue;
          const key = Math.min(this.rowUnk[y]!, this.colUnk[x]!);
          const cell = y * W + x;
          this.bucketNext[cell] = this.bucketHead[key]!;
          this.bucketHead[key] = cell;
        }
      }
      for (let b = 1; b <= maxKey; b++) {
        let c = this.bucketHead[b]!;
        while (c !== -1) {
          this.order[orderN++] = c;
          c = this.bucketNext[c]!;
        }
      }
      let moved = false;
      let probed = 0;
      let nContra = 0;
      let nInter = 0;
      const passWork0 = this.work;
      for (let oi = 0; oi < orderN; oi++) {
        const cell = this.order[oi]!;
        if (grid[cell] !== UNKNOWN) continue;
        if (++probed > this.probeCellCap) break;
        const sA = this.trial(grid, cell, FILLED, this.trialA, this.chA, unk);
        const nA = this.chN;
        const unkA = this.pUnknown;
        if (sA === SOLVED) {
          grid.set(this.trialA);
          this.pUnknown = 0;
          this.probeWork += this.work - work0;
          return SOLVED;
        }
        if (sA === BUDGET) {
          this.probeWork += this.work - work0;
          return BUDGET;
        }
        const sB = this.trial(grid, cell, EMPTY, this.trialB, this.chB, unk);
        const nB = this.chN;
        const unkB = this.pUnknown;
        if (sB === SOLVED) {
          grid.set(this.trialB);
          this.pUnknown = 0;
          this.probeWork += this.work - work0;
          return SOLVED;
        }
        if (sB === BUDGET) {
          this.probeWork += this.work - work0;
          return BUDGET;
        }
        if (sA === CONTRA && sB === CONTRA) {
          this.probeWork += this.work - work0;
          return CONTRA;
        }
        if (sA === CONTRA) {
          // The filled trial contradicts, so the cell is empty: adopt the
          // whole surviving trial grid (all its deductions hold) and keep
          // probing the rest of this pass on the updated grid.
          grid.set(this.trialB);
          unk = unkB;
          moved = true;
          nContra++;
          continue;
        }
        if (sB === CONTRA) {
          grid.set(this.trialA);
          unk = unkA;
          moved = true;
          nContra++;
          continue;
        }
        // Intersection: cells decided identically in both trials.
        let inter = 0;
        if (nA <= nB) {
          for (let i = 0; i < nA; i++) {
            const c = this.chA[i]!;
            if (grid[c] === UNKNOWN && this.trialA[c] !== UNKNOWN && this.trialA[c] === this.trialB[c]) {
              this.interList[inter++] = c;
            }
          }
        } else {
          for (let i = 0; i < nB; i++) {
            const c = this.chB[i]!;
            if (grid[c] === UNKNOWN && this.trialB[c] !== UNKNOWN && this.trialA[c] === this.trialB[c]) {
              this.interList[inter++] = c;
            }
          }
        }
        if (inter > 0) {
          nInter += inter;
          this.rowDirty.fill(0);
          this.colDirty.fill(0);
          for (let i = 0; i < inter; i++) {
            const c = this.interList[i]!;
            grid[c] = this.trialA[c]!;
            this.rowDirty[(c / W) | 0] = 1;
            this.colDirty[c % W] = 1;
          }
          const st = this.propagate(grid, this.rowDirty, this.colDirty, unk - inter, null);
          unk = this.pUnknown;
          if (st === SOLVED) {
            this.probeWork += this.work - work0;
            return SOLVED;
          }
          if (st === CONTRA) {
            this.probeWork += this.work - work0;
            return CONTRA;
          }
          if (st === BUDGET) {
            this.probeWork += this.work - work0;
            return BUDGET;
          }
          moved = true;
        }
        if (this.work >= this.cap) {
          this.probeWork += this.work - work0;
          return BUDGET;
        }
      }
      if (this.traceProbe) {
        this.probeTrace.push(
          `pass=${pass} orderN=${orderN} probed=${probed} contra=${nContra} interCells=${nInter} work=${this.work - passWork0} unk=${unk}`,
        );
      }
      if (!moved) break;
    }
    this.pUnknown = unk;
    this.probeWork += this.work - work0;
    return unk === 0 ? SOLVED : STUCK;
  }

  /** Branching cell: MRV line (fewest unknowns), then the cell whose fill probability is nearest 1/2. */
  pickBranch(grid: Int8Array): { cell: number; value: number } {
    const W = this.W;
    const H = this.H;
    let bestUnk = Infinity;
    let bestIsRow = true;
    let bestIdx = 0;
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestUnk) {
        bestUnk = n;
        bestIsRow = true;
        bestIdx = y;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestUnk) {
        bestUnk = n;
        bestIsRow = false;
        bestIdx = x;
      }
    }
    let cell = -1;
    let bestP = -1;
    if (bestIsRow) {
      const base = bestIdx * W;
      this.solveLine(grid.subarray(base, base + W), this.rows[bestIdx]!, this.outBuf, this.probBuf);
      for (let x = 0; x < W; x++) {
        if (grid[base + x] !== UNKNOWN) continue;
        const d = 0.5 - Math.abs(this.probBuf[x]! - 0.5);
        if (d > bestP) {
          bestP = d;
          cell = base + x;
        }
      }
      return { cell, value: this.probBuf[cell - base]! >= 0.5 ? FILLED : EMPTY };
    }
    for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + bestIdx]!;
    this.solveLine(this.colBuf.subarray(0, H), this.cols[bestIdx]!, this.outBuf, this.probBuf);
    for (let y = 0; y < H; y++) {
      if (grid[y * W + bestIdx] !== UNKNOWN) continue;
      const d = 0.5 - Math.abs(this.probBuf[y]! - 0.5);
      if (d > bestP) {
        bestP = d;
        cell = y * W + bestIdx;
      }
    }
    return { cell, value: this.probBuf[(cell / W) | 0]! >= 0.5 ? FILLED : EMPTY };
  }

  /** Depth-first search from a grid at a fixed point. Returns a solved grid, or null. */
  dfs(grid: Int8Array, unknown: number, depth: number): Int8Array | null {
    if (unknown === 0) return grid;
    this.nodes++;
    if (depth > this.maxDepth) this.maxDepth = depth;
    if (depth === 0) {
      this.probePasses = TUNING.rootProbePasses;
      this.probeCellCap = 1e9;
    } else if (this.probeOff) {
      this.probePasses = 0;
      this.probeCellCap = 0;
    } else if (depth === 1) {
      this.probePasses = TUNING.depth1ProbePasses;
      this.probeCellCap = 1e9;
    } else {
      this.probePasses = TUNING.deepProbePasses;
      this.probeCellCap = TUNING.deepProbeCellCap;
    }
    const st = this.probe(grid, unknown);
    if (st === SOLVED) return grid;
    if (st === CONTRA) return null;
    if (st === BUDGET) {
      this.budgetOut = true;
      return null;
    }
    const unk = this.pUnknown;
    if (depth === 0) {
      this.rootUnknownAfterProbe = unk;
      if (unk > TUNING.hardProbeRatio * this.rootUnknownAfterProp) {
        // Probing is (nearly) useless here: stop spending work on it.
        this.probeOff = true;
        this.cap = Math.min(this.cap, this.work + TUNING.hardExtraWork);
      }
    }
    if (unk < this.minUnknown) this.minUnknown = unk;
    if (unk === 0) return grid;
    const { cell, value } = this.pickBranch(grid);
    for (const v of [value, 3 - value]) {
      if (this.budgetOut) return null;
      const child = grid.slice();
      child[cell] = v;
      this.rowDirty.fill(0);
      this.colDirty.fill(0);
      this.rowDirty[(cell / this.W) | 0] = 1;
      this.colDirty[cell % this.W] = 1;
      const s = this.propagate(child, this.rowDirty, this.colDirty, unk - 1, null);
      if (s === CONTRA) continue;
      if (s === BUDGET) {
        this.budgetOut = true;
        return null;
      }
      if (s === SOLVED) return child;
      const r = this.dfs(child, this.pUnknown, depth + 1);
      if (r) return r;
      if (this.budgetOut) return null;
    }
    return null;
  }

  /** Solve the puzzle; returns the grid (solved or best-effort partial). */
  solve(): { grid: Int8Array; solved: boolean } {
    const grid = new Int8Array(this.W * this.H);
    this.rowDirty.fill(1);
    this.colDirty.fill(1);
    const st = this.propagate(grid, this.rowDirty, this.colDirty, this.W * this.H, null);
    if (st === SOLVED) return { grid, solved: true };
    if (st === CONTRA || st === BUDGET) {
      if (st === BUDGET) this.budgetOut = true;
      return { grid, solved: false };
    }
    this.rootUnknownAfterProp = this.pUnknown;
    const r = this.dfs(grid, this.pUnknown, 0);
    if (r) return { grid: r, solved: true };
    return { grid, solved: false };
  }
}
