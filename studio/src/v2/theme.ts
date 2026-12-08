// V2 世界主题：动作与主题彻底解耦。原语只读 World token，不认识任何具体颜色。
// 9 套 = 仓库现有 8 套 LOOKS（worldFromLook 推导）+ crimson 红黑调查风。
import { LOOKS, Look, LookName, alpha } from '../_fixtures/Look';

export type World = {
  name: string;
  dark: boolean;
  bg0: string; // 板面外圈
  bg1: string; // 板面中心
  grid: string;
  card: string; // 深/浅卡片底
  cardLine: string;
  paper: string; // 证物纸 / 结案单
  paperLine: string;
  paperInk: string;
  paperDim: string;
  ink: string;
  inkDim: string;
  accent: string;
  accent2: string;
  onAccent: string;
  danger: string; // 印章 / 警示
  go: string;
  warn: string;
  marker: string; // 荧光笔（只在证物图内，混合模式按图片明暗自动选）
  shadow: string;
  sans: string;
  mono: string;
};

const SANS = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif';
const MONO = '"JetBrains Mono", Consolas, "SF Mono", Menlo, monospace';

export const WORLD_NAMES = ['crimson', 'midnight', 'aurora', 'ember', 'graphite', 'lime', 'paper', 'porcelain', 'sand'] as const;

const CRIMSON: World = {
  name: 'crimson', dark: true,
  bg0: '#0A0405', bg1: '#1E0A0D', grid: 'rgba(244,226,214,0.055)',
  card: 'rgba(18,7,9,0.92)', cardLine: 'rgba(245,238,227,0.14)',
  paper: '#EFE6D3', paperLine: '#D2C2A4', paperInk: '#1A1011', paperDim: '#6B5A52',
  ink: '#F5EEE3', inkDim: 'rgba(245,238,227,0.62)',
  accent: '#E3262F', accent2: '#FFC83D', onAccent: '#FFF5EE',
  danger: '#E3262F', go: '#2FD27A', warn: '#F2B233', marker: '#FFC83D',
  shadow: 'rgba(0,0,0,0.55)', sans: SANS, mono: MONO,
};

export const worldFromLook = (name?: string): World => {
  if (!name || name === 'crimson' || !(name in LOOKS)) return CRIMSON;
  const L = LOOKS[name as LookName];
  const d = L.dark;
  return {
    name: L.name, dark: d,
    bg0: L.bg[2], bg1: L.bg[0], grid: alpha(L.ink, d ? 0.05 : 0.07),
    card: d ? alpha(L.surface, 0.94) : alpha(L.surface, 0.97), cardLine: L.line,
    paper: d ? '#EFE9DC' : '#FFFFFF', paperLine: d ? '#D3CAB6' : alpha(L.ink, 0.14),
    paperInk: d ? '#15120E' : L.ink, paperDim: d ? '#6A6152' : L.ink2,
    ink: L.ink, inkDim: L.ink2,
    accent: L.accent, accent2: L.accent2, onAccent: L.onAccent,
    danger: d ? '#FF4D4F' : '#C62828', go: d ? '#2FD27A' : '#1E8A4C', warn: d ? '#F2B233' : '#B7791F',
    marker: d ? '#FFC83D' : '#FFD43B',
    shadow: alpha(L.shadow, d ? 0.55 : 0.2), sans: SANS, mono: MONO,
  };
};

/** P3：World → 旧版 56 款动效的 Look 适配器（摘旧组件视觉层时传 look={lookFromWorld(th)}）。
 *  8 套由 Look 推导的世界直接回到原 Look（零漂移、全是 hex，旧组件里的 alpha()/rgbOf() 照常工作）；
 *  crimson 没有原生 Look，按 CRIMSON token 给一套全 hex 的等价表（name 借用 'ember' 仅为满足 LookName 类型）。 */
export const lookFromWorld = (th: World): Look => {
  if (th.name in LOOKS) return LOOKS[th.name as LookName];
  return {
    name: 'ember', dark: true, bg: ['#1E0A0D', '#140709', '#0A0405'], light: '#E3262F',
    surface: '#160809', surface2: '#21100F', line: 'rgba(245,238,227,0.14)',
    ink: '#F5EEE3', ink2: '#BFB2A6', ink3: '#6E625A', accent: '#E3262F', accent2: '#FFC83D', onAccent: '#FFF5EE', shadow: '#000000',
  } as Look;
};

/** 相对亮度（WCAG），只认 #rrggbb；其它格式按中灰处理 */
const lum = (c: string) => {
  const m = /^#([0-9a-f]{6})/i.exec(c || '');
  if (!m) return 0.5;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
};

/** P4 章节色温：同一世界里按页轻度切换强调色——偶数页原色，奇数页 accent ↔ accent2 对调；
 *  正文 / 纸面 / 印章（danger）全不动，只换描边、光效、徽章、图钉；onAccent 按新 accent 亮度重选，保证徽章字对比度。 */
export const toneWorld = (th: World, tone?: number): World => {
  if (!tone) return th;
  const a = th.accent2;
  const darkInk = [th.onAccent, th.paperInk, th.bg0].sort((x, y) => lum(x) - lum(y))[0];
  const lightInk = [th.onAccent, th.paper, th.ink].sort((x, y) => lum(y) - lum(x))[0];
  return { ...th, accent: a, accent2: th.accent, onAccent: lum(a) > 0.4 ? darkInk : lightInk };
};
