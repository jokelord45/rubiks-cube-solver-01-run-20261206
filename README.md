[![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/jokelord45/rubiks-cube-solver-01-run-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/jokelord45/rubiks-cube-solver-01-run-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)

# ParBreaker — a fast Rubik's Cube solver

A fast, deterministic Rubik's Cube solver written from scratch in pure
Node.js, built for make.fun's
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
bounty ($150 in USDC).

`main.ts` reads 10 scrambled cubes from `/input/<id>/cube.txt` (54-letter
facelet strings) and writes a solving move string for each to
`/output/<id>/solution.txt`, in one run of about 10 seconds — well inside
the 60-second wall budget.

## How it works

Kociemba's two-phase algorithm, implemented from scratch and tuned for
this bounty: every cube is a random 16–18 move scramble, so par is 14–16
and each move under par is worth a lot of points
(`200 + 800 * min(1, par/moves)^2` per cube). The solver therefore spends
its whole node budget hunting for short solutions instead of stopping at
the first one it finds.

- **Cubie model** — corner/edge permutation + orientation, with the 18
  face turns exactly as the competition's `cube.mjs` defines them.
- **Phase 1** searches (twist, flip, slice) with combined slice+twist
  and slice+flip BFS pruning tables, which prune far harder than the
  single-coordinate depths alone.
- **Phase 2** searches (corner perm, edge perm, slice perm) with
  combined corner+slice and edge+slice BFS pruning tables, as IDA* from
  the lower bound up, so it returns the shortest completion for a given
  phase-1 state.
- **Pass A** finds a first solution of at most 22 moves for EVERY cube
  before any improvement starts, so no cube is ever left unsolved when
  the budget runs out.
- **Pass B** then shortens each cube, hardest first, one target length
  at a time: every phase-1 solution is filtered by its phase-2 lower
  bound (a cheap table lookup) and only the ones that can still reach
  the target get a phase-2 search, itself soft-capped so one stubborn
  state cannot eat the target budget. The phase-1 move order at each
  node is rotated by a value derived from the node's own coordinates,
  spreading the first solutions found across the tree instead of
  clustering them on shared prefixes.
- **Deterministic** — every limit is a counted number of search nodes
  (200M for the whole set), never the wall clock, so two runs on the
  same set write byte-identical answers.

## Local results

Official kit grading (`grade-local`, process driver) on the kit's
practice set: **score 649,269** (all 10 answered, passed), executions
10.1 s / 10.4 s of the 60 s wall. Solution lengths 21, 20, 20, 21, 20,
20, 21, 18, 19, 21 (average 20.1 moves); every solution verified to
actually solve its cube by the kit's own checker.

Two further 10-cube sets drawn with the kit's own generator scored
656,196 and 642,635 with the same program.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

No dependencies, no network, no clock reads — just Node 22.

## License

MIT — see [LICENSE](LICENSE).
