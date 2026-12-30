# ISLAND OPEN 3D — 日系公開賽羽毛球

3D cel-shaded Japanese Open badminton web game built with **Three.js + TypeScript + Vite**, featuring authentic quadratic shuttle aerodynamics, racket-face contact pitch/yaw coupling, Singles & Doubles (WS / MS / WD / MD / XD), AI vs AI exhibition mode, Keyboard + Mouse hybrid controls, 4 switchable 3D venues, and 4:5 portrait broadcast showcase mode.

- **Live Demo (Google Cloud Run)**: https://island-open-badminton-15336101658.asia-east1.run.app

## Features
- **Modes**: Women's Singles (`WS`), Men's Singles (`MS`), Women's Doubles (`WD`), Men's Doubles (`MD`), Mixed Doubles (`XD`), plus **AI vs AI (`P`)** live spectator mode.
- **Controls**: Keyboard + Mouse Hybrid (`WASD` + mouse court aiming), Pure Keyboard (`J/K/L/U` + `Space`), and Pure Mouse auto-footwork.
- **Venues (`V`)**: Japanese Open Island Main Hall, Finals Night Spotlight, High School Gym, and Sakura Seaside Open.
- **Camera & Showcase (`C` / `F` / `H`)**: Dynamic Broadcast, Center Broadcast, Isometric Diagonal, and HUD-free 4:5 Portrait Showcase mode.
- **Authentic Badminton Physics & Rhythm**:
  - Quadratic feather shuttle drag (`v_T = 6.95 m/s`), net-cord clip/dribble simulation, and front-court underhand strokes.
  - Multi-phase AI rally rhythm director (`construct` → `net duel` / `flat drive` → `jump smash` + horizontal diving save).
  - Web Audio procedural indoor stadium acoustics (convolver reverb, shot-timbre stringbed pop, split-step double-tap, shoe squeaks, stamina-driven panting, crowd gasps & cheers).

## Local Development

```bash
npm install
npm run dev
```

## Production Build

```bash
npm run build
```

## Player Models

Players are rendered as a rigged, skinned humanoid (`src/characters/SkinnedAvatar.ts`) that is
**generated in code** (THREE.Bone skeleton + SkinnedMesh) and driven by the procedural motion rig,
with an `AnimationMixer` stroke-clip layer (`src/characters/AvatarClips.ts`) on top.

- `?char=procedural` switches back to the original primitive-geometry character (`?char=skinned` = default).
- `setCharacterStyle('procedural' | 'skinned')` / `toggleCharacterStyle()` from
  `src/characters/CharacterStyle.ts` switch live and persist the choice in `localStorage`
  (also available in the console as `window.__islandCharacterStyle`).
- If the skinned model cannot be built, the game falls back to the procedural body with a `console.warn`.

## Credits

- Player model, skeleton and stroke animation clips: original work generated procedurally in this
  repository's code — no third-party model, texture or animation files are included.
- Rendering: [three.js](https://github.com/mrdoob/three.js) (MIT licence).

See [ASSET_CREDITS.md](ASSET_CREDITS.md) for details.
