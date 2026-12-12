"""P6-A 素材保全与归类（编译器 / 帧级门禁 / 插件共用）   pipeline/v2_assets.py

为什么有它：旧 G-ASSET 的分母是 clips/ 全部文件、阈值是「每张主展示 ≥1.5s」，内置 evidence 又只收 3 张——
对编排智能体来说「把图挪出 clips/」是过门禁最便宜的路，结果把主体唯一的集装箱照片 / 品牌 Logo 当"多余"砍掉了。
新口径：
  1. 每张图归一到 (主体 entity, 类型 kind)：文件名 `NN_<主体><类型词>.ext`，叙事稿 entities 声明优先匹配；
  2. 受保护素材 protected = 主体唯一的图，或代表类型（v2_spec.asset.repKinds：Logo / 集装箱 / 产品）里该主体唯一的图——
     这类图「绝不允许弃用」：clips/ 里必须有效上屏（G-ASSET），挪出 clips/ 只认 wrong_subject / corrupt / user 三种理由（G-ASSET-KEEP）；
  3. 低清 / 小图不是弃用理由：插件按 asset.upMax 不强行放大（小框 / 居中 / 局部聚焦）。
"""
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = json.loads((ROOT / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
AS = SPEC.get("asset") or {}
IMG_EXT = (".png", ".jpg", ".jpeg", ".webp")
_NUM = re.compile(r"^\d+[a-z]?_")
_STOCK = re.compile(r"(?:STOCK|INDEX)_([^_]+)_\d{6}")
SUFFIX = tuple(AS.get("entitySuffix") or ("航运", "海运", "国际", "船务", "快船", "集团", "公司", "股份"))


def kind_of(name):
    core = _NUM.sub("", Path(name).stem)
    best = None
    for kind, toks in (AS.get("kinds") or {}).items():
        for t in toks:
            i = core.find(t)
            if i >= 0 and (best is None or i < best[1]):
                best = (kind, i)
    return best[0] if best else "other"


def short_names(entity):
    """实体的口播短名：「万海航运」→「万海」；用于在口播里找点名时刻"""
    out = [entity]
    for s in SUFFIX:
        if entity.endswith(s) and len(entity) - len(s) >= 2:
            out.append(entity[: -len(s)])
    return out


def entity_of(name, declared=()):
    """主体：叙事稿 entities 声明（或其短名）出现在文件名里 → 取最长的那个；否则取文件名里第一个类型词之前的部分"""
    core = _NUM.sub("", Path(name).stem)
    hits = [(len(sn), e) for e in declared or () for sn in short_names(e) if sn and sn in core]
    if hits:
        return max(hits)[1]
    m = _STOCK.search(core)
    if m:
        return m.group(1)
    cut = len(core)
    for toks in (AS.get("kinds") or {}).values():
        for t in toks:
            i = core.find(t)
            if 0 < i < cut:
                cut = i
    ent = core[:cut].strip("_- ")
    for t in ("实拍", "实景", "特写", "近景"):
        ent = ent.replace(t, "")
    return ent or core


def classify(names, declared=()):
    return {n: (entity_of(n, declared), kind_of(n)) for n in names}


def protected_set(names, declared=()):
    """受保护素材：主体唯一的图 / 代表类型里主体唯一的图"""
    cls = classify(names, declared)
    by_ent, by_ek = {}, {}
    for n, (e, k) in cls.items():
        by_ent.setdefault(e, []).append(n)
        by_ek.setdefault((e, k), []).append(n)
    rep = set(AS.get("repKinds") or ())
    out = {}
    for n, (e, k) in cls.items():
        if len(by_ent[e]) == 1:
            out[n] = f"{e} 唯一的图"
        elif k in rep and len(by_ek[(e, k)]) == 1:
            out[n] = f"{e} 唯一的{AS.get('kindZh', {}).get(k, k)}"
    return out, cls


# ───────────── 同屏陈列几何（与 Prims.tsx sheetRects / plugins/_core/media.tsx 同式） ─────────────
def grid_rects(n, area, land, g=32):
    """4~6 格证物网格：横屏 4 = 2×2、5~6 = 3×2；竖屏 / 3:4 4 = 2×2、5~6 = 2×3；末行不满时居中"""
    x, y, w, h = area
    cols = (2 if n == 4 else 3) if land else 2
    rows = (n + cols - 1) // cols
    cw, ch = (w - (cols - 1) * g) / cols, (h - (rows - 1) * g) / rows
    out = []
    for i in range(n):
        r, c = divmod(i, cols)
        left = n - r * cols
        off = (cols - left) * (cw + g) / 2 if left < cols else 0.0
        out.append((x + off + c * (cw + g), y + r * (ch + g), cw, ch))
    return out


def justify_rects(imgs, area, pad, g=32):
    """P6-A 紧排陈列（与 media.tsx justifyRects 逐式一致）：按图片宽高比做"等高行"排布——同一行的图同高、宽度按比例，
    格子正好包住图片（+ sheetPad 纸边），不再有等分网格里横图贴顶留下的大片空白。
    行切分：保持阅读顺序（= 口播点名顺序），枚举所有连续切分（≤ galleryRows 行、每行 ≤ galleryPerRow 张），
    整体缩放到放进陈列区后按 Σ√(显示面积) 取最大（凹函数 → 兼顾整体大与不让某张特别小；低清图按 cap 计实际显示尺寸）。
    返回每格矩形（含纸边），整块在陈列区内水平居中、垂直按 galleryBiasY 偏上放置。"""
    x, y, W, H = area
    n = len(imgs)
    ar = [im["size"][0] / im["size"][1] for im in imgs]
    pr, mr = AS.get("galleryPerRow", 3), AS.get("galleryRows", 3)
    best, best_s = None, -1.0
    for mask in range(1 << (n - 1)):
        rows, cur = [], [0]
        for i in range(1, n):
            if (mask >> (i - 1)) & 1:
                rows.append(cur)
                cur = [i]
            else:
                cur.append(i)
        rows.append(cur)
        if len(rows) > mr or any(len(r) > pr for r in rows):
            continue
        hs = []
        for r in rows:
            sa = 0.0
            for i in r:
                sa += ar[i]
            hs.append((W - (len(r) - 1) * g - 2 * pad * len(r)) / sa)
        sh = 0.0
        for h in hs:
            sh += h
        if sh <= 0:
            continue
        k = min(1.0, (H - (len(rows) - 1) * g - 2 * pad * len(rows)) / sh)
        if k <= 0:
            continue
        sc = 0.0
        for r, h in zip(rows, hs):
            for i in r:
                hh = k * h
                cap = imgs[i].get("cap")
                if cap:
                    hh = min(hh, cap * imgs[i]["size"][1])
                sc += hh * math.sqrt(ar[i])
        if sc > best_s + 1e-6:
            best, best_s = (rows, hs, k), sc
    rows, hs, k = best
    used = (len(rows) - 1) * g
    for h in hs:
        used += k * h + 2 * pad
    cy = y + (H - used) * AS.get("galleryBiasY", 0.4)
    out = [None] * n
    for r, h in zip(rows, hs):
        rh = k * h
        rw = (len(r) - 1) * g
        for i in r:
            rw += rh * ar[i] + 2 * pad
        cx = x + (W - rw) / 2
        for i in r:
            cw = rh * ar[i] + 2 * pad
            out[i] = (cx, cy, cw, rh + 2 * pad)
            cx += cw + g
        cy += rh + 2 * pad + g
    return out


def spot_group(cells, area):
    """点名聚光（成组）：cells = [(纸张矩形 x, y, w, h, 低清上限倍率 | None)]（被同一次点名的格子，可多格）、area = 陈列区。
    整组绕同一个锚点等比放大（前端每格 transform-origin = 锚点 − 格子左上角 → 等价于整组一起缩放，相邻格不会互相压）：
    z = 组宽弹到 ≥ spotMinFrac × 陈列区宽（大格不放大，保持 spotZoom 的轻微顶起），≤ spotMaxZoom，≤ 各格低清上限，≤ 陈列区装得下；
    锚点取组中心，再夹到"放大后整组仍在陈列区内"的区间 → 越靠边的格子越往中间长，永不越出陈列区（9:16 交互区安全）。返回 (z, ox, oy)"""
    ax, ay, aw, ah = area
    x0 = min(c[0] for c in cells)
    y0 = min(c[1] for c in cells)
    x1 = max(c[0] + c[2] for c in cells)
    y1 = max(c[1] + c[3] for c in cells)
    uw, uh = x1 - x0, y1 - y0
    z0 = AS.get("spotZoom", 1.06)
    z = max(z0, min(AS.get("spotMinFrac", 0.5) * aw / max(1.0, uw), AS.get("spotMaxZoom", 1.6)))
    for c in cells:
        if c[4]:
            z = min(z, max(z0, c[4]))
    z = max(1.0, min(z, aw / max(1.0, uw), ah / max(1.0, uh)))

    def anchor(lo_a, hi_a, lo_u, hi_u):
        mid = (lo_u + hi_u) / 2
        if z <= 1.0 + 1e-9:
            return mid
        lo = (hi_u * z - hi_a) / (z - 1)
        hi = (lo_u * z - lo_a) / (z - 1)
        return min(max(mid, lo), hi) if lo <= hi else mid
    return round(z, 4), round(anchor(ax, ax + aw, x0, x1), 2), round(anchor(ay, ay + ah, y0, y1), 2)


def cap_rect(r, size, cap, top=False):
    """低清安全：contain 后的图片框若放大倍率 > cap（相对原图像素），缩回 cap 倍并在原框里居中（竖屏贴顶）——小图小框展示，不强行放大"""
    x, y, w, h = r
    if not cap or not size or size[0] <= 0:
        return r
    k = w / size[0]
    if k <= cap:
        return r
    nw, nh = size[0] * cap, size[1] * cap
    return (x + (w - nw) / 2, y if top else y + (h - nh) / 2, nw, nh)


def badge_box(iw, ih, lsize):
    """Logo 角标（贴在实拍图左上角的纸片）宽高：宽 = 图宽 × frac 夹在 [min, max]，高按 Logo 比例，超过图高 hFrac 时按高反算；Logo 不放大超过 upMax.logo"""
    B = AS["badge"]
    p = B["pad"]
    lw, lh = max(1, lsize[0]), max(1, lsize[1])
    bw = min(max(iw * B["frac"], B["min"]), B["max"], iw * 0.6)
    bh = (bw - 2 * p) * lh / lw + 2 * p
    if bh > ih * B["hFrac"]:
        bh = ih * B["hFrac"]
        bw = (bh - 2 * p) * lw / lh + 2 * p
    cap = (AS.get("upMax") or {}).get("logo", 2.0)
    if (bw - 2 * p) / lw > cap:
        bw = lw * cap + 2 * p
        bh = lh * cap + 2 * p
    return round(bw, 1), round(bh, 1)


def upmax(kind):
    U = AS.get("upMax") or {}
    return U.get(kind, U.get("other", 1.6))


def pack(imgs, declared=(), limit=None):
    """同屏陈列打包：同主体的 Logo 配对成该主体第一张实拍图的角标（不占格）；没有实拍图的 Logo 自己占一格（按 upMax.logo 小框展示）。
    返回 (cells, overflow)：cells = 图片 dict 副本（加 ent / kind / cap / badge），超过 limit 的格进 overflow（由调用方告警 + 素材回家）"""
    limit = limit or AS.get("galleryMax", 6)
    meta = [(im, entity_of(im["file"], declared), kind_of(im["file"])) for im in imgs if im]
    host, pri = {}, {"container": 0, "product": 0, "photo": 1, "ship": 2}
    for im, e, k in meta:  # 角标宿主：同主体里优先集装箱 / 产品图，其次实拍，再次货轮（"品牌 Logo + 集装箱实拍"成对）
        if k != "logo" and (e not in host or pri.get(k, 3) < host[e][1]):
            host[e] = (im["file"], pri.get(k, 3))
    host = {e: v[0] for e, v in host.items()}
    cells, badges = [], {}
    for im, e, k in meta:
        if k == "logo" and e in host and host[e] not in badges:
            badges[host[e]] = im
    for im, e, k in meta:
        if k == "logo" and badges.get(host.get(e)) is im:
            continue
        c = dict(im, ent=e, kind=k, cap=upmax(k))
        if im["file"] in badges:
            b = badges[im["file"]]
            c["badge"] = {"src": b["src"], "size": b["size"], "file": b["file"]}
        cells.append(c)
    return cells[:limit], cells[limit:]


def declared_entities(ep):
    try:
        nar = json.loads((Path(ep) / "narrative.json").read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return []
    out = []
    for u in nar.get("units") or []:
        for e in u.get("entities") or []:
            nm = e.get("name") if isinstance(e, dict) else e
            if isinstance(nm, str) and nm:
                out.append(nm)
    return list(dict.fromkeys(out))


def list_images(d):
    d = Path(d)
    return sorted(p.name for p in d.iterdir() if p.is_file() and p.suffix.lower() in IMG_EXT) if d.is_dir() else []


def audit_screened(ep):
    """G-ASSET-KEEP：审计被挪出 clips/ 的图。返回 (errors, warns, rows)。
    规则：挪出的图若在「clips ∪ 它自己」里属于受保护素材 → 只有 wrong_subject / corrupt / user 理由可接受（low_res / redundant / gate 一律不认）；
    非受保护的图挪出须在 screen_log.json 写理由（缺失只 WARN）。没有 _clips_screened_out/ 的期号 → 全空（旧期零变化）"""
    ep = Path(ep)
    sd = ep / AS.get("screenDir", "_clips_screened_out")
    errs, warns, rows = [], [], []
    if not sd.is_dir():
        return errs, warns, rows
    clips = list_images(ep / "clips")
    out = list_images(sd)
    if not out:
        return errs, warns, rows
    log = {}
    lp = sd / AS.get("screenLog", "screen_log.json")
    if lp.is_file():
        try:
            raw = json.loads(lp.read_text(encoding="utf-8-sig"))
            log = raw.get("files", raw) if isinstance(raw, dict) else {}
        except Exception as e:  # noqa: BLE001
            errs.append(f"G-ASSET-KEEP: {lp.name} 不是合法 JSON（{e}）")
    decl = declared_entities(ep)
    strong = set(AS.get("strongReasons") or ("wrong_subject", "corrupt", "user"))
    weak = set(AS.get("weakReasons") or ("duplicate", "redundant"))
    for n in out:
        prot, cls = protected_set(clips + [n], decl)
        ent, kind = cls[n]
        ent_ = log.get(n) or {}
        reason = (ent_.get("reason") if isinstance(ent_, dict) else ent_) or ""
        note = ent_.get("note", "") if isinstance(ent_, dict) else ""
        row = {"file": n, "entity": ent, "kind": kind, "reason": reason or "（未记录）", "protected": prot.get(n, "")}
        rows.append(row)
        if n in prot:
            if reason not in strong:
                errs.append(f"G-ASSET-KEEP: {n} 是受保护素材（{prot[n]}），挪出 clips/ 的理由「{reason or '未记录'}」不成立"
                            f"（只认 {'/'.join(sorted(strong))}；低清 / 多余 / 凑门禁都不是理由）→ 放回 clips/")
        elif not reason:
            warns.append(f"G-ASSET-KEEP: {n} 被挪出 clips/ 但没在 {lp.name} 写理由（{'/'.join(sorted(strong | weak))}）")
        elif reason not in strong | weak:
            errs.append(f"G-ASSET-KEEP: {n} 挪出理由「{reason}」无效（只认 {'/'.join(sorted(strong | weak))}）")
        row["note"] = note
    return errs, warns, rows
