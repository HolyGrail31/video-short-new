// P6-0 3D 透视投影（纯函数；与 pipeline/v2_plugins/_core.py 的 fit_dist / rotate / project / project_box 同式镜像，
// 编译器用它在门禁里复算插件 3D 卡片的屏幕包围盒：G-FILL / G-CROP / 9:16 交互区逐 2 帧复核）。
//
// 坐标约定（"像素世界"，与 CSS 3D 完全一致）：
//   x 向右、y 向下、z 指向观众（z > 0 = 离镜头更近），单位 = 像素；z = 0 平面上 1 单位 = 1 屏幕像素（k = 1）。
//   相机在 (cx, cy, D) 朝 −z 看；D = fitDist(fov, H) 时 z = 0 平面正好铺满 W×H 视口（等价 CSS perspective: D px）。
//   旋转 = CSS `rotateX(rx) rotateY(ry) rotateZ(rz)`（单位：度；先转 Z、再 Y、最后 X）。
// 用 three.js 时：位置 toThree(p, W, H) · 旋转 cssRotToThree(rx, ry, rz) · 相机 position.z = D、fov 同值、aspect = W / H。

export type Vec3 = [number, number, number];
export type Rot3 = { rx?: number; ry?: number; rz?: number };
/** 视口：W×H 像素；fov = 垂直视场角（度）；D 缺省 = fitDist(fov, H)；(cx, cy) = 消失点（缺省视口中心） */
export type Cam3 = { W: number; H: number; fov: number; D?: number; cx?: number; cy?: number };
export type Proj = { x: number; y: number; k: number };

const RAD = Math.PI / 180;

/** z = 0 平面铺满视口高度时的相机距离 */
export const fitDist = (fovDeg: number, H: number): number => H / 2 / Math.tan((fovDeg * RAD) / 2);

/** CSS rotateX(rx) rotateY(ry) rotateZ(rz)（度）作用于向量 */
export const rotate = (p: Vec3, r: Rot3): Vec3 => {
  let [x, y, z] = p;
  const a = (r.rz || 0) * RAD;
  if (a) [x, y] = [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  const b = (r.ry || 0) * RAD;
  if (b) [x, z] = [x * Math.cos(b) + z * Math.sin(b), -x * Math.sin(b) + z * Math.cos(b)];
  const c = (r.rx || 0) * RAD;
  if (c) [y, z] = [y * Math.cos(c) - z * Math.sin(c), y * Math.sin(c) + z * Math.cos(c)];
  return [x, y, z];
};

/** 像素世界点 → 屏幕像素（k = 透视缩放）；点在相机平面之后（z ≥ D − 1）返回 null */
export const project = (p: Vec3, c: Cam3): Proj | null => {
  const D = c.D ?? fitDist(c.fov, c.H);
  const cx = c.cx ?? c.W / 2;
  const cy = c.cy ?? c.H / 2;
  if (p[2] >= D - 1) return null;
  const k = D / (D - p[2]);
  return { x: cx + (p[0] - cx) * k, y: cy + (p[1] - cy) * k, k };
};

/** 一张 w×h 卡片（中心 center、旋转 r）四角的屏幕坐标（左上 → 右上 → 右下 → 左下）；任一角在镜头后返回 null */
export const projectQuad = (center: Vec3, w: number, h: number, r: Rot3, c: Cam3): Proj[] | null => {
  const out: Proj[] = [];
  for (const [u, v] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]] as const) {
    const q = rotate([u * w, v * h, 0], r);
    const pr = project([center[0] + q[0], center[1] + q[1], center[2] + q[2]], c);
    if (!pr) return null;
    out.push(pr);
  }
  return out;
};

/** 卡片屏幕包围盒 {x, y, w, h}（门禁同式）；镜头后返回 null */
export const projectBox = (center: Vec3, w: number, h: number, r: Rot3, c: Cam3) => {
  const q = projectQuad(center, w, h, r, c);
  if (!q) return null;
  const xs = q.map((p) => p.x);
  const ys = q.map((p) => p.y);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
};

/** 像素世界 → three.js 世界（原点移到视口中心、y 翻转为向上） */
export const toThree = (p: Vec3, W: number, H: number): Vec3 => [p[0] - W / 2, -(p[1] - H / 2), p[2]];

/** CSS 旋转（度）→ three.js Euler 'XYZ'（弧度）：y 轴翻转使 rx / rz 取反、ry 不变 */
export const cssRotToThree = (rx = 0, ry = 0, rz = 0): [number, number, number] => [-rx * RAD, ry * RAD, -rz * RAD];
