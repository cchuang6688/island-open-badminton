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
| vmax_mps | m/s | 平滑後骨盆水平速度的段內峰值；校正只用 dist ≥ 1.2 m 的列（更短的移動跑不到極速） | `move.vmax` |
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

**2. 沒有 `court_px` 時：** 若裝了 cv2 與 scipy，會自動校正球場：把 12 條球場線全部對到畫面上的白線，誤差超過 1.2 px、對到的線少於 9 條，或線上的白點少於六成就放棄，不會硬給一個答案。放棄時退回舊的線性近似，該段 `conf` × 0.5、notes 寫 `view-quality approx`，通常過不了 QC（conf ≥ 0.75），這是刻意的（輸出軌跡檔時則直接報錯）。

**2a. 截圖的已知問題會先修好：** `browser_capture.mjs` 舊版（manifest 沒有 `"capture_version": 2`）的截圖，後面的畫面可能右邊與下邊被切掉；讀入時會補回原位（切掉的內容補不回來，留空）。25 fps 的影片放在 30 fps 的檔案裡，約每 6 格重複 1 格，重複格會被拿掉並改用真正的格率，否則速度與觸地時間都不對。`--raw-frames` 可關掉這兩步。

**2b. 輸出軌跡檔（`?videomatch` 用）：**

```bash
node tools/m6-auto/browser_capture.mjs --url "https://www.youtube.com/watch?v=..." --out-dir data/video-frames/CLIP --start-sec 600 --duration-sec 10
```

```bash
tools/m6-auto/.venv/bin/python tools/m6-auto/extract_timing.py --frames-manifest data/video-frames/CLIP/manifest.json --dump-track data/video-frames/CLIP/rally.track.json --hits "far:1.12,near:1.96"
```

- 取片段裡最長的一段「固定的後方鏡頭」（至少 1.5 s；特寫與變焦中的鏡頭不算），旁邊會多一個同步的 `rally.mp4`。本機影片用 `--video FILE --start-sec S`（最多 600 格）。
- 有 `--dump-track` 時預設先把兩位選手分開再估姿勢（`player_tracks.py`；`--no-separate-players` 關閉，`--follow-roi` 走原本的追蹤框）。`--workers` 是同時跑的程序數，預設 4。
- `--hits` 是人工看出來的擊球時間（從片段開頭起算的秒數）。沒給時用自動猜測，但很不準（有人工對照的一段：猜 25 個只對 5 個），`?videomatch` 通常會判定不可靠而不揮拍。
- 已知限制：遠端選手被近端選手擋住時，腳是推估的；整格看不到人時位置留空。舊截圖（約 830–873 px 寬）的遠端誤差比新截圖（1280×720）大。
- 選手名字照參數寫入，程式**不會**辨認誰在近端。被近端選手擋住的腳不輸出，骨盆位置改由髖部推估；檔案的 `notes` 會寫明有幾格。

**3. 環境：** 影片擷取需要 opencv-python-headless、scipy 與 mediapipe，mediapipe 目前沒有 Python 3.13 的 wheel，請用 Python 3.10–3.12（`tools/m6-auto/requirements.txt`）。步法切分、單應矩陣與 QC 只需要 numpy，可在任何版本上跑單元測試：`python3 -m unittest tools/m6-auto/test_m6_auto.py`。

**4. 量法摘要：** 腳點用 MediaPipe 27–32（腳踝、腳跟、腳尖）經單應矩陣投到地面；只有地上的點能這樣投，所以腳踝取「往下移到地面」的位置（身高 × 0.039），接觸點取三點中畫面最低者。位置先做 Savitzky–Golay 平滑（腳 0.12 s、骨盆 0.2 s，二次），速度、加速度都用 SG 導數。觸地有兩種判法，符合一種就算：(a) 平滑後水平速度低於門檻至少 max(3, 0.05·fps) 幀，門檻 = max(0.45 m/s, 4 × 由殘差 MAD 估出的速度雜訊)；(b) 未平滑的腳踝或腳尖停在原地（左右 5 cm、前後 8 cm 內，隨雜訊放寬）約 0.08 s 以上，抓得到 25 fps 下平滑會抹掉的短站定。離地與觸地時間再用位移的等加速度擬合求到幀內。

- **算一步**的條件是腳換了位置（左右約 10 cm，前後依雜訊放寬）；站著時姿勢點跳動、抬腳跟、原地再踏都不算。例外是後腳小跳的落地。
- **沒量到腳不等於腳離地。** 那幾格算未知：不當成騰空，前後的觸地也不當成落地或離地。段內有一腳沒量到，或腳點雜訊超過 6 cm 時，步數、步幅、overlap、side_step、lunge_lead、後腳類型留白，notes 寫原因；approach／recovery 沒有步數就過不了 QC。
- **分腿站距**取兩腳落地後每一格兩腳距離的中位數。兩腳左右都要移動超過 5 cm 才算分腿。

**5. 信心分級（寫在 notes）：** 高 = 步數、距離、步幅、分腿站距、overlap、速度／加速度、後腳類型（broadcast_rear）；中 = 骨盆下沉（只量近端選手、腳點可見度 ≥ 0.75）；角度欄位不填。已知偏差（合成軌跡測得）：overlap 約高估 0.04；25 fps 真實比賽 59 次踏地的人工對照：漏 6 次、晚抓 2 次、多報 1 次；觸地時間中位數誤差約 1 幀內，離地時間中位數早約 1.5 幀（腳跟先抬起），所以 time_avail 會偏長 0.05–0.1 s，起步時身體已在快速移動的段落 dist 也會偏大；overlap 差 1 幀就差 0.2 以上，25 fps 的資料列請留白。加速度峰值超過約 12 m/s² 多半是姿勢點跳動，不是真的動作，也請留白。拖腳會被多算步數。大弓步時骨盆會被算得太後面（周天成 10:05+15：前伸量到 1.09 m，依腿長最多約 0.72 m，dist 也因此偏短），lunge_lead 超過 0.95 m 或 plant_reach 超過 1.05 m 的列 QC 會拒收。判定範圍就是在這 59 次上選的，換別場可能較差，寫入前仍要對照畫面。
