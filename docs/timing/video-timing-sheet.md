# 影片時序量測表（範本）

用途：在 YouTube 上以 0.25 倍速或逐格觀看公開比賽影片，量測步法與擊球各階段的時間，用來校正 M1（擊球曲線 StrokeCurves / STROKE_TIMING）與 M3（步法 FootworkPlanner / MovementModel）的時序參數。

只在線上觀看：不下載影片、不擷取或存檔任何畫面，本資料夾只放數字、標題、網址與時間碼。

## 欄位（CSV 同欄位順序）

| 欄位 | 說明 |
|---|---|
| id | 流水號，例如 V001 |
| category | a_split / b_lunge / c_rear / d_overhead / e_drive_bh_net（見下方分類） |
| event | 量測的區間代號（見下方事件定義），例如 a1, b2, d1 |
| video_title | 影片標題（照抄） |
| channel | 頻道名稱（優先 BWF TV 等官方頻道） |
| url | 只填 https://www.youtube.com/watch?v=... 格式 |
| timestamp | 事件起點的播放時間，mm:ss（可加 +幀數，例如 12:34+07） |
| fps | 影片幀率（「詳細統計資料 / Stats for nerds」的 Current / Optimal Res 後面 @50 或 @60）；看不到時寫「假設 50」並註明 |
| slowmo_factor | 影片本身的慢動作倍率（1 = 即時；慢動作片段若有說明才填，否則寫 unknown，不要用來算 ms） |
| player | 選手姓名 |
| gender | M / W |
| shot_type | 例如 smash, jump_smash, clear, drop, net_lift, net_kill, drive, backhand_clear, defensive_lift |
| frames | 起點到終點的幀數（終點幀號 − 起點幀號） |
| ms | = frames × 1000 / fps / slowmo_factor（slowmo_factor 未知時留空） |
| uncertainty_ms | 通常 ±1 幀 = ±1000/fps（50 fps ±20 ms；30 fps ±33 ms）；事件點看不清楚時加大 |
| view | 鏡頭角度：broadcast_rear（底線後方高位，轉播主鏡頭）、side、courtside |
| notes | 被遮擋、轉場、重播、是否為慢動作重播等 |

## 量測方法

1. 開啟影片 → 設定 → 播放速度 0.25。找到要量的回合後按 k 暫停。
2. 暫停時按 `.` 前進一格、`,` 後退一格（每按一次 = 1 幀）。從起點事件那一格開始，數按了幾次 `.` 到終點事件那一格，就是 frames。
3. 幀率：在影片上按右鍵 → 「詳細統計資料」，看解析度後的 @50 / @60 / @25 / @30。BWF 轉播多為 50 fps（1080p50），但上傳版本可能被轉成其他幀率，以實際看到的為準。
4. 只用「即時」畫面計算 ms。轉播中的慢動作重播（畫面角落常有重播標誌、或明顯變慢）倍率通常未知（常見 2×–4×），只能用來看事件順序，不要拿來算 ms，除非能用同一動作的即時畫面對照出倍率。
5. 同一事件建議量兩次（前進、後退各一次），差超過 1 幀就再量一次。
6. 事件判定以「第一個看得到變化的幀」為準：例如著地 = 腳底（或腳跟）第一次碰地且不再下降的那一幀；擊球 = 球速方向改變、或球拍與球重疊的那一幀（看不到時取前後兩幀中間，uncertainty 加 1 幀）。

## 分類與事件定義

### a) 分腿跳（split step）
- a1：對手擊球幀 → 本方分腿跳落地幀（兩腳中先著地那一腳）。可為負值（在對手擊球前就落地）。
- a2：分腿跳落地 → 第一步離地（第一隻腳腳跟或整隻腳離地的第一幀）。落地和 a1 一樣取「兩腳中先著地那一腳」。遊戲量測（`n0.splitToFirstStep`）用同一個定義：分腿跳兩腳離地後第一隻腳重新踩穩 → 下一次有腳離地。

### b) 啟動到網前弓步
- b1：第一步離地 → 弓步前腳腳跟著地。
- b2：前腳腳跟著地 → 擊球（弓步擊球時刻；負值代表著地前已擊球）。
- b3：弓步支撐時間：前腳腳跟著地 → 前腳蹬離地面（推回）。
- b4：回位節奏：前腳蹬離 → **下一個分腿跳落地**（第二輪 N3 統一定義；不再用「回到中場」，因為比賽中常在回到中場前就做下一個分腿跳）。
- b5：回位第一步：前腳蹬離 → 回位第一步著地（第二輪 N3 新增）。
- 舊資料 V015（233 ms）終點記為「回到中場（短回位）」，不確定是不是分腿跳落地，校正時先算半筆（`scripts/calibrate-timing.mjs` 的 `ROW_WEIGHTS`），重量後把權重拿掉。

### c) 後場
- c1：第一步啟動 → 起跳/剪刀腳離地。
- c2：殺球（跳殺）落地 → 第一步回位步離地（落地緩衝）。

### d) 頭頂擊球（高遠球 / 殺球 / 跳殺）
- d1：前揮時間：拍頭下墜開始（「獎盃姿勢」結束、拍子開始往背後掉）→ 擊球。
- d2：肩部後仰（lay-back，拍頭在背後最低點）結束 → 擊球。
- d3：擊球 → 隨揮結束（拍子停在身體對側、開始回收的第一幀）。

### e) 平抽 / 反手 / 網前
- e1：前揮時間：引拍最遠點 → 擊球。

## 解析度注意

- 50 fps：1 幀 = 20 ms；60 fps：16.7 ms；30 fps：33 ms；25 fps：40 ms。
- 頭頂前揮（d2）只有約 50–150 ms，即時畫面只有 3–8 幀，誤差 ±1 幀就是 ±15–30%，需要多量幾筆取平均。
- 轉播主鏡頭在底線後方高處，遠端選手腳步較小、近端選手前後方向有透視壓縮；腳跟著地與蹬離的判定誤差通常比擊球大，建議填 uncertainty_ms 至少 2 幀。
- 精彩片段（highlights）可能被剪接、加速或放慢；比賽全場重播（full match）通常是原速，優先使用。
- 建議每類至少 5 筆男、5 筆女。第二輪起校正對每個事件都用 `minSamples = 5`（權重 w = n / (n + 5)，3–5 筆約一半權重）。
- 女子 12 列（V027–V038）目前沒有量測值。校正不會自己填數字：女子時序仍是男子數值按身高比例（211/183）放慢，量到女子資料後才會分開。

## 校正方式（第二輪 N3，`npm run m6:apply`）

- 基準值改成比賽值的先驗：a2 140 ms、b3 450 ms、b4 350 ms、b5 250 ms、d3 150 ms；實驗室值只當上限（b3 640、b4 880 ms）。
- `src/characters/M6TimingParams.ts` 會同時產生兩組：`M6_TIMING_PARAMS_N3`（預設）與 `M6_TIMING_PARAMS_R1`（第一輪原值，`?motion=r1` 或 `?motion=-n3`）。
- 遊戲用法（N3）：分腿跳狀態長度 = 先落地腳 0.15 s + a2；弓步支撐目標 = b3；網前回位第一步著地 = 蹬離後 b5；第二步著地（可做下一個分腿跳）= 蹬離後 b4；回到中心只受移動上限限制。

## 對應遊戲參數（量完後比對用）

| 事件 | 遊戲參數（檔案） | 目前值 |
|---|---|---|
| a2 | splitStepBoostTimer（ProceduralCharacter.ts，第一步加速窗）、split_step animDuration | 0.45 s、0.20 s |
| b1 | MOVE_PROFILE accel / vmax（MovementModel.ts） | sim 10 m/s²、3.8 m/s |
| b3 | LUNGE_STANCE_TARGET（FootworkPlanner.ts） | 0.64 s |
| b4 | NET_RECOVERY_TARGET（FootworkPlanner.ts）、LUNGE_RECOIL_TIME（MovementModel.ts）；N3：`netRecoveryTarget`（蹬離 → 第二步著地） | 0.88 s、0.36 s；N3 0.339 s |
| b5 | N3：`netRecoveryFirstStep`（FootworkPlanner 推回步長度；第一輪固定 0.26 s） | N3 0.25 s |
| c2 | jump_smash duration − contact（STROKE_TIMING） | 0.96 − 0.44 = 0.52 s |
| d1 | StrokeTable.onset（overheadTable，StrokeCurves.ts） | −0.185 s |
| d2 | STROKE_TIMING.fwd（swing_overhead / swing_smash / jump_smash） | 0.18 / 0.17 / 0.17 s |
| d3 | STROKE_TIMING duration − contact | 0.30 / 0.30 / 0.52 s |
| e1 | STROKE_TIMING.fwd（swing_forehand / swing_backhand / swing_net_touch / swing_underhand_lunge）與 onset | 0.12 / 0.12 / 0.09 / 0.12 s；onset −0.12 / −0.12 / −0.075 / −0.115 s |
