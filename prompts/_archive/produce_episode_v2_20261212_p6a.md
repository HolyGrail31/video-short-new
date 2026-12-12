# V2 一键成片 Prompt（叙事世界引擎 · 复盘 / 量化 / 外贸通用）

> 把下面整段发给成片智能体，只改第一行的期号、画幅和世界。

---

本期：`work/<期号>`，画幅 `<16:9 | 9:16 | 3:4>`，世界 `<crimson | midnight | aurora | ember | graphite | lime | paper | porcelain | sand>`。

按 `AGENTS.md` 第五节（V2 叙事世界引擎）执行，**只读这些文件**：`AGENTS.md`、`prompts/narrative_spec.md`、本期 `script.txt` / `.srt` / `clips/`。严禁遍历 `studio/src/` 源码，严禁改任何 `.tsx`。

1. **素材过筛**：`clips/` 按口播时序重命名为 `01_<核心词>.png …`，写 `clips/alignment.txt`（`文件名 | 对应口播原句`）。
   - **重命名时保留原文件名里的实体段**：东财截图的 `东财_STOCK_<股票名>_<6 位代码>` / `东财_INDEX_<指数名>_<代码>` 原样保留（例：`06_东财_STOCK_格尔软件_603232_18亿高换手K线.png`）——编译器靠它做挂件实体绑定（防张冠李戴、2 字简称防撞车），删掉后带实体的图只能走口播对齐，挂件会大量落空。
   - **实景 / 实拍照片文件名必须带「实拍」或「实景」**，且不要混入「卡 / K线 / 对比 / 公式 / 榜 / 截图」等信息图词——只有这样 `mood` 才会全屏出血慢推，否则退回原图比例图框。
   - 个股信息卡尽量在文件名里写全股票名（`07_格尔软件借板派发雷信息卡.png`）；`alignment.txt` 的口播原句要逐字摘自字幕，通用图（实景 / 市场卡 / 指数）只认这一路匹配。
   - **素材保全红线（P6-A · G-ASSET-KEEP，编译 ERROR + 帧级 FAIL）**：
     - 文件名统一 `NN_<主体><类型词>.ext`（类型词：`Logo` / `集装箱实拍` / `货轮实拍` / `产品` / `实拍`…），主体名与叙事稿 `entities` 一致——编译器靠它判定「主体唯一的图」与 Logo 配对；
     - **任何主体唯一的图、或主体唯一的 Logo / 集装箱图 / 产品图 = 受保护素材，严禁删除、严禁挪出 `clips/`**；分辨率低（500px 级）、"看着多余"、"为了凑 G-ASSET / evidence 上限"都**不是**理由——低清图引擎自动小框展示（`asset.upMax` 不强行放大），多图引擎自动同屏陈列；
     - 确需挪出的非受保护图放 `_clips_screened_out/`，并在 `_clips_screened_out/screen_log.json` 逐张登记 `{"files": {"<文件名>": {"reason": "...", "note": "..."}}}`：`user`（用户在会话里明确要求，note 写用户原话）/ `wrong_subject`（图不是该主体）/ `corrupt`（损坏）/ `duplicate`（与 clips 内某图重复）；`redundant` / `low_res` / `gate` 允许登记但**仍计入 G-ASSET 分母**——挪图凑数没有任何收益；
     - 一个主体的「Logo + 集装箱实拍」**都写进同一段 `images`**：引擎自动把 Logo 配成实拍图左上角角标（不占格），不要二选一。
2. **预处理**：`python pipeline/prepare_episode.py --episode work/<期号>`。
3. **写 `narrative.json`**（唯一的创作产物，规范见 `prompts/narrative_spec.md`）：
   - 顶层 `"v2": {"world": "…", "aspect": "…"}`；每个 seg 至少 `seg / tier / short_title`。
   - **按语义选原语**（写 `prim`，不写则自动推断）：讲证据截图 → `evidence`（K 线 / 单证看一眼原图写 `marks` 框，框住口播正在说的数字；快节奏点名多个品牌 → 同一段 `images` 写 2~6 张（第 1 张 = 主图 / 荧光笔所在），引擎按口播点名先后排格并逐个聚光）；表面 vs 真相 → `contrast`；逐个报数 → `notes`；同单位比大小 → `bars`；因果 / 步骤 → `flow`；条件 / 红绿灯 → `checklist`；段落结论 → `verdict`；章节 / 钩子 → `chapter`；实景 → `mood`；全片最大转折或开场炸场 → `burst`。
   - 上屏数字**必须是本段口播原数**；派生数字写 `expr`；高潮（`burst`/`flow`）全片各 ≤2 次、间隔 ≥25s。
4. **门禁（两条都要 0 退出码）**：
   ```bash
   python pipeline/v2_compile.py --episode work/<期号> --strict
   python pipeline/v2_frame_gate.py --plan work/<期号>/v2_plan.json --strict
   ```
   - 第一条：读 `work/<期号>/v2_report.md`，改 `narrative.json` 直到 **0 ERROR**；WARN 逐条确认（尤其"口播未说的数字""预告蒙太奇""挂件后文字放不下，撤掉挂件"）；末尾「挂件拒配 / 实体简称」两节用来核对有没有该挂没挂上的图。
   - 第二条（画面饱满度 / 动态密度，计划层 0 渲染）：G-FILL（L1 元素面积覆盖）/ G-OBJECT / G-WAIT / G-BEAT（相邻视觉事件 ≤2.0s）/ G-ASSET（素材有效上屏 ≥95%：主展示 ≥1.5s，或同屏陈列中被点名聚光 ≥0.8s）/ G-ASSET-KEEP（受保护素材 100% 有效上屏 + 挪图审计 0 违规）全部 PASS。G-ASSET 不过 → **只能改 `narrative.json` 的 `images`（evidence 单段最多 6 格，Logo 角标不占格）或修正文件名 / `alignment.txt`，绝不删图、挪图**；多半是第 1 步文件名丢了实体段或 `alignment.txt` 原句不逐字；G-BEAT 不过 → 检查该段 `items` 的 `cue` 是否逐字出现在字幕里。
5. **成片**：`python pipeline/build_capcut_draft.py --episode work/<期号> --engine v2`（分块渲染静音画面 + 剪映草稿：原配音 / 原生字幕 / 句级音效 / BGM / 水印）。
6. **回报**：贴回第 4 步与第 5 步的真实输出末尾 20 行、`v2_report.md` 的站点表，以及你声明了哪些 `prim` / `marks`。
