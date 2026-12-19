#!/usr/bin/env python3
"""Offline CLI to build, verify, or roll back balanced meshPack v1 shards for a case directory.

Usage:
  python flask-server/scripts/build_mesh_pack.py /path/to/case_dir [--shards 4] [--no-precompress] [--verify]
  python flask-server/scripts/build_mesh_pack.py /path/to/case_dir --rollback
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

FLASK_SERVER = Path(__file__).resolve().parents[1]
if str(FLASK_SERVER) not in sys.path:
    sys.path.insert(0, str(FLASK_SERVER))

from services.mesh_pack import build_mesh_pack, remove_mesh_pack, verify_mesh_pack


def main() -> int:
    parser = argparse.ArgumentParser(description="Build/verify/rollback BodyMaps meshPack v1 shards.")
    parser.add_argument("case_dir", type=Path, help="Case mesh directory containing manifest.json and *.glb files.")
    parser.add_argument("--shards", type=int, default=None, help="Override shard count (1..16). Default: auto.")
    parser.add_argument("--no-precompress", action="store_true", help="Skip .gz/.br pre-compressed sidecar files.")
    parser.add_argument("--verify", action="store_true", help="Verify byte-for-byte parity after building.")
    parser.add_argument("--verify-only", action="store_true", help="Only verify an existing meshPack.")
    parser.add_argument("--rollback", action="store_true", help="Remove meshPack from the manifest and retain the baked assets.")
    args = parser.parse_args()

    if args.rollback:
        remove_mesh_pack(args.case_dir)
        print(json.dumps({"action": "rollback", "case_dir": str(args.case_dir), "ok": True}))
        return 0

    if args.verify_only:
        res = verify_mesh_pack(args.case_dir)
        print(json.dumps(res, indent=2))
        return 0

    pack = build_mesh_pack(args.case_dir, num_shards=args.shards, precompress=not args.no_precompress)
    summary = {
        "action": "build",
        "case_dir": str(args.case_dir),
        "revision": pack["revision"],
        "organCount": pack["organCount"],
        "totalBytes": pack["totalBytes"],
        "shards": [
            {"id": s["id"], "file": s["file"], "bytes": s["bytes"], "encodedBytes": s["encodedBytes"], "organs": len(s["entries"])}
            for s in pack["shards"]
        ],
    }
    if args.verify:
        summary["verify"] = verify_mesh_pack(args.case_dir)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
