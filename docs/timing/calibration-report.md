# 羽球影片時序校正報告（Video Timing Calibration Report）

- **CSV 來源**：`docs/timing/video-timing-data.csv`
- **總筆數**：24 筆（即時 1× 可計入毫秒統計：0 筆）
- **驗證警告**：0 筆

## 實測統計 vs 遊戲現行參數對照表

| Event | 說明 | n (M/W) | 實測 Mean ± SD (ms) | Median [P25–P75] (ms) | 遊戲現行參數 | 差異 Δms | 樣本狀態 |
|---|---|---:|---:|---:|---|---:|---|
| `a1` | 分腿跳落地時機 (對手擊球 → 分腿跳落地) | 0 (0/0) | — | — | — | — | 待補樣本 (0/5) |
| `a2` | 分腿跳啟動 (落地 → 第一步離地) | 0 (0/0) | — | — | split_step animDuration = 200 ms | — | 待補樣本 (0/5) |
| `b1` | 啟動到網前弓步著地 (第一步離地 → 腳跟著地) | 0 (0/0) | — | — | — | — | 待補樣本 (0/10) |
| `b2` | 弓步擊球時刻 (腳跟著地 → 擊球) | 0 (0/0) | — | — | — | — | 待補樣本 (0/10) |
| `b3` | 弓步支撐時間 (腳跟著地 → 蹬離推回) | 0 (0/0) | — | — | LUNGE_STANCE_TARGET = 640 ms | — | 待補樣本 (0/10) |
| `b4` | 網前回位時間 (前腳蹬離 → 回中/下次分腿跳) | 0 (0/0) | — | — | NET_RECOVERY_TARGET = 880 ms | — | 待補樣本 (0/5) |
| `c1` | 後場啟動到起跳 (第一步啟動 → 起跳/剪刀腳離地) | 0 (0/0) | — | — | — | — | 待補樣本 (0/5) |
| `c2` | 跳殺落地緩衝 (落地 → 第一步回位離地) | 0 (0/0) | — | — | jump_smash (duration - contact) = 520 ms | — | 待補樣本 (0/5) |
| `d1` | 頭頂前揮全程 (拍頭下墜開始 → 擊球) | 0 (0/0) | — | — | StrokeCurves.overheadTable.onset = 185 ms | — | 待補樣本 (0/10) |
| `d2` | 頭頂後仰結束前揮 (lay-back結束 → 擊球) | 0 (0/0) | — | — | STROKE_TIMING.swing_overhead.fwd = 180 ms | — | 待補樣本 (0/10) |
| `d3` | 頭頂隨揮時間 (擊球 → 隨揮結束) | 0 (0/0) | — | — | swing_overhead (duration - contact) = 300 ms | — | 待補樣本 (0/5) |
| `e1` | 平抽/反手/網前前揮 (引拍最遠點 → 擊球) | 0 (0/0) | — | — | STROKE_TIMING.swing_forehand.fwd = 120 ms | — | 待補樣本 (0/5) |

## 目前遊戲內讀取到的原始參數快照

- `ProceduralCharacter.ts`: `splitStepBoostTimer = 0.45s`, `split_step animDuration = 0.2s`
- `MovementModel.ts`: `MOVE_PROFILE.sim = { vmax: 3.8 m/s, accel: 10 m/s² }`, `LUNGE_RECOIL_TIME = 0.36s`
- `STROKE_TIMING.swing_overhead`: duration=760ms, contact=460ms, fwd=180ms, followThrough=300ms
- `STROKE_TIMING.swing_smash`: duration=760ms, contact=460ms, fwd=170ms, followThrough=300ms
- `STROKE_TIMING.jump_smash`: duration=960ms, contact=440ms, fwd=170ms, followThrough=520ms
- `STROKE_TIMING.swing_forehand`: duration=540ms, contact=250ms, fwd=120ms, followThrough=290ms
- `STROKE_TIMING.swing_backhand`: duration=540ms, contact=250ms, fwd=120ms, followThrough=290ms
- `STROKE_TIMING.swing_net_touch`: duration=620ms, contact=300ms, fwd=90ms, followThrough=320ms
- `STROKE_TIMING.swing_underhand_lunge`: duration=660ms, contact=300ms, fwd=120ms, followThrough=360ms
