// P5-B V2 真人出镜三态胶囊：世界摄影机之外的顶层覆层。Episode.tsx 只在 gate=false 且 plan.presenter 存在时挂载；
// 没有 work/<期号>/myvideo.mp4 的期数编译器根本不写 presenter → 零开销、零回归。
// 几何与时序与 v2_compile.presenter_at 同式：跨形态 morph 帧插值（进 evidence / burst 站改淡变，形变路径不扫证物），
// 同形态换位（bubble 首选位 ↔ 备选位）/ 隐藏走 fade 帧淡出 + fade 帧淡入（闪避）。三画幅坐标在 v2_spec.json → presenter.aspects。
// 视频帧 = 合成绝对帧号 + offset（代理 _v2_presenter.mp4 = 30fps CFR / GOP 15，分块渲染按绝对帧号取帧，零累积漂移）；
// hero 态复用 V9 computeHeroCrop，把源视频左上「AI生成」水印推出画面。
import React from 'react';
import { AbsoluteFill, OffthreadVideo, staticFile, useCurrentFrame } from 'remotion';
import SPEC from './v2_spec.json';
import { computeHeroCrop } from '../components/PresenterLayer';

export type PresenterSeg = { f: number; mode: 'hero' | 'split' | 'bubble'; pos: 'a' | 'b' | 'hide'; x?: 'fade' };
export type V2Presenter = { src: string; ar?: number | null; offset?: number; segs: PresenterSeg[] };
type R5 = number[];
type Layer = { r: R5; o: number; hero: number };
const PS = SPEC.presenter;
const smooth = (t: number) => t * t * (3 - 2 * t);
const rectOf = (AP: Record<string, R5 | null>, s: PresenterSeg): R5 | null => (s.pos === 'hide' ? null : s.pos === 'b' ? AP[`${s.mode}Alt`] : AP[s.mode]) || null; // P5.1：split / bubble 各有备选位

/** 第 f 帧的胶囊图层（交叉淡变时最多 2 层），与 v2_compile.presenter_at 逐行同式 */
export const presenterAt = (P: V2Presenter, f: number, aspect: string): Layer[] => {
  const AP = ((PS.aspects as Record<string, unknown>)[aspect] || PS.aspects['16:9']) as Record<string, R5 | null>;
  const segs = P.segs || [];
  let k = -1;
  for (let j = 0; j < segs.length; j++) {
    if (segs[j].f <= f) k = j;
    else break;
  }
  if (k < 0) return [];
  const cur = segs[k];
  const rc = rectOf(AP, cur);
  const u = f - cur.f;
  const hw = (s: PresenterSeg) => (s.mode === 'hero' ? 1 : 0);
  if (k === 0) return rc ? [{ r: rc, o: Math.min(1, u / PS.morph), hero: hw(cur) }] : [];
  const prev = segs[k - 1];
  const rp = rectOf(AP, prev);
  if (rp && rc && prev.mode !== cur.mode && cur.x !== 'fade') {
    const q = smooth(Math.min(1, u / PS.morph));
    return [{ r: rp.map((a, i) => a + (rc[i] - a) * q), o: 1, hero: hw(prev) + (hw(cur) - hw(prev)) * q }];
  }
  const out: Layer[] = [];
  if (rp && u < PS.fade) out.push({ r: rp, o: 1 - u / PS.fade, hero: hw(prev) });
  if (rc) {
    const s0 = rp ? PS.fade : 0;
    if (u >= s0) out.push({ r: rc, o: Math.min(1, (u - s0) / PS.fade), hero: hw(cur) });
  }
  return out;
};

export const PresenterV2: React.FC<{ p: V2Presenter; aspect: string }> = ({ p, aspect }) => {
  const f = useCurrentFrame();
  const layers = presenterAt(p, f, aspect).filter((l) => l.o > 0.001);
  if (!layers.length) return null;
  const crop = computeHeroCrop(p.ar || undefined);
  const extra = p.offset ? { startFrom: p.offset } : {};
  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      {layers.map((l, i) => {
        const [x, y, w, h, rad] = l.r;
        const round = Math.max(0, Math.min(1, (rad / Math.min(w, h) - 0.1) / 0.35)); // 圆胶囊才有白描边（hero 圆角框不描边）
        const sc = 1 + (crop.scale - 1) * l.hero;
        return (
          <div key={i} style={{ position: 'absolute', left: x, top: y, width: w, height: h, borderRadius: rad, overflow: 'hidden', opacity: l.o, boxShadow: `0 18px 44px rgba(0,0,0,${(0.28 + 0.17 * round).toFixed(3)})`, border: `3px solid rgba(255,255,255,${(0.86 * round).toFixed(3)})` }}>
            <div style={{ position: 'absolute', inset: 0, transform: `scale(${sc.toFixed(4)})`, transformOrigin: `${crop.originX}% ${crop.originY}%` }}>
              <OffthreadVideo src={staticFile(p.src)} muted volume={0} {...extra} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', objectPosition: `50% ${l.hero > 0.5 ? 50 : 24}%` }} />
            </div>
          </div>
        );
      })}
    </AbsoluteFill>
  );
};
