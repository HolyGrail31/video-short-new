"""P6-A 素材容纳层单元自检：python tools/test_asset_layer.py（0 渲染，几秒跑完）"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
import v2_assets as VA  # noqa: E402
from v2_compile import FPS  # noqa: E402
from v2_frame_gate import asset_exposure  # noqa: E402

ok = True


def check(name, cond, info=""):
    global ok
    ok &= bool(cond)
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {info}")


# 1 归类 + 受保护
names = ["14_长荣海运集装箱实拍.jpg", "14b_长荣海运Logo.png", "16_韩新海运货轮实拍.jpg", "16b_韩新海运集装箱实拍.jpg", "24_长荣海运货轮实拍.jpg", "27_佛罗伦集装箱实拍.jpg"]
prot, cls = VA.protected_set(names, ["长荣海运", "韩新海运", "佛罗伦"])
check("主体唯一的集装箱图受保护（韩新）", "16b_韩新海运集装箱实拍.jpg" in prot, prot.get("16b_韩新海运集装箱实拍.jpg"))
check("主体唯一的 Logo 受保护（长荣）", "14b_长荣海运Logo.png" in prot)
check("同主体多余货轮图不受保护", "24_长荣海运货轮实拍.jpg" not in prot and "16_韩新海运货轮实拍.jpg" not in prot)
check("主体唯一的图受保护（佛罗伦，哪怕 733px）", "27_佛罗伦集装箱实拍.jpg" in prot)
check("短名归类：中远海运Logo → 中远海运", VA.entity_of("08_中远海运Logo.jpg", ["中远海运"]) == "中远海运")

# 2 Logo 配对：优先挂集装箱图
ims = [{"file": n, "src": n, "size": [1000, 700], "dark": False} for n in ["16_韩新海运货轮实拍.jpg", "16b_韩新海运集装箱实拍.jpg", "14b_长荣海运Logo.png", "14_长荣海运集装箱实拍.jpg", "99_孤立Logo.png"]]
cells, over = VA.pack(ims, ["韩新海运", "长荣海运"])
fs = [c["file"] for c in cells]
check("有实拍的 Logo 不占格、挂到集装箱图角标", "14b_长荣海运Logo.png" not in fs and [c for c in cells if c["file"] == "14_长荣海运集装箱实拍.jpg"][0].get("badge"))
check("没有实拍的 Logo 自己占一格", "99_孤立Logo.png" in fs)
check("陈列上限 galleryMax", len(VA.pack(ims * 2, [])[0]) <= VA.AS["galleryMax"])

# 3 几何
for land in (True, False):
    for n in (4, 5, 6):
        area = (0, 100, 1400, 900)
        rs = VA.grid_rects(n, area, land)
        inside = all(r[0] >= -1e-6 and r[1] >= 99.99 and r[0] + r[2] <= 1400 + 1e-6 and r[1] + r[3] <= 1000 + 1e-6 for r in rs)
        check(f"网格 {n} 格（{'横' if land else '竖'}）不越出陈列区", inside and len(rs) == n)
r = VA.cap_rect((0, 0, 1200, 900), (500, 374), 1.5)
check("低清图不强行放大（500px → ≤750px 居中）", abs(r[2] - 750) < 1e-6 and r[0] > 0, str([round(x) for x in r]))
bw, bh = VA.badge_box(600, 400, (280, 82))
check("角标 Logo 不超过 upMax.logo 倍", (bw - 2 * VA.AS["badge"]["pad"]) / 280 <= VA.AS["upMax"]["logo"] + 1e-6, f"{bw}×{bh}")

# 4 G-ASSET 新口径：同屏陈列 + 聚光 ≥ focusSec 即有效
st = [{"id": "st_x", "prim": "evidence", "f0": 0, "t1": 10, "f1": 10 + int(1.0 * FPS), "rhythm": "reveal",
       "d": {"variant": "drop", "imgs": [{"src": "_v2/x/aaaa1111.jpg"}, {"src": "_v2/x/bbbb2222.jpg", "badge": {"src": "_v2/x/cccc3333.png", "f": 12}}],
             "spot": [{"i": [1], "f": 12, "to": 12 + int(0.9 * FPS)}]}}]
foc = {}
expo, _sp = asset_exposure(st, foc)
eff = {k for k, v in expo.items() if v >= 1.5 * FPS or foc.get(k, 0) >= VA.AS["focusSec"] * FPS}
check("主展示 1.0s + 聚光 0.9s → 有效（旧口径会判仅闪过）", "bbbb2222" in eff and expo["bbbb2222"] < 1.5 * FPS)
check("Logo 角标随宿主聚光记有效", "cccc3333" in eff)
check("未被点名、主展示不足 1.5s 的图仍判仅闪过", "aaaa1111" not in eff)
old, _ = asset_exposure(st)
check("旧计划口径（无 foc）不变", "bbbb2222" in old and old["bbbb2222"] < 1.5 * FPS)
# 5 紧排陈列（等高行）：格子贴合图片比例、不越界、阅读顺序不变、前后端位级一致
import json as _j  # noqa: E402
import subprocess as _sp  # noqa: E402
import tempfile as _tf  # noqa: E402
cases = []
for area in ((0, 151, 920, 1080), (0, 160, 1000, 1150), (445, 0, 1335, 690)):
    for sizes in ([[2298, 1710], [5472, 3648], [500, 374], [1920, 1251]], [[1600, 1200], [1920, 1272], [700, 575], [1280, 960]],
                  [[1920, 1080], [733, 495], [1031, 445], [1280, 960], [664, 664]], [[1920, 1080]] * 6):
        imgs = [{"size": z, "cap": 1.5} for z in sizes]
        cases.append({"imgs": imgs, "area": {"x": area[0], "y": area[1], "w": area[2], "h": area[3]}, "pad": 14})
        rs = VA.justify_rects(imgs, area, 14)
        inside = all(r[0] >= area[0] - 1e-6 and r[1] >= area[1] - 1e-6 and r[0] + r[2] <= area[0] + area[2] + 1e-6 and r[1] + r[3] <= area[1] + area[3] + 1e-6 for r in rs)
        fit = all(abs((r[2] - 28) / (r[3] - 28) - z[0] / z[1]) < 1e-6 for r, z in zip(rs, sizes))
        order = all((rs[i][1], rs[i][0]) <= (rs[i + 1][1] + 1e-6, rs[i + 1][0] + 1e9) for i in range(len(rs) - 1)) and all(rs[i][1] < rs[i + 1][1] + 1e-6 for i in range(len(rs) - 1))
        fill = sum((r[2] - 28) * (r[3] - 28) for r in rs) / (area[2] * area[3])
        grid = VA.grid_rects(len(sizes), area, area[2] > area[3])
        gfill = 0.0
        for gr, z in zip(grid, sizes):
            k = min((gr[2] - 28) / z[0], (gr[3] - 28) / z[1], 1.5)
            gfill += z[0] * k * z[1] * k
        gfill /= area[2] * area[3]
        check(f"紧排 {len(sizes)} 张 @ {area[2]}×{area[3]} 不越界·贴合比例·顺序不变", inside and fit and order, f"图面积占比 {fill:.0%}（等分网格 {gfill:.0%}）")
# 6 成组聚光：放大后整组仍在陈列区内、小格弹到 ≥ spotMinFrac、低清不超 cap
for area in ((0, 151, 820, 999), (0, 150, 900, 860)):
    rs = VA.justify_rects([{"size": z, "cap": 1.5} for z in ([2298, 1710], [5472, 3648], [500, 374], [1920, 1251])], area, 14)
    for grp in ([1], [2, 3], [0], [3]):
        cells = [(rs[i][0], rs[i][1], rs[i][2], rs[i][3], None) for i in grp]
        z, ox, oy = VA.spot_group(cells, area)
        x0, y0 = min(c[0] for c in cells), min(c[1] for c in cells)
        x1, y1 = max(c[0] + c[2] for c in cells), max(c[1] + c[3] for c in cells)
        nx0, nx1, ny0, ny1 = ox + (x0 - ox) * z, ox + (x1 - ox) * z, oy + (y0 - oy) * z, oy + (y1 - oy) * z
        inside = nx0 >= area[0] - 0.5 and nx1 <= area[0] + area[2] + 0.5 and ny0 >= area[1] - 0.5 and ny1 <= area[1] + area[3] + 0.5
        big = (nx1 - nx0) >= min(VA.AS["spotMinFrac"] * area[2], (x1 - x0) * VA.AS["spotMaxZoom"]) - 0.5 or z >= VA.AS["spotMaxZoom"] - 1e-6 or (x1 - x0) * VA.AS["spotZoom"] >= VA.AS["spotMinFrac"] * area[2]
        check(f"成组聚光 {grp} @ {area[2]}×{area[3]} 放大后不越出陈列区·小格看得清", inside and big, f"z={z}")
z, _, _ = VA.spot_group([(0, 0, 200, 150, 1.2)], (0, 0, 1000, 1000))
check("成组聚光不超低清 cap", z <= 1.2 + 1e-9, f"z={z}")
tmp = Path(_tf.gettempdir()) / "v2_justify_cases.json"
tmp.write_text(_j.dumps(cases), encoding="utf-8")
r = _sp.run(["node", str(ROOT / "tools" / "parity_justify.mjs"), str(tmp)], capture_output=True, text=True)
try:
    js = _j.loads(r.stdout)
    py = [[list(x) for x in VA.justify_rects(c["imgs"], (c["area"]["x"], c["area"]["y"], c["area"]["w"], c["area"]["h"]), c["pad"])] for c in cases]
    check("紧排陈列 Python ↔ TS 位级一致", js == py, f"{len(cases)} 组")
except Exception as e:  # noqa: BLE001
    check("紧排陈列 Python ↔ TS 位级一致", False, f"{e} {r.stderr[-400:]}")
print("ALL PASS" if ok else "SOME FAIL")
sys.exit(0 if ok else 1)
