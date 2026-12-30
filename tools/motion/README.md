# Motion measurement (M7)

Tools for checking the motion model against `motion-model-plan.md` section 8.

## In the browser

| URL parameter | Effect |
|---|---|
| `?stats` | realism telemetry + motion recorder (`window.__island`) |
| `?motionlog` | motion recorder only (no realism stats, replays stay on) |
| `?simspeed=N` | fixed-step fast simulation (needs `?stats`) |
| `?simhz=240` | fixed step of 1/240 s (finer motion sampling; with `simspeed` or alone) |
| `?simmanual` | the render loop never steps the simulation; a driver calls `__island.game.stepFrame(dt)` |
| `?pausehit` | freeze on every racket contact (with `?stats`) |
| `?motion=legacy` / `new` / `-m3,...` | motion feature flags (`src/characters/MotionConfig.ts`) |
| `?stick` | stick-figure skeleton during slow-motion replays (`?stick=all`: always) |
| `?sticktrail=0` | no racket-tip trail on the skeleton |
| `?motionhud` | one-line motion summary in the bottom-left corner (with `?stats`/`?motionlog`) |

Key **B** cycles the skeleton overlay: off -> replay only -> always -> off.
Replays are disabled while `?stats` is on, so use `?stick` (or `?motionlog&stick`) to watch replays
with the skeleton, or `?stats&stick=all&pausehit` to inspect each contact frame.

Console (`?stats` or `?motionlog`):

```js
__island.motion.summary()          // per stroke kind: peaks, chain order, shoulder IR, jumps, follow-through, sync; run + feet; checks
__island.motion.summary({ chain: ['bodyYaw', 'torsoYaw', 'rElY', 'rShY', 'rWristX'] })
__island.motion.exportCSV()        // CSV of contact +-0.3 s windows (all kinds), also downloads it
__island.motion.exportCSV('swing_smash', { download: false })
__island.motion.compact()          // one line
__island.motion.clear()
__island.report()                  // flags + realism stats + compact motion line
```

Every summary carries the current motion flags (`flags`, `legacy`), so legacy and new runs are labelled.
Contact time is the instant the stroke animation passes its contact phase; angular velocities are
finite differences of the pose read back from the rig (after contact IK, leg IK and head tracking).
The 0.15 rad single-frame jump limit is defined at 240 Hz and is scaled up for coarser recordings, so
measure with `simhz=240`.

## Headless runner

Node 22 or newer, no npm packages. Chrome or Chromium must be installed; build the game first
(`npm run build` writes `dist/index.html`).

```sh
node tools/motion/run-headless.mjs \
  --chrome /usr/bin/google-chrome \
  --url file://$PWD/dist/index.html \
  --seconds 120 --mode MS \
  --compare file://$PWD/dist/index.html \
  --json motion-report.json --csv motion-windows.csv
```

- Starts an AI-vs-AI match (`game.startMatch({ controlMode: 'ai_vs_ai', discipline })`) and, by default,
  steps the simulation itself at 1/240 s (`--drive step`, deterministic and faster than real time).
  `--drive raf --simspeed 8` uses the page's own loop instead.
- `--compare URL2` runs URL2 again with `?motion=legacy` (change with `--compare-motion SPEC`) in a fresh
  Chrome profile and prints both columns.
- `--sync-baseline MS`: mean |swing sync error| the main run must not exceed (+ `--sync-tol`, default
  0.5 ms). Without it the compare run is the baseline.
- Prints the full JSON report on stdout, then a PASS/FAIL table (stderr carries progress).
  Exit code 0 = no FAIL, 1 = at least one FAIL, 2 = runner error.
- Run as root (containers) adds `--no-sandbox` automatically; `--chrome-arg ARG` passes extra flags.

Criteria (section 8): no JS errors; overhead strokes peak in the order pelvis (bodyYaw) -> torso
(torsoYaw) -> shoulder IR (rShY) -> forearm (rElY) -> wrist (rWristX) in >= 80% of strokes; median shoulder
IR peak 25-35 rad/s within +-10 ms of contact; follow-through (+20..+300 ms) upper-body peaks below the
contact-window peaks in >= 90% of strokes; no single-frame joint jump > 0.15 rad; swing sync error not worse
than the baseline; median detrended per-step pelvis speed range >= 5%; p95 start-up peak acceleration
<= 1.05 x `MoveLimits.accel`; planted-foot (ankle) slide <= 2 cm per metre travelled and <= 3 cm per plant.
The report also lists the trunk-to-arm order (pelvis <= torso <= every arm channel), which matches the
published clear data better (forearm pronation peaks ~15 ms before contact, before shoulder IR).

## Motion matching (M8)

`?mm=1` turns on footwork motion matching (off by default; `?motion=+m8` does the same). The run
pose's lower body (hips, knees, ankles, pelvis height / pitch / roll) then comes from the matcher;
upper body, M3 pattern root motion, foot-lock IK and arm IK are unchanged.

| URL parameter | Effect |
|---|---|
| `?mm=1` | motion matching on |
| `?mmdebug` | console line every 10 s of matched motion; `__island.mm.stats()` is available whenever m8 runs |
| `?mmdb=demo` / `mocap` | database source (default: bundled demo + any mocap footwork clips) |
| `?mmopt=switchRel:0.3,minSwitchInterval:0.25` | matcher option overrides for tuning |

`__island.mm.stats()`: database size, searches/s, avg / max search time, frames evaluated per
search, switches/s (with end-of-clip / trajectory-change counts), playing vs chosen cost, and the
roughness of the matched lower-body pose vs the procedural pose it replaces. The headless runner
copies it into its JSON report (`main.mm`).

```sh
node tools/motion/build-mm-db.mjs   # regenerate the demo database (src/characters/mm/) + self-check
node tools/motion/run-headless.mjs --chrome ... --url file://$PWD/dist/index.html --motion +m8 \
  --compare file://$PWD/dist/index.html --compare-motion new --seed 1 --seconds 90 --json m8.json
```

`--seed N` replaces `Math.random` with a seeded PRNG in the page, so main / compare runs see the
same random stream (without it two runs of the same build already differ).
