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

- `--seed N` (default 1) replaces the page's `Math.random` with a seeded generator before any script runs
  (AI choices, net cords, hit quality and black-flash rolls all use it). Unseeded, two 90 s runs of the
  same build differed by more than most fixes (sync 2-7 ms, legacy follow-through 0.33-0.77). `--seed 0`
  keeps the browser's own generator. The main and compare runs get the same seed, but their rallies still
  diverge as soon as the motion model changes any timing.

### Metric definitions

All angular quantities are finite differences of the pose read back from the rig every simulated frame
(`getMotionProbe()`: after contact IK, leg IK and head tracking), with the difference wrapped to (-pi, pi]
so a +-pi Euler wrap is never a jump. Only frames of a live rally (`phase === 'rally'`) count for
locomotion and continuity; hit-stop frames are not simulated and are never recorded.

| Row | Definition | Excluded (and why) |
|---|---|---|
| Rallies happen | `points / shots / longest rally` from `?stats`; PASS when >= 10 shots and either one point was played or the rally still running has >= 30 shots | Points are only counted when a rally ends. AI-vs-AI rallies at `open` difficulty sometimes run 100-160 s (100+ shots, legacy and new alike), so "0 rallies" in 90 s is not a counting or serve-flow bug: see `longestRallyShots` / `rallyInProgressShots` / `rallyReasons` in the JSON |
| Chain order / shoulder IR | as above (overhead strokes, `--chain` order, IR median 25-35 rad/s within +-10 ms) | frames whose single-frame change exceeds the jump limit are not angular velocities (see below) and are skipped for every peak |
| Follow-through < contact | per stroke, every upper-body joint channel (`bodyYaw torsoPitch torsoYaw rShX rShY rShZ rElX rElY rWristX rWristY`) with a peak >= 2 rad/s: peak \|omega\| from +20 ms to the end of the follow-through must stay below the peak over [-300, +20] ms; >= 90% of strokes | the follow-through ends when the stroke animation hands over (state leaves the stroke: run / idle / split step / next prep; median +119 ms) or at +300 ms. What follows is the inertialized transition to the next action, reported separately as `followThroughInfo.legacyPlus300msLower` (old +20..+300 ms definition). `pelvisYawW` (world facing + pelvis) is not a joint: the root turning toward the run direction after the stroke is locomotion. Jump frames are skipped (they used to put a 500 rad/s "peak" in the contact window and hide real follow-through violations) |
| Single-frame jump (stroke windows) | largest \|delta\| of any joint channel between two consecutive frames inside a contact +-300 ms window; limit 0.15 rad at 240 Hz (scaled by dt\*240 for coarser frames) | `pelvisYawW`, `facingYaw`, `bodyY` (not joint angles); frames in or entering/leaving `dive`, `celebrate`, `dejected` (scripted falls / point-end poses); frames after a teleport (pelvis moved > 15 m/s: serve reset, roster rebuild) |
| Single-frame jump (all live frames) | the same test on every live frame of every player, not only stroke windows; `continuity.overLimitByChannelState` lists the worst channel@state pairs | as above |
| Per-step pelvis speed fluctuation | touchdown-to-touchdown windows (0.08-0.7 s, mean pelvis speed >= 1 m/s): (max - min) of speed after removing the linear trend over the step, / mean; median >= 5% | touchdowns come from the `locked` flag below |
| Start-up accel | from rest (< 0.25 m/s for >= 50 ms) to >= 1 m/s: peak tangential pelvis acceleration over >= 1/120 s within 0.35 s, / `MoveLimits.accel` at that frame (split-step boost included); p95 <= 1.05 | starts that begin in a dive, and the dive frames of a start that ends in one (the scripted dive launch). Pelvis horizontal position = the root position (`bodyPivot` has no x/z offset), so this is body acceleration |
| Planted-foot slide | while a foot is `locked`, horizontal travel of its ankle joint, per metre of pelvis travel (<= 2 cm/m) and per plant (<= 3 cm) | `locked` = the leg IK really pinned the foot this frame (`footIkSolved`: not airborne / diving / celebrating, where the IK is skipped while `legIkBlend` is still > 0.5), `legIkBlend > 0.5`, not stepping and not `dragging` (M3 lunge rear-foot drag, a deliberate slide; its travel is reported as `footSlide.dragM` / `dragPerMeter`). `anchorDriftM` = anchor moves while locked (tether), `meanIkErrM` = mean ankle-to-anchor distance |

Criteria summary (section 8): no JS errors; overhead strokes peak in the order pelvis (bodyYaw) -> torso
(torsoYaw) -> shoulder IR (rShY) -> forearm (rElY) -> wrist (rWristX) in >= 80% of strokes (the coordinator
runs use `--chain bodyYaw,torsoYaw,rElY,rShY`); median shoulder IR peak 25-35 rad/s within +-10 ms of
contact; follow-through peaks below the contact-window peaks in >= 90% of strokes; no single-frame joint jump
> 0.15 rad; swing sync error not worse than the baseline; median detrended per-step pelvis speed range >= 5%;
p95 start-up peak acceleration <= 1.05 x `MoveLimits.accel`; planted-foot (ankle) slide <= 2 cm per metre
travelled and <= 3 cm per plant; rallies happen.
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
