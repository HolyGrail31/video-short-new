import React from 'react';
import type * as THREE from 'three';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { driftAt, driftAllowed, driftQuiet } from '../_core/drift';
import { hash01, hashRange, hashSigned } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, containIn, headH } from '../../Prims';
import { clamp01, lerp } from '../../world';
import type { World } from '../../theme';

export interface CorridorNodeImg {
  src: string;
  w?: number;
  h?: number;
  size?: [number, number];
  dark?: boolean;
}

export interface CorridorNode {
  index: number;
  code: string;
  tag: string;
  title: string;
  body: string;
  meta: string;
  arriveF: number;
  departF: number;
  flyFrames: number;
  img?: CorridorNodeImg | null;
}

export interface CorridorAmbientItem {
  code: string;
  label: string;
  sub: string;
  bars: number;
}

export interface InfoOceanCorridorData {
  mode?: 'flow' | 'chapter';
  startF?: number;
  endF?: number;
  nodes?: CorridorNode[];
  ambientTexts?: CorridorAmbientItem[];
  imgs?: CorridorNodeImg[];
  opts?: {
    ambientCount?: number;
    curvedPath?: boolean;
    accentGlow?: boolean;
  };
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface NormalizedNode {
  index: number;
  code: string;
  tag: string;
  title: string;
  body: string;
  meta: string;
  arriveF: number;
  departF: number;
  flyFrames: number;
  img: { src: string; w: number; h: number; dark: boolean } | null;
}

interface NormalizedSceneData {
  mode: 'flow' | 'chapter';
  startF: number;
  endF: number;
  nodes: NormalizedNode[];
  ambientTexts: CorridorAmbientItem[];
  ambientCount: number;
  curvedPath: boolean;
  accentGlow: boolean;
}

interface CardDrawResult {
  canvas: HTMLCanvasElement;
  imgSlot: { x: number; y: number; w: number; h: number } | null;
}

const DEG = Math.PI / 180;
const easeShuttle = Easing.bezier(0.32, 0.02, 0.14, 1.0);
const easeLook = Easing.bezier(0.24, 0.0, 0.18, 1.0);
const easeDock = Easing.out(Easing.cubic);

const colorCache = new Map<string, RGB>();

function parseCssColor(input: string): RGB {
  const key = (input || '').trim();
  const cached = colorCache.get(key);
  if (cached) return cached;

  let out: RGB | null = null;

  if (key.startsWith('#')) {
    const hex = key.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      out = {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    } else if (hex.length === 6 || hex.length === 8) {
      out = {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
      };
    }
  } else {
    const m = key.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
    if (m) {
      out = {
        r: Math.round(Number(m[1])),
        g: Math.round(Number(m[2])),
        b: Math.round(Number(m[3])),
      };
    }
  }

  if (!out || Number.isNaN(out.r) || Number.isNaN(out.g) || Number.isNaN(out.b)) {
    if (typeof document !== 'undefined') {
      const probe = document.createElement('canvas');
      probe.width = 1;
      probe.height = 1;
      const pctx = probe.getContext('2d');
      if (pctx) {
        pctx.fillStyle = key;
        pctx.fillRect(0, 0, 1, 1);
        const px = pctx.getImageData(0, 0, 1, 1).data;
        out = { r: px[0], g: px[1], b: px[2] };
      }
    }
  }

  const finalRgb = out ?? { r: 128, g: 128, b: 128 };
  colorCache.set(key, finalRgb);
  return finalRgb;
}

function rgba(cssColor: string, alpha: number): string {
  const { r, g, b } = parseCssColor(cssColor);
  const a = clamp01(alpha);
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(4)})`;
}

function threeColor(T: typeof THREE, cssColor: string): THREE.Color {
  const { r, g, b } = parseCssColor(cssColor);
  return new T.Color().setRGB(r / 255, g / 255, b / 255);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function roundedRectPath(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function tokenizeMixedText(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const tokens: string[] = [];
  let buf = '';
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const code = ch.charCodeAt(0);
    const isAsciiWord =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === '_' ||
      ch === '-' ||
      ch === '.' ||
      ch === '%' ||
      ch === '/';
    if (isAsciiWord) {
      buf += ch;
    } else {
      if (buf) {
        tokens.push(buf);
        buf = '';
      }
      tokens.push(ch);
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function wrapMixedLines(
  c: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const tokens = tokenizeMixedText(text);
  if (tokens.length === 0) return [];
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i];
    if (!current && tk === ' ') continue;
    const candidate = current + tk;
    if (c.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else if (!current) {
      // Single long token wider than line: split by character
      let chunk = '';
      for (const ch of tk) {
        if (c.measureText(chunk + ch).width <= maxWidth || !chunk) {
          chunk += ch;
        } else {
          lines.push(chunk.trimEnd());
          chunk = ch;
          if (lines.length >= maxLines) break;
        }
      }
      current = chunk;
    } else {
      lines.push(current.trimEnd());
      current = tk === ' ' ? '' : tk;
      if (lines.length >= maxLines) break;
    }
  }

  if (current && lines.length < maxLines) {
    lines.push(current.trimEnd());
  }

  // Truncate final line with ellipsis if original text was clipped
  const reconstructed = lines.join('');
  const compactOriginal = tokens.join('').replace(/\s+/g, '');
  const compactResult = reconstructed.replace(/\s+/g, '');
  if (lines.length === maxLines && compactResult.length < compactOriginal.length) {
    let last = lines[maxLines - 1];
    while (last.length > 1 && c.measureText(`${last}…`).width > maxWidth) {
      last = last.slice(0, -1);
    }
    lines[maxLines - 1] = `${last}…`;
  }

  return lines;
}

function fitTextBlock(
  c: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
  baseSize: number,
  minSize: number,
  weight: string,
  family: string
): { fontSize: number; lines: string[] } {
  let size = baseSize;
  let lines: string[] = [];
  while (size >= minSize) {
    c.font = `${weight} ${Math.round(size)}px ${family}`;
    lines = wrapMixedLines(c, text, maxWidth, maxLines);
    const fitsAll =
      lines.length <= maxLines &&
      (lines.length === 0 || !lines[lines.length - 1].endsWith('…'));
    if (fitsAll || size <= minSize) {
      return { fontSize: Math.round(size), lines };
    }
    size -= 2;
  }
  return { fontSize: Math.round(minSize), lines };
}

function normalizeImg(raw?: CorridorNodeImg | null): { src: string; w: number; h: number; dark: boolean } | null {
  if (!raw || !raw.src) return null;
  const w =
    typeof raw.w === 'number' && raw.w > 0
      ? raw.w
      : Array.isArray(raw.size) && raw.size[0] > 0
      ? raw.size[0]
      : 16;
  const h =
    typeof raw.h === 'number' && raw.h > 0
      ? raw.h
      : Array.isArray(raw.size) && raw.size[1] > 0
      ? raw.size[1]
      : 9;
  return { src: raw.src, w, h, dark: Boolean(raw.dark) };
}

function normalizeData(
  d: InfoOceanCorridorData | undefined,
  s: { f0: number; f1: number; t1: number; title?: string; kicker?: string; sub?: string },
  pluginOpts?: Record<string, any>
): NormalizedSceneData {
  const raw = d ?? {};
  const startF = Number.isFinite(raw.startF) ? Math.round(raw.startF as number) : Math.max(s.f0, s.t1);
  const endF = Math.max(
    startF + 40,
    Number.isFinite(raw.endF) ? Math.round(raw.endF as number) : s.f1
  );
  const totalF = Math.max(40, endF - startF);

  const fallbackImgs = Array.isArray(raw.imgs) ? raw.imgs.map(normalizeImg).filter(Boolean) : [];
  let rawNodes = Array.isArray(raw.nodes) && raw.nodes.length > 0 ? raw.nodes : [];

  if (rawNodes.length === 0) {
    const mid = startF + Math.round(totalF * 0.5);
    rawNodes = [
      {
        index: 0,
        code: '01',
        tag: s.kicker || 'CHAPTER',
        title: s.title || '信息海洋节点',
        body: s.sub || '沿纵深通道展开核心内容结构',
        meta: 'NODE 01 // CORRIDOR',
        arriveF: startF + 10,
        departF: Math.max(startF + 32, mid - 14),
        flyFrames: 10,
        img: fallbackImgs[0] ?? null,
      },
      {
        index: 1,
        code: '02',
        tag: 'DETAIL',
        title: s.sub || '核心要点展开',
        body: s.title || '进入下一纵深阅读视点',
        meta: 'NODE 02 // CORRIDOR',
        arriveF: Math.max(startF + 46, mid),
        departF: endF,
        flyFrames: 14,
        img: fallbackImgs[1] ?? null,
      },
    ];
  }

  const nodes: NormalizedNode[] = rawNodes.slice(0, 5).map((n, idx) => {
    const explicitImg = normalizeImg(n.img);
    const assignedImg = explicitImg ?? (fallbackImgs[idx] as { src: string; w: number; h: number; dark: boolean } | undefined) ?? null;
    const arriveF = Number.isFinite(n.arriveF) ? Math.round(n.arriveF) : startF + idx * Math.round(totalF / rawNodes.length);
    const departF = Number.isFinite(n.departF)
      ? Math.round(n.departF)
      : idx === rawNodes.length - 1
      ? endF
      : arriveF + Math.max(24, Math.round(totalF / rawNodes.length) - 14);
    const flyFrames = Number.isFinite(n.flyFrames)
      ? Math.max(6, Math.min(20, Math.round(n.flyFrames)))
      : idx === 0
      ? 12
      : 14;
    return {
      index: idx,
      code: n.code || String(idx + 1).padStart(2, '0'),
      tag: n.tag || (raw.mode === 'chapter' ? 'CHAPTER' : `STEP ${String(idx + 1).padStart(2, '0')}`),
      title: (n.title || s.title || `节点 ${idx + 1}`).trim(),
      body: (n.body || '').trim(),
      meta: n.meta || `SECTOR ${String(idx + 1).padStart(2, '0')} // LIVE`,
      arriveF,
      departF: Math.max(arriveF + 10, departF),
      flyFrames,
      img: assignedImg,
    };
  });

  const ambientTexts: CorridorAmbientItem[] =
    Array.isArray(raw.ambientTexts) && raw.ambientTexts.length > 0
      ? raw.ambientTexts
      : nodes.map((n, i) => ({
          code: `IDX-${String(i + 1).padStart(2, '0')}`,
          label: n.title.slice(0, 14),
          sub: (n.body || n.tag).slice(0, 18),
          bars: 2 + (i % 3),
        }));

  const mergedOpts = { ...(raw.opts ?? {}), ...(pluginOpts ?? {}) };
  const rawAmbientCount = Number(mergedOpts.ambientCount);
  const ambientCount = Number.isFinite(rawAmbientCount)
    ? Math.max(20, Math.min(34, Math.round(rawAmbientCount)))
    : 26;
  const curvedPath = mergedOpts.curvedPath !== false;
  const accentGlow = mergedOpts.accentGlow !== false;

  return {
    mode: raw.mode === 'chapter' ? 'chapter' : 'flow',
    startF,
    endF,
    nodes,
    ambientTexts,
    ambientCount,
    curvedPath,
    accentGlow,
  };
}

function drawHeroCardCanvas(
  node: NormalizedNode,
  th: World,
  canvasW: number,
  canvasH: number,
  isPortrait: boolean,
  hasImg: boolean,
  imgDims: [number, number] | null
): CardDrawResult {
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, canvasW, canvasH);

  const pad = Math.round(canvasW * 0.056);
  const radius = Math.round(canvasW * 0.036);
  const surfaceBg = th.dark ? th.card : th.paper;
  const surfaceBg2 = th.dark ? th.bg1 : th.card;
  const borderCol = th.dark ? th.cardLine : th.paperLine;
  const titleCol = th.dark ? th.ink : th.paperInk;
  const bodyCol = th.dark ? th.inkDim : th.paperDim;

  // Base card rounded body
  roundedRectPath(c, 4, 4, canvasW - 8, canvasH - 8, radius);
  const bgGrad = c.createLinearGradient(0, 0, canvasW, canvasH);
  if (th.dark) {
    bgGrad.addColorStop(0, rgba(surfaceBg, 0.94));
    bgGrad.addColorStop(1, rgba(surfaceBg2, 0.92));
  } else {
    bgGrad.addColorStop(0, rgba(surfaceBg, 0.98));
    bgGrad.addColorStop(1, rgba(surfaceBg2, 0.95));
  }
  c.fillStyle = bgGrad;
  c.fill();

  // Clip interior decorations
  c.save();
  roundedRectPath(c, 4, 4, canvasW - 8, canvasH - 8, radius);
  c.clip();

  // Subtle top accent gradient wash
  const washGrad = c.createLinearGradient(0, 0, canvasW * 0.85, canvasH * 0.45);
  washGrad.addColorStop(0, rgba(th.accent, th.dark ? 0.16 : 0.08));
  washGrad.addColorStop(0.55, rgba(th.accent2, th.dark ? 0.06 : 0.03));
  washGrad.addColorStop(1, rgba(surfaceBg, 0));
  c.fillStyle = washGrad;
  c.fillRect(0, 0, canvasW, canvasH);

  // Subtle architectural micro-grid in upper-right corner
  c.strokeStyle = rgba(borderCol, th.dark ? 0.2 : 0.28);
  c.lineWidth = 1;
  const step = Math.round(canvasW * 0.048);
  for (let gx = Math.round(canvasW * 0.56); gx < canvasW; gx += step) {
    c.beginPath();
    c.moveTo(gx, 0);
    c.lineTo(gx, Math.round(canvasH * 0.28));
    c.stroke();
  }
  for (let gy = step; gy < canvasH * 0.28; gy += step) {
    c.beginPath();
    c.moveTo(Math.round(canvasW * 0.56), gy);
    c.lineTo(canvasW, gy);
    c.stroke();
  }

  // Top accent bar
  const barGrad = c.createLinearGradient(0, 0, canvasW, 0);
  barGrad.addColorStop(0, th.accent);
  barGrad.addColorStop(0.65, th.accent2);
  barGrad.addColorStop(1, rgba(th.accent2, 0.25));
  c.fillStyle = barGrad;
  c.fillRect(4, 4, canvasW - 8, Math.max(8, Math.round(canvasW * 0.011)));

  // Header row: pill tag + index code
  const topY = pad + Math.round(canvasW * 0.012);
  const pillH = Math.round(canvasW * (isPortrait ? 0.062 : 0.052));
  const tagFontSize = Math.round(canvasW * (isPortrait ? 0.032 : 0.027));
  c.font = `700 ${tagFontSize}px ${th.mono}`;
  const tagText = node.tag.toUpperCase().slice(0, 18);
  const tagW = Math.min(
    canvasW * 0.62,
    Math.ceil(c.measureText(tagText).width) + Math.round(canvasW * 0.056)
  );

  roundedRectPath(c, pad, topY, tagW, pillH, pillH * 0.5);
  c.fillStyle = th.accent;
  c.fill();

  c.fillStyle = th.onAccent;
  c.textBaseline = 'middle';
  c.textAlign = 'left';
  c.fillText(tagText, pad + Math.round(canvasW * 0.028), topY + pillH * 0.52);

  // Node index code on top right
  const codeFontSize = Math.round(canvasW * (isPortrait ? 0.056 : 0.048));
  c.font = `900 ${codeFontSize}px ${th.mono}`;
  c.fillStyle = rgba(th.accent2, th.dark ? 0.92 : 0.85);
  c.textAlign = 'right';
  c.fillText(node.code, canvasW - pad, topY + pillH * 0.52);

  const innerW = canvasW - pad * 2;
  let cursorY = topY + pillH + Math.round(canvasH * 0.042);
  const footerH = Math.round(canvasH * 0.088);
  const contentBottom = canvasH - footerH - Math.round(pad * 0.55);

  let imgSlot: { x: number; y: number; w: number; h: number } | null = null;

  if (hasImg) {
    // Image + Typography balanced layout
    const imgRatio = isPortrait ? 0.44 : 0.48;
    const rawImgH = Math.round((contentBottom - cursorY) * imgRatio);
    const slotRect = {
      x: pad,
      y: cursorY,
      w: innerW,
      h: Math.max(120, rawImgH),
    };
    imgSlot = slotRect;

    // Subtle recessed media stage behind containIn image
    roundedRectPath(c, slotRect.x, slotRect.y, slotRect.w, slotRect.h, Math.round(radius * 0.58));
    c.fillStyle = rgba(th.dark ? th.bg0 : th.bg1, th.dark ? 0.58 : 0.65);
    c.fill();
    c.strokeStyle = rgba(borderCol, th.dark ? 0.45 : 0.55);
    c.lineWidth = 2;
    c.stroke();

    // Precision corner ticks around actual containIn frame
    if (imgDims && imgDims[0] > 0 && imgDims[1] > 0) {
      const inset = 10;
      const fit = containIn(
        {
          x: slotRect.x + inset,
          y: slotRect.y + inset,
          w: Math.max(20, slotRect.w - inset * 2),
          h: Math.max(20, slotRect.h - inset * 2),
        },
        imgDims
      );
      const tick = 14;
      c.strokeStyle = rgba(th.accent, 0.75);
      c.lineWidth = 2.5;
      c.beginPath();
      c.moveTo(fit.x - 4, fit.y + tick);
      c.lineTo(fit.x - 4, fit.y - 4);
      c.lineTo(fit.x + tick, fit.y - 4);
      c.moveTo(fit.x + fit.w - tick, fit.y - 4);
      c.lineTo(fit.x + fit.w + 4, fit.y - 4);
      c.lineTo(fit.x + fit.w + 4, fit.y + tick);
      c.moveTo(fit.x - 4, fit.y + fit.h - tick);
      c.lineTo(fit.x - 4, fit.y + fit.h + 4);
      c.lineTo(fit.x + tick, fit.y + fit.h + 4);
      c.moveTo(fit.x + fit.w - tick, fit.y + fit.h + 4);
      c.lineTo(fit.x + fit.w + 4, fit.y + fit.h + 4);
      c.lineTo(fit.x + fit.w + 4, fit.y + fit.h - tick);
      c.stroke();
    }

    cursorY = slotRect.y + slotRect.h + Math.round(canvasH * 0.036);
  }

  // Title text
  const titleBase = canvasW * (hasImg ? (isPortrait ? 0.062 : 0.052) : isPortrait ? 0.074 : 0.064);
  const titleMin = canvasW * 0.042;
  const maxTitleLines = hasImg ? 2 : 3;
  const titleFit = fitTextBlock(
    c,
    node.title,
    innerW,
    maxTitleLines,
    titleBase,
    titleMin,
    '900',
    th.sans
  );

  c.font = `900 ${titleFit.fontSize}px ${th.sans}`;
  c.fillStyle = titleCol;
  c.textAlign = 'left';
  c.textBaseline = 'top';
  const titleLH = Math.round(titleFit.fontSize * 1.24);
  for (let i = 0; i < titleFit.lines.length; i += 1) {
    c.fillText(titleFit.lines[i], pad, cursorY + i * titleLH);
  }
  cursorY += titleFit.lines.length * titleLH + Math.round(canvasH * (hasImg ? 0.022 : 0.034));

  // Accent divider bar
  if (node.body) {
    c.fillStyle = rgba(th.accent, 0.85);
    roundedRectPath(c, pad, cursorY, Math.round(canvasW * 0.11), 5, 2.5);
    c.fill();
    c.fillStyle = rgba(borderCol, 0.45);
    c.fillRect(pad + Math.round(canvasW * 0.13), cursorY + 2, innerW - Math.round(canvasW * 0.13), 1.5);
    cursorY += Math.round(canvasH * 0.03);

    const remainingH = Math.max(40, contentBottom - cursorY);
    const bodyBase = canvasW * (hasImg ? (isPortrait ? 0.043 : 0.036) : isPortrait ? 0.048 : 0.041);
    const bodyMin = canvasW * 0.031;
    const estLH = bodyBase * 1.38;
    const maxBodyLines = Math.max(2, Math.min(hasImg ? 3 : 5, Math.floor(remainingH / estLH)));
    const bodyFit = fitTextBlock(
      c,
      node.body,
      innerW,
      maxBodyLines,
      bodyBase,
      bodyMin,
      '500',
      th.sans
    );

    c.font = `500 ${bodyFit.fontSize}px ${th.sans}`;
    c.fillStyle = bodyCol;
    const bodyLH = Math.round(bodyFit.fontSize * 1.38);
    for (let i = 0; i < bodyFit.lines.length; i += 1) {
      if (cursorY + i * bodyLH + bodyFit.fontSize > contentBottom + 8) break;
      c.fillText(bodyFit.lines[i], pad, cursorY + i * bodyLH);
    }
  }

  // Footer telemetry strip
  const footY = canvasH - footerH;
  c.strokeStyle = rgba(borderCol, th.dark ? 0.42 : 0.5);
  c.lineWidth = 1.5;
  c.beginPath();
  c.moveTo(pad, footY);
  c.lineTo(canvasW - pad, footY);
  c.stroke();

  const metaFont = Math.round(canvasW * (isPortrait ? 0.026 : 0.022));
  c.font = `600 ${metaFont}px ${th.mono}`;
  c.fillStyle = rgba(bodyCol, 0.78);
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(node.meta.toUpperCase(), pad, footY + footerH * 0.52);

  // Decorative signal bars on bottom-right
  const barCount = 5;
  const barW = Math.max(5, Math.round(canvasW * 0.009));
  const barGap = Math.max(4, Math.round(canvasW * 0.007));
  const totalBarsW = barCount * barW + (barCount - 1) * barGap;
  const barBaseX = canvasW - pad - totalBarsW;
  const barBaseY = footY + footerH * 0.66;
  for (let b = 0; b < barCount; b += 1) {
    const bh = Math.round((0.35 + ((b + node.index) % 4) * 0.2) * footerH * 0.36);
    c.fillStyle = b >= 3 ? th.accent : rgba(th.accent2, 0.65);
    c.fillRect(barBaseX + b * (barW + barGap), barBaseY - bh, barW, bh);
  }

  c.restore();

  // Crisp outer stroke
  roundedRectPath(c, 4, 4, canvasW - 8, canvasH - 8, radius);
  c.strokeStyle = rgba(borderCol, th.dark ? 0.85 : 0.9);
  c.lineWidth = 3;
  c.stroke();

  return { canvas, imgSlot };
}

function drawGlowFrameCanvas(th: World, canvasW: number, canvasH: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, canvasW, canvasH);

  const margin = Math.round(canvasW * 0.075);
  const innerW = canvasW - margin * 2;
  const innerH = canvasH - margin * 2;
  const radius = Math.round(innerW * 0.044);

  // Layered soft outer bloom
  const layers = th.dark
    ? [
        { width: 42, alpha: 0.14, color: th.accent },
        { width: 24, alpha: 0.26, color: th.accent2 },
        { width: 12, alpha: 0.48, color: th.accent },
        { width: 5, alpha: 0.95, color: th.accent },
      ]
    : [
        { width: 28, alpha: 0.12, color: th.accent },
        { width: 14, alpha: 0.25, color: th.accent },
        { width: 5, alpha: 0.82, color: th.accent },
      ];

  for (const layer of layers) {
    roundedRectPath(c, margin, margin, innerW, innerH, radius);
    c.strokeStyle = rgba(layer.color, layer.alpha);
    c.lineWidth = layer.width;
    c.stroke();
  }

  return canvas;
}

function drawDropShadowCanvas(th: World, canvasW: number, canvasH: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, canvasW, canvasH);

  const margin = Math.round(canvasW * 0.11);
  const w = canvasW - margin * 2;
  const h = canvasH - margin * 2;
  const r = Math.round(w * 0.05);

  const steps = 6;
  for (let i = steps; i >= 1; i -= 1) {
    const spread = i * Math.round(margin * 0.14);
    roundedRectPath(c, margin - spread, margin - spread, w + spread * 2, h + spread * 2, r + spread);
    c.fillStyle = rgba(th.shadow, (0.045 * (steps - i + 1)) / steps);
    c.fill();
  }
  return canvas;
}

function drawSheenCanvas(th: World): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, 512, 512);

  const grad = c.createLinearGradient(0, 0, 512, 512);
  const tint = th.dark ? th.ink : th.paper;
  grad.addColorStop(0.0, rgba(tint, 0));
  grad.addColorStop(0.38, rgba(tint, 0));
  grad.addColorStop(0.5, rgba(tint, th.dark ? 0.22 : 0.34));
  grad.addColorStop(0.62, rgba(tint, 0));
  grad.addColorStop(1.0, rgba(tint, 0));
  c.fillStyle = grad;
  c.fillRect(0, 0, 512, 512);
  return canvas;
}

function drawAmbientCardCanvas(
  item: CorridorAmbientItem,
  th: World,
  variant: number
): HTMLCanvasElement {
  const w = 420;
  const h = 250;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const r = 18;
  const bg = th.dark ? th.card : th.paper;
  const lineCol = th.dark ? th.cardLine : th.paperLine;
  const inkCol = th.dark ? th.ink : th.paperInk;
  const dimCol = th.dark ? th.inkDim : th.paperDim;
  const accentCol = variant % 2 === 0 ? th.accent : th.accent2;

  roundedRectPath(c, 4, 4, w - 8, h - 8, r);
  c.fillStyle = rgba(bg, th.dark ? 0.56 : 0.76);
  c.fill();
  c.strokeStyle = rgba(lineCol, th.dark ? 0.55 : 0.65);
  c.lineWidth = 2;
  c.stroke();

  // Accent corner marker
  c.fillStyle = rgba(accentCol, 0.8);
  roundedRectPath(c, 22, 22, 10, 26, 4);
  c.fill();

  // Index code
  c.font = `700 22px ${th.mono}`;
  c.fillStyle = rgba(accentCol, 0.9);
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(item.code.slice(0, 12), 44, 35);

  // Subtle status dot
  c.beginPath();
  c.arc(w - 30, 35, 6, 0, Math.PI * 2);
  c.fillStyle = rgba(accentCol, 0.72);
  c.fill();

  // Short phrase
  c.font = `700 28px ${th.sans}`;
  c.fillStyle = rgba(inkCol, th.dark ? 0.85 : 0.82);
  c.textBaseline = 'top';
  const labelLines = wrapMixedLines(c, item.label || 'DATA NODE', w - 48, 2);
  for (let i = 0; i < labelLines.length; i += 1) {
    c.fillText(labelLines[i], 24, 68 + i * 36);
  }

  // Abstract information bars
  const barsTop = 152;
  const barCount = Math.max(2, Math.min(4, item.bars || 3));
  for (let b = 0; b < barCount; b += 1) {
    const bw = Math.round((w - 48) * (0.42 + ((variant * 17 + b * 23) % 52) / 100));
    const by = barsTop + b * 20;
    roundedRectPath(c, 24, by, bw, 9, 4.5);
    c.fillStyle = b === 0 ? rgba(accentCol, 0.42) : rgba(dimCol, th.dark ? 0.28 : 0.24);
    c.fill();
  }

  return canvas;
}

function drawParticleSpriteCanvas(th: World): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const c = canvas.getContext('2d')!;
  const grad = c.createRadialGradient(32, 32, 2, 32, 32, 30);
  const col = th.dark ? th.accent2 : th.accent;
  grad.addColorStop(0, rgba(col, 0.95));
  grad.addColorStop(0.45, rgba(col, 0.4));
  grad.addColorStop(1, rgba(col, 0));
  c.fillStyle = grad;
  c.fillRect(0, 0, 64, 64);
  return canvas;
}

function evalCubicBezier(
  out: THREE.Vector3,
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  t: number
): THREE.Vector3 {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  out.set(
    uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
    uuu * p0.z + 3 * uu * t * p1.z + 3 * u * tt * p2.z + ttt * p3.z
  );
  return out;
}

const View: React.FC<PluginProps<InfoOceanCorridorData>> = ({ ctx, d }) => {
  const { f, s, th, A, aspect, box, gate, plugin } = ctx;
  const top = headH(A) + 16;
  const W = Math.max(64, Math.round(box.w));
  const H = Math.max(64, Math.round(box.h - top));

  const seed = `${s.id}:info_ocean_corridor`;
  const dataKey = React.useMemo(
    () => JSON.stringify({ d, opts: plugin?.opts, f0: s.f0, f1: s.f1, t1: s.t1, title: s.title, sub: s.sub }),
    [d, plugin?.opts, s.f0, s.f1, s.t1, s.title, s.sub]
  );

  const sceneData = React.useMemo(
    () => normalizeData(d, s, plugin?.opts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataKey]
  );

  const quietWindows = React.useMemo(() => driftQuiet(s), [s]);
  const allowDrift = React.useMemo(() => !gate && driftAllowed(A, { x: 0, y: top, w: W, h: H }), [gate, A, top, W, H]);
  const headerReserve = 0;

  const setup = React.useCallback(
    async (api: GLApi) => {
      const THREE = api.THREE!;
      const renderer = api.renderer!;

      // Transparent background to blend seamlessly with underlying world canvas
      renderer.setClearColor(threeColor(THREE, th.bg0), 0);
      renderer.setClearAlpha(0);

      const scene = new THREE.Scene();
      const isPortrait = aspect === '9:16' || H > W * 1.15;
      const isCompact = aspect === '3:4' || (!isPortrait && W / H < 1.35);
      const baseFov = isPortrait ? 45 : isCompact ? 42 : 40;
      const baseZ = fitDist(baseFov, H);
      const dockDist = baseZ * (isPortrait ? 0.88 : 0.84);
      const visScale = dockDist / baseZ;
      const visW = W * visScale;
      const visH = H * visScale;

      const camera = new THREE.PerspectiveCamera(baseFov, W / H, 10, baseZ * 24);
      scene.add(camera);

      // Track all GPU resources for guaranteed disposal
      const geometries: THREE.BufferGeometry[] = [];
      const materials: THREE.Material[] = [];
      const textures: THREE.Texture[] = [];
      const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

      const regGeo = <T extends THREE.BufferGeometry>(g: T): T => {
        geometries.push(g);
        return g;
      };
      const regMat = <T extends THREE.Material>(m: T): T => {
        materials.push(m);
        return m;
      };
      const regTex = <T extends THREE.Texture>(t: T): T => {
        t.anisotropy = maxAniso;
        textures.push(t);
        return t;
      };

      const hasAnyImg = sceneData.nodes.some((n) => Boolean(n.img));

      // Responsive hero card physical size in world units
      let cardW: number;
      let cardH: number;
      if (isPortrait) {
        cardW = visW * 0.84;
        cardH = Math.min(visH * (hasAnyImg ? 0.62 : 0.54), cardW * (hasAnyImg ? 1.24 : 1.05));
      } else if (isCompact) {
        cardW = visW * 0.76;
        cardH = Math.min(visH * (hasAnyImg ? 0.66 : 0.58), cardW * (hasAnyImg ? 0.96 : 0.82));
      } else {
        cardW = Math.min(visW * 0.62, visH * 1.08);
        cardH = cardW * (hasAnyImg ? 0.76 : 0.62);
      }

      const zStep = Math.max(baseZ * 1.22, cardW * 1.72);
      const verticalSafeShift = headerReserve * visScale * 0.35;

      // Load real node images in parallel
      const loadedImgs = await Promise.all(
        sceneData.nodes.map(async (node) => {
          if (!node.img) return null;
          try {
            const tex = await api.loadTexture(node.img.src);
            regTex(tex);
            const imgObj = tex.image as { width?: number; height?: number } | undefined;
            const iw = imgObj && imgObj.width && imgObj.width > 0 ? imgObj.width : node.img.w;
            const ih = imgObj && imgObj.height && imgObj.height > 0 ? imgObj.height : node.img.h;
            return { tex, iw, ih };
          } catch {
            return null;
          }
        })
      );

      // Shared helper textures for glow, drop shadow, sheen
      const glowTex = regTex(api.canvasTexture(drawGlowFrameCanvas(th, 512, Math.round(512 * (cardH / cardW)))));
      const shadowTex = regTex(api.canvasTexture(drawDropShadowCanvas(th, 512, Math.round(512 * (cardH / cardW)))));
      const sheenTex = regTex(api.canvasTexture(drawSheenCanvas(th)));

      interface HeroRig {
        node: NormalizedNode;
        group: THREE.Group;
        pos: THREE.Vector3;
        dockCam: THREE.Vector3;
        restRot: THREE.Euler;
        dockRot: THREE.Euler;
        passRot: THREE.Euler;
        sideSign: number;
        glowMat: THREE.MeshBasicMaterial;
        shadowMat: THREE.MeshBasicMaterial;
        sheenMat: THREE.MeshBasicMaterial;
        mainMat: THREE.MeshBasicMaterial;
        backMat: THREE.MeshBasicMaterial;
        imgMat: THREE.MeshBasicMaterial | null;
      }

      const heroRigs: HeroRig[] = [];
      const firstSide = hash01(seed, 'initSide', 0) > 0.5 ? 1 : -1;
      const canvasW = isPortrait ? 1024 : 1120;
      const canvasH = Math.round(canvasW * (cardH / cardW));

      const cardGeo = regGeo(new THREE.PlaneGeometry(cardW, cardH));
      const glowGeo = regGeo(new THREE.PlaneGeometry(cardW * 1.16, cardH * 1.16));
      const shadowGeo = regGeo(new THREE.PlaneGeometry(cardW * 1.24, cardH * 1.24));
      const slabDepth = Math.max(4, cardW * 0.012);

      for (let i = 0; i < sceneData.nodes.length; i += 1) {
        const node = sceneData.nodes[i];
        const loaded = loadedImgs[i];
        const sideSign = i % 2 === 0 ? firstSide : -firstSide;

        // Staggered spatial coordinates along -Z (never a rigid straight line)
        const latFactor = isPortrait ? 0.14 : isCompact ? 0.19 : 0.25;
        const x = sideSign * visW * latFactor * hashRange(0.76, 1.18, seed, 'hx', i);
        const y =
          visH * (isPortrait ? 0.065 : 0.11) * hashSigned(seed, 'hy', i) -
          verticalSafeShift +
          (i % 2 === 0 ? visH * 0.025 : -visH * 0.025);
        const z = -i * zStep;
        const pos = new THREE.Vector3(x, y, z);

        // Resting 3D slant: 15°~32° inward facing the corridor spine
        const restYawDeg = hashRange(16, 31, seed, 'ry', i);
        const restPitchDeg = hashRange(-8, 9, seed, 'rx', i);
        const restRollDeg = hashRange(-3.5, 3.5, seed, 'rz', i);
        const restRot = new THREE.Euler(
          restPitchDeg * DEG,
          -sideSign * restYawDeg * DEG,
          restRollDeg * DEG,
          'YXZ'
        );

        // Docked reading tilt: smooth 4°~7° stereo angle (alive, never flat)
        const dockYawDeg = hashRange(4.2, 6.8, seed, 'dry', i);
        const dockPitchDeg = hashRange(-1.8, 1.8, seed, 'drx', i);
        const dockRot = new THREE.Euler(
          dockPitchDeg * DEG,
          -sideSign * dockYawDeg * DEG,
          0,
          'YXZ'
        );

        // Fly-past tilt as camera sweeps around
        const passRot = new THREE.Euler(
          hashRange(-6, 6, seed, 'prx', i) * DEG,
          -sideSign * hashRange(24, 34, seed, 'pry', i) * DEG,
          sideSign * 3 * DEG,
          'YXZ'
        );

        // Dock camera position aligned subtly with docked stereo angle
        const dockCam = new THREE.Vector3(
          x - sideSign * cardW * 0.045,
          y + cardH * 0.015,
          z + dockDist
        );

        const group = new THREE.Group();
        group.position.copy(pos);
        group.rotation.copy(restRot);

        // 1. Soft drop shadow (light worlds, disabled when gate === true)
        const shadowMat = regMat(
          new THREE.MeshBasicMaterial({
            map: shadowTex,
            transparent: true,
            opacity: !gate && !th.dark ? 0.55 : 0,
            depthWrite: false,
          })
        );
        const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
        shadowMesh.position.set(cardW * 0.02, -cardH * 0.03, -slabDepth * 2.2);
        shadowMesh.renderOrder = 2;
        shadowMesh.visible = !gate && !th.dark;
        group.add(shadowMesh);

        // 2. Active accent glow frame (disabled when gate === true or accentGlow === false)
        const glowMat = regMat(
          new THREE.MeshBasicMaterial({
            map: glowTex,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
          })
        );
        const glowMesh = new THREE.Mesh(glowGeo, glowMat);
        glowMesh.position.set(0, 0, -slabDepth * 1.1);
        glowMesh.renderOrder = 2;
        glowMesh.visible = !gate && sceneData.accentGlow;
        group.add(glowMesh);

        // 3. Backplate slab for 3D edge thickness
        const backMat = regMat(
          new THREE.MeshBasicMaterial({
            color: threeColor(THREE, th.dark ? th.cardLine : th.paperLine),
            transparent: true,
            opacity: th.dark ? 0.42 : 0.55,
            depthWrite: true,
          })
        );
        const backMesh = new THREE.Mesh(cardGeo, backMat);
        backMesh.position.set(0, 0, -slabDepth);
        backMesh.scale.set(0.992, 0.992, 1);
        backMesh.renderOrder = 2;
        group.add(backMesh);

        // 4. Main hero card CanvasTexture
        const cardDraw = drawHeroCardCanvas(
          node,
          th,
          canvasW,
          canvasH,
          isPortrait,
          Boolean(loaded),
          loaded ? [loaded.iw, loaded.ih] : null
        );
        const cardTex = regTex(api.canvasTexture(cardDraw.canvas));
        const mainMat = regMat(
          new THREE.MeshBasicMaterial({
            map: cardTex,
            transparent: true,
            opacity: 1,
            alphaTest: 0.04,
            depthWrite: true,
          })
        );
        const mainMesh = new THREE.Mesh(cardGeo, mainMat);
        mainMesh.renderOrder = 3;
        group.add(mainMesh);

        // 5. Real image plane positioned via containIn (zero cropping!)
        let imgMat: THREE.MeshBasicMaterial | null = null;
        if (loaded && cardDraw.imgSlot) {
          const inset = 10;
          const fit = containIn(
            {
              x: cardDraw.imgSlot.x + inset,
              y: cardDraw.imgSlot.y + inset,
              w: Math.max(20, cardDraw.imgSlot.w - inset * 2),
              h: Math.max(20, cardDraw.imgSlot.h - inset * 2),
            },
            [loaded.iw, loaded.ih]
          );
          const planeW = (fit.w / canvasW) * cardW;
          const planeH = (fit.h / canvasH) * cardH;
          const planeX = ((fit.x + fit.w * 0.5) / canvasW - 0.5) * cardW;
          const planeY = (0.5 - (fit.y + fit.h * 0.5) / canvasH) * cardH;

          const imgGeo = regGeo(new THREE.PlaneGeometry(planeW, planeH));
          imgMat = regMat(
            new THREE.MeshBasicMaterial({
              map: loaded.tex,
              transparent: true,
              opacity: 1,
              depthWrite: true,
            })
          );
          const imgMesh = new THREE.Mesh(imgGeo, imgMat);
          imgMesh.position.set(planeX, planeY, slabDepth * 0.55);
          imgMesh.renderOrder = 4;
          group.add(imgMesh);
        }

        // 6. Specular glass/paper sheen sweep (disabled when gate === true)
        const sheenMat = regMat(
          new THREE.MeshBasicMaterial({
            map: sheenTex,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
          })
        );
        const sheenMesh = new THREE.Mesh(cardGeo, sheenMat);
        sheenMesh.position.set(0, 0, slabDepth * 0.85);
        sheenMesh.renderOrder = 5;
        sheenMesh.visible = !gate;
        group.add(sheenMesh);

        scene.add(group);
        heroRigs.push({
          node,
          group,
          pos,
          dockCam,
          restRot,
          dockRot,
          passRot,
          sideSign,
          glowMat,
          shadowMat,
          sheenMat,
          mainMat,
          backMat,
          imgMat,
        });
      }

      // Build corridor depth rails & perspective gates (spatial anchors)
      const totalDepth = Math.max(zStep, (heroRigs.length - 1) * zStep);
      const corridorStartZ = baseZ * 1.4;
      const corridorEndZ = -(totalDepth + baseZ * 2.6);
      const railW = Math.max(visW * 0.72, cardW * 1.05);
      const railH = Math.max(visH * 0.62, cardH * 0.95);

      const railVerts: number[] = [];
      const corners: [number, number][] = [
        [-railW, railH],
        [railW, railH],
        [railW, -railH],
        [-railW, -railH],
      ];
      for (const [cx, cy] of corners) {
        railVerts.push(cx, cy, corridorStartZ, cx, cy, corridorEndZ);
      }

      // Cross-frame depth portals along -Z
      const portalCount = Math.max(7, heroRigs.length * 3 + 3);
      for (let p = 0; p < portalCount; p += 1) {
        const pz = lerp(corridorStartZ * 0.5, corridorEndZ * 0.92, p / Math.max(1, portalCount - 1));
        const br = Math.min(railW, railH) * 0.16;
        // 4 subtle corner brackets per portal
        for (const [sx, sy] of [
          [-1, 1],
          [1, 1],
          [1, -1],
          [-1, -1],
        ]) {
          const px = sx * railW;
          const py = sy * railH;
          railVerts.push(px, py, pz, px - sx * br, py, pz);
          railVerts.push(px, py, pz, px, py - sy * br, pz);
        }
      }

      const railGeo = regGeo(new THREE.BufferGeometry());
      railGeo.setAttribute('position', new THREE.Float32BufferAttribute(railVerts, 3));
      const railMat = regMat(
        new THREE.LineBasicMaterial({
          color: threeColor(THREE, th.dark ? th.grid : th.paperLine),
          transparent: true,
          opacity: th.dark ? 0.24 : 0.32,
          depthWrite: false,
        })
      );
      const railLines = new THREE.LineSegments(railGeo, railMat);
      railLines.renderOrder = 0;
      scene.add(railLines);

      // Build Ambient Ocean Cards (20~34 cards) strictly outside hero sightline cones
      const ambientTexCount = Math.min(10, Math.max(6, sceneData.ambientTexts.length));
      const ambientTexPool: THREE.CanvasTexture[] = [];
      for (let t = 0; t < ambientTexCount; t += 1) {
        const item = sceneData.ambientTexts[t % sceneData.ambientTexts.length];
        const tex = regTex(api.canvasTexture(drawAmbientCardCanvas(item, th, t)));
        ambientTexPool.push(tex);
      }

      const ambBaseW = cardW * (isPortrait ? 0.34 : 0.38);
      const ambBaseH = ambBaseW * (250 / 420);
      const ambGeo = regGeo(new THREE.PlaneGeometry(ambBaseW, ambBaseH));

      interface AmbientRig {
        mesh: THREE.Mesh;
        mat: THREE.MeshBasicMaterial;
        basePos: THREE.Vector3;
        baseRot: THREE.Euler;
        phase: number;
        amp: number;
        baseOpacity: number;
      }

      const ambientRigs: AmbientRig[] = [];
      const safeClearX = cardW * 0.72 + ambBaseW * 0.5;
      const safeClearY = cardH * 0.68 + ambBaseH * 0.5;

      for (let a = 0; a < sceneData.ambientCount; a += 1) {
        const frac = (a + 0.5) / sceneData.ambientCount;
        const z = lerp(baseZ * 0.35, corridorEndZ * 0.88, frac) + hashRange(-zStep * 0.22, zStep * 0.22, seed, 'az', a);

        // Place along outer cylindrical/rectangular shell (left, right, upper, lower bands)
        const band = a % 4;
        let x: number;
        let y: number;
        if (band === 0 || band === 1) {
          // Left / Right peripheral ocean walls
          const side = band === 0 ? -1 : 1;
          x = side * (railW * hashRange(0.76, 1.38, seed, 'ax', a));
          y = railH * hashRange(-0.92, 0.92, seed, 'ay', a);
        } else {
          // Upper / Lower ceiling & floor ocean bands
          const vSide = band === 2 ? 1 : -1;
          x = railW * hashRange(-1.12, 1.12, seed, 'ax2', a);
          y = vSide * (railH * hashRange(0.84, 1.28, seed, 'ay2', a));
        }

        // Enforce strict zero-occlusion against every hero card's viewing tunnel
        for (const hr of heroRigs) {
          const zMin = hr.pos.z - zStep * 0.22;
          const zMax = hr.dockCam.z + baseZ * 0.12;
          if (z >= zMin && z <= zMax) {
            const dx = x - hr.pos.x;
            const dy = y - hr.pos.y;
            if (Math.abs(dx) < safeClearX && Math.abs(dy) < safeClearY) {
              const pushSignX = dx === 0 ? (a % 2 === 0 ? 1 : -1) : Math.sign(dx);
              x = hr.pos.x + pushSignX * (safeClearX + hashRange(40, 140, seed, 'apush', a));
            }
          }
        }

        const scale = hashRange(0.72, 1.24, seed, 'asc', a);
        const yaw = -Math.sign(x || 1) * hashRange(18, 42, seed, 'ary', a) * DEG;
        const pitch = hashRange(-12, 12, seed, 'arx', a) * DEG;
        const roll = hashRange(-6, 6, seed, 'arz', a) * DEG;

        const baseOpacity = th.dark
          ? hashRange(0.28, 0.56, seed, 'aop', a)
          : hashRange(0.36, 0.62, seed, 'aop', a);

        const mat = regMat(
          new THREE.MeshBasicMaterial({
            map: ambientTexPool[a % ambientTexPool.length],
            transparent: true,
            opacity: baseOpacity,
            depthWrite: false,
          })
        );
        const mesh = new THREE.Mesh(ambGeo, mat);
        mesh.position.set(x, y, z);
        mesh.rotation.set(pitch, yaw, roll, 'YXZ');
        mesh.scale.set(scale, scale, 1);
        mesh.renderOrder = 1;
        scene.add(mesh);

        ambientRigs.push({
          mesh,
          mat,
          basePos: new THREE.Vector3(x, y, z),
          baseRot: new THREE.Euler(pitch, yaw, roll, 'YXZ'),
          phase: hashRange(0, Math.PI * 2, seed, 'aph', a),
          amp: hashRange(8, 22, seed, 'aamp', a),
          baseOpacity,
        });
      }

      // Subtle floating data-dust particles along corridor (hidden when gate === true)
      const particleCount = 90;
      const pPos = new Float32Array(particleCount * 3);
      for (let p = 0; p < particleCount; p += 1) {
        pPos[p * 3] = railW * hashRange(-1.45, 1.45, seed, 'px', p);
        pPos[p * 3 + 1] = railH * hashRange(-1.35, 1.35, seed, 'py', p);
        pPos[p * 3 + 2] = lerp(corridorStartZ * 0.7, corridorEndZ * 0.92, hash01(seed, 'pz', p));
      }
      const pGeo = regGeo(new THREE.BufferGeometry());
      pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
      const pTex = regTex(api.canvasTexture(drawParticleSpriteCanvas(th)));
      const pMat = regMat(
        new THREE.PointsMaterial({
          map: pTex,
          size: Math.max(10, Math.min(22, visW * 0.016)),
          transparent: true,
          opacity: th.dark ? 0.55 : 0.35,
          depthWrite: false,
          blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
        })
      );
      const particles = new THREE.Points(pGeo, pMat);
      particles.visible = !gate;
      particles.renderOrder = 0;
      scene.add(particles);

      // Pre-allocated vectors for zero-GC per-frame render
      const camPos = new THREE.Vector3();
      const lookPos = new THREE.Vector3();
      const cp1 = new THREE.Vector3();
      const cp2 = new THREE.Vector3();
      const introStartCam = new THREE.Vector3();
      const introCp1 = new THREE.Vector3();
      const introCp2 = new THREE.Vector3();
      const firstHero = heroRigs[0];

      introStartCam.set(
        firstHero.dockCam.x - firstHero.sideSign * cardW * 0.52,
        firstHero.dockCam.y + cardH * 0.24,
        firstHero.dockCam.z + zStep * 0.88
      );
      introCp1.set(
        lerp(introStartCam.x, firstHero.dockCam.x, 0.35),
        lerp(introStartCam.y, firstHero.dockCam.y, 0.25),
        lerp(introStartCam.z, firstHero.dockCam.z, 0.42)
      );
      introCp2.set(
        lerp(introStartCam.x, firstHero.dockCam.x, 0.82),
        lerp(introStartCam.y, firstHero.dockCam.y, 0.82),
        lerp(introStartCam.z, firstHero.dockCam.z, 0.86)
      );

      const render = (fr: number) => {
        const nCount = heroRigs.length;
        const drift = driftAt(fr, {
          seed,
          R: 1,
          start: sceneData.startF,
          fadeIn: 20,
          quiet: quietWindows,
          on: allowDrift,
        });

        let activeIndex = 0;
        let inShuttle = false;
        let shuttleU = 0;
        let shuttleFrom = 0;
        let shuttleTo = 0;
        let speedPunch = 0;
        let bankRoll = 0;

        const firstArrive = heroRigs[0].node.arriveF;
        const introFrames = Math.max(8, heroRigs[0].node.flyFrames);
        const introStartF = firstArrive - introFrames;

        if (fr < firstArrive) {
          // Intro dive into Node 0
          const u = clamp01((fr - introStartF) / Math.max(1, introFrames));
          const e = easeShuttle(u);
          evalCubicBezier(camPos, introStartCam, introCp1, introCp2, firstHero.dockCam, e);
          lookPos.set(
            lerp(firstHero.pos.x * 0.35, firstHero.pos.x, easeLook(u)),
            lerp(firstHero.pos.y * 0.35, firstHero.pos.y, easeLook(u)),
            firstHero.pos.z
          );
          activeIndex = 0;
          speedPunch = Math.sin(Math.PI * u) * 0.65;
          bankRoll = -firstHero.sideSign * Math.sin(Math.PI * u) * 2.2 * DEG;
        } else {
          // Locate current docked station or shuttle segment
          let resolved = false;
          for (let i = 0; i < nCount; i += 1) {
            const cur = heroRigs[i];
            const next = i < nCount - 1 ? heroRigs[i + 1] : null;
            if (!next || fr <= cur.node.departF) {
              // Docked reading phase at cur
              activeIndex = i;
              camPos.copy(cur.dockCam);
              lookPos.copy(cur.pos);
              resolved = true;
              break;
            }
            if (fr < next.node.arriveF) {
              // Fast shuttle from cur -> next
              inShuttle = true;
              shuttleFrom = i;
              shuttleTo = i + 1;
              shuttleU = clamp01((fr - cur.node.departF) / Math.max(1, next.node.arriveF - cur.node.departF));
              const e = easeShuttle(shuttleU);

              // Bypass around the open side & slightly above current card
              const bypassSign = cur.pos.x <= 0 ? 1 : -1;
              const clearX = cardW * (sceneData.curvedPath ? 0.88 : 0.66);
              const arcY = cardH * (sceneData.curvedPath ? 0.24 : 0.08);

              cp1.set(
                cur.pos.x + bypassSign * clearX,
                cur.pos.y + arcY,
                cur.pos.z - zStep * 0.14
              );
              cp2.set(
                lerp(cp1.x, next.dockCam.x, sceneData.curvedPath ? 0.58 : 0.78),
                lerp(cp1.y, next.dockCam.y, 0.55),
                next.dockCam.z + zStep * 0.42
              );

              evalCubicBezier(camPos, cur.dockCam, cp1, cp2, next.dockCam, e);

              const le = easeLook(shuttleU);
              lookPos.set(
                lerp(cur.pos.x, next.pos.x, le),
                lerp(cur.pos.y, next.pos.y, le),
                lerp(cur.pos.z, next.pos.z, le)
              );

              activeIndex = shuttleU < 0.48 ? i : i + 1;
              speedPunch = Math.sin(Math.PI * shuttleU);
              bankRoll = bypassSign * Math.sin(Math.PI * shuttleU) * (sceneData.curvedPath ? 3.4 : 1.4) * DEG;
              resolved = true;
              break;
            }
          }
          if (!resolved) {
            const last = heroRigs[nCount - 1];
            activeIndex = nCount - 1;
            camPos.copy(last.dockCam);
            lookPos.copy(last.pos);
          }
        }

        // Apply subtle 3D floating breath when docked (off when gate === true or near 9:16 zone)
        if (!gate && allowDrift) {
          const dockDamp = inShuttle ? 0.2 : 1.0;
          const slowPhase = (fr - sceneData.startF) * 0.032;
          const env = drift.env;
          const breathX = (drift.ry * dockDist * 0.042 + Math.sin(slowPhase) * cardW * 0.016 * env) * dockDamp;
          const breathY = (-drift.rx * dockDist * 0.042 + Math.cos(slowPhase * 0.85) * cardH * 0.014 * env) * dockDamp;
          const breathZ = ((drift.s - 1) * dockDist * 0.35 + Math.sin(slowPhase * 0.65) * dockDist * 0.012 * env) * dockDamp;
          camPos.x += breathX;
          camPos.y += breathY;
          camPos.z += breathZ;
        }

        // Dynamic FOV speed sensation during shuttle
        const targetFov = gate ? baseFov : baseFov + speedPunch * 4.2;
        if (Math.abs(camera.fov - targetFov) > 0.01) {
          camera.fov = targetFov;
          camera.updateProjectionMatrix();
        }

        camera.position.copy(camPos);
        camera.lookAt(lookPos);
        if (!gate && Math.abs(bankRoll) > 0.0001) {
          camera.rotateZ(bankRoll);
        }

        // Update each hero card: smooth orientation, glow, sheen & fly-past fade
        for (let i = 0; i < nCount; i += 1) {
          const hr = heroRigs[i];
          let focusW = 0;
          let passW = 0;

          if (i === 0 && fr < firstArrive) {
            const u = clamp01((fr - introStartF) / Math.max(1, introFrames));
            focusW = easeDock(smoothstep(0.32, 1.0, u));
          } else if (!inShuttle) {
            if (i === activeIndex) {
              focusW = 1;
            } else if (i < activeIndex) {
              passW = 1;
            }
          } else {
            if (i === shuttleFrom) {
              focusW = 1 - easeDock(smoothstep(0.0, 0.55, shuttleU));
              passW = easeDock(smoothstep(0.05, 0.85, shuttleU));
            } else if (i === shuttleTo) {
              focusW = easeDock(smoothstep(0.35, 1.0, shuttleU));
            } else if (i < shuttleFrom) {
              passW = 1;
            }
          }

          // Smoothly blend rotation between rest (16~31°), docked (4~7°), and fly-past
          const rx =
            passW > 0
              ? lerp(hr.dockRot.x, hr.passRot.x, passW)
              : lerp(hr.restRot.x, hr.dockRot.x, focusW);
          const ry =
            passW > 0
              ? lerp(hr.dockRot.y, hr.passRot.y, passW)
              : lerp(hr.restRot.y, hr.dockRot.y, focusW);
          const rz =
            passW > 0
              ? lerp(hr.dockRot.z, hr.passRot.z, passW)
              : lerp(hr.restRot.z, hr.dockRot.z, focusW);

          hr.group.rotation.set(rx, ry, rz, 'YXZ');

          // Subtle hover lift on docked card
          const hoverY = !gate ? Math.sin((fr - sceneData.startF) * 0.045 + i * 1.4) * cardH * 0.008 * focusW : 0;
          hr.group.position.set(hr.pos.x, hr.pos.y + hoverY, hr.pos.z);

          // Depth visibility & graceful fade when already behind camera
          const relZ = hr.pos.z - camPos.z;
          const behindFade = smoothstep(80, -cardW * 0.25, relZ);
          const farFade = smoothstep(-zStep * 4.4, -zStep * 1.4, relZ);
          const cardAlpha = clamp01(behindFade * (0.28 + 0.72 * farFade));
          hr.group.visible = cardAlpha > 0.02;

          hr.mainMat.opacity = cardAlpha;
          hr.backMat.opacity = cardAlpha * (th.dark ? 0.42 : 0.55);
          if (hr.imgMat) {
            hr.imgMat.opacity = cardAlpha;
          }

          // Docked border glow
          if (!gate && sceneData.accentGlow) {
            const pulse = 0.86 + 0.14 * Math.sin((fr - sceneData.startF) * 0.09 + i);
            hr.glowMat.opacity = focusW * cardAlpha * (th.dark ? 0.92 : 0.72) * pulse;
          } else {
            hr.glowMat.opacity = 0;
          }

          // Subtle drop shadow in light worlds
          if (!gate && !th.dark) {
            hr.shadowMat.opacity = cardAlpha * (0.35 + 0.32 * focusW);
          }

          // Specular sheen response driven by drift.sheen
          if (!gate) {
            hr.sheenMat.opacity = focusW * cardAlpha * clamp01(Math.abs(drift.sheen) * 0.45 + 0.06);
          } else {
            hr.sheenMat.opacity = 0;
          }
        }

        // Update Ambient Ocean Cards: gentle float + distance fog attenuation
        for (let a = 0; a < ambientRigs.length; a += 1) {
          const ar = ambientRigs[a];
          const relZ = ar.basePos.z - camPos.z;
          const nearFade = smoothstep(-40, -baseZ * 0.42, relZ);
          const farFade = smoothstep(-zStep * 3.8, -zStep * 0.85, relZ);
          const alpha = ar.baseOpacity * nearFade * farFade;

          ar.mesh.visible = alpha > 0.015;
          if (!ar.mesh.visible) continue;

          ar.mat.opacity = alpha;
          if (!gate) {
            const t = (fr - sceneData.startF) * 0.024 + ar.phase;
            ar.mesh.position.set(
              ar.basePos.x + Math.cos(t * 0.7) * ar.amp * 0.45,
              ar.basePos.y + Math.sin(t) * ar.amp,
              ar.basePos.z
            );
          } else {
            ar.mesh.position.copy(ar.basePos);
          }
        }

        renderer.render(scene, camera);
      };

      const dispose = () => {
        scene.clear();
        for (const g of geometries) g.dispose();
        for (const m of materials) m.dispose();
        for (const t of textures) t.dispose();
      };

      return { render, dispose };
    },
    [W, H, aspect, gate, seed, sceneData, th, quietWindows, allowDrift, headerReserve]
  );

  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <div
        style={{
          position: 'absolute',
          left: 0,
          top,
          width: W,
          height: H,
          overflow: 'hidden',
          pointerEvents: 'none',
        }}
      >
        <GLStage
          id={seed}
          f={f}
          w={W}
          h={H}
          three
          fonts={[`900 56px ${th.sans}`, `600 32px ${th.sans}`, `700 28px ${th.mono}`]}
          setup={setup}
        />
      </div>
    </>
  );
};

export default definePlugin<InfoOceanCorridorData>({
  id: 'info_ocean_corridor',
  View,
});