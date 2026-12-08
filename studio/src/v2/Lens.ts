// V2 证物透镜（自研，独立实现，无第三方着色器代码）。
// 一个全屏三角形 + 一个片元着色器：
//   视野中心 uCenter（图片坐标 0..1，y 向下）、uZoom 放大、uK 径向桶形增益 r' = r·(1 + k·r²)、
//   至多 4 个荧光笔矩形（左→右擦入）、径向暗角。uZoom=1 且 uK=0 时逐像素等于原图（红线 4：先看全貌）。
// 纹理不翻转，直接用图片坐标系（y 向下），省掉所有坐标换算。

const VS = `
attribute vec2 p;
varying vec2 uv;
void main() {
  uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS = `
precision highp float;
varying vec2 uv;
uniform sampler2D img;
uniform vec2 uCenter;
uniform float uZoom;
uniform float uK;
uniform float uAspect;
uniform float uVig;
uniform int uN;
uniform vec4 uBox[4];
uniform float uWipe[4];
uniform float uAlpha[4];
uniform vec3 uInk;
uniform float uScreen;
void main() {
  vec2 d = uv - 0.5;
  d.x *= uAspect;
  float r = length(d);
  vec2 q = d * (1.0 + uK * r * r) / uZoom;
  q.x /= uAspect;
  vec2 s = uCenter + q;
  vec2 e = clamp(s, 0.0, 1.0);
  vec3 c = texture2D(img, e).rgb * (1.0 - clamp(length(s - e) * 14.0, 0.0, 1.0));
  for (int i = 0; i < 4; i++) {
    if (i >= uN) break;
    vec4 b = uBox[i];
    if (s.x >= b.x && s.x <= b.x + b.z * uWipe[i] && s.y >= b.y && s.y <= b.y + b.w) {
      vec3 m = uScreen > 0.5 ? 1.0 - (1.0 - c) * (1.0 - uInk) : c * uInk;
      c = mix(c, m, uAlpha[i]);
    }
  }
  c *= 1.0 - uVig * smoothstep(0.5, 1.0, r);
  gl_FragColor = vec4(c, 1.0);
}`;

export type LensBox = { box: [number, number, number, number]; wipe: number; alpha: number };
export type LensState = { cx: number; cy: number; zoom: number; k: number; vig: number; boxes: LensBox[]; ink: string; screen: boolean };

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

export class Lens {
  private gl: WebGLRenderingContext;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private ready = false;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    if (!gl) throw new Error('V2 Lens: WebGL unavailable');
    this.gl = gl;
    const mk = (t: number, src: string) => {
      const s = gl.createShader(t)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('V2 Lens shader: ' + gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram()!;
    gl.attachShader(pr, mk(gl.VERTEX_SHADER, VS));
    gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error('V2 Lens link: ' + gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    for (const n of ['uCenter', 'uZoom', 'uK', 'uAspect', 'uVig', 'uN', 'uBox', 'uWipe', 'uAlpha', 'uInk', 'uScreen']) this.loc[n] = gl.getUniformLocation(pr, n);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const [k, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  }

  load(image: HTMLImageElement, backingW: number, backingH: number) {
    const { gl } = this;
    this.canvas.width = Math.round(backingW);
    this.canvas.height = Math.round(backingH);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
    this.ready = true;
  }

  draw(s: LensState) {
    if (!this.ready) return;
    const { gl, loc } = this;
    gl.uniform2f(loc.uCenter, s.cx, s.cy);
    gl.uniform1f(loc.uZoom, s.zoom);
    gl.uniform1f(loc.uK, s.k);
    gl.uniform1f(loc.uAspect, this.canvas.width / Math.max(1, this.canvas.height));
    gl.uniform1f(loc.uVig, s.vig);
    const boxes = s.boxes.slice(0, 4);
    gl.uniform1i(loc.uN, boxes.length);
    const B = new Float32Array(16);
    const W = new Float32Array(4);
    const A = new Float32Array(4);
    boxes.forEach((b, i) => {
      B.set(b.box, i * 4);
      W[i] = Math.max(0, Math.min(1, b.wipe));
      A[i] = Math.max(0, Math.min(1, b.alpha));
    });
    gl.uniform4fv(loc.uBox, B);
    gl.uniform1fv(loc.uWipe, W);
    gl.uniform1fv(loc.uAlpha, A);
    const [r, g, b] = rgb(s.ink);
    gl.uniform3f(loc.uInk, r, g, b);
    gl.uniform1f(loc.uScreen, s.screen ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** 段落卸载时主动释放上下文，长片不会累积到 Chromium 的 WebGL 上限 */
  dispose() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
