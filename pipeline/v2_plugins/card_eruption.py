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
        # P6-A 审计：本插件的画面语义是「刷屏 / 泛滥 / 一窝蜂」（手机搜索框 + 信息流卡片海 → 统一印章）。
        # 没有命中这类口播关键词时，自动 / 点菜调度一律不上（例：「这四家叫四大金刚」是逐个点名，不是刷屏），只有钉段才上；
        # evidence 站（证物要先看全貌）同样只接受钉段。
        corpus0 = f"{c.title or ''} {c.kicker or ''} {c.sub or ''} {c.text or ''}"
        hit = any(kw in corpus0 for kw in _ERUPTION_KEYWORDS)
        if c.by != "pin" and (not hit or c.prim != "burst"):
            return None

        score = 0.62 if c.prim == "burst" else 0.48
        if len(c.imgs) >= 3:
            score += 0.18
        elif len(c.imgs) >= 2:
            score += 0.08

        if c.tier in ("S", "A"):
            score += 0.12

        corpus = f"{c.title or ''} {c.kicker or ''} {c.sub or ''} {c.text or ''}"
        if any(kw in corpus for kw in _ERUPTION_KEYWORDS):
            score += 0.18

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

        # 爆卡帧：先保底 >= 22 帧完整展示中心证物全貌（守红线 #5），优先对齐口播第二句或 burst.boom
        default_erupt = t1 + max(24, int(dur * 0.24))
        if c.prim == "burst" and isinstance(c.d, dict) and isinstance(c.d.get("boom"), (int, float)):
            raw_erupt = int(c.d["boom"])
        elif c.lines and len(c.lines) >= 2:
            raw_erupt = int(c.cue(c.lines[1].get("text", ""), default_erupt))
        else:
            raw_erupt = default_erupt

        erupt_min = t1 + 22
        erupt_max = max(erupt_min, f1 - 70)
        erupt_at = max(erupt_min, min(erupt_max, raw_erupt))

        settle_at = min(erupt_at + 34, max(erupt_at + 18, f1 - 54))

        # 翻转同化帧：优先对齐 burst.gather 或尾句口播，并保证最终态在 f1 - 30 前完成（守 §12 经验）
        default_flip = settle_at + 8
        if c.prim == "burst" and isinstance(c.d, dict) and isinstance(c.d.get("gather"), (int, float)):
            raw_flip = int(c.d["gather"])
        elif c.lines and len(c.lines) >= 3:
            raw_flip = int(c.cue(c.lines[-1].get("text", ""), default_flip))
        else:
            raw_flip = default_flip

        flip_min = settle_at + 2
        flip_max = max(flip_min, f1 - 48)
        flip_at = max(flip_min, min(flip_max, raw_flip))
        flip_done_at = min(flip_at + 24, max(flip_at + 12, f1 - 30))

        kicker_clean = _clean_short(c.kicker or "", 6)
        title_clean = _clean_short(c.title or "", 10)
        sub_clean = _clean_short(c.sub or "", 10)

        if kicker_clean and len(kicker_clean) <= 6:
            stamp_head = kicker_clean
            stamp_sub = title_clean or sub_clean
        elif title_clean:
            stamp_head = title_clean[:4] if len(title_clean) > 4 else title_clean
            stamp_sub = title_clean if len(title_clean) > 4 else sub_clean
        else:
            stamp_head = "焦点"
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
            "searchQuery": title_clean or kicker_clean or "热门焦点",
            "snippets": _extract_snippets(c),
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