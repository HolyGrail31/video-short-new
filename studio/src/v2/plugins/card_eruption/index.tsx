// card_eruption —— C 类 hero_fx 3D 爆卡同化阵
// 参考视频三段演出：中心屏完整展图(>=20f) -> 屏幕爆卡+镜头急速后拉 -> 径向波浪 180° 翻转同化 + 地面倒影微漂移
import React from 'react';
import type * as THREE from 'three';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { driftAt, driftAllowed, driftQuiet } from '../_core/drift';
import { hash01, hashRange, hashSigned } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, containIn, headH } from '../../Prims';
import type { World } from '../../theme';
import SPEC from '../../v2_spec.json';
import { clamp01, lerp } from '../../world';

type ImgItem = {
  src: string;
  size: [number, number];
  dark?: boolean;
};

type CardEruptionData = {
  imgs?: ImgItem[];
  core?: number;
  litAt?: number;
  eruptAt?: number;
  settleAt?: number;
  flipAt?: number;
  flipDoneAt?: number;
  stampHead?: string;
  stampSub?: string;
  searchQuery?: string;
  snippets?: string[];
};

type CardSpec = {
  index: number;
  imgIdx: number; // >= 0 使用真实证物图，-1 使用程序化信息流卡
  tplIdx: number;
  stampVariant: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  scale: number;
  launchDelay: number;
  burstZ: number;
  tumbleX: number;
  tumbleZ: number;
  restYaw: number;
  restRoll: number;
  restPitch: number;
  flipDelayNorm: number;
  bobPhase: number;
  bobAmp: number;
  bobFreq: number;
  reflect: boolean;
};

const FOV = 38;

function drawRoundRect(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  c.beginPath();
  c.moveTo(x + rad, y);
  c.arcTo(x + w, y, x + w, y + h, rad);
  c.arcTo(x + w, y + h, x, y + h, rad);
  c.arcTo(x, y + h, x, y, rad);
  c.arcTo(x, y, x + w, y, rad);
  c.closePath();
}

function wrapLines(
  c: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const clean = (text || '').trim();
  if (!clean) return [];
  const lines: string[] = [];
  let cur = '';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = cur + ch;
    if (c.measureText(next).width > maxWidth && cur.length > 0) {
      lines.push(cur);
      cur = ch;
      if (lines.length >= maxLines - 1) {
        let rest = clean.slice(i);
        while (rest.length > 1 && c.measureText(rest).width > maxWidth) {
          rest = rest.slice(0, -1);
        }
        lines.push(rest);
        return lines;
      }
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, maxLines);
}

/** 中心设备（手机/平板）外壳与顶部搜索栏纹理，仅占主画面外框，不遮挡内部证物图 */
function makeDeviceBezelCanvas(
  th: World,
  isPortraitDevice: boolean,
  searchQuery: string
): HTMLCanvasElement {
  const cw = isPortraitDevice ? 512 : 768;
  const ch = isPortraitDevice ? 1024 : 560;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, cw, ch);

  const outerPad = 12;
  const outerR = isPortraitDevice ? 58 : 38;

  // 外壳机身
  drawRoundRect(c, outerPad, outerPad, cw - outerPad * 2, ch - outerPad * 2, outerR);
  c.fillStyle = th.bg0;
  c.fill();

  // 金属轮廓反光边（右侧微亮，呼应暗夜手机剪影质感）
  const rimGrad = c.createLinearGradient(0, 0, cw, ch * 0.6);
  rimGrad.addColorStop(0, th.cardLine);
  rimGrad.addColorStop(0.55, th.accent);
  rimGrad.addColorStop(1, th.cardLine);
  c.strokeStyle = rimGrad;
  c.lineWidth = 6;
  c.globalAlpha = th.dark ? 0.85 : 0.65;
  c.stroke();
  c.globalAlpha = 1;

  // 内部屏幕底板
  const scrPad = isPortraitDevice ? 28 : 26;
  const scrR = isPortraitDevice ? 44 : 26;
  drawRoundRect(c, scrPad, scrPad, cw - scrPad * 2, ch - scrPad * 2, scrR);
  c.fillStyle = th.dark ? th.card : th.paper;
  c.fill();

  // 顶部极简状态栏 + 模拟搜索框（位于证物图展示区上方，严格不侵入证物图）
  const topBarY = scrPad + (isPortraitDevice ? 30 : 18);
  if (isPortraitDevice) {
    // 灵动岛胶囊
    drawRoundRect(c, cw * 0.5 - 56, scrPad + 14, 112, 22, 11);
    c.fillStyle = th.bg0;
    c.fill();
  }

  const barY = isPortraitDevice ? topBarY + 26 : topBarY + 4;
  const barH = 44;
  const barX = scrPad + 22;
  const barW = cw - (scrPad + 22) * 2;
  drawRoundRect(c, barX, barY, barW, barH, 12);
  c.fillStyle = th.paper;
  c.globalAlpha = th.dark ? 0.14 : 0.92;
  c.fill();
  c.globalAlpha = 1;
  c.strokeStyle = th.cardLine;
  c.lineWidth = 2;
  c.stroke();

  // 右侧主题搜索按钮胶囊
  const btnW = 78;
  drawRoundRect(c, barX + barW - btnW - 4, barY + 4, btnW, barH - 8, 9);
  c.fillStyle = th.accent;
  c.fill();

  c.font = `700 20px ${th.sans}`;
  c.textBaseline = 'middle';
  c.textAlign = 'center';
  c.fillStyle = th.onAccent;
  c.fillText('搜索', barX + barW - btnW * 0.5 - 4, barY + barH * 0.5 + 1);

  // 搜索词（来自本段标题）
  c.textAlign = 'left';
  c.fillStyle = th.dark ? th.ink : th.paperInk;
  const qLines = wrapLines(c, searchQuery, barW - btnW - 34, 1);
  c.fillText(qLines[0] || '', barX + 16, barY + barH * 0.5 + 1);

  // 底部手势条
  drawRoundRect(c, cw * 0.5 - 64, ch - scrPad - 18, 128, 7, 4);
  c.fillStyle = th.inkDim;
  c.globalAlpha = 0.5;
  c.fill();
  c.globalAlpha = 1;

  return canvas;
}

/** 暗夜轮廓剪影纹理（点亮前与点亮过渡） */
function makeDeviceSilhouetteCanvas(th: World, isPortraitDevice: boolean): HTMLCanvasElement {
  const cw = isPortraitDevice ? 512 : 768;
  const ch = isPortraitDevice ? 1024 : 560;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, cw, ch);

  const pad = 12;
  const r = isPortraitDevice ? 58 : 38;
  drawRoundRect(c, pad, pad, cw - pad * 2, ch - pad * 2, r);
  c.fillStyle = th.bg0;
  c.fill();

  const rimGrad = c.createLinearGradient(cw * 0.2, 0, cw, ch * 0.5);
  rimGrad.addColorStop(0, 'transparent');
  rimGrad.addColorStop(0.55, th.accent);
  rimGrad.addColorStop(1, th.cardLine);
  c.strokeStyle = rimGrad;
  c.lineWidth = 7;
  c.globalAlpha = 0.9;
  c.stroke();
  c.globalAlpha = 1;

  return canvas;
}

/** 真实证物卡片外框纹理（正面底板，中间留给零裁切独立证物网格） */
function makePhotoFrameCanvas(th: World, imgDark: boolean): HTMLCanvasElement {
  const cw = 384;
  const ch = 492;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, cw, ch);

  drawRoundRect(c, 8, 8, cw - 16, ch - 16, 26);
  c.fillStyle = imgDark ? th.card : th.paper;
  c.fill();
  c.strokeStyle = imgDark ? th.cardLine : th.paperLine;
  c.lineWidth = 5;
  c.stroke();

  // 顶部极简三点装饰条（远离中间内容区）
  for (let i = 0; i < 3; i++) {
    c.beginPath();
    c.arc(36 + i * 18, 32, 4.5, 0, Math.PI * 2);
    c.fillStyle = i === 0 ? th.accent : th.inkDim;
    c.globalAlpha = i === 0 ? 0.9 : 0.4;
    c.fill();
  }
  c.globalAlpha = 1;

  return canvas;
}

/** 程序化信息流卡片纹理（正面，呈现铺天盖地的爆款帖子/研报卡片感） */
function makeFeedCardCanvas(
  th: World,
  headline: string,
  tag: string,
  variant: number
): HTMLCanvasElement {
  const cw = 384;
  const ch = 492;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, cw, ch);

  const isDarkCard = variant % 3 === 1;
  drawRoundRect(c, 8, 8, cw - 16, ch - 16, 26);
  c.fillStyle = isDarkCard ? th.card : th.paper;
  c.fill();

  c.strokeStyle = isDarkCard ? th.accent : th.paperLine;
  c.lineWidth = isDarkCard ? 4 : 3;
  c.globalAlpha = isDarkCard ? 0.65 : 0.9;
  c.stroke();
  c.globalAlpha = 1;

  // 顶部彩色横幅块或标签胶囊
  const useHeroBanner = variant % 2 === 0;
  if (useHeroBanner) {
    drawRoundRect(c, 24, 24, cw - 48, 176, 18);
    const g = c.createLinearGradient(24, 24, cw - 24, 200);
    g.addColorStop(0, variant % 4 === 0 ? th.accent : th.accent2);
    g.addColorStop(1, isDarkCard ? th.bg0 : th.card);
    c.fillStyle = g;
    c.fill();

    // 横幅内大字标题
    c.font = `900 44px ${th.sans}`;
    c.fillStyle = th.onAccent;
    c.textAlign = 'left';
    c.textBaseline = 'top';
    const bLines = wrapLines(c, headline, cw - 88, 2);
    bLines.forEach((ln, idx) => {
      c.fillText(ln, 44, 52 + idx * 54);
    });
  } else {
    // 顶部标签胶囊 + 粗大标题
    drawRoundRect(c, 28, 30, 140, 40, 10);
    c.fillStyle = th.accent;
    c.fill();

    c.font = `800 22px ${th.sans}`;
    c.fillStyle = th.onAccent;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText((tag || '热点').slice(0, 5), 98, 51);

    c.font = `900 46px ${th.sans}`;
    c.fillStyle = isDarkCard ? th.ink : th.paperInk;
    c.textAlign = 'left';
    c.textBaseline = 'top';
    const hLines = wrapLines(c, headline, cw - 60, 3);
    hLines.forEach((ln, idx) => {
      c.fillText(ln, 30, 96 + idx * 56);
    });
  }

  // 信息流摘要结构条（视觉节奏骨架，无细小糊字）
  const baseY = useHeroBanner ? 226 : 292;
  const barColor = isDarkCard ? th.inkDim : th.paperDim;
  const barWidths = [cw - 64, cw - 110, cw - 84, cw - 150];
  barWidths.forEach((bw, idx) => {
    const by = baseY + idx * 32;
    if (by + 16 < ch - 58) {
      drawRoundRect(c, 30, by, bw, 14, 7);
      c.fillStyle = barColor;
      c.globalAlpha = idx === 0 ? 0.55 : 0.28;
      c.fill();
    }
  });
  c.globalAlpha = 1;

  // 底部互动指示条
  drawRoundRect(c, 30, ch - 52, 86, 18, 9);
  c.fillStyle = th.accent;
  c.globalAlpha = 0.72;
  c.fill();

  drawRoundRect(c, cw - 100, ch - 52, 70, 18, 9);
  c.fillStyle = barColor;
  c.globalAlpha = 0.35;
  c.fill();
  c.globalAlpha = 1;

  return canvas;
}

/** 翻转后的统一主题发光印章卡片纹理（背面，精准还原视频 00:03.3~00:04.6 发光统一卡片海洋） */
function makeUnifiedStampCanvas(
  th: World,
  stampHead: string,
  stampSub: string,
  variant: number,
  isCenterScreen: boolean
): HTMLCanvasElement {
  const cw = isCenterScreen ? 512 : 416;
  const ch = isCenterScreen ? 768 : 532;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, cw, ch);

  const pad = isCenterScreen ? 10 : 12;
  const radius = isCenterScreen ? 32 : 28;

  // 主体渐变底板（深色世界用深底+主题光晕，浅色世界用实心高饱和主题底，确保全 9 套世界高对比）
  drawRoundRect(c, pad, pad, cw - pad * 2, ch - pad * 2, radius);
  if (th.dark) {
    c.fillStyle = th.bg0;
    c.fill();

    const g = c.createRadialGradient(
      cw * (variant === 1 ? 0.35 : 0.5),
      ch * 0.28,
      20,
      cw * 0.5,
      ch * 0.55,
      ch * 0.78
    );
    g.addColorStop(0, th.accent);
    g.addColorStop(0.58, th.accent);
    g.addColorStop(1, th.bg0);
    c.save();
    drawRoundRect(c, pad, pad, cw - pad * 2, ch - pad * 2, radius);
    c.clip();
    c.globalAlpha = isCenterScreen ? 0.88 : variant === 2 ? 0.68 : 0.78;
    c.fillStyle = g;
    c.fillRect(0, 0, cw, ch);
    c.restore();
  } else {
    const g = c.createLinearGradient(0, 0, cw, ch);
    g.addColorStop(0, th.accent);
    g.addColorStop(1, variant === 1 ? th.accent2 : th.accent);
    c.fillStyle = g;
    c.fill();
  }

  // 顶部反光微弧光泽
  c.save();
  drawRoundRect(c, pad, pad, cw - pad * 2, ch - pad * 2, radius);
  c.clip();
  const sheen = c.createLinearGradient(0, pad, cw, ch * 0.45);
  sheen.addColorStop(0, th.onAccent);
  sheen.addColorStop(0.45, 'transparent');
  sheen.addColorStop(1, 'transparent');
  c.globalAlpha = th.dark ? 0.2 : 0.14;
  c.fillStyle = sheen;
  c.fillRect(0, 0, cw, ch);
  c.restore();

  // 双层精致边框
  drawRoundRect(c, pad, pad, cw - pad * 2, ch - pad * 2, radius);
  c.strokeStyle = th.dark ? th.onAccent : th.ink;
  c.globalAlpha = th.dark ? 0.55 : 0.28;
  c.lineWidth = isCenterScreen ? 6 : 5;
  c.stroke();

  drawRoundRect(c, pad + 14, pad + 14, cw - (pad + 14) * 2, ch - (pad + 14) * 2, Math.max(12, radius - 10));
  c.strokeStyle = th.onAccent;
  c.globalAlpha = 0.24;
  c.lineWidth = 2;
  c.stroke();
  c.globalAlpha = 1;

  // 左右引号装饰（呼应参考视频里的 “ AI 商业机会 ” 视觉印记）
  c.fillStyle = th.onAccent;
  c.globalAlpha = 0.36;
  c.font = `900 ${Math.round(cw * 0.18)}px ${th.sans}`;
  c.textAlign = 'left';
  c.textBaseline = 'top';
  c.fillText('“', pad + 32, pad + 26);
  c.textAlign = 'right';
  c.textBaseline = 'bottom';
  c.fillText('”', cw - pad - 32, ch - pad - 20);
  c.globalAlpha = 1;

  // 核心大号视觉印章字
  const headText = (stampHead || '焦点').trim();
  const headFontPx =
    headText.length <= 2
      ? Math.round(cw * 0.32)
      : headText.length <= 4
      ? Math.round(cw * 0.22)
      : Math.round(cw * 0.16);
  c.font = `900 ${headFontPx}px ${th.sans}`;
  c.fillStyle = th.onAccent;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const headLines = wrapLines(c, headText, cw - 72, 2);
  const headBaseY = stampSub ? ch * 0.4 : ch * 0.5;
  headLines.forEach((ln, idx) => {
    const offset = (idx - (headLines.length - 1) * 0.5) * (headFontPx * 1.12);
    c.fillText(ln, cw * 0.5, headBaseY + offset);
  });

  // 副印章词
  if (stampSub && stampSub.trim() && stampSub.trim() !== headText) {
    // 中间细分隔线
    c.fillStyle = th.onAccent;
    c.globalAlpha = 0.45;
    c.fillRect(cw * 0.34, ch * 0.56, cw * 0.32, 3);
    c.globalAlpha = 1;

    const subPx = Math.round(cw * 0.115);
    c.font = `800 ${subPx}px ${th.sans}`;
    c.fillStyle = th.onAccent;
    c.globalAlpha = 0.94;
    const subLines = wrapLines(c, stampSub.trim(), cw - 68, 2);
    subLines.forEach((ln, idx) => {
      c.fillText(ln, cw * 0.5, ch * 0.66 + idx * (subPx * 1.24));
    });
    c.globalAlpha = 1;
  }

  return canvas;
}

/** 柔光光晕 / 地面反光纹理（仅用主题色与 transparent，严守 G-SKIN） */
function makeRadialGlowCanvas(th: World, peakAlpha: number): HTMLCanvasElement {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, size, size);

  const g = c.createRadialGradient(size * 0.5, size * 0.5, 4, size * 0.5, size * 0.5, size * 0.5);
  g.addColorStop(0, th.accent);
  g.addColorStop(0.42, th.accent);
  g.addColorStop(1, 'transparent');

  c.globalAlpha = peakAlpha;
  c.fillStyle = g;
  c.fillRect(0, 0, size, size);
  c.globalAlpha = 1;
  return canvas;
}

/** 生成确定性 3D 卡片海洋布局（三画幅按 box 尺寸自适应，保留中心主屏视窗） */
function buildCardSpecs(
  seedId: string,
  count: number,
  imgCount: number,
  W: number,
  H: number,
  baseZ: number
): CardSpec[] {
  const specs: CardSpec[] = [];
  const goldenAngle = 2.399963229728653;

  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const ring = Math.sqrt(t); // 0..1 均匀面积分布
    const angle = i * goldenAngle + hashSigned(seedId, 'ang', i) * 0.35;

    // 中心安全留空：防止正面遮挡手机主屏
    const minRx = W * 0.17;
    const maxRx = W * 0.56;
    const minRy = H * 0.18;
    const maxRy = H * 0.49;

    let tx = Math.cos(angle) * lerp(minRx, maxRx, ring);
    let ty = Math.sin(angle) * lerp(minRy, maxRy, ring) + H * 0.02;

    // 3 层纵深分布（前排特写少量 + 中景密集 + 远景大气层）
    const depthRoll = hash01(seedId, 'dp', i);
    let tz: number;
    if (i < Math.min(6, count)) {
      tz = hashRange(-baseZ * 0.08, baseZ * 0.16, seedId, 'z0', i);
    } else if (depthRoll < 0.22) {
      tz = hashRange(baseZ * 0.04, baseZ * 0.22, seedId, 'z1', i);
      // 近景卡往外让出中央视线，同时收紧 X 防出盒
      tx *= 0.78;
      ty *= 0.82;
    } else if (depthRoll < 0.68) {
      tz = hashRange(-baseZ * 0.22, baseZ * 0.04, seedId, 'z2', i);
    } else {
      tz = hashRange(-baseZ * 0.48, -baseZ * 0.2, seedId, 'z3', i);
    }

    // 二次防遮挡中心主屏
    if (Math.abs(tx) < W * 0.16 && Math.abs(ty) < H * 0.22 && tz > -baseZ * 0.18) {
      tx = (tx >= 0 ? 1 : -1) * lerp(W * 0.22, W * 0.34, hash01(seedId, 'push', i));
    }

    // 严格约束落点不穿出地面
    ty = Math.max(-H * 0.46, Math.min(H * 0.48, ty));

    const normDist = clamp01(Math.hypot(tx / Math.max(1, maxRx), ty / Math.max(1, maxRy)));
    const imgIdx = i < imgCount ? i : -1;

    specs.push({
      index: i,
      imgIdx,
      tplIdx: Math.floor(hash01(seedId, 'tpl', i) * 6),
      stampVariant: Math.floor(hash01(seedId, 'stv', i) * 3),
      targetX: tx,
      targetY: ty,
      targetZ: tz,
      scale: i < imgCount ? hashRange(0.96, 1.14, seedId, 'sc', i) : hashRange(0.72, 1.12, seedId, 'sc', i),
      launchDelay: i === 0 ? -4 : Math.floor(hash01(seedId, 'dl', i) * 14),
      burstZ: hashRange(baseZ * 0.14, baseZ * 0.42, seedId, 'bz', i),
      tumbleX: hashSigned(seedId, 'tx', i) * 1.45,
      tumbleZ: hashSigned(seedId, 'tz', i) * 1.15,
      restYaw: hashSigned(seedId, 'ry', i) * 0.22,
      restRoll: hashSigned(seedId, 'rz', i) * 0.06,
      restPitch: hashSigned(seedId, 'rx', i) * 0.07,
      flipDelayNorm: clamp01(normDist * 0.78 + hash01(seedId, 'fd', i) * 0.22),
      bobPhase: hash01(seedId, 'bp', i) * Math.PI * 2,
      bobAmp: hashRange(4, 13, seedId, 'ba', i),
      bobFreq: hashRange(0.032, 0.056, seedId, 'bf', i),
      reflect: ty < -H * 0.04 && tz > -baseZ * 0.34,
    });
  }

  return specs;
}

const View: React.FC<PluginProps<CardEruptionData>> = ({ ctx, d }) => {
  const { f, s, th, A, aspect, box, gate, plugin } = ctx;
  const top = headH(A) + 16;
  const W = Math.max(64, box.w);
  const H = Math.max(64, box.h - top);
  const bleedPad = 40;
  const fullBleed = !gate;
  const ox = A.safe.x + SPEC.pad;
  const oy = A.safe.y + SPEC.pad;
  const stageLeft = fullBleed ? -ox - bleedPad : 0;
  const stageTop = fullBleed ? -oy - bleedPad : top;
  const stageW = fullBleed ? A.w + bleedPad * 2 : W;
  const stageH = fullBleed ? A.h + bleedPad * 2 : H;
  const originX = fullBleed ? W * 0.5 - (stageLeft + stageW * 0.5) : 0;
  const originY = fullBleed ? stageTop + stageH * 0.5 - (top + H * 0.5) : 0;
  const inOp = s.f0 === 0 ? 1 : clamp01((f - s.t0) / Math.max(1, Math.min(10, s.t1 - s.t0)));
  const outOp = 1 - clamp01((f - (s.f1 - 2)) / 8);
  const stageOp = fullBleed ? inOp * outOp : 1;

  // 降级兜底：即使未跑 Python 模块，直接从 s.d 读取完整素材与时间
  const fallbackImgs: ImgItem[] = Array.isArray(s.d?.imgs) ? s.d.imgs : [];
  const imgs: ImgItem[] = d?.imgs && d.imgs.length > 0 ? d.imgs : fallbackImgs;
  const coreIdx =
    typeof d?.core === 'number' && d.core >= 0 && d.core < imgs.length
      ? d.core
      : typeof s.d?.core === 'number' && s.d.core >= 0 && s.d.core < imgs.length
      ? s.d.core
      : 0;

  const litAt = typeof d?.litAt === 'number' ? d.litAt : s.t1;
  const eruptAt =
    typeof d?.eruptAt === 'number'
      ? d.eruptAt
      : Math.max(s.t1 + 24, typeof s.d?.boom === 'number' ? s.d.boom : s.t1 + 28);
  const settleAt = typeof d?.settleAt === 'number' ? d.settleAt : Math.min(eruptAt + 34, s.f1 - 54);
  const flipAt =
    typeof d?.flipAt === 'number'
      ? d.flipAt
      : Math.min(
          Math.max(settleAt + 4, typeof s.d?.gather === 'number' ? s.d.gather : settleAt + 10),
          s.f1 - 50
        );
  const flipDoneAt = typeof d?.flipDoneAt === 'number' ? d.flipDoneAt : Math.min(flipAt + 26, s.f1 - 30);

  const stampHead = (d?.stampHead || s.kicker || (s.title || '焦点').slice(0, 4)).trim();
  const stampSub = (d?.stampSub || s.title || s.sub || '').trim();
  const searchQuery = (d?.searchQuery || s.title || s.kicker || '热点检索').trim();
  const snippets: string[] =
    d?.snippets && d.snippets.length > 0
      ? d.snippets
      : [s.title || '核心焦点', s.sub || '全网刷屏', s.kicker || '趋势观察'];

  const doFlip = plugin.opts?.flip ?? true;
  const showFloor = (plugin.opts?.floorReflect ?? true) && !gate;
  const rawCount = Number(plugin.opts?.cardCount ?? 48);
  const cardCount = Math.max(24, Math.min(72, Number.isFinite(rawCount) ? Math.round(rawCount) : 48));

  const coreImg = imgs[coreIdx];
  const coreAr = coreImg && coreImg.size[1] > 0 ? coreImg.size[0] / coreImg.size[1] : 0.6;
  // 横屏且核心证物为横图时，主屏自动采用平板比例保证证物图大尺寸清晰可读；其余保持经典竖版手机比例
  const isPortraitDevice = aspect !== '16:9' || coreAr <= 1.15;

  const allowDrift = driftAllowed(A, { x: 0, y: top, w: W, h: H });
  const quietRanges = driftQuiet(s);

  const setup = async (api: GLApi) => {
    const { THREE, renderer } = api;
    renderer!.setClearAlpha(0);

    const scene = new THREE.Scene();
    const baseZ = fitDist(FOV, H);
    const cam = new THREE.PerspectiveCamera(FOV, W / H, 1, baseZ * 10);
    cam.position.set(0, 0, baseZ);

    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const textures: THREE.Texture[] = [];

    const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
      geometries.push(g);
      return g;
    };
    const trackMat = <T extends THREE.Material>(m: T): T => {
      materials.push(m);
      return m;
    };
    const trackTex = <T extends THREE.Texture>(t: T): T => {
      textures.push(t);
      return t;
    };

    // 加载全部真实证物纹理（loadTexture 默认 flipY = true，图片正向显示）
    const loadedImgTextures: THREE.Texture[] = [];
    for (let i = 0; i < imgs.length; i++) {
      const tex = trackTex(await api.loadTexture(imgs[i].src));
      loadedImgTextures.push(tex);
    }

    // 根容器（统一承载主屏、爆卡矩阵与微呼吸漂移）
    const worldRoot = new THREE.Group();
    worldRoot.position.set(originX, originY, 0);
    scene.add(worldRoot);

    // 1. 中心主屏设备（手机 / 平板）
    const devH = isPortraitDevice ? Math.min(H * 0.74, W * 0.94) : Math.min(H * 0.72, W * 0.68);
    const devW = isPortraitDevice ? Math.min(devH * 0.5, W * 0.62) : Math.min(devH * 1.38, W * 0.74);

    const deviceGroup = new THREE.Group();
    worldRoot.add(deviceGroup);

    const bezelTex = trackTex(api.canvasTexture(makeDeviceBezelCanvas(th, isPortraitDevice, searchQuery)));
    const silTex = trackTex(api.canvasTexture(makeDeviceSilhouetteCanvas(th, isPortraitDevice)));
    const centerStampTex = trackTex(
      api.canvasTexture(makeUnifiedStampCanvas(th, stampHead, stampSub, 0, true))
    );

    const devGeo = trackGeo(new THREE.PlaneGeometry(devW, devH));
    const bezelMat = trackMat(new THREE.MeshBasicMaterial({ map: bezelTex, transparent: true }));
    const bezelMesh = new THREE.Mesh(devGeo, bezelMat);
    deviceGroup.add(bezelMesh);

    // 中心证物图：严格按 containIn 完整零裁切装入屏幕搜索栏下方区域
    const scrPadX = devW * (isPortraitDevice ? 0.095 : 0.058);
    const scrTop = devH * (isPortraitDevice ? 0.145 : 0.165);
    const scrBottom = devH * 0.065;
    const availW = Math.max(10, devW - scrPadX * 2);
    const availH = Math.max(10, devH - scrTop - scrBottom);
    const screenCenterY = (scrBottom - scrTop) * 0.5;

    let corePhotoMesh: THREE.Mesh | null = null;
    let corePhotoMat: THREE.MeshBasicMaterial | null = null;
    if (coreImg && loadedImgTextures[coreIdx]) {
      const fit = containIn({ x: 0, y: 0, w: availW, h: availH }, coreImg.size);
      const photoGeo = trackGeo(new THREE.PlaneGeometry(fit.w, fit.h));
      corePhotoMat = trackMat(
        new THREE.MeshBasicMaterial({ map: loadedImgTextures[coreIdx], transparent: true })
      );
      corePhotoMesh = new THREE.Mesh(photoGeo, corePhotoMat);
      corePhotoMesh.position.set(0, screenCenterY, 1.2);
      deviceGroup.add(corePhotoMesh);
    }

    // 中心屏翻转同化后的发光印章层
    const centerUnifiedGeo = trackGeo(new THREE.PlaneGeometry(devW * 0.89, devH * 0.91));
    const centerUnifiedMat = trackMat(
      new THREE.MeshBasicMaterial({ map: centerStampTex, transparent: true, opacity: 0 })
    );
    const centerUnifiedMesh = new THREE.Mesh(centerUnifiedGeo, centerUnifiedMat);
    centerUnifiedMesh.position.set(0, 0, 2.2);
    deviceGroup.add(centerUnifiedMesh);

    // 暗夜剪影遮罩（点亮瞬间淡出，还原 00:00.0 -> 00:00.667 的亮屏瞬间）
    const silMat = trackMat(new THREE.MeshBasicMaterial({ map: silTex, transparent: true, opacity: 1 }));
    const silMesh = new THREE.Mesh(devGeo, silMat);
    silMesh.position.set(0, 0, 3.2);
    deviceGroup.add(silMesh);

    // 2. 背景光晕与地面柔光倒影（gate 模式全关）
    const floorY = fullBleed ? Math.min(-H * 0.54, -stageH * 0.44 - originY) : -H * 0.54;
    let haloMesh: THREE.Mesh | null = null;
    let haloMat: THREE.MeshBasicMaterial | null = null;
    let floorMesh: THREE.Mesh | null = null;
    let floorMat: THREE.MeshBasicMaterial | null = null;
    let deviceReflectMesh: THREE.Mesh | null = null;
    let deviceReflectMat: THREE.MeshBasicMaterial | null = null;

    if (!gate) {
      const haloTex = trackTex(api.canvasTexture(makeRadialGlowCanvas(th, th.dark ? 0.42 : 0.2)));
      const haloGeo = trackGeo(new THREE.PlaneGeometry(Math.max(stageW, stageH) * 1.15, Math.max(stageW, stageH) * 1.15));
      haloMat = trackMat(
        new THREE.MeshBasicMaterial({ map: haloTex, transparent: true, depthWrite: false })
      );
      haloMesh = new THREE.Mesh(haloGeo, haloMat);
      haloMesh.position.set(0, 0, -baseZ * 0.62);
      worldRoot.add(haloMesh);

      if (showFloor) {
        const floorTex = trackTex(api.canvasTexture(makeRadialGlowCanvas(th, th.dark ? 0.34 : 0.16)));
        const floorGeo = trackGeo(new THREE.PlaneGeometry(stageW * 1.9, baseZ * 1.3));
        floorMat = trackMat(
          new THREE.MeshBasicMaterial({ map: floorTex, transparent: true, depthWrite: false })
        );
        floorMesh = new THREE.Mesh(floorGeo, floorMat);
        floorMesh.rotation.x = -Math.PI * 0.5;
        floorMesh.position.set(0, floorY, -baseZ * 0.12);
        worldRoot.add(floorMesh);

        deviceReflectMat = trackMat(
          new THREE.MeshBasicMaterial({
            map: centerStampTex,
            transparent: true,
            opacity: 0,
            depthWrite: false,
          })
        );
        deviceReflectMesh = new THREE.Mesh(centerUnifiedGeo, deviceReflectMat);
        deviceReflectMesh.scale.set(1, -0.78, 1);
        worldRoot.add(deviceReflectMesh);
      }
    }

    // 3. 共享卡片模板纹理与统一印章背面纹理
    const frameLightTex = trackTex(api.canvasTexture(makePhotoFrameCanvas(th, false)));
    const frameDarkTex = trackTex(api.canvasTexture(makePhotoFrameCanvas(th, true)));
    const feedTextures: THREE.Texture[] = Array.from({ length: 6 }, (_, i) => {
      const headline = snippets[i % snippets.length] || searchQuery;
      return trackTex(api.canvasTexture(makeFeedCardCanvas(th, headline, stampHead, i)));
    });
    const stampTextures: THREE.Texture[] = Array.from({ length: 3 }, (_, i) =>
      trackTex(api.canvasTexture(makeUnifiedStampCanvas(th, stampHead, stampSub, i, false)))
    );

    const cardH = Math.min(W, H) * (aspect === '9:16' ? 0.34 : 0.30);
    const cardW = cardH * 0.78;
    const cardGeo = trackGeo(new THREE.PlaneGeometry(cardW, cardH));

    const frameLightMat = trackMat(
      new THREE.MeshBasicMaterial({ map: frameLightTex, transparent: true, side: THREE.FrontSide })
    );
    const frameDarkMat = trackMat(
      new THREE.MeshBasicMaterial({ map: frameDarkTex, transparent: true, side: THREE.FrontSide })
    );
    const feedMats = feedTextures.map((tex) =>
      trackMat(new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.FrontSide }))
    );
    const stampMats = stampTextures.map((tex) =>
      trackMat(new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.FrontSide }))
    );

    const spreadW = fullBleed ? stageW * 1.06 : W;
    const spreadH = fullBleed ? stageH * 0.92 : H;
    const cardSpecs = buildCardSpecs(s.id, cardCount, imgs.length, spreadW, spreadH, baseZ);

    type CardNode = {
      spec: CardSpec;
      group: THREE.Group;
      reflectGroup: THREE.Group | null;
      reflectMat: THREE.MeshBasicMaterial | null;
    };

    const cardNodes: CardNode[] = [];
    let reflectCount = 0;

    for (let i = 0; i < cardSpecs.length; i++) {
      const sp = cardSpecs[i];
      const group = new THREE.Group();

      // 正面网格
      if (sp.imgIdx >= 0 && imgs[sp.imgIdx] && loadedImgTextures[sp.imgIdx]) {
        const im = imgs[sp.imgIdx];
        const frameMesh = new THREE.Mesh(cardGeo, im.dark ? frameDarkMat : frameLightMat);
        frameMesh.position.z = 0.5;
        group.add(frameMesh);

        // 零裁切独立证物图
        const innerFit = containIn(
          { x: 0, y: 0, w: cardW * 0.84, h: cardH * 0.76 },
          im.size
        );
        const imGeo = trackGeo(new THREE.PlaneGeometry(innerFit.w, innerFit.h));
        const imMat = trackMat(
          new THREE.MeshBasicMaterial({
            map: loadedImgTextures[sp.imgIdx],
            transparent: true,
            side: THREE.FrontSide,
          })
        );
        const imMesh = new THREE.Mesh(imGeo, imMat);
        imMesh.position.set(0, -cardH * 0.03, 1.1);
        group.add(imMesh);
      } else {
        const frontMesh = new THREE.Mesh(cardGeo, feedMats[sp.tplIdx % feedMats.length]);
        frontMesh.position.z = 0.5;
        group.add(frontMesh);
      }

      // 背面统一印章网格（绕 Y 旋转 PI，保证翻转 180° 后文字正向可读绝不镜像）
      const backMesh = new THREE.Mesh(cardGeo, stampMats[sp.stampVariant % stampMats.length]);
      backMesh.rotation.y = Math.PI;
      backMesh.position.z = -0.5;
      group.add(backMesh);

      worldRoot.add(group);

      // 为靠底部的低层卡片建立轻量镜像倒影（上限 14 张，保证高性能）
      let reflectGroup: THREE.Group | null = null;
      let reflectMat: THREE.MeshBasicMaterial | null = null;
      if (showFloor && sp.reflect && reflectCount < 14) {
        reflectCount += 1;
        reflectGroup = new THREE.Group();
        reflectMat = trackMat(
          new THREE.MeshBasicMaterial({
            map: stampTextures[sp.stampVariant % stampTextures.length],
            transparent: true,
            opacity: 0,
            depthWrite: false,
            side: THREE.DoubleSide,
          })
        );
        const rm = new THREE.Mesh(cardGeo, reflectMat);
        reflectGroup.add(rm);
        worldRoot.add(reflectGroup);
      }

      cardNodes.push({ spec: sp, group, reflectGroup, reflectMat });
    }

    return {
      render: (fr: number) => {
        // 1. 纯 f(frame) 时间阶段插值
        const litU = Easing.out(Easing.cubic)(clamp01((fr - litAt) / 14));
        const pullDur = Math.max(1, settleAt - eruptAt + 10);
        const pullU = Easing.inOut(Easing.cubic)(clamp01((fr - eruptAt) / pullDur));
        const flipSpan = Math.max(1, flipDoneAt - flipAt);
        const phoneFlipT = doFlip ? clamp01((fr - flipAt) / 16) : 0;
        const phoneFlipU = Easing.inOut(Easing.cubic)(phoneFlipT);

        // 尾段从翻转完成后平滑推进，保持空间呼吸感
        const holdDur = Math.max(1, s.f1 - 14 - flipDoneAt);
        const holdU = Easing.inOut(Easing.sin)(clamp01((fr - flipDoneAt) / holdDur));

        // 2. 相机轨迹（进场近景 -> 爆卡急速后拉 -> 翻转同化后缓推）
        const preApproach = lerp(0.97, 0.91, litU);
        const pullBackZ = lerp(preApproach, 1.48, pullU);
        const finalZ = lerp(pullBackZ, 1.28, holdU);
        const camX = originX * (1 - 0.35 * pullU);
        const camY = originY * (1 - 0.35 * pullU);
        cam.position.set(camX, camY + lerp(0, H * 0.02, pullU), baseZ * finalZ);
        cam.lookAt(camX, camY, 0);

        // 落定后的合规微呼吸漂移（自动受 _core/drift 上限与 9:16 交互区约束）
        const dr = driftAt(fr, {
          seed: `${s.id}:card_eruption`,
          R: Math.hypot(W, H) * 0.5,
          start: settleAt,
          fadeIn: 20,
          quiet: quietRanges,
          on: allowDrift && !gate,
        });
        worldRoot.rotation.set(
          (dr.rx * Math.PI) / 180,
          (dr.ry * Math.PI) / 180,
          0
        );
        worldRoot.scale.setScalar(dr.s);

        // 3. 中心主屏状态更新
        silMat.opacity = 1 - litU;
        silMesh.visible = silMat.opacity > 0.01;

        // 爆卡瞬间主屏轻微后震再回稳
        const boomRecoil = Math.sin(clamp01((fr - eruptAt) / 14) * Math.PI);
        const devScale = lerp(1, 0.68, pullU) * (1 - 0.04 * boomRecoil);
        deviceGroup.scale.setScalar(devScale);
        deviceGroup.position.set(0, lerp(0, -H * 0.02, pullU), -boomRecoil * 48);
        deviceGroup.rotation.set(
          0.03 * Math.sin((fr - litAt) * 0.03) * pullU,
          0.06 * Math.sin((fr - litAt) * 0.025) * pullU,
          0
        );

        // 主屏证物图 -> 主题统一发光卡
        if (corePhotoMat && corePhotoMesh) {
          corePhotoMat.opacity = litU * (1 - phoneFlipU);
          corePhotoMesh.visible = corePhotoMat.opacity > 0.01;
        }
        centerUnifiedMat.opacity = phoneFlipU;
        centerUnifiedMesh.visible = centerUnifiedMat.opacity > 0.01;

        if (haloMesh && haloMat) {
          haloMat.opacity = lerp(0.45, 0.92, Math.max(litU * 0.6, phoneFlipU));
        }

        if (deviceReflectMesh && deviceReflectMat) {
          const refOp = pullU * lerp(0.12, 0.3, phoneFlipU);
          deviceReflectMat.opacity = refOp;
          deviceReflectMesh.visible = refOp > 0.01;
          deviceReflectMesh.position.set(
            deviceGroup.position.x,
            2 * floorY - deviceGroup.position.y + devH * devScale * 0.14,
            deviceGroup.position.z
          );
          deviceReflectMesh.scale.set(devScale, -devScale * 0.72, 1);
        }

        // 4. 全部 3D 卡片的爆出飞行 + 悬浮呼吸 + 径向波浪翻转
        for (let i = 0; i < cardNodes.length; i++) {
          const node = cardNodes[i];
          const sp = node.spec;

          const flightT = clamp01((fr - (eruptAt + sp.launchDelay)) / 24);
          if (flightT <= 0) {
            node.group.visible = false;
            if (node.reflectGroup) node.reflectGroup.visible = false;
            continue;
          }

          node.group.visible = true;
          const flightU = Easing.out(Easing.cubic)(flightT);
          const arc = Math.sin(flightT * Math.PI);

          // 轻微悬浮波（落定后才生效）
          const bob = Math.sin(fr * sp.bobFreq + sp.bobPhase) * sp.bobAmp * flightU * (gate ? 0 : 1);

          const px = sp.targetX * flightU;
          const py = sp.targetY * flightU + bob;
          const pz = sp.targetZ * flightU + sp.burstZ * arc;

          // 径向波浪翻转
          let flipT = 0;
          if (doFlip) {
            const cardFlipStart = flipAt + sp.flipDelayNorm * flipSpan * 0.56;
            flipT = clamp01((fr - cardFlipStart) / 14);
          }
          const flipU = Easing.inOut(Easing.cubic)(flipT);
          const flipPop = 1 + 0.09 * Math.sin(flipT * Math.PI);

          const curScale = sp.scale * lerp(0.18, 1, flightU) * flipPop;
          node.group.position.set(px, py, pz);
          node.group.scale.setScalar(curScale);

          const yaw = sp.restYaw * flightU * (1 - flipU) + (Math.PI + sp.restYaw * 0.5) * flipU;
          const pitch = sp.tumbleX * (1 - flightU) + sp.restPitch * flightU;
          const roll = sp.tumbleZ * (1 - flightU) + sp.restRoll * flightU;
          node.group.rotation.set(pitch, yaw, roll);

          // 更新低层卡片地面倒影
          if (node.reflectGroup && node.reflectMat) {
            const distAboveFloor = Math.max(0, py - floorY);
            const heightFade = clamp01(1 - distAboveFloor / (H * 0.52));
            const rOp = flightU * heightFade * lerp(0.08, 0.24, flipU);
            node.reflectMat.opacity = rOp;
            node.reflectGroup.visible = rOp > 0.01;
            node.reflectGroup.position.set(px, 2 * floorY - py, pz);
            node.reflectGroup.scale.set(curScale, -curScale * 0.75, 1);
            node.reflectGroup.rotation.set(-pitch, yaw, -roll);
          }
        }

        renderer!.render(scene, cam);
      },
      dispose: () => {
        for (let i = 0; i < geometries.length; i++) geometries[i].dispose();
        for (let i = 0; i < materials.length; i++) materials[i].dispose();
        for (let i = 0; i < textures.length; i++) textures[i].dispose();
      },
    };
  };

  return (
    <>
      <div
        style={{
          position: 'absolute',
          left: stageLeft,
          top: stageTop,
          width: stageW,
          height: stageH,
          opacity: stageOp,
          pointerEvents: 'none',
        }}
      >
        <GLStage
          id={`${s.id}:card_eruption`}
          f={f}
          w={stageW}
          h={stageH}
          three
          fonts={[`900 64px ${th.sans}`]}
          setup={setup}
        />
      </div>
      <StationHead s={s} th={th} A={A} f={f} />
    </>
  );
};

export default definePlugin<CardEruptionData>({ id: 'card_eruption', View });