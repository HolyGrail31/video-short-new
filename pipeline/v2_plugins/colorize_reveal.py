"""colorize_reveal —— 黑白旋焦上色（P6-A · A 类 · 接管 mood / evidence）：编译器侧

mood（出血版 bleed=True）：cover 铺满插件区，标题 / 副标题压图（揭示 60% 时浮现）；mood 原图比例版与 evidence：标题下整图 contain + 纸边。
揭示：revealAt = t1 + 4，时长 = 站点停留的 45%（夹在 45~72 帧，且留 ≥ 30 帧彩色定格）；evidence 版 soft = 0.55（旋转 / 动感模糊减半，图上信息更早可读）。
"""
from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import SPEC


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



def contain_in(r, size):
    x, y, w, h = r
    k = min(w / size[0], h / size[1])
    iw, ih = size[0] * k, size[1] * k
    return (x + (w - iw) / 2, y + (h - ih) / 2, iw, ih)


class Plugin(BasePlugin):
    ID = "colorize_reveal"

    def _img(self, c):
        if c.prim == "mood":
            return c.d.get("img")
        return (c.d.get("imgs") or [None])[0]

    def eligible(self, c: SegCtx):
        im = self._img(c)
        if not im:
            return None
        if c.prim == "mood":
            return 0.82 if im.get("bleed") else 0.66
        return 0.45  # 证物图上色只在钉段时上（低于 min_score，自动调度不会选）

    def build(self, c: SegCtx):
        im = self._img(c)
        _bx, _by, bw, bh = c.box
        cover = bool(c.prim == "mood" and im.get("bleed"))
        if cover:
            rect, pad, head = (0.0, 0.0, bw, bh), 0, False
        else:
            sp = SPEC["evidence"]["sheetPad"]
            top = head_h(c.A) + 24
            rect, pad, head = contain_in((sp, top + sp, bw - 2 * sp, bh - top - 2 * sp), im["size"]), sp, True
        stay = c.f1 - c.t1
        dur = int(max(45, min(72, round(stay * 0.45))))
        at = c.t1 + 4
        if at + dur > c.f1 - 30:
            dur = max(24, c.f1 - 30 - at)
        cap = {"title": c.title, "sub": c.sub, "at": int(at + dur * 0.6)} if cover and c.title else None
        return {
            "img": {"src": im["src"], "size": im["size"], "dark": bool(im.get("dark"))},
            "rect": [round(v, 2) for v in rect], "cover": cover, "pad": pad, "head": head,
            "revealAt": int(at), "revealDur": int(dur), "soft": 1.0 if c.prim == "mood" else 0.55, "caption": cap,
        }

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        x, y, w, h = d["rect"]
        p = d["pad"]
        return ([head_rect(c)] if d["head"] else []) + [[bx + x - p, by + y - p, w + 2 * p, h + 2 * p, c.t1]]

    def events(self, d, c: SegCtx):
        return [{"f": d["revealAt"], "slot": "whoosh_deep", "w": 0.6, "pr": 2},
                {"f": d["revealAt"] + d["revealDur"], "slot": "flash_snap", "v": "shine", "w": 0.7, "pr": 1}]

    def exposure(self, d, c: SegCtx):
        return [[d["img"]["src"], d["revealAt"] + int(d["revealDur"] * 0.6), c.f1]]  # 上色过半才算"看清"

    def impacts(self, d, c: SegCtx):
        return []
