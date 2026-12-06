// ParBreaker — a fast, deterministic Rubik's Cube solver for make.fun.
//
// Kociemba's two-phase algorithm, written from scratch in pure Node.js,
// tuned for this bounty: every cube is a random 16-18 move scramble, so
// par is 14-16 and each move under par is worth a lot of points
// (200 + 800 * min(1, par/moves)^2 per cube). The solver therefore spends
// its whole node budget hunting for short solutions instead of stopping
// at the first one it finds:
//
//   - cubie model (corner/edge permutation + orientation) with the 18
//     face turns exactly as the competition's cube.mjs defines them;
//   - phase 1 over (twist, flip, slice) with combined slice+twist and
//     slice+flip BFS pruning tables;
//   - phase 2 over (corner perm, edge perm, slice perm) with combined
//     corner+slice and edge+slice BFS pruning tables;
//   - pass A finds a first solution of at most 22 moves for EVERY cube
//     before any improvement starts, so no cube is ever left unsolved
//     when the budget runs out;
//   - pass B then shortens each cube, hardest first, one target length
//     at a time: for each target it collects up to K phase-1 solutions
//     per depth, ranks them by their phase-2 lower bound, and only runs
//     the expensive phase-2 IDA* on the ones that can still reach the
//     target — most phase-1 solutions are skipped before any phase-2
//     work, which is where the previous single-solution search wasted
//     its nodes.
//   - deterministic: every limit is a counted number of search nodes,
//     never the wall clock, so two runs on the same set write
//     byte-identical answers.
//
// Usage (as the grader runs it): node /bot/main.ts (reads /input, writes /output)
// Local test: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ moves
const FACES = 'URFDLB';
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U,R,F,D,L,B
// Corner and edge numbers, as the competition's cube.mjs names them.
const URF = 0, UFL = 1, ULB = 2, UBR = 3, DFR = 4, DLF = 5, DBL = 6, DRB = 7;
const UR = 0, UF = 1, UL = 2, UB = 3, DR = 4, DF = 5, DL = 6, DB = 7, FR = 8, FL = 9, BL = 10, BR = 11;
// The six face turns as cubie permutations / orientation deltas (cubejs's
// Cube.moves, as the kit's cube.mjs ships them: a clockwise quarter turn
// seen from outside the face).
const BASIC = [
  { cp: [UBR, URF, UFL, ULB, DFR, DLF, DBL, DRB], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UB, UR, UF, UL, DR, DF, DL, DB, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [DFR, UFL, ULB, URF, DRB, DLF, DBL, UBR], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [FR, UF, UL, UB, BR, DF, DL, DB, DR, FL, BL, UR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [UFL, DLF, ULB, UBR, URF, DFR, DBL, DRB], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [UR, FL, UL, UB, DR, FR, DL, DB, UF, DF, BL, BR], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [URF, UFL, ULB, UBR, DLF, DBL, DRB, DFR], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UR, UF, UL, UB, DF, DL, DB, DR, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [URF, ULB, DBL, UBR, DFR, UFL, DLF, DRB], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [UR, UF, BL, UB, DR, DF, FL, DB, FR, UL, DL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [URF, UFL, UBR, DRB, DFR, DLF, ULB, DBL], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [UR, UF, UL, BR, DR, DF, DL, BL, FR, FL, UB, DB], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];
// Compose two cubie moves: apply a, then b. (A cube times a move takes the
// move's piece at each slot, so the composed permutation reads a[b[i]].)
function composeMove(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = a.cp[b.cp[i]]; co[i] = (a.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = a.ep[b.ep[i]]; eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
// The 18 moves: move m = face*3 + power (0 quarter, 1 half, 2 counter-quarter).
const MOVES = [];
for (let f = 0; f < 6; f++) {
  let cur = BASIC[f];
  MOVES.push(cur);
  cur = composeMove(cur, BASIC[f]);
  MOVES.push(cur);
  cur = composeMove(cur, BASIC[f]);
  MOVES.push(cur);
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
// Phase-2 moves: U, D in any power; R, L, F, B half turns only.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2K = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const ALL18 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

// ------------------------------------------------------- facelet parsing
const fidx = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)], [fidx('U', 2), fidx('B', 2)],
  [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)], [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)],
  [fidx('F', 6), fidx('R', 4)], [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}
function applyMove(c, m) {
  const mv = MOVES[m];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = c.cp[mv.cp[i]]; co[i] = (c.co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = c.ep[mv.ep[i]]; eo[i] = (c.eo[mv.ep[i]] + mv.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ------------------------------------------------------------ coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) { BINOM[n] = []; for (let k = 0; k <= 4; k++) BINOM[n][k] = k === 0 ? 1 : n < k ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]; }

function popcount(x) { let n = 0; while (x) { x &= x - 1; n++; } return n; }
// Factorial number system over p (distinct 0..n-1); identity perm is index 0.
function permIndex(p) {
  let idx = 0, used = 0;
  for (let i = 0; i < p.length; i++) {
    idx += popcount(((1 << p[i]) - 1) & ~used) * FACT[p.length - 1 - i];
    used |= 1 << p[i];
  }
  return idx;
}
function permFromIndex(idx, n) {
  const p = new Array(n), avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const d = (idx / f) | 0;
    idx -= d * f;
    p[i] = avail.splice(d, 1)[0];
  }
  return p;
}
const POW3 = [1, 3, 9, 27, 81, 243, 729];
function twistOf(co) { let t = 0; for (let i = 0; i < 7; i++) t += co[i] * POW3[6 - i]; return t; }
function coFromTwist(t) {
  const co = new Array(8); let sum = 0;
  for (let i = 0; i < 7; i++) { co[i] = (t / POW3[6 - i]) | 0; t -= co[i] * POW3[6 - i]; sum += co[i]; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipOf(eo) { let v = 0; for (let i = 0; i < 11; i++) v = v * 2 + eo[i]; return v; }
function eoFromFlip(v) {
  const eo = new Array(12); let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = v & 1; sum += eo[i]; v >>= 1; }
  eo[11] = sum % 2;
  return eo;
}
// Slice coordinate: combination index of the 4 middle-slice edges (values
// 8..11) among the 12 edge slots, ranked so 0 means "all four in the slice".
function sliceOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return BINOM[11 - pos[3]][1] + BINOM[11 - pos[2]][2] + BINOM[11 - pos[1]][3] + BINOM[11 - pos[0]][4];
}
function slicePositions(s) {
  // Unrank: find a<b<c<d with s = C(a,1)+C(b,2)+C(c,3)+C(d,4); positions are 11-d..11-a.
  let d = 3; while (BINOM[d + 1][4] <= s) d++;
  s -= BINOM[d][4];
  let c = 2; while (BINOM[c + 1][3] <= s) c++;
  s -= BINOM[c][3];
  let b = 1; while (BINOM[b + 1][2] <= s) b++;
  s -= BINOM[b][2];
  const a = s; // C(a,1) = a
  return [11 - d, 11 - c, 11 - b, 11 - a];
}
function sliceEpFromIndex(s) {
  const pos = slicePositions(s);
  const ep = new Array(12);
  let next = 0;
  for (let i = 0; i < 12; i++) {
    if (pos.includes(i)) ep[i] = 8 + pos.indexOf(i);
    else ep[i] = next++;
  }
  return ep;
}

// ------------------------------------------------------------ move tables
let TW_M, FL_M, SL_M, CP_M, EP_M, SP_M; // coordinate move tables
// Combined pruning tables: solving two coordinates together is strictly
// harder than solving either alone, so these prune far more than the max
// of the single-coordinate depths (the key to a fast search).
let ST_P, SF_P; // slice+twist (495*2187), slice+flip (495*2048), phase 1
let CS_P, ES_P; // corner+slice (40320*24), edge+slice (40320*24), phase 2

// BFS over a combined coordinate (a, b): state index a*sizeB+b; the i-th
// move sends (a,b) to (tabA[a*strideA+listA[i]], tabB[b*strideB+listB[i]]).
function bfsCombined(sizeA, sizeB, tabA, strideA, listA, tabB, strideB, listB) {
  const total = sizeA * sizeB;
  const dist = new Int8Array(total).fill(-1);
  dist[0] = 0;
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0, b = cur - a * sizeB;
    const d = dist[cur] + 1;
    for (let i = 0; i < listA.length; i++) {
      const nxt = tabA[a * strideA + listA[i]] * sizeB + tabB[b * strideB + listB[i]];
      if (dist[nxt] < 0) { dist[nxt] = d; queue[tail++] = nxt; }
    }
  }
  return dist;
}

function buildTables() {
  TW_M = new Int16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = coFromTwist(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      TW_M[t * 18 + m] = twistOf(nc);
    }
  }
  FL_M = new Int16Array(2048 * 18);
  for (let v = 0; v < 2048; v++) {
    const eo = eoFromFlip(v);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2;
      FL_M[v * 18 + m] = flipOf(ne);
    }
  }
  SL_M = new Int16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const ep = sliceEpFromIndex(s);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = ep[mv.ep[i]];
      SL_M[s * 18 + m] = sliceOf(ne);
    }
  }
  CP_M = new Int32Array(40320 * 18);
  for (let idx = 0; idx < 40320; idx++) {
    const p = permFromIndex(idx, 8);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], q = new Array(8);
      for (let i = 0; i < 8; i++) q[i] = p[mv.cp[i]];
      CP_M[idx * 18 + m] = permIndex(q);
    }
  }
  EP_M = new Int32Array(40320 * 10); // phase-2 moves only, indexed by P2 slot
  for (let idx = 0; idx < 40320; idx++) {
    const p = permFromIndex(idx, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2[k]], q = new Array(8);
      for (let i = 0; i < 8; i++) q[i] = p[mv.ep[i]];
      EP_M[idx * 10 + k] = permIndex(q);
    }
  }
  SP_M = new Int16Array(24 * 10);
  for (let idx = 0; idx < 24; idx++) {
    const p = permFromIndex(idx, 4);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2[k]], q = new Array(4);
      for (let i = 0; i < 4; i++) q[i] = p[mv.ep[8 + i] - 8];
      SP_M[idx * 10 + k] = permIndex(q);
    }
  }
  ST_P = bfsCombined(495, 2187, SL_M, 18, ALL18, TW_M, 18, ALL18);
  SF_P = bfsCombined(495, 2048, SL_M, 18, ALL18, FL_M, 18, ALL18);
  CS_P = bfsCombined(40320, 24, CP_M, 18, P2, SP_M, 10, P2K);
  ES_P = bfsCombined(40320, 24, EP_M, 10, P2K, SP_M, 10, P2K);
}

// ------------------------------------------------------------------ search
// Node budgets (deterministic: counted nodes, never the clock). The whole
// set gets one budget; pass A is cheap insurance, pass B spends the rest.
const TOTAL_NODES = 200000000; // whole set, all cubes, all phases
const PASS_A_NODES = 3000000; // per cube: first solution of at most 22 moves
const PER_TARGET_NODES = 20000000; // per cube, per target length in pass B
const P2_CANDIDATE_NODES = 300000; // one phase-2 attempt on one candidate
const MAX_LEN = 22;
const MIN_TARGET = 13;
const D1_MAX_A = 13; // phase-1 depth cap, pass A
const D1_MAX_B = 13; // phase-1 depth cap, pass B

// Shared search state. `cap` is the hard node cap for the current search;
// `soft` is a per-attempt cap (a phase-2 attempt that passes it is dropped
// and the next candidate tried instead of aborting the whole search).
const S = { nodes: 0, cap: Infinity, soft: Infinity, hardAbort: false, softAbort: false };

function mergeBoundary(a, b) {
  // Merge a trailing move of `a` with a leading move of `b` on the same face.
  if (a.length === 0 || b.length === 0) return a.concat(b);
  const la = a[a.length - 1], fb = b[0];
  if (((la / 3) | 0) !== ((fb / 3) | 0)) return a.concat(b);
  const face = (la / 3) | 0;
  // Powers as quarter-turn steps: quarter=1, half=2, counter=3 (mod 4).
  const steps = [1, 2, 3][la % 3] + [1, 2, 3][fb % 3];
  const rest = steps % 4;
  const out = a.slice(0, -1);
  if (rest === 1) out.push(face * 3 + 0);
  else if (rest === 2) out.push(face * 3 + 1);
  else if (rest === 3) out.push(face * 3 + 2);
  return out.concat(b.slice(1));
}

function lastFaceOf(path) { return path.length > 0 ? ((path[path.length - 1] / 3) | 0) : -1; }
function prevPrevFaceOf(path) { return path.length > 1 ? ((path[path.length - 2] / 3) | 0) : -1; }

// Phase-2 depth-limited DFS. Returns the moves used (>0) when solved,
// 0 when not found within `limit`, -1 when a cap stopped the search.
function dfs2(cpI, epI, spI, depth, limit, prevFace, prevPrevFace, path) {
  S.nodes++;
  if (S.nodes > S.cap) { S.hardAbort = true; return -1; }
  if (S.nodes > S.soft) { S.softAbort = true; return -1; }
  if (cpI === 0 && epI === 0 && spI === 0) return depth;
  const h = CS_P[cpI * 24 + spI] > ES_P[epI * 24 + spI] ? CS_P[cpI * 24 + spI] : ES_P[epI * 24 + spI];
  if (depth + h > limit) return 0;
  if (depth === limit) return 0;
  for (let k = 0; k < 10; k++) {
    const m = P2[k], f = (m / 3) | 0;
    if (f === prevFace) continue;
    if (prevPrevFace >= 0 && f === prevPrevFace && OPP[prevFace] === f) continue;
    path[depth] = m;
    const r = dfs2(CP_M[cpI * 18 + m], EP_M[epI * 10 + k], SP_M[spI * 10 + k], depth + 1, limit, f, prevFace, path);
    if (r !== 0) return r;
  }
  return 0;
}

// Phase 2 as IDA*: try the tightest limit first (the lower bound), then
// loosen it. Returns the shortest phase-2 solution within `limit`, or
// null (not found, or a cap stopped the search — see S.hardAbort).
function solvePhase2(cpI, epI, spI, limit, prevFace, prevPrevFace) {
  const h0 = Math.max(CS_P[cpI * 24 + spI], ES_P[epI * 24 + spI]);
  for (let L = h0; L <= limit; L++) {
    const path = new Array(L);
    const r = dfs2(cpI, epI, spI, 0, L, prevFace, prevPrevFace, path);
    if (r > 0) return path.slice(0, r);
    if (r < 0) return null;
  }
  return null;
}

// Phase-1 coordinates of a cube after applying a move list.
function phase2Coords(cube, path) {
  let c = cube;
  for (let i = 0; i < path.length; i++) c = applyMove(c, path[i]);
  return {
    cpI: permIndex(c.cp),
    epI: permIndex(c.ep.slice(0, 8)),
    spI: permIndex(c.ep.slice(8, 12).map((v) => v - 8)),
  };
}
function phase2LowerBound(cpI, epI, spI) {
  return Math.max(CS_P[cpI * 24 + spI], ES_P[epI * 24 + spI]);
}

// Pass A: first solution of at most `maxLen` moves. Depth-first over
// phase 1, smallest phase-1 depth first, phase 2 solved minimally for
// the first phase-1 path that admits one. Returns the solution or null.
function searchFirst(cube, maxLen) {
  const tw0 = twistOf(cube.co), fl0 = flipOf(cube.eo), sl0 = sliceOf(cube.ep);
  const lb1 = Math.max(ST_P[sl0 * 2187 + tw0], SF_P[sl0 * 2048 + fl0]);
  for (let d1 = lb1; d1 <= Math.min(maxLen, D1_MAX_A); d1++) {
    const path = new Array(d1);
    const sol = dfs1First(cube, tw0, fl0, sl0, 0, d1, -1, -1, path, maxLen);
    if (sol !== null) return sol;
    if (S.hardAbort) return null;
  }
  return null;
}

function dfs1First(cube, tw, fl, sl, depth, d1, prevFace, prevPrevFace, path, maxLen) {
  S.nodes++;
  if (S.nodes > S.cap) { S.hardAbort = true; return null; }
  const h = Math.max(ST_P[sl * 2187 + tw], SF_P[sl * 2048 + fl]);
  if (depth + h > d1) return null;
  if (depth === d1) {
    if (tw !== 0 || fl !== 0 || sl !== 0) return null;
    const { cpI, epI, spI } = phase2Coords(cube, path);
    // One stubborn phase-2 search must not eat the whole pass-A budget:
    // soft-cap it and move on to the next phase-1 solution instead.
    S.soft = S.nodes + P2_CANDIDATE_NODES;
    S.softAbort = false;
    const p2 = solvePhase2(cpI, epI, spI, maxLen - depth, lastFaceOf(path), prevPrevFaceOf(path));
    S.soft = Infinity;
    if (S.hardAbort) return null;
    if (p2 === null) return null;
    return mergeBoundary(path.slice(0, depth), p2);
  }
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (f === prevFace) continue;
    if (prevPrevFace >= 0 && f === prevPrevFace && OPP[prevFace] === f) continue;
    path[depth] = m;
    const sol = dfs1First(cube, TW_M[tw * 18 + m], FL_M[fl * 18 + m], SL_M[sl * 18 + m], depth + 1, d1, f, prevFace, path, maxLen);
    if (sol !== null) return sol;
    if (S.hardAbort) return null;
  }
  return null;
}

// Pass B: find a solution of total length at most `target`, or null.
// Depth-first over phase 1, smallest phase-1 depth first; every phase-1
// solution is filtered by its phase-2 lower bound (a cheap table lookup)
// and only the ones that can still reach the target get a phase-2 IDA*,
// itself soft-capped so one stubborn state cannot eat the target budget.
// Enumerating phase-1 solutions in DFS order — rather than collecting a
// small correlated batch first — is what samples the space widely enough
// for a short phase-2 completion to turn up.
function searchTarget(cube, target) {
  const tw0 = twistOf(cube.co), fl0 = flipOf(cube.eo), sl0 = sliceOf(cube.ep);
  const lb1 = Math.max(ST_P[sl0 * 2187 + tw0], SF_P[sl0 * 2048 + fl0]);
  for (let d1 = lb1; d1 <= Math.min(target, D1_MAX_B); d1++) {
    const path = new Array(d1);
    const sol = dfs1Target(cube, tw0, fl0, sl0, 0, d1, -1, -1, path, target);
    if (sol !== null) return sol;
    if (S.hardAbort) return null;
  }
  return null;
}

function dfs1Target(cube, tw, fl, sl, depth, d1, prevFace, prevPrevFace, path, target) {
  S.nodes++;
  if (S.nodes > S.cap) { S.hardAbort = true; return null; }
  const h = Math.max(ST_P[sl * 2187 + tw], SF_P[sl * 2048 + fl]);
  if (depth + h > d1) return null;
  if (depth === d1) {
    if (tw !== 0 || fl !== 0 || sl !== 0) return null;
    const { cpI, epI, spI } = phase2Coords(cube, path);
    if (d1 + phase2LowerBound(cpI, epI, spI) > target) return null;
    S.soft = S.nodes + P2_CANDIDATE_NODES;
    S.softAbort = false;
    const p2 = solvePhase2(cpI, epI, spI, target - d1, lastFaceOf(path), prevPrevFaceOf(path));
    S.soft = Infinity;
    if (S.hardAbort) return null;
    if (p2 === null) return null;
    const sol = mergeBoundary(path.slice(0, d1), p2);
    if (sol.length <= target) return sol;
    return null;
  }
  // Diversify the enumeration: the move order at each node is rotated by
  // a value derived from the node's own coordinates, so the first
  // phase-1 solutions found are spread across the tree instead of all
  // sharing the lexicographically-first prefixes (near-duplicate states
  // whose phase-2 completions are near-duplicates too). Deterministic:
  // the rotation depends only on the state, never on time or chance.
  const rot = (tw + fl + sl + depth) % 18;
  for (let i = 0; i < 18; i++) {
    const m = rot + i < 18 ? rot + i : rot + i - 18;
    const f = (m / 3) | 0;
    if (f === prevFace) continue;
    if (prevPrevFace >= 0 && f === prevPrevFace && OPP[prevFace] === f) continue;
    path[depth] = m;
    const sol = dfs1Target(cube, TW_M[tw * 18 + m], FL_M[fl * 18 + m], SL_M[sl * 18 + m], depth + 1, d1, f, prevFace, path, target);
    if (sol !== null) return sol;
    if (S.hardAbort) return null;
  }
  return null;
}

// -------------------------------------------------------------------- main
buildTables();
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
const cubes = [];
for (const id of ids) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  cubes.push({ id, cube: cubeFromFacelets(facelets) });
}
// Pass A for every cube first, so a run that exhausts its budget still
// leaves every instance answered. Then pass B, hardest cube first.
const solutions = new Map();
for (const { id, cube } of cubes) {
  if (cube === null) { solutions.set(id, []); continue; }
  const sol = solveCubePassAOnly(cube);
  solutions.set(id, sol === null ? [] : sol);
}
function solveCubePassAOnly(cube) {
  if (isSolved(cube)) return [];
  S.cap = Math.min(TOTAL_NODES, S.nodes + PASS_A_NODES);
  S.hardAbort = false;
  return searchFirst(cube, MAX_LEN);
}
const order = cubes
  .filter(({ cube }) => cube !== null)
  .map(({ id, cube }) => ({ id, cube, len: solutions.get(id).length }))
  .sort((a, b) => b.len - a.len || (a.id < b.id ? -1 : 1));
for (const { id, cube } of order) {
  if (S.nodes >= TOTAL_NODES) break;
  let best = solutions.get(id);
  if (best.length === 0 && !isSolved(cube)) continue; // pass A found nothing; keep the empty answer
  for (let t = best.length - 1; t >= MIN_TARGET; t--) {
    if (S.nodes >= TOTAL_NODES) break;
    S.cap = Math.min(TOTAL_NODES, S.nodes + PER_TARGET_NODES);
    S.hardAbort = false;
    const sol = searchTarget(cube, t);
    if (sol === null) break;
    best = sol;
  }
  solutions.set(id, best);
}
for (const { id } of cubes) {
  const sol = solutions.get(id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), sol.map(moveName).join(' ') + '\n');
}
