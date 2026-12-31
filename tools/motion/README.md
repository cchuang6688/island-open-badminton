# Motion measurement (M7, round-2 N0)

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
__island.motion.summary({ chain: ['bodyYaw', 'torsoYaw', 'rShY', 'rElY', 'rWristX'], wristAfter: null }) // round-1 order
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
measure with `simhz=240`. Since N0 it is info only; the pass/fail joint checks use per-joint angular-velocity
limits (see "Round 2 (N0)" below).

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
- `--enforce n2,n4` / `flags` / `all`: rows tagged `[N1]`..`[N7]` (round-2 targets, motion-plan-r2 section 4)
  count as PASS/FAIL only when enforced; otherwise they print as `(PASS)` / `(FAIL)` and do not set the exit
  code. `flags` = the items whose `?motion` flag is on in that run (n1-n4; n5-n7 have no flag yet).
  `(info)` rows are never enforced.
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

Criteria summary (section 8, as changed by round-2 N0): no JS errors; overhead strokes peak in the design
order pelvis (bodyYaw) -> torso (torsoYaw) -> forearm pronation (rElY) -> shoulder IR (rShY), with wrist
flexion (rWristX) not before pronation, in >= 95% of strokes; median shoulder IR peak 25-35 rad/s within
+-10 ms of contact; follow-through peaks below the contact-window peaks in >= 90% of strokes; racket arm,
racket elbow and trunk within their per-joint angular-velocity limits; swing sync error not worse than the
baseline; median detrended per-step pelvis speed range >= 5%; p95 start-up peak acceleration <= 1.05 x
`MoveLimits.accel`; planted-foot (ankle) slide <= 2 cm per metre travelled and <= 3 cm per plant; rallies
happen. The round-1 tool order (`...rShY>rElY>rWristX`, always ~0 % because it contradicts the StrokeCurves
design) and the trunk-to-arm order are reported as info.

### Round 2 (N0): per-joint limits and new metrics

Plan: `motion-plan-r2/motion-model-plan-r2.md` sections 2-4. JSON: `main.motion.n0` (details) and
`main.motion.checks` (one entry per table row; `item` = the round-2 item that owns a target).

| Metric (JSON) | Definition | Target (owner) |
|---|---|---|
| per-joint velocity (`n0.jointVelocity`) | every live frame (same exclusions as the 0.15 rad jump), \|omega\| per channel vs a limit in rad/s, i.e. limit x dt per frame (at 240 Hz: 70 -> 0.29, 45 -> 0.19, 35 -> 0.15, 30 -> 0.125, 25 -> 0.104, 15 -> 0.0625 rad): racket elbow extension `rElX` 70, shoulder `rShY` (IR) 45, `rShX`/`rShZ` 45 (not in the plan: shoulder value), pronation `rElY` 30, wrist 35, torso and pelvis (`torso*`, `body*`) 15, legs, non-racket arm and head 25. 0.1 % tolerance (the rig clamps some channels at exactly 25 / 45 rad/s). `overLimitByChannelState` = frames per channel@state | racket arm / elbow / trunk = 0 (base); legs @run = 0 (N4); non-racket arm = 0 (N6) |
| kink acceleration (`n0.kinkAccel`) | legs and non-racket arm: \|omega(t) - omega(t - dt)\| / dt on consecutive valid frames; limit 2500 rad/s^2 (= 10.4 rad/s velocity step in one 240 Hz frame). Chosen from the round-1 MS baseline: legs p99 2.1k / p99.9 5.8k, arm p99 0.55k / p99.9 4.2k with a flat arm histogram 1.5k-3k (a separate kink population); human knee/hip peaks in cutting ~1-2k. `distribution` lists quantiles and the share above 1k..10k | legs @run = 0 (N4) |
| pelvis speed at contact (`kinds.*.arrive`, `n0.arrive`) | horizontal pelvis speed on the frame nearest contact; median and share > 0.3 m/s | overhead share >= 40 %; lunge median 0.3-1.0 m/s (N2) |
| still before contact | time the pelvis stayed < 0.2 m/s right before contact (looked back <= 1.0 s; same rule as `motion-plan-r2/scripts/arrive.py`); share >= 290 ms | overhead <= 10 % (N2) |
| lunge foot-down -> contact | `swing_net_touch` / `swing_underhand_lunge`: last racket-side (front) foot touchdown (`rLocked` 0 -> 1) in [-600, +150] ms -> contact | median 70-130 ms (N2) |
| post-contact freeze | longest run of consecutive frames in (0, +600] ms where no body channel changes by >= 1e-4 rad (head excluded: it tracks the shuttle) and the pelvis moves < 0.1 mm; count of strokes >= 100 ms. `lowerFreeze*` = legs + pelvis only (info) | count = 0 (N2) |
| pelvis re-acceleration | after contact: first frame where the speed is 0.2 m/s above its minimum since contact; onset = last frame within 0.05 m/s of that minimum; `reaccelNoneWithin600ms` counts strokes without one | overhead median 120-200 ms (N2) |
| dive share (`n0.diveShare`) | dive contacts / all recorded contacts | <= 3 % singles (N1) |
| overhead racket drop | overhead kinds: first frame after contact with the racket-head centre below the racket-shoulder joint; not within +600 ms = censored at 600 | median 110-160 ms (N3) |
| lunge support (`run.lungeStanceS`) | front-foot plant -> push-off (unchanged definition) | median 354-480 ms = video 417 +-15 % (N3) |
| split-step -> first step (`n0.splitToFirstStep`) | landing = the first foot planted again after the split-step hop lifted both feet (asymmetric landing, loaded foot first); first step = the next foot lift-off within 1 s. `fromBothFeetDownMedianMs` = from the second foot (info) | median 110-160 ms (N3) |
| | N3 checked this against the video event `a2` (docs/timing/video-timing-sheet.md): the video codes the landing as the first foot to touch down (as `a1`) and the first step as the first lift-off, so the definition matches and is unchanged. Round 1 measured 25-54 ms because the split-step state (0.17 s) ended right after the loaded foot landed (0.15 s) and the first step started at once; N3 makes the state last landing + a2. N3 also stops counting split steps without an airborne hop (the state ended while a foot stayed down, `landedByStateEnd`): they have no landing, so they are not a2; with the longer N3 state the recorder also re-armed inside one split step and produced such entries (~20 ms). They are reported as `noHopN` / `noHopMedianMs` (info) | |
| ready racket head (`n0.readyRacketHead`) | live `idle` + `split_step` time with racket-head centre >= racket shoulder - 0.25 m | >= 80 % (N5) |
| overhead IR CV (`n0.overheadIrCv`) | `swing_overhead` shoulder-IR swing peak std / mean (`robustCv` = 1.4826 MAD / median, info) | 5-10 % (N7) |

Post-contact metrics need +600 ms of samples, so strokes in the last 0.6 s of a run have none (`postN`).
The probe (`getMotionProbe`) carries `racketCenter` and `rShoulder` for these metrics; this adds no motion.

`check-footwork.mjs` compiles with `node_modules/.bin/tsc` (no global `tsc` needed) and checks lunge stance and
net recovery against `M6TimingParams` (`lungeStanceTarget`, `netRecoveryTarget`) +-15 % instead of the lab
0.6-0.7 s / 0.8-1.0 s.

N3 (round 2): `check-footwork.mjs --motion SPEC` checks another flag set (default: game defaults, n3 on;
`--motion r1` reproduces the round-1 result). With n3 the net recovery is checked from the lead-foot push-off,
like the video events: first recovery step touchdown vs `netRecoveryFirstStep` (b5) +-15 % and second step
touchdown (split-ready) vs `netRecoveryTarget` (b4) +-15 %; base arrival is printed (only MoveLimits apply).

Follow-through (N3): for overhead kinds (`swing_overhead`, `swing_smash`, `jump_smash`) only shoulder IR
(`rShY`), pronation (`rElY`) and wrist flexion (`rWristX`) must have a lower peak after contact than in the
contact window; shoulder flexion / adduction and the trunk may keep moving while the arm comes down
(match video d3). Other kinds keep the full upper-body rule. The round-1 rule (all channels) stays in the
JSON as `followThroughInfo.strokeWindowLowerAllChannels` and the info row `followThroughLowerAll`.
The CSV has a `racketMinusShoulderY` column (m, racket-head centre minus racket shoulder; < 0 = below).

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

## Running gait (r3)

`?motion=-r3` reverts the run pose to the pre-r3 code exactly (verified: every pose channel of every
frame of a 60 s MS seed-1 rally is byte-identical to the base build). r3 also adds two rate limiters
that only run with the flag: the non-racket arm (24 rad/s, 2400 rad/s^2, after M5 pointing) and the
pelvis yaw outside strokes (14 rad/s, 1400 rad/s^2; strokes only a 45 rad/s catch-up cap).

```sh
# per-frame target pose + final rig angles + run branch + joints (deterministic: no render loop)
node tools/motion/gait-probe.mjs --url file://$PWD/dist/index.html --mode MS --seed 1 --seconds 60 \
     --out /tmp/gp-MS [--motion -r3] [--char procedural] [--shots shots.json]
# max single-frame change by joint in 'run', over-limit frames, gait-phase knee / hip / ankle ranges,
# trunk lean, arm-vs-opposite-thigh correlation, pelvis bob, foot slide; --plots: angle vs gait phase
/path/to/python tools/motion/gait-analyze.py /tmp/gp-base /tmp/gp-r3 --label base --label r3 --plots /tmp
# contact sheet from --shots renders ({t, pid, view: side|front|tv, name}): before / after rows
/path/to/python tools/motion/gait-sheet.py /tmp/a/MS,/tmp/b/MS TAG side out.jpg --label base,r3
# running cadence per landing (R3c): interval, swing, stance, flight, step length, knee at touch-down /
# mid-stance / toe-off, hip height; per speed band and per step source (pattern / free / n4 / n4plan / slip ...)
/path/to/python tools/motion/gait-cadence.py /tmp/gp-MS-s1,/tmp/gp-MS-s2 /tmp/gp2-MS-s1 --label base r3c [--json out.json]
```

The probe disables the page's render loop and renders its own frames with an isolated random stream
and restored world matrices, so a run with contact-sheet shots is identical to one without.
