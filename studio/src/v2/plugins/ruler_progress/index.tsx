// ruler_progress —— 精密标尺进度条（P6-A · A 类叙事主菜 · 接管 bars / notes）
// 视觉参考 sxhzju/ruler-progress-animator，纯本地 SVG + DOM 重写。量程 / 刻度 / 行几何全部由编译器算好（d.rows），前端只按帧揭示：
//   到站：标尺依次滑入，游标停在起点、读数 ??（V2 规矩：没说到的数字绝不提前出现）；
//   cue：游标 22 帧缓动滑到真实刻度，进度条随之填满；读数在最后 rollFrames 帧滚定，t ≥ 1 精确回到原文；落定后读数块点亮。
import React from 'react';
import { Easing } from 'remotion';
import SPEC from '../../v2_spec.json';
import { definePlugin, PluginProps } from '../types';
import { Drift, driftAllowed } from '../_core/drift';
import { StationHead, fitFont, vlen } from '../../Prims';
import { clamp01, lerp, pop, rollText } from '../../world';

type Row = {
  f: number; land: number; label: string; value: string; num: number; num2: number | null;
  lo: number; hi: number; step: number; minor: number;
  y: number; h: number; labelH: number; bandY: number; bandH: number;
};
/** 与 pipeline/v2_plugins/ruler_progress.py build() 一一对应（坐标 = ctx.box 内像素） */
type D = { rows: Row[]; x: number; w: number };

const EIO = Easing.inOut(Easing.cubic);
const EO = Easing.out(Easing.cubic);
const MOVE = 22;

/** 刻度数字：小数位数 = 让主刻度步长成为整数所需的位数（0.25 → 2 位，不会把 0.25 显示成 0.3） */
const fmt = (v: number, step: number) => {
  let dec = 0;
  while (dec < 4 && Math.abs(Math.round(step * 10 ** dec) - step * 10 ** dec) > 1e-6) dec++;
  return v.toFixed(dec);
};

const Ruler: React.FC<{ r: Row; i: number; f: number; t1: number; W: number; ctx: PluginProps['ctx'] }> = ({ r, i, f, t1, W, ctx }) => {
  const { th, A, gate } = ctx;
  const ein = EO(clamp01((f - (t1 - 4 + i * 6)) / 16));
  const span = Math.max(1e-9, r.hi - r.lo);
  const X = (v: number) => ((v - r.lo) / span) * W;
  const base = r.lo <= 0 && r.hi >= 0 ? 0 : r.lo;
  const mv = EIO(clamp01((f - r.f) / MOVE));
  const isRange = r.num2 !== null && r.num2 !== undefined;
  // 区间值：游标先滑到下限（前 60%），区间条再向上限展开（后 40%）
  const m1 = isRange ? EIO(clamp01((f - r.f) / (MOVE * 0.6))) : mv;
  const m2 = isRange ? EIO(clamp01((f - r.f - MOVE * 0.6) / (MOVE * 0.4))) : 0;
  const cur = isRange ? lerp(base, r.num, m1) : lerp(base, r.num, mv);
  const cur2 = isRange ? lerp(r.num, r.num2 as number, m2) : cur;
  const landed = f >= r.land;
  const lk = pop(f, r.land, 12, 200);
  const tfs = Math.max(A.minFont, Math.round(A.type.label * 0.85));
  const lfs = fitFont(r.label, Math.min(A.type.body, r.labelH * 0.6), W * 0.6);
  const rfs = Math.min(A.type.num * 0.62, r.labelH * 0.66);
  const tickLbl = r.bandH >= 64;
  const shown = f < r.f ? '??' : rollText(f, r.land - SPEC.rollFrames, SPEC.rollFrames, r.value);
  const majors: number[] = [];
  for (let v = r.lo; v <= r.hi + r.step * 1e-6; v += r.step) majors.push(+v.toFixed(6));
  const lblW = Math.max(...majors.map((v) => vlen(fmt(v, r.step)) * tfs * 1.05));
  const every = Math.max(1, Math.ceil((lblW + 18) / Math.max(1, X(r.lo + r.step) - X(r.lo))));
  const minors: number[] = [];
  for (let v = r.lo; v <= r.hi + r.minor * 1e-6; v += r.minor) minors.push(+v.toFixed(6));
  const bh = r.bandH;
  const tickTop = bh * 0.06;
  const x0 = isRange && m1 >= 1 ? X(r.num) : X(base);
  const xc = isRange && m1 >= 1 ? X(cur2) : X(cur);
  const chipW = vlen(shown) * rfs * 0.62 + rfs * 1.2;
  return (
    <div style={{ position: 'absolute', left: 0, top: r.y, width: W, height: r.h, opacity: ein, transform: `translateX(${lerp(-60, 0, ein).toFixed(2)}px)` }}>
      <div style={{ position: 'absolute', left: 0, top: 0, height: r.labelH, display: 'flex', alignItems: 'center', fontFamily: th.sans, fontSize: lfs, fontWeight: 800, color: th.ink, whiteSpace: 'nowrap' }}>{r.label}</div>
      <div style={{ position: 'absolute', right: 0, top: (r.labelH - rfs * 1.3) / 2, height: rfs * 1.3, minWidth: chipW, padding: `0 ${rfs * 0.3}px`, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: th.mono, fontSize: rfs, fontWeight: 900, color: landed ? th.onAccent : f < r.f ? th.inkDim : th.ink, background: landed ? th.accent : 'transparent', border: `2px solid ${landed ? th.accent : th.cardLine}`, transform: `scale(${(1 + 0.08 * Math.sin(Math.PI * clamp01(lk))).toFixed(4)})`, whiteSpace: 'nowrap' }}>{shown}</div>
      <div style={{ position: 'absolute', left: 0, top: r.bandY, width: W, height: bh, background: th.card, border: `1px solid ${th.cardLine}`, borderRadius: 10, boxShadow: gate ? 'none' : `0 14px 34px ${th.shadow}`, overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: Math.min(x0, xc), top: bh * 0.7, width: Math.abs(xc - x0), height: bh * 0.22, background: th.accent, opacity: 0.88, backgroundImage: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.16) 0 8px, rgba(0,0,0,0) 8px 16px)' }} />
        <svg width={W} height={bh} style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible' }}>
          {minors.map((v, k) => {
            const x = X(v);
            return <line key={`m${k}`} x1={x} x2={x} y1={tickTop} y2={tickTop + bh * 0.16} stroke={th.inkDim} strokeWidth={1.5} opacity={0.7} />;
          })}
          {majors.map((v, k) => {
            const x = X(v);
            const showL = tickLbl && k % every === 0;
            const anchor = k === 0 ? 'start' : k === majors.length - 1 ? 'end' : 'middle';
            return (
              <g key={`M${k}`}>
                <line x1={x} x2={x} y1={tickTop} y2={tickTop + bh * 0.34} stroke={th.ink} strokeWidth={2.5} />
                {showL ? <text x={x + (k === 0 ? 4 : k === majors.length - 1 ? -4 : 0)} y={bh * 0.63} fontSize={tfs} fill={th.inkDim} textAnchor={anchor} fontFamily={th.mono} fontWeight={600}>{fmt(v, r.step)}</text> : null}
              </g>
            );
          })}
        </svg>
      </div>
      <div style={{ position: 'absolute', left: xc - 2, top: r.bandY - 14, width: 4, height: bh + 28, background: th.accent2, borderRadius: 2, boxShadow: landed && !gate ? `0 0 ${12 + 10 * lk}px ${th.accent2}` : 'none' }} />
      <svg width={28} height={18} viewBox="0 0 28 18" style={{ position: 'absolute', left: xc - 14, top: r.bandY - 30 }}>
        <path d="M2 2 H26 L14 16 Z" fill={th.accent2} />
      </svg>
    </div>
  );
};

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A } = ctx;
  const last = d.rows.length ? d.rows[d.rows.length - 1] : null;
  const top = d.rows.length ? d.rows[0].y : 0;
  const bot = last ? last.y + last.bandY + last.bandH + 8 : 0;
  const R = { x: d.x, y: top, w: d.w, h: bot - top };
  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <Drift f={f} o={{ seed: `${s.id}:ruler`, R: Math.hypot(R.w, R.h) / 2, start: last ? last.land + 8 : s.t1, on: driftAllowed(A, R) }} style={{ position: 'absolute', left: d.x, top: 0, width: d.w, height: bot }}>
        {d.rows.map((r, i) => (
          <Ruler key={i} r={r} i={i} f={f} t1={s.t1} W={d.w} ctx={ctx} />
        ))}
      </Drift>
    </>
  );
};

export default definePlugin<D>({ id: 'ruler_progress', View });
