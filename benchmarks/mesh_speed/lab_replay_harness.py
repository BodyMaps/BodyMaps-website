#!/usr/bin/env python3
"""Authenticated lab-only replay harness for BodyMaps 3D mesh loading.

Compares baseline (?meshPack=0) vs balanced meshPack (default) on any authorized
BodyMaps instance using window.__BODYMAPS_MESH_PERF__ emitted by MeshViewer.tsx.
Exports ONLY safe aggregate timing metrics (no case IDs, cookies, or assets).

Usage:
  BODYMAPS_URL=https://lab-host.example/case/CASE_ID \
  BODYMAPS_COOKIE="bm_session=..." \
  python benchmarks/mesh_speed/lab_replay_harness.py --reps 3 --out replay_summary.json
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from playwright.sync_api import sync_playwright

PROFILES = [
    {"name": "unthrottled", "mbps": None, "rtt_ms": 0},
    {"name": "fast_250mbps", "mbps": 250.0, "rtt_ms": 10},
    {"name": "ordinary_100mbps", "mbps": 100.0, "rtt_ms": 20},
    {"name": "slow_25mbps", "mbps": 25.0, "rtt_ms": 40},
]


def with_query(url: str, extra: dict[str, str]) -> str:
    p = urlparse(url)
    q = dict(parse_qsl(p.query))
    q.update(extra)
    return urlunparse(p._replace(query=urlencode(q)))


def measure(browser, url: str, cookie_header: str, profile: dict, warm: bool) -> dict:
    ctx = browser.new_context()
    parsed = urlparse(url)
    if cookie_header:
        name, sep, token = cookie_header.partition("=")
        if name != "bm_session" or not sep or not token or any(c.isspace() or c in ";," for c in token):
            ctx.close()
            raise ValueError("Use a single disposable bm_session cookie")
        ctx.add_cookies([{
            "name": name, "value": token,
            "url": f"{parsed.scheme}://{parsed.netloc}/",
            "secure": parsed.scheme == "https", "httpOnly": True, "sameSite": "Strict",
        }])
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    cdp.send("Network.enable")
    if profile["mbps"] is not None:
        bps = int(profile["mbps"] * 1_000_000 / 8)
        cdp.send("Network.emulateNetworkConditions", {
            "offline": False,
            "latency": profile["rtt_ms"],
            "downloadThroughput": bps,
            "uploadThroughput": bps,
        })
    cdp.send("Network.setCacheDisabled", {"cacheDisabled": not warm})
    page.goto(url, wait_until="domcontentloaded", timeout=180_000)
    page.wait_for_function(
        "() => Boolean(window.__BODYMAPS_MESH_PERF__ && window.__BODYMAPS_MESH_PERF__.allPaintedMs !== null)",
        timeout=300_000,
    )
    perf = page.evaluate("() => window.__BODYMAPS_MESH_PERF__")
    ctx.close()
    expected_mode = dict(parse_qsl(parsed.query)).get("meshPack")
    if perf["mode"] != ("pack" if expected_mode == "1" else "legacy"):
        raise RuntimeError("Requested mode was unavailable; refusing a misleading comparison")
    t0 = perf["manifestStartMs"]
    return {
        "mode": perf["mode"],
        "organCount": perf["organCount"],
        "shardCount": perf["shardCount"],
        "fallbackCount": perf["fallbackCount"],
        "manifestMs": round(perf["manifestReadyMs"] - t0, 1),
        "firstMeshMs": round(perf["firstMeshMs"] - t0, 1),
        "allLoadedMs": round(perf["allLoadedMs"] - t0, 1),
        "allPaintedMs": round(perf["allPaintedMs"] - t0, 1),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--out", type=Path, default=Path("lab_replay_summary.json"))
    args = ap.parse_args()

    base_url = os.environ.get("BODYMAPS_URL", "").strip()
    if not base_url:
        raise SystemExit("Set BODYMAPS_URL to the authorized lab visualization URL.")
    cookie = os.environ.get("BODYMAPS_COOKIE", "").strip()

    summary: dict = {"reps": args.reps, "profiles": {}}
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        for prof in PROFILES:
            legacy_runs = [measure(browser, with_query(base_url, {"meshPack": "0"}), cookie, prof, False) for _ in range(args.reps)]
            pack_runs = [measure(browser, with_query(base_url, {"meshPack": "1"}), cookie, prof, False) for _ in range(args.reps)]
            l_p50 = round(statistics.median(r["allPaintedMs"] for r in legacy_runs), 1)
            p_p50 = round(statistics.median(r["allPaintedMs"] for r in pack_runs), 1)
            summary["profiles"][prof["name"]] = {
                "legacy_p50_ms": l_p50,
                "pack_p50_ms": p_p50,
                "speedup": round(l_p50 / max(p_p50, 1.0), 2),
                "legacy_firstMesh_p50_ms": round(statistics.median(r["firstMeshMs"] for r in legacy_runs), 1),
                "pack_firstMesh_p50_ms": round(statistics.median(r["firstMeshMs"] for r in pack_runs), 1),
            }
        browser.close()

    args.out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
