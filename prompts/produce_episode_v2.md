# V2 一键成片 Prompt（叙事世界引擎 · 复盘 / 量化 / 外贸通用）

> 把下面整段发给成片智能体，只改第一行的期号、画幅和世界。

---

本期：`work/<期号>`，画幅 `<16:9 | 9:16 | 3:4>`，世界 `<crimson | midnight | aurora | ember | graphite | lime | paper | porcelain | sand>`。

按 `AGENTS.md` 第五节（V2 叙事世界引擎）执行，**只读这些文件**：`AGENTS.md`、`prompts/narrative_spec.md`、本期 `script.txt` / `.srt` / `clips/`。严禁遍历 `studio/src/` 源码，严禁改任何 `.tsx`。

1. **素材过筛**：`clips/` 按口播时序重命名为 `01_<核心词>.png …`，写 `clips/alignment.txt`（`文件名 | 对应口播原句`）。实拍图文件名带「实拍/实景」。
2. **预处理**：`python pipeline/prepare_episode.py --episode work/<期号>`。
3. **写 `narrative.json`**（唯一的创作产物，规范见 `prompts/narrative_spec.md`）：
   - 顶层 `"v2": {"world": "…", "aspect": "…"}`；每个 seg 至少 `seg / tier / short_title`。
   - **按语义选原语**（写 `prim`，不写则自动推断）：讲证据截图 → `evidence`（K 线 / 单证看一眼原图写 `marks` 框，框住口播正在说的数字）；表面 vs 真相 → `contrast`；逐个报数 → `notes`；同单位比大小 → `bars`；因果 / 步骤 → `flow`；条件 / 红绿灯 → `checklist`；段落结论 → `verdict`；章节 / 钩子 → `chapter`；实景 → `mood`；全片最大转折或开场炸场 → `burst`。
   - 上屏数字**必须是本段口播原数**；派生数字写 `expr`；高潮（`burst`/`flow`）全片各 ≤2 次、间隔 ≥25s。
4. **门禁**：`python pipeline/v2_compile.py --episode work/<期号> --strict`，读 `work/<期号>/v2_report.md`，改 `narrative.json` 直到 **0 ERROR**；WARN 逐条确认（尤其"口播未说的数字""预告蒙太奇"）。
5. **成片**：`python pipeline/build_capcut_draft.py --episode work/<期号> --engine v2`（分块渲染静音画面 + 剪映草稿：原配音 / 原生字幕 / 句级音效 / BGM / 水印）。
6. **回报**：贴回第 4 步与第 5 步的真实输出末尾 20 行、`v2_report.md` 的站点表，以及你声明了哪些 `prim` / `marks`。
