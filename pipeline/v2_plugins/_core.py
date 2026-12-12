"""P6-0 插件公共底座（Python 侧）   pipeline/v2_plugins/_core.py

与前端 studio/src/v2/plugins/_core/ 逐式镜像（node ↔ python 已对拍）：
  hash2 / hash_str / fmix / hash01 / hash_range / hash_signed   ↔ hash.ts
  fit_dist / rotate / project / project_quad / project_box       ↔ project.ts（像素世界：x 右 y 下 z 朝观众）
  drift_amp / drift_gain                                         ↔ drift.tsx
以及编译器侧插件协议：SegCtx（eligible / build 的输入）+ BasePlugin（所有方法的默认实现）。
外部插件只需在 pipeline/v2_plugins/<id>.py 里写 `class Plugin(BasePlugin)`，__init__.py 自动扫描加载，无需注册。
"""
import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

ROOT = Path(__file__).resolve().parents[2]
SPEC = json.loads((ROOT / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
FPS = int(SPEC["fps"])
M32 = 0xFFFFFFFF


# ───────────── 确定性哈希（hash.ts 同式） ─────────────
def _imul(a, b):
    return ((a & M32) * (b & M32)) & M32


def hash2(a: int, b: int) -> int:
    h = (_imul(int(a), 374761393) + _imul(int(b), 668265263)) & M32
    h = _imul(h ^ (h >> 13), 1274126177)
    return (h ^ (h >> 16)) & M32


def hash_str(s: str) -> int:
    h = 2166136261
    b = s.encode("utf-16-le")
    for i in range(0, len(b), 2):
        h ^= b[i] | (b[i + 1] << 8)
        h = _imul(h, 16777619)
    return h & M32


def fmix(x: int) -> int:
    h = x & M32
    h ^= h >> 16
    h = _imul(h, 0x85EBCA6B)
    h ^= h >> 13
    h = _imul(h, 0xC2B2AE35)
    h ^= h >> 16
    return h & M32


def _part(p):
    """与 JS String(x) 一致：整数 / 整值浮点 → "3"；只建议用 str / int 当种子片段"""
    if isinstance(p, bool):
        return "true" if p else "false"
    if isinstance(p, float) and p.is_integer():
        return str(int(p))
    return str(p)


def hash01(*parts) -> float:
    return fmix(hash_str("|".join(_part(p) for p in parts))) / 4294967296


def hash_range(lo, hi, *parts) -> float:
    return lo + (hi - lo) * hash01(*parts)


def hash_signed(*parts) -> float:
    return hash01(*parts) * 2 - 1


# ───────────── 3D 透视（project.ts 同式） ─────────────
RAD = math.pi / 180


def fit_dist(fov_deg, H):
    return H / 2 / math.tan(fov_deg * RAD / 2)


def rotate(p, rx=0.0, ry=0.0, rz=0.0):
    x, y, z = p
    a = rz * RAD
    if a:
        x, y = x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)
    b = ry * RAD
    if b:
        x, z = x * math.cos(b) + z * math.sin(b), -x * math.sin(b) + z * math.cos(b)
    c = rx * RAD
    if c:
        y, z = y * math.cos(c) - z * math.sin(c), y * math.sin(c) + z * math.cos(c)
    return (x, y, z)


def project(p, W, H, fov, D=None, cx=None, cy=None):
    """像素世界点 → (x, y, k)；在镜头平面之后返回 None"""
    D = fit_dist(fov, H) if D is None else D
    cx = W / 2 if cx is None else cx
    cy = H / 2 if cy is None else cy
    if p[2] >= D - 1:
        return None
    k = D / (D - p[2])
    return (cx + (p[0] - cx) * k, cy + (p[1] - cy) * k, k)


def project_quad(center, w, h, rot, W, H, fov, D=None, cx=None, cy=None):
    out = []
    for u, v in ((-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5)):
        q = rotate((u * w, v * h, 0.0), *rot)
        pr = project((center[0] + q[0], center[1] + q[1], center[2] + q[2]), W, H, fov, D, cx, cy)
        if pr is None:
            return None
        out.append(pr)
    return out


def project_box(center, w, h, rot, W, H, fov, D=None, cx=None, cy=None):
    """卡片屏幕包围盒 (x, y, w, h)；rot = (rx, ry, rz) 度（CSS 顺序）"""
    q = project_quad(center, w, h, rot, W, H, fov, D, cx, cy)
    if q is None:
        return None
    xs, ys = [p[0] for p in q], [p[1] for p in q]
    return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


# ───────────── 微呼吸漂移（drift.tsx 同式） ─────────────
DR = SPEC["plugins"]["drift"]


def drift_amp(R, k=1.0):
    return k * (R * R * DR["rotDeg"] * RAD / DR["persp"] + R * DR["zoom"])


def drift_gain(R, fade_in=None):
    fade_in = DR["fadeIn"] if fade_in is None else fade_in
    vmax = drift_amp(R) * (2 * math.pi / (DR["periodSec"][0] * FPS) + 1.5 / max(1, fade_in))
    return min(1.0, DR["maxPxPerFrame"] / max(1e-6, vmax))


# ───────────── 编译器侧插件协议 ─────────────
Rect = tuple  # (x, y, w, h)，站点内容坐标（原点 = 站点内容左上角）


@dataclass
class SegCtx:
    """eligible / build 的输入（只读；改它不会影响站点）"""
    seg_id: str                 # "seg_06"
    k: int                      # 站点序号（0 起）
    station_id: str             # "st_06"
    tier: str                   # 叙事稿语义级 S / A / B / C
    title: str                  # 站点标题（2~8 字视觉锚点）
    kicker: str
    sub: str
    text: str                   # 本段口播全文（已清洗）
    lines: list                 # 本段字幕 [{text, f0, f1}]（f = 合成绝对帧）
    f0: int                     # 站点起始帧（含过场）
    t1: int                     # 镜头抵达帧（插件动作从这里开始）
    f1: int                     # 站点结束帧（不含）
    prim: str                   # 当前降级原语（= 本插件 slots 之一）
    d: dict                     # 降级原语的完整数据（imgs / items / rows / marks / push / boom / gather …）
    imgs: list                  # 本站可用图 [{src, size:[w,h], dark, file?}]（d.imgs + d.img + d.exhibit 去重）
    unit: dict                  # narrative.json 里本段 unit（自定义字段可放 unit["plugin"]["<id>"]）
    aspect: str                 # "16:9" | "9:16" | "3:4"
    A: dict                     # v2_spec.aspects[aspect]
    box: Rect                   # 插件可绘制区（与前端 ctx.box 同式）
    world: str                  # 世界主题名（颜色由前端 th 决定，编译器不碰颜色）
    opts: dict = field(default_factory=dict)   # 点菜可选项（meta.opts）
    by: str = "auto"            # pin / pick / auto
    cue: Callable[[Any, Optional[int]], int] = None  # cue(口播原文片段 | [片段…], fallback帧) → 绝对帧（已减 LEAD、夹进 [t1−4, f1−12]）
    image: Callable[[str], Optional[dict]] = None  # P6-A：image("03_xx.png") → 本期 clips/ 下图片 {src, size, dark, file}（已暂存进 public/）；找不到 → None

    @property
    def dur_sec(self):
        return (self.f1 - self.f0) / FPS


class BasePlugin:
    """所有方法都有安全默认值；只覆盖你需要的。返回值必须 JSON 可序列化、无 NaN。"""
    ID = ""  # 必填，= 目录名 = meta.json.id

    def eligible(self, c: SegCtx) -> Optional[float]:
        """语义匹配分 0..1；None = 本站不适用。默认：素材数量满足 meta.assets 就给 0.5"""
        return 0.5

    def build(self, c: SegCtx) -> dict:
        """生成 stations[i].plugin.d（前端 View 的 props.d）。所有帧号用 c.cue() 对齐口播，别写死"""
        return {}

    def l1_rects(self, d: dict, c: SegCtx) -> Optional[list]:
        """L1 主体矩形 [[x, y, w, h, f_on], …]（站点内容坐标）；None = 沿用降级原语几何（G-FILL / 取景 / 交互区）"""
        return None

    def focus(self, d: dict, c: SegCtx) -> Optional[list]:
        """特写候选 [[f, x, y, w, h, anchor], …]，anchor ∈ 'c' 居中 / 'l' 左对齐 / 'n' 不许裁；
        None = 本站不做相机特写（插件内部自己演，相机只给 W / M 景别）"""
        return None

    def text_rects(self, d: dict, c: SegCtx) -> Optional[list]:
        """正文文字矩形 [[x, y, w, h, f_from, f_to, kind], …]：特写零半截字保护；None = 无额外保护"""
        return None

    def events(self, d: dict, c: SegCtx) -> Optional[list]:
        """句级音效 [{"f", "slot", "w"?, "v"?, "pr"?}]（slot 见 assets/sfx/sfx_map.json 8 槽位）；None = 沿用降级原语音效"""
        return None

    def exposure(self, d: dict, c: SegCtx) -> Optional[list]:
        """P6-A 素材有效露出 [[src, f_from, f_to], …]（G-ASSET 按它记账：插件真正清晰展示了哪张图、从哪帧到哪帧）；
        None = 沿用降级原语的记账规则（插件不画图片 / 画法与降级原语一致时）"""
        return None

    def impacts(self, d: dict, c: SegCtx) -> Optional[list]:
        """震屏 / BGM 冲击压音帧 [int]；None = 沿用降级原语"""
        return None
