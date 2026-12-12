"""V2 --no-plugins 旧基线回归对拍：python tools/regress_v2.py [tag]
把 3 个基线期号用 --no-plugins --no-stage 编到 work/_regress_<tag>/，打印 v2_plan.json 的 MD5 并与登记基线比对。"""
import hashlib
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = {
    "1122_集装箱": "42579E99BC8A021F01A1EEA3265B53BA",
    "1122_集装箱 - 副本": "44D32E9969DF4E440244269AB61F5ED8",
    "1208_复盘 -V2": "0CE9D92F3AD54150734F4ECAB8A73D8F",
}
tag = sys.argv[1] if len(sys.argv) > 1 else "now"
ok = True
for ep, md5 in BASE.items():
    out = ROOT / "work" / f"_regress_{tag}" / ep / "v2_plan.json"
    r = subprocess.run([sys.executable, str(ROOT / "pipeline" / "v2_compile.py"), "--episode", f"work/{ep}", "--no-plugins", "--no-stage", "--out", str(out)],
                       cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    h = hashlib.md5(out.read_bytes()).hexdigest().upper() if out.is_file() else "MISSING"
    same = h == md5
    ok &= same
    print(f"{'SAME' if same else 'DIFF'}  {ep}  {h}  (baseline {md5})  rc={r.returncode}")
    if r.returncode not in (0, 1):
        print(r.stderr[-1500:])
print("ALL SAME" if ok else "REGRESSION DIFF")
