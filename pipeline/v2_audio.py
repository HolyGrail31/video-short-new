"""V2 声学引擎   pipeline/v2_audio.py（P5-A）

纯 numpy DSP（Remotion 自带 ffmpeg 没有 equalizer / afade / alimiter / silenceremove / ebur128），ffmpeg 只做解码 / loudnorm 复核 / 编码。
- 音效库  `--build-lib`：assets/sfx/短效音/*.wav（原件保留不删）→ 裁首尾静音（峰值 -40dB，两端 5ms 余弦淡变）→ -18 LUFS（BS.1770 K 加权 + 门控）
          → 4× 过采样真峰值 ≤ -3 dBTP（只降增益不加限幅，保瞬态）→ assets/sfx/lib/；164.wav 真实噪声段派生 paper_flip / marker_wipe；
          写 assets/sfx/sfx_map.json（8 槽位 → 主选 / 备选 / 变体 / 增益 / hit_ms / 派生来源，可手改）；旧 assets/sfx/*.wav → _legacy_backup/，
          短效音/BGM.mp3 → assets/bgm/BGM.mp3。
- sfx_schedule()：v2_plan.sfx（f / slot / v 变体 / w 权重）→ 文件、起点（事件帧 − hit_ms，让峰值对准事件）、线性音量；同文件 noRepeatSec 内换备选，
          flash_snap 限频（超频降级为低音量 mech_tick）；assign_lanes() 把重叠音效分到 ≤3 条轨。
- select_bgm()：① 当期根目录文件名含 bgm 的音频（排除 voiceover* / myvideo* / _v2_*）→ ② assets/bgm/<频道>/ → ③ assets/bgm/BGM.mp3；
          narrative.json → v2.bgm = false / 文件名，或 build_capcut_draft.py --no-bgm 关闭。
- render_bgm()：人声避让 EQ（1~3kHz −5dB）→ −16 LUFS / −1.5 dBTP → 2s 等功率交叉循环铺满正片 → 动态包络（开场 5s 与停顿 −12dB ≈ −28 LUFS、
          正常讲解 −17dB ≈ −33 LUFS、impacts 冲击 −23dB ≈ −39 LUFS，0.8s 淡入 / 1.5s 淡出）→ work/<期号>/_v2_bgm_ducked.wav（剪映里 0dB 直挂，不写关键帧）。
- `--mix`：音画预览混音（原配音只读偏移截取 + 音效 + BGM），不改原 WAV。
"""
import argparse
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
SPEC = json.loads((ROOT / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
AU = SPEC["audio"]
SFX = ROOT / "assets" / "sfx"
SRC = SFX / "短效音"
LIB = SFX / "lib"
MAP = SFX / "sfx_map.json"
BGM_DIR = ROOT / "assets" / "bgm"
BIN = ROOT / "studio" / "node_modules" / "@remotion" / "compositor-win32-x64-msvc"
FFMPEG = str(BIN / "ffmpeg.exe") if (BIN / "ffmpeg.exe").is_file() else "ffmpeg"
SR = 44100
AUDIO_EXT = (".wav", ".mp3", ".m4a", ".flac", ".aac", ".ogg")


# ───────────── I/O ─────────────
def read_wav(p):
    """自解析 RIFF（支持 WAVE_FORMAT_EXTENSIBLE、16/24/32-bit 整型与 32-bit 浮点）→ (float64 [n, 2], sr)"""
    b = Path(p).read_bytes()
    i, fmt, data = 12, None, None
    while i + 8 <= len(b):
        cid, sz = b[i:i + 4], struct.unpack("<I", b[i + 4:i + 8])[0]
        if cid == b"fmt ":
            tag, ch, sr, _, _, bits = struct.unpack("<HHIIHH", b[i + 8:i + 24])
            if tag == 0xFFFE and sz >= 40:
                tag = struct.unpack("<H", b[i + 32:i + 34])[0]
            fmt = (tag, ch, sr, bits)
        elif cid == b"data":
            data = b[i + 8:i + 8 + sz]
        i += 8 + sz + (sz & 1)
    tag, ch, sr, bits = fmt
    if tag == 3:
        x = np.frombuffer(data[: len(data) // 4 * 4], np.float32).astype(np.float64)
    elif bits == 24:
        a = np.frombuffer(data[: len(data) // 3 * 3], np.uint8).reshape(-1, 3).astype(np.int32)
        v = a[:, 0] | (a[:, 1] << 8) | (a[:, 2] << 16)
        x = np.where(v >= 1 << 23, v - (1 << 24), v) / float(1 << 23)
    elif bits == 32:
        x = np.frombuffer(data[: len(data) // 4 * 4], np.int32).astype(np.float64) / float(1 << 31)
    else:
        x = np.frombuffer(data[: len(data) // 2 * 2], np.int16).astype(np.float64) / 32768.0
    x = x[: len(x) // ch * ch].reshape(-1, ch)
    if ch == 1:
        x = np.repeat(x, 2, axis=1)
    return x[:, :2], sr


def write_wav(p, x, sr=SR):
    """16-bit PCM 立体声，TPDF 抖动 + 硬截保护"""
    rng = np.random.default_rng(7)
    d = (rng.random(x.shape) - rng.random(x.shape)) / 32768.0
    y = np.clip(np.round((x + d) * 32767.0), -32768, 32767).astype("<i2")
    raw = y.tobytes()
    hdr = b"RIFF" + struct.pack("<I", 36 + len(raw)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 2, sr, sr * 4, 4, 16) + b"data" + struct.pack("<I", len(raw))
    Path(p).parent.mkdir(parents=True, exist_ok=True)
    Path(p).write_bytes(hdr + raw)


def decode(p, sr=SR):
    p = Path(p)
    if p.suffix.lower() == ".wav":
        try:
            x, s = read_wav(p)
            if s == sr:
                return x
        except Exception:
            pass
    with tempfile.TemporaryDirectory(prefix="v2au_") as td:
        out = Path(td) / "d.wav"
        r = subprocess.run([FFMPEG, "-v", "error", "-y", "-i", str(p), "-vn", "-ac", "2", "-ar", str(sr), "-c:a", "pcm_s16le", "-f", "wav", str(out)], capture_output=True)
        if r.returncode or not out.is_file():
            raise SystemExit(f"[v2_audio] 解码失败 {p}: {r.stderr[:300]}")
        return read_wav(out)[0]


# ───────────── 测量：BS.1770 响度 / 4× 真峰值 ─────────────
def _biquad_mag(b, a, w):
    z = np.exp(-1j * w)
    return np.abs((b[0] + b[1] * z + b[2] * z * z) / (a[0] + a[1] * z + a[2] * z * z))


def _kweight(x, sr):
    """K 加权（高架 +4dB@1.5kHz、高通 38Hz，RBJ 系数按 sr 设计），频域零相位施加"""
    A_ = 10 ** (4.0 / 40)
    w0 = 2 * np.pi * 1500.0 / sr
    al, cw = np.sin(w0) / (2 * (1 / np.sqrt(2))), np.cos(w0)
    sa = 2 * np.sqrt(A_) * al
    sb = [A_ * ((A_ + 1) + (A_ - 1) * cw + sa), -2 * A_ * ((A_ - 1) + (A_ + 1) * cw), A_ * ((A_ + 1) + (A_ - 1) * cw - sa)]
    sa_ = [(A_ + 1) - (A_ - 1) * cw + sa, 2 * ((A_ - 1) - (A_ + 1) * cw), (A_ + 1) - (A_ - 1) * cw - sa]
    w1 = 2 * np.pi * 38.0 / sr
    al1, c1 = np.sin(w1) / (2 * 0.5), np.cos(w1)
    hb, ha = [(1 + c1) / 2, -(1 + c1), (1 + c1) / 2], [1 + al1, -2 * c1, 1 - al1]
    n = len(x)
    w = 2 * np.pi * np.fft.rfftfreq(n)
    H = _biquad_mag(sb, sa_, w) * _biquad_mag(hb, ha, w)
    return np.fft.irfft(np.fft.rfft(x, axis=0) * H[:, None], n=n, axis=0)


def lufs(x, sr=SR):
    """BS.1770-4 积分响度（400ms 块 / 75% 重叠 / −70 绝对门 + −10 相对门）；短于 400ms 按整段均方"""
    if len(x) < 32:
        return -math.inf
    y = _kweight(x, sr) ** 2
    blk, hop = int(0.4 * sr), int(0.1 * sr)
    if len(y) < blk:
        z = y.mean(0).sum()
        return -0.691 + 10 * math.log10(z + 1e-20)
    cs = np.vstack([np.zeros((1, 2)), np.cumsum(y, axis=0)])
    idx = np.arange(0, len(y) - blk + 1, hop)
    z = ((cs[idx + blk] - cs[idx]) / blk).sum(1)
    l_ = -0.691 + 10 * np.log10(z + 1e-20)
    g = z[l_ > -70]
    if not len(g):
        return -math.inf
    rel = -0.691 + 10 * math.log10(g.mean()) - 10
    g2 = z[(l_ > -70) & (l_ > rel)]
    return -0.691 + 10 * math.log10(g2.mean())


def true_peak(x, os_=4, chunk=1 << 16):
    pk = 0.0
    n = len(x)
    for s in range(0, n, chunk):
        a, b = max(0, s - 256), min(n, s + chunk + 256)
        seg = x[a:b]
        up = np.fft.irfft(np.fft.rfft(seg, axis=0), n=len(seg) * os_, axis=0) * os_
        core = up[(s - a) * os_: (s - a + min(chunk, n - s)) * os_]
        pk = max(pk, float(np.abs(core).max()) if len(core) else 0.0)
    return 20 * math.log10(pk + 1e-12)


def ff_loudnorm(p):
    """ffmpeg loudnorm 复核（input_i / input_tp）"""
    r = subprocess.run([FFMPEG, "-hide_banner", "-nostats", "-i", str(p), "-vn", "-af", "loudnorm=I=-16:TP=-1.5:print_format=json", "-f", "null", "-"], capture_output=True, text=True, encoding="utf-8", errors="ignore")
    t = r.stderr
    try:
        j = json.loads(t[t.rindex("{"): t.rindex("}") + 1])
        return float(j["input_i"]), float(j["input_tp"])
    except Exception:
        return None, None


# ───────────── DSP ─────────────
def _ss(v):
    v = np.clip(v, 0.0, 1.0)
    return v * v * (3 - 2 * v)


def band_gain(x, sr, curve):
    """频域零相位 EQ：curve(f) → 线性增益"""
    n = len(x)
    f = np.fft.rfftfreq(n, 1 / sr)
    return np.fft.irfft(np.fft.rfft(x, axis=0) * curve(f)[:, None], n=n, axis=0)


def vocal_eq(x, sr=SR):
    """人声中频避让：lo~hi 衰减 db，两侧各半个倍频程余弦过渡"""
    lo, hi, db = AU["bgm"]["eq"]
    o = 0.5

    def c(f):
        lf = np.log2(np.maximum(f, 1.0))
        t = np.minimum(np.clip((lf - np.log2(lo) + o) / o, 0, 1), np.clip((np.log2(hi) + o - lf) / o, 0, 1))
        return 10 ** (db * (0.5 - 0.5 * np.cos(np.pi * t)) / 20)
    return band_gain(x, sr, c)


def bandpass(x, sr, lo, hi, edge=0.35):
    def c(f):
        lf = np.log2(np.maximum(f, 1.0))
        t = np.minimum(np.clip((lf - np.log2(lo) + edge) / edge, 0, 1), np.clip((np.log2(hi) + edge - lf) / edge, 0, 1))
        return 0.5 - 0.5 * np.cos(np.pi * t)
    return band_gain(x, sr, c)


def env_db(x, sr, ms=5):
    hop = max(1, int(sr * ms / 1000))
    n = len(x) // hop
    m = x[: n * hop].mean(1).reshape(n, hop)
    return 20 * np.log10(np.sqrt((m ** 2).mean(1)) + 1e-12), hop


def trim(x, sr, floor_db=40.0, pad_ms=5):
    e, hop = env_db(x, sr)
    act = np.where(e > e.max() - floor_db)[0]
    a, b = max(0, (act[0] - 1) * hop), min(len(x), (act[-1] + 2) * hop)
    y = x[a:b].copy()
    k = max(1, int(sr * pad_ms / 1000))
    w = 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, k))[:, None]
    y[:k] *= w
    y[-k:] *= w[::-1]
    return y


def loop_to(x, n, sr=SR, xf=None):
    """等功率交叉循环（cos/sin，xf 秒）铺满 n 个采样"""
    xf = AU["bgm"]["xfade"] if xf is None else xf
    m, X = len(x), int(xf * sr)
    if m >= n:
        return x[:n].copy()
    out = np.zeros((n, 2))
    t = np.linspace(0, 1, X)[:, None]
    fo, fi = np.cos(np.pi / 2 * t), np.sin(np.pi / 2 * t)
    pos, first = 0, True
    while pos < n:
        seg = x.copy()
        if not first:
            seg[:X] *= fi
        seg[-X:] *= fo
        e = min(n, pos + m)
        out[pos:e] += seg[: e - pos]
        pos += m - X
        first = False
    return out


# ───────────── 音效库 ─────────────
SLOTS = {
    "whoosh_deep": {"files": ["164.wav"], "gain_db": -9, "use": "whip / vwhip 甩镜 · 证物透镜推镜(w0.5) · burst 聚拢"},
    "paper_flip": {"files": ["paper_flip_a.wav", "paper_flip_b.wav"], "gain_db": -10, "use": "page 翻页 · chapter 档案封面到站"},
    "mech_tick": {"files": ["221.wav", "2575.wav"], "gain_db": -10, "use": "notes 数字碑 · contrast 左卡 · solo 超频降级"},
    "stamp_slam": {"files": ["2574.wav", "766.wav"], "variants": {"light": "766.wav"}, "gain_db": -6, "use": "verdict 印章 · reverse 砸屏 · contrast VS · checklist 状态章(light)"},
    "marker_wipe": {"files": ["marker_wipe_a.wav", "marker_wipe_b.wav"], "gain_db": -12, "use": "verdict 涂黑擦除 · 证物荧光笔"},
    "tech_pulse": {"files": ["767.wav", "2039.wav"], "variants": {"reveal": "2039.wav"}, "gain_db": -10, "use": "flow 导管节点（末节点 reveal）· bars 量能管 · diff"},
    "flash_snap": {"files": ["2867.wav", "871.wav"], "variants": {"shine": "871.wav"}, "gain_db": -9, "minGapSec": 4.0, "fallback": "mech_tick", "fallbackW": 0.5, "use": "flash 闪色硬切 · solo 子画面快切（4s 限频）"},
    "burst_boom": {"files": ["2576.wav", "2574.wav"], "gain_db": -6, "use": "burst 炸开 / 定格 · zoom 穿越推进(w0.5)"},
}
V5_ROLES = {"pop": ["stamp_slam"], "swoosh": ["paper_flip"], "chime": ["tech_pulse", "reveal"], "nd_sub_whoosh": ["whoosh_deep"],
            "nd_soft_tick": ["mech_tick"], "nd_card_glide": ["whoosh_deep"], "nd_glass_chime": ["tech_pulse", "reveal"]}
LEGACY = {"tick": ("mech_tick", 1.0), "glide": ("whoosh_deep", 0.5), "whoosh": ("whoosh_deep", 1.0), "swoosh": ("paper_flip", 1.0), "pop": ("stamp_slam", 1.0), "chime": ("tech_pulse", 1.0)}
UNBOUND = {"1082.wav": "0.24s 1002Hz 纯正弦（测试音 / 消音哔声），不绑定任何槽位"}


def _flutter(n, sr, hz, depth, seed):
    """纸面 / 笔尖的不规则颤动：hz 附近 ±18% 抖动的正弦调幅"""
    rng = np.random.default_rng(seed)
    t = np.arange(n) / sr
    jit = np.cumsum(1 + 0.18 * (rng.random(n) - 0.5)) / sr
    return (1 - depth) + depth * (0.5 + 0.5 * np.sin(2 * np.pi * hz * jit + rng.random() * 6.28)) ** 1.6, t


def derive_from_164(x, sr):
    """164.wav 是库里唯一的宽带噪声型素材：取峰值附近的真实噪声段，带通 + 调幅 + 包络，派生翻纸 / 涂抹"""
    e, hop = env_db(x, sr)
    pk = int(np.argmax(e)) * hop
    out = {}
    recipes = {
        "paper_flip_a.wav": (pk - int(0.12 * sr), 0.32, 900, 6500, 22, 0.55, (0.008, 0.070, None), "峰前 0.12s 起 0.32s · 带通 0.9~6.5kHz · 22Hz 颤动 · 8ms 起音 / 70ms 指数衰减"),
        "paper_flip_b.wav": (pk + int(0.15 * sr), 0.28, 1200, 7500, 17, 0.6, (0.006, 0.060, None), "峰后 0.15s 起 0.28s · 带通 1.2~7.5kHz · 17Hz 颤动 · 6ms 起音 / 60ms 衰减"),
        "marker_wipe_a.wav": (pk - int(0.05 * sr), 0.55, 2500, 9000, 18, 0.7, (0.030, None, 0.120), "峰前 0.05s 起 0.55s · 带通 2.5~9kHz · 18Hz 擦刷调幅 · 30ms 起 / 持续 / 120ms 收"),
        "marker_wipe_b.wav": (pk + int(0.25 * sr), 0.45, 2000, 8000, 14, 0.7, (0.025, None, 0.100), "峰后 0.25s 起 0.45s · 带通 2~8kHz · 14Hz 擦刷调幅 · 25ms 起 / 持续 / 100ms 收"),
    }
    for k, (s0, dur, lo, hi, hz, dep, (atk, tau, rel), why) in recipes.items():
        s0 = max(0, min(len(x) - int(dur * sr), s0))
        seg = bandpass(x[s0: s0 + int(dur * sr)], sr, lo, hi)
        n = len(seg)
        am, t = _flutter(n, sr, hz, dep, seed=sum(map(ord, k)))  # 确定性种子（hash() 跨进程随机化）
        env = np.clip(t / atk, 0, 1)
        if tau:
            env = env * np.exp(-np.maximum(0, t - atk) / tau)
        if rel:
            env = env * np.clip((t[-1] - t) / rel, 0, 1)
        out[k] = (seg * (am * env)[:, None], why)
    return out


def build_lib():
    E = AU["sfx"]
    LIB.mkdir(parents=True, exist_ok=True)
    moved = []
    bk = SFX / "_legacy_backup"
    for p in sorted(SFX.glob("*.wav")):
        bk.mkdir(exist_ok=True)
        if not (bk / p.name).exists():
            shutil.move(str(p), str(bk / p.name))
            moved.append(f"{p.name} → _legacy_backup/")
    BGM_DIR.mkdir(parents=True, exist_ok=True)
    if (SRC / "BGM.mp3").is_file() and not (BGM_DIR / "BGM.mp3").exists():
        shutil.move(str(SRC / "BGM.mp3"), str(BGM_DIR / "BGM.mp3"))
        moved.append("短效音/BGM.mp3 → assets/bgm/BGM.mp3")
    files = {}
    raw = {}
    for p in sorted(SRC.glob("*.wav"), key=lambda q: int(q.stem) if q.stem.isdigit() else 0):
        x, sr = read_wav(p)
        if sr != SR:
            x = decode(p)
        raw[p.name] = x
    jobs = [(k, trim(v, SR), {"src": f"短效音/{k}"}) for k, v in raw.items() if k not in UNBOUND]
    for k, (y, why) in derive_from_164(raw["164.wav"], SR).items():
        jobs.append((k, trim(y, SR), {"src": "derived", "derived_from": "短效音/164.wav", "recipe": why, "note": "库里无真实纸面 / 笔尖摩擦素材，日后补真实素材时直接替换本文件或改 slots"}))
    for k, y, meta in jobs:
        L = lufs(y)
        g = E["lufs"] - L
        y2 = y * 10 ** (g / 20)
        tp = true_peak(y2)
        lim = 0.0
        if tp > E["tp"]:
            lim = E["tp"] - tp
            y2 *= 10 ** (lim / 20)
        e, hop = env_db(y2, SR)
        write_wav(LIB / k, y2)
        files[k] = {**meta, "dur": round(len(y2) / SR, 3), "hit_ms": int(np.argmax(e) * hop * 1000 / SR), "lufs_in": round(L, 1),
                    "lufs": round(lufs(y2), 1), "tp": round(true_peak(y2), 1), "tp_limited_db": round(lim, 1)}
        print(f"[v2_audio] {k:20s} {files[k]['dur']:.2f}s  hit {files[k]['hit_ms']:4d}ms  {L:6.1f} → {files[k]['lufs']:6.1f} LUFS  TP {files[k]['tp']:5.1f}{'  (限峰 ' + str(round(lim, 1)) + 'dB)' if lim else ''}")
    for k, why in UNBOUND.items():
        files[k] = {"src": f"短效音/{k}", "bound": False, "reason": why}
    old = json.loads(MAP.read_text(encoding="utf-8")) if MAP.is_file() else {}
    slots = old.get("slots") or SLOTS  # 已存在时保留用户手改过的槽位 / 增益
    m = {"_doc": "V2 音效槽位映射（v2_audio.py --build-lib 生成；slots 可手改：files = 主选 + 备选，variants = 事件变体，gain_db 叠加在 -18 LUFS 入库电平上，"
                 "hit_ms = 峰值位置（触发时刻 = 事件帧 − hit_ms）。重建库时保留已有 slots。",
         "lufs": E["lufs"], "tp": E["tp"], "noRepeatSec": E["noRepeatSec"], "slots": slots, "v5_roles": old.get("v5_roles") or V5_ROLES, "files": files}
    MAP.write_text(json.dumps(m, ensure_ascii=False, indent=1), encoding="utf-8")
    for x in moved:
        print("[v2_audio] 移动", x)
    print(f"[v2_audio] 音效库 {len(jobs)} 个 → {LIB.relative_to(ROOT)} · 映射 → {MAP.relative_to(ROOT)}")


def load_map():
    return json.loads(MAP.read_text(encoding="utf-8")) if MAP.is_file() else None


def v5_sfx_map():
    """V5 产线 role 名 → 新库文件（缺库返回 None，调用方走旧逻辑）"""
    m = load_map()
    if not m:
        return None
    out = {}
    for name, (slot, *var) in m["v5_roles"].items():
        S = m["slots"][slot]
        f = (S.get("variants") or {}).get(var[0]) if var else None
        p = LIB / (f or S["files"][0])
        if p.is_file():
            out[name] = p
    return out or None


def sfx_schedule(events, fps=30, smap=None):
    """[{f, slot, v?, w?} | 旧 {f, name}] → [{t, path, file, slot, dur, vol, f}]（t = 秒，已减 hit_ms）"""
    m = smap or load_map()
    if not m:
        return []
    out, last_file, last_slot = [], {}, {}
    for ev in sorted(events, key=lambda e: e["f"]):
        slot, w, var = ev.get("slot"), float(ev.get("w", 1.0)), ev.get("v")
        if not slot:
            slot, w = LEGACY.get(str(ev.get("name")), ("mech_tick", 1.0))
        S = m["slots"].get(slot)
        if not S:
            continue
        t = ev["f"] / fps
        mg = S.get("minGapSec") or 0
        if mg and t - last_slot.get(slot, -1e9) < mg and S.get("fallback"):
            w *= S.get("fallbackW", 0.5)
            slot, var = S["fallback"], None
            S = m["slots"][slot]
        cands = ([S["variants"][var]] if var and var in (S.get("variants") or {}) else []) + list(S["files"])
        pick = next((c for c in cands if t - last_file.get(c, -1e9) >= m["noRepeatSec"]), cands[0])
        F = m["files"].get(pick)
        if not F or not (LIB / pick).is_file():
            continue
        db = S["gain_db"] + 20 * math.log10(max(w, 1e-4))
        out.append({"t": max(0.0, t - F["hit_ms"] / 1000), "path": LIB / pick, "file": pick, "slot": slot, "dur": F["dur"], "vol": round(10 ** (db / 20), 4), "f": ev["f"]})
        last_file[pick] = t
        last_slot[slot] = t
    return out


def assign_lanes(sched, max_lanes=3, gap=0.03):
    ends, out = [], []
    for e in sorted(sched, key=lambda e: e["t"]):
        for k, end in enumerate(ends):
            if e["t"] >= end + gap:
                ends[k] = e["t"] + e["dur"]
                out.append({**e, "lane": k})
                break
        else:
            if len(ends) < max_lanes:
                ends.append(e["t"] + e["dur"])
                out.append({**e, "lane": len(ends) - 1})
    return out


# ───────────── BGM ─────────────
def _channel(ep, nar):
    prof = str((nar or {}).get("profile") or "").lower()
    if prof in ("stock", "customs", "quant"):
        return prof
    nm = ep.name.lower()
    if any(k in nm for k in ("报关", "1039", "9610", "外贸", "集装箱", "海运", "航运", "货代", "出口")):
        return "customs"
    if "量化" in nm or "quant" in nm:
        return "quant"
    return "stock"


def _audio_in(d):
    return sorted(p for p in d.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_EXT) if d.is_dir() else []


def select_bgm(ep, nar=None, no_bgm=False):
    """→ (Path | None, 原因)。当期 BGM 与配音严格隔离：文件名必须含 bgm，且不以 voiceover / myvideo / _v2_ 开头"""
    ep = Path(ep)
    if nar is None:
        np_ = ep / "narrative.json"
        nar = json.loads(np_.read_text(encoding="utf-8")) if np_.is_file() else {}
    if no_bgm:
        return None, "--no-bgm 关闭"
    v = (nar.get("v2") or {}).get("bgm", True) if isinstance(nar, dict) else True
    if v is False:
        return None, "narrative.json → v2.bgm = false 关闭"
    if isinstance(v, str) and v.strip():
        name = v.strip()
        for c in [ep / name, BGM_DIR / name] + (sorted(BGM_DIR.rglob(name)) if BGM_DIR.is_dir() else []):
            if c.is_file():
                return c, f"narrative 指定 {name}"
        print(f"[v2_audio] WARN: narrative 指定的 BGM「{name}」不存在，按自动规则选曲")
    own = [p for p in _audio_in(ep) if "bgm" in p.name.lower() and not p.name.lower().startswith(("voiceover", "myvideo", "_v2_")) and "voiceover" not in p.name.lower()]
    if own:
        return own[0], "当期目录 BGM"
    ch = _channel(ep, nar)
    sub = _audio_in(BGM_DIR / ch)
    if sub:
        return sub[0], f"频道 {ch}/"
    if (BGM_DIR / "BGM.mp3").is_file():
        return BGM_DIR / "BGM.mp3", f"默认 assets/bgm/BGM.mp3（{ch}/ 无曲）"
    root = _audio_in(BGM_DIR)
    if root:
        return root[0], "assets/bgm/ 首曲"
    # P5.1：assets/bgm/ 缺失（1122 两版成片无 BGM 的根因——曲子在 assets/BGM.mp3，选曲静默返回 None）→ 兜底 assets/ 根目录 *bgm* 音频
    loose = [p for p in _audio_in(ROOT / "assets") if "bgm" in p.name.lower()]
    if loose:
        return loose[0], f"兜底 assets/{loose[0].name}（assets/bgm/ 不存在，建议移入 assets/bgm/）"
    return None, "assets/bgm/ 与 assets/ 均无可用曲目"


def _pauses(voice, sr, subs, total, P):
    """停顿 = 字幕间隙 > pauseSec ∪ 配音能量 < pauseDb 持续 > pauseSec（20ms 帧）"""
    out = []
    ss = sorted((float(s["start"]), float(s["end"])) for s in subs or [])
    if ss:
        out.append((0.0, ss[0][0]))
        out += [(a[1], b[0]) for a, b in zip(ss, ss[1:])]
        out.append((ss[-1][1], total))
    e, hop = env_db(voice, sr, ms=20)
    q = e < P["pauseDb"]
    i = 0
    while i < len(q):
        if q[i]:
            j = i
            while j < len(q) and q[j]:
                j += 1
            out.append((i * hop / sr, j * hop / sr))
            i = j
        else:
            i += 1
    out = sorted((a, b) for a, b in out if b - a >= P["pauseSec"])
    merged = []
    for a, b in out:
        if merged and a <= merged[-1][1] + 0.05:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    return merged


def duck_curve(total, pauses, impacts, P, rate=100):
    """控制率 100Hz 的 dB 包络（相对 −16 LUFS 归一化床）+ 每段归类（lift / speech / impact 权重）"""
    t = np.arange(0, total + 1.0 / rate, 1.0 / rate)
    lift = 1 - _ss((t - P["openSec"]) / 0.8)
    for a, b in pauses:
        lift = np.maximum(lift, np.minimum(_ss((t - a) / 0.15), _ss((b - t) / 0.2)))
    lvl = P["speech"] + (P["lift"] - P["speech"]) * lift
    duck = np.zeros_like(t)
    for i in impacts:
        a0, a1 = i - P["pre"], i + P["post"]
        duck = np.maximum(duck, np.minimum(_ss((t - (a0 - 0.15)) / 0.15), 1 - _ss((t - a1) / P["recover"])))
    lvl = lvl * (1 - duck) + P["impact"] * duck
    fade = _ss(t / P["fadeIn"]) * _ss((total - t) / P["fadeOut"])
    return t, lvl, fade, lift, duck


def render_bgm(ep, bgm, voice_path, plan, grid, force=False):
    """→ (ducked wav Path, meta)。指纹不变时复用"""
    ep = Path(ep)
    P = AU["bgm"]
    out, side = ep / "_v2_bgm_ducked.wav", ep / "_v2_bgm_ducked.json"
    vx, vsr = read_wav(voice_path)
    total = min(float(grid.get("total_duration") or len(vx) / vsr), len(vx) / vsr)
    fps = plan.get("fps", 30)
    impacts = sorted({round(f / fps, 3) for f in plan.get("impacts") or []})
    subs = grid.get("subtitles") or []
    st = lambda p: [str(p), Path(p).stat().st_size, int(Path(p).stat().st_mtime)]  # noqa: E731
    fp = hashlib.md5(json.dumps([st(bgm), st(voice_path), impacts, [(s["start"], s["end"]) for s in subs], total, P], ensure_ascii=False).encode()).hexdigest()[:12]
    if not force and out.is_file() and side.is_file():
        meta = json.loads(side.read_text(encoding="utf-8"))
        if meta.get("fp") == fp:
            return out, meta
    x = vocal_eq(decode(bgm))
    L0 = lufs(x)
    x *= 10 ** ((P["norm"] - L0) / 20)
    tp = true_peak(x)
    if tp > P["tp"]:
        x *= 10 ** ((P["tp"] - tp) / 20)
    Ln = lufs(x)
    n = int(round(total * SR))
    bed = loop_to(x, n)
    pz = _pauses(vx if vsr == SR else decode(voice_path), SR, subs, total, P)
    t, lvl, fade, lift, duck = duck_curve(total, pz, impacts, P)
    # 绝对响度对标：乐曲自身有强弱段（前奏 / 间奏常比副歌轻 1~3 LU），按 3s 短时响度把床拉回 norm（±compMax dB，1s 平滑），
    # 让"开场/停顿 ≈ -28 · 讲解 ≈ -33 · 冲击 ≈ -39 LUFS"落在最终绝对电平上，而不是只保证相对衰减
    pw = (_kweight(bed, SR) ** 2).sum(1)
    cs = np.concatenate([[0.0], np.cumsum(pw)])
    half = int(1.5 * SR)
    ci = (t * SR).astype(int)
    a0, b0 = np.clip(ci - half, 0, n), np.clip(ci + half, 0, n)
    stl = -0.691 + 10 * np.log10((cs[b0] - cs[a0]) / np.maximum(1, b0 - a0) + 1e-20)
    comp = np.clip(P["norm"] - stl, -P["compMax"], P["compMax"])
    k_ = 100
    comp = np.convolve(np.pad(comp, (k_ // 2, k_ - k_ // 2 - 1), mode="edge"), np.ones(k_) / k_, mode="valid")
    lvl = lvl + comp
    ts = np.arange(n) / SR
    g = 10 ** (np.interp(ts, t, lvl) / 20) * np.interp(ts, t, fade)
    y = bed * g[:, None]
    write_wav(out, y)

    def region(mask_c):
        m = np.interp(ts, t, mask_c.astype(float)) > 0.5
        if m.sum() <= SR:
            return None
        ly, lb = lufs(y[m]), lufs(bed[m])
        return {"lufs": round(ly, 1), "env_db": round(ly - lb, 1), "bed_local": round(lb, 1)}  # env_db = 包络实际衰减；bed_local = 该区段乐曲自身响度
    rl = region((lift > 0.95) & (duck < 0.05) & (fade > 0.99))
    rs = region((lift < 0.05) & (duck < 0.05) & (fade > 0.99))
    ri = region((duck > 0.95) & (fade > 0.99))
    meta = {"fp": fp, "bgm": str(bgm), "total": round(total, 2), "src_lufs": round(L0, 1), "bed_lufs": round(Ln, 1), "bed_tp": round(true_peak(x), 1),
            "pauses": len(pz), "impacts": len(impacts),
            "lufs_lift": rl and rl["lufs"], "lufs_speech": rs and rs["lufs"], "lufs_impact": ri and ri["lufs"], "regions": {"lift": rl, "speech": rs, "impact": ri},
            "lufs_all": round(lufs(y), 1), "peak_db": round(20 * math.log10(np.abs(y).max() + 1e-12), 1)}
    side.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    return out, meta


# ───────────── 预览混音 ─────────────
def mix_window(voice, t0, t1, sched, bgm=None, sr=SR):
    a, b = int(t0 * sr), int(t1 * sr)
    y = voice[a:b].copy()
    if len(y) < b - a:
        y = np.vstack([y, np.zeros((b - a - len(y), 2))])
    cache = {}
    for e in sched:
        if e["t"] + e["dur"] <= t0 or e["t"] >= t1:
            continue
        p = str(e["path"])
        if p not in cache:
            cache[p] = decode(p)
        s = cache[p] * e["vol"]
        o = int(round((e["t"] - t0) * sr))
        i0, j0 = max(0, -o), max(0, o)
        k = min(len(s) - i0, len(y) - j0)
        if k > 0:
            y[j0:j0 + k] += s[i0:i0 + k]
    if bgm is not None:
        seg = bgm[a:b]
        y[: len(seg)] += seg
    return y


def main():
    ap = argparse.ArgumentParser(description="V2 声学引擎（音效库 / BGM 压音 / 预览混音）")
    ap.add_argument("--build-lib", action="store_true")
    ap.add_argument("--bgm", action="store_true", help="为 --episode 生成 _v2_bgm_ducked.wav 并打印实测响度")
    ap.add_argument("--mix", action="store_true", help="预览混音：--plan --t0 --t1 --video --out")
    ap.add_argument("--episode")
    ap.add_argument("--plan")
    ap.add_argument("--video")
    ap.add_argument("--out")
    ap.add_argument("--t0", type=float, default=0.0)
    ap.add_argument("--t1", type=float, default=20.0)
    ap.add_argument("--no-bgm", action="store_true")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()
    if a.build_lib:
        build_lib()
        return
    ep = Path(a.episode) if a.episode else None
    if ep and not ep.is_absolute():
        ep = ROOT / ep
    plan = json.loads(Path(a.plan).read_text(encoding="utf-8")) if a.plan else (json.loads((ep / "v2_plan.json").read_text(encoding="utf-8")) if ep else None)
    if ep is None and plan:
        ep = ROOT / "work" / plan["episode"]
    grid = json.loads((ep / "timeline_grid.json").read_text(encoding="utf-8"))
    voice = ep / "voiceover.wav"
    src, why = select_bgm(ep, no_bgm=a.no_bgm)
    print(f"[v2_audio] BGM 选曲：{src.relative_to(ROOT) if src and src.is_relative_to(ROOT) else src} · {why}")
    duck, meta = (render_bgm(ep, src, voice, plan, grid, force=a.force) if src else (None, {}))
    if meta:
        print(f"[v2_audio] BGM 压音 → {duck.name} · 源 {meta['src_lufs']} LUFS → 床 {meta['bed_lufs']} LUFS / {meta['bed_tp']} dBTP · "
              f"停顿 {meta['pauses']} 处 · 冲击 {meta['impacts']} 处 · 实测 开场/停顿 {meta['regions']['lift']} · 讲解 {meta['regions']['speech']} · 冲击 {meta['regions']['impact']}")
    if a.mix:
        vx, _ = read_wav(voice)
        sched = sfx_schedule(plan.get("sfx") or [], plan.get("fps", 30))
        bg = read_wav(duck)[0] if duck else None
        y = mix_window(vx, a.t0, a.t1, sched, bg)
        pk = float(np.abs(y).max())
        if pk > 0.97:
            y *= 0.97 / pk
        with tempfile.TemporaryDirectory(prefix="v2mix_") as td:
            w = Path(td) / "mix.wav"
            write_wav(w, y)
            cmd = [FFMPEG, "-v", "error", "-y", "-i", a.video, "-i", str(w), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", a.out] if a.video else None
            if cmd:
                subprocess.run(cmd, check=True)
            else:
                shutil.copy2(w, a.out)
        n_in = sum(1 for e in sched if a.t0 <= e["t"] < a.t1)
        print(f"[v2_audio] 预览混音 {a.t0:g}~{a.t1:g}s · 音效 {n_in} 个 · 混音峰值 {20 * math.log10(pk + 1e-12):.1f} dBFS{'（已整体降到 -0.3）' if pk > 0.97 else ''} → {a.out}")


if __name__ == "__main__":
    main()
