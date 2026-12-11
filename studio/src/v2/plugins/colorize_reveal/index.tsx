// colorize_reveal —— 黑白旋焦上色（P6-A · A 类叙事主菜 · 接管 mood / evidence）
// 算法移植自 vibe-motion/colorize 的 colorize.py（moderngl 4 pass：GRAD 单彩渐变 → MOTION 水平动感模糊 → ROTATE 旋焦 → GLOW 丁达尔），
// 在 V2 里压成 WebGL2 两个 pass、全部参数纯 f(frame)：
//   pass A：每个采样点先按扫描前沿 front(q) 混合「黑白 ↔ 原色」，再沿水平方向 ±8 tap 平均（动感模糊，强度随 1−q 衰减）；
//   pass B：以画面中心为轴的单侧弧旋转模糊（弧长 angle·(1−q)^bp），中心清晰圆盘按 q 向外扩张 → 旋焦"由内向外"落定；
//           再叠阈值泛光 + 朝右上光源的丁达尔光束。发光色取 th.accent2 / th.ink（深色世界 screen 叠加；浅色世界只做克制的柔光，不发白）。
// 原版的 LUT 贴图是剪映调色拟合结果，这里不带：黑白 = 亮度，彩色 = 原图，世界感由发光色承担（G-SKIN 零写死色）。
// gate 模式：关掉动感 / 旋转模糊、泛光与光束，只保留上色扫描。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { Drift, driftAllowed } from '../_core/drift';
import { StationHead, fitFont } from '../../Prims';
import { clamp01, lerp, ramp } from '../../world';
import type { World } from '../../theme';

/** 与 pipeline/v2_plugins/colorize_reveal.py build() 一一对应（rect = ctx.box 内像素） */
type D = {
  img: { src: string; size: [number, number]; dark: boolean };
  rect: [number, number, number, number];
  cover: boolean;
  pad: number;
  head: boolean;
  revealAt: number;
  revealDur: number;
  soft: number;
  caption: { title: string; sub: string; at: number } | null;
};

const EO = Easing.out(Easing.cubic);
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
/** 揭示进度 q 0..1（线性，与 colorize.py 一致） */
const qAt = (f: number, d: D) => clamp01((f - d.revealAt) / Math.max(1, d.revealDur));

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() {
  uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// pass A：单彩渐变（扫描前沿带深度感：x 为主、y 与半径微调，系数沿用 colorize.py 拟合值）+ 水平动感模糊
const FS_A = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D img;
uniform vec4 uCrop;
uniform float uFront;
uniform float uEdge;
uniform float uStep;
uniform float uMotion;
const vec3 LUMA = vec3(0.299, 0.587, 0.114); // g-skin-ok 亮度权重（非颜色）
vec3 graded(vec2 p) {
  vec3 c = texture(img, uCrop.xy + p * uCrop.zw).rgb;
  float l = dot(c, LUMA);
  vec3 mono = vec3(pow(l, 1.06));
  float d = 0.75 * p.x + 0.144 + 0.052 * (0.5 - p.y) - 0.164 * length(p - 0.5);
  float m = 1.0 - smoothstep(uFront - uEdge, uFront + uEdge, d);
  return mix(mono, c, m);
}
void main() {
  vec3 g = graded(uv);
  vec3 s = g;
  float n = 1.0;
  for (int i = 1; i <= 8; i++) {
    for (int side = -1; side <= 1; side += 2) {
      vec2 q = uv + vec2(float(i * side) * uStep, 0.0);
      if (q.x >= 0.0 && q.x <= 1.0) { s += graded(q); n += 1.0; }
    }
  }
  o = vec4(mix(g, s / n, uMotion), 1.0);
}`;

// pass B：旋焦（单侧弧，避免对称核抵消转动感）+ 中心清晰圆盘外扩 + 泛光 + 丁达尔光束
const FS_B = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D src;
uniform float uAngle;
uniform float uAspect;
uniform float uDisc;
uniform float uBloom;
uniform float uRays;
uniform float uDark;
uniform float uSat;
uniform vec3 uGlow;
uniform vec2 uRes;
const vec3 LUMA = vec3(0.299, 0.587, 0.114); // g-skin-ok 亮度权重（非颜色）
const vec2 SUN = vec2(0.9, 0.08);
// P6-A 修复：pass A 写进 FBO 时屏幕顶（p.y=+1）落在纹理 t=1，而这里 uv 以顶为 0 → 采 FBO 必须翻 Y，否则整图上下倒立
vec4 tapSrc(vec2 q) { return texture(src, vec2(q.x, 1.0 - q.y)); }
void main() {
  vec2 cen = vec2(0.5);
  vec2 p = (uv - cen) * vec2(uAspect, 1.0);
  vec3 sp = vec3(0.0);
  float n = 0.0;
  for (int i = 0; i < 24; i++) {
    float a = uAngle * float(i) / 23.0;
    float cs = cos(a);
    float sn = sin(a);
    vec2 q = vec2(cs * p.x - sn * p.y, sn * p.x + cs * p.y) / vec2(uAspect, 1.0) + cen;
    if (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0) { sp += tapSrc(q).rgb; n += 1.0; }
  }
  vec3 sharp = tapSrc(uv).rgb;
  float dd = length((uv - 0.5) * vec2(uAspect, 1.0)) / max(uAspect, 1.0);
  float keep = uDisc > 0.0 ? 1.0 - smoothstep(uDisc * 0.55, uDisc, dd) : 0.0;
  vec3 c = mix(sp / max(n, 1.0), sharp, keep);
  vec3 b = vec3(0.0);
  float bn = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      float w = exp(-float(x * x + y * y) / 3.0);
      vec3 t = tapSrc(uv + vec2(float(x), float(y)) * 7.0 / uRes).rgb;
      b += t * smoothstep(0.5, 1.0, max(max(t.r, t.g), t.b)) * w;
      bn += w;
    }
  }
  vec3 ray = vec3(0.0);
  float rn = 0.0;
  for (int i = 0; i < 16; i++) {
    float t = float(i) / 15.0;
    float w = exp(-t);
    vec3 a = tapSrc(mix(uv, SUN, t * 0.26)).rgb;
    ray += a * smoothstep(0.72, 1.0, max(max(a.r, a.g), a.b)) * w;
    rn += w;
  }
  vec3 add = (b / bn * uBloom + ray / rn * uRays) * uGlow;
  c = uDark > 0.5 ? 1.0 - (1.0 - c) * (1.0 - add) : mix(c, c + add * (1.0 - c), 0.55);
  c = mix(vec3(dot(c, LUMA)), c, uSat);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

const setupGL = (d: D, th: World, gate: boolean, dw: number, dh: number) => async (api: GLApi) => {
  const { gl, canvas } = api;
  const sh = (t: number, src: string) => {
    const o = gl.createShader(t)!;
    gl.shaderSource(o, src);
    gl.compileShader(o);
    if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(`[V2-PLUGIN] colorize_reveal shader: ${gl.getShaderInfoLog(o)}`);
    return o;
  };
  const shaders: WebGLShader[] = [];
  const mk = (fs: string) => {
    const p = gl.createProgram()!;
    const a = sh(gl.VERTEX_SHADER, VS);
    const b = sh(gl.FRAGMENT_SHADER, fs);
    shaders.push(a, b);
    gl.attachShader(p, a);
    gl.attachShader(p, b);
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`[V2-PLUGIN] colorize_reveal link: ${gl.getProgramInfoLog(p)}`);
    return p;
  };
  const pa = mk(FS_A);
  const pb = mk(FS_B);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const im = await api.loadImage(d.img.src);
  const k = Math.min(1, 2048 / Math.max(im.naturalWidth, im.naturalHeight));
  let srcImg: HTMLImageElement | HTMLCanvasElement = im;
  if (k < 1) {
    const c2 = document.createElement('canvas');
    c2.width = Math.round(im.naturalWidth * k);
    c2.height = Math.round(im.naturalHeight * k);
    c2.getContext('2d')!.drawImage(im, 0, 0, c2.width, c2.height);
    srcImg = c2;
  }
  const tex = (w: number, h: number, data: TexImageSource | null) => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (data) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const W = canvas.width;
  const H = canvas.height;
  const timg = tex(0, 0, srcImg);
  const trt = tex(W, H, null);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, trt, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  // cover 版（出血 mood）：中心裁切铺满；contain 版：原图全幅
  const ia = d.img.size[0] / d.img.size[1];
  const ca = dw / Math.max(1, dh);
  const crop = !d.cover ? [0, 0, 1, 1] : ia > ca ? [(1 - ca / ia) / 2, 0, ca / ia, 1] : [0, (1 - ia / ca) / 2, 1, ia / ca];
  const glow = rgb(th.dark ? th.accent2 : th.accent2);
  const glowInk = rgb(th.ink);
  const g3 = th.dark ? [lerp(glow[0], glowInk[0], 0.35), lerp(glow[1], glowInk[1], 0.35), lerp(glow[2], glowInk[2], 0.35)] : glow;
  const UA = (n: string) => gl.getUniformLocation(pa, n);
  const UB = (n: string) => gl.getUniformLocation(pb, n);
  return {
    render: (f: number) => {
      const q = qAt(f, d);
      const decay = 1 - q;
      const soft = d.soft;
      gl.bindVertexArray(vao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, W, H);
      gl.useProgram(pa);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, timg);
      gl.uniform1i(UA('img'), 0);
      gl.uniform4f(UA('uCrop'), crop[0], crop[1], crop[2], crop[3]);
      gl.uniform1f(UA('uFront'), -0.35 + 2 * q * 0.631);
      gl.uniform1f(UA('uEdge'), 0.237);
      gl.uniform1f(UA('uStep'), (2 / 720) * 0.98 * 2.2);
      gl.uniform1f(UA('uMotion'), gate ? 0 : 0.7 * decay * soft);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.useProgram(pb);
      gl.bindTexture(gl.TEXTURE_2D, trt);
      gl.uniform1i(UB('src'), 0);
      gl.uniform1f(UB('uAngle'), gate ? 0 : 0.0503 * 1.6 * soft * Math.pow(decay, 0.996));
      gl.uniform1f(UB('uAspect'), dw / Math.max(1, dh));
      gl.uniform1f(UB('uDisc'), gate ? 2 : 0.9 * q * 0.85);
      const gk = 0.298 + 0.702 * q;
      const bloomK = gate ? 0 : (th.dark ? 0.54 : 0.3) * gk * (d.cover ? 1 : 0.6);
      const rayK = gate ? 0 : (th.dark ? 0.29 : 0.16) * gk * (d.cover ? 1 : 0.6);
      gl.uniform1f(UB('uBloom'), bloomK);
      gl.uniform1f(UB('uRays'), rayK);
      gl.uniform1f(UB('uDark'), th.dark ? 1 : 0);
      gl.uniform1f(UB('uSat'), 0.98);
      gl.uniform3f(UB('uGlow'), g3[0], g3[1], g3[2]);
      gl.uniform2f(UB('uRes'), W, H);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose: () => {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(trt);
      gl.deleteTexture(timg);
      gl.deleteBuffer(buf);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(pa);
      gl.deleteProgram(pb);
      shaders.forEach((x) => gl.deleteShader(x));
    },
  };
};

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, gate } = ctx;
  const [rx, ry, rw, rh] = d.rect;
  const pad = d.pad;
  const cr = { x: rx - pad, y: ry - pad, w: rw + 2 * pad, h: rh + 2 * pad };
  const enter = EO(clamp01((f - (s.t1 - 4)) / 12));
  const scale = Math.min(1.5, 2048 / Math.max(rw, rh));
  const settled = d.revealAt + d.revealDur;
  const cap = d.caption;
  const tf = cap ? fitFont(cap.title, A.type.h1, rw * 0.84) : 0;
  const sf = cap && cap.sub ? fitFont(cap.sub, A.type.body * 1.05, rw * 0.84) : 0;
  const ck = cap ? ramp(f, cap.at, 16) : 0;
  return (
    <>
      {d.head ? <StationHead s={s} th={th} A={A} f={f} /> : null}
      <Drift f={f} o={{ seed: `${s.id}:colorize`, R: Math.hypot(cr.w, cr.h) / 2, start: settled, on: driftAllowed(A, cr) }} style={{ position: 'absolute', left: cr.x, top: cr.y, width: cr.w, height: cr.h }}>
        <div style={{ position: 'absolute', inset: 0, opacity: enter, transform: `scale(${lerp(1.03, 1, enter).toFixed(4)})` }}>
          {pad ? <div style={{ position: 'absolute', inset: 0, background: th.paper, border: `1px solid ${th.paperLine}`, borderRadius: 6, boxShadow: gate ? 'none' : `0 26px 60px ${th.shadow}` }} /> : null}
          <div style={{ position: 'absolute', left: pad, top: pad, width: rw, height: rh, overflow: 'hidden', borderRadius: d.cover ? 14 : 2, boxShadow: d.cover && !gate ? `0 30px 70px ${th.shadow}` : 'none' }}>
            <GLStage id={`${s.id}:colorize_reveal`} f={f} w={rw} h={rh} scale={scale} setup={setupGL(d, th, gate, rw, rh)} />
            {cap ? (
              <>
                <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: rh * 0.5, background: `linear-gradient(180deg, rgba(0,0,0,0) 0%, ${th.bg0} 100%)`, opacity: 0.82 * ck }} />
                <div style={{ position: 'absolute', left: rw * 0.06, bottom: rh * 0.07, fontFamily: th.sans, color: th.ink, opacity: ck, transform: `translateY(${lerp(24, 0, EO(ck)).toFixed(2)}px)` }}>
                  <div style={{ fontSize: tf, fontWeight: 900, lineHeight: 1.15, whiteSpace: 'nowrap' }}>{cap.title}</div>
                  {cap.sub ? <div style={{ marginTop: sf * 0.4, fontSize: sf, fontWeight: 600, color: th.inkDim, whiteSpace: 'nowrap' }}>{cap.sub}</div> : null}
                  <div style={{ marginTop: 14, width: Math.min(rw * 0.3, 280) * ck, height: 6, borderRadius: 3, background: th.accent }} />
                </div>
              </>
            ) : null}
          </div>
        </div>
      </Drift>
    </>
  );
};

export default definePlugin<D>({ id: 'colorize_reveal', View });
