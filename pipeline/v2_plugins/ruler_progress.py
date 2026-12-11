"""ruler_progress —— 精密标尺进度条（P6-A · A 类 · 接管 bars / notes）：编译器侧

数据：bars.rows（label / value / num / f）或 notes.items（value 里解析首个数字）；最多 4 把尺。
量程：bars 且同单位 → 共用 [lo, hi]；否则每把尺各自量程。hi = nice(max·1.12)，lo = 0（有负数则 nice 向下取整），
主刻度 step = nice(量程 / 8)（1 / 2 / 2.5 / 5 × 10^k），次刻度 = step / 5（太密则 / 2）。
行几何：标题下 24px 起，行高 = min(可用高 / n, 3.2·num)，整块按 0.42 视觉重心垂直居中；读数行 = 0.92·num，标尺带 = clamp(0.42·行高, 56, 110)。
"""
import math
import re

from v2_plugins import BasePlugin, SegCtx

NUM = re.compile(r"[+\-−]?\d+(?:\.\d+)?")
RANGE = re.compile(r"([+\-−]?\d+(?:\.\d+)?)\s*[%％]?\s*(?:~|～|—|–|至|到|-)\s*([+\-−]?\d+(?:\.\d+)?)")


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



def nice(x, up=True):
    if x <= 0:
        return 0.0
    e = math.floor(math.log10(x))
    b = 10 ** e
    for m in ((1, 2, 2.5, 5, 10) if up else (10, 5, 2.5, 2, 1)):
        if (up and m * b >= x - 1e-12) or (not up and m * b <= x + 1e-12):
            return float(m * b)
    return float(10 * b if up else b)


def parse_range(v):
    m = RANGE.search(v or "")
    if not m:
        return None
    a, b = (float(x.replace("−", "-")) for x in m.groups())
    return (a, b) if b > a else None


def parse(v):
    m = NUM.search(v or "")
    if not m:
        return None, ""
    num = float(m.group(0).replace("−", "-"))
    return num, (v[: m.start()] + v[m.end():]).strip()


class Plugin(BasePlugin):
    ID = "ruler_progress"

    def _rows(self, c):
        out = []
        src = c.d.get("rows") if c.prim == "bars" else c.d.get("items")
        for it in (src or [])[:4]:
            val = (it.get("value") or "").strip()
            num = it.get("num")
            n2, unit = parse(val)
            num = float(num) if isinstance(num, (int, float)) else n2
            if num is None or not val:
                continue
            rg = parse_range(val)  # 「1%~4%」「3.5-6.5」：区间值 → 标尺上画一段区间，而不是只取第一个数
            out.append({"f": int(it["f"]), "label": (it.get("label") or c.title or "").strip()[:12], "value": val, "num": rg[0] if rg else num, "num2": rg[1] if rg else None, "unit": unit})
        return out

    def eligible(self, c: SegCtx):
        rows = self._rows(c)
        if not rows:
            return None
        return 0.72 if c.prim == "bars" else 0.58

    def build(self, c: SegCtx):
        A = c.A
        T = A["type"]
        _bx, _by, bw, bh = c.box
        rows = self._rows(c)
        shared = c.prim == "bars" and len({r["unit"] for r in rows}) == 1
        def rng(vals):
            hi = nice(max(max(vals) * 1.12, 1e-6)) if max(vals) > 0 else 0.0
            lo = -nice(-min(vals) * 1.12) if min(vals) < 0 else 0.0
            if hi - lo <= 0:
                hi = lo + 1.0
            step = nice((hi - lo) / 8)
            # 对齐：lo / hi 落在 step 整数倍上
            lo = math.floor(lo / step + 1e-9) * step
            hi = math.ceil(hi / step - 1e-9) * step
            return lo, hi, step
        g = rng([v for r in rows for v in (r["num"], r["num2"]) if v is not None]) if shared else None
        top = head_h(A) + 24
        avail = bh - top
        lab_min = max(46.0, A["minFont"] / 0.6)  # 读数行至少容得下 minFont 的标签字
        cap = max(1, int(avail // (lab_min + 18 + 40 + 12)))  # 挂件让位后可用高变矮：最多放几把尺
        rows = rows[:cap]
        n = max(1, len(rows))
        few = n <= 2  # 只有 1~2 把尺：尺子加高加粗，读数更大（站点主体要撑起画面，G-FILL ≥ 35%）
        rh = min(avail / n, T["num"] * (5.0 if few else 3.2))
        y0 = top + max(0.0, (avail - rh * n) * 0.42)
        label_h = round(min(T["num"] * (1.25 if few else 0.92), max(lab_min, rh * 0.32)), 1)
        band_h = round(min(240.0 if n == 1 else 170.0 if few else 110.0, max(40.0, rh - label_h - 30)), 1)
        out = []
        for i, r in enumerate(rows):
            lo, hi, step = g if g else rng([v for v in (r["num"], r["num2"]) if v is not None])
            px_per_minor = bw / ((hi - lo) / (step / 5))
            minor = step / 5 if px_per_minor >= 10 else step / 2
            y = y0 + i * rh
            out.append({
                "f": min(r["f"], c.f1 - 48), "land": min(r["f"], c.f1 - 48) + 22, "label": r["label"], "value": r["value"], "num": r["num"], "num2": r["num2"],
                "lo": round(lo, 6), "hi": round(hi, 6), "step": round(step, 6), "minor": round(minor, 6),
                "y": round(y, 1), "h": round(rh, 1), "labelH": label_h, "bandY": round(label_h + 18, 1), "bandH": band_h,
            })
        return {"rows": out, "x": 0, "w": round(bw, 1)}

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        return [head_rect(c)] + [[bx + d["x"], by + r["y"], d["w"], r["bandY"] + r["bandH"] + 8, c.t1] for r in d["rows"]]

    def events(self, d, c: SegCtx):
        ev = []
        for r in d["rows"]:
            ev.append({"f": r["f"], "slot": "mech_tick", "pr": 1})
            ev.append({"f": r["land"], "slot": "tech_pulse", "pr": 2})
        return ev

    def impacts(self, d, c: SegCtx):
        return []
