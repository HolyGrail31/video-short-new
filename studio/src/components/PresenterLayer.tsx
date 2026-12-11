// V9 PresenterLayer（真人出镜三态融合）studio/src/components/PresenterLayer.tsx
// ──────────────────────────────────────────────────────────────────────────
// 挂在 ParameterizedStage.tsx 外层的独立覆盖层，零侵入 50+ 动效本体源码（studio/src/shots/<key>/）：
// 把创作者本人口播视频（work/<期号>/myvideo.mp4，经 pipeline/build_capcut_draft.py 的
// prepare_presenter_slices() 按段精确预切片）以三种形态融合进画面，自动开关——
// 不存在 myvideo.mp4 时 semantic_pass.py 不会写入 props.presenter，本组件收到 undefined 直接渲染 null，
// 全链路与旧版 100% 一致。
//
// 三态：
//   hero   —— 首段/尾段/C 级氛围：大画幅圆角框（1480×760，居中），打破平台前 3 秒纯 AI 限流；
//   split  —— B 级叙述过渡 / text-only 纯文字段（S 级恒定 bubble，不受此态影响）：左侧悬浮圆
//             （420×420，x=56,y=360，完整圆形不探出画面），与 bubble 共享柔和描边与投影；
//   bubble —— S/A 级（真正承载语义重点的段）：右下角 220×220 圆形呼吸气泡，让 95% 舞台还给单证/图表/动效，
//             避开字幕安全区（y>880）、左下 SemanticOverlay 胶囊、左侧 RollCallBay 清单与右上台标。
//
// 去水印裁切：三态统一用 objectFit:'cover'，bubble/split 靠圆形遮罩与竖框天然裁切即可藏掉源视频左上角
// 「AI生成」水印，零额外放大；hero 态因大框本身也接近 16:9、天然裁切不够，额外加一层按实测宽高比
// 计算的 scale + 偏右下 transformOrigin，无痕把水印推出画面，不切头顶（见 computeHeroCrop）。
//
// 跨段形变：当 prevMode 存在且与本段 mode 不同时，段首 18 帧（0.6s）内用 lerpRect + borderRadius
// 插值平滑过渡——bubble↔split 均为圆形，视觉上呈现"小圆游走变大圆"的丝滑跨屏效果；
// 首段（无 prevMode）只做柔和淡入，不做位移，不乱飞；mode 与上一段相同时直接稳定显示（无需过渡）。
import React from 'react';
import { AbsoluteFill, OffthreadVideo, useCurrentFrame, useVideoConfig } from 'remotion';
import { EASE, mix, ramp, softShadow } from '../_fixtures/Polish';
import { resolveMediaSrc } from './ReadingBay';

export type PresenterMode = 'hero' | 'split' | 'bubble';

export interface PresenterProps {
  mode: PresenterMode;
  prevMode?: PresenterMode;
  videoUrl?: string;
  aspectRatio?: number;
}

type Rect = { x: number; y: number; w: number; h: number; radius: number };

// 三态落座几何（1920×1080 像素坐标）：
// - hero：居中大画幅，左右边距各 220px 对称，下边界卡在 880（字幕安全区上沿），上边界避开右上台标角
// - split：左侧悬浮圆（直径 420 ≈ 屏高 39%），x=56/y=360 —— 底边 780 < 880（避字幕），完整圆形
//   不探出画面，比旧版全高竖框大幅收窄对背景动效（如 text-only 类）左列内容的遮挡面积
// - bubble：右下角呼吸气泡，x=1656/y=648 —— 底边 868 < 880（避字幕），顶边 648 与 RollCallBay 默认
//   PRE 槏位（y 150~712，4 槏）留有间隙；当该段同时开 worldStage 时由 ParameterizedStage 把 preMax 收到 3
//   （PRE 止于 y=568），与此处顶边 648 之间留出 80px 纯净安全间距，彻底零遮挡（见 ParameterizedStage.tsx）
const MODE_RECTS: Record<PresenterMode, Rect> = {
  hero: { x: 220, y: 120, w: 1480, h: 760, radius: 32 },
  split: { x: 56, y: 360, w: 420, h: 420, radius: 210 },
  bubble: { x: 1656, y: 648, w: 220, h: 220, radius: 110 },
};

const MODE_OBJECT_POSITION: Record<PresenterMode, string> = {
  hero: '50% 50%',
  split: '50% 22%',
  bubble: '50% 25%',
};

const MORPH_FRAMES = 18;

const lerpRect = (a: Rect, b: Rect, t: number): Rect => ({
  x: mix(a.x, b.x, t),
  y: mix(a.y, b.y, t),
  w: mix(a.w, b.w, t),
  h: mix(a.h, b.h, t),
  radius: mix(a.radius, b.radius, t),
});

/**
 * hero 态去水印裁切系数：锚点是 16:9 源 → scale 1.10 + transformOrigin 60%/60%（已用本期 1280×720 实测验证）。
 * 源宽高比偏离 16:9 越多，说明 objectFit:'cover' 自身裁切幅度已经越大，额外推挤可以相应减小，
 * 但方向（60%/60%，偏离左上角）始终不变——钳制在 [1.06, 1.18]，避免裁切不足露出水印或过度切到头顶。
 */
export const computeHeroCrop = (aspectRatio?: number): { scale: number; originX: number; originY: number } => {
  const ar = aspectRatio && aspectRatio > 0 ? aspectRatio : 16 / 9;
  const target = 16 / 9;
  const delta = Math.abs(ar - target) / target;
  const scale = Math.min(1.18, Math.max(1.06, 1.1 + Math.min(0.08, delta * 0.5)));
  return { scale, originX: 60, originY: 60 };
};

export const PresenterLayer: React.FC<{ presenter?: PresenterProps }> = ({ presenter }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();

  if (!presenter || !presenter.videoUrl) return null;

  const { mode, prevMode, videoUrl, aspectRatio } = presenter;
  const target = MODE_RECTS[mode];

  let rect: Rect = target;
  let opacity = 1;
  if (!prevMode) {
    // 首段（无 prevMode）：原地柔和淡入，不做任何位移形变，避免"乱飞"
    opacity = ramp(frame, 0, MORPH_FRAMES, EASE.out);
  } else if (prevMode !== mode) {
    // 跨段换态：段首 14 帧内从上一态的落座矩形丝滑插值到本态矩形
    const t = frame >= MORPH_FRAMES ? 1 : ramp(frame, 0, MORPH_FRAMES, EASE.smooth);
    rect = lerpRect(MODE_RECTS[prevMode], target, t);
  }
  // prevMode === mode：同一形态延续，直接稳定落座，不需要任何过渡

  const heroActive = mode === 'hero';
  const heroCrop = heroActive ? computeHeroCrop(aspectRatio) : { scale: 1, originX: 50, originY: 50 };
  const src = resolveMediaSrc(videoUrl);

  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      <div
        style={{
          position: 'absolute',
          left: rect.x,
          top: rect.y,
          width: rect.w,
          height: rect.h,
          borderRadius: rect.radius,
          overflow: 'hidden',
          opacity,
          // split 改为悬浮圆后与 bubble 共享同一套柔和描边与投影（hero 态是方形大画幅，不需要）
          boxShadow:
            mode === 'bubble' || mode === 'split' ? softShadow(28, { color: '#000', strength: 0.4 }) : undefined,
          border:
            mode === 'bubble' || mode === 'split' ? '3px solid rgba(255,255,255,0.86)' : undefined,
        }}
      >
        <div
          style={{
            position: 'absolute',
            inset: 0,
            transform: `scale(${heroCrop.scale.toFixed(4)})`,
            transformOrigin: `${heroCrop.originX}% ${heroCrop.originY}%`,
          }}
        >
          <OffthreadVideo
            src={src}
            muted
            volume={0}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: MODE_OBJECT_POSITION[mode],
            }}
          />
        </div>
      </div>
    </AbsoluteFill>
  );
};
