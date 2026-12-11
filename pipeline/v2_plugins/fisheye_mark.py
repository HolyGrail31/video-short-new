"""fisheye_mark —— 鱼眼凸起 + 摩尔纹荧光笔（P6-A · A 类 · 接管 evidence）：编译器侧

几何（站点内容坐标的插件宿主 = ctx.box 原点）：标题 headH + 24 之下，整图 contain 零裁切（四周留 sheetPad 纸边）。
时间轴：t1 镜头抵达 → landAt（+14）纸面落定 → fullAt（+fullViewMin 20）完整全貌 → push.at = max(首个 mark cue, fullAt) 推镜
→ 各 mark 按口播 cue 划荧光笔（12 帧擦入）→ release = f1 − releaseBefore 回到全貌。推镜窗口 < 24 帧时只划笔不推镜。
"""
import re

from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import SPEC

NUMS = re.compile(r"[+\-−]?\d+(?:\.\d+)?(?:万亿|亿元|亿|万|%|元|倍|股|点|天|美元|板)?")


def jround(x):
    return int(x + 0.5) if x >= 0 else -int(-x + 0.5)


def head_h(A):
    return jround(A["type"]["label"] * 1.4 + A["type"]["h2"] * 1.25 + 18)

def head_rect(c):
    """站点标题（StationHead）矩形：插件画了标题就必须登记进 L1，否则镜头取景只看主体会把标题裁成半截"""
    bx, by, bw, _bh = c.box
    T = c.A["type"]
    w = min(bw, max(300.0, sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (c.title or "")) * T["h2"] * 1.02, sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (c.kicker or "")) * T["label"] * 1.2))
    return [bx, by, round(w, 1), head_h(c.A), c.t1]



EV_SIDE = 0.25


def contain_in(r, size, top=False):
    x, y, w, h = r
    k = min(w / size[0], h / size[1])
    iw, ih = size[0] * k, size[1] * k
    return (x + (w - iw) / 2, y if top else y + (h - ih) / 2, iw, ih)


def sheet_rects(n, area, land):
    """与 v2_compile.sheet_rects / Prims.sheetRects 同式"""
    x, y, w, h = area
    if n < 2:
        return [area]
    g = 32
    if n == 2:
        if land:
            return [(x, y, (w - g) / 2, h), (x + (w + g) / 2, y, (w - g) / 2, h)]
        return [(x, y, w, (h - g) / 2), (x, y + (h + g) / 2, w, (h - g) / 2)]
    if land:
        mw = (w - g) * 0.55
        sx, sw, sh = x + mw + g, (w - g) * 0.45, (h - g) / 2
        return [(x, y, mw, h), (sx, y, sw, sh), (sx, y + sh + g, sw, sh)]
    mh = (h - g) * 0.55
    sy, sh, sw = y + mh + g, (h - g) * 0.45, (w - g) / 2
    return [(x, y, w, mh), (x, sy, sw, sh), (x + sw + g, sy, sw, sh)]


def vlen(t):
    return sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (t or ""))


class Plugin(BasePlugin):
    ID = "fisheye_mark"

    def eligible(self, c: SegCtx):
        if not c.d.get("imgs") or not c.d.get("marks"):
            return None  # 鱼眼必须有被口播点名的框，否则就是普通证物
        return 0.88 if c.tier in ("S", "A") else 0.72

    def _geom(self, c):
        """与内置 evidence 同版式：横屏单图 → 标题占左 25% 侧栏、图占右 75% 全高；其余 → 标题在上、图区在下；2~3 张按 sheet_rects 排布。
        矩形全部以 ctx.box 为原点（9:16 宽度已扣交互区预留）。"""
        E = SPEC["evidence"]
        A = c.A
        _bx, _by, bw, bh = c.box
        imgs = (c.d.get("imgs") or [])[:3]
        land = A["w"] > A["h"]
        side = land and len(imgs) == 1
        if side:
            area = (bw * EV_SIDE, 0.0, bw * (1 - EV_SIDE), bh)
        else:
            y0 = head_h(A) + 10
            area = (0.0, float(y0), bw, bh - y0)
        sp = E["sheetPad"]
        sheets = []
        for im, r in zip(imgs, sheet_rects(len(imgs), area, land)):
            ix, iy, iw, ih = contain_in((r[0] + sp, r[1] + sp, r[2] - 2 * sp, r[3] - 2 * sp), im["size"], top=not land)
            sheets.append({"src": im["src"], "size": im["size"], "dark": bool(im.get("dark")), "rect": [round(ix, 2), round(iy, 2), round(iw, 2), round(ih, 2)]})
        return sheets, sp, side

    def build(self, c: SegCtx):
        E = SPEC["evidence"]
        sheets, sp, side = self._geom(c)
        img = sheets[0]
        land = c.t1 + 14
        full = land + E["fullViewMin"]
        marks = sorted(({"f": int(m["f"]), "box": [float(v) for v in m["box"]], "focus": [m["box"][0] + m["box"][2] / 2, m["box"][1] + m["box"][3] / 2]} for m in (c.d.get("marks") or [])[:4]), key=lambda m: m["f"])
        push = None
        rel = c.f1 - E["releaseBefore"]
        if marks:  # 最后一个荧光笔落在回放窗口里时，回放顺延到它划完 + 18 帧（仍留 ≥ releaseDur 回到全貌）
            rel = int(min(max(rel, marks[-1]["f"] + 30), c.f1 - E["releaseDur"] - 2))
            at = max(marks[0]["f"], full)
            if rel - at >= 24:
                span = max(max(m["box"][2] for m in marks), max(m["box"][3] for m in marks))
                push = {"at": int(at), "release": int(rel), "zoom": round(min(2.4, max(1.35, 0.45 / max(span, 1e-3))), 3), "k": 1.1}
        menu = None
        if c.opts.get("menu") and marks:
            ov = ((c.unit.get("plugin") or {}).get("fisheye_mark") or {}).get("menu")
            if isinstance(ov, list) and ov:
                items = [str(x) for x in ov][:4]
            else:
                items = [c.title] + [n.strip() for n in NUMS.findall(c.text)][:2] + ["加入观察"]
            items = [t for t in dict.fromkeys(items) if t and 1 <= vlen(t) <= 6.2][:4]
            at_ = max(push["at"] + 18, marks[0]["f"] + 12) if push else marks[0]["f"] + 12  # 推镜到位、第一个焦点划完后弹出
            end_ = push["release"] if push else c.f1 - 8
            if items and end_ - at_ >= 30:
                menu = {"f": int(at_), "items": items, "hi": 0}
        return {
            "img": {"src": img["src"], "size": img["size"], "dark": img["dark"]},
            "rect": img["rect"], "pad": sp, "sheets": sheets[1:], "side": side,
            "headW": round(c.box[2] * EV_SIDE - 30, 1) if side else None,
            "landAt": int(land), "fullAt": int(full), "push": push, "marks": marks, "menu": menu,
        }

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        p = d["pad"]
        hr = head_rect(c)
        if d.get("headW"):
            hr[2] = min(hr[2], d["headW"])
        out = [hr]
        for k, sh in enumerate([{"rect": d["rect"]}] + d.get("sheets", [])):
            x, y, w, h = sh["rect"]
            out.append([bx + x - p, by + y - p, w + 2 * p, h + 2 * p, c.t1 + 6 * k])
        return out

    def events(self, d, c: SegCtx):
        ev = [{"f": m["f"], "slot": "marker_wipe", "pr": 1} for m in d["marks"]]
        if d["push"]:
            ev.append({"f": d["push"]["at"], "slot": "whoosh_deep", "w": 0.5, "pr": 2})
        if d["menu"]:
            ev.append({"f": d["menu"]["f"], "slot": "mech_tick", "pr": 1})
        return ev

    def impacts(self, d, c: SegCtx):
        return []
