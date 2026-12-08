// V5 语义分级 · S 级「阅读舱」 Reading Bay  (studio/src/components/ReadingBay.tsx)
// ─────────────────────────────────────────────────────────────────────────────
// 设计原则：动效负责"高级登场"，阅读舱负责"看清楚"。
//   ① 登场：原版动效照常播放（帧数/缓动一帧不改），直到 bayStartFrame（通常 1~2s）；
//   ② 焦点转移：原版动效【继续在后面运动】，但做电影式景深虚化 + 压暗（不是切走、不是定格）；
//      主图以玻璃卡片形式 3D 抬升落座到画面中央（object-fit: contain，信息图一个字都不裁）；
//   ③ 阅读：极慢推镜（≤2.8%）+ 关键数字/关键词按口播 SRT 时间逐个"点亮"（跟读，不是幻灯片罗列）；
//   ④ 退场：硬切给下一镜的登场动效（下一镜的入场就是能量）。
// 安全区：顶部右侧留给台标，底部 y>880 留给剪映字幕轨，本组件不侵入。
// 确定性渲染：无 Math.random / Date；全部是 frame 的纯函数。
//
// V8.4 版式轮换（variant，默认 'glass-card'，零回归）：
//   'glass-card'  — 原版居中玻璃大卡（本次改动前的唯一形态，行为与数值完全不变）；
//   'split-panel' — 左图右文分栏：左侧固定 16:9 净图区（SPLIT_IMG_*，严格 objectFit:'contain' 零裁切、
//                   零文字覆盖），右侧独立信息栏纵向放 label + title + 强调线 + beats 跟读点亮；
//                   两者共享同一套背景虚化 / livingStill / cardExit / handoffCard / pickupPose 时间原语，
//                   只是几何尺寸与图文排布不同。由 pipeline/semantic_pass.py 按 LRU 写入
//                   props.readingBayVariant，与 RollCallBay 的 bayVariant 轮换同一套思路。
//
// V10 图内句级标注（props.heroMarks + heroSize，见 HeroMarks.tsx）：主图仍 100% contain，标注层作为卡片的
//   同级元素、复用与卡片逐位相同的 transform / opacity / filter，因此跟随入场、活静帧漂移与出场；
//   未下发 heroMarks 时不挂载该层，原卡片 DOM 与数值一个字节都不变。
//   背景虚化 / 压暗参数改为可配（props.bayBackdrop，缺省 BAY_BACKDROP_DEFAULT = 原写死值）。
import React from 'react';
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { EASE, Grain, mix, ramp, softShadow } from '../_fixtures/Polish';
import { alpha, Look, Sheen } from '../_fixtures/Look';
import { BridgeCfg, GhostCfg, GHOST_DEFAULT, LivingStillCfg, MOTION_DEFAULTS, cardExit, handoffBg, handoffCard, livingStill, pickupPose } from './ShotHoldShell';
import { BAY_BACKDROP_DEFAULT, BayBackdropCfg, HeroMark, HeroMarksLayer, MagnifyCfg, NBox, Rect } from './HeroMarks';

export interface SemanticBeat {
  /** 相对本段起点的帧号（semantic_pass 按 SRT 计算，已提前 3 帧） */
  f: number;
  text: string;
  kind?: 'metric' | 'keyword';
}

// V7 全片接力（默认关闭）：下一段的主视觉预告 + 本段若是被预告对象时的接棒入场。见 docs/V7_全片接力_设计方案.md
export interface NextGhostContent {
  kind: 'image' | 'text';
  src?: string;
  text?: string;
}

/** 本段结尾的「幽灵预告」：固定角落小卡，图用无框 cover 铺满（画报式对焦放大的取景逻辑），文字用小胶囊 */
export const NextUpGhost: React.FC<{ look: Look; content?: NextGhostContent; cfg?: GhostCfg }> = ({ look, content, cfg }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const c: GhostCfg = { ...GHOST_DEFAULT, ...(cfg || {}) };
  const hasContent = Boolean(content) && (content!.kind === 'image' ? Boolean(content!.src) : Boolean(content!.text));
  if (!c.enabled || !hasContent) return null;
  const startF = Math.max(0, durationInFrames - c.leadFrames);
  if (frame < startF) return null;
  const p = ramp(frame, startF, Math.min(16, c.leadFrames), EASE.out);
  return (
    <div
      style={{
        position: 'absolute',
        left: c.x,
        top: c.y,
        width: c.w,
        height: c.h,
        opacity: p * c.opacity,
        transform: `rotate(${c.tilt.toFixed(2)}deg)`,
        transformOrigin: '50% 50%',
        pointerEvents: 'none',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          borderRadius: 16,
          overflow: 'hidden',
          boxShadow: softShadow(24, { color: look.shadow }),
        }}
      >
        {content!.kind === 'image' && content!.src ? (
          <Img
            src={resolveMediaSrc(content!.src)}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              filter: `blur(${c.blur}px)`,
            }}
          />
        ) : (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              textAlign: 'center',
              padding: '0 10px',
              background: alpha(look.surface, 0.85),
              backdropFilter: 'blur(10px)',
              fontFamily: CJK_STACK,
              fontSize: 26,
              fontWeight: 800,
              color: look.ink,
              filter: `blur(${(c.blur * 0.4).toFixed(2)}px)`,
            }}
          >
            {content!.text}
          </div>
        )}
      </div>
    </div>
  );
};

export const CJK_STACK =
  'Inter, "SF Pro Display", "Helvetica Neue", Arial, "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif';

export const resolveMediaSrc = (u: string): string => {
  if (/^(https?:|data:)/.test(u)) return u;
  return staticFile(u.replace(/^\/+/, ''));
};

// 'glass-card'（默认，原版几何，数值不变）
const GLASS_W = 1240;
const GLASS_H = 698;
const GLASS_TOP = 134;
const GLASS_LEFT = (1920 - GLASS_W) / 2;

// 'split-panel'：左侧 16:9 净图区 + 右侧独立信息栏；两者顶部对齐在 y=150（与 RollCallBay 的
// STAGE/DOCK 同一条基准线，经验证可避开右上台标安全区）；底边 150+668=818 < 880，留出剪映字幕轨。
const SPLIT_IMG_X = 72;
const SPLIT_IMG_Y = 150;
const SPLIT_IMG_W = 1188;
const SPLIT_IMG_H = 668;
const SPLIT_GAP = 40;
const SPLIT_PANEL_RIGHT_MARGIN = 72;
const SPLIT_PANEL_X = SPLIT_IMG_X + SPLIT_IMG_W + SPLIT_GAP; // 1300
const SPLIT_PANEL_Y = SPLIT_IMG_Y; // 150
const SPLIT_PANEL_W = 1920 - SPLIT_PANEL_RIGHT_MARGIN - SPLIT_PANEL_X; // 548
const SPLIT_PANEL_H = SPLIT_IMG_H; // 668

export type ReadingBayVariant = 'glass-card' | 'split-panel';

export interface ReadingBayProps {
  look: Look;
  /** 阅读舱接管帧（动效登场时长） */
  start: number;
  src: string;
  title?: string;
  label?: string;
  beats?: SemanticBeat[];
  /** V5.3 活静帧配置（缺省 MOTION_DEFAULTS.livingStill） */
  living?: LivingStillCfg;
  /** 漂移方向（按段落序号交替） */
  dir?: 1 | -1;
  /** V5.4 段尾顺势出场（outStyle / cardExit） */
  bridge?: BridgeCfg;
  /** V7 全片接力：本段是否正是上一段"幽灵预告"的对象，true 时入场起点锚定到 ghostCfg 的屏幕角落而非方向性飞入 */
  pickup?: boolean;
  ghostCfg?: GhostCfg;
  /** V8.4 版式轮换（缺省 'glass-card'，与改动前行为逐帧一致） */
  variant?: ReadingBayVariant;
  /** V10 图内句级标注（缺省无，不挂载标注层） */
  marks?: HeroMark[];
  /** V10 主图原始像素尺寸（PIL 预读），containRect 纯函数计算用 */
  imgSize?: [number, number];
  /** V10 保护区（归一化原图坐标），放大卡永不遮挡 */
  keep?: NBox[];
  /** V10 放大卡参数（缺省 MAGNIFY_DEFAULT） */
  magnify?: Partial<MagnifyCfg>;
  /** V10 背景虚化 / 压暗参数（缺省 = V5~V9 原写死数值） */
  backdrop?: Partial<BayBackdropCfg>;
  children: React.ReactNode;
}

// V10 屏幕安全区（顶部台标、底部 y>880 剪映字幕轨之上；split-panel 不越过右侧信息栏）
const MARK_SAFE_GLASS: Rect = { x: 40, y: 96, w: 1840, h: 776 };
const MARK_SAFE_SPLIT: Rect = { x: 40, y: 110, w: 1250, h: 750 };

export const ReadingBay: React.FC<ReadingBayProps> = ({
  look,
  start,
  src,
  title,
  label,
  beats = [],
  living,
  dir = 1,
  bridge,
  pickup,
  ghostCfg,
  variant = 'glass-card',
  marks,
  imgSize,
  keep,
  magnify,
  backdrop,
  children,
}) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const s = Math.max(0, Math.min(Math.round(start), durationInFrames - 1));
  const active = frame >= s;
  const isSplit = variant === 'split-panel';
  // 两种版式共享同一套时间原语，只是几何尺寸不同——split-panel 的"卡"是左侧净图区
  const cardW = isSplit ? SPLIT_IMG_W : GLASS_W;
  const cardH = isSplit ? SPLIT_IMG_H : GLASS_H;
  const cardLeft = isSplit ? SPLIT_IMG_X : GLASS_LEFT;
  const cardTop = isSplit ? SPLIT_IMG_Y : GLASS_TOP;

  // 时间原语（全部钳位）
  const pull = ramp(frame, s, 16, EASE.smooth); // 景深焦点转移
  const enter = ramp(frame, s + 2, 22, EASE.snappy); // 卡片落座
  const fade = ramp(frame, s + 2, 10, EASE.out);
  const headIn = ramp(frame, s + 8, 18, EASE.snappy);
  // V5.3 活静帧：卡片 s+24 落定后，线性微推 + 低频 3D 漂移 + 极淡斜向扫光；入场动画直接落座到漂移起点姿态
  const settle = s + 24;
  const lcfg = living || MOTION_DEFAULTS.livingStill;
  const pose = livingStill(frame, settle, durationInFrames, lcfg, dir);
  // V5.4 段尾顺势出场：卡片按下一镜入场方向离场（叠加在活静帧之上）
  const bcfg = bridge || MOTION_DEFAULTS.bridge;
  const ex = cardExit(frame, durationInFrames, bcfg);
  // V5.5 正推接力：卡片带着底层动效自己的运动方向飞入；handoff=false 时与 V5.4 一致
  const hstyle = bcfg.handoff === false ? undefined : bcfg.entryStyle;
  const hc = handoffCard(hstyle, enter, dir);
  // V7 全片接力：pickup=true 时忽略方向性 handoffCard 起点，改用固定角落矩形作为入场起点（见 ShotHoldShell.pickupPose）
  const gcfg: GhostCfg = { ...GHOST_DEFAULT, ...(ghostCfg || {}) };
  const pickupActive = Boolean(pickup) && gcfg.enabled;
  const pp = pickupActive
    ? pickupPose(enter, { x: gcfg.x, y: gcfg.y, w: gcfg.w, h: gcfg.h }, { x: cardLeft, y: cardTop, w: cardW, h: cardH }, { ax: 0.5, ay: 0.6 })
    : null;

  const bd: BayBackdropCfg = { ...BAY_BACKDROP_DEFAULT, ...(backdrop || {}) };
  const dim = look.dark ? bd.dimDark : bd.dimLight;
  const bgStyle: React.CSSProperties = active
    ? {
        filter: `blur(${(pull * bd.blur).toFixed(2)}px) saturate(${mix(1, bd.saturate, pull).toFixed(3)}) brightness(${mix(1, dim, pull).toFixed(3)})`,
        transform: hstyle ? handoffBg(hstyle, pull, dir) : `scale(${mix(1, bd.scale, pull).toFixed(4)})`,
        transformOrigin: '50% 50%',
      }
    : {};

  const cardScale = (pp ? pp.s : hc.s) * pose.scale * ex.s;
  const cardX = (pp ? pp.tx : hc.tx) + pose.tx * enter + ex.tx;
  const cardY = (pp ? pp.ty : hc.ty) + pose.ty * enter + ex.ty;
  const cardTilt = mix(pp ? 0 : hc.rx0, pose.rx, enter);
  const cardYaw = (pp ? 0 : hc.ry) + pose.ry * enter + ex.ry;
  const cardBright = hc.bright * ex.bright;
  const chips = beats.filter((b) => b && b.text).slice(0, 3);
  // V10：卡片变换抽成一份，卡片本体与标注层共用（数值与改动前逐位一致）
  const cardFilter =
    [hc.blur > 0.05 ? `blur(${hc.blur.toFixed(2)}px)` : '', cardBright > 1.001 ? `brightness(${cardBright.toFixed(3)})` : '']
      .filter(Boolean)
      .join(' ') || undefined;
  const cardTransform = `translate(${cardX.toFixed(2)}px, ${cardY.toFixed(2)}px) rotateX(${cardTilt.toFixed(3)}deg) rotateY(${cardYaw.toFixed(3)}deg) scale(${cardScale.toFixed(4)})`;
  const hasMarks = Boolean(marks && marks.length && imgSize && imgSize[0] > 0 && imgSize[1] > 0);
  const safeScreen = isSplit ? MARK_SAFE_SPLIT : MARK_SAFE_GLASS;
  const markSafe: Rect = { x: safeScreen.x - cardLeft, y: safeScreen.y - cardTop, w: safeScreen.w, h: safeScreen.h };
  // glass-card 下沿跟读胶囊带：放大卡避让（split-panel 的胶囊在右侧信息栏，已被安全区排除）
  const markAvoid: Rect[] = !isSplit && chips.length ? [{ x: cardW / 2 - 430, y: cardH - 40, w: 860, h: 92 }] : [];

  return (
    <AbsoluteFill>
      <AbsoluteFill style={bgStyle}>{children}</AbsoluteFill>
      {active ? (
        <AbsoluteFill style={{ pointerEvents: 'none', fontFamily: CJK_STACK }}>
          {/* 主题色压暗层：保证任何底片上标题都可读 */}
          <AbsoluteFill
            style={{
              background: `radial-gradient(ellipse 70% 62% at 50% 46%, ${alpha(look.bg[1], 0.18 * pull)} 0%, ${alpha(look.bg[2], bd.vignette * pull)} 100%)`,
            }}
          />

          {/* 标题行（仅 glass-card）：标签胶囊 + 2~6 字主锚点 + 强调线，居中悬在卡片上方 */}
          {!isSplit && (title || label) ? (
            <div
              style={{
                position: 'absolute',
                left: cardLeft,
                top: cardTop - 88,
                height: 64,
                display: 'flex',
                alignItems: 'center',
                gap: 18,
                opacity: headIn * ex.opacity,
                transform: `translateX(${(mix(-26, 0, headIn) + ex.tx * 0.5).toFixed(2)}px) translateY(${(ex.ty * 0.5).toFixed(2)}px)`,
              }}
            >
              {label ? (
                <div
                  style={{
                    background: look.accent,
                    color: look.onAccent,
                    fontSize: 24,
                    fontWeight: 800,
                    letterSpacing: '0.04em',
                    padding: '8px 18px',
                    borderRadius: 10,
                    whiteSpace: 'nowrap',
                    boxShadow: softShadow(10, { color: look.shadow }),
                  }}
                >
                  {label}
                </div>
              ) : null}
              {title ? (
                <div
                  style={{
                    color: look.ink,
                    fontSize: 54,
                    fontWeight: 800,
                    letterSpacing: '-0.01em',
                    whiteSpace: 'nowrap',
                    textShadow: look.dark ? `0 2px 18px ${alpha(look.shadow, 0.6)}` : 'none',
                  }}
                >
                  {title}
                </div>
              ) : null}
              <div
                style={{
                  width: mix(0, 120, headIn),
                  height: 3,
                  borderRadius: 2,
                  background: look.accent,
                  opacity: 0.7,
                }}
              />
            </div>
          ) : null}

          {/* 主图玻璃卡 / 分栏净图区：contain 完整显示 + 同图虚化铺底（任意比例图都不留黑边，零裁切） */}
          <div
            style={{
              position: 'absolute',
              left: cardLeft,
              top: cardTop,
              width: cardW,
              height: cardH,
              perspective: lcfg.enabled ? lcfg.perspective : 1800,
            }}
          >
            <div
              style={{
                position: 'relative',
                width: '100%',
                height: '100%',
                borderRadius: 26,
                overflow: 'hidden',
                background: look.surface,
                border: `1px solid ${look.line}`,
                boxShadow: softShadow(60, { color: look.shadow, strength: 1.25 }),
                opacity: fade * ex.opacity,
                filter: cardFilter,
                transform: cardTransform,
                transformOrigin: '50% 60%',
              }}
            >
              <Img
                src={src}
                style={{
                  position: 'absolute',
                  left: -40,
                  top: -40,
                  width: cardW + 80,
                  height: cardH + 80,
                  objectFit: 'cover',
                  filter: 'blur(28px) saturate(1.1)',
                  opacity: 0.5,
                }}
              />
              <Img
                src={src}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }}
              />
              {/* V5.3 极淡斜向扫光（复用 Look.Sheen，soft-light，阅读停留期内 1~2 次） */}
              {pose.sheen >= 0 ? <Sheen progress={pose.sheen} strength={lcfg.sheenStrength} width={0.18} angle={22} /> : null}
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: 26,
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.35)',
                }}
              />
            </div>
            {hasMarks ? (
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: '100%',
                  height: '100%',
                  opacity: fade * ex.opacity,
                  filter: cardFilter,
                  transform: cardTransform,
                  transformOrigin: '50% 60%',
                  pointerEvents: 'none',
                }}
              >
                <HeroMarksLayer
                  look={look}
                  src={src}
                  marks={marks!}
                  imgSize={imgSize!}
                  cardW={cardW}
                  cardH={cardH}
                  safe={markSafe}
                  avoid={markAvoid}
                  keep={keep}
                  magnify={magnify}
                  start={s}
                />
              </div>
            ) : null}
          </div>

          {/* 跟读要点 —— glass-card：横向胶囊挂在卡片下沿（原版，零回归） */}
          {!isSplit ? (
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: cardTop + cardH - 32,
                display: 'flex',
                justifyContent: 'center',
                gap: 18,
                opacity: ex.opacity,
                transform: `translate(${((cardX - hc.tx) * 0.7).toFixed(2)}px, ${((cardY - hc.ty) * 0.7).toFixed(2)}px)`,
              }}
            >
              {chips.map((b, i) => {
                const a = Math.max(s + 16, Math.round(b.f));
                if (frame < a) return null;
                const p = ramp(frame, a, 10, EASE.out);
                const pop = ramp(frame, a, 16, EASE.overshoot);
                const hot = Math.max(0, 1 - (frame - a) / 24);
                const metric = b.kind === 'metric';
                return (
                  <div
                    key={`${i}-${b.text}`}
                    style={{
                      padding: metric ? '12px 28px' : '12px 24px',
                      borderRadius: 999,
                      fontSize: metric ? 36 : 30,
                      fontWeight: 800,
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                      background: metric ? look.accent : look.surface,
                      color: metric ? look.onAccent : look.ink,
                      border: `1px solid ${metric ? alpha(look.accent, 0.9) : look.line}`,
                      boxShadow: `${softShadow(22, { color: look.shadow })}, 0 0 0 ${(2 + 5 * hot).toFixed(2)}px ${alpha(look.accent, 0.32 * hot)}`,
                      opacity: p,
                      transform: `translateY(${mix(18, 0, p).toFixed(2)}px) scale(${mix(0.72, 1, pop).toFixed(4)})`,
                    }}
                  >
                    {b.text}
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* 右侧信息栏 —— split-panel：label + title + 强调线 + beats 纵向跟读点亮
              安全区自检：x 上限 1848（右边距 72px）、y 上限 818（剪映字幕轨 y>880 之上 62px）、
              顶部 y=150 与左侧净图区同一基准线（RollCallBay STAGE/DOCK 已验证的台标安全线） */}
          {isSplit ? (
            <div
              style={{
                position: 'absolute',
                left: SPLIT_PANEL_X,
                top: SPLIT_PANEL_Y,
                width: SPLIT_PANEL_W,
                height: SPLIT_PANEL_H,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'flex-start',
                opacity: headIn * ex.opacity,
                transform: `translateX(${(mix(26, 0, headIn) + ex.tx * 0.5).toFixed(2)}px) translateY(${(ex.ty * 0.5).toFixed(2)}px)`,
              }}
            >
              {label ? (
                <div
                  style={{
                    alignSelf: 'flex-start',
                    background: look.accent,
                    color: look.onAccent,
                    fontSize: 22,
                    fontWeight: 800,
                    letterSpacing: '0.04em',
                    padding: '7px 16px',
                    borderRadius: 10,
                    whiteSpace: 'nowrap',
                    boxShadow: softShadow(10, { color: look.shadow }),
                    marginBottom: 20,
                  }}
                >
                  {label}
                </div>
              ) : null}
              {title ? (
                <div
                  style={{
                    color: look.ink,
                    fontSize: 44,
                    fontWeight: 800,
                    lineHeight: 1.18,
                    letterSpacing: '-0.01em',
                    textShadow: look.dark ? `0 2px 18px ${alpha(look.shadow, 0.6)}` : 'none',
                    marginBottom: 18,
                  }}
                >
                  {title}
                </div>
              ) : null}
              <div
                style={{
                  width: mix(0, 92, headIn),
                  height: 4,
                  borderRadius: 2,
                  background: look.accent,
                  opacity: 0.75,
                  marginBottom: 26,
                }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, overflow: 'hidden' }}>
                {chips.map((b, i) => {
                  const a = Math.max(s + 16, Math.round(b.f));
                  if (frame < a) return null;
                  const p = ramp(frame, a, 10, EASE.out);
                  const pop = ramp(frame, a, 16, EASE.overshoot);
                  const hot = Math.max(0, 1 - (frame - a) / 24);
                  const metric = b.kind === 'metric';
                  return (
                    <div
                      key={`split-${i}-${b.text}`}
                      style={{
                        padding: metric ? '14px 20px' : '12px 20px',
                        borderRadius: 14,
                        fontSize: metric ? 30 : 26,
                        fontWeight: 800,
                        fontVariantNumeric: 'tabular-nums',
                        lineHeight: 1.3,
                        background: metric ? look.accent : look.surface,
                        color: metric ? look.onAccent : look.ink,
                        border: `1px solid ${metric ? alpha(look.accent, 0.9) : look.line}`,
                        boxShadow: `${softShadow(18, { color: look.shadow })}, 0 0 0 ${(2 + 5 * hot).toFixed(2)}px ${alpha(look.accent, 0.32 * hot)}`,
                        opacity: p,
                        transform: `translateX(${mix(18, 0, p).toFixed(2)}px) scale(${mix(0.86, 1, pop).toFixed(4)})`,
                      }}
                    >
                      {b.text}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <Grain opacity={0.035} />
        </AbsoluteFill>
      ) : null}
    </AbsoluteFill>
  );
};
