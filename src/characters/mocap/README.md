# Bundled motion-capture clips (motion-model-plan M6)

Every `*.json` file in this folder is **bundled into the game** (Vite `import.meta.glob` in
`src/characters/MocapLibrary.ts`) and, once the character hook is wired, overrides the
procedural stroke curves while the `m6` motion feature is on (`?motion=-m6` or `?motion=legacy`
turns it off). An empty folder is fine: no clips means the procedural motion is used unchanged.

本資料夾中的每個 `.json` 都會被打包進遊戲。只放「授權允許自由使用與散布」的資料。

Rules for adding a clip:

1. Produce it with `tools/mocap/convert.mjs` (format `island-mocap-v1`); see
   `docs/MOCAP_RECORDING.md` for recording and the exact commands.
2. Fill `source` honestly: `tool`, `license`, `recordedBy`, `consent` (use `--license`,
   `--recorded-by`, `--consent`). Only bundle data you recorded yourself (with the recorded
   person's consent) or public data whose licence allows free use **and redistribution**.
3. Add an attribution row to `ASSET_CREDITS.md` for every clip set (source, author, licence).
4. Never put synthetic test data here: the generated samples live in `tools/mocap/samples/`.

File naming suggestion: `<kind>_<shot|zone>_<recorder>_<take>.json`, e.g.
`swing_smash_smash_cc_01.json`, `footwork_FH_NET_cc_03.json`. Several takes of the same kind are
picked by `getMocapStroke(kind, gender, { variant })`.
