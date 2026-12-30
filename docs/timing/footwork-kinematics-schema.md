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
