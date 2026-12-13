

- **第 1 步（用最低配模型，花 5 秒钟生成今日代码表）**：
 
  请读取 episodes/1212_集 - end/script.txt，严格按口播先后出场顺序。结合上下文将文中所有指数与个股（含前段全称与后段重复提及的脱敏简称），参照 episodes/1207_复盘/capture_plan.json 的字段格式生成 episodes/1212_集 - end/capture_plan.json，如果在口播稿原件中有一些股票简称你无法识别，请查看当前素材文件夹下 \clips 已有的图片，里面应该已经包含了该股票简称的全称（只是中间有一个点，你可以去识别），以防止生成的 JSON 文件因读取股票代码错误而导致截屏错误。然后再生成相应的 JSON 文件，并将 双击一键去东方财富截图.bat， 复制到 episodes/1212_集 - end/。 


--------------------------------------------------------------------------------------------------------------------------------

新世界一键成片prompt
--------------------------------------------------------------------------------------------------------------------------------

# V2 一键成片 Prompt（叙事世界引擎 · P6 插件 · 素材容纳层）

> 只改第一行发给成片智能体。画幅 / 世界 / 点菜全部锁在本期 `v2_menu.json`，本 prompt 不再重复。

-----------------------------------------------------------------------------------------------------------------------------
-----------------------------------------------------------------------------------------------------------------------------
本期：`work/1212_集 - end`　　成片：`是`（`是` = 门禁通过后自动出剪映草稿；默认只到门禁）

## 0. 红线（违反任何一条 = 本次任务失败）
1. **只写**：`clips/` 内重命名、`clips/alignment.txt`、`clips/_rename_map.json`、`narrative.json`、`_logs/`。不改任何代码 / `.tsx` / 插件 / `v2_spec.json` / `v2_menu.json`，不碰 `voiceover.wav` 和旧 56 镜头代码。
2. **严禁删图、严禁把图挪出 `clips/`**。低清、看着重复、凑 G-ASSET 都不是理由——引擎会自动做 4~6 格紧排陈列、同品牌 Logo 挂角标、低清小框展示。唯一例外：图明显不是该主体 / 文件损坏 / 与另一张逐像素相同 → 移到 `_clips_screened_out/`，并在其 `screen_log.json` 写 `{"files": {"<文件名>": {"reason": "wrong_subject|corrupt|duplicate", "note": "依据"}}}`；拿不准就留着。
3. 命令行**禁止** `--no-plugins` / `--no-asset-layer` / `--aspect` / `--world` / `--regroup`。门禁过不去只能改 `narrative.json`（或素材文件名 / `alignment.txt`），不许绕。
4. 不遍历 `studio/src/`；`AGENTS.md` 不通读（约 12k token），只在第 5 步的修复表覆盖不到某条报错时，按报错关键词搜 `AGENTS.md` 第五节。

## 1. 环境（Windows · PowerShell）
- 期号目录与 `.srt` 文件名常含空格：**所有路径一律加双引号**。
- 先执行 `$env:PYTHONIOENCODING="utf-8"; $EP="work/1212_集 - end"; mkdir "$EP/_logs" -Force`。
- 命令输出一律重定向：`python … *> "$EP/_logs/<名>.txt"`，再用 `Get-Content -Encoding utf8` 读（直接打印中文会乱码）；读日志只看末尾和 ERROR 行，不要整份读。

## 2. 素材盘点与重命名（最省 token 的做法）
1. `python tools/build_contact_sheet.py --episode "$EP"` → 只看 `$EP/_sheet/sheet_*.png`（每张 36 格），对照 `_sheet/index.txt` 的编号。**不要逐张打开原图**；只有缩略图认不出主体时才打开原图，全期 ≤6 张。
2. 读一遍 `.srt` 和 `script.txt`：`.srt` 用来摘口播原句；`script.txt` 用来确认主体的正确写法（ASR 常错字，如「达菲 / 达飞」）。
3. 文件名统一为 `NN_<主体><类型词>.<原扩展名>`：
   - `NN` 是按口播先后排的两位序号，同一主体的几张图编号相邻；
   - `<主体>` 与 `narrative.json` 的 `entities` **逐字一致**，用 `script.txt` 的写法（如 `韩新海运`，不要写成 `韩新`）；
   - `<类型词>` 从 `Logo` / `集装箱实拍` / `货轮实拍` / `产品` / `实拍` / `实景` / `信息卡` / `截图` 里选。实拍 / 实景照片必须带「实拍」或「实景」，且不能混入「卡 / K线 / 对比 / 公式 / 榜 / 截图」；
   - 没有主体的通用图写 `NN_<核心概念>实拍`；
   - 复盘期的东财截图，原名里的 `东财_STOCK_<股票名>_<6位代码>` / `东财_INDEX_<指数名>_<代码>` 原样保留在新名里。
4. 先写 `clips/_rename_map.json`（`{"旧名": "新名", …}`，留作回滚依据），再一次性执行：
   ```powershell
   python -c "import json,os,pathlib;d=pathlib.Path(r'$EP/clips');m=json.load(open(d/'_rename_map.json',encoding='utf-8-sig'));[os.rename(d/a,d/('~'+b)) for a,b in m.items()];[os.rename(d/('~'+b),d/b) for b in m.values()]"
   ```
5. 写 `clips/alignment.txt`，每张图一行 `新文件名 | 口播原句`。原句**逐字**摘自 `.srt`（≥6 个字、去掉标点）。同一句可以对应多张图。

## 3. 预处理
`python pipeline/prepare_episode.py --episode "$EP" *> "$EP/_logs/prepare.txt"`
然后只读 `$EP/timeline_grid.json` 里 `segments[*].seg_id / start_sec / end_sec / text`，这就是分段表。

## 4. 写 `narrative.json`（唯一的创作产物）
先通读 `prompts/narrative_spec.md`（约 3k token，字段以它为准），再按下面的要点落笔：
- 顶层 `"v2": {}` 留空即可（编译器读 `v2_menu.json`）；`units` 覆盖全部 `seg`，每段至少有 `seg / tier / short_title`（2~8 字）。
- **cue 必须是本段 `timeline_grid` text 的逐字连续片段**；上屏文字可以精简，但上屏数字必须是本段口播原数，派生数字写 `expr`，只在图里出现的数字写 `"src":"image"`。
- **原语怎么选**（插件会在原语基础上就地升级，不用、也不许手写插件字段去绕频控）：

  | 口播语义 | prim | 可能升级成的插件 / 要点 |
  |---|---|---|
  | 截图 / 单证 / 品牌实拍举证 | `evidence` | 写 `marks` 后升级 `fisheye_mark`；`box` 是原图归一化坐标，须打开这张原图来标 |
  | 实景氛围、开场主图 | `mood` | 升级 `colorize_reveal`；图名带「实拍 / 实景」才会全屏出血 |
  | 逐个报数 / 同单位比大小 | `notes` / `bars` | 区间值可能升级 `ruler_progress` |
  | 段落结论、金句 | `verdict` | 升级 `prompt_typer` |
  | 因果 / 步骤 / 航线 | `flow` | 有 ≥2 个真实城市才会升级 `route_3d`，否则可能升级 `dolly_illusion` |
  | 表象 vs 真相 | `contrast` | — |
  | 全片最大转折、多图高潮 | `burst` | 只收**本段对齐**的 ≥3 张图；不再支持"开场预告蒙太奇" |

- **快节奏点名多个主体**（如一句话报 3 家船司）：用 `evidence`，把本段点到的主体的图全写进 `images`（Logo + 集装箱 + 货轮都写，Logo 自动配成角标、不占格），最多 6 格；第 1 张是主图（`marks` 画在它上面），其余由引擎按点名先后排，并逐个聚光。`entities` 按说出的顺序写全。
- 硬性频控（违反报 ERROR）：`burst` / `flow` 单期各 ≤2 次，且任意两次高潮间隔 ≥25s；同一原语不能连续 3 次，单一原语占比 ≤35%。连续点名段之间用 `verdict` / `contrast` 隔开——纯文字站会自动挂一张本段图。

## 5. 门禁（两条都必须 0 退出码；最多迭代 4 轮）
```powershell
python pipeline/v2_compile.py --episode "$EP" --strict *> "$EP/_logs/compile.txt"; "rc=$LASTEXITCODE"
python pipeline/v2_frame_gate.py --plan "$EP/v2_plan.json" --strict *> "$EP/_logs/gate.txt"; "rc=$LASTEXITCODE"
```
每轮只看日志里的 `ERROR:` / `FAIL` 行，对照下表改 `narrative.json`；表里没有的，再按关键词查 `$EP/v2_report.md` 对应小节或 `AGENTS.md` 第五节。

| 报错关键词 | 修法 |
|---|---|
| `cue「…」在本段字幕里找不到` | 换成本段 text 里的逐字片段（≥4 字、不带标点） |
| 数字口播未说 / 数字对不上 | 改成本段原数，或写 `expr` / `"src":"image"` |
| `放不下` | 精简文字（条目 ≤12 字）或减少条目数 |
| 高潮 / `burst` / `flow` 次数或间隔 | 把多出来的那段改成 `evidence` / `notes` |
| 同原语连续 / 占比 >35% | 中间插一段别的原语 |
| `G-ASSET-KEEP` 受保护素材未上屏 | 把该图写进该主体被点名那段的 `images` |
| `G-ASSET` <95%（看 `asset_unused`） | 同上，把未上屏的图写回它所在口播段的 `images` |
| `G-FILL` / `G-OBJECT` / `G-WAIT` | 给该站补 `images`，或改成 `evidence` / `mood` |
| `G-BEAT` >2.0s | 在空档处补带 cue 的条目或 `marks` |
| `G-PRES` / `G-CROP` | 换该段原语或减少文字；2 轮仍不过就停下回报 |

WARN 只需逐条确认，不必清零。**4 轮后仍有 ERROR / FAIL：停止，按第 7 步回报，不许改代码、不许加开关。**

## 6. 成片（仅当第一行写的是 `成片：是`）
`python pipeline/build_capcut_draft.py --episode "$EP" --engine v2 *> "$EP/_logs/build.txt"`（不要加 `--aspect` / `--world`，画幅以 `v2_plan.json` 为准）。

## 7. 回报（≤40 行，不要贴整份报告）
1. 两条门禁的退出码，以及 `gate.txt` 里的 PASS / FAIL 汇总行；
2. `v2_report.md` 里「P6-A 素材容纳层」那一行，以及「点菜调度」小节中实际上片的插件列表；
3. 重命名统计（N 张，挪出 M 张及理由）；`asset_unused`（应为空或 ≤2 张）；
4. 各段 `prim` 一览：每段一行，`seg · prim · 图数 · 有无 marks`；
5. 剩余 WARN 中你判断需要人工看的条目（≤5 条）。




----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------


























## 复制以下 Prompt 发给成片智能体

```text
请严格按根目录 AGENTS.md（第四节 V5 语义分级）完成当期视频：work/1212_集 - end
题材：stock（A股复盘）；
视觉主题：`ember` ；
全程自动跑完，中间不停顿等人工审单。

【红线】
1. 严禁读取或修改 video-shotcraft-main/、custom-shots/、studio/src/ 下任何源码；严禁读取 menu/director-index.json；
2. 严禁手工编辑 episode_plan.json（交给脚本）；严禁改 total_duration；
3. 第 6 步严禁加 --force-render 或 --pick。

【第 1 步 素材对齐】读 script.txt、.srt、clips/ 文件名；把 clips/ 按口播时序重命名为 01_<中文核心词>.png …，
写 clips/alignment.txt（每行：文件名 | 对应口播原句片段）。文件名核心词必须包含口播里点名的实体（个股名/公司名/术语），
脚本靠它识别"说到哪只股票就定格哪张图"。

【第 2 步 生成骨架】
python pipeline/prepare_episode.py --episode work/1212_集 - end
python pipeline/auto_match.py --episode work/1212_集 - end --theme <主题>

【第 3 步 写叙事稿（唯一需要你动脑的一步）】
只读 work/1212_集 - end/timeline_grid.json 的 segments（seg_id + text）与 clips/ 文件名，
按 prompts/narrative_spec.md 写 work/1212_集 - end/narrative.json：顶层写 episode_title；**每个 seg 必填 short_title（2~6 字完整语义词）**；**本段口播点名了品牌 / 公司 / 个股时必填 entities（按说出顺序）**。

【第 4 步 语义排片】python pipeline/semantic_pass.py --episode work/1212_集 - end --profile <题材>
读 semantic_report.md：「验收三项」必须全为 0；「实体绑定」行的张冠李戴、说到未出现必须为 0（素材缺口只提示、不阻断）；若 S 级 > 45% 或某个必须看清的个股/术语没被标为 S，只改 narrative.json 后重跑本步。

【第 5 步 门禁】node pipeline/validate_plan.mjs --plan work/1212_集 - end/episode_plan.json --strict  → 必须 0 errors

【第 6 步 渲染总装】python pipeline/build_capcut_draft.py --episode work/1212_集 - end --theme <主题> --profile <题材>

完成后输出：剪映草稿路径、cover.png 路径、semantic_report.md 的分级分布一行（S/A/B/C 数量）。
```
