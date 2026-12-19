"""Unit tests for balanced binary meshPack v1 builder, verifier, freshness, and rollback."""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import pytest

FLASK_SERVER = Path(__file__).resolve().parents[1]
if str(FLASK_SERVER) not in sys.path:
    sys.path.insert(0, str(FLASK_SERVER))

from services.mesh_pack import (
    advertised_shard,
    build_mesh_pack,
    is_valid_shard_filename,
    pack_shards_are_fresh,
    remove_mesh_pack,
    verify_mesh_pack,
)


def _make_fake_case(tmp_path: Path, organ_sizes: list[tuple[int, str, int]]) -> Path:
    case_dir = tmp_path / "CV_00000001"
    case_dir.mkdir(parents=True)
    organs = []
    for oid, key, size in organ_sizes:
        fname = f"{key}.glb"
        # Minimal deterministic binary payload with GLB magic header "glTF"
        payload = b"glTF" + bytes([(oid + i) % 251 for i in range(max(0, size - 4))])
        (case_dir / fname).write_bytes(payload)
        organs.append(
            {
                "id": oid,
                "key": key,
                "name": key.replace("_", " ").title(),
                "color": "#ffffff",
                "file": fname,
                "vertices": max(3, size // 24),
                "faces": max(1, size // 12),
            }
        )
    manifest = {
        "caseId": "CV_00000001",
        "labelScheme": "viewer-v1",
        "center": [0.0, 0.0, 0.0],
        "bounds": {"min": [-100.0, -100.0, -100.0], "max": [100.0, 100.0, 100.0]},
        "organs": organs,
    }
    (case_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return case_dir


def test_shard_filename_allowlist():
    current = "pack_v1_" + "a" * 64
    assert is_valid_shard_filename(current + "_s0.bin")
    assert is_valid_shard_filename(current + "_s15.bin")
    assert not is_valid_shard_filename(current + "_s16.bin")
    assert not is_valid_shard_filename("pack_v1_s0.bin")
    assert not is_valid_shard_filename("../pack_v1_s0.bin")
    assert not is_valid_shard_filename("pack_v1_s0.bin.gz")
    assert not is_valid_shard_filename("liver.glb")
    assert not is_valid_shard_filename("pack_v1_s100.bin")


def test_build_verify_and_balance_130_skewed_organs(tmp_path: Path):
    # Skewed sizes mimicking liver, intestine, kidney, lesion + 126 smaller structures
    sizes = [
        (14, "liver", 600_000),
        (33, "liver_lesion", 18_000),
        (11, "kidney_left", 360_000),
        (25, "intestine", 495_000),
    ] + [(100 + i, f"struct_{i:03d}", 4_000 + (i % 7) * 6_000) for i in range(126)]
    case_dir = _make_fake_case(tmp_path, sizes)

    pack = build_mesh_pack(case_dir, num_shards=4, precompress=True)
    assert pack["organCount"] == 130
    assert len(pack["shards"]) == 4

    # Priority liver_lesion should land in Shard 0
    shard0_keys = {e["key"] for e in pack["shards"][0]["entries"]}
    assert "liver_lesion" in shard0_keys

    # Shards should be well balanced (max/min < 1.35 on skewed sizes)
    shard_bytes = [s["bytes"] for s in pack["shards"]]
    assert max(shard_bytes) / min(shard_bytes) < 1.35

    # Exact byte-for-byte verification against all 130 original GLB files
    res = verify_mesh_pack(case_dir)
    assert res["ok"] is True
    assert res["checkedOrgans"] == 130

    manifest = json.loads((case_dir / "manifest.json").read_text(encoding="utf-8"))
    assert pack_shards_are_fresh(manifest, case_dir) is True

    # Touching one individual GLB (simulating a re-bake) must invalidate the pack
    future = time.time() + 10.0
    os.utime(case_dir / "liver_lesion.glb", (future, future))
    assert pack_shards_are_fresh(manifest, case_dir) is False

    # Rollback hides the pack and keeps the validated shard and GLB files.
    remove_mesh_pack(case_dir)
    rolled = json.loads((case_dir / "manifest.json").read_text(encoding="utf-8"))
    assert "meshPack" not in rolled
    assert all((case_dir / shard["file"]).is_file() for shard in pack["shards"])
    assert advertised_shard(rolled, pack["shards"][0]["file"]) is None
    assert (case_dir / "liver.glb").is_file()
    assert (case_dir / "liver_lesion.glb").is_file()


def test_updated_shard_cannot_be_served_through_the_old_manifest_url(tmp_path: Path):
    case_dir = _make_fake_case(tmp_path, [(14, "liver", 512), (33, "liver_lesion", 128)])
    first_pack = build_mesh_pack(case_dir, num_shards=1)
    first_shard = first_pack["shards"][0]["file"]
    first_bytes = (case_dir / first_shard).read_bytes()
    (case_dir / "liver_lesion.glb").write_bytes(b"glTF" + b"x" * 124)
    second_pack = build_mesh_pack(case_dir, num_shards=1)
    second_shard = second_pack["shards"][0]["file"]
    assert first_shard != second_shard
    assert (case_dir / first_shard).read_bytes() == first_bytes
    current = json.loads((case_dir / "manifest.json").read_text(encoding="utf-8"))
    assert advertised_shard(current, first_shard) is None
    assert advertised_shard(current, second_shard) == second_pack["shards"][0]
    assert verify_mesh_pack(case_dir)["checkedOrgans"] == 2
