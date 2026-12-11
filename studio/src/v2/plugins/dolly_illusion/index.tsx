// dolly_illusion —— 长焦扁平 → 3D 视错觉展开（P6-A · B 类空间穿梭 · 接管 flow / burst）
// 相机算法提炼自 vibe-motion/perspective-illusion 的 place()：
//   相机永远水平（竖线永远竖直）；W = 焦平面上框住的宽度，D = (W/2) / tan(hf/2)：保持 W、改 hf 就是 Dolly Zoom；
//   yaw = 绕焦点摆到拐角；el = 抬高相机 + 镜头位移（projectionMatrix.elements[9]），不俯仰。
// 视错觉：卡片前后错落在 z 轴上，但按长焦相机距离预先缩放 (D_flat − z) / D_flat → 长焦下精确拼成整齐网格海报；
//   镜头一拉开，远处的卡片退向消失点、纵深炸开。不照搬 4-pass 线稿与 32× 子采样：单 pass、几块平面，单帧 ≈ 几毫秒。
// 卡面：Canvas2D 2× 分辨率画（字体 th.sans、字体就绪走 GLStage.fonts），颜色全取 th；地面接触阴影随深 / 浅世界切换质感。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { StationHead } from '../../Prims';
import { clamp01, lerp } from '../../world';
import type { World } from '../../theme';

type Card = { kind: 'text' | 'img'; text?: string; src?: string; size?: [number, number]; f: number; col: number; row: number; rank: number; idx: number };
type Shot = { fov: number; W: number; yaw: number; el: number };
type Key = { f: number; shot: Shot };
/** 与 pipeline/v2_plugins/dolly_illusion.py build() 一一对应（area = ctx.box 内像素；角度 = 度） */
type D = { area: [number, number, number, number]; cols: number; rows: number; cards: Card[]; keys: Key[]; hi: number; fontPx: number; minPx: number };

const EIO = Easing.inOut(Easing.cubic);
const RAD = Math.PI / 180;
const W0 = 12; // 世界单位：平面态焦平面框住的宽度
const FLAT_FOV = 4;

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

/** 关键帧插值（log W / log fov，段内 easeInOut；与 perspective-illusion 一样 holds 速度为 0） */
const shotAt = (f: number, d: D): Shot => {
  const K = d.keys;
  if (f <= K[0].f) return K[0].shot;
  for (let j = 1; j < K.length; j++) {
    if (f <= K[j].f) {
      const u = EIO(clamp01((f - K[j - 1].f) / Math.max(1, K[j].f - K[j - 1].f)));
      const a = K[j - 1].shot;
      const b = K[j].shot;
      return { fov: Math.exp(lerp(Math.log(a.fov), Math.log(b.fov), u)), W: Math.exp(lerp(Math.log(a.W), Math.log(b.W), u)), yaw: lerp(a.yaw, b.yaw, u), el: lerp(a.el, b.el, u) };
    }
  }
  return K[K.length - 1].shot;
};

const layout = (d: D, aspect: number) => {
  const Hf = W0 / aspect;
  const cw = W0 / d.cols;
  const ch = Hf / d.rows;
  const Dflat = W0 / 2 / Math.tan((FLAT_FOV * RAD) / 2);
  const spacing = W0 * 0.55;
  return d.cards.map((c) => {
    const inRow = d.cards.filter((x) => x.row === c.row).length;
    const x0 = (c.col - (inRow - 1) / 2) * cw;
    const y0 = ((d.rows - 1) / 2 - c.row) * ch;
    const z = -c.rank * spacing;
    const s = (Dflat - z) / Dflat; // 长焦下的透视补偿：远卡放大、外移 → 平面态精确拼成网格
    let w = cw * 0.9;
    let h = Math.min(ch * 0.84, w * 0.62);
    if (c.kind === 'img' && c.size) {
      const k = Math.min((cw * 0.92) / c.size[0], (ch * 0.9) / c.size[1]);
      w = c.size[0] * k;
      h = c.size[1] * k;
    }
    return { x: x0 * s, y: y0 * s, z, w: w * s, h: h * s, base: { w, h } };
  });
};

const roundRect = (g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) => {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
};

/** 中文逐字折行（measureText） */
const wrapCanvas = (g: CanvasRenderingContext2D, text: string, maxW: number) => {
  const out: string[] = [];
  let cur = '';
  for (const ch of Array.from(text)) {
    if (cur && g.measureText(cur + ch).width > maxW && !'，。！？、；：'.includes(ch)) {
      out.push(cur);
      cur = ch;
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
};

const setupGL = (d: D, th: World, gate: boolean, aw: number, ah: number) => async (api: GLApi) => {
  const { THREE, renderer } = api;
  renderer!.setClearAlpha(0);
  const aspect = aw / ah;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(20, aspect, 0.5, 800);
  const L = layout(d, aspect);
  const pxPerUnit = aw / W0;
  const disposers: (() => void)[] = [];
  const cards: { mesh: InstanceType<typeof THREE.Mesh>; mat: InstanceType<typeof THREE.MeshBasicMaterial>; glow: InstanceType<typeof THREE.MeshBasicMaterial>; c: Card }[] = [];
  for (let i = 0; i < d.cards.length; i++) {
    const c = d.cards[i];
    const l = L[i];
    const cv = document.createElement('canvas');
    const k = 2; // 2× 分辨率画卡面
    cv.width = Math.min(2048, Math.round(l.base.w * pxPerUnit * k));
    cv.height = Math.min(2048, Math.round(l.base.h * pxPerUnit * k));
    const g = cv.getContext('2d')!;
    const r = Math.min(cv.width, cv.height) * 0.07;
    if (c.kind === 'text') {
      g.fillStyle = th.card;
      roundRect(g, 3, 3, cv.width - 6, cv.height - 6, r);
      g.fill();
      g.lineWidth = 4;
      g.strokeStyle = th.cardLine;
      g.stroke();
      g.fillStyle = th.accent;
      g.fillRect(3, cv.height * 0.18, Math.max(8, cv.width * 0.014), cv.height * 0.64);
      const pad = cv.width * 0.08;
      const ix = Math.max(d.minPx * k, Math.round(cv.height * 0.13));
      g.font = `800 ${ix}px ${th.mono}`;
      g.fillStyle = th.accent;
      g.textBaseline = 'top';
      g.fillText(String(c.idx + 1).padStart(2, '0'), pad, cv.height * 0.1);
      let fs = Math.round(d.fontPx * k);
      let lines: string[] = [];
      for (; fs >= d.minPx * k; fs -= 2) {
        g.font = `800 ${fs}px ${th.sans}`;
        lines = wrapCanvas(g, c.text || '', cv.width - pad * 2);
        if (lines.length * fs * 1.3 <= cv.height * 0.66 && lines.length <= 3) break;
      }
      g.fillStyle = th.ink;
      const y0 = cv.height * 0.12 + ix * 1.35;
      lines.slice(0, 3).forEach((t, j) => g.fillText(t, pad, y0 + j * fs * 1.3));
    } else {
      const im = await api.loadImage(c.src!);
      g.fillStyle = th.paper;
      roundRect(g, 0, 0, cv.width, cv.height, r * 0.4);
      g.fill();
      const p = Math.round(Math.min(cv.width, cv.height) * 0.035);
      const kk = Math.min((cv.width - 2 * p) / im.naturalWidth, (cv.height - 2 * p) / im.naturalHeight);
      const iw = im.naturalWidth * kk;
      const ih = im.naturalHeight * kk;
      g.drawImage(im, (cv.width - iw) / 2, (cv.height - ih) / 2, iw, ih);
    }
    const tex = api.canvasTexture(cv);
    tex.anisotropy = 8;
    const geo = new THREE.PlaneGeometry(l.w, l.h);
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(l.x, l.y, l.z);
    scene.add(mesh);
    const gGeo = new THREE.PlaneGeometry(l.w * 1.06, l.h * 1.1);
    const glow = new THREE.MeshBasicMaterial({ color: new THREE.Color(th.accent), transparent: true, opacity: 0, depthWrite: false });
    const gm = new THREE.Mesh(gGeo, glow);
    gm.position.set(l.x, l.y, l.z - 0.02);
    scene.add(gm);
    cards.push({ mesh, mat, glow, c });
    disposers.push(() => {
      tex.dispose();
      geo.dispose();
      mat.dispose();
      gGeo.dispose();
      glow.dispose();
    });
  }
  // 地面：接触阴影 + 世界锚定的淡网格（距离淡出：长焦平面态看不到地面，拉开后才出现）
  const Hf = W0 / aspect;
  const yFloor = -Math.max(...L.map((l) => -l.y + l.h / 2)) - 0.12;
  const sh = rgb(th.shadow);
  const ink = rgb(th.ink);
  const floorMat = new THREE.ShaderMaterial({
    uniforms: {
      // three 按着色器声明长度（6）展开 uniform 数组 → 不足 6 张卡必须补齐，否则 flatten() 读 undefined
      uCards: { value: Array.from({ length: 6 }, (_, i) => (L[i] ? new THREE.Vector4(L[i].x, L[i].z, L[i].w * 0.5, 0) : new THREE.Vector4(0, 0, 1, 0))) },
      uN: { value: L.length },
      uShadow: { value: new THREE.Vector3(sh[0], sh[1], sh[2]) },
      uGrid: { value: new THREE.Vector3(ink[0], ink[1], ink[2]) },
      uShadowA: { value: th.dark ? 0.55 : 0.32 },
      uGridA: { value: th.dark ? 0.07 : 0.09 },
      uCell: { value: Hf / 3 },
    },
    vertexShader: `
      varying vec3 vW;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform vec4 uCards[6];
      uniform int uN;
      uniform vec3 uShadow;
      uniform vec3 uGrid;
      uniform float uShadowA;
      uniform float uGridA;
      uniform float uCell;
      varying vec3 vW;
      void main() {
        float s = 0.0;
        for (int i = 0; i < 6; i++) {
          if (i >= uN) break;
          vec2 dlt = vec2(vW.x - uCards[i].x, (vW.z - uCards[i].y) * 3.2);
          s = max(s, exp(-dot(dlt, dlt) / (uCards[i].z * uCards[i].z * 0.5)));
        }
        vec2 q = vW.xz / uCell;
        vec2 fw = fwidth(q);
        vec2 gd = abs(fract(q + 0.5) - 0.5) / max(fw, vec2(1e-4));
        float line = 1.0 - clamp(min(gd.x, gd.y), 0.0, 1.0);
        float fade = 1.0 - smoothstep(30.0, 90.0, length(vW.xz));
        float a = max(s * uShadowA, line * uGridA) * fade;
        vec3 c = mix(uGrid, uShadow, step(line * uGridA, s * uShadowA));
        gl_FragColor = vec4(c, a);
      }`,
    transparent: true,
    depthWrite: false,
  });
  const floorGeo = new THREE.PlaneGeometry(240, 240);
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = yFloor;
  floor.renderOrder = -1;
  floor.visible = !gate;
  scene.add(floor);
  disposers.push(() => {
    floorGeo.dispose();
    floorMat.dispose();
  });
  const place = (s: Shot) => {
    const hf = s.fov * RAD;
    const D = s.W / 2 / Math.tan(hf / 2);
    const yw = s.yaw * RAD;
    const camX = Math.sin(yw) * D;
    const camZ = Math.cos(yw) * D;
    cam.fov = (2 * Math.atan(Math.tan(hf / 2) / aspect)) / RAD;
    const vt = Math.tan(hf / 2) / aspect;
    const te = Math.tan(s.el * RAD);
    const camY = D * te;
    cam.position.set(camX, camY, camZ);
    cam.lookAt(camX - Math.sin(yw), camY, camZ - Math.cos(yw));
    cam.near = Math.max(0.3, D * 0.2);
    cam.far = D + 300;
    cam.updateProjectionMatrix();
    cam.projectionMatrix.elements[9] = -te / vt; // 镜头位移：抬高相机后焦点仍居中（不俯仰）
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
  };
  return {
    render: (f: number) => {
      place(shotAt(f, d));
      cards.forEach((x, i) => {
        const o = clamp01((f - (d.keys[0].f - 4 + i * 4)) / 10);
        x.mat.opacity = o;
        const at = x.c.f;
        const hot = f >= at ? (1 - clamp01((f - at) / 18)) * 0.65 + (x.c.idx === d.hi || x.c.kind === 'text' ? 0.3 : 0) : 0;
        x.glow.opacity = gate ? 0 : hot * o;
      });
      renderer!.render(scene, cam);
    },
    dispose: () => disposers.forEach((fn) => fn()),
  };
};

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, gate } = ctx;
  const [ax, ay, aw, ah] = d.area;
  const fonts = [`800 ${Math.round(d.fontPx * 2)}px ${th.sans}`, `800 ${Math.round(d.minPx * 2)}px ${th.mono}`];
  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <div style={{ position: 'absolute', left: ax, top: ay, width: aw, height: ah, opacity: clamp01((f - (s.t1 - 6)) / 10) }}>
        <GLStage id={`${s.id}:dolly_illusion`} f={f} w={aw} h={ah} three fonts={fonts} setup={setupGL(d, th, gate, aw, ah)} />
      </div>
    </>
  );
};

export default definePlugin<D>({ id: 'dolly_illusion', View });
