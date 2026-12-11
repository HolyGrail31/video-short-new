// P6-0 插件契约（前端）。外部插件只需 `studio/src/v2/plugins/<id>/meta.json` + `index.tsx`，
// index.tsx 默认导出 definePlugin({ id, View })；tools/sync_plugins.mjs 自动生成静态导入表 plugins/index.ts。
// 详细规范：docs/PLUGIN_CONTRACT.md（喂给外部 AI 的红宝书）。
import type React from 'react';
import type { AspectKey, AspectSpec, StationData, V2Image } from '../Prims';
import type { World } from '../theme';
import type { Rect } from '../world';

export type { AspectKey, AspectSpec, StationData, V2Image, World, Rect };

/** A 叙事主菜 / B 空间穿梭 / C 王炸大招 */
export type PluginTier = 'narrative' | 'spatial' | 'hero_fx';
export type PluginRenderer = 'dom' | 'css3d' | 'canvas2d' | 'webgl';

/** 站点上的插件挂载数据（v2_compile.plugin_pass 写入 plan：stations[i].plugin） */
export type StationPlugin<D = any> = {
  id: string;
  v: string;
  tier: PluginTier;
  /** pipeline/v2_plugins/<id>.py build() 的返回（无 python 模块时为 {}） */
  d: D;
  /** 点菜可选项（meta.opts 声明，index_v2.html 勾选） */
  opts?: Record<string, any>;
  /** pin = 钉段点菜 · pick = 点菜未钉段 · auto = 自动调度 */
  by?: 'pin' | 'pick' | 'auto';
};

export type PluginCtx = {
  /** 合成绝对帧（与 s.f0 / s.t1 / cue 帧号同一时间轴） */
  f: number;
  /** 到站后的相对帧 = f − s.t1（到站前为负） */
  local: number;
  /** 站点：s.prim = 降级原语，s.d = 降级原语的完整语义数据（imgs / items / rows / marks …，插件可直接吃） */
  s: StationData;
  /** 已叠加章节色温（toneWorld）的世界主题：所有颜色只许从这里取 */
  th: World;
  A: AspectSpec;
  aspect: AspectKey;
  /** 插件可绘制区（站点内容坐标，原点 = 站点内容左上角；已扣 9:16 右侧交互区预留，host 以 overflow:hidden 硬裁切） */
  box: Rect;
  /** plan.gate = true（像素门禁绿底模式）：插件必须关闭纯装饰层（光晕 / 粒子 / 地板倒影），只画 L1 主体 */
  gate: boolean;
  /** 插件挂载数据 */
  plugin: StationPlugin;
};

export type PluginProps<D = any> = { ctx: PluginCtx; d: D };

export type V2PluginModule<D = any> = {
  id: string;
  View: React.FC<PluginProps<D>>;
};

/** 插件入口：export default definePlugin<MyData>({ id: 'my_plugin', View }) */
export const definePlugin = <D = any,>(m: V2PluginModule<D>): V2PluginModule<D> => m;

/** meta.json（与 tools/sync_plugins.mjs 校验规则一一对应） */
export type PluginMeta = {
  id: string;
  name_zh: string;
  tier: PluginTier;
  version: string;
  status: 'draft' | 'beta' | 'stable';
  renderer: PluginRenderer;
  slots: string[];
  fallback_prim: string;
  desc: string;
  scenes: string[];
  triggers?: { keywords?: string[]; shapes?: string[] };
  assets: { min_images: number; max_images: number; needs?: string };
  duration: { min_sec: number; max_sec: number };
  freq?: { maxPer?: number; cooldownSec?: number };
  aspects: Record<AspectKey, string>;
  worlds: 'all';
  cost: { ms_per_frame: number; gl_contexts: number };
  sfx?: string[];
  rhythm_ok?: ('reveal' | 'solo' | 'reverse')[];
  stage?: 'content' | 'station';
  opts?: Record<string, { type: 'bool' | 'text' | 'number'; default?: any; label: string }>;
  min_score?: number;
  author?: string;
  preview_svg?: string;
};
