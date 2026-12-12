// P6-0 插件宿主：Episode → StationView(body = pluginBody(s)) → 这里把站点 props 换算成 PluginCtx 交给插件 View。
// 规则：① 只有 plan 里 stations[i].plugin.id 已在 plugins/index.ts 注册时才接管，否则 StationView 照常画降级原语（s.prim）；
//       ② host 用 overflow:hidden 把插件硬裁在 ctx.box 内（9:16 右缘 ≤ 交互区左缘 − zoneMargin = 932px）；
//       ③ 每个插件一个稳定的宿主组件（模块级缓存），React 不会每帧重挂载 → GLStage 上下文全程只建一次。
import React, { useContext } from 'react';
import SPEC from '../../v2_spec.json';
import type { AspectKey, AspectSpec, StationData } from '../../Prims';
import { contentBox } from '../../Prims';
import type { World } from '../../theme';
import type { Rect } from '../../world';
import { PLUGINS, PLUGIN_STAGE } from '../index';
import type { PluginCtx, StationPlugin, V2PluginModule } from '../types';

export const PluginEnv = React.createContext<{ gate: boolean; aspect: AspectKey }>({ gate: false, aspect: '16:9' });

type HostP = { s: StationData; th: World; A: AspectSpec; f: number };

export type PluginStage = 'content' | 'station' | 'fullbleed';

/** 插件可绘制区（站点内容坐标）。content / fullbleed = 安全内容盒（扣右侧预留）· station = 整个站点矩形；9:16 右缘一律 ≤ zone.x − zoneMargin */
export const pluginBox = (s: StationData, A: AspectSpec, stage: PluginStage = 'content'): Rect => {
  const cb = contentBox(s, A, true);
  const P = SPEC.pad;
  const rightMax = A.zone ? A.zone.x - SPEC.shot.zoneMargin - A.safe.x - P : s.rect.w - P;
  if (stage === 'station') return { x: -P, y: -P, w: Math.min(s.rect.w, rightMax + P), h: s.rect.h };
  return { x: 0, y: 0, w: Math.min(cb.w, rightMax), h: cb.h };
};

const HOSTS: Record<string, React.FC<HostP>> = {};
const STAGE: Record<string, PluginStage> = PLUGIN_STAGE;

/** 全屏无切边 3D 舞台判定（由 meta.json 的 "stage": "fullbleed" 统一驱动，零白名单） */
export const isFullBleed = (id?: string) => !!id && STAGE[id] === 'fullbleed';

const makeHost = (m: V2PluginModule, id: string): React.FC<HostP> => {
  const View = m.View;
  const Host: React.FC<HostP> = ({ s, th, A, f }) => {
    const env = useContext(PluginEnv);
    const pl = s.plugin as StationPlugin;
    const box = pluginBox(s, A, STAGE[id] || 'content');
    const ctx: PluginCtx = { f, local: f - s.t1, s, th, A, aspect: env.aspect, box, gate: env.gate, plugin: pl };
    const full = isFullBleed(id) && !env.gate;
    return (
      <div style={{ position: 'absolute', left: box.x, top: box.y, width: box.w, height: box.h, overflow: full ? 'visible' : 'hidden' }}>
        <View ctx={ctx} d={pl.d || {}} />
      </div>
    );
  };
  Host.displayName = `V2Plugin(${id})`;
  return Host;
};

/** 注册 stage（sync_plugins.mjs 生成的 index.ts 调用） */
export const setPluginStage = (id: string, stage: PluginStage) => {
  STAGE[id] = stage;
};

/** 站点需要插件接管时返回稳定的宿主组件，否则 undefined（StationView 画降级原语） */
export const pluginBody = (s: StationData): React.FC<HostP> | undefined => {
  const id = s.plugin?.id;
  if (!id) return undefined;
  const m = PLUGINS[id];
  if (!m) return undefined;
  return (HOSTS[id] = HOSTS[id] || makeHost(m, id));
};
