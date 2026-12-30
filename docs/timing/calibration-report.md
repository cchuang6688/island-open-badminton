# 羽球影片時序校正報告（Video Timing Calibration Report）

- **CSV 來源**：`docs/timing/video-timing-data.csv`
- **總筆數**：38 筆（即時 1× 可計入毫秒統計：26 筆）
- **驗證警告**：0 筆

## 實測統計 vs 遊戲現行參數對照表

| Event | 說明 | n (M/W) | 實測 Mean ± SD (ms) | Median [P25–P75] (ms) | 遊戲現行參數 | 差異 Δms | 樣本狀態 |
|---|---|---:|---:|---:|---|---:|---|
| `a1` | 分腿跳落地時機 (對手擊球 → 分腿跳落地) | 3 (3/0) | 222 ± 69 | 200 [184–250] | — | — | ⚠️ 偏少 (3/5) |
| `a2` | 分腿跳啟動 (落地 → 第一步離地) | 4 (4/0) | 125 ± 42 | 133 [117–142] | split_step animDuration = 200 ms | -75 ms | ⚠️ 偏少 (4/5) |
| `b1` | 啟動到網前弓步著地 (第一步離地 → 腳跟著地) | 2 (2/0) | 417 ± 23 | 417 [408–425] | — | — | ⚠️ 偏少 (2/5) |
| `b2` | 弓步擊球時刻 (腳跟著地 → 擊球) | 3 (3/0) | 100 ± 33 | 100 [84–117] | — | — | ⚠️ 偏少 (3/5) |
| `b3` | 弓步支撐時間 (腳跟著地 → 蹬離推回) | 2 (2/0) | 417 ± 71 | 417 [392–442] | LUNGE_STANCE_TARGET = 640 ms | -223 ms | ⚠️ 偏少 (2/5) |
| `b4` | 網前回位節奏 (前腳蹬離 → 下一個分腿跳落地) | 1 (1/0) | 233 ± 0 | 233 [233–233] | NET_RECOVERY_TARGET = 880 ms | -647 ms | ⚠️ 偏少 (1/5) |
| `b5` | 回位第一步 (前腳蹬離 → 回位第一步著地) | 0 (0/0) | — | — | — | — | 待補樣本 (0/5) |
| `c1` | 後場啟動到起跳 (第一步啟動 → 起跳/剪刀腳離地) | 2 (2/0) | 217 ± 23 | 217 [208–225] | — | — | ⚠️ 偏少 (2/5) |
| `c2` | 跳殺落地緩衝 (落地 → 第一步回位離地) | 2 (2/0) | 167 ± 47 | 167 [150–183] | jump_smash (duration - contact) = 520 ms | -353 ms | ⚠️ 偏少 (2/5) |
| `d1` | 頭頂前揮全程 (拍頭下墜開始 → 擊球) | 2 (2/0) | 200 ± 95 | 200 [167–234] | StrokeCurves.overheadTable.onset = 185 ms | +15 ms | ⚠️ 偏少 (2/5) |
| `d2` | 頭頂後仰結束前揮 (lay-back結束 → 擊球) | 2 (2/0) | 117 ± 23 | 117 [108–125] | STROKE_TIMING.swing_overhead.fwd = 180 ms | -63 ms | ⚠️ 偏少 (2/5) |
| `d3` | 頭頂隨揮時間 (擊球 → 隨揮結束) | 1 (1/0) | 133 ± 0 | 133 [133–133] | swing_overhead (duration - contact) = 300 ms | -167 ms | ⚠️ 偏少 (1/5) |
| `e1` | 平抽/反手/網前前揮 (引拍最遠點 → 擊球) | 2 (2/0) | 84 ± 23 | 84 [75–92] | STROKE_TIMING.swing_forehand.fwd = 120 ms | -36 ms | ⚠️ 偏少 (2/5) |

## 權重不足 1 的資料列（N3，待重新量測）

- `V015` (`b4`, 233 ms)：權重 0.5。b4 終點記為「回到中場（短回位）」，不確定是否為下一個分腿跳落地；重新量測前只算半筆

## N3（第二輪，預設）校正輸出：比賽先驗、實驗室值只當上限、`w = n / (n + 5)`

| 參數 | 來源事件 | 有效樣本 n | 權重 w | 比賽先驗 / 基準 (ms) | 上限 (ms) | 實測中位數 (ms) | 套用值 (ms) |
|---|---|---:|---:|---:|---:|---:|---:|
| `splitLandToFirstStep` | `a2` | 4 | 44% | 140 | 250 | 133 | **137** |
| `lungeStanceTarget` | `b3` | 2 | 29% | 450 | 640 | 417 | **441** |
| `netRecoveryTarget` | `b4` | 0.5 | 9% | 350 | 880 | 233 | **339** |
| `netRecoveryFirstStep` | `b5` | 0 | 0% | 250 | 320 | — | **250** |
| `jumpLandBuffer` | `c2` | 2 | 29% | 130 | — | 167 | **140** |
| `overheadOnset` | `d1` | 2 | 29% | 185 | — | 200 | **189** |
| `overheadFollowThrough` | `d3` | 1 | 17% | 150 | 300 | 133 | **147** |
| `driveForward` | `e1` | 2 | 29% | 120 | — | 84 | **110** |

- 遊戲用值：`splitStepDuration = 0.287 s`（先落地腳 0.15 s + a2），`lungeStanceTarget = 0.441 s`，`netRecoveryTarget = 0.339 s`（蹬離 → 可做下一個分腿跳），`netRecoveryFirstStep = 0.25 s`，高壓隨揮動畫 180 ms（下限 180 ms）
- `overheadForwardScale = 1.022`, `driveForwardScale = 0.917`
- 女子：V027–V038 尚無量測值，不自行填值；女子仍用男子數值，遊戲依身高比例 211/183 縮放。

## R1（第一輪，`?motion=r1` / `-n3`）校正輸出（信賴權重收縮 `w = n / (n + minSamples)`，保留原值）

| 參數 | 來源事件 | 樣本 n | 權重 w | 基準值 (ms) | 實測中位數 (ms) | 套用值 (ms) |
|---|---|---:|---:|---:|---:|---:|
| `splitStepDuration` | `a2` | 4 | 44% | 200 | 133 | **170** |
| `lungeStanceTarget` | `b3` | 2 | 17% | 640 | 417 | **603** |
| `netRecoveryTarget` | `b4` | 1 | 17% | 880 | 233 | **772** |
| `jumpLandBuffer` | `c2` | 2 | 29% | 130 | 167 | **140** |
| `overheadOnset` | `d1` | 2 | 17% | 185 | 200 | **188** |
| `overheadFollowThrough` | `d3` | 1 | 17% | 300 | 133 | **272** |
| `driveForward` | `e1` | 2 | 29% | 120 | 84 | **110** |

- `overheadForwardScale = 1.016`, `driveForwardScale = 0.917`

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
