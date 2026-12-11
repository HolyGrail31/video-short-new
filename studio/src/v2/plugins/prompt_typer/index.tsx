// prompt_typer —— AI 提示词 3D 打字机（P6-A · A 类叙事主菜 · 接管 verdict / notes）
// 视觉形态参考 vibe-motion/claude-typer（tiltStart → tiltEnd 透视倾斜、逐字敲入、光标、发送键），纯本地 DOM + CSS 3D 重写，
// 不访问任何远程站点、不发网络请求。版式（字号 / 折行 / 卡片高）由编译器算好放进 d，前端只按帧揭示——两边永远一致。
//   · 每段文字按自己的口播 cue 开敲，fpc = 每字帧数（让这段在下一句开口前敲完）；敲字期间光标常亮，空闲时每 15 帧闪一次；
//   · 发送：发送键点亮 + 脉冲环，verdict 的印章作为「回复卡」落下（结论定性）；
//   · 配色只吃 th.card / th.cardLine / th.ink / th.inkDim / th.accent / th.onAccent；字号 ≥ A.minFont（编译器已保证）。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { Drift, driftAllowed } from '../_core/drift';
import { StationHead } from '../../Prims';
import { clamp01, lerp, pop } from '../../world';

type Seg = { f: number; fpc: number; n: number };
type Line = { seg: number; off: number; text: string };
/** 与 pipeline/v2_plugins/prompt_typer.py build() 一一对应（坐标 = ctx.box 内像素） */
type D = {
  card: [number, number, number, number];
  fs: number;
  lh: number;
  padX: number;
  chipH: number;
  barH: number;
  label: string;
  segs: Seg[];
  lines: Line[];
  sendAt: number;
  reply: { f: number; text: string; rect: [number, number, number, number]; fs: number } | null;
  tilt: [number, number, number, number];
  tiltEnd: number;
};

const EIO = Easing.inOut(Easing.cubic);
const EO = Easing.out(Easing.cubic);

/** 第 i 段已敲出的字数（纯 f(frame)） */
const typed = (f: number, sg: Seg) => (f < sg.f ? 0 : Math.min(sg.n, Math.floor((f - sg.f) / sg.fpc) + 1));
const typingNow = (f: number, d: D) => d.segs.some((sg) => f >= sg.f && typed(f, sg) < sg.n);

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, gate } = ctx;
  const [cx, cy, cw, ch] = d.card;
  const enter = EO(clamp01((f - (s.t1 - 6)) / 16));
  const tk = EIO(clamp01((f - s.t1) / Math.max(1, d.tiltEnd - s.t1)));
  const rx = lerp(d.tilt[0], d.tilt[2], tk);
  const ry = lerp(d.tilt[1], d.tilt[3], tk);
  const sent = f >= d.sendAt;
  const sk = pop(f, d.sendAt, 10, 220);
  const ring = clamp01((f - d.sendAt) / 18);
  const busy = typingNow(f, d);
  const blink = busy || Math.floor((f - s.t1) / 15) % 2 === 0;
  const hasText = d.segs.some((sg) => typed(f, sg) > 0);
  // 光标落在"最后一个已开始的段"末尾
  let curLine = 0;
  d.lines.forEach((ln, i) => {
    const sg = d.segs[ln.seg];
    const vis = Math.max(0, Math.min(ln.text.length, typed(f, sg) - ln.off));
    if (vis > 0 || (f >= sg.f && ln.off === 0)) {
      curLine = i;
    }
  });
  const B = d.barH;
  const btn = B * 0.78;
  const rp = d.reply;
  const rk = rp ? pop(f, rp.f, 12, 170) : 0;
  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <Drift f={f} o={{ seed: `${s.id}:typer`, R: Math.hypot(cw, ch) / 2, start: d.sendAt + 6, on: driftAllowed(A, { x: cx, y: cy, w: cw, h: ch }) }} style={{ position: 'absolute', left: cx, top: cy, width: cw, height: ch }}>
        <div style={{ position: 'absolute', inset: 0, opacity: enter, transform: `perspective(1600px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg) translateY(${lerp(30, 0, enter).toFixed(2)}px)`, transformOrigin: '50% 50%', transformStyle: 'preserve-3d' }}>
          <div style={{ position: 'absolute', inset: 0, background: th.card, border: `2px solid ${sent ? th.accent : th.cardLine}`, borderRadius: 26, boxShadow: gate ? 'none' : `0 ${30 + 10 * sk}px 70px ${th.shadow}` }} />
          {/* 顶部：任务标签 chip */}
          <div style={{ position: 'absolute', left: d.padX, top: d.chipH * 0.35, height: d.chipH * 0.8, display: 'flex', alignItems: 'center', gap: 12, fontFamily: th.mono, fontSize: A.type.label, color: th.accent, letterSpacing: '0.06em', whiteSpace: 'nowrap' }}>
            <span style={{ width: A.type.label * 0.5, height: A.type.label * 0.5, borderRadius: 99, background: th.accent, opacity: busy ? 1 : 0.55 }} />
            {d.label}
          </div>
          {/* 正文：逐字敲入 */}
          {d.lines.map((ln, i) => {
            const sg = d.segs[ln.seg];
            const vis = Math.max(0, Math.min(ln.text.length, typed(f, sg) - ln.off));
            return (
              <div key={i} style={{ position: 'absolute', left: d.padX, top: d.chipH + i * d.lh, height: d.lh, display: 'flex', alignItems: 'center', fontFamily: th.sans, fontSize: d.fs, fontWeight: 700, color: th.ink, whiteSpace: 'pre' }}>
                <span>{ln.text.slice(0, vis)}</span>
                {i === curLine && blink && !sent ? <span style={{ display: 'inline-block', width: Math.max(4, d.fs * 0.08), height: d.fs * 1.05, marginLeft: 3, background: th.accent, borderRadius: 2, transform: `translateY(${(d.fs * 0.04).toFixed(1)}px)` }} /> : null}
              </div>
            );
          })}
          {/* 底栏：附件 / 设置图标 + 发送键 */}
          <div style={{ position: 'absolute', left: d.padX, right: d.padX, bottom: B * 0.22, height: B, display: 'flex', alignItems: 'center', gap: B * 0.32 }}>
            {[0, 1].map((k) => (
              <svg key={k} width={B * 0.62} height={B * 0.62} viewBox="0 0 24 24" style={{ opacity: 0.75 }}>
                {k === 0 ? <path d="M12 5v14M5 12h14" stroke={th.inkDim} strokeWidth={2.2} strokeLinecap="round" fill="none" /> : <circle cx={12} cy={12} r={7} stroke={th.inkDim} strokeWidth={2.2} fill="none" />}
              </svg>
            ))}
            <div style={{ flex: 1 }} />
            <div style={{ position: 'relative', width: btn, height: btn }}>
              {sent && !gate ? <div style={{ position: 'absolute', inset: -ring * btn * 0.6, borderRadius: 999, border: `3px solid ${th.accent}`, opacity: 1 - ring }} /> : null}
              <div style={{ position: 'absolute', inset: 0, borderRadius: 999, background: hasText ? th.accent : th.cardLine, transform: `scale(${(1 + 0.12 * Math.sin(Math.PI * clamp01((f - d.sendAt) / 10))).toFixed(4)})`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg width={btn * 0.5} height={btn * 0.5} viewBox="0 0 24 24">
                  <path d="M12 19V5M6 11l6-6 6 6" stroke={hasText ? th.onAccent : th.inkDim} strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                </svg>
              </div>
            </div>
          </div>
        </div>
      </Drift>
      {rp && rk > 0.001 ? (
        <div style={{ position: 'absolute', left: rp.rect[0], top: rp.rect[1], width: rp.rect[2], height: rp.rect[3], opacity: clamp01(rk * 1.5), transform: `translateY(${lerp(-24, 0, rk).toFixed(2)}px) scale(${lerp(0.94, 1, rk).toFixed(4)})`, transformOrigin: '0 0', background: th.accent, borderRadius: 18, boxShadow: gate ? 'none' : `0 20px 50px ${th.shadow}`, display: 'flex', alignItems: 'center', gap: rp.fs * 0.5, padding: `0 ${rp.fs * 0.8}px`, fontFamily: th.sans, color: th.onAccent, fontSize: rp.fs, fontWeight: 900, whiteSpace: 'nowrap' }}>
          <svg width={rp.fs * 0.9} height={rp.fs * 0.9} viewBox="0 0 24 24">
            <path d="M5 12.5l4.5 4.5L19 7.5" stroke={th.onAccent} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" fill="none" />
          </svg>
          {rp.text}
        </div>
      ) : null}
    </>
  );
};

export default definePlugin<D>({ id: 'prompt_typer', View });
