"""dolly_illusion —— 长焦扁平 → 3D 视错觉展开（P6-A · B 类 · 接管 flow / burst）：编译器侧

卡片：flow.items → 文字卡（每张在自己的口播 cue 高亮）；burst.imgs → 素材卡（boom 起每 3 帧依次高亮，core 卡常亮）。最多 6 张。
网格（平面态）：16:9 n≤3 → 1×n、4 → 2×2、5~6 → 3×2；9:16 n≤3 → 1 列、否则 2 列；3:4 n≤2 → 1 列、否则 2 列。
纵深 rank：结论卡（flow 末节点 / burst core）放最前 z=0，其余按 hash 打散交错到后面——平面态是整齐海报，拉开后才看出前后错落。
镜头关键帧（度）：flat {fov 4, W 12} 停到 open（flow = 末节点 cue + 14；burst = 聚拢 cue）→ od 帧 Dolly Zoom 到 wide {fov 38, W 11}
→ cd 帧摆到拐角 corner {fov 30, W 11.4, yaw ±20（9:16 ±16）, el 9} → 末尾 drift {W ×0.97}。
"""
from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import hash01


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



def grid(n, aspect):
    if aspect == "16:9":
        return (n, 1) if n <= 3 else (2, 2) if n == 4 else (3, 2)
    if aspect == "9:16":
        return (1, n) if n <= 3 else (2, (n + 1) // 2)
    return (1, n) if n <= 2 else (2, (n + 1) // 2)


class Plugin(BasePlugin):
    ID = "dolly_illusion"

    def _src(self, c):
        if c.prim == "flow":
            return [{"kind": "text", "text": it["text"].strip(), "f": int(it["f"])} for it in (c.d.get("items") or [])[:6] if it.get("text")]
        boom = int(c.d.get("boom") or c.t1)
        return [{"kind": "img", "src": im["src"], "size": im["size"], "f": boom + 3 * i} for i, im in enumerate((c.d.get("imgs") or [])[:6])]

    def eligible(self, c: SegCtx):
        cards = self._src(c)
        if len(cards) < 3:
            return None
        return 0.72 if c.prim == "burst" else 0.55

    def build(self, c: SegCtx):
        A = c.A
        _bx, _by, bw, bh = c.box
        top = head_h(A) + 24
        area = [0.0, float(top), float(bw), float(bh - top)]
        cards = self._src(c)
        n = len(cards)
        cols, rows = grid(n, c.aspect)
        hi = (n - 1) if c.prim == "flow" else int(c.d.get("core") or 0)
        others = sorted((i for i in range(n) if i != hi), key=lambda i: hash01(c.station_id, "rank", i))
        rank = {hi: 0}
        for r, i in enumerate(others, 1):
            rank[i] = r
        out = []
        for i, cd in enumerate(cards):
            row, col = divmod(i, cols)
            out.append(dict(cd, col=col, row=row, rank=rank[i], idx=i))
        stay = c.f1 - c.t1
        od, cdur = (30, 26) if stay >= 110 else (22, 18)
        if c.prim == "flow":
            open_ = max(int(it["f"]) for it in cards) + 14
        else:
            open_ = int(c.d.get("gather") or (c.t1 + stay // 2))
        open_ = int(max(c.t1 + 30, min(open_, c.f1 - od - cdur - 8)))
        sign = 1 if hash01(c.station_id, "yaw") > 0.5 else -1
        yaw = (16 if c.aspect == "9:16" else 20) * sign
        flat = {"fov": 4.0, "W": 12.0, "yaw": 0.0, "el": 0.0}
        keys = [
            {"f": int(c.t1), "shot": flat},
            {"f": open_, "shot": dict(flat, W=11.75)},
            {"f": open_ + od, "shot": {"fov": 42.0, "W": 11.0, "yaw": 0.0, "el": 4.0}},
            {"f": open_ + od + cdur, "shot": {"fov": 30.0, "W": 11.4, "yaw": float(yaw), "el": 9.0}},
            {"f": int(c.f1 + 30), "shot": {"fov": 30.0, "W": 11.06, "yaw": float(yaw) * 1.08, "el": 9.5}},
        ]
        return {"area": area, "cols": cols, "rows": rows, "cards": out, "keys": keys, "hi": hi,
                "fontPx": int(A["type"]["h2"] * (0.8 if n > 3 else 1.0)), "minPx": int(A["minFont"])}

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        x, y, w, h = d["area"]
        return [head_rect(c), [bx + x, by + y, w, h, c.t1]]

    def events(self, d, c: SegCtx):
        k = d["keys"]
        ev = [{"f": k[1]["f"], "slot": "whoosh_deep", "pr": 3}]
        if c.prim == "flow":
            ev += [{"f": cd["f"], "slot": "tech_pulse", "pr": 1} for cd in d["cards"]]
        else:
            ev.append({"f": d["cards"][0]["f"], "slot": "burst_boom", "w": 0.6, "pr": 2})
        ev.append({"f": k[3]["f"] - 4, "slot": "flash_snap", "v": "shine", "w": 0.6, "pr": 1})
        return ev

    def impacts(self, d, c: SegCtx):
        return [d["keys"][2]["f"]] if c.prim == "burst" else []
