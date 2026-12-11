"""prompt_typer —— AI 提示词 3D 打字机（P6-A · A 类 · 接管 verdict / notes）：编译器侧

要敲的文字（优先级）：units[i].plugin.prompt_typer.text（整句，cue = 原话）> verdict.items（每条按自己的口播 cue 开敲）
> notes.items（「标签：数值」）。verdict 的印章 = 发送后落下的回复卡。
版式全部在这里算好（与前端零重复）：输入框宽 = 内容盒 74% / 90% / 88%（16:9 / 9:16 / 3:4），字号从 h2 往下找到能在
3 / 5 / 4 行内放下的最大值（下限 max(minFont, 0.9·body)），中文按 vlen 贪心折行、行首避头点。
"""
from v2_plugins import BasePlugin, SegCtx

PUNCT = set("，。！？、；：,.!?;:）》」』")
RATIO = {"16:9": 0.74, "9:16": 0.9, "3:4": 0.88}
MAXL = {"16:9": 3, "9:16": 5, "3:4": 4}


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


def wrap(text, width_units):
    """中文按 vlen 贪心折行；标点不许落在行首（挤回上一行）"""
    out, cur = [], ""
    for ch in text:
        if cur and vlen(cur + ch) > width_units and ch not in PUNCT:
            out.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        out.append(cur)
    return out


class Plugin(BasePlugin):
    ID = "prompt_typer"

    def _texts(self, c):
        ov = ((c.unit.get("plugin") or {}).get("prompt_typer") or {}).get("text")
        if isinstance(ov, str) and ov.strip():
            return [(c.cue(ov, c.t1 + 8), ov.strip())]
        if c.prim == "verdict":
            return [(int(it["f"]), it["text"].strip()) for it in (c.d.get("items") or [])[:3] if it.get("text")]
        out = []
        for it in (c.d.get("items") or [])[:4]:
            lab, val = (it.get("label") or "").strip(), (it.get("value") or "").strip()
            if val:
                out.append((int(it["f"]), f"{lab}：{val}" if lab and lab != val else val))
        return out

    def eligible(self, c: SegCtx):
        if not self._texts(c):
            return None
        if c.prim == "verdict":
            return 0.66 + (0.08 if c.d.get("stamp") else 0.0)
        return 0.42  # notes 默认交给数字碑 / 标尺，只在钉段时上

    def build(self, c: SegCtx):
        A = c.A
        T = A["type"]
        _bx, _by, bw, bh = c.box
        top = head_h(A) + 24
        cw = round(bw * RATIO.get(c.aspect, 0.8), 1)
        maxl = MAXL.get(c.aspect, 4)
        texts = self._texts(c)
        fmin = max(A["minFont"], jround(T["body"] * 0.9))
        stamp = c.d.get("stamp") if c.prim == "verdict" else None
        rfs = max(A["minFont"], jround(T["h2"] * 0.8))
        reply_h = (22 + jround(rfs * 1.9)) if (stamp and stamp.get("text")) else 0
        avail = bh - top
        chip = jround(T["label"] * 2.0)

        def lay(f_):
            px = jround(f_ * 0.9)
            ls = [(i, ln) for i, (_f, t) in enumerate(texts) for ln in wrap(t, (cw - 2 * px) / f_)]
            lh_ = jround(f_ * 1.45)
            bar_ = max(jround(f_ * 1.25), jround(T["label"] * 1.6))
            return ls, px, lh_, bar_, chip + len(ls) * lh_ + round(bar_ * 1.44) + 12

        fs = None
        for f_ in range(int(T["h2"]), fmin - 1, -2):  # 最大字号：行数 ≤ maxl 且整块（含回复卡）放得进可用高
            ls, px, lh, bar, ch = lay(f_)
            if len(ls) <= maxl and ch + reply_h <= avail:
                fs, lines = f_, ls
                break
        if fs is None:  # 最小字号仍放不下：按高度截行，末行加省略号（门禁 WARN）
            fs = fmin
            ls, px, lh, bar, ch = lay(fs)
            keep = max(1, int((avail - reply_h - (ch - len(ls) * lh)) // lh))
            if keep < len(ls):
                i_, t_ = ls[keep - 1]
                ls = ls[: keep - 1] + [(i_, t_[:-1] + "…")]
            lines = ls
            ch = chip + len(lines) * lh + round(bar * 1.44) + 12
        padx = px
        # 每段开敲帧 / 每字帧数：在下一段开口前敲完，且段与段不重叠
        segs, last_end = [], c.t1 + 4
        for i, (f_, t) in enumerate(texts):
            n = max(1, len(t))
            start = max(int(f_), int(last_end) + 2)
            nxt = int(texts[i + 1][0]) if i + 1 < len(texts) else c.f1 - 54  # 末段在离站过场（f1 − lead）前留出发送 + 回复的时间
            fpc = min(3.0, max(1.0, (max(nxt, start + n) - start) * 0.85 / n))
            segs.append({"f": start, "fpc": round(fpc, 3), "n": n})
            last_end = start + n * fpc
        send = int(stamp["f"]) if stamp else int(last_end + 10)
        send = int(min(max(send, last_end + 4), c.f1 - 44))  # 回复卡（send + 8）在过场前至少完整停留 ~18 帧
        reply = None
        bh_ = ch
        if stamp and stamp.get("text"):
            rw = min(cw, round(vlen(stamp["text"]) * rfs * 1.02 + rfs * 2.6, 1))
            rh = jround(rfs * 1.9)
            bh_ = ch + 22 + rh
            reply = {"f": send + 8, "text": stamp["text"], "fs": rfs, "rect": [0, 0, rw, rh]}
        y0 = top + max(0.0, (bh - top - bh_) * 0.42)
        x0 = round((bw - cw) / 2, 1)
        if reply:
            reply["rect"] = [x0, round(y0 + ch + 22, 1), reply["rect"][2], reply["rect"][3]]
        offs, cnt = [], {}
        for i, ln in lines:
            offs.append({"seg": i, "off": cnt.get(i, 0), "text": ln})
            cnt[i] = cnt.get(i, 0) + len(ln)
        ry_end = 6.0 if c.aspect == "9:16" else 10.5
        label = c.kicker or ("AI · 结论" if c.prim == "verdict" else "AI · 要点")
        return {
            "card": [x0, round(y0, 1), cw, ch], "fs": fs, "lh": lh, "padX": padx, "chipH": chip, "barH": bar, "label": label,
            "segs": segs, "lines": offs, "sendAt": send, "reply": reply, "tilt": [9.2, 0.0, -2.2, ry_end], "tiltEnd": send,
        }

    def l1_rects(self, d, c: SegCtx):
        bx, by = c.box[0], c.box[1]
        x, y, w, h = d["card"]
        out = [head_rect(c), [bx + x, by + y, w, h, c.t1]]
        if d["reply"]:
            rx, ry, rw, rh = d["reply"]["rect"]
            out.append([bx + rx, by + ry, rw, rh, d["reply"]["f"]])
        return out

    def events(self, d, c: SegCtx):
        ev = [{"f": sg["f"], "slot": "mech_tick", "w": 0.7, "pr": 1} for sg in d["segs"]]
        ev.append({"f": d["sendAt"], "slot": "tech_pulse", "v": "reveal", "pr": 2})
        if d["reply"]:
            ev.append({"f": d["reply"]["f"], "slot": "stamp_slam", "pr": 3})
        return ev

    def impacts(self, d, c: SegCtx):
        return [d["reply"]["f"]] if d["reply"] else []
