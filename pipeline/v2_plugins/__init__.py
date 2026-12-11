"""P6-0 插件管道（编译器侧）   pipeline/v2_plugins/

即插即用：
  - 元数据唯一来源 = studio/src/v2/plugins/registry.json（tools/sync_plugins.mjs 从内置 _builtin.json + 各插件 meta.json 生成）；
  - 本目录下任何不以 "_" 开头的 <id>.py 自动加载（文件里定义 class Plugin(BasePlugin)，ID = 目录名），无需手改注册代码；
  - 前端有 index.tsx 但没有 python 模块的插件也能调度（eligible 默认 0.5、build 返回 {}，View 直接吃降级原语的 s.d）。
"""
import importlib
import json
import traceback
from pathlib import Path

from ._core import ROOT, SPEC, BasePlugin, SegCtx  # noqa: F401

PLUG_DIR = ROOT / "studio" / "src" / "v2" / "plugins"
REGISTRY = PLUG_DIR / "registry.json"
BUILTIN = PLUG_DIR / "_builtin.json"
TIERS = ("narrative", "spatial", "hero_fx")


def load_registry():
    """返回 (registry dict, notes)。registry.json 缺失时按 _builtin.json 兜底（外部插件此时不会被调度，并给出 WARN）"""
    notes = []
    if REGISTRY.is_file():
        reg = json.loads(REGISTRY.read_text(encoding="utf-8"))
    else:
        b = json.loads(BUILTIN.read_text(encoding="utf-8")) if BUILTIN.is_file() else {"builtin": []}
        reg = {"plugins": [dict(e, builtin=True) for e in b.get("builtin") or []]}
        notes.append("registry.json 不存在：只按内置 10 原语分类运行；请先运行 node tools/sync_plugins.mjs")
    # 新拷进来但还没 sync 的插件
    known = {e["id"] for e in reg.get("plugins") or []}
    for m in sorted(PLUG_DIR.glob("*/meta.json")):
        if m.parent.name.startswith("_"):
            continue
        if m.parent.name not in known:
            notes.append(f"插件 {m.parent.name} 有 meta.json 但不在 registry.json 里（还没运行 node tools/sync_plugins.mjs，或 meta 校验未通过）→ 本次不调度")
    return reg, notes


def load_impls(ids):
    """自动扫描 pipeline/v2_plugins/<id>.py；返回 ({id: Plugin 实例}, errors)"""
    impls, errs = {}, []
    here = Path(__file__).resolve().parent
    for p in sorted(here.glob("*.py")):
        name = p.stem
        if name.startswith("_"):
            continue
        try:
            mod = importlib.import_module(f"v2_plugins.{name}")
        except Exception:
            errs.append(f"插件 python 模块 {p.name} 载入失败：{traceback.format_exc(limit=2).strip().splitlines()[-1]}")
            continue
        cls = getattr(mod, "Plugin", None)
        if cls is None or not isinstance(cls, type) or not issubclass(cls, BasePlugin):
            errs.append(f"{p.name}: 缺少 class Plugin(BasePlugin)")
            continue
        inst = cls()
        pid = inst.ID or name
        if pid != name:
            errs.append(f"{p.name}: Plugin.ID「{pid}」≠ 文件名「{name}」")
            continue
        if pid not in ids:
            errs.append(f"{p.name}: registry.json 里没有插件「{pid}」（前端 meta.json / index.tsx 缺失或未 sync）→ 忽略")
            continue
        impls[pid] = inst
    return impls, errs


from ._scheduler import Menu  # noqa: E402,F401
