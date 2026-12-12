"""V2 帧级饱满度 / 动态密度门禁（P0）   pipeline/v2_frame_gate.py

计划层（0 渲染：与 v2_compile.py 同一套 L1 几何 l1_geom + 摄影机 cam_at 逐帧复算；旧 plan 也能评）
  G-FILL    L1 主体包围盒（不含 L0 素材墙 / 网格 / 暗角 / 图钉连线）在安全区占比 < fillMin 的采样帧 ≤ fillMaxShare
  G-OBJECT  纯文字站点（没有宽 ≥ objMinW × 内容宽的图片）时长占比 ≤ textOnlyMaxShare
  G-WAIT    纯文字站点"到站后只有标题、首条内容还没落座"的空等时长占比 ≤ waitMaxShare
  G-BEAT    相邻两次视觉事件（到站 / 条目落座 / 荧光笔 / 印章 / 推镜 / 炸开聚拢 / 挂件入场 / 有效镜头重瞄）间隔 ≤ beatMaxGapSec
  G-ASSET   clips/ 素材以 L1 身份上屏比例 ≥ assetMin（只进 L0 背景墙不算）
            P6-A 新计划（plan.assetLayer）：有效 = 主展示 ≥ assetEffSec，或同屏陈列中被点名聚光 ≥ asset.focusSec（Logo 角标随宿主图计）；
            分母 = clips/ + 无正当理由挪出 clips/ 的图（挪图凑数不再有用）
  G-ASSET-KEEP（P6-A）受保护素材（主体唯一的图 / 主体唯一的 Logo·集装箱·产品图）100% 有效上屏 + 挪出 clips/ 审计 0 违规
像素层（--video 成片或分块 MP4；--stills 关闭 L0 渲染的静帧目录）
  G-STILL   安全区内相邻采样帧差 < stillDiff 的最长连续静止 ≤ stillMaxSec
  G-DETAIL  安全区边缘密度均值 ≥ edgeMin
  G-FILL-PX 画面无 L0 时（旧版成片 / --stills）主体包围盒 < fillMin 的帧 ≤ fillMaxShare；全片恒定不变的格子（水印 / 暗角）先剔除
  G-FONT    导出分辨率低于合成分辨率时提示有效字号（WARN）

用法：
  python pipeline/v2_frame_gate.py --plan work/1208_复盘/v2_plan.json [--video work/1208_复盘/1208_复盘.mp4] [--strict]
  python pipeline/v2_frame_gate.py --video work/1207_复盘/1207_复盘.mp4 --aspect 16:9          # 只评像素层
  python pipeline/v2_frame_gate.py --stills <dir_of_png> --aspect 16:9                            # L0 关闭静帧的 G-FILL-PX
"""
import argparse
import hashlib
import json
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
from v2_compile import SPEC, FPS, TEXT_PRIMS, content_box, l1_geom, cam_at, overlap, exhibit_rect  # noqa: E402

G = SPEC["frameGate"]
BIN = ROOT / "studio" / "node_modules" / "@remotion" / "compositor-win32-x64-msvc"
FFMPEG = str(BIN / "ffmpeg.exe") if (BIN / "ffmpeg.exe").is_file() else "ffmpeg"
FFPROBE = str(BIN / "ffprobe.exe") if (BIN / "ffprobe.exe").is_file() else "ffprobe"
SW, SH = 192, 108  # 像素层统一缩略尺寸（16:9）；竖屏按比例换算


class Gate:
    def __init__(self):
        self.rows = []  # (id, metric, value, threshold, verdict)

    def add(self, gid, desc, val, thr, ok, warn_only=False):
        self.rows.append((gid, desc, val, thr, "PASS" if ok else ("WARN" if warn_only else "FAIL")))

    @property
    def failed(self):
        return [r for r in self.rows if r[4] == "FAIL"]


# ───────────── 计划层 ─────────────
def world_box(s, A, v):
    from v2_compile import PAD
    box, foci, els = l1_geom(s, A, v)
    ox, oy = s["rect"]["x"] + PAD, s["rect"]["y"] + PAD
    return (ox + box[0], oy + box[1], box[2], box[3]), [((ox + r[0], oy + r[1], r[2], r[3]), fo) for r, fo in els]


def plan_gates(plan, ep_dir, gate, detail):
    from v2_compile import PROP_PRIMS, PROP_PRIMS_V3
    A = SPEC["aspects"][plan["aspect"]]
    st, total = plan["stations"], plan["durationInFrames"]
    v = int(plan.get("primsV") or 1)
    sx, sy, sw, sh = A["safe"]["x"], A["safe"]["y"], A["safe"]["w"], A["safe"]["h"]
    safe = (sx, sy, sw, sh)
    geo = [world_box(s, A, v) for s in st]
    # G-FILL：L1 实际元素矩形并集面积 / 安全区（栅格化，按 f_on 只算已上屏元素；外接框只作参考）
    gx = int(G.get("coverGrid", 80))
    gy = max(1, round(gx * sh / sw))
    cw_, ch_ = sw / gx, sh / gy
    step = max(1, int(G["sampleSec"] * FPS))
    low, n, per, covs, bb_low, transit = 0, 0, {}, [], 0, 0
    for f in range(0, total, step):
        cx, cy, z, i, pi = cam_at(f, st)
        if pi is not None:  # 甩镜过场（0.6s / 翻页 1.1s）新旧两站都在运动中，不计饱满度，单独报数
            transit += 1
            continue
        grid = bytearray(gx * gy)
        bb_area = 0.0
        for k in [i] + ([pi] if pi is not None else []):
            b = geo[k][0]
            bb_area += overlap((sx + sw / 2 + (b[0] - cx) * z, sy + sh / 2 + (b[1] - cy) * z, b[2] * z, b[3] * z), safe)
            for r, fo in geo[k][1]:
                if f < fo:
                    continue
                x0, y0 = (r[0] - cx) * z + sw / 2, (r[1] - cy) * z + sh / 2
                x1, y1 = x0 + r[2] * z, y0 + r[3] * z
                c0, c1 = max(0, int(x0 / cw_ + 0.5)), min(gx, int(x1 / cw_ + 0.5))
                r0, r1 = max(0, int(y0 / ch_ + 0.5)), min(gy, int(y1 / ch_ + 0.5))
                for yy in range(r0, r1):
                    grid[yy * gx + c0: yy * gx + c1] = b"\x01" * max(0, c1 - c0)
        cov = sum(grid) / (gx * gy)
        covs.append(cov)
        n += 1
        if bb_area / (sw * sh) < G["fillMin"]:
            bb_low += 1
        if cov < G["coverMin"]:
            low += 1
            per.setdefault(st[i]["id"] + ":" + st[i]["prim"], []).append(round(cov, 2))
    share = low / max(1, n)
    gate.add("G-FILL", f"L1 元素面积覆盖 <{G['coverMin']:.0%} 安全区的采样帧占比（{n} 帧 / {G['sampleSec']}s，L0 墙不计）", f"{share:.0%}", f"≤{G['fillMaxShare']:.0%}", share <= G["fillMaxShare"])
    detail["cover_median"] = round(sorted(covs)[len(covs) // 2], 2) if covs else None
    detail["transit_frames_excluded"] = transit
    detail["cover_mean"] = round(sum(covs) / max(1, len(covs)), 2)
    detail["bbox_low_share(参考·旧口径)"] = f"{bb_low / max(1, n):.0%}"
    detail["cover_low_stations"] = {k: (len(x), min(x)) for k, x in sorted(per.items(), key=lambda q: -len(q[1]))}
    # G-OBJECT / G-WAIT：有图（主图 / 挂件宽 ≥ objMinW × 内容宽）或 P2 实物道具原语（primsV≥2）才不算"纯文字"
    text_only, wait, why, no_img = 0, 0, [], 0
    for s in st:
        d, dur = s["d"], s["f1"] - s["f0"]
        cw = content_box(A, False)[0]
        img = False
        if s["prim"] in ("evidence", "burst"):
            img = True
        elif s["prim"] == "mood":
            img = l1_geom(s, A, v)[0][2] >= G["objMinW"] * cw
        if not img and d.get("exhibit") and s["prim"] in TEXT_PRIMS:
            img = exhibit_rect(A, d["exhibit"]["size"])[2] >= G["objMinW"] * cw
        if not img:
            no_img += dur
        prop = (v >= 2 and s["prim"] in PROP_PRIMS) or (v >= 3 and s["prim"] in PROP_PRIMS_V3)
        if not img and not prop:
            text_only += dur
            why.append(f"{s['id']}:{s['prim']}")
            fs = [it["f"] for k_ in ("items", "rows") for it in (d.get(k_) or [])] + [d[k_]["f"] for k_ in ("left", "stamp") if d.get(k_)]
            t1 = s["t1"] if s["f0"] else 0
            first = min(fs) if fs else s["f1"]
            wait += max(0, min(first, s["f1"]) - t1)
    gate.add("G-OBJECT", "纯文字站点（无图且非实物道具）时长占比", f"{text_only / total:.0%}", f"≤{G['textOnlyMaxShare']:.0%}", text_only / total <= G["textOnlyMaxShare"])
    wmax = G.get("waitMaxShare", 0.10)
    gate.add("G-WAIT", "纯文字站点到站后只有标题的空等占比", f"{wait / total:.0%}", f"≤{wmax:.0%}", wait / total <= wmax)
    detail["text_only"] = why
    detail["no_image_share(参考)"] = f"{no_img / total:.0%}"
    S, EV = SPEC["shot"], SPEC["evidence"]

    def push_of(s):
        pl = s.get("plugin")
        if pl:
            pu = (pl.get("d") or {}).get("push")
            if isinstance(pu, dict) and pu.get("at") is not None and pu.get("release") is not None:
                if (pu["release"] - pu["at"] >= 24) and float(pu.get("zoom", EV["pushZoom"])) >= 1.3:
                    return pu
            return None
        return s["d"].get("push")

    # G-BEAT
    ev = []
    for k, s in enumerate(st):
        d = s["d"]
        ev.append((s["t1"] if k else 0, s["id"], "到站"))
        for key in ("items", "rows", "marks", "notes"):
            ev += [(it["f"], s["id"], key) for it in d.get(key) or []]
        for key in ("left", "right", "diff", "stamp", "exhibit"):
            if d.get(key):
                ev.append((d[key]["f"], s["id"], key))
        pu = push_of(s)
        if pu:
            ev += [(pu["at"], s["id"], "推镜"), (pu["release"], s["id"], "收镜")]
        if s["prim"] == "burst":
            ev += [(d["boom"], s["id"], "炸开"), (d["gather"], s["id"], "聚拢"), (d["gather"] + SPEC["burst"]["gatherDur"], s["id"], "定格")]
        keys = (s.get("cam") or {}).get("keys") or []
        for a, b in zip(keys, keys[1:]):
            if abs(b["cx"] - a["cx"]) * b["z"] >= G["beatMinPx"] or abs(b["cy"] - a["cy"]) * b["z"] >= G["beatMinPx"] or abs(b["z"] - a["z"]) / a["z"] >= G["beatMinZoom"] \
                    or abs(b.get("iz", 1) - a.get("iz", 1)) / a.get("iz", 1) >= G["beatMinZoom"]:  # P4：9:16 内容盒内特写的放大 / 回收也是视觉事件
                ev.append((b["f"], s["id"], "重瞄"))
    ev = sorted(set(e for e in ev if 0 <= e[0] <= total)) + [(total, "END", "片尾")]
    gaps = sorted(((b[0] - a[0], a[1], a[0]) for a, b in zip(ev, ev[1:])), reverse=True)
    worst = gaps[0][0] / FPS if gaps else 0
    gate.add("G-BEAT", "相邻视觉事件最大间隔", f"{worst:.1f}s", f"≤{G['beatMaxGapSec']}s", worst <= G["beatMaxGapSec"])
    over = [g for g in gaps if g[0] / FPS > G["beatMaxGapSec"]]
    detail["beat_over"] = f"{len(over)} 处超限；最差: " + ", ".join(f"{sid}@{f0 / FPS:.1f}s 空 {g / FPS:.1f}s" for g, sid, f0 in over[:6])
    # G-SCALE（P4）：每 scaleWinSec 至少 1 次景别跃迁，且"恒定中景"（有效景别 ∈ 1.00±0.02）时长占比 ≤ scaleFlatMax。
    #   跃迁 = 相机大景 W / 特写 C 子镜头起点 + 画内特写（证物透镜推镜 / 插件真实推镜 / reverse 印章砸屏，均在内容盒内放大，9:16 交互区安全）；
    #   有效景别 = 相机 z × 证物透镜推镜倍率（透镜推镜期间观众看到的就是 pushZoom 倍特写）。z 中位数只作参考：W / C 两侧均衡时中位数天然落在 1.00
    sev = []
    for s in st:
        for kk in (s.get("cam") or {}).get("keys") or []:
            c = kk.get("shot")
            if c is None:  # 旧 plan 没有 shot 标注：按倍率判
                c = "W" if kk["z"] <= S["wide"][1] + 1e-6 else ("C" if kk["z"] >= S["close"][0] - 1e-6 else None)
            if c in ("W", "C"):
                sev.append((kk["f"], c, s["id"]))
        pu = push_of(s)
        if pu:
            sev.append((pu["at"], "L", s["id"]))
        pl = s.get("plugin") or {}
        pld = pl.get("d") or {}
        if pl.get("id") == "card_eruption" and pld.get("eruptAt") is not None:
            sev.append((int(pld["eruptAt"]), "W", s["id"]))
        elif pl.get("id") == "info_ocean_corridor":
            for nd in (pld.get("nodes") or [])[1:]:
                if isinstance(nd, dict) and nd.get("arriveF") is not None:
                    sev.append((int(nd["arriveF"]), "C", s["id"]))
        elif isinstance(pld.get("scaleEvents"), list):
            for se in pld["scaleEvents"]:
                if isinstance(se, dict) and se.get("f") is not None and se.get("shot") in ("W", "C"):
                    sev.append((int(se["f"]), se["shot"], s["id"]))
        if s["d"].get("slam"):
            sev.append((s["d"]["slam"]["f"], "S", s["id"]))
    sev.sort()
    pts = [0] + [e[0] for e in sev] + [total]
    sgap = max(b - a for a, b in zip(pts, pts[1:])) / FPS
    gat = max(zip(pts, pts[1:]), key=lambda q: q[1] - q[0])

    def lens_k(s, f):
        pl = s.get("plugin") or {}
        pld = pl.get("d") or {}
        if pl.get("id") == "card_eruption" and pld.get("eruptAt") is not None:
            return 0.72 if f >= int(pld["eruptAt"]) + 8 else 1.0
        if pl.get("id") == "info_ocean_corridor":
            for nd in (pld.get("nodes") or [])[1:]:
                if isinstance(nd, dict) and nd.get("arriveF") is not None:
                    a_ = int(nd["arriveF"])
                    if a_ - int(nd.get("flyFrames") or 14) <= f <= a_ + 16:
                        return 1.35
            return 1.0
        if isinstance(pld.get("scaleEvents"), list):
            for se in pld["scaleEvents"]:
                if isinstance(se, dict) and se.get("f") is not None:
                    f0_ = int(se["f"])
                    f1_ = int(se.get("to") or (f0_ + 36))
                    if f0_ <= f <= f1_:
                        return float(se.get("z") or (0.72 if se.get("shot") == "W" else 1.35))
            return 1.0
        pu = push_of(s)
        if not pu or f < pu["at"]:
            return 1.0
        up = min(1.0, (f - pu["at"]) / max(1, EV["pushIn"]))
        dn = min(1.0, max(0.0, (f - pu["release"]) / max(1, EV["releaseDur"])))
        z = float(pu.get("zoom") or EV["pushZoom"])
        return 1 + (z - 1) * up * (1 - dn)

    from v2_compile import inner_at
    zs = []
    for f in range(0, total, step):
        cx, cy, z, i, pi = cam_at(f, st)
        inn = inner_at(st[i], f) if pi is None else None
        zs.append(z * (lens_k(st[i], f) if pi is None else 1.0) * (inn[0] if inn else 1.0))
    zs_s = sorted(zs)
    zmed = (zs_s[len(zs_s) // 2] + zs_s[(len(zs_s) - 1) // 2]) / 2 if zs_s else 1.0
    flat = sum(1 for z in zs if abs(z - 1) <= 0.02) / max(1, len(zs))
    win, fmax = G["scaleWinSec"], G["scaleFlatMax"]
    cnt = {c: sum(1 for e in sev if e[1] == c) for c in "WCLS"}
    gate.add("G-SCALE", f"景别跃迁最大间隔（大景 {cnt['W']} / 特写 {cnt['C']} / 透镜 {cnt['L']} / 砸屏 {cnt['S']}）+ 恒定中景占比 {flat:.0%}（≤{fmax:.0%}）", f"{sgap:.1f}s", f"≤{win}s", sgap <= win and flat <= fmax)
    detail["scale"] = f"最长无跃迁 {gat[0] / FPS:.1f}–{gat[1] / FPS:.1f}s · 恒定中景 {flat:.0%} · 有效景别中位数 {zmed:.2f}（参考）· 范围 {zs_s[0]:.2f}~{zs_s[-1]:.2f}" if zs_s else "无"
    # G-CUT（P4）：全片过场种类 ≥ cutMin，相邻两次过场不相同
    trs = [s.get("trans") or ("page" if s.get("pageTurn") else "whip") for s in st[1:]]
    adj = sum(1 for a, b in zip(trs, trs[1:]) if a == b)
    kinds = sorted(set(trs))
    gate.add("G-CUT", f"过场种类 {len(kinds)}（{'/'.join(kinds)}）· 相邻重样 {adj} 次", f"{len(kinds)}", f"≥{G['cutMin']}·相邻0", len(kinds) >= G["cutMin"] and adj == 0)
    detail["cut"] = {k: trs.count(k) for k in kinds}
    # G-PRES（P5-B）：仅本期挂了真人出镜胶囊时出现——三态 rect 不碰交互区 / 字幕带 / 不出画，可见胶囊逐 2 帧不压证物 / 挂件 / 爆炸核心图全貌
    if plan.get("presenter"):
        from v2_compile import presenter_violations
        bad, vis = presenter_violations(plan)
        gate.add("G-PRES", f"出镜胶囊违规（交互区 / 字幕带 / 证物全貌）· 可见 {vis}", f"{len(bad)}", "0", not bad)
        detail["presenter"] = bad[:6] or f"{len(plan['presenter']['segs'])} 段"
    # G-ASSET
    m = {}
    clips = ep_dir / "clips"
    if not clips.is_dir() and plan.get("episode"):  # plan 写在期号目录之外（--out 到临时目录）时按期号回找素材，避免静默 0/0
        clips = ROOT / "work" / plan["episode"] / "clips"
    if not clips.is_dir():
        gate.add("G-ASSET", f"找不到素材目录 {clips}", "n/a", f"≥{G['assetMin']:.0%}", False)
        detail["asset_unused"] = "clips/ 不存在"
        return
    from v2_compile import img_hash
    names = sorted(p.name for p in clips.iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")) if clips.is_dir() else []
    for nme in names:
        m[img_hash(clips / nme)] = nme  # P5.1：按内容哈希（与 Compiler.image 暂存名同式；复制期号目录不再 0/29）
        m.setdefault(hashlib.md5(str((clips / nme).resolve()).encode("utf-8")).hexdigest()[:8], nme)  # 兼容 P5 及以前按绝对路径暂存的旧计划
    AL = plan.get("assetLayer")
    foc = {} if AL else None
    expo, spans = asset_exposure(st, foc)
    eff_f = G["assetEffSec"] * FPS
    used = {m[k] for k in expo if k in m}
    if AL:  # P6-A：同屏陈列 + 点名聚光 ≥ focusSec 即有效；分母并上无正当理由挪出 clips/ 的图
        import v2_assets as VA
        foc_f = VA.AS["focusSec"] * FPS
        eff = {m[k] for k, v in expo.items() if k in m and (v >= eff_f or foc.get(k, 0) >= foc_f)}
        _e, _w, rows = VA.audit_screened(clips.parent)
        strong = set(VA.AS["strongReasons"])
        dodged = [r["file"] for r in rows if r["reason"] not in strong]
        den = len(names) + len(dodged)
        ratio = len(eff) / max(1, den)
        gate.add("G-ASSET", f"素材有效上屏（主展示 ≥{G['assetEffSec']}s 或点名聚光 ≥{VA.AS['focusSec']}s，burst 飞散不计）{len(eff)}/{den}"
                 f"{f'（含无正当理由挪出 clips/ 的 {len(dodged)} 张）' if dodged else ''} · 仅闪过 {len(used - eff)}", f"{ratio:.0%}", f"≥{G['assetMin']:.0%}", ratio >= G["assetMin"])
        prot = AL.get("protected") or {}
        lost = [n for n in prot if n in names and n not in eff]
        gate.add("G-ASSET-KEEP", f"受保护素材有效上屏 {len(prot) - len(lost)}/{len(prot)} · 挪出 clips/ 审计违规 {len(_e)}", f"{len(lost) + len(_e)}", "0", not lost and not _e)
        if lost or _e:
            detail["asset_keep"] = [f"{n}（{prot[n]}）未有效上屏" for n in lost] + _e
        if dodged:
            detail["asset_dodged"] = dodged
        detail["asset_focus_only"] = sorted(m[k] for k in foc if k in m and expo.get(k, 0) < eff_f and foc[k] >= foc_f)
    else:
        eff = {m[k] for k, v in expo.items() if k in m and v >= eff_f}
        ratio = len(eff) / max(1, len(names))
        gate.add("G-ASSET", f"素材有效上屏（主展示 ≥{G['assetEffSec']}s，burst 飞散不计）{len(eff)}/{len(names)} · 仅闪过 {len(used - eff)}", f"{ratio:.0%}", f"≥{G['assetMin']:.0%}", ratio >= G["assetMin"])
    flash = sorted(used - eff)
    detail["asset_unused"] = [x for x in names if x not in used]
    if flash:
        detail["asset_flash_only"] = flash
    # 连续无图：没有任何图片主展示的最长时段（P5.1：1122 st_15–19 连续 33s 无图被 G-OBJECT 掩盖）
    cov = bytearray(total)
    for a_, b_ in spans:
        for f in range(max(0, a_), min(total, b_)):
            cov[f] = 1
    gap, best, cur0 = 0, (0, 0), None
    for f in range(total + 1):
        if f < total and not cov[f]:
            cur0 = f if cur0 is None else cur0
        elif cur0 is not None:
            if f - cur0 > gap:
                gap, best = f - cur0, (cur0, f)
            cur0 = None
    gate.add("G-NOIMG", f"最长连续无图 {best[0] / FPS:.1f}–{best[1] / FPS:.1f}s", f"{gap / FPS:.1f}s", f"≤{G['noImgWarnSec']}s", gap <= G["noImgWarnSec"] * FPS, warn_only=True)
    # G-CROP（P5.1）：特写不许把正文 / 印章 / 砸屏截成半截
    from v2_compile import crop_violations
    cb = crop_violations(plan)
    gate.add("G-CROP", "特写裁切（正文条目 / 印章 / 砸屏 / 副标题 / 便签被画框截断）", f"{len(cb)}", "0", not cb)
    if cb:
        detail["crop"] = cb[:6]
    # G-LIPSYNC（P5.1 复核）：出镜代理帧数 = 时间轴总帧数
    if plan.get("presenter"):
        prox = next((q for q in (ep_dir / "_v2_presenter.mp4", ROOT / "work" / plan.get("episode", "") / "_v2_presenter.mp4") if q.is_file()), None)
        n_ = vframes(prox) if prox else -1
        gate.add("G-LIPSYNC", f"出镜代理帧数 {n_} vs 时间轴 {total}", f"{n_ - total:+d}f", "0", n_ == total)


def vframes(p):
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(p)], capture_output=True, text=True)
    try:
        return int(r.stdout.strip().split(",")[0])
    except ValueError:
        return -1


def asset_exposure(st, foc=None):
    """每张图的有效清晰露出帧数（按暂存名哈希）+ 图片主展示区间：证物从落定起 / mood 整站 / 挂件全貌起 / solo 图片子画面 / burst 只算聚拢后的核心图。
    P6-A：foc 给 dict 时另记点名聚光帧数（证物 spot 窗口 / 插件 expo 第 4 项 "focus"），Logo 角标从入场起随宿主图记主展示 + 聚光"""
    E, X = SPEC["evidence"], SPEC["exhibit"]
    expo, spans = {}, []

    def add(src, a, b):
        if b > a:
            k = Path(src).stem
            expo[k] = expo.get(k, 0) + (b - a)
            spans.append((a, b))

    def addf(src, a, b):
        if foc is not None and b > a:
            k = Path(src).stem
            foc[k] = foc.get(k, 0) + (b - a)
    for s in st:
        d, prim = s["d"], s["prim"]
        t1, f1 = (s["t1"] if s["f0"] else 0), s["f1"]
        solo = s.get("rhythm") == "solo" and d.get("solo")
        pl = s.get("plugin") or {}
        if pl.get("expo") is not None:  # P6-A：插件站按插件自己声明的露出记账（Plugin.exposure），不再套降级原语规则
            for x in pl["expo"]:
                src, a, b = x[0], x[1], x[2]
                if len(x) > 3 and x[3] == "focus":
                    addf(src, max(a, t1), min(b, f1))
                else:
                    add(src, max(a, t1), min(b, f1))
        elif prim == "evidence":
            for i, im in enumerate(d.get("imgs") or []):
                add(im["src"], t1 - 10 + i * 6 + E["enterBy"][d.get("variant", "drop")], f1)
                if foc is not None and isinstance(im.get("badge"), dict):
                    add(im["badge"]["src"], im["badge"]["f"], f1)
            for sp in d.get("spot") or [] if foc is not None else []:
                for i in sp["i"]:
                    im = (d.get("imgs") or [])[i]
                    addf(im["src"], sp["f"], sp["to"])
                    if isinstance(im.get("badge"), dict):
                        addf(im["badge"]["src"], sp["f"], sp["to"])
        elif prim == "mood" and d.get("img"):
            add(d["img"]["src"], t1, f1)
        elif prim == "burst" and d.get("imgs"):
            add(d["imgs"][d.get("core", 0)]["src"], d.get("gather", f1), f1)
        if solo:
            seq = d["solo"]
            for j, sh in enumerate(seq):
                if sh.get("img"):
                    pic = sh["img"] if isinstance(sh["img"], dict) else d.get("exhibit")
                    if pic:
                        add(pic["src"], sh["f"], seq[j + 1]["f"] if j + 1 < len(seq) else f1)
                        if foc is not None and isinstance(pic.get("badge"), dict):  # P6-A：solo 子画面里的 Logo 角标
                            add(pic["badge"]["src"], pic["badge"]["f"], seq[j + 1]["f"] if j + 1 < len(seq) else f1)
        elif d.get("exhibit"):
            add(d["exhibit"]["src"], d["exhibit"]["f"] + X["enter"], f1)
        if foc is not None and isinstance((d.get("exhibit") or {}).get("badge"), dict) and not pl.get("expo") and not solo:  # solo 站挂件是子画面，不画角标
            add(d["exhibit"]["badge"]["src"], d["exhibit"]["badge"]["f"], f1)
    return expo, spans


# ───────────── P5.1 剪映草稿 / 成片 音频与字幕 ─────────────
def find_draft(plan, ep_dir, draft):
    if draft:
        q = Path(draft)
        return q if (q / "draft_content.json").is_file() else None
    try:
        cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
        for root in (cfg.get("capcut_custom_draft_dir"), cfg.get("capcut_draft_dir")):
            q = Path(root or "") / (plan.get("episode") or ep_dir.name)
            if root and (q / "draft_content.json").is_file():
                return q
    except Exception:  # noqa: BLE001
        pass
    return None


def sub_gates(plan, dd, gate, detail):
    """G-SUB：9:16 字幕右缘 ≤ 交互区左缘（右缘上界 = 画布中心 + transform_x 偏移 + 最大行宽 / 2；不自动换行时按字数估算）"""
    A = SPEC["aspects"][plan["aspect"]]
    Z = A.get("zone")
    if not Z:
        return
    W = A["w"]
    worst, src = None, "spec"
    if dd:
        c = json.loads((dd / "draft_content.json").read_text(encoding="utf-8"))
        tm = {m["id"]: m for m in c["materials"].get("texts", [])}
        src = "草稿"
        for tr in c["tracks"]:
            if tr.get("type") != "text":
                continue
            for sg in tr.get("segments") or []:
                m = tm.get(sg.get("material_id")) or {}
                tx = float(((sg.get("clip") or {}).get("transform") or {}).get("x", 0.0))
                mlw = float(m.get("line_max_width", 0.82))
                try:
                    txt = json.loads(m.get("content", "{}")).get("text", "")
                except Exception:  # noqa: BLE001
                    txt = ""
                right = W / 2 * (1 + tx) + mlw * W / 2  # 自动换行时行宽 ≤ line_max_width × 画布宽，居中
                if worst is None or right > worst[0]:
                    worst = (right, txt[:12])
    else:
        sc = A.get("sub") or {}
        worst = (W / 2 + float(sc.get("maxLineWidth", 0.82)) * W / 2, "spec")
    lim = Z["x"]
    gate.add("G-SUB", f"9:16 字幕右缘上界（{src}，交互区 x≥{lim}）", f"{worst[0]:.0f}", f"≤{lim}", worst[0] <= lim)
    detail["sub_right"] = f"{worst[0]:.0f}px · {worst[1]}"


def _env(x, sr, hop):
    m = x.mean(1)
    n = len(m) // hop
    return np.sqrt((m[: n * hop].reshape(n, hop) ** 2).mean(1) + 1e-12)


def audio_gates(plan, ep_dir, dd, video, gate, detail):
    """G-AUDIO：① 草稿 BGM 轨真实存在且非静音（未显式关闭时）+ 单声道配音已补偿；② 成片（--video）混音积分响度 / 停顿段 BGM 残差 / 人声相对源增益"""
    global np
    import numpy as np
    from v2_audio import decode, lufs, read_wav
    nar = {}
    if (ep_dir / "narrative.json").is_file():
        nar = json.loads((ep_dir / "narrative.json").read_text(encoding="utf-8"))
    bgm_off = (nar.get("v2") or {}).get("bgm", True) is False
    probs, info = [], {}
    if dd:
        c = json.loads((dd / "draft_content.json").read_text(encoding="utf-8"))
        am = {a["id"]: a.get("path", "") for a in c["materials"].get("audios", [])}
        tr = {t.get("name"): t for t in c["tracks"]}
        bg = tr.get("BGM_Ambient_Audio")
        segs = (bg or {}).get("segments") or []
        if not bgm_off:
            if not segs:
                probs.append("草稿无 BGM 轨 / BGM 轨为空")
            else:
                bp = Path(am.get(segs[0].get("material_id"), ""))
                if not bp.is_file():
                    probs.append(f"BGM 素材丢失 {bp.name}")
                else:
                    L = lufs(decode(bp)) + 20 * np.log10(max(1e-6, float(segs[0].get("volume", 1.0))))
                    info["bgm_lufs"] = round(float(L), 1)
                    if L < G["bgmResidLufs"]:
                        probs.append(f"BGM 轨近乎静音 {L:.1f} LUFS")
        vo = ((tr.get("Voiceover_Audio") or {}).get("segments") or [{}])[0]
        vp = Path(am.get(vo.get("material_id"), ""))
        if vp.is_file():
            import wave
            with wave.open(str(vp), "rb") as wf_:
                mono = wf_.getnchannels() == 1
            info["voice"] = f"{'单' if mono else '双'}声道 · 音量 {vo.get('volume', 1.0)}"
            if mono and float(vo.get("volume", 1.0)) < 1.3:
                probs.append("单声道配音未补 +3 dB（剪映声像律 −3 dB）")
        info["draft"] = dd.name
    else:
        info["draft"] = "未找到（只查成片）"
    if video:
        from v2_audio import SR
        x, sr = decode(video), SR  # decode 统一重采样到 SR，只返回样本
        voice, vsr = read_wav(ep_dir / "voiceover.wav")
        L = lufs(x)
        info["mix_lufs"] = round(L, 1)
        lo, hi = G["mixLufs"]
        if not (lo <= L <= hi):
            probs.append(f"成片积分响度 {L:.1f} LUFS 不在 [{lo}, {hi}]")
        hop = sr // 100
        ev, ea = _env(x, sr, hop), _env(voice, vsr, vsr // 100)
        a_, b_ = np.log(ev + 1e-6), np.log(ea + 1e-6)
        n = min(len(b_), 6000)
        best = max(range(0, min(1500, len(a_) - n)), key=lambda q: float(np.corrcoef(a_[q:q + n], b_[:n])[0, 1]) if len(a_) >= q + n else -1)
        info["offset_s"] = best / 100
        subs = json.loads((ep_dir / "timeline_grid.json").read_text(encoding="utf-8")).get("subtitles") or []
        gaps = [(float(a["end"]), float(b["start"])) for a, b in zip(subs, subs[1:]) if float(b["start"]) - float(a["end"]) > 0.35]
        sp = [(float(s_["start"]), float(s_["end"])) for s_ in subs]
        def seg(arr, rate, a, b, off=0.0):
            return arr[int((a + off) * rate): int((b + off) * rate)]
        pz = np.concatenate([seg(x, sr, a + 0.08, b - 0.08, best / 100) for a, b in gaps if b - a > 0.3] or [np.zeros((1, 2))])
        resid = 10 * np.log10((pz ** 2).mean() + 1e-12) + 3.0
        info["pause_dbfs"] = round(resid, 1)
        if not bgm_off and resid < G["bgmResidLufs"]:
            probs.append(f"成片停顿段只有 {resid:.1f} dBFS（BGM 缺失 / 被静音）")
        dv = []
        for a, b in sp[:: max(1, len(sp) // 40)]:
            u, v = seg(x, sr, a, b, best / 100), seg(voice, vsr, a, b)
            if len(u) > sr // 4 and len(v) > vsr // 4:
                dv.append(10 * np.log10((u ** 2).mean() + 1e-12) - 10 * np.log10((v ** 2).mean() + 1e-12))
        if dv:
            d_ = float(np.median(dv))
            info["voice_delta_db"] = round(d_, 1)
            if abs(d_) > G["voiceGainDb"]:
                probs.append(f"成片人声比配音源 {d_:+.1f} dB（|Δ|>{G['voiceGainDb']}）")
    if not dd and not video:
        return
    gate.add("G-AUDIO", f"草稿 BGM 轨 / 单声道补偿 / 成片响度 · 停顿残差 · 人声增益 {info}", f"{len(probs)}", "0", not probs)
    if probs:
        detail["audio"] = probs


# ───────────── 像素层 ─────────────
def read_video(path, step):
    from PIL import Image
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    vw, vh = [int(x) for x in r.stdout.strip().split(",")[:2]]
    w, h = (SW, SH) if vw >= vh else (SH, int(SH * vh / vw))
    import tempfile
    rr = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    try:
        num, den = (rr.stdout.strip().split(",")[0].split("/") + ["1"])[:2]
        fps = float(num) / float(den)
    except (ValueError, ZeroDivisionError):
        fps = 30.0
    kq = max(1, round(step * fps))
    with tempfile.TemporaryDirectory(prefix="v2gate_") as td:
        # Remotion 自带 ffmpeg 精简版没有 rawvideo / fps 滤镜。P4：旧版 "-r 输出抽帧" 会在开头重复一帧、整体错位半拍（2s 采样对的不是同一时刻），
        # 改为全帧解码成小图 JPG，再按帧号精确取每 step 秒一帧
        p = subprocess.run([FFMPEG, "-v", "error", "-i", str(path), "-an", "-vf", f"scale={w}:{h}", "-q:v", "3", str(Path(td) / "%06d.jpg")], capture_output=True)
        if p.returncode:
            raise SystemExit(f"[frame_gate] ffmpeg 失败: {p.stderr[:300]}")
        out = []
        for f in sorted(Path(td).glob("*.jpg"))[::kq]:
            with Image.open(f) as im:
                out.append(im.convert("L").copy())
    return out, (vw, vh)


def safe_crop(im, A):
    w, h = im.size
    x0, y0 = int(A["safe"]["x"] / A["w"] * w), int(A["safe"]["y"] / A["h"] * h)
    x1, y1 = int((A["safe"]["x"] + A["safe"]["w"]) / A["w"] * w), int((A["safe"]["y"] + A["safe"]["h"]) / A["h"] * h)
    return im.crop((x0, y0, x1, y1))


def cells(im, n=12):
    from PIL import ImageStat
    w, h = im.size
    cw, ch = w / n, h / max(1, round(n * h / w))
    rows = max(1, round(n * h / w))
    return [[ImageStat.Stat(im.crop((int(x * cw), int(y * ch), int((x + 1) * cw), int((y + 1) * ch)))).stddev[0] >= 6 for x in range(n)] for y in range(rows)], rows


def pixel_gates(frames, A, step, gate, detail, l0_off, video_wh=None):
    from PIL import ImageChops, ImageFilter, ImageStat
    crops = [safe_crop(f, A) for f in frames]
    if len(crops) >= 2:
        diffs = [ImageStat.Stat(ImageChops.difference(a, b)).mean[0] for a, b in zip(crops, crops[1:])]
        run = best = 0
        at = 0
        for i, d in enumerate(diffs):
            run = run + 1 if d < G["stillDiff"] else 0
            if run > best:
                best, at = run, i - run + 1
        gate.add("G-STILL", "安全区最长连续静止", f"{best * step:.1f}s", f"≤{G['stillMaxSec']}s", best * step <= G["stillMaxSec"])
        detail["still_at"] = f"{at * step:.1f}s 起；静止段(>{G['stillMaxSec']}s) {sum(1 for _ in _runs(diffs, G['stillDiff'], G['stillMaxSec'] / step))} 处"
        # G-SHOT（P4）：每 shotStepSec 取一帧，安全区灰度相邻帧差（0~255 均值）的中位数 —— 量"2 秒后画面是不是换了一个镜头"
        kq = max(1, round(G["shotStepSec"] / step))
        sub = crops[::kq]
        if len(sub) >= 2:
            sd = sorted(ImageStat.Stat(ImageChops.difference(a, b)).mean[0] for a, b in zip(sub, sub[1:]))
            smed = (sd[len(sd) // 2] + sd[(len(sd) - 1) // 2]) / 2
            gate.add("G-SHOT", f"{G['shotStepSec']:g}s 采样相邻帧差中位数（{len(sd)} 对）", f"{smed:.1f}", f"≥{G['shotDiffMin']}", smed >= G["shotDiffMin"])
            detail["shot_diffs"] = f"p25 {sd[len(sd) // 4]:.1f} · 中位 {smed:.1f} · p75 {sd[(3 * len(sd)) // 4]:.1f}"
    eds = []
    for c in crops:
        e = c.filter(ImageFilter.FIND_EDGES)
        eds.append(sum(1 for v in e.getdata() if v > 40) / (c.size[0] * c.size[1]))
    me = sum(eds) / max(1, len(eds))
    gate.add("G-DETAIL", "安全区边缘细节密度均值", f"{me:.3f}", f"≥{G['edgeMin']}", me >= G["edgeMin"])
    if l0_off:
        grids = [cells(c) for c in crops]
        rows = grids[0][1]
        const = [[False] * 12 for _ in range(rows)]
        if len(crops) >= 8:  # 全片恒定格（水印 / 暗角 / 固定装饰）剔除
            for y in range(rows):
                for x in range(12):
                    vals = [ImageStat.Stat(c.crop((int(x * c.size[0] / 12), int(y * c.size[1] / rows), int((x + 1) * c.size[0] / 12), int((y + 1) * c.size[1] / rows)))).mean[0] for c in crops]
                    mu = sum(vals) / len(vals)
                    const[y][x] = all(g[0][y][x] for g in grids) and (sum((v - mu) ** 2 for v in vals) / len(vals)) ** 0.5 < 2
        ratios = []
        for g, _ in grids:
            pts = [(x, y) for y in range(rows) for x in range(12) if g[y][x] and not const[y][x]]
            if not pts:
                ratios.append(0.0)
                continue
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            ratios.append((max(xs) - min(xs) + 1) * (max(ys) - min(ys) + 1) / (12 * rows))
        low = sum(1 for r in ratios if r < G["fillMin"]) / max(1, len(ratios))
        gate.add("G-FILL-PX", f"像素主体包围盒 <{G['fillMin']:.0%} 的帧占比（{len(ratios)} 帧）", f"{low:.0%}", f"≤{G['fillMaxShare']:.0%}", low <= G["fillMaxShare"])
        detail["fill_px_median"] = round(sorted(ratios)[len(ratios) // 2], 2) if ratios else None
    if video_wh and video_wh[0] < A["w"]:
        k = video_wh[0] / A["w"]
        gate.add("G-FONT", f"导出 {video_wh[0]}×{video_wh[1]} < 合成 {A['w']}×{A['h']}：有效字号 ×{k:.2f}（{A['minFont']}px → {A['minFont'] * k:.0f}px）", f"×{k:.2f}", "×1.00", False)
    elif video_wh:
        gate.add("G-FONT", f"导出 {video_wh[0]}×{video_wh[1]} = 合成分辨率（有效字号不缩水）", "×1.00", "×1.00", True)


def _runs(diffs, thr, min_len):
    run = 0
    for d in diffs + [thr + 1]:
        if d < thr:
            run += 1
        else:
            if run > min_len:
                yield run
            run = 0


def main():
    ap = argparse.ArgumentParser(description="V2 帧级饱满度 / 动态密度门禁")
    ap.add_argument("--plan")
    ap.add_argument("--video")
    ap.add_argument("--stills")
    ap.add_argument("--aspect", default=None)
    ap.add_argument("--l0-off", action="store_true", help="视频画面没有 L0 素材墙（旧版成片 / 门禁模式渲染）时打开 G-FILL-PX")
    ap.add_argument("--chroma", action="store_true", help="--stills 为 gate:true 绿底渲染时，按非绿像素算真实面积覆盖")
    ap.add_argument("--json", default=None)
    ap.add_argument("--draft", default=None, help="剪映草稿目录（缺省按 config 草稿根 / 期号自动找）；G-AUDIO / G-SUB 查草稿")
    ap.add_argument("--audio", action="store_true", help="--video 同时做成片音频门禁（G-AUDIO 响度 / BGM 残差 / 人声增益）")
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args()
    gate, detail = Gate(), {}
    plan = None
    if a.plan:
        pp = (ROOT / a.plan) if not Path(a.plan).is_absolute() else Path(a.plan)
        plan = json.loads(pp.read_text(encoding="utf-8"))
        plan_gates(plan, pp.parent, gate, detail)
        ep_dir = pp.parent if (pp.parent / "timeline_grid.json").is_file() else ROOT / "work" / plan.get("episode", "")
        dd = find_draft(plan, ep_dir, a.draft)
        sub_gates(plan, dd, gate, detail)
        vpath = ((ROOT / a.video) if not Path(a.video).is_absolute() else Path(a.video)) if (a.video and a.audio) else None
        audio_gates(plan, ep_dir, dd, vpath, gate, detail)
    aspect = a.aspect or (plan or {}).get("aspect") or "16:9"
    A = SPEC["aspects"][aspect]
    if a.video:
        vp = (ROOT / a.video) if not Path(a.video).is_absolute() else Path(a.video)
        frames, wh = read_video(vp, G["sampleSec"])
        l0_off = a.l0_off or (plan is not None and not plan.get("wall"))
        pixel_gates(frames, A, G["sampleSec"], gate, detail, l0_off, wh)
        detail["video_frames"] = len(frames)
    if a.stills:
        from PIL import Image
        fs = sorted(Path(a.stills).glob("*.png"))
        ims = [Image.open(f).convert("L").resize((SW, SH) if A["w"] > A["h"] else (SH, int(SH * A["h"] / A["w"]))) for f in fs]
        g2 = Gate()
        pixel_gates(ims, A, 1.0, g2, detail, True)
        gate.rows += [r for r in g2.rows if r[0] in ("G-FILL-PX", "G-DETAIL")]
        detail["stills"] = len(ims)
        if a.chroma:  # gate:true 渲染背景为纯绿 #00FF00：非绿像素 / 安全区 = L1 实际面积覆盖（像素级，最严口径）
            covs = []
            for fpath in fs:
                with Image.open(fpath) as im:
                    c = safe_crop(im.convert("RGB").resize((384, 216) if A["w"] > A["h"] else (216, int(216 * A["h"] / A["w"]))), A)
                px = c.getdata()
                bg = sum(1 for r_, g_, b_ in px if g_ > 150 and r_ < 110 and b_ < 110 and g_ - max(r_, b_) > 90)
                covs.append(1 - bg / (c.size[0] * c.size[1]))
            low = sum(1 for x in covs if x < G["coverMin"]) / max(1, len(covs))
            gate.add("G-COVER-PX", f"像素面积覆盖 <{G['coverMin']:.0%} 的静帧占比（{len(covs)} 帧）", f"{low:.0%}", f"≤{G['fillMaxShare']:.0%}", low <= G["fillMaxShare"])
            detail["cover_px"] = {Path(x).stem: round(c_, 2) for x, c_ in zip(fs, covs)}
    tag = (plan or {}).get("episode") or Path(a.video or a.stills or "").name
    print(f"[frame_gate] {tag} · {aspect}")
    for gid, desc, val, thr, v in gate.rows:
        print(f"  {v:4s}  {gid:9s} {val:>7s}  阈值 {thr:<6s}  {desc}")
    for k, v in detail.items():
        print(f"  · {k}: {v}")
    nf = len(gate.failed)
    print(f"[frame_gate] {'FAIL' if nf else 'PASS'} · {nf} 项不合格 / {len(gate.rows)} 项")
    if a.json:
        Path(a.json).write_text(json.dumps({"rows": gate.rows, "detail": detail}, ensure_ascii=False, indent=1), encoding="utf-8")
    sys.exit(1 if (a.strict and nf) else 0)


if __name__ == "__main__":
    main()
