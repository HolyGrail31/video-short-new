"""V2 分块渲染   pipeline/v2_render.py

一次 `remotion bundle`（源码 / 素材未变就复用）→ 按翻页边界切成 --frames=a-b 闭区间分块 → 逐块渲染静音 MP4
→ 分块闭合校验（零重叠、零缺帧、每块实测帧数 = b-a+1）→ 证物区黑屏抽检 → manifest.json。
断点续渲：块文件 + 指纹（plan 内容 + 区间 + bundle 指纹）都没变就跳过。

P6-0 GPU 熔断重试：插件 GLStage 发现软件渲染（SwiftShader）/ 上下文丢失时 cancelRender("[V2-GPU-FUSE]" / "[V2-GPU-LOST]")，
本脚本识别后删掉半成品块、等 3 s 重试该块，单块最多 plugins.gl.fuseRetries（2）次，超限报错退出（不死循环）；其它失败照旧直接退出。

用法：python pipeline/v2_render.py --plan work/1208_复盘/v2_plan.json [--chunk-max 1500] [--force] [--plan-only] [--fuse-retries 2]
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STUDIO = ROOT / "studio"
SPEC = json.loads((STUDIO / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
BIN = STUDIO / "node_modules" / "@remotion" / "compositor-win32-x64-msvc"
FFMPEG = str(BIN / "ffmpeg.exe") if (BIN / "ffmpeg.exe").is_file() else "ffmpeg"
FFPROBE = str(BIN / "ffprobe.exe") if (BIN / "ffprobe.exe").is_file() else "ffprobe"
NPX = "npx.cmd" if os.name == "nt" else "npx"


def chunks_for(plan, chunk_max):
    """切点优先落在翻页边界；单页超过 chunk_max 再按站点边界细分。返回闭区间 [(a, b)]"""
    st, total = plan["stations"], plan["durationInFrames"]
    pages = [s["f0"] for s in st if s["f0"] == 0 or s["pageTurn"]] + [total]
    stat = sorted({s["f0"] for s in st} | {total})
    out = []
    for a, b in zip(pages, pages[1:]):
        cur = a
        while b - cur > chunk_max:
            cuts = [x for x in stat if cur < x < b and x - cur <= chunk_max]
            nxt = max(cuts) if cuts else cur + chunk_max
            out.append((cur, nxt - 1))
            cur = nxt
        out.append((cur, b - 1))
    return out


def closure(chunks, total):
    errs = []
    if not chunks or chunks[0][0] != 0:
        errs.append("首块不从第 0 帧开始")
    for (a, b), (c, _) in zip(chunks, chunks[1:]):
        if c != b + 1:
            errs.append(f"块 {a}-{b} 与下一块 {c} 之间{'重叠' if c <= b else '缺帧'}")
    if chunks and chunks[-1][1] != total - 1:
        errs.append(f"末块止于 {chunks[-1][1]} ≠ {total - 1}")
    if sum(b - a + 1 for a, b in chunks) != total:
        errs.append(f"分块帧数之和 {sum(b - a + 1 for a, b in chunks)} ≠ 总帧数 {total}")
    return errs


def tree_hash(paths):
    h = hashlib.md5()
    for base in paths:
        for p in sorted(base.rglob("*")) if base.is_dir() else [base]:
            if p.is_file():
                st = p.stat()
                h.update(f"{p.relative_to(ROOT).as_posix()}|{st.st_size}|{int(st.st_mtime)}".encode("utf-8"))
    return h.hexdigest()[:12]


def nb_frames(p):
    r = subprocess.run([FFPROBE, "-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(p)], capture_output=True, text=True)
    try:
        return int(r.stdout.strip().split(",")[0])
    except ValueError:
        return -1


def wh_of(p):
    """P4：分块实测分辨率（必须 = 合成分辨率，16:9 即 1920×1080；有效字号不缩水）"""
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(p)], capture_output=True, text=True)
    try:
        w, h = [int(x) for x in r.stdout.strip().split(",")[:2]]
        return w, h
    except ValueError:
        return -1, -1


def run(cmd, cwd):
    print("[v2_render] $", " ".join(cmd))
    r = subprocess.run(cmd, cwd=str(cwd), shell=False)
    if r.returncode:
        raise SystemExit(f"[v2_render] 命令失败（exit {r.returncode}）")


FUSE_TAGS = ("[V2-GPU-FUSE]", "[V2-GPU-LOST]")


def render_chunk(cmd, cwd, out, retries=None, wait=3.0):
    """渲染一块；GPU 熔断（FUSE_TAGS）时删半成品并重试 ≤ retries 次，返回重试次数。非熔断失败直接 SystemExit"""
    retries = SPEC["plugins"]["gl"]["fuseRetries"] if retries is None else retries
    fused = None
    for attempt in range(retries + 1):
        print("[v2_render] $", " ".join(cmd), f"（第 {attempt + 1} 次）" if attempt else "")
        p = subprocess.Popen(cmd, cwd=str(cwd), shell=False, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
        fused = None
        for ln in p.stdout:
            sys.stdout.write(ln)
            if any(t in ln for t in FUSE_TAGS):
                fused = fused or ln.strip()
        rc = p.wait()
        if rc == 0:
            return attempt
        if not fused:
            raise SystemExit(f"[v2_render] 命令失败（exit {rc}）")
        Path(out).unlink(missing_ok=True)
        if attempt < retries:
            print(f"[v2_render] GPU 熔断：{fused[:200]} → {wait:.0f}s 后第 {attempt + 1}/{retries} 次重试本块")
            time.sleep(wait)
    raise SystemExit(f"[v2_render] ERROR GPU 熔断重试 {retries} 次仍失败：{fused[:200] if fused else ''} —— 检查显卡驱动 / 关闭占用 GPU 的程序 / 确认 --gl=angle 后重跑（断点续渲会跳过已完成的块）")


def blackout_check(path, a, plan):
    """证物区黑屏抽检（WebGL 上下文丢失时证物区会变成纯黑 / 纯平）"""
    try:
        from PIL import Image, ImageStat
    except Exception:
        return []
    A = SPEC["aspects"][plan["aspect"]]
    errs = []
    tmp = Path(path).with_suffix(".probe.png")
    for s in plan["stations"]:
        push, scr = s["d"].get("push"), s.get("_screen")
        if not push or not scr:
            continue
        f = (push["at"] + push["release"]) // 2
        if not (a <= f <= a + nb_frames(path) - 1):
            continue
        subprocess.run([FFMPEG, "-v", "error", "-y", "-ss", f"{(f - a) / plan['fps']:.4f}", "-i", str(path), "-frames:v", "1", str(tmp)], check=False)
        if not tmp.is_file():
            continue
        x, y, w, h = [int(v) for v in scr]
        with Image.open(tmp) as im:
            crop = im.convert("L").crop((max(0, x), max(0, y), min(A["w"], x + w), min(A["h"], y + h)))
            stt = ImageStat.Stat(crop)
        if stt.mean[0] < 6 or stt.stddev[0] < 3:
            errs.append(f"{s['id']} 证物区在第 {f} 帧疑似黑屏（mean {stt.mean[0]:.1f} std {stt.stddev[0]:.1f}）")
        tmp.unlink(missing_ok=True)
    return errs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", required=True)
    ap.add_argument("--chunk-max", type=int, default=1500)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--plan-only", action="store_true", help="只算分块与闭合校验，不渲染")
    ap.add_argument("--fuse-retries", type=int, default=None, help="GPU 熔断单块重试上限（默认 v2_spec plugins.gl.fuseRetries = 2）")
    a = ap.parse_args()
    plan_path = (ROOT / a.plan).resolve() if not Path(a.plan).is_absolute() else Path(a.plan)
    raw = plan_path.read_bytes()
    plan = json.loads(raw)
    total = plan["durationInFrames"]
    chunks = chunks_for(plan, a.chunk_max)
    errs = closure(chunks, total)
    print(f"[v2_render] {plan['episode']} {plan['aspect']} · {total}f · {len(chunks)} 块: " + ", ".join(f"{x}-{y}" for x, y in chunks))
    if errs:
        for e in errs:
            print("[v2_render] ERROR:", e)
        sys.exit(1)
    print("[v2_render] 分块闭合校验 PASS（零重叠 · 零缺帧 · 帧数之和 = 总帧数）")
    missing = [im["src"] for s in plan["stations"] for im in (s["d"].get("imgs") or []) + [x for x in (s["d"].get("img"), s["d"].get("exhibit")) if x] if not (STUDIO / "public" / im["src"]).is_file()]
    if plan.get("presenter") and not (STUDIO / "public" / plan["presenter"]["src"]).is_file():  # P5-B 出镜代理（v2_compile 暂存）
        missing.append(plan["presenter"]["src"])
    if missing:
        raise SystemExit(f"[v2_render] 素材未暂存（先跑 v2_compile.py）: {missing[:5]}")
    if a.plan_only:
        return
    out_dir = plan_path.parent / "v2_render"
    out_dir.mkdir(exist_ok=True)
    bundle = STUDIO / "build_v2"
    bhash = tree_hash([STUDIO / "src", STUDIO / "public" / "_v2"])
    stamp = bundle / ".v2hash"
    if a.force or not stamp.is_file() or stamp.read_text() != bhash:
        if bundle.is_dir():
            shutil.rmtree(bundle)
        run([NPX, "remotion", "bundle", "src/index.ts", f"--out-dir={bundle}"], STUDIO)
        stamp.write_text(bhash)
    else:
        print(f"[v2_render] 复用 bundle {bundle.name}（指纹 {bhash}）")
    phash = hashlib.md5(raw).hexdigest()[:12]
    # P5.1：manifest 只写相对 v2_render/ 的文件名（复制期号目录后不再指回原目录的分块），episode 以当前运行目录为准
    manifest = {"plan": plan_path.name, "episode": plan_path.parent.name, "aspect": plan["aspect"], "total": total, "chunks": []}
    probs = []
    for i, (x, y) in enumerate(chunks):
        out = out_dir / f"chunk_{i + 1:02d}_{x:05d}-{y:05d}.mp4"
        side = out.with_suffix(".json")
        fp = f"{phash}|{x}-{y}|{bhash}"
        want = y - x + 1
        if not a.force and out.is_file() and side.is_file() and json.loads(side.read_text()).get("fp") == fp and nb_frames(out) == want:
            print(f"[v2_render] 块 {i + 1}/{len(chunks)} {x}-{y} 缓存命中")
        else:
            render_chunk([NPX, "remotion", "render", str(bundle), "V2Episode", str(out), f"--props={plan_path}", f"--frames={x}-{y}", "--muted", "--gl=angle", "--log=error"], STUDIO, out, a.fuse_retries)
            got = nb_frames(out)
            if got != want:
                raise SystemExit(f"[v2_render] ERROR 块 {x}-{y} 实测 {got} 帧 ≠ {want}")
            side.write_text(json.dumps({"fp": fp, "frames": got}))
        A = SPEC["aspects"][plan["aspect"]]
        if wh_of(out) != (A["w"], A["h"]):  # P4：分块分辨率闭合（导出 720p 会让有效字号 ×0.67）
            raise SystemExit(f"[v2_render] ERROR 块 {x}-{y} 分辨率 {wh_of(out)} ≠ 合成 {A['w']}×{A['h']}")
        probs += blackout_check(out, x, plan)
        manifest["chunks"].append({"a": x, "b": y, "frames": want, "path": out.name})
    assert sum(c["frames"] for c in manifest["chunks"]) == total
    for old in out_dir.glob("chunk_*.mp4"):
        if old.name not in {c["path"] for c in manifest["chunks"]}:
            old.unlink()
            old.with_suffix(".json").unlink(missing_ok=True)
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    for e in probs:
        print("[v2_render] ERROR:", e)
    print(f"[v2_render] 完成 {len(chunks)} 块 · {total}f · 黑屏抽检 {len(probs)} 处 → {out_dir.relative_to(ROOT)}/manifest.json")
    sys.exit(1 if probs else 0)


if __name__ == "__main__":
    main()
