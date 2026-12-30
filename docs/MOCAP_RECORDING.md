# 自錄動作捕捉資料：錄製與匯入指南（motion-model-plan M6）

> **可選項（2026-12-30 起）：** 主要校正改用公開賽影片量時序（見 [VIDEO_TIMING_SHEET.md](VIDEO_TIMING_SHEET.md)：在 YouTube 線上 0.25 倍速逐格看，只記數字、影片標題與時間點，不下載影片）。自錄只在找得到熟練球員、並取得本人同意時才做；非選手自錄的動作不適合當校正基準。

目的：用 OpenCap（或其他無標記工具）錄自己的羽球動作，轉成遊戲的關節曲線，用來（a）校正 M1 的揮拍曲線與時序、（b）直接當揮拍動畫、（c）提供 M8 motion matching 的步法資料。

---

## 1. 器材

- 2 支 iPhone / iPad（裝 OpenCap app；兩台同型號最省事）。
- 2 支穩固的三腳架（錄完前都不能被碰到）。
- 1 台電腦（瀏覽器開 OpenCap 網頁 app 控制錄影、下載結果）。
- OpenCap 帳號。
- 印出的校正棋盤格（用 OpenCap 提供的檔案，貼在硬板上保持平整；用尺量實際方格邊長，輸入時以實測值為準）。
- 補光燈（羽球館通常偏暗；光線不足會讓快速揮拍糊掉）。
- 有人幫忙發球或餵球更好；空揮也可以，但擊球時間要另外標（見第 5 節）。

## 2. 相機擺放（羽球場）

- **揮拍**：兩台放在球員**前方斜角**（網的那一側），左右各約 30–45°，距離約 3–5 m，高度約腰到胸口。兩台視線夾角不要太小（太小深度估不準），也不要正對側面互相遮擋。
- **步法**：一次只錄一個角落的「去＋回」，相機往後拉（約 5–8 m），確定球員從中場出發、跨到角落、回到中場，**整段全身都在兩台畫面內**。六個角落分別擺位錄。
- 畫面要容得下**高舉手臂、跳殺離地與球拍**：先請球員做一次跳殺確認不會出框。
- 畫面中只能有一個人（其他人、鏡子、看台人群會讓姿勢估計抓錯人）。

## 3. 校正

1. 依 OpenCap 網頁 app 的步驟做相機校正：把棋盤格放在兩台相機都看得到的位置，依 app 指示輸入方格尺寸與擺放方式。
2. 校正後**不要再動相機**；被碰到就重做校正。
3. 依 app 流程錄一次靜止的中立站姿（用來縮放人體模型）。
4. 建議：把棋盤格的一邊對齊場地線（例如邊線或中線），之後轉檔可用 `--heading net:+x` 這類參數直接指定「網的方向」。

## 4. 要錄什麼

每一段（trial）只錄**一個動作**，開頭與結尾各保持約 0.5 秒**面向網的準備姿勢**（轉檔時用第一個姿勢當基準）。

| 類別 | 內容 | 次數 |
|---|---|---|
| 步法 | 6 個角落（正手網前、反手網前、正手後場、反手後場、正手側、反手側）× 去＋回 | 各 5 |
| 揮拍 | 高遠球、吊球、殺球、跳殺、平抽、反手、網前、挑球、發球 | 各 5 |
| 啟動 | 分腿跳（split step） | 5 |

檔名建議：`cc_smash_01`、`cc_fw_FH_NET_03`，之後轉檔的 `--name` 沿用。

## 5. 快速揮拍的訣竅

- **影格率越高越好**：如果 app 提供 60 fps 以上的選項，揮拍請選最高可用值（實際可選項目以 app 畫面為準）。殺球最後加速只有約 40 ms，60 fps 只有 2–3 幀。
- **光線要足**：亮光才能用快門速度壓住動態模糊。
- **穿貼身、和背景對比明顯的衣服**；不要寬袖、不要和牆壁同色。
- **球拍要看得到**：OpenCap 只算人體關節，不算球拍；拍頭方向之後由遊戲的 IK 補，但手腕被拍子或身體擋住時腕部資料會抖。
- 腕部與前臂旋轉在無標記方法裡最不穩，轉檔預設用 8 Hz 零相位低通濾波；資料乾淨、影格率高時可試 `--filter 12`，抖得厲害可降到 6。
- **擊球時間**：自動偵測是用「肘伸＋前臂旋內＋肩內旋」角速度峰值（或 `--trc` 的手腕標記速度峰值）估計，誤差約 ±20 ms。要更準就看影片逐幀找拍子碰球那一幀，用 `--contact <秒>` 指定。

## 6. 同意與授權

- **錄別人**：事先取得本人書面同意（說明會錄影、轉成關節資料、用在遊戲中並可能公開散布、可隨時撤回）；未成年需監護人同意。原始影片含臉部，請私下保存、不要放進 repo；遊戲只打包關節角度 JSON。`--consent` 只寫「written, on file」這類說明，不要寫個資。
- **自己錄的資料**屬於你自己。
- **OpenCap 本身**：學術雲端版免費、論文說程式開源；商業使用的條款我沒有查到明確文字（商業支援另由 Model Health 公司提供）。若遊戲要商用，請先向 OpenCap 的提供者確認服務條款，再決定資料能否商用。
- **公開資料**：只用授權允許**自由使用與散布**的資料，並在 clip 的 `source` 欄位（`--license`、`--recorded-by`）與 `ASSET_CREDITS.md` 註明出處。已查到授權文字的來源（見 motion-model-plan 第 6 節）：
  - 100STYLE（Zenodo，BVH）：CC BY 4.0，註明出處即可；沒有羽球，只適合一般走跑轉向。
  - CMU Graphics Lab Motion Capture Database：可用於研究、可放進販售的產品，但不得直接轉售資料（含轉檔後）。放進公開 repo 等於散布轉檔後的資料，使用前請自行確認是否符合條款。
  - Mendeley「Video-Based Frame-Level Dataset of Badminton Player Movements」：CC BY 4.0，**只有影片、沒有 3D 關節**，只能當參考或自己跑姿勢估計。
  - MultiSenseBadminton（Scientific Data 2024）：論文是 CC BY 4.0，**資料集本身的授權尚未查證**，確認前不要使用。
  - 不要用：AMASS、LaFAN1、Bandai Namco 資料集（非商業授權）、Mixamo（帳號條款，不是開放授權）。

## 7. 轉檔指令

從 OpenCap 網頁下載該 session 的資料（含 `.mot` 關節角度與 `.trc` 標記點）。以下在 repo 根目錄執行（Node 22，不需要安裝套件）：

```bash
# 殺球（右手，自動偵測擊球，輸出到遊戲資料夾 = 會被打包）
node tools/mocap/convert.mjs --in cc_smash_01.mot --trc cc_smash_01.trc \
  --kind smash --side right --contact auto --gender m \
  --out src/characters/mocap/swing_smash_smash_cc_01.json \
  --fps 60 --filter 8 --report \
  --license "self-recorded, owned by the recorder" --recorded-by "CC" --consent self

# 高遠 / 吊球（同一個遊戲狀態 swing_overhead，用 shot 區分）
node tools/mocap/convert.mjs --in cc_clear_01.mot --kind clear --gender m --out src/characters/mocap/swing_overhead_clear_cc_01.json --license "..." --recorded-by "CC" --consent self
node tools/mocap/convert.mjs --in cc_drop_01.mot  --kind drop  --gender m --out src/characters/mocap/swing_overhead_drop_cc_01.json  --license "..." --recorded-by "CC" --consent self

# 擊球時間自己標（影片第 1.234 秒）
node tools/mocap/convert.mjs --in cc_backhand_02.mot --kind backhand --contact 1.234 --gender m --out src/characters/mocap/swing_backhand_cc_02.json ...

# 左手球員：自動鏡像成右手
node tools/mocap/convert.mjs --in friend_smash_01.mot --kind smash --side left --gender f --out ... --consent "written, on file"

# 步法（網在實驗室座標 +X 方向；同時輸出骨盆軌跡給 M8）
node tools/mocap/convert.mjs --in cc_fw_FH_NET_01.mot --kind footwork --zone FH_NET --phase go_return \
  --heading net:+x --gender m --out src/characters/mocap/footwork_FH_NET_cc_01.json --report ...

# 分腿跳
node tools/mocap/convert.mjs --in cc_split_01.mot --kind split_step --gender m --out src/characters/mocap/split_step_cc_01.json ...

# BVH（其他無標記工具）；BVH 靜止姿勢預設為面向 +Z 的 T-pose / A-pose
node tools/mocap/convert.mjs --in take.bvh --kind smash --gender m --bvh-forward +z --report

# 只看報告、不輸出
node tools/mocap/convert.mjs --in cc_smash_01.mot --kind smash --gender m --report
```

`--kind` 可用：`clear drop smash jump_smash drive forehand backhand net lift serve split footwork`，或遊戲狀態名 `swing_overhead swing_smash jump_smash swing_forehand swing_backhand swing_net_touch swing_underhand_lunge swing_serve split_step`。其他參數用 `--help` 看。

**`--report` 的內容**（對照 motion-model-plan 第 8 節）：每個通道在擊球 ±300 ms 內的峰值角速度與相對擊球的時間、擊球前 100 ms 到後 30 ms 的峰值、收拍段峰值（收拍比擊球快會標出）、解剖量（骨盆轉、軀幹轉、肘伸、肩內旋、前臂旋內、腕屈）的到峰順序，以及輸出 60 fps 時最大單幀變化。步法另外列骨盆峰值速度、加速度、擊球點距離與上下起伏。用這些數字回頭校正 M1 的揮拍曲線（例如肩內旋峰值 25–35 rad/s、在擊球 ±10 ms）與 M3 的步法。

**測試用合成資料**（不是真人資料，不要放進 `src/characters/mocap/`）：

```bash
node tools/mocap/make_synthetic.mjs
node tools/mocap/convert.mjs --in tools/mocap/samples/synthetic_smash.mot --trc tools/mocap/samples/synthetic_smash.trc \
  --kind swing_smash --gender m --out tools/mocap/samples/synthetic_smash.json --report \
  --tool synthetic --license "synthetic test data (CC0)" --recorded-by generated --consent "n/a (synthetic)"
```

## 8. 在遊戲裡檢查

1. 把 JSON 放進 `src/characters/mocap/`，`npm run dev`，開 `http://localhost:5173/`。
2. M6 預設開啟（角色接上 `mocapOverride()` 後生效）；比較用：
   - `?motion=new`（全部新動作，含 M6）
   - `?motion=-m6`（只關掉動捕，其他新功能保留）
   - `?motion=legacy`（完全舊版）；遊戲中按 `N` 切換舊版／新版。
3. 瀏覽器 console：`window.__islandMocap.list()` 列出已載入的 clip 與授權；格式錯的檔案會在 console 顯示 `[mocap] skipped ...`。
4. `?stats` 開啟寫實度統計（揮拍與擊球同步誤差等）；可和 `?motion=-m6` 的結果對照。
5. 目視：慢動作重播時看擊球瞬間是否在拍面碰球、收拍是否比揮拍慢、腳有沒有滑。

## 9. 附錄：OpenSim 座標 → 遊戲通道

遊戲角色座標：+Z 朝前（網）、+X 為角色左手側、+Y 向上；關節旋轉為 three.js Euler XYZ。OpenSim：X 朝前、Y 向上、Z 朝右。三自由度關節先組成旋轉矩陣再換軸、分解成遊戲的 Euler 角（逐幀選最接近前一幀的解，避免萬向鎖跳動）。

| 遊戲通道 | 來源（LaiUhlrich2022 / Rajagopal 命名） | 正負號 |
|---|---|---|
| bodyPitch / bodyYaw / bodyRoll | pelvis_tilt, pelvis_list, pelvis_rotation（扣掉面向網的 heading） | pitch + 前傾、yaw + 左轉、roll + 向右倒 |
| bodyY | pelvis_ty × 比例（遊戲站立骨盆高 0.916 / 受試者骨盆高） | 預設對齊準備姿勢 |
| torsoPitch / Yaw / Roll | lumbar_extension, lumbar_bending, lumbar_rotation | pitch + 前屈（= −extension） |
| r/lShX, ShY, ShZ | arm_flex, arm_add, arm_rot | ShX − 屈曲上舉；rShY + 內旋；rShZ − 外展、lShZ + 外展 |
| r/lElX | elbow_flex | −屈曲 |
| rElY | pro_sup | + 旋內（預設對齊準備姿勢） |
| rWristX / rWristZ | wrist_flex / wrist_dev（常被鎖住或沒有） | X −屈曲（推論）；預設對齊準備姿勢 |
| r/lHipX, HipZ | hip_flexion, hip_adduction（hip_rotation 參與矩陣，但遊戲髖沒有 Y 軸） | HipX −屈曲；lHipZ + 外展、rHipZ − 外展 |
| r/lKneeX | knee_angle | + 屈曲（負值為主時自動判定為 gait2392 式並翻號） |
| r/lAnkleX | ankle_angle | −背屈 |
| rAnkleZ / lAnkleZ | subtalar_angle | rAnkleZ + 內翻、lAnkleZ − 內翻（近似：斜軸當成足長軸） |
| headPitch / headYaw | 無（模型沒有頸部） | 遊戲保留程序頭部（M5 追球） |

**不確定處**（轉檔後請用 `--report` 和遊戲畫面驗證，必要時用 `--sign 通道=-1` 翻號、`--anchor` 調整對齊）：

- 遊戲的正負號是從中立姿勢與揮拍/跑步姿勢推論的（例如殺球 rElY 由 −0.42 → +1.18 註明「旋內」）；`bodyRoll` 有一處程式註解與旋轉數學方向不一致，以數學為準（+ = 向角色右側倒）。
- OpenSim 各軸的定義以 Rajagopal 2015 衍生模型的慣例為假設（pelvis/lumbar 依 Z→X→Y、左側髖與肩的內收/旋轉軸取負）；肘、前臂、距下關節的斜軸簡化成主軸。
- 前臂旋轉 0 點、手腕 0 點在 OpenSim 與遊戲間不一定相同，所以預設把 `bodyY, rElY, rWristX, rWristY, rWristZ` 在 `--ref`（預設開頭）時刻對齊遊戲中立姿勢；開頭不是準備姿勢時請用 `--ref <秒>` 指到準備姿勢。
- heading 預設取開頭的骨盆朝向當作「面向網」；揮拍開頭若已側身，改用 `--heading net:+x` 等指定。
- 遊戲的蒙皮骨架（`SkinnedAvatar.ts`）是從程序關節複製姿勢再用 IK 修正右手，所以動捕值會經過同一層；腳最後仍由腳鎖地 IK 決定，若踩點不符可在整合時用 `exclude` 排除腿部通道。
