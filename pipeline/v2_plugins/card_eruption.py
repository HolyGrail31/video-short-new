"""card_eruption —— C 类 hero_fx 3D 爆卡同化阵：编译器侧语义评分、口播帧号对齐与门禁几何"""
import re
from v2_plugins import BasePlugin, SegCtx

_ERUPTION_KEYWORDS = (
    "铺天盖地",
    "刷屏",
    "泛滥",
    "满屏",
    "全网",
    "到处",
    "海量",
    "扎堆",
    "同质",
    "风口",
    "泡沫",
    "跟风",
    "狂欢",
    "暴涨",
    "暴跌",
    "爆发",
    "涌入",
    "恐慌",
    "情绪",
    "一窝蜂",
    "割韭菜",
    "商业机会",
)

_SUMMARY_KEYWORDS = _ERUPTION_KEYWORDS + (
    "分成",
    "三类",
    "几类",
    "全是",
    "都是",
    "其实",
    "本质",
    "背后",
    "真相",
    "绕不开",
    "盘点",
    "汇总",
    "一共",
    "统统",
    "避坑",
)

_PUNCT_RE = re.compile(r"[，。！？、；：\"'“”‘’（）()【】\[\]\s]+")


def _clean_short(text: str, max_len: int) -> str:
    s = _PUNCT_RE.sub("", (text or "").strip())
    return s[:max_len]


def _extract_snippets(c: SegCtx) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()

    def push(raw: str, limit: int = 10):
        t = _clean_short(raw, limit)
        if len(t) >= 2 and t not in seen:
            seen.add(t)
            out.append(t)

    push(c.title, 10)
    push(c.sub, 10)
    push(c.kicker, 8)

    for ln in c.lines or []:
        raw_line = (ln.get("text") or "").strip()
        parts = [p for p in _PUNCT_RE.split(raw_line) if len(p) >= 2]
        for p in parts:
            push(p, 10)
            if len(out) >= 6:
                return out

    if not out:
        out.append("核心焦点")
    return out[:6]


class Plugin(BasePlugin):
    ID = "card_eruption"

    def eligible(self, c: SegCtx):
        if not c.imgs or c.dur_sec < 4.0:
            return None
        corpus0 = f"{c.title or ''} {c.kicker or ''} {c.sub or ''} {c.text or ''}"
        hit_strict = any(kw in corpus0 for kw in _ERUPTION_KEYWORDS)
        hit_summary = any(kw in corpus0 for kw in _SUMMARY_KEYWORDS)
        ov = ((c.unit.get("plugin") or {}).get("card_eruption") or {})
        unified_mode = bool(ov.get("unifiedMode", c.opts.get("unifiedMode", False)))
        ents = c.unit.get("entities") or []
        is_multi_ent_intro = len(ents) >= 2 and not hit_summary and not unified_mode

        if c.by == "auto":
            if not hit_strict or c.prim != "burst":
                return None
        elif c.by == "pick":
            if is_multi_ent_intro:
                return None  # 逐家认牌子/逐个介绍实体段留给 3D 走廊或证物陈列，不强行上爆卡毁叙事
            if c.prim == "evidence":
                if c.d.get("marks") or any(isinstance(im.get("badge"), dict) for im in (c.d.get("imgs") or [])):
                    return None
                if not hit_summary:
                    return None
            elif c.prim != "burst":
                return None

        score = (0.86 if c.by == "pick" else 0.68) if c.prim == "burst" else 0.62
        if len(c.imgs) >= 3:
            score += 0.12
        elif len(c.imgs) >= 2:
            score += 0.06
        if c.tier in ("S", "A"):
            score += 0.06
        if hit_summary:
            score += 0.12
        if score < 0.55:
            return None
        return min(0.98, round(score, 3))

    def build(self, c: SegCtx):
        imgs = [
            {
                "src": im["src"],
                "size": [int(im["size"][0]), int(im["size"][1])],
                "dark": bool(im.get("dark", False)),
            }
            for im in (c.imgs or [])[:6]
        ]

        core = 0
        if c.prim == "burst" and isinstance(c.d, dict):
            cand = c.d.get("core")
            if isinstance(cand, int) and 0 <= cand < len(imgs):
                core = cand

        t1 = int(c.t1)
        f1 = int(c.f1)
        dur = max(1, f1 - t1)

        lit_at = t1

        # 先定翻转同化帧：优先严丝合缝对齐 burst.gather（或尾句口播），并保证最终态在 f1 - 28 前完成
        erupt_min = t1 + 20  # 守红线 #4/#5：爆发前中心证物在手机屏内完整露脸 >= 20 帧
        flip_min_abs = erupt_min + 24  # 保底爆发飞行 + 卡片露出 >= 30f（(flip+12)-(erupt+6) >= 30）
        flip_max = max(flip_min_abs, f1 - 44)
        default_flip = max(flip_min_abs, min(flip_max, t1 + int(dur * 0.56)))
        if c.prim == "burst" and isinstance(c.d, dict) and isinstance(c.d.get("gather"), (int, float)):
            raw_flip = int(c.d["gather"])
        elif c.lines and len(c.lines) >= 3:
            raw_flip = int(c.cue(c.lines[-1].get("text", ""), default_flip))
        else:
            raw_flip = default_flip
        flip_at = max(flip_min_abs, min(flip_max, raw_flip))

        # 再反推爆卡帧：不再无脑吃内置 burst 的 t1+4 假 boom；紧贴翻转前 24~28 帧爆发，不拖沓不干等
        ideal_erupt = flip_at - 26
        if c.lines and len(c.lines) >= 2:
            line2_f = int(c.cue(c.lines[1].get("text", ""), ideal_erupt))
            raw_erupt = line2_f if (erupt_min <= line2_f <= flip_at - 22) else ideal_erupt
        else:
            raw_erupt = ideal_erupt
        erupt_max = max(erupt_min, flip_at - 24)
        erupt_at = max(erupt_min, min(erupt_max, raw_erupt))

        settle_at = min(erupt_at + 26, max(erupt_at + 18, flip_at - 2))
        flip_done_at = min(flip_at + 24, max(flip_at + 14, f1 - 28))

        ov = ((c.unit.get("plugin") or {}).get("card_eruption") or {})
        unified_mode = bool(ov.get("unifiedMode", c.opts.get("unifiedMode", False)))

        kicker_clean = _clean_short(c.kicker or "", 6)
        title_clean = _clean_short(c.title or "", 10)
        sub_clean = _clean_short(c.sub or "", 12)
        ov_head = _clean_short(str(ov.get("stampHead") or ""), 6)
        ov_sub = _clean_short(str(ov.get("stampSub") or ""), 12)

        if ov_head:
            stamp_head = ov_head
            stamp_sub = ov_sub or (sub_clean if sub_clean != ov_head else "")
        elif kicker_clean and 2 <= len(kicker_clean) <= 6 and kicker_clean not in ("证物", "高潮", "爆发"):
            stamp_head = kicker_clean
            stamp_sub = title_clean if title_clean != kicker_clean else sub_clean
        elif title_clean:
            stamp_head = title_clean[:6]
            stamp_sub = sub_clean if sub_clean != stamp_head else ""
        else:
            stamp_head = "核心焦点"
            stamp_sub = sub_clean

        return {
            "imgs": imgs,
            "core": core,
            "litAt": lit_at,
            "eruptAt": erupt_at,
            "settleAt": settle_at,
            "flipAt": flip_at,
            "flipDoneAt": flip_done_at,
            "stampHead": stamp_head,
            "stampSub": stamp_sub,
            "searchQuery": title_clean or kicker_clean or "核心焦点",
            "snippets": _extract_snippets(c),
            "unifiedMode": unified_mode,
        }

    def l1_rects(self, d, c: SegCtx):
        # 完整覆盖 StationHead 与 3D 主表演区，且严格贴合宿主裁剪后的 c.box（9:16 自动右缘 <= 932）
        x, y, w, h = c.box
        return [[x, y, w, h, c.t1]]

    def events(self, d, c: SegCtx):
        ev = [
            {"f": d["litAt"], "slot": "tech_pulse", "w": 0.5},
            {"f": d["eruptAt"], "slot": "burst_boom", "w": 0.95},
            {"f": d["eruptAt"] + 6, "slot": "whoosh_deep", "w": 0.75},
        ]
        if c.opts.get("flip", True):
            ev.append({"f": d["flipAt"], "slot": "paper_flip", "w": 0.8})
            ev.append({"f": d["flipAt"] + 10, "slot": "stamp_slam", "w": 0.7})
        return ev

    def impacts(self, d, c: SegCtx):
        return []  # 插件内部已有爆发回弹镜头（boomRecoil）；再叠世界震屏 = 双重抖动，卡面文字抖成虚影

    def exposure(self, d, c: SegCtx):
        do_flip = c.opts.get("flip", True)
        end_core = min(c.f1, d["flipAt"] + 8) if do_flip else c.f1
        end_card = min(c.f1, d["flipAt"] + 12) if do_flip else c.f1
        core = d.get("core", 0)
        out = []
        for i, im in enumerate(d.get("imgs") or []):
            f0 = d["litAt"] if i == core else d["eruptAt"] + 6
            f1 = end_core if i == core else end_card
            if f1 > f0:
                out.append([im["src"], int(f0), int(f1)])
        return out