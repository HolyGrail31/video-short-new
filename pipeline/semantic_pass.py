#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
V5 语义分级排片后处理 (pipeline/semantic_pass.py)
================================================
0 Token、确定性、幂等。运行位置：auto_match（或智能体精修）之后、validate_plan 之前。
build_capcut_draft.py 默认会自动调用本脚本（--no-semantic 可关闭）。

做 5 件事：
1. 语义分级：每个镜头段打 S/A/B/C 四级
   - 优先读取智能体写的 work/<期号>/narrative.json（几 KB 的"叙事稿"）；
   - 没有 narrative.json 时，按 profiles/semantic_tiers.json 的题材关键词规则自动分级。
2. S 级同主图合并：同一只股票 / 同一个术语被切成两段时合并为一段，"讲多久留多久"。
3. 防重复：同一 shot_key 冷却期内不准复用、单期使用次数封顶；S 级不压峰值冲击镜。
   违规时从 menu/director-index.json 中确定性挑选替补（优先你点过的菜 = "口味"）。
4. S 级"阅读舱"参数：bayStartFrame（动效登场多久后接管）、heroTitle/heroLabel、
   beats（关键数字/关键词按口播 SRT 时间逐个点亮）。
5. A 级"跟读标注"：关键数字在被说出的那一刻以下三分之一胶囊弹出。

V5.1 追加：
6. 文字完整性：叙事稿 short_title（2~6 字）统一回写 props.anchorTitle；无叙事稿时只取"完整分句 / 数字要点"，
   绝不按字数硬截；副标题、要点同理；按镜头标题容量（semantic_tiers.json title_caps）选择放得下的说法。
7. 图片槽位：按文件名判定高密度信息图，icons / multi-decor 槽只收低密度图（logo / 实拍），
   高密度信息图只进 hero-clear 或 S 级阅读舱（props.heroUrl 独立于 mediaUrls）；违规自动换镜。
8. 多频道品牌：profiles/brand_profiles.json → props.brand（名称 / 装饰语料 / 宣传语 / logo 自动探测）。

不会修改：49/63 个动效的任何帧数、缓动、时间轴；不会渲染任何视频。

用法：
  python pipeline/semantic_pass.py --episode work/<期号> [--profile stock|customs|quant] [--dry-run]
"""

import argparse
import copy
import json
import subprocess
import re
import math
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from entity_bind import (  # noqa: E402
    bind_clip, char_timeline, find_mentions, infer_catalog, list_clip_images, merge_declared, norm, order_images,
    repair_boundaries,
)
from shot_assign import assign_with_coverage, wall_repetition_penalty  # noqa: E402
VERSION = "v5.5"
TIERS = ("S", "A", "B", "C")

METRIC_REGEX = re.compile(
    r"[+\-−]?\d+(?:\.\d+)?\s*(?:多|余)?\s*(?:[%％万亿千百倍元块美金刀]|个点|纳米|家|支|只|板|票|天|小时|分钟|分)"
)
VERBS = sorted(
    [
        "净流入", "净流出", "流入", "流出", "收涨", "收跌", "大涨", "暴涨", "大跌", "暴跌", "涨", "跌",
        "综合评分", "评分", "成交", "高开", "低开", "放量", "回购", "合砍", "市占率", "腰斩到", "爆出",
        "负", "退税", "税率", "关税", "年化", "回撤", "胜率", "回封", "缩量", "成交额",
    ],
    key=len,
    reverse=True,
)
APPROX = ("近", "超", "约", "逾")
TIME_REGEX = re.compile(r"(\d{1,2})点(\d{1,2})分")

DEFAULT_RULES: Dict[str, Any] = {
    "timing": {
        "fps": 30, "entry_min_frames": 30, "entry_max_frames": 60, "read_ratio": 0.70,
        "min_read_frames": 60, "min_s_clip_frames": 78, "chip_lead_frames": 3, "header_read_cps": 5.0,
    },
    "variety": {"cooldown_clips": 4, "max_uses_short": 2, "max_uses_long": 3, "long_episode_clips": 30},
    "tier_caps": {"s_share_max": 0.45, "s_merge_max_sec": 13.5},
    "profiles": {"stock": {"default_label": "重点", "S_keywords": [], "A_keywords": [], "C_keywords": []}},
    "profile_detect": {},
}


# ───────────────────────── 基础工具 ─────────────────────────

def _read_json(p: Path) -> Any:
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return json.loads(p.read_text(encoding=enc))
        except UnicodeDecodeError:
            continue
    return json.loads(p.read_text(encoding="utf-8", errors="ignore"))


def _clean(s: str) -> str:
    return re.sub(r"[\s，。！？；：、,.!?;:“”\"'（）()【】\[\]《》<>|/\\-]+", "", s or "")


def load_rules() -> Dict[str, Any]:
    p = ROOT_DIR / "profiles" / "semantic_tiers.json"
    if p.is_file():
        try:
            rules = _read_json(p)
            for k, v in DEFAULT_RULES.items():
                rules.setdefault(k, v)
            return rules
        except Exception as e:  # noqa: BLE001
            print(f"[semantic_pass] WARN: profiles/semantic_tiers.json 解析失败，使用内置默认：{e}")
    return copy.deepcopy(DEFAULT_RULES)


def load_director() -> Dict[str, Dict[str, Any]]:
    p = ROOT_DIR / "menu" / "director-index.json"
    data = _read_json(p)
    shots = data.get("shots", []) if isinstance(data, dict) else data
    return {s["key"]: s for s in shots if isinstance(s, dict) and s.get("key")}


def load_narrative(episode_dir: Path) -> Dict[str, Any]:
    p = episode_dir / "narrative.json"
    if not p.is_file():
        return {}
    try:
        data = _read_json(p)
        if isinstance(data, list):
            data = {"units": data}
        return data if isinstance(data, dict) else {}
    except Exception as e:  # noqa: BLE001
        print(f"[semantic_pass] WARN: narrative.json 解析失败，改用规则自动分级：{e}")
        return {}


def load_selection_keys(episode_dir: Path, valid: set) -> set:
    """读取点菜单作为"口味"偏好（只加权，不强制）。兼容 json / txt 多种格式。"""
    keys: set = set()
    for p in list(episode_dir.glob("selection*.json")) + list(episode_dir.glob("selection*.txt")):
        try:
            if p.suffix.lower() == ".json":
                data = _read_json(p)
                stack = [data]
                while stack:
                    x = stack.pop()
                    if isinstance(x, str) and x in valid:
                        keys.add(x)
                    elif isinstance(x, dict):
                        if isinstance(x.get("key"), str) and x["key"] in valid:
                            keys.add(x["key"])
                        stack.extend(x.values())
                    elif isinstance(x, list):
                        stack.extend(x)
            else:
                for tok in re.findall(r"[A-Za-z0-9][A-Za-z0-9\-]+", p.read_text(encoding="utf-8", errors="ignore")):
                    if tok in valid:
                        keys.add(tok)
        except Exception:  # noqa: BLE001
            continue
    return keys


def detect_profile(episode_dir: Path, narrative: Dict[str, Any], explicit: Optional[str], rules: Dict[str, Any]) -> str:
    profiles = rules.get("profiles", {})
    for cand in (explicit, narrative.get("profile")):
        if cand and cand in profiles:
            return cand
    name = episode_dir.name
    for prof, kws in (rules.get("profile_detect") or {}).items():
        if prof in profiles and any(k in name for k in kws):
            return prof
    return "stock" if "stock" in profiles else next(iter(profiles))


# ───────────────────────── 分级 ─────────────────────────

GENERIC_WORDS = ("实拍", "Logo", "logo", "LOGO", "截图", "总览", "合集", "示意图", "配图", "图片", "图")


def hero_core(media_url: Optional[str]) -> str:
    """主图文件名去序号/扩展名/通用词 → 实体核心词（如 08_工业富联净流入21亿总中军.png → 工业富联净流入21亿总中军）"""
    if not media_url:
        return ""
    core = re.sub(r"^\d+[\s_\-.]*", "", Path(media_url).stem)
    for w in GENERIC_WORDS:
        core = core.replace(w, "")
    return _clean(core)


def entity_hit(text: str, core: str) -> bool:
    """口播文本里是否点名了主图上的实体（个股 / 公司 / 术语）：主图核心词任意 4 字片段出现在口播中"""
    t = _clean(text)
    if not core or not t:
        return False
    n = 4 if len(core) >= 4 else len(core)
    if n < 2:
        return False
    return any(core[k:k + n] in t for k in range(0, len(core) - n + 1))


def classify(text: str, idx: int, total: int, prof: Dict[str, Any], core: str = "") -> Tuple[str, int]:
    t = text or ""
    s_hits = {k for k in prof.get("S_keywords", []) if k in t}
    a_hits = {k for k in prof.get("A_keywords", []) if k in t}
    c_hits = {k for k in prof.get("C_keywords", []) if k in t}
    has_metric = bool(METRIC_REGEX.search(t) or TIME_REGEX.search(t))
    ent = entity_hit(t, core)
    s_score = 3 * len(s_hits) + (2 if has_metric else 0) + (int(prof.get("entity_weight", 5)) if ent else 0)
    # V5.6 修复：S 级判定门槛改为按 profile 读取（profiles/semantic_tiers.json → profiles.<name>.s_score_min），
    # 不再对 stock/customs/quant 用同一把硬编码 5 分门槛（股票复盘"数字+常见词"极易凑到 5 分导致 S 级泛滥）。
    s_score_min = int(prof.get("s_score_min", 5))
    # 氛围优先：开场、免责、引导互动一律 C（让动效尽情表演）
    if idx == 0:
        return "C", s_score
    if len(c_hits) >= 2 or (c_hits and idx == total - 1):
        return "C", s_score
    if c_hits and s_score < s_score_min and not has_metric:
        return "C", s_score
    if s_score >= s_score_min:
        return "S", s_score
    if a_hits or has_metric or s_score >= 3:
        return "A", s_score
    return "B", s_score


SMALL_COUNT_UNITS = ("只", "家", "支", "票", "天", "分钟", "小时")


def metric_chips(text: str, limit: int = 3) -> List[str]:
    """从口播提取"动词+数字"要点胶囊：收涨近7个点 / 净流入21.41亿 / 9:25 / 评分9.2分"""
    text = text or ""
    found: List[Tuple[int, str]] = []
    for m in TIME_REGEX.finditer(text):
        found.append((m.start(), f"{int(m.group(1))}:{int(m.group(2)):02d}"))
    time_spans = [(m.start(), m.end()) for m in TIME_REGEX.finditer(text)]
    for m in METRIC_REGEX.finditer(text):
        if any(a <= m.start() < b for a, b in time_spans):
            continue
        metric = m.group(0).strip()
        window = text[max(0, m.start() - 7): m.start()]
        prefix = ""
        if window and window[-1] in APPROX:
            prefix, window = window[-1], window[:-1]
        verb = next((v for v in VERBS if window.endswith(v)), "")
        num = re.match(r"[+\-−]?(\d+(?:\.\d+)?)", metric)
        val = float(num.group(1)) if num else 0.0
        if not verb and val < 10 and metric.endswith(SMALL_COUNT_UNITS):
            continue  # "2只风向标""5分钟"这类无动词小计数不上屏
        chip = f"{verb}{prefix}{metric}"
        if len(chip) > 12:
            chip = f"{prefix}{metric}"
        found.append((m.start(), chip))
    out: List[str] = []
    for _, chip in sorted(found, key=lambda x: x[0]):
        if chip not in out:
            out.append(chip)
        if len(out) >= limit:
            break
    return out


def find_beat_frame(token: str, clip: Dict[str, Any], subs: List[Dict[str, Any]], fps: int, lead: int) -> Optional[int]:
    st, ed = float(clip["start_sec"]), float(clip["end_sec"])
    tm_ = re.fullmatch(r"(\d{1,2}):(\d{2})", token.strip())
    tok = _clean(f"{int(tm_.group(1))}点{int(tm_.group(2))}分" if tm_ else token)
    digits = "".join(re.findall(r"\d+(?:\.\d+)?", token))
    if not tok:
        return None
    for s in subs:
        s0, s1 = float(s.get("start", 0)), float(s.get("end", 0))
        if s1 <= st or s0 >= ed:
            continue
        txt = _clean(s.get("text", ""))
        if tok in txt or (digits and digits in txt):
            return max(0, int(round((max(s0, st) - st) * fps)) - lead)
    return None


# ───────────────────────── V10 图内句级标注（S 级单主图 ReadingBay） ─────────────────────────
# 叙事稿 units[].marks → props.heroMarks / heroSize / heroKeep。只有声明了 marks 的段才写这些字段，
# 其余段 props 一个字节都不变（不触发 build_capcut_draft 的渲染缓存失效）。validate_plan.mjs 用同一套
# 逐字时间轴与几何算法独立复算，两边改动必须同步。
MARK_STYLES = ("spot", "box", "underline", "magnify")
MARK_KINDS = ("point", "stack")
BAY_BACKDROP_DEFAULT = {"blur": 16.0, "dim_dark": 0.5, "dim_light": 0.74, "saturate": 0.8, "scale": 1.06, "vignette": 0.62}
_BAY_BACKDROP_CAMEL = {"blur": "blur", "dim_dark": "dimDark", "dim_light": "dimLight", "saturate": "saturate", "scale": "scale", "vignette": "vignette"}
MAGNIFY_DEFAULT = {"width": 520.0, "max_h": 340.0, "max_upscale": 2.2}


def cue_char_frame(token: str, clip: Dict[str, Any], subs: List[Dict[str, Any]], fps: int) -> Optional[int]:
    """cue 在本段字幕中的逐字时刻：本段所有字幕按字数线性插值拼成一条逐字时间轴（可跨行匹配），
    返回相对本段起点的原始帧（未减 lead）。找不到原文时退回数字串匹配；仍找不到返回 None。"""
    st, ed = float(clip["start_sec"]), float(clip["end_sec"])
    tok = _clean(token)
    if not tok:
        return None
    chars: List[str] = []
    times: List[float] = []
    for s in subs:
        s0, s1 = float(s.get("start", 0)), float(s.get("end", 0))
        if s1 <= st or s0 >= ed:
            continue
        txt = _clean(s.get("text", ""))
        n = max(1, len(txt))
        for k, ch in enumerate(txt):
            chars.append(ch)
            times.append(s0 + (s1 - s0) * k / n)
    text = "".join(chars)
    at = text.find(tok)
    if at < 0:
        dg = _clean("".join(re.findall(r"\d+(?:\.\d+)?", token)))
        at = text.find(dg) if len(dg) >= 2 else -1
    if at < 0:
        return None
    return max(0, int(round((max(times[at], st) - st) * fps)))


def image_size(p: Path) -> Optional[List[int]]:
    """PIL 预读原图像素尺寸（只读文件头，不解码像素）"""
    try:
        from PIL import Image  # 延迟导入：没有声明 marks 的期数完全不依赖 PIL
        with Image.open(p) as im:
            w, h = im.size
        return [int(w), int(h)] if w > 0 and h > 0 else None
    except Exception:
        return None


def _nbox(v: Any) -> Optional[List[float]]:
    if not isinstance(v, (list, tuple)) or len(v) != 4:
        return None
    try:
        x, y, w, h = (float(t) for t in v)
    except (TypeError, ValueError):
        return None
    if x < 0 or y < 0 or w <= 0.004 or h <= 0.004 or x + w > 1.0001 or y + h > 1.0001:
        return None
    return [round(x, 4), round(y, 4), round(w, 4), round(h, 4)]


def build_hero_marks(u: Dict[str, Any], c: Dict[str, Any], subs: List[Dict[str, Any]], fps: int, bay: int, tf: int,
                     hero: str, episode_dir: Path, mcfg: Dict[str, Any], log: List[str]) -> Dict[str, Any]:
    decl = u.get("marks") or []
    cid = c.get("clip_id")
    if not decl or not hero or not mcfg.get("enabled", True):
        return {}
    size = image_size(episode_dir / hero)
    if not size:
        log.append(f"WARN {cid}: 图内标注需要 PIL 预读主图尺寸，读取失败（{hero}），本段不挂标注")
        return {}
    lead_m = int(mcfg.get("lead_frames", 4))
    gap = int(mcfg.get("min_gap_frames", 8))
    lo, hi = int(bay) + 16, tf - 12
    marks: List[Dict[str, Any]] = []
    lastf = -10 ** 6
    for k, m in enumerate(decl[: int(mcfg.get("max_marks", 6))]):
        if not isinstance(m, dict):
            continue
        box = _nbox(m.get("box"))
        style = str(m.get("style") or "box")
        kind = str(m.get("kind") or "point")
        if box is None or style not in MARK_STYLES:
            log.append(f"WARN {cid}: 第 {k + 1} 条标注 box/style 非法（box={m.get('box')} style={style}），已忽略")
            continue
        if kind not in MARK_KINDS:
            log.append(f"WARN {cid}: 第 {k + 1} 条标注 kind={kind} 本轮只支持 point/stack，按 point 处理")
            kind = "point"
        cue = str(m.get("cue") or "")
        cf = cue_char_frame(cue, c, subs, fps) if cue else None
        if cf is None:
            log.append(f"WARN {cid}: 标注 cue「{cue}」在本段字幕里找不到，按顺位兜底排帧")
        f = (cf - lead_m) if cf is not None else lo + k * 24
        f = min(max(lo, f, lastf + gap), hi)
        if f <= lastf:
            log.append(f"WARN {cid}: 标注 cue「{cue}」已无可用窗口，已忽略")
            continue
        marks.append({"f": int(f), "box": box, "style": style, "kind": kind, "cue": cue, "cueF": cf})
        lastf = f
    if not marks:
        return {}
    keep: List[List[float]] = []
    hero_name = Path(hero).name
    for tpl in mcfg.get("keep_templates") or []:
        if isinstance(tpl, dict) and any(kw and kw in hero_name for kw in tpl.get("match") or []):
            keep += [b for b in (_nbox(x) for x in tpl.get("boxes") or []) if b]
    keep += [b for b in (_nbox(x) for x in u.get("keep") or []) if b]
    out: Dict[str, Any] = {"heroMarks": marks, "heroSize": size}
    if keep:
        out["heroKeep"] = keep
    mag = {**MAGNIFY_DEFAULT, **{k: float(v) for k, v in (mcfg.get("magnify") or {}).items() if k in MAGNIFY_DEFAULT}}
    if mag != MAGNIFY_DEFAULT:
        out["heroMagnify"] = {"width": mag["width"], "maxH": mag["max_h"], "maxUpscale": mag["max_upscale"]}
    n_mag = sum(1 for m in marks if m["style"] == "magnify")
    log.append(f"{cid}: 图内标注 {len(marks)} 条（放大镜 {n_mag}）· 主图 {size[0]}×{size[1]} · 保护区 {len(keep)}")
    return out


# ───────────────────────── narrative 映射 ─────────────────────────

def map_narrative(narrative: Dict[str, Any], clips: List[Dict[str, Any]], segs: List[Dict[str, Any]]) -> Dict[int, Dict[str, Any]]:
    units = narrative.get("units") or []
    seg_by_id = {s.get("seg_id"): s for s in segs}
    out: Dict[int, Dict[str, Any]] = {}
    for u in units:
        if not isinstance(u, dict):
            continue
        idx: Optional[int] = None
        if u.get("clip"):
            idx = next((i for i, c in enumerate(clips) if c.get("clip_id") == u["clip"]), None)
        if idx is None and u.get("seg") in seg_by_id:
            sg = seg_by_id[u["seg"]]
            mid = (float(sg["start_sec"]) + float(sg["end_sec"])) / 2.0
            idx = next((i for i, c in enumerate(clips) if float(c["start_sec"]) <= mid < float(c["end_sec"])), None)
        if idx is None:
            continue
        prev = out.get(idx)
        if prev:  # 一个 clip 覆盖多个 seg：取最高级别，focus 合并
            order = {t: n for n, t in enumerate(TIERS)}
            if order.get(u.get("tier"), 9) < order.get(prev.get("tier"), 9):
                prev["tier"] = u.get("tier")
            prev["focus"] = list(dict.fromkeys((prev.get("focus") or []) + (u.get("focus") or [])))
            prev["entities"] = (prev.get("entities") or []) + (u.get("entities") or [])
            for k in ("short_title", "title", "subtitle", "label", "kicker", "hero"):
                prev.setdefault(k, u.get(k))
        else:
            out[idx] = dict(u)
    return out


# ───────────────────────── V5.1：品牌 / 图片密度 / 文字完整性 ─────────────────────────

BAD_END_DEFAULT = "的了到超和与在是第"


def load_brand_profiles() -> Dict[str, Any]:
    p = ROOT_DIR / "profiles" / "brand_profiles.json"
    if not p.is_file():
        return {}
    try:
        return _read_json(p)
    except Exception as e:  # noqa: BLE001
        print(f"[semantic_pass] WARN: profiles/brand_profiles.json 解析失败：{e}")
        return {}


def episode_mmdd(name: str) -> str:
    m = re.search(r"(?<!\d)(\d{2})(\d{2})(?!\d)", name)
    return f"{m.group(1)}.{m.group(2)}" if m else ""


def build_brand(profile: str, episode_dir: Path, dry_run: bool, log: List[str]) -> Optional[Dict[str, Any]]:
    """profiles/brand_profiles.json → props.brand；自动探测 assets/brand/<profile>/logo.* 与 assets/brand/logo.*"""
    cfg = (load_brand_profiles() or {}).get(profile)
    if not isinstance(cfg, dict):
        log.append(f"WARN brand_profiles.json 无 `{profile}` 配置：画面品牌位回落为几何徽标、无文字品牌")
        cfg = {}
    brand: Dict[str, Any] = {
        "profile": profile,
        "name": str(cfg.get("name") or ""),
        "short": str(cfg.get("short") or cfg.get("name") or ""),
        "decor": [str(x) for x in (cfg.get("decor") or []) if x],
        "decorLong": [str(x) for x in (cfg.get("decor_long") or []) if x],
        "pitch": cfg.get("pitch") or {},
    }
    brand_dir = ROOT_DIR / "assets" / "brand"
    for cand in [brand_dir / profile / f"logo{ext}" for ext in (".svg", ".png")] + [brand_dir / f"logo{ext}" for ext in (".svg", ".png")]:
        if cand.is_file():
            rel = f"_brand/{profile}_logo{cand.suffix.lower()}"
            if not dry_run:
                dst = ROOT_DIR / "studio" / "public" / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                if not dst.is_file() or dst.stat().st_size != cand.stat().st_size or dst.read_bytes() != cand.read_bytes():
                    shutil.copyfile(cand, dst)
            brand["logoUrl"] = rel
            break
    kicker_tpl = str(cfg.get("kicker") or "{brand}")
    brand["_kicker"] = kicker_tpl.replace("{brand}", brand["name"]).replace("{mmdd}", episode_mmdd(episode_dir.name)).strip(" ·")
    return brand


def image_density(rel: str, rules: Dict[str, Any], prof_name: str) -> str:
    """按文件名关键词判定：light（logo / 实拍 / 人像…）或 dense（K线 / 评分 / 榜 / 表 / 亿 / 家…）"""
    dn = rules.get("density", {})
    name = Path(rel).stem
    if any(k in name for k in dn.get("light_keywords", [])):
        return "light"
    if any(k in name for k in dn.get("dense_keywords", [])):
        return "dense"
    return (dn.get("default_by_profile", {}) or {}).get(prof_name, "dense")


def cut_number(title: str, text: str) -> bool:
    """标题以数字结尾、而原文在同一位置数字还没完 → 判定为截断（如"成交缩量到1"）。不影响"工业富联"这类正常名词。"""
    if not title or not title[-1].isdigit():
        return False
    t = re.sub(r"\s+", "", text or "")
    start = t.find(title)
    while start >= 0:
        nxt = t[start + len(title): start + len(title) + 1]
        if nxt and (nxt.isdigit() or nxt in ".．"):
            return True
        start = t.find(title, start + 1)
    return False


def title_problem(title: str, subtitle: str, text: str, bad_end: str, min_len: int = 2, max_len: int = 8) -> str:
    """与 validate_plan.mjs 同一套规则；返回空串表示合格"""
    if not title or not (min_len <= len(title) <= max_len):
        return f"长度 {len(title or '')} 不在 {min_len}~{max_len}"
    if title[-1] in bad_end:
        return f"以残缺字「{title[-1]}」结尾"
    if cut_number(title, text):
        return "数字被截断"
    if subtitle and (subtitle == title or subtitle.startswith(title)):
        return "与副标题复读"
    return ""


def clauses_of(text: str) -> List[str]:
    return [x for x in re.split(r"\s+", (text or "").strip()) if x]


def title_candidates(c: Dict[str, Any], unit: Dict[str, Any], chips: List[str], default_label: str, episode_title: str) -> List[str]:
    out: List[str] = []
    if episode_title:
        out.append(episode_title)
    for k in ("short_title", "title"):
        v = unit.get(k)
        if isinstance(v, str) and v.strip():
            out.append(v.strip())
    # 已有标题（V4 智能体精修或上一轮产物）：只要不是"某个分句被机械截掉尾巴的前缀"就保留为候选
    old = str((c.get("props") or {}).get("anchorTitle") or "").strip()
    all_cl = clauses_of(c.get("text", ""))
    if old and not any(x.startswith(old) and len(x) > len(old) for x in all_cl):
        out.append(old)
    cl = [x for x in all_cl if 2 <= len(x) <= 8]
    ranked = sorted(cl, key=lambda x: (0 if METRIC_REGEX.search(x) else 1, all_cl.index(x)))
    out += ranked
    media = (c.get("props") or {}).get("mediaUrls") or []
    core = re.sub(r"^\d+[\s_\-.]*", "", Path(media[0]).stem) if media else ""
    for w in GENERIC_WORDS:
        core = core.replace(w, "")
    if 2 <= len(core) <= 8:
        out.append(core)
    out += [x for x in chips if 2 <= len(x) <= 8]
    mv = str((c.get("props") or {}).get("metricValue") or "")
    if 2 <= len(mv) <= 8:
        out.append(mv)
    out.append(default_label)
    return list(dict.fromkeys([x for x in out if x]))


def pick_title(cands: List[str], cap: int, text: str, bad_end: str) -> Optional[str]:
    for t in cands:
        if len(t) <= cap and not title_problem(t, "", text, bad_end):
            return t
    return None


def fit_subtitle(unit: Dict[str, Any], c: Dict[str, Any], title: str, chips: List[str], cap: int, fallback: str) -> str:
    v = unit.get("subtitle")
    if isinstance(v, str) and v.strip() and len(v.strip()) <= cap and v.strip() != title and not v.strip().startswith(title):
        return v.strip()
    cl = clauses_of(c.get("text", ""))
    for x in cl:
        if 4 <= len(x) <= cap and x != title and not x.startswith(title) and title not in x:
            return x
    for x in cl + chips:
        if 2 <= len(x) <= cap and x != title and not x.startswith(title):
            return x
    return fallback if fallback != title else ""


def fit_bullets(c: Dict[str, Any], chips: List[str], title: str, cap: int, n: int = 4) -> List[str]:
    items = [x for x in clauses_of(c.get("text", "")) if 2 <= len(x) <= cap]
    items += [x for x in chips if 2 <= len(x) <= cap]
    items = list(dict.fromkeys(items)) or [title]
    return [items[i % len(items)] for i in range(max(n, len(items)))][: max(n, min(len(items), 6))]


def _fill(pool: List[str], mn: int, fill: bool, ratio: float, min_unique: int = 2) -> Optional[List[str]]:
    """素材数不足 min_images 时：允许循环复用补位（唯一图数 ≥ min_unique 且 ≥ ceil(min×ratio)）"""
    if len(pool) >= mn:
        return list(pool)
    if fill and len(pool) >= min_unique and len(pool) >= math.ceil(mn * ratio):
        return [pool[k % len(pool)] for k in range(mn)]
    return None


def slot_check(
    shot: Dict[str, Any], tier: str, hero: Optional[str], media_all: List[str],
    dens: Dict[str, str], wallpaper_tiers: List[str],
    n_ent: int = 0, fill: bool = False, fill_ratio: float = 0.5,
) -> Tuple[bool, List[str], str]:
    """V5.1 图片槽位硬规则 + V5.2 实体容量：返回 (是否合规, 该镜头应接收的 mediaUrls, 不合规原因)"""
    ro = shot.get("image_readability") or ""
    asset = shot.get("asset") or ""
    mn = int(shot.get("min_images") or 0)
    mx = int(shot.get("max_images") or 0)
    if n_ent and tier != "S" and mx < n_ent:
        return False, [], f"容量不足：本段点名 {n_ent} 个实体，镜头最多放 {mx} 张"
    decor_like = asset == "icons" or ro == "multi-decor"
    if decor_like:
        wall = tier in wallpaper_tiers
        # V9.3 修复：图文错位根因之二——以前这里只靠 light 过滤池凑数量门槛，若凑够了就直接
        # return True，从未检查本段真正的 dense 主图是否被静默踢出画面（如 K线/竞价表被过滤掉，
        # 只剩一张无关实拍图铺满 12~18 格）。A/B 级（非 wall）且 hero 是 dense 时直接拒绝该
        # decor_like 动效，让这类数据型段落天然换到 489 行已有判断覆盖的 hero-clear/S 阅读舱。
        if not wall and hero and dens.get(hero) == "dense":
            return False, [], "高密度主图不进 multi-decor/icons 槏位（仅 hero-clear 或 S 级阅读舱可接收）"
        pool = list(media_all) if wall else [m for m in media_all if dens.get(m) == "light"]
        # 墙纸级别（C 氛围段 / S 阅读舱背景）：装饰槽可循环复用本段图铺满（V5.4）
        got = _fill(pool, mn, True, 0.2, 1) if wall else _fill(pool, mn, fill, fill_ratio)
        if got is None:
            return False, [], f"高密度信息图不进图标/装饰槽（可用低密度图 {len(pool)} < 需要 {mn}）"
        res = got[:mx] if mx > 0 else got
        if tier == "S" and not res:
            return False, [], "S 级段不可落入空图槽图标/装饰镜（可用低密度图 0）"
        return True, res, ""
    if hero and dens.get(hero) == "dense" and tier != "S" and tier not in wallpaper_tiers and ro not in ("hero-clear", "text-only"):
        return False, [], f"高密度信息图只能进 hero-clear 或 S 级阅读舱（当前 {ro or '未标注'}）"
    got = _fill(list(media_all), mn, fill, fill_ratio)
    if got is None:
        return False, [], f"素材不足（{len(media_all)} < {mn}）"
    return True, (got[:mx] if mx > 0 else got), ""


# ───────────────────────── 换镜 ─────────────────────────

# ───────────────────────── V5.5：公式推演 ─────────────────────────

FORMULA_WORD_OPS = [("乘以", "×"), ("除以", "÷"), ("再加上", "+"), ("加上", "+"), ("再加", "+"), ("减去", "−"),
                    ("大于", ">"), ("小于", "<"), ("等于", "=")]
FORMULA_CHAR_OPS = [("乘", "×"), ("加", "+"), ("减", "−")]
FORMULA_FILLERS = ("直接用", "然后", "那么", "也就是", "所以", "它", "用")
FORMULA_TAILS = ("就行", "就可以", "即可", "就够了")
OPS_RE = re.compile(r"[=×÷+−><]")


def to_formula_line(clause: str) -> str:
    """口播分句 → 公式行（只做运算词替换，不改数字与单位）；不是公式返回空串"""
    t = (clause or "").strip()
    for w in FORMULA_TAILS:
        if t.endswith(w):
            t = t[: -len(w)]
    for a, b in FORMULA_WORD_OPS:
        t = t.replace(a, f" {b} ")
    for a, b in FORMULA_CHAR_OPS:
        # 单字运算词只在"数字/单位 乘 数字"这种紧邻数字的位置替换（避免"增加""参加"误伤）
        t = re.sub(rf"(?<=[0-9A-Za-z米方克斤吨箱件])\s*{a}\s*(?=[0-9])", f" {b} ", t)
    t = re.sub(r"\s+", " ", t).strip()
    for f in FORMULA_FILLERS:
        if t.startswith(f) and len(t) > len(f) + 2:
            t = t[len(f):].strip()
    if not (re.search(r"\d", t) and OPS_RE.search(t)):
        return ""
    return t


def auto_formula(text: str) -> List[Dict[str, Any]]:
    """从本段口播自动提取推演行：'X，等于Y' 并入上一行；只保留含数字与运算符的行"""
    lines: List[Dict[str, Any]] = []
    prev_plain = ""
    prev_cl = ""
    for cl in clauses_of(text):
        fl = to_formula_line(cl)
        if fl and fl.startswith("=") and lines and not lines[-1]["text"].rstrip().endswith(("=",)) and "=" not in lines[-1]["text"]:
            lines[-1]["text"] = f"{lines[-1]['text']} {fl}"
        elif fl and fl.startswith("=") and prev_plain and len(prev_plain) <= 8 and not re.search(r"\d", prev_plain):
            lines.append({"text": f"{prev_plain} {fl}", "cue": cl})
        elif fl and fl[0] in "><" and prev_plain and len(prev_plain) <= 10:
            # "它实重2000，大于体积重167" → "实重2000 > 体积重167"
            left = prev_plain
            for f_ in FORMULA_FILLERS:
                if left.startswith(f_) and len(left) > len(f_) + 1:
                    left = left[len(f_):]
            lines.append({"text": f"{left} {fl}", "cue": prev_cl or cl})
        elif fl:
            lines.append({"text": fl, "cue": cl})
        prev_plain = "" if fl else cl
        prev_cl = cl
    return lines


def formula_of(unit: Dict[str, Any], text: str, prof_name: str, tier: str, fcfg: Dict[str, Any]) -> List[Dict[str, Any]]:
    """叙事稿 formula 优先（权威）；否则按题材 / 级别自动提取。返回 [{text, cue?, result?}]"""
    f = unit.get("formula")
    if isinstance(f, dict):
        f = f.get("lines")
    if isinstance(f, list) and f:
        out = []
        for x in f:
            if isinstance(x, str) and x.strip():
                out.append({"text": x.strip()})
            elif isinstance(x, dict) and str(x.get("text") or "").strip():
                out.append({"text": str(x["text"]).strip(), "cue": x.get("cue"), "result": x.get("result")})
        return out[: int(fcfg.get("max_lines", 5))]
    if not fcfg.get("auto", True) or prof_name not in fcfg.get("auto_profiles", []) or tier not in fcfg.get("auto_tiers", []):
        return []
    lines = auto_formula(text)
    strong = [l for l in lines if "=" in l["text"]]
    if len(lines) >= 2 or (strong and len(OPS_RE.findall(strong[0]["text"])) >= 2):
        return lines[: int(fcfg.get("max_lines", 5))]
    return []


def formula_font() -> Optional[str]:
    """V5.5.1：用户下载的中文公式字体放在 studio/public/fonts/formula.(woff2|ttf|otf) 即自动启用；未放置回落微软雅黑"""
    for ext in (".woff2", ".ttf", ".otf"):
        if (ROOT_DIR / "studio" / "public" / "fonts" / f"formula{ext}").is_file():
            return f"fonts/formula{ext}"
    return None


def cue_frame(line: Dict[str, Any], c: Dict[str, Any], subs: List[Dict[str, Any]], fps: int, lead: int) -> Optional[int]:
    """公式行开始书写的帧：叙事稿 cue → 行内数字（长数字优先）在本段字幕中首次出现的时刻"""
    if line.get("cue"):
        f = find_beat_frame(str(line["cue"]), c, subs, fps, lead)
        if f is not None:
            return f
    nums = sorted(re.findall(r"\d+(?:\.\d+)?", line.get("text", "")), key=lambda x: -len(x))
    for n_ in nums:
        f = find_beat_frame(n_, c, subs, fps, lead)
        if f is not None:
            return f
    return None


def snap_bay(target: int, lo: int, hi: int, reveal: List[int], back: int = 12, ahead: int = 8) -> int:
    """V5.5 正推：把阅读舱接管帧吸附到镜头自己的"揭示帧"（翻牌落定 / 卡片到位）——重点卡顺着动作出来，不半路硬弹。
    优先 target 之后最近的揭示帧（≤ ahead），其次 target 之前最近的（≤ back）；都没有就用 target。"""
    t = max(lo, min(hi, target))
    rs = [r for r in reveal or [] if lo <= r <= hi]
    after = [r for r in rs if t <= r <= t + ahead]
    if after:
        return min(after)
    before = [r for r in rs if t - back <= r < t]
    if before:
        return max(before)
    return t


def load_shot_motion() -> Dict[str, Any]:
    p = ROOT_DIR / "profiles" / "shot_motion.json"
    if p.is_file():
        try:
            return _read_json(p)
        except Exception as e:  # noqa: BLE001
            print(f"[semantic_pass] WARN: profiles/shot_motion.json 解析失败：{e}")
    return {}


# V9 PresenterLayer（真人出镜三态融合）：仅在 work/<期号>/myvideo.mp4 存在时才会被调用一次。
# 直接用 Remotion 自带 ffprobe（studio/node_modules/@remotion/compositor-win32-x64-msvc/ffprobe.exe），
# 零外部依赖；探测失败（找不到二进制 / 非视频 / 解析异常）时返回 None，由调用方按 16:9 兜底，不阻断主流程。
def probe_presenter_aspect_ratio(video_path: Path) -> Optional[float]:
    ffprobe_bin = ROOT_DIR / "studio" / "node_modules" / "@remotion" / "compositor-win32-x64-msvc" / "ffprobe.exe"
    if not ffprobe_bin.is_file():
        print("[semantic_pass] WARN: 未找到 Remotion 自带 ffprobe，myvideo.mp4 宽高比探测跳过，PresenterLayer 将按 16:9 兜底")
        return None
    try:
        out = subprocess.run(
            [str(ffprobe_bin), "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height", "-of", "json", str(video_path)],
            capture_output=True, text=True, timeout=15, check=True,
        )
        data = json.loads(out.stdout)
        st = (data.get("streams") or [{}])[0]
        w, h = float(st.get("width") or 0), float(st.get("height") or 0)
        return (w / h) if w > 0 and h > 0 else None
    except Exception as e:  # noqa: BLE001
        print(f"[semantic_pass] WARN: myvideo.mp4 宽高比探测失败，按 16:9 兜底：{e}")
        return None


BRIDGE_STYLES = ("push", "pull", "slide-left", "slide-right", "slide-up", "slide-down", "spin", "flash", "rise", "focus")


def shot_style(key: str, director: Dict[str, Dict[str, Any]], sm: Dict[str, Any]) -> str:
    """镜头入场运动方向：shot_motion.json 显式标注 → 按 role 默认 → focus"""
    v = (sm.get("shots") or {}).get(key)
    if v in BRIDGE_STYLES:
        return v
    v = (sm.get("default_by_role") or {}).get((director.get(key) or {}).get("role"))
    return v if v in BRIDGE_STYLES else "focus"


def living_pattern(next_style: Optional[str], i: int) -> Tuple[str, int]:
    """活静帧形态顺势对齐段尾出场方向：横移 → truck，上升 → tilt，后拉 → pull，其余 → yaw"""
    alt = 1 if i % 2 == 0 else -1
    return {
        "slide-left": ("truck", -1),
        "slide-right": ("truck", 1),
        "slide-up": ("tilt", -1),
        "rise": ("tilt", -1),
        "slide-down": ("tilt", 1),
        "pull": ("pull", alt),
        "spin": ("yaw", alt),
    }.get(next_style or "", ("yaw", alt))


def load_motion(rules: Dict[str, Any]) -> Dict[str, Any]:
    """semantic_tiers.json → motion（snake_case）转为渲染层 props.motion（camelCase）；缺省返回空 = 渲染层用内置默认"""
    m = rules.get("motion") or {}
    ls, br = m.get("living_still") or {}, m.get("bridge") or {}
    keymap = {
        "enabled": "enabled", "push_to": "pushTo", "perspective": "perspective", "rot_y": "rotY", "rot_x": "rotX",
        "full_drift_frames": "fullDriftFrames", "sheen_strength": "sheenStrength", "sheen_frames": "sheenFrames",
        "sheen_every": "sheenEvery", "sheen_max": "sheenMax", "frames": "frames", "scale": "scale", "shift": "shift", "blur": "blur",
        "travel": "travel",
    }
    conv = lambda d: {keymap[k]: v for k, v in d.items() if k in keymap}
    out: Dict[str, Any] = {}
    if ls:
        out["livingStill"] = conv(ls)
    if br:
        b = conv(br)
        # 安全约束：位移 + 3×模糊 必须被缩放余量覆盖，否则剪点帧会露底 / 出现模糊暗边
        cover = 540.0 * (float(b.get("scale", 1.03)) - 1.0)
        need = float(b.get("shift", 6)) + 3.0 * float(b.get("blur", 2.5))
        if need > cover:
            b["scale"] = round(1.0 + need / 540.0 + 0.002, 4)
        out["bridge"] = b
    if out:
        out["adaptive"] = bool(m.get("adaptive", True))
        out["card_exit_frames"] = int(m.get("card_exit_frames", 12))
    return out


def apply_shot(c: Dict[str, Any], shot: Dict[str, Any], reason: str) -> None:
    c["shot_key"] = shot["key"]
    c["card"] = shot.get("card", shot["key"])
    c["role"] = shot.get("role", c.get("role"))
    c["energy_level"] = shot.get("energy_level", c.get("energy_level"))
    c["is_impact"] = bool(shot.get("is_impact"))
    nf = int(shot.get("native_frames", c.get("native_frames", 150)))
    c["native_frames"] = nf
    c["hold_frames"] = max(0, int(c["total_frames"]) - nf)
    c["match_reason"] = f"V5.1 semantic_pass 换镜：{reason}"
    props = c.setdefault("props", {})
    props["shotKey"] = shot["key"]
    props["nativeFrames"] = nf


def pick_alternative(
    c: Dict[str, Any], i: int, director: Dict[str, Dict[str, Any]], pool: set,
    uses: Dict[str, int], last: Dict[str, int], cooldown: int, max_uses: int, prev_role: str,
    valid: Any, relaxed: bool = False,
) -> Optional[Dict[str, Any]]:
    """valid(shot) -> bool：密度槽位 / 标题容量 / 品牌安全等硬约束。relaxed=True 时放宽冷却与次数（仅兜底用）"""
    seg_sec = float(c.get("duration", 5.0))
    tier = c.get("tier", "B")
    best: Optional[Tuple[float, str]] = None
    for key, s in director.items():
        if key == c.get("shot_key"):
            continue
        if not relaxed:
            if key in last and i - last[key] < cooldown:
                continue
            if uses.get(key, 0) >= max_uses:
                continue
        elif key in last and i - last[key] < 1:
            continue
        if s.get("is_impact") or s.get("energy_level") == "peak":
            continue  # 替补一律不引入新的峰值冲击，保证峰值门禁不被破坏
        if not valid(s):
            continue
        sc = 0.0
        if s.get("role") == c.get("role"):
            sc += 40
        ro = s.get("image_readability")
        if tier == "S" and ro in ("hero-clear", "side-card"):
            sc += 25
        if tier in ("A", "B") and ro == "hero-clear":
            sc += 15
        if tier == "C" and s.get("energy_level") in ("high",):
            sc += 20
        if tier in ("A", "B") and s.get("energy_level") in ("low", "medium"):
            sc += 12
        if key in pool:
            sc += 30
        ns = float(s.get("native_sec", 5.0))
        sc += 25 if ns <= seg_sec + 0.3 else -10.0 * (ns - seg_sec)
        if uses.get(key, 0) == 0:
            sc += 15
        if s.get("role") == prev_role:
            sc -= 10
        ne = int(c.get("_n_ent") or 0)
        if ne >= 2 and int(s.get("max_images") or 0) >= ne:
            sc += 25  # V5.2 容量匹配：多实体段优先"逐张点名"型容器
        if ne == 1 and ro in ("hero-clear", "side-card"):
            sc += 10
        if c.get("_gap") and (s.get("asset") in ("text", "unspecified", "ambient") or ro == "text-only"):
            sc += 20  # V5.2 素材缺口：降级文字 / 列表类
        sc += wall_repetition_penalty(c, s)  # V9.2 门当户对：大照片墙 + 本段图少 → 软扣分，让位给图多的段落
        cand = (sc, key)
        if best is None or cand[0] > best[0] or (cand[0] == best[0] and cand[1] < best[1]):
            best = cand
    return director[best[1]] if best else None


# ───────────────────────── 主流程 ─────────────────────────

def run_semantic_pass(
    episode_dir: Path, profile: Optional[str] = None, dry_run: bool = False, verbose: bool = True,
    out_path: Optional[Path] = None,
) -> Dict[str, Any]:
    episode_dir = Path(episode_dir).resolve()
    plan_path = episode_dir / "episode_plan.json"
    backup = episode_dir / "episode_plan.pre_semantic.json"
    raw_text = plan_path.read_text(encoding="utf-8")
    plan = _read_json(plan_path)
    # 幂等：对已处理过的 plan 再跑一次结果不变（合并链一次合尽、合规镜头不再换、文案按原文重算）；
    # 备份只在 plan 首次进入语义处理时刷新，保证 episode_plan.pre_semantic.json 永远对应最近一次 auto_match / 精修产物
    fresh = not plan.get("semantic_pass_version")
    grid_path = episode_dir / "timeline_grid.json"
    grid = _read_json(grid_path) if grid_path.is_file() else {}
    subs = grid.get("subtitles", []) or []
    segs = grid.get("segments", []) or []

    rules = load_rules()
    tm, vr, caps = rules["timing"], rules["variety"], rules["tier_caps"]
    fcfg = rules.get("formula") or {}
    tf_rules = rules.get("text_fit", {})
    bad_end = str(tf_rules.get("bad_end_chars", BAD_END_DEFAULT))
    title_max = int(tf_rules.get("title_max", 8))
    sub_cap = int(tf_rules.get("subtitle_max", 14))
    bullet_cap = int(tf_rules.get("bullet_max", 12))
    title_caps = {k: int(v) for k, v in (rules.get("title_caps") or {}).items() if not str(k).startswith("_")}
    wallpaper_tiers = list((rules.get("density") or {}).get("decor_wallpaper_tiers", []))
    if (rules.get("density") or {}).get("decor_under_bay", False) and "S" not in wallpaper_tiers:
        # V5.4：S 级段由阅读舱 / 逐个点名卡保证主图可读，装饰类动效只在登场 1~2s 当背景墙纸
        wallpaper_tiers.append("S")
    unsafe = set(rules.get("brand_unsafe_shots", []) or [])
    fps = int(tm.get("fps", 30))
    narrative = load_narrative(episode_dir)
    prof_name = detect_profile(episode_dir, narrative, profile, rules)
    prof = rules["profiles"][prof_name]
    default_label = prof.get("default_label", "重点")
    director = load_director()
    pool = load_selection_keys(episode_dir, set(director))

    # V9 PresenterLayer（真人出镜三态融合）：自动开关——仅当 work/<期号>/myvideo.mp4 存在时激活；
    # 不存在时（如 A 股复盘）presenter_enabled=False，下方循环不会写入 props.presenter，全链路与旧版 100% 一致。
    presenter_video_path = episode_dir / "myvideo.mp4"
    presenter_enabled = presenter_video_path.is_file()
    presenter_aspect_ratio = probe_presenter_aspect_ratio(presenter_video_path) if presenter_enabled else None

    clips: List[Dict[str, Any]] = copy.deepcopy(plan.get("clips", []))
    log: List[str] = []
    n0 = len(clips)
    brand = build_brand(prof_name, episode_dir, dry_run, log)
    if presenter_enabled:
        log.append(f"PresenterLayer 已激活：检测到 myvideo.mp4（宽高比 {presenter_aspect_ratio or '未知，按16:9兜底'}）")

    # 0. V5.2 实体目录 + 逐字时间轴 + 切段修补（未开启实体模式且叙事稿无 entities 时整段跳过，行为与 V5.1 一致）
    ecfg = rules.get("entity") or {}
    eprof = (ecfg.get("profiles") or {}).get(prof_name, {})
    strict_tiers = set(ecfg.get("strict_tiers", ["S", "A", "B"]))
    gap_policy = str(eprof.get("gap_policy", "keep"))
    fill_ratio = float(ecfg.get("fill_ratio", 0.5))
    cat: Dict[str, Dict[str, Any]] = {}
    mentions: List[Dict[str, Any]] = []
    repaired = 0
    all_images = list_clip_images(episode_dir)
    if eprof.get("auto_infer"):
        cat = infer_catalog(all_images, ecfg)
    pre_units = map_narrative(narrative, clips, segs)
    merge_declared(cat, pre_units, all_images, episode_dir, log)
    entity_mode = bool(cat)
    if entity_mode:
        etext, etimes = char_timeline(subs)
        mentions = find_mentions(cat, etext, etimes, ecfg)
        repaired = repair_boundaries(clips, subs, mentions, ecfg, fps, log)
        never = [n for n in cat if not any(m["name"] == n for m in mentions)]
        if never:
            log.append(f"实体从未被口播点名（按通用图处理）：{'、'.join(never)}")

    # 1. narrative 映射 + 分级 + 主图
    units = map_narrative(narrative, clips, segs)
    for i, c in enumerate(clips):
        u = units.get(i, {})
        media = [m for m in ((c.get("props") or {}).get("mediaUrls") or []) if m]
        core = hero_core(media[0] if media else None)
        tier, score = classify(c.get("text", ""), i, len(clips), prof, core)
        c["_src"] = "rule"
        if u.get("tier") in TIERS:
            tier, c["_src"] = u["tier"], "narrative"
        c["tier"], c["_score"], c["_unit"] = tier, score, u
        hero = media[0] if media else None
        h = u.get("hero")
        if h:
            rel = h if h.startswith("clips/") else f"clips/{h}"
            if (episode_dir / rel).is_file():
                hero = rel
            else:
                log.append(f"WARN {c.get('clip_id')}: narrative hero 文件不存在 {rel}，沿用原主图")
        c["_hero"] = hero
        c["_media_all"] = ([hero] if hero else []) + [m for m in media if m != hero]
        # V5.5 公式推演：叙事稿 formula 或自动提取；有推演行的段落升为 S（必须看清）
        fl = formula_of(u, c.get("text", ""), prof_name, c["tier"], fcfg)
        if fl and int(c.get("total_frames", 0)) >= int(tm["min_s_clip_frames"]):
            if c["tier"] != "S":
                log.append(f"{c.get('clip_id')}: 检测到公式推演 {len(fl)} 行，{c['tier']} → S")
                c["tier"], c["_src"] = "S", c.get("_src", "rule")
            c["_formula"] = fl

    # 2. S 占比封顶（只降级规则判定的 S，不动智能体 narrative 指定的 S）
    # V5.6 修复：s_share_max 改为按 profile 读取（stock 收紧、customs/quant 保持宽容），tier_caps 里的值仅作全局兜底默认
    s_share_max = float(prof.get("s_share_max", caps.get("s_share_max", 0.45)))
    s_rule = [c for c in clips if c["tier"] == "S" and c["_src"] == "rule" and not c.get("_formula")]
    s_all = sum(1 for c in clips if c["tier"] == "S")
    cap = int(s_share_max * len(clips))
    if s_all > cap:
        for c in sorted(s_rule, key=lambda x: (x["_score"], x["start_sec"]))[: s_all - cap]:
            c["tier"] = "A"
            log.append(f"{c.get('clip_id')}: S 占比超 {int(s_share_max * 100)}%（规则判定 S 优先降级），降为 A")

    # 3. S 级同主图合并（讲多久留多久）
    merged: List[Dict[str, Any]] = []
    for c in clips:
        if merged:
            p = merged[-1]
            if (
                p["tier"] == "S" and c["tier"] == "S" and p.get("_hero") and p["_hero"] == c.get("_hero")
                and float(p["duration"]) + float(c["duration"]) <= float(caps.get("s_merge_max_sec", 13.5))
            ):
                log.append(f"合并 {p.get('clip_id')}+{c.get('clip_id')}（同主图 {Path(p['_hero']).name}）")
                p["end_sec"] = c["end_sec"]
                p["duration"] = round(float(p["end_sec"]) - float(p["start_sec"]), 3)
                p["end_frame"] = c["end_frame"]
                p["total_frames"] = int(p["total_frames"]) + int(c["total_frames"])
                p["hold_frames"] = max(0, p["total_frames"] - int(p["native_frames"]))
                p["text"] = f"{p.get('text', '')} {c.get('text', '')}".strip()
                pu, cu = p.get("_unit") or {}, c.get("_unit") or {}
                pu["focus"] = list(dict.fromkeys((pu.get("focus") or []) + (cu.get("focus") or [])))
                pu["entities"] = (pu.get("entities") or []) + (cu.get("entities") or [])
                pu["flows"] = (pu.get("flows") or []) + (cu.get("flows") or [])
                p["_unit"] = pu
                p["_media_all"] = list(dict.fromkeys(p["_media_all"] + c["_media_all"]))
                if c.get("_formula"):
                    p["_formula"] = (p.get("_formula") or []) + c["_formula"]
                continue
        merged.append(c)
    clips = merged

    # 3.5 V5.2 实体级图文绑定：严格级别只放本段点名的实体图（禁止预告 / 借相邻品牌图）；C 级氛围段豁免
    gaps: List[str] = []
    prev_hero: Optional[str] = None
    # V5.9 全片轮换：同实体多图跨段复现时，记录每张图被选中过几次，让"最久未用"的那张优先出场，
    # 不再永远钉死 first_imgs_list[0]；只作用于 with_img 分支，绝不影响非实体兜底池
    img_use_count: Dict[str, int] = {}
    if entity_mode:
        tagged = {im: n for n, v in cat.items() for im in v.get("images", [])}
        for c in clips:
            u = c.get("_unit") or {}
            decl: Optional[List[str]] = None
            # V9.3 修复：图文错位根因之一——entity_bind.bind_clip() 原先只用全局 cat[name]["images"]
            # 全集池拼出本段 e["images"]，导致主图/点名卡/关系网/轻量展示 4 条链路都可能借到
            # "本段完全没提过、只是同实体在别的段声明过"的无关实拍图。这里从本段 u["entities"]
            # 的原始声明里单独提取"本段自己声明的图"，与下面 decl（仅实体名列表）并行传给
            # bind_clip，不改写 cat 本身（全局池继续原样服务其它段）。
            seg_images: Dict[str, List[str]] = {}
            if isinstance(u.get("entities"), list) and u["entities"]:
                decl = []
                for e in u["entities"]:
                    nm = norm(e if isinstance(e, str) else str((e or {}).get("name") or ""))
                    hit = next((k for k, v in cat.items() if k == nm or nm in v.get("aliases", [])), None)
                    if hit:
                        decl.append(hit)
                        if isinstance(e, dict):
                            imgs = []
                            for im in e.get("images") or []:
                                rel = im if str(im).startswith("clips/") else f"clips/{im}"
                                if (episode_dir / rel).is_file():
                                    imgs.append(rel)
                            if imgs:
                                # V9.5 边缘修复：若 S 级同主图合并（第 3 步）把两个原始段拼接成一个
                                # clip._unit.entities，且两段恰好都对同一实体声明了（不同的）images，
                                # 这里逐条累加而不是整段覆盖，避免后一次声明悄悄吞掉前一次的图。
                                seg_images[hit] = list(dict.fromkeys(seg_images.get(hit, []) + imgs))
                decl = list(dict.fromkeys(decl)) or None
            b = bind_clip(c, cat, mentions, decl, fps, seg_images=seg_images)
            c["_ents"] = b["ents"]
            # V5.7 修复：text-only（纯文字排版，屏幕上不展示任何图）段落并未真正"出图"，
            # 不该把它算进下一段的"防重复换图"判断——否则会像 clip_17/23 这样，污染下一段
            # 本来语义对版正确的主图，造成误换。
            cur_shot = director.get(c.get("shot_key") or "", {})
            is_text_only = cur_shot.get("image_readability") == "text-only" or cur_shot.get("asset") in ("text", "ambient")
            if c["tier"] not in strict_tiers:
                if not is_text_only:
                    prev_hero = c.get("_hero")
                continue
            with_img = [e for e in b["ents"] if e["images"]]
            c["_n_ent"] = len(with_img) if c["tier"] != "S" else 0
            c["_gap_notes"] = [f"点名「{e['display']}」但 clips/ 无对应素材" for e in b["ents"] if not e["images"]]
            untagged = [m for m in c["_media_all"] if m not in tagged]
            # V5.4 修复：此处原用变量名 pool，覆盖了点菜口味池（导致报告"口味池 1 款"、点菜全部失效）
            if with_img:
                epool = b["pool"] + (untagged if gap_policy == "keep" else [])
            elif gap_policy == "keep":
                epool = untagged
            else:
                epool = []
                c["_gap"] = True
                c["_gap_notes"].append(f"{c['tier']} 级：本段未点名任何有素材的实体 → 不放品牌图，降级文字 / 列表类动效")
            old_hero = c.get("_hero")
            swapped_for_dedupe = False
            if with_img:
                # 主图 = 最先被点名实体的图（叙事稿 hero 只在属于该实体时保留），保证"先说先出"
                first_imgs_list = order_images(with_img[0]["images"], "photo")
                first_imgs = set(first_imgs_list)
                if old_hero in first_imgs:
                    hero = old_hero
                elif len(first_imgs_list) > 1:
                    hero = min(first_imgs_list, key=lambda im: img_use_count.get(im, 0))
                else:
                    hero = first_imgs_list[0] if first_imgs_list else epool[0]
                # V5.6 修复：同一实体连续两段都被判定为"最先点名"时（如同一只股票被拆成两句相邻话），
                # 原逻辑会连续两次选中它的同一张图 —— 画面上就是"同一张图飞入、消失、再飞入一次"。
                # 本实体若还有第二张素材图，优先换成那一张；只有该实体真的只有 1 张图（孤品）时才允许
                # 如实重复，并在报告里留痕，不假装有图可换。
                if not is_text_only and hero is not None and hero == prev_hero and len(first_imgs_list) > 1:
                    alt = next((x for x in first_imgs_list if x != prev_hero), None)
                    if alt:
                        log.append(f"{c.get('clip_id')}: 主图与上一段同一实体重复 {Path(hero).name} → 换用该实体第二张图 {Path(alt).name}")
                        hero = alt
                        swapped_for_dedupe = True
            else:
                # V5.7 修复：非实体兜底池（本段没有可点名的实体，图是按语义/叙事自动匹配好的）严禁为了
                # "防重复"把语义对版图换成跟本段毫不相干的另一段的图——这是比"偶尔画面重复"更严重的
                # 张冠李戴风险。非实体段宁可保留原对版图，即便与上一段相同，也绝不乱换。
                hero = old_hero if old_hero in epool else (epool[0] if epool else None)
            # V5.8 修复：L927-931 的"同实体换第二张图"已经单独记过一条清晰日志（说明原因是去重，
            # 不是"选错了实体"）；不要再落进这里误报成"不属于本段点名实体/不是本段最先点名的实体"，
            # 那是另一种原因的日志，会跟去重原因打架、误导排查。
            if old_hero and old_hero != hero and not swapped_for_dedupe:
                why = "不属于本段点名实体" if old_hero not in epool else "不是本段最先点名的实体"
                log.append(f"{c.get('clip_id')}: 主图 {Path(old_hero).name} {why} → {Path(hero).name if hero else '无图'}")
            if hero:
                img_use_count[hero] = img_use_count.get(hero, 0) + 1
            c["_hero"] = hero
            c["_media_all"] = ([hero] if hero else []) + [m for m in epool if m != hero]
            if not is_text_only:
                prev_hero = hero

    # 3.55 V5.6 修复：S 占比二次封顶（规则 S 已优先降级后，若仅 narrative.json 手标的 S 就已超占比）。
    # 只在此时才动 _src=="narrative" 的 S，且排除公式推演段（_formula，不可砍）与多实体点名段
    # （本段同时点名 ≥2 个带图实体，判定为"真正需要看清"的硬证据，不可砍）；按 _score 从低到高降级为 A，并留痝日志。
    s_all_2 = sum(1 for c in clips if c["tier"] == "S")
    cap_2 = int(s_share_max * len(clips))
    if s_all_2 > cap_2:
        s_narrative = [
            c for c in clips
            if c["tier"] == "S" and c["_src"] == "narrative" and not c.get("_formula")
            and len([e for e in (c.get("_ents") or []) if e.get("images")]) < 2
        ]
        for c in sorted(s_narrative, key=lambda x: (x["_score"], x["start_sec"]))[: s_all_2 - cap_2]:
            c["tier"] = "A"
            log.append(
                f"{c.get('clip_id')}: S 占比超 {int(s_share_max * 100)}%"
                f"（规则判定 S 已降级仍超标，narrative.json 手标的单主图非公式 S 段按分数降级），降为 A"
            )

    # 3.6 V5.4：C 级氛围段可借用全片素材铺墙纸（本段图在前）
    if "C" in wallpaper_tiers:
        all_imgs_c = list_clip_images(episode_dir)
        for c in clips:
            if c["tier"] == "C":
                c["_media_all"] = list(dict.fromkeys(list(c["_media_all"]) + all_imgs_c))

    # 4. S 级前置条件（时长 / 主图），在槽位判定前确定最终级别
    min_s_clip = int(tm["min_s_clip_frames"])
    for c in clips:
        if c["tier"] == "S" and (int(c["total_frames"]) < min_s_clip or (not c.get("_hero") and not c.get("_formula"))):
            log.append(f"{c.get('clip_id')}: S 级但{'无主图' if not c.get('_hero') else '时长不足 ' + str(c['total_frames']) + 'f'}，降为 A")
            c["tier"] = "A"

    # 5. 图片密度标签
    dens: Dict[str, str] = {}
    for c in clips:
        for m in c["_media_all"]:
            dens.setdefault(m, image_density(m, rules, prof_name))

    # V9.3 修复：给 shot_assign.wall_repetition_penalty() 预算两个只读标志，避免它改函数签名
    # 就能拿到 slot_check() 真实会用到的过滤口径——C/S（decor_under_bay=true 时）已在
    # wallpaper_tiers 里，decor_like 分支走 wall=True 用全量 media_all，不受此扣分影响；
    # A/B 级的 decor_like 动效走 light-only 过滤，真正能进槏位的只有这个数。
    for c in clips:
        c["_is_wall_tier"] = c["tier"] in wallpaper_tiers
        c["_light_avail_count"] = len({m for m in c["_media_all"] if dens.get(m) == "light"})

    # 6. 防重复 + 槽位硬规则 + 标题容量 + 品牌安全
    n = len(clips)
    cooldown = int(vr.get("cooldown_clips", 4))
    max_uses = int(vr.get("max_uses_long", 3) if n > int(vr.get("long_episode_clips", 30)) else vr.get("max_uses_short", 2))
    uses: Dict[str, int] = {}
    last: Dict[str, int] = {}
    prev_role = ""
    sel_cfg = rules.get("selection") or {}
    picks = sorted(pool)
    coverage: Dict[str, Any] = {}
    for i, c in enumerate(clips):
        u = c.get("_unit") or {}
        chips0 = [x for x in (u.get("focus") or []) if isinstance(x, str)] or metric_chips(c.get("text", ""))
        ep_title = str(narrative.get("episode_title") or "").strip() if i == 0 else ""
        c["_title_cands"] = title_candidates(c, u, chips0, default_label, ep_title)
        c["_orig_key"] = c["shot_key"]
        c["_has_metric"] = bool(METRIC_REGEX.search(c.get("text", "") or ""))

    def feasible(s_: Dict[str, Any], c: Dict[str, Any]) -> Tuple[bool, str]:
        """V5.4 合规判定（与逐段换镜同一套硬规则，不含冷却 / 次数）"""
        if s_["key"] in unsafe:
            return False, "外部品牌残留镜头"
        if c["tier"] == "S" and (s_.get("is_impact") or s_.get("energy_level") == "peak"):
            return False, "S 级段不压峰值冲击镜"
        ok_, got_, why_ = slot_check(s_, c["tier"], c.get("_hero"), c["_media_all"], dens, wallpaper_tiers,
                                     int(c.get("_n_ent") or 0), bool(c.get("_ents")), fill_ratio)
        if not ok_:
            return False, why_
        if c["tier"] in strict_tiers and c["tier"] != "S":
            # 本段点名且有素材的实体，必须真的出现在该镜头的槽位里（防"说到未出现"）
            for e_ in c.get("_ents") or []:
                if e_.get("images") and not set(e_["images"]) & set(got_):
                    return False, f"镜头放不下本段点名实体「{e_.get('display') or e_['name']}」的图"
        capk = min(title_max, title_caps.get(s_["key"], title_max))
        if pick_title(c["_title_cands"], capk, c.get("text", ""), bad_end) is None:
            return False, f"标题最多 {capk} 字放不下完整说法"
        return True, ""

    # V9.4 铁律2：相邻防连撞需要在覆盖指派阶段就知道各动效的真实入场方向，提前加载一次
    # shot_motion.json（与下方 V8.1 衔接语法用的 smotion 变量名分开，避免重复加载产生副作用，
    # 该文件很小，重复读取成本可忽略）。
    _motion_for_swap = load_shot_motion()
    style_of = {k: shot_style(k, director, _motion_for_swap) for k in director}

    if picks and sel_cfg.get("guarantee", True):
        # V5.4 点菜覆盖模式：全局指派保证每款合规点菜至少上片一次，补位只在池内
        res = assign_with_coverage(
            clips, director, picks, feasible,
            cooldown=int(sel_cfg.get("cooldown_clips", cooldown)),
            max_uses=int(sel_cfg.get("max_uses", 2)),
            peak_max=int(sel_cfg.get("peak_max", 3)),
            peak_gap_sec=float(sel_cfg.get("peak_gap_sec", 25.0)),
            style_of=style_of,
        )
        log.extend(res["log"])
        for i, c in enumerate(clips):
            k_new = res["assign"].get(i)
            if k_new and k_new != c["shot_key"]:
                why_c = "点菜覆盖" if k_new in pool else "池外借用（点菜池内无合规动效）"
                log.append(f"{c.get('clip_id')}: {c['shot_key']} → {k_new}（{why_c}）")
                apply_shot(c, director[k_new], why_c)
        coverage = {
            "picked": len(picks),
            "covered": len(res["covered"]),
            "uncovered": res["uncovered"],
            "borrowed": res["borrowed"],
            "uses": {k: v for k, v in sorted(res["uses"].items())},
        }
    else:
        for i, c in enumerate(clips):
            u = c.get("_unit") or {}
            chips0 = [x for x in (u.get("focus") or []) if isinstance(x, str)] or metric_chips(c.get("text", ""))
            ep_title = str(narrative.get("episode_title") or "").strip() if i == 0 else ""
            c["_title_cands"] = title_candidates(c, u, chips0, default_label, ep_title)

            n_ent_i = int(c.get("_n_ent") or 0)
            fill_i = bool(c.get("_ents"))
            cd_i = min(cooldown, int(ecfg.get("multi_entity_cooldown", 2))) if n_ent_i >= 2 else cooldown
            mu_i = max(max_uses, int(ecfg.get("multi_entity_max_uses", 3))) if n_ent_i >= 2 else max_uses

            def valid(s: Dict[str, Any], c=c, n_ent_i=n_ent_i, fill_i=fill_i) -> bool:
                if s["key"] in unsafe:
                    return False
                if not slot_check(s, c["tier"], c.get("_hero"), c["_media_all"], dens, wallpaper_tiers, n_ent_i, fill_i, fill_ratio)[0]:
                    return False
                capk = min(title_max, title_caps.get(s["key"], title_max))
                return pick_title(c["_title_cands"], capk, c.get("text", ""), bad_end) is not None

            k = c["shot_key"]
            cur = director.get(k, {"key": k})
            reason = ""
            if k in last and i - last[k] < cd_i:
                reason = f"冷却期内复用（距上次 {i - last[k]} 段 < {cd_i}）"
            elif uses.get(k, 0) >= mu_i:
                reason = f"单期使用超 {mu_i} 次"
            elif c["tier"] == "S" and (c.get("is_impact") or c.get("energy_level") == "peak"):
                reason = "S 级段不压峰值冲击镜（峰值留给 A/C 情绪点）"
            elif k in unsafe:
                reason = "外部品牌残留镜头（待清理批次）"
            else:
                ok, _, why = slot_check(cur, c["tier"], c.get("_hero"), c["_media_all"], dens, wallpaper_tiers, n_ent_i, fill_i, fill_ratio)
                if not ok:
                    reason = why
                elif pick_title(c["_title_cands"], min(title_max, title_caps.get(k, title_max)), c.get("text", ""), bad_end) is None:
                    reason = f"标题放不下（该镜头最多 {title_caps.get(k)} 字）"
            if reason:
                alt = pick_alternative(c, i, director, pool, uses, last, cd_i, mu_i, prev_role, valid)
                if not alt:
                    alt = pick_alternative(c, i, director, pool, uses, last, cd_i, mu_i, prev_role, valid, relaxed=True)
                    if alt:
                        log.append(f"WARN {c.get('clip_id')}: 合规替补只能放宽冷却/次数取得")
                if alt:
                    log.append(f"{c.get('clip_id')}: {k} → {alt['key']}（{reason}）")
                    apply_shot(c, alt, reason)
                else:
                    log.append(f"ERROR {c.get('clip_id')}: {reason}，且无任何合规替补，保留 {k}（门禁将拦截）")
            k = c["shot_key"]
            uses[k] = uses.get(k, 0) + 1
            last[k] = i
            prev_role = c.get("role", "")

    # 7. 文案完整性 + 槽位素材 + 阅读舱 / 跟读参数
    entry_min, entry_max = int(tm["entry_min_frames"]), int(tm["entry_max_frames"])
    read_ratio, min_read = float(tm["read_ratio"]), int(tm["min_read_frames"])
    lead = int(tm["chip_lead_frames"])
    cps = float(tm.get("header_read_cps", 5.0))
    kicker = (brand or {}).get("_kicker") or default_label
    brand_props = {k: v for k, v in (brand or {}).items() if not k.startswith("_")}
    rows: List[str] = []
    counters = {"title_bad": 0, "dense_in_decor": 0, "miscast": 0, "missing": 0, "rollcall": 0, "formula": 0}
    hcfg = (rules.get("motion") or {}).get("handoff") or {}
    motion_cfg = load_motion(rules)
    smotion = load_shot_motion()
    # V5.9：一张图可以被叙事稿合法地同时声明给两个实体（如同一张合照兼顾商业发票 + 贸易合同），
    # 升级为一对多集合，避免用单一归属名误判另一个合法实体的"张冠李戴"
    img2ents: Dict[str, set] = {}
    for n, v in cat.items():
        for im in v.get("images", []):
            img2ents.setdefault(im, set()).add(n)
    sync_tol = int(ecfg.get("card_sync_tol_frames", 30))
    card_gap = int(ecfg.get("rollcall_min_gap_frames", 14))
    # V8.1/V8.2：关键语义呈现方式轮换（默认关闭，开关 motion.rollcall_variants.enabled）。
    # 用"最久未被使用"（LRU）策略代替单纯 FIFO 队列——每次从当前这一段"数据上够资格"的候选里，
    # 挑最久没被选中过的那个；没有资格的（如 network 需要本段声明了 flows 关系且校验通过）
    # 不会被硬塞进来凑数，也不会打乱其余几种之间"轮完一圈才重复"的节奏。纯 Python 字典操作，0 token。
    # 2026-11-30 真 bug 修复：rollcall_variants 在 semantic_tiers.json 里是跟 motion/formula 平级的
    # 顶层字段（与 fcfg = rules.get("formula") 同一种读法），不在 motion 字典里面——写成
    # (rules.get("motion") or {}).get("rollcall_variants") 永远读不到，导致用户本机 dry-run 实测
    # 真实显示"未开启"，即便 json 里已经手动确认是 true。用 1122 集装箱真实 dry-run 输出核实到的。
    bv_cfg = rules.get("rollcall_variants") or {}
    # 2026-11-30：JSON 缺省 fallback 同步成与 semantic_tiers.json 当前 order 一致（只剩 rollcall/spotlight）——
    # walkthrough/network 被用户要求砍掉，这个 fallback 只在 JSON 意外缺失 order 键时才会用到，正常不会触发
    bv_order: List[str] = list(bv_cfg.get("order", ["rollcall", "spotlight"]))
    bv_enabled = bool(bv_cfg.get("enabled"))
    bv_last_used: Dict[str, int] = {v: -(10 ** 9) for v in bv_order}
    counters["bay_variant"] = {}
    # V8.4：单主图阅读舱（ReadingBay）版式轮换，与上面 rollcall_variants 同一套 LRU 思路，各自独立计数
    # （一段要么走 rollcall 分支要么走单主图 ReadingBay 分支，二者互斥，互不抢票）。
    rb_cfg = rules.get("reading_bay_variants") or {}
    rb_order: List[str] = list(rb_cfg.get("order", ["glass-card", "split-panel"]))
    rb_enabled = bool(rb_cfg.get("enabled"))
    rb_last_used: Dict[str, int] = {v: -(10 ** 9) for v in rb_order}
    counters["reading_bay_variant"] = {}
    # V10：图内句级标注 + 阅读舱背景参数（semantic_tiers.json → hero_marks / reading_bay_backdrop）
    hm_cfg: Dict[str, Any] = rules.get("hero_marks") or {}
    bd_cfg: Dict[str, Any] = rules.get("reading_bay_backdrop") or {}
    bay_backdrop: Dict[str, float] = {}
    for bk, bdef in BAY_BACKDROP_DEFAULT.items():
        try:
            bv = float(bd_cfg.get(bk, bdef))
        except (TypeError, ValueError):
            bv = bdef
        if abs(bv - bdef) > 1e-9:
            bay_backdrop[_BAY_BACKDROP_CAMEL[bk]] = bv
    # V9.1 PresenterLayer：中段 hero 频次保险——首尾段 hero 不受影响（规则独立、硬性）；
    # 中间非首尾的 C 级段最多触发 presenter_hero_middle_max 次，且与上一次中段 hero 的间隔
    # 需 >= presenter_hero_middle_cooldown_sec 秒，超出的降级为 split，与全片峰值冲击镜
    # "≤3 处且间隔 ≥25s" 的防抖风格一致（见 AGENTS.md）。
    presenter_hero_middle_max = 2
    presenter_hero_middle_cooldown_sec = 20.0
    presenter_hero_middle_count = 0
    presenter_hero_middle_last_start: Optional[float] = None
    for i, c in enumerate(clips):
        c["clip_id"] = f"clip_{i + 1:02d}"
        c["order"] = i + 1
        props = c.setdefault("props", {})
        k = c["shot_key"]
        shot = director.get(k, {"key": k})
        props["durationInFrames"] = int(c["total_frames"])
        props["nativeFrames"] = int(c["native_frames"])
        props["shotKey"] = k
        for stale in ("bayStartFrame", "beats", "heroIndex", "heroTitle", "heroLabel", "heroUrl", "rollcall", "motion", "formula", "worldStage", "nextGhost", "cameFromGhost", "ghostCfg", "bayVariant", "readingBayVariant", "flows", "entityChips", "presenter",
                      "heroMarks", "heroSize", "heroKeep", "heroMagnify", "bayBackdrop"):
            # V9：presenter 同样先清空再按本轮 presenter_enabled 重新写入，保证 myvideo.mp4 移除后旧 props 不残留
            props.pop(stale, None)
        tf = int(c["total_frames"])
        u = c.get("_unit") or {}
        tier = c["tier"]
        hero = c.get("_hero")

        n_ent_i = int(c.get("_n_ent") or 0)
        ok, media, _ = slot_check(shot, tier, hero, c["_media_all"], dens, wallpaper_tiers, n_ent_i, bool(c.get("_ents")), fill_ratio)
        props["mediaUrls"] = media if ok else [m for m in c["_media_all"] if dens.get(m) == "light"]
        c["media_density"] = {m: dens.get(m, "dense") for m in props["mediaUrls"]}
        if hero:
            c["hero_density"] = dens.get(hero, "dense")
        decor_like = shot.get("asset") == "icons" or shot.get("image_readability") == "multi-decor"
        if decor_like and tier not in wallpaper_tiers and any(v == "dense" for v in c["media_density"].values()):
            counters["dense_in_decor"] += 1

        chips = [x for x in (u.get("focus") or []) if isinstance(x, str) and x.strip()] or metric_chips(c.get("text", ""))
        capk = min(title_max, title_caps.get(k, title_max))
        title = pick_title(c.get("_title_cands") or [default_label], capk, c.get("text", ""), bad_end) or default_label
        subtitle = fit_subtitle(u, c, title, chips, sub_cap, kicker)
        if title_problem(title, subtitle, c.get("text", ""), bad_end, 2, title_max):
            counters["title_bad"] += 1
        props["anchorTitle"] = title
        props["subtitle"] = subtitle
        props["bullets"] = fit_bullets(c, chips, title, bullet_cap)
        props["kicker"] = str(u.get("kicker") or kicker)
        if not props.get("metricValue"):
            mv = next((m.group(0) for ch in chips for m in [METRIC_REGEX.search(ch)] if m), "")
            props["metricValue"] = mv
        if props.get("metricValue") and not props.get("metricLabel"):
            props["metricLabel"] = default_label
        if brand_props:
            props["brand"] = brand_props
        props["profile"] = prof_name
        props["tier"] = tier

        # V9 PresenterLayer（真人出镜三态融合）：自动开关——仅 presenter_enabled 时写入，
        # 否则上面的 stale-pop 已清空 props["presenter"]，全链路与旧版 100% 一致。
        # 三态规则：首段/尾段/C 级氛围 → hero 大画幅；B 级或 text-only 段 → split 左侧竖框；
        # 其余（S/A，即真正承载语义重点的段）→ bubble 右下角呼吸气泡，不挡阅读舱/胶囊/清单/台标。
        if presenter_enabled:
            is_text_only_shot = shot.get("image_readability") == "text-only"
            is_first_or_last = i == 0 or i == len(clips) - 1
            if is_first_or_last:
                # 首尾段 hero 为硬性规则，不受下方中段频次/冷却限制
                presenter_mode = "hero"
            elif tier == "C":
                # V9.1 中段 hero 频次保险：全片中间的 C 级氛围段最多触发 presenter_hero_middle_max
                # 次，且与上一次中段 hero 间隔需 >= presenter_hero_middle_cooldown_sec 秒，
                # 超出的降级为 split（留痕到处理日志），参照 AGENTS.md 峰值冲击镜 ≤3 处/间隔 ≥25s 的防抖风格。
                start_sec = float(c["start_sec"])
                cooldown_ok = (
                    presenter_hero_middle_last_start is None
                    or start_sec - presenter_hero_middle_last_start >= presenter_hero_middle_cooldown_sec
                )
                if presenter_hero_middle_count < presenter_hero_middle_max and cooldown_ok:
                    presenter_mode = "hero"
                    presenter_hero_middle_count += 1
                    presenter_hero_middle_last_start = start_sec
                else:
                    presenter_mode = "split"
                    why = "已达频次上限" if presenter_hero_middle_count >= presenter_hero_middle_max else f"冷却未满 {presenter_hero_middle_cooldown_sec:.0f}s"
                    log.append(f"{c.get('clip_id')}: PresenterLayer 中段 hero {why}，降为 split")
            # V9.1 修复：真实渲染暴露的 bug——S 级重点若恰好配到 text-only 可读性的动效（如
            # letterform-zoom/flying-words 等 7 款，见 menu/director-index.json），会被错误劫持成
            # split，与锁定方案"S/A 一律 bubble"相悖。改为仅 A/B 级受 text-only 影响，S 级恒定 bubble。
            elif tier == "B" or (is_text_only_shot and tier != "S"):
                presenter_mode = "split"
            else:
                presenter_mode = "bubble"
            prev_presenter = (clips[i - 1].get("props") or {}).get("presenter") if i > 0 else None
            presenter_props: Dict[str, Any] = {
                "mode": presenter_mode,
                "sourceStartSec": round(float(c["start_sec"]), 3),
                "sourceEndSec": round(float(c["end_sec"]), 3),
            }
            if presenter_aspect_ratio:
                presenter_props["aspectRatio"] = round(presenter_aspect_ratio, 4)
            if prev_presenter and prev_presenter.get("mode") and prev_presenter["mode"] != presenter_mode:
                presenter_props["prevMode"] = prev_presenter["mode"]
            props["presenter"] = presenter_props

        read_sec = 0.0
        shown: List[str] = []
        if tier == "S":
            bay = tf - max(min_read, int(round(tf * read_ratio)))
            bay = max(entry_min, min(entry_max, bay))
            if tf - bay < min_read:
                bay = max(18, tf - min_read)
            # V5.5 正推接力：接管帧对齐"重点被说出的那一刻"，并吸附到镜头自己的揭示帧（不在动作半路硬弹）
            flines = c.get("_formula") or []
            ents_pre = [e for e in (c.get("_ents") or []) if e.get("images")] if tier in strict_tiers else []
            key_f: Optional[int] = None
            if flines:
                key_f = cue_frame(flines[0], c, subs, fps, lead)
            elif len(ents_pre) >= 2 or (len(ents_pre) == 1 and len(ents_pre[0]["images"]) >= 2):
                key_f = int(ents_pre[0]["f"]) - lead
            else:
                for ch0 in [x for x in chips if len(x) <= 12][:1]:
                    key_f = find_beat_frame(ch0, c, subs, fps, lead)
            if hcfg.get("enabled", True):
                hi = min(int(hcfg.get("max_frames", 75)), tf - max(min_read, int(round(tf * float(hcfg.get("min_read_share", 0.55))))))
                hi = max(entry_min, hi)
                # 只会更晚、不会更早：让底层动效多走一段，在它自己的揭示帧上把重点"递"出来
                target = max(bay, (key_f - int(hcfg.get("lead_frames", 10))) if key_f is not None else bay)
                bay = snap_bay(target, max(entry_min, bay - int(hcfg.get("snap_back", 12))), max(hi, bay),
                               list(shot.get("reveal_frames") or []), back=int(hcfg.get("snap_back", 12)), ahead=int(hcfg.get("snap_ahead", 8)))
                if tf - bay < min_read:
                    bay = max(18, tf - min_read)
            htitle = next((t for t in [u.get("title"), u.get("short_title"), title] if isinstance(t, str) and t.strip()
                           and not title_problem(t.strip(), "", c.get("text", ""), bad_end, 2, title_max)), title).strip()
            label = next((x for x in [u.get("label"), props.get("metricLabel")] if isinstance(x, str) and 1 <= len(x.strip()) <= 8), default_label)
            shown = [x for x in chips if len(x) <= 12][:3]
            if not shown and props.get("metricValue"):
                shown = [str(props["metricValue"])]
            beats = []
            for j, ch in enumerate(shown):
                f = find_beat_frame(ch, c, subs, fps, lead)
                f = bay + 18 + j * 20 if f is None else f
                f = max(bay + 16, min(f, tf - 20))
                if beats and f < beats[-1]["f"] + 12:
                    f = min(beats[-1]["f"] + 12, tf - 12)
                beats.append({"f": int(f), "text": ch, "kind": "metric" if re.search(r"\d", ch) else "keyword"})
            props.update({"heroIndex": 0, "heroUrl": hero, "heroTitle": htitle, "heroLabel": label.strip(), "bayStartFrame": int(bay), "beats": beats})
            ents_img = ents_pre
            if flines:
                # V5.5 公式推演板：每行按口播开始手写；顺序书写不重叠；最后一个含"="的行默认为结果行
                fl_out, lastf, lastw = [], -10 ** 6, 0
                res_idx = max([fi for fi, l in enumerate(flines) if "=" in l["text"]] or [len(flines) - 1])
                for fi, ln in enumerate(flines):
                    w = max(10, min(40, len(ln["text"].replace(" ", "")) * 2))
                    f0 = cue_frame(ln, c, subs, fps, lead)
                    f0 = int(bay) + 16 + fi * 30 if f0 is None else f0
                    f0 = max(int(bay) + 14, f0, lastf + lastw + 4)
                    f0 = min(f0, tf - w - 8)
                    res = bool(ln.get("result")) if ln.get("result") is not None else (fi == res_idx)
                    fl_out.append({"f": int(max(int(bay) + 14, f0)), "text": ln["text"], "result": res})
                    lastf, lastw = f0, w
                props["formula"] = {"title": htitle, "label": (u.get("formula") or {}).get("label") if isinstance(u.get("formula"), dict) else label.strip(), "lines": fl_out}
                if not props["formula"]["label"]:
                    props["formula"]["label"] = label.strip()
                ffont = formula_font()
                if ffont:
                    props["formula"]["fontUrl"] = ffont
                props.pop("beats", None)
                counters["formula"] += 1
            elif len(ents_img) >= 2 or (len(ents_img) == 1 and len(ents_img[0]["images"]) >= 2):
                # V8.5 溢出保护：rollcall_min_gap_frames 从 14 提到 32（给每张点名卡让出保底可读时长），
                # 若实体多、按 32 帧顺延会把最后一张卡挤出 [bay, tf-24] 可用窗口，就按剩余空间均匀收敛
                # 间距（保底不低于 20 帧，仍比旧的 14 帧宽，底层组件的 MIN_HOLD 依然吃得到）。
                n_e = len(ents_img)
                avail = max(0, (tf - 24) - bay)
                eff_gap = card_gap
                if n_e > 1 and (n_e - 1) * card_gap > avail:
                    eff_gap = max(20, avail // (n_e - 1))
                    log.append(f"{c.get('clip_id')}: 实体 {n_e} 个按 {card_gap} 帧顺延会挤出可用窗口，收敛为 {eff_gap} 帧/卡")
                cards, lastf = [], -10 ** 6
                for e in ents_img:
                    f = max(int(bay), int(e["f"]) - lead, lastf + eff_gap)
                    # 顺延上限：只有当这个实体确实是在镜头接管（bay）之后才被说到时，才用口播时刻 + 容差
                    # 卡住顺延——避免为了腾可读时间把卡顺延到超出 validate_plan.mjs 的 ±sync_tol 红线
                    if int(e["f"]) >= bay:
                        f = min(f, int(e["f"]) + sync_tol - 2)
                    f = min(f, tf - 18)
                    # 无论如何保证与上一张卡至少隔 18 帧——绝不倒退、绝不与前一张重叠（优先级高于上面
                    # 两条上限，防止极端挤压下 sync_tol/tf-18 的裁剪把 f 顶回 lastf 甚至更早）
                    f = max(f, lastf + 18)
                    cards.append({"f": int(f), "name": e["display"], "images": order_images(e["images"], "logo")[:2]})
                    lastf = f
                props["rollcall"] = cards
                counters["rollcall"] += 1
                # V8.2：讲关系/讲资金流向——只有叙事稿在本段明确写了 flows 且 from/to 都能在本段
                # 已绑定实体（ents_img，与点名卡同一份数据）里找到对应图时才生效；绝不凭空编造实体
                # 关系，校验不过的边直接丢弃并记日志，不阻断渲染（与项目一贯"降级不阻断"的风格一致）
                flow_decls = u.get("flows") or []
                ent_by_norm: Dict[str, Dict[str, Any]] = {}
                for e in ents_img:
                    ent_by_norm[norm(e["display"])] = e
                    ent_by_norm[norm(e["name"])] = e
                flow_nodes: List[Dict[str, Any]] = []
                flow_node_idx: Dict[str, int] = {}
                flow_edges: List[Dict[str, Any]] = []
                for fl in flow_decls:
                    if not isinstance(fl, dict):
                        continue
                    fe = ent_by_norm.get(norm(str(fl.get("from") or "")))
                    te = ent_by_norm.get(norm(str(fl.get("to") or "")))
                    if not fe or not te or fe is te:
                        log.append(f"{c.get('clip_id')}: WARN flows 声明的关系 {fl.get('from')}→{fl.get('to')} 本段找不到对应已绑定实体图，忽略该关系")
                        continue
                    for e in (fe, te):
                        key = e["display"]
                        if key not in flow_node_idx:
                            flow_node_idx[key] = len(flow_nodes)
                            flow_nodes.append({"name": e["display"], "images": order_images(e["images"], "logo")[:2], "f": int(e["f"])})
                    flow_edges.append({"from": flow_node_idx[fe["display"]], "to": flow_node_idx[te["display"]], "label": str(fl.get("label") or "")[:6]})
                if flow_edges and len(flow_nodes) >= 2:
                    props["flows"] = {"nodes": flow_nodes, "edges": flow_edges}
                    counters["flows"] = counters.get("flows", 0) + 1

                # V8.1/V8.2：LRU 选呈现方式——候选 = 本段数据上够资格的几种（network 需要上面的 flows
                # 校验通过），从中挑"最久没被选中过"的一个；不满足轮转开关时退回 'rollcall'，
                # 与 V5.2～V7 行为完全一致，不引入任何新的失败模式
                if bv_enabled:
                    eligible = [v for v in bv_order if v != "network" or props.get("flows")]
                    if not eligible:
                        eligible = ["rollcall"]
                    variant = min(eligible, key=lambda v: (bv_last_used[v], bv_order.index(v)))
                    bv_last_used[variant] = i
                    props["bayVariant"] = variant
                    counters["bay_variant"][variant] = counters["bay_variant"].get(variant, 0) + 1
                    if variant != "network":
                        props.pop("flows", None)  # 未选中 network 时不下发 flows，避免渲染层读到无用数据
                wscfg = (rules.get("motion") or {}).get("rollcall_world_stage") or {}
                if wscfg.get("enabled") and props.get("bayVariant", "rollcall") == "rollcall":
                    # V8.1：WorldStage 候场矩形是 RollCallBay 专属的渲染细节，切到另外两种呈现方式时不生效
                    props["worldStage"] = {
                        "enabled": True,
                        "leadFrames": int(wscfg.get("lead_frames", 22)),
                        "preMax": int(wscfg.get("pre_max", 4)),
                        "blur": float(wscfg.get("blur", 7)),
                        "opacity": float(wscfg.get("opacity", 0.52)),
                        "tilt": float(wscfg.get("tilt", 4)),
                        "saturate": float(wscfg.get("saturate", 0.82)),
                    }
            else:
                # V8.4：本段既无公式推演、也无≥2 实体/单实体≥2图（否则会走上面两个分支）——落到单主图
                # ReadingBay 的情形。从 reading_bay_variants.order 里选"最久没被用过"的一种写入
                # props.readingBayVariant（LRU，与 bay_variant 同一套写法）；关闭时不写字段，
                # ParameterizedStage.tsx 默认回落 'glass-card'，逐帧与改动前一致。
                if rb_enabled:
                    variant_rb = min(rb_order, key=lambda v: (rb_last_used[v], rb_order.index(v)))
                    rb_last_used[variant_rb] = i
                    props["readingBayVariant"] = variant_rb
                    counters["reading_bay_variant"][variant_rb] = counters["reading_bay_variant"].get(variant_rb, 0) + 1
                # V10：图内句级标注（只在叙事稿本段声明了 marks 时写入 heroMarks/heroSize/heroKeep）
                hm = build_hero_marks(u, c, subs, fps, int(bay), tf, hero, episode_dir, hm_cfg, log)
                if hm:
                    props.update(hm)
                    counters["hero_marks"] = counters.get("hero_marks", 0) + 1
                # V10：阅读舱背景虚化 / 压暗可配；与默认值相同就不下发，props 不变
                if bay_backdrop:
                    props["bayBackdrop"] = dict(bay_backdrop)
            read_sec = round((tf - bay) / fps, 2)
            need = max(2.0, (len(htitle) + len(label)) / cps + 0.8)
            if read_sec < need:
                log.append(f"WARN {c['clip_id']}: 阅读时长 {read_sec}s < 建议 {need:.1f}s")
        elif tier == "A":
            shown = [x for x in chips if len(x) <= 12][:2]
            beats = []
            for j, ch in enumerate(shown):
                f = find_beat_frame(ch, c, subs, fps, lead)
                f = 12 + j * 30 if f is None else max(6, f)
                if beats and f < beats[-1]["f"] + 12:
                    f = beats[-1]["f"] + 12
                if f < tf - 24:
                    beats.append({"f": int(f), "text": ch, "kind": "metric" if re.search(r"\d", ch) else "keyword"})
            if beats:
                props["beats"] = beats
            # V8.3（2026-11-30）：A 级实体轻量展示——与用户真实渲染复核确认的真 bug 对应：
            # 点名/原位放大这套机制此前写死只服务 S 级，哪怕 A 级段落明确点了 2 个以上品牌名字，
            # 也完全没有对应画面，整段退化成特效自己乱糊同一张图，"语义模糊"。
            # 刻意不采用 S 级的隆重处理（大卡片/花苞展阖）：用户明确不想要高频出现的 A 级要点也用
            # 同等力度的大动作，会显得疲劳、也会让真正的 S 级重点失去稀缺感。改为扩展本来就很克制的
            # A 级下标条（SemanticOverlay），让它在文字旁多带一张实体小图标，力度刻意比 S 级低一档。
            # c["_ents"] 在 entity_mode 下对所有级别的段落都会写入（见上面步骤 3.5），不需要新增绑定逻辑。
            ents_a = [e for e in (c.get("_ents") or []) if e.get("images")]
            if len(ents_a) >= 2:
                entity_chips, lastf_a = [], -10 ** 6
                for e in ents_a[:3]:
                    f = max(6, int(e["f"]) - lead, lastf_a + card_gap)
                    f = min(f, tf - 18)
                    entity_chips.append({"f": int(f), "name": e["display"], "images": order_images(e["images"], "logo")[:1]})
                    lastf_a = f
                props["entityChips"] = entity_chips
                counters["entity_chips"] = counters.get("entity_chips", 0) + 1
            else:
                props.pop("entityChips", None)
        # V5.3/V5.4 动感与衔接：段尾按【下一镜入场方向】顺势出场、段首按本镜方向接住；活静帧形态顺势对齐段尾方向
        if motion_cfg:
            br = dict(motion_cfg.get("bridge") or {})
            ls = dict(motion_cfg.get("livingStill") or {})
            last_i = len(clips) - 1
            own_style = shot_style(k, director, smotion)
            next_style = shot_style(clips[i + 1]["shot_key"], director, smotion) if i < last_i else None
            if br:
                on = bool(br.get("enabled", True))
                br["entryStyle"] = own_style
                br["handoff"] = bool(hcfg.get("enabled", True))
                br["in"] = on and i > 0
                br["out"] = on and i < last_i
                if motion_cfg.get("adaptive", True):
                    br["inStyle"] = own_style
                    br["inDir"] = 1 if (i - 1) % 2 == 0 else -1
                    if next_style:
                        br["outStyle"] = next_style
                        br["outDir"] = 1 if i % 2 == 0 else -1
                ce = int(motion_cfg.get("card_exit_frames", 12))
                if tier == "S" and br["out"] and ce > 0 and props.get("bayStartFrame") is not None:
                    room = int(c["total_frames"]) - int(props["bayStartFrame"]) - min_read
                    ce = min(ce, room)
                    if ce >= 6:
                        br["cardExit"] = ce
            if ls and motion_cfg.get("adaptive", True):
                pat, pdir = living_pattern(next_style, i)
                ls["pattern"], ls["dir"] = pat, pdir
            props["motion"] = {kk: v for kk, v in (("livingStill", ls), ("bridge", br)) if v}
            c["motion_note"] = f"{own_style}→{next_style or '片尾'}"

        ent_note = "—"
        for g in c.get("_gap_notes") or []:
            gaps.append(f"{c['clip_id']}（{c.get('text', '')[:16]}…）：{g}")
        if entity_mode:
            ents = c.get("_ents") or []
            c["entities"] = [{"name": e["name"], "f": int(e["f"]), "declared": bool(e.get("declared")), "images": e.get("images", [])} for e in ents]
            if tier in strict_tiers:
                shown_imgs = list(props.get("mediaUrls") or []) + ([props["heroUrl"]] if props.get("heroUrl") else [])
                for card in props.get("rollcall") or []:
                    shown_imgs += card.get("images") or []
                names = {e["name"] for e in ents}
                # V5.9：图的归属是一组实体，只要其中任意一个在本段被点名，就不算张冠李戴
                bad = sorted({"/".join(sorted(img2ents[m])) for m in shown_imgs if m in img2ents and not (img2ents[m] & names)})
                if bad:
                    counters["miscast"] += len(bad)
                    log.append(f"ERROR {c['clip_id']}: 画面出现未点名实体 {'、'.join(bad)}")
                for e in ents:
                    if e.get("images") and not set(e["images"]) & set(shown_imgs):
                        counters["missing"] += 1
                        log.append(f"ERROR {c['clip_id']}: 点名「{e['display']}」但画面未出现（镜头容量不足？）")
            ent_note = " / ".join(f"{e['display']}@{e['f'] / fps:.1f}s" for e in ents) or "—"
        n_dense = sum(1 for v in c["media_density"].values() if v == "dense")
        rows.append(
            f"| `{c['clip_id']}` | {float(c['start_sec']):.2f}–{float(c['end_sec']):.2f} | **{tier}**"
            f"{'·叙事稿' if c.get('_src') == 'narrative' else ''} | `{k}` | {shot.get('image_readability') or '—'} | "
            f"{title} | {subtitle} | {len(props['mediaUrls'])}（密 {n_dense}） | "
            f"{(str(read_sec) + 's') if tier == 'S' else '—'}{'·点名' + str(len(props['rollcall'])) if props.get('rollcall') else ''} | "
            f"{' / '.join(shown) if shown else '—'} | {ent_note} | {c.get('motion_note', '—')} | "
            f"{props.get('bayVariant') or props.get('readingBayVariant') or ('rollcall' if props.get('rollcall') else ('轻量·' + str(len(props['entityChips'])) if props.get('entityChips') else '—'))} |"
        )
        for tmp in ("_src", "_score", "_unit", "_hero", "_media_all", "_title_cands", "_ents", "_n_ent", "_gap", "_gap_notes", "_orig_key", "_has_metric", "_formula"):
            c.pop(tmp, None)

    # 7.5 V7 全片接力（Next-Up Ghost / Pickup，默认关闭）：所有段的 props 已在上面的循环里定稿，
    # 这里只做一次确定性的"向前/向后查一条"，不涉及任何创作判断。见 docs/V7_全片接力_设计方案.md
    ghost_rules = (rules.get("motion") or {}).get("next_up_ghost") or {}
    counters["ghost"] = 0
    for c in clips:
        for stale in ("nextGhost", "cameFromGhost", "ghostCfg"):
            (c.get("props") or {}).pop(stale, None)
    if ghost_rules.get("enabled"):
        ghost_cfg_out = {
            "enabled": True,
            "leadFrames": int(ghost_rules.get("lead_frames", 36)),
            "x": float(ghost_rules.get("x", 1668)),
            "y": float(ghost_rules.get("y", 690)),
            "w": float(ghost_rules.get("w", 220)),
            "h": float(ghost_rules.get("h", 130)),
            "blur": float(ghost_rules.get("blur", 7)),
            "opacity": float(ghost_rules.get("opacity", 0.55)),
            "tilt": float(ghost_rules.get("tilt", -4)),
        }

        def _ghost_content(np_: Dict[str, Any]) -> Optional[Dict[str, str]]:
            if np_.get("tier") not in ("S", "A"):
                return None
            hero_url = np_.get("heroUrl")
            if hero_url:
                return {"kind": "image", "src": hero_url}
            rc = np_.get("rollcall") or []
            if rc and rc[0].get("images"):
                return {"kind": "image", "src": rc[0]["images"][0]}
            title = np_.get("heroTitle") or np_.get("anchorTitle")
            if title:
                return {"kind": "text", "text": title}
            return None

        for i, c in enumerate(clips):
            props = c.setdefault("props", {})
            if i + 1 < len(clips):
                content = _ghost_content(clips[i + 1].get("props") or {})
                if content:
                    props["nextGhost"] = content
                    props["ghostCfg"] = ghost_cfg_out
            if i > 0 and (clips[i - 1].get("props") or {}).get("nextGhost"):
                props["cameFromGhost"] = True
                props["ghostCfg"] = ghost_cfg_out
                counters["ghost"] += 1

    # 8. 汇总
    stats = {t: sum(1 for c in clips if c["tier"] == t) for t in TIERS}
    plan["clips"] = clips
    plan["semantic_pass_version"] = VERSION
    plan["semantic_profile"] = prof_name
    plan["semantic_rules"] = {
        "cooldown": cooldown, "max_uses": max_uses, "min_read_frames": min_read,
        "title_max": title_max, "bad_end_chars": bad_end,
        "decor_wallpaper_tiers": wallpaper_tiers, "brand_unsafe_shots": sorted(unsafe),
        "entity_strict_tiers": sorted(strict_tiers), "card_sync_tol_frames": sync_tol,
        "hero_mark_lead_frames": int(hm_cfg.get("lead_frames", 4)),
        "hero_mark_sync_tol_frames": int(hm_cfg.get("sync_tol_frames", 6)),
        "hero_mark_min_gap_frames": int(hm_cfg.get("min_gap_frames", 8)),
        "hero_magnify": {**MAGNIFY_DEFAULT, **{k: float(v) for k, v in (hm_cfg.get("magnify") or {}).items() if k in MAGNIFY_DEFAULT}},
        "hero_magnify_min_gain": float(hm_cfg.get("magnify_min_gain", 1.25)),
    }
    if coverage:
        plan["selection_coverage"] = coverage
    else:
        plan.pop("selection_coverage", None)
    if entity_mode:
        plan["entity_catalog"] = {n: {"images": v.get("images", []), "declared": bool(v.get("declared")), "source": v.get("source")} for n, v in cat.items()}
    else:
        plan.pop("entity_catalog", None)
    plan["tier_stats"] = stats
    plan["peak_impact_count"] = sum(1 for c in clips if c.get("is_impact") or c.get("energy_level") == "peak")
    plan["unique_shots_used"] = len({c["shot_key"] for c in clips})
    used_unsafe = sorted({c["shot_key"] for c in clips if c["shot_key"] in unsafe})

    report = "\n".join(
        [
            f"# V5.5 语义分级报告 · `{episode_dir.name}`",
            "",
            f"- 题材预设：`{prof_name}` · 频道品牌：`{(brand or {}).get('name') or '（未命名，几何徽标）'}` · "
            f"logo：{'`' + brand['logoUrl'] + '`' if brand and brand.get('logoUrl') else '未放置，几何徽标兜底'}",
            f"- 分级来源：{'narrative.json 叙事稿 + 规则兜底' if narrative else '规则自动分级（未提供 narrative.json）'}",
            f"- 镜头段：{n0} → {len(clips)}（S 级同主图合并 {n0 - len(clips)} 处）",
            f"- 分级分布：S {stats['S']} · A {stats['A']} · B {stats['B']} · C {stats['C']}",
            f"- 防重复：冷却 {cooldown} 段 · 单期上限 {max_uses} 次 · 独立动效 {plan['unique_shots_used']} 款 · 峰值镜 {plan['peak_impact_count']} 处",
            f"- **验收三项**：标题不合格 {counters['title_bad']} 处 · 信息图进图标/装饰槽 {counters['dense_in_decor']} 处 · 外部品牌残留镜头 {len(used_unsafe)} 个",
            f"- 装饰槽墙纸豁免级别：{wallpaper_tiers or '无（严格模式）'} · 点菜池：{len(pool)} 款 · 公式推演段：{counters['formula']} 个",
            (f"- **点菜覆盖（V5.4）**：点菜 {coverage['picked']} 款 · 上片 {coverage['covered']} 款 · "
             f"未上片 {len(coverage['uncovered'])} 款 · 池外借用 {len(coverage['borrowed'])} 段 · "
             f"使用次数 {', '.join(f'{k}×{v}' for k, v in coverage['uses'].items() if v > 1) or '无重复'}"
             if coverage else "- 点菜覆盖（V5.4）：本期无点菜单，按自动排片"),
            (f"- **实体绑定（V5.2）**：目录 {len(cat)} 个实体 · 严格级别 {sorted(strict_tiers)} · 张冠李戴 {counters['miscast']} 处 · "
             f"说到未出现 {counters['missing']} 处 · 逐个点名段 {counters['rollcall']} 个 · 切段修补 {repaired} 处 · 素材缺口 {len(gaps)} 条"
             if entity_mode else "- 实体绑定（V5.2）：未开启（题材未开自动识别，叙事稿也未声明 entities），行为同 V5.1"),
            (f"- **A 级实体轻量展示（V8.3）**：下标条附带实体小图标 {counters.get('entity_chips', 0)} 段"
             " · 刻意比 S 级点名力度低一档，避免高频出现稀释真正重点的稀缺感" if counters.get("entity_chips") else
             "- A 级实体轻量展示（V8.3）：本期无 A 级段落同时满足 ≥2 实体绑定条件，未触发"),
            (f"- **关键语义呈现方式轮换（V8.1/V8.2）**：" + (
                " · ".join(f"{k}×{v}" for k, v in sorted(counters["bay_variant"].items())) or "本期无逐个点名段，未触发"
            ) + (f" · 关系网数据校验通过 {counters.get('flows', 0)} 处" if counters.get("flows") else "")
             if bv_enabled else "- 关键语义呈现方式轮换（V8.1/V8.2）：未开启，逐个点名段固定用 RollCallBay（与 V5.2~V7 行为一致）"),
            ("  逐段对照表见下方 `bayVariant` 列；也可直接看 `episode_plan.json` 里每段 `props.bayVariant` 字段，"
             "这是实际渲染会读取的值，比看视频猜更准" if bv_enabled else ""),
            "",
            "| clip | 时间(s) | 级别 | shot_key | 可读性 | 标题 | 副标题 | 槽位图数 | S 阅读 | 点亮要点 | 实体@出场 | 衔接（本镜入场→段尾出场） | 呈现方式 |",
            "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
            *rows,
            "",
            *(["## 点菜未上片原因", *[f"- `{x['key']}`：{x['reason']}" for x in coverage.get("uncovered", [])], ""] if coverage.get("uncovered") else []),
            *(["## 素材缺口提示（不阻断渲染）", *[f"- {g}" for g in gaps], ""] if gaps else []),
            "## 处理日志",
            *([f"- {x}" for x in log] or ["- 无"]),
            "",
        ]
    )

    if out_path is not None:
        # V10 预览输出：只写到 --out 指定文件，episode_plan.json / 备份 / 报告一律不动
        Path(out_path).write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    elif not dry_run:
        if fresh or not backup.is_file():
            backup.write_text(raw_text, encoding="utf-8")
        plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
        (episode_dir / "semantic_report.md").write_text(report, encoding="utf-8")
    if verbose:
        print(
            f"[semantic_pass] {episode_dir.name} · {prof_name} · {n0}->{len(clips)} clips · "
            f"S{stats['S']} A{stats['A']} B{stats['B']} C{stats['C']} · title_bad {counters['title_bad']} · "
            f"dense_in_decor {counters['dense_in_decor']} · miscast {counters['miscast']} · missing {counters['missing']} · "
            f"rollcall {counters['rollcall']} · ghost {counters['ghost']} · {'DRY-RUN' if dry_run else 'written'}"
        )
    if dry_run:
        plan["_report"] = report
    return plan


def main() -> None:
    ap = argparse.ArgumentParser(description="V5 语义分级排片后处理（0 Token、确定性、幂等）")
    ap.add_argument("--episode", required=True, help="当期目录，如 work/1125_复盘")
    ap.add_argument("--profile", default=None, help="stock / customs / quant（默认自动识别）")
    ap.add_argument("--dry-run", action="store_true", help="只打印报告，不写文件")
    ap.add_argument("--out", default=None, help="V10 预览：把处理结果写到这个文件（不改 episode_plan.json / 备份 / 报告），可再交给 validate_plan.mjs 校验")
    a = ap.parse_args()
    out = Path(a.out) if a.out else None
    plan = run_semantic_pass(Path(a.episode), profile=a.profile, dry_run=a.dry_run or out is not None, out_path=out)
    if a.dry_run:
        print(plan.get("_report") or "")


if __name__ == "__main__":
    main()
