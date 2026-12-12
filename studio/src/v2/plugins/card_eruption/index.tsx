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

export type ImgItem = { src: string; size: [number, number]; dark?: boolean };

export interface CardEruptionData {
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
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface NormalizedEruptionData {
  imgs: ImgItem[];
  core: number;
  litAt: number;
  eruptAt: number;
  settleAt: number;
  flipAt: number;
  flipDoneAt: number;
  stampHead: string;
  stampSub: string;
  searchQuery: string;
  snippets: string[];
  flip: boolean;
  floorReflect: boolean;
  totalCards: number;
  floorCards: number;
  aerialCards: number;
}

type CardShapeKey = 'portrait' | 'square' | 'landscape';

interface LoadedUserImage {
  src: string;
  img: CanvasImageSource | null;
  w: number;
  h: number;
  dark: boolean;
}

const DEG = Math.PI / 180;
const easeOutCubic = Easing.out(Easing.cubic);
const easeOutQuint = Easing.out(Easing.poly(5));
const easeInOutCubic = Easing.inOut(Easing.cubic);
const easeFlip = Easing.bezier(0.22, 0.04, 0.14, 1.0);
const easeBurst = Easing.bezier(0.14, 0.88, 0.22, 1.0);
const easeFovKick = Easing.out(Easing.quad);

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
  return `rgba(${r}, ${g}, ${b}, ${clamp01(alpha).toFixed(4)})`;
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

function createRoundedShape(T: typeof THREE, w: number, h: number, r: number): THREE.Shape {
  const s = new T.Shape();
  const hw = w * 0.5;
  const hh = h * 0.5;
  const rr = Math.min(r, hw * 0.9, hh * 0.9);
  s.moveTo(-hw + rr, -hh);
  s.lineTo(hw - rr, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + rr);
  s.lineTo(hw, hh - rr);
  s.quadraticCurveTo(hw, hh, hw - rr, hh);
  s.lineTo(-hw + rr, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - rr);
  s.lineTo(-hw, -hh + rr);
  s.quadraticCurveTo(-hw, -hh, -hw + rr, -hh);
  return s;
}

function tokenizeMixedText(text: string): string[] {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim();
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

function countCjkChars(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) n += 1;
  }
  return n;
}

/**
 * Balanced stamp headline / subtitle fitter that strictly bans orphan single-character line breaks.
 * - <= 5 CJK chars (or <= 7 short chars): ALWAYS forced to 1 centered line, scaled cleanly to fit maxWidth.
 * - Longer strings: tries 1 line down to minSingleSize; otherwise splits evenly near midpoint (min 2 chars/line).
 */
function fitBalancedStampText(
  c: CanvasRenderingContext2D,
  rawText: string,
  maxWidth: number,
  maxSize: number,
  minSize: number,
  weight: string,
  family: string,
  forceSingleMaxCjk: number
): { fontSize: number; lines: string[] } {
  const text = (rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return { fontSize: Math.round(minSize), lines: [] };

  const compact = text.replace(/\s+/g, '');
  const cjkCount = countCjkChars(compact);
  const mustSingle =
    (cjkCount > 0 && compact.length <= forceSingleMaxCjk) || compact.length <= 5;

  const measureSingleFit = (str: string, startSz: number, floorSz: number): number => {
    let sz = startSz;
    while (sz > floorSz) {
      c.font = `${weight} ${Math.round(sz)}px ${family}`;
      if (c.measureText(str).width <= maxWidth) return Math.round(sz);
      sz -= 2;
    }
    return Math.round(floorSz);
  };

  if (mustSingle) {
    const sz = measureSingleFit(text, maxSize, Math.max(14, minSize * 0.62));
    return { fontSize: sz, lines: [text] };
  }

  // Try single line first if it remains visually strong
  c.font = `${weight} ${Math.round(maxSize)}px ${family}`;
  if (c.measureText(text).width <= maxWidth) {
    return { fontSize: Math.round(maxSize), lines: [text] };
  }
  const singleThreshold = Math.max(minSize, maxSize * 0.68);
  const singleSz = measureSingleFit(text, maxSize, singleThreshold);
  c.font = `${weight} ${singleSz}px ${family}`;
  if (c.measureText(text).width <= maxWidth) {
    return { fontSize: singleSz, lines: [text] };
  }

  // Balanced 2-line split: evaluate split candidates so neither line is an orphan 1-char tail
  const tokens = tokenizeMixedText(text);
  let bestPair: [string, string] = [text, ''];
  if (tokens.length >= 4) {
    let bestScore = Infinity;
    c.font = `${weight} ${Math.round(maxSize * 0.72)}px ${family}`;
    for (let k = 2; k <= tokens.length - 2; k += 1) {
      const left = tokens.slice(0, k).join('').trim();
      const right = tokens.slice(k).join('').trim();
      if (!left || !right) continue;
      if (left.replace(/\s+/g, '').length < 2 || right.replace(/\s+/g, '').length < 2) continue;
      const lw = c.measureText(left).width;
      const rw = c.measureText(right).width;
      const score = Math.max(lw, rw) + Math.abs(lw - rw) * 0.45;
      if (score < bestScore) {
        bestScore = score;
        bestPair = [left, right];
      }
    }
  }

  if (!bestPair[1]) {
    const sz = measureSingleFit(text, maxSize, Math.max(14, minSize * 0.6));
    return { fontSize: sz, lines: [text] };
  }

  let sz = Math.round(maxSize * 0.84);
  while (sz > minSize) {
    c.font = `${weight} ${sz}px ${family}`;
    if (
      c.measureText(bestPair[0]).width <= maxWidth &&
      c.measureText(bestPair[1]).width <= maxWidth
    ) {
      return { fontSize: sz, lines: [bestPair[0], bestPair[1]] };
    }
    sz -= 2;
  }

  c.font = `${weight} ${Math.round(minSize)}px ${family}`;
  const trimLine = (line: string) => {
    let out = line;
    while (out.length > 2 && c.measureText(`${out}…`).width > maxWidth) {
      out = out.slice(0, -1);
    }
    return c.measureText(line).width <= maxWidth ? line : `${out}…`;
  };
  return {
    fontSize: Math.round(minSize),
    lines: [trimLine(bestPair[0]), trimLine(bestPair[1])],
  };
}

function normalizeData(
  d: CardEruptionData | undefined,
  s: { f0: number; f1: number; t0: number; t1: number; title?: string; kicker?: string; sub?: string },
  pluginOpts?: Record<string, any>
): NormalizedEruptionData {
  const raw = d ?? {};
  const opts = pluginOpts ?? {};
  const span = Math.max(60, s.f1 - s.f0);

  const litAt = Number.isFinite(raw.litAt) ? Math.round(raw.litAt as number) : s.f0 + 4;
  const eruptAt = Number.isFinite(raw.eruptAt)
    ? Math.round(raw.eruptAt as number)
    : Math.round(s.f0 + Math.min(34, span * 0.24));
  const settleAt = Number.isFinite(raw.settleAt)
    ? Math.round(raw.settleAt as number)
    : Math.round(eruptAt + Math.max(22, Math.min(40, span * 0.24)));
  const flipAt = Number.isFinite(raw.flipAt)
    ? Math.round(raw.flipAt as number)
    : Math.round(settleAt + Math.max(8, Math.min(18, span * 0.1)));
  const flipDoneAt = Number.isFinite(raw.flipDoneAt)
    ? Math.round(raw.flipDoneAt as number)
    : Math.min(s.f1 - 8, Math.round(flipAt + Math.max(24, Math.min(44, span * 0.26))));

  const imgs: ImgItem[] = Array.isArray(raw.imgs)
    ? raw.imgs
        .filter((it) => it && typeof it.src === 'string' && it.src.length > 0)
        .map((it) => ({
          src: it.src,
          size:
            Array.isArray(it.size) && it.size[0] > 0 && it.size[1] > 0
              ? [it.size[0], it.size[1]]
              : [16, 9],
          dark: Boolean(it.dark),
        }))
    : [];

  const core =
    imgs.length > 0 && Number.isFinite(raw.core)
      ? Math.max(0, Math.min(imgs.length - 1, Math.round(raw.core as number)))
      : 0;

  const stampHead = (raw.stampHead || s.title || 'CORE').trim();
  const stampSub = (raw.stampSub || s.sub || '').trim();
  const searchQuery = (raw.searchQuery || s.title || stampHead || 'TRENDING').trim();
  const rawSnippets = Array.isArray(raw.snippets)
    ? raw.snippets.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  const snippets =
    rawSnippets.length > 0
      ? rawSnippets
      : [
          searchQuery,
          stampHead,
          stampSub || '核心趋势爆发',
          '算力与资本加速共振',
          '全网热议指数飙升',
          '格局重塑临界点已至',
        ].filter(Boolean);

  const flip = opts.flip !== false;
  const floorReflect = opts.floorReflect !== false;

  // Card count scaling: default 84; if backend sends 48..76, auto-scale into lush 82..96 density
  const rawCardCount = Number(opts.cardCount);
  let totalCards: number;
  if (!Number.isFinite(rawCardCount)) {
    totalCards = 88;
  } else if (rawCardCount < 78) {
    const clampedIn = Math.max(48, rawCardCount);
    totalCards = Math.round(lerp(84, 94, (clampedIn - 48) / 30));
  } else {
    totalCards = Math.max(84, Math.min(96, Math.round(rawCardCount)));
  }

  const floorCards = floorReflect ? Math.max(12, Math.min(16, Math.round(totalCards * 0.165))) : 0;
  const aerialCards = Math.max(68, totalCards - floorCards);

  return {
    imgs,
    core,
    litAt,
    eruptAt: Math.max(litAt + 6, eruptAt),
    settleAt: Math.max(eruptAt + 14, settleAt),
    flipAt: Math.max(settleAt + 2, flipAt),
    flipDoneAt: Math.max(flipAt + 14, flipDoneAt),
    stampHead,
    stampSub,
    searchQuery,
    snippets,
    flip,
    floorReflect,
    totalCards: aerialCards + floorCards,
    floorCards,
    aerialCards,
  };
}

function makeBlurredCanvas(source: HTMLCanvasElement, blurPx = 7): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = source.width;
  out.height = source.height;
  const c = out.getContext('2d')!;
  c.clearRect(0, 0, out.width, out.height);

  // Two-stage blur: downscale-upscale soft pass + native canvas filter for consistent headless Chromium bokeh/motion blur
  const smallW = Math.max(48, Math.round(source.width * 0.24));
  const smallH = Math.max(48, Math.round(source.height * 0.24));
  const tmp = document.createElement('canvas');
  tmp.width = smallW;
  tmp.height = smallH;
  const tc = tmp.getContext('2d')!;
  tc.imageSmoothingEnabled = true;
  tc.imageSmoothingQuality = 'high';
  tc.drawImage(source, 0, 0, smallW, smallH);

  c.save();
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  if ('filter' in c) {
    c.filter = `blur(${blurPx}px)`;
  }
  // Slight directional smear blend to evoke cinema motion blur
  c.globalAlpha = 0.86;
  c.drawImage(tmp, -8, -4, out.width + 16, out.height + 8);
  c.globalAlpha = 0.42;
  c.drawImage(tmp, 8, 4, out.width - 16, out.height - 8);
  c.restore();
  return out;
}

function drawPhoneScreenCanvas(
  data: NormalizedEruptionData,
  coreImg: LoadedUserImage | null,
  th: World
): HTMLCanvasElement {
  const w = 540;
  const h = Math.round(540 * 1.95); // Locked 1 : 1.95 smartphone screen canvas
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;

  const r = 46;
  c.clearRect(0, 0, w, h);
  c.save();
  roundedRectPath(c, 0, 0, w, h, r);
  c.clip();

  // Sleek dark-charcoal studio app shell (zero stark white void)
  const bg = c.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#101219');
  bg.addColorStop(0.45, '#141720');
  bg.addColorStop(1, '#0b0d13');
  c.fillStyle = bg;
  c.fillRect(0, 0, w, h);

  // Subtle top accent ambient halo inside phone UI
  const halo = c.createRadialGradient(w * 0.5, 90, 10, w * 0.5, 110, w * 0.72);
  halo.addColorStop(0, rgba(th.accent, 0.24));
  halo.addColorStop(1, rgba(th.accent, 0));
  c.fillStyle = halo;
  c.fillRect(0, 0, w, 340);

  // Status bar + Dynamic Island
  c.fillStyle = '#050608';
  roundedRectPath(c, w * 0.5 - 66, 18, 132, 30, 15);
  c.fill();
  c.beginPath();
  c.arc(w * 0.5 + 38, 33, 5.5, 0, Math.PI * 2);
  c.fillStyle = '#1b263b';
  c.fill();

  c.font = `700 20px ${th.mono}`;
  c.fillStyle = 'rgba(245, 247, 252, 0.88)';
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText('9:41', 34, 34);

  c.textAlign = 'right';
  c.fillText('5G', w - 76, 34);
  roundedRectPath(c, w - 66, 25, 32, 16, 4);
  c.strokeStyle = 'rgba(245, 247, 252, 0.75)';
  c.lineWidth = 2;
  c.stroke();
  roundedRectPath(c, w - 63, 28, 23, 10, 2);
  c.fillStyle = '#f2d388';
  c.fill();

  // Compact Search Bar
  const pad = 26;
  const searchY = 66;
  const searchH = 54;
  roundedRectPath(c, pad, searchY, w - pad * 2, searchH, 27);
  c.fillStyle = 'rgba(255, 255, 255, 0.1)';
  c.fill();
  c.strokeStyle = rgba(th.accent, 0.55);
  c.lineWidth = 2;
  c.stroke();

  // Magnifier icon
  c.strokeStyle = '#f2d388';
  c.lineWidth = 3;
  c.beginPath();
  c.arc(pad + 28, searchY + searchH * 0.5 - 2, 8.5, 0, Math.PI * 2);
  c.moveTo(pad + 34, searchY + searchH * 0.5 + 4);
  c.lineTo(pad + 40, searchY + searchH * 0.5 + 10);
  c.stroke();

  c.font = `700 22px ${th.sans}`;
  c.fillStyle = '#f7f8fc';
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  const qLine = wrapMixedLines(c, data.searchQuery, w - pad * 2 - 120, 1)[0] || data.searchQuery;
  c.fillText(qLine, pad + 52, searchY + searchH * 0.52);

  // Live pill inside search bar
  roundedRectPath(c, w - pad - 66, searchY + 12, 54, 30, 15);
  c.fillStyle = th.accent;
  c.fill();
  c.font = `900 15px ${th.mono}`;
  c.fillStyle = th.onAccent;
  c.textAlign = 'center';
  c.fillText('HOT', w - pad - 39, searchY + 28);

  // Category quick pills
  const pillsY = searchY + searchH + 14;
  const pillLabels = ['综合热点', '深度解读', '实时资讯', '趋势'];
  let px = pad;
  c.font = `700 17px ${th.sans}`;
  for (let p = 0; p < pillLabels.length; p += 1) {
    const pw = Math.ceil(c.measureText(pillLabels[p]).width) + 26;
    if (px + pw > w - pad) break;
    roundedRectPath(c, px, pillsY, pw, 32, 16);
    c.fillStyle = p === 0 ? rgba(th.accent, 0.9) : 'rgba(255, 255, 255, 0.08)';
    c.fill();
    c.fillStyle = p === 0 ? th.onAccent : 'rgba(236, 240, 248, 0.78)';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(pillLabels[p], px + pw * 0.5, pillsY + 17);
    px += pw + 10;
  }

  // Hero Media Stage: ZERO-CROP containIn Core User Image
  const mediaY = pillsY + 46;
  const mediaH = 446;
  const mediaW = w - pad * 2;
  roundedRectPath(c, pad, mediaY, mediaW, mediaH, 22);
  const stageGrad = c.createLinearGradient(pad, mediaY, pad + mediaW, mediaY + mediaH);
  stageGrad.addColorStop(0, '#1a1d28');
  stageGrad.addColorStop(1, '#0d0f16');
  c.fillStyle = stageGrad;
  c.fill();
  c.strokeStyle = 'rgba(242, 211, 136, 0.42)';
  c.lineWidth = 2.5;
  c.stroke();

  if (coreImg && coreImg.img) {
    const inset = 12;
    const fit = containIn(
      { x: pad + inset, y: mediaY + inset, w: mediaW - inset * 2, h: mediaH - inset * 2 },
      [coreImg.w, coreImg.h]
    );
    c.save();
    roundedRectPath(c, fit.x, fit.y, fit.w, fit.h, 14);
    c.clip();
    try {
      c.drawImage(coreImg.img, fit.x, fit.y, fit.w, fit.h);
    } catch {
      // Fallback already painted below
    }
    c.restore();

    // Precision gold frame around contained core photo
    roundedRectPath(c, fit.x, fit.y, fit.w, fit.h, 14);
    c.strokeStyle = 'rgba(242, 211, 136, 0.65)';
    c.lineWidth = 2;
    c.stroke();
  } else {
    // Bold visual poster fallback inside phone when no user image is supplied
    const fbGrad = c.createLinearGradient(pad, mediaY, pad + mediaW, mediaY + mediaH);
    fbGrad.addColorStop(0, mixCss(th.accent, '#14060c', 0.35, 1));
    fbGrad.addColorStop(1, '#120810');
    c.save();
    roundedRectPath(c, pad + 8, mediaY + 8, mediaW - 16, mediaH - 16, 16);
    c.fillStyle = fbGrad;
    c.fill();
    const fitH = fitBalancedStampText(
      c,
      data.stampHead,
      mediaW - 64,
      74,
      36,
      '900',
      th.sans,
      5
    );
    c.font = `900 ${fitH.fontSize}px ${th.sans}`;
    c.fillStyle = '#fff5e0';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const lh = fitH.fontSize * 1.18;
    const sy = mediaY + mediaH * 0.5 - ((fitH.lines.length - 1) * lh) * 0.5;
    for (let i = 0; i < fitH.lines.length; i += 1) {
      c.fillText(fitH.lines[i], w * 0.5, sy + i * lh);
    }
    c.restore();
  }

  // Subtle corner overlay badge on media window
  roundedRectPath(c, pad + 18, mediaY + 18, 92, 30, 8);
  c.fillStyle = 'rgba(10, 10, 16, 0.78)';
  c.fill();
  c.font = `700 15px ${th.mono}`;
  c.fillStyle = '#f2d388';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText('FOCUS 01', pad + 64, mediaY + 34);

  // Compact Mini Information Stream filling the lower half of the phone screen
  const feedTop = mediaY + mediaH + 18;
  const feedAvailH = h - feedTop - 34;
  const rowCount = 3;
  const rowGap = 12;
  const rowH = Math.floor((feedAvailH - rowGap * (rowCount - 1)) / rowCount);
  const chipPalette = [th.accent, '#d49b38', '#1d8f6e'];

  for (let rIdx = 0; rIdx < rowCount; rIdx += 1) {
    const ry = feedTop + rIdx * (rowH + rowGap);
    roundedRectPath(c, pad, ry, mediaW, rowH, 16);
    c.fillStyle = rIdx === 0 ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.06)';
    c.fill();
    c.strokeStyle = rIdx === 0 ? rgba(th.accent, 0.48) : 'rgba(255, 255, 255, 0.1)';
    c.lineWidth = 1.5;
    c.stroke();

    // Colored rank badge / mini thumbnail block
    const thumbSize = Math.max(46, rowH - 22);
    roundedRectPath(c, pad + 12, ry + 11, thumbSize, thumbSize, 12);
    const thumbGrad = c.createLinearGradient(pad + 12, ry + 11, pad + 12 + thumbSize, ry + 11 + thumbSize);
    thumbGrad.addColorStop(0, chipPalette[rIdx % chipPalette.length]);
    thumbGrad.addColorStop(1, mixCss(chipPalette[rIdx % chipPalette.length], '#0a0a10', 0.45, 1));
    c.fillStyle = thumbGrad;
    c.fill();

    c.font = `900 28px ${th.mono}`;
    c.fillStyle = '#ffffff';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(String(rIdx + 1), pad + 12 + thumbSize * 0.5, ry + 11 + thumbSize * 0.52);

    // Compact headline + metadata
    const tx = pad + 24 + thumbSize;
    const tw = mediaW - thumbSize - 38;
    const snip = data.snippets[rIdx % data.snippets.length] || data.searchQuery;
    c.font = `700 21px ${th.sans}`;
    c.fillStyle = '#f3f5fa';
    c.textAlign = 'left';
    c.textBaseline = 'top';
    const lines = wrapMixedLines(c, snip, tw, 2);
    for (let li = 0; li < lines.length; li += 1) {
      c.fillText(lines[li], tx, ry + 13 + li * 26);
    }

    c.font = `700 14px ${th.mono}`;
    c.fillStyle = rIdx === 0 ? '#f2d388' : 'rgba(210, 218, 232, 0.65)';
    c.textBaseline = 'bottom';
    const heat = 980 - rIdx * 173;
    c.fillText(`HOT ${heat}W  //  LIVE STREAM`, tx, ry + rowH - 11);
  }

  // Home indicator bar
  roundedRectPath(c, w * 0.5 - 78, h - 18, 156, 6, 3);
  c.fillStyle = 'rgba(255, 255, 255, 0.48)';
  c.fill();

  c.restore();

  // Inner glass rim
  roundedRectPath(c, 2, 2, w - 4, h - 4, r);
  c.strokeStyle = 'rgba(255, 236, 198, 0.28)';
  c.lineWidth = 4;
  c.stroke();

  return canvas;
}

function drawPhoneReflectionCanvas(th: World): HTMLCanvasElement {
  const w = 512;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  // Soft stretched glossy mirror reflection of the illuminated phone + crimson glow aura on the dark floor
  const aura = c.createRadialGradient(w * 0.5, h * 0.34, 14, w * 0.5, h * 0.44, w * 0.46);
  aura.addColorStop(0, mixCss('#c41c38', th.accent, 0.3, 0.55));
  aura.addColorStop(0.45, mixCss('#6c0c1e', th.accent, 0.25, 0.24));
  aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  c.fillStyle = aura;
  c.fillRect(0, 0, w, h);

  // Blurred vertical silhouette reflection of the phone screen
  const rw = w * 0.36;
  const rh = h * 0.72;
  const rx = (w - rw) * 0.5;
  const ry = h * 0.14;
  c.save();
  if ('filter' in c) {
    c.filter = 'blur(12px)';
  }
  const refGrad = c.createLinearGradient(0, ry, 0, ry + rh);
  refGrad.addColorStop(0, 'rgba(246, 224, 186, 0.42)');
  refGrad.addColorStop(0.28, mixCss(th.accent, '#d43a50', 0.5, 0.28));
  refGrad.addColorStop(0.68, 'rgba(110, 20, 38, 0.12)');
  refGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  roundedRectPath(c, rx, ry, rw, rh, 28);
  c.fillStyle = refGrad;
  c.fill();
  c.restore();

  return canvas;
}

function drawFloorPoolCanvas(th: World): HTMLCanvasElement {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const c = canvas.getContext('2d')!;

  const cx = size * 0.5;
  const cy = size * 0.5;

  // Deep obsidian base fading to transparent at far edges so floor dissolves seamlessly into studio abyss
  const baseGrad = c.createRadialGradient(cx, cy, 24, cx, cy, size * 0.5);
  baseGrad.addColorStop(0.0, mixCss('#3c0915', th.accent, 0.22, 0.96));
  baseGrad.addColorStop(0.24, mixCss('#21050c', th.accent, 0.16, 0.92));
  baseGrad.addColorStop(0.54, '#0c0508');
  baseGrad.addColorStop(0.84, 'rgba(6, 4, 7, 0.72)');
  baseGrad.addColorStop(1.0, 'rgba(5, 4, 7, 0)');
  c.fillStyle = baseGrad;
  c.fillRect(0, 0, size, size);

  // Hot crimson-gold studio spotlight pool right beneath the phone
  const poolGrad = c.createRadialGradient(cx, cy, 10, cx, cy, size * 0.34);
  poolGrad.addColorStop(0.0, mixCss('#d92c46', th.accent, 0.28, 0.52));
  poolGrad.addColorStop(0.35, mixCss('#8f1126', th.accent, 0.24, 0.26));
  poolGrad.addColorStop(0.75, 'rgba(54, 8, 18, 0.06)');
  poolGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
  c.fillStyle = poolGrad;
  c.fillRect(0, 0, size, size);

  // Subtle glossy studio architectural rings on the floor
  c.strokeStyle = 'rgba(232, 196, 122, 0.12)';
  c.lineWidth = 2;
  for (let r = 120; r <= 420; r += 95) {
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.stroke();
  }

  // Fine radial floor reflections
  c.strokeStyle = 'rgba(255, 168, 182, 0.05)';
  c.lineWidth = 1.5;
  for (let k = 0; k < 24; k += 1) {
    const ang = (k / 24) * Math.PI * 2;
    c.beginPath();
    c.moveTo(cx + Math.cos(ang) * 70, cy + Math.sin(ang) * 70);
    c.lineTo(cx + Math.cos(ang) * 440, cy + Math.sin(ang) * 440);
    c.stroke();
  }

  return canvas;
}

function drawAssimilatedBackCanvas(
  head: string,
  sub: string,
  th: World,
  variant: number,
  w: number,
  h: number,
  isMasterPhone = false
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const r = Math.round(Math.min(w, h) * (isMasterPhone ? 0.08 : 0.055));

  // 3 subtle dark wine-crimson / obsidian-ruby cinematic variations
  const crimsonStops: [string, string, string][] = [
    [mixCss('#4a0a18', th.accent, 0.16, 1), '#21040b', '#0f0206'],
    [mixCss('#370713', th.accent, 0.22, 1), '#180309', '#0b0104'],
    [mixCss('#550d1e', th.accent2, 0.12, 1), '#280610', '#120207'],
  ];
  const [c0, c1, c2] = crimsonStops[variant % crimsonStops.length];
  const goldBright = mixCss('#f0cf85', th.accent2, 0.18, 1);
  const goldDeep = mixCss('#b5893e', th.accent, 0.16, 1);

  roundedRectPath(c, 4, 4, w - 8, h - 8, r);
  const bg = c.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, c0);
  bg.addColorStop(0.55, c1);
  bg.addColorStop(1, c2);
  c.fillStyle = bg;
  c.fill();

  c.save();
  roundedRectPath(c, 4, 4, w - 8, h - 8, r);
  c.clip();

  // Inner radial ruby core glow
  const glow = c.createRadialGradient(w * 0.5, h * 0.46, 10, w * 0.5, h * 0.48, Math.max(w, h) * 0.62);
  glow.addColorStop(0, mixCss('#b81d38', th.accent, 0.22, isMasterPhone ? 0.42 : 0.3));
  glow.addColorStop(0.55, 'rgba(92, 10, 26, 0.12)');
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  c.fillStyle = glow;
  c.fillRect(0, 0, w, h);

  // Subtle diagonal glass specular sheen on top-left corner
  const sheen = c.createLinearGradient(0, 0, w * 0.72, h * 0.58);
  sheen.addColorStop(0, 'rgba(255, 240, 210, 0.16)');
  sheen.addColorStop(0.36, 'rgba(255, 232, 186, 0.05)');
  sheen.addColorStop(0.52, 'rgba(255, 232, 186, 0)');
  sheen.addColorStop(1, 'rgba(255, 232, 186, 0)');
  c.fillStyle = sheen;
  c.fillRect(0, 0, w, h);

  // Fine architectural metallic double-border
  const m1 = Math.round(Math.min(w, h) * 0.042);
  const m2 = m1 + Math.round(Math.min(w, h) * 0.022);

  const frameGrad = c.createLinearGradient(0, 0, w, h);
  frameGrad.addColorStop(0, goldBright);
  frameGrad.addColorStop(0.5, goldDeep);
  frameGrad.addColorStop(1, goldBright);

  roundedRectPath(c, m1, m1, w - m1 * 2, h - m1 * 2, Math.max(6, r - 8));
  c.strokeStyle = frameGrad;
  c.lineWidth = isMasterPhone ? 4 : 3.2;
  c.stroke();

  roundedRectPath(c, m2, m2, w - m2 * 2, h - m2 * 2, Math.max(4, r - 14));
  c.strokeStyle = rgba(goldBright, 0.45);
  c.lineWidth = 1.4;
  c.stroke();

  // Four precision gold corner accents
  const cornerPts: [number, number][] = [
    [m2, m2],
    [w - m2, m2],
    [w - m2, h - m2],
    [m2, h - m2],
  ];
  c.fillStyle = goldBright;
  for (const [cx, cy] of cornerPts) {
    c.beginPath();
    c.moveTo(cx, cy - 5);
    c.lineTo(cx + 5, cy);
    c.lineTo(cx, cy + 5);
    c.lineTo(cx - 5, cy);
    c.closePath();
    c.fill();
  }

  // Refined antique gold quotation marks top-left & bottom-right
  const quoteSz = Math.round(Math.min(w, h) * (isMasterPhone ? 0.16 : 0.18));
  c.font = `900 ${quoteSz}px ${th.sans}`;
  c.fillStyle = rgba(goldBright, 0.34);
  c.textAlign = 'left';
  c.textBaseline = 'top';
  c.fillText('“', m2 + 12, m2 + 4);

  c.textAlign = 'right';
  c.textBaseline = 'bottom';
  c.fillText('”', w - m2 - 12, h - m2 + 8);

  // Subtle top diamond emblem line
  const topOrnY = m2 + Math.round(h * 0.09);
  c.strokeStyle = rgba(goldBright, 0.35);
  c.lineWidth = 1.5;
  c.beginPath();
  c.moveTo(w * 0.28, topOrnY);
  c.lineTo(w * 0.46, topOrnY);
  c.moveTo(w * 0.54, topOrnY);
  c.lineTo(w * 0.72, topOrnY);
  c.stroke();
  c.fillStyle = goldBright;
  c.beginPath();
  c.moveTo(w * 0.5, topOrnY - 5);
  c.lineTo(w * 0.5 + 5, topOrnY);
  c.lineTo(w * 0.5, topOrnY + 5);
  c.lineTo(w * 0.5 - 5, topOrnY);
  c.closePath();
  c.fill();

  // Headline (STRICTLY NO ORPHAN SINGLE-CHARACTER LINE BREAKS!)
  const textPadX = m2 + Math.round(w * 0.085);
  const maxTextW = Math.max(80, w - textPadX * 2);
  const hasSub = sub.trim().length > 0;

  const headMaxSz = Math.round(Math.min(w * 0.24, h * (hasSub ? 0.22 : 0.28)));
  const headMinSz = Math.round(Math.min(w * 0.09, h * 0.085));
  const headFit = fitBalancedStampText(
    c,
    head,
    maxTextW,
    headMaxSz,
    headMinSz,
    '900',
    th.sans,
    5
  );

  const subMaxSz = Math.round(Math.min(w * 0.085, h * 0.075));
  const subMinSz = Math.round(Math.min(w * 0.048, h * 0.044));
  const subFit = hasSub
    ? fitBalancedStampText(c, sub, maxTextW * 0.94, subMaxSz, subMinSz, '700', th.sans, 6)
    : { fontSize: 0, lines: [] };

  const headLH = Math.round(headFit.fontSize * 1.16);
  const subLH = Math.round(subFit.fontSize * 1.32);
  const gapBetween = hasSub ? Math.round(h * 0.048) : 0;
  const totalBlockH =
    headFit.lines.length * headLH + gapBetween + subFit.lines.length * subLH;
  let curY = (h - totalBlockH) * 0.5 + Math.round(h * 0.01);

  // Subtle metallic gold text shadow + luminous champagne-ivory fill
  c.font = `900 ${headFit.fontSize}px ${th.sans}`;
  c.textAlign = 'center';
  c.textBaseline = 'top';
  for (let i = 0; i < headFit.lines.length; i += 1) {
    const ly = curY + i * headLH;
    c.fillStyle = 'rgba(0, 0, 0, 0.55)';
    c.fillText(headFit.lines[i], w * 0.5 + 3, ly + 4);
    const txtGrad = c.createLinearGradient(0, ly, 0, ly + headFit.fontSize);
    txtGrad.addColorStop(0, '#fff7e4');
    txtGrad.addColorStop(0.6, '#f6dca0');
    txtGrad.addColorStop(1, '#d8aa54');
    c.fillStyle = txtGrad;
    c.fillText(headFit.lines[i], w * 0.5, ly);
  }

  curY += headFit.lines.length * headLH;

  if (hasSub && subFit.lines.length > 0) {
    // Thin gold hairline rule between head and sub
    const ruleY = curY + Math.round(gapBetween * 0.42);
    c.strokeStyle = rgba(goldBright, 0.52);
    c.lineWidth = 1.6;
    c.beginPath();
    c.moveTo(w * 0.36, ruleY);
    c.lineTo(w * 0.64, ruleY);
    c.stroke();

    curY += gapBetween;
    c.font = `700 ${subFit.fontSize}px ${th.sans}`;
    c.fillStyle = rgba('#f8e8c8', 0.88);
    for (let i = 0; i < subFit.lines.length; i += 1) {
      c.fillText(subFit.lines[i], w * 0.5, curY + i * subLH);
    }
  }

  c.restore();

  // Outer crisp glowing rim
  roundedRectPath(c, 4, 4, w - 8, h - 8, r);
  c.strokeStyle = rgba(goldBright, isMasterPhone ? 0.92 : 0.78);
  c.lineWidth = isMasterPhone ? 5 : 3.5;
  c.stroke();

  return canvas;
}

function drawFrontEditorialCardCanvas(
  styleIndex: number,
  shape: CardShapeKey,
  data: NormalizedEruptionData,
  th: World,
  seed: string
): HTMLCanvasElement {
  const w = shape === 'landscape' ? 640 : 512;
  const h = shape === 'portrait' ? 680 : shape === 'square' ? 512 : 440;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const r = 24;
  const pad = Math.round(w * 0.068);
  const styleGroup = styleIndex % 3; // 0: Style A (Black+Gold Viral Cover), 1: Style B (Saturated Color Data Card), 2: Style C (Real Hot-Search/Feed Card)
  const mainSnip = data.snippets[styleIndex % data.snippets.length] || data.searchQuery;
  const subSnip = data.snippets[(styleIndex + 1) % data.snippets.length] || data.stampHead;
  const thirdSnip = data.snippets[(styleIndex + 2) % data.snippets.length] || data.searchQuery;

  roundedRectPath(c, 3, 3, w - 6, h - 6, r);
  c.save();
  c.clip();

  if (styleGroup === 0) {
    // STYLE A: Black + Blazing Gold / Accent Viral AI & Finance Cover Card
    const bg = c.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#121319');
    bg.addColorStop(0.6, '#090a0f');
    bg.addColorStop(1, '#1a120a');
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);

    const accentGold = styleIndex % 2 === 0 ? '#f6c844' : th.accent;
    const glow = c.createRadialGradient(w * 0.84, h * 0.2, 10, w * 0.84, h * 0.2, w * 0.72);
    glow.addColorStop(0, rgba(accentGold, 0.34));
    glow.addColorStop(1, rgba(accentGold, 0));
    c.fillStyle = glow;
    c.fillRect(0, 0, w, h);

    // Architectural bold top band
    c.fillStyle = accentGold;
    c.fillRect(0, 0, w, 12);

    // Corner badge
    const badgeH = 40;
    const tagStr = styleIndex % 2 === 0 ? 'BREAKING // AI' : 'HOT SIGNAL';
    c.font = `900 20px ${th.mono}`;
    const bw = Math.ceil(c.measureText(tagStr).width) + 32;
    roundedRectPath(c, pad, pad + 6, bw, badgeH, 8);
    c.fillStyle = accentGold;
    c.fill();
    c.fillStyle = '#0a0a0e';
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(tagStr, pad + 16, pad + 6 + badgeH * 0.52);

    // Rising trend arrow graphic in top-right
    c.save();
    const ax = w - pad - 44;
    const ay = pad + 42;
    c.strokeStyle = accentGold;
    c.lineWidth = 7;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(ax - 34, ay + 24);
    c.lineTo(ax - 8, ay + 2);
    c.lineTo(ax + 4, ay + 12);
    c.lineTo(ax + 30, ay - 20);
    c.moveTo(ax + 8, ay - 20);
    c.lineTo(ax + 30, ay - 20);
    c.lineTo(ax + 30, ay + 2);
    c.stroke();
    c.restore();

    // Giant punchy cover headline
    const innerW = w - pad * 2;
    const headBase = Math.round(w * (shape === 'portrait' ? 0.138 : 0.118));
    let sz = headBase;
    let lines: string[] = [];
    while (sz >= 32) {
      c.font = `900 ${sz}px ${th.sans}`;
      lines = wrapMixedLines(c, mainSnip, innerW, shape === 'landscape' ? 2 : 3);
      if (lines.length <= (shape === 'landscape' ? 2 : 3) && !lines[lines.length - 1]?.endsWith('…')) break;
      sz -= 4;
    }
    const lh = Math.round(sz * 1.18);
    const startY = pad + badgeH + Math.round(h * 0.085);
    c.font = `900 ${sz}px ${th.sans}`;
    c.textAlign = 'left';
    c.textBaseline = 'top';
    for (let i = 0; i < lines.length; i += 1) {
      c.fillStyle = i === 0 ? accentGold : '#f8f9fc';
      c.fillText(lines[i], pad, startY + i * lh);
    }

    // Sub-banner & mini sparkline footer
    const footY = h - pad - 76;
    roundedRectPath(c, pad, footY, innerW, 72, 12);
    c.fillStyle = 'rgba(255, 255, 255, 0.07)';
    c.fill();
    c.strokeStyle = rgba(accentGold, 0.42);
    c.lineWidth = 2;
    c.stroke();

    c.font = `700 21px ${th.sans}`;
    c.fillStyle = 'rgba(244, 246, 252, 0.9)';
    c.textBaseline = 'middle';
    const subL = wrapMixedLines(c, subSnip, innerW - 140, 1)[0] || subSnip;
    c.fillText(subL, pad + 18, footY + 36);

    const pctVal = Math.round(hashRange(128, 486, seed, 'apct', styleIndex));
    c.font = `900 24px ${th.mono}`;
    c.fillStyle = accentGold;
    c.textAlign = 'right';
    c.fillText(`+${pctVal}%`, pad + innerW - 16, footY + 37);
  } else if (styleGroup === 1) {
    // STYLE B: High-Saturation Deep Emerald / Deep Navy / Deep Burgundy Color-Block Data Card
    const palettes: [string, string, string][] = [
      ['#0b4a39', '#05221b', '#5cf2b5'],
      ['#102d66', '#071433', '#6bc4ff'],
      ['#5c1024', '#26050e', '#ff8aa1'],
    ];
    const [pTop, pBot, pHi] = palettes[Math.floor(styleIndex / 3) % palettes.length];
    const bg = c.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, pTop);
    bg.addColorStop(1, pBot);
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);

    // Subtle precision grid
    c.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    c.lineWidth = 1.5;
    for (let gx = pad; gx < w; gx += 48) {
      c.beginPath();
      c.moveTo(gx, 0);
      c.lineTo(gx, h);
      c.stroke();
    }
    for (let gy = pad; gy < h; gy += 48) {
      c.beginPath();
      c.moveTo(0, gy);
      c.lineTo(w, gy);
      c.stroke();
    }

    // Giant KPI metric number
    const kpiList = ['+340%', '96.4%', 'TOP 01', '4.8X', '82.5%', '10X'];
    const kpi = kpiList[styleIndex % kpiList.length];
    const kpiSz = Math.round(w * (shape === 'portrait' ? 0.19 : 0.155));
    c.font = `900 ${kpiSz}px ${th.mono}`;
    c.fillStyle = pHi;
    c.textAlign = 'left';
    c.textBaseline = 'top';
    c.fillText(kpi, pad, pad);

    // Tag pill on top right
    roundedRectPath(c, w - pad - 118, pad + 6, 118, 36, 18);
    c.fillStyle = 'rgba(255, 255, 255, 0.16)';
    c.fill();
    c.font = `700 18px ${th.mono}`;
    c.fillStyle = '#ffffff';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(`DATA 0${(styleIndex % 9) + 1}`, w - pad - 59, pad + 25);

    // Bold title
    const innerW = w - pad * 2;
    const titleY = pad + kpiSz + 14;
    let tsz = Math.round(w * 0.088);
    let tLines: string[] = [];
    while (tsz >= 26) {
      c.font = `900 ${tsz}px ${th.sans}`;
      tLines = wrapMixedLines(c, mainSnip, innerW, 2);
      if (tLines.length <= 2 && !tLines[tLines.length - 1]?.endsWith('…')) break;
      tsz -= 3;
    }
    c.font = `900 ${tsz}px ${th.sans}`;
    c.fillStyle = '#ffffff';
    c.textAlign = 'left';
    c.textBaseline = 'top';
    for (let i = 0; i < tLines.length; i += 1) {
      c.fillText(tLines[i], pad, titleY + i * Math.round(tsz * 1.2));
    }

    // Mini real bar-chart strip at bottom
    const chartH = Math.max(82, Math.round(h * 0.24));
    const chartY = h - pad - chartH;
    const bars = 10;
    const gap = 9;
    const barW = (innerW - gap * (bars - 1)) / bars;
    for (let b = 0; b < bars; b += 1) {
      const frac = hashRange(0.24, 0.98, seed, 'sbb', styleIndex * 19 + b);
      const bh = Math.round(chartH * frac);
      const bx = pad + b * (barW + gap);
      const by = chartY + chartH - bh;
      roundedRectPath(c, bx, by, barW, bh, 6);
      c.fillStyle = b >= bars - 2 ? pHi : 'rgba(255, 255, 255, 0.34)';
      c.fill();
    }
  } else {
    // STYLE C: Real Trending Feed / Hot-Search Ranking Card (Numbered 1-2-3, colored mini thumbs, real snippets)
    const isWarmDark = styleIndex % 2 === 0;
    const bg = c.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, isWarmDark ? '#181a24' : '#f4f0e8');
    bg.addColorStop(1, isWarmDark ? '#0e1017' : '#e6dfd1');
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);

    const inkMain = isWarmDark ? '#f5f7fc' : '#18181f';
    const inkDim = isWarmDark ? 'rgba(218, 224, 238, 0.72)' : 'rgba(42, 42, 52, 0.72)';
    const cardRowBg = isWarmDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(24, 24, 31, 0.07)';

    // Header banner
    const hdrH = 68;
    const hdrGrad = c.createLinearGradient(0, 0, w, 0);
    hdrGrad.addColorStop(0, th.accent);
    hdrGrad.addColorStop(1, mixCss(th.accent, '#220a14', 0.45, 1));
    c.fillStyle = hdrGrad;
    c.fillRect(0, 0, w, hdrH);

    c.font = `900 26px ${th.sans}`;
    c.fillStyle = th.onAccent;
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    const hdrLabel = wrapMixedLines(c, data.searchQuery, w - pad * 2 - 110, 1)[0] || '热搜榜';
    c.fillText(hdrLabel, pad, hdrH * 0.52);

    c.font = `900 18px ${th.mono}`;
    c.textAlign = 'right';
    c.fillText('LIVE TOP', w - pad, hdrH * 0.52);

    // 3 Real Ranked Rows (zero gray bars!)
    const rowTop = hdrH + 20;
    const availH = h - rowTop - pad;
    const rowCount = 3;
    const rowGap = 14;
    const rowH = Math.floor((availH - rowGap * (rowCount - 1)) / rowCount);
    const rankColors = ['#e63946', '#f4a261', '#2a9d8f'];
    const rowTexts = [mainSnip, subSnip, thirdSnip];

    for (let rIdx = 0; rIdx < rowCount; rIdx += 1) {
      const ry = rowTop + rIdx * (rowH + rowGap);
      roundedRectPath(c, pad, ry, w - pad * 2, rowH, 14);
      c.fillStyle = cardRowBg;
      c.fill();

      // Bold rank number block + mini color thumb
      const thumbS = Math.min(72, Math.max(46, rowH - 22));
      roundedRectPath(c, pad + 14, ry + (rowH - thumbS) * 0.5, thumbS, thumbS, 12);
      c.fillStyle = rankColors[rIdx];
      c.fill();

      c.font = `900 ${Math.round(thumbS * 0.56)}px ${th.mono}`;
      c.fillStyle = '#ffffff';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(rIdx + 1), pad + 14 + thumbS * 0.5, ry + rowH * 0.52);

      // Headline + heat score
      const tx = pad + 28 + thumbS;
      const tw = w - pad * 2 - thumbS - 42;
      const fs = Math.max(20, Math.min(28, Math.round(rowH * 0.25)));
      c.font = `700 ${fs}px ${th.sans}`;
      c.fillStyle = inkMain;
      c.textAlign = 'left';
      c.textBaseline = 'top';
      const rLines = wrapMixedLines(c, rowTexts[rIdx], tw, 2);
      const rlh = Math.round(fs * 1.22);
      const textStartY = ry + Math.max(10, (rowH - rLines.length * rlh - 20) * 0.42);
      for (let li = 0; li < rLines.length; li += 1) {
        c.fillText(rLines[li], tx, textStartY + li * rlh);
      }

      c.font = `700 16px ${th.mono}`;
      c.fillStyle = inkDim;
      c.textBaseline = 'bottom';
      const scoreW = Math.round(hashRange(240, 998, seed, 'hsw', styleIndex * 7 + rIdx));
      c.fillText(`热度 ${scoreW}w · 实时飙升`, tx, ry + rowH - 10);
    }
  }

  c.restore();

  // Crisp subtle edge highlight border
  roundedRectPath(c, 3, 3, w - 6, h - 6, r);
  c.strokeStyle = 'rgba(255, 240, 210, 0.36)';
  c.lineWidth = 4;
  c.stroke();

  return canvas;
}

function drawFrontPhotoCardCanvas(
  loaded: LoadedUserImage,
  idx: number,
  shape: CardShapeKey,
  caption: string,
  th: World
): HTMLCanvasElement {
  const w = shape === 'landscape' ? 640 : 512;
  const h = shape === 'portrait' ? 680 : shape === 'square' ? 512 : 440;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);

  const r = 24;
  const pad = 18;
  roundedRectPath(c, 3, 3, w - 6, h - 6, r);
  c.save();
  c.clip();

  // Sleek dark gallery mat behind the real photo
  const bg = c.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#181a24');
  bg.addColorStop(1, '#0b0c12');
  c.fillStyle = bg;
  c.fillRect(0, 0, w, h);

  const footerH = 66;
  const stageRect = {
    x: pad,
    y: pad,
    w: w - pad * 2,
    h: h - pad * 2 - footerH,
  };

  roundedRectPath(c, stageRect.x, stageRect.y, stageRect.w, stageRect.h, 14);
  c.fillStyle = '#07080c';
  c.fill();

  if (loaded.img) {
    const fit = containIn(
      { x: stageRect.x + 6, y: stageRect.y + 6, w: stageRect.w - 12, h: stageRect.h - 12 },
      [loaded.w, loaded.h]
    );
    c.save();
    roundedRectPath(c, fit.x, fit.y, fit.w, fit.h, 10);
    c.clip();
    try {
      c.drawImage(loaded.img, fit.x, fit.y, fit.w, fit.h);
    } catch {
      // Ignore if image fails draw
    }
    c.restore();

    roundedRectPath(c, fit.x, fit.y, fit.w, fit.h, 10);
    c.strokeStyle = 'rgba(242, 211, 136, 0.5)';
    c.lineWidth = 2;
    c.stroke();
  }

  // Corner index tag
  roundedRectPath(c, pad + 14, pad + 14, 96, 32, 8);
  c.fillStyle = 'rgba(10, 10, 16, 0.82)';
  c.fill();
  c.strokeStyle = rgba(th.accent, 0.78);
  c.lineWidth = 1.5;
  c.stroke();
  c.font = `900 16px ${th.mono}`;
  c.fillStyle = '#f2d388';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(`IMG ${String(idx + 1).padStart(2, '0')}`, pad + 62, pad + 31);

  // Caption footer strip
  const fy = h - footerH - 4;
  c.font = `700 22px ${th.sans}`;
  c.fillStyle = '#f3f5fa';
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  const capLine = wrapMixedLines(c, caption, w - pad * 2 - 80, 1)[0] || caption;
  c.fillText(capLine, pad + 6, fy + footerH * 0.5);

  // Small gold live dot on right
  c.beginPath();
  c.arc(w - pad - 16, fy + footerH * 0.5, 6, 0, Math.PI * 2);
  c.fillStyle = th.accent;
  c.fill();

  c.restore();

  // Crisp metallic hairline border
  roundedRectPath(c, 3, 3, w - 6, h - 6, r);
  c.strokeStyle = 'rgba(242, 211, 136, 0.62)';
  c.lineWidth = 4;
  c.stroke();

  return canvas;
}

function drawSparkSpriteCanvas(th: World): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const c = canvas.getContext('2d')!;
  const grad = c.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255, 238, 194, 0.98)');
  grad.addColorStop(0.38, mixCss('#e6485f', th.accent, 0.35, 0.55));
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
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

  const seed = `${s.id}:card_eruption`;
  const dataKey = React.useMemo(
    () =>
      JSON.stringify({
        d,
        opts: plugin?.opts,
        f0: s.f0,
        f1: s.f1,
        t0: s.t0,
        t1: s.t1,
        title: s.title,
        sub: s.sub,
      }),
    [d, plugin?.opts, s.f0, s.f1, s.t0, s.t1, s.title, s.sub]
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

  // Dark night studio backdrop opacity: smooth fade-in on entry & smooth 10-frame fade-out before exit
  const studioIn =
    s.f0 === 0
      ? 1
      : clamp01((f - Math.min(s.t0, sceneData.litAt - 6)) / 10);
  const studioOut = 1 - clamp01((f - (s.f1 - 10)) / 10);
  const studioOp = fullBleed ? studioIn * studioOut : 0;

  // Smoothly fade out 2D StationHead right as the 3D eruption begins (eruptAt - 4)
  const headOp = gate ? 1 : 1 - clamp01((f - (sceneData.eruptAt - 4)) / 8);

  // Dynamic dark spotlight studio CSS gradient (deep charcoal to ultra-dark theme crimson-spotlight)
  const studioBgCss = React.useMemo(() => {
    const spotCenter = mixCss('#290812', th.accent, 0.22, 0.96);
    const spotMid = mixCss('#12060b', th.accent, 0.1, 0.98);
    const spotEdge = '#050508';
    const cxPct = fullBleed ? (((stageW * 0.5 + originX) / stageW) * 100).toFixed(1) : '50';
    const cyPct = fullBleed ? (((stageH * 0.5 - originY) / stageH) * 100).toFixed(1) : '50';
    return `radial-gradient(ellipse 78% 72% at ${cxPct}% ${cyPct}%, ${spotCenter} 0%, ${spotMid} 42%, ${spotEdge} 100%)`;
  }, [th.accent, fullBleed, stageW, stageH, originX, originY]);

  const setup = React.useCallback(
    async (api: GLApi) => {
      const THREE = api.THREE!;
      const renderer = api.renderer!;

      renderer.setClearColor(threeColor(THREE, '#050508'), 0);
      renderer.setClearAlpha(0);

      const scene = new THREE.Scene();
      const isPortrait = aspect === '9:16' || H > W * 1.12;

      const introFov = 46;
      const baseZ = fitDist(introFov, stageH);
      const farPlane = baseZ * 16;

      // Exponential depth fog in !gate mode so distant cards sink smoothly into the dark abyss
      if (!gate) {
        const fogCol = threeMixColor(THREE, '#060509', th.accent, 0.08);
        scene.fog = new THREE.FogExp2(fogCol.getHex(), 0.27 / baseZ);
      } else {
        scene.fog = null;
      }

      const camera = new THREE.PerspectiveCamera(introFov, stageW / stageH, 16, farPlane);
      if (fullBleed && (Math.abs(originX) > 0.5 || Math.abs(originY) > 0.5)) {
        camera.setViewOffset(stageW, stageH, -originX, originY, stageW, stageH);
      } else {
        camera.clearViewOffset();
      }
      scene.add(camera);

      // Guaranteed GPU resource tracking for clean disposal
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

      // =========================================================================
      // Real 3D Studio Lighting Rig (Ambient + Key Directional + Sweeping Point)
      // =========================================================================
      const ambientLight = new THREE.AmbientLight(
        threeMixColor(THREE, '#d8d0e4', th.accent2, 0.14),
        gate ? 1.45 : 0.92
      );
      scene.add(ambientLight);

      const keyLight = new THREE.DirectionalLight(0xfff4e2, gate ? 1.6 : 2.35);
      keyLight.position.set(baseZ * 0.45, baseZ * 0.95, baseZ * 1.25);
      scene.add(keyLight);

      // Sweeping specular spotlight (decay = 0 so pixel-scale world coordinates receive crisp highlights)
      const sweepLight = new THREE.PointLight(
        threeMixColor(THREE, '#ffd894', th.accent2, 0.25),
        gate ? 0.6 : 2.45,
        0,
        0
      );
      sweepLight.position.set(-baseZ * 0.6, baseZ * 0.45, baseZ * 0.95);
      scene.add(sweepLight);

      // Crimson studio under-bounce light rising from the glossy floor pool
      const floorBounceLight = new THREE.PointLight(
        threeMixColor(THREE, '#d6203d', th.accent, 0.28),
        gate ? 0 : 1.55,
        0,
        0
      );
      floorBounceLight.position.set(0, -H * 0.45, baseZ * 0.25);
      scene.add(floorBounceLight);

      // =========================================================================
      // Load Real User Images in Parallel
      // =========================================================================
      const loadedImgs: LoadedUserImage[] = await Promise.all(
        sceneData.imgs.map(async (item) => {
          try {
            const tex = await api.loadTexture(item.src);
            regTex(tex);
            const rawImg = tex.image as { width?: number; height?: number } | undefined;
            const iw = rawImg && rawImg.width && rawImg.width > 0 ? rawImg.width : item.size[0];
            const ih = rawImg && rawImg.height && rawImg.height > 0 ? rawImg.height : item.size[1];
            return {
              src: item.src,
              img: rawImg ? (rawImg as unknown as CanvasImageSource) : null,
              w: iw,
              h: ih,
              dark: Boolean(item.dark),
            };
          } catch {
            return {
              src: item.src,
              img: null,
              w: item.size[0],
              h: item.size[1],
              dark: Boolean(item.dark),
            };
          }
        })
      );

      const coreLoadedImg = loadedImgs[sceneData.core] ?? loadedImgs[0] ?? null;

      // =========================================================================
      // Strictly Locked Realistic Smartphone Dimensions (width : height = 1 : 1.95)
      // NEVER stretched by stageH!
      // =========================================================================
      const targetPhoneH = H * (isPortrait ? 0.42 : 0.5);
      const maxPhoneHByW = W * (isPortrait ? 0.58 : 0.46) * 1.95;
      const phoneH = Math.min(targetPhoneH, maxPhoneHByW);
      const phoneW = phoneH / 1.95;
      const phoneD = Math.max(12, phoneW * 0.088);
      const phoneCornerR = phoneW * 0.145;
      const floorY = -phoneH * 0.58;

      // Build 3D Rounded Beveled Metallic Smartphone
      const phoneGroup = new THREE.Group();
      phoneGroup.rotation.order = 'YXZ';
      scene.add(phoneGroup);

      const bodyShape = createRoundedShape(THREE, phoneW, phoneH, phoneCornerR);
      const bevelSize = Math.max(2.5, phoneW * 0.016);
      const bodyGeo = regGeo(
        new THREE.ExtrudeGeometry(bodyShape, {
          depth: phoneD,
          bevelEnabled: true,
          bevelSegments: 3,
          steps: 1,
          bevelSize,
          bevelThickness: bevelSize,
        })
      );
      bodyGeo.translate(0, 0, -phoneD * 0.5);

      const bodyMat = regMat(
        new THREE.MeshStandardMaterial({
          color: threeMixColor(THREE, '#2e303a', '#d8b679', 0.16),
          roughness: 0.24,
          metalness: 0.54,
          emissive: threeColor(THREE, '#140c10'),
          emissiveIntensity: 0.22,
        })
      );
      const phoneBodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
      phoneGroup.add(phoneBodyMesh);

      // Metallic side buttons for authentic phone silhouette
      const btnGeo = regGeo(new THREE.BoxGeometry(phoneW * 0.025, phoneH * 0.11, phoneD * 0.42));
      const powerBtn = new THREE.Mesh(btnGeo, bodyMat);
      powerBtn.position.set(phoneW * 0.5 + bevelSize + phoneW * 0.01, phoneH * 0.12, 0);
      phoneGroup.add(powerBtn);

      const volBtnGeo = regGeo(new THREE.BoxGeometry(phoneW * 0.025, phoneH * 0.072, phoneD * 0.42));
      const volUp = new THREE.Mesh(volBtnGeo, bodyMat);
      volUp.position.set(-(phoneW * 0.5 + bevelSize + phoneW * 0.01), phoneH * 0.18, 0);
      phoneGroup.add(volUp);
      const volDown = new THREE.Mesh(volBtnGeo, bodyMat);
      volDown.position.set(-(phoneW * 0.5 + bevelSize + phoneW * 0.01), phoneH * 0.07, 0);
      phoneGroup.add(volDown);

      // Front Illuminated OLED Screen Plane (+Z)
      const screenW = phoneW * 0.935;
      const screenH = phoneH * 0.962;
      const screenGeo = regGeo(new THREE.PlaneGeometry(screenW, screenH));
      const screenTex = regTex(
        api.canvasTexture(drawPhoneScreenCanvas(sceneData, coreLoadedImg, th))
      );
      const screenMat = regMat(
        new THREE.MeshStandardMaterial({
          map: screenTex,
          emissiveMap: screenTex,
          emissive: new THREE.Color(0xffffff),
          emissiveIntensity: 0.34,
          roughness: 0.16,
          metalness: 0.08,
          transparent: true,
        })
      );
      const screenMesh = new THREE.Mesh(screenGeo, screenMat);
      screenMesh.position.z = phoneD * 0.5 + bevelSize + 1.2;
      phoneGroup.add(screenMesh);

      // Back Hero Assimilated Master Card Plane (-Z, visible when phone flips 180°!)
      const phoneBackTex = regTex(
        api.canvasTexture(
          drawAssimilatedBackCanvas(
            sceneData.stampHead,
            sceneData.stampSub,
            th,
            0,
            540,
            Math.round(540 * 1.95),
            true
          )
        )
      );
      const phoneBackMat = regMat(
        new THREE.MeshStandardMaterial({
          map: phoneBackTex,
          emissiveMap: phoneBackTex,
          emissive: new THREE.Color(0xffffff),
          emissiveIntensity: 0.28,
          roughness: 0.22,
          metalness: 0.28,
          transparent: true,
        })
      );
      const phoneBackMesh = new THREE.Mesh(screenGeo, phoneBackMat);
      phoneBackMesh.position.z = -(phoneD * 0.5 + bevelSize + 1.2);
      phoneBackMesh.rotation.y = Math.PI;
      phoneGroup.add(phoneBackMesh);

      // Soft studio halo glow behind the phone (disabled when gate === true)
      const phoneAuraGeo = regGeo(new THREE.PlaneGeometry(phoneW * 2.5, phoneH * 1.55));
      const phoneAuraTex = regTex(api.canvasTexture(drawSparkSpriteCanvas(th)));
      const phoneAuraMat = regMat(
        new THREE.MeshBasicMaterial({
          map: phoneAuraTex,
          transparent: true,
          opacity: gate ? 0 : 0.42,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        })
      );
      const phoneAuraMesh = new THREE.Mesh(phoneAuraGeo, phoneAuraMat);
      phoneAuraMesh.position.set(0, 0, -phoneD * 2.2);
      phoneAuraMesh.visible = !gate;
      phoneGroup.add(phoneAuraMesh);

      // =========================================================================
      // Dark Crimson Reflective Floor + Soft Phone Mirror Reflection
      // =========================================================================
      const floorGroup = new THREE.Group();
      floorGroup.visible = !gate && sceneData.floorReflect;
      scene.add(floorGroup);

      const floorSize = Math.max(baseZ * 4.4, W * 5.2);
      const floorGeo = regGeo(new THREE.PlaneGeometry(floorSize, floorSize));
      const floorTex = regTex(api.canvasTexture(drawFloorPoolCanvas(th)));
      const floorMat = regMat(
        new THREE.MeshStandardMaterial({
          map: floorTex,
          emissiveMap: floorTex,
          emissive: threeMixColor(THREE, '#9c1730', th.accent, 0.25),
          emissiveIntensity: 0.32,
          roughness: 0.22,
          metalness: 0.32,
          transparent: true,
          opacity: 0.96,
          depthWrite: false,
        })
      );
      const floorMesh = new THREE.Mesh(floorGeo, floorMat);
      floorMesh.rotation.x = -Math.PI * 0.5;
      floorMesh.position.set(0, floorY, -baseZ * 0.2);
      floorMesh.renderOrder = 0;
      floorGroup.add(floorMesh);

      const phoneRefGeo = regGeo(new THREE.PlaneGeometry(phoneW * 2.2, phoneH * 1.25));
      const phoneRefTex = regTex(api.canvasTexture(drawPhoneReflectionCanvas(th)));
      const phoneRefMat = regMat(
        new THREE.MeshBasicMaterial({
          map: phoneRefTex,
          transparent: true,
          opacity: 0.62,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        })
      );
      const phoneRefMesh = new THREE.Mesh(phoneRefGeo, phoneRefMat);
      phoneRefMesh.rotation.x = -Math.PI * 0.5;
      phoneRefMesh.position.set(0, floorY + 2, phoneW * 0.35);
      phoneRefMesh.renderOrder = 1;
      floorGroup.add(phoneRefMesh);

      // =========================================================================
      // Shared Card Geometries & Material Pools (8GB VRAM Efficient + Zero-Cost Blur)
      // =========================================================================
      const baseCardScale = isPortrait ? W * 0.265 : Math.min(W * 0.215, H * 0.34);
      const cardThick = Math.max(4.5, baseCardScale * 0.026);
      const shapeDims: Record<CardShapeKey, { w: number; h: number }> = {
        portrait: { w: baseCardScale * 0.84, h: baseCardScale * 1.12 },
        square: { w: baseCardScale * 0.96, h: baseCardScale * 0.96 },
        landscape: { w: baseCardScale * 1.22, h: baseCardScale * 0.84 },
      };

      const cardGeos: Record<CardShapeKey, THREE.BoxGeometry> = {
        portrait: regGeo(new THREE.BoxGeometry(shapeDims.portrait.w, shapeDims.portrait.h, cardThick)),
        square: regGeo(new THREE.BoxGeometry(shapeDims.square.w, shapeDims.square.h, cardThick)),
        landscape: regGeo(new THREE.BoxGeometry(shapeDims.landscape.w, shapeDims.landscape.h, cardThick)),
      };

      // Shared metallic gold-bronze side edge material
      const cardEdgeMat = regMat(
        new THREE.MeshStandardMaterial({
          color: threeMixColor(THREE, '#d6b064', th.accent2, 0.2),
          roughness: 0.24,
          metalness: 0.48,
          emissive: threeColor(THREE, '#4a2614'),
          emissiveIntensity: 0.25,
        })
      );

      // Build 3 assimilated crimson-gold back material variants per card aspect ratio (sharp + blurred)
      const backMatsSharp: Record<CardShapeKey, THREE.MeshStandardMaterial[]> = {
        portrait: [],
        square: [],
        landscape: [],
      };
      const backMatsBlur: Record<CardShapeKey, THREE.MeshStandardMaterial[]> = {
        portrait: [],
        square: [],
        landscape: [],
      };

      const shapeList: CardShapeKey[] = ['portrait', 'square', 'landscape'];
      for (const sk of shapeList) {
        const cw = sk === 'landscape' ? 640 : 512;
        const ch = sk === 'portrait' ? 680 : sk === 'square' ? 512 : 440;
        for (let v = 0; v < 3; v += 1) {
          const sharpCanvas = drawAssimilatedBackCanvas(
            sceneData.stampHead,
            sceneData.stampSub,
            th,
            v,
            cw,
            ch,
            false
          );
          const sharpTex = regTex(api.canvasTexture(sharpCanvas));
          const blurTex = regTex(api.canvasTexture(makeBlurredCanvas(sharpCanvas, 6)));

          backMatsSharp[sk].push(
            regMat(
              new THREE.MeshStandardMaterial({
                map: sharpTex,
                emissiveMap: sharpTex,
                emissive: new THREE.Color(0xffffff),
                emissiveIntensity: 0.22,
                roughness: 0.25,
                metalness: 0.28,
              })
            )
          );
          backMatsBlur[sk].push(
            regMat(
              new THREE.MeshStandardMaterial({
                map: blurTex,
                emissiveMap: blurTex,
                emissive: new THREE.Color(0xffffff),
                emissiveIntensity: 0.2,
                roughness: 0.3,
                metalness: 0.24,
              })
            )
          );
        }
      }

      // Build rich front card material pool:
      // 1) All real user photos (Style D) — zero cropping, high priority!
      // 2) 9 diverse procedural editorial cards (Styles A / B / C across portrait / square / landscape)
      interface CardMatPair {
        shape: CardShapeKey;
        isUserPhoto: boolean;
        sharpArr: THREE.Material[];
        blurArr: THREE.Material[];
      }

      const photoMatPairs: CardMatPair[] = [];
      for (let i = 0; i < loadedImgs.length; i += 1) {
        const li = loadedImgs[i];
        if (!li.img) continue;
        const ratio = li.w / Math.max(1, li.h);
        const shape: CardShapeKey = ratio > 1.18 ? 'landscape' : ratio < 0.85 ? 'portrait' : 'square';
        const cap = sceneData.snippets[i % sceneData.snippets.length] || sceneData.searchQuery;
        const sharpCanvas = drawFrontPhotoCardCanvas(li, i, shape, cap, th);
        const sharpTex = regTex(api.canvasTexture(sharpCanvas));
        const blurTex = regTex(api.canvasTexture(makeBlurredCanvas(sharpCanvas, 7)));

        const frontSharp = regMat(
          new THREE.MeshStandardMaterial({
            map: sharpTex,
            emissiveMap: sharpTex,
            emissive: new THREE.Color(0xffffff),
            emissiveIntensity: 0.16,
            roughness: 0.3,
            metalness: 0.14,
          })
        );
        const frontBlur = regMat(
          new THREE.MeshStandardMaterial({
            map: blurTex,
            emissiveMap: blurTex,
            emissive: new THREE.Color(0xffffff),
            emissiveIntensity: 0.15,
            roughness: 0.34,
            metalness: 0.12,
          })
        );

        const bv = i % 3;
        photoMatPairs.push({
          shape,
          isUserPhoto: true,
          sharpArr: [
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            frontSharp,
            backMatsSharp[shape][bv],
          ],
          blurArr: [
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            frontBlur,
            backMatsBlur[shape][bv],
          ],
        });
      }

      const editorialMatPairs: CardMatPair[] = [];
      const editorialPoolCount = 9;
      for (let eIdx = 0; eIdx < editorialPoolCount; eIdx += 1) {
        const shape = shapeList[eIdx % shapeList.length];
        const sharpCanvas = drawFrontEditorialCardCanvas(eIdx, shape, sceneData, th, seed);
        const sharpTex = regTex(api.canvasTexture(sharpCanvas));
        const blurTex = regTex(api.canvasTexture(makeBlurredCanvas(sharpCanvas, 7)));

        const frontSharp = regMat(
          new THREE.MeshStandardMaterial({
            map: sharpTex,
            emissiveMap: sharpTex,
            emissive: new THREE.Color(0xffffff),
            emissiveIntensity: 0.14,
            roughness: 0.32,
            metalness: 0.16,
          })
        );
        const frontBlur = regMat(
          new THREE.MeshStandardMaterial({
            map: blurTex,
            emissiveMap: blurTex,
            emissive: new THREE.Color(0xffffff),
            emissiveIntensity: 0.14,
            roughness: 0.36,
            metalness: 0.14,
          })
        );

        const bv = eIdx % 3;
        editorialMatPairs.push({
          shape,
          isUserPhoto: false,
          sharpArr: [
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            frontSharp,
            backMatsSharp[shape][bv],
          ],
          blurArr: [
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            cardEdgeMat,
            frontBlur,
            backMatsBlur[shape][bv],
          ],
        });
      }

      // =========================================================================
      // Build 84~96 3D Cards:
      // - 12 Vanguard "Face-Rush" Cards (rocket past lens edges in first 14 frames!)
      // - 56~68 Aerial 3D Abyss Cloud Cards (3 spiraling vortex streams)
      // - 12~16 Floor Scattered Cards (lying nearly flat on dark glossy floor, wave-flipping too!)
      // =========================================================================
      interface CardRig {
        mesh: THREE.Mesh;
        matPair: CardMatPair;
        isBlurred: boolean;
        kind: 'vanguard' | 'aerial' | 'floor';
        delayF: number;
        p1: THREE.Vector3;
        p2: THREE.Vector3;
        targetPos: THREE.Vector3;
        baseScale: number;
        rushPeakScale: number;
        targetRot: THREE.Euler;
        spinTurns: THREE.Vector3;
        dist3D: number;
        distNorm: number;
        floatPhase: number;
        floatAmp: number;
        cardH: number;
      }

      const cardRigs: CardRig[] = [];
      const vanguardCount = 12;
      const phoneSettledZ = -phoneH * 0.24;
      const settledCamZ = baseZ * 1.18;

      // Helper to pick material pair (guarantee every user photo appears prominently in readable foreground slots!)
      const photoAssignedIndices = new Set<number>();
      const pickMatPair = (idx: number, isFeaturedSlot: boolean): CardMatPair => {
        if (isFeaturedSlot && photoMatPairs.length > 0) {
          for (let p = 0; p < photoMatPairs.length; p += 1) {
            if (!photoAssignedIndices.has(p)) {
              photoAssignedIndices.add(p);
              return photoMatPairs[p];
            }
          }
          // Reuse user photos on extra featured cards
          if (idx % 3 === 0) {
            return photoMatPairs[idx % photoMatPairs.length];
          }
        }
        return editorialMatPairs[idx % editorialMatPairs.length];
      };

      // 1) Aerial + Vanguard Cards
      for (let i = 0; i < sceneData.aerialCards; i += 1) {
        const isVanguard = i < vanguardCount;
        const isFeatured = !isVanguard && i < vanguardCount + Math.max(photoMatPairs.length * 2, 10);
        const matPair = pickMatPair(i, isFeatured);
        const geo = cardGeos[matPair.shape];
        const dims = shapeDims[matPair.shape];

        const mesh = new THREE.Mesh(geo, matPair.sharpArr);
        mesh.rotation.order = 'YXZ';
        mesh.visible = false;
        mesh.renderOrder = 3;
        scene.add(mesh);

        const streamIdx = i % 3;
        const streamBaseAng = (streamIdx / 3) * Math.PI * 2;
        const angle =
          streamBaseAng +
          hashRange(-0.95, 0.95, seed, 'ang', i) +
          (i / sceneData.aerialCards) * Math.PI * 1.8;

        let targetX: number;
        let targetY: number;
        let targetZ: number;
        let baseScale: number;
        let rushPeakScale = 1;
        let p1: THREE.Vector3;
        let p2: THREE.Vector3;
        let delayF: number;
        let targetRot: THREE.Euler;

        if (isVanguard) {
          // Face-Rush Vanguard Cards: blast straight past the camera lens perimeter in first 14 frames!
          const vAng = (i / vanguardCount) * Math.PI * 2 + hashRange(-0.2, 0.2, seed, 'vang', i);
          const apexDistZ = settledCamZ * hashRange(0.58, 0.74, seed, 'vapz', i);
          const apexR = Math.min(stageW, stageH) * hashRange(0.24, 0.42, seed, 'vapr', i);
          const apexX = Math.cos(vAng) * apexR * (isPortrait ? 0.95 : 1.35);
          const apexY = Math.sin(vAng) * apexR * (isPortrait ? 1.3 : 0.88);

          // Settle as bold framing foreground cards around viewport outer edge
          const rimX = Math.cos(vAng) * stageW * hashRange(0.46, 0.68, seed, 'vrx', i);
          const rimY = Math.max(
            floorY + dims.h * 0.56,
            Math.sin(vAng) * stageH * hashRange(0.36, 0.56, seed, 'vry', i)
          );
          targetX = rimX;
          targetY = rimY;
          targetZ = baseZ * hashRange(0.14, 0.34, seed, 'vrz', i);

          p1 = new THREE.Vector3(apexX, apexY, apexDistZ);
          p2 = new THREE.Vector3(
            lerp(apexX, targetX, 0.62) + Math.cos(vAng) * stageW * 0.14,
            lerp(apexY, targetY, 0.62),
            lerp(apexDistZ, targetZ, 0.58)
          );

          delayF = hashRange(0, 4.2, seed, 'vdel', i);
          baseScale = hashRange(0.95, 1.24, seed, 'vsc', i);
          rushPeakScale = hashRange(1.38, 1.72, seed, 'vrsc', i);
          targetRot = new THREE.Euler(
            hashRange(-16, 16, seed, 'vtx', i) * DEG,
            -Math.sign(targetX || 1) * hashRange(14, 32, seed, 'vty', i) * DEG,
            hashRange(-18, 18, seed, 'vtz', i) * DEG,
            'YXZ'
          );
        } else {
          // Layered 3D Abyss Cloud:
          // - Featured / Mid-foreground layer (crisp & readable, showcases all real user photos)
          // - Mid-surround amphitheater
          // - Deep endless abyss cloud fading softly into FogExp2
          const layerFrac = (i - vanguardCount) / Math.max(1, sceneData.aerialCards - vanguardCount);
          if (isFeatured) {
            targetZ = baseZ * hashRange(-0.22, 0.14, seed, 'fz', i);
            const ringR = hashRange(0.36, 0.62, seed, 'fr', i);
            targetX = Math.cos(angle) * stageW * ringR * (isPortrait ? 0.88 : 0.72);
            targetY = Math.sin(angle) * stageH * ringR * (isPortrait ? 0.62 : 0.68);
            baseScale = hashRange(0.96, 1.18, seed, 'fsc', i);
          } else if (layerFrac < 0.56) {
            targetZ = baseZ * hashRange(-0.88, 0.22, seed, 'mz', i);
            const ringR = hashRange(0.28, 0.92, seed, 'mr', i);
            targetX = Math.cos(angle) * stageW * ringR * (isPortrait ? 0.96 : 0.84);
            targetY = Math.sin(angle) * stageH * ringR * (isPortrait ? 0.72 : 0.74);
            baseScale = hashRange(0.84, 1.18, seed, 'msc', i);
          } else {
            // Deep abyss far cloud
            targetZ = -baseZ * hashRange(0.85, 2.35, seed, 'dz', i);
            const spread = 1 + Math.abs(targetZ) / (baseZ * 1.4);
            targetX = Math.cos(angle) * stageW * hashRange(0.24, 0.98, seed, 'dr', i) * spread;
            targetY = Math.sin(angle) * stageH * hashRange(0.18, 0.82, seed, 'dy', i) * spread;
            baseScale = hashRange(0.95, 1.48, seed, 'dsc', i);
          }

          // Keep strictly above reflective floor
          const minAirY = floorY + dims.h * baseScale * 0.62;
          if (targetY < minAirY) {
            targetY = minAirY + hashRange(12, 95, seed, 'flift', i);
          }

          // Preserve clean hero sanctuary around the central smartphone so phone stays dramatic storm eye
          const clearX = phoneW * 1.18 + dims.w * baseScale * 0.45;
          const clearY = phoneH * 0.68 + dims.h * baseScale * 0.38;
          if (
            targetZ > phoneSettledZ - baseZ * 0.38 &&
            Math.abs(targetX) < clearX &&
            Math.abs(targetY) < clearY
          ) {
            const pushSign = targetX === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(targetX);
            targetX = pushSign * (clearX + hashRange(24, 140, seed, 'cpush', i));
          }

          // 3-Stream Forward Spiraling Vortex Control Points (erupt forward toward +Z, then fan out!)
          const spiralAng1 = angle - 0.75;
          const forwardZ1 = baseZ * hashRange(0.32, 0.66, seed, 'p1z', i);
          const rad1 = Math.min(stageW, stageH) * hashRange(0.18, 0.36, seed, 'p1r', i);
          p1 = new THREE.Vector3(
            Math.cos(spiralAng1) * rad1,
            Math.sin(spiralAng1) * rad1 + phoneH * 0.1,
            forwardZ1
          );
          const spiralAng2 = angle - 0.28;
          p2 = new THREE.Vector3(
            lerp(p1.x, targetX, 0.56) + Math.cos(spiralAng2) * stageW * 0.12,
            lerp(p1.y, targetY, 0.56) + Math.sin(spiralAng2) * stageH * 0.1,
            lerp(forwardZ1, targetZ, 0.48)
          );

          delayF = hashRange(0.5, 11.5, seed, 'adel', i);
          targetRot = new THREE.Euler(
            hashRange(-20, 20, seed, 'atx', i) * DEG,
            hashRange(-26, 26, seed, 'aty', i) * DEG,
            hashRange(-16, 16, seed, 'atz', i) * DEG,
            'YXZ'
          );
        }

        const targetPos = new THREE.Vector3(targetX, targetY, targetZ);
        const dx = targetPos.x;
        const dy = targetPos.y;
        const dz = targetPos.z - phoneSettledZ;
        const dist3D = Math.sqrt(dx * dx + dy * dy + dz * dz);

        cardRigs.push({
          mesh,
          matPair,
          isBlurred: false,
          kind: isVanguard ? 'vanguard' : 'aerial',
          delayF,
          p1,
          p2,
          targetPos,
          baseScale,
          rushPeakScale,
          targetRot,
          spinTurns: new THREE.Vector3(
            hashSigned(seed, 'spx', i) * hashRange(1.2, 2.8, seed, 'spxm', i) * Math.PI,
            hashSigned(seed, 'spy', i) * hashRange(1.6, 3.6, seed, 'spym', i) * Math.PI,
            hashSigned(seed, 'spz', i) * hashRange(0.8, 2.2, seed, 'spzm', i) * Math.PI
          ),
          dist3D,
          distNorm: 0,
          floatPhase: hashRange(0, Math.PI * 2, seed, 'fph', i),
          floatAmp: hashRange(10, 24, seed, 'famp', i),
          cardH: dims.h * baseScale,
        });
      }

      // 2) 12~16 Floor Scattered Cards (flat/slightly tilted on the dark reflective floor, also wave-flipping!)
      for (let fi = 0; fi < sceneData.floorCards; fi += 1) {
        const matPair = editorialMatPairs[(fi + 2) % editorialMatPairs.length];
        const geo = cardGeos[matPair.shape];
        const dims = shapeDims[matPair.shape];

        const mesh = new THREE.Mesh(geo, matPair.sharpArr);
        mesh.rotation.order = 'YXZ';
        mesh.visible = false;
        mesh.renderOrder = 2;
        scene.add(mesh);

        // Spread in a horseshoe / semi-ring across the glossy floor around & in front of the phone
        const fFrac = (fi + 0.5) / Math.max(1, sceneData.floorCards);
        const fAng = lerp(-Math.PI * 0.92, Math.PI * 0.92, fFrac) + hashRange(-0.14, 0.14, seed, 'fang', fi);
        const radX = stageW * hashRange(0.24, 0.78, seed, 'frx', fi);
        const radZ = baseZ * hashRange(0.24, 0.74, seed, 'frz', fi);
        let fx = Math.sin(fAng) * radX;
        let fz = phoneSettledZ + Math.cos(fAng) * radZ;

        // Avoid sitting right underneath the phone's immediate stand center
        const minFoot = phoneW * 1.05;
        if (Math.hypot(fx, fz - phoneSettledZ) < minFoot) {
          const signX = fx === 0 ? (fi % 2 === 0 ? 1 : -1) : Math.sign(fx);
          fx = signX * (minFoot + hashRange(24, 80, seed, 'fpush', fi));
          fz += hashRange(40, 140, seed, 'fpushz', fi);
        }

        // Slight height stepping per floor card eliminates any coplanar Z-fighting
        const fy = floorY + cardThick * 0.8 + 4 + fi * 1.15;
        const baseScale = hashRange(0.76, 1.04, seed, 'flsc', fi);

        const p1 = new THREE.Vector3(
          fx * 0.35,
          phoneH * 0.12 + hashRange(-20, 60, seed, 'fp1y', fi),
          baseZ * hashRange(0.24, 0.45, seed, 'fp1z', fi)
        );
        const p2 = new THREE.Vector3(
          lerp(p1.x, fx, 0.68),
          floorY + phoneH * 0.36,
          lerp(p1.z, fz, 0.62)
        );

        const targetPos = new THREE.Vector3(fx, fy, fz);
        const dist3D = Math.sqrt(
          targetPos.x * targetPos.x +
            targetPos.y * targetPos.y +
            (targetPos.z - phoneSettledZ) * (targetPos.z - phoneSettledZ)
        );

        // Flat on floor in YXZ order: rotY = floor yaw spin, rotX ≈ -PI/2 (front face UP!)
        const targetRot = new THREE.Euler(
          -Math.PI * 0.5 + hashRange(-0.06, 0.06, seed, 'flrx', fi),
          hashRange(-Math.PI, Math.PI, seed, 'flry', fi),
          hashRange(-0.05, 0.05, seed, 'flrz', fi),
          'YXZ'
        );

        cardRigs.push({
          mesh,
          matPair,
          isBlurred: false,
          kind: 'floor',
          delayF: hashRange(2.0, 10.5, seed, 'fdel', fi),
          p1,
          p2,
          targetPos,
          baseScale,
          rushPeakScale: 1,
          targetRot,
          spinTurns: new THREE.Vector3(
            hashSigned(seed, 'fspx', fi) * 2.2 * Math.PI,
            hashSigned(seed, 'fspy', fi) * 1.8 * Math.PI,
            0
          ),
          dist3D,
          distNorm: 0,
          floatPhase: hashRange(0, Math.PI * 2, seed, 'flph', fi),
          floatAmp: 3.5,
          cardH: dims.h * baseScale,
        });
      }

      // Normalize 3D radial distances for smooth spherical assimilation wave
      let maxDist3D = 1;
      for (const cr of cardRigs) {
        if (cr.dist3D > maxDist3D) maxDist3D = cr.dist3D;
      }
      for (const cr of cardRigs) {
        cr.distNorm = clamp01(cr.dist3D / maxDist3D);
      }

      // Subtle golden ember dust particles in the dark spotlight studio (hidden when gate === true)
      const sparkCount = 110;
      const sparkPos = new Float32Array(sparkCount * 3);
      for (let p = 0; p < sparkCount; p += 1) {
        sparkPos[p * 3] = stageW * hashRange(-1.1, 1.1, seed, 'pkx', p);
        sparkPos[p * 3 + 1] = lerp(floorY + 12, stageH * 0.72, hash01(seed, 'pky', p));
        sparkPos[p * 3 + 2] = baseZ * hashRange(-1.8, 0.6, seed, 'pkz', p);
      }
      const sparkGeo = regGeo(new THREE.BufferGeometry());
      sparkGeo.setAttribute('position', new THREE.BufferAttribute(sparkPos, 3));
      const sparkMat = regMat(
        new THREE.PointsMaterial({
          map: phoneAuraTex,
          size: Math.max(9, Math.min(20, W * 0.018)),
          transparent: true,
          opacity: 0.56,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        })
      );
      const sparkPoints = new THREE.Points(sparkGeo, sparkMat);
      sparkPoints.visible = !gate;
      sparkPoints.renderOrder = 1;
      scene.add(sparkPoints);

      // Pre-allocated scratch vectors for zero-GC per-frame rendering
      const p0Scratch = new THREE.Vector3();
      const posScratch = new THREE.Vector3();
      const camPos = new THREE.Vector3();
      const lookTarget = new THREE.Vector3();

      const eruptDur = Math.max(16, sceneData.settleAt - sceneData.eruptAt);
      const flipSpan = Math.max(16, sceneData.flipDoneAt - sceneData.flipAt);

      const render = (fr: number) => {
        const drift = driftAt(fr, {
          seed,
          R: 1,
          start: sceneData.litAt,
          fadeIn: 16,
          quiet: quietWindows,
          on: allowDrift,
        });

        // ---------------------------------------------------------------------
        // 1. Dynamic Cinema Camera & Wide-Angle Eruption FOV Kick (46° -> 56° -> 50°)
        // ---------------------------------------------------------------------
        const eruptU = clamp01((fr - sceneData.eruptAt) / eruptDur);
        const eruptEase = easeOutQuint(eruptU);

        let targetFov = introFov;
        if (!gate && fr >= sceneData.eruptAt) {
          const kickFrames = Math.min(12, eruptDur * 0.45);
          if (fr < sceneData.eruptAt + kickFrames) {
            const ku = clamp01((fr - sceneData.eruptAt) / Math.max(1, kickFrames));
            targetFov = lerp(46, 56, easeFovKick(ku));
          } else {
            const su = clamp01(
              (fr - (sceneData.eruptAt + kickFrames)) / Math.max(1, eruptDur - kickFrames)
            );
            targetFov = lerp(56, 50, easeInOutCubic(su));
          }
        }
        if (Math.abs(camera.fov - targetFov) > 0.01) {
          camera.fov = targetFov;
          camera.updateProjectionMatrix();
        }

        // Pull back smoothly during eruption to reveal the endless 3D abyss & glossy floor
        const camZBase = lerp(baseZ * 0.96, settledCamZ, eruptEase);
        const camYBase = lerp(phoneH * 0.03, phoneH * 0.14, eruptEase);
        camPos.set(0, camYBase, camZBase);
        lookTarget.set(0, lerp(0, -phoneH * 0.05, eruptEase), lerp(0, phoneSettledZ * 0.4, eruptEase));

        // Eruption impulse micro-shake on camera
        if (!gate && fr >= sceneData.eruptAt && fr < sceneData.eruptAt + 14) {
          const sU = clamp01((fr - sceneData.eruptAt) / 14);
          const decay = (1 - sU) * (1 - sU);
          camPos.x += Math.sin(fr * 2.9) * W * 0.014 * decay;
          camPos.y += Math.cos(fr * 3.4) * H * 0.011 * decay;
        }

        // Subtle post-settle 3D cinematic breathing
        if (!gate) {
          const tCam = (fr - sceneData.litAt) * 0.032;
          const env = allowDrift ? drift.env : 1;
          camPos.x +=
            ((allowDrift ? drift.ry * baseZ * 0.03 : 0) + Math.sin(tCam) * W * 0.025 * env) *
            (0.35 + 0.65 * eruptEase);
          camPos.y +=
            ((allowDrift ? -drift.rx * baseZ * 0.025 : 0) + Math.cos(tCam * 0.8) * H * 0.016 * env) *
            (0.35 + 0.65 * eruptEase);
        }

        camera.position.copy(camPos);
        camera.lookAt(lookTarget);

        // ---------------------------------------------------------------------
        // 2. Time-Sweeping Studio Specular Light & Floor Crimson Bounce
        // ---------------------------------------------------------------------
        const sweepT = (fr - sceneData.litAt) * 0.048;
        const flipWaveProg = sceneData.flip
          ? clamp01((fr - sceneData.flipAt) / Math.max(1, flipSpan))
          : 0;
        const sweepRadius = Math.max(stageW, stageH) * 0.82;
        sweepLight.position.set(
          Math.sin(sweepT) * sweepRadius,
          phoneH * 0.45 + Math.cos(sweepT * 0.72) * phoneH * 0.38,
          baseZ * (0.72 + 0.25 * Math.sin(sweepT * 0.5))
        );
        if (!gate) {
          const waveBoost = Math.sin(Math.PI * flipWaveProg);
          sweepLight.intensity = 2.35 + waveBoost * 1.45;
          floorBounceLight.intensity = 1.35 + flipWaveProg * 0.95 + waveBoost * 0.55;
        }

        // ---------------------------------------------------------------------
        // 3. Center Smartphone Choreography (Entrance -> Recoil -> First to Flip!)
        // ---------------------------------------------------------------------
        const introU = clamp01((fr - sceneData.litAt) / Math.max(8, (sceneData.eruptAt - sceneData.litAt) * 0.55));
        const introEase = easeOutCubic(introU);

        // Slight recoil & push back into storm eye at eruption
        const recoilU = clamp01((fr - sceneData.eruptAt) / 14);
        const recoilShake =
          !gate && fr >= sceneData.eruptAt && fr < sceneData.eruptAt + 14
            ? (1 - recoilU) * (1 - recoilU)
            : 0;
        const phoneZ = lerp(0, phoneSettledZ, easeOutQuint(clamp01((fr - sceneData.eruptAt) / 22)));
        const phoneHoverY = !gate ? Math.sin((fr - sceneData.litAt) * 0.05) * phoneH * 0.018 : 0;

        // Phone flips FIRST at flipAt to become the glowing master emblem card!
        let phoneFlipAngle = 0;
        let phoneFlipPop = 0;
        if (sceneData.flip && fr >= sceneData.flipAt) {
          const pfU = clamp01((fr - sceneData.flipAt) / Math.min(18, flipSpan * 0.48));
          phoneFlipAngle = easeFlip(pfU) * Math.PI;
          phoneFlipPop = Math.sin(Math.PI * pfU);
        }

        const phoneScale = (0.76 + 0.24 * introEase) * (1 + phoneFlipPop * 0.08);
        phoneGroup.scale.set(phoneScale, phoneScale, phoneScale);
        phoneGroup.position.set(
          Math.sin(fr * 3.8) * phoneW * 0.045 * recoilShake,
          lerp(-phoneH * 0.16, 0, introEase) + phoneHoverY + Math.cos(fr * 4.3) * phoneH * 0.02 * recoilShake,
          phoneZ + phoneFlipPop * phoneD * 3.5
        );

        const phoneSwayY = !gate ? Math.sin((fr - sceneData.litAt) * 0.042) * 5.2 * DEG : 0;
        const phoneSwayX = !gate ? Math.cos((fr - sceneData.litAt) * 0.036) * 2.4 * DEG : 0;
        const introTiltY = lerp(-18 * DEG, 0, introEase);
        phoneGroup.rotation.set(
          phoneSwayX + recoilShake * 6 * DEG,
          introTiltY + phoneSwayY + phoneFlipAngle,
          Math.sin(fr * 3.2) * 2.5 * DEG * recoilShake,
          'YXZ'
        );

        // Keep floor reflection & glow synced with phone position & assimilation
        if (!gate && sceneData.floorReflect) {
          phoneRefMesh.position.x = phoneGroup.position.x;
          phoneRefMesh.position.z = phoneGroup.position.z + phoneW * 0.35;
          phoneRefMat.opacity = (0.48 + 0.24 * introEase + phoneFlipPop * 0.2) * (0.9 + 0.1 * Math.sin(sweepT));
          floorMat.emissiveIntensity = 0.28 + flipWaveProg * 0.28;
        }
        if (!gate) {
          phoneAuraMat.opacity = (0.28 + 0.24 * introEase + phoneFlipPop * 0.38) * (0.88 + 0.12 * Math.sin(sweepT * 1.4));
        }

        // ---------------------------------------------------------------------
        // 4. 84~96 Cards: 3-Stream Vortex Eruption + Face-Rush + Radial Wave Flip + Zero-Cost Blur
        // ---------------------------------------------------------------------
        p0Scratch.set(phoneGroup.position.x, phoneGroup.position.y, phoneGroup.position.z);

        for (let i = 0; i < cardRigs.length; i += 1) {
          const cr = cardRigs[i];
          const launchF = sceneData.eruptAt + cr.delayF;

          if (fr < launchF) {
            cr.mesh.visible = false;
            continue;
          }

          cr.mesh.visible = true;
          const elapsed = fr - launchF;
          let travelU: number;
          let speedMetric = 0;
          let curScale = cr.baseScale;

          if (cr.kind === 'vanguard') {
            // Fast 14-frame face-rush past lens edge, then smooth whip out to framing perimeter
            const rushDur = 14;
            const totalDur = Math.max(20, eruptDur - cr.delayF + 2);
            if (elapsed < rushDur) {
              const ru = clamp01(elapsed / rushDur);
              const re = easeBurst(ru);
              travelU = re * 0.54;
              speedMetric = Math.sin(Math.PI * ru) * 1.15;
              const apexBell = Math.sin(Math.PI * smoothstep(0.08, 0.96, ru));
              curScale = lerp(0.12, cr.baseScale, smoothstep(0, 0.35, ru)) * lerp(1, cr.rushPeakScale, apexBell);
            } else {
              const su = clamp01((elapsed - rushDur) / Math.max(6, totalDur - rushDur));
              travelU = lerp(0.54, 1.0, easeOutCubic(su));
              speedMetric = (1 - su) * 0.55;
              curScale = lerp(cr.baseScale * 1.12, cr.baseScale, easeOutCubic(su));
            }
          } else {
            const cardDur = Math.max(12, eruptDur - cr.delayF);
            const rawU = clamp01(elapsed / cardDur);
            travelU = easeBurst(rawU);
            speedMetric = rawU < 1 ? Math.sin(Math.PI * Math.pow(rawU, 0.65)) : 0;
            curScale = cr.baseScale * (0.08 + 0.92 * smoothstep(0, 0.28, rawU));
          }

          evalCubicBezier(posScratch, p0Scratch, cr.p1, cr.p2, cr.targetPos, travelU);

          // Radial Wave Assimilation Flip (centered on phone, sweeps outward by 3D distance!)
          let flipAngle = 0;
          let flipPop = 0;
          if (sceneData.flip && fr >= sceneData.flipAt) {
            const cStart = sceneData.flipAt + 3 + cr.distNorm * (flipSpan * 0.62);
            const cDur = Math.max(9, flipSpan * 0.36);
            if (fr >= cStart) {
              const fu = clamp01((fr - cStart) / cDur);
              flipAngle = easeFlip(fu) * Math.PI;
              flipPop = Math.sin(Math.PI * fu);
            }
          }

          // Subtle living 3D breath after settling (disabled when gate === true)
          const settledWeight = smoothstep(0.72, 1.0, travelU);
          let floatX = 0;
          let floatY = 0;
          let floatZ = 0;
          let breathRx = 0;
          let breathRy = 0;

          if (!gate && settledWeight > 0.01) {
            const tF = (fr - sceneData.settleAt) * 0.044 + cr.floatPhase;
            if (cr.kind === 'floor') {
              // Floor cards stay anchored on glossy floor, lifting cleanly ONLY during their 180° flip!
              floatY = flipPop * cr.cardH * 0.58;
            } else {
              floatX = Math.cos(tF * 0.72) * cr.floatAmp * 0.45 * settledWeight;
              floatY = Math.sin(tF) * cr.floatAmp * settledWeight;
              floatZ = Math.sin(tF * 0.64) * cr.floatAmp * 0.4 * settledWeight + flipPop * 32;
              breathRx = Math.cos(tF * 0.8) * 2.6 * DEG * settledWeight;
              breathRy = Math.sin(tF * 0.68) * 3.8 * DEG * settledWeight;
            }
          } else if (cr.kind === 'floor') {
            floatY = flipPop * cr.cardH * 0.58;
          }

          cr.mesh.position.set(
            posScratch.x + floatX,
            posScratch.y + floatY,
            posScratch.z + floatZ
          );
          const finalScale = curScale * (1 + flipPop * 0.07);
          cr.mesh.scale.set(finalScale, finalScale, finalScale);

          // Rotation: fierce tumble during eruption -> clean settle -> 180° wave assimilation flip!
          const tumbleDecay = 1 - smoothstep(0.0, 0.96, travelU);
          const rxBase = cr.targetRot.x + cr.spinTurns.x * tumbleDecay + breathRx;
          const ryBase = cr.targetRot.y + cr.spinTurns.y * tumbleDecay + breathRy;
          const rzBase = cr.targetRot.z + cr.spinTurns.z * tumbleDecay;

          if (cr.kind === 'floor') {
            // In YXZ order, adding +PI to local X flips flat floor card cleanly from front-UP to back-UP!
            cr.mesh.rotation.set(rxBase + flipAngle, ryBase, rzBase, 'YXZ');
          } else {
            cr.mesh.rotation.set(rxBase, ryBase + flipAngle, rzBase, 'YXZ');
          }

          // Zero-cost Cinema Motion Blur & Shallow DOF Texture Switching (disabled in gate mode)
          if (!gate) {
            const camDist = camPos.distanceTo(cr.mesh.position);
            const wantsBlur =
              speedMetric > 0.54 ||
              camDist < camZBase * 0.46 ||
              camDist > camZBase * 2.15;
            if (wantsBlur !== cr.isBlurred) {
              cr.isBlurred = wantsBlur;
              cr.mesh.material = wantsBlur ? cr.matPair.blurArr : cr.matPair.sharpArr;
            }
          } else if (cr.isBlurred) {
            cr.isBlurred = false;
            cr.mesh.material = cr.matPair.sharpArr;
          }
        }

        // Gentle vertical drift on studio dust motes
        if (!gate) {
          sparkPoints.rotation.y = (fr - sceneData.litAt) * 0.0018;
          sparkPoints.position.y = Math.sin((fr - sceneData.litAt) * 0.024) * 18;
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
        {!gate && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              background: studioBgCss,
              opacity: studioOp,
              pointerEvents: 'none',
            }}
          />
        )}
        <GLStage
          id={`${s.id}:card_eruption`}
          f={f}
          w={stageW}
          h={stageH}
          three
          fonts={[`900 64px ${th.sans}`, `700 28px ${th.mono}`]}
          setup={setup}
        />
      </div>
      {headOp > 0.005 && (
        <div style={{ opacity: headOp, pointerEvents: 'none' }}>
          <StationHead s={s} th={th} A={A} f={f} />
        </div>
      )}
    </>
  );
};

export default definePlugin<CardEruptionData>({
  id: 'card_eruption',
  View,
});
