// V2 世界内原语（首批 8 个）：evidence / notes / contrast / bars / verdict / chapter / checklist / mood
// 规则：① 只读 World token（主题解耦）；② 几何全部来自 v2_spec.json + 本文件的盒子公式，
// pipeline/v2_compile.py 用同一套公式做"字放不下 / 交互区 / 红线 4"门禁——改这里必须同步改那里；
// ③ 每个数字、每条高亮都由编译器按字幕逐字时间轴给出帧号，原语只负责"在那一帧做出动作"。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Easing, Img, cancelRender, continueRender, delayRender, staticFile, useCurrentFrame } from 'remotion';
import SPEC from './v2_spec.json';
import { World, toneWorld } from './theme';
import { Lens, LensState } from './Lens';
import { Drift, driftAllowed, driftQuiet } from './plugins/_core/drift';
import { hash01 } from './plugins/_core/hash';
import { Badge, V2Badge, V2Spot, capRect, gridRects, justifyRects, spotAt, spotOrigin, spotStyle } from './media';
import { Rect, clamp01, grow, lerp, pop, ramp, rollText, slam } from './world';

export type AspectKey = '16:9' | '9:16' | '3:4';
export type AspectSpec = (typeof SPEC.aspects)['16:9'];
/** P6-A 素材容纳层：cap = 最大放大倍率（低清安全）· ent = 主体 · badge = 同主体 Logo 角标（编译器给定宽高） */
export type V2Image = { src: string; size: [number, number]; dark: boolean; keep?: number[][]; cap?: number; ent?: string; badge?: V2Badge };
export type V2Mark = { f: number; box: [number, number, number, number]; focus?: [number, number] };
export type StationData = {
  id: string; seg: string; prim: string;
  f0: number; f1: number; t0: number; t1: number;
  page: number; pageTurn: boolean; rect: Rect;
  title?: string; kicker?: string; sub?: string;
  cam?: { keys: { f: number; cx: number; cy: number; z: number; cut?: number; shot?: string; iz?: number; ix?: number; iy?: number }[]; box?: number[]; seq?: string };
  /** P4：节奏语法 / 过场类型 / 章节色温（0 原色 · 1 accent↔accent2）/ 9:16 文字区右缘限位 [世界 x, 屏幕半宽] */
  rhythm?: 'solo' | 'reveal' | 'reverse'; trans?: string; tone?: number; zl?: [number, number];
  /** P6-0：插件接管（v2_compile.plugin_pass 写入；未注册的插件 id 自动回落到 prim 降级原语） */
  plugin?: { id: string; v: string; tier: string; d: any; opts?: Record<string, any>; by?: string };
  d: any;
};
type P = { s: StationData; th: World; A: AspectSpec; f: number };

// ───────────── 与 v2_compile.py 一一对应的盒子公式 ─────────────
export const vlen = (t: string) => Array.from(t || '').reduce((a, ch) => a + (ch.charCodeAt(0) < 0x2e80 ? 0.58 : 1), 0);
export const fitFont = (t: string, base: number, boxW: number) => Math.min(base, boxW / Math.max(1, vlen(t) * 1.02));
const PAD = SPEC.pad;
/** 数字滚定帧数：金融数字怕暂停误读，过渡压到 ~0.23s（v2_spec.rollFrames） */
const ROLL = SPEC.rollFrames;
const X = SPEC.exhibit;
const TEXT_PRIMS = ['chapter', 'notes', 'checklist', 'verdict', 'contrast', 'bars', 'flow'];
/** 挂件版式生效：P5 起带挂件的站也能进 solo，此时挂件图是 solo 的独立满屏子画面，文字区不再让位（与 v2_compile.exh_active 同式） */
const hasExhibit = (s: StationData) => !!s.d?.exhibit && TEXT_PRIMS.includes(s.prim) && !(s.rhythm === 'solo' && !!s.d?.solo);
/** 内容盒；挂了证物（P1 素材预算）时文字区让出横屏右侧 42% / 竖屏上方 36%（与 v2_compile.content_box 同一公式） */
export const contentBox = (s: StationData, A: AspectSpec, reserve: boolean) => {
  let w = s.rect.w - 2 * PAD - (reserve ? A.rightReserve : 0);
  let h = s.rect.h - 2 * PAD;
  if (hasExhibit(s)) {
    if (A.w > A.h) w = w * (1 - X.land) - X.gap;
    else h = h * (1 - X.port) - X.gap;
  }
  return { w, h };
};
/** 证物挂件区（站点内容坐标，与 v2_compile.exhibit_rect 同一公式）与竖屏文字区下移量 */
export const exhibitArea = (s: StationData, A: AspectSpec): Rect => {
  const W = s.rect.w - 2 * PAD - A.rightReserve;
  const H = s.rect.h - 2 * PAD;
  return A.w > A.h ? { x: W * (1 - X.land), y: 0, w: W * X.land, h: H } : { x: 0, y: 0, w: W, h: H * X.port };
};
export const exhibitDy = (s: StationData, A: AspectSpec) => (hasExhibit(s) && A.h >= A.w ? (s.rect.h - 2 * PAD) * X.port + X.gap : 0);
export const headH = (A: AspectSpec) => Math.round(A.type.label * 1.4 + A.type.h2 * 1.25 + 18);
const portrait = (A: AspectSpec) => A.h > A.w;
/** 竖屏：文字类原语整体（标题 + 内容块）下移到视觉重心，避免全部挤在上三分之一 */
const settleY = (A: AspectSpec, h: number, used: number) => Math.max(0, (h - used) * (portrait(A) ? 0.38 : 0.3));
export const notesCols = (n: number, A: AspectSpec) => (A.w > A.h ? (n <= 3 ? n : n === 4 ? 2 : 3) : A.h / A.w > 1.5 ? 1 : n <= 2 ? 1 : 2);
/** 证物纸排布（与 v2_compile.sheet_rects 同式）：2~3 张横屏并列 / 竖屏纵排（P5.1：evidence 最多 3 张） */
export const sheetRects = (n: number, area: Rect, A: AspectSpec, imgs?: V2Image[]): Rect[] => {
  if (n < 2) return [area];
  if (n >= 4) return imgs ? justifyRects(imgs, area, SPEC.evidence.sheetPad) : gridRects(n, area, A.w > A.h); // P6-A：4~6 格按图片比例紧排（等高行，与 v2_assets.justify_rects 同式）
  const g = 32;
  const { x, y, w, h } = area;
  if (n === 2)
    return A.w > A.h
      ? [{ ...area, w: (w - g) / 2 }, { ...area, x: x + (w + g) / 2, w: (w - g) / 2 }]
      : [{ ...area, h: (h - g) / 2 }, { ...area, y: y + (h + g) / 2, h: (h - g) / 2 }];
  if (A.w > A.h) {
    // 3 张：主图 55% 宽 + 右侧两张叠放
    const mw = (w - g) * 0.55;
    const sx = x + mw + g, sw = (w - g) * 0.45, sh = (h - g) / 2;
    return [{ x, y, w: mw, h }, { x: sx, y, w: sw, h: sh }, { x: sx, y: y + sh + g, w: sw, h: sh }];
  }
  const mh = (h - g) * 0.55; // 竖屏：主图在上 + 下方两张并排
  const sy = y + mh + g, sh = (h - g) * 0.45, sw = (w - g) / 2;
  return [{ x, y, w, h: mh }, { x, y: sy, w: sw, h: sh }, { x: x + sw + g, y: sy, w: sw, h: sh }];
};
export const containIn = (r: Rect, size: [number, number], top = false): Rect => {
  const k = Math.min(r.w / size[0], r.h / size[1]);
  const w = size[0] * k;
  const h = size[1] * k;
  return { x: r.x + (r.w - w) / 2, y: top ? r.y : r.y + (r.h - h) / 2, w, h };
};
/** 横屏单证物：标题收进左栏，证物吃满整个内容高度（与 v2_compile.evidence_area 同一公式） */
export const EV_SIDE = 0.25;
export const evSide = (A: AspectSpec, n: number) => A.w > A.h && (n === 1 || n >= 4); // P6-A：横屏 4~6 格同屏陈列同样标题收左栏

// ───────────── 公共小件 ─────────────
const nowrap: React.CSSProperties = { whiteSpace: 'nowrap', lineHeight: 1.12 };

/** 特写权重 0~1（P5.1，与 v2_compile.close_k 同式）：站点标题 / kicker 在特写子镜头期间平滑淡出，绝不被画框截成半截 */
export const closeK = (s: StationData, f: number) => {
  const K = s.cam?.keys;
  if (!K || !K.length) return 0;
  let w = K[0].shot === 'C' ? 1 : 0;
  for (let j = 1; j < K.length; j++) {
    const tg = K[j].shot === 'C' ? 1 : 0;
    const dur = K[j].cut ?? SPEC.frame.beatDur;
    let e: number;
    if (dur <= 0) {
      if (f < K[j].f) break;
      e = 1;
    } else {
      const u = (f - (K[j].f - SPEC.frame.beatIn)) / dur;
      if (u <= 0) break;
      const m = Math.min(1, u);
      e = m * m * (3 - 2 * m);
    }
    w += (tg - w) * e;
  }
  return w;
};

const Head: React.FC<P & { reserve?: boolean; width?: number }> = ({ s, th, A, f, reserve = true, width }) => {
  const w0 = width ?? contentBox(s, A, reserve).w;
  const w = s.rhythm === 'reverse' && s.d?.slamW ? w0 - s.d.slamW : w0; // P5.1：倒叙砸章落点在标题行右端 → 标题让出印章位
  const e = s.t1 - 6;
  const k = pop(f, e, 14, 150);
  const line = ramp(f, e + 6, 16);
  const tf = fitFont(s.title || '', A.type.h2, w);
  return (
    <div style={{ position: 'absolute', left: 0, top: 0, width: w, fontFamily: th.sans, opacity: 1 - closeK(s, f) }}>
      {s.kicker ? (
        <div style={{ ...nowrap, position: 'absolute', top: 0, fontFamily: th.mono, fontSize: A.type.label, color: th.accent, letterSpacing: '0.18em', opacity: ramp(f, e, 8) }}>{s.kicker}</div>
      ) : null}
      <div style={{ ...nowrap, position: 'absolute', top: A.type.label * 1.4, fontSize: tf, fontWeight: 900, color: th.ink, opacity: clamp01(k * 1.3), transform: `translateY(${lerp(24, 0, k).toFixed(2)}px)` }}>{s.title}</div>
      <div style={{ position: 'absolute', top: A.type.label * 1.4 + A.type.h2 * 1.2, width: Math.min(w * 0.42, 360) * line, height: 6, borderRadius: 3, background: th.accent }} />
    </div>
  );
};

/** P6-0：插件复用站点标题（kicker + 标题 + 强调下划线，特写期自动淡出） */
export const StationHead = Head;

const Stamp: React.FC<{ f: number; at: number; text: string; size: number; x: number; y: number; th: World; rot?: number }> = ({ f, at, text, size, x, y, th, rot = -5 }) => {
  const s = slam(f, at);
  if (s.o <= 0) return null;
  const ink = ramp(f, at + 5, 10);
  return (
    <div style={{ position: 'absolute', left: x, top: y, transform: `translate(-50%,-50%) rotate(${(rot + s.rot).toFixed(2)}deg) scale(${s.sc.toFixed(4)})`, opacity: s.o, zIndex: 5 }}>
      <div style={{ ...nowrap, padding: `${size * 0.16}px ${size * 0.4}px`, border: `${Math.max(5, size * 0.07)}px solid ${th.danger}`, borderRadius: size * 0.12, color: th.danger, fontFamily: th.sans, fontWeight: 900, fontSize: size, letterSpacing: '0.06em', background: th.dark ? `rgba(0,0,0,${(0.25 * ink).toFixed(3)})` : `rgba(255,255,255,${(0.55 * ink).toFixed(3)})`, boxShadow: `0 0 ${(30 * (1 - ink)).toFixed(1)}px ${th.danger}` }}>{text}</div>
    </div>
  );
};

const Card: React.FC<{ th: World; r: Rect; style?: React.CSSProperties; children?: React.ReactNode }> = ({ th, r, style, children }) => (
  <div style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, ...style }}>
    <div style={{ position: 'absolute', inset: 0, background: th.card, border: `2px solid ${th.cardLine}`, borderRadius: 14, boxShadow: `0 24px 56px ${th.shadow}` }} />
    {children}
  </div>
);

/** 常规静态看图立体悬浮呼吸（纯 f(frame)：落定后淡入轻微 3D 浮摆 + 表面流动微光；推镜期平滑归零；9:16 靠交互区自动锁宽不越界） */
const smooth01 = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const FloatCard: React.FC<{
  f: number; seed: string; start: number; A: AspectSpec; rect: Rect; th: World;
  quiet?: [number, number][]; gain?: number; radius?: number; style?: React.CSSProperties; children?: React.ReactNode;
}> = ({ f, seed, start, A, rect, th, quiet, gain = 1, radius = 6, style, children }) => {
  let env = smooth01((f - start) / 12);
  for (const [a, b] of quiet || []) {
    env *= 1 - smooth01((f - (a - 8)) / 8) * (1 - smooth01((f - b) / 8));
  }
  if (env < 0.001) return <div style={style}>{children}</div>;
  const nearZone = !!A.zone && A.safe.x + PAD + rect.x + rect.w > A.zone.x - SPEC.shot.zoneMargin - 16;
  const dt = Math.max(0, f - start);
  const g = env * gain;
  const t1 = 88 + 26 * hash01(seed, 't1', 0);
  const t2 = 96 + 28 * hash01(seed, 't2', 0);
  const t3 = 82 + 24 * hash01(seed, 't3', 0);
  const p1 = hash01(seed, 'p1', 0) * Math.PI * 2;
  const p2 = hash01(seed, 'p2', 0) * Math.PI * 2;
  const p3 = hash01(seed, 'p3', 0) * Math.PI * 2;
  const rx = 3.8 * g * Math.sin((2 * Math.PI * dt) / t1 + p1);
  const ry = (nearZone ? 3.0 : 4.8) * g * Math.sin((2 * Math.PI * dt) / t2 + p2);
  const rz = 0.85 * g * Math.sin((2 * Math.PI * dt) / t3 + p1);
  const ty = 9.0 * g * Math.sin((2 * Math.PI * dt) / t3 + p3);
  const sc = nearZone ? 0.992 : 1 + 0.016 * g * (0.5 + 0.5 * Math.sin((2 * Math.PI * dt) / t1 + p3));
  const sheen = 0.5 + 0.5 * Math.sin((2 * Math.PI * dt) / t2 + p1);
  return (
    <div style={{ ...style, transform: `perspective(1100px) translate3d(0, ${ty.toFixed(2)}px, 0) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg) rotateZ(${rz.toFixed(3)}deg) scale(${sc.toFixed(4)})`, transformOrigin: '50% 50%', willChange: 'transform' }}>
      {children}
      <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', borderRadius: radius, background: `linear-gradient(${(110 + 38 * sheen).toFixed(1)}deg, rgba(0,0,0,0) 32%, ${th.ink} 50%, rgba(0,0,0,0) 68%)`, opacity: (th.dark ? 0.14 : 0.22) * g * sheen, mixBlendMode: 'soft-light' }} />
    </div>
  );
};

// ───────────── P2 实物镜头公共件 ─────────────
/** 确定性微摆（呼吸），纯 frame 函数 */
const sway = (f: number, k: number, a = 1) => Math.sin((f + k * 37) / 41) * a;
/** 未揭晓数字：数字位一律换成 "?"（不出现任何假数字——上屏数字必须与口播一致），单位保留，位数封顶 3 不泄底 */
const scramble = (t: string, _f: number) => t.replace(/\d+(?:\.\d+)?/g, (m: string) => '?'.repeat(Math.min(3, m.replace('.', '').length)));
/** 状态章（颜色可变的 slam 印章；checklist 用） */
const Chip: React.FC<{ f: number; at: number; text: string; color: string; size: number; x: number; y: number }> = ({ f, at, text, color, size, x, y }) => {
  const sl = slam(f, at);
  if (sl.o <= 0) return null;
  return (
    <div style={{ position: 'absolute', left: x, top: y, transform: `translate(-50%,-50%) rotate(${(-8 + sl.rot).toFixed(2)}deg) scale(${sl.sc.toFixed(4)})`, opacity: sl.o, zIndex: 4 }}>
      <div style={{ ...nowrap, padding: `${(size * 0.14).toFixed(1)}px ${(size * 0.32).toFixed(1)}px`, border: `${Math.max(4, size * 0.08).toFixed(1)}px solid ${color}`, borderRadius: size * 0.16, color, fontWeight: 900, fontSize: size, letterSpacing: '0.08em', boxShadow: `0 0 ${(26 * (1 - ramp(f, at + 4, 10))).toFixed(1)}px ${color}` }}>{text}</div>
    </div>
  );
};

// ───────────── 1. chapter 档案封面（P2：铰链翻落的卷宗封面 + 标题逐字砸落 + 门框推进 + 幽灵编号 + 警戒胶带；P2.1：左侧刻度尺 / 顶部档案抬头 / 底部编号条 + 条码，胶带收进画内） ─────────────
export const chapterGeom = (A: AspectSpec, title: string, w: number, h: number) => {
  const tf = fitFont(title || '', A.type.hero * 1.1, w - 112);
  return { tf, ty: h * 0.38 - tf / 2 };
};
const BARS = [3, 1, 2, 1, 4, 1, 1, 3, 2, 1, 3, 1, 2, 4, 1, 2, 1, 1, 3, 1, 2, 2, 1, 4, 1, 3, 1, 2, 1, 1, 3, 2];
const Chapter: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const title = s.title || '';
  const { tf, ty } = chapterGeom(A, title, w, h);
  const t1 = s.f0 ? s.t1 : 0;
  const hinge = pop(f, t1 - 14, 14, 140);
  const e = t1 - 2;
  const chars = Array.from(title);
  const done = e + chars.length * 2 + 6;
  const sf = s.sub ? fitFont(s.sub, A.type.body * 1.2, w - 112) : 0;
  const tw = vlen(title) * tf;
  const no = String(s.page + 1).padStart(2, '0');
  const life = clamp01((f - t1) / Math.max(1, s.f1 - t1));
  const line = ramp(f, done - 2, 16);
  const sweep = ramp(f, done, 28, Easing.inOut(Easing.cubic));
  const deco = ramp(f, t1 - 4, 16);
  const stripH = 64;
  const rulerTop = 90;
  const rulerBot = h - stripH - 150;
  const ticks = Math.max(0, Math.floor((rulerBot - rulerTop) / 18));
  const tapeW = Math.min(440, w * 0.3);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1800 }}>
      <div style={{ position: 'absolute', inset: 0, transformOrigin: '50% 0%', transform: `rotateX(${(lerp(-72, 0, hinge) + sway(f, 1, 0.8)).toFixed(3)}deg) rotateY(${sway(f, 2, 1.2).toFixed(3)}deg)`, opacity: clamp01(hinge * 2) }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: 18, overflow: 'hidden', background: `linear-gradient(135deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `2px solid ${th.cardLine}`, boxShadow: `0 40px 90px ${th.shadow}` }}>
          {/* 稿纸横线 */}
          <div style={{ position: 'absolute', inset: 0, backgroundImage: `repeating-linear-gradient(180deg, transparent 0 46px, ${th.cardLine} 46px 48px)`, opacity: 0.55 }} />
          {[0, 1, 2].map((j) => {
            const ph = (Math.max(0, f - e) / 54 + j / 3) % 1;
            return <div key={j} style={{ position: 'absolute', left: w * 0.1, top: h * 0.14, width: w * 0.8, height: h * 0.72, border: `4px solid ${th.accent}`, borderRadius: 14, opacity: f >= e ? (1 - ph) * 0.45 : 0, transform: `scale(${(0.35 + ph * 1.5).toFixed(4)})` }} />;
          })}
          <div style={{ ...nowrap, position: 'absolute', right: 40 + life * 70, bottom: -h * 0.12, fontFamily: th.mono, fontWeight: 900, fontSize: h * 0.9, color: 'transparent', WebkitTextStroke: `4px ${th.accent}`, opacity: 0.3 }}>{no}</div>
          {/* 左侧刻度尺 */}
          <div style={{ position: 'absolute', left: 14, top: rulerTop, width: 30, height: rulerBot - rulerTop, opacity: deco * 0.8 }}>
            {Array.from({ length: ticks + 1 }).map((_, k) => (
              <div key={k} style={{ position: 'absolute', left: 0, top: k * 18, width: k % 5 === 0 ? 24 : 12, height: 2, background: th.ink, opacity: k % 5 === 0 ? 0.75 : 0.4 }} />
            ))}
          </div>
          {/* 顶部档案抬头 */}
          <div style={{ ...nowrap, position: 'absolute', right: 40, top: 22, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.24em', color: th.inkDim, opacity: deco }}>{`INVESTIGATION FILE · VOL.${no}`}</div>
          <div style={{ position: 'absolute', right: 40, top: 22 + A.type.label * 1.5, width: Math.min(420, w * 0.3) * deco, height: 3, background: th.accent }} />
          {/* 警戒胶带：收进画内（左下，编号条之上） */}
          <div style={{ position: 'absolute', left: 56, bottom: stripH + 34, width: tapeW, height: 44, transform: `rotate(-3deg) translateX(${lerp(-tapeW - 120, 0, ramp(f, t1 - 4, 14)).toFixed(1)}px)`, background: `repeating-linear-gradient(45deg, ${th.accent} 0 22px, ${th.bg0} 22px 44px)`, opacity: 0.85, borderRadius: 3, boxShadow: `0 6px 14px ${th.shadow}` }} />
          {/* 底部编号条 + 条码 + 刻度 */}
          <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: stripH, borderTop: `2px solid ${th.cardLine}`, background: th.dark ? 'rgba(0,0,0,0.28)' : 'rgba(0,0,0,0.04)', opacity: deco }}>
            {Array.from({ length: Math.floor(w / 24) }).map((_, k) => (
              <div key={k} style={{ position: 'absolute', left: k * 24, top: 0, width: 2, height: k % 4 === 0 ? 14 : 7, background: th.ink, opacity: 0.45 }} />
            ))}
            <div style={{ ...nowrap, position: 'absolute', left: 56, top: 22, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.2em', color: th.ink, opacity: 0.8 }}>{`FILE NO. ${s.seg.replace('seg_', '')}-${no} · ${s.kicker || 'CASE'}`}</div>
            <div style={{ position: 'absolute', right: 40, top: 16, height: stripH - 26, display: 'flex', gap: 3 }}>
              {BARS.map((b, k) => <div key={k} style={{ width: b * 2, height: '100%', background: th.ink, opacity: 0.85 }} />)}
            </div>
          </div>
          {sweep > 0 && sweep < 1 ? <div style={{ position: 'absolute', top: '-20%', height: '140%', width: '18%', left: `${lerp(-25, 115, sweep).toFixed(2)}%`, transform: 'rotate(12deg)', background: 'linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.12) 50%, rgba(255,255,255,0) 100%)' }} /> : null}
        </div>
        <div style={{ ...nowrap, position: 'absolute', left: 56, top: ty - A.type.label * 2.4, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.3em', color: th.accent, opacity: ramp(f, e, 10) }}>{`CASE · ${no}${s.kicker ? ' · ' + s.kicker : ''}`}</div>
        <div style={{ ...nowrap, position: 'absolute', left: 56, top: ty, fontSize: tf, fontWeight: 900, color: th.ink, display: 'flex', textShadow: `0 6px 30px ${th.shadow}` }}>
          {chars.map((ch, ci) => {
            const kc = pop(f, e + ci * 2, 11, 190);
            return (
              <span key={ci} style={{ display: 'inline-block', whiteSpace: 'pre', opacity: clamp01(kc * 1.6), transform: `translateY(${lerp(-tf * 0.9, 0, kc).toFixed(2)}px) rotate(${lerp(ci % 2 ? 14 : -14, 0, kc).toFixed(2)}deg) scale(${lerp(1.6, 1, kc).toFixed(3)})` }}>{ch === ' ' ? '\u00A0' : ch}</span>
            );
          })}
        </div>
        <div style={{ position: 'absolute', left: 56, top: ty + tf * 1.14, height: 10, width: tw * line, background: th.accent, borderRadius: 5, boxShadow: `0 0 18px ${th.accent}` }} />
        {s.sub ? <div style={{ ...nowrap, position: 'absolute', left: 56, top: ty + tf * 1.2 + 34, fontSize: sf, fontWeight: 700, color: th.inkDim, opacity: ramp(f, done + 2, 12), transform: `translateY(${lerp(18, 0, ramp(f, done + 2, 14)).toFixed(2)}px)` }}>{s.sub}</div> : null}
        {s.d?.stamp ? <Stamp f={f} at={s.d.stamp.f} text={s.d.stamp.text} size={A.type.h2} x={w * 0.76} y={h * 0.2} th={th} /> : null}
      </div>
    </div>
  );
};

// ───────────── 2. notes 数字碑（P2：一到站全部石碑翻起落座，未说到的数字乱码滚动；说到即滚定 + 冲击环 + 计量条，焦点碑抬起发光） ─────────────
export const notesGeom = (n: number, A: AspectSpec, w: number, h: number) => {
  const cols = A.w > A.h ? Math.min(n, Math.max(1, Math.floor(w / 320))) : A.h / A.w > 1.5 ? 1 : n <= 2 ? 1 : 2;
  const rows = Math.ceil(n / cols);
  const g = 24;
  const y0 = headH(A) + 14;
  return { cols, rows, g, y0, cw: (w - (cols - 1) * g) / cols, ch: (h - y0 - (rows - 1) * g) / rows };
};
const Notes: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; value: string; label: string }[] = s.d?.items || [];
  const n = Math.max(1, items.length);
  const G = notesGeom(n, A, w, h);
  const t1 = s.f0 ? s.t1 : 0;
  const room = (G.ch - 54 - 26 - A.type.label * 1.6 - A.type.body * 1.1 * 1.2 - 8) / 1.05; // 数字与标签纵向不重叠（与 v2_compile 同式）
  const vbase = Math.min(A.type.num * 1.5, G.ch * 0.42, room);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1600 }}>
      <Head {...p} />
      {items.map((it, i) => {
        const r = { x: (i % G.cols) * (G.cw + G.g), y: G.y0 + Math.floor(i / G.cols) * (G.ch + G.g), w: G.cw, h: G.ch };
        const kin = pop(f, t1 - 8 + i * 5, 13, 150);
        const on = f >= it.f;
        const kr = pop(f, it.f, 10, 210);
        const nxt = items[i + 1];
        const a = on ? ramp(f, it.f, 8) * (1 - (nxt ? ramp(f, nxt.f, 12) : 0) * 0.85) : 0;
        const vf = fitFont(it.value, vbase, G.cw - 56);
        const lf = fitFont(it.label, A.type.body * 1.1, G.cw - 56);
        const meter = on ? ramp(f, it.f + 2, 20, Easing.out(Easing.cubic)) : 0;
        const wave = on ? clamp01((f - it.f) / 16) : 0;
        const vy = G.ch - 54 - vf * 1.05;
        const sc = (on ? lerp(1.1, 1, kr) : 1) * (1 + 0.04 * a);
        return (
          <div key={i} style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, opacity: clamp01(kin * 1.6) * (on ? 1 : 0.8), transformOrigin: '50% 100%', transform: `translateY(${lerp(80, 0, kin).toFixed(2)}px) rotateX(${(lerp(70, 0, kin) + sway(f, i, 0.9)).toFixed(3)}deg) rotateY(${sway(f, i + 3, 1.4).toFixed(3)}deg) scale(${sc.toFixed(4)})`, zIndex: a > 0.5 ? 2 : 1 }}>
            <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden', background: `linear-gradient(160deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `${a > 0.05 ? 3 : 2}px solid ${a > 0.05 ? th.accent : th.cardLine}`, boxShadow: `0 0 ${(56 * a).toFixed(1)}px ${th.accent}66, 0 30px 64px ${th.shadow}` }}>
              <div style={{ position: 'absolute', left: 0, top: 0, height: 8, width: `${(on ? 100 : 22).toFixed(0)}%`, background: th.accent }} />
              <div style={{ ...nowrap, position: 'absolute', right: -6, bottom: -G.ch * 0.14, fontFamily: th.mono, fontWeight: 900, fontSize: G.ch * 0.8, color: 'transparent', WebkitTextStroke: `2px ${th.accent}`, opacity: 0.1 }}>{String(i + 1).padStart(2, '0')}</div>
              {Array.from({ length: 12 }).map((_, j) => {
                const hb = (0.25 + 0.75 * (((j * 7 + i * 3) % 11) / 10)) * (on ? lerp(0.2, 1, ramp(f, it.f + j, 14)) : 0.2 + 0.08 * Math.sin((f + j * 9) / 6));
                return <div key={j} style={{ position: 'absolute', right: 28 + j * Math.max(10, G.cw * 0.032), bottom: 54, width: Math.max(5, G.cw * 0.018), height: G.ch * 0.3 * hb, background: th.accent, opacity: 0.16, borderRadius: 3 }} />;
              })}
            </div>
            <div style={{ ...nowrap, position: 'absolute', left: 28, top: 26, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.2em', color: th.accent }}>{`#${String(i + 1).padStart(2, '0')}`}</div>
            <div style={{ ...nowrap, position: 'absolute', left: 28, top: 26 + A.type.label * 1.6, fontSize: lf, fontWeight: 800, color: on ? th.ink : th.inkDim }}>{it.label}</div>
            {wave > 0 && wave < 1 ? <div style={{ position: 'absolute', left: 28 + 40 - 60 * wave - 20, top: vy + vf * 0.5 - 60 * wave - 20, width: 40 + 120 * wave, height: 40 + 120 * wave, borderRadius: '50%', border: `${(8 * (1 - wave)).toFixed(1)}px solid ${th.accent}`, opacity: 1 - wave }} /> : null}
            <div style={{ ...nowrap, position: 'absolute', left: 28, top: vy, fontFamily: th.mono, fontVariantNumeric: 'tabular-nums', fontWeight: 900, fontSize: vf, color: on ? th.ink : th.inkDim, opacity: on ? 1 : 0.38, textShadow: a > 0.05 ? `0 0 ${(30 * a).toFixed(1)}px ${th.accent}` : 'none' }}>{on ? rollText(f, it.f, ROLL, it.value) : scramble(it.value, f)}</div>
            <div style={{ position: 'absolute', left: 28, right: 28, bottom: 28, height: 10, borderRadius: 5, background: th.cardLine }} />
            <div style={{ position: 'absolute', left: 28, bottom: 28, height: 10, width: (G.cw - 56) * meter, borderRadius: 5, background: th.accent, boxShadow: `0 0 14px ${th.accent}` }} />
          </div>
        );
      })}
    </div>
  );
};

// ───────────── 3. contrast 拖线揭晓（P3：借 line-carry-transition 的视觉语言——两张卡一到站即在场，右卡封条；
//   说到真相时一条光束从左卡数值尾部"拖"进右卡数值位，封条撕开、数值 7 帧滚定 + 冲击；VS 徽章居中砸下；几何与 v2_compile.contrast_geom 同式） ─────────────
export const contrastGeom = (A: AspectSpec, w: number, h: number) => {
  const side = A.w > A.h;
  const y0 = headH(A) + 10;
  const g = side ? 56 : 72;
  const pw = side ? (w - g) / 2 : w;
  const ph = side ? (h - y0) * 0.86 : ((h - y0 - g) / 2) * 0.92;
  const oy = side ? (h - y0 - ph) * 0.5 : Math.max(0, (h - y0 - (2 * ph + g)) * 0.5);
  const L: Rect = { x: 0, y: y0 + oy, w: pw, h: ph };
  const R: Rect = side ? { x: pw + g, y: y0 + oy, w: pw, h: ph } : { x: 0, y: y0 + oy + ph + g, w: pw, h: ph };
  return { side, y0, g, pw, ph, L, R, row: !side && ph < 230 };
};
const Contrast: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const Ld = s.d.left;
  const Rd = s.d.right;
  const G = contrastGeom(A, w, h);
  const { L, R, pw, ph, side } = G;
  const t1 = s.f0 ? s.t1 : 0;
  const lin = pop(f, t1 - 6, 13, 160);
  const lk = pop(f, Ld.f, 12, 160);
  const rk = pop(f, Rd.f, 10, 190);
  const lOn = f >= Ld.f;
  const rOn = f >= Rd.f;
  const punch = rOn ? 1 + 0.12 * Math.exp(-(f - Rd.f) / 5) * Math.cos((f - Rd.f) / 2.2) : 1;
  const row = G.row; // 与 v2_compile.contrast_geom 同式
  const vcap = (ph - 64 - A.type.body * 1.15 * 1.25) / 1.15;
  const vw_ = row ? pw * 0.52 - 32 : pw - 64;
  const lvf = fitFont(Ld.value, row ? Math.min(A.type.num * 1.35, ph * 0.5) : Math.min(A.type.num * 1.35, ph * 0.34, vcap), vw_);
  const rvf = fitFont(Rd.value, row ? Math.min(A.type.num * 1.55, ph * 0.55) : Math.min(A.type.num * 1.55, ph * 0.38, vcap), vw_);
  const lab = (t: string) => fitFont(t, A.type.body * 1.15, row ? pw * 0.44 - 32 : pw - 64);
  const labTop = (t: string) => (row ? (ph - lab(t) * 1.12) / 2 : 30);
  const valPos = (vf: number): React.CSSProperties => (row ? { right: 32, top: (ph - vf * 1.12) / 2 } : { left: 32, bottom: 34 });
  // 拖线：左卡数值尾部 → 右卡数值位（横屏向上拱，竖屏向右鼓）
  const a: Pt = row ? { x: L.x + pw - 18, y: L.y + L.h / 2 } : { x: L.x + 32 + Math.min(vlen(Ld.value) * lvf, pw - 64) + 14, y: L.y + L.h - 34 - lvf * 0.55 };
  const d_: Pt = row ? { x: R.x + pw - 32 - Math.min(vlen(Rd.value) * rvf, vw_) - 16, y: R.y + R.h / 2 } : { x: R.x + 22, y: R.y + R.h - 34 - rvf * 0.55 };
  const b: Pt = row ? { x: a.x + 24, y: lerp(a.y, d_.y, 0.4) } : side ? { x: lerp(a.x, d_.x, 0.35), y: a.y - ph * 0.42 } : { x: a.x + pw * 0.3, y: lerp(a.y, d_.y, 0.35) };
  const c: Pt = row ? { x: d_.x - 40, y: lerp(a.y, d_.y, 0.78) } : side ? { x: lerp(a.x, d_.x, 0.7), y: d_.y - ph * 0.42 } : { x: d_.x + pw * 0.45, y: lerp(a.y, d_.y, 0.7) };
  const path = `M ${a.x} ${a.y} C ${b.x} ${b.y} ${c.x} ${c.y} ${d_.x} ${d_.y}`;
  const carry = ramp(f, Rd.f - 12, 12, Easing.in(Easing.quad));
  const head = carry > 0 && carry < 1 ? bez(a, b, c, d_, carry) : null;
  const vs = bez(a, b, c, d_, 0.5);
  const vd = Math.min(104, Math.max(72, G.g * 1.6));
  const vsK = slam(f, Rd.f);
  const tear = ramp(f, Rd.f - 2, 12, Easing.out(Easing.cubic));
  const ghost = (txt: string, col: string) => <div style={{ ...nowrap, position: 'absolute', right: 14, top: -ph * 0.08, fontFamily: th.mono, fontWeight: 900, fontSize: ph * 0.62, color: 'transparent', WebkitTextStroke: `2px ${col}`, opacity: 0.12 }}>{txt}</div>;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1600 }}>
      <Head {...p} />
      {/* 左卡：表象 */}
      <div style={{ position: 'absolute', left: L.x, top: L.y, width: L.w, height: L.h, opacity: clamp01(lin * 1.4) * (lOn ? lerp(1, 0.74, ramp(f, Rd.f, 12)) : 0.62), transformOrigin: '100% 50%', transform: `translateY(${lerp(40, 0, lin).toFixed(2)}px) rotateY(${(lerp(18, 0, lin) + sway(f, 1, 0.8)).toFixed(3)}deg) scale(${(lOn ? lerp(1.06, 1, lk) : 1).toFixed(4)})` }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden', background: `linear-gradient(160deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `2px solid ${lOn ? th.inkDim : th.cardLine}`, boxShadow: `0 26px 60px ${th.shadow}` }}>{ghost('01', th.ink)}</div>
        <div style={{ ...nowrap, position: 'absolute', left: 32, top: labTop(Ld.label), fontSize: lab(Ld.label), fontWeight: 800, color: th.inkDim }}>{Ld.label}</div>
        <div style={{ ...nowrap, position: 'absolute', ...valPos(lvf), fontFamily: th.mono, fontWeight: 900, fontSize: lvf, color: th.ink, opacity: lOn ? 0.92 : 0.4 }}>{lOn ? rollText(f, Ld.f, ROLL, Ld.value) : scramble(Ld.value, f)}</div>
      </div>
      {/* 右卡：真相（封条 → 撕开揭晓） */}
      <div style={{ position: 'absolute', left: R.x, top: R.y, width: R.w, height: R.h, opacity: clamp01(lin * 1.4), transformOrigin: '0% 50%', transform: `translateY(${lerp(40, 0, lin).toFixed(2)}px) rotateY(${(lerp(-18, 0, lin) + sway(f, 2, 0.8)).toFixed(3)}deg) scale(${(rOn ? lerp(1.1, 1, rk) * punch : 1).toFixed(4)})`, zIndex: 2 }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden', background: rOn ? `linear-gradient(160deg, ${th.danger}2e 0%, ${th.card} 60%)` : `linear-gradient(160deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `${rOn ? 3 : 2}px solid ${rOn ? th.danger : th.cardLine}`, boxShadow: `0 0 ${(rOn ? 50 * (1 - 0.6 * ramp(f, Rd.f + 6, 20)) : 0).toFixed(1)}px ${th.danger}88, 0 26px 60px ${th.shadow}` }}>
          {ghost('02', th.danger)}
          {!rOn ? <div style={{ position: 'absolute', inset: 10, borderRadius: 10, border: `3px dashed ${th.danger}`, opacity: 0.55 }} /> : null}
        </div>
        <div style={{ ...nowrap, position: 'absolute', left: 32, top: labTop(Rd.label), fontSize: lab(Rd.label), fontWeight: 900, color: rOn ? th.danger : th.inkDim }}>{Rd.label}</div>
        {rOn ? (
          <div style={{ ...nowrap, position: 'absolute', ...valPos(rvf), fontFamily: th.mono, fontWeight: 900, fontSize: rvf, color: th.danger, textShadow: `0 0 26px ${th.danger}66` }}>{rollText(f, Rd.f, ROLL, Rd.value)}</div>
        ) : (
          <div style={{ ...nowrap, position: 'absolute', ...(row ? { right: 32, top: (ph - rvf * 1.12) / 2 } : { left: 0, right: 0, top: ph / 2 - rvf * 0.6, textAlign: 'center' as const }), fontFamily: th.mono, fontWeight: 900, fontSize: rvf, color: th.danger, opacity: 0.45 + 0.25 * Math.sin(f / 5) }}>?</div>
        )}
        {tear < 1
          ? [-1, 1].map((sd) => (
              <div key={sd} style={{ position: 'absolute', top: ph / 2 - 26, height: 52, width: '62%', left: sd < 0 ? '-6%' : '44%', transform: `translateX(${(sd * 220 * tear).toFixed(1)}px) rotate(${(-8 + sd * 16 * tear).toFixed(2)}deg)`, opacity: 1 - tear, background: `repeating-linear-gradient(45deg, ${th.danger} 0 18px, ${th.bg0} 18px 36px)`, boxShadow: `0 6px 14px ${th.shadow}` }} />
            ))
          : null}
      </div>
      {/* 拖线光束 + VS 徽章 */}
      <svg style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', zIndex: 3 }} width={w} height={h}>
        {carry > 0 ? <path d={path} fill="none" stroke={th.danger} strokeWidth={24} strokeLinecap="round" opacity={0.18 * (1 - 0.5 * ramp(f, Rd.f, 14))} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - carry} /> : null}
        {carry > 0 && carry < 1 ? <path d={path} fill="none" stroke={th.danger} strokeWidth={7} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - carry} /> : null}
        {carry >= 1 ? <path d={path} fill="none" stroke={th.danger} strokeWidth={5} strokeLinecap="round" strokeDasharray="16 14" strokeDashoffset={-f * 2.2} opacity={0.6} /> : null}
        {head ? <circle cx={head.x} cy={head.y} r={15} fill={th.danger} /> : null}
        {lOn && !rOn ? <circle cx={a.x} cy={a.y} r={9 + 3 * Math.sin(f / 4)} fill="none" stroke={th.danger} strokeWidth={3} opacity={0.7} /> : null}
      </svg>
      <div style={{ position: 'absolute', left: vs.x - vd / 2, top: vs.y - vd / 2, width: vd, height: vd, zIndex: 4, opacity: clamp01(lin * 1.4), transform: `rotate(${(rOn ? vsK.rot - 6 : -6).toFixed(2)}deg) scale(${(rOn ? vsK.sc : 0.86 + 0.04 * Math.sin(f / 6)).toFixed(4)})` }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: rOn ? th.danger : th.bg0, border: `4px solid ${th.danger}`, boxShadow: `0 10px 26px ${th.shadow}`, color: rOn ? '#FFFFFF' : th.danger, fontFamily: th.mono, fontWeight: 900, fontSize: vd * 0.36, display: 'flex', alignItems: 'center', justifyContent: 'center', letterSpacing: '0.04em' }}>VS</div>
      </div>
    </div>
  );
};

// ───────────── 4. bars 量能管（P3：借 hit-counter 的机械计数质感——仪表底板 + 立体玻璃量管 + 机械滚轮计数器；
//   一到站空管 / 计数窗 "?" 全部在场，说到即液面涨到真值（比例 = 数值 / 最大值）+ 滚轮 rollFrames 帧滚定；几何与 v2_compile.bars_geom 同式） ─────────────
export const counterUnits = (t: string) => Array.from(t || '').reduce((a, ch) => a + (/\d/.test(ch) ? 0.76 : ch === '.' ? 0.36 : ch.charCodeAt(0) < 0x2e80 ? 0.6 : 1.02), 0);
export const barsGeom = (n: number, A: AspectSpec, w: number, h: number, vals: string[], labels: string[]) => {
  const land = A.w > A.h;
  const y0 = headH(A) + 20;
  const slot = w / Math.max(1, n);
  const tw = Math.min(slot * 0.5, land ? 300 : 260, (h - y0) * 0.36);
  const cf = Math.min(A.type.num * 0.95, (h - y0) * 0.15, ...vals.map((v) => (slot - 48) / (counterUnits(v) + 0.6)));
  const ch = cf * 1.3 + 20;
  const lf = Math.min(A.type.body * 1.1, ...labels.map((l) => fitFont(l, A.type.body * 1.1, slot - 24)));
  const lh = lf * 1.3 + 10;
  const e = tw * 0.26;
  const top = y0 + ch + 22 + e / 2;
  const bottom = h - lh - 28 - e / 2;
  return { y0, slot, tw, cf, ch, lf, lh, e, top, bottom, tubeH: bottom - top };
};
const Odometer: React.FC<{ text: string; f: number; at: number; cf: number; th: World; col: string }> = ({ text, f, at, cf, th, col }) => {
  const on = f >= at;
  const t = on ? Easing.out(Easing.cubic)(clamp01((f - at) / ROLL)) : 0;
  const wh = cf * 1.18;
  return (
    <div style={{ display: 'flex', alignItems: 'center', padding: `${(cf * 0.1).toFixed(1)}px ${(cf * 0.16).toFixed(1)}px`, borderRadius: 10, background: '#121212', border: `2px solid ${on ? col : th.cardLine}`, boxShadow: `inset 0 4px 10px rgba(0,0,0,0.7), 0 0 ${(on ? 22 : 0).toFixed(0)}px ${col}55` }}>
      {Array.from(text).map((ch, i) => {
        if (!/\d/.test(ch)) return <span key={i} style={{ ...nowrap, fontFamily: th.mono, fontWeight: 900, fontSize: cf * (ch === '.' ? 1 : 0.8), color: on ? col : '#8A8A8A', width: cf * (ch === '.' ? 0.36 : ch.charCodeAt(0) < 0x2e80 ? 0.6 : 1.02), textAlign: 'center' }}>{ch}</span>;
        const pos = Number(ch) * t;
        return (
          <div key={i} style={{ position: 'relative', width: cf * 0.68, height: wh, margin: `0 ${(cf * 0.04).toFixed(1)}px`, overflow: 'hidden', borderRadius: 5, background: 'linear-gradient(180deg, #050505 0%, #1E1E1E 50%, #050505 100%)' }}>
            {on ? (
              <div style={{ position: 'absolute', left: 0, right: 0, top: 0, transform: `translateY(${(-pos * wh).toFixed(2)}px)` }}>
                {Array.from({ length: 10 }).map((_, dg) => <div key={dg} style={{ height: wh, lineHeight: `${wh}px`, textAlign: 'center', fontFamily: th.mono, fontWeight: 900, fontSize: cf, color: '#F5F5F5' }}>{dg}</div>)}
              </div>
            ) : (
              <div style={{ height: wh, lineHeight: `${wh}px`, textAlign: 'center', fontFamily: th.mono, fontWeight: 900, fontSize: cf * 0.8, color: '#6E6E6E' }}>?</div>
            )}
            <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(0,0,0,0.6) 0%, rgba(0,0,0,0) 30%, rgba(0,0,0,0) 70%, rgba(0,0,0,0.6) 100%)' }} />
          </div>
        );
      })}
    </div>
  );
};
const Bars: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const rows: { f: number; label: string; value: string; num: number }[] = s.d.rows || [];
  const n = Math.max(1, rows.length);
  const G = barsGeom(n, A, w, h, rows.map((r) => r.value), rows.map((r) => r.label));
  const max = Math.max(1e-9, ...rows.map((r) => Math.abs(r.num)));
  const t1 = s.f0 ? s.t1 : 0;
  const panel = pop(f, t1 - 10, 14, 150);
  const cols = [th.accent, th.accent2, th.warn];
  const glass = th.dark
    ? 'linear-gradient(90deg, rgba(255,255,255,0.05) 0%, rgba(255,255,255,0.16) 22%, rgba(255,255,255,0.03) 48%, rgba(0,0,0,0.25) 100%)'
    : 'linear-gradient(90deg, rgba(0,0,0,0.04) 0%, rgba(255,255,255,0.55) 22%, rgba(0,0,0,0.02) 48%, rgba(0,0,0,0.12) 100%)';
  const step = G.tubeH / 5;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1600 }}>
      {/* 仪表底板：刻度网格与量管同一基线 */}
      <div style={{ position: 'absolute', left: 0, top: G.y0 - 10, width: w, height: h - G.y0 + 10, borderRadius: 18, overflow: 'hidden', opacity: clamp01(panel * 1.4), transform: `scale(${lerp(0.96, 1, panel).toFixed(4)})`, background: th.card, border: `2px solid ${th.cardLine}`, boxShadow: `0 30px 70px ${th.shadow}` }}>
        {Array.from({ length: 6 }).map((_, k) => <div key={k} style={{ position: 'absolute', left: 24, right: 24, top: G.bottom - (G.y0 - 10) - k * step, height: 2, background: th.cardLine, opacity: k ? 0.8 : 1 }} />)}
        <div style={{ ...nowrap, position: 'absolute', right: 22, top: 14, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.26em', color: th.inkDim, opacity: 0.7 }}>GAUGE</div>
      </div>
      <Head {...p} />
      {rows.map((r, i) => {
        const cx = G.slot * (i + 0.5);
        const col = cols[i % cols.length];
        const on = f >= r.f;
        const kin = pop(f, t1 - 6 + i * 4, 13, 160);
        const gw = Math.max(0, grow(f, r.f));
        const fillH = G.tubeH * (Math.abs(r.num) / max) * gw;
        const x0 = cx - G.tw / 2;
        const lvlY = G.bottom - fillH;
        const nxt = rows[i + 1];
        const a = on ? ramp(f, r.f, 8) * (1 - (nxt ? ramp(f, nxt.f, 12) : 0) * 0.7) : 0;
        const cw = Math.min(G.slot - 24, counterUnits(r.value) * G.cf + G.cf * 0.6);
        return (
          <div key={i} style={{ position: 'absolute', inset: 0, opacity: clamp01(kin * 1.5), transform: `translateY(${lerp(60, 0, kin).toFixed(2)}px)` }}>
            {/* 计数器 */}
            <div style={{ position: 'absolute', left: cx - cw / 2, top: G.y0, width: cw, height: G.ch, display: 'flex', justifyContent: 'center', alignItems: 'center', transform: `scale(${(on ? lerp(1.12, 1, pop(f, r.f, 10, 200)) : 1).toFixed(4)})` }}>
              <Odometer text={r.value} f={f} at={r.f} cf={G.cf} th={th} col={col} />
            </div>
            {/* 刻度 */}
            {Array.from({ length: 11 }).map((_, k) => <div key={k} style={{ position: 'absolute', left: x0 - (k % 5 === 0 ? 26 : 16), top: G.bottom - k * (G.tubeH / 10), width: k % 5 === 0 ? 18 : 10, height: 2, background: th.inkDim, opacity: 0.6 }} />)}
            {/* 底座 */}
            <div style={{ position: 'absolute', left: x0 - 12, top: G.bottom - G.e / 2 + 6, width: G.tw + 24, height: G.e + 12, borderRadius: '50%', background: th.bg0, boxShadow: `0 14px 26px ${th.shadow}` }} />
            {/* 液柱 */}
            {fillH > 0.5 ? (
              <>
                <div style={{ position: 'absolute', left: x0 + 5, top: lvlY, width: G.tw - 10, height: fillH, background: `linear-gradient(90deg, rgba(0,0,0,0.32) 0%, rgba(255,255,255,0) 26%, rgba(255,255,255,0.28) 42%, rgba(255,255,255,0) 58%, rgba(0,0,0,0.2) 100%), ${col}`, boxShadow: `0 0 ${(30 + 30 * a).toFixed(0)}px ${col}66` }} />
                <div style={{ position: 'absolute', left: x0 + 5, top: G.bottom - G.e / 2, width: G.tw - 10, height: G.e, borderRadius: '50%', background: col }} />
                <div style={{ position: 'absolute', left: x0 + 5, top: lvlY - G.e / 2 + Math.sin((f + i * 11) / 5) * 1.5, width: G.tw - 10, height: G.e, borderRadius: '50%', background: `linear-gradient(180deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0.1) 100%), ${col}` }} />
                {on && fillH > 40
                  ? [0, 1, 2, 3, 4].map((j) => {
                      const q = (((f - r.f) * 2.4 + j * 41) % fillH) / fillH;
                      return <div key={j} style={{ position: 'absolute', left: x0 + G.tw * (0.25 + 0.12 * j), top: G.bottom - q * fillH, width: 6 + (j % 3) * 2, height: 6 + (j % 3) * 2, borderRadius: '50%', border: '2px solid rgba(255,255,255,0.55)', opacity: 1 - q }} />;
                    })
                  : null}
                {/* 液面指示 */}
                <div style={{ position: 'absolute', left: x0 + G.tw + 8, top: lvlY - 2, width: 30 * ramp(f, r.f + 4, 10), height: 4, background: col }} />
              </>
            ) : null}
            {/* 玻璃管 */}
            <div style={{ position: 'absolute', left: x0, top: G.top, width: G.tw, height: G.tubeH, background: glass, borderLeft: `2px solid ${th.cardLine}`, borderRight: `2px solid ${th.cardLine}` }} />
            <div style={{ position: 'absolute', left: x0, top: G.top - G.e / 2, width: G.tw, height: G.e, borderRadius: '50%', border: `2px solid ${th.cardLine}`, background: th.dark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.5)' }} />
            {/* 标签 */}
            <div style={{ ...nowrap, position: 'absolute', left: G.slot * i + 12, width: G.slot - 24, top: G.bottom + G.e / 2 + 18, textAlign: 'center', fontSize: G.lf, fontWeight: 900, color: on ? th.ink : th.inkDim }}>{r.label}</div>
            <div style={{ position: 'absolute', left: cx - 40 * ramp(f, r.f, 12), top: G.bottom + G.e / 2 + 18 + G.lf * 1.25, width: 80 * ramp(f, r.f, 12), height: 5, borderRadius: 3, background: col }} />
          </div>
        );
      })}
      {s.d.diff && rows.length >= 2 ? (() => {
        const df = s.d.diff;
        const k = pop(f, df.f, 10, 200);
        if (k <= 0) return null;
        const ya = G.bottom - G.tubeH * (Math.abs(rows[0].num) / max);
        const yb = G.bottom - G.tubeH * (Math.abs(rows[1].num) / max);
        const x = G.slot;
        return (
          <div style={{ position: 'absolute', inset: 0, opacity: clamp01(k * 1.4) }}>
            <div style={{ position: 'absolute', left: G.slot * 0.5 + G.tw / 2, top: Math.min(ya, yb), width: x - G.slot * 0.5 - G.tw / 2, height: 0, borderTop: `3px dashed ${th.marker}` }} />
            <div style={{ position: 'absolute', left: x, top: Math.min(ya, yb), width: 0, height: Math.abs(ya - yb), borderLeft: `4px solid ${th.marker}` }} />
            <div style={{ ...nowrap, position: 'absolute', left: x + 14, top: (ya + yb) / 2 - G.lf * 0.6, fontSize: fitFont(df.value, A.type.body * 1.1, G.slot * 0.45), fontWeight: 900, color: th.marker, transform: `scale(${lerp(1.4, 1, k).toFixed(4)})`, transformOrigin: '0% 50%' }}>{df.value}</div>
          </div>
        );
      })() : null}
    </div>
  );
};

// ───────────── 5. verdict 结案卷宗（P2：卷宗 3D 甩落 + 回形针 + 横线稿纸；条目一到站就以涂黑条在场，说到即擦除揭密 + 荧光底，最后盖章；
//                P2.1：行距随条目数自适应、印章紧跟末条、竖屏整块内容在纸面上垂直居中——与 v2_compile.verdict_geom 同式） ─────────────
/** P5.1 结案单最小行距（与 v2_compile.verdict_floor 同式）：条目行高 70 + 间隙；旧版 h2 × 1.9 让 16:9 只放得下 2 条 */
export const verdictFloor = (A: AspectSpec) => Math.max(84, A.type.h2 * 1.45);
export const verdictGeom = (n: number, A: AspectSpec, w: number, h: number, stamp?: string) => {
  const top = 60 + A.type.label * 1.5 + A.type.h2 * 1.4;
  const ih = Math.min(A.type.h2 * 3, Math.max(verdictFloor(A), (h * 0.68 - top - 70) / Math.max(1, n)));
  const last = top + (Math.max(1, n) - 1) * ih + 70;
  const ss = stamp ? fitFont(stamp, A.type.h1 * 0.85, w * 0.72) : 0;
  const sy = stamp ? Math.min(h * 0.8, last + 40 + ss * 0.7) : last;
  const bottom = stamp ? sy + ss * 0.7 : last;
  // P4：纸面高度 = 内容底 + 50（按条目数自适应，不再吃满整格），横竖屏都在格内居中（与 v2_compile.verdict_geom v≥4 同式）
  const ph = Math.min(h, bottom + 50);
  const oy = Math.max(0, (h - ph) * (A.h > A.w ? 0.42 : 0.5));
  return { top, ih, ss, sy, oy, ph };
};
const Verdict: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string }[] = s.d.items || [];
  const t1 = s.f0 ? s.t1 : 0;
  const e = t1 - 8;
  const o = pop(f, e, 14, 140);
  const V = verdictGeom(items.length, A, w, h, s.d.stamp?.text);
  const { top, ih } = V;
  const alt = s.d.alt ? 1 : 0; // P4：相邻 verdict 左右交替（纸面倾角 / 夹子 / 印章位），打破同轮廓
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1800 }}>
      <div style={{ position: 'absolute', left: 0, top: V.oy, width: w, height: V.ph, opacity: clamp01(o * 1.4), transformOrigin: '50% 0%', transform: `translateY(${lerp(-60, 0, o).toFixed(2)}px) rotateX(${(lerp(55, 0, o) + sway(f, 5, 0.6)).toFixed(3)}deg) rotate(${(lerp(alt ? 3 : -3, alt ? 0.5 : -0.4, o) + sway(f, 7, 0.25)).toFixed(3)}deg)` }}>
        <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 8, boxShadow: `0 34px 80px ${th.shadow}`, border: `1px solid ${th.paperLine}`, backgroundImage: `repeating-linear-gradient(180deg, transparent 0 ${(ih - 2).toFixed(1)}px, ${th.paperLine} ${(ih - 2).toFixed(1)}px ${ih.toFixed(1)}px)`, backgroundPosition: `0 ${(top + 70 + (ih - 70) / 2).toFixed(1)}px` }} />
        <div style={{ position: 'absolute', left: 22, top: 0, bottom: 0, width: 3, background: th.danger, opacity: 0.35 }} />
        <div style={{ position: 'absolute', left: alt ? w - 92 : 48, top: -22, width: 44, height: 120, border: '6px solid #9AA0A6', borderRadius: 22, boxShadow: `0 4px 8px ${th.shadow}` }} />
        <div style={{ ...nowrap, position: 'absolute', left: 110, top: 34, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.26em', color: th.paperDim }}>{s.kicker || '结案'}</div>
        <div style={{ ...nowrap, position: 'absolute', left: 40, top: 34 + A.type.label * 1.5, fontSize: fitFont(s.title || '', A.type.h2, w - 80), fontWeight: 900, color: th.paperInk }}>{s.title}</div>
        <div style={{ position: 'absolute', left: 40, right: 40, top: 34 + A.type.label * 1.5 + A.type.h2 * 1.35, height: 3, background: th.paperInk, opacity: 0.6 }} />
        {items.map((it, i) => {
          const y = top + i * ih;
          const on = f >= it.f;
          const k = pop(f, it.f, 11, 180);
          const tf = fitFont(it.text, A.type.h2, w - 80 - 94);
          const tw = vlen(it.text) * tf;
          const wipe = on ? ramp(f, it.f, 12, Easing.inOut(Easing.cubic)) : 0;
          const hl = on ? ramp(f, it.f + 8, 14) : 0;
          const ent = ramp(f, e + 6 + i * 4, 10);
          const x0 = 40 + 94;
          return (
            <div key={i} style={{ position: 'absolute', left: 0, top: y, width: w, height: 70, opacity: ent, transform: `translateX(${lerp(-30, 0, ent).toFixed(2)}px)` }}>
              <div style={{ position: 'absolute', left: 40, top: 0, width: 70, height: 70, borderRadius: 35, background: on ? th.danger : th.paperLine, color: '#fff', fontWeight: 900, fontSize: 38, display: 'flex', alignItems: 'center', justifyContent: 'center', transform: `scale(${(on ? lerp(1.5, 1, k) : 1).toFixed(4)})` }}>{i + 1}</div>
              <div style={{ position: 'absolute', left: x0 - 6, top: (70 - tf) / 2 + tf * 0.45, width: (tw + 12) * hl, height: tf * 0.5, background: th.marker, opacity: 0.45, borderRadius: 4 }} />
              <div style={{ ...nowrap, position: 'absolute', left: x0, top: (70 - tf * 1.12) / 2, fontSize: tf, fontWeight: 900, color: th.paperInk, opacity: on ? 1 : 0 }}>{it.text}</div>
              {wipe < 1 ? <div style={{ position: 'absolute', left: x0 - 6 + (tw + 12) * wipe, top: (70 - tf) / 2 - 4, width: (tw + 12) * (1 - wipe), height: tf + 8, background: '#121212', borderRadius: 3, boxShadow: '0 2px 0 rgba(0,0,0,0.3)' }} /> : null}
            </div>
          );
        })}
        {s.d.stamp && !s.d.slam ? <Stamp f={f} at={s.d.stamp.f} text={s.d.stamp.text} size={V.ss} x={w * (alt ? 0.66 : 0.55)} y={V.sy} th={th} rot={alt ? 5 : -6} /> : null}
      </div>
    </div>
  );
};

// ───────────── 6. checklist 信号闸（P2：每条 = 一张票据，左侧红黄绿灯箱，说到即亮灯 + 扫描光带 + 右侧状态章砸下；票据一到站全部滑入在场） ─────────────
export const checkGeom = (n: number, A: AspectSpec, w: number, h: number) => {
  const y0 = headH(A) + 14;
  const g = 18;
  const rh = Math.min((h - y0 - (n - 1) * g) / n, A.h > A.w ? 300 : 250);
  const used = y0 + n * rh + (n - 1) * g;
  const oy = Math.max(0, (h - used) * 0.5);
  const hw = Math.round(rh * 0.42);
  const sw = Math.round(Math.min(rh * 0.95, 200));
  const tx = 28 + hw + 32;
  return { y0, g, rh, used, oy, hw, sw, tx, tw: w - tx - sw - 28 };
};
const CHECK_STAMP: Record<string, string> = { go: '通过', stop: '红灯', warn: '警惕', info: '复核' };
const Checklist: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string; state: string }[] = s.d.items || [];
  const n = Math.max(1, items.length);
  const G = checkGeom(n, A, w, h);
  const t1 = s.f0 ? s.t1 : 0;
  const hh = G.rh * 0.84;
  const d = Math.min(G.hw * 0.7, hh * 0.27);
  const lights: [string, string][] = [['stop', th.danger], ['warn', th.warn], ['go', th.go]];
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, transform: `translateY(${G.oy.toFixed(1)}px)`, perspective: 1600 }}>
      <Head {...p} />
      {items.map((it, i) => {
        const y = G.y0 + i * (G.rh + G.g);
        const kin = pop(f, t1 - 8 + i * 4, 13, 160);
        const on = f >= it.f;
        const k = pop(f, it.f, 10, 200);
        const nxt = items[i + 1];
        const a = on ? ramp(f, it.f, 8) * (1 - (nxt ? ramp(f, nxt.f, 10) : 0) * 0.8) : 0;
        const col = it.state === 'go' ? th.go : it.state === 'stop' ? th.danger : it.state === 'warn' ? th.warn : th.inkDim;
        const tf = fitFont(it.text, Math.min(A.type.body * 1.5, G.rh * 0.34), G.tw);
        const sweep = on ? ramp(f, it.f, 18, Easing.inOut(Easing.cubic)) : 0;
        const stf = fitFont(CHECK_STAMP[it.state] || '复核', Math.min(A.type.h2, G.rh * 0.3), G.sw - 24);
        return (
          <div key={i} style={{ position: 'absolute', left: 0, top: y, width: w, height: G.rh, opacity: clamp01(kin * 1.6), transformOrigin: '0% 50%', transform: `translateX(${lerp(-140, 0, kin).toFixed(2)}px) skewX(${lerp(-10, 0, kin).toFixed(3)}deg) rotateY(${sway(f, i, 0.8).toFixed(3)}deg) scale(${(1 + 0.025 * a).toFixed(4)})`, zIndex: a > 0.5 ? 2 : 1 }}>
            <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden', background: `linear-gradient(90deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `${a > 0.05 ? 3 : 2}px solid ${a > 0.05 ? col : th.cardLine}`, boxShadow: `0 0 ${(44 * a).toFixed(1)}px ${col}55, 0 22px 50px ${th.shadow}` }}>
              <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 10, background: on ? col : th.cardLine }} />
              {sweep > 0 && sweep < 1 ? <div style={{ position: 'absolute', top: 0, bottom: 0, width: 220, left: lerp(-240, w, sweep), background: `linear-gradient(90deg, rgba(0,0,0,0) 0%, ${col}55 50%, rgba(0,0,0,0) 100%)` }} /> : null}
            </div>
            <div style={{ position: 'absolute', left: w - G.sw - 14, top: 16, bottom: 16, borderLeft: `3px dashed ${th.cardLine}` }} />
            <div style={{ position: 'absolute', left: 28, top: (G.rh - hh) / 2, width: G.hw, height: hh, borderRadius: G.hw / 2, background: th.dark ? '#08080A' : '#26262B', border: `3px solid ${th.cardLine}`, boxShadow: 'inset 0 6px 14px rgba(0,0,0,0.7)' }}>
              {lights.map(([st_, c], j) => {
                const lit = on && it.state === st_;
                return <div key={j} style={{ position: 'absolute', left: (G.hw - 6 - d) / 2, top: hh * (0.17 + j * 0.33) - d / 2 - 3, width: d, height: d, borderRadius: d / 2, background: c, opacity: lit ? 1 : 0.16, boxShadow: lit ? `0 0 ${(18 + 34 * Math.min(1, k)).toFixed(1)}px ${c}, inset 0 0 ${(d * 0.25).toFixed(1)}px rgba(255,255,255,0.7)` : 'none', transform: `scale(${(lit ? lerp(1.3, 1, k) : 1).toFixed(4)})` }} />;
              })}
            </div>
            <div style={{ ...nowrap, position: 'absolute', left: G.tx, top: (G.rh - tf * 1.12) / 2, fontSize: tf, fontWeight: 900, color: th.ink, opacity: on ? 1 : 0.5, transform: `translateX(${(on ? lerp(14, 0, k) : 0).toFixed(2)}px)` }}>{it.text}</div>
            {on ? (
              <Chip f={f} at={it.f + 4} text={CHECK_STAMP[it.state] || '复核'} color={col} size={stf} x={w - G.sw / 2 - 7} y={G.rh / 2} />
            ) : (
              <div style={{ position: 'absolute', left: w - G.sw / 2 - 7 - G.rh * 0.22, top: G.rh / 2 - G.rh * 0.22, width: G.rh * 0.44, height: G.rh * 0.44, borderRadius: '50%', border: `3px dashed ${th.cardLine}`, transform: `rotate(${(f * 2) % 360}deg)` }} />
            )}
          </div>
        );
      })}
    </div>
  );
};

// ───────────── 7. mood 实景氛围（P1：实景/实拍 → 全屏出血慢推；其余 → 图框 = 原图比例，零虚化灰边、标题压在图上不再错位） ─────────────
const Mood: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, false);
  const img: V2Image & { bleed?: boolean } = s.d.img;
  const M = SPEC.mood;
  const e = s.t1 - 8;
  const k = pop(f, e, 14, 120);
  const life = clamp01((f - s.f0) / Math.max(1, s.f1 - s.f0));
  const tin = ramp(f, e + 6, 12);
  const sin = ramp(f, e + 14, 12);
  // P2：标题托底——底部线性压暗 + 左下椭圆暗罩（白字压在浅色楼体 / 白色机身上也有 ≥4.5:1 的对比）
  const scrim = 'radial-gradient(ellipse 75% 70% at 0% 100%, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.38) 45%, rgba(0,0,0,0) 75%), linear-gradient(0deg, rgba(0,0,0,0.78) 0%, rgba(0,0,0,0.5) 24%, rgba(0,0,0,0.12) 48%, rgba(0,0,0,0) 62%)';
  const Caption: React.FC<{ x: number; bottom: number; tw: number }> = ({ x, bottom, tw }) => {
    const tf = fitFont(s.title || '', A.type.h1, tw);
    const sf = s.sub ? fitFont(s.sub, A.type.body * 1.1, tw) : 0;
    const hh = tf * 1.15 + (s.sub ? sf * 1.5 : 0);
    return (
      <div style={{ position: 'absolute', left: x, top: bottom - hh, width: tw }}>
        <div style={{ position: 'absolute', left: 0, top: -18, width: 120 * ramp(f, e + 2, 14), height: 8, borderRadius: 4, background: th.accent }} />
        <div style={{ ...nowrap, position: 'absolute', left: 0, top: 0, fontSize: tf, fontWeight: 900, color: '#FFFFFF', textShadow: '0 4px 22px rgba(0,0,0,0.65)', opacity: tin, transform: `translateY(${lerp(28, 0, tin).toFixed(2)}px)` }}>{s.title}</div>
        {s.sub ? <div style={{ ...nowrap, position: 'absolute', left: 0, top: tf * 1.15 + sf * 0.2, fontSize: sf, fontWeight: 700, color: 'rgba(255,255,255,0.86)', textShadow: '0 3px 16px rgba(0,0,0,0.6)', opacity: sin, transform: `translateY(${lerp(18, 0, sin).toFixed(2)}px)` }}>{s.sub}</div> : null}
      </div>
    );
  };
  if (img.bleed) {
    // 出血板 = 1:1 视口 + bleedMargin（覆盖过场下沉 / 重瞄位移），图片 cover；整段慢推 + 摄影机重瞄提供呼吸
    const ox = A.safe.x + PAD;
    const oy = A.safe.y + PAD;
    const m = M.bleedMargin;
    const inn = innerAt(s, f); // P4：9:16 出血 mood 的内容盒内特写只推照片层（标题不动）
    const kb = (1 + M.push * life) * (inn ? inn.iz : 1);
    return (
      <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
        <div style={{ position: 'absolute', left: -ox - m, top: -oy - m, width: A.w + 2 * m, height: A.h + 2 * m, overflow: 'hidden', opacity: clamp01(k * 1.4) }}>
          <div style={{ position: 'absolute', inset: 0, transform: `scale(${kb.toFixed(4)})`, transformOrigin: '50% 45%' }}>
            <Img src={staticFile(img.src)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
          </div>
          <div style={{ position: 'absolute', inset: 0, background: scrim }} />
        </div>
        <Caption x={0} bottom={h - 8} tw={w * 0.8} />
      </div>
    );
  }
  // 图框 = 原图比例（contain 进内容盒）：整框随段落轻微放大 + 立体悬浮呼吸，不在框内裁切（红线 4）
  const fr = containIn({ x: 0, y: 0, w, h }, img.size);
  const kb = 1 + 0.03 * life;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <FloatCard f={f} seed={`${s.id}:mood`} start={e + 14} A={A} rect={fr} th={th} gain={0.85} radius={10} style={{ position: 'absolute', left: fr.x, top: fr.y, width: fr.w, height: fr.h }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: 10, overflow: 'hidden', boxShadow: `0 30px 70px ${th.shadow}`, opacity: clamp01(k * 1.4), transform: `scale(${(lerp(0.94, 1, k) * kb).toFixed(4)})` }}>
          <Img src={staticFile(img.src)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }} />
          <div style={{ position: 'absolute', inset: 0, background: scrim }} />
        </div>
      </FloatCard>
      <Caption x={fr.x + 32} bottom={fr.y + fr.h - 28} tw={fr.w - 64} />
    </div>
  );
};

// ───────────── 8. evidence 证物取证（透镜推镜 + 荧光笔 / 2.5D 斜切 / 抛落） ─────────────
const lensAt = (f: number, s: StationData, img: V2Image, th: World): LensState => {
  const marks: V2Mark[] = s.d.marks || [];
  const push = s.d.push;
  const E = SPEC.evidence;
  let amt = 0;
  if (push) amt = ramp(f, push.at, E.pushIn, Easing.bezier(0.55, -0.12, 0.25, 1)) * (1 - ramp(f, push.release, E.releaseDur, Easing.inOut(Easing.cubic)));
  const zoom = lerp(1, E.pushZoom, amt);
  let tx = 0.5;
  let ty = 0.5;
  const foc = marks.map((m) => ({ f: m.f, x: m.focus ? m.focus[0] : m.box[0] + m.box[2] / 2, y: m.focus ? m.focus[1] : m.box[1] + m.box[3] / 2 }));
  if (foc.length) {
    tx = foc[0].x;
    ty = foc[0].y;
    for (let i = 1; i < foc.length; i++) {
      const q = ramp(f, foc[i].f, 14, Easing.inOut(Easing.cubic));
      tx = lerp(tx, foc[i].x, q);
      ty = lerp(ty, foc[i].y, q);
    }
  }
  const half = 0.5 / zoom;
  const boxes = marks
    .map((m, i) => {
      const next = marks.find((n, j) => j > i && n.f > m.f);
      const end = next ? next.f : push ? push.release : s.f1 - 10;
      return { box: m.box, wipe: ramp(f, m.f, 10), alpha: f < m.f ? 0 : 0.62 * (1 - ramp(f, end, 6)) };
    })
    .filter((b) => b.alpha > 0.01);
  return {
    cx: Math.max(half, Math.min(1 - half, lerp(0.5, tx, amt))),
    cy: Math.max(half, Math.min(1 - half, lerp(0.5, ty, amt))),
    zoom,
    k: lerp(0, E.pushK, amt),
    vig: (img.dark ? 0.32 : 0.1) * amt,
    boxes,
    ink: th.marker,
    screen: img.dark,
  };
};

const LensImage: React.FC<{ s: StationData; img: V2Image; r: Rect; th: World; f: number }> = ({ s, img, r, th, f }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const lens = useRef<Lens | null>(null);
  const fr = useRef(f);
  fr.current = f;
  const [handle] = useState(() => delayRender(`v2 lens ${img.src}`));
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const im = new Image();
    im.onload = () => {
      try {
        const L = new Lens(ref.current!);
        const k = Math.min(2048 / Math.max(img.size[0], img.size[1]), Math.max(1, (r.w * 1.6) / img.size[0]));
        L.load(im, img.size[0] * k, img.size[1] * k);
        L.draw(lensAt(fr.current, s, img, th));
        lens.current = L;
        setReady(true);
        continueRender(handle);
      } catch (e) {
        cancelRender(e as Error);
      }
    };
    im.onerror = () => cancelRender(new Error(`V2 evidence image missing: ${img.src}`));
    im.src = staticFile(img.src);
    return () => lens.current?.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    if (ready && lens.current) lens.current.draw(lensAt(f, s, img, th));
  }, [f, ready, s, img, th]);
  return <canvas ref={ref} style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, borderRadius: 2 }} />;
};

export const evidenceArea = (s: StationData, A: AspectSpec, n: number): Rect => {
  const { w, h } = contentBox(s, A, n >= 4); // P6-A：4~6 格同屏陈列让出 9:16 右侧交互区（与 v2_compile.evidence_area 同式）
  if (evSide(A, n)) return { x: w * EV_SIDE, y: 0, w: w * (1 - EV_SIDE), h };
  const y0 = headH(A) + 10;
  return { x: 0, y: y0, w, h: h - y0 };
};

const Evidence: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const imgs: V2Image[] = s.d.imgs || [];
  const side = evSide(A, imgs.length);
  const area = evidenceArea(s, A, imgs.length);
  const sheets = sheetRects(imgs.length, area, A, imgs);
  const spots: V2Spot[] | undefined = s.d.spot;
  const variant: string = s.d.variant || 'drop';
  const E = SPEC.evidence;
  let firstBottom = 0;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <Head {...p} reserve={false} width={side ? contentBox(s, A, false).w * EV_SIDE - 30 : undefined} />
      {imgs.map((img, i) => {
        const r = sheets[i];
        const at = s.t1 - 10 + i * 6; // 第二张错峰 6 帧
        const k = pop(f, at, 13, 150);
        const breathe = s.d.marks?.length ? 1 : lerp(1, 1.02, clamp01((f - at) / Math.max(1, s.f1 - at)));
        let tr: string;
        let origin = '50% 0%';
        let op = clamp01(k * 1.5);
        let flipDeg = 0;
        if (variant === 'oblique') {
          // 2.5D 斜切漫游：从强透视的一角沿对角线"滑"过整页，刹车落平（落平后才算全貌，推镜等 enterBy.oblique）
          const q = ramp(f, at, E.enterBy.oblique, Easing.bezier(0.42, 0, 0.18, 1));
          tr = `perspective(1700px) translate3d(${lerp(r.w * 0.16, 0, q).toFixed(2)}px, ${lerp(-r.h * 0.07, 0, q).toFixed(2)}px, 0) rotateY(${lerp(-34, 0, q).toFixed(3)}deg) rotateX(${lerp(14, 0, q).toFixed(3)}deg) rotateZ(${lerp(-4, 0, q).toFixed(3)}deg) scale(${(lerp(1.08, 1, q) * breathe).toFixed(4)})`;
          origin = '28% 50%';
          op = ramp(f, at, 8);
        } else if (variant === 'flip') {
          // 3D 翻转揭晓：卡背（标题）抛落 → 翻面露出证物（弹簧过冲回正），之后才算全貌
          const fl = pop(f, at + 8, 11, 110);
          flipDeg = 180 * (1 - fl);
          tr = `perspective(2000px) translateY(${lerp(-40, 0, k).toFixed(2)}px) rotateY(${flipDeg.toFixed(3)}deg) scale(${breathe.toFixed(4)})`;
          origin = '50% 50%';
        } else {
          tr = `translateY(${lerp(-46, 0, k).toFixed(2)}px) rotate(${lerp(-3, i ? 0.5 : -0.5, k).toFixed(3)}deg) scale(${breathe.toFixed(4)})`;
        }
        const inner = capRect(containIn({ x: E.sheetPad, y: E.sheetPad, w: r.w - 2 * E.sheetPad, h: r.h - 2 * E.sheetPad }, img.size, portrait(A)), img.size, img.cap, portrait(A));
        const sheet = { x: r.x + inner.x - E.sheetPad, y: r.y + inner.y - E.sheetPad, w: inner.w + 2 * E.sheetPad, h: inner.h + 2 * E.sheetPad };
        const useLens = i === 0 && (s.d.marks || []).length > 0;
        const landAt = at + ((E.enterBy as Record<string, number>)[variant] ?? 18);
        const spotFoc = spots ? spotAt(f, spots, i).focus : 0;
        if (i === 0) firstBottom = r.y + inner.y + inner.h + E.sheetPad;
        return (
          <FloatCard
            key={i}
            f={f}
            seed={`${s.id}:ev:${i}`}
            start={landAt}
            A={A}
            rect={sheet}
            th={th}
            quiet={i === 0 ? driftQuiet(s) : undefined}
            gain={imgs.length >= 4 ? 0.72 : 1}
            radius={6}
            style={{ position: 'absolute', left: sheet.x, top: sheet.y, width: sheet.w, height: sheet.h, zIndex: spotFoc > 0.05 ? 4 : 1 }}
          >
            <div style={{ position: 'absolute', inset: 0, opacity: op, transform: tr, transformOrigin: origin, transformStyle: 'preserve-3d' }}>
              <div style={{ position: 'absolute', inset: 0, backfaceVisibility: 'hidden', ...(spots ? spotStyle(spotAt(f, spots, i), th, spotOrigin(sheet, area), sheet) : {}) }}>
                <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, boxShadow: `0 28px 60px ${th.shadow}`, border: `1px solid ${th.paperLine}` }} />
                {useLens ? (
                  <LensImage s={s} img={img} r={{ x: E.sheetPad, y: E.sheetPad, w: inner.w, h: inner.h }} th={th} f={f} />
                ) : (
                  <Img src={staticFile(img.src)} style={{ position: 'absolute', left: E.sheetPad, top: E.sheetPad, width: inner.w, height: inner.h, objectFit: 'contain' }} />
                )}
                {img.badge ? <Badge b={img.badge} f={f} th={th} x={E.sheetPad + SPEC.asset.badge.inset} y={E.sheetPad + SPEC.asset.badge.inset} hi={spotFoc} /> : null}
              </div>
              {variant === 'flip' && flipDeg > 90 ? <CardBack th={th} A={A} title={s.kicker || '证物'} w={sheet.w} h={sheet.h} /> : null}
            </div>
          </FloatCard>
        );
      })}
      <EvidenceNotes {...p} top={firstBottom + 36} />
    </div>
  );
};

/** flip 卡背：只在翻过 90° 之前渲染（避免 WebGL 画布背面穿透） */
const CardBack: React.FC<{ th: World; A: AspectSpec; title: string; w: number; h: number }> = ({ th, A, title, w, h }) => (
  <div style={{ position: 'absolute', inset: 0, transform: 'rotateY(180deg)', backfaceVisibility: 'hidden', borderRadius: 6, overflow: 'hidden', background: th.card, border: `2px solid ${th.accent}`, boxShadow: `0 28px 60px ${th.shadow}` }}>
    <div style={{ position: 'absolute', inset: 0, backgroundImage: `repeating-linear-gradient(45deg, ${th.grid} 0 2px, transparent 2px 26px)` }} />
    <div style={{ ...nowrap, position: 'absolute', left: 0, right: 0, top: h / 2 - A.type.h1 * 0.6, textAlign: 'center', fontFamily: th.sans, fontWeight: 900, fontSize: fitFont(title, A.type.h1, w - 80), color: th.accent, letterSpacing: '0.12em' }}>{title}</div>
    <div style={{ ...nowrap, position: 'absolute', left: 0, right: 0, top: h / 2 + A.type.h1 * 0.6, textAlign: 'center', fontFamily: th.mono, fontSize: A.type.label, color: th.inkDim, letterSpacing: '0.3em' }}>EVIDENCE · 待揭晓</div>
  </div>
);

// ───────────── 9. flow 因果导管（P3：借 bezier-source-converge-merge / draw-svg-trace 的视觉语言——节点卡之字排布在示意底板上，
//   贝塞尔导管逐段描线 + 能量粒子沿管流动；节点一到站全部在场（暗态），说到即点亮 + 端口脉冲环；几何与 v2_compile.flow_geom3 同式） ─────────────
export const flowBadge = (A: AspectSpec) => Math.round(A.type.body * 1.3);
export const flowGeom = (n: number, A: AspectSpec, w: number, h: number) => {
  const land = A.w > A.h;
  const nw = w * (land ? (w > 1200 ? 0.58 : 0.74) : 0.8);
  const indent = w - nw;
  const y0 = headH(A) + 18;
  const avail = h - y0;
  const rh = Math.min(land ? 230 : 260, avail / (n + 0.42 * Math.max(0, n - 1)));
  const g = n > 1 ? Math.min(rh * 0.6, (avail - n * rh) / (n - 1)) : 0;
  const used = n * rh + (n - 1) * g;
  const oy = Math.max(0, (avail - used) * 0.5);
  const port = 56;
  const bd = Math.min(84, rh * 0.5);
  const tw = nw - port - 22 - bd - 22 - 28;
  const node = (i: number): Rect => ({ x: (i % 2) * indent + port, y: y0 + oy + i * (rh + g), w: nw - port, h: rh });
  const portAt = (i: number) => ({ x: (i % 2) * indent + 26, y: y0 + oy + i * (rh + g) + rh / 2 });
  return { y0, rh, g, oy, nw, bd, tw, node, portAt };
};
type Pt = { x: number; y: number };
const bez = (a: Pt, b: Pt, c: Pt, d: Pt, t: number): Pt => {
  const u = 1 - t;
  return { x: u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x, y: u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y };
};
const Flow: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string }[] = s.d.items || [];
  const n = Math.max(1, items.length);
  const G = flowGeom(n, A, w, h);
  const t1 = s.f0 ? s.t1 : 0;
  const board = pop(f, t1 - 10, 14, 150);
  const base = ramp(f, t1 - 6, 18, Easing.inOut(Easing.cubic));
  const segs = items.slice(1).map((it, k) => {
    const a = G.portAt(k);
    const d_ = G.portAt(k + 1);
    const dy = (G.rh + G.g) * 0.55;
    const b = { x: a.x, y: a.y + dy };
    const c = { x: d_.x, y: d_.y - dy };
    return { a, b, c, d: d_, path: `M ${a.x} ${a.y} C ${b.x} ${b.y} ${c.x} ${c.y} ${d_.x} ${d_.y}`, at: it.f };
  });
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, perspective: 1600 }}>
      {/* 示意底板：点阵 + 边框，导管与节点都"装"在板上 */}
      <div style={{ position: 'absolute', left: 0, top: G.y0 - 10, width: w, height: h - G.y0 + 10, borderRadius: 18, overflow: 'hidden', opacity: clamp01(board * 1.4), transform: `scale(${lerp(0.96, 1, board).toFixed(4)})`, background: th.card, border: `2px solid ${th.cardLine}`, boxShadow: `0 30px 70px ${th.shadow}` }}>
        <div style={{ position: 'absolute', inset: 0, backgroundImage: `radial-gradient(${th.cardLine} 2px, transparent 2.5px)`, backgroundSize: '28px 28px', opacity: 0.9 }} />
        <div style={{ ...nowrap, position: 'absolute', right: 22, bottom: 14, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.26em', color: th.inkDim, opacity: 0.7 }}>{`FLOW · ${n} NODES`}</div>
      </div>
      <Head {...p} />
      <svg style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible' }} width={w} height={h}>
        {segs.map((sg, k) => {
          const t = ramp(f, sg.at - 12, 12, Easing.inOut(Easing.cubic));
          const head = t > 0 && t < 1 ? bez(sg.a, sg.b, sg.c, sg.d, t) : null;
          return (
            <g key={k}>
              <path d={sg.path} fill="none" stroke={th.cardLine} strokeWidth={16} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - base} />
              {t > 0 ? <path d={sg.path} fill="none" stroke={th.accent} strokeWidth={26} strokeLinecap="round" opacity={0.2} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t} /> : null}
              {t > 0 ? <path d={sg.path} fill="none" stroke={th.accent} strokeWidth={8} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t} /> : null}
              {head ? <circle cx={head.x} cy={head.y} r={13} fill={th.accent2} opacity={0.95} /> : null}
              {t >= 1
                ? [0, 1, 2, 3, 4].map((j) => {
                    const q = ((f - sg.at) / 26 + j / 5) % 1;
                    const pt = bez(sg.a, sg.b, sg.c, sg.d, q);
                    return <circle key={j} cx={pt.x} cy={pt.y} r={6.5} fill={th.accent2} opacity={Math.sin(Math.PI * q) * 0.95} />;
                  })
                : null}
            </g>
          );
        })}
        {items.map((it, i) => {
          const pt = G.portAt(i);
          const on = f >= it.f;
          const wave = on ? clamp01((f - it.f) / 18) : 0;
          return (
            <g key={`p${i}`} opacity={base}>
              {wave > 0 && wave < 1 ? <circle cx={pt.x} cy={pt.y} r={14 + 46 * wave} fill="none" stroke={th.accent} strokeWidth={6 * (1 - wave)} opacity={1 - wave} /> : null}
              <circle cx={pt.x} cy={pt.y} r={14} fill={on ? th.accent : th.bg0} stroke={on ? th.accent : th.cardLine} strokeWidth={4} />
            </g>
          );
        })}
      </svg>
      {items.map((it, i) => {
        const r = G.node(i);
        const kin = pop(f, t1 - 8 + i * 4, 13, 160);
        const on = f >= it.f;
        const k = pop(f, it.f, 10, 200);
        const nxt = items[i + 1];
        const a = on ? ramp(f, it.f, 8) * (1 - (nxt ? ramp(f, nxt.f, 12) : 0) * 0.8) : 0;
        const last = i === n - 1 && n > 1;
        const dir = i % 2 ? 1 : -1;
        const tf = fitFont(it.text, Math.min(A.type.body * 1.25, G.rh * 0.36), G.tw);
        const energy = on ? ramp(f, it.f, 20, Easing.out(Easing.cubic)) : 0;
        return (
          <div key={i} style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, opacity: clamp01(kin * 1.6), transformOrigin: i % 2 ? '100% 50%' : '0% 50%', transform: `translateX(${lerp(dir * 160, 0, kin).toFixed(2)}px) rotateY(${(lerp(-dir * 28, 0, kin) + sway(f, i, 0.8)).toFixed(3)}deg) scale(${(1 + 0.03 * a + (on ? 0.05 * (1 - k) : 0)).toFixed(4)})`, zIndex: a > 0.5 ? 2 : 1 }}>
            <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden', background: last && on ? `linear-gradient(90deg, ${th.accent}40 0%, ${th.card} 72%)` : `linear-gradient(90deg, ${th.card} 0%, ${th.bg1} 100%)`, border: `${a > 0.05 || (last && on) ? 3 : 2}px solid ${on ? th.accent : th.cardLine}`, boxShadow: `0 0 ${(46 * Math.max(a, last && on ? 0.6 : 0)).toFixed(1)}px ${th.accent}66, 0 22px 50px ${th.shadow}` }}>
              <div style={{ ...nowrap, position: 'absolute', right: 12, top: -r.h * 0.16, fontFamily: th.mono, fontWeight: 900, fontSize: r.h * 1.05, color: 'transparent', WebkitTextStroke: `2px ${th.accent}`, opacity: 0.14 }}>{String(i + 1).padStart(2, '0')}</div>
              <div style={{ position: 'absolute', left: 0, bottom: 0, height: 6, width: `${(100 * energy).toFixed(1)}%`, background: th.accent, boxShadow: `0 0 12px ${th.accent}` }} />
              {/* P4 色块点亮：当前口播节点整卡铺主题色（说完下一句即退回描边态），特写推上去就是一整块亮色主体 */}
              <div style={{ position: 'absolute', inset: 0, background: th.accent, opacity: (0.92 * clamp01((a - 0.25) / 0.6)).toFixed(3) }} />
            </div>
            <div style={{ position: 'absolute', left: 22, top: (r.h - G.bd) / 2, width: G.bd, height: G.bd, borderRadius: G.bd / 2, background: on ? (a > 0.55 ? th.onAccent : th.accent) : 'transparent', border: `3px solid ${a > 0.55 ? th.onAccent : th.accent}`, color: on ? (a > 0.55 ? th.accent : th.onAccent) : th.accent, fontFamily: th.mono, fontWeight: 900, fontSize: G.bd * 0.48, display: 'flex', alignItems: 'center', justifyContent: 'center', transform: `scale(${(on ? lerp(1.4, 1, k) : 1).toFixed(4)})` }}>{last ? '◎' : i + 1}</div>
            <div style={{ ...nowrap, position: 'absolute', left: 22 + G.bd + 22, top: (r.h - tf * 1.12) / 2, fontSize: tf, fontWeight: 900, color: a > 0.55 ? th.onAccent : th.ink, opacity: on ? 1 : 0.5, transform: `translateX(${(on ? lerp(16, 0, k) : 0).toFixed(2)}px)` }}>{it.text}</div>
          </div>
        );
      })}
    </div>
  );
};

// ───────────── 10. burst 多图爆炸飞散 → 聚拢定格核心图（全部 contain 零裁切；核心图聚拢后完整全貌） ─────────────
const Burst: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, false);
  const imgs: V2Image[] = s.d.imgs || [];
  const n = imgs.length;
  const core = Math.min(n - 1, s.d.core || 0);
  const B = SPEC.burst;
  const y0 = headH(A) + 10;
  const cx = w / 2;
  const cy = y0 + (h - y0) / 2;
  const land = A.w > A.h;
  const cw = w * (land ? 0.27 : 0.46);
  const chh = cw * 0.68;
  const fin = containIn({ x: 0, y: y0, w, h: h - y0 }, imgs[core]?.size || [16, 9], !land);
  const ex = ramp(f, s.d.boom, 16, Easing.bezier(0.2, 1.4, 0.4, 1)); // 炸开：过冲
  const gth = ramp(f, s.d.gather, B.gatherDur, Easing.bezier(0.62, -0.22, 0.24, 1)); // 聚拢：先后撤再收
  const enter = ramp(f, s.t1 - 10, 10);
  const wave = f >= s.d.boom ? clamp01((f - s.d.boom) / 18) : 0;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <Head {...p} reserve={false} />
      {wave > 0 && wave < 1 ? (
        <div style={{ position: 'absolute', left: cx - w * 0.6 * wave, top: cy - w * 0.6 * wave, width: w * 1.2 * wave, height: w * 1.2 * wave, borderRadius: '50%', border: `${(10 * (1 - wave)).toFixed(1)}px solid ${th.accent}`, opacity: 1 - wave }} />
      ) : null}
      {[...imgs.keys()].sort((a, b) => (a === core ? 1 : b === core ? -1 : a - b)).map((i) => {
        const img = imgs[i];
        const ang = (-90 + (i * 360) / n + 17) * (Math.PI / 180);
        const rx = (w - cw) * 0.5;
        const ry = (h - y0 - chh) * 0.5;
        const drift = Math.max(0, f - s.d.boom) * 0.0016;
        const ring = { x: cx + Math.cos(ang + drift) * rx - cw / 2, y: cy + Math.sin(ang + drift) * ry - chh / 2, w: cw, h: chh };
        const stack = { x: cx - cw * 0.3 + i * 6, y: cy - chh * 0.3 + i * 4, w: cw * 0.6, h: chh * 0.6 };
        let r = { x: lerp(stack.x, ring.x, ex), y: lerp(stack.y, ring.y, ex), w: lerp(stack.w, ring.w, ex), h: lerp(stack.h, ring.h, ex) };
        let rot = lerp((i % 2 ? 6 : -6), ((i * 37) % 25) - 12, ex);
        let op = enter;
        if (gth > 0) {
          if (i === core) {
            const fr = { x: fin.x - 14, y: fin.y - 14, w: fin.w + 28, h: fin.h + 28 };
            r = { x: lerp(r.x, fr.x, gth), y: lerp(r.y, fr.y, gth), w: lerp(r.w, fr.w, gth), h: lerp(r.h, fr.h, gth) };
            rot = lerp(rot, 0, gth);
          } else {
            r = { x: lerp(r.x, cx - cw * 0.2, gth), y: lerp(r.y, cy - chh * 0.2, gth), w: lerp(r.w, cw * 0.4, gth), h: lerp(r.h, chh * 0.4, gth) };
            op = enter * (1 - clamp01(gth * 1.3));
          }
        }
        if (op <= 0.01) return null;
        const pad = Math.max(6, r.w * 0.025);
        return (
          <div key={i} style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, opacity: op, transform: `rotate(${rot.toFixed(3)}deg)`, zIndex: i === core ? 3 : 1 }}>
            <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, boxShadow: `0 22px 50px ${th.shadow}`, border: `1px solid ${th.paperLine}` }} />
            <Img src={staticFile(img.src)} style={{ position: 'absolute', left: pad, top: pad, width: r.w - 2 * pad, height: r.h - 2 * pad, objectFit: 'contain' }} />
          </div>
        );
      })}
    </div>
  );
};

/** 竖屏 / 3:4 单证物：证物下方把本段口播数字逐条钉上（与 v2_compile 同一行高公式） */
export const evNoteH = (A: AspectSpec) => A.type.num * 0.82 * 1.1 + A.type.body * 1.3 + 40;
const EvidenceNotes: React.FC<P & { top: number }> = ({ s, th, A, f, top }) => {
  const items: { f: number; value: string; label: string }[] = s.d.notes || [];
  if (!items.length) return null;
  const { w } = contentBox(s, A, true);
  const ch = evNoteH(A);
  return (
    <>
      {items.map((it, i) => {
        if (f < it.f) return null;
        const k = pop(f, it.f, 11, 180);
        const vf = fitFont(it.value, A.type.num * 0.82, w - 64);
        const lf = fitFont(it.label, A.type.body, w * 0.55);
        return (
          <div key={i} style={{ position: 'absolute', left: 0, top: top + i * (ch + 20), width: w, height: ch, opacity: clamp01(k * 1.4), transform: `translateX(${lerp(-40, 0, k).toFixed(2)}px)` }}>
            <div style={{ position: 'absolute', inset: 0, background: th.card, border: `2px solid ${th.cardLine}`, borderLeft: `8px solid ${th.accent}`, borderRadius: 14, boxShadow: `0 18px 40px ${th.shadow}` }} />
            <div style={{ ...nowrap, position: 'absolute', left: 32, top: 18, fontSize: lf, fontWeight: 700, color: th.inkDim }}>{it.label}</div>
            <div style={{ ...nowrap, position: 'absolute', left: 32, bottom: 16, fontFamily: th.mono, fontWeight: 800, fontSize: vf, color: th.ink }}>{rollText(f, it.f, ROLL, it.value)}</div>
          </div>
        );
      })}
    </>
  );
};

// ───────────── P4 节奏语法：solo 单点满屏快切 / reverse 倒叙暴击 / 9:16 内容盒内特写 ─────────────
/** 9:16 内容盒内特写（与 v2_compile.inner_at 同式）：keys 的 iz / ix / iy 按 cut 规则插值；无 iz 字段返回 null */
export const innerAt = (s: StationData, f: number) => {
  const K = s.cam?.keys;
  if (!K || !K.length || K[0].iz === undefined) return null;
  let iz = K[0].iz ?? 1;
  let ix = K[0].ix ?? 0;
  let iy = K[0].iy ?? 0;
  for (let j = 1; j < K.length; j++) {
    const dur = K[j].cut ?? SPEC.frame.beatDur;
    let e: number;
    if (dur <= 0) {
      if (f < K[j].f) break;
      e = 1;
    } else {
      const q = (f - (K[j].f - SPEC.frame.beatIn)) / dur;
      if (q <= 0) break;
      const m = Math.min(1, q);
      e = m * m * (3 - 2 * m);
    }
    iz += ((K[j].iz ?? 1) - (K[j - 1].iz ?? 1)) * e;
    ix += ((K[j].ix ?? 0) - (K[j - 1].ix ?? 0)) * e;
    iy += ((K[j].iy ?? 0) - (K[j - 1].iy ?? 0)) * e;
  }
  return { iz, ix, iy };
};

/** solo 几何（与 v2_compile.solo_geom 同式）：标题下整块面板；主体字号 ≤ hero × soloFont、≤ 面板高 42%，宽 ≤ 内容宽 86% */
export const soloGeom = (A: AspectSpec, w: number, h: number) => {
  const y0 = headH(A) + 10;
  const ph = h - y0;
  return { y0, ph, big: Math.min(A.type.hero * SPEC.rhythm.soloFont, ph * 0.42), small: A.type.body * 1.25, bw: w * SPEC.rhythm.soloBw }; // P5.1 与 v2_compile.solo_geom 同式
};
type SoloShot = { f: number; big: string; small?: string; num?: boolean; state?: string; stamp?: boolean; side?: string; img?: boolean | V2Image };
/** solo 图片子画面（面板坐标；与 v2_compile.solo_img_rect 同式）：contain 零裁切 */
export const soloImgRect = (G: { ph: number }, w: number, size: [number, number]) => containIn({ x: w * 0.06, y: 64, w: w * 0.88, h: G.ph - 120 }, size);

/** solo 单点满屏（对标猫学长）：一次只放当前口播对应的 1 个巨型主体，下一句硬切换下一个（7 帧滚定数字 / 闪白 / 下划线扫入）；
 *  到站第一个子画面之前是"标题卡"。面板：网格 + 扫描线 + 幽灵序号 + 角标 + 进度格，保细节密度。 */
const Solo: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const G = soloGeom(A, w, h);
  const shots: SoloShot[] = s.d.solo || [];
  const t1 = s.f0 ? s.t1 : 0;
  let idx = -1;
  shots.forEach((x, j) => {
    if (f >= x.f) idx = j;
  });
  const cur: SoloShot = idx >= 0 ? shots[idx] : { f: t1 - 6, big: s.title || '', small: s.sub || '' };
  const at = cur.f;
  const k = ramp(f, at - 1, 6); // 硬切：子画面第一帧就在场
  const enter = pop(f, t1 - 8, 14, 150);
  const bf = fitFont(cur.big, G.big, G.bw);
  const sf = cur.small ? fitFont(cur.small, G.small, G.bw) : 0;
  // 色块反相：偶数号子画面整块面板铺主题色、主体字用 onAccent（猫学长式色块硬切，亮度大翻转）；印章 / 红绿灯状态保持本色
  const pic: V2Image | null = cur.img ? (typeof cur.img === 'object' ? cur.img : s.d.exhibit || null) : null; // P5.1：挂件 / 本段未上屏对齐图
  const isImg = !!pic;
  const inv = idx >= 0 && idx % 2 === 1 && !cur.stamp && !cur.state && !isImg;
  const col = cur.stamp || cur.state === 'stop' ? th.danger : cur.state === 'go' ? th.go : cur.state === 'warn' ? th.warn : inv ? th.onAccent : th.ink;
  const txt = cur.num ? rollText(f, at, ROLL, cur.big) : cur.big;
  const cy = G.ph * 0.46;
  const flash = f >= at ? Math.exp(-(f - at) / 2.2) : 0;
  const tw = vlen(cur.big) * bf;
  const n = shots.length;
  const ink = th.dark ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.035)';
  const corner = (l: boolean, t: boolean): React.CSSProperties => ({
    position: 'absolute', width: 56, height: 56, [l ? 'left' : 'right']: -6, [t ? 'top' : 'bottom']: -6,
    [l ? 'borderLeft' : 'borderRight']: `6px solid ${th.accent}`, [t ? 'borderTop' : 'borderBottom']: `6px solid ${th.accent}`, borderRadius: 4,
  });
  const bd = Math.max(5, bf * 0.07);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <Head {...p} />
      <div style={{ position: 'absolute', left: 0, top: G.y0, width: w, height: G.ph, opacity: clamp01(enter * 1.4), transform: `scale(${lerp(0.94, 1, enter).toFixed(4)})` }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: 18, background: inv ? th.accent : th.card, border: `2px solid ${inv ? th.accent : th.cardLine}`, boxShadow: `0 30px 70px ${th.shadow}`, overflow: 'hidden' }}>
          <div style={{ position: 'absolute', inset: 0, backgroundImage: `linear-gradient(${th.grid} 2px, transparent 2px), linear-gradient(90deg, ${th.grid} 2px, transparent 2px)`, backgroundSize: '64px 64px' }} />
          <div style={{ position: 'absolute', inset: 0, backgroundImage: `repeating-linear-gradient(180deg, ${ink} 0 2px, rgba(0,0,0,0) 2px 7px)` }} />
          <div style={{ ...nowrap, position: 'absolute', right: 28, bottom: -G.ph * 0.1, fontFamily: th.mono, fontSize: G.ph * 0.7, fontWeight: 900, color: inv ? th.onAccent : th.accent, opacity: inv ? 0.12 : 0.09 }}>{String(Math.max(0, idx + 1)).padStart(2, '0')}</div>
          <div style={{ position: 'absolute', inset: 0, background: th.dark ? '#FFFFFF' : th.accent, opacity: (th.dark ? 0.26 : 0.18) * flash }} />
        </div>
        <div style={corner(true, true)} />
        <div style={corner(false, true)} />
        <div style={corner(true, false)} />
        <div style={corner(false, false)} />
        <div style={{ ...nowrap, position: 'absolute', left: 30, top: 22, fontFamily: th.mono, fontSize: A.type.label, color: th.accent, letterSpacing: '0.22em' }}>{idx >= 0 ? `CUE ${idx + 1}/${n}` : s.kicker || 'CUE'}</div>
        {pic ? (() => {
          const r = soloImgRect(G, w, pic.size);
          const boxR = { x: r.x - 10, y: r.y - 10, w: r.w + 20, h: r.h + 20 };
          return (
            <FloatCard f={f} seed={`${s.id}:solo:${idx}`} start={at + 8} A={A} rect={boxR} th={th} radius={6} style={{ position: 'absolute', left: boxR.x, top: boxR.y, width: boxR.w, height: boxR.h }}>
              <div style={{ position: 'absolute', inset: 0, opacity: clamp01(k * 3), transform: `scale(${lerp(1.05, 1, k).toFixed(4)})` }}>
                <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, boxShadow: `0 24px 60px ${th.shadow}` }} />
                <Img src={staticFile(pic.src)} style={{ position: 'absolute', left: 10, top: 10, width: r.w, height: r.h, objectFit: 'contain' }} />
                {pic.badge ? <Badge b={pic.badge} f={f} th={th} x={10 + SPEC.asset.badge.inset} y={10 + SPEC.asset.badge.inset} /> : null}
              </div>
            </FloatCard>
          );
        })() : null}
        {!isImg ? <div style={{ position: 'absolute', left: 0, width: w, top: cy - bf * 0.62, textAlign: 'center', opacity: clamp01(k * 3), transform: `scale(${lerp(1.16, 1, k).toFixed(4)})` }}>
          <div style={{ ...nowrap, display: 'inline-block', fontSize: bf, fontWeight: 900, color: col, letterSpacing: '-0.01em', textShadow: `0 10px 34px ${th.shadow}`, ...(cur.stamp ? { border: `${bd.toFixed(1)}px solid ${th.danger}`, borderRadius: bf * 0.12, padding: `${(bf * 0.12).toFixed(1)}px ${(bf * 0.3).toFixed(1)}px`, transform: 'rotate(-5deg)' } : {}) }}>{txt}</div>
        </div> : null}
        {!cur.stamp && !isImg ? <div style={{ position: 'absolute', left: (w - tw) / 2, top: cy + bf * 0.66, width: tw * ramp(f, at + 3, 10), height: 10, borderRadius: 5, background: inv ? th.onAccent : th.accent }} /> : null}
        {cur.small && !isImg ? <div style={{ ...nowrap, position: 'absolute', left: 0, width: w, top: cy + bf * 0.66 + 34, textAlign: 'center', fontSize: sf, fontWeight: 800, color: cur.state ? col : inv ? th.onAccent : th.inkDim, opacity: ramp(f, at + 4, 8) }}>{cur.small}</div> : null}
        <div style={{ position: 'absolute', left: 0, width: w, bottom: 26, display: 'flex', justifyContent: 'center', gap: 10 }}>
          {shots.map((_, j) => (
            <div key={j} style={{ width: 44, height: 8, borderRadius: 4, background: j <= idx ? th.accent : th.cardLine }} />
          ))}
        </div>
      </div>
    </div>
  );
};

/** reverse 倒叙暴击：到站先砸定性印章 / 无数字主结论（巨型 + 暗罩），停 slamHold 帧后缩飞到落点（verdict = 印章位，其它 = 右上角），条目再按字幕 cue 揭晓 */
const SlamFx: React.FC<P> = ({ s, th, A, f }) => {
  const sl = s.d.slam;
  if (!sl || f < sl.f - 3) return null;
  const [bx, by, bw, bh] = sl.box as number[];
  const [tx, ty, ts] = sl.to as number[];
  const fly = ramp(f, sl.fly ?? sl.until, SPEC.shot.slamFly, Easing.inOut(Easing.cubic)); // P5.1：相机拉回中景后再缩飞（特写里飞会冲出画框）
  const sm = slam(f, sl.f);
  const size = lerp(sl.font, ts, fly);
  const cap = Math.min(Math.max(1, (contentBox(s, A, true).w * 0.98) / (bw * 1.06)), sl.maxSc ?? 99); // 砸章冲击过冲（1.9× → 1×）不出内容盒，也不出特写画框（maxSc）
  const scrim = (1 - fly) * clamp01((f - sl.f + 3) / 5);
  return (
    <>
      {scrim > 0.01 ? <div style={{ position: 'absolute', inset: -20, borderRadius: 16, background: th.bg0, opacity: 0.62 * scrim }} /> : null}
      <div style={{ position: 'absolute', left: lerp(bx + bw / 2, tx, fly), top: lerp(by + bh / 2, ty, fly), transform: `translate(-50%,-50%) rotate(${(lerp(-4, -8, fly) + sm.rot).toFixed(2)}deg) scale(${(fly > 0 ? 1 : Math.min(sm.sc, cap)).toFixed(4)})`, opacity: sm.o, zIndex: 8 }}>
        <div style={{ ...nowrap, padding: `${(size * 0.16).toFixed(1)}px ${(size * 0.4).toFixed(1)}px`, border: `${Math.max(5, size * 0.07).toFixed(1)}px solid ${th.danger}`, borderRadius: size * 0.12, color: th.danger, fontFamily: th.sans, fontWeight: 900, fontSize: size, letterSpacing: '0.06em', background: th.dark ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.82)', boxShadow: `0 0 ${(40 * (1 - fly)).toFixed(1)}px ${th.danger}` }}>{sl.text}</div>
      </div>
    </>
  );
};

export const PRIMS: Record<string, React.FC<P>> = {
  chapter: Chapter, notes: Notes, contrast: Contrast, bars: Bars, verdict: Verdict, checklist: Checklist, mood: Mood, evidence: Evidence, flow: Flow, burst: Burst,
};

/** P1 证物挂件：纯文字站点旁钉一张口播点名的证物（整图 contain、零裁切、不做鱼眼），3D 斜切滑入 → 落定后缓慢回正 + 慢推；
 *  本站每个条目 / 印章落座时轻微"顶一下"（句级响应），一次性扫光。 */
const Exhibit: React.FC<P> = ({ s, th, A, f }) => {
  const img: V2Image & { f: number } = s.d.exhibit;
  const r = exhibitArea(s, A);
  const sp = SPEC.evidence.sheetPad;
  const inner = containIn({ x: r.x + sp, y: r.y + sp, w: r.w - 2 * sp, h: r.h - 2 * sp }, img.size);
  const sheet = { x: inner.x - sp, y: inner.y - sp, w: inner.w + 2 * sp, h: inner.h + 2 * sp };
  const at = img.f;
  const k = ramp(f, at, X.enter, Easing.bezier(0.2, 0.9, 0.25, 1));
  if (k <= 0) return null;
  const life = clamp01((f - at - X.enter) / Math.max(1, s.f1 - at - X.enter));
  const evs: number[] = [
    ...((s.d.items || []) as { f: number }[]).map((x) => x.f),
    ...((s.d.rows || []) as { f: number }[]).map((x) => x.f),
    ...['left', 'right', 'stamp', 'diff'].filter((key) => s.d[key]).map((key) => s.d[key].f as number),
  ];
  const bump = evs.reduce((a, e) => a + (f >= e ? X.bump * Math.exp(-(f - e) / 5) : 0), 0);
  const land = A.w > A.h;
  const exhEnv = smooth01((f - at - X.enter) / 20);
  const exhBob = 4.5 * exhEnv * Math.sin((f - at - X.enter) / 28);
  const exhTilt = 1.6 * exhEnv * Math.sin((f - at - X.enter) / 36);
  const ry = lerp(X.tilt[0], X.tilt[1], k) + (X.tilt[2] - X.tilt[1]) * life + exhTilt;
  const sc = lerp(0.88, 1, k) * (1 + 0.03 * life) * (1 + bump);
  const sweep = ramp(f, at + 12, 30, Easing.inOut(Easing.cubic));
  return (
    <div style={{ position: 'absolute', left: sheet.x, top: sheet.y, width: sheet.w, height: sheet.h, opacity: clamp01(k * 1.6), transform: `perspective(1600px) translate3d(${lerp(land ? r.w * 0.28 : 0, 0, k).toFixed(2)}px, ${(lerp(land ? 0 : -r.h * 0.2, 0, k) + exhBob).toFixed(2)}px, 0) rotateY(${(land ? ry : exhTilt * 0.6).toFixed(3)}deg) rotateX(${(land ? exhTilt * 0.8 : -ry * 0.5).toFixed(3)}deg) rotateZ(${lerp(4, 0.8, k).toFixed(3)}deg) scale(${sc.toFixed(4)})`, transformOrigin: land ? '100% 50%' : '50% 0%' }}>
      <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, boxShadow: `0 34px 70px ${th.shadow}, 0 0 0 1px ${th.paperLine}` }} />
      <Img src={staticFile(img.src)} style={{ position: 'absolute', left: sp, top: sp, width: inner.w, height: inner.h, objectFit: 'contain' }} />
      {(img as V2Image).badge ? <Badge b={(img as V2Image).badge as V2Badge} f={f} th={th} x={sp + SPEC.asset.badge.inset} y={sp + SPEC.asset.badge.inset} /> : null}
      {sweep > 0 && sweep < 1 ? (
        <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', borderRadius: 6, pointerEvents: 'none' }}>
          <div style={{ position: 'absolute', top: '-30%', height: '160%', width: '22%', left: `${lerp(-30, 120, sweep).toFixed(2)}%`, transform: 'rotate(14deg)', background: 'linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.28) 50%, rgba(255,255,255,0) 100%)' }} />
        </div>
      ) : null}
      <div style={{ position: 'absolute', left: '50%', top: -14, width: 120, height: 30, marginLeft: -60, background: th.accent, opacity: 0.85, transform: 'rotate(-3deg)', borderRadius: 3, boxShadow: `0 4px 10px ${th.shadow}` }} />
    </div>
  );
};

export const StationView: React.FC<{ s: StationData; th: World; A: AspectSpec; pluginBody?: React.FC<P> }> = ({ s, th: th0, A, pluginBody }) => {
  const f = useCurrentFrame();
  const th = toneWorld(th0, s.tone); // P4 章节色温
  const solo = s.rhythm === 'solo' && !!s.d?.solo;
  const C = solo ? Solo : pluginBody || PRIMS[s.prim] || Chapter; // P6-0：pluginBody = 插件宿主（plugins/_core/Host.tsx），未接管时为 undefined
  const ex = hasExhibit(s) && !solo;
  const dy = exhibitDy(s, A);
  const cb = contentBox(s, A, false); // 挂件时包裹层只占文字区（verdict 纸面等 inset:0 背景不会铺到挂件底下）
  const W = s.rect.w - 2 * PAD;
  const H = s.rect.h - 2 * PAD;
  // P6-A 全局微呼吸（plugins.drift.builtin）：只给内置原语站点、落定后（t1 + 入场）才淡入；推镜期平滑归零；9:16 靠交互区关闭。
  // 插件站点由插件自己决定漂移（pluginBody 存在时不包）。整块内容盒半径大 → drift 自动压幅，文字位移 ≤ maxPxPerFrame。
  const breathe = SPEC.plugins.drift.builtin && !pluginBody;
  const wrap = (node: React.ReactNode) =>
    breathe ? (
      <Drift f={f} o={{ seed: `${s.id}:builtin`, R: Math.hypot(W, H) / 2, start: s.t1 + 24, quiet: driftQuiet(s), on: driftAllowed(A, { x: 0, y: 0, w: W - A.rightReserve, h: H }) }} style={{ position: 'absolute', left: 0, top: 0, width: W, height: H }}>
        {node}
      </Drift>
    ) : (
      node
    );
  const body0 = (
    <>
      <div style={{ position: 'absolute', left: 0, top: dy, width: ex && A.w > A.h ? cb.w : '100%', height: cb.h }}>
        <C s={s} th={th} A={A} f={f} />
        {s.rhythm === 'reverse' ? <SlamFx s={s} th={th} A={A} f={f} /> : null}
      </div>
      {ex ? <Exhibit s={s} th={th} A={A} f={f} /> : null}
    </>
  );
  const body = wrap(body0);
  // P4 9:16 内容盒内特写：相机保持中景，站点内容在自身内容盒（右缘 = 交互区左缘之内）里裁切放大，特写与文字永不进交互区；出血 mood 只推照片层（见 Mood）
  const inn = s.prim === 'mood' && s.d?.img?.bleed ? null : innerAt(s, f);
  if (inn && inn.iz > 1.001) {
    const bw = W - A.rightReserve;
    const tx = Math.min(0, Math.max(bw * (1 - inn.iz), bw / 2 - inn.ix * inn.iz));
    const ty = Math.min(0, Math.max(H * (1 - inn.iz), H / 2 - inn.iy * inn.iz));
    return (
      <div style={{ position: 'absolute', left: s.rect.x + PAD, top: s.rect.y + PAD, width: bw, height: H, overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, width: W, height: H, transformOrigin: '0 0', transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${inn.iz.toFixed(4)})` }}>{body}</div>
      </div>
    );
  }
  return <div style={{ position: 'absolute', left: s.rect.x + PAD, top: s.rect.y + PAD, width: W, height: H }}>{body}</div>;
};
