// P6-0 确定性哈希（与 pipeline/v2_plugins/_core.py 的 hash2 / hash_str / hash01 逐位同式，node ↔ python 已做对拍）。
// 插件里所有"随机感"（散布角度、相位、笔刷抖动、粒子位置）都必须来自这里：同一 (seed, i) 永远得到同一个数，
// Remotion 多标签页并发渲染、跳帧、断点续渲都不会闪。严禁 Math.random() / Date.now()。

/** 与 Episode.tsx 素材墙 hash(a, b) 完全一致的 2D 整数哈希 → uint32 */
export const hash2 = (a: number, b: number): number => {
  let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
};

/** 字符串 → uint32（FNV-1a，按 UTF-16 码元；中文 id / 文件名可直接当种子） */
export const hashStr = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

/** murmur3 fmix32 雪崩混合 */
export const fmix = (x: number): number => {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

/** 任意种子片段 → [0, 1)。例：hash01(s.id, 'card', i) */
export const hash01 = (...parts: (string | number)[]): number => fmix(hashStr(parts.join('|'))) / 4294967296;

/** 任意种子片段 → [lo, hi) */
export const hashRange = (lo: number, hi: number, ...parts: (string | number)[]): number => lo + (hi - lo) * hash01(...parts);

/** 任意种子片段 → [-1, 1)（对称抖动） */
export const hashSigned = (...parts: (string | number)[]): number => hash01(...parts) * 2 - 1;
