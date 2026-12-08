import React from 'react';
import { SHOT_REGISTRY } from '../shots/registry';
import { MotionBridge, ShotHoldShell, resolveMotion } from './ShotHoldShell';
import { ShotPropsProvider, ShotcraftClipProps, resolveLook } from './ShotPropsContext';
import { NextUpGhost, ReadingBay, resolveMediaSrc } from './ReadingBay';
import { SemanticOverlay } from './SemanticOverlay';
import { RollCallBay } from './RollCallBay';
import { PresenterLayer } from './PresenterLayer';
import { FormulaBoard } from './FormulaBoard';
import { SpotlightGalleryBay } from './SpotlightGalleryBay';
import { WalkThroughBay } from './WalkThroughBay';
import { NetworkFlowBay } from './NetworkFlowBay';
import { setBrandRuntime } from '../_fixtures/Brand';

export type { ShotcraftClipProps };
export { resolveLook };

/**
 * 真源码直通舞台（True Source Direct Stage）：
 * 每一个 shotKey 100% 直接调用 studio/src/shots/<shotKey>/ 下的真实原版 TSX 动效组件，
 * 外层仅包裹 ShotPropsProvider（注入当期图片、中文口播锚点与全局统一 Look 色板）
 * 与 ShotHoldShell（三层时间模型：原版 nativeFrames 缓动一帧不改 + 尾部 Hold 2.2% 线性呼吸）。
 *
 * V5 语义分级（由 pipeline/semantic_pass.py 写入 props.tier，旧 plan 无 tier 时渲染结果与 V4 完全一致）：
 *   S 必须看清 → <ReadingBay>：动效登场 bayStartFrame 帧后，景深虚化退后，主图玻璃卡落座 + 要点跟读点亮
 *   A 重要论点 → <SemanticOverlay>：动效完整表演 + 关键数字按口播时间弹出下三分之一胶囊
 *   B / C      → 动效原样完整表演
 * V5.3 动感与衔接（props.motion，semantic_pass 写入；可在 semantic_tiers.json → motion 一键关闭）：
 *   阅读舱 / 逐个点名卡落定后"活静帧"微 3D 运镜；整段外包 <MotionBridge> 首尾 6 帧顺势衔接（不改时长）
 */
export const ParameterizedStage: React.FC<ShotcraftClipProps> = (props) => {
  const shotKey = props.shotKey || 'card-stack';
  const reg = SHOT_REGISTRY[shotKey] || SHOT_REGISTRY['card-stack'];
  const nativeFrames = props.nativeFrames || reg?.nativeFrames || 150;
  const TrueShotComponent = reg?.component;
  // V5.1 多频道品牌：在渲染任何动效之前注入当期题材品牌（无 brand 时回到上游原版行为）
  setBrandRuntime(props.brand ?? null);

  if (!TrueShotComponent) {
    return null;
  }

  const shot = (
    <ShotHoldShell nativeFrames={nativeFrames} freezeAtEnd={true}>
      <TrueShotComponent />
    </ShotHoldShell>
  );

  const motion = resolveMotion(props.motion);
  const stageLook = resolveLook(props.theme);
  // V5.4：后拉（pull）衔接缩小时露出的底色 = 当期主题最深底色（8 套主题自适应）
  const bridgeCfg = { ...motion.bridge, backdrop: motion.bridge.backdrop || stageLook.bg[2] };
  const ldir = motion.livingStill.dir;
  const dir: 1 | -1 = ldir === 1 || ldir === -1 ? ldir : (props.clipIndex ?? 0) % 2 === 0 ? 1 : -1;
  const media = (props.mediaUrls || []).filter(Boolean);
  const beats = (props.beats || []).filter((b) => b && b.text);
  let body: React.ReactNode = shot;

  const heroSrc = props.heroUrl || media[Math.min(Math.max(0, props.heroIndex ?? 0), Math.max(0, media.length - 1))];
  const rollcall = (props.rollcall || []).filter((c) => c && c.images && c.images.length);
  // V8.3：A 级实体轻量展示——与 S 级 rollcall 同一份数据形状（RollCallCard[]），但消费方是克制的 SemanticOverlay
  const entityChips = (props.entityChips || []).filter((c) => c && c.images && c.images.length);
  const formulaLines = (props.formula?.lines || []).filter((l) => l && l.text);
  if (props.tier === 'S' && formulaLines.length > 0 && typeof props.bayStartFrame === 'number') {
    // V5.5 公式推演板：一行一行按口播手写推演；有主图时作为板内暗化背景
    const look = resolveLook(props.theme);
    body = (
      <FormulaBoard
        look={look}
        start={props.bayStartFrame}
        title={props.formula?.title || props.heroTitle}
        label={props.formula?.label || props.heroLabel}
        lines={formulaLines}
        src={heroSrc ? resolveMediaSrc(heroSrc) : undefined}
        fontUrl={props.formula?.fontUrl}
        living={motion.livingStill}
        dir={dir}
        bridge={bridgeCfg}
        pickup={props.cameFromGhost}
        ghostCfg={props.ghostCfg}
      >
        {shot}
      </FormulaBoard>
    );
  } else if (props.tier === 'S' && rollcall.length > 0 && typeof props.bayStartFrame === 'number') {
    // V5.2 逐个点名 / V8.1 原位放大 / V8.1 路径穿行：三者消费同一份 rollcall 数据，
    // 只是呈现手法不同，由 semantic_pass.py 按不重复轮转规则写入 props.bayVariant（缺省 'rollcall'，
    // 行为与 V5.2～V7 完全一致）
    const look = resolveLook(props.theme);
    const variant = props.bayVariant || 'rollcall';
    const rollcallCommon = {
      look,
      start: props.bayStartFrame,
      title: props.heroTitle,
      label: props.heroLabel,
      cards: rollcall,
      living: motion.livingStill,
      dir,
      bridge: bridgeCfg,
      pickup: props.cameFromGhost,
      ghostCfg: props.ghostCfg,
    };
    if (variant === 'spotlight') {
      body = <SpotlightGalleryBay {...rollcallCommon}>{shot}</SpotlightGalleryBay>;
    } else if (variant === 'walkthrough') {
      body = <WalkThroughBay {...rollcallCommon}>{shot}</WalkThroughBay>;
    } else if (variant === 'network' && props.flows) {
      body = <NetworkFlowBay {...rollcallCommon} flows={props.flows}>{shot}</NetworkFlowBay>;
    } else {
      // V9 PresenterLayer：本段真人气泡（bubble）落座在右下角 x=1656,y=648 时，与 worldStage 默认
      // preMax=4 的 PRE 候场槏位（y 止于 712）会有少量重叠；此时临时把 preMax 收到 3（PRE 止于
      // y=568），与气泡顶边 648 之间留出 80px 纯净安全间距。presenter 未激活或 worldStage 未开启
      // （生产默认 enabled=false）时 effectiveWorldStage 与 props.worldStage 完全相同，零副作用。
      const presenterBubbleActive = props.presenter?.mode === 'bubble';
      const effectiveWorldStage =
        presenterBubbleActive && props.worldStage?.enabled
          ? { ...props.worldStage, preMax: Math.min(props.worldStage.preMax ?? 4, 3) }
          : props.worldStage;
      body = (
        <RollCallBay {...rollcallCommon} worldStage={effectiveWorldStage}>
          {shot}
        </RollCallBay>
      );
    }
  } else if (props.tier === 'S' && heroSrc && typeof props.bayStartFrame === 'number') {
    const look = resolveLook(props.theme);
    body = (
      <ReadingBay
        look={look}
        start={props.bayStartFrame}
        src={resolveMediaSrc(heroSrc)}
        title={props.heroTitle}
        label={props.heroLabel}
        beats={beats}
        living={motion.livingStill}
        dir={dir}
        bridge={bridgeCfg}
        variant={props.readingBayVariant || 'glass-card'}
        pickup={props.cameFromGhost}
        ghostCfg={props.ghostCfg}
        marks={props.heroMarks}
        imgSize={props.heroSize}
        keep={props.heroKeep}
        magnify={props.heroMagnify}
        backdrop={props.bayBackdrop}
      >
        {shot}
      </ReadingBay>
    );
  } else if (props.tier === 'A' && (beats.length > 0 || entityChips.length > 0)) {
    const look = resolveLook(props.theme);
    body = (
      <>
        {shot}
        <SemanticOverlay look={look} beats={beats} entityChips={entityChips} />
      </>
    );
  }

  return (
    <ShotPropsProvider value={props}>
      <MotionBridge cfg={bridgeCfg}>{body}</MotionBridge>
      {/* V7 全片接力（默认关闭）：下一段预告，叠在本段任意演出之上，与 shotKey/Bay 种类无关 */}
      <NextUpGhost look={stageLook} content={props.nextGhost} cfg={props.ghostCfg} />
      {/* V9 PresenterLayer（真人出镜三态融合，默认关闭）：仅当 work/<期号>/myvideo.mp4 存在、
          semantic_pass 写入 props.presenter 时才渲染；否则 PresenterLayer 内部直接返回 null，零开销 */}
      <PresenterLayer presenter={props.presenter} />
    </ShotPropsProvider>
  );
};
