# V2 插件开发红宝书（`docs/PLUGIN_CONTRACT.md` · P6-0 · 契约版本 1）

> 写给**外部 AI（Gemini 等）**和插件作者。看完参考视频后，按本文产出 **2~3 个文件**，原样拷进仓库，跑两条命令就能上片。
> 本文每个类型、路径、字段都与仓库代码**逐字对齐**。和本文冲突时以代码为准：`studio/src/v2/plugins/types.ts`、`_core/*`、`pipeline/v2_plugins/_core.py`。

---

## 0. 一页看懂

| 你要交付 | 路径 | 必需 |
|---|---|---|
| 元数据 | `studio/src/v2/plugins/<id>/meta.json` | ✅ |
| 前端渲染 | `studio/src/v2/plugins/<id>/index.tsx`（可再拆同目录下的 `.ts/.tsx/.glsl.ts` 文件） | ✅ |
| 编译器侧（语义打分 / 帧号对齐 / 门禁几何） | `pipeline/v2_plugins/<id>.py` | 推荐 |

用户拷入后只做两步：

```bash
node tools/sync_plugins.mjs      # 1 生成 registry.json + plugins/index.ts 静态导入表 + 根目录 index_v2.html 菜谱
node tools/check_plugins.mjs     # 2 一键质检：meta / 同步 / 确定性扫描 / 前后端对拍 / python 载入 / tsc / G-SKIN
```

（根目录有双击版：`sync_plugins.cmd`、`check_plugins.cmd`。想在某期上做 dry-run：`node tools/check_plugins.mjs --episode work/<期号>`，只写 `work/<期号>/_plugin_check.v2_plan.json`，不碰正式计划。）

**插件 = 就地升级。** 编译器先像往常一样给每个口播段选一个内置原语（`evidence / notes / checklist / verdict / contrast / bars / mood / chapter / flow / burst`），算好全部语义数据 `s.d`、帧号、相机。插件只能**接管** `meta.slots` 里列出的那几种原语站点，**降级原语的数据原样保留**：
- 插件的 View 直接吃 `ctx.s.d`（降级原语的完整语义数据），再加上自己 `build()` 返回的 `d`；
- 插件缺失、未同步、被删时，前端自动画回降级原语，成片不会坏。

---

## 1. 目录与文件清单

```
studio/src/v2/
├── Prims.tsx                 # 内置 10 原语（不要改）；可复用导出：StationHead / containIn / headH / contentBox / fitFont / vlen
├── theme.ts                  # World 类型 + 9 套世界（不要改）
├── world.ts                  # 运动原语：clamp01 / lerp / ramp / pop / slam / shake / grow / rollText + Rect 类型
├── v2_spec.json              # 唯一常量源（画幅 / 安全区 / 字号 / plugins.gl / plugins.drift / plugins.tiers）
└── plugins/
    ├── _builtin.json         # 内置 10 原语分类登记（人工维护）
    ├── registry.json         # AUTO-GENERATED（sync_plugins.mjs）
    ├── index.ts              # AUTO-GENERATED 静态导入表（不要手改）
    ├── types.ts              # 插件契约类型（definePlugin / PluginCtx / PluginProps / PluginMeta）
    ├── _core/
    │   ├── GLStage.tsx       # 唯一允许的 WebGL 入口（WebGL2 + three 0.170.0）
    │   ├── drift.tsx         # 微呼吸漂移
    │   ├── hash.ts           # 确定性哈希
    │   ├── project.ts        # 3D 透视投影（与 Python 门禁同式）
    │   └── Host.tsx          # 插件宿主（插件禁止 import）
    └── <id>/                 # ← 你的插件
        ├── meta.json
        └── index.tsx
pipeline/v2_plugins/
├── __init__.py               # 自动扫描 <id>.py（不要改）
├── _core.py                  # BasePlugin / SegCtx / hash / project / drift 的 Python 镜像
├── _scheduler.py             # 点菜调度（不要改）
└── <id>.py                   # ← 你的编译器侧
```

**命名**：`id` 必须匹配 `^[a-z][a-z0-9_]{2,31}$`，且 = 目录名 = `meta.json.id` = `definePlugin({ id })` = Python `Plugin.ID` = `.py` 文件名。不得与内置原语重名。

---

## 2. 时间轴与坐标系（所有帧号都是合成绝对帧，30 fps）

```
f0 ──过场── t0 ──甩镜── t1 ═══════ 到站停留（插件主表演区）═══════ f1
                     ↑ 镜头抵达：插件动作从这里开始（ctx.local = f − t1）
```

- `s.f0 / s.f1`：站点时间窗 `[f0, f1)`；`s.t0 / s.t1`：上一站 → 本站的过场区间（首站 `t0 = t1 = 0`）。
- 站点挂载窗口是 `[f0 − 40, f1 + 30]`（`v2_spec.mount`）。过场期间你的画面在镜头里移动，要保证**任何帧都能直接渲染**。
- 所有口播对齐帧号都由编译器给出（Python 侧 `c.cue(...)`），**前端不许自己猜时间**。

**坐标**：`ctx.box` 用**站点内容坐标**，原点是站点内容左上角。宿主已用 `overflow:hidden` 把你硬裁在 `box` 内。

| 画幅 | 合成尺寸 | 内容原点（到站中景 z=1 时的屏幕坐标） | `ctx.box`（stage=content） | 标题高 `headH(A)` |
|---|---|---|---|---|
| 16:9 | 1920×1080 | (110, 96) | {x:0, y:0, w:1700, h:720} | 132 |
| 9:16 | 1080×1920 | (80, 136) | {x:0, y:0, w:820, h:1150}（右缘屏幕 900 ≤ 932） | 141 |
| 3:4 | 1080×1440 | (90, 104) | {x:0, y:0, w:900, h:930} | 136 |

站点挂了"证物挂件"（`s.d.exhibit`，只在文字类原语上）时，`box` 会自动收窄（横屏让出右 50%、竖屏让出上 36%）。**永远读 `ctx.box`，不要写死上面的数字。**

`meta.stage = "station"` 时 `box` 为整个站点矩形 `{x:-40, y:-40, w, h}`；9:16 右缘仍然 ≤ 屏幕 932。

`meta.stage = "fullbleed"` 用于全屏 3D 舞台插件：`ctx.box` 仍保持安全内容盒（用于对齐 9:16 视觉中心与 L1 门禁），非 `gate` 模式下宿主自动放开 `overflow: visible`、隐藏左上角图钉 `<Pin>`、并禁止相机 0.72× 大景缩放和平移；插件如需向 `G-SCALE` 报告内部 3D 镜头景别跃迁，可在 `build()` 返回的 `d` 中写入 `scaleEvents: [{"f": 帧号, "to": 结束帧, "shot": "W"|"C", "z": 0.72|1.35}]`。

---

## 3. `meta.json` 字段（`tools/sync_plugins.mjs` 逐条校验，失败的插件不进导入表）

| 字段 | 类型 | 规则 / 含义 |
|---|---|---|
| `id` | string | 见 §1 命名规则 |
| `name_zh` | string | 菜谱卡片标题（中文） |
| `tier` | `"narrative"` \| `"spatial"` \| `"hero_fx"` | A 叙事主菜 / B 空间穿梭 / C 王炸大招（频控见 §8） |
| `version` | `"x.y.z"` | |
| `status` | `"draft"` \| `"beta"` \| `"stable"` | |
| `renderer` | `"dom"` \| `"css3d"` \| `"canvas2d"` \| `"webgl"` | `webgl` 必须用 `GLStage` |
| `slots` | string[] | 可接管的内置原语（非空，取值见 §6）；**`slots[0]` = 降级原语** |
| `fallback_prim` | string | 必须 = `slots[0]` |
| `desc` | string ≥8 字 | 大白话动效说明（菜谱卡片展示） |
| `scenes` | string[] | 适用场景 |
| `assets` | `{min_images, max_images, needs?}` | 本站可用图少于 `min_images` 不调度；`needs` 写给人看 |
| `duration` | `{min_sec, max_sec}` | 站点时长不在区间内不调度 |
| `freq` | `{maxPer?, cooldownSec?}` | 可选，比层级规则更严时才写 |
| `aspects` | `{"16:9","9:16","3:4"}` 三个都要 | 每个画幅的适配说明 |
| `worlds` | `"all"` | 固定值：必须原生适配 9 套世界 |
| `cost` | `{ms_per_frame, gl_contexts}` | 预估单帧耗时增量（>40 会 WARN）；webgl ≥1、其他 =0；上限 2 |
| `sfx` | string[] | 用到的音效槽位（展示用） |
| `rhythm_ok` | (`"reveal"`\|`"solo"`\|`"reverse"`)[] | 默认 `["reveal"]`；solo / reverse 站点会盖住插件，一般不要开 |
| `stage` | `"content"` \| `"station"` \| `"fullbleed"` | 默认 content；全屏 3D 舞台填 `"fullbleed"`（放开宿主裁切、隐藏图钉、禁用大景缩放，`ctx.box` 仍保持安全内容盒） |
| `opts` | `{ key: {type:"bool"\|"text"\|"number", default?, label} }` | 点菜可选项，菜谱页渲染成勾选框 / 输入框，运行时在 `ctx.plugin.opts` 里 |
| `min_score` | number | 自动调度最低语义分，默认 0.5 |
| `author` | string | 可选 |
| `preview_svg` | string | 可选：菜谱卡片示意图 SVG 片段，画在**内容盒像素坐标**（`viewBox 0 0 cw ch`）里，颜色只用 `var(--accent)` `var(--accent2)` `var(--ink)` `var(--card)` `var(--paper)` `var(--line)` `var(--danger)` `var(--go)` `var(--warn)` `var(--bg0)` `var(--bg1)`；禁止 `<script>` / `on*=` |

---

## 4. TypeScript 契约（精确类型）

### 4.1 导入路径（从 `plugins/<id>/index.tsx` 出发）

```ts
import React from 'react';
import { Easing, Img, staticFile, interpolate, spring } from 'remotion';   // 只用纯函数 API
import { definePlugin, PluginProps, PluginCtx } from '../types';
import { GLStage, GLApi, GLScene } from '../_core/GLStage';
import { Drift, driftAt, driftTransform, driftAllowed, driftQuiet } from '../_core/drift';
import { hash01, hashRange, hashSigned, hash2, hashStr } from '../_core/hash';
import { fitDist, rotate, project, projectQuad, projectBox, toThree, cssRotToThree } from '../_core/project';
import { StationHead, containIn, headH, contentBox, fitFont, vlen } from '../../Prims';
import type { StationData, AspectSpec, AspectKey, V2Image } from '../../Prims';
import type { World } from '../../theme';
import { clamp01, lerp, ramp, pop, slam, grow, rollText, shake, Rect } from '../../world';
import SPEC from '../../v2_spec.json';
```

### 4.2 插件入口

```ts
export type PluginTier = 'narrative' | 'spatial' | 'hero_fx';

export type StationPlugin<D = any> = {
  id: string; v: string; tier: PluginTier;
  d: D;                                   // pipeline/v2_plugins/<id>.py build() 的返回；无 python 模块时为 {}
  opts?: Record<string, any>;             // meta.opts 的点菜取值
  by?: 'pin' | 'pick' | 'auto';           // 钉段 / 点菜 / 自动调度
};

export type PluginCtx = {
  f: number;          // 合成绝对帧
  local: number;      // f − s.t1（到站后的相对帧，到站前为负）
  s: StationData;     // 站点；s.prim = 降级原语，s.d = 降级原语完整数据（§6）
  th: World;          // 已叠加章节色温的世界主题 —— 颜色只许从这里取
  A: AspectSpec;      // 当前画幅常量（v2_spec.aspects[aspect]）
  aspect: AspectKey;  // '16:9' | '9:16' | '3:4'
  box: Rect;          // 插件可绘制区（站点内容坐标，宿主硬裁切）
  gate: boolean;      // true = 像素门禁绿底模式：关闭纯装饰层（光晕 / 粒子 / 地板倒影），只画 L1 主体
  plugin: StationPlugin;
};

export type PluginProps<D = any> = { ctx: PluginCtx; d: D };
export type V2PluginModule<D = any> = { id: string; View: React.FC<PluginProps<D>> };
export const definePlugin = <D = any,>(m: V2PluginModule<D>) => m;

// index.tsx 的最后一行必须是：
export default definePlugin<MyData>({ id: 'my_plugin', View });
```

### 4.3 站点数据 `StationData`

```ts
type Rect = { x: number; y: number; w: number; h: number };
type V2Image = { src: string; size: [number, number]; dark: boolean; keep?: number[][] };
// src 是 public/ 下的相对路径（如 "_v2/1122/8f6cdf2a.png"）：<Img src={staticFile(src)} /> 或 GLApi.loadTexture(src)
// keep = 原图归一化保护区 [x,y,w,h]（例：东财 K 线代码角），不许遮
type StationData = {
  id: string; seg: string; prim: string;            // "st_06" / "seg_06" / 降级原语
  f0: number; f1: number; t0: number; t1: number;
  page: number; pageTurn: boolean; rect: Rect;       // rect = 世界坐标里的站点矩形（插件一般用不到）
  title?: string; kicker?: string; sub?: string;     // 2~8 字视觉锚点 / 小标 / 副标题
  cam?: { keys: { f: number; cx: number; cy: number; z: number; cut?: number; shot?: string; iz?: number; ix?: number; iy?: number }[] };
  rhythm?: 'solo' | 'reveal' | 'reverse'; trans?: string; tone?: number; zl?: [number, number];
  plugin?: { id: string; v: string; tier: string; d: any; opts?: Record<string, any>; by?: string };
  d: any;                                            // 降级原语数据，见 §6
};
```

### 4.4 世界主题 `World`（9 套：crimson / midnight / aurora / ember / graphite / lime / paper / porcelain / sand）

```ts
type World = {
  name: string; dark: boolean;           // dark=false 是浅色主题（paper / porcelain / sand）：别用白色光晕，改用 th.ink / th.shadow
  bg0: string; bg1: string;              // 板面外圈 / 中心
  grid: string;
  card: string; cardLine: string;        // 卡片底 / 卡片描边
  paper: string; paperLine: string; paperInk: string; paperDim: string;   // 证物纸面
  ink: string; inkDim: string;           // 正文 / 次要文字
  accent: string; accent2: string; onAccent: string;   // 主强调 / 点缀 / 强调色上的文字
  danger: string; go: string; warn: string;            // 印章红 / 绿灯 / 黄灯
  marker: string;                        // 荧光笔
  shadow: string;
  sans: string; mono: string;            // 字体族（中文正文用 th.sans）
};
```

颜色值可能是 `#RRGGBB`，也可能是 `rgba(...)`。传给 three 时用 `new THREE.Color(th.accent)`（会忽略 alpha）；传给着色器时自己解析成 `vec3` uniform。

### 4.5 画幅 `AspectSpec`（只读，完整值见 `v2_spec.json → aspects`）

```ts
type AspectSpec = {
  w: number; h: number;
  safe: { x: number; y: number; w: number; h: number };
  zone: { x: number; y: number; w: number; h: number } | null;   // 9:16 = {x:940, y:560, w:140, h:1200} 右侧交互区
  rightReserve: number;                                           // 9:16 = 100
  grid: number[]; gap: number[]; pageGap: number;
  minFont: number;                                                // 16:9 = 24，9:16 / 3:4 = 28 —— 任何文字不得小于它
  type: { hero: number; h1: number; h2: number; num: number; body: number; label: number };   // 字号阶梯，必须从这里取字号
  sub: { transform_y: number; size: number; wrap: boolean; maxChars: number; maxLineWidth: number };
};
```

### 4.6 `GLStage`（唯一允许的 WebGL 入口）

```ts
type GLApi = {
  gl: WebGL2RenderingContext; canvas: HTMLCanvasElement;
  w: number; h: number; scale: number;                  // CSS 尺寸与缓冲倍率
  THREE: typeof import('three');                        // three 0.170.0 核心库
  renderer: THREE.WebGLRenderer | null;                 // props.three=true 时才有
  gpu: string;                                          // 例：ANGLE (NVIDIA, … Direct3D11 …)
  loadImage(src: string): Promise<HTMLImageElement>;
  loadTexture(src: string): Promise<THREE.Texture>;     // sRGB、最长边 ≤ 2048
  canvasTexture(c: HTMLCanvasElement): THREE.CanvasTexture;   // 文字卡：先用 2D canvas + th.sans 画好再贴
};
type GLScene = { render: (f: number) => void; dispose?: () => void };

<GLStage
  id={`${s.id}:my_plugin`}  // 唯一 id
  f={ctx.f}
  w={W} h={H}               // CSS 尺寸（站点内容坐标像素）
  scale={1}                 // 可选：文字纹理要锐利时 ≤ 2
  three                     // 可选：创建 THREE.WebGLRenderer（共享同一上下文）
  fonts={['900 64px "Microsoft YaHei"']}   // 可选：画文字纹理前必须加载完的字体
  setup={async (api) => ({ render: (f) => { … }, dispose: () => { … } })}
  style={{ … }}             // 可选
/>
```

GLStage 已内置的保护（你不用写，也不许绕过）：
- 渲染时如果显卡是 SwiftShader / 软件渲染，或者不是 Direct3D11，立即抛 `[V2-GPU-FUSE]`，`v2_render.py` 会重试这一块，最多 2 次；
- WebGL 上下文丢失时抛 `[V2-GPU-LOST]`（同样会重试）；
- 每个标签页最多 2 个 GLStage，超出抛 `[V2-GPU-BUDGET]`；
- 卸载时依次 `dispose`、`renderer.dispose()`、`WEBGL_lose_context`；
- 字体加载完成前保持 `delayRender`，`setup` 返回的 Promise 完成后才放行。

**`render(f)` 必须是 f 的纯函数**：每帧从零算出所有物体的位置、旋转、透明度，再 `renderer.render(scene, cam)`。不许"上一帧 + 增量"。

### 4.7 `drift`（微呼吸漂移）

```ts
type DriftOpts = { seed: string; R: number; start: number; fadeIn?: number; quiet?: [number, number][]; on?: boolean; gain?: number };
// R = 元素半对角线（px）；start = 落定帧；quiet = 平滑归零区间（例：driftQuiet(s) 透镜推镜期）；on=false 关闭
<Drift f={f} o={{ seed: `${s.id}:0`, R: 420, start: d.landAt + 30, on: driftAllowed(A, rectLocal) }} sheenColor={th.ink} style={{ position: 'absolute', left, top, width, height }}>…</Drift>
driftAt(f, o) → { rx, ry, s, sheen, env };   driftTransform(state) → CSS transform 字符串
```

上限（`v2_spec.plugins.drift`）：旋转 ≤0.8°、推近 ≤1.5%、周期 7–9s、文字位移 ≤0.6 px/帧（超了自动按比例压幅）。9:16 靠近交互区时请用 `driftAllowed(A, rect)` 关掉。漂移**不算视觉事件**，不能拿它凑 G-BEAT。

### 4.8 `hash`（确定性"随机"）

```ts
hash01(...parts: (string|number)[]) → [0,1)    hashRange(lo, hi, ...parts)    hashSigned(...parts) → [-1,1)
hash2(a: int, b: int) → uint32                 hashStr(s) → uint32（FNV-1a）
// 种子只用 字符串 / 整数（如 hash01(s.id, 'card', i)），别用小数
```

### 4.9 `project`（3D 投影，Python 门禁同式）

像素世界的约定：x 向右、y 向下、z 朝向观众，单位是像素，旋转等同 CSS `rotateX rotateY rotateZ`（单位度）。

```ts
fitDist(fovDeg, H)                       // 相机距离：z=0 平面 1 单位 = 1 像素
project([x,y,z], {W,H,fov,D?,cx?,cy?})   // → {x, y, k} | null（在镜头后）
projectBox(center, w, h, {rx,ry,rz}, cam) // → 屏幕包围盒 {x,y,w,h} | null
toThree([x,y,z], W, H)                   // 像素世界 → three 世界（中心原点、y 向上）
cssRotToThree(rx, ry, rz)                // → three Euler 'XYZ'（弧度）
```

three 相机标准写法：`new THREE.PerspectiveCamera(fov, W/H, 1, 20000)`，`position.z = fitDist(fov, H)`。

---

## 5. Python 协议（`pipeline/v2_plugins/<id>.py`）

```python
from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import hash01, project_box, fit_dist, drift_amp   # 需要时

class Plugin(BasePlugin):
    ID = "my_plugin"                                   # = 文件名 = 目录名

    def eligible(self, c: SegCtx) -> float | None: ...   # 语义匹配分 0..1；None = 本站不适用（默认 0.5）
    def build(self, c: SegCtx) -> dict: ...              # → stations[i].plugin.d（前端 props.d），JSON 可序列化、无 NaN
    def l1_rects(self, d, c) -> list | None: ...         # [[x, y, w, h, f_on], …] 站点内容坐标；None = 沿用降级原语几何
                                                         # ⚠ 画了 StationHead 就必须把标题矩形也登记进来（见 §12 head_rect），否则镜头只框主体、标题被裁成半截
                                                         # ⚠ L1 并集要撑起画面：G-FILL 要求覆盖 ≥ 35% 安全区（相机大景 W = 0.72× 也算在内）
    def focus(self, d, c) -> list | None: ...            # [[f, x, y, w, h, anchor], …] anchor ∈ 'c'|'l'|'n'；None = 不做相机特写
    def text_rects(self, d, c) -> list | None: ...       # [[x, y, w, h, f_from, f_to, kind], …] 特写零半截字保护
    def events(self, d, c) -> list | None: ...           # [{"f", "slot", "w"?, "v"?, "pr"?}] 句级音效；None = 沿用降级原语
    def exposure(self, d, c) -> list | None: ...         # [[src, f_from, f_to], …] 插件真正清晰展示的图（G-ASSET 记账）；P6-A：第 4 项写 "focus" = 点名聚光窗口（≥ asset.focusSec 即有效）；None = 沿用降级原语规则
    def impacts(self, d, c) -> list | None: ...          # [int] 世界震屏 / BGM 冲击帧（只在 events 非 None 时生效）；插件自带镜头运动 / 回弹的请返回 []，别叠两层抖动
```

`SegCtx` 字段（只读）：

| 字段 | 含义 |
|---|---|
| `seg_id` / `k` / `station_id` | "seg_06" / 站序号 / "st_06" |
| `tier` | 叙事稿语义级 S / A / B / C |
| `title` `kicker` `sub` | 站点文字 |
| `text` | 本段口播全文（已清洗） |
| `lines` | 本段字幕 `[{text, f0, f1}]`（绝对帧） |
| `f0` `t1` `f1` | 站点起始 / 镜头抵达 / 结束帧；`dur_sec` 属性 = 时长秒 |
| `prim` / `d` | 降级原语 / 降级原语数据（深拷贝，见 §6） |
| `imgs` | 本站可用图 `[{src, size:[w,h], dark, file?}]` |
| `unit` | narrative.json 里本段 unit（自定义参数放 `unit["plugin"]["<id>"]`） |
| `aspect` / `A` / `box` | 画幅 / 画幅常量 / 可绘制区 `(x, y, w, h)`（与前端 `ctx.box` 同式） |
| `world` | 世界名（编译器不碰颜色） |
| `opts` / `by` | 点菜可选项 / pin·pick·auto |
| `image(file) → {src, size, dark, file} \| None` | 按 clips/ 文件名取本期任意一张图（已暂存），供本期编排参数引用（如 dolly_illusion 的点名卡 `units[i].plugin.dolly_illusion.cards`） |
| `cue(text_or_list, fallback=None) → int` | 口播片段 → 绝对帧（已减 4 帧提前量，夹进 `[t1−4, f1−12]`）。**所有动作帧号都用它** |

音效槽位（`assets/sfx/sfx_map.json`）：`whoosh_deep`、`paper_flip`、`mech_tick`、`stamp_slam`、`marker_wipe`、`tech_pulse`、`flash_snap`、`burst_boom`。

---

## 6. 降级原语数据 `s.d`（插件可直接吃）

| `slots` 取值 | `s.d` 结构（f 都是绝对帧） | 推荐升级方向 |
|---|---|---|
| `evidence` | `imgs:[V2Image]`(1~3)、`variant:'oblique'\|'flip'\|'drop'`、`marks?:[{f, box:[x,y,w,h] 原图归一化}]`、`push?:{at, release}` | 鱼眼 / 荧光笔 / 3D 证物 |
| `burst` | `imgs:[V2Image]`(3~6)、`core:int`（定格核心图序号）、`boom:f`、`gather:f`（聚拢口播帧） | 天女散花 / 奇点坍缩 |
| `bars` | `rows:[{f, label, value:"7%", num:7.0}]`、`diff?:{f,…}` | 3D 排行 / 移轴 |
| `notes` | `items:[{f, value:"166亿", label}]` | 数字雕塑 |
| `checklist` | `items:[{f, text, state:'go'\|'stop'\|'warn'\|'info'}]`、`slam?` | |
| `verdict` | `items:[{f, text}]`、`stamp?:{f, text}`、`alt:0\|1` | |
| `contrast` | `left:{f,label,value}`、`right:{f,label,value}` | |
| `flow` | `items:[{f, text}]`（3~5 节点，末节点 = 结论） | 3D 走廊 / 航线 |
| `mood` | `img:{src,size,dark,bleed}` | |
| `chapter` | `stamp?:{f,text}` | |

文字类原语还可能带 `exhibit:{src,size,dark,f,file}`（挂件图，宿主照常画在旁边，`box` 已让位）、`solo:[…]`（solo 节奏子画面，插件默认不接管 solo 站）。

---

## 7. Hello 3D 骨架范例（完整可编译，已实测）

仓库副本：`docs/plugin_example/hello_cube/`。要试的话，把 `meta.json`、`index.tsx` 拷到 `studio/src/v2/plugins/hello_cube/`，把 `hello_cube.py` 拷到 `pipeline/v2_plugins/`，再跑 §0 的两条命令。实测记录：1208 期 16:9 钉 `seg_08`，单帧静帧在 D3D11 上正常出图；强制 `--gl=swangle` 时按预期抛 `[V2-GPU-FUSE]`。

### 7.1 `studio/src/v2/plugins/hello_cube/meta.json`

```json
{
  "id": "hello_cube",
  "name_zh": "Hello 3D 证物卡",
  "tier": "narrative",
  "version": "0.1.0",
  "status": "draft",
  "renderer": "webgl",
  "slots": ["evidence"],
  "fallback_prim": "evidence",
  "desc": "范例插件：证物图从纵深摆正落定，一圈主题色小方块绕卡片公转；落定后整卡微呼吸漂移。",
  "scenes": ["规范范例，不进正式菜单"],
  "assets": { "min_images": 1, "max_images": 1, "needs": "1 张证物图" },
  "duration": { "min_sec": 3, "max_sec": 12 },
  "freq": { "maxPer": 2, "cooldownSec": 20 },
  "aspects": { "16:9": "卡片占内容盒 80%", "9:16": "卡片在内容盒内（右缘 ≤ 932）", "3:4": "卡片占内容盒 80%" },
  "worlds": "all",
  "cost": { "ms_per_frame": 4, "gl_contexts": 1 },
  "sfx": ["whoosh_deep"],
  "rhythm_ok": ["reveal"],
  "stage": "content",
  "opts": { "spin": { "type": "bool", "default": true, "label": "方块公转" } },
  "author": "P6-0 contract example"
}
```

### 7.2 `studio/src/v2/plugins/hello_cube/index.tsx`

```tsx
// hello_cube —— P6-0 插件红宝书范例（docs/PLUGIN_CONTRACT.md §7）。演示：GLStage + three、主题色、确定性 f(frame)、
// 站点标题复用、微呼吸漂移、gate 模式关装饰、9:16 交互区自动避让（宿主已把 ctx.box 裁好）。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { Drift, driftAllowed } from '../_core/drift';
import { hash01 } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, containIn, headH } from '../../Prims';
import { clamp01 } from '../../world';

/** 与 pipeline/v2_plugins/hello_cube.py build() 的返回一一对应 */
type D = { img: { src: string; size: [number, number] }; landAt: number; spinAt: number };

const FOV = 35;

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, box, gate, plugin } = ctx;
  const top = headH(A) + 24; // 站点标题下方开始画
  const W = box.w;
  const H = box.h - top;
  const fit = containIn({ x: 0, y: 0, w: W * 0.8, h: H * 0.8 }, d.img.size);
  const spin = plugin.opts?.spin ?? true;

  const setup = async (api: GLApi) => {
    const { THREE, renderer } = api;
    renderer!.setClearAlpha(0); // 透明底：背景交给世界（L0 素材墙 / 网格）
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(FOV, W / H, 1, 20000);
    cam.position.set(0, 0, fitDist(FOV, H)); // z = 0 平面 1 单位 = 1 像素
    const tex = await api.loadTexture(d.img.src);
    const card = new THREE.Mesh(new THREE.PlaneGeometry(fit.w, fit.h), new THREE.MeshBasicMaterial({ map: tex }));
    scene.add(card);
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(th.accent) }); // 颜色只从 th 取
    const geo = new THREE.BoxGeometry(26, 26, 26);
    const cubes = Array.from({ length: 12 }, () => {
      const m = new THREE.Mesh(geo, mat);
      scene.add(m);
      return m;
    });
    return {
      render: (fr: number) => {
        // 纯 f(frame)：同一帧无论第几次、哪个标签页渲染，结果逐像素一致
        const u = Easing.out(Easing.cubic)(clamp01((fr - d.landAt) / 30));
        card.rotation.y = -0.6 * (1 - u);
        card.position.z = -420 * (1 - u);
        cubes.forEach((m, i) => {
          const a = (spin ? (fr - d.spinAt) * 0.02 : 0) + (i / 12) * Math.PI * 2 + hash01(s.id, 'cube', i) * 0.3;
          m.position.set(Math.cos(a) * fit.w * 0.6, Math.sin(a) * fit.h * 0.62, 60 * Math.sin(2 * a));
          m.rotation.set(a, 0.7 * a, 0);
          m.scale.setScalar(u);
          m.visible = !gate; // gate 模式（像素门禁绿底）只画 L1 主体
        });
        renderer!.render(scene, cam);
      },
      dispose: () => {
        tex.dispose();
        card.geometry.dispose();
        card.material.dispose();
        geo.dispose();
        mat.dispose();
      },
    };
  };

  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <Drift f={f} o={{ seed: `${s.id}:card`, R: Math.hypot(fit.w, fit.h) / 2, start: d.landAt + 30, on: driftAllowed(A, { x: 0, y: top, w: W, h: H }) }} style={{ position: 'absolute', left: 0, top, width: W, height: H }}>
        <GLStage id={`${s.id}:hello_cube`} f={f} w={W} h={H} three setup={setup} />
      </Drift>
    </>
  );
};

export default definePlugin<D>({ id: 'hello_cube', View });
```

### 7.3 `pipeline/v2_plugins/hello_cube.py`

```python
"""hello_cube —— P6-0 插件红宝书范例（docs/PLUGIN_CONTRACT.md §7）：编译器侧"""
from v2_plugins import BasePlugin, SegCtx


class Plugin(BasePlugin):
    ID = "hello_cube"

    def eligible(self, c: SegCtx):
        if not c.imgs:
            return None          # 没图：本站不适用
        return 0.9 if c.tier in ("S", "A") else 0.6

    def build(self, c: SegCtx):
        img = c.imgs[0]
        last = c.lines[-1]["text"] if c.lines else None
        return {
            "img": {"src": img["src"], "size": img["size"]},
            "landAt": c.t1,                                 # 镜头抵达即落定
            "spinAt": c.cue(last, c.t1 + 30) if last else c.t1 + 30,  # 最后一句口播开始公转（帧号一律用 cue 对齐口播）
        }

    def l1_rects(self, d, c: SegCtx):
        x, y, w, h = c.box
        return [[x, y, w, h, c.t1]]                         # 整个可绘制区都是 L1 主体（G-FILL / 取景 / 交互区复核）

    def events(self, d, c: SegCtx):
        return [{"f": d["landAt"], "slot": "whoosh_deep", "w": 0.6}]
```

### 7.4 在某期里点这道菜（`work/<期号>/narrative.json`）

```json
"v2": { "aspect": "16:9", "world": "ember",
        "menu_mode": "prefer",
        "menu_picks": [ { "plugin": "hello_cube", "seg": "seg_08", "opts": { "spin": true } } ] }
```

---

## 8. 调度与频控（编译器怎么决定你上不上片）

1. **钉段**（`menu_picks[].seg`）优先：编译器把该段原语强制设为你的 `slots` 中第一个数据够用的那个。
   以下情况会**降为备选**，并在 `v2_report.md → 点菜调度` 里写明原因：违反层级频控、违反 legacy 高潮规则（burst / flow 单期 ≤2、间隔 ≥25s）、缺数据、节奏不符、时长 / 素材不够。
2. **自动调度**：在 `prim ∈ slots` 的站点上算 `eligible()` 分（点菜未钉段 +1.5），低于 `min_score` 的不考虑。按 C → B → A、分高者优先贪心分配，需同时满足：
   - 层级频控：**B** 单期 ≤4、间隔 ≥25s；**C** 单期 ≤2、间隔 ≥60s。内置 flow 算 B、burst 算 C，一起计数；
   - `meta.freq`；相邻站不重样；单插件时长 ≤35%；
   - 同帧 GLStage 上下文 ≤2（按挂载窗口计）。
3. 钉段到外部插件时，编译器把该站节奏固定为插件 `rhythm_ok` 里第一个不造成「同节奏连跑 > 2」的值（solo 只作节奏分类，不生成 solo 子画面）；都不行就降级并写明原因。
4. `menu_mode = only`：只上点了的 B / C 类（未点的 flow / burst 也不上），A 类内置主菜常驻；`auto`：忽略 menu_picks。
5. 插件站默认**不做相机特写**（`focus()` 返回 None），相机只在 W / M 景别间推拉，由你在画内表演。需要特写时自己返回 focus 矩形。

---

## 9. 必守红线（每条都有门禁拦截）

| # | 红线 | 怎么做 | 拦截 |
|---|---|---|---|
| 1 | **确定性**：一切运动都是 `f(frame)` 的纯函数 | 禁止 `Math.random` / `Date` / `performance.now` / `requestAnimationFrame` / `setTimeout` / 跨帧累加状态（`x += v`）/ 物理引擎步进；"随机感"一律 `hash01(s.id, …)`；粒子用闭式轨迹 `p(t) = p0 + v·t + ½a·t²` | check_plugins 静态扫描 |
| 2 | **主题解耦**：颜色只从 `ctx.th` 取 | 禁止写死 `#E3262F` / `rgb(…)` / `0xE3262F` / GLSL `vec3(0.89,0.15,0.18)`；着色器颜色用 uniform 传入；中性色（黑白灰）允许。GLSL 里的**非颜色**常量向量（法线 / 光照方向 / 视线 / UV 偏移 / 亮度权重）在**同一行**加 `// g-skin-ok 说明` 或 `/* g-skin-ok */` 豁免：只豁免 `vec3/vec4`，`#hex` / `rgb()` / `0x` 永不豁免；豁免行里出现 `col / color / tint / ink / glow / marker / accent / paper / bg / rgb / c =` 等颜色语义仍判 FAIL | G-SKIN |
| 3 | **三画幅原生适配** | 所有尺寸由 `ctx.box`、`ctx.A.type`、`ctx.A.minFont` 推出，禁止写死 1920 / 1080 / 1440；字号不得小于 `A.minFont` | check WARN + 目检 |
| 4 | **9:16 交互区**：屏幕 `x ≥ 940, y ∈ [560, 1760]` 不许有任何内容 | 宿主已把 `box` 右缘限制在屏幕 ≤932；3D 物体（含近景粒子）不许画到 box 外依赖裁切制造半截字；`l1_rects` 会被逐 2 帧投影复核 | 编译期 ERROR |
| 5 | **素材完整**：证物图全程完整绘制，推近 / 鱼眼之前先完整展示全貌 ≥20 帧；`keep` 保护区不遮 | 用 `containIn` 零裁切 | 目检 + G-ASSET |
| 6 | **叙事优先**：插件本身就在表达语义，不覆盖、不割裂叙事 | 每个揭晓动作对齐 `cue()` 帧；标题用 `StationHead`；数字用 `rollText` 精确回到原文 | 报告 cue 偏差 |
| 7 | **WebGL 只走 GLStage** | 禁止自己 `getContext('webgl')`、禁止 `@react-three/*` / `@remotion/three`；每站最多 1 个 GLStage | 静态扫描 + `[V2-GPU-BUDGET]` |
| 8 | **降级可用**：`slots[0]` 就是降级原语 | 插件不改 `s.d`，不依赖"插件一定在" | sync 校验 |
| 9 | **性能**：单帧增量 ≤ `meta.cost.ms_per_frame`（建议 ≤15ms，上限 40） | 纹理最长边 ≤2048；几何 / 材质在 `setup` 里建一次，`render` 只改变换；后处理在半分辨率做；粒子 ≤2000 且实例化 | 实测 |
| 10 | **gate 模式**：`ctx.gate === true` 时只画 L1 主体 | 关掉光晕 / 粒子 / 倒影 / 暗角 | 像素门禁 |
| 11 | **不碰红线文件** | 不改 `Prims.tsx` / `theme.ts` / `Episode.tsx` / `_core/*` / 旧 56 动效 / `video-shotcraft-main/` / `voiceover.wav` / 正式 `v2_plan.json` | 代码审查 |

---

## 10. 交付格式（AI 输出时照抄这个结构）

1. 一句话说明这个插件对应参考视频的哪一段、表达什么语义；
2. `meta.json` 完整代码块；
3. `index.tsx` 完整代码块（如需拆文件，每个文件一个代码块并写明路径）；
4. `<id>.py` 完整代码块；
5. 自检清单（逐条回答 是 / 否）：
   - [ ] id 五处一致，`export default definePlugin<…>({ id: '<id>', View })`
   - [ ] 无 `Math.random` / `Date` / 定时器 / 累加状态，所有"随机"来自 `hash01`
   - [ ] 无任何写死的非中性色，含 GLSL 与 `0x` 十六进制
   - [ ] 尺寸全部来自 `ctx.box` / `ctx.A`，三画幅各说明了构图
   - [ ] 所有动作帧号都来自 `build()` 里的 `c.cue()` 或站点 `t1 / f1`
   - [ ] WebGL 用 `GLStage`，`render(f)` 是纯函数，`dispose` 释放了全部纹理、几何、材质
   - [ ] `gate` 模式下关掉了装饰层；文字 ≥ `A.minFont`
   - [ ] `meta.cost.ms_per_frame` 是估算值并说明依据

---

## 11. 排错速查

| 现象 / 报错 | 原因 | 处理 |
|---|---|---|
| `[sync_plugins] ERROR: <id>: …` | meta / index.tsx / py 不合规 | 按提示改，失败的插件不进导入表 |
| `check_plugins` 显示「未同步」 | 拷进来后没跑 sync | `node tools/sync_plugins.mjs` |
| `[V2-GPU-FUSE] … SwiftShader` | 浏览器退回软件渲染 | 自动重试 2 次；还不行就检查显卡驱动、关掉占 GPU 的程序，确认 `--gl=angle` |
| `[V2-GPU-LOST]` | 显存压力 / 驱动重置 | 自动重试；同时降低纹理尺寸 / 后处理分辨率 |
| `[V2-GPU-BUDGET]` | 同帧 >2 个 GLStage | 每站只用 1 个；编译器门禁本应拦截，出现说明插件内部多建了 |
| 报告「点菜调度」写「降为备选」 | 频控 / 数据 / 节奏 / 时长不满足 | 看原因换钉段，或调整 `meta.duration` / `assets` |
| 画面里还是旧原语 | 插件未注册 / `eligible` 返回 None / 被频控拒配 | 看报告「插件拒配」 |

---

## 12. 官方参考实现（P6-A 首批 6 道，照着写最快）

| id | 层级 | slots | 渲染 | 看点 |
|---|---|---|---|---|
| `fisheye_mark` | A | evidence | WebGL2 原生 | 与内置 evidence 同版式（横屏单图标题占左 25% 侧栏）；p=0 时恒等映射守红线 4；荧光笔在源图坐标里随畸变弯曲；DOM 右键菜单自适应左右 |
| `colorize_reveal` | A | mood, evidence | WebGL2 两 pass + FBO | colorize.py 4-pass 压成 2-pass；深 / 浅世界不同的发光混合；LUMA 常量用 `g-skin-ok` |
| `prompt_typer` | A | verdict, notes | DOM + CSS 3D | 版式（字号 / 折行 / 卡高）全在 Python 算好放进 d，前端零重复；回复卡在离站过场前留足停留 |
| `ruler_progress` | A | bars, notes | DOM + SVG | 量程 / 刻度在 Python 算；区间值「1%~4%」画成区间条；`rollText` 精确回到原文 |
| `route_3d` | B | flow | three（ShaderMaterial / TubeGeometry） | 程序化地球（不请求贴图）；GL 与 DOM 标牌共用同一个 project() 纯函数；城市名表落真实经纬度 |
| `dolly_illusion` | B | flow, burst | three + Canvas2D 卡面 | perspective-illusion 的 level 相机 + 镜头位移 + 保宽 Dolly Zoom；长焦透视补偿让平面态精确拼成网格；uniform 数组必须按声明长度补齐 |

通用经验（都踩过）：

```python
def head_rect(c):  # 画了 StationHead 的插件都要把它加进 l1_rects
    bx, by, bw, _ = c.box
    T = c.A["type"]
    w = min(bw, max(300.0, vlen(c.title) * T["h2"] * 1.02, vlen(c.kicker) * T["label"] * 1.2))
    return [bx, by, w, head_h(c.A), c.t1]
```

- 站点的 `f1 − 14` 起就是离站过场：所有"最终态"（回复卡、读数落定、聚拢）要在 `f1 − 30` 前完成；
- three 的 `uniform vec4 arr[6]` 必须传满 6 个（不足补占位），否则渲染时报 `Cannot read properties of undefined (reading 'toArray')`；
- 类型注解里写 `THREE.Mesh` 需要 `import type * as THREE from 'three'`（只从 `api` 解构出的 `THREE` 是值，不是命名空间，tsc 会报 TS2503）；
- 一键回退：`python pipeline/v2_compile.py --episode … --no-plugins` 关闭全部外部插件（与 P5.1 输出逐字节一致）。



## 13. P6-A 素材容纳层（接管 evidence 的插件必读）

- 素材容纳层打开时（新计划带 `plan.assetLayer`），`c.d["imgs"]` 可能有 **4~6 格**，每格可带 `cap`（最大放大倍率，低清安全）/ `ent`（主体）/ `badge`（同主体 Logo 角标 `{src, size, w, h, f}`）；`c.d["spot"] = [{i: [格序号], f, to}]` 是口播点名聚光窗口。
- 几何一律用 `pipeline/v2_assets.py`（`justify_rects` 紧排 / `cap_rect` / `badge_box` / `spot_group` 成组聚光）与 `studio/src/v2/media.tsx`（`justifyRects` / `capRect` / `spotAt` / `spotStyle(k, th, fallback, cell)` / `Badge`），不要自己另写一套；`c.d["spot"][*]` 带 `z`（倍率）/ `o`（锚点，站点内容坐标），插件版式与内置不同时按自己的格子用 `spot_group` 重算（参考 fisheye_mark.py）；颜色只取 `th`（G-SKIN）。
- `exposure()` 要把角标与聚光窗口一起报（参考 `fisheye_mark.py`）：`[badge.src, badge.f, f1]`、`[src, spot.f, spot.to, "focus"]`。受保护素材（主体唯一的图 / 主体唯一的 Logo·集装箱·产品图）没报有效露出 → G-ASSET-KEEP FAIL。
- 9:16：聚光放大以格子在陈列区里的位置为锚点向内生长（`spotOrigin`），不越出陈列区，交互区安全。
