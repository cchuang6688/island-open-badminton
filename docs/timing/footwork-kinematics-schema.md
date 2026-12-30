# 步法運動學量測表（footwork-kinematics-data.csv）

一列 = 一段移動（從啟動到擊球的 approach、從擊球到回位的 recovery，或一次分腿跳 split）。
所有距離都在球場平面（單應矩陣換成公尺，原點在網中央，x 向持拍者右、z 向己方底線，見 extract_timing.py）。
空白 = 沒量到，不是 0。

| 欄位 | 單位 | 說明 | 校正哪個參數 |
|---|---|---|---|
| id | | `F001` 起跳號 | |
| video_title, channel, url, timestamp, fps | | 同 video-timing-data.csv | |
| player, gender | | gender 為 `M` / `W` | 男女分開收縮 |
| zone | | `FH_NET` `BH_NET` `FH_REAR` `BH_REAR` `FH_SIDE` `BH_SIDE` `RECOVER_FROM_NET` `RECOVER_FROM_REAR` `SIDE_RETURN` `SPLIT` | |
| phase | | `approach` / `recovery` / `split` | |
| dist_m | m | 起點骨盆到終點骨盆的水平距離（同 FootworkPlanner 的 D） | 步數門檻 |
| time_avail_s | s | approach：啟動到擊球；recovery：本方擊球到對手下一次擊球 | 後腳類型門檻 |
| step_count | 步 | 這段移動中的觸地次數（不含起點雙腳站定；網前含最後弓步） | 步數門檻 |
| stride_mean_m | m | 相鄰觸地落點平均距離 | （只記錄） |
| lunge_lead_m | m | 網前弓步：前腳腳跟著地時，前腳踝在骨盆前方（行進方向）的距離 | `lungeLead` |
| side_step_m | m | 側向最後一步：落腳點在骨盆持拍側（FH 正、BH 為交叉步取絕對值）的距離 | `fhSideStep` / `bhSideCross` |
| plant_reach_max_m | m | 支撐腳在地上時骨盆到該腳踝的最大水平距離 | `plantedReach` |
| split_width_m | m | 分腿跳落地時兩腳踝水平距離 | `splitHalfWidth`（÷ 身高 ÷ 2） |
| pelvis_drop_ratio | | 分腿跳落地後骨盆最低點相對站立高度的下沉量 ÷ 身高 | `splitPelvisDrop` |
| overlap_ratio | | 下一腳離地早於上一腳落地的時間 ÷ 上一腳擺動時間（與 FootworkPlanner 的 overlap 同定義），一段內平均 | `overlap` |
| rear_foot_mode | | 網前弓步後腳：`drag` / `stepin` / `hop` | 後腳類型門檻 |
| vmax_mps | m/s | 平滑後骨盆水平速度的段內峰值 | `move.vmax` |
| accel_mps2 | m/s² | 平滑後切向加速度段內峰值（加速） | `move.accel` |
| decel_mps2 | m/s² | 平滑後切向減速度段內峰值（取正值） | `move.decel` |
| hip_yaw_deg, foot_yaw_deg, knee_deg | deg | 角度類，轉播鏡頭下誤差太大，**目前只預留欄位，不接進參數** | 無 |
| view | | `broadcast_rear` / `side` / `courtside` | |
| conf | 0–1 | 該段腳點平均可見度 × 單應矩陣品質 | QC |
| source | | `cv`（影片自動擷取）/ `manual`（人工）/ `synthetic`（測試用，**不可**寫進這個檔案） | |
| notes | | | |

校正方式與時序相同：`w = n / (n + minSamples)`，從現行寫死值往量測統計值收縮，男女分開，再夾在安全上下界內。
沒有資料時 w = 0，參數完全等於現行值。

## 擷取方式（Phase 2：tools/m6-auto/extract_timing.py）

步法量測和時序量測在同一次影片掃描裡完成，不呼叫任何生成式 AI。

**1. 提供球場角點 `court_px`（建議）。** 在一張轉播後方視角的畫面上，量出球場線交點的整張畫面像素座標（不是裁切後的），至少 4 點、最好 6–8 點（多的點能算出重投影誤差）。點名：

- 四個角：`near_left`、`near_right`、`far_left`、`far_right`（底線 × 雙打邊線；left = 畫面左側 = x < 0）
- 其他交點：`{near|far}_{baseline|long_service|short_service}_{left|right}_{doubles|singles}`、`{near|far}_{baseline|long_service|short_service}_centre`、`net_{left|right}_{doubles|singles}`

```bash
python3 tools/m6-auto/extract_timing.py --video raw_videos/match.mp4 \
  --url "https://www.youtube.com/watch?v=..." --near-player A --far-player B --gender M \
  --court-px '{"near_left":[212,1010],"near_right":[1710,1012],"far_left":[655,322],"far_right":[1268,322],
               "near_short_service_centre":[961,618],"far_short_service_centre":[961,447]}' \
  --footwork-csv docs/timing/footwork-kinematics-data.csv --write --json
```

`--court-px` 也可以給 JSON 檔路徑；browser_capture 的 `manifest.json` 可直接放 `"court_px": {...}`，以及 `"near_hand"` / `"far_hand"`（`R` / `L`，預設右手）。`--no-footwork` 只做時序。

**2. 沒有 `court_px` 時：** 若裝了 cv2，先試白線自動擬合（Hough 找底線與邊線、再用發球線與中線驗證，不確定就放棄）；仍失敗就退回舊的線性近似，該段 `conf` × 0.5、notes 寫 `view-quality approx`，通常過不了 QC（conf ≥ 0.75），這是刻意的。

**3. 環境：** 影片擷取需要 opencv-python-headless 與 mediapipe，mediapipe 目前沒有 Python 3.13 的 wheel，請用 Python 3.10–3.12（`tools/m6-auto/requirements.txt`）。步法切分、單應矩陣與 QC 只需要 numpy，可在任何版本上跑單元測試：`python3 -m unittest tools/m6-auto/test_m6_auto.py`。

**4. 量法摘要：** 腳點用 MediaPipe 27–32（腳踝、腳跟、腳尖）經單應矩陣投到地面；只有地上的點能這樣投，所以腳踝取「往下移到地面」的位置（身高 × 0.039），接觸點取三點中畫面最低者。位置先做 Savitzky–Golay 平滑（腳 0.12 s、骨盆 0.2 s，二次），速度、加速度都用 SG 導數。觸地＝平滑後水平速度低於門檻至少 max(3, 0.05·fps) 幀，門檻 = max(0.45 m/s, 4 × 由殘差 MAD 估出的速度雜訊)，會隨 fps 與像素雜訊自動調整；離地與觸地時間再用位移的等加速度擬合求到幀內。

**5. 信心分級（寫在 notes）：** 高 = 步數、距離、步幅、分腿站距、overlap、速度／加速度、後腳類型（broadcast_rear）；中 = 骨盆下沉（只量近端選手、腳點可見度 ≥ 0.75）；角度欄位不填。已知偏差（合成軌跡測得）：overlap 約高估 0.04；30 fps 下兩次很快的擺腿之間短於約 0.1 s 的站定可能量不到。
