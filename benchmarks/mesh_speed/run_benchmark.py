#!/usr/bin/env python3
"""End-to-end headless Chromium benchmark comparing PR #409 baseline (legacy 2-at-a-time)
against balanced binary shards (meshPack v1 + pre-compressed gzip + streaming decode)
and concurrency=6 individual fetches across reproducible network profiles.

Starts a local threaded HTTP server in-process (same process as Playwright) so it works
inside sandboxed Windows environments without external network access.
"""

from __future__ import annotations

import json
import os
import platform
import statistics
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
BENCH_DIR = ROOT / "benchmarks" / "mesh_speed"
FIXTURE_DIR = BENCH_DIR / "fixture_130"
BUNDLE_JS = BENCH_DIR / "bench_bundle.js"

# Simulated per-request Flask auth/stat overhead (ms) on protected case routes
SERVER_ROUTE_OVERHEAD_MS = 4.0

NETWORK_PROFILES = [
    {"name": "unthrottled_lab", "mbps": None, "rtt_ms": 0},
    {"name": "fast_250mbps", "mbps": 250.0, "rtt_ms": 10},
    {"name": "ordinary_100mbps", "mbps": 100.0, "rtt_ms": 20},
    {"name": "slow_25mbps", "mbps": 25.0, "rtt_ms": 40},
    {"name": "very_slow_10mbps", "mbps": 10.0, "rtt_ms": 60},
]

INDEX_HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>BodyMaps 130-Mesh Benchmark</title></head>
<body style="margin:0;background:#050505">
<script type="module" src="/bench_bundle.js"></script>
</body>
</html>
"""


def build_bundle() -> None:
    three_dir = ROOT / "PanTS-Demo" / "node_modules" / "three"
    script = (
        "import { build } from 'vite';"
        f"await build({{configFile:false,root:{json.dumps(str(ROOT / 'PanTS-Demo'))},publicDir:false,logLevel:'silent',"
        f"resolve:{{alias:{{three:{json.dumps(str(three_dir))}}}}},"
        f"build:{{outDir:{json.dumps(str(BENCH_DIR))},emptyOutDir:false,"
        f"lib:{{entry:{json.dumps(str(BENCH_DIR / 'bench_client.ts'))},formats:['es'],fileName:()=>'bench_bundle.js'}},"
        "rollupOptions:{external:[]}}});"
    )
    subprocess.run(["node", "--input-type=module", "-e", script], check=True, cwd=str(ROOT / "PanTS-Demo"))


def make_handler(fixture_dir: Path, stats: dict):
    manifest_raw = json.loads((fixture_dir / "manifest.json").read_text(encoding="utf-8"))

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def do_GET(self):
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            path = parsed.path

            if path == "/" or path == "/bench.html":
                body = INDEX_HTML.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/bench_bundle.js":
                body = BUNDLE_JS.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "public, max-age=3600")
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/api/cases/SYNTH_00000130/mesh-manifest":
                mode = qs.get("mode", ["pack"])[0]
                m = json.loads(json.dumps(manifest_raw))
                for o in m["organs"]:
                    o["url"] = f"/api/cases/SYNTH_00000130/render_only/{o['file']}?v=1"
                if mode.startswith("pack") and "meshPack" in m:
                    for s in m["meshPack"]["shards"]:
                        q = f"?v=1&mode={mode}"
                        s["url"] = f"/api/cases/SYNTH_00000130/render_only/{s['file']}{q}"
                else:
                    m.pop("meshPack", None)
                body = json.dumps(m).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path.startswith("/api/cases/SYNTH_00000130/render_only/"):
                if SERVER_ROUTE_OVERHEAD_MS > 0:
                    time.sleep(SERVER_ROUTE_OVERHEAD_MS / 1000.0)
                fname = path.split("/")[-1]
                mode = qs.get("mode", ["pack"])[0]
                if mode == "pack_corrupt_s1" and fname.endswith("_s1.bin"):
                    body = b'{"error":"simulated shard failure"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                fpath = fixture_dir / fname
                if not fpath.is_file():
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                accept = self.headers.get("Accept-Encoding", "")
                enc = None
                serve = fpath
                if fname.endswith(".bin") and mode != "pack_raw" and "gzip" in accept:
                    gz = fixture_dir / f"{fname}.gz"
                    if gz.is_file():
                        serve = gz
                        enc = "gzip"

                body = serve.read_bytes()
                stats["wire_bytes"] += len(body)
                stats["requests"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream" if fname.endswith(".bin") else "model/gltf-binary")
                if enc:
                    self.send_header("Content-Encoding", enc)
                self.send_header("Vary", "Accept-Encoding")
                self.send_header("Cache-Control", "private, no-store, max-age=0")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    return Handler


def run_one(browser, port: int, mode: str, profile: dict, stats: dict, warm: bool = False) -> dict:
    context = browser.new_context()
    page = context.new_page()
    cdp = context.new_cdp_session(page)
    cdp.send("Network.enable")

    if profile["mbps"] is not None:
        bps = int(profile["mbps"] * 1_000_000 / 8)
        cdp.send(
            "Network.emulateNetworkConditions",
            {
                "offline": False,
                "latency": profile["rtt_ms"],
                "downloadThroughput": bps,
                "uploadThroughput": bps,
            },
        )

    url = f"http://127.0.0.1:{port}/bench.html?mode={mode}"

    if warm:
        # Warm pass first (populate browser cache)
        cdp.send("Network.setCacheDisabled", {"cacheDisabled": False})
        page.goto(url, wait_until="domcontentloaded")
        page.wait_for_function("() => Boolean(window.__BENCH_RESULT__)", timeout=180_000)

    stats["wire_bytes"] = 0
    stats["requests"] = 0
    cdp.send("Network.setCacheDisabled", {"cacheDisabled": not warm})
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("() => Boolean(window.__BENCH_RESULT__)", timeout=180_000)
    res = page.evaluate("() => window.__BENCH_RESULT__")
    res["serverWireBytes"] = stats["wire_bytes"]
    res["serverAssetRequests"] = stats["requests"]
    res["profile"] = profile["name"]
    res["warmCache"] = warm
    context.close()
    return res


def summarize(runs: list[dict]) -> dict:
    def p50(key):
        vals = [r[key] for r in runs]
        return round(statistics.median(vals), 1)

    def p95(key):
        vals = sorted(r[key] for r in runs)
        return round(vals[min(len(vals) - 1, int(0.95 * len(vals)))], 1)

    return {
        "n": len(runs),
        "loadedCount": runs[0]["loadedCount"],
        "fallbackCount": runs[0]["fallbackCount"],
        "httpRequests": runs[0]["httpRequests"],
        "serverWireBytes": runs[0]["serverWireBytes"],
        "firstMesh_p50_ms": p50("firstMeshMs"),
        "allDecoded_p50_ms": p50("allDecodedMs"),
        "allRendered_p50_ms": p50("allRenderedMs"),
        "allRendered_p95_ms": p95("allRenderedMs"),
        "longTaskMax_p50_ms": p50("longTaskMaxMs"),
        "longTaskTotal_p50_ms": p50("longTaskTotalMs"),
        "jsHeapMB": runs[0]["jsHeapMB"],
    }


def main() -> int:
    if not (FIXTURE_DIR / "manifest.json").is_file():
        raise FileNotFoundError(f"Run generate_synthetic_fixture.py first: {FIXTURE_DIR}")

    build_bundle()
    stats = {"wire_bytes": 0, "requests": 0}
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(FIXTURE_DIR, stats))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    reps = int(os.environ.get("BENCH_REPS", "3"))
    results: dict = {
        "environment": {
            "platform": platform.platform(),
            "python": platform.python_version(),
            "reps": reps,
            "serverRouteOverheadMs": SERVER_ROUTE_OVERHEAD_MS,
            "fixture": json.loads((FIXTURE_DIR / "fixture_summary.json").read_text(encoding="utf-8")),
        },
        "profiles": {},
        "specialTests": {},
    }

    try:
        print("Launching headless Chromium...", flush=True)
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(channel="msedge", headless=True)
            except Exception:
                browser = p.chromium.launch(headless=True)
            print(f"Chromium ready: {browser.version}", flush=True)
            results["environment"]["browser"] = f"Chromium {browser.version}"

            for prof in NETWORK_PROFILES:
                pname = prof["name"]
                modes = ["legacy", "legacy_c6", "pack_raw", "pack"] if pname in ("unthrottled_lab", "ordinary_100mbps") else ["legacy", "pack"]
                prof_res = {}
                for mode in modes:
                    runs = [run_one(browser, port, mode, prof, stats, warm=False) for _ in range(reps)]
                    prof_res[mode] = {"summary": summarize(runs), "raw": runs}
                    s = prof_res[mode]["summary"]
                    print(
                        f"[{pname:16s}] {mode:10s} | first={s['firstMesh_p50_ms']:7.1f}ms | all={s['allRendered_p50_ms']:7.1f}ms (p95={s['allRendered_p95_ms']:7.1f}ms) | reqs={s['httpRequests']:3d} | wire={s['serverWireBytes']/1e6:5.2f}MB | lt_max={s['longTaskMax_p50_ms']:5.1f}ms",
                        flush=True,
                    )
                if "legacy" in prof_res and "pack" in prof_res:
                    base = prof_res["legacy"]["summary"]["allRendered_p50_ms"]
                    opt = prof_res["pack"]["summary"]["allRendered_p50_ms"]
                    prof_res["speedup_pack_vs_legacy"] = round(base / max(opt, 1.0), 2)
                results["profiles"][pname] = prof_res

            # Repeat visits for both modes keep the production no-store policy.
            for mode in ("legacy", "pack"):
                repeats = [run_one(browser, port, mode, NETWORK_PROFILES[2], stats, warm=True) for _ in range(reps)]
                results["specialTests"][f"repeat_100mbps_{mode}"] = summarize(repeats)

            # Special Test 2: Corrupted Shard 1 fallback (must still load 130/130)
            corrupt_run = run_one(browser, port, "pack_corrupt_s1", NETWORK_PROFILES[0], stats, warm=False)
            results["specialTests"]["corrupted_shard_fallback"] = corrupt_run
            print(f"[corrupt_s1      ] loaded={corrupt_run['loadedCount']}/130 | fallback={corrupt_run['fallbackCount']} | all={corrupt_run['allRenderedMs']:.1f}ms", flush=True)

            browser.close()
    finally:
        server.shutdown()

    out_path = BENCH_DIR / "results.json"
    out_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"\nSaved benchmark results to {out_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
