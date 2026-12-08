import React from 'react';
import { Composition } from 'remotion';
import { ParameterizedStage, ShotcraftClipProps } from './components/ParameterizedStage';
import { SHOT_REGISTRY } from './shots/registry';
import { ShotHoldShell } from './components/ShotHoldShell';
import { setBrandRuntime } from './_fixtures/Brand';
import { V2Episode } from './v2/Episode';
import V2_SPEC from './v2/v2_spec.json';

export const RemotionRoot: React.FC = () => {
  const defaultProps: ShotcraftClipProps = {
    shotKey: 'card-stack',
    durationInFrames: 150,
    nativeFrames: 150,
    theme: 'warm_paper',
    renderMode: 'parameterized',
    anchorTitle: '核心看点',
    subtitle: '三层时间模型 · 原版缓动零失真',
    kicker: 'SHOTCRAFT // 16:9 STUDIO',
    bullets: ['语音网格精准锚定', '动效本体一帧不动', '落定呼吸平滑衔接'],
    metricValue: '+38.4%',
    metricLabel: '核心指标',
    mediaUrls: [],
    videoUrl: '',
    clipIndex: 0,
  };

  return (
    <>
      {/* 主流水线动态切片合成器：支持传入任意 durationInFrames、shotKey、theme 与当期素材 */}
      <Composition
        id="ShotcraftClip"
        component={ParameterizedStage as React.FC<any>}
        durationInFrames={150}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={defaultProps}
        calculateMetadata={({ props }) => {
          const p = props as ShotcraftClipProps;
          const reg = SHOT_REGISTRY[p.shotKey || 'card-stack'];
          const nativeF = p.nativeFrames || reg?.nativeFrames || 150;
          const totalF = Math.max(45, Number(p.durationInFrames) || nativeF);
          return {
            durationInFrames: totalF,
            fps: 30,
            width: 1920,
            height: 1080,
          };
        }}
      />

      {/* V2 叙事世界引擎：一期一个 Composition，画幅 / 时长全部由 v2_plan.json 决定（pipeline/v2_compile.py 生成） */}
      <Composition
        id="V2Episode"
        component={V2Episode as React.FC<any>}
        durationInFrames={150}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={{ engine: 'v2', episode: '', aspect: '16:9', world: 'crimson', fps: 30, durationInFrames: 150, stations: [], impacts: [] }}
        calculateMetadata={({ props }) => {
          const p = props as any;
          const a = (V2_SPEC.aspects as any)[p.aspect] || V2_SPEC.aspects['16:9'];
          return { durationInFrames: Math.max(30, Number(p.durationInFrames) || 150), fps: 30, width: a.w, height: a.h };
        }}
      />

      {/* 同时将菜单内全部 36+ 个原版动效独立注册，支持 npx remotion still src/index.ts <shotKey> 静帧验货 */}
      {Object.values(SHOT_REGISTRY).map((shot) => {
        const Comp = shot.component;
        const safeId = shot.key.replace(/[^a-zA-Z0-9\u4e00-\u9fff-]/g, '-');
        const Wrapped: React.FC = () => {
          setBrandRuntime(null); // 单镜预览始终显示上游原版
          return (
            <ShotHoldShell nativeFrames={shot.nativeFrames}>
              <Comp />
            </ShotHoldShell>
          );
        };
        return (
          <Composition
            key={shot.key}
            id={safeId}
            component={Wrapped}
            durationInFrames={shot.nativeFrames || 150}
            fps={30}
            width={1920}
            height={1080}
          />
        );
      })}
    </>
  );
};
