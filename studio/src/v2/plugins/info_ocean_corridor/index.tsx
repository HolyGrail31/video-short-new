import React from 'react';
import type * as THREE from 'three';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { driftAt, driftAllowed, driftQuiet } from '../_core/drift';
import { hash01, hashRange, hashSigned } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, containIn, headH } from '../../Prims';
import SPEC from '../../v2_spec.json';
import { clamp01, lerp } from '../../world';
import type { World } from '../../theme';

export interface CorridorNodeBadge {
  src: string;
  w?: number;
  h?: number;
  size?: [number, number];
}

export interface CorridorNodeImg {
  src: string;
  w?: number;
  h?: number;
  size?: [number, number];
  dark?: boolean;
  badge?: CorridorNodeBadge | null;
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
  img: {
    src: string;
    w: number;
    h: number;
    dark: boolean;
    badge: { src: string; w: number; h: number } | null;
  } | null;
}

interface NormalizedSceneData {
  mode: 'flow' | 'chapter';
  startF: number;
  endF: number;
  nodes: NormalizedNode[];
  ambientTexts: CorridorAmbientItem[];
  wallCount: number;
  curvedPath: boolean;
  accentGlow: boolean;
}

interface CardDrawResult {
  canvas: HTMLCanvasElement;
  imgSlot: { x: number; y: number; w: number; h: number } | null;
}

const DEG = Math.PI / 180;
const easeShuttle = Easing.bezier(0.36, 0.01, 0.1, 1.0);
const easeLook = Easing.bezier(0.28, 0.0, 0.14, 1.0);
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

function mixCss(colA: string, colB: string, t: number, alpha = 1): string {
  const a = parseCssColor(colA);
  const b = parseCssColor(colB);
  const u = clamp01(t);
  const r = Math.round(lerp(a.r, b.r, u));
  const g = Math.round(lerp(a.g, b.g, u));
  const bl = Math.round(lerp(a.b, b.b, u));
  return `rgba(${r}, ${g}, ${bl}, ${clamp01(alpha).toFixed(4)})`;
}

function threeColor(T: typeof THREE, cssColor: string): THREE.Color {
  const { r, g, b } = parseCssColor(cssColor);
  return new T.Color().setRGB(r / 255, g / 255, b / 255);
}

function threeMixColor(T: typeof THREE, colA: string, colB: string, t: number): THREE.Color {
  const a = parseCssColor(colA);
  const b = parseCssColor(colB);
  const u = clamp01(t);
  return new T.Color().setRGB(
    lerp(a.r, b.r, u) / 255,
    lerp(a.g, b.g, u) / 255,
    lerp(a.b, b.b, u) / 255
  );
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
      ch === '/' ||
      ch === '+';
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

function normalizeImg(
  raw?: CorridorNodeImg | null
): {
  src: string;
  w: number;
  h: number;
  dark: boolean;
  badge: { src: string; w: number; h: number } | null;
} | null {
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
  let badge: { src: string; w: number; h: number } | null = null;
  if (raw.badge && raw.badge.src) {
    const bw =
      typeof raw.badge.w === 'number' && raw.badge.w > 0
        ? raw.badge.w
        : Array.isArray(raw.badge.size) && raw.badge.size[0] > 0
        ? raw.badge.size[0]
        : 16;
    const bh =
      typeof raw.badge.h === 'number' && raw.badge.h > 0
        ? raw.badge.h
        : Array.isArray(raw.badge.size) && raw.badge.size[1] > 0
        ? raw.badge.size[1]
        : 9;
    badge = { src: raw.badge.src, w: bw, h: bh };
  }
  return { src: raw.src, w, h, dark: Boolean(raw.dark), badge };
}

function normalizeData(
  d: InfoOceanCorridorData | undefined,
  s: { f0: number; f1: number; t1: number; title?: string; kicker?: string; sub?: string },
  pluginOpts?: Record<string, any>
): NormalizedSceneData {
  const raw = d ?? {};
  const startF = Number.isFinite(raw.startF)
    ? Math.round(raw.startF as number)
    : Math.max(s.f0, s.t1);
  const endF = Math.max(
    startF + 40,
    Number.isFinite(raw.endF) ? Math.round(raw.endF as number) : s.f1
  );
  const totalF = Math.max(40, endF - startF);

  const fallbackImgs = Array.isArray(raw.imgs)
    ? raw.imgs.map(normalizeImg).filter((item): item is NonNullable<typeof item> => Boolean(item))
    : [];
  let rawNodes = Array.isArray(raw.nodes) && raw.nodes.length > 0 ? raw.nodes : [];

  if (rawNodes.length === 0) {
    const mid = startF + Math.round(totalF * 0.5);
    rawNodes = [
      {
        index: 0,
        code: '01',
        tag: s.kicker || 'CHAPTER',
        title: s.title || '信息海洋节点',
        body: s.sub || '',
        meta: 'NODE 01 // CORRIDOR',
        arriveF: startF + 10,
        departF: Math.max(startF + 32, mid - 14),
        flyFrames: 12,
        img: fallbackImgs[0] ?? null,
      },
      {
        index: 1,
        code: '02',
        tag: 'DETAIL',
        title: s.sub || '核心要点展开',
        body: s.title || '',
        meta: 'NODE 02 // CORRIDOR',
        arriveF: Math.max(startF + 46, mid),
        departF: endF,
        flyFrames: 14,
        img: fallbackImgs[1] ?? null,
      },
    ];
  }

  const nodes: NormalizedNode[] = rawNodes.slice(0, 12).map((n, idx) => {
    const explicitImg = normalizeImg(n.img);
    const assignedImg = explicitImg ?? fallbackImgs[idx] ?? null;
    const arriveF = Number.isFinite(n.arriveF)
      ? Math.round(n.arriveF)
      : startF + idx * Math.round(totalF / rawNodes.length);
    const departF = Number.isFinite(n.departF)
      ? Math.round(n.departF)
      : idx === rawNodes.length - 1
      ? endF
      : arriveF + Math.max(24, Math.round(totalF / rawNodes.length) - 14);
    const flyFrames = Number.isFinite(n.flyFrames)
      ? Math.max(6, Math.min(24, Math.round(n.flyFrames)))
      : idx === 0
      ? 14
      : 16;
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
  const scaledCount = Number.isFinite(rawAmbientCount)
    ? rawAmbientCount >= 60
      ? Math.round(rawAmbientCount)
      : Math.round(rawAmbientCount * 2.8)
    : 76;
  const wallCount = Math.max(68, Math.min(96, scaledCount));
  const curvedPath = mergedOpts.curvedPath !== false;
  const accentGlow = mergedOpts.accentGlow !== false;

  return {
    mode: raw.mode === 'chapter' ? 'chapter' : 'flow',
    startF,
    endF,
    nodes,
    ambientTexts,
    wallCount,
    curvedPath,
    accentGlow,
  };
}

function isShortPosterNode(node: NormalizedNode, hasImg: boolean): boolean {
  if (hasImg) return false;
  const bodyLen = node.body.trim().length;
  const titleLen = node.title.trim().length;
  return bodyLen === 0 || (bodyLen <= 16 && titleLen <= 22);
}

function drawPosterHeroCardCanvas(
  node: NormalizedNode,
  th: World,
  canvasW: number,
  canvasH: number,
  isPortrait: boolean
): CardDrawResult {
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, canvasW, canvasH);

  const pad = Math.round(canvasW * 0.062);
  const radius = Math.round(canvasW * 0.036);
  const useVividFill = node.index % 2 === 0;

  // High-impact contrast palette: zero blank white paper
  const darkAnchor = th.dark ? th.bg0 : th.paperInk;
  const lightInk = th.dark ? th.ink : th.paper;

  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  const bgGrad = c.createLinearGradient(0, 0, canvasW, canvasH);
  if (useVividFill) {
    if (th.dark) {
      bgGrad.addColorStop(0, mixCss(th.accent, darkAnchor, 0.22, 0.96));
      bgGrad.addColorStop(0.58, mixCss(th.accent, th.accent2, 0.36, 0.96));
      bgGrad.addColorStop(1, mixCss(th.accent2, darkAnchor, 0.38, 0.96));
    } else {
      bgGrad.addColorStop(0, th.accent);
      bgGrad.addColorStop(0.62, mixCss(th.accent, th.accent2, 0.28, 0.99));
      bgGrad.addColorStop(1, mixCss(th.accent, darkAnchor, 0.22, 0.99));
    }
  } else {
    if (th.dark) {
      bgGrad.addColorStop(0, mixCss(th.card, darkAnchor, 0.28, 0.96));
      bgGrad.addColorStop(1, mixCss(th.bg0, th.accent, 0.14, 0.96));
    } else {
      bgGrad.addColorStop(0, mixCss(darkAnchor, th.bg1, 0.06, 0.98));
      bgGrad.addColorStop(1, mixCss(darkAnchor, th.accent, 0.16, 0.98));
    }
  }
  c.fillStyle = bgGrad;
  c.fill();

  c.save();
  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  c.clip();

  // Dynamic diagonal editorial graphic bands
  c.fillStyle = useVividFill ? rgba(th.onAccent, 0.09) : rgba(th.accent, th.dark ? 0.14 : 0.12);
  c.beginPath();
  c.moveTo(canvasW * 0.62, 0);
  c.lineTo(canvasW, 0);
  c.lineTo(canvasW, canvasH * 0.56);
  c.lineTo(canvasW * 0.42, canvasH * 0.28);
  c.closePath();
  c.fill();

  // Subtle precision dot grid across poster
  const gridStep = Math.round(canvasW * 0.044);
  c.fillStyle = useVividFill ? rgba(th.onAccent, 0.15) : rgba(lightInk, 0.1);
  for (let gx = pad; gx < canvasW - pad; gx += gridStep) {
    for (let gy = pad; gy < canvasH - pad; gy += gridStep) {
      c.fillRect(gx, gy, 2.5, 2.5);
    }
  }

  // Oversized background watermark index number
  const wmSize = Math.round(canvasH * 0.68);
  c.font = `900 ${wmSize}px ${th.mono}`;
  c.textAlign = 'right';
  c.textBaseline = 'middle';
  c.fillStyle = useVividFill
    ? rgba(th.onAccent, 0.16)
    : rgba(th.accent, th.dark ? 0.19 : 0.2);
  c.fillText(node.code, canvasW - Math.round(pad * 0.45), canvasH * 0.48);

  // Inner architectural poster frame
  const inset = Math.round(canvasW * 0.024);
  roundedRectPath(c, inset, inset, canvasW - inset * 2, canvasH - inset * 2, Math.round(radius * 0.72));
  c.strokeStyle = useVividFill ? rgba(th.onAccent, 0.35) : rgba(th.accent, 0.52);
  c.lineWidth = 2.5;
  c.stroke();

  // Header row: punchy inverted tag pill + status code
  const topY = pad;
  const pillH = Math.round(canvasW * (isPortrait ? 0.062 : 0.052));
  const tagFontSize = Math.round(canvasW * (isPortrait ? 0.032 : 0.026));
  c.font = `700 ${tagFontSize}px ${th.mono}`;
  const tagText = node.tag.toUpperCase().slice(0, 18);
  const tagW = Math.min(
    canvasW * 0.62,
    Math.ceil(c.measureText(tagText).width) + Math.round(canvasW * 0.058)
  );

  roundedRectPath(c, pad, topY, tagW, pillH, pillH * 0.24);
  c.fillStyle = useVividFill ? th.onAccent : th.accent;
  c.fill();

  c.fillStyle = useVividFill ? th.accent : th.onAccent;
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(tagText, pad + Math.round(canvasW * 0.028), topY + pillH * 0.52);

  // Top-right corner telemetry stamp
  const codeBadgeSize = Math.round(canvasW * (isPortrait ? 0.036 : 0.03));
  c.font = `700 ${codeBadgeSize}px ${th.mono}`;
  c.textAlign = 'right';
  c.fillStyle = useVividFill ? rgba(th.onAccent, 0.92) : rgba(th.accent2, 0.95);
  c.fillText(`// ${node.code}`, canvasW - pad, topY + pillH * 0.52);

  // Giant centered headline filling the visual core
  const innerW = canvasW - pad * 2;
  const footerH = Math.round(canvasH * 0.16);
  const bodyBlockH = node.body ? Math.round(canvasH * 0.14) : 0;
  const centerTop = topY + pillH + Math.round(canvasH * 0.04);
  const centerBottom = canvasH - footerH - bodyBlockH - Math.round(canvasH * 0.03);
  const availH = Math.max(80, centerBottom - centerTop);

  const rawTitle = node.title.trim();
  const charCount = rawTitle.replace(/\s+/g, '').length;
  const giantBase =
    charCount <= 5
      ? canvasW * (isPortrait ? 0.165 : 0.148)
      : charCount <= 8
      ? canvasW * (isPortrait ? 0.148 : 0.134)
      : canvasW * (isPortrait ? 0.114 : 0.1);
  const giantMin = canvasW * 0.064;
  // 8 字以内强制单行大字，彻底杜绝单字落第二行
  const maxLines = charCount <= 8 ? 1 : charCount <= 16 ? 2 : 3;

  let titleFit = fitTextBlock(
    c,
    rawTitle,
    innerW,
    maxLines,
    giantBase,
    giantMin,
    '900',
    th.sans
  );

  // 9~16 字两行排布时若末行只剩 1~2 个孤字，改为均分两行并自适应字号
  if (
    maxLines === 2 &&
    titleFit.lines.length === 2 &&
    titleFit.lines[1].replace(/\s+/g, '').length <= 2
  ) {
    const mid = Math.ceil(rawTitle.length / 2);
    const l1 = rawTitle.slice(0, mid).trim();
    const l2 = rawTitle.slice(mid).trim();
    if (l1 && l2) {
      let sz = Math.round(giantBase);
      while (sz > Math.round(giantMin)) {
        c.font = `900 ${sz}px ${th.sans}`;
        if (Math.max(c.measureText(l1).width, c.measureText(l2).width) <= innerW) break;
        sz -= 2;
      }
      titleFit = { fontSize: sz, lines: [l1, l2] };
    }
  }

  // 防纵向越界：确保总行高不超过海报中心可用高度
  while (titleFit.lines.length * titleFit.fontSize * 1.16 > availH && titleFit.fontSize > Math.round(giantMin)) {
    titleFit = { fontSize: titleFit.fontSize - 2, lines: titleFit.lines };
  }

  const titleLH = Math.round(titleFit.fontSize * 1.16);
  const totalTitleH = titleFit.lines.length * titleLH;
  const titleStartY = centerTop + Math.max(0, (availH - totalTitleH) * 0.5);

  c.font = `900 ${titleFit.fontSize}px ${th.sans}`;
  c.textAlign = 'center';
  c.textBaseline = 'top';

  // Crisp subtle drop shadow behind giant headline for depth
  c.fillStyle = rgba(darkAnchor, useVividFill ? 0.28 : 0.45);
  for (let i = 0; i < titleFit.lines.length; i += 1) {
    c.fillText(titleFit.lines[i], canvasW * 0.5 + 4, titleStartY + i * titleLH + 5);
  }

  c.fillStyle = useVividFill ? th.onAccent : lightInk;
  for (let i = 0; i < titleFit.lines.length; i += 1) {
    c.fillText(titleFit.lines[i], canvasW * 0.5, titleStartY + i * titleLH);
  }

  // Optional compact short sub-phrase pill if body has 1~16 chars
  if (node.body) {
    const subY = canvasH - footerH - bodyBlockH + Math.round(bodyBlockH * 0.14);
    const subH = Math.round(bodyBlockH * 0.72);
    const subFont = Math.round(canvasW * (isPortrait ? 0.04 : 0.033));
    c.font = `700 ${subFont}px ${th.sans}`;
    const subText = wrapMixedLines(c, node.body, innerW - 36, 1)[0] || node.body;
    const subW = Math.min(innerW, Math.ceil(c.measureText(subText).width) + 56);
    roundedRectPath(c, (canvasW - subW) * 0.5, subY, subW, subH, subH * 0.25);
    c.fillStyle = useVividFill ? rgba(darkAnchor, 0.24) : rgba(th.accent, 0.2);
    c.fill();
    c.strokeStyle = useVividFill ? rgba(th.onAccent, 0.45) : rgba(th.accent, 0.7);
    c.lineWidth = 2;
    c.stroke();

    c.fillStyle = useVividFill ? th.onAccent : lightInk;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(subText, canvasW * 0.5, subY + subH * 0.52);
  }

  // Bottom rhythm bar + telemetry meta
  const footY = canvasH - footerH;
  const barY = footY + Math.round(footerH * 0.24);
  const segCount = 16;
  const segGap = Math.max(5, Math.round(canvasW * 0.008));
  const segW = (innerW - segGap * (segCount - 1)) / segCount;
  const segH = Math.max(9, Math.round(canvasH * 0.016));
  const activeCount = Math.min(segCount, Math.max(5, Math.round(segCount * (0.45 + ((node.index * 19) % 45) / 100))));

  for (let b = 0; b < segCount; b += 1) {
    const sx = pad + b * (segW + segGap);
    const isLit = b < activeCount;
    roundedRectPath(c, sx, barY, segW, segH, 3);
    if (useVividFill) {
      c.fillStyle = isLit ? rgba(th.onAccent, 0.92) : rgba(th.onAccent, 0.22);
    } else {
      c.fillStyle = isLit
        ? b >= activeCount - 3
          ? th.accent2
          : th.accent
        : rgba(lightInk, 0.18);
    }
    c.fill();
  }

  const metaFont = Math.round(canvasW * (isPortrait ? 0.025 : 0.021));
  c.font = `700 ${metaFont}px ${th.mono}`;
  c.fillStyle = useVividFill ? rgba(th.onAccent, 0.85) : rgba(lightInk, 0.72);
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(node.meta.toUpperCase(), pad, footY + footerH * 0.74);

  c.textAlign = 'right';
  c.fillStyle = useVividFill ? rgba(th.onAccent, 0.95) : th.accent2;
  c.fillText(`LOCKED // ${String(node.index + 1).padStart(2, '0')}`, canvasW - pad, footY + footerH * 0.74);

  c.restore();

  // Heavy high-contrast outer border
  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  c.strokeStyle = useVividFill
    ? th.dark
      ? rgba(th.onAccent, 0.72)
      : rgba(darkAnchor, 0.92)
    : th.accent;
  c.lineWidth = useVividFill ? 6 : 9;
  c.stroke();

  return { canvas, imgSlot: null };
}

function drawEditorialHeroCardCanvas(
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

  const pad = Math.round(canvasW * 0.054);
  const radius = Math.round(canvasW * 0.034);
  const surfaceBg = th.dark ? th.card : th.paper;
  const surfaceBg2 = th.dark ? th.bg1 : mixCss(th.paper, th.bg1, 0.45, 1);
  const borderCol = th.dark ? th.accent : th.paperInk;
  const subtleLine = th.dark ? th.cardLine : th.paperLine;
  const titleCol = th.dark ? th.ink : th.paperInk;
  const bodyCol = th.dark ? th.inkDim : th.paperDim;

  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  const bgGrad = c.createLinearGradient(0, 0, canvasW, canvasH);
  bgGrad.addColorStop(0, rgba(surfaceBg, th.dark ? 0.95 : 0.99));
  bgGrad.addColorStop(1, rgba(surfaceBg2, th.dark ? 0.94 : 0.97));
  c.fillStyle = bgGrad;
  c.fill();

  c.save();
  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  c.clip();

  if (hasImg) {
    // Image-first layout: photo fills ~76%–84% of card, caption condensed into crisp bottom strip
    const padI = Math.round(canvasW * 0.026);
    const topBarH = Math.max(8, Math.round(canvasW * 0.008));
    const barGradI = c.createLinearGradient(0, 0, canvasW, 0);
    barGradI.addColorStop(0, th.accent);
    barGradI.addColorStop(0.65, th.accent2);
    barGradI.addColorStop(1, rgba(th.accent2, 0.35));
    c.fillStyle = barGradI;
    c.fillRect(5, 5, canvasW - 10, topBarH);

    const hasBodyI = node.body.trim().length > 0;
    const captionH = hasBodyI
      ? Math.max(118, Math.round(canvasH * 0.21))
      : Math.max(80, Math.round(canvasH * 0.145));
    const slotY = padI + topBarH + 4;
    const slotH = Math.max(160, canvasH - slotY - captionH - padI);
    const slotRect = {
      x: padI,
      y: slotY,
      w: canvasW - padI * 2,
      h: slotH,
    };

    roundedRectPath(c, slotRect.x, slotRect.y, slotRect.w, slotRect.h, Math.round(radius * 0.42));
    c.fillStyle = th.dark ? rgba(th.bg0, 0.58) : mixCss(th.paper, th.bg1, 0.32, 0.55);
    c.fill();
    c.strokeStyle = rgba(subtleLine, th.dark ? 0.52 : 0.65);
    c.lineWidth = 2;
    c.stroke();

    if (imgDims && imgDims[0] > 0 && imgDims[1] > 0) {
      const insetI = 6;
      const fit = containIn(
        {
          x: slotRect.x + insetI,
          y: slotRect.y + insetI,
          w: Math.max(20, slotRect.w - insetI * 2),
          h: Math.max(20, slotRect.h - insetI * 2),
        },
        imgDims
      );
      const tick = 14;
      c.strokeStyle = th.accent;
      c.lineWidth = 3;
      c.beginPath();
      c.moveTo(fit.x - 3, fit.y + tick);
      c.lineTo(fit.x - 3, fit.y - 3);
      c.lineTo(fit.x + tick, fit.y - 3);
      c.moveTo(fit.x + fit.w - tick, fit.y - 3);
      c.lineTo(fit.x + fit.w + 3, fit.y - 3);
      c.lineTo(fit.x + fit.w + 3, fit.y + tick);
      c.moveTo(fit.x - 3, fit.y + fit.h - tick);
      c.lineTo(fit.x - 3, fit.y + fit.h + 3);
      c.lineTo(fit.x + tick, fit.y + fit.h + 3);
      c.moveTo(fit.x + fit.w - tick, fit.y + fit.h + 3);
      c.lineTo(fit.x + fit.w + 3, fit.y + fit.h + 3);
      c.lineTo(fit.x + fit.w + 3, fit.y + fit.h - tick);
      c.stroke();
    }

    const capTop = slotRect.y + slotRect.h + Math.round(padI * 0.35);
    const capH = Math.max(60, canvasH - capTop - Math.round(padI * 0.45));
    const capMidY = capTop + capH * 0.5;

    c.strokeStyle = rgba(subtleLine, th.dark ? 0.5 : 0.72);
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(padI, capTop);
    c.lineTo(canvasW - padI, capTop);
    c.stroke();

    // Compact left STEP pill
    const pillH = Math.max(30, Math.min(46, Math.round(capH * (hasBodyI ? 0.34 : 0.48))));
    const tagFs = Math.max(17, Math.round(pillH * 0.52));
    c.font = `700 ${tagFs}px ${th.mono}`;
    const tagTxt = node.tag.toUpperCase().slice(0, 12);
    const tagW = Math.ceil(c.measureText(tagTxt).width) + Math.round(pillH * 0.75);
    const pillY = hasBodyI ? capTop + Math.round(capH * 0.14) : Math.round(capMidY - pillH * 0.5);
    roundedRectPath(c, padI, pillY, tagW, pillH, pillH * 0.24);
    c.fillStyle = th.accent;
    c.fill();
    c.fillStyle = th.onAccent;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(tagTxt, padI + tagW * 0.5, pillY + pillH * 0.52);

    // Compact right index stamp
    const codeFs = Math.max(22, Math.min(38, Math.round(capH * (hasBodyI ? 0.28 : 0.42))));
    c.font = `900 ${codeFs}px ${th.mono}`;
    const codeStr = `${node.code}`;
    const codeW = Math.ceil(c.measureText(codeStr).width) + 12;
    c.fillStyle = th.dark ? th.accent2 : th.accent;
    c.textAlign = 'right';
    c.textBaseline = 'middle';
    c.fillText(codeStr, canvasW - padI, hasBodyI ? pillY + pillH * 0.52 : capMidY);

    // Compact headline (+ optional 1-line sub-body)
    const txtX = padI + tagW + Math.round(canvasW * 0.018);
    const txtMaxW = Math.max(160, canvasW - padI - codeW - 14 - txtX);
    if (!hasBodyI) {
      const tBase = Math.min(capH * 0.5, canvasW * 0.044);
      const tFit = fitTextBlock(c, node.title, txtMaxW, 1, tBase, 24, '900', th.sans);
      c.font = `900 ${tFit.fontSize}px ${th.sans}`;
      c.fillStyle = titleCol;
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(tFit.lines[0] || node.title, txtX, capMidY);
    } else {
      const tBase = Math.min(capH * 0.34, canvasW * 0.038);
      const tFit = fitTextBlock(c, node.title, txtMaxW, 1, tBase, 22, '900', th.sans);
      c.font = `900 ${tFit.fontSize}px ${th.sans}`;
      c.fillStyle = titleCol;
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(tFit.lines[0] || node.title, txtX, pillY + pillH * 0.52);

      const bBase = Math.min(capH * 0.26, canvasW * 0.028);
      const bFit = fitTextBlock(c, node.body, canvasW - padI * 2, 1, bBase, 19, '600', th.sans);
      c.font = `600 ${bFit.fontSize}px ${th.sans}`;
      c.fillStyle = bodyCol;
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(bFit.lines[0] || node.body, padI, capTop + capH * 0.78);
    }

    c.restore();
    roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
    c.strokeStyle = rgba(borderCol, th.dark ? 0.78 : 0.92);
    c.lineWidth = th.dark ? 4 : 5;
    c.stroke();
    return { canvas, imgSlot: slotRect };
  }

  // Accent corner wash
  const washGrad = c.createLinearGradient(0, 0, canvasW * 0.8, canvasH * 0.45);
  washGrad.addColorStop(0, rgba(th.accent, th.dark ? 0.18 : 0.11));
  washGrad.addColorStop(0.55, rgba(th.accent2, th.dark ? 0.07 : 0.04));
  washGrad.addColorStop(1, rgba(surfaceBg, 0));
  c.fillStyle = washGrad;
  c.fillRect(0, 0, canvasW, canvasH);

  // Large subtle watermark number on right
  const wmSize = Math.round(canvasH * 0.34);
  c.font = `900 ${wmSize}px ${th.mono}`;
  c.textAlign = 'right';
  c.textBaseline = 'top';
  c.fillStyle = rgba(th.accent, th.dark ? 0.1 : 0.08);
  c.fillText(node.code, canvasW - Math.round(pad * 0.5), Math.round(pad * 0.25));

  // Bold top accent strip
  const barGrad = c.createLinearGradient(0, 0, canvasW, 0);
  barGrad.addColorStop(0, th.accent);
  barGrad.addColorStop(0.65, th.accent2);
  barGrad.addColorStop(1, rgba(th.accent2, 0.35));
  c.fillStyle = barGrad;
  c.fillRect(5, 5, canvasW - 10, Math.max(10, Math.round(canvasW * 0.013)));

  // Header row: pill tag + index code
  const topY = pad + Math.round(canvasW * 0.014);
  const pillH = Math.round(canvasW * (isPortrait ? 0.058 : 0.048));
  const tagFontSize = Math.round(canvasW * (isPortrait ? 0.031 : 0.025));
  c.font = `700 ${tagFontSize}px ${th.mono}`;
  const tagText = node.tag.toUpperCase().slice(0, 18);
  const tagW = Math.min(
    canvasW * 0.62,
    Math.ceil(c.measureText(tagText).width) + Math.round(canvasW * 0.054)
  );

  roundedRectPath(c, pad, topY, tagW, pillH, pillH * 0.28);
  c.fillStyle = th.accent;
  c.fill();

  c.fillStyle = th.onAccent;
  c.textBaseline = 'middle';
  c.textAlign = 'left';
  c.fillText(tagText, pad + Math.round(canvasW * 0.027), topY + pillH * 0.52);

  const codeFontSize = Math.round(canvasW * (isPortrait ? 0.05 : 0.044));
  c.font = `900 ${codeFontSize}px ${th.mono}`;
  c.fillStyle = th.dark ? th.accent2 : th.accent;
  c.textAlign = 'right';
  c.fillText(node.code, canvasW - pad, topY + pillH * 0.52);

  const innerW = canvasW - pad * 2;
  let cursorY = topY + pillH + Math.round(canvasH * 0.036);
  const footerH = Math.round(canvasH * 0.095);
  const contentBottom = canvasH - footerH - Math.round(pad * 0.45);

  let imgSlot: { x: number; y: number; w: number; h: number } | null = null;

  if (hasImg) {
    const imgRatio = isPortrait ? 0.47 : 0.52;
    const rawImgH = Math.round((contentBottom - cursorY) * imgRatio);
    const slotRect = {
      x: pad,
      y: cursorY,
      w: innerW,
      h: Math.max(120, rawImgH),
    };
    imgSlot = slotRect;

    roundedRectPath(c, slotRect.x, slotRect.y, slotRect.w, slotRect.h, Math.round(radius * 0.52));
    c.fillStyle = th.dark ? rgba(th.bg0, 0.72) : mixCss(th.paperInk, th.bg1, 0.14, 0.14);
    c.fill();
    c.strokeStyle = rgba(subtleLine, th.dark ? 0.65 : 0.78);
    c.lineWidth = 2.5;
    c.stroke();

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
      const tick = 16;
      c.strokeStyle = th.accent;
      c.lineWidth = 3;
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

    cursorY = slotRect.y + slotRect.h + Math.round(canvasH * 0.034);
  }

  // Title block
  const titleBase = canvasW * (hasImg ? (isPortrait ? 0.064 : 0.054) : isPortrait ? 0.084 : 0.072);
  const titleMin = canvasW * 0.044;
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
  const titleLH = Math.round(titleFit.fontSize * 1.22);
  for (let i = 0; i < titleFit.lines.length; i += 1) {
    c.fillText(titleFit.lines[i], pad, cursorY + i * titleLH);
  }
  cursorY += titleFit.lines.length * titleLH + Math.round(canvasH * (hasImg ? 0.022 : 0.032));

  // Divider + Body block
  if (node.body) {
    c.fillStyle = th.accent;
    roundedRectPath(c, pad, cursorY, Math.round(canvasW * 0.14), 6, 3);
    c.fill();
    c.fillStyle = rgba(subtleLine, 0.6);
    c.fillRect(pad + Math.round(canvasW * 0.16), cursorY + 2, innerW - Math.round(canvasW * 0.16), 2);
    cursorY += Math.round(canvasH * 0.032);

    const remainingH = Math.max(40, contentBottom - cursorY);
    const bodyBase = canvasW * (hasImg ? (isPortrait ? 0.044 : 0.037) : isPortrait ? 0.052 : 0.044);
    const bodyMin = canvasW * 0.032;
    const estLH = bodyBase * 1.36;
    const maxBodyLines = Math.max(2, Math.min(hasImg ? 3 : 5, Math.floor(remainingH / estLH)));
    const bodyFit = fitTextBlock(
      c,
      node.body,
      innerW,
      maxBodyLines,
      bodyBase,
      bodyMin,
      '600',
      th.sans
    );

    c.font = `600 ${bodyFit.fontSize}px ${th.sans}`;
    c.fillStyle = bodyCol;
    const bodyLH = Math.round(bodyFit.fontSize * 1.36);
    for (let i = 0; i < bodyFit.lines.length; i += 1) {
      if (cursorY + i * bodyLH + bodyFit.fontSize > contentBottom + 8) break;
      c.fillText(bodyFit.lines[i], pad, cursorY + i * bodyLH);
    }
  }

  // Footer telemetry strip
  const footY = canvasH - footerH;
  c.strokeStyle = rgba(subtleLine, th.dark ? 0.5 : 0.72);
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(pad, footY);
  c.lineTo(canvasW - pad, footY);
  c.stroke();

  const metaFont = Math.round(canvasW * (isPortrait ? 0.026 : 0.022));
  c.font = `700 ${metaFont}px ${th.mono}`;
  c.fillStyle = rgba(bodyCol, 0.88);
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(node.meta.toUpperCase(), pad, footY + footerH * 0.52);

  const barCount = 6;
  const barW = Math.max(6, Math.round(canvasW * 0.01));
  const barGap = Math.max(4, Math.round(canvasW * 0.007));
  const totalBarsW = barCount * barW + (barCount - 1) * barGap;
  const barBaseX = canvasW - pad - totalBarsW;
  const barBaseY = footY + footerH * 0.68;
  for (let b = 0; b < barCount; b += 1) {
    const bh = Math.round((0.35 + ((b + node.index) % 4) * 0.2) * footerH * 0.38);
    c.fillStyle = b >= 4 ? th.accent : rgba(th.accent2, 0.75);
    c.fillRect(barBaseX + b * (barW + barGap), barBaseY - bh, barW, bh);
  }

  c.restore();

  // Crisp bold outer border
  roundedRectPath(c, 5, 5, canvasW - 10, canvasH - 10, radius);
  c.strokeStyle = rgba(borderCol, th.dark ? 0.78 : 0.92);
  c.lineWidth = th.dark ? 4 : 5;
  c.stroke();

  return { canvas, imgSlot };
}

function drawGlowFrameCanvas(th: World, canvasW: number, canvasH: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, canvasW, canvasH);

  const margin = Math.round(canvasW * 0.085);
  const innerW = canvasW - margin * 2;
  const innerH = canvasH - margin * 2;
  const radius = Math.round(innerW * 0.044);

  const layers = th.dark
    ? [
        { width: 48, alpha: 0.18, color: th.accent },
        { width: 28, alpha: 0.32, color: th.accent2 },
        { width: 14, alpha: 0.58, color: th.accent },
        { width: 6, alpha: 0.96, color: th.accent },
      ]
    : [
        { width: 34, alpha: 0.16, color: th.accent },
        { width: 18, alpha: 0.32, color: th.accent2 },
        { width: 7, alpha: 0.85, color: th.accent },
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

  const margin = Math.round(canvasW * 0.12);
  const w = canvasW - margin * 2;
  const h = canvasH - margin * 2;
  const r = Math.round(w * 0.05);

  const steps = 7;
  for (let i = steps; i >= 1; i -= 1) {
    const spread = i * Math.round(margin * 0.13);
    roundedRectPath(
      c,
      margin - spread,
      margin - spread,
      w + spread * 2,
      h + spread * 2,
      r + spread
    );
    c.fillStyle = rgba(th.shadow, (0.06 * (steps - i + 1)) / steps);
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
  grad.addColorStop(0.32, rgba(tint, 0));
  grad.addColorStop(0.46, rgba(tint, th.dark ? 0.16 : 0.22));
  grad.addColorStop(0.5, rgba(tint, th.dark ? 0.36 : 0.48));
  grad.addColorStop(0.54, rgba(tint, th.dark ? 0.16 : 0.22));
  grad.addColorStop(0.68, rgba(tint, 0));
  grad.addColorStop(1.0, rgba(tint, 0));
  c.fillStyle = grad;
  c.fillRect(0, 0, 512, 512);
  return canvas;
}

function drawWallPanelCanvas(
  item: CorridorAmbientItem,
  th: World,
  variant: number,
  seed: string
): HTMLCanvasElement {
  const w = 480;
  const h = 300;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const pad = 16;
  const rx = 12;
  const ry = 10;
  const bw = w - 24;
  const bh = h - 24;
  const r = 18;
  const archetype = variant % 4;
  const accentCol = variant % 2 === 0 ? th.accent : th.accent2;
  const altAccent = variant % 2 === 0 ? th.accent2 : th.accent;

  // Forced high-contrast palette for light themes (!th.dark):
  // Deep ink / heavy warm charcoal plates + bold dark stroke + vivid accent strip + drop shadow
  // Dark themes (th.dark): deep-space frosted glass + neon glow edge
  const panelBgTop = th.dark
    ? mixCss(th.card, th.bg0, 0.32, 0.86)
    : variant % 3 === 0
    ? mixCss(th.paperInk, th.bg1, 0.1, 0.96)
    : variant % 3 === 1
    ? mixCss(th.paperInk, th.paper, 0.22, 0.95)
    : mixCss(th.paperInk, accentCol, 0.18, 0.95);

  const panelBgBot = th.dark
    ? mixCss(th.bg0, th.card, 0.24, 0.92)
    : mixCss(th.paperInk, th.bg0, 0.06, 0.97);

  const fgPrimary = th.dark ? th.ink : th.paper;
  const fgMuted = th.dark ? th.inkDim : mixCss(th.paper, th.paperLine, 0.32, 0.82);
  const gridCol = th.dark ? rgba(accentCol, 0.16) : rgba(th.paper, 0.14);
  const borderStroke = th.dark ? rgba(accentCol, 0.85) : rgba(th.paperInk, 0.96);

  // Soft baked shadow on light worlds so panels leap off warm paper/sand backgrounds
  if (!th.dark) {
    roundedRectPath(c, rx + 7, ry + 9, bw, bh, r);
    c.fillStyle = rgba(th.shadow, 0.32);
    c.fill();
  } else {
    // Subtle outer neon bloom on dark worlds
    roundedRectPath(c, rx, ry, bw, bh, r);
    c.strokeStyle = rgba(accentCol, 0.22);
    c.lineWidth = 12;
    c.stroke();
  }

  // Panel surface fill
  roundedRectPath(c, rx, ry, bw, bh, r);
  const grad = c.createLinearGradient(rx, ry, rx + bw, ry + bh);
  grad.addColorStop(0, panelBgTop);
  grad.addColorStop(1, panelBgBot);
  c.fillStyle = grad;
  c.fill();

  c.save();
  roundedRectPath(c, rx, ry, bw, bh, r);
  c.clip();

  // Top & left theme accent color strip
  c.fillStyle = accentCol;
  c.fillRect(rx, ry, bw, 9);
  c.fillRect(rx, ry, 8, bh * 0.44);

  // Subtle internal glass sheen diagonal
  const innerSheen = c.createLinearGradient(rx, ry, rx + bw * 0.85, ry + bh * 0.65);
  innerSheen.addColorStop(0, rgba(fgPrimary, th.dark ? 0.08 : 0.07));
  innerSheen.addColorStop(0.45, rgba(fgPrimary, 0));
  innerSheen.addColorStop(1, rgba(accentCol, th.dark ? 0.08 : 0.05));
  c.fillStyle = innerSheen;
  c.fillRect(rx, ry, bw, bh);

  // Header bar inside wall panel
  const hx = rx + pad + 8;
  const hy = ry + 34;
  c.font = `700 20px ${th.mono}`;
  c.fillStyle = accentCol;
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  const codeStr = (item.code || `N-${variant + 1}`).toUpperCase().slice(0, 12);
  c.fillText(codeStr, hx, hy);

  // Status indicator pill on top-right (non-numeric tags only)
  const statusTags = ['FOCUS', 'NODE', 'LIVE', 'SIGNAL', 'TRACK', 'POINT'];
  const badgeStr = statusTags[variant % statusTags.length];
  c.font = `700 18px ${th.mono}`;
  const badgeW = Math.ceil(c.measureText(badgeStr).width) + 20;
  roundedRectPath(c, rx + bw - pad - badgeW, hy - 14, badgeW, 28, 7);
  c.fillStyle = rgba(accentCol, th.dark ? 0.24 : 0.28);
  c.fill();
  c.strokeStyle = rgba(accentCol, 0.78);
  c.lineWidth = 1.5;
  c.stroke();
  c.fillStyle = th.dark ? fgPrimary : th.paper;
  c.textAlign = 'center';
  c.fillText(badgeStr, rx + bw - pad - badgeW * 0.5, hy + 1);

  // Bold label line
  c.font = `900 28px ${th.sans}`;
  c.fillStyle = fgPrimary;
  c.textAlign = 'left';
  c.textBaseline = 'top';
  const labelLine = wrapMixedLines(c, item.label || 'SIGNAL STREAM', bw - pad * 2 - 14, 1)[0] || 'DATA';
  c.fillText(labelLine, hx, ry + 56);

  const chartX = hx;
  const chartY = ry + 102;
  const chartW = bw - pad * 2 - 12;
  const chartH = 128;

  if (archetype === 0) {
    // Archetype 0: Mini Sparkline / Area Trend Chart
    c.strokeStyle = gridCol;
    c.lineWidth = 1;
    for (let g = 0; g <= 3; g += 1) {
      const gy = chartY + (chartH / 3) * g;
      c.beginPath();
      c.moveTo(chartX, gy);
      c.lineTo(chartX + chartW, gy);
      c.stroke();
    }

    const pts = 9;
    const coords: [number, number][] = [];
    for (let p = 0; p < pts; p += 1) {
      const px = chartX + (chartW / (pts - 1)) * p;
      const v = hashRange(0.16, 0.92, seed, 'wsp', variant * 31 + p);
      const py = chartY + chartH * (1 - v);
      coords.push([px, py]);
    }

    // Area fill under curve
    c.beginPath();
    c.moveTo(coords[0][0], chartY + chartH);
    for (const [px, py] of coords) c.lineTo(px, py);
    c.lineTo(coords[coords.length - 1][0], chartY + chartH);
    c.closePath();
    const areaGrad = c.createLinearGradient(0, chartY, 0, chartY + chartH);
    areaGrad.addColorStop(0, rgba(accentCol, 0.45));
    areaGrad.addColorStop(1, rgba(accentCol, 0.02));
    c.fillStyle = areaGrad;
    c.fill();

    // Crisp polyline
    c.beginPath();
    c.moveTo(coords[0][0], coords[0][1]);
    for (let p = 1; p < coords.length; p += 1) {
      c.lineTo(coords[p][0], coords[p][1]);
    }
    c.strokeStyle = accentCol;
    c.lineWidth = 4;
    c.lineJoin = 'round';
    c.stroke();

    // Data nodes + peak marker
    let peakIdx = 0;
    for (let p = 0; p < coords.length; p += 1) {
      if (coords[p][1] < coords[peakIdx][1]) peakIdx = p;
      c.beginPath();
      c.arc(coords[p][0], coords[p][1], p === peakIdx ? 5.5 : 3.5, 0, Math.PI * 2);
      c.fillStyle = p % 3 === 0 ? altAccent : fgPrimary;
      c.fill();
    }
    const [pkX, pkY] = coords[peakIdx];
    c.beginPath();
    c.arc(pkX, pkY, 10, 0, Math.PI * 2);
    c.strokeStyle = altAccent;
    c.lineWidth = 2.5;
    c.stroke();
  } else if (archetype === 1) {
    // Archetype 1: Mini Vertical Bar Chart with Highlighted Peaks
    const count = 9;
    const gap = 10;
    const barW = (chartW - gap * (count - 1)) / count;

    c.strokeStyle = gridCol;
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(chartX, chartY + chartH);
    c.lineTo(chartX + chartW, chartY + chartH);
    c.stroke();

    for (let b = 0; b < count; b += 1) {
      const frac = hashRange(0.22, 0.96, seed, 'wbr', variant * 29 + b);
      const bHeight = Math.max(16, Math.round(chartH * frac));
      const bx = chartX + b * (barW + gap);
      const by = chartY + chartH - bHeight;
      roundedRectPath(c, bx, by, barW, bHeight, 5);
      if (frac > 0.72) {
        c.fillStyle = accentCol;
      } else if (b % 3 === 0) {
        c.fillStyle = rgba(altAccent, 0.85);
      } else {
        c.fillStyle = rgba(fgPrimary, 0.28);
      }
      c.fill();

      // Top cap highlight
      c.fillStyle = fgPrimary;
      c.fillRect(bx, by, barW, 4);
    }
  } else if (archetype === 2) {
    // Archetype 2: Data Progress Bars + Bold Stamp Seal
    const rows = 3;
    const rowH = 38;
    const barAreaW = chartW * 0.66;
    for (let rIdx = 0; rIdx < rows; rIdx += 1) {
      const pct = hashRange(0.34, 0.95, seed, 'wpg', variant * 17 + rIdx);
      const ryRow = chartY + 4 + rIdx * rowH;

      c.font = `700 15px ${th.mono}`;
      c.fillStyle = fgMuted;
      c.textAlign = 'left';
      c.textBaseline = 'top';
      c.fillText(`CH-0${rIdx + 1}`, chartX, ryRow);

      const levelTags = ['KEY', 'CORE', 'LINK'];
      c.textAlign = 'right';
      c.fillStyle = rIdx === 0 ? accentCol : fgPrimary;
      c.fillText(levelTags[rIdx % levelTags.length], chartX + barAreaW, ryRow);

      const trackY = ryRow + 20;
      roundedRectPath(c, chartX, trackY, barAreaW, 10, 5);
      c.fillStyle = rgba(fgPrimary, 0.16);
      c.fill();

      roundedRectPath(c, chartX, trackY, barAreaW * pct, 10, 5);
      c.fillStyle = rIdx === 0 ? accentCol : rIdx === 1 ? altAccent : rgba(fgPrimary, 0.72);
      c.fill();
    }

    // Bold angled stamp seal on right side
    c.save();
    const sx = chartX + chartW - 56;
    const sy = chartY + chartH * 0.5;
    c.translate(sx, sy);
    c.rotate(-0.14);
    roundedRectPath(c, -54, -40, 108, 80, 10);
    c.fillStyle = rgba(accentCol, 0.18);
    c.fill();
    c.strokeStyle = accentCol;
    c.lineWidth = 3.5;
    c.stroke();
    roundedRectPath(c, -47, -33, 94, 66, 6);
    c.strokeStyle = rgba(accentCol, 0.65);
    c.lineWidth = 1.5;
    c.stroke();

    c.font = `900 22px ${th.mono}`;
    c.fillStyle = accentCol;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(codeStr.slice(0, 6), 0, -10);
    c.font = `700 14px ${th.mono}`;
    c.fillStyle = fgPrimary;
    c.fillText('VERIFIED', 0, 16);
    c.restore();
  } else {
    // Archetype 3: Grid Code / Matrix Telemetry Card
    const cols = 2;
    const rows = 2;
    const gap = 10;
    const cellW = (chartW - gap) / cols;
    const cellH = (chartH - gap) / rows;
    for (let rIdx = 0; rIdx < rows; rIdx += 1) {
      for (let cIdx = 0; cIdx < cols; cIdx += 1) {
        const cx = chartX + cIdx * (cellW + gap);
        const cy = chartY + rIdx * (cellH + gap);
        const k = variant * 13 + rIdx * 2 + cIdx;
        roundedRectPath(c, cx, cy, cellW, cellH, 8);
        c.fillStyle = rgba(fgPrimary, 0.08);
        c.fill();
        c.strokeStyle = (rIdx + cIdx) % 2 === 0 ? rgba(accentCol, 0.55) : rgba(fgPrimary, 0.22);
        c.lineWidth = 1.5;
        c.stroke();

        const slotCodes = ['SEG-A1', 'SEG-B2', 'SEG-C3', 'SEG-D4'];
        const slotLabels = ['ACTIVE', 'SYNCED', 'LOCKED', 'SIGNAL', 'STREAM', 'INDEX'];
        c.font = `700 14px ${th.mono}`;
        c.fillStyle = fgMuted;
        c.textAlign = 'left';
        c.textBaseline = 'top';
        c.fillText(slotCodes[rIdx * 2 + cIdx], cx + 12, cy + 9);

        c.font = `900 20px ${th.mono}`;
        c.fillStyle = cIdx === 0 && rIdx === 0 ? accentCol : fgPrimary;
        c.fillText(slotLabels[(variant + rIdx * 2 + cIdx) % slotLabels.length], cx + 12, cy + 28);

        // Mini micro-bars on right of cell
        for (let t = 0; t < 4; t += 1) {
          const thBar = Math.round(hashRange(8, 28, seed, 'wmb', k * 7 + t));
          c.fillStyle = t === 3 ? altAccent : rgba(accentCol, 0.65);
          c.fillRect(cx + cellW - 38 + t * 7, cy + cellH - 10 - thBar, 4, thBar);
        }
      }
    }
  }

  // Footer subtitle strip
  const footLineY = ry + bh - 34;
  c.strokeStyle = rgba(fgPrimary, 0.16);
  c.lineWidth = 1.2;
  c.beginPath();
  c.moveTo(hx, footLineY);
  c.lineTo(rx + bw - pad, footLineY);
  c.stroke();

  c.font = `700 17px ${th.mono}`;
  c.fillStyle = fgMuted;
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  const subText = wrapMixedLines(c, item.sub || item.code, bw - pad * 2 - 48, 1)[0] || 'STREAM';
  c.fillText(subText, hx, footLineY + 17);

  // Corner live dot
  c.beginPath();
  c.arc(rx + bw - pad - 8, footLineY + 17, 5, 0, Math.PI * 2);
  c.fillStyle = altAccent;
  c.fill();

  c.restore();

  // Crisp outer stroke + inner subtle rim
  roundedRectPath(c, rx, ry, bw, bh, r);
  c.strokeStyle = borderStroke;
  c.lineWidth = th.dark ? 2.5 : 3.5;
  c.stroke();

  if (!th.dark) {
    roundedRectPath(c, rx + 3, ry + 3, bw - 6, bh - 6, Math.max(4, r - 3));
    c.strokeStyle = rgba(th.paper, 0.2);
    c.lineWidth = 1.2;
    c.stroke();
  }

  return canvas;
}

function drawMilestoneStripCanvas(th: World, isAccent: boolean): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 64;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, 512, 64);

  const col = isAccent ? th.accent : th.accent2;
  const grad = c.createLinearGradient(0, 0, 512, 0);
  grad.addColorStop(0.0, rgba(col, 0));
  grad.addColorStop(0.14, rgba(col, th.dark ? 0.85 : 0.92));
  grad.addColorStop(0.5, rgba(th.dark ? th.ink : col, th.dark ? 0.95 : 0.98));
  grad.addColorStop(0.86, rgba(col, th.dark ? 0.85 : 0.92));
  grad.addColorStop(1.0, rgba(col, 0));
  c.fillStyle = grad;
  c.fillRect(0, 18, 512, 28);

  if (!th.dark) {
    c.fillStyle = rgba(th.paperInk, 0.58);
    c.fillRect(48, 14, 416, 4);
    c.fillRect(48, 46, 416, 4);
  }
  return canvas;
}

function drawPortalGateCanvas(th: World): HTMLCanvasElement {
  const w = 1024;
  const h = 768;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const pad = 28;
  const fw = w - pad * 2;
  const fh = h - pad * 2;
  const frameCol = th.dark ? th.accent2 : th.paperInk;
  const accentCol = th.accent;

  // 外圈立体拱门主框（中空，完全不遮挡走廊内卡片）
  if (th.dark) {
    roundedRectPath(c, pad, pad, fw, fh, 18);
    c.strokeStyle = rgba(frameCol, 0.24);
    c.lineWidth = 22;
    c.stroke();
  } else {
    roundedRectPath(c, pad + 5, pad + 7, fw, fh, 18);
    c.strokeStyle = rgba(th.shadow, 0.24);
    c.lineWidth = 14;
    c.stroke();
  }

  roundedRectPath(c, pad, pad, fw, fh, 18);
  c.strokeStyle = rgba(frameCol, th.dark ? 0.72 : 0.68);
  c.lineWidth = th.dark ? 7 : 8;
  c.stroke();

  // 内圈细校准线
  roundedRectPath(c, pad + 18, pad + 18, fw - 36, fh - 36, 12);
  c.strokeStyle = rgba(frameCol, th.dark ? 0.34 : 0.32);
  c.lineWidth = 2.5;
  c.stroke();

  // 四角主题色 L 型结构卡扣
  const arm = 96;
  c.strokeStyle = rgba(accentCol, th.dark ? 0.95 : 0.9);
  c.lineWidth = 12;
  c.lineCap = 'square';
  const corners: [number, number, number, number][] = [
    [pad, pad, 1, 1],
    [w - pad, pad, -1, 1],
    [pad, h - pad, 1, -1],
    [w - pad, h - pad, -1, -1],
  ];
  for (const [cx, cy, sx, sy] of corners) {
    c.beginPath();
    c.moveTo(cx, cy + sy * arm);
    c.lineTo(cx, cy);
    c.lineTo(cx + sx * arm, cy);
    c.stroke();
  }

  // 左右立柱刻度标 + 顶底跑道中心标线
  c.fillStyle = rgba(frameCol, th.dark ? 0.52 : 0.56);
  for (let i = 1; i <= 7; i += 1) {
    const ty = pad + (fh / 8) * i;
    const tw = i === 4 ? 28 : 16;
    c.fillRect(pad + 6, ty - 2, tw, 4);
    c.fillRect(w - pad - 6 - tw, ty - 2, tw, 4);
  }
  c.fillStyle = rgba(accentCol, th.dark ? 0.85 : 0.82);
  c.fillRect(w * 0.5 - 70, h - pad - 5, 140, 10);
  c.fillRect(w * 0.5 - 50, pad - 4, 100, 8);

  return canvas;
}

function drawParticleSpriteCanvas(th: World): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const c = canvas.getContext('2d')!;
  const grad = c.createRadialGradient(32, 32, 2, 32, 32, 30);
  const col = th.dark ? th.accent2 : th.paperInk;
  grad.addColorStop(0, rgba(col, 0.92));
  grad.addColorStop(0.45, rgba(th.accent, 0.45));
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
  const W = Math.max(64, box.w);
  const H = Math.max(64, box.h - top);
  const dockH = !gate ? Math.max(64, box.h) : H;
  const bleedPad = 40;
  const fullBleed = !gate;
  const ox = A.safe.x + SPEC.pad;
  const oy = A.safe.y + SPEC.pad;
  const stageLeft = fullBleed ? -ox - bleedPad : 0;
  const stageTop = fullBleed ? -oy - bleedPad : top;
  const stageW = fullBleed ? A.w + bleedPad * 2 : W;
  const stageH = fullBleed ? A.h + bleedPad * 2 : H;
  // 将安全内容盒中心映射到全屏画布中心（标题停靠前已淡出，释放顶部空间给大图，仍严格避开 9:16 交互区与底部字幕区）
  const originX = fullBleed ? W * 0.5 - (stageLeft + stageW * 0.5) : 0;
  const originY = fullBleed ? stageTop + stageH * 0.5 - box.h * 0.5 : 0;
  const inOp = s.f0 === 0 ? 1 : clamp01((f - s.t0) / Math.max(1, Math.min(10, s.t1 - s.t0)));
  const outOp = 1 - clamp01((f - (s.f1 - 2)) / 8);
  const stageOp = fullBleed ? inOp * outOp : 1;

  const seed = `${s.id}:info_ocean_corridor`;
  const dataKey = React.useMemo(
    () =>
      JSON.stringify({
        d,
        opts: plugin?.opts,
        f0: s.f0,
        f1: s.f1,
        t1: s.t1,
        title: s.title,
        sub: s.sub,
      }),
    [d, plugin?.opts, s.f0, s.f1, s.t1, s.title, s.sub]
  );

  const sceneData = React.useMemo(
    () => normalizeData(d, s, plugin?.opts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataKey]
  );

  const quietWindows = React.useMemo(() => driftQuiet(s), [s]);
  const allowDrift = React.useMemo(
    () => !gate && driftAllowed(A, { x: 0, y: top, w: W, h: H }),
    [gate, A, top, W, H]
  );
  const firstArrive = sceneData.nodes[0]?.arriveF ?? sceneData.startF + 12;
  const headOp = gate ? 1 : 1 - clamp01((f - (firstArrive - 4)) / 8);

  const setup = React.useCallback(
    async (api: GLApi) => {
      const THREE = api.THREE!;
      const renderer = api.renderer!;

      renderer.setClearColor(threeColor(THREE, th.bg0), 0);
      renderer.setClearAlpha(0);

      const scene = new THREE.Scene();
      const isPortrait = aspect === '9:16' || stageH > stageW * 1.15;
      const isCompact = aspect === '3:4' || (!isPortrait && stageW / stageH < 1.35);

      // Wide-angle canyon lens: 9:16 -> 52°, 3:4 / 16:9 -> 48°
      const baseFov = isPortrait ? 52 : 48;
      const baseZ = fitDist(baseFov, stageH);
      const dockDist = baseZ * 0.86;
      const visScale = dockDist / baseZ;

      // Safe-zone physical dimensions at the docked hero plane
      const safeW = W * visScale;
      const safeH = dockH * visScale;

      const zStep = Math.max(baseZ * 1.48, safeW * 2.25);
      const totalDepth = Math.max(zStep, (sceneData.nodes.length - 1) * zStep);
      const farPlane = Math.max(baseZ * 32, totalDepth + zStep * 4.5);

      const camera = new THREE.PerspectiveCamera(baseFov, stageW / stageH, 12, farPlane);
      if (fullBleed && (Math.abs(originX) > 0.5 || Math.abs(originY) > 0.5)) {
        // Shift principal optical axis to exact safe-zone center so docked card never touches 9:16 like bar or captions
        camera.setViewOffset(stageW, stageH, -originX, originY, stageW, stageH);
      } else {
        camera.clearViewOffset();
      }
      scene.add(camera);

      // Track all GPU resources for deterministic disposal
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

      // S-shaped serpentine corridor spine along -Z
      const firstSide = hash01(seed, 'initSide', 0) > 0.5 ? 1 : -1;
      const spineAmpX = sceneData.curvedPath
        ? safeW * (isPortrait ? 0.56 : isCompact ? 0.62 : 0.72)
        : 0;
      const spineAmpY = sceneData.curvedPath ? safeH * (isPortrait ? 0.08 : 0.11) : 0;
      const spineFreq = Math.PI / zStep;
      const spinePhaseY = hashRange(0, Math.PI * 2, seed, 'spy', 0);

      const spineX = (z: number): number =>
        firstSide * Math.sin((-z) * spineFreq + Math.PI * 0.5) * spineAmpX;
      const spineY = (z: number): number =>
        Math.sin((-z) * spineFreq * 0.72 + spinePhaseY) * spineAmpY;

      // Load real node images (+ optional same-entity Logo badges) in parallel
      const loadedImgs = await Promise.all(
        sceneData.nodes.map(async (node) => {
          if (!node.img) return null;
          try {
            const tex = await api.loadTexture(node.img.src);
            regTex(tex);
            const imgObj = tex.image as { width?: number; height?: number } | undefined;
            const iw = imgObj && imgObj.width && imgObj.width > 0 ? imgObj.width : node.img.w;
            const ih = imgObj && imgObj.height && imgObj.height > 0 ? imgObj.height : node.img.h;
            let badge: { tex: THREE.Texture; iw: number; ih: number } | null = null;
            if (node.img.badge) {
              try {
                const bTex = await api.loadTexture(node.img.badge.src);
                regTex(bTex);
                const bObj = bTex.image as { width?: number; height?: number } | undefined;
                const bw = bObj && bObj.width && bObj.width > 0 ? bObj.width : node.img.badge.w;
                const bh = bObj && bObj.height && bObj.height > 0 ? bObj.height : node.img.badge.h;
                badge = { tex: bTex, iw: bw, ih: bh };
              } catch {
                badge = null;
              }
            }
            return { tex, iw, ih, badge };
          } catch {
            return null;
          }
        })
      );

      // Shared base sheen canvas (cloned per hero card so UV sweep animates smoothly per card)
      const baseSheenCanvas = drawSheenCanvas(th);

      interface HeroRig {
        node: NormalizedNode;
        group: THREE.Group;
        pos: THREE.Vector3;
        dockCam: THREE.Vector3;
        cardW: number;
        cardH: number;
        restRot: THREE.Euler;
        dockRot: THREE.Euler;
        passRot: THREE.Euler;
        sideSign: number;
        glowMesh: THREE.Mesh;
        glowMat: THREE.MeshBasicMaterial;
        shadowMat: THREE.MeshBasicMaterial;
        sheenMat: THREE.MeshBasicMaterial;
        sheenTex: THREE.CanvasTexture;
        mainMat: THREE.MeshBasicMaterial;
        backMat: THREE.MeshBasicMaterial;
        imgMat: THREE.MeshBasicMaterial | null;
        badgeBgMat: THREE.MeshBasicMaterial | null;
        badgeImgMat: THREE.MeshBasicMaterial | null;
      }

      const heroRigs: HeroRig[] = [];

      for (let i = 0; i < sceneData.nodes.length; i += 1) {
        const node = sceneData.nodes[i];
        const loaded = loadedImgs[i];
        const hasImg = Boolean(loaded);
        const posterMode = isShortPosterNode(node, hasImg);

        // Adaptive dimensions strictly within the safe zone (image nodes maximize photo area & match image aspect ratio)
        let cardW: number;
        let cardH: number;
        if (posterMode) {
          if (isPortrait) {
            cardW = safeW * 0.82;
            cardH = Math.min(safeH * 0.42, cardW * 0.78);
          } else if (isCompact) {
            cardW = safeW * 0.76;
            cardH = Math.min(safeH * 0.46, cardW * 0.66);
          } else {
            cardW = Math.min(safeW * 0.62, safeH * 1.18);
            cardH = cardW * 0.54;
          }
        } else if (hasImg && loaded) {
          const imgAR = Math.max(0.7, Math.min(2.35, loaded.iw / Math.max(1, loaded.ih)));
          const hasBodyI = node.body.trim().length > 0;
          const capFrac = hasBodyI ? 0.21 : 0.145;
          const maxW = safeW * (isPortrait ? 0.91 : isCompact ? 0.93 : 0.84);
          const maxH = safeH * (isPortrait ? 0.74 : isCompact ? 0.84 : 0.9);
          const innerWAtMax = maxW * 0.94;
          const neededCardH = (innerWAtMax / imgAR + maxW * 0.058) / (1 - capFrac);
          if (neededCardH <= maxH) {
            cardW = maxW;
            cardH = Math.max(maxH * 0.48, neededCardH);
          } else {
            cardH = maxH;
            const availImgH = Math.max(120, cardH * (1 - capFrac) * 0.92);
            const idealW = (availImgH * imgAR) / 0.94;
            cardW = Math.min(maxW, Math.max(maxW * 0.56, idealW));
          }
        } else if (isPortrait) {
          cardW = safeW * 0.84;
          cardH = Math.min(safeH * 0.52, cardW * 0.9);
        } else if (isCompact) {
          cardW = safeW * 0.78;
          cardH = Math.min(safeH * 0.56, cardW * 0.74);
        } else {
          cardW = Math.min(safeW * 0.66, safeH * 1.18);
          cardH = cardW * 0.58;
        }

        const sideSign = i % 2 === 0 ? firstSide : -firstSide;
        const z = -i * zStep;
        const x = spineX(z) + sideSign * safeW * (isPortrait ? 0.1 : 0.14);
        const y = spineY(z) + safeH * 0.055 * hashSigned(seed, 'hy', i);
        const pos = new THREE.Vector3(x, y, z);

        // Resting 3D slant before arrival (angled strongly into the corridor aisle)
        const restYawDeg = hashRange(20, 34, seed, 'ry', i);
        const restPitchDeg = hashRange(-7, 8, seed, 'rx', i);
        const restRollDeg = hashRange(-4, 4, seed, 'rz', i);
        const restRot = new THREE.Euler(
          restPitchDeg * DEG,
          -sideSign * restYawDeg * DEG,
          restRollDeg * DEG,
          'YXZ'
        );

        // Base docked reading orientation (animated further with ±3.5° stereo breathing!)
        const dockYawDeg = hashRange(1.8, 3.2, seed, 'dry', i);
        const dockPitchDeg = hashRange(-1.2, 1.2, seed, 'drx', i);
        const dockRot = new THREE.Euler(
          dockPitchDeg * DEG,
          -sideSign * dockYawDeg * DEG,
          0,
          'YXZ'
        );

        // Sweeping fly-past angle as camera whips around the card's flank
        const passRot = new THREE.Euler(
          hashRange(-6, 6, seed, 'prx', i) * DEG,
          -sideSign * hashRange(28, 40, seed, 'pry', i) * DEG,
          sideSign * 4.5 * DEG,
          'YXZ'
        );

        const dockCam = new THREE.Vector3(
          x - sideSign * cardW * 0.03,
          y + cardH * 0.01,
          z + dockDist
        );

        const cardGeo = regGeo(new THREE.PlaneGeometry(cardW, cardH));
        const glowGeo = regGeo(new THREE.PlaneGeometry(cardW * 1.18, cardH * 1.18));
        const shadowGeo = regGeo(new THREE.PlaneGeometry(cardW * 1.24, cardH * 1.24));
        const slabDepth = Math.max(5, cardW * 0.014);

        const group = new THREE.Group();
        group.position.copy(pos);
        group.rotation.copy(restRot);

        const ratioH = cardH / cardW;
        const glowTex = regTex(
          api.canvasTexture(drawGlowFrameCanvas(th, 512, Math.max(128, Math.round(512 * ratioH))))
        );
        const shadowTex = regTex(
          api.canvasTexture(drawDropShadowCanvas(th, 512, Math.max(128, Math.round(512 * ratioH))))
        );

        // 1. Soft drop shadow (light worlds, off when gate === true)
        const shadowMat = regMat(
          new THREE.MeshBasicMaterial({
            map: shadowTex,
            transparent: true,
            opacity: !gate && !th.dark ? 0.62 : 0,
            depthWrite: false,
          })
        );
        const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
        shadowMesh.position.set(cardW * 0.025, -cardH * 0.035, -slabDepth * 2.4);
        shadowMesh.renderOrder = 3;
        shadowMesh.visible = !gate && !th.dark;
        group.add(shadowMesh);

        // 2. Breathing accent glow frame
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
        glowMesh.position.set(0, 0, -slabDepth * 1.35);
        glowMesh.renderOrder = 3;
        glowMesh.visible = !gate && sceneData.accentGlow;
        group.add(glowMesh);

        // 3. Thick 3D backplate slab
        const backMat = regMat(
          new THREE.MeshBasicMaterial({
            color: threeColor(THREE, th.dark ? th.accent : th.paperInk),
            transparent: true,
            opacity: th.dark ? 0.45 : 0.72,
            depthWrite: true,
          })
        );
        const backMesh = new THREE.Mesh(cardGeo, backMat);
        backMesh.position.set(0, 0, -slabDepth);
        backMesh.scale.set(0.996, 0.996, 1);
        backMesh.renderOrder = 3;
        group.add(backMesh);

        // 4. Main hero card texture (Poster mode vs Editorial/Media mode)
        const canvasW = isPortrait ? 1024 : hasImg ? 1280 : 1120;
        const canvasH = Math.max(320, Math.round(canvasW * ratioH));
        const cardDraw = posterMode
          ? drawPosterHeroCardCanvas(node, th, canvasW, canvasH, isPortrait)
          : drawEditorialHeroCardCanvas(
              node,
              th,
              canvasW,
              canvasH,
              isPortrait,
              hasImg,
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
        mainMesh.renderOrder = 4;
        group.add(mainMesh);

        // 5. Real image plane via containIn (zero cropping) + optional top-left Logo badge
        let imgMat: THREE.MeshBasicMaterial | null = null;
        let badgeBgMat: THREE.MeshBasicMaterial | null = null;
        let badgeImgMat: THREE.MeshBasicMaterial | null = null;
        if (loaded && cardDraw.imgSlot) {
          const inset = 6;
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
          imgMesh.position.set(planeX, planeY, slabDepth * 0.45);
          imgMesh.renderOrder = 5;
          group.add(imgMesh);

          if (loaded.badge) {
            const padB = Math.max(4, planeW * 0.011);
            const insetB = Math.max(8, planeW * 0.018);
            const bFit = containIn(
              { x: 0, y: 0, w: Math.max(16, planeW * 0.26 - padB * 2), h: Math.max(16, planeH * 0.2 - padB * 2) },
              [loaded.badge.iw, loaded.badge.ih]
            );
            const plateW = bFit.w + padB * 2;
            const plateH = bFit.h + padB * 2;
            const bx = planeX - planeW * 0.5 + insetB + plateW * 0.5;
            const by = planeY + planeH * 0.5 - insetB - plateH * 0.5;

            const bgGeo = regGeo(new THREE.PlaneGeometry(plateW, plateH));
            badgeBgMat = regMat(
              new THREE.MeshBasicMaterial({
                color: threeColor(THREE, th.paper),
                transparent: true,
                opacity: 0.96,
                depthWrite: true,
              })
            );
            const bgMesh = new THREE.Mesh(bgGeo, badgeBgMat);
            bgMesh.position.set(bx, by, slabDepth * 0.62);
            bgMesh.renderOrder = 5;
            group.add(bgMesh);

            const logoGeo = regGeo(new THREE.PlaneGeometry(bFit.w, bFit.h));
            badgeImgMat = regMat(
              new THREE.MeshBasicMaterial({
                map: loaded.badge.tex,
                transparent: true,
                opacity: 1,
                depthWrite: true,
              })
            );
            const logoMesh = new THREE.Mesh(logoGeo, badgeImgMat);
            logoMesh.position.set(bx, by, slabDepth * 0.68);
            logoMesh.renderOrder = 6;
            group.add(logoMesh);
          }
        }

        // 6. Flowing glass/paper sheen reflection sweep (UV animated per frame when docked)
        const sheenTex = regTex(api.canvasTexture(baseSheenCanvas));
        sheenTex.wrapS = THREE.ClampToEdgeWrapping;
        sheenTex.wrapT = THREE.ClampToEdgeWrapping;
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
        sheenMesh.position.set(0, 0, slabDepth * 0.82);
        sheenMesh.renderOrder = 6;
        sheenMesh.visible = !gate;
        group.add(sheenMesh);

        scene.add(group);
        heroRigs.push({
          node,
          group,
          pos,
          dockCam,
          cardW,
          cardH,
          restRot,
          dockRot,
          passRot,
          sideSign,
          glowMesh,
          glowMat,
          shadowMat,
          sheenMat,
          sheenTex,
          mainMat,
          backMat,
          imgMat,
          badgeBgMat,
          badgeImgMat,
        });
      }

      // =========================================================================
      // Build Serpentine Information Canyon Architecture:
      // 1) Continuous S-curved floor & ceiling perspective rails
      // 2) Glowing milestone cross-bands & architectural canyon ribs
      // 3) 68~96 multi-tiered 3D information wall panels (left/right/ceiling/floor)
      // =========================================================================
      const corridorStartZ = baseZ * 2.4;
      const corridorEndZ = -(totalDepth + zStep * 2.4);
      const corridorHalfW = Math.max(safeW * (isPortrait ? 0.74 : 0.84), stageW * visScale * 0.52);
      const corridorHalfH = Math.max(safeH * (isPortrait ? 0.58 : 0.64), stageH * visScale * 0.46);

      // Longitudinal curved tracks along floor, ceiling, and side walls
      const railSteps = Math.max(48, sceneData.nodes.length * 16);
      const trackDefs: [number, number][] = [
        [-corridorHalfW, -corridorHalfH],
        [-corridorHalfW * 0.46, -corridorHalfH],
        [corridorHalfW * 0.46, -corridorHalfH],
        [corridorHalfW, -corridorHalfH],
        [-corridorHalfW, corridorHalfH],
        [-corridorHalfW * 0.5, corridorHalfH],
        [corridorHalfW * 0.5, corridorHalfH],
        [corridorHalfW, corridorHalfH],
        [-corridorHalfW * 1.06, 0],
        [corridorHalfW * 1.06, 0],
      ];

      const railVerts: number[] = [];
      for (const [oxTrack, oyTrack] of trackDefs) {
        for (let st = 0; st < railSteps; st += 1) {
          const z0 = lerp(corridorStartZ, corridorEndZ, st / railSteps);
          const z1 = lerp(corridorStartZ, corridorEndZ, (st + 1) / railSteps);
          railVerts.push(
            spineX(z0) + oxTrack,
            spineY(z0) + oyTrack,
            z0,
            spineX(z1) + oxTrack,
            spineY(z1) + oyTrack,
            z1
          );
        }
      }

      // Architectural canyon rib frames spaced along the street
      const ribCount = Math.max(18, sceneData.nodes.length * 6 + 6);
      for (let rIdx = 0; rIdx < ribCount; rIdx += 1) {
        const rz = lerp(corridorStartZ * 0.85, corridorEndZ * 0.94, rIdx / Math.max(1, ribCount - 1));
        const cx = spineX(rz);
        const cy = spineY(rz);
        const br = Math.min(corridorHalfW, corridorHalfH) * 0.24;

        // Floor & ceiling crossbars
        railVerts.push(
          cx - corridorHalfW,
          cy - corridorHalfH,
          rz,
          cx + corridorHalfW,
          cy - corridorHalfH,
          rz
        );
        railVerts.push(
          cx - corridorHalfW,
          cy + corridorHalfH,
          rz,
          cx + corridorHalfW,
          cy + corridorHalfH,
          rz
        );

        // Vertical wall pilasters
        railVerts.push(
          cx - corridorHalfW,
          cy - corridorHalfH,
          rz,
          cx - corridorHalfW,
          cy - corridorHalfH + br * 1.5,
          rz
        );
        railVerts.push(
          cx + corridorHalfW,
          cy - corridorHalfH,
          rz,
          cx + corridorHalfW,
          cy - corridorHalfH + br * 1.5,
          rz
        );
        railVerts.push(
          cx - corridorHalfW,
          cy + corridorHalfH,
          rz,
          cx - corridorHalfW,
          cy + corridorHalfH - br * 1.5,
          rz
        );
        railVerts.push(
          cx + corridorHalfW,
          cy + corridorHalfH,
          rz,
          cx + corridorHalfW,
          cy + corridorHalfH - br * 1.5,
          rz
        );
      }

      const railGeo = regGeo(new THREE.BufferGeometry());
      railGeo.setAttribute('position', new THREE.Float32BufferAttribute(railVerts, 3));
      const railMat = regMat(
        new THREE.LineBasicMaterial({
          color: th.dark
            ? threeMixColor(THREE, th.accent2, th.grid, 0.35)
            : threeColor(THREE, th.paperInk),
          transparent: true,
          opacity: th.dark ? 0.56 : 0.66,
          depthWrite: false,
        })
      );
      const railLines = new THREE.LineSegments(railGeo, railMat);
      railLines.renderOrder = 0;
      scene.add(railLines);

      // Luminous milestone cross-bands along floor & ceiling
      const stripTexA = regTex(api.canvasTexture(drawMilestoneStripCanvas(th, true)));
      const stripTexB = regTex(api.canvasTexture(drawMilestoneStripCanvas(th, false)));
      const stripW = corridorHalfW * 1.92;
      const stripDepth = Math.max(34, safeW * 0.06);
      const stripGeo = regGeo(new THREE.PlaneGeometry(stripW, stripDepth));

      interface StripRig {
        mesh: THREE.Mesh;
        mat: THREE.MeshBasicMaterial;
        z: number;
        baseOp: number;
      }
      const stripRigs: StripRig[] = [];
      const stripCount = Math.max(14, sceneData.nodes.length * 5 + 4);
      for (let st = 0; st < stripCount; st += 1) {
        const sz = lerp(corridorStartZ * 0.72, corridorEndZ * 0.92, st / Math.max(1, stripCount - 1));
        const cx = spineX(sz);
        const cy = spineY(sz);
        const tex = st % 2 === 0 ? stripTexA : stripTexB;
        const baseOp = th.dark ? 0.8 : 0.84;

        for (const vSign of [-1, 1]) {
          const smat = regMat(
            new THREE.MeshBasicMaterial({
              map: tex,
              transparent: true,
              opacity: baseOp,
              depthWrite: false,
              side: THREE.DoubleSide,
              blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
            })
          );
          const smesh = new THREE.Mesh(stripGeo, smat);
          smesh.position.set(cx, cy + vSign * (corridorHalfH * 0.985), sz);
          smesh.rotation.x = Math.PI * 0.5;
          smesh.renderOrder = 1;
          scene.add(smesh);
          stripRigs.push({ mesh: smesh, mat: smat, z: sz, baseOp });
        }
      }

      // 显化走廊立体门框（共享 1 张贴图 + 1 个几何体，零显存压力，显化空间透视）
      const portalTex = regTex(api.canvasTexture(drawPortalGateCanvas(th)));
      const portalGeo = regGeo(new THREE.PlaneGeometry(corridorHalfW * 2.08, corridorHalfH * 2.04));
      interface PortalRig {
        mesh: THREE.Mesh;
        mat: THREE.MeshBasicMaterial;
        z: number;
        baseOp: number;
      }
      const portalRigs: PortalRig[] = [];
      const portalCount = Math.max(12, sceneData.nodes.length * 4 + 4);
      for (let pt = 0; pt < portalCount; pt += 1) {
        const pz = lerp(corridorStartZ * 0.68, corridorEndZ * 0.92, pt / Math.max(1, portalCount - 1));
        const cx = spineX(pz);
        const cy = spineY(pz);
        const tx = spineX(pz + 20) - spineX(pz - 20);
        const yaw = Math.max(-0.36, Math.min(0.36, Math.atan2(tx, 40)));
        const baseOp = th.dark ? 0.58 : 0.68;
        const pmat = regMat(
          new THREE.MeshBasicMaterial({
            map: portalTex,
            transparent: true,
            opacity: baseOp,
            depthWrite: false,
          })
        );
        const pmesh = new THREE.Mesh(portalGeo, pmat);
        pmesh.position.set(cx, cy, pz);
        pmesh.rotation.y = yaw;
        pmesh.renderOrder = 1;
        pmesh.visible = !gate;
        scene.add(pmesh);
        portalRigs.push({ mesh: pmesh, mat: pmat, z: pz, baseOp });
      }

      // Generate 16 diverse procedural rich wall panel textures (charts, bars, stamps, code grids)
      const wallTexPoolSize = 16;
      const wallTexPool: THREE.CanvasTexture[] = [];
      for (let t = 0; t < wallTexPoolSize; t += 1) {
        const item = sceneData.ambientTexts[t % sceneData.ambientTexts.length];
        const tex = regTex(api.canvasTexture(drawWallPanelCanvas(item, th, t, seed)));
        wallTexPool.push(tex);
      }

      const wallBaseW = safeW * (isPortrait ? 0.56 : 0.5);
      const wallBaseH = wallBaseW * (300 / 480);
      const wallGeo = regGeo(new THREE.PlaneGeometry(wallBaseW, wallBaseH));

      interface WallRig {
        mesh: THREE.Mesh;
        mat: THREE.MeshBasicMaterial;
        basePos: THREE.Vector3;
        baseRot: THREE.Euler;
        phase: number;
        ampY: number;
        ampRot: number;
        baseOpacity: number;
      }

      const wallRigs: WallRig[] = [];
      const totalWalls = sceneData.wallCount;

      for (let a = 0; a < totalWalls; a += 1) {
        const frac = (a + 0.35) / totalWalls;
        const z =
          lerp(corridorStartZ * 0.78, corridorEndZ * 0.92, frac) +
          hashRange(-zStep * 0.14, zStep * 0.14, seed, 'wz', a);
        const cx = spineX(z);
        const cy = spineY(z);

        // Distribution:
        // 72% dense multi-tiered Left & Right canyon walls (3 vertical rows × 2 depth layers)
        // 28% overhead ceiling & below-floor tunnel panels
        const slot = a % 10;
        let x: number;
        let y: number;
        let yaw: number;
        let pitch: number;
        let roll: number;
        let scale: number;

        if (slot < 7) {
          const side = a % 2 === 0 ? -1 : 1;
          const depthLayer = a % 4 < 2 ? 0 : 1; // 0 = inner canyon wall, 1 = outer deep skyscraper tier
          const tier = Math.floor(a / 2) % 3; // 0 = lower, 1 = mid, 2 = upper
          const tierYFrac = tier === 0 ? -0.62 : tier === 1 ? 0.0 : 0.62;
          const latMult = depthLayer === 0 ? hashRange(0.94, 1.12, seed, 'wxi', a) : hashRange(1.22, 1.48, seed, 'wxo', a);

          x = cx + side * corridorHalfW * latMult;
          y = cy + corridorHalfH * (tierYFrac + hashRange(-0.18, 0.18, seed, 'wyi', a));

          // Angled inward like real canyon street facades (56°~82°), with occasional protruding billboards (42°~58°)
          const facadeDeg =
            depthLayer === 0
              ? hashRange(58, 80, seed, 'wry', a)
              : hashRange(44, 68, seed, 'wryo', a);
          yaw = -side * facadeDeg * DEG;
          pitch = hashRange(-8, 8, seed, 'wrx', a) * DEG;
          roll = hashRange(-3.5, 3.5, seed, 'wrz', a) * DEG;
          scale = depthLayer === 0 ? hashRange(0.86, 1.18, seed, 'wsc', a) : hashRange(1.08, 1.44, seed, 'wsco', a);
        } else {
          // Ceiling & Floor information panels
          const vSide = slot === 7 || slot === 9 ? 1 : -1;
          x = cx + corridorHalfW * hashRange(-0.82, 0.82, seed, 'wxc', a);
          y = cy + vSide * corridorHalfH * hashRange(0.96, 1.24, seed, 'wyc', a);
          yaw = hashRange(-18, 18, seed, 'wryc', a) * DEG;
          pitch = vSide * hashRange(54, 74, seed, 'wrxc', a) * DEG;
          roll = hashRange(-5, 5, seed, 'wrzc', a) * DEG;
          scale = hashRange(0.82, 1.16, seed, 'wscc', a);
        }

        // Strict zero-occlusion guarantee around every hero card's viewing cone
        for (const hr of heroRigs) {
          const zMin = hr.pos.z - zStep * 0.16;
          const zMax = hr.dockCam.z + baseZ * 0.1;
          if (z >= zMin && z <= zMax) {
            const dx = x - hr.pos.x;
            const dy = y - hr.pos.y;
            const clearX = hr.cardW * 0.66 + wallBaseW * 0.25;
            const clearY = hr.cardH * 0.64 + wallBaseH * 0.25;
            if (Math.abs(dx) < clearX && Math.abs(dy) < clearY) {
              const pushSign = dx === 0 ? (a % 2 === 0 ? 1 : -1) : Math.sign(dx);
              x = hr.pos.x + pushSign * (clearX + hashRange(60, 160, seed, 'wpush', a));
            }
          }
        }

        const baseOpacity = th.dark
          ? hashRange(0.66, 0.92, seed, 'wop', a)
          : hashRange(0.78, 0.96, seed, 'wop', a);

        const mat = regMat(
          new THREE.MeshBasicMaterial({
            map: wallTexPool[a % wallTexPool.length],
            transparent: true,
            opacity: baseOpacity,
            depthWrite: false,
            side: THREE.DoubleSide,
          })
        );
        const mesh = new THREE.Mesh(wallGeo, mat);
        mesh.position.set(x, y, z);
        mesh.rotation.set(pitch, yaw, roll, 'YXZ');
        mesh.scale.set(scale, scale, 1);
        mesh.renderOrder = 2;
        scene.add(mesh);

        wallRigs.push({
          mesh,
          mat,
          basePos: new THREE.Vector3(x, y, z),
          baseRot: new THREE.Euler(pitch, yaw, roll, 'YXZ'),
          phase: hashRange(0, Math.PI * 2, seed, 'wph', a),
          ampY: hashRange(12, 28, seed, 'wamp', a),
          ampRot: hashRange(0.8, 2.0, seed, 'war', a) * DEG,
          baseOpacity,
        });
      }

      // Floating atmospheric data motes along the canyon (hidden when gate === true)
      const particleCount = 130;
      const pPos = new Float32Array(particleCount * 3);
      for (let p = 0; p < particleCount; p += 1) {
        const pz = lerp(corridorStartZ * 0.8, corridorEndZ * 0.94, hash01(seed, 'pz', p));
        pPos[p * 3] = spineX(pz) + corridorHalfW * hashRange(-1.35, 1.35, seed, 'px', p);
        pPos[p * 3 + 1] = spineY(pz) + corridorHalfH * hashRange(-1.25, 1.25, seed, 'py', p);
        pPos[p * 3 + 2] = pz;
      }
      const pGeo = regGeo(new THREE.BufferGeometry());
      pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
      const pTex = regTex(api.canvasTexture(drawParticleSpriteCanvas(th)));
      const pMat = regMat(
        new THREE.PointsMaterial({
          map: pTex,
          size: Math.max(10, Math.min(24, safeW * 0.02)),
          transparent: true,
          opacity: th.dark ? 0.62 : 0.44,
          depthWrite: false,
          blending: th.dark ? THREE.AdditiveBlending : THREE.NormalBlending,
        })
      );
      const particles = new THREE.Points(pGeo, pMat);
      particles.visible = !gate;
      particles.renderOrder = 1;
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

      const introZ = firstHero.dockCam.z + zStep * 1.05;
      introStartCam.set(
        spineX(introZ) - firstHero.sideSign * corridorHalfW * 0.42,
        spineY(introZ) + corridorHalfH * 0.14,
        introZ
      );
      introCp1.set(
        lerp(introStartCam.x, firstHero.dockCam.x, 0.25) - firstHero.sideSign * safeW * 0.28,
        lerp(introStartCam.y, firstHero.dockCam.y, 0.3),
        lerp(introStartCam.z, firstHero.dockCam.z, 0.38)
      );
      introCp2.set(
        lerp(introStartCam.x, firstHero.dockCam.x, 0.85),
        lerp(introStartCam.y, firstHero.dockCam.y, 0.85),
        lerp(introStartCam.z, firstHero.dockCam.z, 0.86)
      );

      const render = (fr: number) => {
        const nCount = heroRigs.length;
        const drift = driftAt(fr, {
          seed,
          R: 1,
          start: sceneData.startF,
          fadeIn: 18,
          quiet: quietWindows,
          on: allowDrift,
        });

        let activeIndex = 0;
        let inShuttle = false;
        let shuttleU = 0;
        let shuttleFrom = 0;
        let shuttleTo = 0;
        let speedPunch = 0;
        let cornerYawRad = 0;
        let bankRollRad = 0;

        const firstArrive = heroRigs[0].node.arriveF;
        const introFrames = Math.max(10, heroRigs[0].node.flyFrames);
        const introStartF = firstArrive - introFrames;

        if (fr < firstArrive) {
          // Intro serpentine canyon dive into Node 0
          const u = clamp01((fr - introStartF) / Math.max(1, introFrames));
          const e = easeShuttle(u);
          evalCubicBezier(camPos, introStartCam, introCp1, introCp2, firstHero.dockCam, e);

          const le = easeLook(u);
          lookPos.set(
            lerp(spineX(firstHero.pos.z - zStep * 0.5), firstHero.pos.x, le),
            lerp(spineY(firstHero.pos.z - zStep * 0.5), firstHero.pos.y, le),
            lerp(firstHero.pos.z - zStep * 0.35, firstHero.pos.z, le)
          );

          activeIndex = 0;
          const turnEnv = Math.sin(Math.PI * smoothstep(0.0, 0.94, u));
          speedPunch = turnEnv * 0.92;
          const introYawDeg = sceneData.curvedPath ? 19.5 : 8;
          cornerYawRad = firstHero.sideSign * introYawDeg * DEG * turnEnv;
          bankRollRad = firstHero.sideSign * (sceneData.curvedPath ? 4.6 : 1.8) * DEG * turnEnv;
        } else {
          let resolved = false;
          for (let i = 0; i < nCount; i += 1) {
            const cur = heroRigs[i];
            const next = i < nCount - 1 ? heroRigs[i + 1] : null;
            if (!next || fr <= cur.node.departF) {
              activeIndex = i;
              camPos.copy(cur.dockCam);
              lookPos.copy(cur.pos);
              resolved = true;
              break;
            }
            if (fr < next.node.arriveF) {
              inShuttle = true;
              shuttleFrom = i;
              shuttleTo = i + 1;
              shuttleU = clamp01(
                (fr - cur.node.departF) / Math.max(1, next.node.arriveF - cur.node.departF)
              );
              const e = easeShuttle(shuttleU);

              // Carve decisively around open flank of current card into the S-curve canyon
              const bypassSign = cur.sideSign > 0 ? -1 : 1;
              const midZ = lerp(cur.pos.z, next.dockCam.z, 0.52);
              const swingX = safeW * (sceneData.curvedPath ? (isPortrait ? 0.72 : 0.88) : 0.48);
              const arcY = safeH * (sceneData.curvedPath ? 0.14 : 0.05) * (i % 2 === 0 ? 1 : -1);

              cp1.set(
                cur.pos.x + bypassSign * swingX,
                cur.pos.y + arcY,
                cur.pos.z - zStep * 0.18
              );
              cp2.set(
                lerp(spineX(midZ) + bypassSign * swingX * 0.45, next.dockCam.x, 0.62),
                lerp(spineY(midZ) - arcY * 0.35, next.dockCam.y, 0.65),
                next.dockCam.z + zStep * 0.44
              );

              evalCubicBezier(camPos, cur.dockCam, cp1, cp2, next.dockCam, e);

              const le = easeLook(shuttleU);
              lookPos.set(
                lerp(cur.pos.x, next.pos.x, le),
                lerp(cur.pos.y, next.pos.y, le),
                lerp(cur.pos.z, next.pos.z, le)
              );

              activeIndex = shuttleU < 0.46 ? i : i + 1;

              // Asymmetric cornering profile: whip hard into turn, then crisp hard brake to level
              const whipEnv = Math.sin(Math.PI * Math.pow(smoothstep(0.0, 0.94, shuttleU), 0.82));
              const brakeSettle =
                shuttleU > 0.86
                  ? Math.sin(((shuttleU - 0.86) / 0.14) * Math.PI) * -0.07
                  : 0;
              const yawMagDeg = sceneData.curvedPath
                ? hashRange(18.5, 25.5, seed, 'cyaw', i)
                : 11;
              const bankMagDeg = sceneData.curvedPath ? 5.2 : 2.2;

              speedPunch = Math.sin(Math.PI * Math.pow(shuttleU, 0.76));
              cornerYawRad = -bypassSign * yawMagDeg * DEG * (whipEnv + brakeSettle);
              bankRollRad = -bypassSign * bankMagDeg * DEG * (whipEnv + brakeSettle * 0.6);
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

        // Gentle docked camera breathing (disabled when gate === true)
        if (!gate) {
          const dockDamp = inShuttle ? 0.12 : 1.0;
          const tBreath = (fr - sceneData.startF) * 0.042;
          const env = allowDrift ? drift.env : 1;
          const breathX =
            (allowDrift ? drift.ry * dockDist * 0.032 : 0) +
            Math.sin(tBreath) * safeW * 0.015 * env;
          const breathY =
            (allowDrift ? -drift.rx * dockDist * 0.032 : 0) +
            Math.cos(tBreath * 0.82) * safeH * 0.012 * env;
          const breathZ =
            (allowDrift ? (drift.s - 1) * dockDist * 0.28 : 0) +
            Math.sin(tBreath * 0.64) * dockDist * 0.014 * env;

          camPos.x += breathX * dockDamp;
          camPos.y += breathY * dockDamp;
          camPos.z += breathZ * dockDamp;
        }

        // Dynamic wide-angle FOV speed punch (+6° during canyon acceleration)
        const targetFov = gate ? baseFov : baseFov + speedPunch * 6.0;
        if (Math.abs(camera.fov - targetFov) > 0.01) {
          camera.fov = targetFov;
          camera.updateProjectionMatrix();
        }

        camera.position.copy(camPos);
        camera.lookAt(lookPos);
        if (!gate) {
          if (Math.abs(cornerYawRad) > 0.0001) {
            camera.rotateY(cornerYawRad);
          }
          if (Math.abs(bankRollRad) > 0.0001) {
            camera.rotateZ(bankRollRad);
          }
        }

        // Update hero cards: crisp dock transition + visible ±3.5° stereo hover breathing + sheen + glow
        for (let i = 0; i < nCount; i += 1) {
          const hr = heroRigs[i];
          let focusW = 0;
          let passW = 0;

          if (i === 0 && fr < firstArrive) {
            const u = clamp01((fr - introStartF) / Math.max(1, introFrames));
            focusW = easeDock(smoothstep(0.36, 1.0, u));
          } else if (!inShuttle) {
            if (i === activeIndex) {
              focusW = 1;
            } else if (i < activeIndex) {
              passW = 1;
            }
          } else {
            if (i === shuttleFrom) {
              focusW = 1 - easeDock(smoothstep(0.0, 0.5, shuttleU));
              passW = easeDock(smoothstep(0.04, 0.8, shuttleU));
            } else if (i === shuttleTo) {
              focusW = easeDock(smoothstep(0.38, 1.0, shuttleU));
            } else if (i < shuttleFrom) {
              passW = 1;
            }
          }

          const baseRx =
            passW > 0
              ? lerp(hr.dockRot.x, hr.passRot.x, passW)
              : lerp(hr.restRot.x, hr.dockRot.x, focusW);
          const baseRy =
            passW > 0
              ? lerp(hr.dockRot.y, hr.passRot.y, passW)
              : lerp(hr.restRot.y, hr.dockRot.y, focusW);
          const baseRz =
            passW > 0
              ? lerp(hr.dockRot.z, hr.passRot.z, passW)
              : lerp(hr.restRot.z, hr.dockRot.z, focusW);

          // Clearly visible 3D stereo hover breathing when docked (±3.5° yaw + gentle pitch/roll + vertical float)
          const tCard = (fr - sceneData.startF) * 0.055 + i * 1.7;
          const liveW = !gate ? focusW : 0;
          const swayYaw = Math.sin(tCard) * 3.5 * DEG * liveW;
          const swayPitch = Math.cos(tCard * 0.78) * 1.6 * DEG * liveW;
          const swayRoll = Math.sin(tCard * 0.62) * 1.05 * DEG * liveW;
          const hoverY = Math.sin(tCard * 1.12) * hr.cardH * 0.022 * liveW;
          const hoverZ = Math.cos(tCard * 0.85) * 18 * liveW;

          hr.group.rotation.set(baseRx + swayPitch, baseRy + swayYaw, baseRz + swayRoll, 'YXZ');
          hr.group.position.set(hr.pos.x, hr.pos.y + hoverY, hr.pos.z + hoverZ);

          // Graceful depth visibility & behind-camera fade
          const relZ = hr.pos.z - camPos.z;
          const behindFade = smoothstep(90, -hr.cardW * 0.22, relZ);
          const farFade = smoothstep(-zStep * 4.2, -zStep * 1.15, relZ);
          const cardAlpha = clamp01(behindFade * (0.28 + 0.72 * farFade));
          hr.group.visible = cardAlpha > 0.02;

          hr.mainMat.opacity = cardAlpha;
          hr.backMat.opacity = cardAlpha * (th.dark ? 0.45 : 0.72);
          if (hr.imgMat) {
            hr.imgMat.opacity = cardAlpha;
          }
          if (hr.badgeBgMat) {
            hr.badgeBgMat.opacity = cardAlpha * 0.96;
          }
          if (hr.badgeImgMat) {
            hr.badgeImgMat.opacity = cardAlpha;
          }

          // Breathing edge glow
          if (!gate && sceneData.accentGlow) {
            const pulse = 0.68 + 0.32 * Math.sin((fr - sceneData.startF) * 0.11 + i);
            hr.glowMat.opacity = focusW * cardAlpha * (th.dark ? 0.96 : 0.82) * pulse;
            const gScale = 1.0 + 0.014 * Math.sin((fr - sceneData.startF) * 0.11 + i);
            hr.glowMesh.scale.set(gScale, gScale, 1);
          } else {
            hr.glowMat.opacity = 0;
          }

          // Light-world drop shadow
          if (!gate && !th.dark) {
            hr.shadowMat.opacity = cardAlpha * (0.4 + 0.32 * focusW);
          }

          // Flowing glass/paper reflection sheen sweep across card surface
          if (!gate && focusW > 0.05) {
            const sweepRaw = (fr - sceneData.startF) * 0.016 + i * 0.37;
            const sweepPhase = ((sweepRaw % 1) + 1) % 1;
            hr.sheenTex.offset.x = lerp(-0.85, 0.85, sweepPhase);
            hr.sheenTex.offset.y = lerp(-0.25, 0.25, sweepPhase);
            const sweepBell = Math.sin(Math.PI * sweepPhase);
            hr.sheenMat.opacity =
              focusW *
              cardAlpha *
              (0.14 + 0.38 * sweepBell + clamp01(Math.abs(drift.sheen)) * 0.16);
          } else {
            hr.sheenMat.opacity = 0;
          }
        }

        // Update milestone strips with distance fog attenuation
        for (let st = 0; st < stripRigs.length; st += 1) {
          const sr = stripRigs[st];
          const relZ = sr.z - camPos.z;
          const nearFade = smoothstep(-20, -baseZ * 0.28, relZ);
          const farFade = smoothstep(-zStep * 3.6, -zStep * 0.7, relZ);
          const op = sr.baseOp * nearFade * farFade;
          sr.mesh.visible = op > 0.015;
          if (sr.mesh.visible) {
            sr.mat.opacity = op;
          }
        }

        // 显化走廊立体门框的纵深渐显与近镜淡出
        for (let pt = 0; pt < portalRigs.length; pt += 1) {
          const pr = portalRigs[pt];
          const relZ = pr.z - camPos.z;
          const nearFade = smoothstep(-24, -baseZ * 0.34, relZ);
          const farFade = smoothstep(-zStep * 3.8, -zStep * 0.75, relZ);
          const op = pr.baseOp * nearFade * farFade;
          pr.mesh.visible = !gate && op > 0.015;
          if (pr.mesh.visible) {
            pr.mat.opacity = op;
          }
        }

        // Update 68~96 Canyon Wall Panels: living gentle float + distance attenuation
        for (let a = 0; a < wallRigs.length; a += 1) {
          const wr = wallRigs[a];
          const relZ = wr.basePos.z - camPos.z;
          const nearFade = smoothstep(-25, -baseZ * 0.26, relZ);
          const farFade = smoothstep(-zStep * 3.9, -zStep * 0.75, relZ);
          const alpha = wr.baseOpacity * nearFade * farFade;

          wr.mesh.visible = alpha > 0.02;
          if (!wr.mesh.visible) continue;

          wr.mat.opacity = alpha;
          if (!gate) {
            const t = (fr - sceneData.startF) * 0.03 + wr.phase;
            wr.mesh.position.set(
              wr.basePos.x + Math.cos(t * 0.65) * wr.ampY * 0.35,
              wr.basePos.y + Math.sin(t) * wr.ampY,
              wr.basePos.z + Math.sin(t * 0.52) * wr.ampY * 0.45
            );
            wr.mesh.rotation.set(
              wr.baseRot.x + Math.sin(t * 0.8) * wr.ampRot,
              wr.baseRot.y + Math.cos(t * 0.7) * wr.ampRot * 1.15,
              wr.baseRot.z,
              'YXZ'
            );
          } else {
            wr.mesh.position.copy(wr.basePos);
            wr.mesh.rotation.copy(wr.baseRot);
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
    [
      W,
      H,
      dockH,
      stageW,
      stageH,
      originX,
      originY,
      fullBleed,
      aspect,
      gate,
      seed,
      sceneData,
      th,
      quietWindows,
      allowDrift,
    ]
  );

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
          overflow: 'hidden',
          pointerEvents: 'none',
        }}
      >
        <GLStage
          id={`${s.id}:info_ocean_corridor`}
          f={f}
          w={stageW}
          h={stageH}
          three
          fonts={[`900 64px ${th.sans}`, `700 28px ${th.mono}`]}
          setup={setup}
        />
      </div>
      {headOp > 0.005 && (
        <div
          style={{
            opacity: headOp,
            pointerEvents: 'none',
            filter: th.dark
              ? 'drop-shadow(0 2px 10px rgba(0, 0, 0, 0.85))'
              : 'drop-shadow(0 2px 10px rgba(255, 255, 255, 0.92))',
          }}
        >
          <StationHead s={s} th={th} A={A} f={f} />
        </div>
      )}
    </>
  );
};

export default definePlugin<InfoOceanCorridorData>({
  id: 'info_ocean_corridor',
  View,
});
