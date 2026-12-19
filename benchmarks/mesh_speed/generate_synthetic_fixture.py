#!/usr/bin/env python3
"""Generate a synthetic 130-structure skewed GLB 2.0 fixture (~39.4 MB total)
matching the BodyMaps expanded case distribution (largest: liver, intestine,
kidney_left; overlapping pair: liver + liver_lesion; 126 skewed structures).

Pure Python + NumPy (no external binaries or patient data).
"""

from __future__ import annotations

import json
import math
import struct
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
FLASK_SERVER = ROOT / "flask-server"
if str(FLASK_SERVER) not in sys.path:
    sys.path.insert(0, str(FLASK_SERVER))

from services.mesh_pack import build_mesh_pack, verify_mesh_pack

TARGET_TOTAL_BYTES = 39_402_252  # Matches deployed post-Meshopt 39.4 MB payload


def make_uv_sphere(
    lat_segs: int,
    lon_segs: int,
    center: tuple[float, float, float],
    radii: tuple[float, float, float],
) -> tuple[np.ndarray, np.ndarray]:
    """Build a valid closed triangulated ellipsoid (float32 positions, uint32 indices)."""
    lat = np.linspace(0.0, math.pi, lat_segs + 1, dtype=np.float32)
    lon = np.linspace(0.0, 2.0 * math.pi, lon_segs + 1, dtype=np.float32)
    la, lo = np.meshgrid(lat, lon, indexing="ij")
    x = center[0] + radii[0] * np.sin(la) * np.cos(lo)
    y = center[1] + radii[1] * np.cos(la)
    z = center[2] + radii[2] * np.sin(la) * np.sin(lo)
    verts = np.stack([x, y, z], axis=-1).reshape(-1, 3).astype(np.float32)

    cols = lon_segs + 1
    r = np.arange(lat_segs, dtype=np.uint32)[:, None]
    c = np.arange(lon_segs, dtype=np.uint32)[None, :]
    v00 = r * cols + c
    v10 = (r + 1) * cols + c
    v01 = v00 + 1
    v11 = v10 + 1
    t1 = np.stack([v00, v10, v01], axis=-1).reshape(-1, 3)
    t2 = np.stack([v01, v10, v11], axis=-1).reshape(-1, 3)
    faces = np.concatenate([t1, t2], axis=0).astype(np.uint32)
    return verts, faces


def encode_glb(verts: np.ndarray, faces: np.ndarray, name: str) -> bytes:
    """Write a valid minimal GLB 2.0 binary file (POSITION float32 + uint16/uint32 INDICES)."""
    verts = np.ascontiguousarray(verts, dtype=np.float32)
    n_verts = verts.shape[0]
    if n_verts <= 65535:
        idx_arr = np.ascontiguousarray(faces.reshape(-1), dtype=np.uint16)
        idx_comp = 5123  # UNSIGNED_SHORT
    else:
        idx_arr = np.ascontiguousarray(faces.reshape(-1), dtype=np.uint32)
        idx_comp = 5125  # UNSIGNED_INT

    pos_bytes = verts.tobytes()
    idx_bytes = idx_arr.tobytes()
    # 4-byte align buffer views
    pos_pad = (-len(pos_bytes)) % 4
    idx_pad = (-len(idx_bytes)) % 4
    bin_chunk = pos_bytes + (b"\x00" * pos_pad) + idx_bytes + (b"\x00" * idx_pad)

    vmin = verts.min(axis=0).astype(float).tolist()
    vmax = verts.max(axis=0).astype(float).tolist()

    gltf = {
        "asset": {"version": "2.0", "generator": "bodymaps-synthetic-bench"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": name}],
        "meshes": [
            {
                "name": name,
                "primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "mode": 4}],
            }
        ],
        "buffers": [{"byteLength": len(bin_chunk)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos_bytes), "target": 34962},
            {"buffer": 0, "byteOffset": len(pos_bytes) + pos_pad, "byteLength": len(idx_bytes), "target": 34963},
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": int(n_verts),
                "type": "VEC3",
                "min": vmin,
                "max": vmax,
            },
            {
                "bufferView": 1,
                "componentType": idx_comp,
                "count": int(idx_arr.size),
                "type": "SCALAR",
            },
        ],
    }
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_pad = (-len(json_bytes)) % 4
    json_chunk = json_bytes + (b" " * json_pad)

    total_len = 12 + 8 + len(json_chunk) + 8 + len(bin_chunk)
    header = struct.pack("<III", 0x46546C67, 2, total_len)
    j_hdr = struct.pack("<II", len(json_chunk), 0x4E4F534A)
    b_hdr = struct.pack("<II", len(bin_chunk), 0x004E4942)
    return header + j_hdr + json_chunk + b_hdr + bin_chunk


def _sphere_dims_for_target_bytes(target_bytes: int) -> tuple[int, int]:
    """Choose (lat, lon) so GLB size closely matches target_bytes."""
    # ~ (lat+1)*(lon+1)*12 + lat*lon*2*3*(2 or 4) bytes
    # Approximate with lat == lon == n -> ~ 24*n^2 (uint16) or 36*n^2 (uint32)
    if target_bytes <= 1_400_000:
        n = max(6, int(math.sqrt(target_bytes / 24.0)))
    else:
        n = max(16, int(math.sqrt(target_bytes / 36.0)))
    return n, n


def generate_fixture(out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    # 130 structures with realistic heavy skew:
    # liver (~3.3 MiB), intestine (~2.7 MiB), kidney_left (~2.0 MiB), liver_lesion (overlapping liver),
    # plus 126 skewed structures summing to ~39.4 MB total.
    spec: list[tuple[int, str, float, tuple[float, float, float], tuple[float, float, float]]] = [
        (14, "liver", 3_350_000, (-45.0, 20.0, 10.0), (55.0, 42.0, 40.0)),
        # Overlapping nested structure inside liver!
        (33, "liver_lesion", 260_000, (-40.0, 24.0, 12.0), (14.0, 12.0, 12.0)),
        (25, "intestine", 2_750_000, (5.0, -55.0, 18.0), (60.0, 38.0, 32.0)),
        (11, "kidney_left", 2_050_000, (52.0, -10.0, -18.0), (22.0, 36.0, 20.0)),
        (12, "kidney_right", 1_650_000, (-52.0, -14.0, -18.0), (22.0, 34.0, 20.0)),
        (22, "spleen", 1_350_000, (62.0, 32.0, -10.0), (26.0, 34.0, 24.0)),
        (23, "stomach", 1_450_000, (25.0, 28.0, 22.0), (34.0, 28.0, 24.0)),
        (19, "pancreas", 980_000, (8.0, 12.0, 4.0), (42.0, 14.0, 14.0)),
        (3, "aorta", 1_150_000, (4.0, 0.0, -28.0), (10.0, 120.0, 10.0)),
        (15, "lung_left", 1_550_000, (48.0, 95.0, 0.0), (36.0, 48.0, 34.0)),
        (16, "lung_right", 1_550_000, (-48.0, 95.0, 0.0), (36.0, 48.0, 34.0)),
    ]

    used_bytes = sum(s[2] for s in spec)
    rem_count = 130 - len(spec)
    rem_target = max(1_000_000, TARGET_TOTAL_BYTES - used_bytes)
    # Power-law skew across remaining 119 structures
    weights = np.array([1.0 / ((i + 2.5) ** 0.85) for i in range(rem_count)], dtype=np.float64)
    weights = weights / weights.sum() * rem_target

    rng = np.random.default_rng(42)
    for i in range(rem_count):
        oid = 60 + i
        key = f"anatomy_{i + 1:03d}"
        cx, cy, cz = float(rng.uniform(-90, 90)), float(rng.uniform(-110, 110)), float(rng.uniform(-65, 65))
        r = float(rng.uniform(8, 22))
        spec.append((oid, key, float(weights[i]), (cx, cy, cz), (r, r * 0.85, r * 0.9)))

    organs = []
    total_bytes = 0
    total_verts = 0
    total_faces = 0
    gmin = np.array([1e9, 1e9, 1e9], dtype=np.float64)
    gmax = np.array([-1e9, -1e9, -1e9], dtype=np.float64)

    for oid, key, target_b, ctr, rad in spec:
        lat, lon = _sphere_dims_for_target_bytes(int(target_b))
        verts, faces = make_uv_sphere(lat, lon, ctr, rad)
        glb = encode_glb(verts, faces, key)
        fname = f"{key}.glb"
        (out_dir / fname).write_bytes(glb)

        total_bytes += len(glb)
        total_verts += int(verts.shape[0])
        total_faces += int(faces.shape[0])
        gmin = np.minimum(gmin, verts.min(axis=0))
        gmax = np.maximum(gmax, verts.max(axis=0))
        organs.append(
            {
                "id": oid,
                "key": key,
                "name": key.replace("_", " ").title(),
                "color": "#e06060" if "lesion" in key else "#88b8e0",
                "file": fname,
                "url": f"/api/cases/SYNTH_00000130/render_only/{fname}?v=1",
                "vertices": int(verts.shape[0]),
                "faces": int(faces.shape[0]),
            }
        )

    manifest = {
        "caseId": "SYNTH_00000130",
        "labelScheme": "viewer-v1",
        "center": [0.0, 0.0, 0.0],
        "bounds": {"min": gmin.round(2).tolist(), "max": gmax.round(2).tolist()},
        "organs": organs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")

    # Build balanced 4-shard pack + verify exact byte parity
    pack = build_mesh_pack(out_dir, num_shards=4, precompress=True, update_manifest=True)
    ver = verify_mesh_pack(out_dir)

    summary = {
        "out_dir": str(out_dir),
        "organCount": len(organs),
        "totalBytes": total_bytes,
        "totalMiB": round(total_bytes / (1024 * 1024), 2),
        "totalVertices": total_verts,
        "totalFaces": total_faces,
        "overlappingPair": ["liver", "liver_lesion"],
        "shards": [
            {
                "id": s["id"],
                "file": s["file"],
                "bytes": s["bytes"],
                "encodedBytes": s["encodedBytes"],
                "organs": len(s["entries"]),
            }
            for s in pack["shards"]
        ],
        "verify": ver,
    }
    (out_dir / "fixture_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "benchmarks" / "mesh_speed" / "fixture_130"
    res = generate_fixture(target)
    print(json.dumps(res, indent=2))
