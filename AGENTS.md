# 本地动效菜单与 16:9 自动成片系统（AGENTS.md）

本仓库提供完整的 **“可视化动效点菜 / AI 自动匹配 → Remotion 16:9 分段断点渲染 → 国际版剪映（CapCut）5 轨草稿总装”** 工业级闭环（当前已完成 **50/50 全库 `@shotcraft-adapted` 接口打通**）。

## 一、 核心架构与目录分工

- **可视化点菜网页**：双击根目录 index.html（直达 menu/site/index.html）
- **上游只读母库**：`video-shotcraft-main/`（**永久只读，严禁修改任何原文件**）
- **私有权威扩展与改造库**：custom-shots/
  - 存放外部智能体扒片自研的标准三件套，以及所有已完成接口改造（`// @shotcraft-adapted`）的开源动效双轨备份；
  - 构建菜单时 **`custom-shots/<key>/` 优先级高于 `video-shotcraft-main/`**，并镜像至 `studio/src/shots/<key>/` 供渲染引擎直接调用，与上游物理隔离，后续升级上游母库不丢失任何改造。
- **菜单与 AI 决策索引**：
  - menu/shots.json：完整机器菜单（动态对应 `video/*.mp4`）
  - menu/director-index.json：**AI 导演自动匹配轻量索引（选片唯一必读文件，严禁遍历源码）**，包含角色 `role`、能量分级 `energy_level`、冲击标记 `is_impact`、本体帧数 `native_frames`、推荐时长窗口 `recommended_seg_sec`，以及 50/50 完整导演契约：`min_images`、`max_images`、`slot_contract`、`function`、`reveal_frames`。
  - menu/index.md：人类/智能体速查表
  - menu/pick.mjs：取菜与副本生成工具（支持 `--list`、`--json`、`--file <selection.json|txt>`、`--stage <episode>`）
- **动效质检与菜单构建工具**：`tools/`
  - `tools/validate-shot.mjs`：动效组件静态质量门禁（校验 `@shotcraft-adapted`、动态 `look`、禁止 `durationInFrames`、真实 fallback 路径与单段时长窗口）。
  - `tools/build-menu.mjs`：同步 `video/*.mp4`、`menu/meta.json` 与 `custom-shots/`，一键更新 `menu/shots.json`、`menu/director-index.json`、`menu/index.md` 与网页数据 `menu/site/data.js`。
- **唯一共享 16:9 渲染引擎**：`studio/`（`1920×1080 @ 30fps`，锁死 `concurrency=2`，绑定本地 `.remotion` 下的 `chrome-headless-shell.exe`，内置三层时间模型 `ShotHoldShell` 与 `ParameterizedStage`）
- **自动化成片与剪映总装流水线**：`pipeline/`
  - pipeline/prepare\_episode.py：解析 `.srt` + 音频 + `clips/` → 产出无缝闭合语音节拍网格 `timeline_grid.json` 与 `assets_inventory.json`
  - pipeline/auto\_match.py：按语音网格 + `director-index.json` + 可选用户点菜单 → 产出 `episode_plan.json` 与 `match_report.md`
  - pipeline/validate\_plan.mjs：`--strict` 门禁校验（时长 100% 闭合、冲击上限、相邻不重样、素材真实性校验）
  - pipeline/build\_capcut\_draft.py：一键串联预处理、配菜/复用已有分镜、校验、分段断点续渲、`cover.png` 导出与国际版剪映 5 轨草稿总装
- **题材预设与标准 Prompt**：
  - profiles/stock\_16x9.md（A 股复盘 16:9 预设）
  - profiles/customs\_16x9.md（出口报关 16:9 预设）
  - prompts/produce\_episode.md（日常一键成片 Prompt 模板）
  - prompts/reverse\_engineer\_shot.md（外部智能体扒片逆向入库 Prompt 模板）
- **单期纯数据工作区**：`work/<期号>/`（只放当期 `.srt`、配音、`script.txt`、`clips/`、可选 `selection.json`，以及自动产出的 `episode_plan.json`、`generated_clips/`、`cover.png`）

---

## 二、 标准成片工作流（全自动 & 点菜 / 分阶段混合）

1. **准备当期素材**：在 `work/<期号>/` 放入 `.srt` 字幕、配音音频、`script.txt` 与 `clips/`（图片/视频素材）。若想钦点部分镜头，可在网页点菜导出 `selection.json` / `selection.txt` 放入该目录。
2. **前置素材过筛与对齐（防图音错位）**：
   - 无论 `clips/` 中的素材是否已由外部搜图智能体初步命名，成片智能体在排片前**必须先结合 `script.txt` / `.srt` 过一遍筛**；
   - 将素材按口播时序与核心语义统一重命名为 `01_<中文核心提炼词>.png`、`02_<中文核心提炼词>.png`……，并写入/更新 `clips/alignment.txt`（格式：`文件名 | 对应口播原句片段`）；
   - 流水线内置**“自然数字排序 (`01 < 02 < ... < 10`) + 主辅图游标物理分离”**机制：每个口播段先按 `alignment.txt` 与中文文件名关键词锁定第 0 张主图，多图动效所需的第 2、3 张辅图仅从相邻图片借用，**绝不推进主图时序游标**。
3. **分镜规划与契约精修（只读 `director-index.json`，严禁遍历源码）**：
   - 先运行 `python pipeline/prepare_episode.py --episode work/<期号>` 与 `python pipeline/auto_match.py --episode work/<期号> --theme <主题>` 生成 100% 时长闭合的 `episode_plan.json` 初稿；
   - 对照 `menu/director-index.json` 精修选片与文案：确保每段 `props.mediaUrls` 数量满足 `min_images <= count <= max_images`，按 `slot_contract` 将 `anchorTitle` 浓缩为 **2~6 字**视觉锚点，并提取关键数字至 `metricValue`；
   - 运行 `node pipeline/validate_plan.mjs --plan work/<期号>/episode_plan.json --strict` 确保 **0 error**。
4. **一键生成国际版剪映 5 轨草稿**：
   ```bash
   python pipeline/build_capcut_draft.py --episode work/<期号> --theme warm_paper
   ```
   - 支持 8 套主题：`warm_paper`（杂志暖米白）、`porcelain`（现代瓷白）、`sand`（暖沙金）、`tech_dark`（电光深蓝）、`graphite`（电影石墨）、`lime`（石墨荧光绿）、`ember`（暖黑余烬橙）、`aurora`（极光紫）。
   - **防覆盖铁律**：当目录内已存在精修过的 `episode_plan.json` 时，**严禁**传入 `--force-render` 或 `--pick`（这两个参数会触发 `auto_match_episode()` 覆盖已有分镜方案）；直接运行上述命令即可自动复用 `episode_plan.json` 并走断点缓存渲染。
5. **（可选）对特定重头戏镜头做手工 TSX 精修**：
   ```bash
   node menu/pick.mjs --stage <期号> card-stack circle-match-iris
   ```
   只读输出中的 `card` 与 `staged` 副本路径（在 `studio/src/episodes/<期号>/` 下修改文案/图片，绝不碰 `video-shotcraft-main/` 原文件，绝不改帧数与缓动曲线）。

---

## 三、 硬性工程铁律

- **画幅统一**：全线固定 `1920×1080 / 30fps (16:9)`。
- **三层时间模型**：入场锚定语音段落起点；动效本体 `native_frames` 缓动/错峰一帧不改；段落多余时长由落定 Hold + `2.2%` 线性呼吸慢推吸收。
- **防抖与审美约束**：全画面级峰值冲击镜头全片 **≤ 3 处** 且间隔 **≥ 25s**；相邻两段严禁复用同一 `shot_key`；画面主视觉锚点词浓缩为 **2~6 字**，严禁把长句口播直接搬上画布。
- **日常成片零源码改动**：普通期数只操作 `work/<期号>/`，严禁修改 `video-shotcraft-main/`、`custom-shots/` 与 `studio/src/shots/` 中的动效源码。
- **扩容与动效入库一键验收**：新增或修改 `video/<key>.mp4`、`custom-shots/<key>/` 或 `menu/meta.json` 后，依次运行以下 3 条门禁命令确认全部 0 报错：
  ```bash
  node tools/validate-shot.mjs
  node tools/build-menu.mjs
  cd studio && npx tsc --noEmit
  ```


---

## 四、 V5 语义分级（2026-11-25 起，日常成片以本节为准，优先级高于第二节第 3 步）

**核心机制**：按口播轻重分配画面主导权——S 必须看清 / A 重要论点 / B 叙述过渡 / C 氛围。
不重要时动效尽情表演；说到重点时信息唱主角，动效只负责把它"送上场"。49 个动效的帧数、缓动、时间轴一帧不改。

- **分工**：智能体 = 编剧（只写 `work/<期号>/narrative.json`，规范见 `prompts/narrative_spec.md`）；
  `pipeline/semantic_pass.py` = 排片（0 Token：分级兜底、S 级同主图合并、防重复冷却、阅读舱/跟读参数）；
  `validate_plan.mjs --strict` = 门禁（S 级阅读 ≥ 60f、冷却期 4 段内不复用、单期同款 ≤ 2 次（>30 段为 3 次））。
- **日常 Prompt**：`prompts/produce_episode_v5.md`（取代 `produce_episode.md` 的第 3 步手改 plan）。
- **规则可调不改代码**：`profiles/semantic_tiers.json`（各题材关键词、阅读时长、冷却、S 占比上限）。
- **渲染层**：`studio/src/components/ReadingBay.tsx`（S 级阅读舱）、`SemanticOverlay.tsx`（A 级左下跟读胶囊），
  由 `ParameterizedStage.tsx` 按 `props.tier` 自动挂载；无 `tier` 的旧 plan 渲染结果与 V4 完全一致。
- **点菜单**：V5 中 `selection*.json` 仅代表"口味"（替补换镜时优先），不再要求全部上齐。
- **开关**：`build_capcut_draft.py` 默认自动执行 semantic_pass；`--no-semantic` 回退 V4；`--profile stock|customs|quant` 指定题材。
- **不重跑视频的静帧验货**：`cd studio && npx remotion still src/index.ts ShotcraftClip out/v5_S.png --props=v5-samples/S_tier_sample.json --frame=120`

### V5.1 补丁（2026-11-25）：文字完整性 / 信息图槽位 / 多频道品牌
- **文字**：叙事稿每段必填 `short_title`，由 semantic_pass 统一回写 `props.anchorTitle`；无叙事稿时只取完整分句 / 数字要点，绝不按字数硬截；门禁：2~8 字、不以「的了到超和与在是第」结尾、数字不被截断、不与副标题复读。
- **信息图**：按 `clips/` 文件名关键词判定高密度信息图（`profiles/semantic_tiers.json` → `density`）；`asset=icons` / `multi-decor` 槽只收 logo / 实拍；高密度图只进 `hero-clear` 或 S 级阅读舱（`props.heroUrl`）。`decor_wallpaper_tiers` 可放开氛围段（如 `["C"]`）把信息图当墙纸用。
- **品牌**：`profiles/brand_profiles.json` 按 `stock / quant / customs` 配置频道名、装饰语料、宣传语；logo 放 `assets/brand/<profile>/logo.svg|png` 或 `assets/brand/logo.svg|png` 自动加载，否则几何徽标兜底。`.tsx` 源码不写任何频道词。
- **动效改动铁律不变**：只改文案 / 装饰 / 遮罩，帧数与缓动一帧不动；任何 `studio/src/shots/<key>/` 改动必须同步到 `custom-shots/<key>/`（`build-menu.mjs` 以 custom-shots 为权威源回写 studio）。

### V5.2 补丁（2026-11-25 夜）：实体级图文绑定 / 逐个点名 / 容量匹配
- **实体绑定**（`pipeline/entity_bind.py`）：严格级别（`semantic_tiers.json → entity.strict_tiers`，默认 S/A/B；C 级氛围段豁免）只放【本段口播点名】的实体图，禁止预告 / 借相邻品牌图；出场时刻按逐字时间轴计算。
- **实体来源**：`customs` 从 `clips/` 文件名自动归并（`地中海航运Logo` + `地中海航运货轮实拍` → 地中海航运）；`stock / quant` 只认叙事稿 `entities`，未声明时行为与 V5.1 完全一致。
- **逐个点名**（`studio/src/components/RollCallBay.tsx`）：S 级多实体 / 成对图实体按点名时刻逐张落座，上一张归位左侧累计清单；图片一律 contain，配色全走动态 look。
- **容量匹配 + 放宽重复**：本段点名 N 个实体，镜头至少能放 N 张；多实体段冷却 2 段、单期最多 3 次。
- **切段修补**：品牌名被段落边界劈开、或下一段以「是…」开头时，把那一行字幕挪回上一段（全片时长闭合不变）。
- **门禁**：只对叙事稿声明的实体报错（张冠李戴 / 说到未出现 / 点名卡偏离 >±1s）；自动识别实体只给 WARN；素材缺口只提示、不阻断。

### V5.3 补丁（2026-11-25 夜）：活静帧 + 首尾顺势衔接（只改公共外壳）
- 阅读舱 / 逐个点名卡落定后"活静帧"：线性微推 1→1.035、perspective 1400、rotateY −1.8°→+1.8°、rotateX +0.8°→−0.5° 单调漂移 + Look.Sheen 极淡扫光；角速度封顶，手机端锐利。
- `MotionBridge`（ShotHoldShell.tsx）：非首段前 6 帧收焦入场、非尾段后 6 帧微推收尾，剪点两侧同向上移；不改任何时长，剪映主轨照旧硬拼。
- 开关：`profiles/semantic_tiers.json → motion.living_still.enabled / motion.bridge.enabled`。

### V5.4 补丁（2026-11-26）：点菜覆盖 + 随镜衔接
- **点菜保证上片**：有 `selection*.json` 时，semantic_pass 用全局指派保证每款合规点菜至少出现一次（不按顺序），补位只在点菜池内；上不了片的写明原因。开关 `semantic_tiers.json → selection.guarantee`。
- **S 级装饰墙纸**：`density.decor_under_bay=true`，S 级段可用照片墙 / 瀑布墙 / 轮播等当登场背景（主图由阅读舱保证可读）。
- **随镜衔接**：`profiles/shot_motion.json` 标注 49 款入场方向；段尾按下一镜方向出场、段首按本镜方向接住，S 级卡片顺势离场，活静帧形态顺势对齐。开关 `motion.adaptive` / `motion.card_exit_frames`。

### V5.5 补丁（2026-11-26 夜）：字幕对齐修复 / 正推接力 / 公式推演板
- **字幕**：`prepare_episode.py` 剔除逐字带空格 SRT 的空格后再与口播稿对齐（此前整段错位，多行字幕挤进 0.2s）；漏识别字按前后可靠时刻摊开；上屏前单调化 + 过短过快行合并 / 延长；拉丁记号之间保留空格（CA PVG-LAX）。
- **分段锁**：已有 narrative.json / episode_plan.json 的期数重跑预处理时沿用原分段、只更新字幕；需要重新分段加 `--regroup`。
- **正推接力**：S 级接管帧对齐重点被说出的时刻并吸附到镜头自己的揭示帧，卡片 / 公式板沿底层动效自己的运动方向飞入（`motion.handoff`）。
- **公式推演板**（`studio/src/components/FormulaBoard.tsx`）：叙事稿 `formula` 或自动提取；深色板 + 粉笔白，逐行按口播手写，运算符强调色，结果行手绘下划线（`semantic_tiers.json → formula`）。

### V10 补丁（2026-12-08）：图内句级标注（S 级单主图 ReadingBay，16:9 最小验证闭环）
- **叙事稿**：S 级单主图段可写 `marks`（规范见 `prompts/narrative_spec.md`）：`cue` 口播原文 + `box` 原图归一化坐标 + `style`（spot 聚光罩 / box 描边框 / underline 手绘划线 / magnify 局部放大镜突进）+ `kind`（point 指认 / stack 累加）。本轮不做跨图对比 / 召回。
- **排片**：`semantic_pass.py` 按字幕逐字时间轴给每条标注定帧（提前 `lead_frames`），用 PIL 预读主图尺寸写 `props.heroSize`，文件名命中 `keep_templates` 的主图自动带保护区 `props.heroKeep`（东财 K 线代码角）。未写 `marks` 的段 props 一个字节不变（已用开关对照脚本验证零回归）。
- **渲染**：`studio/src/components/HeroMarks.tsx`；前端纯函数 `containRect` 换算到主图实际显示矩形，严禁 `onLoad` 测量；主图全程 100% `contain`；放大卡尺寸受源图像素约束（≤ `max_upscale` 倍），落位避开源区域 / 保护区 / 跟读胶囊。
- **门禁**：`validate_plan.mjs` 独立复算 —— cue 偏差 > ±`sync_tol_frames`（6f）、放大卡压到保护区、缺 `heroSize`、框越界、帧超出阅读窗口均报错；口播早于卡片落座被顺延、放大收益不足只给 WARN。
- **阅读舱背景**：`semantic_tiers.json → reading_bay_backdrop`（blur / dim / saturate / scale / vignette，当前全为原默认值，与默认不同才下发 `props.bayBackdrop`）。其余 3 个 Bay 本轮仍为写死值。
- **预览不覆盖正式分镜**：`python pipeline/semantic_pass.py --episode work/<期号> --out work/<期号>/episode_plan.v10_preview.json`，再对该文件跑 `validate_plan.mjs --strict`；`episode_plan.json` / 备份 / 报告一律不动。
- 规则可调：`profiles/semantic_tiers.json → hero_marks`。剪映音效轨本轮未改（下一轮接句级卡点时需独立短冷却 0.8~1.2s，不复用现行 3.6s）。

---

## 五、 V2 叙事世界引擎（2026-12-08 起，新一期推荐；旧 V5 产线命令不变、互不影响）

**一句话成片**：`python pipeline/build_capcut_draft.py --episode work/<期号> --engine v2 [--aspect 9:16] [--world crimson]`
（= prepare_episode → `v2_compile.py --strict` 门禁 → 一次 `remotion bundle` + 按翻页边界 `--frames=a-b` 分块渲染静音画面 → 剪映总装：原配音 WAV / 原生 SRT 字幕 / 句级 `UI_SFX_Audio` / BGM / 水印）。

- **一期一世界**：每个口播段 = 调查板上一个站点，摄影机在同一空间移动；每 4~6 站纵向翻页（甩镜 + 纸边扫过），没有灯箱、没有硬切黑屏。
- **智能体只写 `narrative.json`**（V2 字段见 `prompts/narrative_spec.md` 末节）；不写 TSX、不写节拍表、不读 `episode_plan.json`。
- **四维解耦**：题材（narrative 内容）× 世界（9 套：8 套 Look + crimson）× 画幅（16:9 / 9:16 / 3:4）× 10 个原语（evidence / notes / contrast / bars / verdict / chapter / checklist / mood / flow / burst；evidence 入场 oblique / flip / drop 轮换，高潮 burst / flow 单期各 ≤2 次且间隔 ≥25s）。
- **日常 Prompt**：`prompts/produce_episode_v2.md`。
- **唯一常量源**：`studio/src/v2/v2_spec.json`（画幅安全区、竖屏右侧交互区、字号阶梯、运镜、门禁阈值），前端与编译器同读。
- **代码**：`studio/src/v2/`（`Episode.tsx` 合成 `V2Episode`、`Prims.tsx` 原语、`Lens.ts` 自研证物透镜着色器、`theme.ts`、`world.ts`）、`pipeline/v2_compile.py`（编译 + 门禁）、`pipeline/v2_render.py`（分块渲染 + 闭合校验 + 证物黑屏抽检）。
- **验收门禁**：`python pipeline/v2_compile.py --episode work/<期号> --strict`（0 ERROR）→ `python pipeline/v2_render.py --plan work/<期号>/v2_plan.json --plan-only`（分块闭合 PASS）→ `cd studio && npx tsc --noEmit`。
- **红线照旧**：证物图全程源图完整绘制，推镜前先完整展示全貌 ≥20f（门禁）；不切配音 WAV；不在剪映里加转场。


### V2.1 P0 + P1（2026-12-08 夜）：帧级饱满度门禁 + 镜头取景 / L0 素材墙 / mood 出血 / 素材预算
- **P0 门禁** `python pipeline/v2_frame_gate.py --plan work/<期号>/v2_plan.json [--video <成片或分块.mp4>] [--strict]`：计划层 G-FILL（L1 主体 <40% 安全区帧 ≤5%，L0 墙不计）/ G-OBJECT（纯文字站点 ≤20%）/ G-WAIT（只有标题的空等 ≤10%）/ G-BEAT（相邻视觉事件 ≤2.0s）/ G-ASSET（素材 L1 上屏 ≥95%）；像素层 G-STILL（最长静止 ≤2.5s）/ G-DETAIL（边缘密度 ≥0.10）/ G-FILL-PX（仅无 L0 画面：旧成片或 `gate:true` 渲染）/ G-FONT（导出分辨率低于 1920 时提示）。阈值在 `v2_spec.json → frameGate`。
- **P1 镜头取景**：`v2_compile.py` 给每站写 `cam.keys`（到站把 L1 包围盒推进安全区 ≤1.5×；口播条目 / 字幕句首重瞄，空档自动补拍）；前端 `Episode.tsx holdAt / cameraAt` 与编译器 `hold_at / cam_at` 同一结构。证物 / 爆炸站只做原地 ±1.2% 推拉（不平移，交互区与红线 4 门禁照旧）。
- **P1 L0 视差素材墙**：`plan.wall` = 每页素材池；深色主题 亮度 14% + 5px 模糊，浅色 7% + 4px 模糊水印；`plan.gate=true` 关掉全部 L0 装饰供像素门禁只量 L1。
- **P1 mood**：文件名含 实景/实拍、不含信息图关键词、铺满放大 ≤2.0× → 全屏出血慢推（标题压图）；否则图框 = 原图比例，零虚化灰边。
- **P1 素材预算**：纯文字站点按"文件名 / alignment 口播片段"最长公共子串挂一张证物（横屏右 50% / 竖屏上 36%，整图 contain），未上屏素材优先，相邻 ±1 站用作主图的不挂；挂后放不下（字号或版式 ERROR）自动撤掉。
- 预览不覆盖正式分镜：`python pipeline/v2_compile.py --episode work/<期号> --out work/<期号>/v2_plan.p1.json --strict`。

### V2.2 P2（2026-12-08 夜）：4 个纯文字原语 → 实物镜头 + 面积覆盖门禁 + 挂件实体绑定
- **实物镜头**（`Prims.tsx`，几何与 `v2_compile.py` 的 `notes_geom / check_geom / chapter_geom / l1_geom` 同式）：
  - `notes` 数字碑：到站全部石碑 3D 翻起落座，卡片吃满标题下方高度；未说到的数字显示 `??`（绝不出现假数字），说到即滚定 + 冲击环 + 计量条，焦点碑抬起发光。
  - `checklist` 信号闸：每条 = 一张票据（红黄绿灯箱 + 文字 + 右侧状态章），到站全部滑入，说到即亮灯 + 扫描光带 + 状态章砸下。
  - `chapter` 档案封面：卷宗封面铰链翻落，标题逐字砸落，门框循环推进，幽灵页码 + 警戒胶带。
  - `verdict` 涂黑卷宗：条目到站以涂黑条在场，说到即擦除揭密 + 荧光底，最后盖章。
  - 顺带：`contrast` / `bars` 也改为到站即在场（左卡 `??`、右卡封条、空槽轨道），说到才揭晓。
- **G-FILL 改口径**：L1 实际元素矩形并集面积 / 安全区（`coverMin` 35%，栅格 80 列），按 `f_on` 只算已上屏元素，甩镜过场帧不计；外接框口径只作参考。`--stills <dir> --chroma` 配合 `plan.gate=true`（绿底 #00FF00）做像素级面积覆盖。
- **G-OBJECT**：`primsV≥2` 的 4 个实物镜头原语视为道具，不算纯文字；报告同时给出"无图站点占比（参考）"。
- **挂件实体绑定**：带个股实体（`STOCK_<名称>_<代码>` + `narrative.entities`，4 字名附 2 字简称）的图只挂到本段点名或话题延续 ≤3 段的站，非直呼其名时还需文字佐证；通用图（实景 / 市场卡 / 指数）只认 alignment 口播强匹配；同一张图挂件与主图间隔 ≥ `exhibit.cooldown`（4）站。拒配明细写入 `v2_report*.md → 挂件拒配`。
- **mood**：标题底部线性 + 左下椭圆双层暗罩。

### V2.2.1（2026-12-08 夜）：交叉审计 3 处微调
- `chapter`：稿纸横线、左侧刻度尺、顶部档案抬头、底部编号条 + 条码；门框 0.26→0.45、幽灵页码 0.15→0.30；警戒胶带收进画内（左下、编号条之上）。seg_07 小样像素 G-DETAIL 0.076→0.121。
- 数字滚定统一 `v2_spec.rollFrames = 7`（Notes / Contrast / Bars / EvidenceNotes），过渡约 0.23s。
- `verdict`：`verdictGeom`（前端）与 `verdict_geom`（编译器）同式——行距随条目数自适应、印章紧跟末条、竖屏内容块垂直居中。
- 实体 2 字简称：只在全期实体内不撞车、且不在 `COMMON_PREFIX`（中国/中科/华泰/东方…）时生成；`v2_report*.md → 实体简称` 列出生成与未生成的原因。

### V2.3 P3（2026-12-08 夜）：flow / contrast / bars 实物镜头 + lookFromWorld + G-SKIN
- **只摘视觉语言，不搬旧坐标 / 旧 Stage / 旧摄影机**：三者几何全部基于 `contentBox(s, A, true)` 的 (w, h) 自适应（含挂件半屏态与 9:16 / 3:4），前端 `flowGeom / contrastGeom / barsGeom` 与编译器 `flow_geom3 / contrast_geom / bars_geom` 同式，`l1_geom(v=3)` 同步。
  - `flow` 因果导管（借 bezier-source-converge-merge / draw-svg-trace）：示意底板 + 之字节点卡 + 贝塞尔导管逐段描线 + 能量粒子；节点到站即在场（暗态），说到即点亮 + 端口脉冲环，末节点 ◎ 高亮。
  - `contrast` 拖线揭晓（借 line-carry-transition）：两张大卡到站即在场（左卡 `??` / 右卡封条），说到真相时光束从左卡数值尾部拖进右卡、封条撕开、数值 7 帧滚定 + 冲击、VS 徽章砸下；竖屏矮卡（ph < 230）自动改"行式"（标签左 / 数值右）。
  - `bars` 量能管（借 hit-counter）：仪表底板 + 立体玻璃量管 + 机械滚轮计数器；到站空管 + 计数窗 `?`，说到即液面涨到真值比例 + 滚轮 `rollFrames` 帧滚定。
- **`lookFromWorld(th)`**（theme.ts）：8 套由 Look 推导的世界回到原 Look（零漂移、全 hex）；crimson 给一套全 hex 等价表。供后续直接复用旧组件视觉层时传 `look`。
- **G-SKIN** `python pipeline/v2_skin_gate.py --strict`：扫描 `studio/src/v2/*.ts(x)`（theme.ts 为调色板源豁免），剥注释后找写死色；中性色（RGB 极差 ≤ 12，任意透明度）与 `Episode.tsx #00FF00` 放行，其余 FAIL。
- 帧级门禁：`primsV=3` 时 flow / contrast / bars 计为实物道具（`PROP_PRIMS_V3`）；flow / bars 的示意底板 / 仪表底板计入 L1 元素面积。

### V2.4 P4（2026-12-09）：景别导演层 + 过场池 + 节奏语法（打破"高级幻灯片"）
- **景别子镜头**（`v2_compile.frame_cam` → `cam.keys[].shot / cut`，前端 `Episode.holdAt` 同式；`cut=0` 硬切 / `12` 推 / `14` 回）：W 大景 0.72~0.85（≤ M/1.35；正文 × z ≥ minFont，仅 label 层豁免；L1 覆盖 ≥ `shot.coverW`）· M 中景 = P1 取景 · C 特写 1.6~2.2（焦点占安全区 ≥60%；行式条目左对齐只裁右侧留白且文字完整，solo 巨型主体 / chapter 标题 / contrast 卡不许裁）。相邻子镜头倍率比 ≥1.35，优先 W↔C 直跳；节拍网格 `paceSec` 2.0s（吸附 ±`snapSec` 内的焦点 cue / 句首），强制边界（solo 子画面 / reverse 退回 / 证物落定 / 爆炸聚拢）优先。
- **证物红线 4**：大景里先完整全貌；透镜推镜站在推镜起点前 2 帧回中景、推镜期间不切相机；无透镜站中景全貌 ≥ fullViewMin 后才允许相机特写（编译期 ERROR）。
- **9:16 交互区**：相机永不推近（z > 1.05 即 ERROR）；特写 = "内容盒内放大"（keys 带 `iz / ix / iy`，`StationView` 以内容盒为裁切盒，右缘在交互区左缘之内；出血 mood 只推照片层）；过场按 `s.zl` 右移限位，编译期每 2 帧投影文字区右缘复核。
- **过场池** `s.trans`：whip / page（只用于翻页）/ zoom 穿越推进 / flash 硬切闪色 / vwhip 纵向快滑，"用得最少 + 不与上一次相同"轮换；`TransFx` 叠对应光效层。
- **节奏语法** `s.rhythm`：`solo`（`Solo` 面板：一次一个巨型主体，下一句硬切；偶数子画面整块色块反相）/ `reveal` / `reverse`（`SlamFx`：到站先砸**无数字**的定性印章或主结论，停 slamHold 帧后缩飞到落点；数值仍严格按字幕 cue）。同节奏 ≤2 连；mood / chapter 记 solo，evidence / burst / flow / bars 记 reveal；带挂件的站不进 solo（保证真满屏）。
- **章节色温** `s.tone = page % 2`：`theme.toneWorld` 做 accent ↔ accent2，onAccent 按亮度重选；正文 / 纸面 / 印章色不动，G-SKIN 照常。
- **反撞脸**：verdict 纸面高度 = 内容底 + 50 并在格内居中，`d.alt` 左右交替（倾角 / 夹子 / 印章位）；flow 当前口播节点整卡铺主题色（色块点亮）。
- **新门禁**（`v2_frame_gate.py`）：`G-SCALE`（W / C / 透镜推镜 / 砸屏 跃迁最大间隔 ≤12s，且恒定中景占比 ≤ `scaleFlatMax` 60%；z 中位数只作参考）· `G-CUT`（≥4 种、相邻重样 0）· `G-SHOT`（每 2s 取一帧，安全区灰度相邻帧差中位数 ≥35）· `G-FONT` 由提示改为 FAIL。像素层取帧改为"全帧解码 + 按帧号精确取帧"（旧 `-r` 抽帧开头重复一帧、整体错位）。`v2_render.py` 每块校验分辨率 = 合成分辨率。
- **720p 根因**：分块渲染本来就是 1920×1080，成片 720p 来自剪映导出设置——导出选 1080p；G-FONT 会拦截。
- **默认即 P4**：景别 / 过场 / 节奏 / 色温全部无开关、无额外参数，`v2_compile.py --episode <期号> --strict` 产出 `primsV: 4` 计划；`build_capcut_draft.py --engine v2` 原样调用。旧 plan（无 `trans` / `rhythm` / `cut` 字段）前端照旧兼容。
- 交验记录：`work/1208_复盘 -V2/p4_review/`（四版门禁 JSON、`sheet1_p4.jpg`、30~50s 新旧 A/B 动态片）。


### V2.5 P5（2026-12-09）：真实拟音 + BGM 呼吸压音（P5-A）＋ 真人出镜三态胶囊（P5-B）
- **音效库**：`python pipeline/v2_audio.py --build-lib` —— `assets/sfx/短效音/*.wav`（原件保留）裁首尾静音 → -18 LUFS → 真峰值 ≤ -3 dBTP（只降增益不限幅）→ `assets/sfx/lib/`；`164.wav` 真实噪声段派生 `paper_flip_a/b`、`marker_wipe_a/b`（库里无真实纸面 / 笔尖摩擦素材，日后可直接替换）；`1082.wav`（1kHz 纯正弦测试音）不绑定。旧根目录 `chime / nd_card_glide / nd_glass_chime` → `assets/sfx/_legacy_backup/`，`BGM.mp3` → `assets/bgm/`。
- **`assets/sfx/sfx_map.json`（可手改）**：8 槽位 `whoosh_deep / paper_flip / mech_tick / stamp_slam / marker_wipe / tech_pulse / flash_snap / burst_boom` → 主选 + 备选 + 变体（`stamp_slam.light`=766 清单章、`tech_pulse.reveal`=2039 末节点、`flash_snap.shine`=871）+ `gain_db`（-6~-12，叠在 -18 LUFS 上）+ `hit_ms`（峰值位置，触发 = 事件帧 − hit_ms）+ 派生来源；同文件 4s 内换备选，`flash_snap` 4s 限频（超频降级为 -6dB mech_tick）；`v5_roles` 给 V5 产线用。重建库时保留已有 `slots`。
- **编译器 `events()`**：只发 `{f, slot, v?, w?}`（不再写文件名 / 音量）；草稿侧 `v2_audio.sfx_schedule` 决定文件与电平，重叠音效分到 `UI_SFX_Audio_2/_3`（不再丢弃）。旧 plan 的 `name` 事件按 LEGACY 表映射。
- **BGM 选曲 + 开关**：当期根目录文件名含 `bgm` 的音频（排除 `voiceover* / myvideo* / _v2_*`）→ `assets/bgm/<频道>/`（stock / customs / quant，取 `narrative.profile` 或期号关键词）→ `assets/bgm/BGM.mp3`；`narrative.json → v2.bgm = false / 文件名`，`build_capcut_draft.py --no-bgm` 最高优先级。V5 产线同用选曲与开关（仍 -24dB 循环）。
- **BGM 压音成品** `work/<期号>/_v2_bgm_ducked.wav`（指纹缓存；剪映 0dB 直挂，不写关键帧）：1~3kHz -5dB 人声避让 EQ → 床 -16 LUFS / -1.5 dBTP → 2s 等功率交叉循环 → 包络（相对床）开场 5s 与停顿 -12dB、讲解 -17dB、impacts 前 0.3s~后 0.8s -23dB 再 0.5s 回升，0.8s 淡入 / 1.5s 淡出；停顿 = 字幕间隙 ∪ 配音 < -45 dBFS，均 > 0.35s；乐曲自身强弱段按 3s 短时响度 ±3dB 补偿 → 实测绝对电平：开场/停顿 ≈ -28、讲解 ≈ -33、冲击 ≈ -39 LUFS（配音约 -20）。`python pipeline/v2_audio.py --bgm --episode <期号>` 单独生成并打印实测。
- **真人出镜**：仅 `work/<期号>/myvideo.mp4` 存在时 `v2_compile` 写 `plan.presenter`（`--no-presenter` 可关），无出镜期 plan 零变化；整段静音代理 `_v2_presenter.mp4`（30fps CFR / GOP 15，暂存 `public/_v2/<slug>/presenter.mp4`），`Episode.tsx → PresenterV2`（`Presenter.tsx`）作为世界摄影机之外的顶层覆层，`gate:true` 隐藏；帧号 = 合成绝对帧号 + offset，分块零累积漂移。
- **三态路由**（V9 语义）：首 / 尾站与 C 级（中段 ≤2 次、间隔 ≥20s）hero、B 级 split、S/A 级 bubble；遮挡否决：hero 不上证物 / 爆炸 / 挂件全貌（首站是 burst 时 hero 只占聚拢前），split 压证物或遮标题 / 焦点（含 mood 压图标题）> 15% → bubble；bubble 碰证物 / 挂件 / 焦点 / solo 主体 / 砸屏 / 证物便签时提前 12 帧淡出，闪避到备选位（16:9 / 3:4 左下）或隐藏（9:16）；进 / 出证物站的形变改淡变，过场里两站同屏都避让。坐标见 `v2_spec.json → presenter.aspects`（9:16 全部右缘 ≤ 880，避开 x≥940 交互区与字幕带）。
- **新门禁**：`G-PRES`（编译期 ERROR + frame_gate 行）—— 三态 rect 不出画 / 不压字幕带 / 不碰交互区，逐 2 帧可见胶囊不压证物 / 挂件 / 爆炸核心图全貌；`G-LIPSYNC`（编译期）—— 主判据 myvideo / voiceover / 时间轴时长差 ≤1 帧 + 代理 30fps CFR / GOP 15（ERROR），辅判据只抽前 10s 口部张口度变化 × 配音包络变化互相关（强相关且偏移 >1 帧才 ERROR，弱相关只 WARN，结果缓存 `_v2_presenter.json`）。`v2_render.py` 校验出镜代理已暂存。
- **顺带修**：带挂件的站也能进 `solo`（挂件图作为独立满屏子画面插进最长空档，contain 零裁切、不做相机特写）→ 修复 1206 节奏连跑 ERROR；开场预告蒙太奇优先收纳未上屏素材（守 G-ASSET）；末子镜头空档量到下一站到站（修 G-BEAT 2.2s）；reverse 砸屏停留期不切别的子镜头、砸章过冲不出内容盒（9:16 巨型印章被裁）。

### V2.5.1 P5.1（2026-12-11）：盲测止血与闭环修复（不含新原语 / 56 动效插件化 → P6）
- **防串数据**：图片暂存名 = 文件内容 md5（`img_hash`，旧版按绝对路径）；出镜代理暂存名带指纹 `presenter_<hash>.mp4`（中文期号 slug 会撞车）；`v2_render` manifest 只写分块文件名，`build_capcut_draft` 按当前期号目录解析，指回外目录直接报错。
- **素材归属**：burst 只收 alignment 对齐到本段的图（取消开场"预告蒙太奇"）；evidence ≤3 张（P6-A 起素材容纳层打开时 ≤6 格，见文末）；`home_backfill` 把没上屏的对齐图送回自己的站（文字站挂件 / 证物站补图 / solo 图片子画面 ≥ `soloImgMin`）。
- **跨画幅**：verdict 行距下限 `verdict_floor`，仍放不下整站改 solo 逐条满屏（同一 narrative 切 16:9 不再报错）。
- **特写零半截字**：`text_rects` 登记正文 / 印章 / 砸屏 / 副标题 / 便签；`close()` 在 z∈[zmin, z] 与 ±1/3 画框平移里搜"零半截字"机位（含呼吸推 + 漂移余量），落定后按真实时长复核；站点标题 / kicker 特写期淡出（`closeK`）；倒叙砸章等相机拉回后再缩飞（`slam.fly`）、过冲 ≤ `maxSc`；出血 mood 各画幅只推照片层。
- **solo**：禁大景、主体宽 `soloBw` 0.56（留特写余量）；solo 面板（不含 mood / chapter）≤ `soloMax` 35%（按全片时长）、面板站不相邻；mood 节奏连跑单列 `photo` 类；contrast 等倒叙标题让出印章位（`slamW`）；浅色主题闪切改墨色 / 强调色。
- **出镜**：hero 严格避让标题 / CTA / 焦点；split 首选 / 备选位（`splitAlt`）择优，正文零容忍；胶囊闪避让开所有已上屏正文；bubble 可见 / 隐藏游程 ≥ `minSeg` 75f（2.5s）；3:4 `bubbleAlt` 改右上角；代理按时间轴总帧数末帧补齐（1122 源片 4078 帧 → 4080）。
- **剪映草稿**：`select_bgm` 兜底 `assets/*bgm*`（assets/bgm/ 缺失 = 1122 两版无 BGM 的根因），未关闭却没挂 BGM 红字报警；单声道配音 +3 dB（剪映声像律 −3 dB = 人声低 3 dB 的根因）；字幕 `maxLineWidth`（9:16 = 0.72 → 右缘 ≤ 929）+ `balance_lines` 均衡折行；片头片尾按画幅标记匹配，不符按 `brand.mismatch`（crop 铺满 / skip）+ 响度归一 `brand.targetLufs`。
- **门禁**：G-ASSET 按有效露出（≥ `assetEffSec` 1.5s，burst 飞散不计）+ G-NOIMG（连续无图 > 20s WARN）；G-AUDIO（`--draft` 草稿 BGM 轨 / 单声道补偿，`--video --audio` 成片响度 · 停顿残差 · 人声增益）；G-SUB（9:16 字幕右缘 ≤ 940）；G-PRES 加 hero 压标题 / 胶囊压正文 / 闪烁游程；G-CROP（编译 ERROR + frame_gate 行）；G-LIPSYNC 复核代理帧数。

### V2.6 P6-0（2026-12-11）：插件化点菜框架 + 3D 底座 + `index_v2.html` 菜谱 + 插件红宝书（不含新动效）
- **A/B/C 三层菜谱**（`studio/src/v2/plugins/_builtin.json` 登记、`Prims.tsx` 不拆不动）：A 叙事主菜 `narrative` = evidence / notes / checklist / verdict / contrast / bars / mood / chapter；B 空间穿梭 `spatial` = flow（单期 2–4、间隔 ≥25s）；C 王炸大招 `hero_fx` = burst（单期 1–2、间隔 ≥60s）。内置原语的自动选择仍走 legacy 规则（偏好序 + climax ≤2 / ≥25s + monotony），旧计划零回溯；层级频控约束钉段与外部插件，报告「点菜调度」列出内置原语偏差（`v2_spec.plugins.builtinTierCheck = info / warn`）。
- **插件 = 就地升级**：外部插件只接管 `meta.slots` 里的内置原语站点，降级原语数据 `s.d` 原样保留；未注册 / 被删 → 前端自动画回降级原语。前端 `studio/src/v2/plugins/<id>/{meta.json,index.tsx}`，编译器 `pipeline/v2_plugins/<id>.py`（自动扫描，不手改注册）。
- **点菜**：`narrative.json → v2.menu_mode`（`auto` 默认 / 有点菜时默认 `prefer` / `only`）+ `v2.menu_picks:[{plugin, seg?, opts?}]`；`pipeline/v2_plugins/_scheduler.py` 在选原语前处理钉段（违反频控 / 缺数据降为备选并写原因），站点建好后按 C→B→A + 语义分 + 素材 / 时长 / 频控 / GL 预算贪心升级。无点菜且无外部插件时 plan 与 P5.1 **逐字节一致**（1122 9:16 / 1122 副本 3:4 / 1208 -V2 16:9 已对拍）。
- **3D 底座** `studio/src/v2/plugins/_core/`：`GLStage.tsx`（WebGL2 + `three@0.170.0` 核心库，不装 fiber / `@remotion/three`；D3D11 硬件校验，SwiftShader 熔断 `[V2-GPU-FUSE]`；`webglcontextlost` → `[V2-GPU-LOST]`；单标签 ≤2 上下文 `[V2-GPU-BUDGET]`；`WEBGL_lose_context` 卸载；字体就绪门控）· `drift.tsx`（微呼吸：旋转 ≤0.8° / 推近 ≤1.5% / 周期 7–9s / 文字 ≤0.6 px/帧，9:16 靠交互区与透镜推镜期关闭，不计 G-BEAT；内置原语默认不开 `plugins.drift.builtin=false`）· `hash.ts` · `project.ts`（与 `pipeline/v2_plugins/_core.py` 逐位对拍）· `Host.tsx`（宿主硬裁 `ctx.box`，9:16 右缘 ≤ 932）。
- **渲染熔断重试**：`v2_render.py` 识别 `[V2-GPU-FUSE]` / `[V2-GPU-LOST]` → 删半成品、单块重试 ≤ `plugins.gl.fuseRetries`（2）次后报错退出；其它失败照旧直接退出。
- **G-SKIN** 递归扫描 `studio/src/v2/**`，新增 three.js `0xRRGGBB` 与 GLSL `vec3/vec4` 常量色检查（仅 plugins/）。
- **一键工具**：`node tools/sync_plugins.mjs`（或双击根目录 `sync_plugins.cmd`）→ `plugins/registry.json` + `plugins/index.ts` 静态导入表 + 根目录 **`index_v2.html`** 菜谱；`node tools/check_plugins.mjs [--episode work/<期号>]`（或 `check_plugins.cmd`）→ meta / 同步 / 确定性扫描 / 前后端对拍 / python 载入 / tsc / G-SKIN / 可选 dry-run 编译。
- **外部 AI 规范**：`docs/PLUGIN_CONTRACT.md`（插件红宝书）+ `docs/plugin_example/hello_cube/`（完整可编译 Hello 3D 范例，不在正式菜单里）。

### V2.7 P6-A（2026-12-12）：首批 6 道外部插件入库 + G-SKIN 着色器豁免
- **6 道插件**（`studio/src/v2/plugins/<id>/` + `pipeline/v2_plugins/<id>.py`，规范见 `docs/PLUGIN_CONTRACT.md §12`）：A 类 `fisheye_mark`（evidence，鱼眼凸起 + 摩尔纹荧光笔 + 可选右键菜单 `opts.menu`）· `colorize_reveal`（mood / evidence，黑白旋焦上色）· `prompt_typer`（verdict / notes，AI 提示词 3D 打字机）· `ruler_progress`（bars / notes，精密标尺进度）；B 类 `route_3d`（flow，程序化 3D 地球飞线）· `dolly_illusion`（flow / burst，长焦扁平 → Dolly Zoom 视错觉）。素材参考 `D:\浙大猫学长\skills-main`（vibe-motion/skills）与 `D:\浙大猫学长\fisheye-motion-src`，全部本地重写：零网络请求 / 零 CDN / 零离线 Python 渲染。
- **G-SKIN**：`plugins/` 下 GLSL `vec3/vec4` 非颜色常量可行内 `// g-skin-ok` / `/* g-skin-ok */` 豁免（hex / rgb / 0x 永不豁免；豁免行出现颜色语义标识符仍 FAIL）。
- **编译器**：插件 L1 在竖屏挂件时自动下移 exhibit_dy 并补挂件矩形（`plugin_els`）；未声明 text_rects 的插件整块 L1 当正文保护；钉段外部插件按 `rhythm_ok` 固定节奏（不造成同节奏连跑超限才生效）；`--no-plugins` 一键关闭全部外部插件（三期对拍与 P5.1 逐字节一致）。


### V2.1 P6-A 素材容纳层（2026-12-12）：素材保全 + 同屏陈列 + Logo 配对 + 点名聚光 + 低清安全
- **起因**：旧 G-ASSET 分母 = `clips/` 全部文件、每张主展示 ≥1.5s，evidence 又只收 3 张 → 编排智能体把 22 张图挪出 `clips/` 凑门禁，韩新 / 高丽唯一的集装箱照片与 8 个品牌 Logo 被砍。
- **素材保全（红线）**：`pipeline/v2_assets.py` 按文件名 `NN_<主体><类型词>` + 叙事稿 `entities` 归类；**主体唯一的图 / 主体唯一的 Logo·集装箱·产品图 = 受保护素材**，必须有效上屏，严禁删除或挪出 `clips/`（低清、多余、凑门禁都不是理由）。挪出的图须在 `_clips_screened_out/screen_log.json` 登记理由：`user / wrong_subject / corrupt / duplicate` 豁免 G-ASSET 分母，`redundant / low_res / gate` 仍计入分母；受保护素材只认前三种。编译期 ERROR + 帧级 `G-ASSET-KEEP` FAIL。
- **同屏陈列（紧排）**：evidence 单段 ≤ `asset.galleryMax`（6）格，4~6 张按图片宽高比"等高行"紧排（`v2_assets.justify_rects` ↔ `media.tsx justifyRects` 位级一致）：保持点名顺序，枚举所有行切分（≤3 行、每行 ≤3 张），按 Σ√显示面积取最优——格子贴合图片、零格内留白；9:16 常出"主图通栏 + 下排 3 小格"。横屏标题收左栏、9:16 让出交互区。fisheye_mark 等接管 evidence 的插件同式。
- **Logo 配对**：同主体 Logo 自动配成该主体集装箱 / 实拍图左上角角标（不占格，宽高由编译器给定）；文字站挂件、solo 图片子画面同样带角标；有实拍图的 Logo 不再抢挂件位。
- **点名聚光**：口播点到某主体时该组格子绕同一锚点放大（`v2_assets.spot_group`：小格弹到 ≥ `spotMinFrac` × 陈列区宽、≤ `spotMaxZoom`、≤ 低清 cap，锚点夹紧保证放大后不越出陈列区）+ `th.accent` 描边、其余格压暗（同主体多格一起亮，阅读顺序按点名先后排）。G-ASSET 新口径：主展示 ≥1.5s **或** 聚光 ≥ `asset.focusSec`（0.8s）即有效。
- **低清安全**：按 `asset.upMax`（Logo 2.0× / 实拍 1.5× / 其它 1.6×）不强行放大，超过就小框居中展示。
- **开关与回归**：`--no-plugins`（旧基线回归模式）/ `--no-asset-layer` / `v2_spec.asset.enabled=false` 整层关闭；旧计划（无 `plan.assetLayer`）在帧级门禁里仍按旧口径评。回归对拍：`python tools/regress_v2.py <tag>`。
