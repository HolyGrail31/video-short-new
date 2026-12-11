"""card_eruption —— 天女散花 3D 翻转（C 类 hero_fx）：编译器侧"""
import re
from v2_plugins import BasePlugin, SegCtx


class Plugin(BasePlugin):
    ID = "card_eruption"

    def eligible(self, c: SegCtx):
        if len(c.imgs) < 3:
            return None
        score = 0.65
        if c.k <= 1:
            score += 0.25
        if c.tier in ("S", "A"):
            score += 0.15
        if len(c.imgs) >= 5:
            score += 0.15
        return min(1.0, score)

    def build(self, c: SegCtx):
        imgs = [{"src": im["src"], "size": im["size"], "dark": bool(im.get("dark", True))} for im in c.imgs[:6]]
        dur = max(60, c.f1 - c.t1)

        boom = int(c.d.get("boom") or (c.t1 + min(22, int(dur * 0.16))))
        boom = max(c.t1 + 8, min(boom, c.f1 - 48))

        gather = c.d.get("gather")
        if gather and int(gather) > boom + 16:
            flip = int(gather) - 18
            land = int(gather) + 8
        else:
            flip = boom + max(24, int(dur * 0.24))
            land = flip + max(24, int(dur * 0.20))

        flip = max(boom + 16, min(flip, c.f1 - 36))
        land = max(flip + 16, min(land, c.f1 - 18))

        raw_pieces = [p.strip() for p in re.split(r"[，。！？、；：\s]+", c.text or "") if 2 <= len(p.strip()) <= 8]
        tags = raw_pieces[:4] if raw_pieces else [c.title or "核心信号"]

        return {
            "imgs": imgs,
            "coreIdx": int(c.d.get("core", 0)) if imgs else 0,
            "cardTitle": (c.title or "核心结论")[:10],
            "cardSub": (c.sub or c.kicker or "")[:14],
            "tags": tags,
            "boomAt": boom,
            "flipAt": flip,
            "landAt": land,
            "endAt": c.f1,
        }

    def l1_rects(self, d, c: SegCtx):
        x, y, w, h = c.box
        return [[x, y, w, h, c.t1]]

    def events(self, d, c: SegCtx):
        return [
            {"f": d["boomAt"], "slot": "burst_boom", "w": 0.9},
            {"f": d["flipAt"], "slot": "paper_flip", "w": 0.7},
            {"f": d["landAt"], "slot": "whoosh_deep", "w": 0.6},
        ]

    def impacts(self, d, c: SegCtx):
        return [d["boomAt"], d["landAt"]]