// hello_cube —— P6-0 插件红宝书范例（docs/PLUGIN_CONTRACT.md §7）。演示：GLStage + three、主题色、确定性 f(frame)、
// 站点标题复用、微呼吸漂移、gate 模式关装饰、9:16 交互区自动避让（宿主已把 ctx.box 裁好）。
import React from 'react';
import { Easing } from 'remotion';
import { definePlugin, PluginProps } from '../types';
import { GLApi, GLStage } from '../_core/GLStage';
import { Drift, driftAllowed } from '../_core/drift';
import { hash01 } from '../_core/hash';
import { fitDist } from '../_core/project';
import { StationHead, containIn, headH } from '../../Prims';
import { clamp01 } from '../../world';

/** 与 pipeline/v2_plugins/hello_cube.py build() 的返回一一对应 */
type D = { img: { src: string; size: [number, number] }; landAt: number; spinAt: number };

const FOV = 35;

const View: React.FC<PluginProps<D>> = ({ ctx, d }) => {
  const { f, s, th, A, box, gate, plugin } = ctx;
  const top = headH(A) + 24; // 站点标题下方开始画
  const W = box.w;
  const H = box.h - top;
  const fit = containIn({ x: 0, y: 0, w: W * 0.8, h: H * 0.8 }, d.img.size);
  const spin = plugin.opts?.spin ?? true;

  const setup = async (api: GLApi) => {
    const { THREE, renderer } = api;
    renderer!.setClearAlpha(0); // 透明底：背景交给世界（L0 素材墙 / 网格）
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(FOV, W / H, 1, 20000);
    cam.position.set(0, 0, fitDist(FOV, H)); // z = 0 平面 1 单位 = 1 像素
    const tex = await api.loadTexture(d.img.src);
    const card = new THREE.Mesh(new THREE.PlaneGeometry(fit.w, fit.h), new THREE.MeshBasicMaterial({ map: tex }));
    scene.add(card);
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(th.accent) }); // 颜色只从 th 取
    const geo = new THREE.BoxGeometry(26, 26, 26);
    const cubes = Array.from({ length: 12 }, () => {
      const m = new THREE.Mesh(geo, mat);
      scene.add(m);
      return m;
    });
    return {
      render: (fr: number) => {
        // 纯 f(frame)：同一帧无论第几次、哪个标签页渲染，结果逐像素一致
        const u = Easing.out(Easing.cubic)(clamp01((fr - d.landAt) / 30));
        card.rotation.y = -0.6 * (1 - u);
        card.position.z = -420 * (1 - u);
        cubes.forEach((m, i) => {
          const a = (spin ? (fr - d.spinAt) * 0.02 : 0) + (i / 12) * Math.PI * 2 + hash01(s.id, 'cube', i) * 0.3;
          m.position.set(Math.cos(a) * fit.w * 0.6, Math.sin(a) * fit.h * 0.62, 60 * Math.sin(2 * a));
          m.rotation.set(a, 0.7 * a, 0);
          m.scale.setScalar(u);
          m.visible = !gate; // gate 模式（像素门禁绿底）只画 L1 主体
        });
        renderer!.render(scene, cam);
      },
      dispose: () => {
        tex.dispose();
        card.geometry.dispose();
        card.material.dispose();
        geo.dispose();
        mat.dispose();
      },
    };
  };

  return (
    <>
      <StationHead s={s} th={th} A={A} f={f} />
      <Drift f={f} o={{ seed: `${s.id}:card`, R: Math.hypot(fit.w, fit.h) / 2, start: d.landAt + 30, on: driftAllowed(A, { x: 0, y: top, w: W, h: H }) }} style={{ position: 'absolute', left: 0, top, width: W, height: H }}>
        <GLStage id={`${s.id}:hello_cube`} f={f} w={W} h={H} three setup={setup} />
      </Drift>
    </>
  );
};

export default definePlugin<D>({ id: 'hello_cube', View });
