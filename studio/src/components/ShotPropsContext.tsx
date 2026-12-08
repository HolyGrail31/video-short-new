import React, { createContext, useContext } from 'react';
import { staticFile } from 'remotion';
import { LOOKS, Look, LookName } from '../_fixtures/Look';

export interface ShotcraftClipProps {
  shotKey?: string;
  durationInFrames?: number;
  nativeFrames?: number;
  theme?: string;
  renderMode?: 'raw_demo' | 'parameterized' | 'hybrid_overlay';
  anchorTitle?: string;
  subtitle?: string;
  kicker?: string;
  bullets?: string[];
  metricValue?: string;
  metricLabel?: string;
  mediaUrls?: string[];
  videoUrl?: string;
  clipIndex?: number;
  // ── V5 语义分级（pipeline/semantic_pass.py 写入；缺省时行为与 V4 完全一致）──
  /** S 必须看清 / A 重要论点 / B 叙述过渡 / C 氛围 */
  tier?: 'S' | 'A' | 'B' | 'C';
  /** S 级主图在 mediaUrls 中的序号（默认 0） */
  heroIndex?: number;
  /** S 级阅读舱标题（2~6 字） */
  heroTitle?: string;
  /** S 级阅读舱标签胶囊（≤8 字） */
  heroLabel?: string;
  /** S 级阅读舱接管帧（= 动效登场时长） */
  bayStartFrame?: number;
  /** 跟读要点：相对本段起点的帧号 + 文本 */
  beats?: { f: number; text: string; kind?: 'metric' | 'keyword' }[];
  // ── V5.1 ──
  /** S 级阅读舱主图（独立于 mediaUrls：装饰/图标槽不再承载高密度信息图） */
  heroUrl?: string;
  /** 题材 profile：stock / quant / customs */
  profile?: string;
  /** 频道品牌（profiles/brand_profiles.json → semantic_pass 注入） */
  brand?: import('../_fixtures/Brand').BrandRuntime;
  // ── V5.2 ──
  /** S 级逐个点名卡：按口播点名时刻登场（semantic_pass 计算） */
  rollcall?: { f: number; name: string; label?: string; images: string[] }[];
  /** V6 WorldStage（试点，缺省关闭）：除第一张卡外的实体提前以中层「预摆」形态常驻画面 */
  worldStage?: import('./RollCallBay').WorldStageCfg;
  // ── V8.1 关键语义呈现方式轮换（默认 'rollcall'，与 V5.2 行为完全一致；见 semantic_pass.py 第 7.6 步）──
  /** rollcall 数据的渲染方式：'rollcall' 逐个点名落座 / 'spotlight' 原位放大画廊 / 'walkthrough' 路径穿行。
   * 三者消费同一份 rollcall 数据，只是呈现手法不同；由 semantic_pass.py 按不重复轮转规则写入。
   * V8.2 新增 'network' 关系网/资金流向：只在 flows 字段存在时才会被选中，见下方 flows。 */
  bayVariant?: 'rollcall' | 'spotlight' | 'walkthrough' | 'network';
  // ── V8.4 单主图阅读舱版式轮换（默认 'glass-card'，与改动前行为完全一致；见 semantic_pass.py 第 7.x 步）──
  /** ReadingBay（S 级单主图）的渲染版式：'glass-card' 居中玻璃大卡（原版）/ 'split-panel' 左图右文分栏。
   * 两者消费同一份 heroUrl/heroTitle/heroLabel/beats，只是呈现手法不同；由 semantic_pass.py 按不重复
   * 轮换规则写入，与 bayVariant 轮换同一套思路。 */
  readingBayVariant?: 'glass-card' | 'split-panel';
  // ── V10 图内句级标注（仅 S 级单主图 ReadingBay；未下发时渲染与改动前逐帧一致，见 HeroMarks.tsx）──
  /** 图内标注：f 相对本段起点帧号，box 为主图原图归一化 [nx,ny,nw,nh]，style 聚光罩/描边框/手绘划线/放大镜 */
  heroMarks?: import('./HeroMarks').HeroMark[];
  /** 主图原始像素 [w, h]（semantic_pass 用 PIL 预读；前端纯函数 containRect，不做 onLoad 测量） */
  heroSize?: [number, number];
  /** 保护区（东财代码角 / 船司 Logo 等），放大卡永不遮挡 */
  heroKeep?: import('./HeroMarks').NBox[];
  /** 放大卡参数（semantic_tiers.json → hero_marks.magnify） */
  heroMagnify?: Partial<import('./HeroMarks').MagnifyCfg>;
  /** 阅读舱背景虚化 / 压暗（semantic_tiers.json → reading_bay_backdrop，仅当与默认值不同才下发） */
  bayBackdrop?: Partial<import('./HeroMarks').BayBackdropCfg>;
  /** V8.2：讲人物关系/讲资金流向——节点=已绑定实体图，边=叙事稿明确声明的关系（narrative.json flows 字段，
   * 见 prompts/narrative_spec.md）。只有这个字段非空时 bayVariant 才可能是 'network'。 */
  flows?: import('./NetworkFlowBay').NetworkFlowData;
  // ── V8.3：A 级实体轻量展示（默认空，与 beats 同一个 SemanticOverlay 下标条混排）──
  /** A 级点名 ≥2 实体却没有专属呈现的修复：下标条文字旁多挂一枚小圆头像。
   * 与 rollcall 同一份数据形状（RollCallCard[]），但消费方是克制的 SemanticOverlay，不是隆重的大卡片舞台。 */
  entityChips?: { f: number; name: string; label?: string; images: string[] }[];
  // ── V7 全片接力（默认关闭，见 docs/V7_全片接力_设计方案.md） ──
  /** 本段结尾预告下一段的主视觉（图或短标题） */
  nextGhost?: import('./ReadingBay').NextGhostContent;
  /** 本段是否正是上一段预告的对象：true 时入场锚定到幽灵预告的屏幕角落 */
  cameFromGhost?: boolean;
  ghostCfg?: import('./ShotHoldShell').GhostCfg;
  // ── V5.3 ──
  /** 活静帧 + 首尾顺势衔接（缺省值见 ShotHoldShell.MOTION_DEFAULTS；bridge.in / out 由 semantic_pass 按段落位置写入） */
  motion?: import('./ShotHoldShell').MotionInput;
  // ── V5.5 ──
  /** S 级公式推演板：每行在口播说到时开始手写（semantic_pass 计算 f） */
  formula?: { title?: string; label?: string; fontUrl?: string; lines: { f: number; text: string; result?: boolean }[] };
  // ── V9 PresenterLayer（真人出镜三态融合，semantic_pass 仅在 work/<期号>/myvideo.mp4 存在时写入；
  //    不存在时字段不存在，PresenterLayer 渲染为 null，全链路与旧版 100% 一致）──
  presenter?: {
    mode: 'hero' | 'split' | 'bubble';
    /** 上一段的 mode（仅当与本段不同时才写入，用于跨段 14 帧 lerpRect 平滑形变） */
    prevMode?: 'hero' | 'split' | 'bubble';
    /** build_capcut_draft.py 的 prepare_presenter_slices() 预切片 + stage_episode_media_to_studio() 暂存后的相对路径 */
    videoUrl?: string;
    /** myvideo.mp4 实测宽高比（ffprobe 测得，缺省按 16:9 兜底），用于 hero 态去水印裁切系数计算 */
    aspectRatio?: number;
  };
}

export const THEME_TO_LOOK: Record<string, LookName> = {
  warm_paper: 'paper',
  paper: 'paper',
  editorial_gray: 'porcelain',
  porcelain: 'porcelain',
  modern_light: 'porcelain',
  sand: 'sand',
  tech_dark: 'midnight',
  midnight: 'midnight',
  graphite: 'graphite',
  lime: 'lime',
  ember: 'ember',
  aurora: 'aurora',
};

export function resolveLook(theme?: string, fallbackLook: Look = LOOKS.paper): Look {
  if (!theme) return fallbackLook;
  const key = THEME_TO_LOOK[theme.toLowerCase()];
  return key ? LOOKS[key] : fallbackLook;
}

const ShotPropsContext = createContext<ShotcraftClipProps>({});

export const ShotPropsProvider: React.FC<{ value: ShotcraftClipProps; children: React.ReactNode }> = ({
  value,
  children,
}) => <ShotPropsContext.Provider value={value}>{children}</ShotPropsContext.Provider>;

export function useShotAdapter(defaultLook: Look) {
  const ctx = useContext(ShotPropsContext);
  const look = ctx.theme ? resolveLook(ctx.theme, defaultLook) : defaultLook;
  const imgs = (ctx.mediaUrls || []).filter(Boolean);
  const hasMedia = imgs.length > 0;
  const bullets = (ctx.bullets || []).filter(Boolean);

  const pickImage = (index: number, fallbackStaticPath: string): string => {
    if (hasMedia) {
      const target = imgs[Math.abs(index) % imgs.length];
      if (target.startsWith('http://') || target.startsWith('https://') || target.startsWith('data:')) {
        return target;
      }
      return staticFile(target.replace(/^\/+/, ''));
    }
    return staticFile(fallbackStaticPath);
  };

  const pickBullet = (index: number, fallbackText: string): string => {
    if (bullets.length > 0) {
      return bullets[Math.abs(index) % bullets.length];
    }
    return fallbackText;
  };

  return {
    look,
    hasCustomProps: Boolean(ctx.anchorTitle || ctx.subtitle || hasMedia || bullets.length || ctx.metricValue),
    hasMedia,
    mediaCount: imgs.length,
    anchorTitle: ctx.anchorTitle || '',
    subtitle: ctx.subtitle || '',
    kicker: ctx.kicker || '',
    bullets,
    metricValue: ctx.metricValue || '',
    metricLabel: ctx.metricLabel || '',
    videoUrl: ctx.videoUrl || '',
    clipIndex: ctx.clipIndex ?? 0,
    pickImage,
    pickBullet,
  };
}
