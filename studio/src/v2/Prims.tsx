// V2 世界内原语（首批 8 个）：evidence / notes / contrast / bars / verdict / chapter / checklist / mood
// 规则：① 只读 World token（主题解耦）；② 几何全部来自 v2_spec.json + 本文件的盒子公式，
// pipeline/v2_compile.py 用同一套公式做"字放不下 / 交互区 / 红线 4"门禁——改这里必须同步改那里；
// ③ 每个数字、每条高亮都由编译器按字幕逐字时间轴给出帧号，原语只负责"在那一帧做出动作"。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Easing, Img, cancelRender, continueRender, delayRender, staticFile, useCurrentFrame } from 'remotion';
import SPEC from './v2_spec.json';
import { World } from './theme';
import { Lens, LensState } from './Lens';
import { Rect, clamp01, grow, lerp, pop, ramp, rollText, slam } from './world';

export type AspectKey = '16:9' | '9:16' | '3:4';
export type AspectSpec = (typeof SPEC.aspects)['16:9'];
export type V2Image = { src: string; size: [number, number]; dark: boolean; keep?: number[][] };
export type V2Mark = { f: number; box: [number, number, number, number]; focus?: [number, number] };
export type StationData = {
  id: string; seg: string; prim: string;
  f0: number; f1: number; t0: number; t1: number;
  page: number; pageTurn: boolean; rect: Rect;
  title?: string; kicker?: string; sub?: string;
  d: any;
};
type P = { s: StationData; th: World; A: AspectSpec; f: number };

// ───────────── 与 v2_compile.py 一一对应的盒子公式 ─────────────
export const vlen = (t: string) => Array.from(t || '').reduce((a, ch) => a + (ch.charCodeAt(0) < 0x2e80 ? 0.58 : 1), 0);
export const fitFont = (t: string, base: number, boxW: number) => Math.min(base, boxW / Math.max(1, vlen(t) * 1.02));
const PAD = SPEC.pad;
export const contentBox = (s: StationData, A: AspectSpec, reserve: boolean) => ({ w: s.rect.w - 2 * PAD - (reserve ? A.rightReserve : 0), h: s.rect.h - 2 * PAD });
export const headH = (A: AspectSpec) => Math.round(A.type.label * 1.4 + A.type.h2 * 1.25 + 18);
const portrait = (A: AspectSpec) => A.h > A.w;
/** 竖屏：文字类原语整体（标题 + 内容块）下移到视觉重心，避免全部挤在上三分之一 */
const settleY = (A: AspectSpec, h: number, used: number) => Math.max(0, (h - used) * (portrait(A) ? 0.38 : 0.3));
export const notesCols = (n: number, A: AspectSpec) => (A.w > A.h ? (n <= 3 ? n : n === 4 ? 2 : 3) : A.h / A.w > 1.5 ? 1 : n <= 2 ? 1 : 2);
export const sheetRects = (n: number, area: Rect, A: AspectSpec): Rect[] => {
  if (n < 2) return [area];
  const g = 32;
  return A.w > A.h
    ? [{ ...area, w: (area.w - g) / 2 }, { ...area, x: area.x + (area.w + g) / 2, w: (area.w - g) / 2 }]
    : [{ ...area, h: (area.h - g) / 2 }, { ...area, y: area.y + (area.h + g) / 2, h: (area.h - g) / 2 }];
};
export const containIn = (r: Rect, size: [number, number], top = false): Rect => {
  const k = Math.min(r.w / size[0], r.h / size[1]);
  const w = size[0] * k;
  const h = size[1] * k;
  return { x: r.x + (r.w - w) / 2, y: top ? r.y : r.y + (r.h - h) / 2, w, h };
};
/** 横屏单证物：标题收进左栏，证物吃满整个内容高度（与 v2_compile.evidence_area 同一公式） */
export const EV_SIDE = 0.25;
export const evSide = (A: AspectSpec, n: number) => A.w > A.h && n === 1;

// ───────────── 公共小件 ─────────────
const nowrap: React.CSSProperties = { whiteSpace: 'nowrap', lineHeight: 1.12 };

const Head: React.FC<P & { reserve?: boolean; width?: number }> = ({ s, th, A, f, reserve = true, width }) => {
  const w = width ?? contentBox(s, A, reserve).w;
  const e = s.t1 - 6;
  const k = pop(f, e, 14, 150);
  const line = ramp(f, e + 6, 16);
  const tf = fitFont(s.title || '', A.type.h2, w);
  return (
    <div style={{ position: 'absolute', left: 0, top: 0, width: w, fontFamily: th.sans }}>
      {s.kicker ? (
        <div style={{ ...nowrap, position: 'absolute', top: 0, fontFamily: th.mono, fontSize: A.type.label, color: th.accent, letterSpacing: '0.18em', opacity: ramp(f, e, 8) }}>{s.kicker}</div>
      ) : null}
      <div style={{ ...nowrap, position: 'absolute', top: A.type.label * 1.4, fontSize: tf, fontWeight: 900, color: th.ink, opacity: clamp01(k * 1.3), transform: `translateY(${lerp(24, 0, k).toFixed(2)}px)` }}>{s.title}</div>
      <div style={{ position: 'absolute', top: A.type.label * 1.4 + A.type.h2 * 1.2, width: Math.min(w * 0.42, 360) * line, height: 6, borderRadius: 3, background: th.accent }} />
    </div>
  );
};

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

// ───────────── 1. chapter 大字钩子 / 章节锚点 ─────────────
const Chapter: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const e = s.t1 - 8;
  const tf = fitFont(s.title || '', A.type.hero, w);
  const sf = fitFont(s.sub || '', A.type.body * 1.15, w);
  const k = pop(f, e, 13, 140);
  const ty = h * 0.34;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      {s.kicker ? <div style={{ ...nowrap, position: 'absolute', top: ty - A.type.label * 2.2, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.28em', color: th.accent, opacity: ramp(f, e - 4, 10) }}>{s.kicker}</div> : null}
      <div style={{ ...nowrap, position: 'absolute', top: ty, fontSize: tf, fontWeight: 900, color: th.ink, opacity: clamp01(k * 1.4), transform: `translateY(${lerp(50, 0, k).toFixed(2)}px) scale(${lerp(0.94, 1, k).toFixed(4)})`, transformOrigin: '0 50%' }}>{s.title}</div>
      <div style={{ position: 'absolute', top: ty + tf * 1.22, height: 10, width: Math.min(w, vlen(s.title || '') * tf) * ramp(f, e + 6, 18), background: th.accent, borderRadius: 5 }} />
      {s.sub ? <div style={{ ...nowrap, position: 'absolute', top: ty + tf * 1.22 + 40, fontSize: sf, fontWeight: 700, color: th.inkDim, opacity: ramp(f, e + 12, 12), transform: `translateY(${lerp(16, 0, ramp(f, e + 12, 14)).toFixed(2)}px)` }}>{s.sub}</div> : null}
      {s.d?.stamp ? <Stamp f={f} at={s.d.stamp.f} text={s.d.stamp.text} size={A.type.h2} x={w * 0.72} y={ty - A.type.label * 3} th={th} /> : null}
    </div>
  );
};

// ───────────── 2. notes 便签累加（数字跟口播逐条落座） ─────────────
const Notes: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; value: string; label: string }[] = s.d?.items || [];
  const n = Math.max(1, items.length);
  const cols = notesCols(n, A);
  const rows = Math.ceil(n / cols);
  const g = 28;
  const y0 = headH(A) + 10;
  const cw = (w - (cols - 1) * g) / cols;
  const ch = Math.min((h - y0 - (rows - 1) * g) / rows, A.type.num * 1.15 + A.type.body * 1.4 + 56);
  const oy = settleY(A, h, y0 + rows * ch + (rows - 1) * g);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, transform: `translateY(${oy.toFixed(1)}px)` }}>
      <Head {...p} />
      {items.map((it, i) => {
        const r = { x: (i % cols) * (cw + g), y: y0 + Math.floor(i / cols) * (ch + g), w: cw, h: ch };
        const on = f >= it.f;
        const k = pop(f, it.f, 11, 180);
        const lab = pop(f, it.f + 4, 14, 160);
        const vf = fitFont(it.value, A.type.num, cw - 64);
        const lf = fitFont(it.label, A.type.body, cw - 64);
        return (
          <div key={i} style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h }}>
            {/* 预备：未说到前留虚线槽位，观众预期"还有下一条" */}
            <div style={{ position: 'absolute', inset: 0, border: `2px dashed ${th.cardLine}`, borderRadius: 14, opacity: on ? 0 : ramp(f, s.t1, 10) * 0.9 }} />
            {on ? (
              <div style={{ position: 'absolute', inset: 0, transform: `scale(${lerp(0.6, 1, k).toFixed(4)})`, transformOrigin: '0% 50%', opacity: clamp01(k * 1.4) }}>
                <div style={{ position: 'absolute', inset: 0, background: th.card, border: `2px solid ${th.cardLine}`, borderLeft: `8px solid ${th.accent}`, borderRadius: 14, boxShadow: `0 20px 44px ${th.shadow}` }} />
                <div style={{ ...nowrap, position: 'absolute', left: 32, top: 22, fontSize: lf, fontWeight: 700, color: th.inkDim, opacity: lab }}>{it.label}</div>
                <div style={{ ...nowrap, position: 'absolute', left: 32, bottom: 20, fontFamily: th.mono, fontVariantNumeric: 'tabular-nums', fontWeight: 800, fontSize: vf, color: th.ink }}>{rollText(f, it.f, 18, it.value)}</div>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

// ───────────── 3. contrast 反差暴击 ─────────────
const Contrast: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const L = s.d.left;
  const R = s.d.right;
  const y0 = headH(A) + 10;
  const g = 48;
  const side = !portrait(A);
  const pw = side ? (w - g) / 2 : w;
  const cap = A.type.num * 1.15 + A.type.body * 1.1 * 1.6 + 120;
  const ph = Math.min(cap, side ? h - y0 : (h - y0 - g) / 2);
  const oy = side ? Math.max(0, (h - y0 - ph) * 0.35) : settleY(A, h, y0 + 2 * ph + g);
  const rr: Rect = side ? { x: pw + g, y: y0, w: pw, h: ph } : { x: 0, y: y0 + ph + g, w: pw, h: ph };
  const lk = pop(f, L.f, 12, 160);
  const rk = pop(f, R.f, 10, 190);
  const crack = ramp(f, R.f - 2, 10);
  const punch = f >= R.f ? 1 + 0.12 * Math.exp(-(f - R.f) / 5) * Math.cos((f - R.f) / 2.2) : 1;
  const lvf = fitFont(L.value, A.type.num, pw - 64);
  const rvf = fitFont(R.value, A.type.num * 1.15, pw - 64);
  const lab = (t: string) => fitFont(t, A.type.body * 1.1, pw - 64);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <Head {...p} />
      <div style={{ position: 'absolute', inset: 0, transform: `translateY(${oy.toFixed(1)}px)` }}>
      <Card th={th} r={{ x: 0, y: y0, w: pw, h: ph }} style={{ opacity: clamp01(lk * 1.4), transform: `translateY(${lerp(30, 0, lk).toFixed(2)}px)` }}>
        <div style={{ ...nowrap, position: 'absolute', left: 32, top: 26, fontSize: lab(L.label), fontWeight: 800, color: th.inkDim }}>{L.label}</div>
        <div style={{ ...nowrap, position: 'absolute', left: 32, bottom: 30, fontFamily: th.mono, fontWeight: 900, fontSize: lvf, color: th.ink, opacity: 0.86 }}>{L.value}</div>
      </Card>
      {/* 裂缝：真相砸下的瞬间 */}
      <svg style={{ position: 'absolute', left: side ? pw : 0, top: side ? y0 : y0 + ph, overflow: 'visible' }} width={side ? g : w} height={side ? ph : g}>
        <path d={side ? `M ${g * 0.7} 0 L ${g * 0.3} ${ph * 0.42} L ${g * 0.65} ${ph * 0.56} L ${g * 0.25} ${ph}` : `M 0 ${g * 0.7} L ${w * 0.42} ${g * 0.3} L ${w * 0.56} ${g * 0.65} L ${w} ${g * 0.25}`} fill="none" stroke={th.danger} strokeWidth={6} strokeLinejoin="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - crack} />
      </svg>
      {f >= R.f - 2 ? (
        <Card th={th} r={rr} style={{ opacity: clamp01(rk * 1.5), transform: `translateX(${lerp(side ? 40 : 0, 0, rk).toFixed(2)}px) translateY(${lerp(side ? 0 : 40, 0, rk).toFixed(2)}px)` }}>
          <div style={{ position: 'absolute', inset: 0, borderRadius: 14, border: `3px solid ${th.danger}`, opacity: 0.85 }} />
          <div style={{ ...nowrap, position: 'absolute', left: 32, top: 26, fontSize: lab(R.label), fontWeight: 900, color: th.danger }}>{R.label}</div>
          <div style={{ ...nowrap, position: 'absolute', left: 32, bottom: 28, fontFamily: th.mono, fontWeight: 900, fontSize: rvf, color: th.danger, transform: `scale(${punch.toFixed(4)})`, transformOrigin: '0% 50%' }}>{rollText(f, R.f, 20, R.value)}</div>
        </Card>
      ) : null}
      </div>
    </div>
  );
};

// ───────────── 4. bars 对比柱 ─────────────
const Bars: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w } = contentBox(s, A, true);
  const rows: { f: number; label: string; value: string; num: number; tone: string }[] = s.d.rows || [];
  const max = Math.max(1e-9, ...rows.map((r) => Math.abs(r.num)));
  const y0 = headH(A) + 26;
  const rowH = A.type.body * 1.3 + 14 + A.type.body * 0.8 + 36;
  const oy = settleY(A, contentBox(s, A, true).h, y0 + rows.length * rowH + (s.d.diff ? A.type.body * 2 : 0));
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, transform: `translateY(${oy.toFixed(1)}px)` }}>
      <Head {...p} />
      {rows.map((r, i) => {
        const y = y0 + i * rowH;
        const gw = Math.max(0, grow(f, r.f));
        const col = i === 0 ? th.accent : th.inkDim;
        const lf = fitFont(r.label, A.type.body, w * 0.6);
        const vf = fitFont(r.value, A.type.body * 1.1, w * 0.38);
        return (
          <div key={i} style={{ position: 'absolute', left: 0, top: y, width: w, opacity: ramp(f, r.f - 4, 8) }}>
            <div style={{ ...nowrap, position: 'absolute', left: 0, top: 0, fontSize: lf, fontWeight: 800, color: th.ink }}>{r.label}</div>
            <div style={{ ...nowrap, position: 'absolute', right: 0, top: 0, fontFamily: th.mono, fontSize: vf, fontWeight: 900, color: i === 0 ? th.accent : th.ink }}>{rollText(f, r.f, 18, r.value)}</div>
            <div style={{ position: 'absolute', left: 0, top: A.type.body * 1.3 + 14, width: w * (Math.abs(r.num) / max) * gw, height: A.type.body * 0.8, background: col, borderRadius: 6, boxShadow: `0 0 22px ${col}55` }} />
          </div>
        );
      })}
      {s.d.diff && rows.length >= 2 ? (() => {
        const df = s.d.diff;
        const k = pop(f, df.f, 10, 200);
        const a = Math.abs(rows[0].num) / max;
        const b = Math.abs(rows[1].num) / max;
        const x = w * Math.min(a, b);
        const y = y0 + (a >= b ? 1 : 0) * rowH + A.type.body * 1.3 + 8;
        return k > 0 ? (
          <div style={{ position: 'absolute', left: x + 4, top: y, width: Math.max(24, w * Math.abs(a - b) - 4), height: A.type.body * 0.8 + 12, border: `3px dashed ${th.marker}`, borderRadius: 6, opacity: clamp01(k * 1.4), transform: `scale(${lerp(1.5, 1, k).toFixed(4)})` }}>
            <div style={{ ...nowrap, position: 'absolute', right: 0, top: A.type.body * 0.8 + 24, fontSize: fitFont(df.value, A.type.body * 1.1, w * 0.6), fontWeight: 900, color: th.marker }}>{df.value}</div>
          </div>
        ) : null;
      })() : null}
    </div>
  );
};

// ───────────── 5. verdict 结案印章 ─────────────
const Verdict: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string }[] = s.d.items || [];
  const e = s.t1 - 8;
  const o = pop(f, e, 14, 140);
  const ih = A.type.h2 * 1.9;
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, opacity: clamp01(o * 1.4), transform: `translateY(${lerp(-40, 0, o).toFixed(2)}px) rotate(${lerp(-2, -0.4, o).toFixed(3)}deg)` }}>
      <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 8, boxShadow: `0 30px 70px ${th.shadow}`, border: `1px solid ${th.paperLine}` }} />
      <div style={{ ...nowrap, position: 'absolute', left: 40, top: 34, fontFamily: th.mono, fontSize: A.type.label, letterSpacing: '0.26em', color: th.paperDim }}>{s.kicker || '结案'}</div>
      <div style={{ ...nowrap, position: 'absolute', left: 40, top: 34 + A.type.label * 1.5, fontSize: fitFont(s.title || '', A.type.h2, w - 80), fontWeight: 900, color: th.paperInk }}>{s.title}</div>
      <div style={{ position: 'absolute', left: 40, right: 40, top: 34 + A.type.label * 1.5 + A.type.h2 * 1.35, height: 3, background: th.paperLine }} />
      {items.map((it, i) => {
        const k = pop(f, it.f, 11, 180);
        if (k <= 0) return null;
        return (
          <div key={i} style={{ position: 'absolute', left: 40, top: 60 + A.type.label * 1.5 + A.type.h2 * 1.4 + i * ih, display: 'flex', alignItems: 'center', gap: 24, opacity: clamp01(k * 1.5), transform: `translateX(${lerp(-50, 0, k).toFixed(2)}px)` }}>
            <div style={{ width: 70, height: 70, flex: '0 0 70px', borderRadius: 35, background: th.danger, color: '#fff', fontWeight: 900, fontSize: 38, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{i + 1}</div>
            <div style={{ ...nowrap, fontSize: fitFont(it.text, A.type.h2, w - 80 - 94), fontWeight: 900, color: th.paperInk }}>{it.text}</div>
          </div>
        );
      })}
      {s.d.stamp ? <Stamp f={f} at={s.d.stamp.f} text={s.d.stamp.text} size={fitFont(s.d.stamp.text, A.type.h1 * 0.85, w * 0.72)} x={w * 0.55} y={h * 0.8} th={th} rot={-6} /> : null}
    </div>
  );
};

// ───────────── 6. checklist 条件红绿灯 ─────────────
const Checklist: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string; state: string }[] = s.d.items || [];
  const n = Math.max(1, items.length);
  const y0 = headH(A) + 16;
  const rowH = Math.min((h - y0 - (n - 1) * 18) / n, A.type.body * 2.4);
  const lamp = Math.min(rowH * 0.7, 72);
  const oy = settleY(A, h, y0 + n * (rowH + 18) - 18);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans, transform: `translateY(${oy.toFixed(1)}px)` }}>
      <Head {...p} />
      {items.map((it, i) => {
        const y = y0 + i * (rowH + 18);
        const on = ramp(f, it.f, 8);
        const k = pop(f, it.f, 10, 200);
        const info = it.state === 'info';
        const col = it.state === 'go' ? th.go : it.state === 'stop' ? th.danger : info ? th.inkDim : th.warn;
        const tf = fitFont(it.text, A.type.body * 1.1, w - lamp - 28);
        return (
          <div key={i} style={{ position: 'absolute', left: 0, top: y, width: w, height: rowH, opacity: lerp(0.32, 1, on) }}>
            <div style={{ position: 'absolute', left: info ? lamp * 0.3 : 0, top: (rowH - (info ? lamp * 0.4 : lamp)) / 2, width: info ? lamp * 0.4 : lamp, height: info ? lamp * 0.4 : lamp, borderRadius: lamp / 2, background: on > 0 ? col : 'transparent', border: `4px solid ${on > 0 ? col : th.cardLine}`, boxShadow: on > 0 ? `0 0 ${(28 * on).toFixed(1)}px ${col}` : 'none', transform: `scale(${(f >= it.f ? lerp(1.35, 1, k) : 1).toFixed(4)})` }} />
            <div style={{ ...nowrap, position: 'absolute', left: lamp + 28, top: (rowH - tf * 1.12) / 2, fontSize: tf, fontWeight: 800, color: th.ink }}>{it.text}</div>
          </div>
        );
      })}
    </div>
  );
};

// ───────────── 7. mood 实景氛围（contain + 同图虚化铺底，零裁切） ─────────────
const Mood: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, false);
  const img: V2Image = s.d.img;
  const capH = A.type.h2 * 1.3 + A.type.body * 1.5 + 16;
  const ih = h - capH - 16;
  const e = s.t1 - 8;
  const k = pop(f, e, 14, 120);
  const kb = lerp(1, 1.035, clamp01((f - s.f0) / Math.max(1, s.f1 - s.f0)));
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: w, height: ih, borderRadius: 12, overflow: 'hidden', boxShadow: `0 26px 60px ${th.shadow}`, opacity: clamp01(k * 1.3) }}>
        <div style={{ position: 'absolute', inset: 0, transform: `scale(${kb.toFixed(4)})` }}>
          <Img src={staticFile(img.src)} style={{ position: 'absolute', left: -40, top: -40, width: w + 80, height: ih + 80, objectFit: 'cover', filter: 'blur(26px) brightness(0.7)' }} />
          <Img src={staticFile(img.src)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }} />
        </div>
      </div>
      <div style={{ ...nowrap, position: 'absolute', left: 0, top: ih + 24, fontSize: fitFont(s.title || '', A.type.h2, w), fontWeight: 900, color: th.ink, opacity: ramp(f, e + 6, 10) }}>{s.title}</div>
      {s.sub ? <div style={{ ...nowrap, position: 'absolute', left: 0, top: ih + 24 + A.type.h2 * 1.3, fontSize: fitFont(s.sub, A.type.body, w), fontWeight: 700, color: th.inkDim, opacity: ramp(f, e + 12, 10) }}>{s.sub}</div> : null}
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
  const { w, h } = contentBox(s, A, false);
  if (evSide(A, n)) return { x: w * EV_SIDE, y: 0, w: w * (1 - EV_SIDE), h };
  const y0 = headH(A) + 10;
  return { x: 0, y: y0, w, h: h - y0 };
};

const Evidence: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const imgs: V2Image[] = s.d.imgs || [];
  const side = evSide(A, imgs.length);
  const sheets = sheetRects(imgs.length, evidenceArea(s, A, imgs.length), A);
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
        const inner = containIn({ x: E.sheetPad, y: E.sheetPad, w: r.w - 2 * E.sheetPad, h: r.h - 2 * E.sheetPad }, img.size, portrait(A));
        const sheet = { x: r.x + inner.x - E.sheetPad, y: r.y + inner.y - E.sheetPad, w: inner.w + 2 * E.sheetPad, h: inner.h + 2 * E.sheetPad };
        const useLens = i === 0 && (s.d.marks || []).length > 0;
        if (i === 0) firstBottom = r.y + inner.y + inner.h + E.sheetPad;
        return (
          <div key={i} style={{ position: 'absolute', left: sheet.x, top: sheet.y, width: sheet.w, height: sheet.h, opacity: op, transform: tr, transformOrigin: origin, transformStyle: 'preserve-3d' }}>
            <div style={{ position: 'absolute', inset: 0, backfaceVisibility: 'hidden' }}>
              <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, boxShadow: `0 28px 60px ${th.shadow}`, border: `1px solid ${th.paperLine}` }} />
              {useLens ? (
                <LensImage s={s} img={img} r={{ x: E.sheetPad, y: E.sheetPad, w: inner.w, h: inner.h }} th={th} f={f} />
              ) : (
                <Img src={staticFile(img.src)} style={{ position: 'absolute', left: E.sheetPad, top: E.sheetPad, width: inner.w, height: inner.h, objectFit: 'contain' }} />
              )}
            </div>
            {variant === 'flip' && flipDeg > 90 ? <CardBack th={th} A={A} title={s.kicker || '证物'} w={sheet.w} h={sheet.h} /> : null}
          </div>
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

// ───────────── 9. flow 因果 / 流程链（节点逐个生长 + 箭头接力） ─────────────
export const flowBadge = (A: AspectSpec) => Math.round(A.type.body * 1.3);
export const flowGeom = (n: number, A: AspectSpec, cw: number, ch: number) => {
  const land = A.w > A.h;
  const nw = cw * (land ? 0.56 : A.h / A.w > 1.5 ? 1 : 0.84);
  const xs = n > 1 ? (cw - nw) / (n - 1) : 0;
  const y0 = headH(A) + 16;
  const gy = land ? 44 : 56;
  const rh = Math.min((ch - y0 - (n - 1) * gy) / n, A.type.body * 2.6);
  return { nw, xs, y0, gy, rh };
};
const Flow: React.FC<P> = (p) => {
  const { s, th, A, f } = p;
  const { w, h } = contentBox(s, A, true);
  const items: { f: number; text: string }[] = s.d.items || [];
  const n = Math.max(1, items.length);
  const G = flowGeom(n, A, w, h);
  const bd = flowBadge(A);
  const used = G.y0 + n * G.rh + (n - 1) * G.gy;
  const oy = settleY(A, h, used);
  return (
    <div style={{ position: 'absolute', inset: 0, fontFamily: th.sans }}>
      <Head {...p} />
      <div style={{ position: 'absolute', inset: 0, transform: `translateY(${oy.toFixed(1)}px)` }}>
        {/* 箭头：上一节点底边 → 下一节点顶边（直角折线，随下一节点出现时描出） */}
        <svg style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible' }} width={w} height={h}>
          {items.slice(1).map((it, i) => {
            const x0 = i * G.xs + Math.min(G.nw * 0.5, 120);
            const y0 = G.y0 + i * (G.rh + G.gy) + G.rh;
            const x1 = (i + 1) * G.xs + Math.min(G.nw * 0.5, 120);
            const y1 = y0 + G.gy;
            const mid = y0 + G.gy * 0.5;
            const t = ramp(f, it.f - 8, 10, Easing.inOut(Easing.cubic));
            if (t <= 0) return null;
            const d = `M ${x0} ${y0} L ${x0} ${mid} L ${x1} ${mid} L ${x1} ${y1 - 6}`;
            return (
              <g key={i}>
                <path d={d} fill="none" stroke={th.accent} strokeWidth={5} strokeLinejoin="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t} />
                {t >= 1 ? <path d={`M ${x1 - 11} ${y1 - 16} L ${x1} ${y1 - 2} L ${x1 + 11} ${y1 - 16}`} fill="none" stroke={th.accent} strokeWidth={5} strokeLinejoin="round" strokeLinecap="round" /> : null}
              </g>
            );
          })}
        </svg>
        {items.map((it, i) => {
          const k = pop(f, it.f, 11, 170);
          const on = f >= it.f;
          const live = on && (i === n - 1 || f < items[i + 1].f);
          const x = i * G.xs;
          const y = G.y0 + i * (G.rh + G.gy);
          const tf = fitFont(it.text, A.type.body * 1.1, G.nw - 2 * 28 - bd - 16);
          return (
            <div key={i} style={{ position: 'absolute', left: x, top: y, width: G.nw, height: G.rh, opacity: on ? clamp01(k * 1.4) : 0.18, transform: `scale(${on ? lerp(0.82, 1, k).toFixed(4) : 1})`, transformOrigin: '0% 50%' }}>
              <div style={{ position: 'absolute', inset: 0, background: th.card, border: `${live ? 3 : 2}px solid ${live ? th.accent : th.cardLine}`, borderRadius: 14, boxShadow: live ? `0 0 34px ${th.accent}55, 0 20px 44px ${th.shadow}` : `0 16px 36px ${th.shadow}` }} />
              <div style={{ position: 'absolute', left: 28, top: (G.rh - bd) / 2, width: bd, height: bd, borderRadius: bd / 2, background: on ? th.accent : 'transparent', border: `3px solid ${th.accent}`, color: th.onAccent, fontFamily: th.mono, fontWeight: 900, fontSize: bd * 0.5, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{i + 1}</div>
              <div style={{ ...nowrap, position: 'absolute', left: 28 + bd + 16, top: (G.rh - tf * 1.12) / 2, fontSize: tf, fontWeight: 800, color: on ? th.ink : th.inkDim }}>{it.text}</div>
            </div>
          );
        })}
      </div>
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
            <div style={{ ...nowrap, position: 'absolute', left: 32, bottom: 16, fontFamily: th.mono, fontWeight: 800, fontSize: vf, color: th.ink }}>{rollText(f, it.f, 18, it.value)}</div>
          </div>
        );
      })}
    </>
  );
};

export const PRIMS: Record<string, React.FC<P>> = {
  chapter: Chapter, notes: Notes, contrast: Contrast, bars: Bars, verdict: Verdict, checklist: Checklist, mood: Mood, evidence: Evidence, flow: Flow, burst: Burst,
};

export const StationView: React.FC<{ s: StationData; th: World; A: AspectSpec }> = ({ s, th, A }) => {
  const f = useCurrentFrame();
  const C = PRIMS[s.prim] || Chapter;
  return (
    <div style={{ position: 'absolute', left: s.rect.x + PAD, top: s.rect.y + PAD, width: s.rect.w - 2 * PAD, height: s.rect.h - 2 * PAD }}>
      <C s={s} th={th} A={A} f={f} />
    </div>
  );
};
