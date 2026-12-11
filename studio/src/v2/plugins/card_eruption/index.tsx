// card_eruption —— 天女散花 3D 翻转（C 类 hero_fx，复刻猫学长经典 4 拍运镜）
// 1. 暗场轮廓光锚点（静）→ 2. Z 轴迎面炸出 + 近景擦镜（爆）→ 3. 半空 3D 翻面收敛/展阵 → 4. 镜面倒影地板缓慢推镜（动中有静）
import React from 'react';
import type * as THREE from 'three';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { hash01, hashRange, hashSigned } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, headH } from '../../Prims';
import { clamp01, lerp } from '../../world';
import type { World } from '../../theme';

type ImgItem = { src: string; size: [number, number]; dark?: boolean };

export type CardEruptionData = {
  imgs: ImgItem[];
  coreIdx: number;
  cardTitle: string;
  cardSub: string;
  tags: string[];
  boomAt: number;
  flipAt: number;
  landAt: number;
  endAt: number;
};

type CardSpec = {
  idx: number;
  isReal: boolean;
  isFlyby: boolean;
  realIdx: number;
  burstX: number;
  burstY: number;
  burstZ: number;
  burstRx: number;
  burstRy: number;
  burstRz: number;
  landX: number;
  landY: number;
  landZ: number;
  landRx: number;
  landRy: number;
  landRz: number;
  scale: number;
  delay: number;
  phase: number;
  blurFront: boolean;
};

const FOV = 38;
const TOTAL_CARDS = 30;

const drawRoundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) => {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
};

/** 2x Canvas2D 绘制统一发光结论卡背面（严格吃 World 主题色） */
const makeUnifiedCardCanvas = (th: World, title: string, sub: string, badge: string): HTMLCanvasElement => {
  const cw = 360;
  const ch = 460;
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d')!;

  drawRoundRect(g, 8, 8, cw - 16, ch - 16, 26);
  const bg = g.createLinearGradient(0, 0, cw, ch);
  if (th.dark) {
    bg.addColorStop(0, th.bg1);
    bg.addColorStop(0.55, th.card);
    bg.addColorStop(1, th.bg0);
  } else {
    bg.addColorStop(0, th.paper);
    bg.addColorStop(1, th.card);
  }
  g.fillStyle = bg;
  g.fill();

  g.save();
  drawRoundRect(g, 8, 8, cw - 16, ch - 16, 26);
  g.clip();
  const rad = g.createRadialGradient(cw * 0.5, ch * 0.22, 12, cw * 0.5, ch * 0.28, cw * 0.72);
  rad.addColorStop(0, th.accent);
  rad.addColorStop(1, 'rgba(0,0,0,0)');
  g.globalAlpha = th.dark ? 0.34 : 0.14;
  g.fillStyle = rad;
  g.fillRect(0, 0, cw, ch);
  g.restore();

  drawRoundRect(g, 8, 8, cw - 16, ch - 16, 26);
  g.lineWidth = 4;
  g.strokeStyle = th.accent;
  g.stroke();

  drawRoundRect(g, 20, 20, cw - 40, ch - 40, 18);
  g.lineWidth = 1.5;
  g.strokeStyle = th.cardLine;
  g.stroke();

  g.fillStyle = th.accent;
  drawRoundRect(g, 36, 38, 128, 34, 17);
  g.fill();
  g.fillStyle = th.onAccent;
  g.font = `700 18px ${th.sans}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(badge.slice(0, 6), 100, 56);

  const clean = (title || '核心聚焦').trim();
  const lines = clean.length > 5 ? [clean.slice(0, Math.ceil(clean.length / 2)), clean.slice(Math.ceil(clean.length / 2), 12)] : [clean];
  g.fillStyle = th.dark ? th.ink : th.paperInk;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const fs = lines.length > 1 ? 52 : 62;
  g.font = `900 ${fs}px ${th.sans}`;
  lines.forEach((ln, i) => {
    const yy = ch * 0.46 + (i - (lines.length - 1) / 2) * (fs * 1.24);
    g.fillText(ln, cw * 0.5, yy, cw - 68);
  });

  g.fillStyle = th.accent2;
  drawRoundRect(g, cw * 0.5 - 38, ch * 0.67, 76, 6, 3);
  g.fill();

  g.fillStyle = th.dark ? th.inkDim : th.paperDim;
  g.font = `600 22px ${th.sans}`;
  g.fillText((sub || 'SIGNAL FOCUS').slice(0, 12), cw * 0.5, ch * 0.78, cw - 72);

  return c;
};

/** 绘制中央发光手机/石碑锚点纹理 */
const makeMonolithCanvas = (th: World, title: string, lit: boolean): HTMLCanvasElement => {
  const cw = 320;
  const ch = 600;
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d')!;

  drawRoundRect(g, 10, 10, cw - 20, ch - 20, 44);
  const bg = g.createLinearGradient(0, 0, 0, ch);
  if (lit) {
    bg.addColorStop(0, th.accent);
    bg.addColorStop(1, th.dark ? th.bg1 : th.card);
  } else {
    bg.addColorStop(0, th.dark ? th.bg0 : th.card);
    bg.addColorStop(1, th.bg1);
  }
  g.fillStyle = bg;
  g.fill();

  drawRoundRect(g, 10, 10, cw - 20, ch - 20, 44);
  g.lineWidth = lit ? 6 : 4;
  g.strokeStyle = lit ? th.accent2 : th.accent;
  g.stroke();

  if (lit) {
    g.fillStyle = th.onAccent;
    g.globalAlpha = 0.55;
    drawRoundRect(g, cw * 0.5 - 38, 32, 76, 8, 4);
    g.fill();
    g.globalAlpha = 1;

    const clean = (title || '焦点').trim();
    const lines = clean.length > 4 ? [clean.slice(0, 4), clean.slice(4, 8)] : [clean];
    g.fillStyle = th.onAccent;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `900 54px ${th.sans}`;
    lines.forEach((ln, i) => {
      g.fillText(ln, cw * 0.5, ch * 0.48 + (i - (lines.length - 1) / 2) * 68, cw - 56);
    });
  }

  return c;
};

/** 氛围信息卡正面（带真实关键词，避免单调色块） */
const makeNoiseCardCanvas = (th: World, tag: string, variant: number, blur: boolean): HTMLCanvasElement => {
  const cw = 320;
  const ch = 400;
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d')!;
  if (blur) g.filter = 'blur(5px)';

  drawRoundRect(g, 8, 8, cw - 16, ch - 16, 22);
  g.fillStyle = variant % 2 === 0 ? th.paper : th.card;
  g.fill();

  drawRoundRect(g, 8, 8, cw - 16, ch - 16, 22);
  g.lineWidth = 3;
  g.strokeStyle = variant % 3 === 0 ? th.accent : th.cardLine;
  g.stroke();

  g.fillStyle = variant % 2 === 0 ? th.accent : th.accent2;
  drawRoundRect(g, 26, 28, cw - 52, 46, 10);
  g.fill();

  g.fillStyle = variant % 2 === 0 ? th.paperInk : th.ink;
  g.font = `900 44px ${th.sans}`;
  g.textAlign = 'left';
  g.textBaseline = 'top';
  g.fillText((tag || '热点信号').slice(0, 6), 28, 106, cw - 56);

  g.fillStyle = variant % 2 === 0 ? th.paperDim : th.inkDim;
  g.globalAlpha = 0.45;
  drawRoundRect(g, 28, 186, cw - 88, 16, 6);
  g.fill();
  drawRoundRect(g, 28, 218, cw - 130, 16, 6);
  g.fill();
  g.globalAlpha = 1;

  g.fillStyle = th.accent;
  drawRoundRect(g, cw - 96, ch - 84, 66, 46, 12);
  g.fill();
  return c;
};

/** 柔和径向光晕纹理 */
const makeGlowCanvas = (color: string): HTMLCanvasElement => {
  const s = 256;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const g = c.getContext('2d')!;
  const rad = g.createRadialGradient(s / 2, s / 2, 4, s / 2, s / 2, s / 2);
  rad.addColorStop(0, color);
  rad.addColorStop(0.45, color);
  rad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = rad;
  g.fillRect(0, 0, s, s);
  return c;
};

/** 生成 30 张卡片的 100% 确定性空间轨道 */
const buildCardSpecs = (seed: string, W: number, H: number, realCount: number, isShowcase: boolean, aspect: string): CardSpec[] => {
  const specs: CardSpec[] = [];
  const portrait = aspect === '9:16';
  const spreadX = W * (portrait ? 0.52 : 0.56);
  const spreadY = H * (portrait ? 0.44 : 0.42);
  const cols = aspect === '16:9' ? Math.min(3, Math.max(2, Math.ceil(realCount / 2))) : 2;
  const rows = Math.max(1, Math.ceil(realCount / cols));

  for (let i = 0; i < TOTAL_CARDS; i++) {
    const isReal = i < realCount;
    const isFlyby = !isReal && i < realCount + 5;
    const u3 = hash01(seed, 'bz', i);

    const angle = (i / TOTAL_CARDS) * Math.PI * 2 + hash01(seed, 'ang', i) * 0.45;
    const radius = isFlyby ? lerp(0.55, 0.95, hash01(seed, 'fr', i)) : lerp(0.24, 0.96, u3);
    const burstX = Math.cos(angle) * spreadX * radius * (isFlyby ? 1.15 : 1.0);
    const burstY = Math.sin(angle) * spreadY * radius + hashSigned(seed, 'jy', i) * H * 0.08;
    const burstZ = isFlyby ? lerp(320, 560, hash01(seed, 'fz', i)) : lerp(-260, 230, hash01(seed, 'mz', i));

    let landX = 0;
    let landY = 0;
    let landZ = 0;
    let landRx = 0;
    let landRy = 0;
    let landRz = 0;
    let scale = 1;

    if (isShowcase && isReal) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const nx = cols === 1 ? 0 : (col / (cols - 1)) * 2 - 1;
      const ny = rows === 1 ? 0 : (row / (rows - 1)) * 2 - 1;
      landX = nx * W * (portrait ? 0.25 : 0.29);
      landY = -ny * H * (rows > 2 ? 0.26 : 0.20) + H * 0.03;
      landZ = 95 - Math.abs(nx) * 55;
      landRy = -nx * 0.22;
      landRx = ny * 0.06;
      landRz = 0;
      scale = portrait ? 1.02 : 1.08;
    } else {
      const side = i % 2 === 0 ? -1 : 1;
      const depthLayer = Math.floor(i / 6);
      const laneX = lerp(0.18, 0.49, hash01(seed, 'lx', i)) * W * side;
      const laneY = lerp(-0.22, 0.36, hash01(seed, 'ly', i)) * H;
      landX = isShowcase ? laneX * 1.15 : laneX;
      landY = laneY;
      landZ = isShowcase ? lerp(-480, -160, hash01(seed, 'sz', i)) : lerp(-420, 140, 1 - depthLayer / 4.5 + hashSigned(seed, 'lz', i) * 0.14);
      landRy = -side * lerp(0.12, 0.34, hash01(seed, 'lry', i));
      landRx = hashSigned(seed, 'lrx', i) * 0.08;
      landRz = hashSigned(seed, 'lrz', i) * 0.05;
      scale = isShowcase ? lerp(0.62, 0.85, hash01(seed, 'sc', i)) : lerp(0.76, 1.08, hash01(seed, 'sc', i));
    }

    specs.push({
      idx: i,
      isReal,
      isFlyby,
      realIdx: isReal ? i : i % Math.max(1, realCount),
      burstX,
      burstY,
      burstZ,
      burstRx: hashSigned(seed, 'brx', i) * 0.55,
      burstRy: hashSigned(seed, 'bry', i) * 0.65,
      burstRz: hashSigned(seed, 'brz', i) * 0.35,
      landX,
      landY,
      landZ,
      landRx,
      landRy,
      landRz,
      scale,
      delay: hashRange(0, 12, seed, 'dl', i),
      phase: hash01(seed, 'ph', i) * Math.PI * 2,
      blurFront: isFlyby,
    });
  }
  return specs;
};

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / Math.max(1e-6, e1 - e0));
  return t * t * (3 - 2 * t);
};

const View: React.FC<PluginProps<CardEruptionData>> = ({ ctx, d }) => {
  const { f, s, th, A, aspect, box, gate, plugin } = ctx;
  const showHead = Boolean(plugin.opts?.show_head);
  const landMode = String(plugin.opts?.land_mode || 'unify').toLowerCase() === 'showcase' ? 'showcase' : 'unify';
  const top = showHead ? headH(A) + 12 : 0;
  const W = Math.max(64, box.w);
  const H = Math.max(64, box.h - top);
  const imgs = d.imgs || [];

  const setup = async (api: GLApi) => {
    const { THREE, renderer } = api;
    renderer!.setClearAlpha(0);

    const scene = new THREE.Scene();
    const camZ0 = fitDist(FOV, H);
    const cam = new THREE.PerspectiveCamera(FOV, W / H, 10, 18000);
    cam.position.set(0, 0, camZ0);

    const disposables: { dispose: () => void }[] = [];
    const track = <T extends { dispose: () => void }>(x: T): T => {
      disposables.push(x);
      return x;
    };

    const realTexs = await Promise.all(imgs.map((im) => api.loadTexture(im.src).then(track)));
    const unifiedTex = track(api.canvasTexture(makeUnifiedCardCanvas(th, d.cardTitle, d.cardSub, s.kicker || 'SIGNAL')));
    const monolithDarkTex = track(api.canvasTexture(makeMonolithCanvas(th, d.cardTitle, false)));
    const monolithLitTex = track(api.canvasTexture(makeMonolithCanvas(th, d.cardTitle, true)));
    const glowTex = track(api.canvasTexture(makeGlowCanvas(th.accent)));

    const tags = d.tags && d.tags.length ? d.tags : [d.cardTitle || '焦点', '核心信号', '关键数据', '趋势拐点'];
    const noiseTexs = tags.slice(0, 4).map((tg, i) => track(api.canvasTexture(makeNoiseCardCanvas(th, tg, i, false))));
    const blurNoiseTex = track(api.canvasTexture(makeNoiseCardCanvas(th, tags[0], 0, true)));

    const haloGeo = track(new THREE.PlaneGeometry(W * 0.92, H * 0.92));
    const haloMat = track(
      new THREE.MeshBasicMaterial({
        map: glowTex,
        transparent: true,
        opacity: th.dark ? 0.42 : 0.16,
        depthWrite: false,
      })
    );
    const haloMesh = new THREE.Mesh(haloGeo, haloMat);
    haloMesh.position.set(0, 0, -520);
    scene.add(haloMesh);

    const floorY = -H * 0.34;
    const floorGeo = track(new THREE.PlaneGeometry(W * 2.8, H * 2.6));
    const floorMat = track(
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(th.dark ? th.bg0 : th.card),
        transparent: true,
        opacity: th.dark ? 0.78 : 0.46,
        depthWrite: false,
      })
    );
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(0, floorY, -120);
    scene.add(floorMesh);

    const floorGlowGeo = track(new THREE.PlaneGeometry(W * 1.4, H * 1.1));
    const floorGlowMat = track(
      new THREE.MeshBasicMaterial({
        map: glowTex,
        transparent: true,
        opacity: th.dark ? 0.28 : 0.12,
        depthWrite: false,
      })
    );
    const floorGlow = new THREE.Mesh(floorGlowGeo, floorGlowMat);
    floorGlow.rotation.x = -Math.PI / 2;
    floorGlow.position.set(0, floorY + 1, -80);
    scene.add(floorGlow);

    const monoH = H * (aspect === '9:16' ? 0.46 : 0.56);
    const monoW = monoH * 0.53;
    const monoGeo = track(new THREE.PlaneGeometry(monoW, monoH));
    const monoDarkMat = track(new THREE.MeshBasicMaterial({ map: monolithDarkTex, transparent: true, opacity: 1 }));
    const monoLitMat = track(new THREE.MeshBasicMaterial({ map: monolithLitTex, transparent: true, opacity: 0 }));
    const monoGroup = new THREE.Group();
    const monoDark = new THREE.Mesh(monoGeo, monoDarkMat);
    const monoLit = new THREE.Mesh(monoGeo, monoLitMat);
    monoLit.position.z = 1.5;
    monoGroup.add(monoDark, monoLit);
    scene.add(monoGroup);

    const cardBaseH = H * (aspect === '9:16' ? 0.22 : 0.28);
    const cardBaseW = cardBaseH * 0.78;
    const cardGeo = track(new THREE.PlaneGeometry(cardBaseW, cardBaseH));
    const specs = buildCardSpecs(s.id, W, H, realTexs.length, landMode === 'showcase', aspect);

    const cardRoot = new THREE.Group();
    const reflRoot = new THREE.Group();
    reflRoot.scale.y = -1;
    reflRoot.position.y = floorY * 2;
    scene.add(cardRoot, reflRoot);

    const cardNodes = specs.map((sp) => {
      const grp = new THREE.Group();
      const frontTex = sp.isReal
        ? realTexs[sp.realIdx]
        : sp.blurFront
          ? blurNoiseTex
          : realTexs.length > 0 && sp.idx % 2 === 0
            ? realTexs[sp.realIdx]
            : noiseTexs[sp.idx % noiseTexs.length];

      const frontMat = track(new THREE.MeshBasicMaterial({ map: frontTex, transparent: true, opacity: 1, side: THREE.FrontSide }));
      const backTex = landMode === 'showcase' && sp.isReal ? realTexs[sp.realIdx] : unifiedTex;
      const backMat = track(new THREE.MeshBasicMaterial({ map: backTex, transparent: true, opacity: 1, side: THREE.FrontSide }));

      const frontMesh = new THREE.Mesh(cardGeo, frontMat);
      frontMesh.position.z = 0.6;
      const backMesh = new THREE.Mesh(cardGeo, backMat);
      backMesh.rotation.y = Math.PI;
      backMesh.position.z = -0.6;

      grp.add(frontMesh, backMesh);
      cardRoot.add(grp);

      let reflGrp: THREE.Group | null = null;
      let reflMat: THREE.MeshBasicMaterial | null = null;
      if (!sp.isFlyby && sp.idx < 16) {
        reflMat = track(
          new THREE.MeshBasicMaterial({
            map: backTex,
            transparent: true,
            opacity: 0,
            side: THREE.DoubleSide,
            depthWrite: false,
          })
        );
        const rm = new THREE.Mesh(cardGeo, reflMat);
        reflGrp = new THREE.Group();
        reflGrp.add(rm);
        reflRoot.add(reflGrp);
      }

      return { sp, grp, frontMat, backMat, reflGrp, reflMat };
    });

    const monoReflMat = track(
      new THREE.MeshBasicMaterial({
        map: monolithLitTex,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      })
    );
    const monoRefl = new THREE.Mesh(monoGeo, monoReflMat);
    reflRoot.add(monoRefl);

    return {
      render: (fr: number) => {
        const tBoom = Easing.out(Easing.cubic)(clamp01((fr - d.boomAt) / Math.max(12, d.flipAt - d.boomAt)));
        const tFlip = Easing.inOut(Easing.cubic)(clamp01((fr - d.flipAt) / Math.max(14, d.landAt - d.flipAt)));
        const tLand = Easing.out(Easing.cubic)(clamp01((fr - d.landAt) / 24));
        const tHold = clamp01((fr - d.landAt) / Math.max(30, d.endAt - d.landAt));
        const tEntry = Easing.out(Easing.cubic)(clamp01((fr - s.t1) / 14));

        const dolly = lerp(1.0, 0.87, tHold);
        const swayX = Math.sin((fr - d.landAt) * 0.022) * W * 0.022 * tLand;
        const swayY = Math.cos((fr - d.landAt) * 0.017) * H * 0.014 * tLand;
        cam.position.set(swayX, swayY, camZ0 * dolly);
        cam.lookAt(0, 0, -140);

        haloMesh.visible = !gate;
        floorMesh.visible = !gate && tFlip > 0.05;
        floorGlow.visible = !gate && tFlip > 0.05;
        reflRoot.visible = !gate && tFlip > 0.2;
        if (!gate) {
          haloMat.opacity = (th.dark ? 0.42 : 0.16) * lerp(0.75, 1.0, tEntry) * (1 - 0.15 * tHold);
          floorMat.opacity = (th.dark ? 0.82 : 0.45) * tFlip;
          floorGlowMat.opacity = (th.dark ? 0.30 : 0.12) * tFlip;
        }

        const monoVis = landMode === 'showcase' ? 1 - tFlip : 1;
        monoGroup.visible = monoVis > 0.02;
        monoGroup.position.set(0, lerp(0, -H * 0.05, tFlip), lerp(0, -140, tBoom * (1 - tFlip * 0.55)));
        const monoScale = lerp(0.92, 1.0, tEntry) * lerp(1.0, 0.78, tFlip);
        monoGroup.scale.setScalar(monoScale);
        monoDarkMat.opacity = monoVis * (1 - tFlip * 0.9);
        monoLitMat.opacity = monoVis * tFlip;

        monoRefl.position.copy(monoGroup.position);
        monoRefl.scale.copy(monoGroup.scale);
        monoReflMat.opacity = (th.dark ? 0.24 : 0.10) * monoVis * tFlip;

        for (const n of cardNodes) {
          const { sp, grp, frontMat, backMat, reflGrp, reflMat } = n;
          if (gate && !sp.isReal) {
            grp.visible = false;
            continue;
          }
          const bU = Easing.out(Easing.cubic)(clamp01((fr - d.boomAt - sp.delay * 0.45) / Math.max(14, d.flipAt - d.boomAt)));
          const fU = Easing.inOut(Easing.cubic)(clamp01((fr - d.flipAt - sp.delay * 0.55) / Math.max(16, d.landAt - d.flipAt)));

          if (bU <= 0.001) {
            grp.visible = false;
            if (reflGrp) reflGrp.visible = false;
            continue;
          }
          grp.visible = true;

          if (sp.isFlyby) {
            const rush = Easing.in(Easing.quad)(clamp01((fr - d.boomAt - sp.delay * 0.3) / 26));
            grp.position.set(lerp(0, sp.burstX * 1.35, rush), lerp(0, sp.burstY * 1.25, rush), lerp(-220, camZ0 * 0.86, rush));
            grp.rotation.set(sp.burstRx * rush, sp.burstRy * rush, sp.burstRz * rush);
            grp.scale.setScalar(lerp(0.35, 1.65, rush));
            const alpha = (1 - smoothstep(0.62, 0.98, rush)) * smoothstep(0.0, 0.15, rush);
            frontMat.opacity = alpha;
            backMat.opacity = 0;
            continue;
          }

          const px = lerp(lerp(0, sp.burstX, bU), sp.landX, fU);
          const py = lerp(lerp(0, sp.burstY, bU), sp.landY, fU) + Math.sin((fr - d.landAt) * 0.045 + sp.phase) * 7 * tLand;
          const pz = lerp(lerp(-240, sp.burstZ, bU), sp.landZ, fU);

          const targetFlipY = landMode === 'showcase' && sp.isReal ? Math.PI * 2 : Math.PI;
          const rx = lerp(sp.burstRx * bU, sp.landRx, fU);
          const ry = lerp(sp.burstRy * bU, sp.landRy + targetFlipY, fU);
          const rz = lerp(sp.burstRz * bU, sp.landRz, fU);

          grp.position.set(px, py, pz);
          grp.rotation.set(rx, ry, rz);
          grp.scale.setScalar(lerp(0.28, sp.scale, Math.min(1, bU * 1.25)));

          const bgDim = landMode === 'showcase' && !sp.isReal ? lerp(1.0, 0.36, fU) : 1.0;
          frontMat.opacity = bgDim;
          backMat.opacity = bgDim;

          if (reflGrp && reflMat) {
            reflGrp.visible = !gate && fU > 0.2;
            reflGrp.position.copy(grp.position);
            reflGrp.rotation.copy(grp.rotation);
            reflGrp.scale.copy(grp.scale);
            reflMat.opacity = (th.dark ? 0.24 : 0.11) * bgDim * fU;
          }
        }

        renderer!.render(scene, cam);
      },
      dispose: () => {
        disposables.forEach((x) => x.dispose());
      },
    };
  };

  return (
    <>
      {showHead ? <StationHead s={s} th={th} A={A} f={f} /> : null}
      <div style={{ position: 'absolute', left: 0, top, width: W, height: H }}>
        <GLStage
          id={`${s.id}:card_eruption`}
          f={f}
          w={W}
          h={H}
          scale={1}
          three
          fonts={[`900 54px ${th.sans}`]}
          setup={setup}
        />
      </div>
    </>
  );
};

export default definePlugin<CardEruptionData>({ id: 'card_eruption', View });