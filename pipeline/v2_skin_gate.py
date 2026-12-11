"""V2 G-SKIN 静态换皮门禁   pipeline/v2_skin_gate.py

扫描 studio/src/v2/**/*.ts(x)（P6-0 起递归含 plugins/ 插件目录；theme.ts 为调色板源，豁免）里写死的颜色字面量：
#rgb/#rgba/#rrggbb/#rrggbbaa、rgb()/rgba()，以及 3D 插件常见的 three.js 十六进制色 0xRRGGBB 与 GLSL vec3()/vec4() 常量色。
- 中性色放行：R/G/B 三通道极差 ≤ NEUTRAL_TOL（黑 / 白 / 灰，任意透明度）；
- 白名单：Episode.tsx 门禁绿底 #00FF00（plan.gate=true 专用）；
- 先剥掉 // 行注释与 /* */ 块注释再扫，注释里的色号不算。
其余一律 FAIL：原语必须只读 World token（th.accent / th.danger …），换 9 套世界不跳色。
P6-A：GLSL vec3/vec4 常量在 3D 着色器里常是法线 / 光照方向 / UV 偏移 / 亮度权重等非颜色向量 → 允许行内豁免标记
`/* g-skin-ok */` 或 `// g-skin-ok`（写在同一行）。豁免只对 vec3/vec4 生效（#hex / rgb() / 0xRRGGBB 永不豁免）；
豁免行里若出现颜色语义标识符（col / color / tint / ink / glow / marker / accent / paper / bg …）仍判 FAIL，严禁拿豁免藏颜色。

用法：python pipeline/v2_skin_gate.py [--strict]
"""
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
V2 = ROOT / "studio" / "src" / "v2"
EXEMPT_FILES = {"theme.ts"}
WHITELIST = {("Episode.tsx", "#00ff00")}
NEUTRAL_TOL = 12
HEX = re.compile(r"#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b")
RGB = re.compile(r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})")
HEXNUM = re.compile(r"\b0x([0-9a-fA-F]{6})\b")  # three.js new THREE.Color(0xE3262F) / material.color.setHex
VEC = re.compile(r"\bvec[34]\(\s*(\d*\.?\d+)\s*,\s*(\d*\.?\d+)\s*,\s*(\d*\.?\d+)")  # GLSL 常量色（0..1）
OK_MARK = re.compile(r"(/\*\s*g-skin-ok\b[^*]*\*/|//\s*g-skin-ok\b)")
COLORISH = re.compile(r"(?i)\b\w*(colou?r|tint|ink|glow|marker|accent|paper|rgb|bg\d?|albedo|emissive)\w*\b|\bcol\b|\bc\d?\s*=")


def strip_comments(src):
    src = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), src, flags=re.S)
    return "\n".join(re.sub(r"(^|[^:])//.*$", r"\1", ln) for ln in src.split("\n"))


def rgb_of_hex(h):
    h = h.lower()
    if len(h) in (3, 4):
        return tuple(int(c * 2, 16) for c in h[:3])
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args()
    bad, ok_neutral, ok_white, ok_mark, files = [], 0, 0, 0, 0
    for p in sorted(list(V2.rglob("*.ts")) + list(V2.rglob("*.tsx"))):
        if p.name in EXEMPT_FILES and p.parent == V2:
            continue
        files += 1
        raw_src = p.read_text(encoding="utf-8")
        raw = raw_src.split("\n")
        for ln_no, ln in enumerate(strip_comments(raw_src).split("\n"), 1):
            rl = raw[ln_no - 1] if ln_no - 1 < len(raw) else ""
            marked = bool(OK_MARK.search(rl)) and "plugins" in p.parts
            hits = [("#" + m.group(1), rgb_of_hex(m.group(1))) for m in HEX.finditer(ln)]
            hits += [(m.group(0) + ")", tuple(int(m.group(i)) for i in (1, 2, 3))) for m in RGB.finditer(ln)]
            hits += [("0x" + m.group(1), rgb_of_hex(m.group(1))) for m in HEXNUM.finditer(ln) if "plugins" in p.parts]
            vecs = [(m.group(0) + ")", tuple(min(255, round(float(m.group(i)) * 255)) for i in (1, 2, 3))) for m in VEC.finditer(ln) if "plugins" in p.parts]
            if marked and vecs:
                code = OK_MARK.sub("", rl)
                cm = COLORISH.search(code)
                if cm:
                    bad.append(f"{p.relative_to(V2).as_posix()}:{ln_no}  g-skin-ok 用在了颜色语义行（「{cm.group(0).strip()}」）—— 豁免只许用于法线 / 光照方向 / UV 偏移等非颜色向量")
                else:
                    ok_mark += len(vecs)
                vecs = []
            hits += vecs
            for lit, (r, g, b) in hits:
                if (p.name, lit.lower()) in WHITELIST:
                    ok_white += 1
                elif max(r, g, b) - min(r, g, b) <= NEUTRAL_TOL:
                    ok_neutral += 1
                else:
                    bad.append(f"{p.relative_to(V2).as_posix()}:{ln_no}  {lit}  （非中性写死色，应改读 World token；着色器颜色请用 uniform 由 th 传入）")
    print(f"[skin_gate] 扫描 {files} 个文件（豁免调色板源 {sorted(EXEMPT_FILES)}）· 中性色放行 {ok_neutral} · 白名单 {ok_white} · g-skin-ok 豁免 {ok_mark} · 违规 {len(bad)}")
    for b in bad:
        print("  FAIL ", b)
    print(f"[skin_gate] {'FAIL' if bad else 'PASS'}  G-SKIN")
    sys.exit(1 if (a.strict and bad) else 0)


if __name__ == "__main__":
    main()
