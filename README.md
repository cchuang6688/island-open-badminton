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
