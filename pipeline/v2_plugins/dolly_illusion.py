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

    def _cards_param(self, c):
        """P6-A 点名卡（本期编排可选）：units[i].plugin.dolly_illusion.cards = [{file, label?, logo?, cue?}, …]
        —— 每张卡在自己的口播 cue 亮起（没 cue = 回顾卡，到站即亮），说到之前压暗，绝不提前剧透；最多 6 张"""
        raw = ((c.unit.get("plugin") or {}).get("dolly_illusion") or {}).get("cards")
        if not isinstance(raw, list) or not raw or not c.image:
            return None
        out = []
        for it in raw[:6]:
            if not isinstance(it, dict):
                continue
            im = c.image(it.get("file"))
            if not im:
                continue
            lg = c.image(it.get("logo")) if it.get("logo") else None
            cue = it.get("cue")
            # 被点名的卡至少等落地 8 帧再亮（入场淡入期间亮起看不见"弹一下"）；回顾卡到站即亮
            f = max(c.cue(cue, c.t1 + 8), c.t1 + 8) if cue else c.t1
            out.append({"kind": "img", "src": im["src"], "size": im["size"], "f": int(f), "label": str(it.get("label") or "")[:8],
                        "logo": {"src": lg["src"], "size": lg["size"]} if lg else None, "dim": bool(cue)})
        return out if len(out) >= 2 else None

    def _src(self, c):
        pc = self._cards_param(c)
        if pc:
            return pc
        if c.prim == "flow":
            # P6-A：流程节点也按口播逐张点名（说到前压暗，说到时推近特写）
            return [{"kind": "text", "text": it["text"].strip(), "f": int(max(it["f"], c.t1 + 8)), "dim": True} for it in (c.d.get("items") or [])[:6] if it.get("text")]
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
        roll = any(cd.get("dim") for cd in cards)  # 点名卡模式：没有常亮的核心卡，谁被说到谁亮
        hi = -1 if roll else (n - 1) if c.prim == "flow" else int(c.d.get("core") or 0)
        h0 = hi if hi >= 0 else n - 1
        others = sorted((i for i in range(n) if i != h0), key=lambda i: hash01(c.station_id, "rank", i))
        rank = {h0: 0}
        for r, i in enumerate(others, 1):
            rank[i] = r
        out = []
        for i, cd in enumerate(cards):
            row, col = divmod(i, cols)
            out.append(dict(cd, col=col, row=row, rank=rank[i], idx=i))
        stay = c.f1 - c.t1
        od, cdur = (30, 26) if stay >= 110 else (22, 18)
        if roll:  # 点名卡：最后一张亮起后，在 burst 聚拢口播（"这四家叫四大金刚"）处拉开纵深
            open_ = max(int(c.d.get("gather") or 0), max(int(cd["f"]) for cd in cards) + 20)
        elif c.prim == "flow":
            open_ = max(int(it["f"]) for it in cards) + 14
        else:
            open_ = int(c.d.get("gather") or (c.t1 + stay // 2))
        # 留不出"展开 + 拐角"就先砍拐角，再压短展开——拉开纵深必须卡在口播上，宁可少一个镜头也不提前
        if open_ + od + cdur + 8 > c.f1 - 14:
            cdur = 0
        if open_ + od + 8 > c.f1 - 14:
            od = 22
        open_ = int(max(c.t1 + 30, min(open_, c.f1 - 14 - od - cdur - 8)))
        sign = 1 if hash01(c.station_id, "yaw") > 0.5 else -1
        yaw = (20 if c.aspect == "9:16" else 28) * sign  # P6-A：拐角摆幅加大，真 3D 一眼可辨
        flat = {"fov": 4.0, "W": 12.0, "yaw": 0.0, "el": 0.0}
        wide = {"fov": 46.0, "W": 9.4, "yaw": float(yaw) * 0.35, "el": 6.0}
        keys = [{"f": int(c.t1), "shot": flat}, {"f": open_, "shot": dict(flat, W=11.75)}, {"f": open_ + od, "shot": wide}]
        if cdur:
            keys += [{"f": open_ + od + cdur, "shot": {"fov": 32.0, "W": 11.4, "yaw": float(yaw), "el": 11.0}},
                     {"f": int(c.f1 + 30), "shot": {"fov": 30.0, "W": 11.06, "yaw": float(yaw) * 1.08, "el": 9.5}}]
        else:
            keys += [{"f": int(c.f1 + 30), "shot": dict(wide, W=9.0, yaw=float(yaw) * 0.9, el=10.0)}]
        return {"area": area, "cols": cols, "rows": rows, "cards": out, "keys": keys, "hi": hi,
                "fontPx": int(A["type"]["h2"] * (0.8 if n > 3 else 1.0)), "minPx": int(A["minFont"])}

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        x, y, w, h = d["area"]
        return [head_rect(c), [bx + x, by + y, w, h, c.t1]]

    def events(self, d, c: SegCtx):
        k = d["keys"]
        ev = [{"f": k[1]["f"], "slot": "whoosh_deep", "pr": 3}]
        lit = [cd for cd in d["cards"] if cd.get("dim")] if d["hi"] < 0 else (d["cards"] if c.prim == "flow" else [])
        ev += [{"f": cd["f"], "slot": "tech_pulse", "pr": 1} for cd in lit]
        if c.prim == "burst" and not lit:
            ev.append({"f": d["cards"][0]["f"], "slot": "burst_boom", "w": 0.6, "pr": 2})
        if len(k) >= 5:
            ev.append({"f": k[3]["f"] - 4, "slot": "flash_snap", "v": "shine", "w": 0.6, "pr": 1})
        return ev

    def exposure(self, d, c: SegCtx):
        out = []
        for cd in d["cards"]:
            if cd["kind"] != "img":
                continue
            out.append([cd["src"], cd["f"], c.f1])
            if cd.get("logo"):
                out.append([cd["logo"]["src"], cd["f"], c.f1])
        return out

    def impacts(self, d, c: SegCtx):
        return []  # 镜头运动由插件自己演（Dolly Zoom）；再叠世界震屏会让卡面文字抖成虚影
