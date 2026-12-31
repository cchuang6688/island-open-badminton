# Video-match self-test (game render as a "match video")

Validates the video pipeline end to end on footage whose truth is known: the built game plays an AI-vs-AI
rally, a fixed camera films it, `tools/m6-auto/extract_timing.py --dump-track` reads the video with
MediaPipe, and the result is compared with the game's own joints, foot plants and camera.

```
npm run build
node tools/videomatch/render-selftest.mjs --url file://$PWD/dist/index.html --out OUT --seconds 10   # tv.mp4, side.mp4, truth.json
python tools/videomatch/selftest_tools.py court-px OUT/truth.json --view tv -o OUT/court_px_tv.json  # true court points
python tools/m6-auto/extract_timing.py --video OUT/tv.mp4 --court-px OUT/court_px_tv.json --follow-roi \
       --merge-csv /tmp/t.csv --footwork-csv /tmp/f.csv --dump-track OUT/tv.track.json
python tools/videomatch/selftest_tools.py compare OUT/truth.json OUT/tv.track.json --view tv -o OUT/report_tv.json
python tools/videomatch/selftest_tools.py gt-track OUT/truth.json --view tv -o OUT/tv.track-gt.json  # perfect track
```

- `render-selftest.mjs` (puppeteer at `/home/claude/chrome/node_modules/puppeteer`, `--puppeteer` to change):
  `?stats&simmanual&simhz=240`, seeded `Math.random`, 8 sim steps per 30 fps frame. The game code is not
  changed: the page's `DynamicCamera.update/updateReplay/addShake/addFovPulse` are replaced by no-ops and
  the camera is set to the fixed views `tv` (rear high, BWF TV-like) and `side` before each render. Frames
  outside the rally phase are not used (a rally that ends early is skipped), and the near player has to run
  `--min-run` metres (default 4). `truth.json` holds per frame: camera (fov, position, quaternion, view and
  projection matrices), every rig joint in world space and its projection in each view, foot `locked`
  flags, animation state, shuttle.
- `selftest_tools.py compare`: landmark pixel error per joint group (and as % of body height per animation
  state), left/right swaps, court-plane pelvis / ankle / contact error (cm), step land / off timing error
  against the rig's foot locks (all, swings >= 15 cm, stances >= 100 ms), homography error (image px over a
  court grid, and court cm), and the rig's own contact statistics.
- Not committed: generated media and JSON (they go to the project's outputs folder).
- Linux without libEGL: MediaPipe 0.10.20+ / 1.x tasks need `libEGL.so.1` and `libGLESv2.so.2`; the ones
  shipped with Chrome work through `LD_LIBRARY_PATH` (symlinks named `.so.1` / `.so.2`).

# Comparing video and game: stride cycles (main), frame by frame (secondary)

Frame-by-frame leg angles mostly measure *which* steps the game took, not how it moves: the puppet follows
the video's pelvis path but its rig chooses its own steps (here 34-45 steps where the video has 34), so a
knee curve that is right per step still differs by 33-48 deg mean |diff| frame by frame. A pure timing
wobble of +-44 ms / +-100 ms on identical motion gives only 9 / 17 deg (method check below).

`src/debug/videomatch/GaitCycles.ts` (pure, unit-tested) therefore cuts each side into its OWN stride cycles
(touchdown of one foot to its next touchdown), time-normalises them to 0-100 %, classes them from the pelvis
motion during the cycle (forward run toward the net / retreat / side / recovery toward the base at
(0, +-3.5) / in-place adjust below 0.4 m/s / stroke when a hit is within -0.35..+0.2 s) and compares
mean +- sd curves per class: same-side knee and hip, trunk lean, same-side and opposite arm swing (right-foot
cycles mirrored), pelvis bob. Per class: RMS / bias / shape RMS of the mean-curve difference, p10/p50/p90,
range of motion per cycle, knee at touchdown, smallest knee angle in swing (lift-off to next touchdown),
stance %, cycle time, speed, step length / interval / cadence; plus cadence = a + b * speed and a speed-bin
table. The panel shows this first ("每一步對齊（主要）"); the old table is the second tab.

Inputs made robust:
- Video touchdowns (`videoTouchdowns`): extractor `step_land` / `lunge_land` / `split_land` (both feet)
  events, kept where the contact-point speed is near a valley, completed by `detectFootEvents` (valleys of
  the court-plane contact speed between swing peaks; defaults tuned on the game-rendered rally). Against the
  34 true landings (tolerance 0.1 s): MediaPipe track events alone recall 0.29 / precision 0.67 (15 found);
  now recall 0.68 / precision 0.66 (35 found), median timing error 25 ms. Perfect track: 34/34.
- Game touchdowns: the rig's step flags plus the same detector on the rig soles (some rig gaits move a foot
  without flagging a step).
- Puppet path smoothing `pathSmooth: 'auto'`: 0.1 s fit + 6.5 s/m x (pelvis noise - 5 mm), max 0.3 s.
  MediaPipe track (noise 2.8 cm -> 0.25 s): puppet steps 53 -> 45 (-r3, perfect track 42) and 45 -> 34
  (r3, perfect track 34). The rig's step count is chaotic in the smoothing (24-43 on the perfect track).
- Hits (`plausibleHits` / `strokeHits`): plausibility from the event's `conf`, else the peak wrist speed
  relative to the hips around the hit (body heights / s); drop < 0.35 and keep the best of any hits closer
  than 0.6 s. Puppet strokes `'auto'` (default): swing only when >= 70 % of the hits survive (the MediaPipe
  track: 8 of 21, so no swings; before, the puppet swung 21 times in 10 s); `true` = plausible hits only.
- Body: the puppet simulates a body of the track player's gender (`players[].gender`) when the game player
  differs (`matchGender`). Loading a track while the game is still in its menu starts an AI singles match of
  the track's discipline (MS when unknown) in the sandbox.

Report: "匯出報告（JSON＋CSV＋圖）" (or `window.__island.videoMatch.report({ download: true })`) downloads
`videomatch-report-*.json` (all results, settings, camera, puppet summary), `.csv` (per-class tables,
scalars, frame-by-frame table, mean curves) and `.png` (mean +- sd curves, main classes x curves).

Checks (game-rendered MS rally, outputs in the project folder `video-match/vm-metrics2/`):
- Method check (`method-check-timing-wobble.txt`): game = the video's own rig motion with a timing wobble.
  +-100 ms: frame-by-frame knee mean |diff| 17 deg, stride-cycle class `all` RMS knee 3.9 / hip 2.0 /
  trunk 1.1 deg.
- Puppet, perfect track with true hit times, bodies MS / WS, smoothing 0.1-0.2 s (`acceptance-sweep.txt`),
  class `all`: -r3 (same gait as the video) knee RMS 4.2-7.4, hip 4.3-9.9, trunk 3.2-4.8 deg; r3 knee
  9.9-16.0, hip 16.2-26.5. Smallest swing knee: video 50, -r3 47-69, r3 75-79; knee at touchdown: video 103,
  -r3 87-108, r3 119-132. Per-class numbers with 3-9 cycles are noisier, and the -r3 puppet glides without
  planting through the fastest retreat (path mode has no planned footwork), so its `retreat` class differs.
