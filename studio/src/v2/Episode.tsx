// V2 整期合成 V2Episode：一期一世界。所有站点（每个口播段 = 一个站点）排布在同一块调查板上，
// 摄影机在同一空间里移动；每 4~6 站"翻页"（长距离甩镜 + 纸边扫过），永不硬切黑屏。
// 只挂载摄影机窗口前后 mount.pre/post 帧内的站点（WebGL 上下文与 DOM 都有上界）。
// 输出静音画面：配音 / 字幕 / 句级音效由剪映草稿承载（红线 5）。
import React from 'react';
import { AbsoluteFill, Easing, useCurrentFrame } from 'remotion';
import { Grain } from '../_fixtures/Polish';
import SPEC from './v2_spec.json';
import { AspectKey, StationData, StationView } from './Prims';
import { World, worldFromLook } from './theme';
import { clamp01, lerp, ramp, shake } from './world';

export type V2Plan = {
  engine: 'v2';
  episode: string;
  aspect: AspectKey;
  world: string;
  fps: number;
  durationInFrames: number;
  stations: StationData[];
  impacts: number[];
};

const CAM = Easing.bezier(0.62, -0.14, 0.24, 1);
const C = SPEC.camera;

/** 摄影机（与 v2_compile.py → camera_zoom 同一公式） */
export const cameraAt = (f: number, st: StationData[]) => {
  let i = 0;
  for (let k = 0; k < st.length; k++) if (f >= st[k].t0) i = k;
  const s = st[i];
  const B = { x: s.rect.x + s.rect.w / 2, y: s.rect.y + s.rect.h / 2 };
  if (i > 0 && f < s.t1) {
    const p = st[i - 1];
    const a = { x: p.rect.x + p.rect.w / 2, y: p.rect.y + p.rect.h / 2 };
    const t = CAM(clamp01((f - s.t0) / Math.max(1, s.t1 - s.t0)));
    const u = clamp01((f - s.t0) / Math.max(1, s.t1 - s.t0));
    const dx = B.x - a.x;
    const dy = B.y - a.y;
    const arc = Math.sin(Math.PI * u) * C.arc;
    return { cx: lerp(a.x, B.x, t) - dy * arc, cy: lerp(a.y, B.y, t) + dx * arc, z: 1 - (s.pageTurn ? C.pageDip : C.dip) * Math.sin(Math.PI * u), i };
  }
  const dt = Math.max(0, f - (i > 0 ? s.t1 : 0));
  const span = Math.max(1, s.f1 - (i > 0 ? s.t1 : 0));
  const q = clamp01(dt / span);
  return { cx: B.x + C.driftPx * q * (i % 2 ? -1 : 1), cy: B.y, z: 1 + C.driftZoom * q, i };
};

const Thread: React.FC<{ a: StationData; b: StationData; th: World; f: number }> = ({ a, b, th, f }) => {
  const p0 = { x: a.rect.x + 34, y: a.rect.y + 20 };
  const p1 = { x: b.rect.x + 34, y: b.rect.y + 20 };
  const t = ramp(f, b.t0 - 4, b.t1 - b.t0 + 10, Easing.inOut(Easing.cubic));
  if (t <= 0) return null;
  const x0 = Math.min(p0.x, p1.x) - 40;
  const y0 = Math.min(p0.y, p1.y) - 40;
  const sag = Math.min(220, Math.hypot(p1.x - p0.x, p1.y - p0.y) * 0.1);
  const d = `M ${p0.x - x0} ${p0.y - y0} Q ${(p0.x + p1.x) / 2 - x0} ${(p0.y + p1.y) / 2 + sag - y0} ${p1.x - x0} ${p1.y - y0}`;
  return (
    <svg style={{ position: 'absolute', left: x0, top: y0, overflow: 'visible' }} width={Math.abs(p1.x - p0.x) + 80} height={Math.abs(p1.y - p0.y) + 80 + sag}>
      <path d={d} fill="none" stroke="rgba(0,0,0,0.35)" strokeWidth={8} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t} transform="translate(4 6)" />
      <path d={d} fill="none" stroke={th.accent} strokeWidth={4} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - t} />
    </svg>
  );
};

const Pin: React.FC<{ s: StationData; th: World }> = ({ s, th }) => (
  <div style={{ position: 'absolute', left: s.rect.x + 20, top: s.rect.y + 6, width: 28, height: 28, borderRadius: 14, background: `radial-gradient(circle at 35% 30%, #ffffffaa 0%, ${th.accent} 45%, ${th.shadow} 120%)`, boxShadow: `0 6px 10px ${th.shadow}`, zIndex: 6 }} />
);

export const V2Episode: React.FC<V2Plan> = (plan) => {
  const f = useCurrentFrame();
  const A = SPEC.aspects[plan.aspect] || SPEC.aspects['16:9'];
  const th = worldFromLook(plan.world);
  const st = plan.stations || [];
  if (!st.length) return <AbsoluteFill style={{ background: th.bg0 }} />;
  const cam = cameraAt(f, st);
  const sk = shake(f, plan.impacts || [], A.h > A.w ? 6 : 8);
  const tx = A.safe.x + A.safe.w / 2 - cam.cx * cam.z + sk.x;
  const ty = A.safe.y + A.safe.h / 2 - cam.cy * cam.z + sk.y;
  const live = st.filter((s) => f >= s.f0 - SPEC.mount.pre && f <= s.f1 + SPEC.mount.post);
  // 可见世界区域（只铺这一块网格，避免整张超大板）
  const vx = (0 - tx) / cam.z;
  const vy = (0 - ty) / cam.z;
  const vw = A.w / cam.z;
  const vh = A.h / cam.z;
  const G = 160;
  const cur = st[cam.i];
  const turning = cur.pageTurn && f >= cur.t0 && f < cur.t1;
  const u = turning ? clamp01((f - cur.t0) / Math.max(1, cur.t1 - cur.t0)) : 0;
  return (
    <AbsoluteFill style={{ background: `radial-gradient(ellipse 85% 75% at 50% 42%, ${th.bg1} 0%, ${th.bg0} 100%)`, overflow: 'hidden' }}>
      <div style={{ position: 'absolute', left: 0, top: 0, transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${cam.z.toFixed(5)})`, transformOrigin: '0 0' }}>
        <div style={{ position: 'absolute', left: Math.floor(vx / G) * G - G, top: Math.floor(vy / G) * G - G, width: vw + 3 * G, height: vh + 3 * G, backgroundImage: `linear-gradient(${th.grid} 2px, transparent 2px), linear-gradient(90deg, ${th.grid} 2px, transparent 2px)`, backgroundSize: `${G}px ${G}px` }} />
        {live.map((s) => {
          const k = st.indexOf(s);
          const prev = k > 0 ? st[k - 1] : null;
          return prev && prev.page === s.page ? <Thread key={`t${s.id}`} a={prev} b={s} th={th} f={f} /> : null;
        })}
        {live.map((s) => (
          <React.Fragment key={s.id}>
            <StationView s={s} th={th} A={A} />
            <Pin s={s} th={th} />
          </React.Fragment>
        ))}
      </div>
      {/* 翻页：一条带投影的纸边从右向左扫过（同一世界的掀页，不黑屏） */}
      {turning ? (
        <div style={{ position: 'absolute', top: -40, height: A.h + 80, width: A.w * 0.5, left: lerp(A.w * 1.05, -A.w * 0.6, Easing.inOut(Easing.cubic)(u)), background: `linear-gradient(90deg, ${th.bg1} 0%, ${th.bg1} 70%, rgba(0,0,0,0) 100%)`, boxShadow: `-30px 0 60px ${th.shadow}`, transform: 'skewX(-8deg)', opacity: Math.sin(Math.PI * u) * 0.92 }} />
      ) : null}
      <AbsoluteFill style={{ pointerEvents: 'none', background: `radial-gradient(ellipse 80% 70% at 50% 45%, rgba(0,0,0,0) 55%, ${th.dark ? 'rgba(0,0,0,0.5)' : 'rgba(60,40,20,0.16)'} 100%)` }} />
      <Grain opacity={th.dark ? 0.05 : 0.035} />
    </AbsoluteFill>
  );
};
