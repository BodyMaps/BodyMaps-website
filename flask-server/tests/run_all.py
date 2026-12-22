"""Run every backend test file in its own process, several at once."""
import concurrent.futures as cf, os, subprocess, sys, tempfile, time
from pathlib import Path
root = Path(__file__).resolve().parent.parent
files = sorted(p.relative_to(root).as_posix() for p in (root / "tests").rglob("test_*.py"))
def run(f):
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ, PERMISSIONS_DIR=tmp, PYTHON_DOTENV_DISABLED="1", DATABASE_URL="sqlite:///:memory:",
                   PANTS_PATH="", CANCERVERSE_PATH="", BODYMAPS_CASE_QUALITY_MANIFEST="", OMP_NUM_THREADS="1")
        t = time.time()
        try:
            p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", f], cwd=root, env=env,
                               capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL)
            code, out = p.returncode, p.stdout + p.stderr
        except subprocess.TimeoutExpired:
            code, out = 124, "timed out"
        return f, code, time.time() - t, out
start = time.time(); bad = []; times = []
with cf.ThreadPoolExecutor(int(os.environ.get("JOBS", os.cpu_count() or 4))) as ex:
    for f, code, dt, out in ex.map(run, files):
        times.append((dt, f))
        if code not in (0, 5):
            bad.append((f, code, out))
for f, code, out in bad:
    print(f"\n===== FAILED {f} (exit {code})\n" + out[-int(os.environ.get("TAIL", 4000)):])
print(f"\n{len(files)} files, {len(bad)} failed, {time.time()-start:.0f}s wall, {sum(t for t,_ in times):.0f}s total")
print("slowest:", ", ".join(f"{f.split('/')[-1]} {t:.0f}s" for t, f in sorted(times, reverse=True)[:12]))
