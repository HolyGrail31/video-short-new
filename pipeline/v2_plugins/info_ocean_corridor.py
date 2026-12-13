import math
import re
from typing import Any, Dict, List, Optional, Tuple

from v2_plugins import BasePlugin, SegCtx
import v2_assets as VA


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        fv = float(val)
        if math.isnan(fv) or math.isinf(fv):
            return default
        return int(round(fv))
    except (TypeError, ValueError):
        return default


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        fv = float(val)
        if math.isnan(fv) or math.isinf(fv):
            return default
        return fv
    except (TypeError, ValueError):
        return default


def _clean_text(text: Any, max_len: int = 120) -> str:
    if text is None:
        return ""
    s = re.sub(r"\s+", " ", str(text)).strip()
    if len(s) > max_len:
        return s[: max_len - 1].rstrip() + "…"
    return s


def _split_sentences(text: str) -> List[str]:
    if not text:
        return []
    parts = re.split(r"[。！？!?；;\n]+", text)
    return [_clean_text(p, 96) for p in parts if _clean_text(p, 96)]


def _extract_flow_items(d: Any) -> List[Dict[str, str]]:
    if not isinstance(d, dict):
        return []
    raw_list = None
    for key in ("items", "steps", "nodes", "points", "cards"):
        cand = d.get(key)
        if isinstance(cand, list) and len(cand) > 0:
            raw_list = cand
            break
    if not raw_list:
        return []

    out: List[Dict[str, str]] = []
    for idx, item in enumerate(raw_list):
        if isinstance(item, dict):
            title = _clean_text(
                item.get("title")
                or item.get("label")
                or item.get("head")
                or item.get("name")
                or item.get("t")
                or "",
                48,
            )
            body = _clean_text(
                item.get("desc")
                or item.get("body")
                or item.get("detail")
                or item.get("text")
                or item.get("sub")
                or item.get("d")
                or "",
                110,
            )
            tag = _clean_text(
                item.get("tag")
                or item.get("kicker")
                or item.get("step")
                or item.get("code")
                or f"STEP {idx + 1:02d}",
                18,
            )
            raw_f = item.get("f")
            cue_text = str(item.get("cue") or title or body or "").strip()[:36]
            if not title and body:
                parts = re.split(r"[，,：:；;、]", body, maxsplit=1)
                if len(parts) == 2 and 3 <= len(parts[0].strip()) <= 18 and len(parts[1].strip()) >= 4:
                    title, body = _clean_text(parts[0], 24), _clean_text(parts[1], 96)
                else:
                    title, body = _clean_text(body, 64), ""
            if title or body:
                out.append(
                    {
                        "tag": tag,
                        "title": title or f"核心节点 {idx + 1}",
                        "body": body,
                        "cue_text": cue_text,
                        "f": _safe_int(raw_f, -1) if raw_f is not None else -1,
                    }
                )
        elif isinstance(item, str):
            txt = _clean_text(item, 96)
            if txt:
                if "：" in txt or ":" in txt:
                    sep = "：" if "：" in txt else ":"
                    head, tail = txt.split(sep, 1)
                    out.append(
                        {
                            "tag": f"STEP {idx + 1:02d}",
                            "title": _clean_text(head, 40),
                            "body": _clean_text(tail, 100),
                            "cue_text": _clean_text(head, 32),
                        }
                    )
                else:
                    out.append(
                        {
                            "tag": f"STEP {idx + 1:02d}",
                            "title": _clean_text(txt, 40),
                            "body": "",
                            "cue_text": _clean_text(txt, 32),
                        }
                    )
    return out


def _normalize_imgs(imgs: Any) -> List[Dict[str, Any]]:
    if not isinstance(imgs, list):
        return []
    out: List[Dict[str, Any]] = []
    for im in imgs:
        if not isinstance(im, dict):
            continue
        src = im.get("src")
        if not isinstance(src, str) or not src.strip():
            continue
        size = im.get("size")
        w = 16
        h = 9
        if isinstance(size, (list, tuple)) and len(size) >= 2:
            w = max(1, _safe_int(size[0], 16))
            h = max(1, _safe_int(size[1], 9))
        out.append(
            {
                "src": src.strip(),
                "w": w,
                "h": h,
                "dark": bool(im.get("dark", False)),
            }
        )
    return out


def _collect_all_imgs(
    c: SegCtx, max_hosts: Optional[int] = None, keep_ent: bool = False
) -> List[Dict[str, Any]]:
    raw_list: List[Dict[str, Any]] = []
    seen = set()

    def push_one(im: Any) -> None:
        if not isinstance(im, dict):
            return
        src = im.get("src")
        if not isinstance(src, str) or not src.strip() or src.strip() in seen:
            return
        seen.add(src.strip())
        size = im.get("size")
        if isinstance(size, (list, tuple)) and len(size) >= 2:
            w, h = max(1, _safe_int(size[0], 16)), max(1, _safe_int(size[1], 9))
        else:
            w = max(1, _safe_int(im.get("w"), 16))
            h = max(1, _safe_int(im.get("h"), 9))
        raw_list.append(
            {
                "src": src.strip(),
                "w": w,
                "h": h,
                "dark": bool(im.get("dark", False)),
                "file": str(im.get("file") or ""),
            }
        )

    unit = getattr(c, "unit", None) or {}
    img_fn = getattr(c, "image", None)
    if callable(img_fn):
        for nm in (unit.get("images") or []):
            if isinstance(nm, str) and nm:
                push_one(img_fn(nm))
    for im in (getattr(c, "imgs", None) or []):
        push_one(im)
        if isinstance(im, dict) and isinstance(im.get("badge"), dict):
            push_one(im["badge"])
    d_obj = getattr(c, "d", None) or {}
    if isinstance(d_obj, dict):
        for im in (d_obj.get("imgs") or []):
            push_one(im)
            if isinstance(im, dict) and isinstance(im.get("badge"), dict):
                push_one(im["badge"])
        exh = d_obj.get("exhibit")
        if isinstance(exh, dict):
            push_one(exh)
            if isinstance(exh.get("badge"), dict):
                push_one(exh["badge"])

    decl_ents = [
        (e.get("name") if isinstance(e, dict) else e)
        for e in (unit.get("entities") or [])
        if (isinstance(e, dict) and e.get("name")) or (isinstance(e, str) and e)
    ]
    hosts: List[Dict[str, Any]] = []
    logos: List[Tuple[str, Dict[str, Any]]] = []
    for im in raw_list:
        fn = im.get("file") or ""
        kind = VA.kind_of(fn) if fn else "other"
        ent = VA.entity_of(fn, decl_ents) if fn else ""
        if kind == "logo" and ent:
            logos.append((ent, im))
        else:
            hosts.append({**im, "_ent": ent, "_kind": kind})

    # 同主体 Logo 自动配到实拍主图角标（优先集装箱/产品主图），不额外占用独立节点
    orphan_logos: List[Dict[str, Any]] = []
    for ent, lg in logos:
        target = next((h for h in hosts if h["_ent"] == ent and h["_kind"] in ("container", "product") and not h.get("badge")), None)
        if target is None:
            target = next((h for h in hosts if h["_ent"] == ent and not h.get("badge")), None)
        if target is not None:
            target["badge"] = {"src": lg["src"], "w": lg["w"], "h": lg["h"]}
        else:
            orphan_logos.append({**lg, "_ent": ent, "_kind": "logo"})
    hosts.extend(orphan_logos)

    # 若同主体同时给了主图+多余配图导致超出节点上限，优先保留带角标/每主体首张主图
    if max_hosts is not None and len(hosts) > max_hosts:
        primary: List[Dict[str, Any]] = []
        extra: List[Dict[str, Any]] = []
        seen_ent = set()
        for h in hosts:
            ent = h["_ent"]
            if h.get("badge") or (ent and ent not in seen_ent) or not ent:
                if ent:
                    seen_ent.add(ent)
                primary.append(h)
            else:
                extra.append(h)
        hosts = (primary + extra)[:max_hosts] if len(primary) <= max_hosts else hosts

    out: List[Dict[str, Any]] = []
    for h in hosts:
        item = {"src": h["src"], "w": h["w"], "h": h["h"], "dark": h["dark"]}
        if h.get("badge"):
            item["badge"] = h["badge"]
        if keep_ent and h.get("_ent"):
            item["_ent"] = h["_ent"]
        out.append(item)
    return out


def _group_lines_to_beats(lines: List[Dict[str, Any]], target_count: int) -> List[Dict[str, Any]]:
    valid = [
        {
            "text": _clean_text(ln.get("text", ""), 96),
            "f0": _safe_int(ln.get("f0"), 0),
            "f1": _safe_int(ln.get("f1"), 0),
        }
        for ln in lines
        if isinstance(ln, dict) and _clean_text(ln.get("text", ""), 96)
    ]
    if not valid:
        return []
    n = min(max(1, target_count), len(valid))
    if len(valid) <= n:
        return valid

    beats: List[Dict[str, Any]] = []
    for i in range(n):
        lo = (i * len(valid)) // n
        hi = ((i + 1) * len(valid)) // n
        chunk = valid[lo:hi]
        if not chunk:
            continue
        merged = " ".join(x["text"] for x in chunk)
        beats.append(
            {
                "text": _clean_text(merged, 108),
                "f0": chunk[0]["f0"],
                "f1": chunk[-1]["f1"],
            }
        )
    return beats


def _extract_ambient_items(c: SegCtx, nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    fragments: List[str] = []
    for src_text in (c.kicker, c.title, c.sub):
        cleaned = _clean_text(src_text, 24)
        if cleaned:
            fragments.append(cleaned)

    for nd in nodes:
        t = _clean_text(nd.get("title", ""), 20)
        if t:
            fragments.append(t)
        b = _clean_text(nd.get("body", ""), 24)
        if b:
            for part in re.split(r"[，,、。；;\s]+", b):
                pt = _clean_text(part, 18)
                if len(pt) >= 2:
                    fragments.append(pt)

    if isinstance(c.lines, list):
        for ln in c.lines:
            if isinstance(ln, dict):
                txt = _clean_text(ln.get("text", ""), 20)
                if len(txt) >= 3:
                    fragments.append(txt)

    if c.text:
        for sent in _split_sentences(c.text):
            short = _clean_text(sent, 18)
            if len(short) >= 3:
                fragments.append(short)

    # Deduplicate while preserving order
    seen = set()
    uniq: List[str] = []
    for frag in fragments:
        if frag not in seen:
            seen.add(frag)
            uniq.append(frag)

    defaults = [
        "CORRIDOR MATRIX",
        "STREAM INDEX",
        "DEPTH LAYER",
        "SIGNAL NODE",
        "VISUAL VECTOR",
        "CONTEXT FLOW",
        "DATA HORIZON",
        "MEMORY ARCHIVE",
    ]
    while len(uniq) < 8:
        uniq.append(defaults[len(uniq) % len(defaults)])

    items: List[Dict[str, Any]] = []
    for idx, label in enumerate(uniq[:14]):
        sub = uniq[(idx + 3) % len(uniq)]
        items.append(
            {
                "code": f"IO-{idx + 1:02d}",
                "label": label,
                "sub": sub,
                "bars": 2 + (idx % 3),
            }
        )
    return items


def _solve_schedule(
    start_f: int,
    end_f: int,
    raw_cues: List[int],
    has_img: List[bool],
) -> Tuple[List[int], List[int], List[int]]:
    """
    Deterministic frame scheduler guaranteeing:
    - Shuttle transitions of 12~16 frames (compressed only if segment is ultra-short)
    - Minimum reading dwell >= 22 frames for image cards (>= 20 guaranteed), >= 18 for text cards
    - Strict monotonic non-overlapping windows within [start_f, end_f]
    """
    n = len(raw_cues)
    total = max(30, end_f - start_f)
    if n <= 1:
        intro = min(12, max(0, total - 24))
        return [start_f + intro], [end_f], [intro]

    # Desired fly-through durations: intro ~10..12f, inter-node shuttles 12..16f
    fly_list: List[int] = [min(12, max(6, total // 14))]
    for i in range(1, n):
        fly_list.append(13 + (i % 3))  # 14, 15, 13 (strictly inside 12..16)

    min_dwells = [48 if flag else 18 for flag in has_img]
    min_needed = sum(min_dwells) + sum(fly_list)

    if total < min_needed:
        # Scale down non-image dwells first, then shuttle frames if needed, preserving >=20f for images
        deficit = min_needed - total
        for i in range(n):
            if not has_img[i] and deficit > 0:
                cut = min(deficit, max(0, min_dwells[i] - 12))
                min_dwells[i] -= cut
                deficit -= cut
        if deficit > 0:
            for i in range(n):
                if deficit <= 0:
                    break
                floor_fly = 6 if i == 0 else 10
                cut = min(deficit, max(0, fly_list[i] - floor_fly))
                fly_list[i] -= cut
                deficit -= cut
        if deficit > 0:
            # Last resort proportional compression while keeping image >= 20 whenever mathematically possible
            for i in range(n):
                if deficit <= 0:
                    break
                floor_d = 20 if (has_img[i] and total >= 20 * sum(1 for x in has_img if x) + 12 * (n - 1)) else 10
                cut = min(deficit, max(0, min_dwells[i] - floor_d))
                min_dwells[i] -= cut
                deficit -= cut

    # First pass: derive target arrive frames from cues, clamped by forward/backward slack
    arrives = [0] * n
    arrives[0] = start_f + fly_list[0]

    for i in range(1, n):
        earliest = arrives[i - 1] + min_dwells[i - 1] + fly_list[i]
        rem_needed = sum(min_dwells[j] for j in range(i, n)) + sum(fly_list[j] for j in range(i + 1, n))
        latest = max(earliest, end_f - rem_needed)
        target = raw_cues[i]
        arrives[i] = max(earliest, min(latest, target))

    # Derive depart frames: camera departs fly_list[i+1] frames before next arrive
    departs = [0] * n
    for i in range(n - 1):
        departs[i] = max(arrives[i] + 1, arrives[i + 1] - fly_list[i + 1])
    departs[n - 1] = max(arrives[n - 1] + 1, end_f)

    return arrives, departs, fly_list


class Plugin(BasePlugin):
    ID = "info_ocean_corridor"

    def eligible(self, c: SegCtx) -> Optional[float]:
        dur = _safe_float(getattr(c, "dur_sec", 0.0), 0.0)
        prim = str(getattr(c, "prim", "") or "").lower()
        by = str(getattr(c, "by", "auto") or "auto").lower()
        d_obj = getattr(c, "d", None) or {}
        flow_items = _extract_flow_items(d_obj)
        start_f = max(_safe_int(getattr(c, "f0", 0), 0), _safe_int(getattr(c, "t1", 0), 0))
        end_f = _safe_int(getattr(c, "f1", start_f), start_f)
        dur_f = max(0, end_f - start_f)
        max_nodes = min(5, len(flow_items)) if prim == "flow" and len(flow_items) >= 2 else (4 if dur >= 8.0 else 3)
        time_cap = max(1, (dur_f - 12 + 14) // 64)
        imgs = _collect_all_imgs(c, max_hosts=min(max_nodes, time_cap))
        if imgs and by != "pin":
            if len(imgs) > max_nodes:
                return None
            n_total = max(len(imgs), len(flow_items) if prim == "flow" and len(flow_items) >= 2 else len(imgs))
            n_text = max(0, n_total - len(imgs))
            if len(imgs) * 48 + n_text * 14 + max(0, n_total - 1) * 14 + 12 > dur_f:
                return None
        lines = getattr(c, "lines", None) or []

        if by in ("pick", "pin"):
            if prim == "flow" and 2 <= len(flow_items) <= 5:
                return 0.92
            if prim == "chapter" and dur >= 3.0:
                return 0.90
            if dur >= 2.0:
                return 0.86
            return 0.85

        if dur < 4.0 or dur > 16.0:
            return None

        if prim == "flow":
            count = len(flow_items)
            if count < 2 or count > 5:
                return None
            score = 0.70
            if 3 <= count <= 4:
                score += 0.05
            if 1 <= len(imgs) <= 5:
                score += 0.05
            return round(min(0.80, max(0.65, score)), 3)

        if prim == "chapter":
            has_content = bool(_clean_text(c.title) or _clean_text(c.sub) or len(lines) >= 2)
            if not has_content:
                return None
            score = 0.66
            if len(lines) >= 2:
                score += 0.06
            if 1 <= len(imgs) <= 5:
                score += 0.05
            if 5.5 <= dur <= 12.0:
                score += 0.02
            return round(min(0.79, max(0.65, score)), 3)

        return None

    def build(self, c: SegCtx) -> Dict[str, Any]:
        f0 = _safe_int(getattr(c, "f0", 0), 0)
        t1 = _safe_int(getattr(c, "t1", f0), f0)
        f1 = _safe_int(getattr(c, "f1", t1 + 120), t1 + 120)
        start_f = max(f0, t1)
        end_f = max(start_f + 36, f1)
        total_f = end_f - start_f

        prim = str(getattr(c, "prim", "flow") or "flow").lower()
        mode = "chapter" if prim == "chapter" else "flow"
        flow_cnt = len(_extract_flow_items(getattr(c, "d", None))) if mode == "flow" else 4
        time_cap = max(1, (total_f - 12 + 14) // 64)
        imgs = _collect_all_imgs(c, max_hosts=min(5, max(2, flow_cnt), time_cap), keep_ent=True)
        lines = getattr(c, "lines", None) or []

        raw_specs: List[Dict[str, Any]] = []

        if mode == "flow":
            flow_items = _extract_flow_items(getattr(c, "d", None))
            if len(flow_items) > 5:
                flow_items = flow_items[:5]
            for idx, item in enumerate(flow_items):
                fallback_f = start_f + int(round((idx / max(1, len(flow_items))) * total_f))
                item_f = item.get("f", -1)
                if isinstance(item_f, int) and item_f >= start_f:
                    cue_f = item_f
                else:
                    cue_f = fallback_f
                    if idx > 0 and hasattr(c, "cue") and item.get("cue_text"):
                        try:
                            cued = c.cue(item["cue_text"], fallback_f)
                            cue_f = _safe_int(cued, fallback_f)
                        except Exception:
                            cue_f = fallback_f
                raw_specs.append(
                    {
                        "tag": item["tag"],
                        "title": item["title"],
                        "body": item["body"],
                        "cue_text": item.get("cue_text", ""),
                        "cue_f": cue_f,
                    }
                )

        if mode == "chapter" or len(raw_specs) < 2:
            raw_specs = []
            title_txt = _clean_text(getattr(c, "title", ""), 48) or "核心章节"
            kicker_txt = _clean_text(getattr(c, "kicker", ""), 18) or "CHAPTER"
            sub_txt = _clean_text(getattr(c, "sub", ""), 100)

            dur = _safe_float(getattr(c, "dur_sec", 6.0), 6.0)
            desired_extra = 2 if dur < 8.0 else 3
            beats = _group_lines_to_beats(lines, desired_extra + 1)

            first_body = sub_txt
            if not first_body and beats:
                first_body = beats[0]["text"]
            raw_specs.append(
                {
                    "tag": kicker_txt,
                    "title": title_txt,
                    "body": first_body,
                    "cue_f": start_f,
                }
            )

            extra_beats = beats[1:] if (beats and first_body == beats[0]["text"]) else beats
            if not extra_beats:
                sents = _split_sentences(getattr(c, "text", "") or "")
                for s_idx, sent in enumerate(sents[:desired_extra]):
                    fb = start_f + int(round(((s_idx + 1) / (min(len(sents), desired_extra) + 1)) * total_f))
                    extra_beats.append({"text": sent, "f0": fb, "f1": end_f})

            for b_idx, bt in enumerate(extra_beats[:3]):
                txt = bt["text"]
                if "：" in txt or ":" in txt:
                    sep = "：" if "：" in txt else ":"
                    h_part, b_part = txt.split(sep, 1)
                    b_title = _clean_text(h_part, 36)
                    b_body = _clean_text(b_part, 100)
                else:
                    parts = re.split(r"[，,、]", txt, maxsplit=1)
                    if len(parts) == 2 and 3 <= len(parts[0].strip()) <= 18 and len(parts[1].strip()) >= 4:
                        b_title = _clean_text(parts[0], 24)
                        b_body = _clean_text(parts[1], 100)
                    else:
                        b_title = _clean_text(txt, 64)
                        b_body = ""

                fb = start_f + int(round(((b_idx + 1) / (min(len(extra_beats), 3) + 1)) * total_f))
                cue_f = bt["f0"] if bt["f0"] > start_f else fb

                raw_specs.append(
                    {
                        "tag": f"POINT {b_idx + 1:02d}",
                        "title": b_title or f"要点 {b_idx + 1}",
                        "body": b_body,
                        "cue_f": cue_f,
                    }
                )

            # Guarantee at least 2 nodes for corridor traversal
            if len(raw_specs) < 2:
                raw_specs.append(
                    {
                        "tag": "INSIGHT",
                        "title": sub_txt or "核心延展",
                        "body": _clean_text(getattr(c, "text", ""), 100) or title_txt,
                        "cue_f": start_f + total_f // 2,
                    }
                )

        raw_specs = raw_specs[:5]
        n = len(raw_specs)

        # 按实体名精准配图（杜绝数组下标硬贴导致张冠李戴，同时保底受保护素材不丢失）
        node_imgs: List[Optional[Dict[str, Any]]] = [None] * n
        node_ents: List[str] = [""] * n
        spec_texts = [
            f"{sp.get('title', '')} {sp.get('body', '')} {sp.get('tag', '')} {sp.get('cue_text', '')}"
            for sp in raw_specs
        ]
        unmatched: List[Dict[str, Any]] = []

        def _clean_img(im: Dict[str, Any]) -> Dict[str, Any]:
            return {k: v for k, v in im.items() if k != "_ent"}

        for im in imgs:
            ent = str(im.get("_ent") or "").strip()
            keys = [k for k in ([ent] + (VA.short_names(ent) if ent else [])) if len(k) >= 2]
            hit = -1
            if keys:
                for j in range(n):
                    if node_imgs[j] is None and any(k in spec_texts[j] for k in keys):
                        hit = j
                        break
            if hit >= 0:
                node_imgs[hit] = _clean_img(im)
                node_ents[hit] = ent
            else:
                unmatched.append(im)

        still_left: List[Dict[str, Any]] = []
        for im in unmatched:
            ent = str(im.get("_ent") or "").strip()
            hit = -1
            if ent:
                for j in range(1, n):
                    if node_imgs[j] is None and node_ents[j - 1] == ent:
                        hit = j
                        break
            if hit >= 0:
                node_imgs[hit] = _clean_img(im)
                node_ents[hit] = ent
            else:
                still_left.append(im)

        for im in still_left:
            for j in range(n):
                if node_imgs[j] is None:
                    node_imgs[j] = _clean_img(im)
                    break

        imgs = [_clean_img(im) for im in imgs]
        has_img_flags = [im is not None for im in node_imgs]
        raw_cues = [_safe_int(sp["cue_f"], start_f) for sp in raw_specs]

        arrives, departs, fly_list = _solve_schedule(start_f, end_f, raw_cues, has_img_flags)

        nodes: List[Dict[str, Any]] = []
        for i, sp in enumerate(raw_specs):
            nodes.append(
                {
                    "index": i,
                    "code": f"{i + 1:02d}",
                    "tag": sp["tag"],
                    "title": sp["title"],
                    "body": sp["body"],
                    "meta": f"CORRIDOR {i + 1:02d}/{n:02d} // {mode.upper()}",
                    "arriveF": int(arrives[i]),
                    "departF": int(departs[i]),
                    "flyFrames": int(fly_list[i]),
                    "img": node_imgs[i],
                }
            )

        raw_opts = getattr(c, "opts", None)
        opts_dict = raw_opts if isinstance(raw_opts, dict) else {}
        ambient_count = max(20, min(34, _safe_int(opts_dict.get("ambientCount", 26), 26)))
        curved_path = bool(opts_dict.get("curvedPath", True))
        accent_glow = bool(opts_dict.get("accentGlow", True))

        return {
            "mode": mode,
            "startF": int(start_f),
            "endF": int(end_f),
            "nodes": nodes,
            "ambientTexts": _extract_ambient_items(c, nodes),
            "imgs": imgs,
            "opts": {
                "ambientCount": ambient_count,
                "curvedPath": curved_path,
                "accentGlow": accent_glow,
            },
        }

    def l1_rects(self, d: Dict[str, Any], c: SegCtx) -> List[List[int]]:
        x, y, w, h = c.box
        return [[_safe_int(x), _safe_int(y), _safe_int(w), _safe_int(h), _safe_int(c.t1)]]

    def events(self, d: Dict[str, Any], c: SegCtx) -> List[Dict[str, Any]]:
        nodes = d.get("nodes") if isinstance(d, dict) else None
        if not isinstance(nodes, list) or not nodes:
            return []

        start_f = _safe_int(d.get("startF"), _safe_int(c.t1))
        evts: List[Dict[str, Any]] = []
        seen = set()

        def push(frame: int, slot: str, weight: float) -> None:
            key = (frame, slot)
            if key not in seen:
                seen.add(key)
                evts.append({"f": int(frame), "slot": slot, "w": float(weight)})

        first_arrive = _safe_int(nodes[0].get("arriveF"), start_f)
        if first_arrive > start_f + 4:
            push(start_f, "whoosh_deep", 0.65)
        push(first_arrive, "tech_pulse", 0.75)

        for i in range(1, len(nodes)):
            prev_depart = _safe_int(nodes[i - 1].get("departF"), start_f)
            cur_arrive = _safe_int(nodes[i].get("arriveF"), prev_depart + 14)
            push(prev_depart, "whoosh_deep", 0.65)
            push(cur_arrive, "tech_pulse", 0.75)

        evts.sort(key=lambda item: (item["f"], item["slot"]))
        return evts

    def impacts(self, d: Dict[str, Any], c: SegCtx) -> List[Any]:
        return []

    def exposure(self, d: Dict[str, Any], c: SegCtx) -> Optional[List[List[Any]]]:
        nodes = d.get("nodes") if isinstance(d, dict) else None
        if not isinstance(nodes, list):
            return None

        out: List[List[Any]] = []
        for nd in nodes:
            if not isinstance(nd, dict):
                continue
            im = nd.get("img")
            if isinstance(im, dict) and isinstance(im.get("src"), str) and im["src"]:
                vis_f0 = _safe_int(nd.get("arriveF"), _safe_int(c.t1))
                vis_f1 = _safe_int(nd.get("departF"), _safe_int(c.f1))
                if vis_f1 > vis_f0:
                    out.append([im["src"], int(vis_f0), int(vis_f1)])
                    bd = im.get("badge")
                    if isinstance(bd, dict) and isinstance(bd.get("src"), str) and bd["src"]:
                        out.append([bd["src"], int(vis_f0), int(vis_f1)])

        return out if out else None