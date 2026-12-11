// P6-0 全局"微呼吸漂移（Micro-Drift）"：给已落定的 L1 卡片 / 定格图文加极低幅度的 3D 透视缓动 + 光影呼吸，
// 让观众 100% 看清文字的同时消除"幻灯片死停感"。全部是 frame 的纯函数（相位 / 周期来自 hash，无随机、无跨帧状态）。
//
// 硬约束（v2_spec.json → plugins.drift，与 pipeline/v2_plugins/_core.py drift_amp 同式）：
//   旋转 ≤ rotDeg（0.8°，rotateX / rotateY 透视倾斜）· 推近 ≤ zoom（1.5%）· 周期 periodSec 7~9 s（每轴由 hash 选）·
//   文字最大位移速度 ≤ maxPxPerFrame（0.6 px/帧，含淡入段）——超了就按比例整体压幅；
//   9:16 靠交互区（屏幕右缘 > zone.x − zoneMargin − 余量）的元素关闭；透镜推镜期间平滑归零（不是硬关，避免跳一下）；
//   漂移不是"视觉事件"：编译器 G-BEAT 不计它（不许拿它刷节拍），像素层 G-STILL 自然受益。
import React from 'react';
import SPEC from '../../v2_spec.json';
import { hash01 } from './hash';
import type { AspectSpec, StationData } from '../../Prims';
import type { Rect } from '../../world';

const DR = SPEC.plugins.drift;
const FPS = SPEC.fps;
const RAD = Math.PI / 180;
const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

export type DriftOpts = {
  /** 种子（站点 id + 元素序号），决定周期与相位 */
  seed: string;
  /** 元素半对角线（像素，屏幕尺度）：越大越要压幅，保证边角文字位移 ≤ 0.6 px/帧 */
  R: number;
  /** 从这一帧（通常 = 元素落定帧）开始淡入 */
  start: number;
  /** 淡入帧数（默认 spec.fadeIn） */
  fadeIn?: number;
  /** 这些区间内平滑归零（例：透镜推镜 driftQuiet(s)） */
  quiet?: [number, number][];
  /** false = 完全关闭（例：9:16 靠交互区） */
  on?: boolean;
  /** 幅度倍率 0~1（只能调小） */
  gain?: number;
};
export type DriftState = { rx: number; ry: number; s: number; sheen: number; env: number };

/** 位移幅度上界（像素）：倾斜 R²·a/P + 推近 R·z（与 python drift_amp 同式） */
export const driftAmp = (R: number, k = 1) => k * (R * R * DR.rotDeg * RAD / DR.persp + R * DR.zoom);

/** 压幅系数：峰值位移速度 = 幅度 × (2π / 最短周期 + 1.5 / 淡入帧数) ≤ maxPxPerFrame */
export const driftGain = (R: number, fadeIn = DR.fadeIn) => {
  const vmax = driftAmp(R) * ((2 * Math.PI) / (DR.periodSec[0] * FPS) + 1.5 / Math.max(1, fadeIn));
  return Math.min(1, DR.maxPxPerFrame / Math.max(1e-6, vmax));
};

/** 透镜推镜（evidence d.push）期间的安静区间 */
export const driftQuiet = (s: StationData): [number, number][] => {
  const p = s.d?.push;
  return p ? [[p.at - SPEC.frame.beatIn, p.release + SPEC.evidence.releaseDur]] : [];
};

/** 9:16：元素（站点内容坐标）屏幕右缘靠近交互区时关闭漂移 */
export const driftAllowed = (A: AspectSpec, r: Rect) => {
  const Z = A.zone;
  if (!Z) return true;
  const right = A.safe.x + SPEC.pad + r.x + r.w;
  return right + driftAmp(Math.hypot(r.w, r.h) / 2) <= Z.x - SPEC.shot.zoneMargin;
};

export const driftAt = (f: number, o: DriftOpts): DriftState => {
  if (o.on === false) return { rx: 0, ry: 0, s: 1, sheen: 0, env: 0 };
  const fade = o.fadeIn ?? DR.fadeIn;
  let env = smooth((f - o.start) / fade);
  for (const [a, b] of o.quiet || []) {
    const r = DR.quietRamp;
    env *= 1 - smooth((f - (a - r)) / r) * (1 - smooth((f - b) / r));
  }
  const k = driftGain(o.R, fade) * Math.min(1, o.gain ?? 1) * env;
  const T = (i: number) => FPS * (DR.periodSec[0] + (DR.periodSec[1] - DR.periodSec[0]) * hash01(o.seed, 'T', i));
  const ph = (i: number) => 2 * Math.PI * hash01(o.seed, 'p', i);
  const w = (i: number) => Math.sin((2 * Math.PI * (f - o.start)) / T(i) + ph(i));
  return {
    rx: DR.rotDeg * k * w(0),
    ry: DR.rotDeg * k * w(1),
    s: 1 + DR.zoom * k * 0.5 * (1 + w(2)),
    sheen: env * 0.5 * (1 + w(3)),
    env,
  };
};

/** CSS transform 字符串（transformOrigin 请保持元素中心） */
export const driftTransform = (d: DriftState) => `perspective(${DR.persp}px) rotateX(${d.rx.toFixed(4)}deg) rotateY(${d.ry.toFixed(4)}deg) scale(${d.s.toFixed(5)})`;

/** 包一层就会呼吸的容器：<Drift f={f} o={{ seed: s.id + ':0', R: 420, start: s.t1 + 20 }} sheenColor={th.ink}>…</Drift> */
export const Drift: React.FC<{ f: number; o: DriftOpts; style?: React.CSSProperties; sheenColor?: string; sheenOpacity?: number; children?: React.ReactNode }> = ({ f, o, style, sheenColor, sheenOpacity = DR.sheen, children }) => {
  const d = driftAt(f, o);
  return (
    <div style={{ ...style, transform: driftTransform(d), transformOrigin: '50% 50%', willChange: 'transform' }}>
      {children}
      {sheenColor && d.env > 0 ? (
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', borderRadius: 'inherit', background: `linear-gradient(${(115 + 30 * d.sheen).toFixed(1)}deg, rgba(0,0,0,0) 35%, ${sheenColor} 50%, rgba(0,0,0,0) 65%)`, opacity: sheenOpacity * d.sheen, mixBlendMode: 'soft-light' }} />
      ) : null}
    </div>
  );
};
