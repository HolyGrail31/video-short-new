"""V2 叙事世界引擎 · 编译器 + 门禁   pipeline/v2_compile.py

输入（每期只有智能体写的 narrative.json 是"创作"，其余全是确定性计算，0 Token）：
  work/<期号>/timeline_grid.json（prepare_episode.py 产出的段落 + 字幕）
  work/<期号>/narrative.json      （V5 字段照旧；V2 可选加 prim / items / left / right / stamp / marks …，见 prompts/narrative_spec.md）
  work/<期号>/clips/ + alignment.txt
输出：
  work/<期号>/v2_plan.json   → studio V2Episode 合成的唯一 props
  work/<期号>/v2_report.md   → 门禁报告（站点表 + ERROR / WARN）
几何 / 字号 / 运镜常量全部读 studio/src/v2/v2_spec.json（与前端同源），盒子公式与 studio/src/v2/Prims.tsx 一一对应。

用法：python pipeline/v2_compile.py --episode work/1208_复盘 [--aspect 9:16] [--world sand] [--out x.json] [--strict] [--no-stage]
"""
import argparse
import difflib
import hashlib
import json
import math
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from semantic_pass import _clean, image_size  # noqa: E402  (与 V10 同一套清洗 / PIL 预读)

SPEC = json.loads((ROOT / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
FPS = int(SPEC["fps"])
PAD = SPEC["pad"]
LEAD = 4
WORLDS = ["crimson", "midnight", "aurora", "ember", "graphite", "lime", "paper", "porcelain", "sand"]
PRIMS = ["evidence", "notes", "contrast", "bars", "verdict", "chapter", "checklist", "mood", "flow", "burst"]
EV_VARIANTS = ["oblique", "flip", "drop"]  # 证物入场轮换（与是否推镜 / 荧光笔无关，相邻证物站点不重样）
NUM = re.compile(r"\d+(?:\.\d+)?")
NUMPH = re.compile(r"([+\-−]?\d+(?:\.\d+)?\s*(?:万亿|亿元|亿|万|%|元|倍|股|点|个月|天|板|美元|公斤|kg)?)")
CONTRAST_W = re.compile(r"表面|却|但是|然而|反而|实际上|真相|背后|暗中")
CAUSE_W = re.compile(r"导致|因为|所以|于是|从而|进而|结果|叠加|传导|切向|带崩|引发|第一|第二|第三|最后|然后|再看|先看|一步|流程|路径|链条|→")
COND_W = re.compile(r"若|如果|且|就是|红灯|绿灯|不破|跌破|站上|严禁|紧盯|只盯|回避|防守|才")
VERDICT_W = re.compile(r"纯属|就是|实锤|说明|本质|核心|结论|排雷|应验|必须|记住")
GO_W = re.compile(r"(?<!红)绿灯|站上|稳住|晋级|提升|回封|修复")
STOP_W = re.compile(r"红灯|严禁|跌破|回避|防守|砸破|核按钮|接飞刀|减持")
PHOTO_W = re.compile(r"实景|实拍|人像|产品图|夜景|\.jpe?g$", re.I)


def jround(x):  # 与 JS Math.round 一致（Python round 是银行家舍入）
    return int(math.floor(x + 0.5))


# ───────────── 与 Prims.tsx 一一对应的盒子公式 ─────────────
def vlen(t):
    return sum(0.58 if ord(ch) < 0x2E80 else 1.0 for ch in (t or ""))


def fit_font(t, base, box_w):
    return min(base, box_w / max(1.0, vlen(t) * 1.02))


def content_box(A, reserve):
    return (A["safe"]["w"] - 2 * PAD - (A["rightReserve"] if reserve else 0), A["safe"]["h"] - 2 * PAD)


def head_h(A):
    return jround(A["type"]["label"] * 1.4 + A["type"]["h2"] * 1.25 + 18)


def notes_cols(n, A):
    if A["w"] > A["h"]:
        return n if n <= 3 else (2 if n == 4 else 3)
    return 1 if A["h"] / A["w"] > 1.5 else (1 if n <= 2 else 2)


def sheet_rects(n, area, A):
    x, y, w, h = area
    if n < 2:
        return [area]
    g = 32
    if A["w"] > A["h"]:
        return [(x, y, (w - g) / 2, h), (x + (w + g) / 2, y, (w - g) / 2, h)]
    return [(x, y, w, (h - g) / 2), (x, y + (h + g) / 2, w, (h - g) / 2)]


def contain_in(r, size, top=False):
    x, y, w, h = r
    k = min(w / size[0], h / size[1])
    iw, ih = size[0] * k, size[1] * k
    return (x + (w - iw) / 2, y if top else y + (h - ih) / 2, iw, ih)


def flow_badge(A):
    return round(A["type"]["body"] * 1.3)


def flow_geom(n, A, cw, ch):
    """flow 节点：横屏阶梯斜排，竖屏纵排；返回 (节点宽, 每步横移, 起始 y, 行高)"""
    land = A["w"] > A["h"]
    nw = cw * (0.56 if land else 1.0 if A["h"] / A["w"] > 1.5 else 0.84)
    xs = (cw - nw) / (n - 1) if n > 1 else 0
    y0 = head_h(A) + 16
    gy = 44 if land else 56
    rh = min((ch - y0 - (n - 1) * gy) / n, A["type"]["body"] * 2.6)
    return nw, xs, y0, rh


EV_SIDE = 0.25


def ev_side(A, n):
    return A["w"] > A["h"] and n == 1


def evidence_area(A, n):
    w, h = content_box(A, False)
    if ev_side(A, n):
        return (w * EV_SIDE, 0, w * (1 - EV_SIDE), h)
    y0 = head_h(A) + 10
    return (0, y0, w, h - y0)


def overlap(a, b):
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0.0


# ───────────── 字幕逐字时间轴（与 V10 cue_char_frame 同一算法，返回绝对帧） ─────────────
class SegText:
    def __init__(self, seg, subs):
        self.st, self.ed = float(seg["start_sec"]), float(seg["end_sec"])
        self.lines = [s for s in subs if float(s["end"]) > self.st and float(s["start"]) < self.ed]
        chars, times = [], []
        for s in self.lines:
            s0, s1 = float(s["start"]), float(s["end"])
            t = _clean(s.get("text", ""))
            n = max(1, len(t))
            for k, ch in enumerate(t):
                chars.append(ch)
                times.append(s0 + (s1 - s0) * k / n)
        self.text, self.times = "".join(chars), times
        self.nums = [float(x) for x in NUM.findall(" ".join(s.get("text", "") for s in self.lines))]

    def cue(self, token, nth=1):
        tok = _clean(token or "")
        if not tok:
            return None
        pos, k = 0, 0
        while True:
            at = self.text.find(tok, pos)
            if at < 0:
                break
            k += 1
            if k == nth:
                return jround(max(self.times[at], self.st) * FPS)
            pos = at + 1
        dg = _clean("".join(NUM.findall(token or "")))
        if len(dg) >= 2:
            at = self.text.find(dg)
            if at >= 0:
                return jround(max(self.times[at], self.st) * FPS)
        return None


def split_phrase(text):
    m = NUMPH.search(text or "")
    if not m:
        return (text or "").strip(), ""
    return (text[: m.start()] + text[m.end():]).strip(" ，,:：、"), m.group(1).strip()


class Compiler:
    def __init__(self, episode, aspect=None, world=None, stage=True):
        self.ep = (ROOT / episode).resolve() if not Path(episode).is_absolute() else Path(episode)
        self.errors, self.warns, self.log = [], [], []
        self.grid = json.loads((self.ep / "timeline_grid.json").read_text(encoding="utf-8"))
        npath = self.ep / "narrative.json"
        self.nar = json.loads(npath.read_text(encoding="utf-8")) if npath.is_file() else {}
        v2 = self.nar.get("v2") or {}
        self.aspect = aspect or v2.get("aspect") or "16:9"
        self.world = world or v2.get("world") or "crimson"
        if self.aspect not in SPEC["aspects"]:
            raise SystemExit(f"[v2_compile] unknown aspect {self.aspect}")
        if self.world not in WORLDS:
            raise SystemExit(f"[v2_compile] unknown world {self.world} (one of {WORLDS})")
        self.A = SPEC["aspects"][self.aspect]
        self.stage = stage
        self.slug = re.sub(r"[^a-zA-Z0-9_\-]", "_", self.ep.name).strip("_") or "ep"
        self.pub = ROOT / "studio" / "public" / "_v2" / self.slug
        self.units = {u.get("seg"): u for u in self.nar.get("units") or [] if isinstance(u, dict)}
        self.seg_images = self._align_images()
        kt = []
        try:
            rules = json.loads((ROOT / "profiles" / "semantic_tiers.json").read_text(encoding="utf-8"))
            kt = (rules.get("hero_marks") or {}).get("keep_templates") or []
        except Exception:
            pass
        self.keep_templates = kt
        self._imgcache = {}

    # ── 素材 ──
    def _align_images(self):
        out = {}
        al = self.ep / "clips" / "alignment.txt"
        segs = self.grid["segments"]
        if not al.is_file():
            return out
        for line in al.read_text(encoding="utf-8").splitlines():
            if "|" not in line:
                continue
            name, snip = [x.strip() for x in line.split("|", 1)]
            key = _clean(snip)
            if not key:
                continue
            # 取与口播片段"最长公共子串"最长的段（旧版只比前 6 字，"政治局会议定…"会错配到前文段 → 张冠李戴）
            best, best_n = None, 0
            for s in segs:
                t = _clean(s.get("text", ""))
                n = difflib.SequenceMatcher(None, key, t, autojunk=False).find_longest_match(0, len(key), 0, len(t)).size
                if n > best_n:
                    best, best_n = s, n
            if best is not None and best_n >= min(6, len(key)):
                out.setdefault(best["seg_id"], []).append(name)
            else:
                self.warns.append(f"alignment: {name} 找不到对应口播段（最长匹配 {best_n} 字），未上屏")
        return out

    def image(self, name):
        if name in self._imgcache:
            return self._imgcache[name]
        p = self.ep / "clips" / name
        if not p.is_file():
            self._imgcache[name] = None
            return None
        size = image_size(p)
        dark = False
        try:
            from PIL import Image
            with Image.open(p) as im:
                g = im.convert("L").resize((48, 48))
                dark = sum(g.tobytes()) / (48 * 48) < 110
        except Exception:
            pass
        h8 = hashlib.md5(str(p.resolve()).encode("utf-8")).hexdigest()[:8]
        dst = self.pub / f"{h8}{p.suffix.lower()}"
        if self.stage:
            self.pub.mkdir(parents=True, exist_ok=True)
            if not dst.is_file() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        keep = []
        for tpl in self.keep_templates:
            if any(kw and kw in name for kw in tpl.get("match") or []):
                keep += [b for b in tpl.get("boxes") or [] if isinstance(b, list) and len(b) == 4]
        info = {"src": dst.relative_to(ROOT / "studio" / "public").as_posix(), "size": size, "dark": dark, "keep": keep, "file": name}
        self._imgcache[name] = info if size else None
        return self._imgcache[name]

    # ── 帧号（cue → 绝对帧，夹进站点可见窗口） ──
    def frame_for(self, ctx, cue, fallback, label, explicit):
        cues = [c for c in (cue if isinstance(cue, (list, tuple)) else [cue]) if c]
        f = None
        for c_ in cues:  # 依次尝试：整句 → 数值（focus 常是口播的缩写，整句不一定逐字出现）
            f = ctx["T"].cue(c_)
            if f is not None:
                break
        cue = cues[0] if cues else None
        if f is None:
            if cue:
                (self.errors if explicit else self.warns).append(f"{ctx['id']}「{label}」cue「{cue}」在本段字幕里找不到（{'叙事稿声明' if explicit else '自动'}）")
            f = fallback
        else:
            f -= LEAD
        lo, hi = ctx["t1"] - 4, ctx["f1"] - 12
        if f < lo:
            if cue and f is not None and lo - f > 6:
                self.warns.append(f"{ctx['id']}「{label}」口播在 {f}f，早于镜头抵达 {lo}f，顺延到抵达帧")
            f = lo
        return int(min(f, hi))

    # ── 候选原语（数据够才入选），返回 {prim: (data, title, kicker, sub)} ──
    def episode_images(self):
        """开场蒙太奇用：全片各段已对齐的证物 / 实拍图（按出场顺序去重）"""
        if not hasattr(self, "_ep_imgs"):
            names = []
            for s in self.grid["segments"]:
                uu = self.units.get(s["seg_id"], {})
                names += ([uu["hero"]] if uu.get("hero") else []) + self.seg_images.get(s["seg_id"], [])
            self._ep_imgs = [im for im in (self.image(n) for n in dict.fromkeys(names)) if im]
        return self._ep_imgs

    def candidates(self, seg, u, T, k=None):
        sid = seg["seg_id"]
        tier = u.get("tier") or "B"
        title = u.get("title") or u.get("short_title") or seg.get("anchor_title") or ""
        sub = u.get("subtitle") or ""
        kicker = u.get("kicker") or u.get("label") or ""
        focus = [x for x in u.get("focus") or [] if isinstance(x, str)]
        num_items = []
        for x in focus:
            lab, val = split_phrase(x)
            if val:
                num_items.append({"cue": x, "label": lab or title, "value": val, "_src": "focus"})  # cue 用整句：卡片随这句话开口时落座
        if not num_items:
            prev_txt = ""
            for ln in T.lines:
                for m in NUMPH.finditer(ln.get("text", "")):
                    # 数字在行首时，它通常承接上一行（"主力暗中狂抛 / 24.29亿居全场第一"）
                    lab = ln["text"][: m.start()].strip() or (prev_txt if prev_txt and not NUM.search(prev_txt) else "") or ln["text"][m.end():].strip() or title
                    num_items.append({"cue": m.group(1), "label": lab[-10:], "value": m.group(1).strip(), "_src": "srt"})
                prev_txt = ln.get("text", "").strip()
        num_items = num_items[:4]
        names = []
        if u.get("hero"):
            names.append(u["hero"])
        for e in u.get("entities") or []:
            if isinstance(e, dict):
                names += e.get("images") or []
        names += u.get("images") or []
        names += self.seg_images.get(sid, [])
        imgs = []
        for n in dict.fromkeys(names):
            im = self.image(n)
            if im:
                imgs.append(im)
        ev_imgs = [i for i in imgs if not PHOTO_W.search(i["file"])] or imgs
        photos = [i for i in imgs if PHOTO_W.search(i["file"])]
        lines = [ln for ln in T.lines if _clean(ln.get("text", ""))]
        C = {}
        if ev_imgs:
            C["evidence"] = {"imgs": ev_imgs[:2], "marks_decl": u.get("marks") or []}
        if num_items:
            C["notes"] = {"items": num_items}
        if len(num_items) >= 2 and (CONTRAST_W.search(seg.get("text", "")) or u.get("left")):
            C["contrast"] = {"left": num_items[0], "right": num_items[1]}
        units_ = [re.sub(r"[\d.\s+\-−]", "", it["value"]) for it in num_items]
        if len(num_items) >= 2 and units_[0] and units_[0] == units_[1]:
            C["bars"] = {"rows": num_items[:3]}
        if len(lines) >= 2 and COND_W.search(seg.get("text", "")):
            C["checklist"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines[:5]]}
        if len(lines) >= 2 and VERDICT_W.search(seg.get("text", "")):
            C["verdict"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines[:-1][:3]], "stamp": {"cue": lines[-1]["text"], "text": lines[-1]["text"].strip() if vlen(lines[-1]["text"].strip()) <= 12 else (u.get("label") or title)}}
        if photos or (imgs and tier == "C"):
            C["mood"] = {"img": (photos or imgs)[0]}
        # flow：口播里有因果 / 步骤词，且 3~5 句可以各自成为一个节点
        if 3 <= len(lines) <= 5 and CAUSE_W.search(seg.get("text", "")):
            C["flow"] = {"items": [{"cue": ln["text"], "text": ln["text"].strip()} for ln in lines]}
        # burst：本段自己 ≥3 张图；或开场 C 级段用全片证物做"预告蒙太奇"（C 级豁免实体严格绑定，聚拢后定格本段自己的图）
        if len(imgs) >= 3:
            C["burst"] = {"imgs": imgs[:6], "core": 0}
        elif k == 0 and tier == "C":
            pool = [i for i in self.episode_images() if i not in imgs]
            if imgs and len(pool) >= 2:
                C["burst"] = {"imgs": [imgs[0]] + pool[:5], "core": 0, "preview": True}
        if C.get("burst") and lines:
            C["burst"]["gather_cue"] = (u.get("gather") or lines[-1]["text"])
        C["chapter"] = {}
        # 叙事稿显式字段覆盖自动内容
        if u.get("items"):
            # 形状决定去向：带 value 的给 notes / bars，带 text 的给 checklist / verdict
            shape = ("notes", "bars") if all(isinstance(x, dict) and x.get("value") for x in u["items"]) else ("checklist", "verdict", "flow") if all(isinstance(x, dict) and x.get("text") for x in u["items"]) else ()
            if not shape:
                self.errors.append(f"{sid}: items 每条要么都带 value（notes/bars），要么都带 text（checklist/verdict）")
            for k in shape:
                C[k] = dict(C.get(k) or {}, items=u["items"], _explicit=True)
                if k == "bars":
                    C[k]["rows"] = u["items"]
                    if u.get("diff"):
                        C[k]["diff"] = u["diff"]
        if u.get("left") and u.get("right"):
            C["contrast"] = {"left": u["left"], "right": u["right"], "_explicit": True}
        if u.get("stamp"):
            for k in ("verdict", "chapter"):
                C[k] = dict(C.get(k) or {}, stamp=u["stamp"], _explicit=True)
        if u.get("images"):
            got = [self.image(n) for n in u["images"]]
            if any(g is None for g in got):
                self.errors.append(f"{sid}: narrative images 里有找不到的文件 {u['images']}")
            got = [g for g in got if g]
            if got:
                C["evidence"] = {"imgs": got[:2], "marks_decl": u.get("marks") or [], "_explicit": True}
                C["mood"] = {"img": got[0], "_explicit": True}
                if len(got) >= 3:
                    C["burst"] = {"imgs": got[:6], "core": 0, "gather_cue": u.get("gather") or (lines[-1]["text"] if lines else None), "_explicit": True}
        return C, title, kicker, sub, tier

    PREF = {
        "S": ["burst", "evidence", "contrast", "flow", "verdict", "checklist", "bars", "notes", "chapter", "mood"],
        "A": ["contrast", "flow", "notes", "bars", "verdict", "checklist", "evidence", "mood", "chapter"],
        "B": ["flow", "verdict", "checklist", "mood", "chapter", "notes", "evidence", "bars"],
        "C": ["burst", "contrast", "mood", "chapter", "notes", "evidence", "flow"],
    }

    def compile(self):
        A = self.A
        segs = self.grid["segments"]
        subs = self.grid.get("subtitles") or []
        total = int(self.grid.get("total_frames") or jround(float(self.grid["total_duration"]) * FPS))
        pre = []
        for k, seg in enumerate(segs):
            u = self.units.get(seg["seg_id"], {})
            T = SegText(seg, subs)
            C, title, kicker, sub, tier = self.candidates(seg, u, T, k)
            want = u.get("prim")
            if want and want not in PRIMS:
                self.errors.append(f"{seg['seg_id']}: prim「{want}」不存在（可用 {PRIMS}）")
                want = None
            if want and want not in C:
                self.errors.append(f"{seg['seg_id']}: 声明 prim={want} 但缺少它需要的数据（见 narrative_spec V2 段）")
                want = None
            order = [want] if want else [p for p in self.PREF.get(tier, self.PREF["B"]) if p in C] + [p for p in C if p not in self.PREF.get(tier, [])]
            f0 = jround(float(seg["start_sec"]) * FPS) if k else 0
            pre.append({"seg": seg, "u": u, "T": T, "C": C, "order": order, "title": title, "kicker": kicker, "sub": sub, "tier": tier, "f0": f0, "explicit": bool(want)})
        for k, p in enumerate(pre):
            p["f1"] = pre[k + 1]["f0"] if k + 1 < len(pre) else total
        # ── 选原语：偏好序 + 防单调（同原语最多连续 maxRun 次、单原语时长占比 ≤ maxShare） ──
        M = SPEC["monotony"]
        CL = SPEC["climax"]
        used = {}
        chosen = []
        cl_count, cl_last = {}, -10 ** 9
        for k, p in enumerate(pre):
            d = p["f1"] - p["f0"]
            pick = None
            for c in [c for c in p["order"] if c in CL["prims"]]:  # 高潮原语：单期 ≤ maxPer 次、任意两次高潮间隔 ≥ minGapSec
                if not p["explicit"] and (cl_count.get(c, 0) >= CL["maxPer"] or (p["f0"] - cl_last) / FPS < CL["minGapSec"]):
                    p["order"] = [x for x in p["order"] if x != c]
            if p["explicit"]:
                pick = p["order"][0]
            else:
                best = None
                for rank, c in enumerate(p["order"]):
                    run = len(chosen) >= M["maxRun"] and all(x == c for x in chosen[-M["maxRun"]:])
                    share = (used.get(c, 0) + d) / total > M["maxShare"]
                    if run or share:
                        continue
                    # 偏好序为主；与上一站同原语 +2.5、已用时长占比高 +2×占比 —— 同一世界里多样，但不为多样而乱换
                    score = rank + (2.5 if chosen and chosen[-1] == c else 0) + 2 * used.get(c, 0) / total
                    if best is None or score < best[0]:
                        best = (score, c)
                pick = best[1] if best else None
            pick = pick or (p["order"][0] if p["order"] else "chapter")
            if pick in CL["prims"]:
                cl_count[pick] = cl_count.get(pick, 0) + 1
                cl_last = p["f0"]
            chosen.append(pick)
            used[pick] = used.get(pick, 0) + d
            p["prim"] = pick
        # ── 翻页 + 布局 ──
        cols, rows = A["grid"]
        per = cols * rows
        W, H = A["safe"]["w"], A["safe"]["h"]
        gx, gy = A["gap"]
        PH = rows * H + (rows - 1) * gy
        page, idx = 0, 0
        for k, p in enumerate(pre):
            if k and (idx == per or (idx >= SPEC["page"]["min"] and p["prim"] == "chapter")):
                page, idx = page + 1, 0
            r, c = divmod(idx, cols)
            if r % 2:
                c = cols - 1 - c
            p["page"], p["pageTurn"] = page, bool(k and idx == 0)
            p["rect"] = {"x": c * (W + gx), "y": page * (PH + A["pageGap"]) + r * (H + gy), "w": W, "h": H}
            idx += 1
        cam = SPEC["camera"]
        for k, p in enumerate(pre):
            if k == 0:
                p["t0"] = p["t1"] = 0
            else:
                p["t0"] = max(pre[k - 1]["f0"] + 8, p["f0"] - cam["lead"])
                p["t1"] = min(p["t0"] + (cam["pageMove"] if p["pageTurn"] else cam["move"]), p["f1"] - 24)
        # ── 构建站点数据 ──
        self._ev_hist, self._ev_last = [], {}
        stations = [self.build(k, p) for k, p in enumerate(pre)]
        impacts, sfx = self.events(stations)
        plan = {
            "engine": "v2", "episode": self.ep.name, "aspect": self.aspect, "world": self.world, "fps": FPS,
            "durationInFrames": total, "stations": stations, "impacts": impacts, "sfx": sfx,
            "theme": self.world,
        }
        self.gates(plan, pre)
        return plan, pre

    def build(self, k, p):
        sid = p["seg"]["seg_id"]
        ctx = {"id": sid, "T": p["T"], "t1": p["t1"] if k else 6, "f1": p["f1"]}
        data = p["C"][p["prim"]]
        ex = bool(data.get("_explicit"))
        st = {"id": f"st_{k + 1:02d}", "seg": sid, "prim": p["prim"], "f0": p["f0"], "f1": p["f1"], "t0": p["t0"], "t1": p["t1"],
              "page": p["page"], "pageTurn": p["pageTurn"], "rect": p["rect"], "title": p["title"], "kicker": p["kicker"], "sub": p["sub"], "d": {}}
        p["texts"] = []  # (text, base, box_w, slot, check_numbers, explicit, src, expr)
        A = self.A
        CW, CH = content_box(A, True)
        CWf, _ = content_box(A, False)
        T_ = A["type"]
        head = lambda reserve=True: p["texts"].append((p["title"], T_["h2"], content_box(A, reserve)[0], "title", True, True, None, None))  # noqa: E731
        lastf = [ctx["t1"] - 4 - 8]

        def fr(cue, label, fb_step=24, explicit=ex):
            fb = max(lastf[0] + 8, ctx["t1"] + 6)
            f = self.frame_for(ctx, cue, fb, label, explicit)
            f = max(f, lastf[0] + 8)
            lastf[0] = f
            return f

        prim, d = p["prim"], st["d"]
        if prim == "chapter":
            p["texts"] += [(p["title"], T_["hero"], CW, "title", True, True, None, None), (p["sub"], T_["body"] * 1.15, CW, "sub", True, True, None, None)]
            if data.get("stamp"):
                d["stamp"] = {"f": fr(data["stamp"].get("cue"), "印章"), "text": data["stamp"]["text"]}
                p["texts"].append((d["stamp"]["text"], T_["h2"], CW, "stamp", True, ex, None, None))
        elif prim == "notes":
            head()
            items = data["items"][:6]
            n = max(1, len(items))
            cols = notes_cols(n, A)
            cw = (CW - (cols - 1) * 28) / cols
            d["items"] = []
            for it in items:
                f = fr((it.get("cue"), it.get("value")), it.get("value", ""))
                d["items"].append({"f": f, "value": it["value"], "label": it.get("label") or ""})
                p["texts"] += [(it["value"], T_["num"], cw - 64, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr")),
                               (it.get("label") or "", T_["body"], cw - 64, "label", True, False, None, None)]
            rows = math.ceil(n / cols)
            ch = min((CH - head_h(A) - 10 - (rows - 1) * 28) / rows, T_["num"] * 1.15 + T_["body"] * 1.4 + 56)
            if ch < T_["num"] * 0.9 + T_["body"] * 1.2 + 40:
                self.errors.append(f"{sid}: notes {n} 条在 {self.aspect} 放不下（卡高 {ch:.0f}px）")
        elif prim == "contrast":
            head()
            side = A["w"] > A["h"]
            pw = (CW - 48) / 2 if side else CW
            L, R = data["left"], data["right"]
            d["left"] = {"f": fr((L.get("cue"), L.get("value")), "表象"), "label": L.get("label") or "表面", "value": L["value"]}
            d["right"] = {"f": fr((R.get("cue"), R.get("value")), "真相"), "label": R.get("label") or "真相", "value": R["value"]}
            for it, base in ((L, T_["num"]), (R, T_["num"] * 1.15)):
                p["texts"] += [(it["value"], base, pw - 64, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr")),
                               (it.get("label") or "", T_["body"] * 1.1, pw - 64, "label", True, False, None, None)]
        elif prim == "bars":
            head()
            d["rows"] = []
            for it in data["rows"][:3]:
                m = NUM.search(it["value"])
                d["rows"].append({"f": fr((it.get("cue"), it.get("value")), it["value"]), "label": it.get("label") or "", "value": it["value"], "num": float(m.group(0)) if m else 0.0})
                p["texts"] += [(it.get("label") or "", T_["body"], CW * 0.6, "label", True, False, None, None),
                               (it["value"], T_["body"] * 1.1, CW * 0.38, "value", True, it.get("_src") != "srt" or ex, it.get("src"), it.get("expr"))]
            if data.get("diff"):
                df = data["diff"]
                d["diff"] = {"f": fr(df.get("cue"), "差额"), "value": df["value"]}
                p["texts"].append((df["value"], T_["body"] * 1.1, CW * 0.6, "diff", True, True, df.get("src"), df.get("expr")))
        elif prim == "verdict":
            fit_n = max(1, int((CH * 0.72 - (60 + T_["label"] * 1.5 + T_["h2"] * 1.4)) // (T_["h2"] * 1.9)))
            src_items = data.get("items", [])[:3]
            if len(src_items) > fit_n:
                (self.errors if ex else self.warns).append(f"{sid}: verdict {len(src_items)} 条在 {self.aspect} 只放得下 {fit_n} 条{'' if ex else '，自动取前 ' + str(fit_n) + ' 条'}")
                src_items = src_items[:fit_n]
            d["items"] = [{"f": fr(it.get("cue") or it.get("text"), it.get("text", "")[:8]), "text": it["text"]} for it in src_items]
            st["kicker"] = st["kicker"] or "结案"
            p["texts"].append((p["title"], T_["h2"], CW - 80, "title", True, True, None, None))
            p["texts"] += [(it["text"], T_["h2"], CW - 174, "item", True, ex, None, None) for it in d["items"]]
            if data.get("stamp"):
                d["stamp"] = {"f": fr(data["stamp"].get("cue"), "印章"), "text": data["stamp"]["text"]}
                p["texts"].append((d["stamp"]["text"], T_["h1"] * 0.85, CW * 0.72, "stamp", True, True, None, None))
            need = 60 + T_["label"] * 1.5 + T_["h2"] * 1.4 + len(d["items"]) * T_["h2"] * 1.9
            if need > CH * 0.72:
                self.errors.append(f"{sid}: verdict {len(d['items'])} 条在 {self.aspect} 放不下")
        elif prim == "checklist":
            head()
            items = data["items"][:5]
            n = max(1, len(items))
            row_h = min((CH - head_h(A) - 16 - (n - 1) * 18) / n, T_["body"] * 2.4)
            lamp = min(row_h * 0.7, 72)
            d["items"] = []
            for it in items:
                txt = it["text"]
                state = it.get("state") or ("go" if GO_W.search(txt) else "stop" if STOP_W.search(txt) else "warn" if COND_W.search(txt) else "info")
                d["items"].append({"f": fr(it.get("cue") or txt, txt[:8]), "text": txt, "state": state})
                p["texts"].append((txt, T_["body"] * 1.1, CW - lamp - 28, "item", True, ex, None, None))
            if row_h < T_["body"] * 1.4:
                self.errors.append(f"{sid}: checklist {n} 条在 {self.aspect} 放不下（行高 {row_h:.0f}px）")
        elif prim == "flow":
            head()
            items = data["items"][:5]
            n = max(1, len(items))
            nw, xs, y0, rh = flow_geom(n, A, CW, CH)
            d["items"] = [{"f": fr(it.get("cue") or it["text"], it["text"][:8]), "text": it["text"]} for it in items]
            p["texts"] += [(it["text"], T_["body"] * 1.1, nw - 2 * 28 - flow_badge(A) - 16, "node", True, ex, None, None) for it in items]
            if n < 2:
                self.errors.append(f"{sid}: flow 至少 2 个节点")
            if rh < T_["body"] * 1.5:
                self.errors.append(f"{sid}: flow {n} 个节点在 {self.aspect} 放不下（行高 {rh:.0f}px）")
        elif prim == "burst":
            head(False)
            B = SPEC["burst"]
            d["imgs"] = [{k_: im[k_] for k_ in ("src", "size", "dark")} for im in data["imgs"][:6]]
            d["core"] = int(data.get("core", 0))
            if data.get("preview"):
                d["preview"] = True
                self.warns.append(f"{sid}: burst 开场预告蒙太奇用了后文 {len(d['imgs']) - 1} 张证物（C 级豁免实体绑定），聚拢定格本段图")
            boom = ctx["t1"] + B["boomDelay"]
            g = self.frame_for(ctx, data.get("gather_cue"), p["f1"] - B["gatherDur"] - SPEC["evidence"]["fullViewMin"] - 14, "聚拢", ex) if data.get("gather_cue") else p["f1"] - 60
            g = max(g, boom + B["minScatter"])
            g = min(g, p["f1"] - B["gatherDur"] - SPEC["evidence"]["fullViewMin"] - 4)
            d["boom"], d["gather"] = int(boom), int(g)
            if g < boom + B["minScatter"]:
                self.errors.append(f"{sid}: burst 段太短（散开 {g - boom}f < {B['minScatter']}f 或聚拢后全貌不足 {SPEC['evidence']['fullViewMin']}f）")
            if len(d["imgs"]) < 3:
                self.errors.append(f"{sid}: burst 至少 3 张图")
        elif prim == "mood":
            d["img"] = {k_: data["img"][k_] for k_ in ("src", "size", "dark")}
            p["texts"] += [(p["title"], T_["h2"], CWf, "title", True, True, None, None), (p["sub"], T_["body"], CWf, "sub", True, True, None, None)]
        elif prim == "evidence":
            imgs = data["imgs"]
            if ev_side(A, len(imgs)):
                p["texts"].append((p["title"], T_["h2"], CWf * EV_SIDE - 30, "title", True, True, None, None))
            else:
                head(False)
            d["imgs"] = [{k_: im[k_] for k_ in ("src", "size", "dark", "keep")} for im in imgs]
            st["kicker"] = st["kicker"] or "证物"
            marks = []
            for m in data.get("marks_decl") or []:
                b = m.get("box")
                if not (isinstance(b, list) and len(b) == 4 and min(b) >= 0 and b[0] + b[2] <= 1.0001 and b[1] + b[3] <= 1.0001 and b[2] > 0.004 and b[3] > 0.004):
                    self.errors.append(f"{sid}: marks box 非法 {b}")
                    continue
                mk = {"f": fr(m.get("cue"), m.get("cue") or "标注", explicit=True), "box": [round(float(v), 4) for v in b]}
                if m.get("focus"):
                    mk["focus"] = m["focus"]
                marks.append(mk)
            E = SPEC["evidence"]
            if not ev_side(A, len(imgs)) and len(imgs) == 1 and p["C"].get("notes"):
                aw, ah = evidence_area(A, 1)[2:]
                inner = contain_in((E["sheetPad"], 0, aw - 2 * E["sheetPad"], ah - 2 * E["sheetPad"]), imgs[0]["size"], True)
                room = ah - (inner[3] + 2 * E["sheetPad"]) - 36
                nh = T_["num"] * 0.82 * 1.1 + T_["body"] * 1.3 + 40
                n_fit = max(0, int((room + 20) // (nh + 20)))
                d["notes"] = []
                lastf[0] = ctx["t1"] - 12  # 数字便签与荧光笔各自按口播排帧（同一个数字可以同帧：划线 + 落座）
                for it in p["C"]["notes"]["items"][: min(3, n_fit)]:
                    d["notes"].append({"f": fr((it.get("cue"), it.get("value")), it.get("value", "")), "value": it["value"], "label": it.get("label") or ""})
                    p["texts"] += [(it["value"], T_["num"] * 0.82, CW - 64, "value", True, it.get("_src") != "srt", it.get("src"), it.get("expr")),
                                   (it.get("label") or "", T_["body"], CW * 0.55, "label", True, False, None, None)]
                if not d["notes"]:
                    d.pop("notes")
            ev_list = self._ev_hist
            want_v = p["u"].get("variant")
            if want_v and want_v not in EV_VARIANTS:
                self.errors.append(f"{sid}: evidence variant「{want_v}」不存在（{EV_VARIANTS}）")
                want_v = None
            d["variant"] = want_v or min(EV_VARIANTS, key=lambda v: (v == (ev_list[-1] if ev_list else None), self._ev_last.get(v, -1), EV_VARIANTS.index(v)))
            self._ev_last[d["variant"]] = len(ev_list)
            ev_list.append(d["variant"])
            if marks:
                d["marks"] = marks[:4]
                landed = ctx["t1"] - 10 + E["enterBy"][d["variant"]]
                at = max(marks[0]["f"], landed + E["fullViewMin"])
                rel = p["f1"] - E["releaseBefore"]
                if rel - at >= 24:
                    d["push"] = {"at": at, "release": rel}
                else:
                    self.warns.append(f"{sid}: 证物段太短，只划荧光笔不推镜（{rel - at}f < 24f）")
        return st

    def events(self, stations):
        cand, impacts = [], []
        for s in stations:
            d = s["d"]
            if s["t0"] > 0:
                cand.append((s["t0"], "swoosh" if s["pageTurn"] else "whoosh", 0.22, 2 if s["pageTurn"] else 1))
            for key in ("items", "rows"):
                for it in d.get(key) or []:
                    cand.append((it["f"], "tick", 0.3, 1))
            if d.get("left"):
                cand.append((d["left"]["f"], "tick", 0.3, 1))
            if d.get("right"):
                cand.append((d["right"]["f"], "pop", 0.34, 3))
                impacts.append(d["right"]["f"])
            if d.get("diff"):
                cand.append((d["diff"]["f"], "glide", 0.3, 2))
            if d.get("stamp"):
                cand.append((d["stamp"]["f"], "pop", 0.36, 3))
                impacts.append(d["stamp"]["f"])
            if d.get("push"):
                cand.append((d["push"]["at"], "glide", 0.22, 2))
            for m in d.get("marks") or []:
                cand.append((m["f"], "tick", 0.26, 1))
            if s["prim"] == "burst":
                cand += [(d["boom"], "pop", 0.38, 4), (d["gather"], "swoosh", 0.3, 3), (d["gather"] + SPEC["burst"]["gatherDur"], "pop", 0.34, 3)]
                impacts += [d["boom"], d["gather"] + SPEC["burst"]["gatherDur"]]
        cd = SPEC["sfx"]["cooldown"]
        acc = []
        for f, n, v, pr in sorted(cand, key=lambda x: (-x[3], x[0])):
            if all(abs(f - a["f"]) >= cd for a in acc):
                acc.append({"f": int(f), "name": n, "volume": v})
        return sorted(set(impacts)), sorted(acc, key=lambda x: x["f"])

    def gates(self, plan, pre):
        A, st, total = self.A, plan["stations"], plan["durationInFrames"]
        mf = A["minFont"]
        # 1 时间轴闭合
        cur = 0
        for s in st:
            if s["f0"] != cur or s["f1"] <= s["f0"]:
                self.errors.append(f"{s['id']}: 时间轴不闭合 f0={s['f0']} 期望 {cur}")
            cur = s["f1"]
        if cur != total:
            self.errors.append(f"时间轴末端 {cur} ≠ 总帧数 {total}")
        # 2 字号 / 放得下 / 数字
        smin = {}
        for p, s in zip(pre, st):
            fonts = [A["type"]["label"]]
            for (txt, base, box, slot, chk, explicit, src, expr) in p["texts"]:
                if not txt:
                    continue
                ff = fit_font(txt, base, box)
                fonts.append(ff)
                if ff < mf:
                    self.errors.append(f"{s['id']} {s['prim']}.{slot}「{txt}」放不下：需缩到 {ff:.0f}px < {mf}px（{self.aspect}）")
                elif ff < base * 0.7:
                    self.warns.append(f"{s['id']} {s['prim']}.{slot}「{txt}」被缩到 {ff:.0f}px（基准 {base:.0f}）")
                if chk:
                    self.check_numbers(s["id"], slot, txt, p["T"], explicit, src, expr)
            smin[s["id"]] = min(fonts)
        # 3 运镜过程中的低字号帧
        cam = SPEC["camera"]
        for k in range(1, len(st)):
            s, prev = st[k], st[k - 1]
            Tn = max(1, s["t1"] - s["t0"])
            dip = cam["pageDip"] if s["pageTurn"] else cam["dip"]
            m = min(smin[s["id"]], smin[prev["id"]])
            low = sum(1 for i in range(Tn) if m * (1 - dip * math.sin(math.pi * i / Tn)) < mf)
            if low > cam["maxLowFontFrames"]:
                self.errors.append(f"{s['id']}: 过场 {low} 帧字号低于 {mf}px（上限 {cam['maxLowFontFrames']}）")
        # 4 WebGL 画布并发
        mt = SPEC["mount"]
        lens = [(s["f0"] - mt["pre"], s["f1"] + mt["post"]) for s in st if s["prim"] == "evidence" and s["d"].get("marks")]
        peak = 0
        for a, _ in lens:
            peak = max(peak, sum(1 for x, y in lens if x <= a <= y))
        self.canvas_peak = peak
        if peak > SPEC["maxCanvas"]:
            self.errors.append(f"同帧 WebGL 画布 {peak} > {SPEC['maxCanvas']}")
        # 5 交互区（竖屏右侧点赞评论区）+ 红线 4
        Z = A.get("zone")
        E = SPEC["evidence"]
        if Z:
            zr = (Z["x"], Z["y"], Z["w"], Z["h"])
            tx_right = A["safe"]["x"] + PAD + content_box(A, True)[0]
            if tx_right > Z["x"]:
                self.errors.append(f"spec: 文字区右缘 {tx_right} 侵入交互区 {Z['x']}")
        for s in st:
            d = s["d"]
            if s["prim"] != "evidence":
                continue
            sheets = sheet_rects(len(d["imgs"]), evidence_area(A, len(d["imgs"])), A)
            ox, oy = A["safe"]["x"] + PAD, A["safe"]["y"] + PAD
            for i, im in enumerate(d["imgs"]):
                r = sheets[i]
                inner = contain_in((r[0] + E["sheetPad"], r[1] + E["sheetPad"], r[2] - 2 * E["sheetPad"], r[3] - 2 * E["sheetPad"]), im["size"], A["h"] > A["w"])
                if i == 0 and d.get("push"):
                    s["_screen"] = [round(ox + inner[0]), round(oy + inner[1]), round(inner[2]), round(inner[3])]  # v2_render 黑屏抽检用
                to_screen = lambda b: (ox + inner[0] + b[0] * inner[2], oy + inner[1] + b[1] * inner[3], b[2] * inner[2], b[3] * inner[3])  # noqa: E731
                boxes = [("保护区", b) for b in im.get("keep") or []] + ([("标注", m["box"]) for m in d.get("marks") or []] if i == 0 else [])
                for kind, b in boxes:
                    sr = to_screen(b)
                    sr = (sr[0] - cam["driftPx"], sr[1], sr[2] + 2 * cam["driftPx"], sr[3])
                    if Z and overlap(sr, zr) > 0:
                        self.errors.append(f"{s['id']}: 证物{kind} {b} 落入 {self.aspect} 右侧交互区")
            if d.get("push"):
                landed = s["t1"] - 10 + E["enterBy"][d.get("variant", "drop")]
                if d["push"]["at"] - landed < E["fullViewMin"]:
                    self.errors.append(f"{s['id']}: 推镜前全貌只有 {d['push']['at'] - landed}f（红线 4 要求 ≥{E['fullViewMin']}f）")
        # 6 防单调
        M = SPEC["monotony"]
        run = 1
        for k in range(1, len(st)):
            run = run + 1 if st[k]["prim"] == st[k - 1]["prim"] else 1
            if run > M["maxRun"]:
                (self.errors if not pre[k]["explicit"] else self.warns).append(f"{st[k]['id']}: {st[k]['prim']} 连续 {run} 次（上限 {M['maxRun']}）")
        share = {}
        for s in st:
            share[s["prim"]] = share.get(s["prim"], 0) + s["f1"] - s["f0"]
        self.share = {k: round(v / total, 3) for k, v in share.items()}
        for k, v in self.share.items():
            if v > M["maxShare"]:
                self.errors.append(f"原语 {k} 占全片 {v:.0%} > {M['maxShare']:.0%}")
        if total / FPS >= M["minDistinctAfterSec"] and len(share) < M["minDistinct"]:
            self.errors.append(f"全片只用了 {len(share)} 种原语（≥{M['minDistinct']}）")
        # 7 高潮限频：单原语 ≤ maxPer 次；任意两次高潮（burst / flow 合并计）间隔 ≥ minGapSec
        CL = SPEC["climax"]
        cl = [s for s in st if s["prim"] in CL["prims"]]
        for c_ in CL["prims"]:
            n_ = sum(1 for s in cl if s["prim"] == c_)
            if n_ > CL["maxPer"]:
                self.errors.append(f"高潮原语 {c_} 用了 {n_} 次 > {CL['maxPer']}")
        for a_, b_ in zip(cl, cl[1:]):
            gap = (b_["f0"] - a_["f0"]) / FPS
            if gap < CL["minGapSec"]:
                self.errors.append(f"{b_['id']}: 高潮 {b_['prim']} 距上一次高潮 {a_['id']} 仅 {gap:.1f}s < {CL['minGapSec']}s")
        self.climax = [(s["id"], s["prim"], round(s["f0"] / FPS, 1)) for s in cl]
        # 8 证物入场相邻不重样
        ev = [s for s in st if s["prim"] == "evidence"]
        for a_, b_ in zip(ev, ev[1:]):
            if a_["d"].get("variant") == b_["d"].get("variant"):
                self.errors.append(f"{b_['id']}: 证物入场 {b_['d'].get('variant')} 与上一个证物站 {a_['id']} 相同")
        self.ev_variants = [(s["id"], s["d"].get("variant")) for s in ev]
        # 9 burst：聚拢后核心图完整全貌 ≥ fullViewMin（红线 4）
        for s in st:
            if s["prim"] == "burst":
                full = s["f1"] - (s["d"]["gather"] + SPEC["burst"]["gatherDur"])
                if full < SPEC["evidence"]["fullViewMin"]:
                    self.errors.append(f"{s['id']}: burst 聚拢后核心图全貌只有 {full}f < {SPEC['evidence']['fullViewMin']}f")

    def check_numbers(self, sid, slot, txt, T, explicit, src, expr):
        nums = T.nums
        for tok in NUM.findall(txt):
            v = float(tok)
            if any(abs(v - x) < 1e-9 for x in nums):
                continue
            if expr:
                if not re.fullmatch(r"[\d.\s+\-*/()]+", expr):
                    self.errors.append(f"{sid} {slot}「{txt}」expr 非法: {expr}")
                    return
                val = eval(expr, {"__builtins__": {}})  # noqa: S307  仅数字与四则运算（上一行已校验）
                if abs(val - v) <= 0.01:
                    continue
                self.errors.append(f"{sid} {slot}「{txt}」与算式 {expr}={val:g} 不符")
                continue
            dec = len(tok.split(".")[1]) if "." in tok else 0
            if any(abs(v - x) <= 0.5 * 10 ** -dec + 1e-9 for x in nums):
                self.warns.append(f"{sid} {slot}「{txt}」{tok} 是口播数字的四舍五入")
                continue
            if src == "image":
                self.warns.append(f"{sid} {slot}「{txt}」{tok} 来自证物图（口播未说，需人工核对）")
                continue
            (self.errors if explicit else self.warns).append(f"{sid} {slot}「{txt}」里的 {tok} 在本段口播里找不到（编造 / 张冠李戴风险）")

    def report(self, plan, pre):
        A = self.A
        rows = ["| 站 | 段 | 时间 | 原语 | 来源 | 页 | 标题 | 内容 |", "|---|---|---|---|---|---|---|---|"]
        for p, s in zip(pre, plan["stations"]):
            d = s["d"]
            n = len(d.get("items") or d.get("rows") or []) or (len(d.get("imgs") or []) if s["prim"] == "evidence" else "")
            extra = (f"{d.get('variant', '')}{'+透镜' if d.get('marks') else ''} marks {len(d.get('marks') or [])}" if s["prim"] == "evidence"
                     else f"{len(d.get('imgs') or [])} 图{' 预告' if d.get('preview') else ''} 聚拢@{d.get('gather', 0) / FPS:.1f}s" if s["prim"] == "burst" else str(n))
            rows.append(f"| {s['id']} | {s['seg']} | {s['f0'] / FPS:.1f}–{s['f1'] / FPS:.1f}s | {s['prim']} | {'声明' if p['explicit'] else '推断'} | {s['page'] + 1}{'↻' if s['pageTurn'] else ''} | {s['title']} | {extra} |")
        md = [
            f"# V2 编译报告 · `{self.ep.name}` · {self.aspect} · {self.world}",
            "",
            f"- 站点 {len(plan['stations'])} · 页 {plan['stations'][-1]['page'] + 1} · 总长 {plan['durationInFrames']}f ({plan['durationInFrames'] / FPS:.1f}s)",
            f"- 原语时长占比：{', '.join(f'{k} {v:.0%}' for k, v in sorted(self.share.items(), key=lambda x: -x[1]))}",
            f"- 高潮原语：{', '.join(f'{a} {b}@{c}s' for a, b, c in self.climax) or '无'} · 证物入场轮换：{' → '.join(v for _, v in self.ev_variants) or '无'}",
            f"- WebGL 画布同帧峰值 {self.canvas_peak}/{SPEC['maxCanvas']} · 句级音效 {len(plan['sfx'])} 个（冷却 {SPEC['sfx']['cooldown']}f）· 冲击帧 {len(plan['impacts'])}",
            f"- 门禁：**{len(self.errors)} ERROR · {len(self.warns)} WARN**",
            "",
            *rows,
            "",
            "## ERROR",
            *([f"- {e}" for e in self.errors] or ["- 无"]),
            "",
            "## WARN",
            *([f"- {w}" for w in self.warns] or ["- 无"]),
            "",
        ]
        return "\n".join(md)


def main():
    ap = argparse.ArgumentParser(description="V2 叙事世界引擎编译器 + 门禁（0 Token、确定性）")
    ap.add_argument("--episode", required=True)
    ap.add_argument("--aspect", default=None, choices=list(SPEC["aspects"].keys()))
    ap.add_argument("--world", default=None, choices=WORLDS)
    ap.add_argument("--out", default=None, help="默认 work/<期号>/v2_plan.json")
    ap.add_argument("--strict", action="store_true", help="有 ERROR 时退出码 1")
    ap.add_argument("--no-stage", action="store_true", help="不把图片暂存进 studio/public/_v2/")
    a = ap.parse_args()
    c = Compiler(a.episode, a.aspect, a.world, stage=not a.no_stage)
    plan, pre = c.compile()
    out = Path(a.out) if a.out else c.ep / "v2_plan.json"
    if not out.is_absolute():
        out = ROOT / out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
    rep = c.report(plan, pre)
    (out.parent / (out.stem.replace("v2_plan", "v2_report") + ".md")).write_text(rep, encoding="utf-8")
    print(f"[v2_compile] {c.ep.name} · {c.aspect} · {c.world} · stations {len(plan['stations'])} · pages {plan['stations'][-1]['page'] + 1} · "
          f"canvas peak {c.canvas_peak} · sfx {len(plan['sfx'])} · {len(c.errors)} ERROR · {len(c.warns)} WARN → {out.relative_to(ROOT)}")
    for e in c.errors:
        print("[v2_compile] ERROR:", e)
    for w in c.warns[:40]:
        print("[v2_compile] WARN:", w)
    if len(c.warns) > 40:
        print(f"[v2_compile] … 另有 {len(c.warns) - 40} 条 WARN 见报告")
    sys.exit(1 if (a.strict and c.errors) else 0)


if __name__ == "__main__":
    main()
