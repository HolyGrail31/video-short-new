"""V2 叙事世界引擎 · 编译器 + 门禁   pipeline/v2_compile.py

输入（每期只有智能体写的 narrative.json 是"创作"，其余全是确定性计算，0 Token）：
  work/<期号>/timeline_grid.json（prepare_episode.py 产出的段落 + 字幕）
  work/<期号>/narrative.json      （V5 字段照旧；V2 可选加 prim / items / left / right / stamp / marks …，见 prompts/narrative_spec.md）
  work/<期号>/clips/ + alignment.txt
输出：
  work/<期号>/v2_plan.json   → studio V2Episode 合成的唯一 props
  work/<期号>/v2_report.md   → 门禁报告（站点表 + ERROR / WARN）
几何 / 字号 / 运镜常量全部读 studio/src/v2/v2_spec.json（与前端同源），盒子公式与 studio/src/v2/Prims.tsx 一一对应。

用法：python pipeline/v2_compile.py --episode work/1208_复盘 [--aspect 9:16] [--world sand] [--out x.json] [--strict] [--no-stage]
"""
import argparse
import difflib
import hashlib
import json
import math
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from semantic_pass import _clean, image_size  # noqa: E402  (与 V10 同一套清洗 / PIL 预读)
import v2_plugins  # noqa: E402  P6-0 插件管道：registry.json + pipeline/v2_plugins/<id>.py 自动加载 + 点菜调度
import v2_assets as VA  # noqa: E402  P6-A 素材容纳层：素材保全 / 同屏陈列 / Logo 配对 / 点名聚光 / 低清安全

SPEC = json.loads((ROOT / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
FPS = int(SPEC["fps"])
PAD = SPEC["pad"]
LEAD = 4
WORLDS = ["crimson", "midnight", "aurora", "ember", "graphite", "lime", "paper", "porcelain", "sand"]
PRIMS = ["evidence", "notes", "contrast", "bars", "verdict", "chapter", "checklist", "mood", "flow", "burst"]
EV_VARIANTS = ["oblique", "flip", "drop"]  # 证物入场轮换（与是否推镜 / 荧光笔无关，相邻证物站点不重样）
NUM = re.compile(r"\d+(?:\.\d+)?")
NUMPH = re.compile(r"([+\-−]?\d+(?:\.\d+)?\s*(?:万亿|亿元|亿|万|%|元|倍|股|点|个月|天|板|美元|公斤|kg)?)")
CONTRAST_W = re.compile(r"表面|却|但是|然而|反而|实际上|真相|背后|暗中")
CAUSE_W = re.compile(r"导致|因为|所以|于是|从而|进而|结果|叠加|传导|切向|带崩|引发|第一|第二|第三|最后|然后|再看|先看|一步|流程|路径|链条|→")
COND_W = re.compile(r"若|如果|且|就是|红灯|绿灯|不破|跌破|站上|严禁|紧盯|只盯|回避|防守|才")
VERDICT_W = re.compile(r"纯属|就是|实锤|说明|本质|核心|结论|排雷|应验|必须|记住")
GO_W = re.compile(r"(?<!红)绿灯|站上|稳住|晋级|提升|回封|修复")
STOP_W = re.compile(r"红灯|严禁|跌破|回避|防守|砸破|核按钮|接飞刀|减持")
PHOTO_W = re.compile(r"实景|实拍|人像|产品图|夜景|\.jpe?g$", re.I)
# P1：纯文字原语（可挂证物）/ mood 全屏出血白名单 + 信息图黑名单（命中黑名单一律退回"图框 = 原图比例"，守红线 4）
TEXT_PRIMS = ("chapter", "notes", "checklist", "verdict", "contrast", "bars", "flow")
BLEED_OK = re.compile(r"实景|实拍")
INFO_W = re.compile(r"卡|K线|对比|公式|榜|截图|东财|图表|表格|策略|INDEX|STOCK", re.I)
IMG_EXT = (".png", ".jpg", ".jpeg", ".webp")
# A 股高频共前缀：这些 2 字不当简称（"中科曙光 / 中科创达"、"华泰证券 / 华胜天成"…）
COMMON_PREFIX = set("""中国 中科 中信 中金 中航 中电 中船 中铁 中建 中交 中化 中钢 中天 中兴 中远 中泰 中微 中材 中核 中广
华泰 华胜 华夏 华安 华能 华电 华润 华友 华东 华西 华北 华南 华新 华工 华天 华大 华映 华鑫 华侨
东方 东华 东风 东吴 东兴 东北 东软 南方 南京 北方 北京 上海 深圳 天津 广东 广州 浙江 江苏 山东 四川 湖南 湖北 福建 安徽 河南 重庆
国泰 国投 国电 国金 国信 国联 国盛 国元 国海 国网 招商 平安 长江 长城 长安 海通 海南 海信 光大 光明 申万 兴业 民生 新华 新希 金地 金证 金科
宁波 宁德 天地 天山 天士 万科 万华 万达 通富 恒瑞 恒生 永辉 三一 三安 晶科 晶澳 宝钢 宝信 TCL""".split())


def jround(x):  # 与 JS Math.round 一致（Python round 是银行家舍入）
    return int(math.floor(x + 0.5))


# ───────────── 与 Prims.tsx 一一对应的盒子公式 ─────────────
def vlen(t):
    return sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (t or ""))


def fit_font(t, base, box_w):
    return min(base, box_w / max(1.0, vlen(t) * 1.02))


def content_box(A, reserve, ex=False):
    """站点内容盒；ex=True（挂了证物）时文字区让出横屏右侧 / 竖屏上方（与 Prims.tsx contentBox 同一公式）"""
    w = A["safe"]["w"] - 2 * PAD - (A["rightReserve"] if reserve else 0)
    h = A["safe"]["h"] - 2 * PAD
    if ex:
        X = SPEC["exhibit"]
        if A["w"] > A["h"]:
            w = w * (1 - X["land"]) - X["gap"]
        else:
            h = h * (1 - X["port"]) - X["gap"]
    return (w, h)


def head_h(A):
    return jround(A["type"]["label"] * 1.4 + A["type"]["h2"] * 1.25 + 18)


def notes_cols(n, A):
    if A["w"] > A["h"]:
        return n if n <= 3 else (2 if n == 4 else 3)
    return 1 if A["h"] / A["w"] > 1.5 else (1 if n <= 2 else 2)


def sheet_rects(n, area, A, imgs=None):
    """证物纸排布（与 Prims.tsx sheetRects 同式）：1 张整块；2~3 张横屏并列 / 竖屏纵排（P5.1：evidence 最多 3 张）"""
    x, y, w, h = area
    if n < 2:
        return [area]
    if n >= 4:  # P6-A 素材容纳层：4~6 格同屏陈列（只有素材容纳层打开时才会出现 ≥4 张）——按图片比例紧排（等高行）
        return VA.justify_rects(imgs, area, SPEC["evidence"]["sheetPad"]) if imgs else VA.grid_rects(n, area, A["w"] > A["h"])
    g = 32
    if n == 2:
        if A["w"] > A["h"]:
            return [(x, y, (w - g) / 2, h), (x + (w + g) / 2, y, (w - g) / 2, h)]
        return [(x, y, w, (h - g) / 2), (x, y + (h + g) / 2, w, (h - g) / 2)]
    if A["w"] > A["h"]:  # 3 张：主图 55% 宽 + 右侧两张叠放
        mw = (w - g) * 0.55
        sx, sw, sh = x + mw + g, (w - g) * 0.45, (h - g) / 2
        return [(x, y, mw, h), (sx, y, sw, sh), (sx, y + sh + g, sw, sh)]
    mh = (h - g) * 0.55  # 竖屏：主图在上 + 下方两张并排
    sy, sh, sw = y + mh + g, (h - g) * 0.45, (w - g) / 2
    return [(x, y, w, mh), (x, sy, sw, sh), (x + sw + g, sy, sw, sh)]


def img_hash(p):
    """P5.1：素材暂存名 = 文件内容 md5 前 8 位（旧版按绝对路径算 → 复制期号目录后 G-ASSET 0/29、暂存名全变）"""
    h = hashlib.md5()
    with open(p, "rb") as fh:
        for blk in iter(lambda: fh.read(1 << 20), b""):
            h.update(blk)
    return h.hexdigest()[:8]


def contain_in(r, size, top=False):
    x, y, w, h = r
    k = min(w / size[0], h / size[1])
    iw, ih = size[0] * k, size[1] * k
    return (x + (w - iw) / 2, y if top else y + (h - ih) / 2, iw, ih)


def contain_img(r, im, top=False):
    """contain + P6-A 低清安全（im.cap = 最大放大倍率；无 cap = 旧行为）——与 Prims.tsx capRect(containIn(...)) 同式"""
    return VA.cap_rect(contain_in(r, im["size"], top), im["size"], im.get("cap"), top)


def flow_badge(A):
    return round(A["type"]["body"] * 1.3)


def flow_geom(n, A, cw, ch):
    """flow 节点：横屏阶梯斜排，竖屏纵排；返回 (节点宽, 每步横移, 起始 y, 行高)"""
    land = A["w"] > A["h"]
    nw = cw * (0.56 if land else 1.0 if A["h"] / A["w"] > 1.5 else 0.84)
    xs = (cw - nw) / (n - 1) if n > 1 else 0
    y0 = head_h(A) + 16
    gy = 44 if land else 56
    rh = min((ch - y0 - (n - 1) * gy) / n, A["type"]["body"] * 2.6)
    return nw, xs, y0, rh


EV_SIDE = 0.25


def ev_side(A, n):
    """横屏单证物 / P6-A 横屏 4~6 格同屏陈列：标题收进左栏，证物吃满整个内容高度（横屏内容区矮，2×2 网格放在标题下面会只剩一半高）"""
    return A["w"] > A["h"] and (n == 1 or n >= 4)


def evidence_area(A, n):
    w, h = content_box(A, n >= 4)  # P6-A：4~6 格同屏陈列让出 9:16 右侧交互区（右缘 ≤ zone.x − 8），点名聚光的格子不钻到点赞按钮下面
    if ev_side(A, n):
        return (w * EV_SIDE, 0, w * (1 - EV_SIDE), h)
    y0 = head_h(A) + 10
    return (0, y0, w, h - y0)


def overlap(a, b):
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0.0


# ───────────── P1：L1 主体几何（镜头自动取景 + G-FILL 门禁共用；与 Prims.tsx 各原语排版一一对应） ─────────────
def settle_y(A, h, used):
    return max(0.0, (h - used) * (0.38 if A["h"] > A["w"] else 0.3))


def text_w(t, font):
    return font * vlen(t)


def head_w(A, title, w):
    tf = fit_font(title or "", A["type"]["h2"], w)
    return max(text_w(title or "", tf), min(w * 0.42, 360))


def exhibit_rect(A, size=None):
    """证物挂件区（站点内容坐标）；给 size 时返回实际纸张矩形（contain 后 + sheetPad）"""
    W, H = content_box(A, True)
    X = SPEC["exhibit"]
    r = (W * (1 - X["land"]), 0.0, W * X["land"], H) if A["w"] > A["h"] else (0.0, 0.0, W, H * X["port"])
    if not size:
        return r
    sp = SPEC["evidence"]["sheetPad"]
    x, y, w, h = contain_in((r[0] + sp, r[1] + sp, r[2] - 2 * sp, r[3] - 2 * sp), size)
    return (x - sp, y - sp, w + 2 * sp, h + 2 * sp)


def exhibit_dy(A):
    """竖屏挂件时文字区整体下移量"""
    if A["w"] > A["h"]:
        return 0.0
    return content_box(A, True)[1] * SPEC["exhibit"]["port"] + SPEC["exhibit"]["gap"]


def union(a, b):
    x0, y0 = min(a[0], b[0]), min(a[1], b[1])
    x1, y1 = max(a[0] + a[2], b[0] + b[2]), max(a[1] + a[3], b[1] + b[3])
    return (x0, y0, x1 - x0, y1 - y0)


PROP_PRIMS = ("notes", "checklist", "chapter", "verdict")
PROP_PRIMS_V3 = ("flow", "contrast", "bars")  # P3 实物镜头：因果导管 / 拖线揭晓 / 量能管  # P2 实物镜头：数字碑 / 信号闸 / 档案封面 / 涂黑卷宗
CHECK_STAMP = {"go": "通过", "stop": "红灯", "warn": "警惕", "info": "复核"}


def notes_geom(n, A, w, h):
    """P2 数字碑：卡片吃满标题下方全部高度（与 Prims.tsx notesGeom 同一公式）"""
    if A["w"] > A["h"]:
        cols = min(n, max(1, int(w // 320)))
    else:
        cols = 1 if A["h"] / A["w"] > 1.5 else (1 if n <= 2 else 2)
    rows = math.ceil(n / cols)
    g, y0 = 24, head_h(A) + 14
    cw = (w - (cols - 1) * g) / cols
    ch = (h - y0 - (rows - 1) * g) / rows
    return cols, rows, g, y0, cw, ch


def check_geom(n, A, w, h):
    """P2 信号闸：每条 = 一张票据（左红黄绿灯箱 + 文字 + 右侧状态章）；整块垂直居中（与 Prims.tsx checkGeom 同一公式）"""
    y0, g = head_h(A) + 14, 18
    rh = min((h - y0 - (n - 1) * g) / n, 300 if A["h"] > A["w"] else 250)
    used = y0 + n * rh + (n - 1) * g
    oy = max(0.0, (h - used) * 0.5)
    hw = jround(rh * 0.42)
    sw = jround(min(rh * 0.95, 200))
    tx = 28 + hw + 32
    return y0, g, rh, used, oy, hw, sw, tx, w - tx - sw - 28


def flow_geom3(n, A, w, h):
    """P3 因果导管：之字节点卡 + 端口（与 Prims.tsx flowGeom 同式）"""
    land = A["w"] > A["h"]
    nw = w * ((0.58 if w > 1200 else 0.74) if land else 0.8)
    indent = w - nw
    y0 = head_h(A) + 18
    avail = h - y0
    rh = min(230 if land else 260, avail / (n + 0.42 * max(0, n - 1)))
    g = min(rh * 0.6, (avail - n * rh) / (n - 1)) if n > 1 else 0
    oy = max(0.0, (avail - (n * rh + (n - 1) * g)) * 0.5)
    port = 56
    bd = min(84, rh * 0.5)
    nodes = [((i % 2) * indent + port, y0 + oy + i * (rh + g), nw - port, rh) for i in range(n)]
    return {"y0": y0, "rh": rh, "g": g, "nw": nw, "bd": bd, "tw": nw - port - 22 - bd - 22 - 28, "nodes": nodes}


def contrast_geom(A, w, h):
    """P3 拖线揭晓：左右（横屏）/ 上下（竖屏）两张大卡（与 Prims.tsx contrastGeom 同式）"""
    side = A["w"] > A["h"]
    y0 = head_h(A) + 10
    g = 56 if side else 72
    pw = (w - g) / 2 if side else w
    ph = (h - y0) * 0.86 if side else ((h - y0 - g) / 2) * 0.92
    oy = (h - y0 - ph) * 0.5 if side else max(0.0, (h - y0 - (2 * ph + g)) * 0.5)
    L = (0.0, y0 + oy, pw, ph)
    R = (pw + g, y0 + oy, pw, ph) if side else (0.0, y0 + oy + ph + g, pw, ph)
    vcap = (ph - 64 - A["type"]["body"] * 1.15 * 1.25) / 1.15  # 数值行不压标签行（与 Prims.tsx 同式）
    return {"side": side, "y0": y0, "g": g, "pw": pw, "ph": ph, "L": L, "R": R, "vcap": vcap, "row": (not side) and ph < 230}


def counter_units(t):
    return sum(0.76 if "0" <= ch <= "9" else 0.36 if ch == "." else 0.6 if ord(ch) < 0x2E80 else 1.02 for ch in (t or ""))


def bars_geom(n, A, w, h, vals, labels):
    """P3 量能管：仪表底板 + 立体量管 + 机械计数器（与 Prims.tsx barsGeom 同式）"""
    land = A["w"] > A["h"]
    T = A["type"]
    y0 = head_h(A) + 20
    slot = w / max(1, n)
    tw = min(slot * 0.5, 300 if land else 260, (h - y0) * 0.36)
    cf = min([T["num"] * 0.95, (h - y0) * 0.15] + [(slot - 48) / (counter_units(v) + 0.6) for v in vals])
    ch = cf * 1.3 + 20
    lf = min([T["body"] * 1.1] + [fit_font(l, T["body"] * 1.1, slot - 24) for l in labels])
    lh = lf * 1.3 + 10
    e = tw * 0.26
    top = y0 + ch + 22 + e / 2
    bottom = h - lh - 28 - e / 2
    return {"y0": y0, "slot": slot, "tw": tw, "cf": cf, "lf": lf, "top": top, "bottom": bottom, "tubeH": bottom - top}


def verdict_floor(A):
    """P5.1：结案单最小行距（条目行高 70 + 间隙；旧版 h2 × 1.9 让 16:9 只放得下 2 条）——与 Prims.tsx verdictFloor 同式"""
    return max(84.0, A["type"]["h2"] * 1.45)


def verdict_geom(n, A, w, h, stamp=None, v=4):
    """P2.1 结案卷宗：行距随条目数自适应、印章紧跟末条、竖屏内容块垂直居中（与 Prims.tsx verdictGeom 同式）。
    P4（v≥4）：纸面高度 = 内容底 + 50（按条目数自适应，不再吃满整格），横竖屏都在格内居中 —— 打破 4 站同轮廓。返回 (top, ih, ss, sy, oy, ph)"""
    T = A["type"]
    top = 60 + T["label"] * 1.5 + T["h2"] * 1.4
    ih = min(T["h2"] * 3, max(verdict_floor(A), (h * 0.68 - top - 70) / max(1, n)))
    last = top + (max(1, n) - 1) * ih + 70
    ss = fit_font(stamp, T["h1"] * 0.85, w * 0.72) if stamp else 0
    sy = min(h * 0.8, last + 40 + ss * 0.7) if stamp else last
    bottom = sy + ss * 0.7 if stamp else last
    if v < 4:
        oy = max(0.0, (h - bottom - 40) * 0.42) if A["h"] > A["w"] else 0.0
        return top, ih, ss, sy, oy, h
    ph = min(h, bottom + 50)
    oy = max(0.0, (h - ph) * (0.42 if A["h"] > A["w"] else 0.5))
    return top, ih, ss, sy, oy, ph


def chapter_geom(A, title, w, h):
    """P2 档案封面：标题逐字落下，标题框左缘 56px，垂直 38% 处"""
    tf = fit_font(title or "", A["type"]["hero"] * 1.1, w - 112)
    return tf, h * 0.38 - tf / 2


SOLO_FLEX = ("notes", "checklist", "verdict", "contrast")


def exh_active(st):
    """挂件版式是否生效（文字区让出半屏）：P5 起带挂件的站也能进 solo，此时挂件图改作 solo 的一个独立满屏子画面，文字区不再让位"""
    d = st.get("d") or {}
    return bool(d.get("exhibit")) and st["prim"] in TEXT_PRIMS and not (st.get("rhythm") == "solo" and d.get("solo"))


def solo_img_rect(A, G4, w, size):
    """solo 图片子画面（与 Prims.tsx soloImgRect 同式；站点内容坐标）：面板内 contain，零裁切"""
    x, y, ww, hh = contain_in((w * 0.06, 64.0, w * 0.88, G4["ph"] - 120.0), size)
    return (x, G4["y0"] + y, ww, hh)


def plugin_els(st, A):
    """P6-A 插件站 L1 几何（站点内容坐标）：插件矩形是插件宿主（= 文字区包裹层）坐标 → 竖屏挂件时整体下移 exhibit_dy，并补上挂件图本身"""
    pl = st.get("plugin") or {}
    exh = (st.get("d") or {}).get("exhibit") if exh_active(st) else None
    dy = exhibit_dy(A) if exh else 0.0
    els = [((float(r[0]), float(r[1]) + dy, float(r[2]), float(r[3])), int(r[4])) for r in pl.get("l1") or []]
    foci = [(int(q[0]), float(q[1]) + float(q[3]) / 2, float(q[2]) + dy + float(q[4]) / 2) for q in pl.get("focus") or []]
    if exh:
        els.append((exhibit_rect(A, exh["size"]), exh["f"]))
    return els, foci


def l1_geom(st, A, v=4):
    """返回 (bbox, foci, els)：
    els  = [(rect, f_on)] L1 实际元素矩形（站点内容坐标，原点 = rect + PAD；f_on 起才算上屏）—— G-FILL 按其并集面积计，L0 墙 / 网格 / 暗角不算；
    bbox = els 外接框（镜头自动取景）；foci = [(帧, x, y)] 条目中心（句级重瞄）。
    v=1 按 P2 之前的旧排版复算（评旧 plan / 旧成片）；旧版 mood（无 bleed 字段）的同图虚化铺底不算主体。"""
    pl = st.get("plugin")
    if pl and pl.get("l1"):  # P6-0：插件声明了自己的 L1 几何（v2_plugins Plugin.l1_rects），否则沿用降级原语几何
        els, foci = plugin_els(st, A)
        box = els[0][0]
        for r, _ in els[1:]:
            box = union(box, r)
        return box, foci, els
    T = A["type"]
    d = st.get("d") or {}
    prim = st["prim"]
    land = A["w"] > A["h"]
    exh = d.get("exhibit") if exh_active(st) else None
    w, h = content_box(A, True, bool(exh))
    title = st.get("title") or ""
    t1 = st["t1"] if st["f0"] else 0
    foci, els = [], []

    def head(y=0.0, f_on=t1):
        if title:
            els.append(((0.0, y + T["label"] * 1.4, head_w(A, title, w), T["h2"] * 1.25), f_on))

    if v >= 4 and st.get("rhythm") == "solo" and d.get("solo"):  # P4 solo：标题 + 整块面板，一次只有 1 个巨型主体
        G4 = solo_geom(A, w, h)
        head()
        els.append(((0.0, G4["y0"], w, G4["ph"]), t1))
        foci = [(sh["f"], w / 2, G4["y0"] + G4["ph"] * 0.46) for sh in d["solo"]]
    elif prim == "chapter" and v >= 2:
        els.append(((0.0, 0.0, w, h), t1))
        tf, ty = chapter_geom(A, title, w, h)
        foci.append((t1 + 6, 56 + text_w(title, tf) / 2, ty + tf / 2))
        if d.get("stamp"):
            foci.append((d["stamp"]["f"], w * 0.76, h * 0.2))
    elif prim == "chapter":
        tf = fit_font(title, T["hero"], w)
        ty = h * 0.34
        els.append(((0.0, ty, text_w(title, tf), tf * 1.22), t1))
        if st.get("sub"):
            sf = fit_font(st["sub"], T["body"] * 1.15, w)
            els.append(((0.0, ty + tf * 1.22 + 40, text_w(st["sub"], sf), sf * 1.12), t1))
        if d.get("stamp"):
            ss = T["h2"]
            sw = text_w(d["stamp"]["text"], ss) + ss * 0.8 + 14
            sx, sy = w * 0.72, ty - T["label"] * 3
            els.append(((sx - sw / 2, sy - ss * 0.9, sw, ss * 1.8), d["stamp"]["f"]))
            foci.append((d["stamp"]["f"], sx, sy))
    elif prim == "notes":
        items = d.get("items") or []
        n = max(1, len(items))
        if v >= 2:
            head()
            cols, rows, g, y0, cw, ch = notes_geom(n, A, w, h)
            for i, it in enumerate(items):
                r = ((i % cols) * (cw + g), y0 + (i // cols) * (ch + g), cw, ch)
                els.append((r, t1))
                foci.append((it["f"], r[0] + cw / 2, r[1] + ch / 2))
        else:
            cols = notes_cols(n, A)
            rows = math.ceil(n / cols)
            g, y0 = 28, head_h(A) + 10
            cw = (w - (cols - 1) * g) / cols
            ch = min((h - y0 - (rows - 1) * g) / rows, T["num"] * 1.15 + T["body"] * 1.4 + 56)
            oy = settle_y(A, h, y0 + rows * ch + (rows - 1) * g)
            head(oy)
            for i, it in enumerate(items):
                r = ((i % cols) * (cw + g), oy + y0 + (i // cols) * (ch + g), cw, ch)
                els.append((r, it["f"]))
                foci.append((it["f"], r[0] + cw / 2, r[1] + ch / 2))
    elif prim == "checklist":
        items = d.get("items") or []
        n = max(1, len(items))
        if v >= 2:
            y0, g, rh, used, oy, hw, sw, tx, tw = check_geom(n, A, w, h)
            head(oy)
            for i, it in enumerate(items):
                r = (0.0, oy + y0 + i * (rh + g), w, rh)
                els.append((r, t1))
                foci.append((it["f"], w / 2, r[1] + rh / 2))
        else:
            y0 = head_h(A) + 16
            rh = min((h - y0 - (n - 1) * 18) / n, T["body"] * 2.4)
            lamp = min(rh * 0.7, 72)
            oy = settle_y(A, h, y0 + n * (rh + 18) - 18)
            head(oy)
            for i, it in enumerate(items):
                tf = fit_font(it["text"], T["body"] * 1.1, w - lamp - 28)
                tw_ = lamp + 28 + text_w(it["text"], tf)
                r = (0.0, oy + y0 + i * (rh + 18), tw_, rh)
                els.append((r, it["f"]))  # 旧版未说到的行只有 0.32 透明度，不算上屏
                foci.append((it["f"], tw_ / 2, r[1] + rh / 2))
    elif prim == "flow" and v >= 3:
        items = d.get("items") or []
        G3 = flow_geom3(max(1, len(items)), A, w, h)
        els.append(((0.0, G3["y0"] - 10, w, h - G3["y0"] + 10), t1))  # 示意底板
        head()
        for i, it in enumerate(items):
            r = G3["nodes"][i]
            els.append((r, t1))
            foci.append((it["f"], r[0] + r[2] / 2, r[1] + r[3] / 2))
    elif prim == "flow":
        items = d.get("items") or []
        n = max(1, len(items))
        nw, xs, y0, rh = flow_geom(n, A, w, h)
        gy = 44 if land else 56
        oy = settle_y(A, h, y0 + n * rh + (n - 1) * gy)
        head()
        for i, it in enumerate(items):
            r = (i * xs, oy + y0 + i * (rh + gy), nw, rh)
            els.append((r, it["f"]))
            foci.append((it["f"], r[0] + nw / 2, r[1] + rh / 2))
    elif prim == "contrast" and v >= 3:
        G3 = contrast_geom(A, w, h)
        head()
        for key, r in (("left", G3["L"]), ("right", G3["R"])):
            if d.get(key):
                els.append((r, t1))
                foci.append((d[key]["f"], r[0] + r[2] / 2, r[1] + r[3] / 2))
    elif prim == "contrast":
        y0, g = head_h(A) + 10, 48
        pw = (w - g) / 2 if land else w
        cap = T["num"] * 1.15 + T["body"] * 1.1 * 1.6 + 120
        ph = min(cap, (h - y0) if land else (h - y0 - g) / 2)
        oy = max(0.0, (h - y0 - ph) * 0.35) if land else settle_y(A, h, y0 + 2 * ph + g)
        head()
        if d.get("left"):
            els.append(((0.0, oy + y0, pw, ph), t1 if v >= 2 else d["left"]["f"]))
            foci.append((d["left"]["f"], pw / 2, oy + y0 + ph / 2))
        if d.get("right"):
            r = ((pw + g) if land else 0.0, oy + y0 + (0 if land else ph + g), pw, ph)
            els.append((r, t1 if v >= 2 else d["right"]["f"]))
            foci.append((d["right"]["f"], r[0] + pw / 2, r[1] + ph / 2))
    elif prim == "bars" and v >= 3:
        rows = d.get("rows") or []
        G3 = bars_geom(len(rows), A, w, h, [r["value"] for r in rows], [r.get("label") or "" for r in rows])
        els.append(((0.0, G3["y0"] - 10, w, h - G3["y0"] + 10), t1))  # 仪表底板（量管 / 计数器 / 标签都在板内）
        head()
        for i, r in enumerate(rows):
            foci.append((r["f"], G3["slot"] * (i + 0.5), G3["top"] + G3["tubeH"] / 2))
    elif prim == "bars":
        rows = d.get("rows") or []
        y0 = head_h(A) + 26
        rh = T["body"] * 1.3 + 14 + T["body"] * 0.8 + 36
        oy = settle_y(A, h, y0 + len(rows) * rh + (T["body"] * 2 if d.get("diff") else 0))
        head(oy)
        mx = max([abs(r.get("num") or 0) for r in rows] + [1e-9])
        for i, r in enumerate(rows):
            y = oy + y0 + i * rh
            els.append(((0.0, y, w, T["body"] * 1.3), t1 if v >= 2 else r["f"]))
            if v >= 2:  # 空槽轨道一到站即在场
                els.append(((0.0, y + T["body"] * 1.3 + 14, w, T["body"] * 0.8), t1))
            els.append(((0.0, y + T["body"] * 1.3 + 14, w * abs(r.get("num") or 0) / mx, T["body"] * 0.8), r["f"]))
            foci.append((r["f"], w / 2, y + rh / 2))
    elif prim == "verdict":
        items = d.get("items") or []
        if v >= 2:
            vt, vih, _ss, vsy, voy, vph = verdict_geom(len(items), A, w, h, (d.get("stamp") or {}).get("text"), v)
            els.append(((0.0, voy, w, vph) if v >= 4 else (0.0, 0.0, w, h), t1))
            foci = [(it["f"], w / 2, voy + vt + i * vih + 35) for i, it in enumerate(items)]
            if d.get("stamp"):
                foci.append((d["stamp"]["f"], w * (0.66 if d.get("alt") else 0.55), voy + vsy))
        else:
            els.append(((0.0, 0.0, w, h), t1))
            foci = [(it["f"], w / 2, 60 + T["label"] * 1.5 + T["h2"] * 1.4 + i * T["h2"] * 1.9 + 35) for i, it in enumerate(items)]
            if d.get("stamp"):
                foci.append((d["stamp"]["f"], w * 0.55, h * 0.8))
    elif prim == "mood":
        wf, hf = content_box(A, False)
        img = d.get("img") or {}
        if img.get("bleed"):
            els.append(((-(A["safe"]["x"] + PAD), -(A["safe"]["y"] + PAD), A["w"], A["h"]), t1))
        elif "bleed" in img:
            els.append((contain_in((0, 0, wf, hf), img["size"]), t1))
        else:
            cap = T["h2"] * 1.3 + T["body"] * 1.5 + 16
            ih = hf - cap - 16
            els.append((contain_in((0, 0, wf, ih), img.get("size") or [16, 9]), t1))
            els.append(((0.0, ih + 24, text_w(title, fit_font(title, T["h2"], wf)), T["h2"] * 1.2), t1))
    elif prim == "evidence":
        imgs = d.get("imgs") or []
        head()
        sp = SPEC["evidence"]["sheetPad"]
        for i, im in enumerate(imgs):
            r = sheet_rects(len(imgs), evidence_area(A, len(imgs)), A, imgs)[i]
            ix, iy, iw, ih = contain_img((r[0] + sp, r[1] + sp, r[2] - 2 * sp, r[3] - 2 * sp), im, A["h"] > A["w"])
            els.append(((ix - sp, iy - sp, iw + 2 * sp, ih + 2 * sp), t1))
    else:  # burst：多图飞散吃满内容盒
        wf, hf = content_box(A, False)
        els.append(((0.0, 0.0, wf, hf), t1))
    if exh:
        dy = exhibit_dy(A)
        els = [((r[0], r[1] + dy, r[2], r[3]), fo) for r, fo in els]
        foci = [(f, x, y + dy) for f, x, y in foci]
        els.append((exhibit_rect(A, exh["size"]), exh["f"]))
    box = els[0][0] if els else (0.0, 0.0, w, h)
    for r, _ in els[1:]:
        box = union(box, r)
    return box, foci, els


def hold_at(s, f, i):
    """站点停留期摄影机（与 Episode.tsx holdAt 同一公式；travel 由 cam_at 处理）"""
    C, F = SPEC["camera"], SPEC["frame"]
    keys = (s.get("cam") or {}).get("keys")
    if not keys:
        keys = [{"f": s["t1"], "cx": s["rect"]["x"] + s["rect"]["w"] / 2, "cy": s["rect"]["y"] + s["rect"]["h"] / 2, "z": 1.0}]
        legacy = True
    else:
        legacy = False
    cx, cy, z = keys[0]["cx"], keys[0]["cy"], keys[0]["z"]
    for j in range(1, len(keys)):
        dur = keys[j].get("cut", F["beatDur"])  # P4：cut=0 该帧硬切；cut=n 提前 beatIn 帧起 n 帧缓入（缺省 beatDur）
        if dur <= 0:
            if f < keys[j]["f"]:
                break
            q = 1.0
        else:
            q = (f - (keys[j]["f"] - F["beatIn"])) / dur
            if q <= 0:
                break
            q = min(1.0, q)
            q = q * q * (3 - 2 * q)
        cx += (keys[j]["cx"] - keys[j - 1]["cx"]) * q
        cy += (keys[j]["cy"] - keys[j - 1]["cy"]) * q
        z += (keys[j]["z"] - keys[j - 1]["z"]) * q
    h0 = s["t1"] if i > 0 else 0
    q = min(1.0, max(0.0, (f - h0) / max(1, s["f1"] - h0)))
    drift = C["driftPx"] * q * (-1 if i % 2 else 1) if (legacy or s["prim"] in ("evidence", "burst")) else 0.0
    return cx + drift, cy, z * (1 + C["driftZoom"] * q)


def cam_at(f, st):
    """返回 (cx, cy, z, i, prev_i)：prev_i 为过场中上一站（否则 None）"""
    C = SPEC["camera"]
    i = 0
    for k, s in enumerate(st):
        if f >= s["t0"]:
            i = k
    s = st[i]
    if i > 0 and f < s["t1"]:
        a = hold_at(st[i - 1], s["t0"], i - 1)
        b = hold_at(s, s["t1"], i)
        u = min(1.0, max(0.0, (f - s["t0"]) / max(1, s["t1"] - s["t0"])))
        cx, cy, z = trans_cam(trans_of(s), a, b, u, s)
        return zone_clamp(s, cx, z), cy, z, i, i - 1
    cx, cy, z = hold_at(s, f, i)
    return cx, cy, z, i, None


def trans_of(s):
    return s.get("trans") or ("page" if s.get("pageTurn") else "whip")


def trans_cam(tr, a, b, u, s):
    """P4 过场池（与 Episode.tsx transCam 同式）：whip / page 甩镜 · zoom 穿越推进 · flash 硬切闪色 · vwhip 纵向快滑"""
    C, TR = SPEC["camera"], SPEC["trans"]
    if tr == "zoom":
        k = TR["zoomDrift"]
        if u < 0.5:
            e = (u / 0.5) ** 2
            zp = max(a[2] * TR["zoomRel"], TR["zoomPeak"])
            return a[0] + (b[0] - a[0]) * k * e, a[1] + (b[1] - a[1]) * k * e, a[2] + (zp - a[2]) * e
        e = 1 - (1 - (u - 0.5) / 0.5) ** 2
        return b[0] - (b[0] - a[0]) * k * (1 - e), b[1] - (b[1] - a[1]) * k * (1 - e), b[2] * (TR["zoomLand"] + (1 - TR["zoomLand"]) * e)
    if tr == "flash":
        if u < 0.5:
            return a[0], a[1], a[2] * (1 + TR["flashPush"] * u * 2)
        return b[0], b[1], b[2] * (1 + TR["flashPush"] * (1 - u) * 2)
    t = u * u * (3 - 2 * u)
    dip = C["pageDip"] if tr == "page" else C["dip"]
    cy = a[1] + (b[1] - a[1]) * t
    if tr == "vwhip":
        cy += TR["vAmp"] * s["rect"]["h"] * math.sin(math.pi * u) * (1 if b[1] >= a[1] else -1)
    return a[0] + (b[0] - a[0]) * t, cy, (a[2] + (b[2] - a[2]) * t) * (1 - dip * math.sin(math.pi * u))


def inner_at(s, f):
    """9:16 内容盒内特写（与 Prims.tsx innerAt 同式）：按 keys 的 iz / ix / iy 与 cut 规则插值；无 iz 字段返回 None"""
    F = SPEC["frame"]
    keys = (s.get("cam") or {}).get("keys") or []
    if not keys or "iz" not in keys[0]:
        return None
    v = [keys[0]["iz"], keys[0]["ix"], keys[0]["iy"]]
    for j in range(1, len(keys)):
        dur = keys[j].get("cut", F["beatDur"])
        if dur <= 0:
            if f < keys[j]["f"]:
                break
            q = 1.0
        else:
            q = (f - (keys[j]["f"] - F["beatIn"])) / dur
            if q <= 0:
                break
            q = min(1.0, q)
            q = q * q * (3 - 2 * q)
        for n, key in enumerate(("iz", "ix", "iy")):
            v[n] += (keys[j][key] - keys[j - 1][key]) * q
    return v


def zone_clamp(s, cx, z):
    """9:16 交互区：过场放大时把机位右移，保证文字区右缘投影 ≤ 交互区左缘 - zoneMargin（s.zl = [文字区右缘世界 x, 允许的屏幕半宽]）"""
    zl = s.get("zl")
    return max(cx, zl[0] - zl[1] / max(z, 1e-6)) if zl else cx


def cover_at(els_w, cx, cy, z, f, A):
    """与 v2_frame_gate G-FILL 同一栅格口径：L1 元素（世界坐标，f_on 起上屏）在镜头 (cx, cy, z) 下占安全区面积"""
    G = SPEC["frameGate"]
    sw, sh = A["safe"]["w"], A["safe"]["h"]
    gx = int(G.get("coverGrid", 80))
    gy = max(1, round(gx * sh / sw))
    cw_, ch_ = sw / gx, sh / gy
    grid = bytearray(gx * gy)
    for r, fo in els_w:
        if f < fo:
            continue
        x0, y0 = (r[0] - cx) * z + sw / 2, (r[1] - cy) * z + sh / 2
        x1, y1 = x0 + r[2] * z, y0 + r[3] * z
        c0, c1 = max(0, int(x0 / cw_ + 0.5)), min(gx, int(x1 / cw_ + 0.5))
        r0, r1 = max(0, int(y0 / ch_ + 0.5)), min(gy, int(y1 / ch_ + 0.5))
        for yy in range(r0, r1):
            grid[yy * gx + c0: yy * gx + c1] = b"\x01" * max(0, c1 - c0)
    return sum(grid) / (gx * gy)


def solo_geom(A, w, h):
    """P4 solo 单点满屏（与 Prims.tsx soloGeom 同式）：标题下整块面板，主体字号 ≤ hero × soloFont、≤ 面板高 42%"""
    y0 = head_h(A) + 10
    ph = h - y0
    # P5.1：主体宽 ≤ soloBw（旧 0.86）——中景里面板满屏、主体留出特写余量，特写（≥1.6×）能把整句完整推满，不再靠大景缩卡制造景别跃迁
    return {"y0": y0, "ph": ph, "big": min(A["type"]["hero"] * SPEC["rhythm"]["soloFont"], ph * 0.42), "small": A["type"]["body"] * 1.25, "bw": w * SPEC["rhythm"]["soloBw"]}


def focus_rects(st, A, els):
    """P4 特写候选 [(cue 帧, rect(站点内容坐标), anchor)]；anchor 'l' = 行式条目左对齐裁切，'c' = 居中裁切"""
    pl = st.get("plugin")
    if pl:  # P6-0：插件站特写只认插件声明（Plugin.focus），默认空 = 相机只给 W / M 景别，插件自己在画内演
        return [(int(q[0]), (float(q[1]), float(q[2]), float(q[3]), float(q[4])), q[5] if len(q) > 5 else "n") for q in pl.get("focus") or []]
    d, prim = st.get("d") or {}, st["prim"]
    exh = d.get("exhibit") if exh_active(st) else None
    body = els[: len(els) - (1 if exh else 0)]
    w, h = content_box(A, True, bool(exh))
    dy = exhibit_dy(A) if exh else 0.0
    t1 = st["t1"] if st["f0"] else 0
    tail = lambda n: [r for r, _ in body[len(body) - n:]] if n and len(body) >= n else []  # noqa: E731
    out = []
    if st.get("rhythm") == "solo" and d.get("solo"):  # P4 solo：特写对准当前子画面的巨型主体
        G4 = solo_geom(A, w, h)
        for sh in [{"f": t1, "big": st.get("title") or ""}] + d["solo"]:
            if sh.get("img"):  # 图片子画面：整图必须完整入画（n = 不许裁）
                out.append((sh["f"], solo_img_rect(A, G4, w, solo_pic(sh, d)["size"]), "n"))
                continue
            bf = fit_font(sh["big"], G4["big"], G4["bw"])
            tw_ = text_w(sh["big"], bf)
            hh_ = bf * 1.3
            if sh.get("small"):  # P5.1：小字（标签 / 状态）与巨型主体一起入画，特写不把它截成半截
                sf_ = fit_font(sh["small"], G4["small"], G4["bw"])
                tw_ = max(tw_, text_w(sh["small"], sf_))
                hh_ = bf * 0.62 + bf * 0.66 + 34 + sf_ * 1.2
            out.append((sh["f"], ((w - tw_) / 2, G4["y0"] + G4["ph"] * 0.46 - bf * 0.62, tw_, hh_), "n"))  # n = 不许裁切（长句放不下就不推）
        return out
    if prim == "notes":  # 数字碑：居中裁切（数字在卡片正中，只裁到相邻卡片边缘）
        items = d.get("items") or []
        for it, r in zip(items, tail(len(items))):
            out.append((it["f"], r, "c"))
    elif prim in ("flow", "checklist"):  # 行式条目左对齐：只许裁掉文字右侧留白（need = 徽章 / 灯箱 + 文字的实际宽度）
        items = d.get("items") or []
        n_ = max(1, len(items))
        if prim == "flow":
            G3 = flow_geom3(n_, A, w, h)
            bd = flow_badge(A)
            need = [22 + bd + 22 + text_w(it["text"], fit_font(it["text"], min(A["type"]["body"] * 1.25, G3["rh"] * 0.36), G3["tw"])) + 24 for it in items]
        else:
            _y0, _g, rh_, _u, _oy, _hw, _sw, tx_, tw_ = check_geom(n_, A, w, h)
            tb = min(A["type"]["body"] * 1.5, rh_ * 0.34)
            need = [tx_ + text_w(it["text"], fit_font(it["text"], tb, tw_)) + 24 for it in items]
        for it, r, nd in zip(items, tail(len(items)), need):
            out.append((it["f"], r, "l", nd))
    elif prim == "contrast":
        ks = [k for k in ("left", "right") if d.get(k)]
        for k, r in zip(ks, tail(len(ks))):
            out.append((d[k]["f"], r, "n"))
    elif prim == "bars":
        rows = d.get("rows") or []
        if rows:
            G3 = bars_geom(len(rows), A, w, h, [r["value"] for r in rows], [r.get("label") or "" for r in rows])
            for i, r in enumerate(rows):
                out.append((r["f"], (G3["slot"] * i, G3["top"] + dy, G3["slot"], G3["tubeH"]), "n"))
    elif prim == "verdict":
        items = d.get("items") or []
        vt, vih, _ss, _sy, voy, _ph = verdict_geom(len(items), A, w, h, (d.get("stamp") or {}).get("text"))
        ttl = st.get("title") or ""
        if ttl:  # 卷宗标题行（到站即在场）
            tf0 = fit_font(ttl, A["type"]["h2"], w - 80)
            out.append((t1, (40.0, dy + voy + 34 + A["type"]["label"] * 1.5, w - 80, tf0 * 1.2), "l", 40 + text_w(ttl, tf0) + 24))
        for i, it in enumerate(items):
            tf = fit_font(it["text"], A["type"]["h2"], w - 174)
            out.append((it["f"], (40.0, dy + voy + vt + i * vih, w - 80, 70.0), "l", 94 + text_w(it["text"], tf) + 24))
    elif prim == "chapter":
        tf, ty = chapter_geom(A, st.get("title") or "", w, h)
        out.append((t1 + 6, (56.0, ty + dy, text_w(st.get("title") or "", tf), tf * 1.22), "n"))
    elif prim == "mood" and not (d.get("img") or {}).get("bleed") and body:
        out.append((t1, body[0][0], "c"))
    elif prim == "evidence":
        n = len(d.get("imgs") or [])
        shs = tail(n)
        if d.get("spot") and shs:
            for sp_ in d["spot"]:
                rs = [shs[i] for i in sp_["i"] if i < len(shs)]
                if not rs:
                    continue
                u = rs[0]
                for r_ in rs[1:]:
                    u = union(u, r_)
                others = [shs[j] for j in range(len(shs)) if j not in sp_["i"]]
                if any(overlap(u, o) > 1.0 for o in others):
                    u = max(rs, key=lambda r_: r_[2] * r_[3])
                out.append((sp_["f"], u, "c"))
        else:
            for r in shs[:1]:
                out.append((t1, r, "c"))
    return out


def close_shot(rect, anchor, A, z_lo=0.0, dims=None, need=None):
    """P4 特写：焦点占安全区宽或高 ≥ closeFill；放不下就按 anchor 裁切到 closeFit。返回 (cx, cy, z, 占比) 或 None"""
    S = SPEC["shot"]
    sw, sh = dims or (A["safe"]["w"], A["safe"]["h"])  # 9:16 内容盒内特写按裁切盒（内容盒）尺寸算
    x, y, w, h = rect
    frac = max(w / sw, h / sh, 1e-6)
    zmin = max(S["close"][0], S["closeFill"] / frac, z_lo)
    if zmin > S["close"][1] + 1e-6:
        return None
    zfit = S["closeFit"] * min(sw / max(w, 1), sh / max(h, 1))
    if anchor == "n" and zfit < zmin:  # solo 巨型主体：整句必须完整入画
        return None
    if zfit < zmin and anchor != "l":  # 焦点本身就比画面大（整张证物图）：裁切推到 closeCrop
        z = max(zmin, S["closeCrop"])
    elif anchor == "l":  # 行式条目（徽章 + 文字在左）：允许裁掉右侧留白，直接推到 closePref，但文字（need）必须完整
        z = max(zmin, S["closePref"])
        if need:
            z = min(z, S["closeFit"] * sw / need)
            if z < zmin - 1e-6:
                return None
    else:
        z = max(zmin, min(S["closePref"], zfit))
    z = min(z, S["close"][1])
    w2, h2 = min(w, S["closeFit"] * sw / z), min(h, S["closeFit"] * sh / z)
    x2 = x if anchor == "l" else x + (w - w2) / 2
    y2 = y + (h - h2) / 2
    return x2 + w2 / 2, y2 + h2 / 2, round(z, 3), max(w2 * z / sw, h2 * z / sh)


def rh_class(prim, rhythm):
    """P5.1 节奏连跑口径：mood 实景（整屏照片）自成一类，不与 solo 文字面板算同一种节奏"""
    return "photo" if prim == "mood" else rhythm


def solo_pic(sh, d):
    """solo 图片子画面的图（P5.1：img 可以是挂件 True 或本段未上屏图 {src,size,file}）"""
    return sh["img"] if isinstance(sh.get("img"), dict) else d["exhibit"]


def text_rects(st, A):
    """P5.1 特写裁切保护：站内会上屏的正文文字矩形 [(rect_local, f_from, f_to, kind)]（站点标题 / kicker 特写期淡出，不在此列）"""
    pl = st.get("plugin")
    if pl:  # P6-0：插件站的正文保护只认插件声明（Plugin.text_rects）+ 特写候选；P6-A：未声明时整块 L1 当正文保护（出镜胶囊闪避 / 特写零半截字都看得见插件内容）
        if pl.get("text"):
            out = [((float(r[0]), float(r[1]), float(r[2]), float(r[3])), int(r[4]), int(r[5]), r[6] if len(r) > 6 else "plugin") for r in pl["text"]]
        else:
            out = [(r, fo, st["f1"], "plugin") for r, fo in plugin_els(st, A)[0]]
        return out + [(q[1], q[0], st["f1"], "item") for q in focus_rects(st, A, [])]
    T = A["type"]
    d, prim = st.get("d") or {}, st["prim"]
    _box, _foci, els = l1_geom(st, A)
    exh = d.get("exhibit") if exh_active(st) else None
    w, h = content_box(A, True, bool(exh))
    dy = exhibit_dy(A) if exh else 0.0
    t1, f1 = (st["t1"] if st["f0"] else 0), st["f1"]
    out = []
    if st.get("rhythm") == "solo" and d.get("solo"):
        G4 = solo_geom(A, w, h)
        seq = [{"f": t1, "big": st.get("title") or "", "small": st.get("sub") or ""}] + d["solo"]
        for j, sh in enumerate(seq):
            fb = seq[j + 1]["f"] if j + 1 < len(seq) else f1
            if sh.get("img"):
                out.append((solo_img_rect(A, G4, w, solo_pic(sh, d)["size"]), sh["f"], fb, "solo_img"))
                continue
            if not sh.get("big"):
                continue
            bf = fit_font(sh["big"], G4["big"], G4["bw"])
            tw_ = text_w(sh["big"], bf)
            cy = G4["y0"] + G4["ph"] * 0.46
            out.append((((w - tw_) / 2, cy - bf * 0.62, tw_, bf * 1.3), sh["f"], fb, "solo"))
            if sh.get("small"):
                sf = fit_font(sh["small"], G4["small"], G4["bw"])
                sw_ = text_w(sh["small"], sf)
                out.append((((w - sw_) / 2, cy + bf * 0.66 + 34, sw_, sf * 1.2), sh["f"], fb, "solo"))
        return out
    fr = [] if prim in ("evidence", "mood", "burst") else focus_rects(st, A, els)
    for q in fr:
        r = q[1]
        if len(q) > 3 and q[3]:  # 行式条目：只保护徽章 + 文字的实际宽度
            r = (r[0], r[1], min(r[2], q[3]), r[3])
        out.append((r, q[0], f1, "item"))
    if prim == "verdict" and d.get("stamp") and not d.get("slam"):
        items = d.get("items") or []
        _vt, _vih, ss, sy, voy, _ph = verdict_geom(len(items), A, w, h, d["stamp"]["text"])
        sw_ = text_w(d["stamp"]["text"], ss) + ss * 0.8 + 2 * max(5.0, ss * 0.07)
        sx = w * (0.66 if d.get("alt") else 0.55)
        out.append(((sx - sw_ / 2, dy + voy + sy - ss * 0.75, sw_, ss * 1.5), d["stamp"]["f"], f1, "stamp"))
    if prim == "chapter" and st.get("sub"):
        tf, ty = chapter_geom(A, st.get("title") or "", w, h)
        sf = fit_font(st["sub"], T["body"] * 1.2, w - 112)
        out.append(((56.0, dy + ty + tf * 1.2 + 34, text_w(st["sub"], sf), sf * 1.2), t1, f1, "sub"))
    if prim == "evidence" and d.get("notes"):
        sheets = [r for r, _ in els if abs(r[3] - T["h2"] * 1.25) >= 0.5]
        if sheets:
            w_ = content_box(A, True)[0]
            nh = T["num"] * 0.82 * 1.1 + T["body"] * 1.3 + 40
            sb = sheets[0][1] + sheets[0][3]
            out += [((0.0, sb + 36 + i * (nh + 20), w_, nh), it["f"], f1, "note") for i, it in enumerate(d["notes"])]
    if prim == "mood" and st.get("title"):
        wf, hf = content_box(A, False)
        img = d.get("img") or {}
        if img.get("bleed"):
            cx_, bot, tw = 0.0, hf - 8, wf * 0.8
        else:
            fx, fy, fw, fh = contain_in((0, 0, wf, hf), img.get("size") or [16, 9])
            cx_, bot, tw = fx + 32, fy + fh - 28, fw - 64
        tf = fit_font(st["title"], T["h1"], tw)
        sf = fit_font(st.get("sub") or "", T["body"] * 1.1, tw) if st.get("sub") else 0
        hh = tf * 1.15 + sf * 1.5
        cw = max(text_w(st["title"], tf), text_w(st.get("sub") or "", sf) if sf else 0)
        out.append(((cx_, bot - hh, min(tw, cw), hh), t1, f1, "caption"))
    sl = d.get("slam")
    if sl:
        bx, by, bw_, bh_ = sl["box"]
        fly = sl.get("fly", sl["until"])
        out.append(((bx, dy + by, bw_, bh_), sl["f"], fly + SPEC["shot"]["slamFly"], "slam"))
        tx, ty_, ts = sl["to"]
        sw_ = text_w(sl["text"], ts) + ts * 0.8 + 2 * max(5.0, ts * 0.07)
        out.append(((tx - sw_ / 2, dy + ty_ - ts * 0.75, sw_, ts * 1.5), fly + SPEC["shot"]["slamFly"], f1, "slam"))
    return out


def visible_local(st, A, cx, cy, z, inn, slack=1.0):
    """站点内容坐标下的可见窗口 (x0, y0, x1, y1)：世界摄影机 = 整屏；9:16 内容盒内放大 = 内容盒（与 StationView 同式）"""
    ox, oy = st["rect"]["x"] + PAD, st["rect"]["y"] + PAD
    zz = z * slack
    scx, scy = A["safe"]["x"] + A["safe"]["w"] / 2, A["safe"]["y"] + A["safe"]["h"] / 2
    x0, x1 = (0 - scx) / zz + cx - ox, (A["w"] - scx) / zz + cx - ox
    y0, y1 = (0 - scy) / zz + cy - oy, (A["h"] - scy) / zz + cy - oy
    if inn and inn[0] > 1.001:
        iz, ix, iy = inn[0] * slack, inn[1], inn[2]
        bw, H = st["rect"]["w"] - 2 * PAD - A["rightReserve"], st["rect"]["h"] - 2 * PAD
        tx, ty = min(0.0, max(bw * (1 - iz), bw / 2 - ix * iz)), min(0.0, max(H * (1 - iz), H / 2 - iy * iz))
        x0, x1, y0, y1 = max(x0, -tx / iz), min(x1, (bw - tx) / iz), max(y0, -ty / iz), min(y1, (H - ty) / iz)
    return (x0, y0, x1, y1)


def cut_hits(rects, vis, fa, fb, tol=2.0, sliver=0.35, vis_out=None):
    """在 [fa, fb) 内上屏、被画框截断的文字 → 半截字（左右 / 上下没被完整装下）；露出不足 sliver 行高的细边属于正常出画，不算。
    vis = 判"完整装下"的窗口，vis_out = 判"露出多少"的窗口（规划期用内缩 / 外扩两个窗口，吸收呼吸推与漂移）"""
    x0, y0, x1, y1 = vis
    ox0, oy0, ox1, oy1 = vis_out or vis
    out = []
    for (rx, ry, rw, rh), a, b, kind in rects:
        if not (a < fb and b > fa):
            continue
        vw = min(rx + rw, ox1) - max(rx, ox0)
        vh = min(ry + rh, oy1) - max(ry, oy0)
        if vw <= 0 or vh < sliver * rh:
            continue
        if rx < x0 - tol or rx + rw > x1 + tol or ry < y0 - tol or ry + rh > y1 + tol:
            out.append(kind)
    return out


def crop_violations(plan):
    """G-CROP：特写子镜头期间（过渡完成后）逐 3 帧检查正文条目 / 印章 / 砸屏 / 副标题 / 便签是否被画框截成半截"""
    A = SPEC["aspects"][plan["aspect"]]
    st = plan["stations"]
    bad = []
    for k, s in enumerate(st):
        keys = [q for q in (s.get("cam") or {}).get("keys") or [] if q.get("shot")]
        if not any(q["shot"] == "C" for q in keys):
            continue
        rects = text_rects(s, A)
        bleed = s["prim"] == "mood" and (s["d"].get("img") or {}).get("bleed")
        for j, q in enumerate(keys):
            if q["shot"] != "C":
                continue
            fa = q["f"] + max(0, q.get("cut", SPEC["frame"]["beatDur"]) - SPEC["frame"]["beatIn"])
            fb = keys[j + 1]["f"] - SPEC["frame"]["beatIn"] if j + 1 < len(keys) else s["f1"]
            hit = None
            for f in range(fa, fb, 3):
                cx, cy, z, i, pi = cam_at(f, st)
                if i != k or pi is not None:
                    continue
                vis = visible_local(s, A, cx, cy, z, None if bleed else inner_at(s, f))
                h_ = cut_hits(rects, vis, f, f + 1)
                if h_:
                    hit = (f, sorted(set(h_)))
                    break
            if hit:
                bad.append(f"{s['id']}: 第 {hit[0]} 帧特写把 {hit[1]} 截成半截")
    return bad


# ───────────── P5-B 真人出镜三态胶囊（与 Presenter.tsx / StationView 同式） ─────────────
BIN = ROOT / "studio" / "node_modules" / "@remotion" / "compositor-win32-x64-msvc"
FFMPEG_BIN = str(BIN / "ffmpeg.exe") if (BIN / "ffmpeg.exe").is_file() else "ffmpeg"
FFPROBE_BIN = str(BIN / "ffprobe.exe") if (BIN / "ffprobe.exe").is_file() else "ffprobe"
HARD_KINDS = ("evidence", "exhibit", "burst")  # 红线 4：证物 / 挂件 / 爆炸核心图的全貌期严禁被胶囊遮挡


def pres_rect(AP, seg):
    if seg["pos"] == "hide":
        return None
    r = AP.get(f"{seg['mode']}Alt") if seg["pos"] == "b" else AP[seg["mode"]]
    return list(r) if r else None


def presenter_at(P, f, aspect):
    """第 f 帧胶囊图层 [(rect5, 不透明度, hero 权重)]：跨形态 morph 帧插值（进 evidence 站改淡变）；同形态换位 / 隐藏走 fade 帧淡出 + 淡入"""
    PS = SPEC["presenter"]
    AP, M, FD = PS["aspects"][aspect], PS["morph"], PS["fade"]
    segs = P["segs"]
    k = -1
    for j, s in enumerate(segs):
        if s["f"] <= f:
            k = j
        else:
            break
    if k < 0:
        return []
    cur = segs[k]
    rc, u = pres_rect(AP, cur), f - cur["f"]
    hw = lambda s: 1.0 if s["mode"] == "hero" else 0.0  # noqa: E731
    if k == 0:
        return [(rc, min(1.0, u / M), hw(cur))] if rc else []
    prev = segs[k - 1]
    rp = pres_rect(AP, prev)
    if rp and rc and prev["mode"] != cur["mode"] and cur.get("x") != "fade":
        q = min(1.0, u / M)
        q = q * q * (3 - 2 * q)
        return [([a + (b - a) * q for a, b in zip(rp, rc)], 1.0, hw(prev) + (hw(cur) - hw(prev)) * q)]
    out = []
    if rp and u < FD:
        out.append((rp, 1 - u / FD, hw(prev)))
    if rc:
        s0 = FD if rp else 0
        if u >= s0:
            out.append((rc, min(1.0, (u - s0) / FD), hw(cur)))
    return out


def screen_rect(st, k, rl, f, A):
    """站点 k 内容坐标矩形 → 第 f 帧屏幕矩形（世界摄影机 + 9:16 内容盒内放大，与 Episode / StationView 同式；忽略震屏）"""
    s = st[k]
    cx, cy, z, _i, _pi = cam_at(f, st)
    ox, oy = s["rect"]["x"] + PAD, s["rect"]["y"] + PAD
    x, y, w, h = rl
    inn = None if (s["prim"] == "mood" and (s["d"].get("img") or {}).get("bleed")) else inner_at(s, f)
    if inn and inn[0] > 1.001:
        iz, ix, iy = inn
        bw, H = s["rect"]["w"] - 2 * PAD - A["rightReserve"], s["rect"]["h"] - 2 * PAD
        tx, ty = min(0.0, max(bw * (1 - iz), bw / 2 - ix * iz)), min(0.0, max(H * (1 - iz), H / 2 - iy * iz))
        x0, y0, x1, y1 = max(0.0, tx + x * iz), max(0.0, ty + y * iz), min(bw, tx + (x + w) * iz), min(H, ty + (y + h) * iz)
        if x1 <= x0 or y1 <= y0:
            return None
        x, y, w, h = x0, y0, x1 - x0, y1 - y0
    return (A["safe"]["x"] + A["safe"]["w"] / 2 + (ox + x - cx) * z, A["safe"]["y"] + A["safe"]["h"] / 2 + (oy + y - cy) * z, w * z, h * z)


def protect_list(s, A, dodge=False):
    """站点内需要避让的内容 [(rect_local, f_from, f_to, kind)]：标题 / 当前焦点（solo 主体、行条目…）/ reverse 砸屏 / 证物 / 挂件 / 爆炸核心图"""
    T = A["type"]
    d, prim = s["d"], s["prim"]
    _box, _foci, els = l1_geom(s, A)
    t1 = s["t1"] if s["f0"] else 0
    out = [(r, t1, s["f1"], "title") for r, _ in els if abs(r[3] - T["h2"] * 1.25) < 0.5]
    if prim == "evidence":  # 红线 4 门禁从落定起算；闪避（dodge）从入场 t1 - 10 起就让开，斜切 / 翻落途中扫过的区域也不压
        sheets = [r for r, _ in els if abs(r[3] - T["h2"] * 1.25) >= 0.5]
        landed = t1 - 10 + SPEC["evidence"]["enterBy"][d.get("variant", "drop")]
        out += [(r, t1 - 10 if dodge else landed, s["f1"], "evidence") for r in sheets]
        notes = d.get("notes") or []
        if notes and sheets:  # 证物下方的数字便签（与 Prims.tsx EvidenceNotes 同式）
            w_ = content_box(A, True)[0]
            nh = T["num"] * 0.82 * 1.1 + T["body"] * 1.3 + 40
            sb = sheets[0][1] + sheets[0][3]
            out += [((0.0, sb + 36 + i * (nh + 20), w_, nh), it["f"], s["f1"], "focus") for i, it in enumerate(notes)]
    if prim == "burst":
        wf, hf = content_box(A, False)
        out.append(((0.0, 0.0, wf, hf), d["gather"], s["f1"], "burst"))
    if prim == "mood" and s.get("title"):  # mood 压图标题（与 Prims.tsx Mood → Caption 同式）
        wf, hf = content_box(A, False)
        img = d.get("img") or {}
        if img.get("bleed"):
            cx_, bot, tw = 0.0, hf - 8, wf * 0.8
        else:
            fx, fy, fw, fh = contain_in((0, 0, wf, hf), img.get("size") or [16, 9])
            cx_, bot, tw = fx + 32, fy + fh - 28, fw - 64
        tf = fit_font(s["title"], T["h1"], tw)
        sf = fit_font(s.get("sub") or "", T["body"] * 1.1, tw) if s.get("sub") else 0
        hh = tf * 1.15 + sf * 1.5
        cw = max(text_w(s["title"], tf), text_w(s.get("sub") or "", sf) if sf else 0)
        out.append(((cx_, bot - hh - 18, min(tw, cw), hh + 18), t1, s["f1"], "title"))
    if exh_active(s):  # 挂件 3D 滑入 exhibit.enter 帧后才是全貌
        out.append((els[-1][0], d["exhibit"]["f"] + SPEC["exhibit"]["enter"], s["f1"], "exhibit"))
    fr = sorted(focus_rects(s, A, els), key=lambda q: q[0])
    for j, q in enumerate(fr):
        out.append((q[1], q[0], fr[j + 1][0] if j + 1 < len(fr) else s["f1"], "focus"))
    sl = d.get("slam")
    if sl:
        dy = exhibit_dy(A) if exh_active(s) else 0.0
        bx, by, bw_, bh_ = sl["box"]
        out.append(((bx, dy + by, bw_, bh_), sl["f"], sl.get("fly", sl["until"]) + SPEC["shot"]["slamFly"], "slam"))
    if dodge:  # P5.1：胶囊闪避 / split 选位让开所有已上屏正文（条目 / 印章 / 便签 / 副标题），不只当前焦点
        out += [(r, a, b, "text") for r, a, b, _k in text_rects(s, A)]
    return out


def pres_hit(r5, R, m=0.0):
    """胶囊（圆 / 圆角框）与屏幕矩形 R 是否相交（外扩 m 像素）"""
    if not r5 or not R:
        return False
    x, y, w, h, rad = r5
    if rad >= 0.45 * min(w, h):
        cx, cy, rr = x + w / 2, y + h / 2, min(w, h) / 2 + m
        nx, ny = min(max(cx, R[0]), R[0] + R[2]), min(max(cy, R[1]), R[1] + R[3])
        return (nx - cx) ** 2 + (ny - cy) ** 2 < rr * rr
    return overlap((x - m, y - m, w + 2 * m, h + 2 * m), R) > 0


def presenter_violations(plan):
    """G-PRES：① 三态 rect 全部在画内、底边在字幕带之上、9:16 不碰右侧交互区；② 逐 2 帧：可见胶囊不压证物 / 挂件 / 爆炸核心图全貌。→ (违规, 三态可见时长)"""
    P = plan.get("presenter")
    if not P:
        return [], {}
    asp = plan["aspect"]
    A, AP = SPEC["aspects"][asp], SPEC["presenter"]["aspects"][asp]
    Z = A.get("zone")
    bad = []
    for key in ("hero", "split", "splitAlt", "bubble", "bubbleAlt"):
        r = AP.get(key)
        if not r:
            continue
        x, y, w, h, _ = r
        if x < 0 or y < 0 or x + w > A["w"] or y + h > A["h"]:
            bad.append(f"{key} {r} 出画")
        if y + h > AP["subBand"][0]:
            bad.append(f"{key} 底边 {y + h} 压字幕带 {AP['subBand']}")
        if Z and overlap((x, y, w, h), (Z["x"], Z["y"], Z["w"], Z["h"])) > 0:
            bad.append(f"{key} {r} 侵入 {asp} 右侧交互区")
    st = plan["stations"]
    allp = [protect_list(s, A) for s in st]
    prot = [[q for q in pr if q[3] in HARD_KINDS] for pr in allp]
    soft = [[q for q in pr if q[3] in ("title", "focus", "slam")] for pr in allp]
    texts = [[(r, a, b, "正文") for r, a, b, _k in text_rects(s, A)] for s in st]
    vis = {}
    seen = set()
    for f in range(0, plan["durationInFrames"], 2):
        layers = [ly for ly in presenter_at(P, f, asp) if ly[1] > 0.02]
        for r5, _o, hwt in layers:
            md = "hero" if hwt > 0.5 else ("split" if r5[2] >= 300 else "bubble")
            vis[md] = vis.get(md, 0) + 2
        if not layers:
            continue
        _cx, _cy, _z, i, pi = cam_at(f, st)
        heroes = [ly for ly in layers if ly[2] > 0.5 and ly[1] > 0.5]
        small = [ly for ly in layers if ly[2] <= 0.5 and ly[1] > 0.5]
        if small and pi is None:  # bubble / split 不许压已上屏正文
            for rl, fa, fb, kind in texts[i]:
                if fa <= f < fb and (st[i]["id"], "text") not in seen:
                    R = screen_rect(st, i, rl, f, A)
                    if R and any(pres_hit(ly[0], R) for ly in small):
                        seen.add((st[i]["id"], "text"))
                        bad.append(f"{st[i]['id']}: 第 {f} 帧胶囊压住正文")
        if heroes and pi is None:  # P5.1：hero 大框不许压标题 / 片尾 CTA / 当前焦点
            for rl, fa, fb, kind in soft[i]:
                if fa <= f < fb and (st[i]["id"], "hero") not in seen:
                    R = screen_rect(st, i, rl, f, A)
                    if R and any(pres_hit(h_[0], R) for h_ in heroes):
                        seen.add((st[i]["id"], "hero"))
                        bad.append(f"{st[i]['id']}: 第 {f} 帧 hero 压住{kind}（标题 / CTA）")
        for q in [i] + ([pi] if pi is not None else []):  # 过场中两站同屏
            for rl, fa, fb, kind in prot[q]:
                if fa <= f < (fb if q == i else 10 ** 9):
                    R = screen_rect(st, q, rl, f, A)
                    if R and any(pres_hit(r5, R) for r5, _o, _h in layers) and (st[q]["id"], kind) not in seen:
                        seen.add((st[q]["id"], kind))
                        bad.append(f"{st[q]['id']}: 第 {f} 帧胶囊压住{kind}全貌（红线 4）")
    fl = presenter_flicker(P, plan["durationInFrames"])
    if fl["short"]:
        bad.append(f"bubble 闪避防抖：{len(fl['short'])} 段可见 / 隐藏 < {SPEC['presenter']['minSeg'] / FPS:.1f}s（{fl['short'][:4]}）")
    return bad, {k: round(v / FPS, 1) for k, v in vis.items()}


def presenter_flicker(P, total):
    """bubble 段内的可见 / 隐藏游程：两侧都是 bubble 的游程短于 minSeg 即闪烁"""
    segs = P["segs"]
    runs = []
    for j, s in enumerate(segs):
        end = segs[j + 1]["f"] if j + 1 < len(segs) else total
        v = s["pos"] != "hide"
        if runs and runs[-1]["v"] == v and runs[-1]["mode"] == s["mode"]:
            runs[-1]["b"] = end
        else:
            runs.append({"a": s["f"], "b": end, "v": v, "mode": s["mode"]})
    short = []
    for j in range(1, len(runs) - 1):
        r = runs[j]
        if r["mode"] == "bubble" and runs[j - 1]["mode"] == "bubble" and runs[j + 1]["mode"] == "bubble" and r["b"] - r["a"] < SPEC["presenter"]["minSeg"]:
            short.append(f"{'显' if r['v'] else '隐'}@{r['a']}·{r['b'] - r['a']}f")
    tog = sum(1 for a, b in zip(runs, runs[1:]) if a["v"] != b["v"])
    return {"short": short, "toggles_per_min": round(tog / max(1e-6, total / FPS / 60), 1)}


# ───────────── 字幕逐字时间轴（与 V10 cue_char_frame 同一算法，返回绝对帧） ─────────────
class SegText:
    def __init__(self, seg, subs):
        self.st, self.ed = float(seg["start_sec"]), float(seg["end_sec"])
        self.lines = [s for s in subs if float(s["end"]) > self.st and float(s["start"]) < self.ed]
        chars, times = [], []
        for s in self.lines:
            s0, s1 = float(s["start"]), float(s["end"])
            t = _clean(s.get("text", ""))
            n = max(1, len(t))
            for k, ch in enumerate(t):
                chars.append(ch)
                times.append(s0 + (s1 - s0) * k / n)
        self.text, self.times = "".join(chars), times
        self.nums = [float(x) for x in NUM.findall(" ".join(s.get("text", "") for s in self.lines))]

    def cue(self, token, nth=1):
        tok = _clean(token or "")
        if not tok:
            return None
        pos, k = 0, 0
        while True:
            at = self.text.find(tok, pos)
            if at < 0:
                break
            k += 1
            if k == nth:
                return jround(max(self.times[at], self.st) * FPS)
            pos = at + 1
        dg = _clean("".join(NUM.findall(token or "")))
        if len(dg) >= 2:
            at = self.text.find(dg)
            if at >= 0:
                return jround(max(self.times[at], self.st) * FPS)
        return None


def split_phrase(text):
    m = NUMPH.search(text or "")
    if not m:
        return (text or "").strip(), ""
    return (text[: m.start()] + text[m.end():]).strip(" ，,:：、"), m.group(1).strip()


class Compiler:
    def __init__(self, episode, aspect=None, world=None, stage=True, presenter=True, plugins=True, asset_layer=True):
        self.ep = (ROOT / episode).resolve() if not Path(episode).is_absolute() else Path(episode)
        self.errors, self.warns, self.log = [], [], []
        self.grid = json.loads((self.ep / "timeline_grid.json").read_text(encoding="utf-8"))
        npath = self.ep / "narrative.json"
        self.nar = json.loads(npath.read_text(encoding="utf-8")) if npath.is_file() else {}
        self.v2_menu = self._load_v2_menu()  # P6-A：工程根目录 v2_menu.json（index_v2.html 一键下载）→ 覆盖 narrative.json 的 v2 点菜字段；文件不存在 = 零变化
        v2 = self.nar.get("v2") or {}
        self.aspect = aspect or v2.get("aspect") or "16:9"
        self.world = world or v2.get("world") or "crimson"
        if self.aspect not in SPEC["aspects"]:
            raise SystemExit(f"[v2_compile] unknown aspect {self.aspect}")
        if self.world not in WORLDS:
            raise SystemExit(f"[v2_compile] unknown world {self.world} (one of {WORLDS})")
        self.A = SPEC["aspects"][self.aspect]
        self.stage = stage
        self.use_presenter = presenter
        self.lipsync_info, self.pres_log, self.pres_vis = None, [], {}
        self.slug = re.sub(r"[^a-zA-Z0-9_\-]", "_", self.ep.name).strip("_") or "ep"
        self.pub = ROOT / "studio" / "public" / "_v2" / self.slug
        self.units = {u.get("seg"): u for u in self.nar.get("units") or [] if isinstance(u, dict)}
        self.seg_images = self._align_images()
        self.img_seg = {n: s for s, ns in self.seg_images.items() for n in ns}  # P5.1：图片 → 所属口播段（素材归属校验）
        kt = []
        try:
            rules = json.loads((ROOT / "profiles" / "semantic_tiers.json").read_text(encoding="utf-8"))
            kt = (rules.get("hero_marks") or {}).get("keep_templates") or []
        except Exception:
            pass
        self.keep_templates = kt
        self._imgcache = {}
        # P6-A 素材容纳层：--no-plugins（旧基线回归模式）/ --no-asset-layer / v2_spec.asset.enabled=false 整层关闭 → 与 P6-0 计划逐字节一致
        self.asset_on = bool(plugins and asset_layer and (SPEC.get("asset") or {}).get("enabled", True))
        self.decl_ents = VA.declared_entities(self.ep) if self.asset_on else []
        self.asset_log = {"gallery": [], "badges": [], "overflow": [], "spots": 0}
        self.menu = v2_plugins.Menu(self, plugins=plugins)  # P6-0 点菜调度（无点菜 + 无外部插件时对 plan 零改动；--no-plugins = 一键回退 P5.1 行为）

    # ── P6-A 点菜文件 ──
    V2_MENU_KEYS = ("aspect", "world", "menu_mode", "menu_picks")

    def _load_v2_menu(self):
        """work/<期号>/v2_menu.json 存在 → 只取 aspect / world / menu_mode / menu_picks 覆盖 self.nar["v2"]（仅内存，不回写 narrative.json）。
        也接受 {"v2": {...}} 包一层的写法。不存在 → 返回 None，后续行为与旧版 100% 一致。"""
        mp = self.ep / "v2_menu.json"
        if not mp.is_file():
            return None
        try:
            raw = json.loads(mp.read_text(encoding="utf-8-sig"))
        except Exception as e:
            self.errors.append(f"v2_menu.json 不是合法 JSON（{e}）→ 已忽略，沿用 narrative.json 的 v2")
            return {"path": mp, "applied": [], "keys": [], "n_picks": 0, "bad": True}
        if isinstance(raw, dict) and isinstance(raw.get("v2"), dict):
            raw = raw["v2"]
        if not isinstance(raw, dict):
            self.errors.append("v2_menu.json 顶层必须是对象 {aspect, world, menu_mode, menu_picks} → 已忽略")
            return {"path": mp, "applied": [], "keys": [], "n_picks": 0, "bad": True}
        v2 = dict(self.nar.get("v2") or {})
        applied = []
        for k in self.V2_MENU_KEYS:
            if k in raw and raw[k] is not None:
                if v2.get(k) != raw[k]:
                    applied.append(k)
                v2[k] = raw[k]
        extra = sorted(k for k in raw if k not in self.V2_MENU_KEYS)
        if extra:
            self.warns.append(f"v2_menu.json 含未识别字段 {extra} → 忽略（只认 {'/'.join(self.V2_MENU_KEYS)}）")
        self.nar["v2"] = v2
        picks = raw.get("menu_picks")
        return {"path": mp, "applied": applied, "keys": [k for k in self.V2_MENU_KEYS if k in raw], "n_picks": len(picks) if isinstance(picks, list) else 0}

    # ── 素材 ──
    def _align_images(self):
        out = {}
        self.align_snip = {}
        al = self.ep / "clips" / "alignment.txt"
        segs = self.grid["segments"]
        if not al.is_file():
            return out
        for line in al.read_text(encoding="utf-8").splitlines():
            if "|" not in line:
                continue
            name, snip = [x.strip() for x in line.split("|", 1)]
            key = _clean(snip)
            if not key:
                continue
            self.align_snip[name] = snip
            # 取与口播片段"最长公共子串"最长的段（旧版只比前 6 字，"政治局会议定…"会错配到前文段 → 张冠李戴）
            best, best_n = None, 0
            for s in segs:
                t = _clean(s.get("text", ""))
                n = difflib.SequenceMatcher(None, key, t, autojunk=False).find_longest_match(0, len(key), 0, len(t)).size
                if n > best_n:
                    best, best_n = s, n
            if best is not None and best_n >= min(6, len(key)):
                out.setdefault(best["seg_id"], []).append(name)
            else:
                self.warns.append(f"alignment: {name} 找不到对应口播段（最长匹配 {best_n} 字），未上屏")
        return out

    def image(self, name):
        if name in self._imgcache:
            return self._imgcache[name]
        p = self.ep / "clips" / name
        if not p.is_file():
            self._imgcache[name] = None
            return None
        size = image_size(p)
        dark = False
        try:
            from PIL import Image
            with Image.open(p) as im:
                g = im.convert("L").resize((48, 48))
                dark = sum(g.tobytes()) / (48 * 48) < 110
        except Exception:
            pass
        h8 = img_hash(p)
        dst = self.pub / f"{h8}{p.suffix.lower()}"
        if self.stage:
            self.pub.mkdir(parents=True, exist_ok=True)
            if not dst.is_file() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        keep = []
        for tpl in self.keep_templates:
            if any(kw and kw in name for kw in tpl.get("match") or []):
                keep += [b for b in tpl.get("boxes") or [] if isinstance(b, list) and len(b) == 4]
        info = {"src": dst.relative_to(ROOT / "studio" / "public").as_posix(), "size": size, "dark": dark, "keep": keep, "file": name}
        self._imgcache[name] = info if size else None
        return self._imgcache[name]

    # ── 帧号（cue → 绝对帧，夹进站点可见窗口） ──
    def frame_for(self, ctx, cue, fallback, label, explicit):
        cues = [c for c in (cue if isinstance(cue, (list, tuple)) else [cue]) if c]
        f = None
        for c_ in cues:  # 依次尝试：整句 → 数值（focus 常是口播的缩写，整句不一定逐字出现）
            f = ctx["T"].cue(c_)
            if f is not None:
                break
        cue = cues[0] if cues else None
        if f is None:
            if cue:
                (self.errors if explicit else self.warns).append(f"{ctx['id']}「{label}」cue「{cue}」在本段字幕里找不到（{'叙事稿声明' if explicit else '自动'}）")
            f = fallback
        else:
            f -= LEAD
        lo, hi = ctx["t1"] - 4, ctx["f1"] - 12
        if f < lo:
            if cue and f is not None and lo - f > 6:
                self.warns.append(f"{ctx['id']}「{label}」口播在 {f}f，早于镜头抵达 {lo}f，顺延到抵达帧")
            f = lo
        return int(min(f, hi))

    # ── 候选原语（数据够才入选），返回 {prim: (data, title, kicker, sub)} ──
    def episode_images(self):
        """开场蒙太奇用：全片各段已对齐的证物 / 实拍图（按出场顺序去重）"""
        if not hasattr(self, "_ep_imgs"):
            names = []
            for s in self.grid["segments"]:
                uu = self.units.get(s["seg_id"], {})
                names += ([uu["hero"]] if uu.get("hero") else []) + self.seg_images.get(s["seg_id"], [])
            self._ep_imgs = [im for im in (self.image(n) for n in dict.fromkeys(names)) if im]
        return self._ep_imgs

    def candidates(self, seg, u, T, k=None):
        sid = seg["seg_id"]
        tier = u.get("tier") or "B"
        title = u.get("title") or u.get("short_title") or seg.get("anchor_title") or ""
        sub = u.get("subtitle") or ""
        kicker = u.get("kicker") or u.get("label") or ""
        focus = [x for x in u.get("focus") or [] if isinstance(x, str)]
        num_items = []
        for x in focus:
            lab, val = split_phrase(x)
            if val:
                num_items.append({"cue": x, "label": lab or title, "value": val, "_src": "focus"})  # cue 用整句：卡片随这句话开口时落座
        if not num_items:
            prev_txt = ""
            for ln in T.lines:
                for m in NUMPH.finditer(ln.get("text", "")):
                    # 数字在行首时，它通常承接上一行（"主力暗中狂抛 / 24.29亿居全场第一"）
                    lab = ln["text"][: m.start()].strip() or (prev_txt if prev_txt and not NUM.search(prev_txt) else "") or ln["text"][m.end():].strip() or title
                    num_items.append({"cue": m.group(1), "label": lab[-10:], "value": m.group(1).strip(), "_src": "srt"})
                prev_txt = ln.get("text", "").strip()
        num_items = num_items[:4]
        names = []
        if u.get("hero"):
            names.append(u["hero"])
        for e in u.get("entities") or []:
            if isinstance(e, dict):
                names += e.get("images") or []
        names += u.get("images") or []
        names += self.seg_images.get(sid, [])
        imgs = []
        for n in dict.fromkeys(names):
            im = self.image(n)
            if im:
                imgs.append(im)
        own = lambda im: self.img_seg.get(im["file"], sid) == sid  # noqa: E731  对齐到别段的图 = 外段素材
        # P5.1 素材归属校验只管 burst：爆炸不许拿别段的对齐图凑数（叙事稿点名给证物 / mood 的图仍按作者意图上屏）
        b_imgs = [i for i in imgs if own(i)]
        foreign = [i["file"] for i in imgs if not own(i)]
        if foreign and len(imgs) >= 3:
            self.warns.append(f"{sid}: 素材归属校验 —— {foreign} 对齐在别的口播段，不进本段 burst（回到各自站点）")
        ev_imgs = [i for i in imgs if not PHOTO_W.search(i["file"])] or imgs
        photos = [i for i in imgs if PHOTO_W.search(i["file"])]
        lines = [ln for ln in T.lines if _clean(ln.get("text", ""))]
        C = {}
        if ev_imgs:
            C["evidence"] = {"imgs": self.pack_cells(sid, ev_imgs) if self.asset_on else ev_imgs[:3], "marks_decl": u.get("marks") or []}
        if num_items:
            C["notes"] = {"items": num_items}
        if len(num_items) >= 2 and (CONTRAST_W.search(seg.get("text", "")) or u.get("left")):
            C["contrast"] = {"left": num_items[0], "right": num_items[1]}
        units_ = [re.sub(r"[\d.\s+\-−]", "", it["value"]) for it in num_items]
        if len(num_items) >= 2 and units_[0] and units_[0] == units_[1]:
            C["bars"] = {"rows": num_items[:3]}
        if len(lines) >= 2 and COND_W.search(seg.get("text", "")):
            C["checklist"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines[:5]]}
        if len(lines) >= 2 and VERDICT_W.search(seg.get("text", "")):
            C["verdict"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines[:-1][:3]], "stamp": {"cue": lines[-1]["text"], "text": lines[-1]["text"].strip() if vlen(lines[-1]["text"].strip()) <= 12 else (u.get("label") or title)}}
        if photos or (imgs and tier == "C"):
            C["mood"] = {"img": (photos or imgs)[0]}
        # flow：口播里有因果 / 步骤词，且 3~5 句可以各自成为一个节点
        if 3 <= len(lines) <= 5 and CAUSE_W.search(seg.get("text", "")):
            C["flow"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines]}
        # burst：本段自己 ≥3 张图；或开场 C 级段用全片证物做"预告蒙太奇"（C 级豁免实体严格绑定，聚拢后定格本段自己的图）
        # P5.1：burst 只收本段自己的素材（取消"开场预告蒙太奇"——它把后文各段的对齐图塞进 1 秒飞散，既不算有效上屏又让各站漏图）
        if len(b_imgs) >= 3:
            C["burst"] = {"imgs": b_imgs[:6], "core": 0}
        if C.get("burst") and lines:
            C["burst"]["gather_cue"] = (u.get("gather") or lines[-1]["text"])
        C["chapter"] = {}
        # 叙事稿显式字段覆盖自动内容
        if u.get("items"):
            # 形状决定去向：带 value 的给 notes / bars，带 text 的给 checklist / verdict
            shape = ("notes", "bars") if all(isinstance(x, dict) and x.get("value") for x in u["items"]) else ("checklist", "verdict", "flow") if all(isinstance(x, dict) and x.get("text") for x in u["items"]) else ()
            if not shape:
                self.errors.append(f"{sid}: items 每条要么都带 value（notes/bars），要么都带 text（checklist/verdict）")
            for k in shape:
                C[k] = dict(C.get(k) or {}, items=u["items"], _explicit=True)
                if k == "bars":
                    C[k]["rows"] = u["items"]
                    if u.get("diff"):
                        C[k]["diff"] = u["diff"]
        if u.get("left") and u.get("right"):
            C["contrast"] = {"left": u["left"], "right": u["right"], "_explicit": True}
        if u.get("stamp"):
            for k in ("verdict", "chapter"):
                C[k] = dict(C.get(k) or {}, stamp=u["stamp"], _explicit=True)
        if u.get("images"):
            got = [self.image(n) for n in u["images"]]
            if any(g is None for g in got):
                self.errors.append(f"{sid}: narrative images 里有找不到的文件 {u['images']}")
            got = [g for g in got if g]
            bad_ = [g["file"] for g in got if not own(g)]
            gb = [g for g in got if own(g)]
            if len(got) >= 3 and bad_:
                self.warns.append(
                    f"{sid}: burst 跨段错配 —— narrative images 里 {bad_} 对齐在别的口播段，不进本段 burst" + ("（已剔除）" if len(gb) >= 3 else "（本段自己的图不足 3 张，本站不做 burst）"))
            if len(gb) >= 3:
                C["burst"] = {"imgs": gb[:6], "core": 0, "gather_cue": u.get("gather") or (lines[-1]["text"] if lines else None), "_explicit": True}
            got = got + [i for i in imgs if i not in got]  # 本段对齐但没写进 images 的图也回到本站证物
            if got:
                C["evidence"] = {"imgs": self.pack_cells(sid, got, True) if self.asset_on else got[:3], "marks_decl": u.get("marks") or [], "_explicit": True}
                C["mood"] = {"img": got[0], "_explicit": True}
        return C, title, kicker, sub, tier

    PREF = {
        "S": ["burst", "evidence", "contrast", "flow", "verdict", "checklist", "bars", "notes", "chapter", "mood"],
        "A": ["contrast", "flow", "notes", "bars", "verdict", "checklist", "evidence", "mood", "chapter"],
        "B": ["flow", "verdict", "checklist", "mood", "chapter", "notes", "evidence", "bars"],
        "C": ["burst", "contrast", "mood", "chapter", "notes", "evidence", "flow"],
    }

    def compile(self):
        A = self.A
        segs = self.grid["segments"]
        subs = self.grid.get("subtitles") or []
        total = int(self.grid.get("total_frames") or jround(float(self.grid["total_duration"]) * FPS))
        pre = []
        for k, seg in enumerate(segs):
            u = self.units.get(seg["seg_id"], {})
            T = SegText(seg, subs)
            C, title, kicker, sub, tier = self.candidates(seg, u, T, k)
            want = u.get("prim")
            if want and want not in PRIMS:
                self.errors.append(f"{seg['seg_id']}: prim「{want}」不存在（可用 {PRIMS}）")
                want = None
            if want in ("burst", "evidence", "mood") and want not in C:  # P5.1：外段素材被剔除后图不够 → 安全降级，不报错
                self.warns.append(f"{seg['seg_id']}: 声明 prim={want} 但本段自己的素材不够（外段对齐图已剔除）→ 按偏好序自动选")
                want = None
            if want and want not in C:
                self.errors.append(f"{seg['seg_id']}: 声明 prim={want} 但缺少它需要的数据（见 narrative_spec V2 段）")
                want = None
            order = [want] if want else [p for p in self.PREF.get(tier, self.PREF["B"]) if p in C] + [p for p in C if p not in self.PREF.get(tier, [])]
            f0 = jround(float(seg["start_sec"]) * FPS) if k else 0
            pre.append({"seg": seg, "u": u, "T": T, "C": C, "order": order, "title": title, "kicker": kicker, "sub": sub, "tier": tier, "f0": f0, "explicit": bool(want)})
        for k, p in enumerate(pre):
            p["f1"] = pre[k + 1]["f0"] if k + 1 < len(pre) else total
        self.menu.pre(pre)  # P6-0：钉段 / 点菜偏好 / only 过滤（选原语之前）
        # ── 选原语：偏好序 + 防单调（同原语最多连续 maxRun 次、单原语时长占比 ≤ maxShare） ──
        M = SPEC["monotony"]
        CL = SPEC["climax"]
        used = {}
        chosen = []
        cl_count, cl_last = {}, -10 ** 9
        for k, p in enumerate(pre):
            d = p["f1"] - p["f0"]
            pick = None
            for c in [c for c in p["order"] if c in CL["prims"]]:  # 高潮原语：单期 ≤ maxPer 次、任意两次高潮间隔 ≥ minGapSec
                if not p["explicit"] and (cl_count.get(c, 0) >= CL["maxPer"] or (p["f0"] - cl_last) / FPS < CL["minGapSec"]):
                    p["order"] = [x for x in p["order"] if x != c]
            if p["explicit"]:
                pick = p["order"][0]
            else:
                best = None
                for rank, c in enumerate(p["order"]):
                    run = len(chosen) >= M["maxRun"] and all(x == c for x in chosen[-M["maxRun"]:])
                    share = (used.get(c, 0) + d) / total > M["maxShare"]
                    if run or share:
                        continue
                    # 偏好序为主；与上一站同原语 +2.5、已用时长占比高 +2×占比 —— 同一世界里多样，但不为多样而乱换
                    score = rank + (2.5 if chosen and chosen[-1] == c else 0) + 2 * used.get(c, 0) / total - self.menu.bonus.get(c, 0.0)  # P6-0 点菜加分（未点菜 = 0）
                    if best is None or score < best[0]:
                        best = (score, c)
                pick = best[1] if best else None
            pick = pick or (p["order"][0] if p["order"] else "chapter")
            if pick in CL["prims"]:
                cl_count[pick] = cl_count.get(pick, 0) + 1
                cl_last = p["f0"]
            chosen.append(pick)
            used[pick] = used.get(pick, 0) + d
            p["prim"] = pick
        # ── 翻页 + 布局 ──
        cols, rows = A["grid"]
        per = cols * rows
        W, H = A["safe"]["w"], A["safe"]["h"]
        gx, gy = A["gap"]
        PH = rows * H + (rows - 1) * gy
        page, idx = 0, 0
        for k, p in enumerate(pre):
            if k and (idx == per or (idx >= SPEC["page"]["min"] and p["prim"] == "chapter")):
                page, idx = page + 1, 0
            r, c = divmod(idx, cols)
            if r % 2:
                c = cols - 1 - c
            p["page"], p["pageTurn"] = page, bool(k and idx == 0)
            p["rect"] = {"x": c * (W + gx), "y": page * (PH + A["pageGap"]) + r * (H + gy), "w": W, "h": H}
            idx += 1
        cam = SPEC["camera"]
        TR = SPEC["trans"]
        tr_used, tr_prev = {}, None
        for k, p in enumerate(pre):
            if k == 0:
                p["t0"] = p["t1"] = 0
                p["trans"] = None
            else:
                # P4 过场池：翻页固定 page，其余在 pool 里按"用得最少 + 不与上一次相同"轮换（相邻永不重样）
                if p["pageTurn"]:
                    tr = "page"
                else:
                    tr = min([c for c in TR["pool"] if c != tr_prev], key=lambda c: (tr_used.get(c, 0), TR["pool"].index(c)))
                tr_used[tr] = tr_used.get(tr, 0) + 1
                tr_prev = p["trans"] = tr
                lead = TR["flashLead"] if tr == "flash" else cam["lead"]
                p["t0"] = max(pre[k - 1]["f0"] + 8, p["f0"] - lead)
                p["t1"] = min(p["t0"] + TR["dur"][tr], p["f1"] - 24)
        # ── 构建站点数据（P1：先分配证物挂件，文字区宽度随之收窄；挂件后放不下就撤掉挂件重排） ──
        self.assign_exhibits(pre)
        self.assign_rhythm(pre)
        self._ev_hist, self._ev_last = [], {}
        stations = []
        for k, p in enumerate(pre):
            e0, w0 = len(self.errors), len(self.warns)
            st = self.build(k, p)
            if p.get("exhibit") and (self._bad_fit(p) or len(self.errors) > e0):
                del self.errors[e0:]
                del self.warns[w0:]
                self.warns.append(f"{p['seg']['seg_id']}: 挂证物 {p['exhibit']['file']} 后文字放不下，撤掉挂件")
                p["exhibit"] = None
                st = self.build(k, p)
            stations.append(st)
        self.home_backfill(pre, stations)
        self._used_srcs = {im["src"] for s in stations for im in (s["d"].get("imgs") or []) + [x for x in (s["d"].get("img"), s["d"].get("exhibit")) if x]}
        self._vcount = 0
        for k, (st, p) in enumerate(zip(stations, pre)):
            self.p4_post(k, st, p)
            fs = [fit_font(t[0], t[1], t[2]) for t in p["texts"] if t[0]]
            p["_stxt"] = p.get("_stxt") or (min(fs) if fs else self.A["type"]["h2"])
        self._pre = pre
        self.menu.post(stations, pre)  # P6-0：外部插件就地升级（取景 / 门禁之前，插件 l1 / focus 会参与取景）
        for k, (st, p) in enumerate(zip(stations, pre)):
            st["cam"] = self.frame_cam(k, st, p)
        impacts, sfx = self.events(stations)
        assets = self.asset_stats(stations)
        plan = {
            "engine": "v2", "episode": self.ep.name, "aspect": self.aspect, "world": self.world, "fps": FPS,
            "durationInFrames": total, "stations": stations, "impacts": impacts, "sfx": sfx,
            "theme": self.world, "wall": self.wall_pools(stations, assets), "assets": assets, "primsV": 4,
        }
        self.menu.annotate(plan)
        if self.asset_on:
            self.asset_guard(plan)
        self.gates(plan, pre)
        self.p4_gates(plan, pre)
        self.menu.gates(plan)  # P6-0 插件门禁：注册 / slots / 层级频控 / GL 预算 / 可绘制区 / 9:16 交互区
        self.crop_bad = crop_violations(plan)  # P5.1 G-CROP：特写不许把正文 / 印章 / 砸屏截成半截
        self.errors += [f"G-CROP: {x}" for x in self.crop_bad]
        if self.use_presenter and (self.ep / "myvideo.mp4").is_file():  # P5-B：只有本期有出镜素材才写 presenter（无出镜期 plan 零变化）
            plan["presenter"] = self.build_presenter(plan, pre)
            self.pres_gates(plan)
        return plan, pre

    # ── P1：素材预算（纯文字站点挂一张口播点名的证物；未上屏素材优先） ──
    @staticmethod
    def _lcs(a, b):
        a, b = _clean(a or ""), _clean(b or "")
        if not a or not b:
            return ""
        m = difflib.SequenceMatcher(None, a, b, autojunk=False).find_longest_match(0, len(a), 0, len(b))
        return a[m.a: m.a + m.size]

    @staticmethod
    def _cjk(s):
        return sum(1 for ch in s if ord(ch) >= 0x2E80)

    def clip_names(self):
        d = self.ep / "clips"
        return sorted(p.name for p in d.iterdir() if p.suffix.lower() in IMG_EXT) if d.is_dir() else []

    def entity_alias(self):
        """实体词典：东财截图文件名 STOCK/INDEX_<名称>_<代码> + narrative.entities 声明；4 字以上名称附 2 字简称（格尔软件 → 格尔）"""
        if hasattr(self, "_ents"):
            return self._ents
        names = set()
        for n in self.clip_names():
            m = re.search(r"STOCK_([^_]+)_\d{6}", n)  # 只认个股；大盘指数（INDEX）是复盘的公共背景，按通用图走口播对齐
            if m:
                names.add(m.group(1))
        for u in self.units.values():
            for e in u.get("entities") or []:
                nm = e.get("name") if isinstance(e, dict) else e if isinstance(e, str) else None
                if nm:
                    names.add(nm)
        # P2.1 简称防撞车：2 字简称只在 ① 全期实体里唯一（不是别的实体名的前缀）② 不在 A 股高频共前缀黑名单里时生成
        pref = {}
        for nm in names:
            pref.setdefault(nm[:2], []).append(nm)
        self._ents, self.alias_dropped = {}, []
        for nm in sorted(names):
            al = [nm]
            ab = nm[:2]
            if len(nm) >= 4 and self._cjk(nm) == len(nm):
                clash = [o for o in names if o != nm and (o.startswith(ab) or ab in o)]
                if ab in COMMON_PREFIX or clash:
                    self.alias_dropped.append(f"{nm}→{ab}（{'高频共前缀' if ab in COMMON_PREFIX else '与 ' + '/'.join(clash) + ' 撞车'}）")
                else:
                    al.append(ab)
            self._ents[nm] = al
        return self._ents

    def ents_in(self, text):
        t = _clean(text or "")
        return {nm for nm, al in self.entity_alias().items() if any(a in t for a in al)}

    def assign_exhibits(self, pre):
        """P2 挂件：① 实体防张冠李戴——带实体的图（个股截图 / 个股信息卡）只挂到本段点名或话题延续（≤3 段）的同实体站，
        且本段未直呼其名时还需文件名 / 对齐口播的文字佐证；不带实体的通用图（实景 / 市场卡）只认 alignment 口播片段强匹配，
        文件名模糊词（"国产算力"之类）不算；② 冷却——同一张图当挂件与当主图间隔 ≥ cooldown 站。"""
        X = SPEC["exhibit"]
        cd = X.get("cooldown", 4)
        main = {}
        for k, p in enumerate(pre):
            data = p["C"].get(p["prim"]) or {}
            for im in (data.get("imgs") or []) + ([data["img"]] if data.get("img") else []):
                main.setdefault(im["file"], []).append(k)
        names = self.clip_names()
        img_ents = {n: self.ents_in(Path(n).stem) for n in names}
        mention, topic, carry = [], [], 0
        for k, p in enumerate(pre):
            u = p["u"]
            bits = [p["seg"].get("text", ""), p["title"] or "", p["sub"] or ""]
            bits += [str(it.get(x, "")) for it in (u.get("items") or []) if isinstance(it, dict) for x in ("text", "label", "value")]
            m = self.ents_in(" ".join(bits))
            if m:
                carry = 0
            else:
                carry += 1
            mention.append(m)
            topic.append(m if m else (topic[-1] if topic and carry <= 3 else set()))
        cands, self.exhibit_rejects = [], []
        for k, p in enumerate(pre):
            p["exhibit"] = None
            if p["prim"] not in TEXT_PRIMS:
                continue
            u = p["u"]
            bits = [p["seg"].get("text", ""), p["title"] or "", p["sub"] or "", p["kicker"] or ""]
            bits += [str(it.get(x, "")) for it in (u.get("items") or []) if isinstance(it, dict) for x in ("text", "label", "value", "cue")]
            bits += [str((u.get(s_) or {}).get(x, "")) for s_ in ("left", "right", "stamp") for x in ("label", "value", "text", "cue")]
            corpus = " ".join(bits)
            seg_txt = p["seg"].get("text", "")
            for n in names:
                if self.asset_on and n in self._logo_hosted():  # P6-A：有同主体实拍图的 Logo 只做角标，不抢挂件位
                    continue
                core = re.sub(r"东财|STOCK|INDEX|\d{6}", "", re.sub(r"^\d+_", "", Path(n).stem))
                a_ = self._lcs(core, corpus)
                s1 = len(a_) if len(a_) >= X["minLcs"] and self._cjk(a_) >= 2 else 0
                b_ = self._lcs(self.align_snip.get(n, ""), seg_txt)
                s2 = len(b_) if len(b_) >= X["minSnip"] and self._cjk(b_) >= 3 else 0
                if not (s1 or s2):
                    continue
                near = [j for j in main.get(n, []) if abs(j - k) < cd]
                if near:
                    self.exhibit_rejects.append(f"{p['seg']['seg_id']}×{n[:16]}：冷却（距主图 {min(abs(j - k) for j in near)} 站 < {cd}）")
                    continue
                E = img_ents[n]
                if E:
                    if not (E & (mention[k] | topic[k])):
                        self.exhibit_rejects.append(f"{p['seg']['seg_id']}×{n[:16]}：实体 {sorted(E)} 不在本段话题 {sorted(mention[k] | topic[k]) or '无'}")
                        continue
                    sc, hit = (max(s1, s2) + 10, "直呼") if E & mention[k] else (max(s1, s2), "话题延续")
                else:
                    if not s2:
                        self.exhibit_rejects.append(f"{p['seg']['seg_id']}×{n[:16]}：通用图只有文件名模糊词「{a_}」，无口播对齐")
                        continue
                    sc, hit = s2, "口播对齐"
                cands.append((0 if n not in main else 1, -sc, k, n, f"{hit}「{a_ if s1 >= s2 else b_}」"))
        cands.sort()
        taken_st, taken_im = set(), set()
        for un, nsc, k, n, why in cands:
            if k in taken_st or n in taken_im:
                continue
            im = self.image(n)
            if not im:
                continue
            pre[k]["exhibit"] = im
            pre[k]["exhibit_why"] = why + ("" if un == 0 else "·复用")
            taken_st.add(k)
            taken_im.add(n)

    def _bad_fit(self, p):
        mf = self.A["minFont"]
        return any(t[0] and fit_font(t[0], t[1], t[2]) < mf for t in p["texts"])

    # ── P6-A 素材容纳层（同屏陈列 / Logo 配对 / 点名聚光 / 低清安全 / 素材保全） ──
    def pack_cells(self, sid, imgs, explicit=False):
        cells, over = VA.pack(imgs, self.decl_ents)
        if over:
            self.asset_log["overflow"].append(f"{sid}:{[c['file'][:14] for c in over]}")
            self.warns.append(f"{sid}: 同屏陈列超过 {VA.AS['galleryMax']} 格，{[c['file'][:14] for c in over]} 交给素材回家 / 挂件 / solo 子画面")
        return cells

    def spot_order(self, ctx, imgs):
        """点名时刻：每格主体（含 2 字以上短名）在本段字幕里第一次出现的帧；首图（主图 / 荧光笔所在）不动，其余按点名先后排，让阅读顺序跟口播走"""
        T = ctx["T"]
        all_keys = {
            im.get("ent") or "": [sn for sn in VA.short_names(im.get("ent") or "") if len(sn) >= 2]
            for im in imgs
            if im.get("ent")
        }

        def first(im):
            ent = im.get("ent") or ""
            keys = all_keys.get(ent) or []
            for ln in T.lines:
                txt = _clean(ln.get("text", ""))
                if not txt or not any(k in txt for k in keys):
                    continue
                pos = min(txt.find(k) for k in keys if k in txt)
                earlier = any(
                    other != ent and any(0 <= txt.find(ok) < pos for ok in oks)
                    for other, oks in all_keys.items()
                )
                if not earlier:
                    return jround(max(float(ln["start"]), T.st) * FPS) - LEAD
                break
            for sn in keys:
                f = T.cue(sn)
                if f is not None:
                    return f - LEAD
            return None
        fs = [first(im) for im in imgs]
        if len(imgs) > 2:
            order = [0] + sorted(range(1, len(imgs)), key=lambda i: (fs[i] is None, fs[i] or 0, i))
            imgs, fs = [imgs[i] for i in order], [fs[i] for i in order]
        return imgs, fs

    def dress_evidence(self, sid, ctx, d, imgs, fs, f1):
        """证物纸 P6-A 装配：① 同主体 Logo 角标几何（与 media.tsx Badge 同源，宽高由编译器给定）② 点名聚光窗口 spot [{i: [格], f, to}]——
        同主体多格一起亮；窗口 = 点名帧 → 下一个点名 / focusHoldSec / 站尾 8 帧；少于 2 个主体被点名时不聚光（单主体证物照旧）"""
        A, E, B = self.A, SPEC["evidence"], VA.AS["badge"]
        n = len(imgs)
        sheets = sheet_rects(n, evidence_area(A, n), A, imgs)
        sp = E["sheetPad"]
        land0 = ctx["t1"] - 10 + E["enterBy"][d.get("variant", "drop")]
        area = evidence_area(A, n)
        cellr = []
        for i, (im, dd) in enumerate(zip(imgs, d["imgs"])):
            r = sheets[i]
            inner = contain_img((r[0] + sp, r[1] + sp, r[2] - 2 * sp, r[3] - 2 * sp), im, A["h"] > A["w"])
            cellr.append((inner[0] - sp, inner[1] - sp, inner[2] + 2 * sp, inner[3] + 2 * sp, (im["cap"] * im["size"][0] / max(1.0, inner[2])) if im.get("cap") else None))
            if im.get("badge"):
                bw, bh = VA.badge_box(inner[2], inner[3], im["badge"]["size"])
                dd["badge"] = {"src": im["badge"]["src"], "size": im["badge"]["size"], "w": bw, "h": bh, "f": int(land0 + i * 6 + B["delay"])}
                self.asset_log["badges"].append(f"{im['badge']['file'][:12]}→{im['file'][:12]}")
        by_ent = {}
        for i, (im, f) in enumerate(zip(imgs, fs)):
            if f is not None:
                g = by_ent.setdefault(im.get("ent") or im["file"], [f, []])
                g[1].append(i)
        cand = sorted((max(f, land0 + max(ix) * 6 + 4), ix) for f, ix in by_ent.values())
        if len(cand) >= 2 and n >= 2:
            hold = int(VA.AS["focusHoldSec"] * FPS)
            spots = []
            for j, (f, ix) in enumerate(cand):
                nxt = cand[j + 1][0] if j + 1 < len(cand) else f1 - 8
                to = int(min(nxt, f + hold, f1 - 8))
                if to - f >= 6:
                    spots.append({"i": ix, "f": int(f), "to": to})
            if len(spots) >= 2:
                for sp_ in spots:  # 成组聚光：整组同倍率、同锚点放大（小格弹到一眼看清，相邻格不互压，永不越出陈列区）
                    z, ox, oy = VA.spot_group([cellr[i] for i in sp_["i"]], area)
                    sp_["z"], sp_["o"] = z, [ox, oy]
                d["spot"] = spots
                self.asset_log["spots"] += len(spots)
        if n >= 4:
            self.asset_log["gallery"].append(f"{sid}×{n}格")

    def logo_for(self, sid, im, u):
        """挂件 / mood 的同主体 Logo：只在本段叙事稿 images + 本段对齐图里找（不跨段借图）"""
        e = VA.entity_of(im["file"], self.decl_ents)
        for nm in dict.fromkeys((u.get("images") or []) + self.seg_images.get(sid, [])):
            if nm != im["file"] and VA.kind_of(nm) == "logo" and VA.entity_of(nm, self.decl_ents) == e:
                lg = self.image(nm)
                if lg:
                    return lg
        return None

    def _logo_hosted(self):
        """本期有同主体非 Logo 图的 Logo 文件集合（这些 Logo 走角标）"""
        if not hasattr(self, "_lh"):
            cls = VA.classify(self.clip_names(), self.decl_ents)
            ents = {e for e, k in cls.values() if k != "logo"}
            self._lh = {n for n, (e, k) in cls.items() if k == "logo" and e in ents}
        return self._lh

    def all_srcs(self, stations, plugins=False):
        """站点上屏的全部图片 src（主图 / 证物格 / 挂件 + P6-A 角标；plugins=True 时再并上插件 expo 声明的图）"""
        out = set()
        for s in stations:
            d = s["d"]
            for im in (d.get("imgs") or []) + [x for x in (d.get("img"), d.get("exhibit")) if x]:
                out.add(im["src"])
                if isinstance(im.get("badge"), dict):
                    out.add(im["badge"]["src"])
            if plugins:
                for x in (s.get("plugin") or {}).get("expo") or []:
                    out.add(x[0])
        return out

    def asset_guard(self, plan):
        """G-ASSET-KEEP（编译期）：受保护素材必须进 L1；_clips_screened_out/ 审计（受保护素材只认 user / wrong_subject / corrupt）"""
        names = self.clip_names()
        prot, cls = VA.protected_set(names, self.decl_ents)
        l1 = set(plan["assets"]["l1_files"])
        miss = [n for n in prot if n not in l1]
        for n in miss:
            self.errors.append(f"G-ASSET-KEEP: 受保护素材 {n}（{prot[n]}）没有任何站点上屏 → 写进该主体口播段的 narrative images（同屏陈列 ≤{VA.AS['galleryMax']} 格，Logo 自动配对角标）")
        e_, w_, rows = VA.audit_screened(self.ep)
        self.errors += e_
        self.warns += w_
        plan["assetLayer"] = {"v": 1, "protected": prot, "entities": {n: list(cls[n]) for n in names}, "screened": rows,
                              "gallery": self.asset_log["gallery"], "badges": self.asset_log["badges"], "spots": self.asset_log["spots"]}

    def home_backfill(self, pre, stations):
        """P5.1 素材回家：剔除跨段错配后，对齐到某段却没在任何站上屏的图 → 回到它自己对齐段的站：
        文字站（无挂件）挂成证物挂件、证物站（无数字便签）补进证物纸（≤3 张）；重排后放不下就撤回并告警"""
        shown = lambda: self.all_srcs(stations)  # noqa: E731
        by_seg = {p["seg"]["seg_id"]: k for k, p in enumerate(pre)}
        back, miss = [], []
        for sid, names in self.seg_images.items():
            k = by_seg.get(sid)
            if k is None:
                continue
            p = pre[k]
            for nm in names:
                im = self.image(nm)
                if not im or im["src"] in shown():
                    continue
                e0, w0 = len(self.errors), len(self.warns)
                if p["prim"] in TEXT_PRIMS and not p.get("exhibit"):
                    p["exhibit"], p["exhibit_why"] = im, "素材回家"
                    st = self.build(k, p)
                    if self._bad_fit(p) or len(self.errors) > e0:
                        del self.errors[e0:]
                        del self.warns[w0:]
                        p["exhibit"] = None
                        stations[k] = self.build(k, p)
                        miss.append(nm)
                        continue
                    stations[k] = st
                    back.append(f"{nm[:14]}→{stations[k]['id']}挂件")
                elif p["prim"] == "evidence" and not stations[k]["d"].get("notes") and len(p["C"]["evidence"]["imgs"]) < (VA.AS["galleryMax"] if self.asset_on else 3):
                    old = list(p["C"]["evidence"]["imgs"])
                    p["C"]["evidence"]["imgs"] = self.pack_cells(sid, old + [im]) if self.asset_on else old + [im]
                    st = self.build(k, p)
                    if len(self.errors) > e0:
                        del self.errors[e0:]
                        del self.warns[w0:]
                        p["C"]["evidence"]["imgs"] = old
                        stations[k] = self.build(k, p)
                        miss.append(nm)
                        continue
                    stations[k] = st
                    back.append(f"{nm[:14]}→{stations[k]['id']}证物")
                else:
                    miss.append(nm)
        if back:
            self.warns.append(f"素材回家：{back}")
        if miss:
            self.warns.append(f"素材回家失败（对齐站不是文字 / 证物站或放不下，交给 solo 图片子画面兜底）：{[m[:14] for m in miss]}")
        self._home_miss = miss

    def preview_backfill(self, stations):
        """P5：开场预告蒙太奇（burst preview，C 级豁免实体绑定）优先收纳没在任何站上 L1 的素材——把已在别站当主图 / 挂件的预告图换下来，守 G-ASSET"""
        s0 = stations[0] if stations else None
        if not s0 or s0["prim"] != "burst" or not s0["d"].get("preview"):
            return
        d = s0["d"]
        used = {im["src"] for s in stations[1:] for im in (s["d"].get("imgs") or []) + [x for x in (s["d"].get("img"), s["d"].get("exhibit")) if x]}
        mine = {im["src"] for im in d["imgs"]}
        spare = [im for im in self.episode_images() if im["src"] not in used and im["src"] not in mine]
        swaps = []
        for j, im in enumerate(d["imgs"]):
            if j != d.get("core", 0) and im["src"] in used and spare:
                nw = spare.pop(0)
                d["imgs"][j] = {k_: nw[k_] for k_ in ("src", "size", "dark")}
                swaps.append(nw.get("file") or nw["src"])
        while spare and len(d["imgs"]) < 6:
            nw = spare.pop(0)
            d["imgs"].append({k_: nw[k_] for k_ in ("src", "size", "dark")})
            swaps.append(nw.get("file") or nw["src"])
        if swaps:
            self.warns.append(f"{s0['id']}: 预告蒙太奇收纳未上屏素材 {swaps}")

    # ── P4：节奏语法（solo 单点满屏快切 / reveal 全在场逐条点亮 / reverse 倒叙暴击；同节奏最多连续 maxRun 站） ──
    RH_FORCE = {"mood": "solo", "chapter": "solo", "evidence": "reveal", "burst": "reveal", "flow": "reveal", "bars": "reveal"}
    RH_FLEX = {"notes": ("solo", "reveal"), "checklist": ("solo", "reverse", "reveal"), "verdict": ("solo", "reverse", "reveal"), "contrast": ("solo", "reverse", "reveal")}

    def slam_text(self, p):
        """reverse 到站先砸的字：verdict 用定性印章，否则用主结论标题；含数字的一律不用（不剧透未念到的数值）→ 都含数字则该站不能倒叙"""
        data = p["C"].get(p["prim"]) or {}
        cands = []
        if p["prim"] == "verdict" and data.get("stamp"):
            cands.append(data["stamp"].get("text") or "")
        cands.append(p["title"] or "")
        for t in cands:
            if t and not NUM.search(t) and vlen(t) <= 9:
                return t
        return None

    def assign_rhythm(self, pre):
        R = SPEC["rhythm"]
        mr = R["maxRun"]
        flex_total = max(1, sum(p["f1"] - p["f0"] for p in pre if p["prim"] in self.RH_FLEX))
        used, seq, flex_done, done_all = {}, [], 0, 0
        for k, p in enumerate(pre):
            prim, dur = p["prim"], p["f1"] - p["f0"]
            forced = None
            cands_ = self.menu.force_rhythm(p, self.RH_FORCE)  # P6-A：钉段外部插件的站点按插件 rhythm_ok 固定节奏（未钉段 / 无插件 = None，零回归）
            for fr_ in cands_ or []:  # 依次尝试插件可接受的节奏，取第一个不造成同节奏连跑超限的
                cls_ = rh_class(prim, fr_)
                t_ = 0
                for x in reversed(seq):
                    if x != cls_:
                        break
                    t_ += 1
                la_ = 0
                for q in pre[k + 1:]:
                    if rh_class(q["prim"], self.RH_FORCE.get(q["prim"])) != cls_:
                        break
                    la_ += 1
                if t_ + 1 + la_ <= mr:
                    forced = fr_
                    break
                p["menu_rhythm_block"] = f"插件可用节奏 {cands_} 都会让同节奏连跑 > {mr} 站"
            if forced:
                p.pop("menu_rhythm_block", None)
            if forced:
                r = forced
            elif prim in self.RH_FORCE:
                r = self.RH_FORCE[prim]
            else:
                opts = list(self.RH_FLEX.get(prim, ("reveal",)))
                # P5：带挂件的站也可进 solo（挂件图改作独立满屏子画面，见 p4_post）
                if "reverse" in opts and not self.slam_text(p):
                    opts.remove("reverse")

                def score(c):
                    t = 0
                    for x in reversed(seq):
                        if x != c:
                            break
                        t += 1
                    la = 0
                    for q in pre[k + 1:]:
                        if rh_class(q["prim"], self.RH_FORCE.get(q["prim"])) != c:
                            break
                        la += 1
                    sc = 100.0 if t + 1 + la > mr else 0.0
                    tgt = {"solo": R["soloMin"], "reverse": R["reverseMin"]}.get(c, 0.0)
                    sc -= 4 * max(0.0, tgt * (flex_done + dur) / flex_total - used.get(("flex", c), 0) / flex_total)
                    sc += 0.6 if seq and seq[-1] == c else 0.0
                    if c == "solo":  # P5.1：全片 solo 面板（CUE 卡模板，不含 mood / chapter 自带骨架）≤ soloMax、面板站不相邻、无图站优先保留原语自身骨架
                        if (used.get(("flex", "solo"), 0) + dur) / max(1, sum(q["f1"] - q["f0"] for q in pre)) > R["soloMax"]:  # 按全片总时长（按已排时长算会让开头几站全被拒）
                            sc += 50
                        if k and pre[k - 1].get("rhythm") == "solo" and pre[k - 1]["prim"] in self.RH_FLEX:
                            sc += 50
                        # 9:16（相机不推近、正文行太长做不了特写）里 checklist / verdict / contrast 保留骨架就没有景别跃迁 → 不加"无图保骨架"偏置
                        dense = bool(self.A.get("zone")) and prim in ("checklist", "verdict", "contrast")
                        sc += -1.0 if (p.get("exhibit") or self.seg_images.get(p["seg"]["seg_id"])) else (0.0 if dense else 1.0)
                    return sc + 0.2 * opts.index(c)

                r = min(opts, key=score)
                used[("flex", r)] = used.get(("flex", r), 0) + dur
                flex_done += dur
            seq.append(rh_class(prim, r))
            used[r] = used.get(r, 0) + dur
            done_all += dur
            p["rhythm"] = r
        self.rhythm_used = used

    def p4_post(self, k, st, p):
        """P4 站点标注：节奏 / 过场 / 章节色温 / 交互区限位；solo 子画面表、reverse 先砸字、verdict 左右交替"""
        A, S, T_ = self.A, SPEC["shot"], self.A["type"]
        d, prim = st["d"], st["prim"]
        st["rhythm"] = p.get("rhythm") or "reveal"
        st["tone"] = int(p["page"] % 2)
        if k:
            st["trans"] = p["trans"]
        Z = A.get("zone")
        if Z:
            cxs = A["safe"]["x"] + A["safe"]["w"] / 2
            st["zl"] = [round(st["rect"]["x"] + PAD + content_box(A, True)[0], 1), Z["x"] - S["zoneMargin"] - cxs]
        exh = bool(d.get("exhibit")) and prim in TEXT_PRIMS and not (st["rhythm"] == "solo" and prim in self.RH_FLEX)
        CW, CH = content_box(A, True, exh)
        t1 = st["t1"] if k else 0
        if prim == "verdict":
            d["alt"] = self._vcount % 2
            self._vcount += 1
        if st["rhythm"] == "solo" and prim in self.RH_FLEX and not p.get("menu_plugin"):  # P6-A：钉段插件站的 solo 只是节奏分类（插件自己就是单一巨型主体），不生成 solo 子画面
            if prim == "notes":
                shots = [{"f": it["f"], "big": it["value"], "small": it.get("label") or "", "num": True} for it in d.get("items") or []]
            elif prim == "checklist":
                shots = [{"f": it["f"], "big": it["text"], "small": CHECK_STAMP[it["state"]], "state": it["state"]} for it in d.get("items") or []]
            elif prim == "verdict":
                shots = [{"f": it["f"], "big": it["text"], "small": ""} for it in d.get("items") or []]
                if d.get("stamp"):
                    shots.append({"f": d["stamp"]["f"], "big": d["stamp"]["text"], "small": "", "stamp": True})
            else:
                shots = [{"f": d[k_]["f"], "big": d[k_]["value"], "small": d[k_].get("label") or "", "num": True, "side": k_[0].upper()} for k_ in ("left", "right") if d.get(k_)]
            shots.sort(key=lambda x: x["f"])
            # P5 / P5.1：挂件图 + 本段对齐但全片未上屏的图，各作为一个独立满屏子画面，插进最长空档（守有效露出 ≥ soloImgMin；contain 零裁切）
            pics = ([{k_: d["exhibit"][k_] for k_ in ("src", "size", "file")}] if d.get("exhibit") else [])
            if pics and self.asset_on and isinstance(d["exhibit"].get("badge"), dict):  # P6-A：solo 子画面里挂件图照样带同主体 Logo 角标
                rr = solo_img_rect(A, solo_geom(A, CW, CH), CW, pics[0]["size"])
                bw, bh = VA.badge_box(rr[2], rr[3], d["exhibit"]["badge"]["size"])
                pics[0]["badge"] = {"src": d["exhibit"]["badge"]["src"], "size": d["exhibit"]["badge"]["size"], "w": bw, "h": bh, "f": 0}
                self._used_srcs.add(d["exhibit"]["badge"]["src"])
            for nm_ in self.seg_images.get(st["seg"], []):
                im_ = self.image(nm_)
                if im_ and im_["src"] not in self._used_srcs and len(pics) < 3:
                    pics.append({k_: im_[k_] for k_ in ("src", "size", "file")})
                    self._used_srcs.add(im_["src"])
            need_f = S["soloImgMin"]
            for pic in pics:
                edges = [t1] + [sh["f"] for sh in shots] + [st["f1"]]
                j = max(range(len(edges) - 1), key=lambda q: edges[q + 1] - edges[q])
                gap = edges[j + 1] - edges[j]
                need_f = S["soloImgMin"] + (4 if pic.get("badge") else 0)  # P6-A：带角标的子画面多留 4 帧给角标入场（角标同样要 ≥ soloImgMin）
                if gap < need_f + 6:
                    self.warns.append(f"{st['id']}: solo 图片子画面 {pic['file']} 放不下（最长空档 {gap}f < {need_f + 6}f）")
                    continue
                fi = int(edges[j] if j == 0 else edges[j] + max(6, min(gap * 0.4, gap - need_f)))
                if pic.get("badge"):
                    pic["badge"]["f"] = fi + 4
                shots.append({"f": fi, "img": pic, "big": "", "small": ""})
                shots.sort(key=lambda x: x["f"])
            d["solo"] = shots
            G4 = solo_geom(A, CW, CH)
            vis = [fit_font(st.get("title") or "", T_["h2"], CW)] if st.get("title") else []
            for sh in shots + [{"big": st.get("title") or "", "small": st.get("sub") or ""}]:
                if sh["big"]:  # 巨型主体按实际适配字号登记（只查 ≥ minFont；不报"被缩小"）
                    p["texts"].append((sh["big"], fit_font(sh["big"], G4["big"], G4["bw"]), G4["bw"], "solo", False, False, None, None))
                    vis.append(fit_font(sh["big"], G4["big"], G4["bw"]))
                if sh.get("small"):
                    p["texts"].append((sh["small"], G4["small"], G4["bw"], "solo.small", False, False, None, None))
                    vis.append(fit_font(sh["small"], G4["small"], G4["bw"]))
            p["_stxt"] = min(vis) if vis else None  # solo 只渲染标题 + 子画面，原语原排版文字不上屏（不拖累大景字号下限）
        elif st["rhythm"] == "reverse":
            txt = self.slam_text(p)
            bw_ = CW * S["slamBox"]["land" if A["w"] > A["h"] else "port"]
            fs = fit_font(txt, T_["hero"] * 1.15, bw_)
            bd = max(5.0, fs * 0.07)
            rw, rh = text_w(txt, fs) + fs * 0.8 + 2 * bd, fs * 1.44 + 2 * bd
            f0 = int(t1 + 2)
            cues = [it["f"] for key in ("items", "rows") for it in d.get(key) or []] + [d[key]["f"] for key in ("left", "right") if d.get(key)]
            until = max(f0 + 24, min(f0 + S["slamHold"], (min(cues) - 2) if cues else 10 ** 9))
            until = int(min(until, st["f1"] - 40))
            if prim == "verdict" and d.get("stamp") and d["stamp"]["text"] == txt:
                items = d.get("items") or []
                _vt, _vih, ss, sy, voy, _ph = verdict_geom(len(items), A, CW, CH, txt)
                to = [round(CW * (0.66 if d.get("alt") else 0.55), 1), round(voy + sy, 1), round(ss, 1)]
                d["stamp"]["f"] = f0  # 定性印章提前砸（用户拍板允许）；条目数值仍按字幕 cue
            else:
                ts = T_["label"] * 1.5
                sw_l = text_w(txt, ts) + ts * 0.8 + 2 * max(5.0, ts * 0.07)
                to = [round(CW - sw_l / 2 - 16, 1), round(ts * 0.9, 1), round(ts, 1)]
                # P5.1：落点在标题行右端 → 标题宽度让出印章位（旧版长标题被印章压住）
                p["texts"] = [(x[0], x[1], (x[2] - sw_l - 32) if x[3] == "title" else x[2], *x[3:]) for x in p["texts"]]
                d["slamW"] = round(sw_l + 32, 1)
            d["slam"] = {"f": f0, "until": until, "fly": int(until + S["pull"]), "text": txt, "font": round(fs, 1),
                         "box": [round((CW - rw) / 2, 1), round((CH - rh) / 2, 1), round(rw, 1), round(rh, 1)], "to": to}
            p["texts"].append((txt, fs, 1e9, "slam", False, False, None, None))

    # ── P4：景别导演层（P1 取景 = 中景 M；每站 2~3 个子镜头 W / M / C 跳级，>shortSec 的站按句切；子镜头内保留 P1 句级微重瞄） ──
    def frame_cam(self, k, st, p):
        A, F, S, E = self.A, SPEC["frame"], SPEC["shot"], SPEC["evidence"]
        land = A["w"] > A["h"]
        zone = bool(A.get("zone"))
        r = st["rect"]
        ox, oy = r["x"] + PAD, r["y"] + PAD
        (bx, by, bw, bh), foci, els = l1_geom(st, A)
        wb = (ox + bx, oy + by, bw, bh)
        els_w = [((ox + e[0], oy + e[1], e[2], e[3]), fo) for e, fo in els]
        rc = (r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)
        t1 = st["t1"] if k else 0
        f1 = st["f1"]
        box = [round(v, 1) for v in wb]
        d, prim = st["d"], st["prim"]
        ev_like = prim in ("evidence", "burst")
        bleed = prim == "mood" and (d.get("img") or {}).get("bleed")
        pl_id = (st.get("plugin") or {}).get("id")
        full_pl = bool(pl_id and (self.menu.ext.get(pl_id) or {}).get("stage") == "fullbleed")
        fixed = ev_like or bleed or full_pl  # 证物 / 爆炸 / 出血 mood / 全屏 3D 插件：机位不平移
        solo = st.get("rhythm") == "solo" and bool(d.get("solo"))
        slam_ = d.get("slam") if st.get("rhythm") == "reverse" else None
        mf = A["minFont"]
        stxt = p.get("_stxt") or A["type"]["h2"]
        if fixed:
            z0, c0 = 1.0, rc
        else:
            tw, th_ = A["safe"]["w"] - 2 * F["margin"], A["safe"]["h"] - 2 * F["margin"]
            z0 = min(F["zMax"], max(1.0, min(tw / max(1, bw), th_ / max(1, bh)) / F["headroom"])) if land else 1.0
            c0 = (wb[0] + bw / 2, wb[1] + bh / 2) if land else (rc[0], wb[1] + bh / 2)

        def clamp(cx, cy, z):
            if fixed:
                return cx, cy
            zz = z * (1 + SPEC["camera"]["driftZoom"])
            hw = A["safe"]["w"] / 2 / zz
            hh = A["safe"]["h"] / 2 / zz
            if land:
                cx = wb[0] + bw / 2 if bw > 2 * hw else min(max(cx, wb[0] + bw - hw), wb[0] + hw)
            else:
                cx = c0[0]
            cy = wb[1] + bh / 2 if bh > 2 * hh else min(max(cy, wb[1] + bh - hh), wb[1] + hh)
            return cx, cy

        c0 = clamp(c0[0], c0[1], z0)
        z0 = round(z0, 4)
        Mshot = ("M", round(c0[0], 1), round(c0[1], 1), z0, None)
        landed = t1 - 10 + E["enterBy"][d.get("variant", "drop")] if prim == "evidence" else None
        # 证物：大景里先完整展示全貌（≥ fullViewMin，红线 4），透镜推镜站在推镜起点前 2 帧推回中景，与透镜同步；无透镜站落定即回中景
        m_at = (max(landed + E["fullViewMin"], d["push"]["at"] - 2) if d.get("push") else max(landed, t1 + 14)) if prim == "evidence" else None
        fr_list = [(q[0], (ox + q[1][0], oy + q[1][1], q[1][2], q[1][3]), q[2], q[3] if len(q) > 3 else None) for q in focus_rects(st, A, els)]
        slam_rect = None
        if slam_:
            dy_ = exhibit_dy(A) if (d.get("exhibit") and prim in TEXT_PRIMS) else 0.0
            sx_, sy_, sw_, sh_ = slam_["box"]
            slam_rect = (ox + sx_, oy + dy_ + sy_, sw_, sh_)
        upz = None
        if bleed:
            im, Mo = d["img"], SPEC["mood"]
            upz = max((A["w"] + 2 * Mo["bleedMargin"]) / im["size"][0], (A["h"] + 2 * Mo["bleedMargin"]) / im["size"][1])

        def ok_ratio(z, zp):
            return zp is None or max(z, zp) / min(z, zp) >= S["jump"] - 1e-6

        def wide(f):
            """大景：0.72~0.85，且 ≤ M / jump（保证能跳回中景）；正文字号 × z ≥ minFont（label 层豁免）；L1 覆盖 ≥ coverW。
            到站大景另按过场下沉复核：上一站 / 本站正文在过场最低点也 ≥ minFont（page dip 0.14 / 甩镜 0.06）"""
            if bleed or solo or full_pl or (not land and prim == "evidence"):  # P5.1：solo / 竖屏证物 / 全屏 3D 插件保持满屏，不拉大景缩水
                return None
            lo = max(S["wide"][0], mf / stxt)
            if f == t1 and k:
                tr = st.get("trans")
                dip = SPEC["camera"]["pageDip"] if tr == "page" else SPEC["camera"]["dip"] if tr in ("whip", "vwhip") else 0.0
                pair = min(stxt, self._pre[k - 1].get("_stxt") or stxt)
                lo = max(lo, mf / (pair * (1 - dip)) * 2 - (self._pre[k - 1].get("_zend") or 1.0))
            hi = min(S["wide"][1], z0 / S["jump"])
            cx, cy = rc if ev_like else ((wb[0] + bw / 2, wb[1] + bh / 2) if land else (rc[0], wb[1] + bh / 2))
            z = lo
            while z <= hi + 1e-6:
                if cover_at(els_w, cx, cy, z, f, A) >= S["coverW"]:
                    return ("W", round(cx, 1), round(cy, 1), round(z, 3), None)
                z += 0.01
            return None

        trects = text_rects(st, A)

        def text_ok(cand, f, fe):
            """P5.1：特写子镜头 [f, fe) 内任何正文 / 印章 / 砸屏被画框截成半截 → 否决（标题特写期淡出，不算）"""
            if cand is None:
                return False
            _c, cx_, cy_, ze, inn_ = cand
            zc = ze / inn_["iz"] if inn_ else ze
            ii = (inn_["iz"], inn_["ix"], inn_["iy"]) if (inn_ and not bleed) else None
            k_in = (1 + F["beatZoom"]) * (1 + SPEC["camera"]["driftZoom"]) * 1.01  # 呼吸推 + 漂移后仍完整
            return not cut_hits(trects, visible_local(st, A, cx_, cy_, zc, ii, slack=k_in), f + 4, fe, vis_out=visible_local(st, A, cx_, cy_, zc, ii, slack=0.98))

        def close(f, zp, rect=None, anchor="c", need=None, fe=None):
            """特写：1.6~2.2，焦点占安全区 ≥ closeFill；证物：透镜推镜站不叠、中景全貌 ≥ fullViewMin 后才推。
            9:16（有交互区）：相机不动（保持中景），改为"内容盒内特写"——站点内容在自身内容盒（右缘 ≤ 交互区左缘）里裁切放大，返回 inner"""
            if prim == "evidence" and (d.get("push") or f < m_at + E["fullViewMin"]):
                return None
            if prim == "burst":
                return None
            if bleed:  # P5.1：出血 mood 各画幅都只推照片层（压图标题不动，不再被特写截断）
                z = max(S["close"][0], (zp or 1) * S["jump"] / z0)
                if z > S["close"][1] or upz * z > SPEC["mood"]["maxUpscale"]:
                    return None
                return ("C", Mshot[1], Mshot[2], round(z0 * z, 3), {"iz": round(z, 3), "ix": 0.0, "iy": 0.0})
            if rect is None:  # 对准当前口播的焦点（刚揭晓 / 正在点亮的那一个）；放不下就退到上一个已揭晓的焦点
                cands = [(x[1], x[2], x[3]) for x in sorted([x for x in fr_list if x[0] <= f + 6], key=lambda x: -x[0])]
                if solo:  # solo：屏上只有当前子画面，不能退到已切走的旧主体
                    cands = cands[:1]
                elif prim == "evidence" and d.get("spot"):
                    if not any(sp_["f"] <= f + 6 and sp_["to"] - f >= 18 for sp_ in d["spot"]):
                        return None
                    cands = cands[:1]
            else:
                cands = [(rect, anchor, need)]
            fe = fe if fe is not None else f1
            dims = content_box(A, True) if zone else (A["safe"]["w"], A["safe"]["h"])
            for rect, anchor, need in cands:
                z_lo = (zp or 0) * S["jump"] / (z0 if zone else 1)
                cs = close_shot(rect, anchor, A, z_lo, dims if zone else None, need)
                if not cs:
                    continue
                cx, cy, z, occ = cs
                frac = max(rect[2] / dims[0], rect[3] / dims[1], 1e-6)
                zmin = max(S["close"][0], S["closeFill"] / frac, z_lo)
                zs = [z] + [zz_ for zz_ in (z - 0.06 * i for i in range(1, 12)) if zz_ >= zmin - 1e-6]
                for zt in zs:
                    hv, wv = dims[1] / zt, dims[0] / zt
                    dys = [0.0] + [s_ * 8.0 * i for i in range(1, int(hv * 0.34 / 8) + 1) for s_ in (1, -1)]
                    dxs = [0.0] if anchor == "l" else [0.0] + [s_ * 12.0 * i for i in range(1, int(wv * 0.2 / 12) + 1) for s_ in (1, -1)]
                    for dx in dxs:
                        for dy in dys:
                            px, py = cx + dx, cy + dy
                            crop_ok = anchor == "c" and prim in ("evidence", "mood", "notes", "bars")  # 图片 / 卡片面板允许裁切推近（卡内文字另由 text_ok 把关）
                            if not crop_ok and not (rect[0] >= px - wv / 2 - 1 and rect[0] + min(rect[2], need or rect[2]) <= px + wv / 2 + 1 and rect[1] >= py - hv / 2 - 1 and rect[1] + rect[3] <= py + hv / 2 + 1):
                                continue  # 焦点本身必须完整入画
                            if zone:
                                cand = ("C", Mshot[1], Mshot[2], round(z0 * zt, 3), {"iz": round(zt, 3), "ix": round(px - ox, 1), "iy": round(py - oy, 1)})
                            elif cover_at(els_w, px, py, zt, f, A) < SPEC["frameGate"]["coverMin"] + 0.02:
                                continue
                            else:
                                cand = ("C", round(px, 1), round(py, 1), round(zt, 3), None)
                            if text_ok(cand, f, fe):
                                last_try[0] = rect
                                last_occ[0] = occ * zt / z
                                return cand
            return None

        last_c, last_try, last_occ = [None], [None], [1.0]

        # ── 子镜头边界：solo 子画面 / reverse 退回 / 证物落定 / 爆炸聚拢（强制）+ 焦点 cue + 字幕句首 ──
        lines = sorted({jround(float(ln["start"]) * FPS) for ln in p["T"].lines})
        lo_b, hi_b = t1 + 12, f1 - S["tail"]
        forced = set()
        if solo:
            forced |= {sh["f"] for sh in d["solo"]}
        if slam_:
            forced.add(slam_["until"])
        if prim == "evidence":
            forced.add(m_at)
            if d.get("spot"):
                forced |= {sp_["f"] for sp_ in d["spot"]}
        if prim == "burst":
            forced.add(d["gather"])
        cues = {x[0] for x in fr_list}
        # 节拍网格：子镜头 ≈ paceSec（2.0s 采样每次都落在"下一个镜头"），网格点就近吸附到 ±snapSec 内的焦点 cue / 字幕句首；
        # 强制边界（solo 子画面 / reverse 退回 / 证物落定 / 爆炸聚拢）优先，网格从它重新起算
        pace, snap, minF = S["paceSec"] * FPS, S["snapSec"] * FPS, S["minSec"] * FPS
        soft = sorted(x for x in cues | set(lines) if lo_b <= x <= hi_b)
        fq = sorted(x for x in forced if lo_b <= x <= hi_b)
        picked, cur = [], t1
        while True:
            tgt = cur + pace
            nf = [x for x in fq if x > cur + 11]
            if nf and nf[0] <= tgt + snap:
                c_ = nf[0]
                if c_ - cur < minF and picked and picked[-1] not in forced:
                    picked[-1] = c_
                else:
                    picked.append(c_)
                cur = c_
                continue
            if tgt > hi_b:
                break
            near = [x for x in soft if abs(x - tgt) <= snap and x - cur >= minF]
            c_ = min(near, key=lambda x: abs(x - tgt)) if near else int(round(tgt))
            picked.append(c_)
            cur = c_
        if prim == "evidence" and d.get("push"):  # 透镜推镜进行中不切相机（不叠特写、不打断推镜）
            picked = [c for c in picked if not (d["push"]["at"] - 2 < c < d["push"]["release"] + E["releaseDur"])]
        if slam_:  # reverse 砸屏停留期间不切别的子镜头（砸屏本身就是主体；否则竖屏盒内特写会把巨型印章裁掉）
            picked = [c for c in picked if c >= slam_["until"]]
        # ── 景别序列 ──
        if slam_ and not zone:
            sh0 = close(t1, None, slam_rect, "c", fe=slam_["until"])
            if sh0:  # 砸章冲击过冲（1.9× → 1×）不出特写画框
                d["slam"]["maxSc"] = round(max(1.0, 0.97 / max(0.1, last_occ[0])), 3)
            else:
                sh0 = wide(t1)
        elif bleed:
            sh0 = None
        else:
            sh0 = wide(t1)
        shots = [(t1,) + (sh0 or Mshot)]
        for bi, b in enumerate(picked):
            fe_ = picked[bi + 1] if bi + 1 < len(picked) else f1
            pc, pz = shots[-1][1], shots[-1][4]
            if solo:  # 子画面硬切 + 大景 ↔ 巨型主体特写直跳（猫学长式），中景兜底
                order = {"W": ["C", "M"], "M": ["C", "W"], "C": ["W", "M"]}[pc]
            elif slam_ and b == slam_["until"]:
                order = ["M", "W"]
            elif (prim == "evidence" and b == m_at) or (prim == "burst" and b == d["gather"]):
                order = ["M"]
            elif prim == "evidence" and b < m_at:  # 落定前：大景 / 中景都是完整全貌（红线 4），只在二者间切
                order = ["M", "W"] if pc == "W" else ["W", "M"]
            else:  # 优先 大景 ↔ 特写 直跳（2.5× 落差），中景作兜底
                order = {"W": ["C", "M"], "M": ["C", "W"], "C": ["W", "M"]}[pc]
            for c in order:
                cand = Mshot if c == "M" else wide(b) if c == "W" else close(b, pz, fe=fe_)
                if cand and cand[0] != pc and ok_ratio(cand[3], pz):
                    shots.append((b,) + cand)
                    if cand[0] == "C":
                        last_c[0] = last_try[0]  # 下一个特写换一个焦点（轮切不同条目）
                    break

        j = 1
        while j < len(shots):
            if shots[j][1] == "C":
                fe_real = shots[j + 1][0] if j + 1 < len(shots) else f1
                if not text_ok(shots[j][1:], shots[j][0], fe_real):
                    del shots[j]
                    continue
            j += 1

        def cut_of(j, cls, pc):
            if solo:
                return 0
            if cls == "C":
                return 0 if (k + j) % 2 else S["push"]
            if cls == "W":
                return 0
            return S["pull"] if pc == "C" else S["push"]

        keys = []
        bw_c, bh_c = content_box(A, True)
        for j, (fa, cls, cx, cy, ze, inn) in enumerate(shots):
            z = round(ze / inn["iz"], 4) if inn else ze  # 9:16 内容盒内特写：相机保持中景，放大量记在 iz
            kk = {"f": int(fa), "cx": cx, "cy": cy, "z": z, "shot": cls}
            if zone or bleed:  # 9:16 内容盒内放大 / 出血 mood 照片层推近：iz 写进所有 key
                kk.update(inn or {"iz": 1.0, "ix": round(bw_c / 2, 1), "iy": round(bh_c / 2, 1)})
            if j:
                kk["cut"] = cut_of(j, cls, shots[j - 1][1])
            keys.append(kk)
            inner = {q: kk[q] for q in ("iz", "ix", "iy")} if (zone or bleed) else {}
            nxt = self._pre[k + 1]["t1"] if k + 1 < len(self._pre) else f1 + 4
            fb = shots[j + 1][0] if j + 1 < len(shots) else max(f1 + 4, nxt)  # P5：末子镜头空档量到下一站到站（过场不计视觉事件，与 G-BEAT 同口径）
            lo, hi = fa + max(F["beatMinSep"], kk.get("cut", 0) + 4), min(fb - F["beatDur"] - 4, f1 - 12)
            raw = [(f_, (ox + x_, oy + y_)) for f_, x_, y_ in foci] + [(l_, None) for l_ in lines]
            raw = sorted([c for c in raw if lo <= c[0] <= hi], key=lambda c: (c[0], c[1] is None))
            beats = []
            for f_, foc in raw:
                if beats and f_ - beats[-1][0] < F["beatMinSep"]:
                    if foc is not None and beats[-1][1] is None:
                        beats[-1] = (f_, foc)
                    continue
                beats.append((f_, foc))
            gap = F["beatGapSec"] * FPS
            while True:  # 子镜头内填空：任意两次事件间隔 ≤ beatGapSec
                edges = [fa] + [b_[0] for b_ in beats] + [fb]
                wq = max(range(len(edges) - 1), key=lambda q: edges[q + 1] - edges[q])
                if edges[wq + 1] - edges[wq] <= gap:
                    break
                mid = (edges[wq] + edges[wq + 1]) // 2
                if not (lo <= mid <= hi):
                    break
                beats.append((mid, None))
                beats.sort(key=lambda b_: b_[0])
            for q, (f_, foc) in enumerate(beats):
                zz = z * (1 + F["beatZoom"] * (1 if q % 2 == 0 else 0))
                if cls == "M" and not fixed:
                    if foc is not None:
                        tx, ty = cx + (foc[0] - cx) * F["beatShift"], cy + (foc[1] - cy) * F["beatShift"]
                    else:
                        sg = 1 if q % 2 == 0 else -1
                        tx, ty = cx + sg * F["beatAlt"][0] * bw, cy - sg * F["beatAlt"][1] * bh
                    tx, ty = clamp(tx, ty, zz)
                else:
                    tx, ty = cx, cy
                keys.append({"f": int(f_), "cx": round(tx, 1), "cy": round(ty, 1), "z": round(zz, 4), **inner})
        p["_zend"] = shots[-1][4] / (shots[-1][5]["iz"] if shots[-1][5] else 1)
        return {"keys": keys, "box": box, "seq": " ".join(f"{s_[1]}{s_[4]:.2f}" for s_ in shots)}

    # ── P1：素材利用率 + L0 素材墙 ──
    def asset_stats(self, stations):
        s2f = {v["src"]: v["file"] for v in self._imgcache.values() if v}
        if self.asset_on:  # P6-A：角标 / 插件 expo 声明的图也算 L1 上屏
            names = self.clip_names()
            got = {s2f[x] for x in self.all_srcs(stations, plugins=True) if x in s2f}
            l1 = [n for n in names if n in got]
            return {"clips": len(names), "l1": len(l1), "ratio": round(len(l1) / max(1, len(names)), 3), "unused": [n for n in names if n not in l1], "l1_files": l1}
        l1 = []
        for s in stations:
            d = s["d"]
            for im in (d.get("imgs") or []) + [x for x in (d.get("img"), d.get("exhibit")) if x]:
                if s2f.get(im["src"]):
                    l1.append(s2f[im["src"]])
        names = self.clip_names()
        l1 = [n for n in names if n in set(l1)]
        return {"clips": len(names), "l1": len(l1), "ratio": round(len(l1) / max(1, len(names)), 3), "unused": [n for n in names if n not in l1]}

    def wall_pools(self, stations, assets):
        n = stations[-1]["page"] + 1
        base = [[] for _ in range(n)]
        for s in stations:
            d = s["d"]
            for im in (d.get("imgs") or []) + [x for x in (d.get("img"), d.get("exhibit")) if x]:
                base[s["page"]].append(im["src"])
        seg_page = {s["seg"]: s["page"] for s in stations}
        assets["wall_only"] = []
        for name in assets["unused"]:
            segs = [sid for sid, ns in self.seg_images.items() if name in ns]
            im = self.image(name)
            if im and segs and segs[0] in seg_page:
                base[seg_page[segs[0]]].append(im["src"])
                assets["wall_only"].append(name)
        base = [list(dict.fromkeys(p)) for p in base]
        pools = [list(p) for p in base]
        mp = SPEC["backdrop"]["minPool"]
        for i in range(n):
            j = 1
            while len(pools[i]) < mp and j < n:
                for q in (i - j, i + j):
                    if 0 <= q < n:
                        pools[i] += [x for x in base[q] if x not in pools[i]]
                j += 1
        return pools

    def build(self, k, p):
        sid = p["seg"]["seg_id"]
        ctx = {"id": sid, "T": p["T"], "t1": p["t1"] if k else 6, "f1": p["f1"]}
        data = p["C"][p["prim"]]
        ex = bool(data.get("_explicit"))
        st = {"id": f"st_{k + 1:02d}", "seg": sid, "prim": p["prim"], "f0": p["f0"], "f1": p["f1"], "t0": p["t0"], "t1": p["t1"],
              "page": p["page"], "pageTurn": p["pageTurn"], "rect": p["rect"], "title": p["title"], "kicker": p["kicker"], "sub": p["sub"], "d": {}}
        p["texts"] = []  # (text, base, box_w, slot, check_numbers, explicit, src, expr)
        A = self.A
        exh_d = p.get("exhibit") if p["prim"] in TEXT_PRIMS else None
        exh = None if (p.get("rhythm") == "solo" and p["prim"] in self.RH_FLEX) else exh_d  # solo 站：挂件图是子画面，文字区不让位
        CW, CH = content_box(A, True, bool(exh))
        CWf, _ = content_box(A, False, bool(exh))
        T_ = A["type"]
        head = lambda reserve=True: p["texts"].append((p["title"], T_["h2"], content_box(A, reserve, bool(exh))[0], "title", True, True, None, None))  # noqa: E731
        if exh_d:
            st["d"]["exhibit"] = {"src": exh_d["src"], "size": exh_d["size"], "dark": exh_d["dark"], "f": int(max(0, ctx["t1"] - 8)), "file": exh_d["file"]}
            lg = self.logo_for(sid, exh_d, p["u"]) if self.asset_on else None
            if lg:  # P6-A：挂件实拍图 + 同主体 Logo 角标（成对展示，不另占版面）
                spx = SPEC["evidence"]["sheetPad"]
                er = exhibit_rect(A, exh_d["size"])
                bw, bh = VA.badge_box(er[2] - 2 * spx, er[3] - 2 * spx, lg["size"])
                st["d"]["exhibit"]["badge"] = {"src": lg["src"], "size": lg["size"], "w": bw, "h": bh, "f": int(st["d"]["exhibit"]["f"] + SPEC["exhibit"]["enter"] + VA.AS["badge"]["delay"])}
                self.asset_log["badges"].append(f"{lg['file'][:12]}→挂件{exh_d['file'][:12]}")
        lastf = [ctx["t1"] - 4 - 8]

        def fr(cue, label, fb_step=24, explicit=ex):
            fb = max(lastf[0] + 8, ctx["t1"] + 6)
            f = self.frame_for(ctx, cue, fb, label, explicit)
            f = max(f, lastf[0] + 8)
            lastf[0] = f
            return f

        prim, d = p["prim"], st["d"]
        if prim == "chapter":
            p["texts"] += [(p["title"], T_["hero"] * 1.1, CW - 112, "title", True, True, None, None), (p["sub"], T_["body"] * 1.2, CW - 112, "sub", True, True, None, None)]
            if data.get("stamp"):
                d["stamp"] = {"f": fr(data["stamp"].get("cue"), "印章"), "text": data["stamp"]["text"]}
                p["texts"].append((d["stamp"]["text"], T_["h2"], CW, "stamp", True, ex, None, None))
        elif prim == "notes":
            head()
            items = data["items"][:6]
            n = max(1, len(items))
            cols, rows, _g, _y0, cw, ch = notes_geom(n, A, CW, CH)
            room = (ch - 54 - 26 - T_["label"] * 1.6 - T_["body"] * 1.1 * 1.2 - 8) / 1.05  # 数字与标签纵向不重叠（与 Prims.tsx 同式）
            vbase = min(T_["num"] * 1.5, ch * 0.42, room)
            d["items"] = []
            for it in items:
                f = fr((it.get("cue"), it.get("value")), it.get("value", ""))
                d["items"].append({"f": f, "value": it["value"], "label": it.get("label") or ""})
                p["texts"] += [(it["value"], vbase, cw - 56, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr")),
                               (it.get("label") or "", T_["body"] * 1.1, cw - 56, "label", True, False, None, None)]
            if ch < T_["num"] * 0.9 + T_["body"] * 1.2 + 40 or room < T_["num"] * 0.6:
                self.errors.append(f"{sid}: notes {n} 条在 {self.aspect} 放不下（卡高 {ch:.0f}px，数字可用高 {room:.0f}px）")
        elif prim == "contrast":
            head()
            side = A["w"] > A["h"]
            pw = (CW - 48) / 2 if side else CW
            L, R = data["left"], data["right"]
            d["left"] = {"f": fr((L.get("cue"), L.get("value")), "表象"), "label": L.get("label") or "表面", "value": L["value"]}
            d["right"] = {"f": fr((R.get("cue"), R.get("value")), "真相"), "label": R.get("label") or "真相", "value": R["value"]}
            _cg = contrast_geom(A, CW, CH)
            pw, _ph, _vc, _row = _cg["pw"], _cg["ph"], _cg["vcap"], _cg["row"]
            _vw, _lw = (pw * 0.52 - 32, pw * 0.44 - 32) if _row else (pw - 64, pw - 64)
            _bases = ((min(T_["num"] * 1.35, _ph * 0.5), min(T_["num"] * 1.55, _ph * 0.55)) if _row
                      else (min(T_["num"] * 1.35, _ph * 0.34, _vc), min(T_["num"] * 1.55, _ph * 0.38, _vc)))
            for it, base in ((L, _bases[0]), (R, _bases[1])):
                p["texts"] += [(it["value"], base, _vw, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr")),
                               (it.get("label") or "", T_["body"] * 1.15, _lw, "label", True, False, None, None)]
        elif prim == "bars":
            head()
            d["rows"] = []
            _brows = []
            for it in data["rows"][:3]:
                m = NUM.search(it["value"])
                d["rows"].append({"f": fr((it.get("cue"), it.get("value")), it["value"]), "label": it.get("label") or "", "value": it["value"], "num": float(m.group(0)) if m else 0.0})
                _brows.append(it)
            _bg = bars_geom(len(_brows), A, CW, CH, [x["value"] for x in _brows], [x.get("label") or "" for x in _brows])
            for it in _brows:  # 计数器 / 标签全组同一字号（与前端一致），按实际渲染字号过门禁
                p["texts"] += [(it.get("label") or "", _bg["lf"], 1e9, "label", True, False, None, None),
                               (it["value"], _bg["cf"], 1e9, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr"))]
            if _brows and _bg["tubeH"] < 110:
                self.errors.append(f"{sid}: bars 量能管在 {self.aspect} 放不下（管高 {_bg['tubeH']:.0f}px）")
            if data.get("diff"):
                df = data["diff"]
                d["diff"] = {"f": fr(df.get("cue"), "差额"), "value": df["value"]}
                p["texts"].append((df["value"], T_["body"] * 1.1, CW * 0.6, "diff", True, True, df.get("src"), df.get("expr")))
        elif prim == "verdict":
            fit_n = max(1, int((CH * 0.72 - (60 + T_["label"] * 1.5 + T_["h2"] * 1.4)) // verdict_floor(A)))
            src_items = data.get("items", [])[:3]
            over = len(src_items) > fit_n
            if over:  # P5.1：同一 narrative 换画幅不再编译失败——放不下就整站改 solo（一次一条满屏，条目一个不丢）
                self.warns.append(f"{sid}: verdict {len(src_items)} 条在 {self.aspect} 只放得下 {fit_n} 条 → 本站改 solo 逐条满屏")
                p["rhythm"] = "solo"
            d["items"] = [{"f": fr(it.get("cue") or it.get("text"), it.get("text", "")[:8]), "text": it["text"]} for it in src_items]
            st["kicker"] = st["kicker"] or "结案"
            p["texts"].append((p["title"], T_["h2"], CW - 80, "title", True, True, None, None))
            p["texts"] += [(it["text"], T_["h2"], CW - 174, "item", True, ex, None, None) for it in d["items"]]
            if data.get("stamp"):
                d["stamp"] = {"f": fr(data["stamp"].get("cue"), "印章"), "text": data["stamp"]["text"]}
                p["texts"].append((d["stamp"]["text"], T_["h1"] * 0.85, CW * 0.72, "stamp", True, True, None, None))
            need = 60 + T_["label"] * 1.5 + T_["h2"] * 1.4 + len(d["items"]) * verdict_floor(A)
            if need > CH * 0.72 and p.get("rhythm") != "solo":
                self.errors.append(f"{sid}: verdict {len(d['items'])} 条在 {self.aspect} 放不下")
        elif prim == "checklist":
            head()
            items = data["items"][:5]
            n = max(1, len(items))
            _y0, _g, row_h, _u, _oy, _hw, sw_, _tx, tw_ = check_geom(n, A, CW, CH)
            tbase = min(T_["body"] * 1.5, row_h * 0.34)
            d["items"] = []
            for it in items:
                txt = it["text"]
                state = it.get("state") or ("go" if GO_W.search(txt) else "stop" if STOP_W.search(txt) else "warn" if COND_W.search(txt) else "info")
                d["items"].append({"f": fr(it.get("cue") or txt, txt[:8]), "text": txt, "state": state})
                p["texts"].append((txt, tbase, tw_, "item", True, ex, None, None))
                p["texts"].append((CHECK_STAMP[state], min(T_["h2"], row_h * 0.3), sw_ - 24, "stamp", False, False, None, None))
            if row_h < T_["body"] * 1.4:
                self.errors.append(f"{sid}: checklist {n} 条在 {self.aspect} 放不下（行高 {row_h:.0f}px）")
        elif prim == "flow":
            head()
            items = data["items"][:5]
            n = max(1, len(items))
            _fg = flow_geom3(n, A, CW, CH)
            rh = _fg["rh"]
            d["items"] = [{"f": fr(it.get("cue") or it["text"], it["text"][:8]), "text": it["text"]} for it in items]
            p["texts"] += [(it["text"], min(T_["body"] * 1.25, rh * 0.36), _fg["tw"], "node", True, ex, None, None) for it in items]
            if n < 2:
                self.errors.append(f"{sid}: flow 至少 2 个节点")
            if rh < T_["body"] * 1.5:
                self.errors.append(f"{sid}: flow {n} 个节点在 {self.aspect} 放不下（行高 {rh:.0f}px）")
        elif prim == "burst":
            head(False)
            B = SPEC["burst"]
            d["imgs"] = [{k_: im[k_] for k_ in ("src", "size", "dark")} for im in data["imgs"][:6]]
            d["core"] = int(data.get("core", 0))
            if data.get("preview"):
                d["preview"] = True
                self.warns.append(f"{sid}: burst 开场预告蒙太奇用了后文 {len(d['imgs']) - 1} 张证物（C 级豁免实体绑定），聚拢定格本段图")
            boom = ctx["t1"] + B["boomDelay"]
            g = self.frame_for(ctx, data.get("gather_cue"), p["f1"] - B["gatherDur"] - SPEC["evidence"]["fullViewMin"] - 14, "聚拢", ex) if data.get("gather_cue") else p["f1"] - 60
            g = max(g, boom + B["minScatter"])
            g = min(g, p["f1"] - B["gatherDur"] - SPEC["evidence"]["fullViewMin"] - 4)
            d["boom"], d["gather"] = int(boom), int(g)
            if g < boom + B["minScatter"]:
                self.errors.append(f"{sid}: burst 段太短（散开 {g - boom}f < {B['minScatter']}f 或聚拢后全貌不足 {SPEC['evidence']['fullViewMin']}f）")
            if len(d["imgs"]) < 3:
                self.errors.append(f"{sid}: burst 至少 3 张图")
        elif prim == "mood":
            im, M = data["img"], SPEC["mood"]
            stem = Path(im["file"]).stem
            cov = max((A["w"] + 2 * M["bleedMargin"]) / im["size"][0], (A["h"] + 2 * M["bleedMargin"]) / im["size"][1])
            bleed = bool(BLEED_OK.search(stem)) and not INFO_W.search(stem) and cov <= M["maxUpscale"]
            if BLEED_OK.search(stem) and not bleed:
                why = "命中信息图关键词" if INFO_W.search(stem) else f"需放大 {cov:.2f}× > {M['maxUpscale']}"
                self.warns.append(f"{sid}: mood {im['file']} 未全屏出血（{why}），退回原图比例图框")
            elif bleed and cov > M["softUpscale"]:
                self.warns.append(f"{sid}: mood {im['file']} 全屏需放大 {cov:.2f}×（> {M['softUpscale']}，画面会偏软，建议换 ≥{int((A['w'] + 2 * M['bleedMargin']) / M['softUpscale'])}px 宽的原图）")
            d["img"] = {"src": im["src"], "size": im["size"], "dark": im["dark"], "bleed": bleed}
            tw = CWf * 0.8 if bleed else contain_in((0, 0, CWf, CH), im["size"])[2] - 64
            p["texts"] += [(p["title"], T_["h1"], tw, "title", True, True, None, None), (p["sub"], T_["body"] * 1.1, tw, "sub", True, True, None, None)]
        elif prim == "evidence":
            imgs = data["imgs"]
            fs = None
            if self.asset_on:
                imgs, fs = self.spot_order(ctx, imgs)
            if ev_side(A, len(imgs)):
                p["texts"].append((p["title"], T_["h2"], CWf * EV_SIDE - 30, "title", True, True, None, None))
            else:
                head(False)
            d["imgs"] = [dict({k_: im[k_] for k_ in ("src", "size", "dark", "keep")}, **({"cap": im["cap"], "ent": im.get("ent", "")} if self.asset_on and im.get("cap") else {})) for im in imgs]
            st["kicker"] = st["kicker"] or "证物"
            marks = []
            for m in data.get("marks_decl") or []:
                b = m.get("box")
                if not (isinstance(b, list) and len(b) == 4 and min(b) >= 0 and b[0] + b[2] <= 1.0001 and b[1] + b[3] <= 1.0001 and b[2] > 0.004 and b[3] > 0.004):
                    self.errors.append(f"{sid}: marks box 非法 {b}")
                    continue
                mk = {"f": fr(m.get("cue"), m.get("cue") or "标注", explicit=True), "box": [round(float(v), 4) for v in b]}
                if m.get("focus"):
                    mk["focus"] = m["focus"]
                marks.append(mk)
            E = SPEC["evidence"]
            if not ev_side(A, len(imgs)) and len(imgs) == 1 and p["C"].get("notes"):
                aw, ah = evidence_area(A, 1)[2:]
                inner = contain_img((E["sheetPad"], 0, aw - 2 * E["sheetPad"], ah - 2 * E["sheetPad"]), imgs[0], True)
                room = ah - (inner[3] + 2 * E["sheetPad"]) - 36
                nh = T_["num"] * 0.82 * 1.1 + T_["body"] * 1.3 + 40
                n_fit = max(0, int((room + 20) // (nh + 20)))
                d["notes"] = []
                lastf[0] = ctx["t1"] - 12  # 数字便签与荧光笔各自按口播排帧（同一个数字可以同帧：划线 + 落座）
                for it in p["C"]["notes"]["items"][: min(3, n_fit)]:
                    d["notes"].append({"f": fr((it.get("cue"), it.get("value")), it.get("value", "")), "value": it["value"], "label": it.get("label") or ""})
                    p["texts"] += [(it["value"], T_["num"] * 0.82, CW - 64, "value", True, it.get("_src") != "srt", it.get("src"), it.get("expr")),
                                   (it.get("label") or "", T_["body"], CW * 0.55, "label", True, False, None, None)]
                if not d["notes"]:
                    d.pop("notes")
            ev_list = self._ev_hist
            want_v = p["u"].get("variant")
            if want_v and want_v not in EV_VARIANTS:
                self.errors.append(f"{sid}: evidence variant「{want_v}」不存在（{EV_VARIANTS}）")
                want_v = None
            d["variant"] = want_v or min(EV_VARIANTS, key=lambda v: (v == (ev_list[-1] if ev_list else None), self._ev_last.get(v, -1), EV_VARIANTS.index(v)))
            self._ev_last[d["variant"]] = len(ev_list)
            ev_list.append(d["variant"])
            if marks:
                d["marks"] = marks[:4]
                landed = ctx["t1"] - 10 + E["enterBy"][d["variant"]]
                at = max(marks[0]["f"], landed + E["fullViewMin"])
                rel = p["f1"] - E["releaseBefore"]
                if rel - at >= 24:
                    d["push"] = {"at": at, "release": rel}
                else:
                    self.warns.append(f"{sid}: 证物段太短，只划荧光笔不推镜（{rel - at}f < 24f）")
            if self.asset_on:
                self.dress_evidence(sid, ctx, d, imgs, fs, p["f1"])
        return st

    def events(self, stations):
        """P5-A 句级音效：按 8 个材质槽位发事件 {f, slot, v?（变体）, w?（权重）}——具体文件 / 增益 / hit_ms / 备选轮换 / 限频
        由 assets/sfx/sfx_map.json + v2_audio.sfx_schedule 决定（可手改换素材，不必重编译）。impacts = 震屏帧 = BGM 冲击压音点。"""
        cand, impacts = [], []

        def add(f, slot, pr, w=1.0, v=None):
            cand.append((int(f), slot, pr, w, v))

        for s in stations:
            d, prim = s["d"], s["prim"]
            if s["t0"] > 0:
                tr = s.get("trans") or ("page" if s["pageTurn"] else "whip")
                mid = (s["t0"] + s["t1"]) // 2
                if tr == "page":
                    add(mid, "paper_flip", 2)
                elif tr == "zoom":
                    add(mid, "burst_boom", 2, 0.5)
                elif tr == "flash":
                    add(mid, "flash_snap", 2)
                else:
                    add(mid, "whoosh_deep", 1)
            ov = self.menu.ev_override.get(s["id"]) if s.get("plugin") else None
            if ov is not None:  # P6-0：插件自带句级音效 / 冲击帧（Plugin.events / impacts），整站替换降级原语的
                for e_ in ov[0]:
                    add(e_["f"], e_["slot"], e_.get("pr", 2), e_.get("w", 1.0), e_.get("v"))
                impacts += [int(x) for x in ov[1]]
                continue
            if prim == "chapter":
                add(s["t1"] + 6, "paper_flip", 1, 0.7)
            solo = bool(d.get("solo"))
            if solo:
                for sh in d["solo"]:
                    add(sh["f"], "flash_snap", 2)
            else:
                items = d.get("items") or []
                for j, it in enumerate(items):
                    if prim == "flow":
                        add(it["f"], "tech_pulse", 1, 1.0, "reveal" if j == len(items) - 1 and len(items) > 1 else None)
                    elif prim == "checklist":
                        add(it["f"], "stamp_slam", 2, 0.8, "light")
                    elif prim == "verdict":
                        add(it["f"], "marker_wipe", 1)
                    else:
                        add(it["f"], "mech_tick", 1)
                if d.get("left"):
                    add(d["left"]["f"], "mech_tick", 1)
            for r in d.get("rows") or []:
                add(r["f"], "tech_pulse", 1)
            if d.get("right"):
                add(d["right"]["f"], "stamp_slam", 3)
                impacts.append(d["right"]["f"])
            if d.get("diff"):
                add(d["diff"]["f"], "tech_pulse", 2, 1.0, "reveal")
            if d.get("stamp"):
                add(d["stamp"]["f"], "stamp_slam", 3)
                impacts.append(d["stamp"]["f"])
            if d.get("slam"):  # P4 reverse：到站先砸
                add(d["slam"]["f"], "stamp_slam", 4)
                impacts.append(d["slam"]["f"])
            if d.get("push"):
                add(d["push"]["at"], "whoosh_deep", 2, 0.5)
            for m in d.get("marks") or []:
                add(m["f"], "marker_wipe", 1)
            if prim == "burst":
                add(d["boom"], "burst_boom", 4)
                add(d["gather"], "whoosh_deep", 3)
                add(d["gather"] + SPEC["burst"]["gatherDur"], "burst_boom", 3, 0.7)
                impacts += [d["boom"], d["gather"] + SPEC["burst"]["gatherDur"]]
        cd = SPEC["sfx"]["cooldown"]
        acc = []
        for f, slot, pr, w, v in sorted(cand, key=lambda x: (-x[2], x[0])):
            if all(abs(f - x["f"]) >= cd for x in acc):
                e = {"f": int(f), "slot": slot}
                if w != 1.0:
                    e["w"] = w
                if v:
                    e["v"] = v
                acc.append(e)
        return sorted(set(impacts)), sorted(acc, key=lambda x: x["f"])

    def gates(self, plan, pre):
        A, st, total = self.A, plan["stations"], plan["durationInFrames"]
        mf = A["minFont"]
        # 1 时间轴闭合
        cur = 0
        for s in st:
            if s["f0"] != cur or s["f1"] <= s["f0"]:
                self.errors.append(f"{s['id']}: 时间轴不闭合 f0={s['f0']} 期望 {cur}")
            cur = s["f1"]
        if cur != total:
            self.errors.append(f"时间轴末端 {cur} ≠ 总帧数 {total}")
        # 2 字号 / 放得下 / 数字
        smin = {}
        for p, s in zip(pre, st):
            fonts = [A["type"]["label"]]
            for (txt, base, box, slot, chk, explicit, src, expr) in p["texts"]:
                if not txt:
                    continue
                ff = fit_font(txt, base, box)
                fonts.append(ff)
                if ff < mf:
                    self.errors.append(f"{s['id']} {s['prim']}.{slot}「{txt}」放不下：需缩到 {ff:.0f}px < {mf}px（{self.aspect}）")
                elif ff < base * 0.7:
                    self.warns.append(f"{s['id']} {s['prim']}.{slot}「{txt}」被缩到 {ff:.0f}px（基准 {base:.0f}）")
                if chk:
                    self.check_numbers(s["id"], slot, txt, p["T"], explicit, src, expr)
            smin[s["id"]] = min(fonts)
        # 3 运镜过程中的低字号帧
        cam = SPEC["camera"]
        for k in range(1, len(st)):
            s, prev = st[k], st[k - 1]
            Tn = max(1, s["t1"] - s["t0"])
            dip = cam["pageDip"] if s["pageTurn"] else cam["dip"]
            m = min(smin[s["id"]], smin[prev["id"]])
            low = sum(1 for i in range(Tn) if m * (1 - dip * math.sin(math.pi * i / Tn)) < mf)
            if low > cam["maxLowFontFrames"]:
                self.errors.append(f"{s['id']}: 过场 {low} 帧字号低于 {mf}px（上限 {cam['maxLowFontFrames']}）")
        # 4 WebGL 画布并发
        mt = SPEC["mount"]
        lens = [(s["f0"] - mt["pre"], s["f1"] + mt["post"]) for s in st if s["prim"] == "evidence" and s["d"].get("marks")]
        peak = 0
        for a, _ in lens:
            peak = max(peak, sum(1 for x, y in lens if x <= a <= y))
        self.canvas_peak = peak
        if peak > SPEC["maxCanvas"]:
            self.errors.append(f"同帧 WebGL 画布 {peak} > {SPEC['maxCanvas']}")
        # 5 交互区（竖屏右侧点赞评论区）+ 红线 4
        Z = A.get("zone")
        E = SPEC["evidence"]
        if Z:
            zr = (Z["x"], Z["y"], Z["w"], Z["h"])
            tx_right = A["safe"]["x"] + PAD + content_box(A, True)[0]
            if tx_right > Z["x"]:
                self.errors.append(f"spec: 文字区右缘 {tx_right} 侵入交互区 {Z['x']}")
        for s in st:
            d = s["d"]
            if s["prim"] != "evidence":
                continue
            sheets = sheet_rects(len(d["imgs"]), evidence_area(A, len(d["imgs"])), A, d["imgs"])
            ox, oy = A["safe"]["x"] + PAD, A["safe"]["y"] + PAD
            for i, im in enumerate(d["imgs"]):
                r = sheets[i]
                inner = contain_img((r[0] + E["sheetPad"], r[1] + E["sheetPad"], r[2] - 2 * E["sheetPad"], r[3] - 2 * E["sheetPad"]), im, A["h"] > A["w"])
                if i == 0 and d.get("push"):
                    s["_screen"] = [round(ox + inner[0]), round(oy + inner[1]), round(inner[2]), round(inner[3])]  # v2_render 黑屏抽检用
                to_screen = lambda b: (ox + inner[0] + b[0] * inner[2], oy + inner[1] + b[1] * inner[3], b[2] * inner[2], b[3] * inner[3])  # noqa: E731
                boxes = [("保护区", b) for b in im.get("keep") or []] + ([("标注", m["box"]) for m in d.get("marks") or []] if i == 0 else [])
                for kind, b in boxes:
                    sr = to_screen(b)
                    sr = (sr[0] - cam["driftPx"], sr[1], sr[2] + 2 * cam["driftPx"], sr[3])
                    if Z and overlap(sr, zr) > 0:
                        self.errors.append(f"{s['id']}: 证物{kind} {b} 落入 {self.aspect} 右侧交互区")
            if d.get("push"):
                landed = s["t1"] - 10 + E["enterBy"][d.get("variant", "drop")]
                if d["push"]["at"] - landed < E["fullViewMin"]:
                    self.errors.append(f"{s['id']}: 推镜前全貌只有 {d['push']['at'] - landed}f（红线 4 要求 ≥{E['fullViewMin']}f）")
        # 6 防单调
        M = SPEC["monotony"]
        run = 1
        for k in range(1, len(st)):
            run = run + 1 if st[k]["prim"] == st[k - 1]["prim"] else 1
            if run > M["maxRun"]:
                self.errors.append(f"{st[k]['id']}: {st[k]['prim']} 连续 {run} 次（上限 {M['maxRun']}）")
        share = {}
        for s in st:
            share[s["prim"]] = share.get(s["prim"], 0) + s["f1"] - s["f0"]
        self.share = {k: round(v / total, 3) for k, v in share.items()}
        for k, v in self.share.items():
            if v > M["maxShare"]:
                self.errors.append(f"原语 {k} 占全片 {v:.0%} > {M['maxShare']:.0%}")
        if total / FPS >= M["minDistinctAfterSec"] and len(share) < M["minDistinct"]:
            self.errors.append(f"全片只用了 {len(share)} 种原语（≥{M['minDistinct']}）")
        # 7 高潮限频：单原语 ≤ maxPer 次；任意两次高潮（burst / flow 合并计）间隔 ≥ minGapSec
        CL = SPEC["climax"]
        cl = [s for s in st if s["prim"] in CL["prims"]]
        for c_ in CL["prims"]:
            n_ = sum(1 for s in cl if s["prim"] == c_)
            if n_ > CL["maxPer"]:
                self.errors.append(f"高潮原语 {c_} 用了 {n_} 次 > {CL['maxPer']}")
        for a_, b_ in zip(cl, cl[1:]):
            gap = (b_["f0"] - a_["f0"]) / FPS
            if gap < CL["minGapSec"]:
                self.errors.append(f"{b_['id']}: 高潮 {b_['prim']} 距上一次高潮 {a_['id']} 仅 {gap:.1f}s < {CL['minGapSec']}s")
        self.climax = [(s["id"], s["prim"], round(s["f0"] / FPS, 1)) for s in cl]
        # 8 证物入场相邻不重样
        ev = [s for s in st if s["prim"] == "evidence"]
        for a_, b_ in zip(ev, ev[1:]):
            if a_["d"].get("variant") == b_["d"].get("variant"):
                self.errors.append(f"{b_['id']}: 证物入场 {b_['d'].get('variant')} 与上一个证物站 {a_['id']} 相同")
        self.ev_variants = [(s["id"], s["d"].get("variant")) for s in ev]
        # 9 burst：聚拢后核心图完整全貌 ≥ fullViewMin（红线 4）
        for s in st:
            if s["prim"] == "burst":
                full = s["f1"] - (s["d"]["gather"] + SPEC["burst"]["gatherDur"])
                if full < SPEC["evidence"]["fullViewMin"]:
                    self.errors.append(f"{s['id']}: burst 聚拢后核心图全貌只有 {full}f < {SPEC['evidence']['fullViewMin']}f")

    def p4_gates(self, plan, pre):
        """P4 编译期门禁：过场低字号（真实镜头曲线）/ 大景字号 / 子镜头跳级 / 证物红线 4 / 9:16 交互区逐帧投影 / 节奏连跑 / 过场池 / reverse 不剧透"""
        A, st, total = self.A, plan["stations"], plan["durationInFrames"]
        S, R = SPEC["shot"], SPEC["rhythm"]
        mf = A["minFont"]
        lowmax = SPEC["camera"]["maxLowFontFrames"]
        stxt = {s["id"]: p["_stxt"] for p, s in zip(pre, st)}
        for k in range(1, len(st)):
            s, prev = st[k], st[k - 1]
            m = min(stxt[s["id"]], stxt[prev["id"]])
            low = sum(1 for f in range(s["t0"], s["t1"]) if m * cam_at(f, st)[2] < mf - 1e-6)
            if low > lowmax:
                self.errors.append(f"{s['id']}: 过场 {trans_of(s)} 有 {low} 帧正文字号低于 {mf}px（上限 {lowmax}）")
        for s in st:
            keys = s["cam"]["keys"]
            shots = [kk for kk in keys if kk.get("shot")]
            for kk in keys:
                if kk["z"] * stxt[s["id"]] < mf - 1e-6:
                    self.errors.append(f"{s['id']}: 镜头 z{kk['z']:.2f}@{kk['f']} 正文 {stxt[s['id']]:.0f}px → {kk['z'] * stxt[s['id']]:.0f}px < {mf}px")
                    break
            for a_, b_ in zip(shots, shots[1:]):
                za, zb = a_["z"] * a_.get("iz", 1), b_["z"] * b_.get("iz", 1)  # 有效景别 = 相机 z × 内容盒内放大
                if a_["shot"] == b_["shot"] or max(za, zb) / min(za, zb) < S["jump"] - 1e-3:
                    self.errors.append(f"{s['id']}: 子镜头 {a_['shot']}{za:.2f}→{b_['shot']}{zb:.2f} 未跳级（< {S['jump']}×）")
            if s["prim"] == "evidence":
                landed = s["t1"] - 10 + SPEC["evidence"]["enterBy"][s["d"].get("variant", "drop")]
                for kk in shots:
                    if kk["shot"] == "C" and (s["d"].get("push") or kk["f"] - landed < SPEC["evidence"]["fullViewMin"]):
                        self.errors.append(f"{s['id']}: 证物相机特写 @{kk['f']} 违反红线 4（透镜推镜站或全貌 < {SPEC['evidence']['fullViewMin']}f）")
        Z = A.get("zone")
        if Z:
            if any(kk["z"] > 1.05 for s in st for kk in s["cam"]["keys"]):
                self.errors.append(f"{self.aspect} 出现相机推近 > 1.05×（交互区红线：竖屏特写只能在内容盒内放大）")
            cxs = A["safe"]["x"] + A["safe"]["w"] / 2
            bad = {}
            for f in range(0, total, 2):
                cx, _cy, z, i, pi = cam_at(f, st)
                for q in [i] + ([pi] if pi is not None else []):
                    if cxs + (st[q]["zl"][0] - cx) * z > Z["x"] + 0.5:
                        bad.setdefault(st[q]["id"], f)
            for sid, f in bad.items():
                self.errors.append(f"{sid}: 第 {f} 帧文字区右缘投影进入 {self.aspect} 右侧交互区（x>{Z['x']}）")
        run = 1
        for k in range(1, len(st)):
            run = run + 1 if rh_class(st[k]["prim"], st[k]["rhythm"]) == rh_class(st[k - 1]["prim"], st[k - 1]["rhythm"]) else 1
            if run > R["maxRun"]:
                flex = any(st[q]["prim"] in self.RH_FLEX for q in range(k - run + 1, k + 1))
                (self.errors if flex else self.warns).append(f"{st[k]['id']}: 节奏 {st[k]['rhythm']} 连续 {run} 站（上限 {R['maxRun']}）{'' if flex else '（全是固定节奏原语，仅提示）'}")
        trs = [trans_of(s) for s in st[1:]]
        for k in range(1, len(trs)):
            if trs[k] == trs[k - 1]:
                self.errors.append(f"{st[k + 1]['id']}: 过场 {trs[k]} 与上一次相同")
        if len(set(trs)) < SPEC["frameGate"]["cutMin"]:
            self.errors.append(f"全片只用了 {len(set(trs))} 种过场（≥{SPEC['frameGate']['cutMin']}）")
        for s in st:
            sl = s["d"].get("slam")
            if sl and NUM.search(sl["text"]):
                self.errors.append(f"{s['id']}: reverse 先砸的「{sl['text']}」含数字（会剧透未念到的数值）")
        ru = getattr(self, "rhythm_used", {})
        ft = max(1, sum(v for kk, v in ru.items() if isinstance(kk, tuple)))
        for c, key in (("solo", "soloMin"), ("reverse", "reverseMin")):
            sh = ru.get(("flex", c), 0) / ft
            if sh < R[key]:
                self.warns.append(f"可轮换原语里 {c} 占 {sh:.0%} < {R[key]:.0%}（受挂件 / 数字标题限制）")
        cls = {}
        for s in st:
            for kk in s["cam"]["keys"]:
                if kk.get("shot"):
                    cls[kk["shot"]] = cls.get(kk["shot"], 0) + 1
        self.p4 = {
            "rhythm": {c: round(ru.get(c, 0) / total, 3) for c in ("solo", "reveal", "reverse")},
            "rhythm_flex": {c: round(ru.get(("flex", c), 0) / ft, 3) for c in ("solo", "reveal", "reverse")},
            "trans": {t: trs.count(t) for t in sorted(set(trs))},
            "shots": cls,
        }

    # ── P5-B：真人出镜三态胶囊（仅 work/<期号>/myvideo.mp4 存在时激活） ──
    @staticmethod
    def vframes(p):
        r = subprocess.run([FFPROBE_BIN, "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(p)], capture_output=True, text=True)
        try:
            return int(r.stdout.strip().split(",")[0])
        except ValueError:
            return -1

    def presenter_proxy(self, total=None):
        """整段静音代理：30fps CFR + 15 帧 GOP（原片 GOP 150，分块渲染随机跳帧会慢且有解码误差）；缓存按 mtime + 帧数。
        P5.1：源视频视频流比时间轴短（1122：4078 帧 vs 4080）时用末帧补齐，代理帧数 = 时间轴总帧数"""
        src, prox = self.ep / "myvideo.mp4", self.ep / "_v2_presenter.mp4"
        stale = not prox.is_file() or prox.stat().st_size < 1000 or prox.stat().st_mtime < src.stat().st_mtime
        if not stale and total and self.vframes(prox) != total:
            stale = True
        if stale:
            import tempfile
            enc = ["-an", "-r", str(FPS), "-vsync", "cfr", "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22"]
            n_src = self.vframes(src)
            print(f"[v2_compile] 出镜代理：{src.name}（{n_src} 帧）→ {prox.name}（静音 · {FPS}fps CFR · GOP 15{f' · 末帧补齐 {total - n_src} 帧' if total and 0 < n_src < total else ''}）")
            with tempfile.TemporaryDirectory(prefix="v2prox_") as td:
                main = Path(td) / "main.mp4"
                subprocess.run([FFMPEG_BIN, "-v", "error", "-y", "-i", str(src), *enc, *(["-frames:v", str(total)] if total else []), str(main)], check=True)
                got = self.vframes(main)
                if total and 0 < got < total:
                    last = Path(td) / "last.png"
                    subprocess.run([FFMPEG_BIN, "-v", "error", "-y", "-ss", f"{(got - 1) / FPS:.4f}", "-i", str(main), "-frames:v", "1", str(last)], check=True)
                    tail = Path(td) / "tail.mp4"
                    subprocess.run([FFMPEG_BIN, "-v", "error", "-y", "-loop", "1", "-framerate", str(FPS), "-i", str(last), "-frames:v", str(total - got), *enc, str(tail)], check=True)
                    lst = Path(td) / "list.txt"
                    lst.write_text(f"file '{main.as_posix()}'\nfile '{tail.as_posix()}'\n", encoding="utf-8")
                    subprocess.run([FFMPEG_BIN, "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(lst), *enc, "-frames:v", str(total), str(prox)], check=True)
                else:
                    shutil.copy2(main, prox)
        # P5.1：暂存名按代理指纹（中文期号的 slug 会撞车：「1122_集装箱」与「1122_集装箱 - 副本」都是 1122/，旧版共用 presenter.mp4 互相覆盖）
        name = f"presenter_{hashlib.md5(f'{prox.stat().st_size}|{int(prox.stat().st_mtime)}|{self.ep.name}'.encode('utf-8')).hexdigest()[:8]}.mp4"
        if self.stage:
            dst = self.pub / name
            self.pub.mkdir(parents=True, exist_ok=True)
            if not dst.is_file() or dst.stat().st_size != prox.stat().st_size:
                shutil.copy2(prox, dst)
        return prox, f"_v2/{self.slug}/{name}"

    def lipsync(self, prox, total):
        """G-LIPSYNC（轻量）：主判据 = 原片 / 配音 / 时间轴时长差 ≤ 1 帧 + 代理 30fps CFR / GOP 15（绝对帧号同步，分块零累积漂移）；
        辅判据 = 只抽前 lipsyncSampleSec 秒：口部暗区占比变化（张口度）× 配音 RMS 包络变化互相关估算偏移（弱相关只给 WARN；结果按文件指纹缓存）"""
        PS = SPEC["presenter"]

        def probe(p, entries, extra=()):
            r = subprocess.run([FFPROBE_BIN, "-v", "error", *extra, "-show_entries", entries, "-of", "csv=p=0", str(p)], capture_output=True, text=True)
            return [x for x in r.stdout.strip().splitlines() if x.strip()]
        def parse_fps(rows):
            for row in rows or ():
                tok = row.split(",")[0].strip()
                if not tok or tok == "N/A":
                    continue
                try:
                    num, den = (tok.split("/") + ["1"])[:2]
                    val = float(num) / float(den)
                    if 1.0 <= val <= 240.0:
                        return val
                except (ValueError, ZeroDivisionError):
                    continue
            return None

        src_mp4 = self.ep / "myvideo.mp4"
        n_src, n_prox = self.vframes(src_mp4), self.vframes(prox)  # P5.1：按视频流真实帧数与源帧率算时长（防容器音轨掩盖短帧，兼容 25/30/60fps）
        src_fps = (
            parse_fps(probe(src_mp4, "stream=avg_frame_rate", ("-select_streams", "v:0")))
            or parse_fps(probe(src_mp4, "stream=r_frame_rate", ("-select_streams", "v:0")))
            or float(FPS)
        )
        vd = n_src / src_fps
        ad = float(probe(self.ep / "voiceover.wav", "format=duration")[0])
        gd = total / FPS
        dmax = max(abs(vd - ad), abs(vd - gd)) * FPS
        info = {"durations": [round(vd, 3), round(ad, 3), round(gd, 3)], "src_fps": round(src_fps, 3), "max_diff_f": round(dmax, 2), "proxy_frames": n_prox, "total": total}
        if n_prox != total:
            self.errors.append(f"G-LIPSYNC: 出镜代理 {n_prox} 帧 ≠ 时间轴 {total} 帧")
        if dmax > 3 + 1e-6:
            self.errors.append(f"G-LIPSYNC: myvideo 视频流 {n_src} 帧@{src_fps:g}fps ({vd:.3f}s) / voiceover {ad:.3f}s / 时间轴 {gd:.3f}s 相差 {dmax:.1f} 帧 > 3 帧")
        elif dmax > 1 + 1e-6:
            self.warns.append(f"G-LIPSYNC: myvideo 视频流与配音/时间轴相差 {dmax:.1f} 帧（开头对齐，代理已对齐到 {total} 帧）")
        rate = probe(prox, "stream=r_frame_rate", ("-select_streams", "v:0"))[0].split(",")[0]
        kf = [float(x.split(",")[0]) for x in probe(prox, "frame=pts_time", ("-select_streams", "v:0", "-skip_frame", "nokey", "-read_intervals", "%+3"))]
        gops = sorted({round((b - a) * FPS) for a, b in zip(kf, kf[1:])})
        info.update({"rate": rate, "gop": gops})
        if rate != f"{FPS}/1" or gops != [15]:
            self.errors.append(f"G-LIPSYNC: 出镜代理 {rate} · GOP {gops}（要求 {FPS}/1 CFR · GOP 15）")
        side = self.ep / "_v2_presenter.json"
        fp = hashlib.md5(json.dumps([prox.stat().st_size, int(prox.stat().st_mtime), (self.ep / "voiceover.wav").stat().st_size, PS["lipsyncSampleSec"], PS["mouthBox"], "mouth-delta-v2"]).encode()).hexdigest()[:12]
        cache = json.loads(side.read_text(encoding="utf-8")) if side.is_file() else {}
        if cache.get("fp") != fp:
            import tempfile
            import numpy as np
            from PIL import Image
            from v2_audio import read_wav
            n_s = PS["lipsyncSampleSec"]
            with tempfile.TemporaryDirectory(prefix="v2lip_") as td:
                subprocess.run([FFMPEG_BIN, "-v", "error", "-t", str(n_s), "-i", str(prox), "-an", "-vf", "scale=320:180", str(Path(td) / "%05d.png")], check=True)
                fr = [np.asarray(Image.open(q).convert("L"), dtype=np.float64) for q in sorted(Path(td).glob("*.png"))]
            (y0, y1), (x0, x1) = PS["mouthBox"]  # 口部区域（相对画面比例；口播视频人像居中）
            face = [im[int(180 * y0):int(180 * y1), int(320 * x0):int(320 * x1)] for im in fr]
            dark = np.array([(im < 70).mean() for im in face])  # 口腔暗区占比 ≈ 张口度
            ev = np.abs(np.diff(np.concatenate([[dark[0]], dark])))  # 张口度变化（实测比整块帧差稳定）
            vx, sr = read_wav(self.ep / "voiceover.wav")
            hop = sr // FPS
            m = vx[: len(ev) * hop].mean(1)
            ea = np.sqrt((m[: len(m) // hop * hop].reshape(-1, hop) ** 2).mean(1))
            ea = np.abs(np.diff(np.concatenate([[ea[0]], ea])))  # 配音包络变化（音节起落）
            k = min(len(ev), len(ea))
            sm = lambda v: np.convolve(v[:k], np.ones(3) / 3, mode="same")  # noqa: E731
            a_, b_ = sm(ev), sm(ea)
            a_, b_ = (a_ - a_.mean()) / (a_.std() + 1e-9), (b_ - b_.mean()) / (b_.std() + 1e-9)
            rs = {}
            for lag in range(-6, 7):
                x1, y1 = (a_[: k - lag], b_[lag:]) if lag >= 0 else (a_[-lag:], b_[: k + lag])
                rs[lag] = float(np.mean(x1 * y1))
            best = max(rs, key=rs.get)
            cache = {"fp": fp, "lag": best, "r": round(rs[best], 3), "r0": round(rs[0], 3), "frames": k}
            side.write_text(json.dumps(cache), encoding="utf-8")
        info.update({"lag": cache["lag"], "r": cache["r"], "r0": cache["r0"]})
        if cache["r"] >= 0.3 and abs(cache["lag"]) > PS["lipsyncMaxLag"]:
            self.errors.append(f"G-LIPSYNC: 前 {PS['lipsyncSampleSec']}s 口型互相关峰值在 {cache['lag']:+d} 帧（r={cache['r']}），超过 ±{PS['lipsyncMaxLag']} 帧")
        elif cache["r"] < 0.3:
            self.warns.append(f"G-LIPSYNC: 前 {PS['lipsyncSampleSec']}s 口部张口度变化与配音包络变化弱相关（r={cache['r']} @ {cache['lag']:+d} 帧），仅作参考；主判据（代理帧数 / CFR / GOP）{'通过' if (dmax <= 3 and n_prox == total) else '未过'}")
        self.lipsync_info = info

    def build_presenter(self, plan, pre):
        """三态语义路由（V9）+ 遮挡否决 + bubble 闪避 → plan.presenter = {src, ar, offset, segs:[{f, mode, pos a|b|hide, x?}]}"""
        PS, A = SPEC["presenter"], self.A
        AP = PS["aspects"][self.aspect]
        st, total = plan["stations"], plan["durationInFrames"]
        n = len(st)
        prox, rel = self.presenter_proxy(total)
        self.pres_log = []
        prot = [protect_list(s, A, dodge=True) for s in st]
        mid_n, mid_last = 0, None
        segs = []
        hard_k = [any(q[3] in HARD_KINDS for q in pr) for pr in prot]

        def soft_hit(r5, k, fa, fb):
            for f in range(fa, fb, 6):
                for rl, a, b, kind in prot[k]:
                    if kind in HARD_KINDS or not (a <= f < b):
                        continue
                    R = screen_rect(st, k, rl, f, A)
                    if R and pres_hit(r5, R):
                        return kind
            return None
        # 每站胶囊段起点：默认过场开始 t0；上一站是证物 / 爆炸 / 挂件站时等过场结束 t1 再换形态（过场里上一站的证物全貌仍在画面）
        seg_start = [0] + [s["t1"] if hard_k[k - 1] else s["t0"] for k, s in enumerate(st) if k]
        seg_end = seg_start[1:] + [total]
        for k, (s, p) in enumerate(zip(st, pre)):
            tier = str((p["u"] or {}).get("tier") or p.get("tier") or "B").upper()
            f_start = seg_start[k]
            hard = [q for q in prot[k] if q[3] in HARD_KINDS]
            if k == 0 or k == n - 1:
                m = "hero"
            elif tier == "C" and not hard and mid_n < PS["heroMidMax"] and (mid_last is None or (s["f0"] - mid_last) / FPS >= PS["heroMidCooldownSec"]):
                m, mid_n, mid_last = "hero", mid_n + 1, s["f0"]
            elif tier in ("B", "C"):
                m = "split"
            else:
                m = "bubble"
            if m == "hero":  # P5.1：hero 大框严格避让标题 / chapter 片头片尾 CTA / mood 压图标题 / 当前焦点
                kind_ = soft_hit(AP["hero"], k, f_start, seg_end[k])
                if kind_:
                    self.pres_log.append(f"{s['id']}: hero 会压住{kind_}（标题 / CTA）→ {'split' if tier in ('B', 'C') else 'bubble'}")
                    m = "split" if tier in ("B", "C") else "bubble"
            if m == "hero" and hard:  # 红线 4：hero 只在证物 / 挂件 / 爆炸核心图露出全貌之前出现
                lim = min(q[1] for q in hard) - PS["morph"] - 6
                end = min(f_start + PS["heroOpenF"], lim)
                if k == 0 and end - f_start >= 30:
                    segs.append({"f": f_start, "mode": "hero", "pos": "a"})
                    self.pres_log.append(f"{s['id']}: 首站是 {s['prim']}，hero 只占 {f_start}–{end}f 后让位 bubble")
                    f_start = end
                else:
                    self.pres_log.append(f"{s['id']}: hero 会压住{hard[0][3]}全貌 → split / bubble")
                m = "split" if tier in ("B", "C") else "bubble"
            pos = "a"
            if m == "split":  # P5.1：首选位 / 备选位（splitAlt）择优，两处都遮挡才降 bubble
                best = None
                for pk, sr_ in (("a", AP["split"]), ("b", AP.get("splitAlt"))):
                    if not sr_:
                        continue
                    worst, hard_hit = 0.0, False
                    for f in range(max(f_start, s["t1"]), s["f1"], 6):
                        for rl, fa, fb, kind in prot[k]:
                            if not (fa <= f < fb):
                                continue
                            R = screen_rect(st, k, rl, f, A)
                            if not R or R[2] * R[3] <= 0:
                                continue
                            if kind in HARD_KINDS or kind == "text":  # 正文条目与证物全貌一样零容忍
                                hard_hit = hard_hit or pres_hit(sr_, R)
                            else:
                                worst = max(worst, overlap((sr_[0], sr_[1], sr_[2], sr_[3]), R) / (R[2] * R[3]))
                    if not hard_hit and (best is None or worst < best[1]):
                        best = (pk, worst)
                if best is None or best[1] > PS["splitCoverMax"]:
                    self.pres_log.append(f"{s['id']}: split 两个位置都遮挡（{'压证物全貌' if best is None else f'遮标题/焦点 {best[1]:.0%}'}）→ bubble")
                    m = "bubble"
                else:
                    pos = best[0]
            if m != "bubble":
                segs.append({"f": f_start, "mode": m, "pos": pos})
                continue
            # bubble 闪避：逐 sampleStep 帧检测，阻挡前 lead 帧开始淡出、离开后 tail 帧再淡回；首选位 a → 备选位 b → 隐藏
            L = seg_end[k] - f_start
            bA, bB = [False] * L, [False] * L
            ra, rb = AP["bubble"], AP.get("bubbleAlt")
            for f in range(f_start, seg_end[k], PS["sampleStep"]):
                Rs = [screen_rect(st, k, rl, f, A) for rl, fa, fb, _k in prot[k] if fa <= f < fb]
                if k and f < s["t1"] + 4:  # 过场中上一站的内容仍在画面里，也要避让
                    Rs += [screen_rect(st, k - 1, rl, f, A) for rl, fa, fb, _k in prot[k - 1] if fa <= f]
                if k + 1 < n and f >= st[k + 1]["t0"]:  # 本段延续进下一站过场：下一站已入画的内容
                    Rs += [screen_rect(st, k + 1, rl, f, A) for rl, fa, fb, _k in prot[k + 1] if fa <= f < fb]
                hitA = any(pres_hit(ra, R, PS["dodgeMargin"]) for R in Rs)
                hitB = (not rb) or any(pres_hit(rb, R, PS["dodgeMargin"]) for R in Rs)
                for arr, hit in ((bA, hitA), (bB, hitB)):
                    if hit:
                        for q in range(max(0, f - f_start - PS["lead"]), min(L, f - f_start + PS["sampleStep"] + PS["tail"])):
                            arr[q] = True
            state = ["a" if not x else ("b" if not y else "hide") for x, y in zip(bA, bB)]
            runs = []
            for q, v in enumerate(state):
                if runs and runs[-1][1] == v:
                    runs[-1][2] = q + 1
                else:
                    runs.append([q, v, q + 1])
            rank = {"a": 0, "b": 1, "hide": 2}
            for _it in range(50):  # 去抖：短于 minSeg 的"较不安全"段并入更保守的邻段；较安全的短段原样保留（宁可多藏一会儿，绝不压内容）
                hit = False
                for j, (q0, v, q1) in enumerate(runs):
                    nb = [runs[x][1] for x in (j - 1, j + 1) if 0 <= x < len(runs)]
                    if q1 - q0 < PS["minSeg"] and nb and rank[max(nb, key=lambda z: rank[z])] > rank[v]:
                        runs[j][1] = max(nb, key=lambda z: rank[z])
                        hit = True
                        break
                merged = []
                for r_ in runs:
                    if merged and merged[-1][1] == r_[1]:
                        merged[-1][2] = r_[2]
                    else:
                        merged.append(r_)
                runs = merged
                if not hit:
                    break
            for q0, v, _q1 in runs:
                segs.append({"f": f_start + q0, "mode": "bubble", "pos": v})
            if any(v != "a" for _q, v, _ in runs):
                self.pres_log.append(f"{s['id']}: bubble 闪避 " + " → ".join(f"{v}@{f_start + q0}" for q0, v, _ in runs))
        for k, s in enumerate(st):  # 进 / 出 证物 / 爆炸 / 挂件站的形变改淡变（形变路径可能扫过过场里同屏的证物全貌）
            if k and (hard_k[k] or hard_k[k - 1]):
                for sg in segs:
                    if sg["f"] == seg_start[k]:
                        sg["x"] = "fade"
                        # P6-A：换位淡变提前 fade 帧起跳——旧位置的淡出落在上一站（对上一站安全），新位置从本站到站起淡入；
                        # 否则旧胶囊淡出的 9 帧会压到本站刚落座的正文（猫学长版本 st_06 @824）
                        prv = max((q for q in segs if q["f"] < sg["f"]), key=lambda q: q["f"], default=None)
                        if self.asset_on and prv and prv.get("pos") != "hide" and (prv["mode"], prv.get("pos")) != (sg["mode"], sg.get("pos")):  # 上一段本就隐藏 → 没有淡出，不提前
                            sg["f"] = max(prv["f"] + 1, sg["f"] - PS["fade"])
        def tidy(segs_):
            out_ = []
            for sg in sorted(segs_, key=lambda q: q["f"]):
                if sg["f"] >= total:
                    continue
                if out_ and out_[-1]["mode"] == sg["mode"] and out_[-1]["pos"] == sg["pos"]:
                    continue
                if out_ and out_[-1]["f"] >= sg["f"]:
                    out_[-1] = dict(sg, f=out_[-1]["f"]) if out_[-1]["f"] > sg["f"] else sg
                else:
                    out_.append(sg)
            return out_
        out = tidy(segs)
        # P5.1 全局防抖滞回：bubble 段内任何可见 / 隐藏游程都 ≥ minSeg（2.5s）——短可见 → 隐藏（绝不压内容），短隐藏 → 推迟下一段出现
        minF = PS["minSeg"]
        for _it in range(400):
            ch = False
            for j in range(1, len(out) - 1):
                sg, nx = out[j], out[j + 1]
                if sg["mode"] != "bubble" or nx["mode"] != "bubble":
                    continue
                # P6-A 防抖：站点边界（上一段是 hero / split）后的首个 bubble 游程也要 ≥ minSeg——
                # 否则 1122 st_16 那种「刚换成 bubble 就 b→a 左右瞬移」（21 帧）会漏网；隐藏一会儿再出现永远不压内容
                if nx["f"] - sg["f"] >= minF:
                    continue
                if sg["pos"] != "hide":
                    sg["pos"] = "hide"
                else:  # 隐藏延长到 minF：被吞掉的后续段里取 new_f 时刻的状态接上（只在全是 bubble 段时推，不动 hero / split 的站点边界）
                    new_f = sg["f"] + minF
                    eaten = [q for q in out[j + 1:] if q["f"] <= new_f]
                    if any(q["mode"] != "bubble" for q in eaten):
                        continue
                    rest = [q for q in out[j + 1:] if q["f"] > new_f]
                    out = out[: j + 1] + [dict(eaten[-1], f=new_f)] + rest
                ch = True
                break
            out = tidy(out)
            if not ch:
                break
        ar = None
        try:
            r = subprocess.run([FFPROBE_BIN, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(prox)], capture_output=True, text=True)
            w_, h_ = [int(v) for v in r.stdout.strip().split(",")[:2]]
            ar = round(w_ / h_, 4)
        except Exception:
            pass
        P = {"src": rel, "ar": ar, "offset": 0, "segs": out}
        self.lipsync(prox, total)
        return P

    def pres_gates(self, plan):
        bad, vis = presenter_violations(plan)
        self.pres_vis = vis
        for b in bad:
            self.errors.append(f"G-PRES: {b}")

    def check_numbers(self, sid, slot, txt, T, explicit, src, expr):
        nums = T.nums
        for tok in NUM.findall(txt):
            v = float(tok)
            if any(abs(v - x) < 1e-9 for x in nums):
                continue
            if expr:
                if not re.fullmatch(r"[\d.\s+\-*/()]+", expr):
                    self.errors.append(f"{sid} {slot}「{txt}」expr 非法: {expr}")
                    return
                val = eval(expr, {"__builtins__": {}})  # noqa: S307  仅数字与四则运算（上一行已校验）
                if abs(val - v) <= 0.01:
                    continue
                self.errors.append(f"{sid} {slot}「{txt}」与算式 {expr}={val:g} 不符")
                continue
            dec = len(tok.split(".")[1]) if "." in tok else 0
            if any(abs(v - x) <= 0.5 * 10 ** -dec + 1e-9 for x in nums):
                self.warns.append(f"{sid} {slot}「{txt}」{tok} 是口播数字的四舍五入")
                continue
            if src == "image":
                self.warns.append(f"{sid} {slot}「{txt}」{tok} 来自证物图（口播未说，需人工核对）")
                continue
            (self.errors if explicit else self.warns).append(f"{sid} {slot}「{txt}」里的 {tok} 在本段口播里找不到（编造 / 张冠李戴风险）")

    def report(self, plan, pre):
        A = self.A
        rows = ["| 站 | 段 | 时间 | 原语 | 来源 | 页 | 标题 | 内容 |", "|---|---|---|---|---|---|---|---|"]
        for p, s in zip(pre, plan["stations"]):
            d = s["d"]
            n = len(d.get("items") or d.get("rows") or []) or (len(d.get("imgs") or []) if s["prim"] == "evidence" else "")
            extra = (f"{d.get('variant', '')}{'+透镜' if d.get('marks') else ''} marks {len(d.get('marks') or [])}" if s["prim"] == "evidence"
                     else f"{len(d.get('imgs') or [])} 图{' 预告' if d.get('preview') else ''} 聚拢@{d.get('gather', 0) / FPS:.1f}s" if s["prim"] == "burst"
                     else ("全屏出血" if d["img"].get("bleed") else "原图比例框") if s["prim"] == "mood" else str(n))
            if d.get("exhibit"):
                extra += f" ＋挂件 {d['exhibit']['file'][:14]}…（{p.get('exhibit_why', '')}）"
            ck = s.get("cam") or {}
            if ck.get("keys"):
                extra += f" · {s.get('rhythm', '')} · 过场 {s.get('trans') or '—'} · 景别 {ck.get('seq') or ck['keys'][0]['z']}"
            rows.append(f"| {s['id']} | {s['seg']} | {s['f0'] / FPS:.1f}–{s['f1'] / FPS:.1f}s | {s['prim']} | {'声明' if p['explicit'] else '推断'} | {s['page'] + 1}{'↻' if s['pageTurn'] else ''} | {s['title']} | {extra} |")
        md = [
            f"# V2 编译报告 · `{self.ep.name}` · {self.aspect} · {self.world}",
            "",
            f"- 站点 {len(plan['stations'])} · 页 {plan['stations'][-1]['page'] + 1} · 总长 {plan['durationInFrames']}f ({plan['durationInFrames'] / FPS:.1f}s)",
            f"- 原语时长占比：{', '.join(f'{k} {v:.0%}' for k, v in sorted(self.share.items(), key=lambda x: -x[1]))}",
            f"- 高潮原语：{', '.join(f'{a} {b}@{c}s' for a, b, c in self.climax) or '无'} · 证物入场轮换：{' → '.join(v for _, v in self.ev_variants) or '无'}",
            f"- WebGL 画布同帧峰值 {self.canvas_peak}/{SPEC['maxCanvas']} · 句级音效 {len(plan['sfx'])} 个（冷却 {SPEC['sfx']['cooldown']}f）· 冲击帧 {len(plan['impacts'])}",
            f"- P1 素材：L1 上屏 {plan['assets']['l1']}/{plan['assets']['clips']}（{plan['assets']['ratio']:.0%}）· 挂件 {sum(1 for s in plan['stations'] if s['d'].get('exhibit'))} 站"
            f" · 仅进 L0 墙 {plan['assets'].get('wall_only') or '无'} · 未上屏 {[n for n in plan['assets']['unused'] if n not in (plan['assets'].get('wall_only') or [])] or '无'}",
            *([] if not self.v2_menu else [
                f"- 点菜文件：v2_menu.json 无效，已忽略（沿用 narrative.json 的 v2）" if self.v2_menu.get("bad") else
                f"- 点菜文件：**已加载工程目录 v2_menu.json**（字段 {'/'.join(self.v2_menu['keys']) or '无'} 覆盖 narrative.json 的 v2；"
                f"实际改变 {'/'.join(self.v2_menu['applied']) or '无'} · menu_picks {self.v2_menu['n_picks']} 项）"]),
            *([] if not plan.get("assetLayer") else [
                f"- P6-A 素材容纳层：受保护素材 {len(plan['assetLayer']['protected'])} 张 · 同屏陈列 {plan['assetLayer']['gallery'] or '无'} · Logo 角标 {len(plan['assetLayer']['badges'])} 对 · 点名聚光 {plan['assetLayer']['spots']} 次"
                f" · 挪出 clips/ {len(plan['assetLayer']['screened'])} 张"]),
            f"- 门禁：**{len(self.errors)} ERROR · {len(self.warns)} WARN**",
            f"- P4 节奏（全片时长）：{getattr(self, 'p4', {}).get('rhythm')} · 可轮换原语内：{getattr(self, 'p4', {}).get('rhythm_flex')}",
            f"- P4 过场：{getattr(self, 'p4', {}).get('trans')} · 子镜头景别计数：{getattr(self, 'p4', {}).get('shots')}",
            f"- P5.1 节奏占比：{ {c: round(v / plan['durationInFrames'], 2) for c, v in getattr(self, 'rhythm_used', {}).items() if isinstance(c, str)} } · 特写裁切 {len(getattr(self, 'crop_bad', []))} 处",
            f"- P5 音效槽位：{dict(sorted({e['slot']: sum(1 for x in plan['sfx'] if x['slot'] == e['slot']) for e in plan['sfx']}.items()))}",
            (f"- P5 出镜：{len(plan['presenter']['segs'])} 段 · 可见时长 {self.pres_vis} · G-LIPSYNC {self.lipsync_info}" if plan.get("presenter") else "- P5 出镜：未激活（无 myvideo.mp4）"),
            *[f"  - {x}" for x in (self.pres_log if plan.get("presenter") else [])],
            "",
            *rows,
            "",
            "## ERROR",
            *([f"- {e}" for e in self.errors] or ["- 无"]),
            "",
            "## WARN",
            *([f"- {w}" for w in self.warns] or ["- 无"]),
            "",
            "## 挂件拒配（实体防张冠李戴 / 冷却，供交叉审计）",
            *([f"- {r}" for r in getattr(self, "exhibit_rejects", [])] or ["- 无"]),
            "",
            "## 实体简称",
            *([f"- {nm}：{' / '.join(al)}" for nm, al in sorted(getattr(self, "_ents", {}).items())] or ["- 无"]),
            *([f"- 未生成简称：{x}" for x in getattr(self, "alias_dropped", [])]),
            "",
            *self.menu.report_lines(plan),
            *([] if not plan.get("assetLayer") else [
                "",
                "## 素材保全（P6-A · 受保护素材 = 主体唯一的图 / 主体唯一的 Logo·集装箱·产品图，必须有效上屏）",
                *[f"- {n}：{why}{'' if n in plan['assets']['l1_files'] else ' · **未上屏**'}" for n, why in plan["assetLayer"]["protected"].items()],
                "",
                "## Logo 角标配对",
                *([f"- {x}" for x in plan["assetLayer"]["badges"]] or ["- 无"]),
                "",
                "## 挪出 clips/ 的素材审计（_clips_screened_out/screen_log.json）",
                *([f"- {r['file']} · 主体 {r['entity']} · {r['kind']} · 理由 {r['reason']}{' · 受保护：' + r['protected'] if r['protected'] else ''}{' · ' + r['note'] if r.get('note') else ''}" for r in plan["assetLayer"]["screened"]] or ["- 无"]),
            ]),
        ]
        return "\n".join(md)


def main():
    ap = argparse.ArgumentParser(description="V2 叙事世界引擎编译器 + 门禁（0 Token、确定性）")
    ap.add_argument("--episode", required=True)
    ap.add_argument("--aspect", default=None, choices=list(SPEC["aspects"].keys()))
    ap.add_argument("--world", default=None, choices=WORLDS)
    ap.add_argument("--out", default=None, help="默认 work/<期号>/v2_plan.json")
    ap.add_argument("--strict", action="store_true", help="有 ERROR 时退出码 1")
    ap.add_argument("--no-stage", action="store_true", help="不把图片暂存进 studio/public/_v2/")
    ap.add_argument("--no-presenter", action="store_true", help="即使有 myvideo.mp4 也不挂真人出镜胶囊")
    ap.add_argument("--no-plugins", action="store_true", help="P6：不调度任何外部插件（内置原语照旧，点菜里的外部插件全部降级）—— 一键回退 / 回归对拍")
    ap.add_argument("--no-asset-layer", action="store_true", help="P6-A：关闭素材容纳层（同屏陈列 / Logo 角标 / 点名聚光 / 低清安全 / 素材保全门禁）；--no-plugins 自动关闭")
    a = ap.parse_args()
    c = Compiler(a.episode, a.aspect, a.world, stage=not a.no_stage, presenter=not a.no_presenter, plugins=not a.no_plugins, asset_layer=not a.no_asset_layer)
    plan, pre = c.compile()
    if c.v2_menu and not c.v2_menu.get("bad"):
        print(f"[v2_compile] 已加载工程目录 v2_menu.json → 覆盖 v2 字段 {'/'.join(c.v2_menu['keys'])}（menu_picks {c.v2_menu['n_picks']} 项）")
    out = Path(a.out) if a.out else c.ep / "v2_plan.json"
    if not out.is_absolute():
        out = ROOT / out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
    rep = c.report(plan, pre)
    (out.parent / (out.stem.replace("v2_plan", "v2_report") + ".md")).write_text(rep, encoding="utf-8")
    print(f"[v2_compile] {c.ep.name} · {c.aspect} · {c.world} · stations {len(plan['stations'])} · pages {plan['stations'][-1]['page'] + 1} · "
          f"canvas peak {c.canvas_peak} · sfx {len(plan['sfx'])} · {len(c.errors)} ERROR · {len(c.warns)} WARN → {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}")
    for e in c.errors:
        print("[v2_compile] ERROR:", e)
    for w in c.warns[:40]:
        print("[v2_compile] WARN:", w)
    if len(c.warns) > 40:
        print(f"[v2_compile] … 另有 {len(c.warns) - 40} 条 WARN 见报告")
    sys.exit(1 if (a.strict and c.errors) else 0)


if __name__ == "__main__":
    main()
