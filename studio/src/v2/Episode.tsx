// V2 整期合成 V2Episode：一期一世界。所有站点（每个口播段 = 一个站点）排布在同一块调查板上，
// 摄影机在同一空间里移动；每 4~6 站"翻页"（长距离甩镜 + 纸边扫过），永不硬切黑屏。
// 只挂载摄影机窗口前后 mount.pre/post 帧内的站点（WebGL 上下文与 DOM 都有上界）。
// 输出静音画面：配音 / 字幕 / 句级音效由剪映草稿承载（红线 5）。
// P1：① 摄影机读编译器给的 s.cam.keys（到站自动取景 + 句级重瞄），与 v2_compile.py hold_at / cam_at 同一结构；
//     ② L0 视差素材墙（本页素材，深色 亮度 14% + 5px 模糊 / 浅色 8% 水印）取代死黑网格；
//     ③ plan.gate=true 时关闭全部 L0 装饰（墙 / 网格 / 暗角 / 颗粒 / 图钉连线 / 纸边），供 G-FILL-PX 像素门禁只量 L1。
import React from 'react';
import { AbsoluteFill, Easing, Img, staticFile, useCurrentFrame } from 'remotion';
import { Grain } from '../_fixtures/Polish';
import SPEC from './v2_spec.json';
import { AspectKey, AspectSpec, StationData, StationView } from './Prims';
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
  wall?: string[][];
  gate?: boolean;
};

const CAM = Easing.bezier(0.62, -0.14, 0.24, 1);
const C = SPEC.camera;
const F = SPEC.frame;
type Cam = { cx: number; cy: number; z: number };
const smooth = (t: number) => t * t * (3 - 2 * t);

/** 站点停留期摄影机：到站取景 key0 → 每个重瞄 key 提前 beatIn 帧起、beatDur 帧缓入；叠加整段线性慢推（旧 plan 无 keys 时退回站点中心 + 横向漂移） */
export const holdAt = (s: StationData, f: number, i: number): Cam => {
  const keys = s.cam?.keys;
  const legacy = !keys || !keys.length;
  const K = legacy ? [{ f: s.t1, cx: s.rect.x + s.rect.w / 2, cy: s.rect.y + s.rect.h / 2, z: 1 }] : keys!;
  let cx = K[0].cx;
  let cy = K[0].cy;
  let z = K[0].z;
  for (let j = 1; j < K.length; j++) {
    const q = (f - (K[j].f - F.beatIn)) / F.beatDur;
    if (q <= 0) break;
    const e = smooth(Math.min(1, q));
    cx += (K[j].cx - K[j - 1].cx) * e;
    cy += (K[j].cy - K[j - 1].cy) * e;
    z += (K[j].z - K[j - 1].z) * e;
  }
  const h0 = i > 0 ? s.t1 : 0;
  const q = clamp01((f - h0) / Math.max(1, s.f1 - h0));
  const drift = legacy || s.prim === 'evidence' || s.prim === 'burst' ? C.driftPx * q * (i % 2 ? -1 : 1) : 0;
  return { cx: cx + drift, cy, z: z * (1 + C.driftZoom * q) };
};

/** 摄影机（与 v2_compile.py → cam_at 同一结构；过场从上一站当前机位甩到本站取景机位） */
export const cameraAt = (f: number, st: StationData[]) => {
  let i = 0;
  for (let k = 0; k < st.length; k++) if (f >= st[k].t0) i = k;
  const s = st[i];
  if (i > 0 && f < s.t1) {
    const a = holdAt(st[i - 1], s.t0, i - 1);
    const b = holdAt(s, s.t1, i);
    const u = clamp01((f - s.t0) / Math.max(1, s.t1 - s.t0));
    const t = CAM(u);
    const dx = b.cx - a.cx;
    const dy = b.cy - a.cy;
    const arc = Math.sin(Math.PI * u) * C.arc;
    return { cx: lerp(a.cx, b.cx, t) - dy * arc, cy: lerp(a.cy, b.cy, t) + dx * arc, z: lerp(a.z, b.z, t) * (1 - (s.pageTurn ? C.pageDip : C.dip) * Math.sin(Math.PI * u)), i };
  }
  return { ...holdAt(s, f, i), i };
};

const hash = (a: number, b: number) => {
  let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
};

/** L0 视差素材墙：墙面按 parallax 慢于世界移动；每块砖取所在页的素材池（换页时上下两页素材自然交接，不跳变） */
const Backdrop: React.FC<{ wall: string[][]; cam: Cam; A: AspectSpec; th: World }> = ({ wall, cam, A, th }) => {
  const B = SPEC.backdrop;
  const zw = cam.z * B.parallax;
  const ox = A.safe.x + A.safe.w / 2 - cam.cx * zw;
  const oy = A.safe.y + A.safe.h / 2 - cam.cy * zw;
  const TW = B.tile[0] + B.gap[0];
  const TH = B.tile[1] + B.gap[1];
  const x0 = -ox / zw;
  const x1 = (A.w - ox) / zw;
  const y0 = -oy / zw;
  const y1 = (A.h - oy) / zw;
  const stride = A.grid[1] * A.safe.h + (A.grid[1] - 1) * A.gap[1] + A.pageGap;
  const tiles: React.ReactNode[] = [];
  for (let iy = Math.floor(y0 / TH) - 1; iy <= Math.ceil(y1 / TH); iy++) {
    const sh = iy & 1 ? TW / 2 : 0;
    for (let ix = Math.floor((x0 - sh) / TW) - 1; ix <= Math.ceil((x1 - sh) / TW); ix++) {
      const x = ix * TW + sh;
      const y = iy * TH;
      const pg = Math.max(0, Math.min(wall.length - 1, Math.floor((y + B.tile[1] / 2) / stride)));
      const pool = wall[pg];
      if (!pool || !pool.length) continue;
      const h = hash(ix, iy);
      tiles.push(
        <div key={`${ix}_${iy}`} style={{ position: 'absolute', left: x, top: y, width: B.tile[0], height: B.tile[1], overflow: 'hidden', borderRadius: 8, transform: `rotate(${(((h >>> 4) % 50) - 25) / 10}deg)` }}>
          <Img src={staticFile(pool[h % pool.length])} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        </div>,
      );
    }
  }
  const style: React.CSSProperties = th.dark
    ? { filter: `blur(${B.dark.blur}px) brightness(${B.dark.brightness}) saturate(${B.dark.saturate})` }
    : { filter: `grayscale(${B.light.grayscale}) blur(${B.light.blur}px)`, opacity: B.light.opacity, mixBlendMode: 'multiply' };
  return (
    <AbsoluteFill style={{ ...style, pointerEvents: 'none' }}>
      <div style={{ position: 'absolute', left: 0, top: 0, transform: `translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px) scale(${zw.toFixed(5)})`, transformOrigin: '0 0' }}>{tiles}</div>
    </AbsoluteFill>
  );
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
  const gate = !!plan.gate;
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
  const turning = !gate && cur.pageTurn && f >= cur.t0 && f < cur.t1;
  const u = turning ? clamp01((f - cur.t0) / Math.max(1, cur.t1 - cur.t0)) : 0;
  return (
    <AbsoluteFill style={{ background: gate ? '#00FF00' : `radial-gradient(ellipse 85% 75% at 50% 42%, ${th.bg1} 0%, ${th.bg0} 100%)`, overflow: 'hidden' }}>
      {!gate && plan.wall && plan.wall.length ? <Backdrop wall={plan.wall} cam={{ cx: cam.cx, cy: cam.cy, z: cam.z }} A={A} th={th} /> : null}
      <div style={{ position: 'absolute', left: 0, top: 0, transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${cam.z.toFixed(5)})`, transformOrigin: '0 0' }}>
        {!gate ? (
          <div style={{ position: 'absolute', left: Math.floor(vx / G) * G - G, top: Math.floor(vy / G) * G - G, width: vw + 3 * G, height: vh + 3 * G, backgroundImage: `linear-gradient(${th.grid} 2px, transparent 2px), linear-gradient(90deg, ${th.grid} 2px, transparent 2px)`, backgroundSize: `${G}px ${G}px` }} />
        ) : null}
        {!gate
          ? live.map((s) => {
              const k = st.indexOf(s);
              const prev = k > 0 ? st[k - 1] : null;
              return prev && prev.page === s.page ? <Thread key={`t${s.id}`} a={prev} b={s} th={th} f={f} /> : null;
            })
          : null}
        {live.map((s) => (
          <React.Fragment key={s.id}>
            <StationView s={s} th={th} A={A} />
            {!gate && !(s.prim === 'mood' && s.d?.img?.bleed) ? <Pin s={s} th={th} /> : null}
          </React.Fragment>
        ))}
      </div>
      {/* 翻页：一条带投影的纸边从右向左扫过（同一世界的掀页，不黑屏） */}
      {turning ? (
        <div style={{ position: 'absolute', top: -40, height: A.h + 80, width: A.w * 0.5, left: lerp(A.w * 1.05, -A.w * 0.6, Easing.inOut(Easing.cubic)(u)), background: `linear-gradient(90deg, ${th.bg1} 0%, ${th.bg1} 70%, rgba(0,0,0,0) 100%)`, boxShadow: `-30px 0 60px ${th.shadow}`, transform: 'skewX(-8deg)', opacity: Math.sin(Math.PI * u) * 0.92 }} />
      ) : null}
      {!gate ? <AbsoluteFill style={{ pointerEvents: 'none', background: `radial-gradient(ellipse 80% 70% at 50% 45%, rgba(0,0,0,0) 55%, ${th.dark ? 'rgba(0,0,0,0.5)' : 'rgba(60,40,20,0.16)'} 100%)` }} /> : null}
      {!gate ? <Grain opacity={th.dark ? 0.05 : 0.035} /> : null}
    </AbsoluteFill>
  );
};
