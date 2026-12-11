"""hello_cube —— P6-0 插件红宝书范例（docs/PLUGIN_CONTRACT.md §7）：编译器侧"""
from v2_plugins import BasePlugin, SegCtx


class Plugin(BasePlugin):
    ID = "hello_cube"

    def eligible(self, c: SegCtx):
        if not c.imgs:
            return None          # 没图：本站不适用
        return 0.9 if c.tier in ("S", "A") else 0.6

    def build(self, c: SegCtx):
        img = c.imgs[0]
        last = c.lines[-1]["text"] if c.lines else None
        return {
            "img": {"src": img["src"], "size": img["size"]},
            "landAt": c.t1,                                 # 镜头抵达即落定
            "spinAt": c.cue(last, c.t1 + 30) if last else c.t1 + 30,  # 最后一句口播开始公转（帧号一律用 cue 对齐口播）
        }

    def l1_rects(self, d, c: SegCtx):
        x, y, w, h = c.box
        return [[x, y, w, h, c.t1]]                         # 整个可绘制区都是 L1 主体（G-FILL / 取景 / 交互区复核）

    def events(self, d, c: SegCtx):
        return [{"f": d["landAt"], "slot": "whoosh_deep", "w": 0.6}]
