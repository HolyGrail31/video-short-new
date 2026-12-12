// 紧排陈列前后端对拍：node tools/parity_justify.mjs → 打印 JSON，tools/test_asset_layer.py 与 Python 结果逐位比对
import fs from 'node:fs';
const SPEC = JSON.parse(fs.readFileSync(new URL('../studio/src/v2/v2_spec.json', import.meta.url), 'utf8'));
const src = fs.readFileSync(new URL('../studio/src/v2/media.tsx', import.meta.url), 'utf8');
const a = src.indexOf('export const justifyRects'), b = src.indexOf('export const capRect');
let body = src.slice(a, b).replace('export const justifyRects = (imgs: { size: [number, number]; cap?: number }[], area: Rect, pad: number, g = 32): Rect[] =>', 'const justifyRects = (imgs, area, pad, g = 32) =>')
  .replace('let best: { rows: number[][]; hs: number[]; k: number } | null = null;', 'let best = null;')
  .replace(/: number\[\]\[\]/g, '').replace(/: number\[\]/g, '').replace(/: Rect\[\]/g, '').replace(/: number =/g, ' =').replace('best!', 'best');
const AS = SPEC.asset;
const fn = new Function('AS', body + '; return justifyRects;')(AS);
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
console.log(JSON.stringify(cases.map((c) => fn(c.imgs, c.area, c.pad).map((r) => [r.x, r.y, r.w, r.h]))));
