"""route_3d —— 3D 地球航线 / 资金飞线（P6-A · B 类 · 接管 flow）：编译器侧

节点 = flow.items（2~5 个，cue 帧 = 节点点亮帧）。节点文字里出现港口 / 城市名（下表）时落到真实经纬度；
命中 < 2 个时全部用确定性合成坐标（hash 抖动的东向路径，避免把不相关的话题钉到真实地理上）。
姿态关键帧：t1 起 24 帧从偏 0.6 rad 处转到第 1 站；第 j 站 cue 前 arcLead 帧起转到「上一站→这一站」中点（经度展开防跳变）。
标牌：口播原句按活跃字号折成 ≤2 行（宽 ≤ 画布 36%）。
"""
import math

from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import hash01, hash_signed

CITIES = {
    "上海": (31.23, 121.47), "宁波": (29.87, 121.55), "舟山": (30.0, 122.1), "杭州": (30.27, 120.15), "深圳": (22.54, 114.06), "广州": (23.13, 113.26),
    "青岛": (36.07, 120.38), "天津": (39.08, 117.2), "厦门": (24.48, 118.09), "大连": (38.91, 121.6), "北京": (39.9, 116.4), "香港": (22.32, 114.17),
    "台北": (25.03, 121.56), "高雄": (22.62, 120.3), "釜山": (35.18, 129.08), "首尔": (37.57, 126.98), "东京": (35.68, 139.69), "横滨": (35.44, 139.64),
    "新加坡": (1.35, 103.82), "曼谷": (13.76, 100.5), "胡志明": (10.82, 106.63), "雅加达": (-6.21, 106.85), "马尼拉": (14.6, 120.98), "孟买": (19.08, 72.88),
    "迪拜": (25.2, 55.27), "吉达": (21.49, 39.19), "鹿特丹": (51.92, 4.48), "汉堡": (53.55, 9.99), "安特卫普": (51.22, 4.4), "伦敦": (51.51, -0.13),
    "巴黎": (48.86, 2.35), "马赛": (43.3, 5.37), "热那亚": (44.41, 8.93), "日内瓦": (46.2, 6.14), "哥本哈根": (55.68, 12.57), "莫斯科": (55.76, 37.62),
    "洛杉矶": (34.05, -118.24), "长滩": (33.77, -118.19), "西雅图": (47.61, -122.33), "纽约": (40.71, -74.0), "休斯顿": (29.76, -95.37), "温哥华": (49.28, -123.12),
    "悉尼": (-33.87, 151.21), "墨尔本": (-37.81, 144.96), "拉各斯": (6.52, 3.38), "蒙巴萨": (-4.04, 39.67), "德班": (-29.86, 31.02), "桑托斯": (-23.96, -46.33),
    "巴拿马": (8.98, -79.52), "苏伊士": (29.97, 32.53), "檀香山": (21.31, -157.86), "旧金山": (37.77, -122.42), "迈阿密": (25.76, -80.19),
    "中国": (35.0, 105.0), "美国": (39.0, -98.0), "欧洲": (50.0, 10.0), "日本": (36.0, 138.0), "韩国": (36.5, 127.8), "东南亚": (5.0, 110.0), "非洲": (2.0, 20.0), "中东": (26.0, 48.0),
}
RAD = math.pi / 180
RATIO_W = 0.36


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



def vlen(t):
    return sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (t or ""))


def wrap2(text, units):
    """贪心折行，最多 2 行；超出时第 2 行截断加省略号"""
    out, cur = [], ""
    for ch in text:
        if cur and vlen(cur + ch) > units:
            out.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        out.append(cur)
    if len(out) > 2:
        sec = out[1]
        while sec and vlen(sec + "…") > units:
            sec = sec[:-1]
        out = [out[0], sec + "…"]
    return out


def city_of(text):
    hits = [(len(k), k) for k in CITIES if k in (text or "")]
    return max(hits)[1] if hits else None


def sph(lat, lon):
    return (math.cos(lat) * math.sin(lon), math.sin(lat), math.cos(lat) * math.cos(lon))


class Plugin(BasePlugin):
    ID = "route_3d"

    def eligible(self, c: SegCtx):
        items = c.d.get("items") or []
        if len(items) < 2:
            return None
        hits = sum(1 for it in items if city_of(it.get("text")))
        if hits >= 2:
            return 0.92
        # P6-A 审计：节点里没有 ≥2 个真实城市 / 港口时，地球航线只能用合成坐标——画面在讲"地理航线"、口播在讲别的，
        # 属于语义错配：自动 / 点菜调度不上（让给 dolly_illusion / 内置 flow），只有钉段才上
        return 0.58 if c.by == "pin" else None

    def build(self, c: SegCtx):
        A = c.A
        _bx, _by, bw, bh = c.box
        top = head_h(A) + 24
        area = (0.0, float(top), float(bw), float(bh - top))
        items = (c.d.get("items") or [])[:5]
        cities = [city_of(it.get("text")) for it in items]
        real = sum(1 for x in cities if x) >= 2
        nodes = []
        lat, lon = 24.0 * RAD, 100.0 * RAD
        for j, it in enumerate(items):
            ct = cities[j] if real else None
            if ct:
                lat, lon = CITIES[ct][0] * RAD, CITIES[ct][1] * RAD
            elif j:
                lon = lon + (30 + 16 * hash01(c.station_id, "lon", j)) * RAD
                lat = max(-35 * RAD, min(50 * RAD, lat + 14 * RAD * hash_signed(c.station_id, "lat", j)))
            fsA = A["type"]["body"]
            units = bw * RATIO_W / fsA - 1.4
            nodes.append({"f": int(it["f"]), "lat": round(lat, 5), "lon": round(lon, 5), "lines": wrap2(it["text"].strip(), units), "city": ct or ""})
        # 姿态关键帧：经度展开（相邻目标差限制在 ±π 内）
        def target(j):
            a = sph(nodes[j]["lat"], nodes[j]["lon"])
            if j == 0:
                v = a
            else:
                b = sph(nodes[j - 1]["lat"], nodes[j - 1]["lon"])
                v = tuple(x + y for x, y in zip(a, b))
            n = math.sqrt(sum(x * x for x in v)) or 1.0
            v = tuple(x / n for x in v)
            return -math.atan2(v[0], v[2]), math.asin(max(-1.0, min(1.0, v[1]))) * 0.8
        lead, dur = 16, 22
        y0, p0 = target(0)
        keys = [{"f": int(c.t1), "dur": 1, "yaw": round(y0 + 0.6, 5), "pitch": round(p0 * 0.6, 5)}, {"f": int(c.t1), "dur": 24, "yaw": round(y0, 5), "pitch": round(p0, 5)}]
        prev = y0
        for j in range(1, len(nodes)):
            yj, pj = target(j)
            while yj - prev > math.pi:
                yj -= 2 * math.pi
            while yj - prev < -math.pi:
                yj += 2 * math.pi
            keys.append({"f": int(max(keys[-1]["f"] + 4, nodes[j]["f"] - lead - 6)), "dur": 26, "yaw": round(yj, 5), "pitch": round(pj, 5)})
            prev = yj
        return {"area": [round(v, 1) for v in area], "radius": 0.46, "nodes": nodes, "keys": keys, "spin": -0.0009, "arcLead": lead, "arcDur": dur}

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        x, y, w, h = d["area"]
        return [head_rect(c), [bx + x, by + y, w, h, c.t1]]

    def events(self, d, c: SegCtx):
        ev = [{"f": c.t1 + 2, "slot": "whoosh_deep", "w": 0.6, "pr": 2}]
        n = len(d["nodes"])
        for j, nd in enumerate(d["nodes"]):
            ev.append({"f": nd["f"], "slot": "tech_pulse", "pr": 1, **({"v": "reveal"} if j == n - 1 and n > 1 else {})})
        return ev

    def impacts(self, d, c: SegCtx):
        return []
