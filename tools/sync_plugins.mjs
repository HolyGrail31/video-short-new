#!/usr/bin/env node
// P6-0 一键同步：内置 10 原语 + 外部插件 + v2_demos 本地演示视频
//   → studio/src/v2/plugins/registry.json
//   → studio/src/v2/plugins/index.ts
//   → 根目录 index_v2.html
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STUDIO = path.join(ROOT, 'studio');
const V2 = path.join(STUDIO, 'src', 'v2');
const PLUG = path.join(V2, 'plugins');
const PYDIR = path.join(ROOT, 'pipeline', 'v2_plugins');
const DEMOS_DIR = path.join(ROOT, 'v2_demos');
const DEMO_EXTS = ['.mp4', '.webm', '.webp', '.gif'];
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
  if (m.stage && !['content', 'station', 'fullbleed'].includes(m.stage)) E('stage 只能是 content / station / fullbleed');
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

// ───────── 2 内置原语条目 + 本地演示视频扫描 ─────────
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

const scanDemos = () => {
  if (!fs.existsSync(DEMOS_DIR)) {
    if (!CHECK) {
      fs.mkdirSync(DEMOS_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(DEMOS_DIR, '放演示视频说明.txt'),
        '把动效的演示视频放进这个文件夹，文件名改成对应的英文名即可，例如：\n'
        + '  card_eruption.mp4\n'
        + '  fisheye_mark.mp4\n'
        + '  notes.mp4\n\n'
        + '支持格式：.mp4 / .webm / .webp / .gif\n'
        + '放完后双击根目录 sync_plugins.cmd，刷新 index_v2.html 即可直接播放。\n',
        'utf8',
      );
    }
    return {};
  }
  const map = {};
  for (const f of fs.readdirSync(DEMOS_DIR)) {
    const extn = path.extname(f).toLowerCase();
    if (!DEMO_EXTS.includes(extn)) continue;
    const id = path.basename(f, path.extname(f));
    const prio = DEMO_EXTS.indexOf(extn);
    if (!map[id] || prio < map[id].prio) {
      map[id] = { src: `v2_demos/${f}`, kind: extn === '.mp4' || extn === '.webm' ? 'video' : 'img', prio };
    }
  }
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { src: v.src, kind: v.kind }]));
};

// ───────── 3 Remotion 静态导入表 ─────────
const ts = [
  '// AUTO-GENERATED by tools/sync_plugins.mjs —— 不要手改。',
  '// 外部插件静态导入表（Remotion 打包必须静态 import）。新插件拷进 plugins/<id>/ 后运行：node tools/sync_plugins.mjs',
  "import type { V2PluginModule } from './types';",
  ...ext.map((e, i) => `import P${i} from './${e.id}';`),
  '',
  `export const PLUGINS: Record<string, V2PluginModule> = {${ext.map((e, i) => ` ${e.id}: P${i}`).join(',')}${ext.length ? ' ' : ''}};`,
  `export const PLUGIN_STAGE: Record<string, 'content' | 'station' | 'fullbleed'> = {${ext.map((e) => ` ${e.id}: '${e.stage}'`).join(',')}${ext.length ? ' ' : ''}};`,
  '',
].join('\n');

// ───────── 4 9 套世界调色 ─────────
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

const html = (pal, demos) => {
  const items = [...registry.plugins, ...planned].map((it) => (demos[it.id] ? { ...it, demo: demos[it.id] } : it));
  const DATA = {
    tiers: PT.tiers,
    items,
    worlds: Object.fromEntries(Object.entries(pal).map(([k, v]) => [k, { ...v, zh: WORLD_ZH[k] || k }])),
    aspects: Object.fromEntries(Object.entries(SPEC.aspects).map(([k, a]) => [k, { w: a.w, h: a.h, safe: a.safe, zone: a.zone, pad: SPEC.pad, rightReserve: a.rightReserve }])),
    climax: SPEC.climax,
    gl: PT.gl,
  };
  const js = JSON.stringify(DATA).replace(/</g, '\\u003c');
  return TEMPLATE.replace('__DATA__', () => js);
};

const TEMPLATE = String.raw`<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>V2 动效点菜台</title>
<style>
:root{
  --bg0:#0A0405;--bg1:#1E0A0D;--card:#160809;--line:rgba(255,255,255,.14);--line-strong:rgba(255,255,255,.26);
  --ink:#F5EEE3;--dim:rgba(245,238,227,.66);--accent:#E3262F;--accent2:#FFC83D;--on:#FFF5EE;
  --paper:#EFE6D3;--pink:#1A1011;--danger:#E3262F;--go:#2FD27A;--warn:#F2B233;--marker:#FFC83D;
  --shadow:rgba(0,0,0,.5);
  --surf:rgba(255,255,255,.045);--surf2:rgba(255,255,255,.09);--inset:rgba(0,0,0,.32);--backdrop:rgba(4,5,8,.72);
  --accent-soft:color-mix(in srgb,var(--accent) 16%,transparent);
  --accent-mid:color-mix(in srgb,var(--accent) 42%,transparent);
  --sb-w:368px;--sticky-h:100px;--radius:13px;
  --sans:"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  --mono:"Cascadia Code","JetBrains Mono",Consolas,monospace;
}
html[data-theme="light"]{
  --surf:rgba(20,16,12,.045);--surf2:rgba(20,16,12,.09);--inset:rgba(20,16,12,.06);
  --line-strong:rgba(20,16,12,.26);--backdrop:rgba(16,12,8,.46);
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  background:radial-gradient(ellipse 90% 60% at 30% -10%,var(--bg1),var(--bg0));
  background-attachment:fixed;color:var(--ink);font:14px/1.5 var(--sans);
  -webkit-font-smoothing:antialiased;overflow-x:hidden;
}
body.modal-open{overflow:hidden}
button,input{font:inherit;color:inherit}
button{cursor:pointer}
[hidden]{display:none !important}
::-webkit-scrollbar{width:8px;height:8px}
::-webkit-scrollbar-thumb{background:var(--line-strong);border-radius:99px}

/* ── 顶部栏 ────────────────────────────────────────── */
.sticky-top{position:sticky;top:0;z-index:40}
.topbar{
  min-height:54px;display:flex;align-items:center;gap:12px;padding:7px 18px;
  background:color-mix(in srgb,var(--bg0) 90%,transparent);
  backdrop-filter:blur(16px);border-bottom:1px solid var(--line);
}
.brand{display:flex;align-items:center;gap:10px;flex:0 0 auto}
.brand-dot{
  width:28px;height:28px;border-radius:8px;display:grid;place-items:center;
  background:var(--accent);color:var(--on);font:900 13px var(--mono);
}
.brand h1{margin:0;font-size:16px;font-weight:800;white-space:nowrap}
.brand small{font:600 11.5px var(--sans);color:var(--dim);margin-left:7px}

.search-box{
  flex:1 1 240px;max-width:420px;min-width:150px;height:34px;padding:0 10px;
  display:flex;align-items:center;gap:8px;border-radius:9px;
  background:var(--surf);border:1px solid var(--line);
}
.search-box:focus-within{border-color:var(--accent);background:var(--inset)}
.search-box svg{flex:0 0 auto;opacity:.55}
.search-box input{flex:1;min-width:0;border:0;outline:0;background:transparent;font-size:13px}
.search-box input::placeholder{color:var(--dim)}
.search-clear{border:0;background:transparent;color:var(--dim);width:20px;height:20px;border-radius:5px;padding:0}
.search-clear:hover{background:var(--surf2);color:var(--ink)}
.search-box kbd{padding:1px 5px;border-radius:5px;border:1px solid var(--line);color:var(--dim);font:10.5px var(--mono);white-space:nowrap}

.top-controls{display:flex;align-items:center;gap:8px;margin-left:auto;flex:0 0 auto;flex-wrap:wrap}
.world-wrap{position:relative}
.ctrl-btn{
  height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--line);
  background:var(--surf);font-size:12.5px;font-weight:600;
  display:inline-flex;align-items:center;gap:7px;white-space:nowrap;
}
.ctrl-btn:hover{border-color:var(--line-strong);background:var(--surf2)}
.swatch{width:13px;height:13px;border-radius:50%;display:inline-block;border:1px solid var(--line-strong);flex:0 0 auto}

.world-pop{
  position:absolute;top:calc(100% + 8px);right:0;z-index:60;width:316px;
  padding:12px;border-radius:14px;background:var(--card);border:1px solid var(--line-strong);
  box-shadow:0 18px 50px var(--shadow);
}
.wp-title{font-size:11px;font-weight:700;color:var(--dim);margin:2px 0 7px}
.wp-title:not(:first-child){margin-top:11px}
.wp-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.wp-item{
  display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;
  border:1px solid var(--line);background:var(--surf);font-size:12px;text-align:left;
}
.wp-item:hover{border-color:var(--line-strong);background:var(--surf2)}
.wp-item.on{border-color:var(--accent);background:var(--accent-soft);font-weight:700}

.seg-group{
  display:inline-flex;align-items:center;padding:2px;height:34px;border-radius:9px;
  background:var(--surf);border:1px solid var(--line);gap:2px;
}
.seg-btn{
  height:28px;padding:0 9px;border:0;border-radius:7px;background:transparent;
  color:var(--dim);font-size:12px;font-weight:600;white-space:nowrap;
}
.seg-btn:hover{color:var(--ink)}
.seg-btn.on{background:var(--accent);color:var(--on)}

.sb-toggle{
  height:34px;padding:0 11px;border-radius:9px;border:1px solid var(--accent-mid);
  background:var(--accent-soft);font-size:12.5px;font-weight:700;
  display:inline-flex;align-items:center;gap:7px;white-space:nowrap;
}
.sb-toggle .cnt{
  min-width:20px;height:20px;padding:0 6px;border-radius:99px;
  background:var(--accent);color:var(--on);font:700 11.5px/20px var(--mono);text-align:center;
}

/* ── 筛选条 ────────────────────────────────────────── */
.filterbar{
  display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;
  padding:7px 18px;background:color-mix(in srgb,var(--bg0) 84%,transparent);
  backdrop-filter:blur(12px);border-bottom:1px solid var(--line);
}
.tier-tabs,.facet-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tab-btn{
  height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--line);
  background:transparent;color:var(--dim);font-size:12.5px;font-weight:600;
  display:inline-flex;align-items:center;gap:6px;
}
.tab-btn:hover{color:var(--ink);border-color:var(--line-strong)}
.tab-btn.on{background:var(--accent);border-color:var(--accent);color:var(--on)}
.tab-btn .n{font:600 11px var(--mono);opacity:.82}
.tab-btn .sel-dot{
  padding:0 5px;border-radius:99px;font:700 10.5px/16px var(--mono);
  background:var(--accent-soft);color:var(--accent);border:1px solid var(--accent-mid);
}
.tab-btn.on .sel-dot{background:rgba(0,0,0,.22);color:var(--on);border-color:transparent}

.pill-btn{
  height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--line);
  background:var(--surf);color:var(--dim);font-size:12px;display:inline-flex;align-items:center;gap:5px;
}
.pill-btn:hover{color:var(--ink);border-color:var(--line-strong)}
.pill-btn.on{border-color:var(--accent);background:var(--accent-soft);color:var(--ink);font-weight:600}
.result-meta{font:12px var(--mono);color:var(--dim);white-space:nowrap}

/* ── 主工作区（左卡片 + 右侧常驻点菜单）────────────── */
.workspace{display:flex;align-items:flex-start;min-height:calc(100vh - var(--sticky-h))}
.catalog{flex:1 1 auto;min-width:0;padding:14px 20px 64px}

.tier-sec{margin-bottom:24px}
.tier-sec:last-child{margin-bottom:0}
.tier-head{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  margin:0 0 11px;padding-bottom:8px;border-bottom:1px solid var(--line);
}
.tier-title{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.tier-badge{font:800 12px var(--mono);background:var(--accent);color:var(--on);border-radius:6px;padding:2px 8px}
.tier-title h2{margin:0;font-size:17px;font-weight:800}
.tier-desc{margin:2px 0 0;font-size:12.5px;color:var(--dim)}
.tier-ops{display:flex;align-items:center;gap:6px}
.mini-btn{
  height:25px;padding:0 8px;border-radius:6px;border:1px solid var(--line);
  background:var(--surf);color:var(--dim);font-size:11.5px;font-weight:600;
}
.mini-btn:hover{color:var(--ink);border-color:var(--line-strong);background:var(--surf2)}
.mini-btn.danger:hover{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 55%,transparent)}

.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:14px}
body.compact .grid{grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px}

/* ── 卡片 ──────────────────────────────────────────── */
.card{
  position:relative;display:flex;flex-direction:column;min-width:0;
  background:var(--card);border:1px solid var(--line);border-radius:var(--radius);
  overflow:hidden;transition:border-color .15s,box-shadow .15s,transform .15s;
  content-visibility:auto;contain-intrinsic-size:290px 290px;
}
.card:hover{border-color:var(--line-strong);transform:translateY(-1px);box-shadow:0 10px 26px var(--shadow)}
.card.sel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent),0 10px 26px color-mix(in srgb,var(--accent) 18%,transparent)}
.card.planned{opacity:.56}
.card.flash{animation:cardFlash 1.1s ease}
@keyframes cardFlash{
  0%,100%{box-shadow:0 0 0 1px var(--accent)}
  35%{box-shadow:0 0 0 3px var(--accent2),0 0 28px color-mix(in srgb,var(--accent2) 55%,transparent)}
}

.pv{
  position:relative;height:164px;background:var(--bg0);border-bottom:1px solid var(--line);
  display:flex;align-items:center;justify-content:center;cursor:pointer;overflow:hidden;
}
body.compact .pv{height:124px}
.pv svg{height:148px;width:auto;max-width:92%;display:block}
body.compact .pv svg{height:110px}
.pv video,.pv img.demo-img{width:100%;height:100%;object-fit:contain;background:#000;display:block}

.pick-pill{
  position:absolute;top:8px;left:8px;z-index:3;height:28px;padding:0 10px 0 8px;
  border-radius:999px;border:1px solid var(--line-strong);
  background:color-mix(in srgb,var(--bg0) 82%,transparent);backdrop-filter:blur(8px);
  color:var(--ink);font-size:12px;font-weight:700;
  display:inline-flex;align-items:center;gap:5px;
}
.pick-pill:hover{border-color:var(--accent)}
.card.sel .pick-pill{background:var(--accent);border-color:var(--accent);color:var(--on)}
.pick-pill .box{
  width:14px;height:14px;border-radius:4px;border:1px solid currentColor;
  display:grid;place-items:center;font-size:10px;line-height:1;opacity:.85;
}
.pick-pill:disabled{opacity:.7;cursor:not-allowed}

.pv-tr{position:absolute;top:8px;right:8px;z-index:3;display:flex;gap:5px}
.pv-btn{
  height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--line-strong);
  background:color-mix(in srgb,var(--bg0) 80%,transparent);backdrop-filter:blur(8px);
  color:var(--ink);font-size:11.5px;font-weight:600;
}
.pv-btn.hover-show{opacity:0;transition:opacity .14s}
.card:hover .pv-btn.hover-show,.pv-btn:focus-visible{opacity:1}
.pv-btn:hover{border-color:var(--accent)}

.pv-meta{
  position:absolute;left:8px;right:8px;bottom:7px;z-index:2;
  display:flex;align-items:center;justify-content:space-between;gap:6px;pointer-events:none;
}
.pv-tags{display:flex;gap:4px;flex-wrap:wrap}
.pv-chip{
  padding:1px 6px;border-radius:5px;font:600 10.5px/1.4 var(--sans);
  background:color-mix(in srgb,var(--bg0) 84%,transparent);
  border:1px solid var(--line);color:var(--ink);backdrop-filter:blur(6px);
}
.pv-chip.ext{border-color:color-mix(in srgb,var(--go) 60%,transparent);color:var(--go)}
.pv-chip.vid{border-color:color-mix(in srgb,var(--accent2) 65%,transparent);color:var(--accent2)}

.bd{padding:10px 12px 11px;display:flex;flex-direction:column;gap:6px;flex:1}
body.compact .bd{padding:8px 10px 9px;gap:5px}
.tt{display:flex;align-items:center;gap:6px;min-width:0}
.tt h3{margin:0;font-size:15.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tt code{font:11px var(--mono);color:var(--dim);opacity:.78;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px}
.opt-badge{
  margin-left:auto;flex:0 0 auto;height:22px;padding:0 7px;border-radius:6px;
  border:1px solid var(--line);background:var(--surf);color:var(--dim);font-size:11px;font-weight:600;
}
.opt-badge:hover,.opt-badge.on{border-color:var(--accent);color:var(--ink);background:var(--accent-soft)}

.desc{
  font-size:12.5px;color:var(--dim);line-height:1.45;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
  min-height:2.9em;
}
body.compact .desc{-webkit-line-clamp:1;min-height:1.45em}

.facts{display:flex;flex-wrap:wrap;gap:4px 5px;margin-top:auto}
.fact{
  font-size:11px;padding:2px 6px;border-radius:5px;background:var(--surf);
  border:1px solid var(--line);color:var(--dim);max-width:100%;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.fact.asp{color:var(--ink);border-color:color-mix(in srgb,var(--accent2) 45%,transparent)}
body.compact .fact.hide-c{display:none}

.card-opts{
  margin-top:4px;display:flex;flex-wrap:wrap;gap:6px 10px;padding:7px 8px;border-radius:7px;
  background:var(--surf);border:1px solid var(--line);font-size:11.5px;
}
.opt-field{display:inline-flex;align-items:center;gap:5px;color:var(--ink)}
.opt-field input[type=checkbox]{accent-color:var(--accent);width:14px;height:14px;margin:0}
.opt-field input[type=text],.opt-field input[type=number]{
  width:74px;height:23px;padding:0 6px;border-radius:5px;border:1px solid var(--line);
  background:var(--inset);color:var(--ink);font:11.5px var(--mono);outline:0;
}
.opt-field input[type=number]{width:60px}
.opt-field input:focus{border-color:var(--accent)}

/* ── 空状态 ────────────────────────────────────────── */
.empty{padding:72px 20px;text-align:center;color:var(--dim);display:flex;flex-direction:column;align-items:center;gap:12px}
.empty strong{color:var(--ink);font-size:16px}

/* ── 右侧点菜单 ────────────────────────────────────── */
.sb-backdrop{display:none}
.sidebar{
  position:sticky;top:var(--sticky-h);width:var(--sb-w);flex:0 0 var(--sb-w);
  height:calc(100vh - var(--sticky-h));display:flex;flex-direction:column;
  background:color-mix(in srgb,var(--card) 94%,var(--bg0));
  border-left:1px solid var(--line);z-index:30;
}
body.sb-collapsed .sidebar{display:none}

.sb-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 14px;border-bottom:1px solid var(--line)}
.sb-title{display:flex;align-items:center;gap:7px;font-weight:800;font-size:14.5px}
.sb-title .badge{padding:1px 7px;border-radius:99px;background:var(--accent);color:var(--on);font:700 11.5px var(--mono)}
.sb-head-ops{display:flex;align-items:center;gap:5px}

.sb-quota{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:9px 14px;border-bottom:1px solid var(--line)}
.q-pill{
  display:flex;align-items:center;justify-content:space-between;gap:4px;
  padding:5px 8px;border-radius:8px;background:var(--surf);border:1px solid var(--line);font-size:12px;
}
.q-pill.warn{border-color:var(--warn);color:var(--warn);background:color-mix(in srgb,var(--warn) 12%,transparent)}
.q-pill b{font-family:var(--mono);font-size:12px}
.q-clr{border:0;background:transparent;color:var(--dim);padding:0 3px;font-size:13px;line-height:1;border-radius:4px}
.q-clr:hover{color:var(--danger);background:var(--surf2)}

.sb-alerts{
  padding:8px 14px;border-bottom:1px solid var(--line);
  background:color-mix(in srgb,var(--warn) 10%,transparent);color:var(--warn);
  font-size:12px;line-height:1.45;display:flex;flex-direction:column;gap:3px;
}

.sb-list{flex:1 1 auto;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.sb-empty{
  margin:auto 0;padding:24px 14px;text-align:center;color:var(--dim);font-size:12.5px;line-height:1.7;
  border:1px dashed var(--line);border-radius:11px;
}
.sel-row{
  padding:9px 10px;border-radius:10px;background:var(--surf);border:1px solid var(--line);
  display:flex;flex-direction:column;gap:6px;
}
.sel-row:hover{border-color:var(--line-strong)}
.sel-top{display:flex;align-items:center;gap:6px;min-width:0}
.sel-ord{
  font:700 11px var(--mono);padding:1px 5px;border-radius:5px;
  background:var(--accent-soft);color:var(--accent);border:1px solid var(--accent-mid);flex:0 0 auto;
}
.sel-tier{
  font:800 10.5px var(--mono);width:18px;height:18px;border-radius:4px;
  display:grid;place-items:center;background:var(--surf2);flex:0 0 auto;
}
.sel-name{font-weight:700;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.sel-name:hover{color:var(--accent)}
.sel-ops{margin-left:auto;display:inline-flex;gap:3px;flex:0 0 auto}
.sel-ops button{
  width:22px;height:22px;padding:0;border-radius:5px;border:1px solid var(--line);
  background:var(--card);color:var(--dim);font-size:11.5px;display:grid;place-items:center;
}
.sel-ops button:hover:not(:disabled){color:var(--ink);border-color:var(--line-strong)}
.sel-ops button:disabled{opacity:.3;cursor:not-allowed}
.sel-ops button.del:hover{color:var(--danger);border-color:var(--danger)}

.seg-input{
  width:100%;height:27px;padding:0 8px;border-radius:6px;border:1px solid var(--line);
  background:var(--inset);color:var(--ink);font-size:12px;outline:0;
}
.seg-input:focus{border-color:var(--accent)}
.seg-input::placeholder{color:var(--dim);font-size:11.5px}
.sel-opts{display:flex;flex-wrap:wrap;gap:5px 8px;font-size:11.5px}

.sb-foot{
  flex:0 0 auto;padding:11px 14px 13px;border-top:1px solid var(--line);
  background:color-mix(in srgb,var(--bg0) 60%,var(--card));
  display:flex;flex-direction:column;gap:8px;
}
.mode-bar{display:grid;grid-template-columns:repeat(3,1fr);gap:4px}
.mode-btn{
  height:30px;padding:0 4px;border-radius:7px;border:1px solid var(--line);
  background:var(--surf);color:var(--dim);font-size:11.5px;font-weight:600;
}
.mode-btn:hover{color:var(--ink)}
.mode-btn.on{background:var(--accent);border-color:var(--accent);color:var(--on)}
.mode-hint{font-size:11.5px;color:var(--dim);line-height:1.4}
.btn-primary{
  height:38px;border:0;border-radius:9px;background:var(--accent);color:var(--on);
  font-weight:800;font-size:13.5px;
}
.btn-primary:hover{filter:brightness(1.07)}
.btn-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.btn-ghost{
  height:32px;padding:0 8px;border-radius:8px;border:1px solid var(--line);
  background:var(--surf);color:var(--ink);font-size:12px;font-weight:600;
}
.btn-ghost:hover{border-color:var(--line-strong);background:var(--surf2)}
.json-box{border:1px solid var(--line);border-radius:8px;background:var(--inset);overflow:hidden}
.json-box summary{
  padding:6px 9px;font-size:11.5px;color:var(--dim);cursor:pointer;user-select:none;
  display:flex;align-items:center;justify-content:space-between;list-style:none;
}
.json-box summary::-webkit-details-marker{display:none}
.json-box pre{
  margin:0;padding:8px 10px;max-height:160px;overflow:auto;border-top:1px solid var(--line);
  font:11.5px/1.45 var(--mono);
}
.foot-hint{font-size:11px;color:var(--dim);text-align:center}

/* ── 详情弹窗 ──────────────────────────────────────── */
.modal{position:fixed;inset:0;z-index:80;display:grid;place-items:center;padding:20px}
.modal-bg{position:absolute;inset:0;background:var(--backdrop);backdrop-filter:blur(10px)}
.modal-panel{
  position:relative;z-index:1;width:min(1100px,100%);max-height:min(88vh,740px);
  display:grid;grid-template-columns:minmax(0,1.25fr) minmax(330px,1fr);
  border-radius:16px;background:var(--card);border:1px solid var(--line-strong);
  box-shadow:0 30px 90px var(--shadow);overflow:hidden;
}
.modal-stage{display:flex;flex-direction:column;background:var(--bg0);border-right:1px solid var(--line);min-width:0}
.modal-pv{flex:1;min-height:280px;display:flex;align-items:center;justify-content:center;padding:16px}
.modal-pv svg{max-width:100%;max-height:54vh;width:auto;height:auto}
.modal-pv video,.modal-pv img{max-width:100%;max-height:58vh;width:100%;object-fit:contain;border-radius:8px;background:#000}
.stage-bar{
  display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;
  padding:10px 14px;border-top:1px solid var(--line);background:var(--surf);
}
.modal-info{display:flex;flex-direction:column;gap:11px;padding:18px 20px;overflow-y:auto}
.m-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.m-top h2{margin:0;font-size:19px;font-weight:800}
.m-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}
.m-sub code{font:12px var(--mono);color:var(--dim)}
.m-close{width:30px;height:30px;border-radius:8px;border:1px solid var(--line);background:var(--surf);color:var(--dim);font-size:15px}
.m-close:hover{color:var(--ink)}
.m-desc{margin:0;font-size:13.5px;line-height:1.6}
.m-kv{
  display:grid;grid-template-columns:72px 1fr;gap:6px 10px;font-size:12.5px;
  padding:10px 12px;border-radius:10px;background:var(--surf);border:1px solid var(--line);
}
.m-kv b{color:var(--ink);font-weight:700}
.m-kv span{color:var(--dim)}
.m-kv .cur{color:var(--ink);font-weight:700}
.demo-tip{
  padding:8px 10px;border-radius:8px;background:var(--inset);border:1px dashed var(--line);
  font-size:12px;color:var(--dim);display:flex;align-items:center;justify-content:space-between;gap:8px;
}
.demo-tip code{font-family:var(--mono);color:var(--ink)}
.m-actions{margin-top:auto;padding-top:10px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:8px}

/* ── 提示条 ────────────────────────────────────────── */
.toast{
  position:fixed;left:50%;bottom:24px;z-index:95;transform:translate(-50%,14px);
  padding:9px 14px;border-radius:10px;background:var(--ink);color:var(--bg0);
  font-size:13px;font-weight:700;display:inline-flex;align-items:center;gap:10px;
  box-shadow:0 16px 40px var(--shadow);opacity:0;pointer-events:none;
  transition:opacity .18s,transform .18s;max-width:calc(100vw - 28px);
}
.toast.show{opacity:1;transform:translate(-50%,0);pointer-events:auto}
.toast button{height:24px;padding:0 9px;border-radius:6px;border:0;background:var(--accent);color:var(--on);font-size:12px;font-weight:700}

@media (max-width: 1120px){
  .sidebar{position:fixed;top:0;right:0;bottom:0;height:100vh;width:min(380px,92vw);z-index:70;box-shadow:-16px 0 50px var(--shadow)}
  .sb-backdrop{display:block;position:fixed;inset:0;z-index:65;background:var(--backdrop);backdrop-filter:blur(4px)}
  body.sb-collapsed .sb-backdrop{display:none}
}
@media (max-width: 820px){
  .sticky-top{position:static}
  .topbar{flex-wrap:wrap;padding:8px 12px;gap:8px}
  .search-box{order:3;flex:1 1 100%;max-width:none}
  .search-box kbd{display:none}
  .catalog{padding:12px 12px 48px}
  .grid{grid-template-columns:1fr}
  .pv-btn.hover-show{opacity:1}
  .modal-panel{grid-template-columns:1fr;max-height:92vh}
  .modal-stage{border-right:0;border-bottom:1px solid var(--line)}
  .modal-pv{min-height:190px;padding:12px}
}
</style>
</head>
<body>
<div class="sticky-top" id="stickyTop">
  <header class="topbar">
    <div class="brand">
      <div class="brand-dot">V2</div>
      <h1>V2 动效点菜台<small id="libStat"></small></h1>
    </div>
    <label class="search-box" aria-label="搜索动效">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
      <input id="q" type="text" placeholder="随便搜场景就行：K线、对比、结论、报关、无图…" autocomplete="off">
      <button type="button" class="search-clear" id="qClear" hidden title="清空搜索">×</button>
      <kbd id="kbdHint">Ctrl K</kbd>
    </label>
    <div class="top-controls">
      <div class="world-wrap">
        <button type="button" class="ctrl-btn" id="worldBtn" aria-expanded="false">
          <i class="swatch" id="worldSwatch"></i>
          <span id="worldName">红黑调查</span>
          <span style="opacity:.6">▾</span>
        </button>
        <div class="world-pop" id="worldPop" hidden></div>
      </div>
      <div class="seg-group" id="aspects" role="group" aria-label="画幅切换"></div>
      <div class="seg-group" id="density" role="group" aria-label="卡片密度">
        <button type="button" class="seg-btn on" data-density="std">标准</button>
        <button type="button" class="seg-btn" data-density="compact">紧凑</button>
      </div>
      <button type="button" class="ctrl-btn" id="playModeBtn" title="控制演示视频怎么播，悬停播最省内存">视频：悬停播</button>
      <button type="button" class="sb-toggle" id="sbToggle" title="展开/折叠右侧点菜单">
        <span>已选</span><span class="cnt" id="topCnt">0</span>
      </button>
    </div>
  </header>

  <div class="filterbar">
    <div class="tier-tabs" id="tierTabs"></div>
    <div class="facet-group">
      <button type="button" class="pill-btn on" data-src="all">全部</button>
      <button type="button" class="pill-btn" data-src="ext">新加插件</button>
      <button type="button" class="pill-btn" data-src="builtin">系统自带</button>
      <button type="button" class="pill-btn" data-asset="img">要配图</button>
      <button type="button" class="pill-btn" data-asset="noimg">无图可用</button>
      <button type="button" class="pill-btn" id="onlyVideoBtn" hidden>有演示视频</button>
      <button type="button" class="pill-btn" id="onlySelBtn">只看已选</button>
      <button type="button" class="pill-btn" id="showPlannedBtn">显示预告</button>
      <button type="button" class="pill-btn" id="resetFilters" hidden>重置</button>
      <span class="result-meta" id="resultMeta"></span>
    </div>
  </div>
</div>

<div class="workspace">
  <main class="catalog" id="main"></main>
  <div class="sb-backdrop" id="sbBackdrop"></div>
  <aside class="sidebar" id="sidebar" aria-label="本期点菜单">
    <div class="sb-head">
      <div class="sb-title">本期已选 <span class="badge" id="sbCnt">0</span></div>
      <div class="sb-head-ops">
        <button type="button" class="mini-btn" id="importBtn" title="导入之前下好的 v2_menu.json">导入</button>
        <input type="file" id="importFile" accept=".json,application/json" hidden>
        <button type="button" class="mini-btn danger" id="clearAllBtn" title="一键清空全部（5秒内可撤销）">清空</button>
        <button type="button" class="mini-btn" id="sbCloseBtn" title="收起侧边栏">»</button>
      </div>
    </div>
    <div class="sb-quota" id="sbQuota"></div>
    <div class="sb-alerts" id="sbAlerts" hidden></div>
    <div class="sb-list" id="selList"></div>
    <div class="sb-foot">
      <div class="mode-bar" id="modes"></div>
      <div class="mode-hint" id="modeHint"></div>
      <button type="button" class="btn-primary" id="dl">下载点菜单（v2_menu.json）</button>
      <div class="btn-grid">
        <button type="button" class="btn-ghost" id="copy">复制点菜清单</button>
        <button type="button" class="btn-ghost" id="copyAll">复制整套配置</button>
      </div>
      <details class="json-box">
        <summary><span>查看原始数据</span><span id="jsonMeta"></span></summary>
        <pre id="out"></pre>
      </details>
      <div class="foot-hint">把下载的文件放进 work/&lt;期号&gt;/ 文件夹就会自动生效</div>
    </div>
  </aside>
</div>

<div class="modal" id="modal" hidden role="dialog" aria-modal="true" aria-labelledby="mTitle">
  <div class="modal-bg" data-modal-close></div>
  <div class="modal-panel">
    <div class="modal-stage">
      <div class="modal-pv" id="mPv"></div>
      <div class="stage-bar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap" id="mStageLeft"></div>
        <div style="display:flex;gap:6px">
          <button type="button" class="mini-btn" id="mPrev">← 上一个</button>
          <button type="button" class="mini-btn" id="mNext">下一个 →</button>
        </div>
      </div>
    </div>
    <div class="modal-info">
      <div class="m-top">
        <div>
          <h2 id="mTitle"></h2>
          <div class="m-sub"><code id="mId"></code><button type="button" class="mini-btn" id="mCopyId">复制英文名</button></div>
        </div>
        <button type="button" class="m-close" data-modal-close aria-label="关闭">×</button>
      </div>
      <p class="m-desc" id="mDesc"></p>
      <div class="m-kv" id="mKv"></div>
      <div class="demo-tip" id="mDemoTip"></div>
      <div class="m-actions" id="mActions"></div>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite">
  <span id="toastText"></span>
  <button type="button" id="toastUndo" hidden>撤销</button>
</div>

<script>
const D = __DATA__;
const TIER_ORDER = ['narrative', 'spatial', 'hero_fx'];
const TZ = {
  narrative: ['A', '常规主菜', '平时不用全点！系统自带 8 款会自动保底；你只点特别想用的新插件就行。'],
  spatial: ['B', '空间大特效', '一集放 2~4 次最合适（间隔 ≥25 秒），让画面有立体穿梭感。'],
  hero_fx: ['C', '王炸高潮', '一集最多放 1~2 次（间隔 ≥60 秒），专门留给最炸的高潮段落。'],
};
const MODE_META = {
  prefer: ['优先我点的', '推荐：你点的优先上，剩下的段落系统自动补齐'],
  only: ['只用我点的', 'A 类基础保底照常出；B/C 大特效和新插件只出你勾了的'],
  auto: ['全自动', '不管你点了啥，整集全交给系统自动排'],
};

const byId = new Map(D.items.map((it) => [it.id, it]));
const usableItems = D.items.filter((it) => it.status !== 'planned');
const demoCount = usableItems.filter((it) => it.demo).length;

const st = { world: 'crimson', aspect: '16:9', mode: 'prefer', sel: {} };
try {
  const saved = JSON.parse(localStorage.getItem('v2menu') || '{}');
  if (saved.world && D.worlds[saved.world]) st.world = saved.world;
  if (saved.aspect && D.aspects[saved.aspect]) st.aspect = saved.aspect;
  if (saved.mode && MODE_META[saved.mode]) st.mode = saved.mode;
  if (saved.sel && typeof saved.sel === 'object') {
    for (const [k, v] of Object.entries(saved.sel)) {
      const it = byId.get(k);
      if (it && it.status !== 'planned' && v && typeof v === 'object') {
        st.sel[k] = { seg: String(v.seg || ''), opts: v.opts && typeof v.opts === 'object' ? { ...v.opts } : {}, at: typeof v.at === 'number' ? v.at : 0 };
      }
    }
  }
} catch (e) {}

const ui = {
  q: '', tier: 'all', src: 'all', asset: 'all',
  onlyVideo: false, onlySel: false, showPlanned: false,
  density: 'std', playMode: 'hover',
  sbOpen: window.innerWidth > 1120,
  openOpts: {}, forceSvg: {}, modalId: null, modalSvg: false, modalSpeed: 1,
};
try {
  const su = JSON.parse(localStorage.getItem('v2menu_ui') || '{}');
  if (su.density === 'compact') ui.density = 'compact';
  if (su.playMode === 'auto') ui.playMode = 'auto';
  if (typeof su.showPlanned === 'boolean') ui.showPlanned = su.showPlanned;
  if (window.innerWidth > 1120 && typeof su.sbOpen === 'boolean') ui.sbOpen = su.sbOpen;
} catch (e) {}

const save = () => { try { localStorage.setItem('v2menu', JSON.stringify(st)); } catch (e) {} };
const saveUi = () => { try { localStorage.setItem('v2menu_ui', JSON.stringify({ density: ui.density, playMode: ui.playMode, showPlanned: ui.showPlanned, sbOpen: ui.sbOpen })); } catch (e) {} };
const nextAt = () => 1 + Math.max(0, ...Object.values(st.sel).map((v) => v.at || 0));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 支持用户直接填 "6" 或 "6,12" 或 "seg_06"，自动转成程序认的 seg_06
const parseSegs = (raw) => String(raw || '').split(/[,，、\s]+/).filter(Boolean).map((s) => {
  if (/^\d+$/.test(s)) return 'seg_' + s.padStart(2, '0');
  return s;
});

const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
document.getElementById('kbdHint').textContent = isMac ? '⌘K' : 'Ctrl K';
document.getElementById('libStat').textContent = usableItems.length + ' 款可用' + (demoCount ? ' · ' + demoCount + ' 个有视频' : '');
if (demoCount > 0) document.getElementById('onlyVideoBtn').hidden = false;

const syncStickyH = () => {
  const el = document.getElementById('stickyTop');
  if (el) document.documentElement.style.setProperty('--sticky-h', el.offsetHeight + 'px');
};
if (window.ResizeObserver) new ResizeObserver(syncStickyH).observe(document.getElementById('stickyTop'));
window.addEventListener('resize', syncStickyH);

const applyWorld = () => {
  const w = D.worlds[st.world] || Object.values(D.worlds)[0];
  const r = document.documentElement.style;
  document.documentElement.dataset.theme = w.dark ? 'dark' : 'light';
  r.colorScheme = w.dark ? 'dark' : 'light';
  const m = {
    '--bg0': w.bg0, '--bg1': w.bg1, '--card': w.card, '--line': w.cardLine,
    '--ink': w.ink, '--dim': w.inkDim, '--accent': w.accent, '--accent2': w.accent2,
    '--on': w.onAccent, '--paper': w.paper, '--pink': w.paperInk,
    '--danger': w.danger, '--go': w.go, '--warn': w.warn,
    '--marker': w.marker || w.accent2, '--shadow': w.shadow,
  };
  for (const k in m) if (m[k]) r.setProperty(k, m[k]);
  if (w.sans) r.setProperty('--sans', w.sans);
  if (w.mono) r.setProperty('--mono', w.mono);
  document.getElementById('worldSwatch').style.background = 'linear-gradient(135deg,' + w.bg1 + ' 50%,' + w.accent + ' 50%)';
  document.getElementById('worldName').textContent = w.zh || w.name;
};

// ── 示意图（没放视频时兜底显示，修复 3:4 文字溢出与外挂 SVG 比例）──
const R = (x, y, w, h, f, o = '') => '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + Math.min(w, h) * 0.06 + '" fill="' + f + '" ' + o + '/>';
const T = (x, y, s, t, f = 'var(--ink)', a = 'start', wt = 900) => '<text x="' + x + '" y="' + y + '" font-size="' + s + '" fill="' + f + '" text-anchor="' + a + '" font-weight="' + wt + '" font-family="var(--sans)">' + esc(t) + '</text>';
const head = (W, H) => R(0, 0, W * 0.34, H * 0.035, 'var(--ink)') + R(0, H * 0.06, W * 0.12, H * 0.012, 'var(--accent)');
const S = {
  evidence: (W, H) => head(W, H) + '<g transform="rotate(-3 ' + W / 2 + ' ' + H / 2 + ')">' + R(W * 0.06, H * 0.16, W * 0.78, H * 0.7, 'var(--paper)') + R(W * 0.1, H * 0.2, W * 0.7, H * 0.6, 'var(--bg1)') + '<polyline points="' + [0.12, 0.7, 0.25, 0.55, 0.38, 0.62, 0.52, 0.38, 0.66, 0.45, 0.78, 0.28].map((v, i) => (i % 2 ? v * H : v * W)).join(' ') + '" fill="none" stroke="var(--go)" stroke-width="' + W * 0.012 + '"/>' + R(W * 0.48, H * 0.32, W * 0.22, H * 0.08, 'var(--marker,var(--accent2))', 'opacity=".55"') + '</g><circle cx="' + W * 0.6 + '" cy="' + H * 0.36 + '" r="' + Math.min(W, H) * 0.16 + '" fill="none" stroke="var(--accent)" stroke-width="' + W * 0.008 + '"/>',
  notes: (W, H) => { const fs = Math.min(H * 0.14, W * 0.082); return head(W, H) + [0, 1, 2].map((i) => R(W * (0.02 + i * 0.33), H * 0.2, W * 0.29, H * 0.66, i === 1 ? 'var(--accent)' : 'var(--card)', 'stroke="var(--line)"') + T(W * (0.165 + i * 0.33), H * 0.58, fs, i === 1 ? '+38%' : '??', i === 1 ? 'var(--on)' : 'var(--dim)', 'middle')).join(''); },
  checklist: (W, H) => head(W, H) + [0, 1, 2].map((i) => R(0, H * (0.18 + i * 0.25), W * 0.96, H * 0.2, 'var(--card)', 'stroke="var(--line)"') + '<circle cx="' + W * 0.06 + '" cy="' + H * (0.28 + i * 0.25) + '" r="' + Math.min(W, H) * 0.05 + '" fill="' + ['var(--go)', 'var(--danger)', 'var(--warn)'][i] + '"/>' + R(W * 0.12, H * (0.26 + i * 0.25), W * (0.5 - i * 0.08), H * 0.04, 'var(--ink)') + R(W * 0.78, H * (0.22 + i * 0.25), W * 0.15, H * 0.12, 'none', 'stroke="' + ['var(--go)', 'var(--danger)', 'var(--warn)'][i] + '" stroke-width="2"')).join(''),
  verdict: (W, H) => '<g transform="rotate(1.5 ' + W / 2 + ' ' + H / 2 + ')">' + R(W * 0.04, H * 0.04, W * 0.9, H * 0.9, 'var(--paper)') + [0, 1, 2].map((i) => R(W * 0.1, H * (0.24 + i * 0.18), W * (0.7 - i * 0.1), H * 0.08, i ? 'var(--pink)' : 'var(--marker,var(--accent2))', i ? '' : 'opacity=".7"')).join('') + '</g><g transform="rotate(-8 ' + W * 0.72 + ' ' + H * 0.8 + ')">' + R(W * 0.58, H * 0.7, W * 0.28, H * 0.18, 'none', 'stroke="var(--danger)" stroke-width="' + W * 0.012 + '"') + T(W * 0.72, H * 0.83, Math.min(H * 0.09, W * 0.09), '结论', 'var(--danger)', 'middle') + '</g>',
  contrast: (W, H) => { const fs = Math.min(H * 0.14, W * 0.11); return R(0, H * 0.12, W * 0.42, H * 0.76, 'var(--card)', 'stroke="var(--line)"') + T(W * 0.21, H * 0.56, fs, '??', 'var(--dim)', 'middle') + R(W * 0.58, H * 0.12, W * 0.42, H * 0.76, 'var(--accent)') + T(W * 0.79, H * 0.56, fs, '−12%', 'var(--on)', 'middle') + '<line x1="' + W * 0.3 + '" y1="' + H * 0.5 + '" x2="' + W * 0.7 + '" y2="' + H * 0.5 + '" stroke="var(--accent2)" stroke-width="' + H * 0.02 + '"/><circle cx="' + W / 2 + '" cy="' + H / 2 + '" r="' + Math.min(W, H) * 0.09 + '" fill="var(--accent2)"/>' + T(W / 2, H * 0.53, Math.min(W, H) * 0.08, 'VS', 'var(--bg0)', 'middle'); },
  bars: (W, H) => head(W, H) + R(0, H * 0.16, W, H * 0.8, 'var(--card)', 'stroke="var(--line)"') + [0.45, 0.8, 0.6].map((v, i) => R(W * (0.12 + i * 0.3), H * 0.26, W * 0.16, H * 0.6, 'none', 'stroke="var(--line)" stroke-width="2"') + R(W * (0.13 + i * 0.3), H * (0.86 - 0.58 * v), W * 0.14, H * 0.58 * v, i === 1 ? 'var(--accent)' : 'var(--accent2)', 'opacity=".85"')).join(''),
  mood: (W, H, uid) => '<defs><linearGradient id="mg-' + uid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent2)" stop-opacity=".35"/><stop offset="1" stop-color="var(--bg0)"/></linearGradient></defs>' + R(0, 0, W, H, 'url(#mg-' + uid + ')') + '<path d="M0 ' + H * 0.72 + ' L' + W * 0.3 + ' ' + H * 0.45 + ' L' + W * 0.5 + ' ' + H * 0.62 + ' L' + W * 0.75 + ' ' + H * 0.35 + ' L' + W + ' ' + H * 0.6 + ' V' + H + ' H0Z" fill="var(--card)" opacity=".8"/>' + T(W * 0.05, H * 0.9, Math.min(H * 0.1, W * 0.1), '氛围标题压图'),
  chapter: (W, H) => R(W * 0.08, H * 0.06, W * 0.84, H * 0.88, 'var(--paper)') + R(W * 0.08, H * 0.06, W * 0.84, H * 0.1, 'var(--accent)') + T(W / 2, H * 0.5, Math.min(H * 0.13, W * 0.14), '第二章', 'var(--pink)', 'middle') + '<g transform="rotate(-12 ' + W * 0.3 + ' ' + H * 0.8 + ')">' + R(W * 0.02, H * 0.76, W * 0.6, H * 0.06, 'var(--warn)') + '</g>',
  flow: (W, H) => [0, 1, 2, 3].map((i) => { const x = W * (0.03 + i * 0.25), y = H * (i % 2 ? 0.58 : 0.22); return (i < 3 ? '<path d="M' + (x + W * 0.18) + ' ' + (y + H * 0.1) + ' C' + (x + W * 0.25) + ' ' + (y + H * 0.1) + ' ' + (x + W * 0.2) + ' ' + (H * (i % 2 ? 0.32 : 0.68)) + ' ' + (x + W * 0.25) + ' ' + (H * (i % 2 ? 0.32 : 0.68)) + '" stroke="var(--accent)" stroke-width="' + H * 0.025 + '" fill="none"/>' : '') + R(x, y, W * 0.19, H * 0.2, i === 3 ? 'var(--accent)' : 'var(--card)', 'stroke="var(--line)"'); }).join(''),
  burst: (W, H) => [0, 1, 2, 3, 4, 5].map((i) => { const a = i * 1.047 + 0.3, r = Math.min(W, H) * 0.34; const x = W / 2 + Math.cos(a) * r * 1.1 - W * 0.09, y = H / 2 + Math.sin(a) * r - H * 0.08; return '<g transform="rotate(' + (i * 17 - 40) + ' ' + (x + W * 0.09) + ' ' + (y + H * 0.08) + ')">' + R(x, y, W * 0.18, H * 0.16, 'var(--paper)') + R(x + W * 0.01, y + H * 0.015, W * 0.16, H * 0.13, 'var(--bg1)') + '</g>'; }).join('') + R(W * 0.36, H * 0.34, W * 0.28, H * 0.32, 'var(--accent)'),
  _spatial: (W, H) => [0, 1, 2, 3, 4].map((i) => { const k = 1 - i * 0.17; return R(W / 2 - W * 0.4 * k, H / 2 - H * 0.36 * k, W * 0.8 * k, H * 0.72 * k, 'none', 'stroke="var(--accent)" stroke-opacity="' + (1 - i * 0.18) + '" stroke-width="2"'); }).join('') + '<path d="M' + W * 0.1 + ' ' + H * 0.9 + ' L' + W / 2 + ' ' + H / 2 + ' L' + W * 0.9 + ' ' + H * 0.9 + '" stroke="var(--accent2)" fill="none" stroke-width="2"/>',
  _hero_fx: (W, H) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => { const a = i * 0.785; return '<g transform="translate(' + (W / 2 + Math.cos(a) * W * 0.32) + ' ' + (H / 2 + Math.sin(a) * H * 0.32) + ') rotate(' + i * 33 + ') scale(' + (0.6 + (i % 3) * 0.25) + ')">' + R(-W * 0.07, -H * 0.06, W * 0.14, H * 0.12, i % 2 ? 'var(--accent)' : 'var(--accent2)') + '</g>'; }).join('') + '<circle cx="' + W / 2 + '" cy="' + H / 2 + '" r="' + Math.min(W, H) * 0.1 + '" fill="var(--ink)"/>',
  _narrative: (W, H) => head(W, H) + R(0, H * 0.18, W, H * 0.7, 'var(--card)', 'stroke="var(--line)"') + R(W * 0.08, H * 0.32, W * 0.5, H * 0.08, 'var(--accent)') + R(W * 0.08, H * 0.5, W * 0.7, H * 0.06, 'var(--dim)'),
};

const frame = (it, uid) => {
  const A = D.aspects[st.aspect];
  const cx = A.safe.x + A.pad, cy = A.safe.y + A.pad, cw = A.safe.w - 2 * A.pad - A.rightReserve, ch = A.safe.h - 2 * A.pad;
  const draw = S[it.id] || S['_' + it.tier] || S._narrative;
  let z = '';
  if (A.zone) z = '<rect x="' + A.zone.x + '" y="' + A.zone.y + '" width="' + A.zone.w + '" height="' + A.zone.h + '" fill="var(--danger)" opacity=".18"/><text x="' + (A.zone.x + A.zone.w / 2) + '" y="' + (A.zone.y + 80) + '" font-size="34" fill="var(--danger)" text-anchor="middle" writing-mode="tb" font-family="var(--sans)">交互区</text>';
  const inner = it.preview_svg
    ? '<svg x="' + cx + '" y="' + cy + '" width="' + cw + '" height="' + ch + '" viewBox="0 0 900 500" preserveAspectRatio="xMidYMid meet">' + it.preview_svg + '</svg>'
    : '<svg x="' + cx + '" y="' + cy + '" width="' + cw + '" height="' + ch + '" viewBox="0 0 ' + cw + ' ' + ch + '">' + draw(cw, ch, uid || it.id) + '</svg>';
  return '<svg viewBox="0 0 ' + A.w + ' ' + A.h + '" xmlns="http://www.w3.org/2000/svg"><rect width="' + A.w + '" height="' + A.h + '" fill="var(--bg1)"/><rect x="' + A.safe.x + '" y="' + A.safe.y + '" width="' + A.safe.w + '" height="' + A.safe.h + '" fill="none" stroke="var(--line)" stroke-dasharray="14 10" stroke-width="3"/>' + z + inner + '</svg>';
};

const assetShort = (it) => {
  const a = it.assets || {};
  if (a.min_images == null) return '—';
  if (a.max_images === 0) return '无图可用';
  return a.min_images === a.max_images ? '需 ' + a.min_images + ' 张图' : '需 ' + a.min_images + '~' + a.max_images + ' 张图';
};

const searchIndex = new Map(D.items.map((it) => [it.id, [
  it.id, it.name_zh, TZ[it.tier] ? TZ[it.tier][0] + ' ' + TZ[it.tier][1] : '',
  it.role, it.desc, (it.scenes || []).join(' '), (it.slots || []).join(' '),
  it.assets && it.assets.needs, assetShort(it),
].join(' ').toLowerCase()]));

const orderedEntries = () => Object.entries(st.sel)
  .filter(([id]) => byId.has(id))
  .map((e, i) => [e, i])
  .sort((a, b) => (a[0][1].at || 1e9 + a[1]) - (b[0][1].at || 1e9 + b[1]))
  .map(([e]) => e);

const orderIndexMap = () => {
  const m = new Map();
  orderedEntries().forEach(([id], idx) => m.set(id, idx + 1));
  return m;
};

const picks = () => orderedEntries().map(([id, v]) => {
  const o = { plugin: id };
  const segs = parseSegs(v.seg);
  if (segs.length === 1) o.seg = segs[0];
  else if (segs.length) o.seg = segs;
  if (v.opts && Object.keys(v.opts).length) o.opts = v.opts;
  return o;
});

const menuObj = () => ({ aspect: st.aspect, world: st.world, menu_mode: st.mode, menu_picks: picks() });

const filteredItems = () => {
  const terms = ui.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return D.items.filter((it) => {
    if (!ui.showPlanned && it.status === 'planned') return false;
    if (ui.tier !== 'all' && it.tier !== ui.tier) return false;
    if (ui.src === 'ext' && (it.builtin || it.status === 'planned')) return false;
    if (ui.src === 'builtin' && !it.builtin) return false;
    if (ui.asset === 'img' && !((it.assets && it.assets.max_images > 0))) return false;
    if (ui.asset === 'noimg' && !((it.assets && it.assets.max_images === 0))) return false;
    if (ui.onlyVideo && !it.demo) return false;
    if (ui.onlySel && !st.sel[it.id]) return false;
    if (terms.length) {
      const blob = searchIndex.get(it.id) || '';
      if (!terms.every((t) => blob.includes(t))) return false;
    }
    return true;
  });
};

const renderOptsControls = (it, scope) => {
  if (!it.opts || it.status === 'planned') return '';
  const sel = st.sel[it.id];
  return Object.entries(it.opts).map(([k, o]) => {
    const has = sel && sel.opts && Object.prototype.hasOwnProperty.call(sel.opts, k);
    const cur = has ? sel.opts[k] : o.default;
    if (o.type === 'bool') {
      return '<label class="opt-field"><input type="checkbox" data-opt="' + esc(k) + '" data-otype="bool" data-id="' + esc(it.id) + '" data-scope="' + scope + '" ' + (cur ? 'checked' : '') + '><span>' + esc(o.label) + '</span></label>';
    }
    return '<label class="opt-field"><span>' + esc(o.label) + '</span><input type="' + (o.type === 'number' ? 'number' : 'text') + '" data-opt="' + esc(k) + '" data-otype="' + esc(o.type) + '" data-id="' + esc(it.id) + '" data-scope="' + scope + '" value="' + esc(cur ?? '') + '"></label>';
  }).join('');
};

// ── 懒加载与省内存视频控制 ─────────────────────────────
let cardIO = null;
const setupVideoObservers = () => {
  if (cardIO) cardIO.disconnect();
  const vids = document.querySelectorAll('.card video[data-src]');
  if (!vids.length || !window.IntersectionObserver) return;
  cardIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const v = en.target;
      if (en.isIntersecting) {
        if (!v.src) { v.src = v.dataset.src; v.load(); }
        if (ui.playMode === 'auto' && !ui.modalId && !document.hidden) v.play().catch(() => {});
      } else {
        if (!v.paused) v.pause();
      }
    }
  }, { rootMargin: '160px 0px', threshold: [0, 0.25] });
  vids.forEach((v) => cardIO.observe(v));
};

const pauseAllCardVideos = () => {
  document.querySelectorAll('.card video').forEach((v) => { if (!v.paused) v.pause(); });
};

const renderWorldPop = () => {
  const entries = Object.entries(D.worlds);
  const darks = entries.filter(([, w]) => w.dark);
  const lights = entries.filter(([, w]) => !w.dark);
  const itemHtml = ([k, w]) => '<button type="button" class="wp-item' + (k === st.world ? ' on' : '') + '" data-world="' + esc(k) + '"><i class="swatch" style="background:linear-gradient(135deg,' + w.bg1 + ' 50%,' + w.accent + ' 50%)"></i><span>' + esc(w.zh) + '</span></button>';
  document.getElementById('worldPop').innerHTML =
    '<div class="wp-title">深色皮肤</div><div class="wp-grid">' + darks.map(itemHtml).join('') + '</div>' +
    '<div class="wp-title">浅色皮肤</div><div class="wp-grid">' + lights.map(itemHtml).join('') + '</div>';
};

const renderTopControls = () => {
  document.getElementById('aspects').innerHTML = Object.keys(D.aspects).map((k) =>
    '<button type="button" class="seg-btn' + (k === st.aspect ? ' on' : '') + '" data-aspect="' + k + '">' + k + '</button>'
  ).join('');
  document.querySelectorAll('#density [data-density]').forEach((b) => b.classList.toggle('on', b.dataset.density === ui.density));
  document.getElementById('playModeBtn').textContent = ui.playMode === 'auto' ? '视频：自动播' : '视频：悬停播';
  document.body.classList.toggle('compact', ui.density === 'compact');
  document.body.classList.toggle('sb-collapsed', !ui.sbOpen);
  renderWorldPop();
};

const renderFilterBar = (shownCount) => {
  const selAll = orderedEntries().length;
  const tabHtml = (key, label, usableN, plannedN, selN) =>
    '<button type="button" class="tab-btn' + (ui.tier === key ? ' on' : '') + '" data-tier="' + key + '">' +
    '<span>' + esc(label) + '</span><span class="n">' + usableN + (ui.showPlanned && plannedN ? '+' + plannedN : '') + '</span>' +
    (selN ? '<span class="sel-dot">✓' + selN + '</span>' : '') + '</button>';

  const plannedTotal = D.items.filter((it) => it.status === 'planned').length;
  const tabs = [tabHtml('all', '全部', usableItems.length, plannedTotal, selAll)];
  for (const t of TIER_ORDER) {
    const uN = D.items.filter((it) => it.tier === t && it.status !== 'planned').length;
    const pN = D.items.filter((it) => it.tier === t && it.status === 'planned').length;
    const selN = orderedEntries().filter(([id]) => (byId.get(id) || {}).tier === t).length;
    tabs.push(tabHtml(t, TZ[t][0] + ' ' + TZ[t][1], uN, pN, selN));
  }
  document.getElementById('tierTabs').innerHTML = tabs.join('');

  document.querySelectorAll('[data-src]').forEach((b) => b.classList.toggle('on', b.dataset.src === ui.src));
  document.querySelectorAll('[data-asset]').forEach((b) => b.classList.toggle('on', b.dataset.asset === ui.asset));
  document.getElementById('onlyVideoBtn').classList.toggle('on', ui.onlyVideo);
  document.getElementById('onlySelBtn').classList.toggle('on', ui.onlySel);
  document.getElementById('showPlannedBtn').classList.toggle('on', ui.showPlanned);

  const hasFilter = ui.q.trim() || ui.tier !== 'all' || ui.src !== 'all' || ui.asset !== 'all' || ui.onlyVideo || ui.onlySel;
  document.getElementById('resetFilters').hidden = !hasFilter;
  document.getElementById('qClear').hidden = !ui.q;
  const totalBase = ui.showPlanned ? D.items.length : usableItems.length;
  document.getElementById('resultMeta').textContent = '共 ' + shownCount + ' / ' + totalBase;
  syncStickyH();
};

const cardHtml = (it, ordMap) => {
  const sel = st.sel[it.id];
  const ord = ordMap.get(it.id);
  const pl = it.status === 'planned';
  const hasDemo = Boolean(it.demo);
  const showDemo = hasDemo && !ui.forceSvg[it.id];
  const hasOpts = !pl && it.opts && Object.keys(it.opts).length > 0;
  const optsExpanded = hasOpts && Boolean(ui.openOpts[it.id]);
  const optCount = hasOpts ? Object.keys(it.opts).length : 0;
  const curAsp = it.aspects && it.aspects[st.aspect] ? st.aspect + '：' + it.aspects[st.aspect] : '';

  let mediaHtml = frame(it, 'c-' + it.id);
  if (showDemo) {
    mediaHtml = it.demo.kind === 'video'
      ? '<video muted loop playsinline preload="metadata" data-src="' + esc(it.demo.src) + '"></video>'
      : '<img class="demo-img" loading="lazy" src="' + esc(it.demo.src) + '" alt="' + esc(it.name_zh) + '">';
  }

  return '<article class="card' + (sel ? ' sel' : '') + (pl ? ' planned' : '') + '" data-card="' + esc(it.id) + '">' +
    '<div class="pv" data-open-modal="' + esc(it.id) + '" title="' + (showDemo ? '悬停播放 · 点击放大看详情' : '点击放大看详情') + '">' +
      (pl
        ? '<button type="button" class="pick-pill" disabled>开发中 · 敬请期待</button>'
        : '<button type="button" class="pick-pill" data-toggle-pick="' + esc(it.id) + '" aria-pressed="' + (sel ? 'true' : 'false') + '"><span class="box">' + (sel ? '✓' : '') + '</span><span class="pick-txt">' + (sel ? '已点 #' + ord : '点这道菜') + '</span></button>') +
      '<div class="pv-tr">' +
        (hasDemo ? '<button type="button" class="pv-btn" data-toggle-svg="' + esc(it.id) + '">' + (showDemo ? '看草图' : '看视频') + '</button>' : '') +
        '<button type="button" class="pv-btn hover-show" data-open-modal="' + esc(it.id) + '">详情</button>' +
      '</div>' +
      mediaHtml +
      '<div class="pv-meta">' +
        '<div class="pv-tags">' +
          (it.builtin ? '<span class="pv-chip">系统自带</span>' : pl ? '<span class="pv-chip">预告</span>' : '<span class="pv-chip ext">新加插件</span>') +
          (hasDemo ? '<span class="pv-chip vid">有视频</span>' : '') +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="bd">' +
      '<div class="tt"><h3 title="' + esc(it.name_zh) + '">' + esc(it.name_zh) + '</h3><code title="英文名">' + esc(it.id) + '</code>' +
        (hasOpts ? '<button type="button" class="opt-badge' + (optsExpanded ? ' on' : '') + '" data-toggle-opts="' + esc(it.id) + '">调参数(' + optCount + ')</button>' : '') +
      '</div>' +
      '<div class="desc" title="' + esc(it.desc) + '">' + esc(it.desc) + '</div>' +
      '<div class="facts">' +
        '<span class="fact">' + esc(assetShort(it)) + '</span>' +
        (it.role ? '<span class="fact">' + esc(it.role) + '</span>' : '') +
        (curAsp ? '<span class="fact asp hide-c" title="' + esc(curAsp) + '">' + esc(curAsp) + '</span>' : '') +
      '</div>' +
      (hasOpts ? '<div class="card-opts" data-opts-box="' + esc(it.id) + '"' + (optsExpanded ? '' : ' hidden') + '>' + renderOptsControls(it, 'card') + '</div>' : '') +
    '</div>' +
  '</article>';
};

const renderCatalog = () => {
  const list = filteredItems();
  renderFilterBar(list.length);
  const main = document.getElementById('main');
  if (!list.length) {
    main.innerHTML = '<div class="empty"><strong>没找到匹配的特效</strong><span>清空关键词或者点重置试试。</span><button type="button" class="btn-ghost" id="emptyReset">重置筛选</button></div>';
    return;
  }
  const ordMap = orderIndexMap();
  const tiersToShow = ui.tier === 'all' ? TIER_ORDER : [ui.tier];
  main.innerHTML = tiersToShow.map((t) => {
    const its = list.filter((it) => it.tier === t);
    if (!its.length) return '';
    const z = TZ[t];
    const usableInGroup = its.filter((it) => it.status !== 'planned');
    const selInGroup = usableInGroup.filter((it) => st.sel[it.id]).length;
    return '<section class="tier-sec" data-tier-sec="' + t + '">' +
      '<div class="tier-head">' +
        '<div>' +
          '<div class="tier-title"><span class="tier-badge">' + z[0] + ' 类</span><h2>' + z[1] + '</h2><span class="result-meta" data-tier-cnt="' + t + '">已选 ' + selInGroup + ' / ' + usableInGroup.length + '</span></div>' +
          '<p class="tier-desc">' + esc(z[2]) + '</p>' +
        '</div>' +
        '<div class="tier-ops">' +
          (usableInGroup.length ? '<button type="button" class="mini-btn" data-select-tier="' + t + '">全选这组</button>' : '') +
          (selInGroup ? '<button type="button" class="mini-btn danger" data-clear-tier="' + t + '">清空这组</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="grid">' + its.map((it) => cardHtml(it, ordMap)).join('') + '</div>' +
    '</section>';
  }).join('');
  setupVideoObservers();
};

const updateLiveCounts = () => {
  const list = filteredItems();
  renderFilterBar(list.length);
  for (const t of TIER_ORDER) {
    const span = document.querySelector('[data-tier-cnt="' + t + '"]');
    if (!span) continue;
    const usableInGroup = list.filter((it) => it.tier === t && it.status !== 'planned');
    const selInGroup = usableInGroup.filter((it) => st.sel[it.id]).length;
    span.textContent = '已选 ' + selInGroup + ' / ' + usableInGroup.length;
  }
};

const renderOutputAndMeta = () => {
  const p = picks();
  const frag = '"menu_mode": "' + st.mode + '",\n"menu_picks": ' + JSON.stringify(p, null, 2);
  document.getElementById('out').textContent = frag;
  document.getElementById('jsonMeta').textContent = p.length + ' 款 · ' + (D.worlds[st.world]?.zh || st.world) + ' · ' + st.aspect;
  document.getElementById('topCnt').textContent = p.length;
  document.getElementById('sbCnt').textContent = p.length;
  document.getElementById('clearAllBtn').disabled = p.length === 0;

  document.getElementById('modes').innerHTML = Object.keys(MODE_META).map((k) =>
    '<button type="button" class="mode-btn' + (k === st.mode ? ' on' : '') + '" data-mode="' + k + '">' + MODE_META[k][0] + '</button>'
  ).join('');
  document.getElementById('modeHint').textContent = MODE_META[st.mode][1];

  const by = { narrative: 0, spatial: 0, hero_fx: 0 };
  const segs = {};
  const w = [];
  for (const o of p) {
    const it = byId.get(o.plugin);
    if (!it) continue;
    by[it.tier]++;
    for (const s of [].concat(o.seg || [])) {
      if (!/^seg_\d+$/.test(s)) w.push('段落「' + s + '」格式不对，直接填数字就行（比如 6 或 6,12）');
      if (segs[s]) w.push(s + ' 同时指定了「' + (byId.get(segs[s])?.name_zh || segs[s]) + '」和「' + it.name_zh + '」（排前面的生效）');
      segs[s] = o.plugin;
    }
  }
  const heroUse = p.filter((o) => (byId.get(o.plugin) || {}).tier === 'hero_fx').reduce((n, o) => n + Math.max(1, [].concat(o.seg || []).length), 0);
  const heroMax = D.tiers.hero_fx.maxPer || 2;
  if (heroUse > heroMax) w.push('C 类王炸一集最多用 ' + heroMax + ' 次，多选的会自动当备选');
  const spUse = p.filter((o) => (byId.get(o.plugin) || {}).tier === 'spatial').reduce((n, o) => n + Math.max(1, [].concat(o.seg || []).length), 0);
  const spMax = D.tiers.spatial.maxPer || 4;
  if (spUse > spMax) w.push('B 类空间特效一集最多用 ' + spMax + ' 次');

  const qPill = (tier, label, count, maxText, isWarn) =>
    '<div class="q-pill' + (isWarn ? ' warn' : '') + '"><span>' + label + ' <b>' + count + maxText + '</b></span>' +
    (count ? '<button type="button" class="q-clr" data-clear-tier="' + tier + '" title="清空 ' + label + '">×</button>' : '') + '</div>';

  document.getElementById('sbQuota').innerHTML =
    qPill('narrative', 'A 主菜', by.narrative, '', false) +
    qPill('spatial', 'B 空间', by.spatial, '/' + spMax, spUse > spMax) +
    qPill('hero_fx', 'C 王炸', by.hero_fx, '/' + heroMax, heroUse > heroMax);

  const alerts = document.getElementById('sbAlerts');
  if (w.length) { alerts.hidden = false; alerts.innerHTML = w.map((m) => '<div>⚠ ' + esc(m) + '</div>').join(''); }
  else { alerts.hidden = true; alerts.innerHTML = ''; }
};

const renderSidebarList = () => {
  const list = orderedEntries();
  const box = document.getElementById('selList');
  if (!list.length) {
    box.innerHTML = '<div class="sb-empty">还没选特效。<br>左边看中哪个直接点「点这道菜」；<br>不想挑就直接下载，系统会自动配齐。</div>';
    return;
  }
  box.innerHTML = list.map(([id, v], idx) => {
    const it = byId.get(id);
    if (!it) return '';
    const hasOpts = it.opts && Object.keys(it.opts).length > 0;
    return '<div class="sel-row" data-sb-row="' + esc(id) + '">' +
      '<div class="sel-top">' +
        '<span class="sel-ord">#' + (idx + 1) + '</span>' +
        '<span class="sel-tier">' + TZ[it.tier][0] + '</span>' +
        '<span class="sel-name" data-locate="' + esc(id) + '" title="点一下跳到左边对应卡片">' + esc(it.name_zh) + '</span>' +
        '<div class="sel-ops">' +
          '<button type="button" data-move="up" data-id="' + esc(id) + '" ' + (idx === 0 ? 'disabled' : '') + ' title="往上挪">↑</button>' +
          '<button type="button" data-move="down" data-id="' + esc(id) + '" ' + (idx === list.length - 1 ? 'disabled' : '') + ' title="往下挪">↓</button>' +
          '<button type="button" class="del" data-remove-pick="' + esc(id) + '" title="去掉">×</button>' +
        '</div>' +
      '</div>' +
      '<input type="text" class="seg-input" data-sb-seg="' + esc(id) + '" placeholder="指定第几段（可不填，自动安排；如 6 或 6,12）" value="' + esc(v.seg || '') + '">' +
      (hasOpts ? '<div class="sel-opts">' + renderOptsControls(it, 'sb') + '</div>' : '') +
    '</div>';
  }).join('');
};

const renderModal = () => {
  const modal = document.getElementById('modal');
  if (!ui.modalId || !byId.has(ui.modalId)) {
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    document.getElementById('mPv').innerHTML = '';
    return;
  }
  pauseAllCardVideos();
  const it = byId.get(ui.modalId);
  const sel = st.sel[it.id];
  const pl = it.status === 'planned';
  const ord = orderIndexMap().get(it.id);
  const hasDemo = Boolean(it.demo);
  const showDemo = hasDemo && !ui.modalSvg;

  modal.hidden = false;
  document.body.classList.add('modal-open');

  const pv = document.getElementById('mPv');
  if (showDemo) {
    pv.innerHTML = it.demo.kind === 'video'
      ? '<video id="mVid" src="' + esc(it.demo.src) + '" controls autoplay loop muted playsinline></video>'
      : '<img src="' + esc(it.demo.src) + '" alt="' + esc(it.name_zh) + '">';
    const mv = document.getElementById('mVid');
    if (mv) mv.playbackRate = ui.modalSpeed;
  } else {
    pv.innerHTML = frame(it, 'm-' + it.id);
  }

  let leftBar = '';
  if (showDemo && it.demo.kind === 'video') {
    leftBar += '<div class="seg-group">' + [0.5, 1, 1.5].map((sp) => '<button type="button" class="seg-btn' + (ui.modalSpeed === sp ? ' on' : '') + '" data-mspeed="' + sp + '">' + sp + '×</button>').join('') + '</div>';
  } else {
    leftBar += '<div class="seg-group">' + Object.keys(D.aspects).map((k) => '<button type="button" class="seg-btn' + (k === st.aspect ? ' on' : '') + '" data-aspect="' + k + '">' + k + '</button>').join('') + '</div>';
  }
  if (hasDemo) leftBar += '<button type="button" class="mini-btn" id="mToggleSvg">' + (showDemo ? '切看画幅安全框' : '切回演示视频') + '</button>';
  document.getElementById('mStageLeft').innerHTML = leftBar;

  document.getElementById('mTitle').textContent = it.name_zh;
  document.getElementById('mId').textContent = it.id;
  document.getElementById('mDesc').textContent = it.desc || '';

  const a = it.assets || {};
  const aspLines = it.aspects ? Object.entries(it.aspects).map(([k, v]) => '<div class="' + (k === st.aspect ? 'cur' : '') + '">' + k + '：' + esc(v) + '</div>').join('') : '—';
  document.getElementById('mKv').innerHTML =
    '<b>适合场景</b><span>' + esc((it.scenes || []).join(' · ') || '—') + '</span>' +
    '<b>素材要求</b><span>' + esc(a.needs || assetShort(it)) + '</span>' +
    '<b>画幅说明</b><span>' + aspLines + '</span>';

  const demoFile = 'v2_demos/' + it.id + '.mp4';
  document.getElementById('mDemoTip').innerHTML = hasDemo
    ? '<span>已绑定演示：<code>' + esc(it.demo.src) + '</code></span>'
    : '<span>放个演示视频：<code>' + esc(demoFile) + '</code></span><button type="button" class="mini-btn" data-copy-txt="' + esc(it.id + '.mp4') + '">复制文件名</button>';

  const acts = document.getElementById('mActions');
  if (pl) {
    acts.innerHTML = '<div class="mode-hint">这款还在开发中，暂时不能点选。</div>';
  } else {
    const hasOpts = it.opts && Object.keys(it.opts).length > 0;
    acts.innerHTML =
      '<input type="text" class="seg-input" data-modal-seg="' + esc(it.id) + '" placeholder="指定第几段（可不填，自动安排；如 6 或 6,12）" value="' + esc(sel ? sel.seg : '') + '">' +
      (hasOpts ? '<div class="card-opts">' + renderOptsControls(it, 'modal') + '</div>' : '') +
      '<button type="button" class="btn-primary" data-toggle-pick="' + esc(it.id) + '">' + (sel ? '移出点菜单（当前第 #' + ord + ' 个）' : '+ 点这道菜') + '</button>';
  }
};

const renderAll = () => {
  applyWorld();
  renderTopControls();
  renderCatalog();
  renderSidebarList();
  renderOutputAndMeta();
  if (ui.modalId) renderModal();
};

const syncSelectionFull = () => {
  renderCatalog();
  renderSidebarList();
  renderOutputAndMeta();
  if (ui.modalId) renderModal();
};

// ── 提示条与撤销 ─────────────────────────────────────
let toastTimer = null, undoSnapshot = null;
const showToast = (text, canUndo) => {
  const el = document.getElementById('toast');
  document.getElementById('toastText').textContent = text;
  document.getElementById('toastUndo').hidden = !canUndo;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); if (canUndo) undoSnapshot = null; }, canUndo ? 5500 : 2400);
};
document.getElementById('toastUndo').onclick = () => {
  if (!undoSnapshot) return;
  st.sel = undoSnapshot; undoSnapshot = null;
  save(); syncSelectionFull();
  showToast('已撤销清空', false);
};

const copyText = (txt, label) => {
  const done = () => showToast(label || '已复制', false);
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = txt; ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy') ? done() : showToast('复制失败，请展开下面原始数据手动复制', false); }
    catch (e) { showToast('复制失败，请展开下面原始数据手动复制', false); }
    ta.remove();
  };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(done, fallback);
  else fallback();
};

const ensureSelected = (id) => {
  if (!st.sel[id]) { st.sel[id] = { seg: '', opts: {}, at: nextAt() }; return true; }
  return false;
};

const togglePick = (id) => {
  const it = byId.get(id);
  if (!it || it.status === 'planned') return;
  if (st.sel[id]) delete st.sel[id];
  else st.sel[id] = { seg: '', opts: {}, at: nextAt() };
  save(); syncSelectionFull();
};

const clearAll = () => {
  const n = orderedEntries().length;
  if (!n) return;
  undoSnapshot = JSON.parse(JSON.stringify(st.sel));
  st.sel = {}; save(); syncSelectionFull();
  showToast('已清空全部 ' + n + ' 款特效', true);
};

const clearTier = (tier) => {
  const ids = orderedEntries().map(([id]) => id).filter((id) => (byId.get(id) || {}).tier === tier);
  if (!ids.length) return;
  undoSnapshot = JSON.parse(JSON.stringify(st.sel));
  ids.forEach((id) => delete st.sel[id]);
  save(); syncSelectionFull();
  showToast('已清空 ' + TZ[tier][0] + ' 类（' + ids.length + ' 款）', true);
};

const selectVisibleTier = (tier) => {
  const list = filteredItems().filter((it) => it.tier === tier && it.status !== 'planned');
  let added = 0;
  for (const it of list) if (!st.sel[it.id]) { st.sel[it.id] = { seg: '', opts: {}, at: nextAt() }; added++; }
  if (!added) { showToast('这组已经全选了', false); return; }
  save(); syncSelectionFull();
  showToast('已加入 ' + added + ' 款特效', false);
};

const movePick = (id, dir) => {
  const ids = orderedEntries().map(([k]) => k);
  const idx = ids.indexOf(id), to = idx + (dir === 'up' ? -1 : 1);
  if (idx < 0 || to < 0 || to >= ids.length) return;
  const tmp = ids[idx]; ids[idx] = ids[to]; ids[to] = tmp;
  ids.forEach((k, i) => { st.sel[k].at = i + 1; });
  save(); syncSelectionFull();
};

const stepModal = (delta) => {
  if (!ui.modalId) return;
  const list = filteredItems();
  const pool = list.length ? list : D.items;
  const idx = pool.findIndex((it) => it.id === ui.modalId);
  const next = pool[(idx < 0 ? 0 : idx + delta + pool.length) % pool.length];
  if (next) { ui.modalId = next.id; ui.modalSvg = false; renderModal(); }
};

const closeWorldPop = () => {
  document.getElementById('worldPop').hidden = true;
  document.getElementById('worldBtn').setAttribute('aria-expanded', 'false');
};

const locateCard = (id) => {
  let el = document.querySelector('[data-card="' + id + '"]');
  if (!el) {
    ui.q = ''; document.getElementById('q').value = '';
    ui.tier = 'all'; ui.src = 'all'; ui.asset = 'all'; ui.onlyVideo = false; ui.onlySel = false;
    renderCatalog();
    el = document.querySelector('[data-card="' + id + '"]');
  }
  if (el) {
    if (window.innerWidth <= 1120) { ui.sbOpen = false; document.body.classList.add('sb-collapsed'); }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }
};

// ── 事件绑定 ─────────────────────────────────────────
document.getElementById('worldBtn').onclick = (e) => {
  e.stopPropagation();
  const pop = document.getElementById('worldPop');
  pop.hidden = !pop.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!pop.hidden));
};
document.getElementById('playModeBtn').onclick = () => {
  ui.playMode = ui.playMode === 'hover' ? 'auto' : 'hover';
  saveUi(); renderTopControls();
  if (ui.playMode === 'hover') pauseAllCardVideos();
  else setupVideoObservers();
  showToast(ui.playMode === 'auto' ? '已切换：滚进屏幕自动播视频' : '已切换：鼠标放上去才播（省内存）', false);
};
document.getElementById('sbToggle').onclick = () => { ui.sbOpen = !ui.sbOpen; document.body.classList.toggle('sb-collapsed', !ui.sbOpen); if (window.innerWidth > 1120) saveUi(); };
document.getElementById('sbCloseBtn').onclick = () => { ui.sbOpen = false; document.body.classList.add('sb-collapsed'); if (window.innerWidth > 1120) saveUi(); };
document.getElementById('sbBackdrop').onclick = () => { ui.sbOpen = false; document.body.classList.add('sb-collapsed'); };

document.getElementById('q').addEventListener('input', (e) => { ui.q = e.target.value; renderCatalog(); });
document.getElementById('qClear').onclick = () => { ui.q = ''; document.getElementById('q').value = ''; document.getElementById('q').focus(); renderCatalog(); };
document.getElementById('onlyVideoBtn').onclick = () => { ui.onlyVideo = !ui.onlyVideo; renderCatalog(); };
document.getElementById('onlySelBtn').onclick = () => { ui.onlySel = !ui.onlySel; renderCatalog(); };
document.getElementById('showPlannedBtn').onclick = () => { ui.showPlanned = !ui.showPlanned; saveUi(); renderCatalog(); };
document.getElementById('resetFilters').onclick = () => {
  ui.q = ''; document.getElementById('q').value = '';
  ui.tier = 'all'; ui.src = 'all'; ui.asset = 'all'; ui.onlyVideo = false; ui.onlySel = false;
  renderCatalog();
};
document.getElementById('clearAllBtn').onclick = clearAll;
document.getElementById('mPrev').onclick = () => stepModal(-1);
document.getElementById('mNext').onclick = () => stepModal(1);
document.getElementById('mCopyId').onclick = () => { if (ui.modalId) copyText(ui.modalId, '已复制：' + ui.modalId); };

// 悬停播放视频（极省内存）
document.getElementById('main').addEventListener('pointerenter', (e) => {
  if (ui.playMode !== 'hover' || ui.modalId) return;
  const pv = e.target.closest('.pv');
  const v = pv && pv.querySelector('video');
  if (v) { if (!v.src && v.dataset.src) { v.src = v.dataset.src; v.load(); } v.play().catch(() => {}); }
}, true);
document.getElementById('main').addEventListener('pointerleave', (e) => {
  if (ui.playMode !== 'hover') return;
  const pv = e.target.closest('.pv');
  const v = pv && pv.querySelector('video');
  if (v && !v.paused) v.pause();
}, true);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseAllCardVideos();
  else if (ui.playMode === 'auto' && !ui.modalId) setupVideoObservers();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.world-wrap')) closeWorldPop();
  const wBtn = e.target.closest('[data-world]');
  if (wBtn) { st.world = wBtn.dataset.world; save(); applyWorld(); renderWorldPop(); closeWorldPop(); renderOutputAndMeta(); return; }
  const aBtn = e.target.closest('[data-aspect]');
  if (aBtn) { st.aspect = aBtn.dataset.aspect; save(); renderAll(); return; }
  const mBtn = e.target.closest('[data-mode]');
  if (mBtn) { st.mode = mBtn.dataset.mode; save(); renderOutputAndMeta(); return; }
  const dBtn = e.target.closest('[data-density]');
  if (dBtn) { ui.density = dBtn.dataset.density; saveUi(); renderTopControls(); return; }
  const tBtn = e.target.closest('[data-tier]');
  if (tBtn) { ui.tier = tBtn.dataset.tier; renderCatalog(); return; }
  const sBtn = e.target.closest('[data-src]');
  if (sBtn) { ui.src = sBtn.dataset.src; renderCatalog(); return; }
  const asBtn = e.target.closest('[data-asset]');
  if (asBtn) { ui.asset = ui.asset === asBtn.dataset.asset ? 'all' : asBtn.dataset.asset; renderCatalog(); return; }
  if (e.target.id === 'emptyReset') { document.getElementById('resetFilters').click(); return; }

  const pickBtn = e.target.closest('[data-toggle-pick]');
  if (pickBtn) { e.stopPropagation(); togglePick(pickBtn.dataset.togglePick); return; }
  const rmBtn = e.target.closest('[data-remove-pick]');
  if (rmBtn) { togglePick(rmBtn.dataset.removePick); return; }
  const mvBtn = e.target.closest('[data-move]');
  if (mvBtn) { movePick(mvBtn.dataset.id, mvBtn.dataset.move); return; }
  const loc = e.target.closest('[data-locate]');
  if (loc) { locateCard(loc.dataset.locate); return; }
  const cpTxt = e.target.closest('[data-copy-txt]');
  if (cpTxt) { e.stopPropagation(); copyText(cpTxt.dataset.copyTxt, '已复制：' + cpTxt.dataset.copyTxt); return; }

  const togSvg = e.target.closest('[data-toggle-svg]');
  if (togSvg) {
    e.stopPropagation();
    const id = togSvg.dataset.toggleSvg;
    ui.forceSvg[id] = !ui.forceSvg[id];
    renderCatalog();
    return;
  }
  const optTog = e.target.closest('[data-toggle-opts]');
  if (optTog) {
    e.stopPropagation();
    const id = optTog.dataset.toggleOpts;
    const box = document.querySelector('[data-opts-box="' + id + '"]');
    if (box) { box.hidden = !box.hidden; ui.openOpts[id] = !box.hidden; optTog.classList.toggle('on', !box.hidden); }
    return;
  }
  const clrTier = e.target.closest('[data-clear-tier]');
  if (clrTier) { clearTier(clrTier.dataset.clearTier); return; }
  const selTier = e.target.closest('[data-select-tier]');
  if (selTier) { selectVisibleTier(selTier.dataset.selectTier); return; }

  if (e.target.id === 'mToggleSvg') { ui.modalSvg = !ui.modalSvg; renderModal(); return; }
  const spBtn = e.target.closest('[data-mspeed]');
  if (spBtn) {
    ui.modalSpeed = Number(spBtn.dataset.mspeed) || 1;
    const mv = document.getElementById('mVid');
    if (mv) mv.playbackRate = ui.modalSpeed;
    document.querySelectorAll('[data-mspeed]').forEach((b) => b.classList.toggle('on', Number(b.dataset.mspeed) === ui.modalSpeed));
    return;
  }

  const openM = e.target.closest('[data-open-modal]');
  if (openM && !e.target.closest('[data-toggle-pick],[data-toggle-svg]')) {
    ui.modalId = openM.dataset.openModal; ui.modalSvg = false; renderModal(); return;
  }
  if (e.target.closest('[data-modal-close]')) { ui.modalId = null; renderModal(); if (ui.playMode === 'auto') setupVideoObservers(); return; }
});

const handleOptChange = (t) => {
  const id = t.dataset.id, k = t.dataset.opt, otype = t.dataset.otype;
  const newlySelected = ensureSelected(id);
  st.sel[id].opts = st.sel[id].opts || {};
  let val;
  if (otype === 'bool') { val = t.checked; st.sel[id].opts[k] = val; }
  else if (otype === 'number') {
    if (t.value === '') { delete st.sel[id].opts[k]; val = ''; }
    else { const n = Number(t.value); val = isFinite(n) ? n : t.value; st.sel[id].opts[k] = val; }
  } else { val = t.value; st.sel[id].opts[k] = val; }
  save();
  document.querySelectorAll('[data-opt="' + k + '"][data-id="' + id + '"]').forEach((other) => {
    if (other === t) return;
    if (otype === 'bool') other.checked = Boolean(val); else other.value = val;
  });
  if (newlySelected) {
    if (t.dataset.scope !== 'sb') renderSidebarList();
    const cardEl = document.querySelector('[data-card="' + id + '"]');
    if (cardEl) {
      cardEl.classList.add('sel');
      const pill = cardEl.querySelector('[data-toggle-pick]');
      const ord = orderIndexMap().get(id);
      if (pill) { pill.setAttribute('aria-pressed', 'true'); pill.querySelector('.box').textContent = '✓'; pill.querySelector('.pick-txt').textContent = '已点 #' + ord; }
    }
    updateLiveCounts();
  }
  renderOutputAndMeta();
};

document.addEventListener('input', (e) => {
  const t = e.target;
  const id = t.dataset.sbSeg || t.dataset.modalSeg;
  if (id) {
    const newlySelected = ensureSelected(id);
    st.sel[id].seg = t.value;
    save();
    if (!t.dataset.sbSeg) { const el = document.querySelector('[data-sb-seg="' + id + '"]'); if (el) el.value = t.value; }
    if (!t.dataset.modalSeg) { const el = document.querySelector('[data-modal-seg="' + id + '"]'); if (el) el.value = t.value; }
    if (newlySelected) {
      const cardEl = document.querySelector('[data-card="' + id + '"]');
      if (cardEl) {
        cardEl.classList.add('sel');
        const pill = cardEl.querySelector('[data-toggle-pick]');
        const ord = orderIndexMap().get(id);
        if (pill) { pill.setAttribute('aria-pressed', 'true'); pill.querySelector('.box').textContent = '✓'; pill.querySelector('.pick-txt').textContent = '已点 #' + ord; }
      }
      if (!t.dataset.sbSeg) renderSidebarList();
      updateLiveCounts();
    }
    renderOutputAndMeta();
    return;
  }
  if (t.dataset.opt && t.type !== 'checkbox') handleOptChange(t);
});
document.addEventListener('change', (e) => { if (e.target.dataset.opt) handleOptChange(e.target); });

document.addEventListener('keydown', (e) => {
  if (ui.modalId) {
    if (e.key === 'Escape') { e.preventDefault(); ui.modalId = null; renderModal(); }
    else if (e.key === 'ArrowLeft' && !e.target.closest('input')) { e.preventDefault(); stepModal(-1); }
    else if (e.key === 'ArrowRight' && !e.target.closest('input')) { e.preventDefault(); stepModal(1); }
    return;
  }
  const qEl = document.getElementById('q');
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); qEl.focus(); qEl.select(); }
  else if (e.key === '/' && !e.target.closest('input,textarea')) { e.preventDefault(); qEl.focus(); qEl.select(); }
  else if (e.key === 'Escape') {
    if (!document.getElementById('worldPop').hidden) closeWorldPop();
    else if (document.activeElement === qEl && ui.q) { ui.q = ''; qEl.value = ''; renderCatalog(); }
    else if (window.innerWidth <= 1120 && ui.sbOpen) { ui.sbOpen = false; document.body.classList.add('sb-collapsed'); }
  }
});

// ── 下载 / 复制 / 导入 ───────────────────────────────
document.getElementById('dl').onclick = () => {
  const blob = new Blob([JSON.stringify(menuObj(), null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'v2_menu.json'; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  showToast('已下载 v2_menu.json（' + picks().length + ' 款）→ 放进 work/<期号>/', false);
};
document.getElementById('copy').onclick = () => copyText(document.getElementById('out').textContent, '已复制点菜清单');
document.getElementById('copyAll').onclick = () => copyText('"v2": ' + JSON.stringify(menuObj(), null, 2), '已复制整套配置');

const importFile = document.getElementById('importFile');
document.getElementById('importBtn').onclick = () => importFile.click();
importFile.addEventListener('change', () => {
  const file = importFile.files && importFile.files[0];
  importFile.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const raw = JSON.parse(String(reader.result || ''));
      const cfg = raw && typeof raw === 'object' && raw.v2 && typeof raw.v2 === 'object' ? raw.v2 : raw;
      if (!cfg || !Array.isArray(cfg.menu_picks)) { showToast('导入失败：这不是有效的点菜单文件', false); return; }
      undoSnapshot = JSON.parse(JSON.stringify(st.sel));
      if (cfg.world && D.worlds[cfg.world]) st.world = cfg.world;
      if (cfg.aspect && D.aspects[cfg.aspect]) st.aspect = cfg.aspect;
      if (cfg.menu_mode && MODE_META[cfg.menu_mode]) st.mode = cfg.menu_mode;
      const nextSel = {};
      let loaded = 0;
      cfg.menu_picks.forEach((p, idx) => {
        const id = p && p.plugin;
        const it = byId.get(id);
        if (!it || it.status === 'planned') return;
        nextSel[id] = { seg: Array.isArray(p.seg) ? p.seg.join(',') : String(p.seg || ''), opts: p.opts && typeof p.opts === 'object' ? { ...p.opts } : {}, at: idx + 1 };
        loaded++;
      });
      st.sel = nextSel; save(); renderAll();
      showToast('已导入 ' + loaded + ' 款特效', true);
    } catch (err) { showToast('导入失败：文件内容格式不对', false); }
  };
  reader.readAsText(file, 'utf-8');
});

renderAll();
syncStickyH();
</script>
</body>
</html>
`;

// ───────── 5 写出 ─────────
const pal = await palettes();
const demos = scanDemos();
const outs = [
  [path.join(PLUG, 'registry.json'), JSON.stringify(registry, null, 1) + '\n'],
  [path.join(PLUG, 'index.ts'), ts],
  [path.join(ROOT, 'index_v2.html'), html(pal, demos)],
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
console.log(`[sync_plugins] 内置 ${builtin.length} · 外部插件 ${ext.length}${ext.length ? '（' + ext.map((e) => e.id).join(', ') + '）' : ''} · 预留 ${planned.length} · 视频演示 ${Object.keys(demos).length} 个 · A ${tierN('narrative')} / B ${tierN('spatial')} / C ${tierN('hero_fx')} · 世界 ${Object.keys(pal).length} 套`);
console.log(CHECK ? '[sync_plugins] --check：只校验，未写文件' : `[sync_plugins] 写出 ${changed}/${outs.length} 个文件变化 → studio/src/v2/plugins/registry.json · studio/src/v2/plugins/index.ts · index_v2.html`);
for (const w of warns) console.log('[sync_plugins] WARN:', w);
for (const e of errs) console.log('[sync_plugins] ERROR:', e);
console.log(`[sync_plugins] ${errs.length ? 'FAIL' : 'PASS'}  meta 校验（${errs.length} ERROR · ${warns.length} WARN）`);
process.exit(errs.length ? 1 : 0);