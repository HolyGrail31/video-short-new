"""fisheye_mark —— 鱼眼凸起 + 摩尔纹荧光笔（P6-A · A 类 · 接管 evidence）：编译器侧

几何（站点内容坐标的插件宿主 = ctx.box 原点）：标题 headH + 24 之下，整图 contain 零裁切（四周留 sheetPad 纸边）。
时间轴：t1 镜头抵达 → landAt（+14）纸面落定 → fullAt（+fullViewMin 20）完整全貌 → push.at = max(首个 mark cue, fullAt) 推镜
→ 各 mark 按口播 cue 划荧光笔（12 帧擦入）→ release = f1 − releaseBefore 回到全貌。推镜窗口 < 24 帧时只划笔不推镜。
"""
import re

from v2_plugins import BasePlugin, SegCtx
from v2_plugins._core import SPEC
import v2_assets as VA  # P6-A 素材容纳层：4~6 格同屏陈列 / Logo 角标 / 点名聚光 / 低清安全（编译器装配进 d.imgs，本插件照单渲染）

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


def sheet_rects(n, area, land, imgs=None):
    """与 v2_compile.sheet_rects / Prims.sheetRects 同式"""
    x, y, w, h = area
    if n < 2:
        return [area]
    if n >= 4:
        return VA.justify_rects(imgs, area, SPEC["evidence"]["sheetPad"]) if imgs else VA.grid_rects(n, area, land)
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
        imgs = c.d.get("imgs") or []
        if not imgs:
            return None
        if len(imgs) != 1 and c.by != "pin":
            return None  # 鱼眼+右键菜单只用于单一大图，2~6 格多图留给内置证物透镜（悬浮+黄笔+聚光）
        has_marks = bool(c.d.get("marks"))
        if has_marks:
            return 0.88 if c.tier in ("S", "A") else 0.76
        return 0.80 if c.tier in ("S", "A") else 0.70

    def _geom(self, c):
        """与内置 evidence 同版式：横屏单图 → 标题占左 25% 侧栏、图占右 75% 全高；其余 → 标题在上、图区在下；2~3 张按 sheet_rects 排布。
        矩形全部以 ctx.box 为原点（9:16 宽度已扣交互区预留）。"""
        E = SPEC["evidence"]
        A = c.A
        _bx, _by, bw, bh = c.box
        all_ = c.d.get("imgs") or []
        asset = any(im.get("cap") for im in all_)  # 素材容纳层打开的新计划：证物纸带 cap（旧计划 / --no-plugins 不会走到插件）
        imgs = all_[: (VA.AS["galleryMax"] if asset else 3)]
        land = A["w"] > A["h"]
        side = land and (len(imgs) == 1 or len(imgs) >= 4)  # 与 v2_compile.ev_side 同式（P6-A 横屏 4~6 格陈列标题收左栏）
        if side:
            area = (bw * EV_SIDE, 0.0, bw * (1 - EV_SIDE), bh)
        else:
            y0 = head_h(A) + 10
            area = (0.0, float(y0), bw, bh - y0)
        sp = E["sheetPad"]
        sheets = []
        for k, (im, r) in enumerate(zip(imgs, sheet_rects(len(imgs), area, land, imgs))):
            ix, iy, iw, ih = VA.cap_rect(contain_in((r[0] + sp, r[1] + sp, r[2] - 2 * sp, r[3] - 2 * sp), im["size"], top=not land), im["size"], im.get("cap"), not land)
            sh = {"src": im["src"], "size": im["size"], "dark": bool(im.get("dark")), "rect": [round(ix, 2), round(iy, 2), round(iw, 2), round(ih, 2)]}
            sh["_cell"] = (ix - sp, iy - sp, iw + 2 * sp, ih + 2 * sp, (im["cap"] * im["size"][0] / max(1.0, iw)) if im.get("cap") else None)
            if isinstance(im.get("badge"), dict):
                bw, bh = VA.badge_box(iw, ih, im["badge"]["size"])
                sh["badge"] = {"src": im["badge"]["src"], "size": im["badge"]["size"], "w": bw, "h": bh, "f": int(c.t1 + 14 + 6 * k + VA.AS["badge"]["delay"])}
            sheets.append(sh)
        spots = []
        for sp_ in c.d.get("spot") or []:  # P6-A 成组聚光：按本插件自己的版式重算倍率与锚点（ctx.box 坐标）
            ix_ = [i for i in sp_["i"] if i < len(sheets)]
            if ix_:
                z, ox, oy = VA.spot_group([sheets[i]["_cell"] for i in ix_], area)
                spots.append({"i": ix_, "f": sp_["f"], "to": sp_["to"], "z": z, "o": [ox, oy]})
        for sh in sheets:
            sh.pop("_cell", None)
        self._spots = spots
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
        if marks:
            rel = int(min(max(rel, marks[-1]["f"] + 30), c.f1 - E["releaseDur"] - 2))
            at = max(marks[0]["f"], full)
            if rel - at >= 24:
                span = max(max(m["box"][2] for m in marks), max(m["box"][3] for m in marks))
                push = {"at": int(at), "release": int(rel), "zoom": round(min(2.4, max(1.35, 0.45 / max(span, 1e-3))), 3), "k": 1.1}
        else:
            if rel - full >= 24:
                at = full + 15 if rel - (full + 15) >= 42 else full
                push = {"at": int(at), "release": int(rel), "zoom": 1.55, "k": 1.05}
        menu = None
        if c.opts.get("menu", True) and len(sheets) == 1:
            ov = ((c.unit.get("plugin") or {}).get("fisheye_mark") or {}).get("menu")
            if isinstance(ov, list) and ov:
                items = [str(x).strip() for x in ov if str(x).strip()][:3]
            else:
                title_s = (c.title or "").strip()
                kicker_s = (c.kicker or "").strip()
                cands = []
                for nt in (c.d.get("notes") or []):
                    lb = f"{nt.get('label', '')}{nt.get('value', '')}".strip()
                    if lb:
                        cands.append((0, lb))
                if c.sub:
                    cands.append((1, c.sub.strip()))
                for seg_p in re.split(r"[，。！？、；：,:;!\?\s]+", c.text or ""):
                    p_ = seg_p.strip()
                    if len(p_) < 3:
                        continue
                    if p_ in (title_s, kicker_s, "证物") or (title_s and p_ in title_s):
                        continue
                    has_num = bool(NUMS.search(p_))
                    if vlen(p_) > 8.5:
                        m_ = NUMS.search(p_)
                        if m_:
                            lo = max(0, m_.start() - 3)
                            p_ = p_[lo: lo + 8]
                        else:
                            p_ = p_[:8]
                    cands.append((1 if has_num else 2, p_))
                cands.sort(key=lambda x: x[0])
                items = []
                for _, t in cands:
                    if t and t not in items and t != title_s and t != "证物" and 2 <= vlen(t) <= 9.0:
                        items.append(t)
                    if len(items) >= 3:
                        break
            at_ = (push["at"] + 16) if push else (marks[0]["f"] + 12 if marks else full + 8)
            end_ = push["release"] if push else (c.f1 - 8)
            if len(items) >= 2 and end_ - at_ >= 24:
                menu = {"f": int(at_), "items": items, "hi": 0}
        return {
            "frameless": bool(c.opts.get("frameless", True)),
            "img": dict({"src": img["src"], "size": img["size"], "dark": img["dark"]}, **({"badge": img["badge"]} if img.get("badge") else {})),
            **({"spot": self._spots} if self._spots else {}),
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

    def exposure(self, d, c: SegCtx):
        out = [[d["img"]["src"], d["landAt"], c.f1]] + [[sh["src"], d["landAt"] + 6 * (k + 1), c.f1] for k, sh in enumerate(d.get("sheets") or [])]
        allsh = [d["img"]] + list(d.get("sheets") or [])
        out += [[sh["badge"]["src"], sh["badge"]["f"], c.f1] for sh in allsh if sh.get("badge")]  # P6-A Logo 角标随宿主图
        for sp_ in d.get("spot") or []:  # P6-A 点名聚光窗口（第 4 项 "focus"）
            for i in sp_["i"]:
                out.append([allsh[i]["src"], sp_["f"], sp_["to"], "focus"])
                if allsh[i].get("badge"):
                    out.append([allsh[i]["badge"]["src"], sp_["f"], sp_["to"], "focus"])
        return out

    def impacts(self, d, c: SegCtx):
        return []
