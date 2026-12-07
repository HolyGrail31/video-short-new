# V5.5 语义分级报告 · `1207_复盘`

- 题材预设：`stock` · 频道品牌：`逍遥雷达` · logo：未放置，几何徽标兜底
- 分级来源：narrative.json 叙事稿 + 规则兜底
- 镜头段：29 → 29（S 级同主图合并 0 处）
- 分级分布：S 8 · A 11 · B 6 · C 4
- 防重复：冷却 4 段 · 单期上限 2 次 · 独立动效 25 款 · 峰值镜 1 处
- **验收三项**：标题不合格 0 处 · 信息图进图标/装饰槽 0 处 · 外部品牌残留镜头 0 个
- 装饰槽墙纸豁免级别：['C', 'S'] · 点菜池：26 款 · 公式推演段：0 个
- **点菜覆盖（V5.4）**：点菜 26 款 · 上片 25 款 · 未上片 1 款 · 池外借用 0 段 · 使用次数 neon-frame-forerun×2, neon-frame-orbit-drop×2, paparazzi-flash×2, scanline-assemble-flyin×2
- **实体绑定（V5.2）**：目录 5 个实体 · 严格级别 ['A', 'B', 'S'] · 张冠李戴 0 处 · 说到未出现 0 处 · 逐个点名段 0 个 · 切段修补 0 处 · 素材缺口 0 条
- A 级实体轻量展示（V8.3）：本期无 A 级段落同时满足 ≥2 实体绑定条件，未触发
- **关键语义呈现方式轮换（V8.1/V8.2）**：本期无逐个点名段，未触发
  逐段对照表见下方 `bayVariant` 列；也可直接看 `episode_plan.json` 里每段 `props.bayVariant` 字段，这是实际渲染会读取的值，比看视频猜更准

| clip | 时间(s) | 级别 | shot_key | 可读性 | 标题 | 副标题 | 槽位图数 | S 阅读 | 点亮要点 | 实体@出场 | 衔接（本镜入场→段尾出场） | 呈现方式 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `clip_01` | 0.00–7.41 | **C**·叙事稿 | `photo-wall` | multi-decor | 红盘狂出24亿 | 主力暗中狂抛24.29亿 | 5（密 3） | — | — | — | pull→rise | — |
| `clip_02` | 7.41–13.73 | **A**·叙事稿 | `scanline-assemble-flyin` | hero-clear | 两市缩量普跌 | 成交骤缩至1.57万亿 | 1（密 1） | — | 骤缩4489亿 / 3887股下跌 | — | rise→push | — |
| `clip_03` | 13.73–21.53 | **A**·叙事稿 | `Photo-Letters` | hero-clear | 退潮复核格尔 | 49股跌停绿灯晋级 | 4（密 4） | — | 49股跌停 / 封单超5.7亿 | 格尔软件@4.8s | push→push | — |
| `clip_04` | 21.53–29.64 | **A**·叙事稿 | `neon-frame-forerun` | hero-clear | 华胜排雷应验 | 高开不及预期主力狂出 | 1（密 1） | — | 主力狂出24亿 / 光模块重挫 | 华胜天成@0.2s | push→slide-left | — |
| `clip_05` | 29.64–36.38 | **B**·叙事稿 | `line-carry-transition` | side-card | 核心矛盾拆解 | 海外AI算力遭遇双杀 | 2（密 0） | — | — | — | slide-left→push | — |
| `clip_06` | 36.38–42.25 | **A**·叙事稿 | `type-and-filter` | side-card | 资金切大消费 | 缩量抛科技转扩内需 | 2（密 1） | — | 狂抛科技硬件 / 切向扩内需 | — | push→push | — |
| `clip_07` | 42.25–47.41 | **B**·叙事稿 | `spotlight-hero-card` | hero-clear | 硬核证据解剖 | 收盘资金拆解4只票 | 1（密 1） | — | — | — | push→spin | — |
| `clip_08` | 47.41–53.74 | **S**·叙事稿 | `carousel-3d` | multi-decor | 华胜天成 | 涨3.6%成交126.5亿 | 8（密 2） | 3.83s | 逆势涨3.6% / 成交126.5亿 | 华胜天成@1.5s | spin→push | glass-card |
| `clip_09` | 53.74–59.86 | **A**·叙事稿 | `letterform-zoom` | text-only | 天量派发实锤 | 单只流出超流入前四之和 | 1（密 1） | — | 换手超33% / 狂出24.29亿 | — | push→flash | — |
| `clip_10` | 59.86–64.47 | **B**·叙事稿 | `paparazzi-flash` | hero-clear | 亏损异动警示 | 连发4份公告借红盘派发 | 1（密 1） | — | — | — | flash→push | — |
| `clip_11` | 64.47–71.06 | **S**·叙事稿 | `circle-match-iris` | side-card | 中际旭创 | 芯片链净流出超178亿 | 2（密 1） | 4.8s | 芯片出超178亿 / 单日出21.3亿 / 砸穿双创指数 | 中际旭创@2.9s | push→rise | split-panel |
| `clip_12` | 71.06–81.04 | **S**·叙事稿 | `Photo-Folders` | multi-decor | 排雷干货公式 | 高位缩量日逆势红盘警惕 | 3（密 1） | 8.17s | 逆势红盘别追 / 换手超30% / 主力狂出防核 | — | rise→slide-up | glass-card |
| `clip_13` | 81.04–89.28 | **S**·叙事稿 | `Wall-Metrics` | multi-decor | 五粮液 | 净流入7.05亿登顶第一 | 2（密 1） | 5.73s | 逆势涨3.2% / 净流入7.05亿 | 五粮液@3.8s | slide-up→push | split-panel |
| `clip_14` | 89.28–96.03 | **B**·叙事稿 | `neon-frame-forerun` | hero-clear | 政策护城河 | 双11回暖衔接生死开关 | 1（密 1） | — | — | 格尔软件@6.1s | push→rise | — |
| `clip_15` | 96.03–103.62 | **S**·叙事稿 | `Brand-Kit` | multi-decor | 格尔软件 | 后量子刺激走出6天5板 | 3（密 2） | 5.6s | 走出6天5板 / 早盘封单5.72亿 / 竞价换手0.52% | 格尔软件@0.2s | rise→slide-down | glass-card |
| `clip_16` | 103.62–110.80 | **A**·叙事稿 | `neon-frame-orbit-drop` | hero-clear | 三道异动红线 | 逼近异动线且实控人减持 | 1（密 1） | — | 10日涨79.23% / 逼近100%异动 | — | slide-down→rise | — |
| `clip_17` | 110.80–118.96 | **A**·叙事稿 | `title-demote-to-label` | side-card | 海外算力排雷 | 英伟达财报叠加美股夜盘 | 2（密 0） | — | 美股23小时 / 光模块禁接刀 | 英伟达@1.7s | rise→flash | — |
| `clip_18` | 118.96–123.91 | **B**·叙事稿 | `paparazzi-flash` | hero-clear | 后排量化避险 | 量子地产军工防高开砸盘 | 1（密 1） | — | — | — | flash→push | — |
| `clip_19` | 123.91–131.88 | **S**·叙事稿 | `SVG-Fly-in` | multi-decor | 格尔竞价锚点 | 明早9点25紧盯开盘强弱 | 5（密 1） | 5.47s | 一字封单超4亿 / 高开5%到8% | 格尔软件@3.7s | push→push | split-panel |
| `clip_20` | 131.88–138.03 | **A**·叙事稿 | `flying-words` | text-only | 格尔绿灯 | 开盘15分钟稳住并回封 | 1（密 1） | — | 1.2到2.5亿 / 15分钟不破4% | — | push→spin | — |
| `clip_21` | 138.03–143.04 | **B**·叙事稿 | `magician-card-flourish` | side-card | 绿灯轮动观察 | 关注量子低位与大消费 | 1（密 0） | — | — | — | spin→slide-down | — |
| `clip_22` | 143.04–152.06 | **A**·叙事稿 | `neon-frame-orbit-drop` | hero-clear | 格尔红灯预警 | 爆量砸破昨收回避连板 | 1（密 1） | — | 封单低于1.5亿 / 爆量超3.5亿 | — | slide-down→slide-left | — |
| `clip_23` | 152.06–162.93 | **S**·叙事稿 | `Reference-Picker` | side-card | 华胜竞价锚点 | 温和开盘稳守中轴看修复 | 4（密 2） | 8.87s | 温和开1%到3% / 竞价2到3.8亿 / 15分钟守中轴 | 华胜天成@0.8s | slide-left→rise | glass-card |
| `clip_24` | 162.93–169.77 | **A**·叙事稿 | `scanline-assemble-flyin` | hero-clear | 华胜红灯警戒 | 低开或高开爆量跌破昨开 | 1（密 1） | — | 低开超3% / 爆量超5.5亿 | — | rise→push | — |
| `clip_25` | 169.77–176.42 | **A**·叙事稿 | `crash-zoom-punch` | side-card | 黄金避险 | 大消费防御紧盯前30分钟 | 1（密 0） | — | 央行连增25月 / 紧盯前30分钟 | — | push→slide-up | — |
| `clip_26` | 176.42–186.12 | **S**·叙事稿 | `page-waterfall-wall` | multi-decor | 量能风控红线 | 破均线中轴15分钟防守 | 10（密 4） | 7.7s | 破1.4万亿禁追 / 上1.75万亿加码 / 15分钟收不回守 | — | slide-up→slide-left | split-panel |
| `clip_27` | 186.12–192.66 | **C**·叙事稿 | `Gallery-Journey` | multi-decor | 复盘免责声明 | 公开数据推演非投资建议 | 4（密 3） | — | — | — | slide-left→pull | — |
| `clip_28` | 192.66–199.23 | **C**·叙事稿 | `integration-hub-map` | multi-decor | 明日策略投票 | 扩内需大消费低位防御 | 6（密 4） | — | — | — | pull→push | — |
| `clip_29` | 199.23–206.00 | **C**·叙事稿 | `Endless-Zoom` | multi-decor | 评论区亮观点 | 科技缩圈活口明晚继续拆 | 4（密 3） | — | — | — | push→片尾 | — |

## 点菜未上片原因
- `100k`：仅 13 段合规，这些段落已按适配度分给其他点菜（点菜 26 款 / 本期 29 段）

## 处理日志
- clip_02⇆clip_04: spotlight-hero-card⇆scanline-assemble-flyin（相邻防连撞局部交换，撞脸 2→1）
- clip_04⇆clip_07: spotlight-hero-card⇆neon-frame-forerun（相邻防连撞局部交换，撞脸 3→2）
- clip_23⇆clip_19: SVG-Fly-in⇆Reference-Picker（相邻防连撞局部交换，撞脸 2→1）
- clip_02: neon-frame-orbit-drop → scanline-assemble-flyin（点菜覆盖）
- clip_04: scanline-assemble-flyin → neon-frame-forerun（点菜覆盖）
- clip_05: type-and-filter → line-carry-transition（点菜覆盖）
- clip_06: line-carry-transition → type-and-filter（点菜覆盖）
- clip_18: neon-frame-forerun → paparazzi-flash（点菜覆盖）
- clip_19: Reference-Picker → SVG-Fly-in（点菜覆盖）
- clip_22: paparazzi-flash → neon-frame-orbit-drop（点菜覆盖）
- clip_23: SVG-Fly-in → Reference-Picker（点菜覆盖）
