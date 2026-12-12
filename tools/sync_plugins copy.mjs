#!/usr/bin/env node
// P6-0 一键同步：内置 10 原语（studio/src/v2/plugins/_builtin.json）+ 外部插件（studio/src/v2/plugins/<id>/meta.json）
//   → studio/src/v2/plugins/registry.json（编译器 / 菜单唯一元数据源）
//   → studio/src/v2/plugins/index.ts   （Remotion 静态导入表，AUTO-GENERATED）
//   → 根目录 index_v2.html              （静态可视化菜谱，双击打开）
// 用法：node tools/sync_plugins.mjs [--check]   （--check 只校验不写文件；任一 meta 校验失败退出码 1，失败的插件不进导入表）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STUDIO = path.join(ROOT, 'studio');
const V2 = path.join(STUDIO, 'src', 'v2');
const PLUG = path.join(V2, 'plugins');
const PYDIR = path.join(ROOT, 'pipeline', 'v2_plugins');
const CHECK = process.argv.includes('--check');
const rd = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const SPEC = rd(path.join(V2, 'v2_spec.json'));
const PT = SPEC.plugins;
const B = rd(path.join(PLUG, '_builtin.json'));
const BIDS = B.builtin.map((b) => b.id);
const TIERS = Object.keys(PT.tiers);
const RENDERERS = ['dom', 'css3d', 'canvas2d', 'webgl'];
const ASPECTS = Object.keys(SPEC.aspects);
const errs = [];
const warns = [];

// ───────── 1 扫描 + 校验外部插件 ─────────
const validate = (dir) => {
  const id = path.basename(dir);
  const E = (m) => errs.push(`${id}: ${m}`);
  const n0 = errs.length;
  const mp = path.join(dir, 'meta.json');
  if (!fs.existsSync(mp)) return E('缺 meta.json'), null;
  let m;
  try {
    m = rd(mp);
  } catch (e) {
    return E(`meta.json 不是合法 JSON：${e.message}`), null;
  }
  const str = (k, min = 1) => (typeof m[k] === 'string' && m[k].trim().length >= min) || E(`${k} 必须是非空字符串${min > 1 ? `（≥${min} 字）` : ''}`);
  const num = (v, k, lo = -Infinity, hi = Infinity) => (typeof v === 'number' && isFinite(v) && v >= lo && v <= hi) || E(`${k} 必须是 ${lo}~${hi} 的数字（现为 ${JSON.stringify(v)}）`);
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(m.id || '')) E(`id「${m.id}」必须匹配 ^[a-z][a-z0-9_]{2,31}$`);
  if (m.id !== id) E(`id「${m.id}」必须等于目录名「${id}」`);
  if (BIDS.includes(id)) E(`id「${id}」与内置原语重名`);
  str('name_zh');
  if (!TIERS.includes(m.tier)) E(`tier 必须是 ${TIERS.join(' / ')}`);
  if (!/^\d+\.\d+\.\d+$/.test(m.version || '')) E('version 必须是 x.y.z');
  if (!['draft', 'beta', 'stable'].includes(m.status)) E('status 必须是 draft / beta / stable');
  if (!RENDERERS.includes(m.renderer)) E(`renderer 必须是 ${RENDERERS.join(' / ')}`);
  if (!Array.isArray(m.slots) || !m.slots.length || m.slots.some((s) => !BIDS.includes(s))) E(`slots 必须是内置原语 id 的非空数组（${BIDS.join(' / ')}）`);
  else if (m.fallback_prim !== m.slots[0]) E(`fallback_prim「${m.fallback_prim}」必须等于 slots[0]「${m.slots[0]}」`);
  str('desc', 8);
  if (!Array.isArray(m.scenes) || !m.scenes.length) E('scenes 必须是非空字符串数组');
  if (!m.assets || typeof m.assets !== 'object') E('缺 assets');
  else {
    num(m.assets.min_images, 'assets.min_images', 0, 60);
    num(m.assets.max_images, 'assets.max_images', m.assets.min_images ?? 0, 60);
  }
  if (!m.duration) E('缺 duration');
  else {
    num(m.duration.min_sec, 'duration.min_sec', 0.5, 60);
    num(m.duration.max_sec, 'duration.max_sec', m.duration.min_sec ?? 0.5, 120);
  }
  if (!m.aspects || ASPECTS.some((a) => typeof m.aspects[a] !== 'string' || !m.aspects[a].trim())) E(`aspects 必须给出 ${ASPECTS.join(' / ')} 三个画幅的适配说明`);
  if (m.worlds !== 'all') E('worlds 必须是 "all"（所有插件原生适配 9 套世界主题）');
  if (!m.cost) E('缺 cost');
  else {
    num(m.cost.ms_per_frame, 'cost.ms_per_frame', 0, 1000);
    num(m.cost.gl_contexts, 'cost.gl_contexts', 0, PT.gl.maxContexts);
    if (m.renderer === 'webgl' && !(m.cost.gl_contexts >= 1)) E('renderer=webgl 时 cost.gl_contexts ≥ 1');
    if (m.renderer !== 'webgl' && m.cost.gl_contexts) E('非 webgl 插件 cost.gl_contexts 必须为 0');
    if (m.cost.ms_per_frame > PT.gl.frameBudgetMs) warns.push(`${id}: 预估 ${m.cost.ms_per_frame}ms/帧 > 预算 ${PT.gl.frameBudgetMs}ms`);
  }
  if (m.freq) {
    if (m.freq.maxPer != null) num(m.freq.maxPer, 'freq.maxPer', 1, 50);
    if (m.freq.cooldownSec != null) num(m.freq.cooldownSec, 'freq.cooldownSec', 0, 600);
  }
  if (m.rhythm_ok && (!Array.isArray(m.rhythm_ok) || m.rhythm_ok.some((r) => !['reveal', 'solo', 'reverse'].includes(r)))) E('rhythm_ok 只能含 reveal / solo / reverse');
  if (m.stage && !['content', 'station'].includes(m.stage)) E('stage 只能是 content / station');
  if (m.min_score != null) num(m.min_score, 'min_score', 0, 3);
  if (m.opts) for (const [k, o] of Object.entries(m.opts)) if (!o || !['bool', 'text', 'number'].includes(o.type) || !o.label) E(`opts.${k} 需要 {type: bool|text|number, label}`);
  if (m.preview_svg != null && (typeof m.preview_svg !== 'string' || /<script|\son\w+\s*=|javascript:/i.test(m.preview_svg))) E('preview_svg 只能是纯 SVG 片段（禁止 script / on* 事件）');
  const ix = path.join(dir, 'index.tsx');
  if (!fs.existsSync(ix)) E('缺 index.tsx');
  else {
    const src = fs.readFileSync(ix, 'utf8');
    if (!/export\s+default\s+definePlugin\s*(<[^>]*>)?\s*\(/.test(src)) E('index.tsx 必须 `export default definePlugin({ id, View })`');
    if (!src.includes(`'${id}'`) && !src.includes(`"${id}"`)) E(`index.tsx 里 definePlugin 的 id 必须是 '${id}'`);
  }
  const py = path.join(PYDIR, `${id}.py`);
  const hasPy = fs.existsSync(py);
  if (hasPy) {
    const ps = fs.readFileSync(py, 'utf8');
    if (!/class\s+Plugin\s*\(\s*BasePlugin\s*\)/.test(ps)) E(`pipeline/v2_plugins/${id}.py 必须定义 class Plugin(BasePlugin)`);
    if (!new RegExp(`ID\\s*=\\s*["']${id}["']`).test(ps)) E(`pipeline/v2_plugins/${id}.py 的 Plugin.ID 必须是 "${id}"`);
  } else warns.push(`${id}: 没有 pipeline/v2_plugins/${id}.py —— 编译器按默认规则调度（eligible 0.5、build {}，View 直接吃降级原语 s.d）`);
  if (errs.length > n0) return null;
  return { ...m, builtin: false, entry: `studio/src/v2/plugins/${id}/index.tsx`, compiler: hasPy ? `pipeline/v2_plugins/${id}.py` : null, stage: m.stage || 'content', rhythm_ok: m.rhythm_ok || ['reveal'] };
};

const dirs = fs.readdirSync(PLUG, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.')).map((d) => path.join(PLUG, d.name)).sort();
const ext = dirs.map(validate).filter(Boolean);
for (const f of fs.existsSync(PYDIR) ? fs.readdirSync(PYDIR) : []) {
  const id = f.replace(/\.py$/, '');
  if (f.endsWith('.py') && !f.startsWith('_') && !dirs.some((d) => path.basename(d) === id)) warns.push(`pipeline/v2_plugins/${f} 没有对应的前端目录 studio/src/v2/plugins/${id}/ → 编译器会忽略`);
}

// ───────── 2 内置原语条目 ─────────
const builtin = B.builtin.map((b) => ({ ...b, builtin: true, version: 'v2.5.1', status: 'stable', slots: [b.id], fallback_prim: b.id, worlds: 'all', entry: 'studio/src/v2/Prims.tsx', compiler: 'pipeline/v2_compile.py' }));
const extIds = new Set(ext.map((e) => e.id));
const planned = (B.planned || []).filter((p) => !extIds.has(p.id)).map((p) => ({ ...p, status: 'planned', builtin: false }));
const registry = {
  _doc: 'AUTO-GENERATED by tools/sync_plugins.mjs —— 不要手改（改 plugins/_builtin.json 或 plugins/<id>/meta.json 后重新运行同步）',
  version: 1,
  tiers: PT.tiers,
  plugins: [...builtin, ...ext.sort((a, b) => a.id.localeCompare(b.id))],
  planned,
};

// ───────── 3 Remotion 静态导入表 ─────────
const ts = [
  '// AUTO-GENERATED by tools/sync_plugins.mjs —— 不要手改。',
  '// 外部插件静态导入表（Remotion 打包必须静态 import）。新插件拷进 plugins/<id>/ 后运行：node tools/sync_plugins.mjs',
  "import type { V2PluginModule } from './types';",
  ...ext.map((e, i) => `import P${i} from './${e.id}';`),
  '',
  `export const PLUGINS: Record<string, V2PluginModule> = {${ext.map((e, i) => ` ${e.id}: P${i}`).join(',')}${ext.length ? ' ' : ''}};`,
  `export const PLUGIN_STAGE: Record<string, 'content' | 'station'> = {${ext.map((e) => ` ${e.id}: '${e.stage}'`).join(',')}${ext.length ? ' ' : ''}};`,
  '',
].join('\n');

// ───────── 4 9 套世界调色（直接执行 theme.ts，菜单配色与成片零漂移） ─────────
const palettes = async () => {
  try {
    const require = createRequire(path.join(STUDIO, 'package.json'));
    const esbuild = require('esbuild');
    const stub = { name: 'stub', setup(b) { b.onResolve({ filter: /^(remotion|react|react-dom)(\/.*)?$/ }, (a) => ({ path: a.path, namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'const f=function(){return f};const p=new Proxy(f,{get:(t,k)=>k==="__esModule"?false:p,apply:()=>p});module.exports=p;', loader: 'js' })); } };
    const r = await esbuild.build({ entryPoints: [path.join(V2, 'theme.ts')], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', plugins: [stub], logLevel: 'silent' });
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', r.outputFiles[0].text)(mod, mod.exports, require);
    const T = mod.exports;
    const out = {};
    for (const n of T.WORLD_NAMES) out[n] = T.worldFromLook(n);
    return out;
  } catch (e) {
    warns.push(`调色板计算失败（菜单页退回单色）：${e.message}`);
    return { crimson: { name: 'crimson', dark: true, bg0: '#0A0405', bg1: '#1E0A0D', card: '#120709', cardLine: 'rgba(245,238,227,0.14)', paper: '#EFE6D3', paperInk: '#1A1011', ink: '#F5EEE3', inkDim: 'rgba(245,238,227,0.62)', accent: '#E3262F', accent2: '#FFC83D', onAccent: '#FFF5EE', danger: '#E3262F', go: '#2FD27A', warn: '#F2B233', marker: '#FFC83D', sans: 'sans-serif', mono: 'monospace' } };
  }
};

const WORLD_ZH = { crimson: '红黑调查', midnight: '午夜深蓝', aurora: '极光紫', ember: '暖黑余烬', graphite: '电影石墨', lime: '石墨荧光绿', paper: '杂志暖纸', porcelain: '现代瓷白', sand: '暖沙金' };

const html = (pal) => {
  const DATA = {
    tiers: PT.tiers,
    items: [...registry.plugins, ...planned],
    worlds: Object.fromEntries(Object.entries(pal).map(([k, v]) => [k, { ...v, zh: WORLD_ZH[k] || k }])),
    aspects: Object.fromEntries(Object.entries(SPEC.aspects).map(([k, a]) => [k, { w: a.w, h: a.h, safe: a.safe, zone: a.zone, pad: SPEC.pad, rightReserve: a.rightReserve }])),
    climax: SPEC.climax,
    gl: PT.gl,
  };
  const js = JSON.stringify(DATA).replace(/</g, '\\u003c');
  return TEMPLATE.replace('__DATA__', () => js);
};

const TEMPLATE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>V2 动效菜谱 · P6 插件化点菜</title>
<style>
:root{--bg0:#0A0405;--bg1:#1E0A0D;--card:#160809;--line:rgba(255,255,255,.14);--ink:#F5EEE3;--dim:rgba(245,238,227,.62);--accent:#E3262F;--accent2:#FFC83D;--on:#fff;--paper:#EFE6D3;--pink:#1A1011;--danger:#E3262F;--go:#2FD27A;--warn:#F2B233;--sans:"Microsoft YaHei","PingFang SC",sans-serif;--mono:Consolas,monospace}
*{box-sizing:border-box}html,body{margin:0}body{background:radial-gradient(ellipse 90% 70% at 50% 0%,var(--bg1),var(--bg0));background-attachment:fixed;color:var(--ink);font:15px/1.6 var(--sans);padding-bottom:230px}
header{position:sticky;top:0;z-index:5;backdrop-filter:blur(10px);background:color-mix(in srgb,var(--bg0) 82%,transparent);border-bottom:1px solid var(--line);padding:14px 28px;display:flex;gap:22px;align-items:center;flex-wrap:wrap}
h1{font-size:20px;margin:0;font-weight:900;letter-spacing:.02em}h1 small{font:12px var(--mono);color:var(--accent);margin-left:8px;letter-spacing:.14em}
.grp{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.grp>b{font-size:12px;color:var(--dim);margin-right:4px;font-weight:600}
.chip{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:999px;padding:4px 10px;font:12px var(--sans);cursor:pointer;display:inline-flex;gap:6px;align-items:center}
.chip i{width:12px;height:12px;border-radius:50%;display:inline-block;border:1px solid rgba(127,127,127,.4)}.chip.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset;color:var(--accent)}
main{max-width:1500px;margin:0 auto;padding:18px 28px}
.tier{margin:26px 0 8px;display:flex;align-items:baseline;gap:14px;flex-wrap:wrap}.tier h2{margin:0;font-size:22px}.tier .badge{font:700 13px var(--mono);background:var(--accent);color:var(--on);border-radius:6px;padding:2px 8px}.tier p{margin:0;color:var(--dim);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;transition:border-color .15s}
.card.sel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent),0 10px 30px rgba(0,0,0,.25)}.card.planned{opacity:.5;filter:grayscale(.6)}
.pv{background:var(--bg0);display:flex;justify-content:center;align-items:center;height:210px;border-bottom:1px solid var(--line)}.pv svg{height:190px;width:auto;max-width:94%}
.bd{padding:12px 14px 14px;display:flex;flex-direction:column;gap:6px;flex:1}
.tt{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.tt h3{margin:0;font-size:17px}.tt code{font:12px var(--mono);color:var(--dim)}
.tag{font:11px var(--sans);border-radius:5px;padding:1px 6px;border:1px solid var(--line);color:var(--dim)}.tag.k{color:var(--accent);border-color:var(--accent)}.tag.g{color:var(--go);border-color:var(--go)}
.desc{font-size:13.5px}.kv{font-size:12.5px;color:var(--dim);display:grid;grid-template-columns:64px 1fr;gap:2px 8px}.kv b{color:var(--ink);font-weight:600}.kv .cur{color:var(--accent2)}
.pick{margin-top:auto;padding-top:8px;border-top:1px dashed var(--line);display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pick label{display:flex;gap:6px;align-items:center;cursor:pointer;font-weight:700}.pick input[type=checkbox]{accent-color:var(--accent);width:17px;height:17px}
.pick input[type=text]{background:transparent;border:1px solid var(--line);color:var(--ink);border-radius:6px;padding:3px 8px;font:12px var(--mono);width:150px}.pick .opt{font-size:12px;font-weight:400}
footer{position:fixed;left:0;right:0;bottom:0;z-index:6;background:color-mix(in srgb,var(--bg0) 92%,transparent);backdrop-filter:blur(10px);border-top:1px solid var(--line);padding:10px 28px;display:grid;grid-template-columns:1fr 360px;gap:16px}
pre{margin:0;max-height:170px;overflow:auto;background:rgba(0,0,0,.25);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:12px/1.5 var(--mono);color:var(--ink)}
.side{display:flex;flex-direction:column;gap:8px}.btn{background:var(--accent);color:var(--on);border:0;border-radius:8px;padding:8px 12px;font:700 14px var(--sans);cursor:pointer}.btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
.warn{font-size:12px;color:var(--warn)}.ok{font-size:12px;color:var(--go)}.hint{font-size:12px;color:var(--dim)}
</style>
</head>
<body>
<header>
  <h1>V2 动效菜谱<small>P6 · PLUGIN MENU</small></h1>
  <div class="grp" id="worlds"><b>世界</b></div>
  <div class="grp" id="aspects"><b>画幅</b></div>
</header>
<main id="main"></main>
<footer>
  <div><div class="hint" id="sum"></div><pre id="out"></pre></div>
  <div class="side">
    <div class="grp" id="modes"><b>模式</b></div>
    <div class="hint" id="modeHint"></div>
    <button class="btn" id="dl">下载 v2_menu.json</button>
    <div class="hint">放进 work/&lt;期号&gt;/ 根目录，v2_compile.py 自动读取（优先于 narrative.json 的 v2）</div>
    <button class="btn ghost" id="copy">复制 menu_picks 片段</button>
    <button class="btn ghost" id="copyAll">复制完整 "v2" 对象（含世界 / 画幅）</button>
    <div id="msg"></div>
  </div>
</footer>
<script>
const D = __DATA__;
const TZ = { narrative: ['A', '叙事主菜', '高频主力（目标 ~60% 时长），每个都在表达语义：数字、清单、结论、证物。'], spatial: ['B', '空间穿梭', '中频穿插：单期 2–4 次、间隔 ≥25s。内置 flow 沿用 legacy 高潮规则（≤2 次），其余名额留给 3D 走廊 / 航线插件。'], hero_fx: ['C', '王炸大招', '低频稀缺：单期 1–2 次、间隔 ≥60s。内置 burst 沿用 legacy 规则（≤2 次、≥25s），新插件按 60s 冷却调度。'] };
const MODES = { prefer: '钉段优先，未钉段的点菜加分，其余自动（推荐）', only: '只上点了的 B / C 类大招与插件；A 类内置主菜常驻', auto: '全自动：menu_picks 只记录不生效' };
const st = { world: 'crimson', aspect: '16:9', mode: 'prefer', sel: {} };
try { Object.assign(st, JSON.parse(localStorage.getItem('v2menu') || '{}')); } catch (e) {}
const nextAt = () => 1 + Math.max(0, ...Object.values(st.sel).map((v) => v.at || 0));
const save = () => { try { localStorage.setItem('v2menu', JSON.stringify(st)); } catch (e) {} };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const applyWorld = () => {
  const w = D.worlds[st.world] || Object.values(D.worlds)[0];
  const r = document.documentElement.style;
  const m = { '--bg0': w.bg0, '--bg1': w.bg1, '--card': w.card, '--line': w.cardLine, '--ink': w.ink, '--dim': w.inkDim, '--accent': w.accent, '--accent2': w.accent2, '--on': w.onAccent, '--paper': w.paper, '--pink': w.paperInk, '--danger': w.danger, '--go': w.go, '--warn': w.warn };
  for (const k in m) if (m[k]) r.setProperty(k, m[k]);
  if (w.sans) r.setProperty('--sans', w.sans);
};
// ── 示意图：在内容盒（cw×ch）里用主题变量画几何示意，不放视频 ──
const R = (x, y, w, h, f, o = '') => '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + Math.min(w, h) * 0.06 + '" fill="' + f + '" ' + o + '/>';
const T = (x, y, s, t, f = 'var(--ink)', a = 'start', wt = 900) => '<text x="' + x + '" y="' + y + '" font-size="' + s + '" fill="' + f + '" text-anchor="' + a + '" font-weight="' + wt + '" font-family="var(--sans)">' + esc(t) + '</text>';
const head = (W, H) => R(0, 0, W * 0.34, H * 0.035, 'var(--ink)') + R(0, H * 0.06, W * 0.12, H * 0.012, 'var(--accent)');
const S = {
  evidence: (W, H) => head(W, H) + '<g transform="rotate(-3 ' + W / 2 + ' ' + H / 2 + ')">' + R(W * 0.06, H * 0.16, W * 0.78, H * 0.7, 'var(--paper)') + R(W * 0.1, H * 0.2, W * 0.7, H * 0.6, 'var(--bg1)') + '<polyline points="' + [0.12, 0.7, 0.25, 0.55, 0.38, 0.62, 0.52, 0.38, 0.66, 0.45, 0.78, 0.28].map((v, i) => (i % 2 ? v * H : v * W)).join(' ') + '" fill="none" stroke="var(--go)" stroke-width="' + W * 0.012 + '"/>' + R(W * 0.48, H * 0.32, W * 0.22, H * 0.08, 'var(--marker,var(--accent2))', 'opacity=".55"') + '</g><circle cx="' + W * 0.6 + '" cy="' + H * 0.36 + '" r="' + H * 0.16 + '" fill="none" stroke="var(--accent)" stroke-width="' + W * 0.008 + '"/>',
  notes: (W, H) => head(W, H) + [0, 1, 2].map((i) => R(W * (0.02 + i * 0.33), H * 0.2, W * 0.29, H * 0.66, i === 1 ? 'var(--accent)' : 'var(--card)', 'stroke="var(--line)"') + T(W * (0.165 + i * 0.33), H * 0.6, H * 0.16, i === 1 ? '+38%' : '??', i === 1 ? 'var(--on)' : 'var(--dim)', 'middle')).join(''),
  checklist: (W, H) => head(W, H) + [0, 1, 2].map((i) => R(0, H * (0.18 + i * 0.25), W * 0.96, H * 0.2, 'var(--card)', 'stroke="var(--line)"') + '<circle cx="' + W * 0.06 + '" cy="' + H * (0.28 + i * 0.25) + '" r="' + H * 0.05 + '" fill="' + ['var(--go)', 'var(--danger)', 'var(--warn)'][i] + '"/>' + R(W * 0.12, H * (0.26 + i * 0.25), W * (0.5 - i * 0.08), H * 0.04, 'var(--ink)') + R(W * 0.78, H * (0.22 + i * 0.25), W * 0.15, H * 0.12, 'none', 'stroke="' + ['var(--go)', 'var(--danger)', 'var(--warn)'][i] + '" stroke-width="2"')).join(''),
  verdict: (W, H) => '<g transform="rotate(1.5 ' + W / 2 + ' ' + H / 2 + ')">' + R(W * 0.04, H * 0.04, W * 0.9, H * 0.9, 'var(--paper)') + [0, 1, 2].map((i) => R(W * 0.1, H * (0.24 + i * 0.18), W * (0.7 - i * 0.1), H * 0.08, i ? 'var(--pink)' : 'var(--marker,var(--accent2))', i ? '' : 'opacity=".7"')).join('') + '</g>' + '<g transform="rotate(-8 ' + W * 0.72 + ' ' + H * 0.8 + ')">' + R(W * 0.58, H * 0.7, W * 0.28, H * 0.18, 'none', 'stroke="var(--danger)" stroke-width="' + W * 0.012 + '"') + T(W * 0.72, H * 0.83, H * 0.09, '结论', 'var(--danger)', 'middle') + '</g>',
  contrast: (W, H) => R(0, H * 0.12, W * 0.42, H * 0.76, 'var(--card)', 'stroke="var(--line)"') + T(W * 0.21, H * 0.56, H * 0.15, '??', 'var(--dim)', 'middle') + R(W * 0.58, H * 0.12, W * 0.42, H * 0.76, 'var(--accent)') + T(W * 0.79, H * 0.56, H * 0.15, '−12%', 'var(--on)', 'middle') + '<line x1="' + W * 0.3 + '" y1="' + H * 0.5 + '" x2="' + W * 0.7 + '" y2="' + H * 0.5 + '" stroke="var(--accent2)" stroke-width="' + H * 0.02 + '"/>' + '<circle cx="' + W / 2 + '" cy="' + H / 2 + '" r="' + H * 0.09 + '" fill="var(--accent2)"/>' + T(W / 2, H * 0.535, H * 0.08, 'VS', 'var(--bg0)', 'middle'),
  bars: (W, H) => head(W, H) + R(0, H * 0.16, W, H * 0.8, 'var(--card)', 'stroke="var(--line)"') + [0.45, 0.8, 0.6].map((v, i) => R(W * (0.12 + i * 0.3), H * 0.26, W * 0.16, H * 0.6, 'none', 'stroke="var(--line)" stroke-width="2"') + R(W * (0.13 + i * 0.3), H * (0.86 - 0.58 * v), W * 0.14, H * 0.58 * v, i === 1 ? 'var(--accent)' : 'var(--accent2)', 'opacity=".85"')).join(''),
  mood: (W, H) => '<defs><linearGradient id="mg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent2)" stop-opacity=".35"/><stop offset="1" stop-color="var(--bg0)"/></linearGradient></defs>' + R(0, 0, W, H, 'url(#mg)') + '<path d="M0 ' + H * 0.72 + ' L' + W * 0.3 + ' ' + H * 0.45 + ' L' + W * 0.5 + ' ' + H * 0.62 + ' L' + W * 0.75 + ' ' + H * 0.35 + ' L' + W + ' ' + H * 0.6 + ' V' + H + ' H0Z" fill="var(--card)" opacity=".8"/>' + T(W * 0.05, H * 0.9, H * 0.1, '氛围标题压图'),
  chapter: (W, H) => R(W * 0.08, H * 0.06, W * 0.84, H * 0.88, 'var(--paper)') + R(W * 0.08, H * 0.06, W * 0.84, H * 0.1, 'var(--accent)') + T(W / 2, H * 0.5, H * 0.13, '第二章', 'var(--pink)', 'middle') + '<g transform="rotate(-12 ' + W * 0.3 + ' ' + H * 0.8 + ')">' + R(W * 0.02, H * 0.76, W * 0.6, H * 0.06, 'var(--warn)') + '</g>',
  flow: (W, H) => [0, 1, 2, 3].map((i) => { const x = W * (0.03 + i * 0.25), y = H * (i % 2 ? 0.58 : 0.22); return (i < 3 ? '<path d="M' + (x + W * 0.18) + ' ' + (y + H * 0.1) + ' C' + (x + W * 0.25) + ' ' + (y + H * 0.1) + ' ' + (x + W * 0.2) + ' ' + (H * (i % 2 ? 0.32 : 0.68)) + ' ' + (x + W * 0.25) + ' ' + (H * (i % 2 ? 0.32 : 0.68)) + '" stroke="var(--accent)" stroke-width="' + H * 0.025 + '" fill="none"/>' : '') + R(x, y, W * 0.19, H * 0.2, i === 3 ? 'var(--accent)' : 'var(--card)', 'stroke="var(--line)"'); }).join(''),
  burst: (W, H) => [0, 1, 2, 3, 4, 5].map((i) => { const a = i * 1.047 + 0.3, r = Math.min(W, H) * 0.36; const x = W / 2 + Math.cos(a) * r * 1.2 - W * 0.09, y = H / 2 + Math.sin(a) * r - H * 0.08; return '<g transform="rotate(' + (i * 17 - 40) + ' ' + (x + W * 0.09) + ' ' + (y + H * 0.08) + ')">' + R(x, y, W * 0.18, H * 0.16, 'var(--paper)') + R(x + W * 0.01, y + H * 0.015, W * 0.16, H * 0.13, 'var(--bg1)') + '</g>'; }).join('') + R(W * 0.36, H * 0.34, W * 0.28, H * 0.32, 'var(--accent)'),
  _spatial: (W, H) => [0, 1, 2, 3, 4].map((i) => { const k = 1 - i * 0.17; return R(W / 2 - W * 0.4 * k, H / 2 - H * 0.36 * k, W * 0.8 * k, H * 0.72 * k, 'none', 'stroke="var(--accent)" stroke-opacity="' + (1 - i * 0.18) + '" stroke-width="2"'); }).join('') + '<path d="M' + W * 0.1 + ' ' + H * 0.9 + ' L' + W / 2 + ' ' + H / 2 + ' L' + W * 0.9 + ' ' + H * 0.9 + '" stroke="var(--accent2)" fill="none" stroke-width="2"/>',
  _hero_fx: (W, H) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => { const a = i * 0.785; return '<g transform="translate(' + (W / 2 + Math.cos(a) * W * 0.32) + ' ' + (H / 2 + Math.sin(a) * H * 0.32) + ') rotate(' + i * 33 + ') scale(' + (0.6 + (i % 3) * 0.25) + ')">' + R(-W * 0.07, -H * 0.06, W * 0.14, H * 0.12, i % 2 ? 'var(--accent)' : 'var(--accent2)') + '</g>'; }).join('') + '<circle cx="' + W / 2 + '" cy="' + H / 2 + '" r="' + H * 0.1 + '" fill="var(--ink)"/>',
  _narrative: (W, H) => head(W, H) + R(0, H * 0.18, W, H * 0.7, 'var(--card)', 'stroke="var(--line)"') + R(W * 0.08, H * 0.32, W * 0.5, H * 0.08, 'var(--accent)') + R(W * 0.08, H * 0.5, W * 0.7, H * 0.06, 'var(--dim)'),
};
const frame = (it) => {
  const A = D.aspects[st.aspect];
  const cx = A.safe.x + A.pad, cy = A.safe.y + A.pad, cw = A.safe.w - 2 * A.pad - A.rightReserve, ch = A.safe.h - 2 * A.pad;
  const draw = it.preview_svg ? () => it.preview_svg : S[it.id] || S['_' + it.tier] || S._narrative;
  let z = '';
  if (A.zone) z = '<rect x="' + A.zone.x + '" y="' + A.zone.y + '" width="' + A.zone.w + '" height="' + A.zone.h + '" fill="var(--danger)" opacity=".18"/><text x="' + (A.zone.x + A.zone.w / 2) + '" y="' + (A.zone.y + 80) + '" font-size="34" fill="var(--danger)" text-anchor="middle" writing-mode="tb" font-family="var(--sans)">交互区</text>';
  return '<svg viewBox="0 0 ' + A.w + ' ' + A.h + '" xmlns="http://www.w3.org/2000/svg"><rect width="' + A.w + '" height="' + A.h + '" fill="var(--bg1)"/><rect x="' + A.safe.x + '" y="' + A.safe.y + '" width="' + A.safe.w + '" height="' + A.safe.h + '" fill="none" stroke="var(--line)" stroke-dasharray="14 10" stroke-width="3"/>' + z + '<svg x="' + cx + '" y="' + cy + '" width="' + cw + '" height="' + ch + '" viewBox="0 0 ' + cw + ' ' + ch + '">' + draw(cw, ch) + '</svg></svg>';
};
const tags = (it) => [it.builtin ? '<span class="tag k">内置</span>' : it.status === 'planned' ? '<span class="tag">即将上线 · ' + esc(it.phase || '') + '</span>' : '<span class="tag g">外部插件 v' + esc(it.version) + '</span>', it.renderer ? '<span class="tag">' + esc({ dom: 'DOM', css3d: 'CSS 3D', canvas2d: 'Canvas2D', webgl: 'WebGL' }[it.renderer] || it.renderer) + '</span>' : '', it.role ? '<span class="tag">' + esc(it.role) + '</span>' : '', it.status && !it.builtin && it.status !== 'planned' ? '<span class="tag">' + esc(it.status) + '</span>' : ''].join('');
const freqText = (it) => {
  const t = D.tiers[it.tier] || {};
  if (it.freq_note) return it.freq_note;
  const f = it.freq || {};
  return (t.maxPer ? '层级：单期 ≤' + t.maxPer + ' 次、间隔 ≥' + t.cooldownSec + 's' : '层级：不限次（防单调 ≤35% 时长）') + (f.maxPer ? ' · 本插件 ≤' + f.maxPer + ' 次' : '') + (f.cooldownSec ? ' · 冷却 ' + f.cooldownSec + 's' : '');
};
const card = (it) => {
  const sel = st.sel[it.id];
  const pl = it.status === 'planned';
  const asp = it.aspects ? Object.entries(it.aspects).map(([k, v]) => '<span class="' + (k === st.aspect ? 'cur' : '') + '">' + k + '：' + esc(v) + '</span>').join('<br>') : '—';
  const a = it.assets || {};
  const cost = it.cost ? (it.cost.ms_per_frame ? '≈+' + it.cost.ms_per_frame + 'ms/帧' : 'DOM 基线') + (it.cost.gl_contexts ? ' · GL 上下文 ' + it.cost.gl_contexts : '') + (it.cost.note && it.cost.note !== 'DOM 基线' ? '（' + esc(it.cost.note) + '）' : '') : '—';
  const opts = !pl && it.opts ? Object.entries(it.opts).map(([k, o]) => '<label class="opt"><input type="' + (o.type === 'bool' ? 'checkbox' : 'text') + '" data-opt="' + esc(k) + '" data-id="' + esc(it.id) + '" ' + (o.type === 'bool' && (sel?.opts?.[k] ?? o.default) ? 'checked' : '') + ' value="' + (o.type !== 'bool' ? esc(sel?.opts?.[k] ?? o.default ?? '') : '') + '">' + esc(o.label) + '</label>').join('') : '';
  return '<div class="card' + (sel ? ' sel' : '') + (pl ? ' planned' : '') + '"><div class="pv">' + frame(it) + '</div><div class="bd"><div class="tt"><h3>' + esc(it.name_zh) + '</h3><code>' + esc(it.id) + '</code>' + tags(it) + '</div><div class="desc">' + esc(it.desc) + '</div><div class="kv"><b>适用场景</b><span>' + esc((it.scenes || []).join(' · ') || '—') + '</span><b>素材要求</b><span>' + esc(a.needs || (a.min_images != null ? a.min_images + '~' + a.max_images + ' 张图' : '—')) + '</span><b>冷却频控</b><span>' + esc(pl ? '—' : freqText(it)) + '</span><b>三画幅</b><span>' + asp + '</span><b>预估耗时</b><span>' + cost + '</span><b>降级原语</b><span>' + esc(it.builtin ? '自身（内置）' : (it.fallback_prim || (it.slots || [])[0] || '—') + (it.slots && it.slots.length > 1 ? '（可接管 ' + it.slots.join(' / ') + '）' : '')) + '</span></div>' + (pl ? '' : '<div class="pick"><label><input type="checkbox" data-pick="' + esc(it.id) + '" ' + (sel ? 'checked' : '') + '>点这道菜</label><input type="text" placeholder="钉段 seg_06,seg_12" data-seg="' + esc(it.id) + '" value="' + esc(sel?.seg || '') + '">' + opts + '</div>') + '</div></div>';
};
const render = () => {
  applyWorld();
  document.getElementById('worlds').innerHTML = '<b>世界</b>' + Object.entries(D.worlds).map(([k, w]) => '<button class="chip' + (k === st.world ? ' on' : '') + '" data-world="' + k + '"><i style="background:linear-gradient(135deg,' + w.bg1 + ' 50%,' + w.accent + ' 50%)"></i>' + esc(w.zh) + '</button>').join('');
  document.getElementById('aspects').innerHTML = '<b>画幅</b>' + Object.keys(D.aspects).map((k) => '<button class="chip' + (k === st.aspect ? ' on' : '') + '" data-aspect="' + k + '">' + k + '</button>').join('');
  document.getElementById('modes').innerHTML = '<b>模式</b>' + Object.keys(MODES).map((k) => '<button class="chip' + (k === st.mode ? ' on' : '') + '" data-mode="' + k + '">' + k + '</button>').join('');
  document.getElementById('modeHint').textContent = MODES[st.mode];
  document.getElementById('main').innerHTML = ['narrative', 'spatial', 'hero_fx'].map((t) => { const z = TZ[t]; const its = D.items.filter((i) => i.tier === t); return '<section><div class="tier"><span class="badge">' + z[0] + ' 类</span><h2>' + z[1] + ' <small style="font:13px var(--mono);color:var(--dim)">' + t + '</small></h2><p>' + esc(z[2]) + '</p></div><div class="grid">' + its.map(card).join('') + '</div></section>'; }).join('');
  out();
};
const picks = () => Object.entries(st.sel).map((e, i) => [e, i]).sort((a, b) => (a[0][1].at ?? 1e9 + a[1]) - (b[0][1].at ?? 1e9 + b[1])).map(([e]) => e).map(([id, v]) => { const o = { plugin: id }; const segs = (v.seg || '').split(/[,，\s]+/).filter(Boolean); if (segs.length === 1) o.seg = segs[0]; else if (segs.length) o.seg = segs; if (v.opts && Object.keys(v.opts).length) o.opts = v.opts; return o; });
const out = () => {
  const p = picks();
  const frag = '"menu_mode": "' + st.mode + '",\n"menu_picks": ' + JSON.stringify(p, null, 2);
  document.getElementById('out').textContent = frag;
  const by = { narrative: 0, spatial: 0, hero_fx: 0 };
  const segs = {};
  const w = [];
  for (const o of p) { const it = D.items.find((i) => i.id === o.plugin); if (!it) continue; by[it.tier]++; for (const s of [].concat(o.seg || [])) { if (!/^seg_\d+$/.test(s)) w.push('钉段「' + s + '」格式应为 seg_06'); if (segs[s]) w.push(s + ' 被 ' + segs[s] + ' 与 ' + o.plugin + ' 同时钉住（只有先到的生效）'); segs[s] = o.plugin; } }
  const hero = p.filter((o) => (D.items.find((i) => i.id === o.plugin) || {}).tier === 'hero_fx').reduce((n, o) => n + Math.max(1, [].concat(o.seg || []).length), 0);
  if (hero > (D.tiers.hero_fx.maxPer || 2)) w.push('C 类王炸单期最多 ' + D.tiers.hero_fx.maxPer + ' 次，多点的会被降为备选');
  const sp = p.filter((o) => (D.items.find((i) => i.id === o.plugin) || {}).tier === 'spatial').reduce((n, o) => n + Math.max(1, [].concat(o.seg || []).length), 0);
  if (sp > (D.tiers.spatial.maxPer || 4)) w.push('B 类空间穿梭单期最多 ' + D.tiers.spatial.maxPer + ' 次');
  document.getElementById('sum').innerHTML = '已点 ' + p.length + ' 道：A ' + by.narrative + ' · B ' + by.spatial + ' · C ' + by.hero_fx + ' —— 下载 v2_menu.json 放进 work/&lt;期号&gt;/（或粘贴进 narrative.json 的 "v2": { … }）' + (w.length ? '<div class="warn">⚠ ' + w.map(esc).join('<br>⚠ ') + '</div>' : '');
};
const copy = (txt) => {
  const msg = document.getElementById('msg');
  const done = () => { msg.className = 'ok'; msg.textContent = '已复制到剪贴板'; setTimeout(() => (msg.textContent = ''), 2200); };
  const fallback = () => { const ta = document.createElement('textarea'); ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy') ? done() : (msg.className = 'warn', msg.textContent = '复制失败：请手动选中上方文本 Ctrl+C'); } catch (e) { msg.className = 'warn'; msg.textContent = '复制失败：请手动选中上方文本 Ctrl+C'; } ta.remove(); };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(done, fallback); else fallback();
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-world],[data-aspect],[data-mode]');
  if (b) { if (b.dataset.world) st.world = b.dataset.world; if (b.dataset.aspect) st.aspect = b.dataset.aspect; if (b.dataset.mode) st.mode = b.dataset.mode; save(); render(); }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.pick) { if (t.checked) st.sel[t.dataset.pick] = st.sel[t.dataset.pick] || { seg: '', opts: {}, at: nextAt() }; else delete st.sel[t.dataset.pick]; save(); render(); return; }
  if (t.dataset.opt && st.sel[t.dataset.id]) { st.sel[t.dataset.id].opts = st.sel[t.dataset.id].opts || {}; st.sel[t.dataset.id].opts[t.dataset.opt] = t.type === 'checkbox' ? t.checked : t.value; save(); out(); }
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.seg) { st.sel[t.dataset.seg] = st.sel[t.dataset.seg] || { seg: '', opts: {}, at: nextAt() }; st.sel[t.dataset.seg].seg = t.value; const cb = document.querySelector('[data-pick="' + t.dataset.seg + '"]'); if (cb && !cb.checked) { cb.checked = true; cb.closest('.card').classList.add('sel'); } save(); out(); }
});
const menuObj = () => ({ aspect: st.aspect, world: st.world, menu_mode: st.mode, menu_picks: picks() });
const download = () => {
  const msg = document.getElementById('msg');
  const blob = new Blob([JSON.stringify(menuObj(), null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'v2_menu.json'; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  msg.className = 'ok'; msg.textContent = '已下载 v2_menu.json（' + picks().length + ' 道）→ 放进 work/<期号>/ 根目录'; setTimeout(() => (msg.textContent = ''), 3200);
};
document.getElementById('dl').onclick = download;
document.getElementById('copy').onclick = () => copy(document.getElementById('out').textContent);
document.getElementById('copyAll').onclick = () => copy('"v2": ' + JSON.stringify(menuObj(), null, 2));
render();
</script>
</body>
</html>
`;

// ───────── 5 写出 ─────────
const pal = await palettes();
const outs = [
  [path.join(PLUG, 'registry.json'), JSON.stringify(registry, null, 1) + '\n'],
  [path.join(PLUG, 'index.ts'), ts],
  [path.join(ROOT, 'index_v2.html'), html(pal)],
];
let changed = 0;
if (!CHECK) {
  for (const [p, c] of outs) {
    const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (old !== c) {
      fs.writeFileSync(p, c, 'utf8');
      changed++;
    }
  }
}
const tierN = (t) => registry.plugins.filter((e) => e.tier === t).length;
console.log(`[sync_plugins] 内置 ${builtin.length} · 外部插件 ${ext.length}${ext.length ? '（' + ext.map((e) => e.id).join(', ') + '）' : ''} · 预留 ${planned.length} · A ${tierN('narrative')} / B ${tierN('spatial')} / C ${tierN('hero_fx')} · 世界 ${Object.keys(pal).length} 套`);
console.log(CHECK ? '[sync_plugins] --check：只校验，未写文件' : `[sync_plugins] 写出 ${changed}/${outs.length} 个文件变化 → studio/src/v2/plugins/registry.json · studio/src/v2/plugins/index.ts · index_v2.html`);
for (const w of warns) console.log('[sync_plugins] WARN:', w);
for (const e of errs) console.log('[sync_plugins] ERROR:', e);
console.log(`[sync_plugins] ${errs.length ? 'FAIL' : 'PASS'}  meta 校验（${errs.length} ERROR · ${warns.length} WARN）`);
process.exit(errs.length ? 1 : 0);
