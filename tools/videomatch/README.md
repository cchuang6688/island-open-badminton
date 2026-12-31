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
