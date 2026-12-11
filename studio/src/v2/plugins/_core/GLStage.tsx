// P6-0 GLStage：插件唯一允许的 WebGL 入口（WebGL2 + 可选 three.js 核心库 0.170.0；不用 fiber / @remotion/three）。
// 铁桶保护（v2_spec.json → plugins.gl）：
//   ① 硬件校验：渲染时读取 UNMASKED_RENDERER，命中 softwarePattern（SwiftShader / llvmpipe / Basic Render）或
//      不匹配 requirePattern（Direct3D11）→ 立即 cancelRender("[V2-GPU-FUSE] …")，v2_render.py 识别后重试该块（≤ 2 次）；
//   ② webglcontextlost → 立即 cancelRender("[V2-GPU-LOST] …")（同样可重试），绝不出半黑帧；
//   ③ 单标签页同时存活的 GLStage 上下文 ≤ maxContexts（2），超出 = 编排 bug → "[V2-GPU-BUDGET]"（不重试，编译器门禁已保证不会发生）；
//   ④ 卸载：scene.dispose → renderer.dispose → WEBGL_lose_context.loseContext()（先摘掉 lost 监听，不误报）；
//   ⑤ 字体就绪门控：document.fonts.ready + 指定字体 load 完成前 delayRender，canvas 文字纹理不会用回退字体；
//   ⑥ 每帧在 useLayoutEffect 里同步 render(f)：render 必须是 f 的纯函数（不许累加状态），preserveDrawingBuffer 保证截图拿到这一帧。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cancelRender, continueRender, delayRender, getRemotionEnvironment, staticFile } from 'remotion';
import * as THREE from 'three';
import SPEC from '../../v2_spec.json';

const G = SPEC.plugins.gl;
let LIVE = 0;

export type GLApi = {
  gl: WebGL2RenderingContext;
  canvas: HTMLCanvasElement;
  /** CSS 尺寸（= 站点内容坐标像素） */
  w: number;
  h: number;
  /** 绘制缓冲倍率（canvas 实际像素 = w·scale × h·scale） */
  scale: number;
  /** three 核心库命名空间（props.three = true 时才会创建 renderer） */
  THREE: typeof THREE;
  renderer: THREE.WebGLRenderer | null;
  /** UNMASKED_RENDERER 字符串（例：ANGLE (NVIDIA … Direct3D11 …)） */
  gpu: string;
  /** 载入 public/ 下的图片（plan 里的 src，如 "_v2/1122/8f6cdf2a.png"）或 data:/http(s) URL */
  loadImage: (src: string) => Promise<HTMLImageElement>;
  /** 载入为 three 纹理（sRGB、mipmap、最长边 ≤ maxTex） */
  loadTexture: (src: string) => Promise<THREE.Texture>;
  /** 把 2D canvas（例：用 th.sans 画好的标题卡）转成 three 纹理 */
  canvasTexture: (c: HTMLCanvasElement) => THREE.CanvasTexture;
};
export type GLScene = { render: (f: number) => void; dispose?: () => void };
export type GLStageProps = {
  /** 唯一 id（用于 delayRender 标签与报错定位），建议 `${s.id}:${pluginId}` */
  id: string;
  /** 当前合成帧（ctx.f） */
  f: number;
  /** CSS 尺寸 */
  w: number;
  h: number;
  /** 绘制缓冲倍率，默认 1；文字纹理需要锐利时 ≤ 2 */
  scale?: number;
  /** true = 创建 THREE.WebGLRenderer（共享同一个 WebGL2 上下文） */
  three?: boolean;
  /** 渲染前必须加载完成的字体，例：['900 64px "Microsoft YaHei"'] */
  fonts?: string[];
  /** 一次性初始化（可 async：载图 / 建场景）；返回每帧 render(f) 与可选 dispose */
  setup: (api: GLApi) => GLScene | Promise<GLScene>;
  style?: React.CSSProperties;
};

const fuse = (tag: string, msg: string) => {
  const e = new Error(`[${tag}] ${msg}`);
  cancelRender(e);
  return e;
};

const resolveSrc = (src: string) => (/^(data:|blob:|https?:)/.test(src) ? src : staticFile(src));

export const GLStage: React.FC<GLStageProps> = ({ id, f, w, h, scale = 1, three = false, fonts, setup, style }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const scene = useRef<GLScene | null>(null);
  const fr = useRef(f);
  fr.current = f;
  const [handle] = useState(() => delayRender(`GLStage ${id}`, { timeoutInMilliseconds: 60000 }));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let dead = false;
    let released = false;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        continueRender(handle);
      }
    };
    const canvas = ref.current!;
    if (LIVE >= G.maxContexts) {
      fuse('V2-GPU-BUDGET', `${id}: 同一标签页已有 ${LIVE} 个 GLStage 上下文（上限 ${G.maxContexts}）——编排错误，请检查 v2_compile 的 GL 并发门禁`);
      return;
    }
    LIVE++;
    const release = () => {
      if (!released) {
        released = true;
        LIVE--;
      }
    };
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' }) as WebGL2RenderingContext | null;
    if (!gl) {
      release();
      fuse('V2-GPU-FUSE', `${id}: WebGL2 不可用`);
      return;
    }
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const rendering = getRemotionEnvironment().isRendering;
    const soft = new RegExp(G.softwarePattern, 'i').test(gpu);
    const req = G.requirePattern ? new RegExp(G.requirePattern, 'i').test(gpu) : true;
    if ((soft || !req) && !G.allowSoftware) {
      if (rendering) {
        release();
        fuse('V2-GPU-FUSE', `${id}: 检测到${soft ? '软件渲染' : '非硬件 D3D11 渲染器'}「${gpu}」，单帧会慢 60 倍——熔断，由 v2_render.py 重试本块`);
        return;
      }
      console.warn(`[V2-GPU] 预览环境渲染器「${gpu}」不是硬件 D3D11（仅预览告警，渲染时会熔断）`);
    }
    const onLost = (e: Event) => {
      e.preventDefault();
      fuse('V2-GPU-LOST', `${id}: WebGL 上下文丢失（webglcontextlost），立即中止本块渲染`);
    };
    canvas.addEventListener('webglcontextlost', onLost, false);
    const renderer = three ? new THREE.WebGLRenderer({ canvas, context: gl, antialias: true, alpha: true, preserveDrawingBuffer: true }) : null;
    if (renderer) {
      renderer.setPixelRatio(1);
      renderer.setSize(Math.round(w * scale), Math.round(h * scale), false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
    }
    const loadImage = (src: string) =>
      new Promise<HTMLImageElement>((ok, bad) => {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => ok(im);
        im.onerror = () => bad(new Error(`[V2-PLUGIN] ${id}: 图片载入失败 ${src}`));
        im.src = resolveSrc(src);
      });
    const fit = (im: HTMLImageElement): HTMLImageElement | HTMLCanvasElement => {
      const m = Math.max(im.naturalWidth, im.naturalHeight);
      if (m <= G.maxTex) return im;
      const k = G.maxTex / m;
      const c = document.createElement('canvas');
      c.width = Math.round(im.naturalWidth * k);
      c.height = Math.round(im.naturalHeight * k);
      c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height);
      return c;
    };
    const loadTexture = async (src: string) => {
      const t = new THREE.Texture(fit(await loadImage(src)) as any);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      t.needsUpdate = true;
      return t;
    };
    const canvasTexture = (c: HTMLCanvasElement) => {
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      return t;
    };
    const api: GLApi = { gl, canvas, w, h, scale, THREE, renderer, gpu, loadImage, loadTexture, canvasTexture };
    const fontReady = Promise.all([document.fonts.ready, ...(fonts || []).map((x) => document.fonts.load(x))]);
    fontReady
      .then(() => setup(api))
      .then((sc) => {
        if (dead) {
          sc.dispose?.();
          return;
        }
        scene.current = sc;
        sc.render(fr.current);
        setReady(true);
        finish();
      })
      .catch((e) => cancelRender(e instanceof Error ? e : new Error(`[V2-PLUGIN] ${id}: ${String(e)}`)));
    return () => {
      dead = true;
      canvas.removeEventListener('webglcontextlost', onLost, false);
      try {
        scene.current?.dispose?.();
        renderer?.dispose();
      } finally {
        scene.current = null;
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        release();
        finish();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (!ready || !scene.current) return;
    const t0 = performance.now();
    scene.current.render(f);
    const g = ((window as any).__V2GL = (window as any).__V2GL || { frames: 0, ms: 0, max: 0 });
    const dt = performance.now() - t0;
    g.frames++;
    g.ms += dt;
    g.max = Math.max(g.max, dt);
  }, [f, ready]);

  return <canvas ref={ref} width={Math.round(w * scale)} height={Math.round(h * scale)} style={{ position: 'absolute', left: 0, top: 0, width: w, height: h, ...style }} />;
};

/** 当前标签页存活的 GLStage 上下文数（调试用） */
export const glLive = () => LIVE;
