#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
全新 16:9 菜谱驱动国际版剪映 (CapCut) 5 轨草稿总装主控流水线 (pipeline/build_capcut_draft.py)
全链路工业级闭环：
1. 预处理 (prepare_episode)：直接读取当期 .srt + 音频 + clips/，生成零漂移语音节拍网格 timeline_grid.json；
2. 智能配菜 (auto_match)：读取 menu/director-index.json 与可选 selection.json 点菜单，产出三层时间模型 episode_plan.json；
3. 门禁校验 (validate_plan.mjs --strict)：100% 校验时长闭合、冲击上限、相邻去重与素材真实性；
4. 分段断点续渲 (studio/ Remotion 16:9 @ 30fps, concurrency=2)：
   - 若当期段落绑定的是纯实拍视频且指定直通，可直接上轨；
   - 其余段落调用 studio/ 渲染高清切片至 work/<episode>/generated_clips/，Props 未变则秒级复用缓存；
   - 自动截取首个切片高清帧生成 cover.png 与草稿封面 draft_cover.jpg；
5. 国际版剪映 (CapCut) 5 轨全自动组装：
   ① Motion_Video (+ Brand_Watermark)：无缝闭合切片 + 可选片头/片尾/品牌水印
   ② Editable_Subtitles：直接由 .srt 生成单行高对比原生字幕 + 每行最多 1 处带单位金额/比例 1.15x 克制高亮
   ③ Voiceover_Audio：主配音轨（无音频时支持自动合成基准静音 WAV 以供测试）
   ④ UI_SFX_Audio：按切点相对挂载 assets/sfx/lib/ 真实短音效（P5：槽位映射见 assets/sfx/sfx_map.json；V2 句级音效重叠时分到 UI_SFX_Audio_2/_3）
   ⑤ BGM_Ambient_Audio：P5 三级选曲（当期 *bgm* → assets/bgm/<频道>/ → assets/bgm/BGM.mp3，v2.bgm=false / --no-bgm 关闭）；
   V2 挂离线压音成品 _v2_bgm_ducked.wav（0dB 直挂，不写关键帧），V5 仍 -24dB 循环铺底
"""

import argparse
import copy
import hashlib
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import time
import uuid
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

PIPELINE_DIR = Path(__file__).resolve().parent
ROOT_DIR = PIPELINE_DIR.parent
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from prepare_episode import get_audio_duration, prepare_episode
from auto_match import auto_match_episode
from semantic_pass import run_semantic_pass

DEFAULT_CAPCUT_PLATFORM = {
    "os": "windows",
    "os_version": "10.0.26100",
    "app_id": 359289,
    "app_version": "7.7.0",
    "app_source": "cc",
    "device_id": "dda04a5cdc0e26f086dafbea123eee6c",
    "hard_disk_id": "",
    "mac_address": "8c6f457a98944a9a1bf1b24196552f64,eddd69bf27fcdc611aef6fcb3d5402d1",
}

SUBTITLE_METRIC_PATTERN = re.compile(
    r"(?:"
    r"百分之[零一二三四五六七八九十百千万亿点两]+|"
    r"\d+(?:\.\d+)?\s*(?:多|余|近)?\s*(?:[%％万亿千百倍元块美金刀]|个点|纳米|厘米|成|家|支|只|板)|"
    r"[零一二三四五六七八九十百千万亿两]+(?:[%％万亿千百倍元块美金刀]|个点|纳米|厘米|成|家|支|只|板)"
    r")"
)

SUBTITLE_KEYWORD_PATTERN = re.compile(
    r"(?:"
    r"免征不退|无票免税|合法出口|市场采购|简化归类|出口退税|阳光结汇|实质审查|"
    r"冰点大洗盘|神秘大资金|彻底摊牌|宽基基金|最大回撤|夏普比率|超额收益|底层逻辑"
    r")"
)


def load_config() -> Dict[str, Any]:
    cfg_path = ROOT_DIR / "config.json"
    if cfg_path.is_file():
        return json.loads(cfg_path.read_text(encoding="utf-8"))
    return {}


def ensure_audio_wav(episode_dir: Path, target_duration: float) -> Path:
    """查找当期音频文件；若缺失则生成对应时长的标准 24kHz 静音 WAV 兜底，保证剪映 5 轨完整"""
    for ext in ("*.wav", "*.mp3", "*.m4a", "*.flac"):
        hits = sorted(episode_dir.glob(ext))
        if hits:
            preferred = next((p for p in hits if "voiceover" in p.stem.lower()), hits[0])
            return preferred.resolve()

    fallback_wav = episode_dir / "voiceover_silent.wav"
    sample_rate = 24000
    n_samples = max(sample_rate, int(round(target_duration * sample_rate)))
    with wave.open(str(fallback_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * n_samples)
    return fallback_wav.resolve()


def extract_draft_cover_images(
    first_video_path: Path,
    dst_cover_jpg: Path,
    episode_cover_png: Optional[Path] = None,
) -> None:
    try:
        import av
        with av.open(str(first_video_path)) as container:
            stream = container.streams.video[0]
            target_sec = 1.5
            seek_pts = int(target_sec / float(stream.time_base))
            container.seek(seek_pts, backward=True, stream=stream)
            fallback = None
            for frame in container.decode(stream):
                fallback = frame
                if frame.time is not None and float(frame.time) >= target_sec:
                    img = frame.to_image()
                    img.save(str(dst_cover_jpg), format="JPEG", quality=92)
                    if episode_cover_png is not None:
                        img.save(str(episode_cover_png), format="PNG")
                    return
            if fallback is not None:
                img = fallback.to_image()
                img.save(str(dst_cover_jpg), format="JPEG", quality=92)
                if episode_cover_png is not None:
                    img.save(str(episode_cover_png), format="PNG")
    except Exception:
        pass


def stage_episode_media_to_studio(
    episode_dir: Path,
    studio_dir: Path,
    props: Dict[str, Any],
) -> Dict[str, Any]:
    """将当期 clips/ 下的图片与视频同步至 studio/public/_episode_media/<ep_slug>/ 以便 staticFile() 安全加载"""
    ep_slug = re.sub(r"[^a-zA-Z0-9_\-]", "_", episode_dir.name).strip("_") or "ep"
    pub_dir = studio_dir / "public" / "_episode_media" / ep_slug
    updated = copy.deepcopy(props)

    raw_urls = updated.get("mediaUrls") or []
    resolved_urls: List[str] = []
    for idx, rel_u in enumerate(raw_urls):
        if not isinstance(rel_u, str) or not rel_u:
            continue
        if rel_u.startswith(("http://", "https://", "data:", "_episode_media/")):
            resolved_urls.append(rel_u)
            continue
        cand = Path(rel_u) if Path(rel_u).is_absolute() else (episode_dir / rel_u)
        if cand.is_file():
            pub_dir.mkdir(parents=True, exist_ok=True)
            h8 = hashlib.md5(str(cand.resolve()).encode("utf-8")).hexdigest()[:8]
            safe_name = f"img_{h8}{cand.suffix.lower()}"
            dst = pub_dir / safe_name
            if not dst.is_file() or dst.stat().st_size != cand.stat().st_size:
                shutil.copy2(cand, dst)
            resolved_urls.append(f"_episode_media/{ep_slug}/{safe_name}")
    updated["mediaUrls"] = resolved_urls

    # V5.1：S 级阅读舱主图独立于 mediaUrls（装饰/图标槽不承载高密度信息图），同样需要暂存
    raw_hero = updated.get("heroUrl") or ""
    if isinstance(raw_hero, str) and raw_hero and not raw_hero.startswith(("http://", "https://", "data:", "_episode_media/")):
        cand_h = Path(raw_hero) if Path(raw_hero).is_absolute() else (episode_dir / raw_hero)
        if cand_h.is_file():
            pub_dir.mkdir(parents=True, exist_ok=True)
            h8h = hashlib.md5(str(cand_h.resolve()).encode("utf-8")).hexdigest()[:8]
            safe_h = f"img_{h8h}{cand_h.suffix.lower()}"
            dst_h = pub_dir / safe_h
            if not dst_h.is_file() or dst_h.stat().st_size != cand_h.stat().st_size:
                shutil.copy2(cand_h, dst_h)
            updated["heroUrl"] = f"_episode_media/{ep_slug}/{safe_h}"
        else:
            updated.pop("heroUrl", None)

    # V5.2：逐个点名卡的图片同样需要暂存
    for card in updated.get("rollcall") or []:
        staged = []
        for rel_c in card.get("images") or []:
            if not isinstance(rel_c, str) or not rel_c:
                continue
            if rel_c.startswith(("http://", "https://", "data:", "_episode_media/")):
                staged.append(rel_c)
                continue
            cand_c = Path(rel_c) if Path(rel_c).is_absolute() else (episode_dir / rel_c)
            if cand_c.is_file():
                pub_dir.mkdir(parents=True, exist_ok=True)
                h8c = hashlib.md5(str(cand_c.resolve()).encode("utf-8")).hexdigest()[:8]
                safe_c = f"img_{h8c}{cand_c.suffix.lower()}"
                dst_c = pub_dir / safe_c
                if not dst_c.is_file() or dst_c.stat().st_size != cand_c.stat().st_size:
                    shutil.copy2(cand_c, dst_c)
                staged.append(f"_episode_media/{ep_slug}/{safe_c}")
        card["images"] = staged

    # V8.3（2026-11-30 补漏）：A 级实体轻量展示（entityChips[].images）同样引用 clips/ 下的原始文件，
    # 需暂存至 studio/public/_episode_media/<ep_slug>/ 防止 Remotion staticFile() 404。
    # 这是本字段新增时遗漏的一步，与 rollcall 卡片图走的是完全同一套转存逻辑。
    for chip in updated.get("entityChips") or []:
        if not isinstance(chip, dict):
            continue
        staged_e = []
        for rel_e in chip.get("images") or []:
            if not isinstance(rel_e, str) or not rel_e:
                continue
            if rel_e.startswith(("http://", "https://", "data:", "_episode_media/")):
                staged_e.append(rel_e)
                continue
            cand_e = Path(rel_e) if Path(rel_e).is_absolute() else (episode_dir / rel_e)
            if cand_e.is_file():
                pub_dir.mkdir(parents=True, exist_ok=True)
                h8e = hashlib.md5(str(cand_e.resolve()).encode("utf-8")).hexdigest()[:8]
                safe_e = f"img_{h8e}{cand_e.suffix.lower()}"
                dst_e = pub_dir / safe_e
                if not dst_e.is_file() or dst_e.stat().st_size != cand_e.stat().st_size:
                    shutil.copy2(cand_e, dst_e)
                staged_e.append(f"_episode_media/{ep_slug}/{safe_e}")
        chip["images"] = staged_e

    raw_vid = updated.get("videoUrl") or ""
    if isinstance(raw_vid, str) and raw_vid and not raw_vid.startswith(("http://", "https://", "_episode_media/")):
        cand_v = Path(raw_vid) if Path(raw_vid).is_absolute() else (episode_dir / raw_vid)
        if cand_v.is_file():
            pub_dir.mkdir(parents=True, exist_ok=True)
            safe_vname = f"vid_{cand_v.stem[:12]}{cand_v.suffix.lower()}"
            safe_vname = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", safe_vname)
            dst_v = pub_dir / safe_vname
            if not dst_v.is_file() or dst_v.stat().st_size != cand_v.stat().st_size:
                shutil.copy2(cand_v, dst_v)
            updated["videoUrl"] = f"_episode_media/{ep_slug}/{safe_vname}"

    # V9 PresenterLayer（真人出镜三态融合）：presenter.videoUrl 指向 prepare_presenter_slices() 预切好的
    # work/<期号>/_presenter_slices/clip_XX.mp4，同样需要暂存到 studio/public/ 才能被 staticFile() 加载；
    # 用独立的 pvid_ 前缀与上面的顶层 videoUrl（vid_ 前缀）区分，避免同名碰撞。未激活时 presenter 字段不存在，原样跳过。
    presenter = updated.get("presenter")
    if isinstance(presenter, dict):
        raw_pv = presenter.get("videoUrl") or ""
        if isinstance(raw_pv, str) and raw_pv and not raw_pv.startswith(("http://", "https://", "_episode_media/")):
            cand_pv = Path(raw_pv) if Path(raw_pv).is_absolute() else (episode_dir / raw_pv)
            if cand_pv.is_file():
                pub_dir.mkdir(parents=True, exist_ok=True)
                safe_pvname = f"pvid_{cand_pv.stem[:16]}{cand_pv.suffix.lower()}"
                safe_pvname = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", safe_pvname)
                dst_pv = pub_dir / safe_pvname
                if not dst_pv.is_file() or dst_pv.stat().st_size != cand_pv.stat().st_size:
                    shutil.copy2(cand_pv, dst_pv)
                presenter["videoUrl"] = f"_episode_media/{ep_slug}/{safe_pvname}"

    # V7（2026-11-29 补漏）：下一棒预告（nextGhost）kind=image 时同样引用 clips/ 下的原始文件，
    # 之前遗漏了暂存这一步，导致 Remotion staticFile() 在 studio/public/ 下找不到该文件、404。
    # 这是本轮新增字段漏接的真实 bug，不是环境或网络问题。
    ghost = updated.get("nextGhost")
    if isinstance(ghost, dict) and ghost.get("kind") == "image":
        raw_g = ghost.get("src") or ""
        if isinstance(raw_g, str) and raw_g and not raw_g.startswith(("http://", "https://", "data:", "_episode_media/")):
            cand_g = Path(raw_g) if Path(raw_g).is_absolute() else (episode_dir / raw_g)
            if cand_g.is_file():
                pub_dir.mkdir(parents=True, exist_ok=True)
                h8g = hashlib.md5(str(cand_g.resolve()).encode("utf-8")).hexdigest()[:8]
                safe_g = f"img_{h8g}{cand_g.suffix.lower()}"
                dst_g = pub_dir / safe_g
                if not dst_g.is_file() or dst_g.stat().st_size != cand_g.stat().st_size:
                    shutil.copy2(cand_g, dst_g)
                ghost["src"] = f"_episode_media/{ep_slug}/{safe_g}"
            else:
                updated.pop("nextGhost", None)

    # V8.2（2026-11-30 补漏）：关系网（flows.nodes[].images）同样引用 clips/ 下的原始文件，
    # 需暂存至 studio/public/_episode_media/<ep_slug>/ 防止 Remotion staticFile() 404。
    flows = updated.get("flows")
    if isinstance(flows, dict):
        for node in flows.get("nodes") or []:
            if not isinstance(node, dict):
                continue
            staged_f = []
            for rel_f in node.get("images") or []:
                if not isinstance(rel_f, str) or not rel_f:
                    continue
                if rel_f.startswith(("http://", "https://", "data:", "_episode_media/")):
                    staged_f.append(rel_f)
                    continue
                cand_f = Path(rel_f) if Path(rel_f).is_absolute() else (episode_dir / rel_f)
                if cand_f.is_file():
                    pub_dir.mkdir(parents=True, exist_ok=True)
                    h8f = hashlib.md5(str(cand_f.resolve()).encode("utf-8")).hexdigest()[:8]
                    safe_f = f"img_{h8f}{cand_f.suffix.lower()}"
                    dst_f = pub_dir / safe_f
                    if not dst_f.is_file() or dst_f.stat().st_size != cand_f.stat().st_size:
                        shutil.copy2(cand_f, dst_f)
                    staged_f.append(f"_episode_media/{ep_slug}/{safe_f}")
            node["images"] = staged_f

    return updated


def prepare_presenter_slices(episode_dir: Path, plan: Dict[str, Any], root_dir: Path) -> bool:
    """V9 PresenterLayer（真人出镜三态融合）：仅当 work/<期号>/myvideo.mp4 存在时激活，不存在时 0 开销 0 副作用。

    按 episode_plan.json 各段（semantic_pass.py 已写入 props.presenter.sourceStartSec/sourceEndSec，
    经 S 级同主图合并后的最终窗口）用 Remotion 自带 ffmpeg（零外部依赖）精确切出静音、30fps CFR、
    高频关键帧的轻量切片，放入 work/<期号>/_presenter_slices/clip_XX.mp4（严禁放进 clips/，那是原始素材目录）。
    切片已存在且比 myvideo.mp4 与 episode_plan.json 都新时直接复用，不重复切。
    返回是否有任何切片字段被写入/更新（供调用方决定是否需要把 plan 重新落盘）。
    """
    presenter_video = episode_dir / "myvideo.mp4"
    if not presenter_video.is_file():
        return False

    ffmpeg_bin = root_dir / "studio" / "node_modules" / "@remotion" / "compositor-win32-x64-msvc" / "ffmpeg.exe"
    if not ffmpeg_bin.is_file():
        print("[build_capcut_draft] WARN: 未找到 Remotion 自带 ffmpeg，跳过 PresenterLayer 预切片（presenter overlay 本期不生效）")
        return False

    slices_dir = episode_dir / "_presenter_slices"
    slices_dir.mkdir(parents=True, exist_ok=True)
    plan_path = episode_dir / "episode_plan.json"
    video_mtime = presenter_video.stat().st_mtime
    plan_mtime = plan_path.stat().st_mtime if plan_path.is_file() else 0.0

    changed = False
    for clip in plan.get("clips", []):
        presenter = (clip.get("props") or {}).get("presenter")
        if not isinstance(presenter, dict):
            continue
        clip_id = clip.get("clip_id", "clip")
        start_sec = float(presenter.get("sourceStartSec", 0.0))
        end_sec = float(presenter.get("sourceEndSec", start_sec))
        dur = max(0.05, end_sec - start_sec)
        out_path = slices_dir / f"{clip_id}.mp4"

        cached = (
            out_path.is_file()
            and out_path.stat().st_size > 1000
            and out_path.stat().st_mtime > video_mtime
            and out_path.stat().st_mtime > plan_mtime
        )
        if not cached:
            cmd = [
                str(ffmpeg_bin), "-y",
                "-i", str(presenter_video.resolve()),
                "-ss", f"{start_sec:.3f}",
                "-t", f"{dur:.3f}",
                "-an", "-r", "30", "-vsync", "cfr", "-g", "15",
                "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                str(out_path),
            ]
            print(f"[build_capcut_draft] PresenterLayer 预切片：{clip_id} [{start_sec:.2f}s, {end_sec:.2f}s]")
            subprocess.run(cmd, cwd=str(episode_dir.resolve()), check=True, capture_output=True)
            if not out_path.is_file() or out_path.stat().st_size == 0:
                raise RuntimeError(f"PresenterLayer 预切片失败: {out_path}")
        else:
            print(f"[build_capcut_draft] PresenterLayer 断点续切：复用已缓存切片 {out_path.name}")

        rel_url = f"_presenter_slices/{clip_id}.mp4"
        if presenter.get("videoUrl") != rel_url:
            presenter["videoUrl"] = rel_url
            changed = True

    return changed


def render_plan_clips_with_studio(
    episode_dir: Path,
    plan: Dict[str, Any],
    studio_dir: Path,
    force_render: bool = False,
    max_render_clips: Optional[int] = None,
) -> List[Dict[str, Any]]:
    gen_dir = episode_dir / "generated_clips"
    gen_dir.mkdir(parents=True, exist_ok=True)
    npx_cmd = "npx.cmd" if os.name == "nt" else "npx"
    rendered: List[Dict[str, Any]] = []

    clips = plan.get("clips", [])
    for idx, clip in enumerate(clips):
        clip_id = clip.get("clip_id", f"clip_{idx + 1:02d}")
        shot_key = clip.get("shot_key", "card-stack")
        total_frames = max(45, int(clip.get("total_frames", 150)))

        props = stage_episode_media_to_studio(episode_dir, studio_dir, clip.get("props", {}))
        props["shotKey"] = shot_key
        props["durationInFrames"] = total_frames
        props["nativeFrames"] = int(clip.get("native_frames", 150))
        props["theme"] = clip.get("theme", plan.get("theme", "warm_paper"))
        props["renderMode"] = clip.get("render_mode", plan.get("render_mode", "parameterized"))
        props["clipIndex"] = idx

        output_mp4 = gen_dir / f"{clip_id}_{shot_key}.mp4"
        props_file = gen_dir / f"{clip_id}_props.json"
        new_props_str = json.dumps(props, ensure_ascii=False, indent=2)

        if (
            not force_render
            and output_mp4.is_file()
            and output_mp4.stat().st_size > 10_000
            and props_file.is_file()
            and props_file.read_text(encoding="utf-8") == new_props_str
        ):
            print(f"[build_capcut_draft] 断点续渲：复用已缓存切片 {output_mp4.name}")
            clip["resolved_video_path"] = str(output_mp4.resolve())
            rendered.append(clip)
            continue

        # 若设置了 max_render_clips（例如极速冒烟测试只真渲前 K 段，其余复用本地 video/<shot_key>.mp4 样片），避免全量等待
        if max_render_clips is not None and idx >= max_render_clips:
            preview_mp4 = ROOT_DIR / "video" / f"{shot_key}.mp4"
            if preview_mp4.is_file():
                clip["resolved_video_path"] = str(preview_mp4.resolve())
                rendered.append(clip)
                continue

        props_file.write_text(new_props_str, encoding="utf-8")
        cmd = [
            npx_cmd,
            "remotion",
            "render",
            "src/index.ts",
            "ShotcraftClip",
            str(output_mp4.resolve()),
            f"--props={str(props_file.resolve())}",
            "--concurrency=2",
            "--log=error",
        ]
        print(
            f"[build_capcut_draft] 正在渲染切片 {clip_id} ({shot_key} · {clip.get('duration')}s / {total_frames}f · {props['theme']})..."
        )
        subprocess.run(cmd, cwd=str(studio_dir.resolve()), check=True)

        if not output_mp4.is_file() or output_mp4.stat().st_size == 0:
            raise RuntimeError(f"Remotion 切片渲染失败: {output_mp4}")

        clip["resolved_video_path"] = str(output_mp4.resolve())
        rendered.append(clip)

    if rendered:
        first_vid = Path(rendered[0]["resolved_video_path"])
        cover_png = episode_dir / "cover.png"
        tmp_jpg = episode_dir / "_cover_tmp.jpg"
        extract_draft_cover_images(first_vid, tmp_jpg, episode_cover_png=cover_png)
        if tmp_jpg.is_file():
            tmp_jpg.unlink(missing_ok=True)

    return rendered


def detect_local_capcut_signature(draft_root_dirs: List[Path], exclude_draft_name: str) -> Dict[str, Any]:
    for root_dir in draft_root_dirs:
        if not root_dir.is_dir():
            continue
        for sub in sorted(root_dir.iterdir(), reverse=True):
            if not sub.is_dir() or sub.name.startswith(".") or sub.name == exclude_draft_name:
                continue
            content_file = sub / "draft_content.json"
            if not content_file.is_file():
                continue
            try:
                data = json.loads(content_file.read_text(encoding="utf-8"))
                plat = data.get("last_modified_platform") or data.get("platform") or {}
                if plat.get("app_source") == "cc" or plat.get("app_id") == 359289:
                    return {
                        "version": int(data.get("version", 360000)),
                        "new_version": str(data.get("new_version", "110.0.0")),
                        "platform": dict(data.get("platform") or plat),
                        "last_modified_platform": dict(plat),
                    }
            except Exception:
                continue

    return {
        "version": 360000,
        "new_version": "110.0.0",
        "platform": dict(DEFAULT_CAPCUT_PLATFORM),
        "last_modified_platform": dict(DEFAULT_CAPCUT_PLATFORM),
    }


def build_highlighted_subtitle_styles(
    text_str: str,
    base_style: Dict[str, Any],
    highlight_color: Tuple[float, float, float] = (0.784, 0.118, 0.118),
    highlight_scale: float = 1.15,
) -> List[Dict[str, Any]]:
    text_len = len(text_str)
    if text_len == 0:
        return [base_style]

    chosen_span: Optional[Tuple[int, int]] = None
    m_metric = SUBTITLE_METRIC_PATTERN.search(text_str)
    if m_metric and m_metric.end() > m_metric.start():
        chosen_span = m_metric.span()
    else:
        m_kw = SUBTITLE_KEYWORD_PATTERN.search(text_str)
        if m_kw and m_kw.end() > m_kw.start():
            chosen_span = m_kw.span()

    if not chosen_span:
        return [base_style]

    st, ed = chosen_span
    base_size = float(base_style.get("size", 7.0))
    styles_list: List[Dict[str, Any]] = []

    def _make_slice(s_i: int, e_i: int, is_hi: bool) -> Dict[str, Any]:
        s = copy.deepcopy(base_style)
        s["range"] = [s_i, e_i]
        if is_hi:
            s["size"] = round(base_size * highlight_scale, 1)
            s["bold"] = True
            s["fill"] = {
                "alpha": 1.0,
                "content": {
                    "render_type": "solid",
                    "solid": {"alpha": 1.0, "color": list(highlight_color)},
                },
            }
        return s

    if st > 0:
        styles_list.append(_make_slice(0, st, False))
    styles_list.append(_make_slice(st, ed, True))
    if ed < text_len:
        styles_list.append(_make_slice(ed, text_len, False))
    return styles_list


def balance_lines(text: str, max_chars: int) -> str:
    """P5.1：超过 max_chars（按视觉宽度，ASCII 计半字）时按行数均分折行，优先断在标点 / 空格后，且绝不劈断英文缩写、数字与百分比"""
    if not text or max_chars <= 0:
        return text
    vw = lambda s: sum(0.55 if ord(c) < 0x2e80 else 1.0 for c in s)  # noqa: E731
    total = vw(text)
    if total <= max_chars:
        return text
    toks = re.findall(
        r"[+\-−]?\d+(?:\.\d+)?(?:[~～\-—]\d+(?:\.\d+)?)?[%％]?|[A-Za-z0-9]+(?:[._\-/:][A-Za-z0-9]+)*[%％]?|[\s\S]",
        text,
    )
    n = int(-(-total // max_chars))
    out, idx = [], 0
    for line_i in range(n):
        if idx >= len(toks):
            break
        if line_i == n - 1:
            out.append("".join(toks[idx:]).strip())
            break
        rem_lines = n - line_i
        rem_w = sum(vw(t) for t in toks[idx:])
        target = rem_w / rem_lines
        best_j, best_sc, acc = idx + 1, 1e9, 0.0
        for j in range(idx + 1, len(toks)):
            acc += vw(toks[j - 1])
            if acc > max_chars and j > idx + 1:
                break
            rest_w = rem_w - acc
            over = max(0.0, rest_w - (rem_lines - 1) * max_chars)
            bonus = 2.2 if (toks[j - 1] in "，,。、；;：: " and acc >= 3.0 and rest_w >= 2.0) else 0.0
            sc = abs(acc - target) + over * 10.0 - bonus
            if sc < best_sc:
                best_sc, best_j = sc, j
        out.append("".join(toks[idx:best_j]).strip())
        idx = best_j
    return "\n".join(x for x in out if x)


def ensure_sfx_map() -> Dict[str, Path]:
    # P5：优先用新音效库（assets/sfx/sfx_map.json → v5_roles，旧根目录廉价音效已移入 _legacy_backup/）
    try:
        from v2_audio import v5_sfx_map
        lib_map = v5_sfx_map()
    except Exception as e:  # noqa: BLE001
        print(f"[build_capcut_draft] WARN: 新音效库不可用，回退旧逻辑：{e}")
        lib_map = None
    if lib_map:
        any_sfx = next(iter(lib_map.values()))
        for n in ["pop", "swoosh", "chime", "nd_sub_whoosh", "nd_soft_tick", "nd_card_glide", "nd_glass_chime"]:
            lib_map.setdefault(n, any_sfx)
        return lib_map
    sfx_dir = ROOT_DIR / "assets" / "sfx"
    sfx_dir.mkdir(parents=True, exist_ok=True)
    names = ["pop", "swoosh", "chime", "nd_sub_whoosh", "nd_soft_tick", "nd_card_glide", "nd_glass_chime"]
    out: Dict[str, Path] = {}
    for n in names:
        p = sfx_dir / f"{n}.wav"
        if p.is_file():
            out[n] = p
    # 若某个音效缺失，使用已存在音效或合成轻音效兜底
    if not out:
        sample_rate = 44100
        p = sfx_dir / "nd_soft_tick.wav"
        samples = [
            int(8000 * math.exp(-i / 1200.0) * math.sin(2.0 * math.pi * 320.0 * (i / sample_rate)))
            for i in range(int(sample_rate * 0.14))
        ]
        with wave.open(str(p), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sample_rate)
            wf.writeframes(b"".join(struct.pack("<h", x) for x in samples))
        out["nd_soft_tick"] = p
    any_sfx = next(iter(out.values()))
    for n in names:
        out.setdefault(n, any_sfx)
    return out


ASPECT_TAGS = {"16:9": ("16x9", "16-9", "16_9", "横屏"), "9:16": ("9x16", "9-16", "9_16", "竖屏"), "3:4": ("3x4", "3-4", "3_4")}


def aspect_key(canvas: Optional[Tuple[int, int]]) -> Optional[str]:
    if not canvas:
        return None
    r = canvas[0] / canvas[1]
    return min(((k, abs(r - (int(k.split(':')[0]) / int(k.split(':')[1])))) for k in ASPECT_TAGS), key=lambda q: q[1])[0]


def pick_by_aspect(cands: List[Path], canvas: Optional[Tuple[int, int]]) -> Optional[Path]:
    """P5.1：片头片尾优先取文件名带当前画幅标记（_9x16 / _3x4 / _16x9）的；带别的画幅标记的排后"""
    if not cands:
        return None
    ak = aspect_key(canvas)
    if not ak:
        return cands[0]
    own = [p for p in cands if any(t in p.stem.lower() for t in ASPECT_TAGS[ak])]
    neutral = [p for p in cands if not any(t in p.stem.lower() for ts in ASPECT_TAGS.values() for t in ts)]
    return (own or neutral or cands)[0]


def brand_fit(mat: Any, canvas: Tuple[int, int], path: Path, role: str, cfg: Dict[str, Any]) -> Tuple[bool, Optional[Any], float]:
    """片头片尾画幅 / 响度适配 → (挂不挂, ClipSettings, 音量线性值)。画幅不符：crop = 居中裁切铺满（cover）+ WARN；skip = 红字告警跳过"""
    import pyJianYingDraft as draft
    W, H = canvas
    vw, vh = int(getattr(mat, "width", 0) or 0), int(getattr(mat, "height", 0) or 0)
    clip = None
    if vw and vh and abs(vw / vh - W / H) > 0.02:
        mode = str(cfg.get("mismatch", "crop"))
        if mode == "skip":
            print(f"\033[91m[build_capcut_draft] WARN: {role} {path.name} 是 {vw}×{vh}，与画布 {W}×{H} 画幅不符 → 跳过（brand.mismatch=skip；请补一版 _{aspect_key(canvas).replace(':', 'x')} 素材）\033[0m")
            return False, None, 1.0
        k = max(W / vw, H / vh) / min(W / vw, H / vh)
        clip = draft.ClipSettings(scale_x=k, scale_y=k)
        print(f"\033[93m[build_capcut_draft] WARN: {role} {path.name} 是 {vw}×{vh}，画布 {W}×{H} → 居中裁切铺满（×{k:.2f}，不留黑边；建议补一版 _{aspect_key(canvas).replace(':', 'x')} 素材）\033[0m")
    vol = 1.0
    try:
        from v2_audio import decode, lufs
        x = decode(path)
        L = lufs(x)
        if L > -70:
            g = max(-float(cfg.get("maxGainDb", 12)), min(float(cfg.get("maxGainDb", 12)), float(cfg.get("targetLufs", -20)) - L))
            vol = round(10 ** (g / 20), 4)
            print(f"[build_capcut_draft] {role} 响度 {L:.1f} LUFS → 目标 {cfg.get('targetLufs', -20)} LUFS（{g:+.1f} dB）")
    except Exception as e:  # noqa: BLE001
        print(f"[build_capcut_draft] {role} 无音轨 / 测响度失败（{e}），音量保持 1.0")
    return True, clip, vol


def scan_brand_and_bgm(episode_dir: Path, no_bgm: bool = False, canvas: Optional[Tuple[int, int]] = None) -> Dict[str, Optional[Path]]:
    brand_dir = ROOT_DIR / "assets" / "brand"
    bgm_dir = ROOT_DIR / "assets" / "bgm"
    intro_file: Optional[Path] = None
    outro_file: Optional[Path] = None
    watermark_file: Optional[Path] = None
    bgm_file: Optional[Path] = None
    intro_c: List[Path] = []
    outro_c: List[Path] = []

    ep_name = episode_dir.name.lower()
    customs_kws = (
        "报关", "1039", "9610", "外贸", "集装箱", "集装", "海运", "航运",
        "船司", "出口", "货代", "清关", "结汇", "退税", "买单", "出海", "fba", "佰仕嘉",
    )
    stock_kws = ("复盘", "量化", "股票", "a股", "打板", "交易", "etf", "大盘", "个股", "金融", "选股", "逍遥")
    customs_file_kws = ("报关", "外贸", "货代", "出海", "佰仕嘉")
    stock_file_kws = ("复盘", "量化", "股票", "a股", "打板", "交易", "金融", "逍遥")

    hit_c = any(k in ep_name for k in customs_kws)
    hit_s = any(k in ep_name for k in stock_kws)
    channel = "customs" if (hit_c and not hit_s) else ("stock" if (hit_s and not hit_c) else "unknown")

    if channel == "unknown":
        sample_txt = ""
        for fname in ("script.txt", "narrative.json"):
            fp = episode_dir / fname
            if fp.is_file():
                for enc in ("utf-8-sig", "utf-8", "gb18030"):
                    try:
                        sample_txt = fp.read_text(encoding=enc)[:2000].lower()
                        break
                    except Exception:
                        continue
                if sample_txt:
                    break
        if sample_txt:
            c_txt_kws = (
                "报关", "外贸", "货代", "集装箱", "海运", "船司", "船东", "清关",
                "出口", "结汇", "退税", "1039", "9610", "订舱", "提柜", "装柜", "目的港", "海运费", "滞箱费",
            )
            s_txt_kws = (
                "a股", "复盘", "涨停", "跌停", "k线", "成交额", "主力", "龙虎榜",
                "大盘", "板块", "仓位", "量化", "etf", "机构净买", "竞价", "选股",
            )
            c_score = sum(1 for k in c_txt_kws if k in sample_txt)
            s_score = sum(1 for k in s_txt_kws if k in sample_txt)
            if c_score > s_score and c_score >= 2:
                channel = "customs"
            elif s_score > c_score and s_score >= 2:
                channel = "stock"

    for s_dir in (episode_dir, episode_dir.parent, brand_dir):
        if not s_dir.is_dir():
            continue
        is_shared_dir = s_dir != episode_dir
        for p in sorted(s_dir.iterdir()):
            if not p.is_file():
                continue
            stem = p.stem.lower()
            ext = p.suffix.lower()
            if ext in {".mp4", ".mov", ".mkv"}:
                if is_shared_dir:
                    is_c_file = any(k in stem for k in customs_file_kws)
                    is_s_file = any(k in stem for k in stock_file_kws)
                    if channel == "customs" and is_s_file:
                        continue
                    if channel == "stock" and is_c_file:
                        continue
                    if channel == "unknown" and (is_c_file or is_s_file):
                        continue
                if stem.startswith("intro") or "片头" in stem:
                    intro_c.append(p)
                elif stem.startswith("outro") or "片尾" in stem:
                    outro_c.append(p)
            if watermark_file is None and stem.startswith(("watermark", "logo", "badge")) and ext in {".png", ".webp", ".jpg"}:
                watermark_file = p

    intro_file, outro_file = pick_by_aspect(intro_c, canvas), pick_by_aspect(outro_c, canvas)  # P5.1：按画幅匹配
    # P5：三级选曲 + 一键开关（当期 *bgm* 音频，与 voiceover / myvideo 严格隔离 → assets/bgm/<频道>/ → assets/bgm/BGM.mp3）
    try:
        from v2_audio import select_bgm
        bgm_file, why = select_bgm(episode_dir, no_bgm=no_bgm)
        print(f"[build_capcut_draft] BGM：{bgm_file.name if bgm_file else '不挂'} · {why}")
    except Exception as e:  # noqa: BLE001
        print(f"[build_capcut_draft] WARN: BGM 选曲失败，回退扫描 assets/bgm/：{e}")
        if bgm_dir.is_dir() and not no_bgm:
            for p in sorted(bgm_dir.iterdir()):
                if p.is_file() and p.suffix.lower() in {".wav", ".mp3", ".m4a", ".flac"}:
                    bgm_file = p
                    break

    return {"intro": intro_file, "outro": outro_file, "watermark": watermark_file, "bgm": bgm_file}


def update_draft_folder_metadata(
    draft_dir_path: Path,
    draft_name: str,
    draft_uuid: str,
    duration_us: int,
    materials_size: int,
    first_video_path: Optional[Path],
    episode_dir: Path,
) -> None:
    now_us = int(time.time() * 1_000_000)
    now_sec = int(time.time())
    fold_str = str(draft_dir_path.resolve()).replace("\\", "/")
    root_str = str(draft_dir_path.resolve().parent).replace("\\", "/")
    drive_str = draft_dir_path.resolve().drive or "D:"

    if first_video_path and first_video_path.is_file():
        extract_draft_cover_images(first_video_path, draft_dir_path / "draft_cover.jpg", episode_cover_png=episode_dir / "cover.png")

    meta_path = draft_dir_path / "draft_meta_info.json"
    meta_data: Dict[str, Any] = {}
    if meta_path.is_file():
        try:
            meta_data = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            meta_data = {}

    meta_data.update({
        "cloud_draft_cover": True,
        "cloud_draft_sync": True,
        "draft_cover": "draft_cover.jpg",
        "draft_fold_path": fold_str,
        "draft_id": draft_uuid,
        "draft_name": draft_name,
        "draft_removable_storage_device": drive_str,
        "draft_root_path": root_str,
        "draft_timeline_materials_size_": materials_size,
        "tm_draft_create": now_us,
        "tm_draft_modified": now_us,
        "tm_draft_removed": 0,
        "tm_duration": duration_us,
    })
    meta_path.write_text(json.dumps(meta_data, ensure_ascii=False), encoding="utf-8")

    (draft_dir_path / "draft_settings").write_text(
        f"[General]\r\ndraft_create_time={now_sec}\r\ndraft_last_edit_time={now_sec}\r\n"
        "real_edit_seconds=60\r\nreal_edit_keys=4\r\ncloud_last_modify_platform=windows\r\n",
        encoding="utf-8",
    )
    content_path = draft_dir_path / "draft_content.json"
    if content_path.is_file():
        shutil.copyfile(content_path, draft_dir_path / "draft_content.json.bak")
        shutil.copyfile(content_path, draft_dir_path / "template-2.tmp")


def register_in_capcut_root_meta(
    meta_root_dir: Path,
    draft_folder_path: Path,
    draft_name: str,
    draft_uuid: str,
    duration_us: int,
    materials_size: int,
) -> None:
    root_meta_path = meta_root_dir / "root_meta_info.json"
    if not root_meta_path.is_file():
        return
    try:
        data = json.loads(root_meta_path.read_text(encoding="utf-8"))
        store = [item for item in data.get("all_draft_store", []) if item.get("draft_name") != draft_name]
        now_us = int(time.time() * 1_000_000)
        fold_str = str(draft_folder_path.resolve()).replace("\\", "/")
        root_str = str(draft_folder_path.resolve().parent).replace("\\", "/")

        store.insert(0, {
            "cloud_draft_cover": True,
            "cloud_draft_sync": True,
            "draft_cover": fold_str + "\\draft_cover.jpg",
            "draft_fold_path": fold_str,
            "draft_id": draft_uuid,
            "draft_json_file": fold_str + "\\draft_content.json",
            "draft_name": draft_name,
            "draft_root_path": root_str,
            "draft_timeline_materials_size": materials_size,
            "streaming_edit_draft_ready": True,
            "tm_draft_create": now_us,
            "tm_draft_modified": now_us,
            "tm_draft_removed": 0,
            "tm_duration": duration_us,
        })
        data["all_draft_store"] = store
        data["draft_ids"] = len(store)
        root_meta_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    except Exception as e:
        print(f"[build_capcut_draft] 更新 root_meta_info.json 提示: {e}")


def assemble_capcut_draft(
    episode_dir: Path,
    draft_name: str,
    audio_path: Path,
    grid_data: Dict[str, Any],
    plan: Dict[str, Any],
    rendered_clips: List[Dict[str, Any]],
    canvas: Optional[Tuple[int, int]] = None,
    sfx_events: Optional[List[Dict[str, Any]]] = None,
    sub_cfg: Optional[Dict[str, Any]] = None,
    v2_bgm: Optional[Path] = None,
    no_bgm: bool = False,
) -> List[Path]:
    """canvas / sfx_events / sub_cfg 仅 V2 引擎传入：画幅、句级音效（v2_compile 已按 1.0s 独立短冷却筛过）、
    字幕位置与字号；三者缺省时与 V5 产线逐字节一致。"""
    import pyJianYingDraft as draft

    cfg = load_config()
    candidate_dirs = [
        Path(cfg.get("capcut_custom_draft_dir", "D:/Program Files (x86)/CapCut Drafts")),
        Path(cfg.get("capcut_draft_dir", "C:/Users/loone/AppData/Local/CapCut/User Data/Projects/com.lveditor.draft")),
    ]
    existing_dirs = [d for d in candidate_dirs if d.is_dir()]
    if not existing_dirs:
        local_fallback = episode_dir / "capcut_drafts"
        local_fallback.mkdir(parents=True, exist_ok=True)
        existing_dirs = [local_fallback]

    target_draft_root = existing_dirs[0]
    width, height = canvas if canvas else (1920, 1080)
    fps = 30
    total_duration = float(grid_data.get("total_duration", 15.0))
    subtitles = grid_data.get("subtitles", [])

    sig = detect_local_capcut_signature(existing_dirs, exclude_draft_name=draft_name)
    draft_uuid = str(uuid.uuid4()).upper()
    sfx_map = ensure_sfx_map()
    brand_bgm = scan_brand_and_bgm(episode_dir, no_bgm=no_bgm, canvas=canvas)
    try:
        brand_cfg = json.loads((ROOT_DIR / "studio" / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8")).get("brand") or {}
    except Exception:  # noqa: BLE001
        brand_cfg = {}

    role_sfx = {
        "opening": sfx_map["nd_glass_chime"],
        "entrance": sfx_map["nd_card_glide"],
        "transition": sfx_map["nd_sub_whoosh"],
        "camera": sfx_map["nd_sub_whoosh"],
        "data": sfx_map["nd_soft_tick"],
        "emphasis": sfx_map["chime"],
        "typography": sfx_map["nd_soft_tick"],
        "ui": sfx_map["nd_card_glide"],
        "ambient": sfx_map["nd_glass_chime"],
    }

    materials_size = audio_path.stat().st_size if audio_path.is_file() else 0
    for c in rendered_clips:
        vp = Path(c["resolved_video_path"])
        if vp.is_file():
            materials_size += vp.stat().st_size

    df = draft.DraftFolder(str(target_draft_root))
    script = df.create_draft(draft_name, width, height, fps, allow_replace=True)

    video_track = script.append_track(draft.TrackSpec(draft.TrackType.video, "Motion_Video"))
    watermark_track = (
        script.append_track(draft.TrackSpec(draft.TrackType.video, "Brand_Watermark"))
        if brand_bgm["watermark"] is not None
        else None
    )
    text_track = script.append_track(draft.TrackSpec(draft.TrackType.text, "Editable_Subtitles"))
    audio_track = script.append_track(draft.TrackSpec(draft.TrackType.audio, "Voiceover_Audio"))
    sfx_track = script.append_track(draft.TrackSpec(draft.TrackType.audio, "UI_SFX_Audio"))
    bgm_track = script.append_track(draft.TrackSpec(draft.TrackType.audio, "BGM_Ambient_Audio"))

    video_cursor_us = 0
    intro_offset_us = 0

    if brand_bgm["intro"] is not None:
        v_intro_mat = draft.VideoMaterial(str(brand_bgm["intro"].resolve()))
        use_, clip_, vol_ = brand_fit(v_intro_mat, (width, height), brand_bgm["intro"], "片头", brand_cfg) if canvas else (True, None, 1.0)
        if use_:
            intro_dur_us = max(100_000, int(v_intro_mat.duration))
            script.add_segment(
                draft.VideoSegment(v_intro_mat, draft.Timerange(0, intro_dur_us), source_timerange=draft.Timerange(0, intro_dur_us), volume=vol_, clip_settings=clip_),
                video_track,
            )
            video_cursor_us += intro_dur_us
            intro_offset_us = intro_dur_us
        else:
            brand_bgm["intro"] = None

    # 主配音轨（P5.1：单声道 WAV 在剪映按声像律左右各 −3 dB 播放——1122 成片人声比源低 3 dB 的根因 → 单声道补 +3 dB，原 WAV 只读不动）
    audio_file_dur = get_audio_duration(audio_path) or total_duration
    audio_dur_us = max(100_000, int(round(min(total_duration, audio_file_dur) * 1_000_000)))
    voice_vol = 1.0
    try:
        import wave
        with wave.open(str(audio_path), "rb") as wf_:
            if wf_.getnchannels() == 1:
                voice_vol = round(10 ** (3.0 / 20), 4)
                print(f"[build_capcut_draft] 配音是单声道 → 草稿人声轨 +3 dB（音量 {voice_vol}），抵消剪映声像律 −3 dB")
    except Exception:  # noqa: BLE001
        pass
    script.add_segment(
        draft.AudioSegment(str(audio_path.resolve()), draft.Timerange(intro_offset_us, audio_dur_us), volume=voice_vol),
        audio_track,
    )

    # 视频轨 + 声画咬合微音效轨（间隔 >= 3.6s，严防轰炸与同轨重叠）
    last_sfx_trigger_us = -9_999_999
    last_sfx_end_us = -9_999_999

    for idx, clip in enumerate(rendered_clips):
        v_path = clip["resolved_video_path"]
        v_mat = draft.VideoMaterial(v_path)
        clip_dur_sec = float(clip.get("duration", 5.0))
        clip_dur_us = max(100_000, int(round(clip_dur_sec * 1_000_000)))
        mat_dur_us = max(100_000, int(v_mat.duration))

        # 若复用的是较短的预览视频样片，自动通过 speed 微调或截断确保草稿轨道 100% 时长闭合无黑缝
        src_dur_us = min(clip_dur_us, mat_dur_us)
        clip_start_us = video_cursor_us
        clip_end_us = clip_start_us + clip_dur_us

        video_seg = draft.VideoSegment(
            v_mat,
            draft.Timerange(clip_start_us, src_dur_us),
            source_timerange=draft.Timerange(0, src_dur_us),
        )
        script.add_segment(video_seg, video_track)

        # 若样片短于段落，自动续接一段尾部定格/循环补齐，彻底消灭黑场缝隙
        rem_video_us = clip_dur_us - src_dur_us
        fill_cursor_us = clip_start_us + src_dur_us
        while rem_video_us >= 100_000:
            chunk_us = min(rem_video_us, mat_dur_us)
            tail_seg = draft.VideoSegment(
                v_mat,
                draft.Timerange(fill_cursor_us, chunk_us),
                source_timerange=draft.Timerange(max(0, mat_dur_us - chunk_us), chunk_us),
            )
            script.add_segment(tail_seg, video_track)
            fill_cursor_us += chunk_us
            rem_video_us -= chunk_us

        if sfx_events is None and clip_start_us - last_sfx_trigger_us >= 3_600_000:
            chosen_sfx = role_sfx.get(str(clip.get("role", "")), sfx_map["nd_soft_tick"])
            sfx_dur_sec = get_audio_duration(chosen_sfx) or 0.25
            sfx_dur_us = max(50_000, int(round(sfx_dur_sec * 1_000_000)))
            entry_sfx_start_us = max(intro_offset_us, clip_start_us)
            if entry_sfx_start_us >= last_sfx_end_us + 80_000 and entry_sfx_start_us + sfx_dur_us <= clip_end_us:
                script.add_segment(
                    draft.AudioSegment(
                        str(chosen_sfx.resolve()),
                        draft.Timerange(entry_sfx_start_us, sfx_dur_us),
                        source_timerange=draft.Timerange(0, sfx_dur_us),
                        volume=0.55,
                    ),
                    sfx_track,
                )
                last_sfx_trigger_us = entry_sfx_start_us
                last_sfx_end_us = entry_sfx_start_us + sfx_dur_us

        video_cursor_us += clip_dur_us

    body_end_us = video_cursor_us

    # V2：句级音效（P5：v2_plan.sfx 的材质槽位 → v2_audio.sfx_schedule 选文件 / 起点 = 事件帧 − hit_ms / 槽位增益 / 备选轮换 / 限频；
    # 真实音效 0.3~1.5s，同轨放不下的分到 UI_SFX_Audio_2 / _3，不再丢弃）
    if sfx_events:
        from v2_audio import AU, assign_lanes, sfx_schedule
        lanes = {0: sfx_track}
        placed = 0
        for e in assign_lanes(sfx_schedule(sfx_events, fps), max_lanes=int(AU["sfx"]["maxLanes"])):
            st_us = intro_offset_us + int(round(e["t"] * 1_000_000))
            du_us = max(50_000, int(round(e["dur"] * 1_000_000)))
            if st_us + du_us > body_end_us:
                continue
            if e["lane"] not in lanes:
                lanes[e["lane"]] = script.append_track(draft.TrackSpec(draft.TrackType.audio, f"UI_SFX_Audio_{e['lane'] + 1}"))
            script.add_segment(
                draft.AudioSegment(str(Path(e["path"]).resolve()), draft.Timerange(st_us, du_us), source_timerange=draft.Timerange(0, du_us), volume=float(e["vol"])),
                lanes[e["lane"]],
            )
            placed += 1
        print(f"[build_capcut_draft] V2 句级音效 {placed}/{len(sfx_events)} 个 · {len(lanes)} 条音效轨")

    if brand_bgm["outro"] is not None:
        v_outro_mat = draft.VideoMaterial(str(brand_bgm["outro"].resolve()))
        use_, clip_, vol_ = brand_fit(v_outro_mat, (width, height), brand_bgm["outro"], "片尾", brand_cfg) if canvas else (True, None, 1.0)
        if use_:
            outro_dur_us = max(100_000, int(v_outro_mat.duration))
            script.add_segment(
                draft.VideoSegment(
                    v_outro_mat,
                    draft.Timerange(video_cursor_us, outro_dur_us),
                    source_timerange=draft.Timerange(0, outro_dur_us),
                    volume=vol_,
                    clip_settings=clip_,
                ),
                video_track,
            )
            video_cursor_us += outro_dur_us
        else:
            brand_bgm["outro"] = None

    final_duration_us = max(int(script.duration), intro_offset_us + audio_dur_us, video_cursor_us)

    if watermark_track is not None and brand_bgm["watermark"] is not None:
        script.add_segment(
            draft.VideoSegment(
                str(brand_bgm["watermark"].resolve()),
                draft.Timerange(0, final_duration_us),
                clip_settings=draft.ClipSettings(scale_x=0.18, scale_y=0.18, transform_x=0.78, transform_y=0.82),
            ),
            watermark_track,
        )

    # BGM 轨：V2 = 离线压音成品（EQ + 呼吸包络已烘焙，0dB 直挂、不写关键帧）；V5 = -24dB 循环铺底
    if sfx_events is not None:
        if v2_bgm is not None and Path(v2_bgm).is_file():
            bgm_stop_us = body_end_us if brand_bgm["outro"] is not None else final_duration_us
            seg_us = min(int(round((get_audio_duration(Path(v2_bgm)) or 0.0) * 1_000_000)), bgm_stop_us - intro_offset_us)
            if seg_us >= 100_000:
                script.add_segment(
                    draft.AudioSegment(str(Path(v2_bgm).resolve()), draft.Timerange(intro_offset_us, seg_us), source_timerange=draft.Timerange(0, seg_us), volume=1.0),
                    bgm_track,
                )
        elif not no_bgm:  # P5.1：没被显式关闭却没挂上 BGM —— 红字报警（旧版只打一行普通日志，1122 两版成片无 BGM 无人察觉）
            print("\033[91m" + "=" * 72 + "\n[build_capcut_draft] ERROR: 本草稿没有 BGM 轨！选曲结果为空（检查 assets/bgm/ 是否存在曲目，或 narrative.v2.bgm）。\n"
                  "  如确实不要 BGM，请显式 --no-bgm 或 narrative.v2.bgm=false\n" + "=" * 72 + "\033[0m")
    elif brand_bgm["bgm"] is not None:
        bgm_path = brand_bgm["bgm"]
        bgm_src_dur_sec = max(1.0, get_audio_duration(bgm_path) or 30.0)
        bgm_src_dur_us = max(1_000_000, int(round(bgm_src_dur_sec * 1_000_000)))
        bgm_cursor_us = intro_offset_us
        bgm_stop_us = body_end_us if brand_bgm["outro"] is not None else final_duration_us
        bgm_vol_linear = round(10.0 ** (-24.0 / 20.0), 4)
        while bgm_cursor_us < bgm_stop_us:
            seg_us = min(bgm_src_dur_us, bgm_stop_us - bgm_cursor_us)
            if seg_us < 100_000:
                break
            script.add_segment(
                draft.AudioSegment(
                    str(bgm_path.resolve()),
                    draft.Timerange(bgm_cursor_us, seg_us),
                    source_timerange=draft.Timerange(0, seg_us),
                    volume=bgm_vol_linear,
                ),
                bgm_track,
            )
            bgm_cursor_us += seg_us

    # 原生单行字幕轨（直接吃 .srt 切分结果，零漂移）
    theme_name = str(plan.get("world") or plan.get("theme") or "warm_paper").lower()  # V2 plan 用 world 键
    is_light_theme = theme_name in {"warm_paper", "paper", "porcelain", "editorial_gray", "modern_light", "sand"}
    base_text_color = (0.094, 0.094, 0.106) if is_light_theme else (1.0, 1.0, 1.0)
    border_color = (1.0, 1.0, 1.0) if is_light_theme else (0.0, 0.0, 0.0)
    highlight_rgb = (0.784, 0.118, 0.118) if is_light_theme else (0.95, 0.72, 0.08)

    sub_mlw = float((sub_cfg or {}).get("maxLineWidth", 0.82))
    sub_mc = int((sub_cfg or {}).get("maxChars", 0) or 0)
    prev_end_us = intro_offset_us
    for sub in subtitles:
        text_str = balance_lines(str(sub.get("text", "")).strip(), sub_mc)
        if not text_str:
            continue
        st_us = max(prev_end_us, intro_offset_us + int(round(float(sub["start"]) * 1_000_000)))
        ed_us = max(st_us + 200_000, intro_offset_us + int(round(float(sub["end"]) * 1_000_000)))
        dur_us = ed_us - st_us
        prev_end_us = ed_us

        script.add_segment(
            draft.TextSegment(
                text_str,
                draft.Timerange(st_us, dur_us),
                style=draft.TextStyle(
                    size=float((sub_cfg or {}).get("size", 7.0)),
                    bold=True,
                    color=base_text_color,
                    align=1,
                    auto_wrapping=bool((sub_cfg or {}).get("wrap", False)),
                    max_line_width=sub_mlw,  # P5.1：9:16 = 0.72 → 字幕右缘 ≤ 540 + 0.36×1080 ≈ 929 < 交互区 940
                ),
                clip_settings=draft.ClipSettings(transform_y=float((sub_cfg or {}).get("transform_y", -0.78))),
                border=draft.TextBorder(color=border_color, width=44.0),
            ),
            text_track,
        )

    script.duration = final_duration_us
    script.content["id"] = draft_uuid
    script.content["version"] = sig["version"]
    script.content["new_version"] = sig["new_version"]
    script.content["platform"] = sig["platform"]
    script.content["last_modified_platform"] = sig["last_modified_platform"]
    script.content["config"]["export_range"] = {"start": 0, "duration": final_duration_us}
    script.content["config"]["zoom_info_params"] = {"zoom_ratio": 1.0, "offset_x": 0.0, "offset_y": 0.0}
    script.save()

    draft_dir_path = target_draft_root / draft_name
    content_json_path = draft_dir_path / "draft_content.json"
    content_obj = json.loads(content_json_path.read_text(encoding="utf-8"))
    for mat_list_key in ("audios", "videos"):
        for item in content_obj.get("materials", {}).get(mat_list_key, []):
            if "path" in item and isinstance(item["path"], str):
                item["path"] = item["path"].replace("\\", "/")

    for text_item in content_obj.get("materials", {}).get("texts", []):
        raw_content = text_item.get("content")
        if not raw_content or not isinstance(raw_content, str):
            continue
        try:
            parsed_content = json.loads(raw_content)
            txt_val = str(parsed_content.get("text", ""))
            styles_arr = parsed_content.get("styles", [])
            if txt_val and styles_arr:
                parsed_content["styles"] = build_highlighted_subtitle_styles(
                    txt_val,
                    styles_arr[0],
                    highlight_color=highlight_rgb,
                    highlight_scale=1.15,
                )
                text_item["content"] = json.dumps(parsed_content, ensure_ascii=False)
        except Exception:
            continue

    content_json_path.write_text(json.dumps(content_obj, ensure_ascii=False), encoding="utf-8")

    first_vid = Path(rendered_clips[0]["resolved_video_path"]) if rendered_clips else None
    update_draft_folder_metadata(
        draft_dir_path=draft_dir_path,
        draft_name=draft_name,
        draft_uuid=draft_uuid,
        duration_us=final_duration_us,
        materials_size=materials_size,
        first_video_path=first_vid,
        episode_dir=episode_dir,
    )

    for m_dir in existing_dirs:
        if m_dir.resolve() != target_draft_root.resolve():
            dup_dir = m_dir / draft_name
            if dup_dir.is_dir():
                shutil.rmtree(dup_dir, ignore_errors=True)
        register_in_capcut_root_meta(
            meta_root_dir=m_dir,
            draft_folder_path=draft_dir_path,
            draft_name=draft_name,
            draft_uuid=draft_uuid,
            duration_us=final_duration_us,
            materials_size=materials_size,
        )

    print(f"[build_capcut_draft] ✅ 5 轨国际版剪映草稿已生成: {draft_dir_path} (总长 {final_duration_us / 1_000_000:.2f}s)")
    return [draft_dir_path]


def run_full_pipeline(
    episode_dir: Path,
    draft_name: Optional[str] = None,
    theme: str = "warm_paper",
    render_mode: str = "parameterized",
    pick_file: Optional[Path] = None,
    force_render: bool = False,
    max_render_clips: Optional[int] = None,
    profile: Optional[str] = None,
    semantic: bool = True,
    engine: str = "v5",
    aspect: Optional[str] = None,
    world: Optional[str] = None,
    no_bgm: bool = False,
) -> Dict[str, Any]:
    episode_dir = episode_dir.resolve()
    draft_name = draft_name or episode_dir.name
    studio_dir = ROOT_DIR / "studio"

    if engine == "v2":
        # V2 叙事世界引擎：预处理 → 编译 + 门禁（--strict）→ 一次 bundle + 分块渲染（静音）→ 剪映总装
        # （原配音 WAV / 原生 SRT 字幕 / 句级 UI_SFX_Audio / BGM / 水印）。不读写 episode_plan.json。
        grid_data, _ = prepare_episode(episode_dir)
        cmd = [sys.executable, str(PIPELINE_DIR / "v2_compile.py"), "--episode", str(episode_dir), "--strict"]
        if aspect:
            cmd += ["--aspect", aspect]
        if world:
            cmd += ["--world", world]
        subprocess.run(cmd, cwd=str(ROOT_DIR), check=True)
        v2_plan_path = episode_dir / "v2_plan.json"
        subprocess.run([sys.executable, str(PIPELINE_DIR / "v2_render.py"), "--plan", str(v2_plan_path)] + (["--force"] if force_render else []), cwd=str(ROOT_DIR), check=True)
        v2_plan = json.loads(v2_plan_path.read_text(encoding="utf-8"))
        manifest = json.loads((episode_dir / "v2_render" / "manifest.json").read_text(encoding="utf-8"))
        spec = json.loads((studio_dir / "src" / "v2" / "v2_spec.json").read_text(encoding="utf-8"))
        asp = spec["aspects"][v2_plan["aspect"]]
        rdir = episode_dir / "v2_render"
        # P5.1：manifest 分块按当前期号目录解析（旧 manifest 是绝对路径：复制期号目录后会指回原目录的分块 → 同名文件在本目录就用本目录的）
        clips = [{"resolved_video_path": str(rdir / Path(c["path"]).name if (rdir / Path(c["path"]).name).is_file() else Path(c["path"])), "duration": c["frames"] / 30.0, "role": ""} for c in manifest["chunks"]]
        foreign = [c["resolved_video_path"] for c in clips if Path(c["resolved_video_path"]).resolve().parent != rdir.resolve()]
        if foreign:
            raise SystemExit(f"[build_capcut_draft] ERROR: manifest 分块不在本期 v2_render/ 下（复制目录串数据）：{foreign[:2]}")
        audio_path = ensure_audio_wav(episode_dir, target_duration=float(grid_data["total_duration"]))
        # P5-A：BGM 三级选曲 → 人声避让 EQ + 呼吸压音包络，离线烘焙成 _v2_bgm_ducked.wav（原配音 WAV 只读，绝不切割）
        from v2_audio import render_bgm, select_bgm
        bgm_src, why = select_bgm(episode_dir, no_bgm=no_bgm)
        v2_bgm = None
        if bgm_src is not None:
            v2_bgm, meta = render_bgm(episode_dir, bgm_src, audio_path, v2_plan, grid_data)
            print(f"[build_capcut_draft] BGM {bgm_src.name}（{why}）→ {v2_bgm.name} · 开场/停顿 {meta.get('lufs_lift')} · 讲解 {meta.get('lufs_speech')} · 冲击 {meta.get('lufs_impact')} LUFS")
        else:
            print(f"[build_capcut_draft] BGM 不挂：{why}")
        draft_paths = assemble_capcut_draft(
            episode_dir=episode_dir, draft_name=draft_name, audio_path=audio_path, grid_data=grid_data,
            plan=v2_plan, rendered_clips=clips, canvas=(asp["w"], asp["h"]), sfx_events=v2_plan.get("sfx") or [], sub_cfg=asp.get("sub"),
            v2_bgm=v2_bgm, no_bgm=no_bgm,
        )
        return {"episode": episode_dir.name, "engine": "v2", "draft_paths": [str(p) for p in draft_paths], "chunks": len(clips), "total_duration": grid_data["total_duration"]}

    # 1. 预处理 SRT 与素材
    grid_data, _ = prepare_episode(episode_dir)

    # 2. 生成或读取 episode_plan.json
    plan_path = episode_dir / "episode_plan.json"
    if not plan_path.is_file() or force_render or pick_file:
        plan = auto_match_episode(episode_dir, theme=theme, render_mode=render_mode, pick_file=pick_file)
    else:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))

    # 2.5 V5 语义分级后处理（0 Token 确定性：S 级阅读舱 / A 级跟读标注 / 防重复冷却；幂等，可反复运行）
    if semantic:
        plan = run_semantic_pass(episode_dir, profile=profile)

    # 2.6 V9 PresenterLayer（真人出镜三态融合）：自动开关——仅当 work/<期号>/myvideo.mp4 存在时激活，
    # 不存在时（如 A 股复盘）0 开销、0 副作用。必须在 S 级同主图合并（2.5 内）之后才能拿到最终段落窗口，
    # 又必须在 --strict 校验与渲染之前把 presenter.videoUrl 落盘，否则 Remotion 渲染时读不到切片路径。
    presenter_changed = prepare_presenter_slices(episode_dir, plan, ROOT_DIR)
    if presenter_changed:
        plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
        print("[build_capcut_draft] PresenterLayer 切片路径已写回 episode_plan.json")

    # 3. 执行 --strict 门禁校验
    subprocess.run(
        ["node", str(PIPELINE_DIR / "validate_plan.mjs"), "--plan", str(plan_path), "--strict"],
        cwd=str(ROOT_DIR),
        check=True,
    )

    # 4. 渲染或复用 Remotion 切片
    rendered_clips = render_plan_clips_with_studio(
        episode_dir=episode_dir,
        plan=plan,
        studio_dir=studio_dir,
        force_render=force_render,
        max_render_clips=max_render_clips,
    )

    # 5. 准备音频并组装 5 轨 CapCut 草稿
    audio_path = ensure_audio_wav(episode_dir, target_duration=float(grid_data["total_duration"]))
    draft_paths = assemble_capcut_draft(
        episode_dir=episode_dir,
        draft_name=draft_name,
        audio_path=audio_path,
        grid_data=grid_data,
        plan=plan,
        rendered_clips=rendered_clips,
        no_bgm=no_bgm,
    )

    return {
        "episode": episode_dir.name,
        "draft_name": draft_name,
        "draft_paths": [str(p) for p in draft_paths],
        "clip_count": len(rendered_clips),
        "total_duration": grid_data["total_duration"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="16:9 菜谱驱动一键自动匹配 + Remotion 分段切片 + 国际版剪映 5 轨总装")
    parser.add_argument("--episode", required=True, help="当期工作目录，如 work/20261122_复盘")
    parser.add_argument("--draft-name", default=None, help="剪映草稿名称（默认取文件夹名）")
    parser.add_argument("--theme", default="warm_paper", help="主题色板: warm_paper / porcelain / sand / tech_dark / graphite / lime / ember / aurora")
    parser.add_argument("--mode", default="parameterized", choices=["parameterized", "raw_demo", "hybrid_overlay"], help="渲染模式")
    parser.add_argument("--pick", default=None, help="可选：指定点菜单 selection.json 或 selection.txt")
    parser.add_argument("--force-render", action="store_true", help="忽略缓存强制重新配菜与渲染")
    parser.add_argument("--profile", default=None, help="V5 语义分级题材预设: stock / customs / quant（默认按期号目录名自动识别）")
    parser.add_argument("--no-semantic", action="store_true", help="关闭 V5 语义分级（回退 V4 纯动效行为）")
    parser.add_argument("--max-render-clips", type=int, default=None, help="可选：限制真实 Remotion 渲染的切片数（其余段使用本地样片快速合成草稿）")
    parser.add_argument("--engine", default="v5", choices=["v5", "v2"], help="v2 = 叙事世界引擎（一期一世界，读 narrative.json，不用 episode_plan.json）")
    parser.add_argument("--aspect", default=None, choices=["16:9", "9:16", "3:4"], help="V2 画幅（缺省读 narrative.json → v2.aspect，再缺省 16:9）")
    parser.add_argument("--world", default=None, help="V2 世界主题: crimson / midnight / aurora / ember / graphite / lime / paper / porcelain / sand")
    parser.add_argument("--no-bgm", action="store_true", help="P5：不挂 BGM 轨（也可在 narrative.json → v2.bgm 设 false / 指定文件名）")
    args = parser.parse_args()

    run_full_pipeline(
        episode_dir=Path(args.episode),
        draft_name=args.draft_name,
        theme=args.theme,
        render_mode=args.mode,
        pick_file=Path(args.pick) if args.pick else None,
        force_render=args.force_render,
        max_render_clips=args.max_render_clips,
        profile=args.profile,
        semantic=not args.no_semantic,
        engine=args.engine,
        aspect=args.aspect,
        world=args.world,
        no_bgm=args.no_bgm,
    )


if __name__ == "__main__":
    main()
