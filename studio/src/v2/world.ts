// V2 运动原语（迪士尼 12 法则的程序化子集）：全部是 frame 的纯函数，无随机、无跨帧状态。
import { Easing, spring } from 'remotion';

export type Rect = { x: number; y: number; w: number; h: number };

export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const ramp = (f: number, s: number, d: number, ease: (t: number) => number = Easing.out(Easing.cubic)) =>
  d <= 0 ? (f >= s ? 1 : 0) : ease(clamp01((f - s) / d));

/** 弹性落定（过冲 + 回落） */
export const pop = (f: number, s: number, damping = 12, stiffness = 170) =>
  f < s ? 0 : spring({ frame: f - s, fps: 30, config: { damping, stiffness, mass: 0.7 } });

/** 印章：预备悬停 → 冲击压扁 → 回弹落定 */
export const slam = (f: number, s: number) => {
  if (f < s - 3) return { sc: 1.9, o: 0, rot: 0 };
  if (f < s) return { sc: lerp(1.9, 1.75, (f - s + 3) / 3), o: 0.5 * ((f - s + 3) / 3), rot: 2 };
  const t = f - s;
  if (t < 5) return { sc: lerp(1.75, 0.9, Easing.in(Easing.quad)(t / 5)), o: 1, rot: lerp(2, -1, t / 5) };
  const sp = spring({ frame: t - 5, fps: 30, config: { damping: 9, stiffness: 220, mass: 0.6 } });
  return { sc: lerp(0.9, 1, sp), o: 1, rot: lerp(-1, 0, sp) };
};

/** 冲击帧震屏（P6-A 修正：一次"镜头被砸了一下"的阻尼回弹，而不是逐帧乱跳）。
 *  旧版 2.4 / 1.9 rad/帧 ≈ 11 Hz，相邻两帧方向几乎反转、且 t=0 从 0 直接跳到 ±amp —— 30fps 下读成文字闪跳 / 虚影；
 *  现为 1-e^(-t) 起振 × e^(-t/5) 衰减、≈5 Hz 阻尼正弦，起点连续为 0，方向按冲击帧确定性交替（纯 f(frame)）。 */
export const shake = (f: number, impacts: number[], amp = 7) => {
  let x = 0;
  let y = 0;
  for (const s of impacts) {
    const t = f - s - 5;
    if (t < 0 || t > 20) continue;
    const a = amp * (1 - Math.exp(-t)) * Math.exp(-t / 5);
    const dir = s % 2 ? 1 : -1;
    x += dir * a * Math.cos(t * 1.05);
    y += a * 0.6 * Math.sin(t * 0.8 + 0.5);
  }
  return { x, y };
};

/** 柱条：预备回缩 → 冲过头 → 落定 */
export const grow = (f: number, s: number) => {
  if (f < s) return 0;
  const t = f - s;
  if (t < 4) return -0.04 * Math.sin((Math.PI * t) / 4);
  return spring({ frame: t - 4, fps: 30, config: { damping: 13, stiffness: 120, mass: 0.8 } });
};

/** 数字滚动：保留原文前后缀与小数位，t≥1 精确回到原文（证物数字绝不因缓动残差显示错） */
export const rollText = (f: number, s: number, d: number, text: string) => {
  const m = /^(.*?)(\d+(?:\.\d+)?)(.*)$/.exec(text);
  if (!m) return text;
  const t = clamp01((f - s) / d);
  if (t >= 1) return text;
  const dec = m[2].includes('.') ? m[2].split('.')[1].length : 0;
  const v = (parseFloat(m[2]) * (1 - Math.pow(2, -10 * t))) / (1 - Math.pow(2, -10));
  return m[1] + v.toFixed(dec) + m[3];
};
