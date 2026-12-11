#!/usr/bin/env node
// P6-0 插件一键质检：拷进新插件、运行过 sync_plugins.mjs 之后跑这个，秒测有没有写错。
//   ① meta.json 校验（sync_plugins --check）        ② 是否已同步（registry.json / index.ts 含全部插件目录）
//   ③ 确定性 / 红线静态扫描（Math.random、Date、rAF、定时器、网络、fiber、写死画幅、python random/time）
//   ④ hash / project 前后端对拍（node ↔ python 逐位一致）   ⑤ python 插件模块载入
//   ⑥ cd studio && npx tsc --noEmit                    ⑦ G-SKIN（python pipeline/v2_skin_gate.py --strict）
//   ⑧ 可选：--episode work/<期号> → 临时 dry-run 编译（--no-stage，输出到 work/<期号>/_plugin_check.v2_plan.json，不碰正式 v2_plan.json）
// 用法：node tools/check_plugins.mjs [--episode work/1122_集装箱] [--skip-tsc]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STUDIO = path.join(ROOT, 'studio');
const PLUG = path.join(STUDIO, 'src', 'v2', 'plugins');
const PYDIR = path.join(ROOT, 'pipeline', 'v2_plugins');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const EP = arg('--episode');
const PY = process.env.PYTHON || 'python';
const res = [];
const step = (name, ok, detail = '') => { res.push([name, ok, detail]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —  ' + detail : ''}`); };
const sh = (cmd, cwd = ROOT) => spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, maxBuffer: 64 << 20 });
const pyrun = (code) => { const f = path.join(os.tmpdir(), `v2_check_${process.pid}.py`); fs.writeFileSync(f, code, 'utf8'); const r = sh(`${PY} "${f}"`); fs.rmSync(f, { force: true }); return r; };

// ① meta 校验
{
  const r = sh('node tools/sync_plugins.mjs --check');
  const lines = (r.stdout + r.stderr).split(/\r?\n/).filter((l) => /ERROR|WARN/.test(l));
  step('meta.json 校验', r.status === 0, lines.join(' | ').slice(0, 600));
}
// ② 已同步
const dirs = fs.readdirSync(PLUG, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.')).map((d) => d.name);
{
  const reg = fs.existsSync(path.join(PLUG, 'registry.json')) ? JSON.parse(fs.readFileSync(path.join(PLUG, 'registry.json'), 'utf8')) : { plugins: [] };
  const ix = fs.existsSync(path.join(PLUG, 'index.ts')) ? fs.readFileSync(path.join(PLUG, 'index.ts'), 'utf8') : '';
  const miss = dirs.filter((d) => !reg.plugins.some((p) => p.id === d) || !ix.includes(`from './${d}'`));
  step('已同步（registry.json / index.ts）', !miss.length, miss.length ? `未同步：${miss.join(', ')} → 先运行 node tools/sync_plugins.mjs` : `${dirs.length} 个外部插件`);
}
// ③ 静态红线扫描
{
  const BAN = [
    [/Math\.random\s*\(/, 'Math.random()（用 _core/hash 的 hash01）'],
    [/Date\.now\s*\(|new\s+Date\s*\(/, 'Date（帧号才是唯一时间）'],
    [/performance\.now\s*\(/, 'performance.now()'],
    [/requestAnimationFrame|setTimeout\s*\(|setInterval\s*\(/, 'rAF / 定时器（只能 f(frame) 驱动）'],
    [/\bfetch\s*\(|XMLHttpRequest|WebSocket/, '网络请求'],
    [/@react-three\/|@remotion\/three|useFrame\s*\(/, 'react-three-fiber / @remotion/three（统一用 _core/GLStage）'],
    [/getContext\s*\(\s*['"](webgl2?|experimental-webgl)['"]/, '自建 WebGL 上下文（必须走 GLStage）'],
    [/from\s+['"][^'"]*_core\/Host['"]/, '插件不许 import Host'],
    [/from\s+['"][^'"]*(video-shotcraft-main|\/shots\/|_fixtures\/Look)/, '旧 56 动效 / 旧 Look 代码'],
  ];
  const WARN = [[/\b(1920|1080|1440)\b/, '疑似写死画幅像素（应读 ctx.A / ctx.box）']];
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1');
  const bad = [];
  const soft = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const id of dirs)
    for (const f of walk(path.join(PLUG, id)).filter((f) => /\.(tsx?|jsx?|glsl|frag|vert)$/.test(f))) {
      strip(fs.readFileSync(f, 'utf8')).split('\n').forEach((ln, i) => {
        for (const [re, why] of BAN) if (re.test(ln)) bad.push(`${path.relative(PLUG, f)}:${i + 1} ${why}`);
        for (const [re, why] of WARN) if (re.test(ln)) soft.push(`${path.relative(PLUG, f)}:${i + 1} ${why}`);
      });
    }
  for (const f of fs.existsSync(PYDIR) ? fs.readdirSync(PYDIR).filter((f) => f.endsWith('.py') && !f.startsWith('_')) : [])
    fs.readFileSync(path.join(PYDIR, f), 'utf8').split('\n').forEach((ln, i) => {
      if (/^\s*(import|from)\s+(random|uuid|secrets)\b|time\.time\(|datetime\.now\(|np\.random/.test(ln)) bad.push(`pipeline/v2_plugins/${f}:${i + 1} 随机 / 时钟（编译必须确定性）`);
    });
  step('确定性 / 红线静态扫描', !bad.length, [...bad, ...soft.map((s) => 'WARN ' + s)].join(' | ').slice(0, 900) || '0 违规');
}
// ④ 前后端对拍
{
  try {
    const require = createRequire(path.join(STUDIO, 'package.json'));
    const esbuild = require('esbuild');
    const load = (f) => { const r = esbuild.buildSync({ entryPoints: [path.join(PLUG, '_core', f)], bundle: true, write: false, format: 'cjs', platform: 'node' }); const m = { exports: {} }; new Function('module', 'exports', 'require', r.outputFiles[0].text)(m, m.exports, require); return m.exports; };
    const H = load('hash.ts');
    const P = load('project.ts');
    const seeds = [[0, 0], [1, 2], [-7, 13], [123456, -98765], [2147483647, -2147483648]];
    const strs = ['st_06', '1122_集装箱', 'card|3', '天女散花', ''];
    const js = {
      h2: seeds.map(([a, b]) => H.hash2(a, b)),
      hs: strs.map((s) => H.hashStr(s)),
      h01: strs.map((s, i) => H.hash01(s, i, 'x')),
      pb: [[[0, 0, 0], 400, 300, { rx: 0, ry: 0, rz: 0 }], [[960, 540, 300], 600, 340, { rx: 12, ry: -25, rz: 4 }], [[200, 900, -800], 300, 300, { rx: -40, ry: 60, rz: 0 }]].map(([c, w, h, r]) => P.projectBox(c, w, h, r, { W: 1920, H: 1080, fov: 35 })),
    };
    const pyc = `import sys,json;sys.path.insert(0,'pipeline');from v2_plugins._core import *;S=[[0,0],[1,2],[-7,13],[123456,-98765],[2147483647,-2147483648]];T=['st_06','1122_集装箱','card|3','天女散花',''];C=[((0,0,0),400,300,(0,0,0)),((960,540,300),600,340,(12,-25,4)),((200,900,-800),300,300,(-40,60,0))];print(json.dumps({'h2':[hash2(a,b) for a,b in S],'hs':[hash_str(s) for s in T],'h01':[hash01(s,i,'x') for i,s in enumerate(T)],'pb':[dict(zip('xywh',project_box(c,w,h,r,1920,1080,35))) for c,w,h,r in C]}))`;
    const r = pyrun(pyc.replace(/;/g, '\n'));
    const py = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    const close = (a, b) => (typeof a === 'number' ? Math.abs(a - b) < 1e-6 : Object.keys(a).every((k) => Math.abs(a[k] - b[k]) < 1e-6));
    const diff = Object.keys(js).flatMap((k) => js[k].map((v, i) => (close(v, py[k][i]) ? null : `${k}[${i}] js=${JSON.stringify(v)} py=${JSON.stringify(py[k][i])}`)).filter(Boolean));
    step('hash / project 前后端对拍', !diff.length, diff.join(' | ') || `${Object.values(js).flat().length} 组逐位一致`);
  } catch (e) {
    step('hash / project 前后端对拍', false, e.message);
  }
}
// ⑤ python 插件模块载入
{
  const r = pyrun(["import sys", "sys.path.insert(0, 'pipeline')", 'import v2_plugins as V', 'reg, notes = V.load_registry()', "ext = {e['id'] for e in reg['plugins'] if not e.get('builtin')}", 'im, er = V.load_impls(ext)', "print('IMPLS', sorted(im))", "[print('ERR', x) for x in er]", "[print('NOTE', x) for x in notes]"].join('\n'));
  const out = (r.stdout + r.stderr).trim();
  step('python 插件模块载入', r.status === 0 && !/^ERR /m.test(out), out.split(/\r?\n/).join(' | ').slice(0, 600));
}
// ⑥ tsc
if (!process.argv.includes('--skip-tsc')) {
  const r = sh('npx tsc --noEmit', STUDIO);
  step('tsc --noEmit', r.status === 0, (r.stdout + r.stderr).trim().split(/\r?\n/).slice(0, 8).join(' | '));
}
// ⑦ G-SKIN
{
  const r = sh(`${PY} pipeline/v2_skin_gate.py --strict`);
  step('G-SKIN 换皮门禁', r.status === 0, (r.stdout + r.stderr).trim().split(/\r?\n/).filter((l) => /FAIL|扫描/.test(l)).join(' | ').slice(0, 600));
}
// ⑧ 可选 dry-run 编译
if (EP) {
  const out = path.join(EP, '_plugin_check.v2_plan.json');
  const r = sh(`${PY} pipeline/v2_compile.py --episode "${EP}" --out "${out}" --no-stage --strict`);
  const rep = path.join(ROOT, EP, '_plugin_check.v2_report.md');
  const sec = fs.existsSync(rep) ? fs.readFileSync(rep, 'utf8').split('## 点菜调度（P6-0）')[1] || '' : '';
  step(`dry-run 编译 ${EP}`, r.status === 0, (r.stdout.split(/\r?\n/)[0] || '') + (sec ? ' | 点菜调度：' + sec.trim().split(/\r?\n/).slice(0, 6).join(' / ') : ''));
}
const fail = res.filter((x) => !x[1]).length;
console.log(`\n[check_plugins] ${fail ? 'FAIL' : 'PASS'}  ${res.length - fail}/${res.length} 项通过`);
process.exit(fail ? 1 : 0);
