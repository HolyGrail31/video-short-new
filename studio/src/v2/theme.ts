// V2 世界主题：动作与主题彻底解耦。原语只读 World token，不认识任何具体颜色。
// 9 套 = 仓库现有 8 套 LOOKS（worldFromLook 推导）+ crimson 红黑调查风。
import { LOOKS, LookName, alpha } from '../_fixtures/Look';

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
