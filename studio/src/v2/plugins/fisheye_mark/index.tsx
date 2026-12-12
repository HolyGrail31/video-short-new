// fisheye_mark —— 鱼眼凸起 + 摩尔纹荧光笔（P6-A · A 类叙事主菜 · 接管 evidence）
// 着色器思路改编自 vibe-motion/fisheye-motion 的 FisheyeRenderer（p' = p·(1 + k·r²) / zoom、源空间 × 屏幕空间扫描线干涉、径向暗角、
// 源图坐标标注块从左滑入），在 V2 里重写为 WebGL2 + 纯 f(frame)：
//   ① 到站整图 contain 落定，畸变量 0 / 放大 1 → 逐像素等于原图，完整全貌 ≥ fullViewMin（红线 4）；
//   ② push.at 起按口播推镜：畸变中心 = 被点名框中心（源图坐标），屏幕中心向画面中部收拢，边缘轻微 RGB 色散；
//   ③ 荧光笔色取 th.marker：深色图 screen / 浅色图 multiply，笔触带确定性毛边与笔痕；
//   ④ 可选 opts.menu：焦点旁弹出 DOM 右键语义小菜单（9:16 放不下自动向左弹出，永不越 ctx.box）；
//   ⑤ 落定后微呼吸漂移，推镜期间平滑归零；gate 模式关掉摩尔纹 / 暗角 / 色散 / 投影。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import SPEC_V2 from '../../v2_spec.json';
import { GLApi, GLStage } from '../_core/GLStage';
import { Drift, driftAllowed } from '../_core/drift';
import { Img, staticFile } from 'remotion';
import { StationHead, vlen } from '../../Prims';
import { Badge, V2Badge, V2Spot, spotAt, spotOrigin, spotStyle } from '../../media';
import { clamp01, lerp, pop } from '../../world';
import type { World } from '../../theme';

type Mark = { f: number; box: [number, number, number, number]; focus: [number, number] };
/** 与 pipeline/v2_plugins/fisheye_mark.py build() 一一对应（坐标 = ctx.box 内像素；box / focus = 源图归一化，y 向下） */
type D = {
  /** 无白边直出（默认 true，与有边框内置证物交替呈现） */
  frameless?: boolean;
  img: { src: string; size: [number, number]; dark: boolean; badge?: V2Badge };
  /** P6-A 点名聚光：i = 格序号（0 = 主图，1.. = sheets） */
  spot?: V2Spot[];
  rect: [number, number, number, number];
  pad: number;
  landAt: number;
  fullAt: number;
  push: { at: number; release: number; zoom: number; k: number } | null;
  marks: Mark[];
  menu: { f: number; items: string[]; hi: number } | null;
  /** 第 2~3 张证物（静态整图 contain，与内置 evidence 同排布）；side = 横屏单图时标题占左侧栏 */
  sheets: { src: string; size: [number, number]; dark: boolean; rect: [number, number, number, number]; badge?: V2Badge }[];
  side: boolean;
  headW: number | null;
};

const EIO = Easing.inOut(Easing.cubic);
const SPEC_ASSET_INSET: number = (SPEC_V2 as any).asset.badge.inset;
const EO = Easing.out(Easing.cubic);

/** World 颜色字符串（#rrggbb / rgba()）→ 0..1 rgb，供着色器 uniform */
const rgb = (c: string): [number, number, number] => {
  const m = /^#([0-9a-f]{6})/i.exec(c || '');
  if (m) {
    const n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const r = /rgba?\(([^)]+)\)/i.exec(c || '');
  if (r) {
    const p = r[1].split(',').map((x) => parseFloat(x));
    return [p[0] / 255, p[1] / 255, p[2] / 255];
  }
  return [0.5, 0.5, 0.5];
};

/** 推镜量 0..1：push.at 起 18 帧缓入，release 起 20 帧缓出（与 evidence 透镜同节奏） */
const pushAt = (f: number, d: D) => (d.push ? EIO(clamp01((f - d.push.at) / 18)) * (1 - EIO(clamp01((f - d.push.release) / 20))) : 0);
/** 畸变中心（源图坐标）：随口播在各个荧光笔框之间平滑转场 */
const focusAt = (f: number, d: D): [number, number] => {
  const M = d.marks;
  if (!M.length) return [0.5, 0.5];
  let x = M[0].focus[0];
  let y = M[0].focus[1];
  for (let j = 1; j < M.length; j++) {
    const e = EIO(clamp01((f - (M[j].f - 6)) / 16));
    x += (M[j].focus[0] - M[j - 1].focus[0]) * e;
    y += (M[j].focus[1] - M[j - 1].focus[1]) * e;
  }
  return [x, y];
};
/** 屏幕中心（画布 uv）：推镜时焦点向画面中部收拢 60%；p = 0 时 = 焦点本身 → 恒等映射 */
const centerAt = (fc: [number, number], p: number): [number, number] => [lerp(fc[0], 0.5, 0.6 * p), lerp(fc[1], 0.5, 0.6 * p)];

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() {
  uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D img;
uniform vec2 uFocus;
uniform vec2 uCenter;
uniform float uK;
uniform float uZoom;
uniform float uAspect;
uniform float uCA;
uniform float uMoire;
uniform float uMoireScale;
uniform float uVig;
uniform int uN;
uniform vec4 uBox[4];
uniform float uWipe[4];
uniform float uAlpha[4];
uniform vec3 uInk;
uniform float uScreen;
vec3 tap(vec2 s) {
  vec2 e = clamp(s, 0.0, 1.0);
  return texture(img, e).rgb * (1.0 - clamp(length(s - e) * 12.0, 0.0, 1.0));
}
void main() {
  vec2 d = uv - uCenter;
  d.x *= uAspect;
  float r2 = dot(d, d);
  vec2 pd = d * (1.0 + uK * r2) / uZoom;
  pd.x /= uAspect;
  vec2 s = uFocus + pd;
  float ca = uCA * r2;
  vec3 c = vec3(tap(uFocus + pd * (1.0 + ca)).r, tap(s).g, tap(uFocus + pd * (1.0 - ca)).b);
  for (int i = 0; i < 4; i++) {
    if (i >= uN) break;
    vec4 b = uBox[i];
    float u = (s.x - b.x) / max(b.z, 1e-4);
    float v = (s.y - b.y) / max(b.w, 1e-4);
    float wob = 0.06 * sin(u * 23.0 + float(i) * 1.7) + 0.04 * sin(u * 61.0 + float(i) * 3.1);
    float inV = smoothstep(-0.04 + wob, 0.04 + wob, v) * (1.0 - smoothstep(0.96 - wob * 0.8, 1.04 - wob * 0.8, v));
    float inU = smoothstep(-0.01, 0.01, u) * (1.0 - smoothstep(uWipe[i] - 0.025, uWipe[i], u));
    float streak = 0.86 + 0.14 * sin(v * 38.0 + u * 5.0);
    vec3 m = uScreen > 0.5 ? 1.0 - (1.0 - c) * (1.0 - uInk) : c * uInk;
    c = mix(c, m, clamp(uAlpha[i] * inU * inV * streak, 0.0, 1.0));
  }
  float ls = s.y;
  float lv = uv.y;
  float l1 = sin(ls * uMoireScale);
  float l2 = sin(lv * uMoireScale * 1.045 + 1.3);
  float moire = mix(0.5 + 0.5 * l1, 0.5 + 0.5 * l1 * l2, 0.65);
  c *= 1.0 - uMoire * moire;
  vec2 q = (uv - 0.5) * vec2(uAspect, 1.0);
  c *= 1.0 - uVig * smoothstep(0.32, 1.1, length(q));
  c = clamp(c, 0.0, 1.0);
  o = vec4(c, 1.0);
}`;

const setupGL = (d: D, th: World, gate: boolean, dw: number, dh: number) => async (api: GLApi) => {
  const { gl, canvas } = api;
  const sh = (t: number, src: string) => {
    const o = gl.createShader(t)!;
    gl.shaderSource(o, src);
    gl.compileShader(o);
    if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(`[V2-PLUGIN] fisheye_mark shader: ${gl.getShaderInfoLog(o)}`);
    return o;
  };
  const prog = gl.createProgram()!;
  const vs = sh(gl.VERTEX_SHADER, VS);
  const fs = sh(gl.FRAGMENT_SHADER, FS);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.bindAttribLocation(prog, 0, 'p');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`[V2-PLUGIN] fisheye_mark link: ${gl.getProgramInfoLog(prog)}`);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const im = await api.loadImage(d.img.src);
  const k = Math.min(1, 2048 / Math.max(im.naturalWidth, im.naturalHeight));
  let src: HTMLImageElement | HTMLCanvasElement = im;
  if (k < 1) {
    const c2 = document.createElement('canvas');
    c2.width = Math.round(im.naturalWidth * k);
    c2.height = Math.round(im.naturalHeight * k);
    c2.getContext('2d')!.drawImage(im, 0, 0, c2.width, c2.height);
    src = c2;
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const U = (n: string) => gl.getUniformLocation(prog, n);
  const ink = rgb(th.marker);
  const screen = d.img.dark ? 1 : 0;
  return {
    render: (f: number) => {
      const p = pushAt(f, d);
      const fc = focusAt(f, d);
      const cc = centerAt(fc, p);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(U('img'), 0);
      gl.uniform2f(U('uFocus'), fc[0], fc[1]);
      gl.uniform2f(U('uCenter'), cc[0], cc[1]);
      gl.uniform1f(U('uK'), (d.push?.k ?? 0) * p);
      gl.uniform1f(U('uZoom'), 1 + ((d.push?.zoom ?? 1) - 1) * p);
      gl.uniform1f(U('uAspect'), dw / Math.max(1, dh));
      gl.uniform1f(U('uCA'), gate ? 0 : 0.045 * p);
      gl.uniform1f(U('uMoire'), gate ? 0 : (th.dark ? 0.16 : 0.06) * p);
      gl.uniform1f(U('uMoireScale'), Math.max(300, dh * 1.35));
      gl.uniform1f(U('uVig'), gate ? 0 : (th.dark ? 0.40 : 0.10) * p);
      const n = Math.min(4, d.marks.length);
      gl.uniform1i(U('uN'), n);
      const box = new Float32Array(16);
      const wipe = new Float32Array(4);
      const alpha = new Float32Array(4);
      d.marks.slice(0, 4).forEach((m, i) => {
        box.set(m.box, i * 4);
        wipe[i] = EO(clamp01((f - m.f) / 12));
        alpha[i] = screen ? 0.82 : 0.78;
      });
      gl.uniform4fv(U('uBox'), box);
      gl.uniform1fv(U('uWipe'), wipe);
      gl.uniform1fv(U('uAlpha'), alpha);
      gl.uniform3f(U('uInk'), ink[0], ink[1], ink[2]);
      gl.uniform1f(U('uScreen'), screen);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose: () => {
      gl.deleteTexture(tex);
      gl.deleteBuffer(buf);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    },
  };
};

/** 右键语义小菜单 + 鼠标指针（DOM，主题色；9:16 / 右侧放不下自动向左弹出） */
const ContextMenu: React.FC<{ d: D; f: number; th: World; fs: number; px: number; py: number; maxX: number; maxY: number }> = ({ d, f, th, fs, px, py, maxX, maxY }) => {
  const M = d.menu!;
  const k = pop(f, M.f, 14, 200);
  const out = d.push ? 1 - clamp01((f - d.push.release) / 10) : 1;
  const o = clamp01(k * 1.4) * out;
  const curIn = EO(clamp01((f - (M.f - 14)) / 10));
  if (curIn <= 0.01 || out <= 0.01) return null;
  const fsUse = Math.max(fs, 26);
  const ih = Math.round(fsUse * 1.72);
  const pad = Math.round(fsUse * 0.72);
  const mw = Math.min(maxX - 24, Math.round(Math.max(...M.items.map((t) => vlen(t))) * fsUse * 1.06 + pad * 2 + fsUse * 1.2));
  const mh = ih * M.items.length + 12;
  const right = px + 26 + mw <= maxX - 8;
  const x = right ? px + 26 : Math.max(8, px - 26 - mw);
  const y = Math.max(8, Math.min(maxY - mh - 8, py - 8));
  const clickT = clamp01((f - (M.f - 4)) / 6);
  const clickSc = 1 - 0.18 * Math.sin(clickT * Math.PI);
  const rip = clamp01((f - (M.f - 2)) / 14);
  return (
    <>
      {rip > 0 && rip < 1 ? (
        <div style={{ position: 'absolute', left: px - 26 * rip, top: py - 26 * rip, width: 52 * rip, height: 52 * rip, borderRadius: '50%', border: `3px solid ${th.accent}`, opacity: (1 - rip) * 0.9 * out, pointerEvents: 'none' }} />
      ) : null}
      <svg style={{ position: 'absolute', left: px - 4 + (1 - curIn) * 56, top: py - 2 + (1 - curIn) * 42, opacity: clamp01(curIn * 2) * out, transform: `scale(${clickSc.toFixed(3)})`, transformOrigin: '2px 2px', overflow: 'visible', zIndex: 6 }} width={fsUse * 1.05} height={fsUse * 1.45} viewBox="0 0 20 28">
        <path d="M2 2 L2 22 L7.5 17 L11.5 26 L15 24.5 L11 15.8 L18 15.8 Z" fill={th.ink} stroke={th.bg0} strokeWidth={2} strokeLinejoin="round" />
      </svg>
      {o > 0.01 ? (
        <div style={{ position: 'absolute', left: x, top: y, width: mw, padding: '6px 0', background: th.card, border: `1.5px solid ${th.accent}`, borderRadius: 12, boxShadow: `0 18px 40px ${th.shadow}`, transform: `scale(${lerp(0.84, 1, k).toFixed(4)})`, transformOrigin: right ? '0 0' : '100% 0', opacity: o, fontFamily: th.sans, zIndex: 5 }}>
          {M.items.map((t, i) => (
            <div key={i} style={{ height: ih, margin: '0 6px', padding: `0 ${pad}px`, borderRadius: 8, display: 'flex', alignItems: 'center', gap: fsUse * 0.48, fontSize: fsUse, fontWeight: i === M.hi ? 800 : 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: i === M.hi ? th.onAccent : th.ink, background: i === M.hi ? th.accent : 'transparent' }}>
              <span style={{ width: fsUse * 0.38, height: fsUse * 0.38, borderRadius: fsUse, background: i === M.hi ? th.onAccent : th.accent, opacity: 0.85, flex: 'none' }} />
              {t}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
};

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, box, gate, plugin } = ctx;
  const [rx, ry, rw, rh] = d.rect;
  const pad = d.pad;
  const cr = { x: rx - pad, y: ry - pad, w: rw + 2 * pad, h: rh + 2 * pad };
  const enter = EO(clamp01((f - (d.landAt - 14)) / 14));
  const scale = Math.min(2, 2048 / Math.max(rw, rh));
  const p = pushAt(f, d);
  const cc = centerAt(focusAt(f, d), Math.max(p, d.push ? 1 : 0));
  const quiet: [number, number][] = d.push ? [[d.push.at - 6, d.push.release + 20]] : [];
  const showMenu = !!d.menu && plugin.opts?.menu !== false;
  const BI = SPEC_ASSET_INSET;
  const all = [{ x: cr.x, y: cr.y, w: cr.w, h: cr.h }, ...(d.sheets || []).map((sh) => ({ x: sh.rect[0] - pad, y: sh.rect[1] - pad, w: sh.rect[2] + 2 * pad, h: sh.rect[3] + 2 * pad }))];
  const ax0 = Math.min(...all.map((r) => r.x)), ay0 = Math.min(...all.map((r) => r.y));
  const area = { x: ax0, y: ay0, w: Math.max(...all.map((r) => r.x + r.w)) - ax0, h: Math.max(...all.map((r) => r.y + r.h)) - ay0 };
  const sp = (i: number): React.CSSProperties => (d.spot ? spotStyle(spotAt(f, d.spot, i), th, spotOrigin(all[i], area), all[i]) : {});
  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} width={d.headW ?? undefined} />
      {(d.sheets || []).map((sh, i) => {
        const k = EO(clamp01((f - (d.landAt - 8 + (i + 1) * 6)) / 14));
        const [x, y, w, h] = sh.rect;
        return (
          <div key={i} style={{ position: 'absolute', left: x - pad, top: y - pad, width: w + 2 * pad, height: h + 2 * pad, opacity: k, transform: `translateY(${lerp(-30, 0, k).toFixed(2)}px) rotate(${lerp(-2, 0.4, k).toFixed(3)}deg)` }}>
            <div style={{ position: 'absolute', inset: 0, ...sp(i + 1) }}>
              {d.frameless ? null : <div style={{ position: 'absolute', inset: 0, background: th.paper, border: `1px solid ${th.paperLine}`, borderRadius: 6, boxShadow: gate ? 'none' : `0 22px 50px ${th.shadow}` }} />}
              <Img src={staticFile(sh.src)} style={{ position: 'absolute', left: pad, top: pad, width: w, height: h, objectFit: 'contain', borderRadius: d.frameless ? 10 : 0, boxShadow: d.frameless && !gate ? `0 0 0 1px ${th.cardLine}, 0 18px 44px ${th.shadow}` : 'none' }} />
              {sh.badge ? <Badge b={sh.badge} f={f} th={th} x={pad + BI} y={pad + BI} hi={d.spot ? spotAt(f, d.spot, i + 1).focus : 0} /> : null}
            </div>
          </div>
        );
      })}
      <Drift f={f} o={{ seed: `${s.id}:fisheye`, R: Math.hypot(cr.w, cr.h) / 2, start: d.fullAt, quiet, on: driftAllowed(A, cr) }} style={{ position: 'absolute', left: cr.x, top: cr.y, width: cr.w, height: cr.h }}>
        <div style={{ position: 'absolute', inset: 0, ...sp(0) }}>
        <div style={{ position: 'absolute', inset: 0, opacity: enter, transform: `perspective(1400px) rotateX(${lerp(9, 0, enter).toFixed(3)}deg) scale(${lerp(1.04, 1, enter).toFixed(4)})`, transformOrigin: '50% 30%' }}>
          {d.frameless ? null : <div style={{ position: 'absolute', inset: 0, background: th.paper, border: `1px solid ${th.paperLine}`, borderRadius: 6, boxShadow: gate ? 'none' : `0 26px 60px ${th.shadow}` }} />}
          <div style={{ position: 'absolute', left: pad, top: pad, width: rw, height: rh, overflow: 'hidden', borderRadius: d.frameless ? 12 : 2, boxShadow: d.frameless && !gate ? `0 0 0 1px ${th.cardLine}, 0 22px 54px ${th.shadow}` : 'none' }}>
            <GLStage id={`${s.id}:fisheye_mark`} f={f} w={rw} h={rh} scale={scale} setup={setupGL(d, th, gate, rw, rh)} />
          </div>
          {d.img.badge ? <Badge b={d.img.badge} f={f} th={th} x={pad + BI} y={pad + BI} hi={d.spot ? spotAt(f, d.spot, 0).focus : 0} /> : null}
          {showMenu ? <ContextMenu d={d} f={f} th={th} fs={A.type.label} px={pad + cc[0] * rw} py={pad + cc[1] * rh} maxX={Math.min(cr.w, box.w - cr.x)} maxY={cr.h} /> : null}
        </div>
        </div>
      </Drift>
    </>
  );
};

export default definePlugin<D>({ id: 'fisheye_mark', View });
