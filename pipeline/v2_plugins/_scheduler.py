"""P6-0 点菜调度   pipeline/v2_plugins/_scheduler.py

narrative.json → v2.menu_mode（auto / prefer / only）+ v2.menu_picks：
  [{"plugin": "burst", "seg": "seg_06"},                       # 内置原语钉段
   {"plugin": "card_eruption", "seg": ["seg_06"], "opts": {}},   # 外部插件钉段
   {"plugin": "notes"},                                          # 内置原语点菜（偏好加分）
   {"plugin": "rank_climb"}]                                     # 外部插件点菜（调度加分）
模式：
  auto   —— 未点菜时的默认：内置原语照旧（legacy 偏好序 + climax + monotony），外部插件按 语义分 + 素材密度 + A/B/C 频控 自动升级站点；
  prefer —— 有点菜时的默认：钉段优先（违反频控 / 缺数据时降为备选并写明原因），未钉段的点菜加分，其余同 auto；
  only   —— 只上点了的 B / C 类（未点的 flow / burst 与未点的外部插件一律不上）；A 类内置主菜是常驻底菜不受限。
插件 = "就地升级"：只能接管 meta.slots 里列出的内置原语站点（slots[0] = fallback_prim），站点的降级原语数据原样保留，
插件缺失 / 未注册时前端自动画降级原语。无点菜且无外部插件时本模块对 plan 零改动（回归基线已对拍）。
"""
import json
import sys

from . import load_impls, load_registry
from ._core import FPS, SPEC, SegCtx

PT = SPEC["plugins"]
MODES = ("auto", "prefer", "only")
TIER_RANK = {"hero_fx": 0, "spatial": 1, "narrative": 2}
TIER_ZH = {"narrative": "A 叙事主菜", "spatial": "B 空间穿梭", "hero_fx": "C 王炸大招"}


class Menu:
    def __init__(self, comp, plugins=True):
        self.c = comp
        self.m = sys.modules[type(comp).__module__]  # 编译器模块（content_box / screen_rect / PAD / jround …），避免循环 import
        v2 = comp.nar.get("v2") or {}
        raw = v2.get("menu_picks") or []
        self.reg, notes = load_registry()
        self.entries = {e["id"]: e for e in self.reg.get("plugins") or []}
        self.ext = {k: e for k, e in self.entries.items() if not e.get("builtin")} if plugins else {}
        self.impls, ierrs = load_impls(set(self.ext)) if plugins else ({}, [])
        if not plugins:
            self.entries = {k: e for k, e in self.entries.items() if e.get("builtin")}
            notes.append("--no-plugins：本次不调度任何外部插件")
        self.notes = notes + ierrs
        self.mode = v2.get("menu_mode") or ("prefer" if raw else "auto")
        if self.mode not in MODES:
            comp.errors.append(f"点菜：v2.menu_mode「{self.mode}」无效（auto / prefer / only）")
            self.mode = "prefer"
        self.picks, self.bonus, self.pref_plugins, self.pins = [], {}, {}, {}
        self.ev_override, self.attached, self.rejects = {}, {}, []
        if not isinstance(raw, list):
            comp.errors.append("点菜：v2.menu_picks 必须是数组")
            raw = []
        for i, pk in enumerate(raw):
            pk = {"plugin": pk} if isinstance(pk, str) else (pk if isinstance(pk, dict) else {})
            pid = pk.get("plugin") or pk.get("id")
            segs = pk.get("seg")
            segs = [segs] if isinstance(segs, str) else [s for s in (segs or []) if isinstance(s, str)]
            it = {"i": i, "id": pid, "segs": segs, "opts": pk.get("opts") or {}, "status": []}
            if pid not in self.entries:
                planned = any(x.get("id") == pid for x in self.reg.get("planned") or [])
                why = "预留槽位，插件还没拷进来" if planned else "registry.json 里没有"
                (comp.errors if self.mode == "only" else comp.warns).append(f"点菜 #{i + 1}：动效「{pid}」不可用（{why}）→ 忽略")
                it["status"].append(f"不可用（{why}），忽略")
                it["bad"] = True
            self.picks.append(it)
        if self.mode == "auto" and self.picks:
            comp.warns.append("点菜：menu_mode=auto —— menu_picks 只记录、不生效（要生效请用 prefer / only）")
        for n in self.notes:
            comp.warns.append(f"插件：{n}")

    # ── 工具 ──
    def btier(self, prim):
        return (self.entries.get(prim) or {}).get("tier", "narrative")

    def eff_tier(self, st):
        pl = st.get("plugin")
        return pl["tier"] if pl else self.btier(st["prim"])

    def _tier_why(self, tier, f0, others):
        cfg = PT["tiers"].get(tier) or {}
        if cfg.get("maxPer") and len(others) + 1 > cfg["maxPer"]:
            return f"{TIER_ZH[tier]} 单期已有 {len(others)} 次（上限 {cfg['maxPer']}）"
        cd = cfg.get("cooldownSec") or 0
        near = [o for o in others if abs(o - f0) / FPS < cd]
        if cd and near:
            return f"{TIER_ZH[tier]} 冷却 ≥{cd}s：距 {min(abs(o - f0) for o in near) / FPS:.1f}s 处已有同层动效"
        return None

    # ── 阶段 1：选原语之前（钉段 / 偏好 / only 过滤） ──
    def pre(self, pre):
        if self.mode == "auto" or not self.picks:
            return
        C, CL = self.c, SPEC["climax"]
        idx = {p["seg"]["seg_id"]: k for k, p in enumerate(pre)}
        cand = []
        for pk in self.picks:
            if pk.get("bad"):
                continue
            e = self.entries[pk["id"]]
            if not pk["segs"]:
                if e.get("builtin"):
                    self.bonus[pk["id"]] = PT["menu"]["pickBonus"]
                    pk["status"].append(f"偏好加分 −{PT['menu']['pickBonus']} 名次")
                else:
                    self.pref_plugins[pk["id"]] = pk
                continue
            for sid in pk["segs"]:
                k = idx.get(sid)
                if k is None:
                    pk["status"].append(f"{sid} 不存在")
                    C.warns.append(f"点菜 #{pk['i'] + 1} {pk['id']}：钉段 {sid} 不存在")
                    continue
                slots = [pk["id"]] if e.get("builtin") else list(e.get("slots") or [])
                nat = pre[k]["order"][0] if pre[k]["order"] else None  # 优先保留本段原本的原语（叙事稿声明 / 偏好序第一）
                slot = nat if (nat in slots and nat in pre[k]["C"]) else next((s for s in slots if s in pre[k]["C"]), None)
                if not slot:
                    pk["status"].append(f"{sid} 缺 {'/'.join(slots)} 所需数据 → 未钉")
                    C.warns.append(f"点菜 #{pk['i'] + 1} {pk['id']}：{sid} 缺少 {'/'.join(slots)} 需要的数据（见 narrative_spec V2 段）→ 降为备选")
                    continue
                cand.append((pre[k]["f0"], pk["i"], k, pk, slot))
        expl = {k: p["order"][0] for k, p in enumerate(pre) if p["explicit"] and p["order"]}
        acc = []
        for f0, _i, k, pk, slot in sorted(cand, key=lambda x: (x[0], x[1])):
            sid = pre[k]["seg"]["seg_id"]
            if k in self.pins:
                pk["status"].append(f"{sid} 已被「{self.pins[k][0]['id']}」钉住 → 未钉")
                continue
            tier = self.entries[pk["id"]]["tier"]
            why = None
            if slot in CL["prims"]:  # legacy 高潮规则（gates 会复核，这里先挡掉必然报错的钉段）
                same = [j for j, s in expl.items() if j != k and s == slot] + [j for j, s, _t in acc if s == slot]
                allc = [pre[j]["f0"] for j, s in expl.items() if j != k and s in CL["prims"]] + [pre[j]["f0"] for j, s, _t in acc if s in CL["prims"]]
                if len(same) + 1 > CL["maxPer"]:
                    why = f"高潮原语 {slot} 单期已满 {CL['maxPer']} 次"
                elif any(abs(o - f0) / FPS < CL["minGapSec"] for o in allc):
                    why = f"距另一处高潮 < {CL['minGapSec']}s"
            if not why:
                others = [pre[j]["f0"] for j, s in expl.items() if j != k and self.btier(s) == tier] + [pre[j]["f0"] for j, _s, t in acc if t == tier]
                why = self._tier_why(tier, f0, others)
            if why:
                pk["status"].append(f"{sid} 降为备选：{why}")
                C.warns.append(f"点菜 #{pk['i'] + 1} {pk['id']}：钉 {sid} 违反频控（{why}）→ 降为备选")
                continue
            acc.append((k, slot, tier))
            self.pins[k] = (pk, slot)
        for k, (pk, slot) in self.pins.items():
            p = pre[k]
            if p["explicit"] and p["order"] and p["order"][0] != slot:
                C.warns.append(f"点菜：{p['seg']['seg_id']} 叙事稿声明 prim={p['order'][0]}，被点菜钉段改为 {slot}（{pk['id']}）")
            p["order"], p["explicit"], p["menu"] = [slot], True, "pin"
            if not self.entries[pk["id"]].get("builtin"):
                p["menu_plugin"] = pk
            pk["status"].append(f"钉 {p['seg']['seg_id']} → {slot}")
        if self.pins:
            self._guard_climax(pre)
        if self.mode == "only":
            self._only(pre)

    def _guard_climax(self, pre):
        """有钉段时：非声明站不许再选会与钉段 / 声明高潮相撞的 burst / flow（否则 gates 必然报 climax ERROR）"""
        CL = SPEC["climax"]
        ex = [(p["f0"], p["order"][0]) for p in pre if p["explicit"] and p["order"] and p["order"][0] in CL["prims"]]
        for p in pre:
            if p["explicit"]:
                continue
            p["order"] = [c for c in p["order"] if not (c in CL["prims"] and (sum(1 for _f, s in ex if s == c) >= CL["maxPer"] or any(abs(f - p["f0"]) / FPS < CL["minGapSec"] for f, _s in ex)))]

    def _only(self, pre):
        picked = {pk["id"] for pk in self.picks if not pk.get("bad")}
        banned = {b for b, e in self.entries.items() if e.get("builtin") and e.get("tier") in ("spatial", "hero_fx") and b not in picked}
        for p in pre:
            if p.get("menu") == "pin" or not p["order"]:
                continue
            if p["explicit"] and p["order"][0] in banned:
                tier = p["tier"]
                full = [c for c in self.c.PREF.get(tier, self.c.PREF["B"]) if c in p["C"]] + [c for c in p["C"] if c not in self.c.PREF.get(tier, [])]
                p["order"], p["explicit"] = [c for c in full if c not in banned] or full, False
                self.c.warns.append(f"点菜 only：{p['seg']['seg_id']} 叙事稿声明的 {', '.join(sorted(banned & set(full)))} 不在点菜池 → 改由偏好序自动选")
            elif not p["explicit"]:
                p["order"] = [c for c in p["order"] if c not in banned] or p["order"]

    def force_rhythm(self, p, rh_force):
        """钉段到外部插件的站点：返回插件可接受的节奏候选（reveal 优先；solo 只作节奏分类，不生成 solo 子画面）；
        原语本身的固定节奏已在 rhythm_ok 里 / 非钉段 → None（编译器照常分配，零回归）"""
        pk = p.get("menu_plugin")
        e = self.ext.get(pk["id"]) if pk else None
        if not e:
            return None
        ok = list(e.get("rhythm_ok") or ["reveal"])
        nat = rh_force.get(p["prim"])
        if nat and nat in ok:
            return None
        return [r for r in ("reveal", "solo") if r in ok] or ok[:1]

    # ── 阶段 2：站点建好之后（外部插件就地升级） ──
    def _imgs(self, d):
        out, seen = [], set()
        for im in list(d.get("imgs") or []) + [x for x in (d.get("img"), d.get("exhibit")) if isinstance(x, dict)]:
            if im.get("src") and im["src"] not in seen:
                seen.add(im["src"])
                out.append({k: im[k] for k in ("src", "size", "dark", "file") if k in im})
        return out

    def box(self, st, stage="content"):
        m, A = self.m, self.c.A
        w, h = m.content_box(A, True, False if stage == "fullbleed" else bool(m.exh_active(st)))
        P = m.PAD
        rmax = (A["zone"]["x"] - SPEC["shot"]["zoneMargin"] - A["safe"]["x"] - P) if A.get("zone") else st["rect"]["w"] - P
        if stage == "station":
            return (-P, -P, min(st["rect"]["w"], rmax + P), st["rect"]["h"])
        return (0.0, 0.0, min(w, rmax), h)

    def ctx(self, k, st, p, e, pk=None, by="auto"):
        T = p["T"]
        t1 = st["t1"] if k else 6
        cx = {"id": p["seg"]["seg_id"], "T": T, "t1": t1, "f1": st["f1"]}
        jr = self.m.jround
        lines = [{"text": ln.get("text", ""), "f0": jr(float(ln["start"]) * FPS), "f1": jr(float(ln["end"]) * FPS)} for ln in T.lines]
        return SegCtx(
            seg_id=p["seg"]["seg_id"], k=k, station_id=st["id"], tier=p["tier"], title=st.get("title") or "", kicker=st.get("kicker") or "",
            sub=st.get("sub") or "", text=T.text, lines=lines, f0=st["f0"], t1=t1, f1=st["f1"], prim=st["prim"], d=json.loads(json.dumps(st["d"])),
            imgs=self._imgs(st["d"]), unit=p.get("u") or {}, aspect=self.c.aspect, A=self.c.A, box=self.box(st, e.get("stage") or "content"),
            world=self.c.world, opts=dict((pk or {}).get("opts") or {}), by=by,
            cue=lambda cue, fb=None, _cx=cx, _pid=e["id"]: self.c.frame_for(_cx, cue, t1 + 6 if fb is None else fb, f"plugin:{_pid}", False),
            image=self._image)

    def _image(self, name):
        im = self.c.image(name) if isinstance(name, str) and name else None
        return {k: im[k] for k in ("src", "size", "dark", "file") if k in im} if im else None

    def _static_why(self, st, e, c):
        ok_r = e.get("rhythm_ok") or ["reveal"]
        if st.get("rhythm") == "solo" and st["d"].get("solo"):
            return "本站是 solo 子画面快切节奏（插件不接管）"
        if st.get("rhythm") not in ok_r:
            return f"节奏 {st.get('rhythm')} 不在 rhythm_ok {ok_r}"
        du = e.get("duration") or {}
        if du.get("min_sec") and c.dur_sec < du["min_sec"]:
            return f"站点 {c.dur_sec:.1f}s < 最短 {du['min_sec']}s"
        if du.get("max_sec") and c.dur_sec > du["max_sec"]:
            return f"站点 {c.dur_sec:.1f}s > 最长 {du['max_sec']}s"
        need = (e.get("assets") or {}).get("min_images") or 0
        if len(c.imgs) < need:
            return f"素材 {len(c.imgs)} 张 < 至少 {need} 张"
        return None

    def _dyn_why(self, k, pid, e, stations, total):
        st = stations[k]
        others = [s["f0"] for j, s in enumerate(stations) if j != k and self.eff_tier(s) == e["tier"]]
        why = self._tier_why(e["tier"], st["f0"], others)
        if why:
            return why
        fq = e.get("freq") or {}
        same = [s for j, s in enumerate(stations) if j != k and (s.get("plugin") or {}).get("id") == pid]
        if fq.get("maxPer") and len(same) + 1 > fq["maxPer"]:
            return f"本插件单期上限 {fq['maxPer']} 次"
        if fq.get("cooldownSec") and any(abs(s["f0"] - st["f0"]) / FPS < fq["cooldownSec"] for s in same):
            return f"本插件冷却 {fq['cooldownSec']}s"
        if any(0 <= j < len(stations) and (stations[j].get("plugin") or {}).get("id") == pid for j in (k - 1, k + 1)):
            return "相邻站点不重样"
        if (sum(s["f1"] - s["f0"] for s in same) + st["f1"] - st["f0"]) / total > PT["menu"]["maxShare"]:
            return f"本插件时长占比 > {PT['menu']['maxShare']:.0%}"
        if e.get("renderer") == "webgl":
            mt = SPEC["mount"]
            win = [(s["f0"] - mt["pre"], s["f1"] + mt["post"], (self.ext.get(s["plugin"]["id"]) or {}).get("cost", {}).get("gl_contexts", 1)) for j, s in enumerate(stations) if j != k and s.get("plugin") and (self.ext.get(s["plugin"]["id"]) or {}).get("renderer") == "webgl"]
            me = (st["f0"] - mt["pre"], st["f1"] + mt["post"], (e.get("cost") or {}).get("gl_contexts", 1))
            for a, b, _n in win + [me]:
                live = sum(n for x, y, n in win + [me] if x <= a <= y)
                if a <= me[1] and me[0] <= a and live > PT["gl"]["maxContexts"]:
                    return f"同帧 GLStage 上下文 {live} > {PT['gl']['maxContexts']}"
        return None

    def _attach(self, k, pid, c, stations, by, score):
        e, st, impl = self.ext[pid], stations[k], self.impls.get(pid)
        try:
            d = impl.build(c) if impl else {}
            json.dumps(d, allow_nan=False)
        except Exception as ex:  # noqa: BLE001
            self.c.errors.append(f"{st['id']} 插件 {pid}.build() 失败：{ex}")
            return False
        pl = {"id": pid, "v": e.get("version", "0"), "tier": e["tier"], "d": d or {}, "by": by}
        if c.opts:
            pl["opts"] = c.opts
        if impl:
            for key, fn in (("l1", impl.l1_rects), ("focus", impl.focus), ("text", impl.text_rects)):
                r = fn(d, c)
                if r is not None:
                    pl[key] = [list(x) for x in r]
            if pl.get("l1") and not st["f0"]:  # 首站 SegCtx.t1 = 6（cue 下限），上屏帧按真实到站帧 0 记
                pl["l1"] = [x[:4] + [0 if x[4] == c.t1 else x[4]] + x[5:] for x in pl["l1"]]
            ex = impl.exposure(d, c)
            if ex is not None:
                pl["expo"] = [[str(x[0]), int(x[1]), int(x[2])] + (["focus"] if len(x) > 3 and x[3] == "focus" else []) for x in ex]  # P6-A：第 4 项 "focus" = 点名聚光窗口
            ev = impl.events(d, c)
            if ev is not None:
                self.ev_override[st["id"]] = (ev, impl.impacts(d, c) or [])
        pl.setdefault("focus", [])
        st["plugin"] = pl
        if e.get("stage") == "fullbleed":
            st["d"].pop("exhibit", None)
        self.attached[k] = (pid, by, score)
        return True

    def post(self, stations, pre):
        if not self.ext:
            for k, (pk, _slot) in self.pins.items():
                if not self.entries[pk["id"]].get("builtin"):
                    pk["status"].append("插件未注册 → 降级原语")
            return
        total = max(1, stations[-1]["f1"])
        for k, (pk, _slot) in sorted(self.pins.items()):
            e = self.ext.get(pk["id"])
            if not e:
                continue
            st = stations[k]
            c = self.ctx(k, st, pre[k], e, pk, "pin")
            why = self._static_why(st, e, c) or self._dyn_why(k, pk["id"], e, stations, total)
            if why and pre[k].get("menu_rhythm_block") and why.startswith("节奏"):
                why = pre[k]["menu_rhythm_block"]
            elif why and why.startswith("节奏") and st["prim"] == "verdict" and st["d"].get("solo"):
                why = f"{why}（verdict 本画幅放不下整站，已自动改 solo 逐条满屏）"
            sc = None if why else (self.impls[pk["id"]].eligible(c) if pk["id"] in self.impls else 0.5)
            if not why and sc is None:
                why = "eligible() 判定本站不适用"
            if why:
                pk["status"].append(f"{st['seg']} 未上片：{why}（画降级原语 {st['prim']}）")
                self.c.warns.append(f"点菜 #{pk['i'] + 1} {pk['id']}：{st['seg']} 未上片（{why}）→ 降级原语 {st['prim']}")
                continue
            if self._attach(k, pk["id"], c, stations, "pin", sc):
                pk["status"].append(f"上片 {st['id']}（{st['seg']}）")
        cands = []
        for k, st in enumerate(stations):
            if st.get("plugin"):
                continue
            for pid, e in self.ext.items():
                if st["prim"] not in (e.get("slots") or []):
                    continue
                pk = self.pref_plugins.get(pid)
                if self.mode == "only" and not pk:
                    continue
                c = self.ctx(k, st, pre[k], e, pk, "pick" if pk else "auto")
                why = self._static_why(st, e, c)
                if why:
                    self.rejects.append(f"{st['id']} {pid}：{why}")
                    continue
                sc = self.impls[pid].eligible(c) if pid in self.impls else 0.5
                if sc is None:
                    if pk:
                        self.rejects.append(f"{st['id']} {pid}：本段内容或素材条件不满足")
                    continue
                sc = float(sc) + (PT["menu"]["pickBonus"] if pk else 0.0)
                if sc < e.get("min_score", PT["menu"]["minScore"]):
                    continue
                cands.append((0 if pk else 1, TIER_RANK.get(e["tier"], 3), -sc, st["f0"], k, pid, c))
        for _pk, _r, nsc, _f0, k, pid, c in sorted(cands, key=lambda x: x[:6]):
            if stations[k].get("plugin"):
                continue
            why = self._dyn_why(k, pid, self.ext[pid], stations, total)
            if why:
                self.rejects.append(f"{stations[k]['id']} {pid}：{why}")
                continue
            if self._attach(k, pid, c, stations, c.by, -nsc) and pid in self.pref_plugins:
                self.pref_plugins[pid]["status"].append(f"上片 {stations[k]['id']}（{stations[k]['seg']}）")
        for pid, pk in self.pref_plugins.items():
            if not any(v[0] == pid for v in self.attached.values()):
                e = self.ext.get(pid) or {}
                zh = e.get("name_zh") or pid
                whys = [r.split("：", 1)[1] for r in self.rejects if f" {pid}：" in r]
                top_why = "；".join(list(dict.fromkeys(whys))[:2]) if whys else f"本期没有匹配段落（需要 {'/'.join(e.get('slots') or [])}）"
                pk["status"].append(f"未上片：{top_why}")
                self.c.warns.append(f"点菜提醒：你点了「{zh}({pid})」但本期未上片（{top_why}）")

    def annotate(self, plan):
        if any(s.get("plugin") for s in plan["stations"]):
            plan["pluginsV"] = 1
        if self.picks:
            plan["menu"] = {"mode": self.mode, "picks": [{k: v for k, v in (("plugin", p["id"]), ("seg", p["segs"] or None), ("opts", p["opts"] or None)) if v} for p in self.picks]}

    # ── 门禁 ──
    def gates(self, plan):
        self._tier_summary(plan)
        st = plan["stations"]
        A = self.c.A
        for k, s in enumerate(st):
            pl = s.get("plugin")
            if not pl:
                continue
            e = self.ext.get(pl["id"])
            if not e:
                self.c.errors.append(f"{s['id']}: 插件 {pl['id']} 未注册（registry.json）")
                continue
            if s["prim"] not in (e.get("slots") or []):
                self.c.errors.append(f"{s['id']}: 插件 {pl['id']} 不能接管 {s['prim']}（slots {e.get('slots')}）")
            if pl["id"] == "card_eruption":
                fd = (pl.get("d") or {}).get("flipDoneAt")
                if isinstance(fd, (int, float)) and s["f1"] - fd > int(2.5 * FPS):
                    self.c.warns.append(f"{s['id']}: card_eruption 翻面定格后空悬 {(s['f1'] - fd) / FPS:.1f}s（>2.5s，建议将金句后新内容拆段或换用其他原语）")
            why = self._dyn_why(k, pl["id"], e, st, max(1, plan["durationInFrames"])) if pl.get("by") != "pin" else None
            if why and "相邻" not in why:
                self.c.errors.append(f"{s['id']}: 插件 {pl['id']} 频控 / GL 预算违规：{why}")
            bx = self.box(s, e.get("stage") or "content")
            for r in pl.get("l1") or []:
                if r[0] < bx[0] - 0.5 or r[1] < bx[1] - 0.5 or r[0] + r[2] > bx[0] + bx[2] + 0.5 or r[1] + r[3] > bx[1] + bx[3] + 0.5:
                    self.c.errors.append(f"{s['id']}: 插件 {pl['id']} 的 L1 矩形 {[round(v) for v in r[:4]]} 超出可绘制区 {[round(v) for v in bx]}（会被宿主硬裁切）")
                    break
            Z = A.get("zone")
            if Z and pl.get("l1"):
                lim = Z["x"] - SPEC["shot"]["zoneMargin"]
                pels, _foci = self.m.plugin_els(s, A)
                for f in range(s["t1"], s["f1"], 2):
                    hit = None
                    for r, fon in pels:
                        if f < fon:
                            continue
                        sr = self.m.screen_rect(st, k, tuple(r), f, A)
                        if sr and sr[0] + sr[2] > lim + 0.5:
                            hit = (f, sr[0] + sr[2])
                            break
                    if hit:
                        self.c.errors.append(f"{s['id']}: 插件 {pl['id']} 第 {hit[0]} 帧右缘 {hit[1]:.0f} > {lim}（9:16 交互区红线）")
                        break


    def _tier_summary(self, plan):
        st, total = plan["stations"], max(1, plan["durationInFrames"])
        lines = []
        for tier in ("narrative", "spatial", "hero_fx"):
            items = [s for s in st if self.eff_tier(s) == tier]
            cfg = PT["tiers"][tier]
            share = sum(s["f1"] - s["f0"] for s in items) / total
            gaps = [(b["f0"] - a["f0"]) / FPS for a, b in zip(items, items[1:])]
            rng = cfg.get("range") or [0, 0]
            line = f"- {cfg['label']}：{len(items)} 站 · 占时 {share:.0%}"
            if tier != "narrative":
                line += f" · 建议 {rng[0]}–{rng[1]} 次、间隔 ≥{cfg['cooldownSec']}s · 实测最小间隔 {min(gaps):.1f}s" if gaps else f" · 建议 {rng[0]}–{rng[1]} 次、间隔 ≥{cfg['cooldownSec']}s"
                lg = [f"{b['id']} {b['prim']} 距上一个 {g:.1f}s" for (a, b), g in zip(zip(items, items[1:]), gaps) if g < cfg["cooldownSec"] and not (a.get("plugin") or b.get("plugin"))]
                if lg:
                    lvl = "WARN" if PT.get("builtinTierCheck") == "warn" else "提示"
                    line += f" · {lvl}（内置原语沿用 legacy climax 规则 maxPer {SPEC['climax']['maxPer']} / ≥{SPEC['climax']['minGapSec']}s，不回溯）：{'；'.join(lg)}"
                    if lvl == "WARN":
                        self.c.warns.append(f"层级频控：{cfg['label']} {'；'.join(lg)}")
            else:
                line += f"（目标 ~{cfg.get('share', 0.6):.0%}）"
            lines.append(line)
        self.tier_lines = lines

    # ── 报告 ──
    def report_lines(self, plan):
        st, total = plan["stations"], max(1, plan["durationInFrames"])
        out = ["## 点菜调度（P6-0）", ""]
        out.append(f"- 模式 **{self.mode}** · 点菜 {len(self.picks)} 项 · 已注册外部插件 {len(self.ext)} 个{('（' + ', '.join(sorted(self.ext)) + '）') if self.ext else ''} · 插件上片 {len(self.attached)} 站")
        for p in self.picks:
            e = self.entries.get(p["id"]) or {}
            out.append(f"  - #{p['i'] + 1} `{p['id']}`（{TIER_ZH.get(e.get('tier'), '?')}{' · 内置' if e.get('builtin') else ''}）{' 钉 ' + ','.join(p['segs']) if p['segs'] else ''}：{'；'.join(p['status']) or '—'}")
        for k, (pid, by, sc) in sorted(self.attached.items()):
            out.append(f"  - 插件站 {st[k]['id']}（{st[k]['seg']} · 降级 {st[k]['prim']}）→ `{pid}` · {by} · 分 {sc:.2f}")
        out += getattr(self, "tier_lines", [])
        if self.rejects:
            out.append("- 插件拒配：")
            out += [f"  - {r}" for r in self.rejects[:40]]
        out.append("")
        return out
