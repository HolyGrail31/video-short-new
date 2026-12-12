// P6-A 素材容纳层 · 前端共用件（与 pipeline/v2_assets.py 同式；Prims.tsx 内置证物 / 挂件与 fisheye_mark 等插件共用）
//   gridRects  4~6 格同屏陈列网格（横屏 2×2 / 3×2，竖屏 2×2 / 2×3，末行居中）
//   capRect    低清安全：contain 后放大倍率 > cap 时缩回 cap 倍居中（竖屏贴顶）——小图小框，不强行放大
//   spotAt     点名聚光包络：被点名格 focus 0→1（放大 + 描边），其余格 dim 0→1（压暗），纯 f(frame)
//   Badge      同主体 Logo 角标：宽高由编译器给定（badge.w / h），贴在实拍图左上角；颜色只取 th
import React from 'react';
import { Img, staticFile } from 'remotion';
import SPEC from './v2_spec.json';
import type { World } from './theme';
import { Rect, clamp01, lerp, pop } from './world';

const AS = (SPEC as any).asset;

export type V2Badge = { src: string; size: [number, number]; w: number; h: number; f: number };
/** 点名聚光窗口：i = 格序号；z / o = 成组放大倍率与锚点（站点内容坐标；编译器 v2_assets.spot_group 给出，旧计划没有 → 退回 spotZoom + spotOrigin） */
export type V2Spot = { i: number[]; f: number; to: number; z?: number; o?: [number, number] };

export const gridRects = (n: number, area: Rect, land: boolean, g = 32): Rect[] => {
  const cols = land ? (n === 4 ? 2 : 3) : 2;
  const rows = Math.ceil(n / cols);
  const cw = (area.w - (cols - 1) * g) / cols;
  const ch = (area.h - (rows - 1) * g) / rows;
  const out: Rect[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const left = n - r * cols;
    const off = left < cols ? ((cols - left) * (cw + g)) / 2 : 0;
    out.push({ x: area.x + off + c * (cw + g), y: area.y + r * (ch + g), w: cw, h: ch });
  }
  return out;
};

/** 紧排陈列（与 v2_assets.justify_rects 逐式一致：同样的枚举顺序 / 累加顺序 / 1e-6 平局规则 → 前后端位级一致） */
export const justifyRects = (imgs: { size: [number, number]; cap?: number }[], area: Rect, pad: number, g = 32): Rect[] => {
  const n = imgs.length;
  const ar = imgs.map((im) => im.size[0] / im.size[1]);
  const pr: number = AS.galleryPerRow ?? 3;
  const mr: number = AS.galleryRows ?? 3;
  let best: { rows: number[][]; hs: number[]; k: number } | null = null;
  let bestS = -1;
  for (let mask = 0; mask < 1 << (n - 1); mask++) {
    const rows: number[][] = [];
    let cur = [0];
    for (let i = 1; i < n; i++) {
      if ((mask >> (i - 1)) & 1) {
        rows.push(cur);
        cur = [i];
      } else cur.push(i);
    }
    rows.push(cur);
    if (rows.length > mr || rows.some((r) => r.length > pr)) continue;
    const hs: number[] = [];
    for (const r of rows) {
      let sa = 0;
      for (const i of r) sa += ar[i];
      hs.push((area.w - (r.length - 1) * g - 2 * pad * r.length) / sa);
    }
    let sh = 0;
    for (const h of hs) sh += h;
    if (sh <= 0) continue;
    const k = Math.min(1, (area.h - (rows.length - 1) * g - 2 * pad * rows.length) / sh);
    if (k <= 0) continue;
    let sc = 0;
    rows.forEach((r, j) => {
      for (const i of r) {
        let hh = k * hs[j];
        const cap = imgs[i].cap;
        if (cap) hh = Math.min(hh, cap * imgs[i].size[1]);
        sc += hh * Math.sqrt(ar[i]);
      }
    });
    if (sc > bestS + 1e-6) {
      best = { rows, hs, k };
      bestS = sc;
    }
  }
  const { rows, hs, k } = best!;
  let used = (rows.length - 1) * g;
  for (const h of hs) used += k * h + 2 * pad;
  let cy = area.y + (area.h - used) * (AS.galleryBiasY ?? 0.4);
  const out: Rect[] = new Array(n);
  rows.forEach((r, j) => {
    const rh = k * hs[j];
    let rw = (r.length - 1) * g;
    for (const i of r) rw += rh * ar[i] + 2 * pad;
    let cx = area.x + (area.w - rw) / 2;
    for (const i of r) {
      const cw = rh * ar[i] + 2 * pad;
      out[i] = { x: cx, y: cy, w: cw, h: rh + 2 * pad };
      cx += cw + g;
    }
    cy += rh + 2 * pad + g;
  });
  return out;
};

export const capRect = (r: Rect, size: [number, number], cap?: number, top = false): Rect => {
  if (!cap || !size || size[0] <= 0) return r;
  const k = r.w / size[0];
  if (k <= cap) return r;
  const w = size[0] * cap;
  const h = size[1] * cap;
  return { x: r.x + (r.w - w) / 2, y: top ? r.y : r.y + (r.h - h) / 2, w, h };
};

/** 聚光包络：窗口 [f, to]，6 帧缓入 / 8 帧缓出 */
const env = (f: number, a: number, b: number) => clamp01(Math.min((f - a + 4) / 6, (b + 8 - f) / 8));

export const spotAt = (f: number, spots: V2Spot[] | undefined, i: number) => {
  let focus = 0;
  let any = 0;
  let z: number | undefined;
  let o: [number, number] | undefined;
  for (const sp of spots || []) {
    const e = env(f, sp.f, sp.to);
    if (e <= 0) continue;
    any = Math.max(any, e);
    if (sp.i.includes(i) && e > focus) {
      focus = e;
      z = sp.z;
      o = sp.o;
    }
  }
  return { focus, dim: clamp01(any - focus), z, o };
};

/** 聚光样式：放大 spotZoom（向格子内侧生长，不越出陈列区 / 9:16 交互区）+ th.accent 描边 + 其余格压暗 */
/** cell = 该格在站点内容坐标里的矩形：有成组锚点时 transform-origin = 锚点 − 格子左上角（整组绕同一点放大）；否则用 fallback 锚点 */
export const spotStyle = (k: { focus: number; dim: number; z?: number; o?: [number, number] }, th: World, fallback: string, cell?: Rect): React.CSSProperties => ({
  transform: `scale(${(1 + ((k.z ?? AS.spotZoom) - 1) * k.focus).toFixed(4)})`,
  transformOrigin: k.o && cell ? `${(k.o[0] - cell.x).toFixed(2)}px ${(k.o[1] - cell.y).toFixed(2)}px` : fallback,
  opacity: lerp(1, AS.spotDim, k.dim),
  boxShadow: k.focus > 0.01 ? `0 0 0 ${(5 * k.focus).toFixed(2)}px ${th.accent}, 0 30px 70px ${th.shadow}` : undefined,
  borderRadius: 6,
  zIndex: k.focus > 0.01 ? 3 : 1,
});

/** 格子在陈列区里的位置 → 放大锚点（左列向右长、右列向左长、上行向下长、下行向上长） */
export const spotOrigin = (r: Rect, area: Rect) => {
  const cx = r.x + r.w / 2 - (area.x + area.w / 2);
  const cy = r.y + r.h / 2 - (area.y + area.h / 2);
  const ox = Math.abs(cx) < area.w * 0.08 ? 50 : cx < 0 ? 0 : 100;
  const oy = Math.abs(cy) < area.h * 0.08 ? 50 : cy < 0 ? 0 : 100;
  return `${ox}% ${oy}%`;
};

export const Badge: React.FC<{ b: V2Badge; f: number; th: World; x: number; y: number; hi?: number }> = ({ b, f, th, x, y, hi = 0 }) => {
  const k = pop(f, b.f, 12, 160);
  if (k <= 0) return null;
  const p = AS.badge.pad;
  return (
    <div style={{ position: 'absolute', left: x, top: y, width: b.w, height: b.h, opacity: clamp01(k * 1.6), transform: `translateY(${lerp(-14, 0, k).toFixed(2)}px) scale(${(lerp(0.86, 1, k) * (1 + 0.06 * hi)).toFixed(4)})`, transformOrigin: '0% 0%', zIndex: 4 }}>
      <div style={{ position: 'absolute', inset: 0, background: th.paper, borderRadius: 6, border: `1px solid ${th.paperLine}`, boxShadow: `0 10px 24px ${th.shadow}` }} />
      <Img src={staticFile(b.src)} style={{ position: 'absolute', left: p, top: p, width: b.w - 2 * p, height: b.h - 2 * p, objectFit: 'contain' }} />
    </div>
  );
};
