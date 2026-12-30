# Motion-matching databases (motion-model-plan M8)

Every `*.json` here in the packed `island-mm-v1` format is bundled and used by the footwork motion
matcher (`src/characters/MotionMatching*.ts`) while the `m8` feature is on (`?mm=1`; off by default).

## `demo-footwork-db.json` is a DEMO, not motion capture

It is generated offline from the game's **own procedural footwork** by

```sh
node tools/motion/build-mm-db.mjs            # regenerate (deterministic, ~3 s) + self-check
node tools/motion/build-mm-db.mjs --check-only [--mocap path/to/footwork_clip.json]
```

which drives `ProceduralCharacter` in Node (three.js without a renderer) through the M3 approach
patterns to six corners + centre front / rear (two time budgets, `arcade` and `sim` movement
limits), the M3 recovery patterns back to base, and free running with goals that change mid-run,
and records every frame in the `run` state at 30 fps: pelvis ground position and facing, foot-lock
sole positions, and the lower-body channels of the run target pose
(`lHipX/Z lKneeX lAnkleX/Z rHipX/Z rKneeX rAnkleX/Z bodyY bodyPitch bodyRoll`, bodyY / heightScale).
About 92 s / 2761 frames in 87 clips, ~153 KB (uint16-quantised, base64).

Because it is the procedural motion itself, matching against it only reproduces (a smoothed version
of) the procedural run pose. It proves the pipeline (features, search, switching, inertialization,
layering under foot-lock IK) and gives the matcher something to play until real data exists.

## Real data

Real badminton footwork capture replaces or extends it **without code changes**: convert takes with

```sh
node tools/mocap/convert.mjs --in take.mot --kind footwork --zone FH_NET --phase go_return \
  --heading net:+x --gender m --out src/characters/mocap/footwork_FH_NET_cc_01.json \
  --license "..." --recorded-by "..." --consent self
```

(see `docs/MOCAP_RECORDING.md`). `MotionMatchingDb.ts` ingests every `island-mocap-v1` clip with
`kind: "footwork"` and a `pelvis` track from `MocapLibrary` at runtime (feet reconstructed with the
rig's leg forward kinematics; pelvis.yaw used as the facing). `?mmdb=mocap` uses only the capture
(falls back to the demo when there is none), `?mmdb=demo` only this folder, default both.

What is needed: continuous takes (several seconds, start and end at rest) at >= 30 fps of the six
corners go + return, split step -> first step, chasse / crossover retreat, side shuffle, and
direction changes, each corner several times at different speeds, preferably both sides of the
court. Lower-body channels + pelvis track are required; upper-body channels are ignored by M8.
Only data you recorded yourself (with consent) or whose licence allows redistribution may be
bundled (see `src/characters/mocap/README.md`).
