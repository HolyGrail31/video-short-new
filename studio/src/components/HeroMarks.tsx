// V10 图内句级标注层 HeroMarks  (studio/src/components/HeroMarks.tsx)
// ─────────────────────────────────────────────────────────────────────────────
// 只服务 S 级单主图 ReadingBay：底层主图全程 100% objectFit:'contain' 不裁切（红线 4），
// 口播说到某一句重点时，在【图内】对应区域点亮标注；不改动任何动效本体，不碰配音与字幕（红线 2/5）。
//
// 数据（全部由 pipeline/semantic_pass.py 写入 props，前端不做任何 onLoad 动态测量）：
//   heroSize  [w, h]            —— PIL 预读的主图原始像素尺寸
//   heroMarks [{f, box, style, kind}]
//       f     相对本段起点的帧号（按字幕逐字时间轴计算，已提前 lead 帧）
//       box   [nx, ny, nw, nh]  —— 主图原图坐标系下的归一化矩形（0~1）
//       style 'spot' 聚光罩 / 'box' 描边框 / 'underline' 手绘划线 / 'magnify' 局部放大镜突进
//       kind  'point' 指认（下一句出现时本条退场）/ 'stack' 累加（下一句出现后本条降为 50% 保留）
//   heroKeep  [[nx, ny, nw, nh]] —— 保护区（东财代码角 / 船司 Logo），放大卡永不遮挡
//
// 几何：containRect 纯函数求主图在卡片内的实际显示矩形（contain 留白），所有标注坐标都换算到该矩形内，
// 绝不按容器框算。放大卡尺寸受源图像素约束（最大上采样 maxUpscale 倍，防发虚），落位在 4 个候选位中
// 选与【源区域 + 保护区 + 额外避让区】重叠面积最小者；validate_plan.mjs 内有同一套算法的门禁复算，
// 两边改动必须同步。
// 确定性渲染：无 Math.random / Date，全部是 frame 的纯函数。
import React from 'react';
import { Img, useCurrentFrame } from 'remotion';
import { EASE, mix, ramp, softShadow } from '../_fixtures/Polish';
import { alpha, Look } from '../_fixtures/Look';

export type HeroMarkStyle = 'spot' | 'box' | 'underline' | 'magnify';
export type NBox = [number, number, number, number];

export interface HeroMark {
  f: number;
  box: NBox;
  style: HeroMarkStyle;
  kind?: 'point' | 'stack';
  /** 叙事稿 cue 原文（仅供报告 / 门禁复算，渲染不使用） */
  cue?: string;
  /** cue 在字幕逐字时间轴上的原始帧（未减 lead；null = 字幕里没找到） */
  cueF?: number | null;
}

export interface MagnifyCfg {
  /** 放大卡宽度上限（px） */
  width: number;
  /** 放大卡高度上限（px） */
  maxH: number;
  /** 相对源图像素的最大上采样倍数（超过即发虚） */
  maxUpscale: number;
}
export const MAGNIFY_DEFAULT: MagnifyCfg = { width: 520, maxH: 340, maxUpscale: 2.2 };

export interface BayBackdropCfg {
  blur: number;
  dimDark: number;
  dimLight: number;
  saturate: number;
  scale: number;
  vignette: number;
}
/** 与 V5~V9 ReadingBay 写死的数值逐位一致；semantic_tiers.json → reading_bay_backdrop 只在改值时才下发 props */
export const BAY_BACKDROP_DEFAULT: BayBackdropCfg = { blur: 16, dimDark: 0.5, dimLight: 0.74, saturate: 0.8, scale: 1.06, vignette: 0.62 };

export type Rect = { x: number; y: number; w: number; h: number };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 主图在 bw×bh 容器内按 objectFit:'contain' 的实际显示矩形（纯函数） */
export const containRect = (bw: number, bh: number, iw?: number, ih?: number): Rect => {
  if (!finite(iw) || !finite(ih) || iw <= 0 || ih <= 0) return { x: 0, y: 0, w: bw, h: bh };
  const s = Math.min(bw / iw, bh / ih);
  const w = iw * s;
  const h = ih * s;
  return { x: (bw - w) / 2, y: (bh - h) / 2, w, h };
};

/** 归一化原图坐标 → 卡片局部坐标 */
export const markRect = (cr: Rect, b: NBox): Rect => ({ x: cr.x + b[0] * cr.w, y: cr.y + b[1] * cr.h, w: b[2] * cr.w, h: b[3] * cr.h });

/** 放大卡尺寸：宽 ≤ cfg.width、高 ≤ cfg.maxH、相对源图像素上采样 ≤ cfg.maxUpscale，保持源区域宽高比 */
export const magnifySize = (b: NBox, iw: number, ih: number, cfg: MagnifyCfg): { w: number; h: number } => {
  const sw = Math.max(1, b[2] * iw);
  const sh = Math.max(1, b[3] * ih);
  let w = Math.min(cfg.width, sw * cfg.maxUpscale);
  let h = (w * sh) / sw;
  if (h > cfg.maxH) {
    h = cfg.maxH;
    w = (h * sw) / sh;
  }
  return { w, h };
};

const overlap = (a: Rect, b: Rect): number => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};
const inflate = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
const clampInto = (r: Rect, safe: Rect): Rect => ({
  ...r,
  x: Math.max(safe.x, Math.min(safe.x + safe.w - r.w, r.x)),
  y: Math.max(safe.y, Math.min(safe.y + safe.h - r.h, r.y)),
});

export const MAG_GAP = 28;
/** 放大卡落位：右 / 左 / 下 / 上 四个候选位钳进安全区，取与（源区域 + 保护区 + 避让区）重叠面积最小者，平局按候选顺序 */
export const placeMagnifier = (region: Rect, size: { w: number; h: number }, safe: Rect, avoid: Rect[]): Rect => {
  const cx = region.x + region.w / 2;
  const cy = region.y + region.h / 2;
  const cands: Rect[] = [
    { x: region.x + region.w + MAG_GAP, y: cy - size.h / 2, w: size.w, h: size.h },
    { x: region.x - MAG_GAP - size.w, y: cy - size.h / 2, w: size.w, h: size.h },
    { x: cx - size.w / 2, y: region.y + region.h + MAG_GAP, w: size.w, h: size.h },
    { x: cx - size.w / 2, y: region.y - MAG_GAP - size.h, w: size.w, h: size.h },
  ].map((r) => clampInto(r, safe));
  const blockers = [inflate(region, 12), ...avoid];
  let best = cands[0];
  let bestScore = Infinity;
  for (const r of cands) {
    const sc = blockers.reduce((a, b) => a + overlap(r, b), 0);
    if (sc < bestScore - 0.5) {
      best = r;
      bestScore = sc;
    }
  }
  return best;
};

const lerpRect = (a: Rect, b: Rect, t: number): Rect => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), w: mix(a.w, b.w, t), h: mix(a.h, b.h, t) });

// 通用描边：黑色半透明晕边 + 主题强调色，深浅 8 套主题、深浅底图都能拉开对比（无任何底板文字）
const HALO = 'rgba(0,0,0,0.55)';

export interface HeroMarksLayerProps {
  look: Look;
  src: string;
  marks: HeroMark[];
  imgSize: [number, number];
  /** 卡片（= 主图容器）尺寸与屏幕位置 */
  cardW: number;
  cardH: number;
  /** 屏幕安全区（已换算成卡片局部坐标） */
  safe: Rect;
  /** 额外避让区（卡片局部坐标，如 glass-card 下沿跟读胶囊带） */
  avoid?: Rect[];
  keep?: NBox[];
  magnify?: Partial<MagnifyCfg>;
  /** 阅读舱卡片落定帧；标注不早于 start + 16 */
  start: number;
  /** 卡片圆角（聚光罩需要同步裁切） */
  radius?: number;
}

export const HeroMarksLayer: React.FC<HeroMarksLayerProps> = ({ look, src, marks, imgSize, cardW, cardH, safe, avoid = [], keep = [], magnify, start, radius = 26 }) => {
  const frame = useCurrentFrame();
  const list = marks
    .filter((m) => m && Array.isArray(m.box) && m.box.length === 4 && finite(m.f))
    .slice()
    .sort((a, b) => a.f - b.f);
  if (!list.length || !imgSize || !(imgSize[0] > 0 && imgSize[1] > 0)) return null;
  const [iw, ih] = imgSize;
  const cr = containRect(cardW, cardH, iw, ih);
  const mcfg: MagnifyCfg = { ...MAGNIFY_DEFAULT, ...(magnify || {}) };
  const keepRects = keep.filter((k) => Array.isArray(k) && k.length === 4).map((k) => markRect(cr, k));

  const timing = list.map((m, i) => {
    const a = Math.max(Math.round(start) + 16, Math.round(m.f));
    const next = i + 1 < list.length ? Math.max(a + 1, Math.round(list[i + 1].f)) : Infinity;
    const inP = ramp(frame, a, 10, EASE.out);
    const outP = Number.isFinite(next) ? ramp(frame, next, 8, EASE.out) : 0;
    const draw = ramp(frame, a, 14, EASE.smooth);
    const hot = frame >= a ? Math.max(0, 1 - (frame - a) / 24) : 0;
    const stack = m.kind === 'stack';
    // 指认：下一句出现即退场；累加：下一句出现后降为 50% 常驻
    const vis = frame < a ? 0 : stack ? inP * (1 - 0.5 * outP) : inP * (1 - outP);
    return { m, a, next, inP, outP, draw, hot, stack, vis, r: markRect(cr, m.box) };
  });

  const spots = timing.filter((t) => t.m.style === 'spot');
  const spotStrength = spots.reduce((acc, t) => Math.max(acc, t.stack ? t.inP : t.vis), 0);
  const maskId = `hm-spot-${Math.round(cr.x)}-${Math.round(cr.y)}-${list.length}`;

  return (
    <div style={{ position: 'absolute', left: 0, top: 0, width: cardW, height: cardH, pointerEvents: 'none' }}>
      {/* ① 聚光罩：只压暗主图实际显示矩形，洞口 = 当前（及累加保留的）重点区域 */}
      {spots.length && spotStrength > 0.001 ? (
        <div style={{ position: 'absolute', inset: 0, borderRadius: radius, overflow: 'hidden' }}>
          <svg width={cardW} height={cardH} style={{ position: 'absolute', left: 0, top: 0 }}>
            <defs>
              <mask id={maskId} maskUnits="userSpaceOnUse" x={0} y={0} width={cardW} height={cardH}>
                <rect x={cr.x} y={cr.y} width={cr.w} height={cr.h} fill="#fff" />
                {spots.map((t, i) => {
                  const hole = t.stack ? t.inP : t.vis;
                  const r = inflate(t.r, 10);
                  return <rect key={`h${i}`} x={r.x} y={r.y} width={r.w} height={r.h} rx={12} fill="#000" fillOpacity={hole} />;
                })}
              </mask>
            </defs>
            <rect x={cr.x} y={cr.y} width={cr.w} height={cr.h} fill="#000" opacity={0.58 * spotStrength} mask={`url(#${maskId})`} />
          </svg>
        </div>
      ) : null}

      {/* ② 描边框 / 手绘划线 / 放大镜源区域细框（同一张 SVG，overflow 可见） */}
      <svg width={cardW} height={cardH} style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible' }}>
        {timing.map((t, i) => {
          if (t.vis <= 0.001) return null;
          const glow = `drop-shadow(0 0 ${(4 + 10 * t.hot).toFixed(1)}px ${alpha(look.accent, 0.35 + 0.4 * t.hot)})`;
          if (t.m.style === 'box' || t.m.style === 'spot' || t.m.style === 'magnify') {
            const r = inflate(t.r, t.m.style === 'magnify' ? 4 : 6);
            const thin = t.m.style !== 'box';
            return (
              <g key={`b${i}`} opacity={t.vis} style={{ filter: glow }}>
                <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={10} fill="none" stroke={HALO} strokeWidth={thin ? 5 : 7}
                  pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t.draw} />
                <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={10} fill="none" stroke={look.accent} strokeWidth={thin ? 2.5 : 3.5}
                  pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t.draw} />
              </g>
            );
          }
          // underline：确定性"手绘"微弧（无随机），从左往右描出
          const x0 = t.r.x - 4;
          const x1 = t.r.x + t.r.w + 4;
          const y0 = t.r.y + t.r.h + 7;
          const d = `M ${x0.toFixed(1)} ${y0.toFixed(1)} Q ${((x0 + x1) / 2).toFixed(1)} ${(y0 + 5).toFixed(1)} ${x1.toFixed(1)} ${(y0 - 2).toFixed(1)}`;
          return (
            <g key={`u${i}`} opacity={t.vis} style={{ filter: glow }}>
              <path d={d} fill="none" stroke={HALO} strokeWidth={10} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t.draw} />
              <path d={d} fill="none" stroke={look.accent} strokeWidth={5.5} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t.draw} />
            </g>
          );
        })}
      </svg>

      {/* ③ 局部放大镜突进：从源区域原位"抽出"放大到落位，下一句时缩回源区域；同一时刻最多一张 */}
      {timing.map((t, i) => {
        if (t.m.style !== 'magnify' || frame < t.a) return null;
        const lift = ramp(frame, t.a, 12, EASE.snappy);
        const tt = lift * (1 - t.outP);
        if (tt <= 0.001 && frame >= t.next) return null;
        const size = magnifySize(t.m.box, iw, ih, mcfg);
        const target = placeMagnifier(t.r, size, safe, [...keepRects, ...avoid]);
        const cur = lerpRect(t.r, target, tt);
        const k = cur.w / Math.max(1, t.r.w);
        const op = Math.min(1, lift * 3) * (1 - t.outP);
        const ox = (t.r.x - cr.x) * k;
        const oy = (t.r.y - cr.y) * k;
        // 引线：源区域两角 → 放大卡对应两角（随放大卡同步淡入淡出）
        const leftSide = target.x + target.w / 2 < t.r.x + t.r.w / 2;
        const sx = leftSide ? t.r.x : t.r.x + t.r.w;
        const ex = leftSide ? cur.x + cur.w : cur.x;
        return (
          <React.Fragment key={`m${i}`}>
            <svg width={cardW} height={cardH} style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', opacity: op * 0.85 }}>
              <line x1={sx} y1={t.r.y} x2={ex} y2={cur.y} stroke={HALO} strokeWidth={4} />
              <line x1={sx} y1={t.r.y + t.r.h} x2={ex} y2={cur.y + cur.h} stroke={HALO} strokeWidth={4} />
              <line x1={sx} y1={t.r.y} x2={ex} y2={cur.y} stroke={alpha(look.accent, 0.9)} strokeWidth={2} />
              <line x1={sx} y1={t.r.y + t.r.h} x2={ex} y2={cur.y + cur.h} stroke={alpha(look.accent, 0.9)} strokeWidth={2} />
            </svg>
            <div
              style={{
                position: 'absolute',
                left: cur.x,
                top: cur.y,
                width: cur.w,
                height: cur.h,
                borderRadius: 14,
                overflow: 'hidden',
                opacity: op,
                background: look.surface,
                border: `3px solid ${look.accent}`,
                boxShadow: `${softShadow(40, { color: look.shadow, strength: 1.2 })}, 0 0 0 ${(2 + 6 * t.hot).toFixed(2)}px ${alpha(look.accent, 0.28 * t.hot)}`,
              }}
            >
              {/* 局部放大 = 同一张原图按 k 倍整图放大后平移；容器宽高比 = 主图宽高比，contain 即精确铺满 */}
              <Img
                src={src}
                style={{ position: 'absolute', left: -ox, top: -oy, width: cr.w * k, height: cr.h * k, objectFit: 'contain', maxWidth: 'none' }}
              />
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
};
