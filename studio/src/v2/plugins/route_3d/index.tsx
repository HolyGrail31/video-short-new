// route_3d —— 3D 地球航线 / 资金飞线（P6-A · B 类空间穿梭 · 接管 flow）
// 构图参考 vibe-motion/threejs-earth（地球 + 发光飞线 + 节点），不用 Puppeteer / CDN / 外网贴图：
//   地球 = 程序化着色器（经纬网格 + 点阵 + 朝光面明暗 + 边缘大气光），所有颜色由 th 经 uniform 传入；
//   飞线 = 大圆插值 + 抬升弧线的 TubeGeometry，片元按 uv.x（沿线 0..1）与进度裁切，线头发光；
//   旋转 / 镜头 / 节点脉冲全部是 f 的纯函数（关键帧由编译器给出：先转到第 1 站，之后每段转到"上一站→这一站"中点）；
//   节点标牌是 DOM：与 GL 用同一个 project() 纯函数算屏幕位置，背面淡出，口播说到才出现（不剧透后面的站）。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { StationHead } from '../../Prims';
import { clamp01, lerp, pop } from '../../world';
import type { World } from '../../theme';

type Node = { f: number; lat: number; lon: number; lines: string[]; city: string };
type Key = { f: number; dur: number; yaw: number; pitch: number };
/** 与 pipeline/v2_plugins/route_3d.py build() 一一对应（坐标 = ctx.box 内像素；角度 = 弧度） */
type D = { area: [number, number, number, number]; radius: number; nodes: Node[]; keys: Key[]; spin: number; arcLead: number; arcDur: number };

const FOV = 30;
const EIO = Easing.inOut(Easing.cubic);
const EO = Easing.out(Easing.cubic);
const RAD = Math.PI / 180;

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

/** 单位球坐标：lon = 0 朝 +z（镜头），y 向上 */
const sph = (lat: number, lon: number): [number, number, number] => [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];

/** 地球姿态（纯 f）：关键帧增量叠加（与 Episode.holdAt 同结构）+ 极慢自转 */
const poseAt = (f: number, d: D) => {
  const K = d.keys;
  let yaw = K[0].yaw;
  let pitch = K[0].pitch;
  for (let j = 1; j < K.length; j++) {
    const e = EIO(clamp01((f - K[j].f) / Math.max(1, K[j].dur)));
    yaw += (K[j].yaw - K[j - 1].yaw) * e;
    pitch += (K[j].pitch - K[j - 1].pitch) * e;
  }
  return { yaw: yaw + d.spin * Math.max(0, f - K[0].f), pitch };
};

/** 与 three Euler 'XYZ'（v' = Rx·Ry·v）同式 */
const rot = (v: [number, number, number], yaw: number, pitch: number): [number, number, number] => {
  const x1 = v[0] * Math.cos(yaw) + v[2] * Math.sin(yaw);
  const z1 = -v[0] * Math.sin(yaw) + v[2] * Math.cos(yaw);
  const y2 = v[1] * Math.cos(pitch) - z1 * Math.sin(pitch);
  const z2 = v[1] * Math.sin(pitch) + z1 * Math.cos(pitch);
  return [x1, y2, z2];
};

/** 镜头距离：单位球的屏幕半径 = radius × 画布高（与画布像素无关） */
const camDist = (d: D) => 1 / (2 * d.radius * Math.tan((FOV * RAD) / 2));

/** 世界点 → 画布像素（PerspectiveCamera(FOV) 在 (0,0,dist) 看 −z） */
const project = (p: [number, number, number], d: D, sc: number) => {
  const [, , W, H] = d.area;
  const dist = camDist(d);
  const t = Math.tan((FOV * RAD) / 2);
  const zc = dist - p[2] * sc;
  return { x: W / 2 + ((p[0] * sc) / zc / (t * (W / H))) * (W / 2), y: H / 2 - ((p[1] * sc) / zc / t) * (H / 2) };
};

const introAt = (f: number, d: D) => EO(clamp01((f - d.keys[0].f) / 20));
const arcProg = (f: number, d: D, j: number) => clamp01((f - (d.nodes[j].f - d.arcLead)) / d.arcDur);

const setupGL = (d: D, th: World, gate: boolean) => async (api: GLApi) => {
  const { THREE, renderer } = api;
  const [, , W, H] = d.area;
  renderer!.setClearAlpha(0);
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(FOV, W / H, 0.1, 100);
  cam.position.set(0, 0, camDist(d));
  const globe = new THREE.Group();
  scene.add(globe);
  const fill = rgb(th.dark ? th.card : th.paper);
  const ink = rgb(th.ink);
  const acc = rgb(th.accent);
  const acc2 = rgb(th.accent2);
  const V3 = (c: [number, number, number]) => new THREE.Vector3(c[0], c[1], c[2]);
  const sphereMat = new THREE.ShaderMaterial({
    uniforms: { uFill: { value: V3(fill) }, uGrid: { value: V3(ink) }, uRim: { value: V3(acc) }, uDark: { value: th.dark ? 1 : 0 }, uGate: { value: gate ? 1 : 0 } },
    vertexShader: `
      varying vec3 vP;
      varying vec3 vN;
      void main() {
        vP = position;
        vN = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 uFill;
      uniform vec3 uGrid;
      uniform vec3 uRim;
      uniform float uDark;
      uniform float uGate;
      varying vec3 vP;
      varying vec3 vN;
      const vec3 VIEW = vec3(0.0, 0.0, 1.0); // g-skin-ok 视线方向（非颜色）
      const vec3 SUNDIR = vec3(-0.42, 0.5, 0.76); // g-skin-ok 光照方向（非颜色）
      float gridLine(float v, float step) {
        float q = v / step;
        float w = fwidth(q);
        float d = abs(fract(q + 0.5) - 0.5);
        return 1.0 - smoothstep(w * 0.6, w * 1.6, d);
      }
      void main() {
        vec3 p = normalize(vP);
        float lat = asin(clamp(p.y, -1.0, 1.0));
        float lon = atan(p.x, p.z);
        float line = max(gridLine(lat, 0.2618), gridLine(lon, 0.2618)) * (1.0 - smoothstep(1.25, 1.5, abs(lat)));
        vec2 cell = vec2(lat / 0.0611, lon * cos(lat) / 0.0611);
        float dotm = 1.0 - smoothstep(0.16, 0.24, length(fract(cell) - 0.5));
        float lit = 0.62 + 0.38 * max(dot(normalize(vN), normalize(SUNDIR)), 0.0);
        float fres = pow(1.0 - max(dot(normalize(vN), VIEW), 0.0), 2.4);
        vec3 base = uFill * lit;
        base = mix(base, uGrid, (line * 0.32 + dotm * 0.1) * (1.0 - uGate * 0.6));
        base += uRim * fres * (uDark > 0.5 ? 0.95 : 0.45) * (1.0 - uGate);
        gl_FragColor = vec4(base, 1.0);
      }`,
  });
  const sphGeo = new THREE.SphereGeometry(1, 96, 64);
  globe.add(new THREE.Mesh(sphGeo, sphereMat));
  // 飞线
  const arcMats: InstanceType<typeof THREE.ShaderMaterial>[] = [];
  const arcGeos: InstanceType<typeof THREE.TubeGeometry>[] = [];
  for (let j = 1; j < d.nodes.length; j++) {
    const a = V3(sph(d.nodes[j - 1].lat, d.nodes[j - 1].lon));
    const b = V3(sph(d.nodes[j].lat, d.nodes[j].lon));
    const ang = a.angleTo(b);
    const lift = 0.08 + 0.32 * (ang / Math.PI);
    const pts: InstanceType<typeof THREE.Vector3>[] = [];
    for (let i = 0; i <= 48; i++) {
      const t = i / 48;
      const s = Math.sin(ang) < 1e-4 ? a.clone() : a.clone().multiplyScalar(Math.sin((1 - t) * ang) / Math.sin(ang)).add(b.clone().multiplyScalar(Math.sin(t * ang) / Math.sin(ang)));
      pts.push(s.normalize().multiplyScalar(1.004 + lift * Math.sin(Math.PI * t)));
    }
    const geo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 96, 0.0085, 6, false);
    const mat = new THREE.ShaderMaterial({
      uniforms: { uProg: { value: 0 }, uCol: { value: V3(acc) }, uHead: { value: V3(acc2) }, uAlpha: { value: 1 } },
      vertexShader: `
        varying float vT;
        void main() {
          vT = uv.x;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform float uProg;
        uniform vec3 uCol;
        uniform vec3 uHead;
        uniform float uAlpha;
        varying float vT;
        void main() {
          if (vT > uProg) discard;
          float hd = smoothstep(uProg - 0.14, uProg, vT) * step(uProg, 0.999);
          gl_FragColor = vec4(mix(uCol, uHead, hd), uAlpha * (0.7 + 0.3 * hd));
        }`,
      transparent: true,
      depthWrite: false,
      blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    arcGeos.push(geo);
    arcMats.push(mat);
    globe.add(new THREE.Mesh(geo, mat));
  }
  // 节点：亮点 + 脉冲环
  const dotGeo = new THREE.SphereGeometry(0.024, 16, 12);
  const ringGeo = new THREE.RingGeometry(0.034, 0.046, 40);
  const dots: { m: InstanceType<typeof THREE.MeshBasicMaterial>; ring: InstanceType<typeof THREE.Mesh>; rm: InstanceType<typeof THREE.MeshBasicMaterial> }[] = [];
  d.nodes.forEach((nd) => {
    const p = V3(sph(nd.lat, nd.lon)).multiplyScalar(1.006);
    const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(th.accent2), transparent: true });
    const dot = new THREE.Mesh(dotGeo, m);
    dot.position.copy(p);
    globe.add(dot);
    const rm = new THREE.MeshBasicMaterial({ color: new THREE.Color(th.accent), transparent: true, side: THREE.DoubleSide, depthWrite: false });
    const ring = new THREE.Mesh(ringGeo, rm);
    ring.position.copy(p);
    ring.lookAt(p.clone().multiplyScalar(2));
    globe.add(ring);
    dots.push({ m, ring, rm });
  });
  return {
    render: (f: number) => {
      const ps = poseAt(f, d);
      const sc = lerp(0.86, 1, introAt(f, d));
      globe.rotation.set(ps.pitch, ps.yaw, 0, 'XYZ');
      globe.scale.setScalar(sc);
      arcMats.forEach((m, i) => {
        m.uniforms.uProg.value = arcProg(f, d, i + 1);
      });
      d.nodes.forEach((nd, j) => {
        const on = f >= nd.f;
        const pk = clamp01((f - nd.f) / 22);
        dots[j].m.opacity = on ? 1 : 0.32;
        dots[j].ring.visible = on && !gate && pk < 1;
        dots[j].ring.scale.setScalar(1 + 2.6 * EO(pk));
        dots[j].rm.opacity = 1 - pk;
      });
      renderer!.render(scene, cam);
    },
    dispose: () => {
      sphGeo.dispose();
      sphereMat.dispose();
      arcGeos.forEach((g) => g.dispose());
      arcMats.forEach((m) => m.dispose());
      dotGeo.dispose();
      ringGeo.dispose();
      dots.forEach((x) => {
        x.m.dispose();
        x.rm.dispose();
      });
    },
  };
};

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, gate } = ctx;
  const [ax, ay, aw, ah] = d.area;
  const ps = poseAt(f, d);
  const sc = lerp(0.86, 1, introAt(f, d));
  const cen = { x: aw / 2, y: ah / 2 };
  const rpx = d.radius * ah * sc;
  let active = -1;
  d.nodes.forEach((nd, j) => {
    if (f >= nd.f) active = j;
  });
  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <div style={{ position: 'absolute', left: ax, top: ay, width: aw, height: ah, opacity: clamp01((f - (s.t1 - 6)) / 12) }}>
        {!gate ? <div style={{ position: 'absolute', left: cen.x - rpx * 1.5, top: cen.y - rpx * 1.5, width: rpx * 3, height: rpx * 3, borderRadius: '50%', background: `radial-gradient(circle, ${th.accent} 0%, rgba(0,0,0,0) 62%)`, opacity: th.dark ? 0.22 : 0.1 }} /> : null}
        <GLStage id={`${s.id}:route_3d`} f={f} w={aw} h={ah} three setup={setupGL(d, th, gate)} />
        {d.nodes.map((nd, j) => {
          if (f < nd.f || j < active - 1) return null; // 没说到的站不出标牌；只保留当前站 + 上一站（更早的站只留亮点，标牌不堆叠）
          const w3 = rot(sph(nd.lat, nd.lon), ps.yaw, ps.pitch);
          const vis = clamp01((w3[2] - 0.05) / 0.25);
          if (vis <= 0.01) return null;
          const p = project([w3[0] * 1.01, w3[1] * 1.01, w3[2] * 1.01], d, sc);
          const dx = p.x - cen.x;
          const dy = p.y - cen.y;
          const len = Math.max(1, Math.hypot(dx, dy));
          const on = j === active;
          const fs = on ? A.type.body : A.type.label;
          const k = pop(f, nd.f, 13, 190);
          const ax2 = p.x + (dx / len) * 30;
          const ay2 = p.y + (dy / len) * 30;
          const right = dx >= 0;
          const lw = Math.max(...nd.lines.map((t) => Array.from(t).reduce((a, ch) => a + (ch.charCodeAt(0) < 0x2e80 ? 0.58 : 1), 0))) * fs + fs * 1.4;
          const lh = nd.lines.length * fs * 1.25 + fs * 0.7;
          const lx = Math.max(6, Math.min(aw - lw - 6, right ? ax2 : ax2 - lw));
          const ly = Math.max(6, Math.min(ah - lh - 6, ay2 - lh / 2));
          return (
            <div key={j} style={{ position: 'absolute', left: lx, top: ly, width: lw, opacity: vis * clamp01(k * 1.4) * (on ? 1 : 0.72), transform: `scale(${lerp(0.8, 1, k).toFixed(4)})`, transformOrigin: right ? '0 50%' : '100% 50%', padding: `${fs * 0.35}px ${fs * 0.7}px`, borderRadius: 12, background: on ? th.accent : th.card, border: `1px solid ${on ? th.accent : th.cardLine}`, boxShadow: gate ? 'none' : `0 12px 30px ${th.shadow}`, fontFamily: th.sans, fontSize: fs, fontWeight: on ? 800 : 600, lineHeight: 1.25, color: on ? th.onAccent : th.ink, whiteSpace: 'nowrap' }}>
              {nd.lines.map((t, i) => (
                <div key={i}>{t}</div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
};

export default definePlugin<D>({ id: 'route_3d', View });
