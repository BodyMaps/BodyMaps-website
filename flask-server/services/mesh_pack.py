"""Balanced binary shard packing for precomputed 3D organ GLBs (meshPack v1).

Packs existing per-organ GLB files verbatim (zero re-encoding, bit-identical
positions/indices/materials/transforms) into 1..N balanced binary shards so
the browser can stream a 130-mesh case in 4 parallel requests instead of 130
serial waves, with optional offline gzip/brotli pre-compression and automatic
per-file fallback on any missing, stale, or corrupted shard.
"""

from __future__ import annotations

import functools
import gzip
import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

from services.atomic_write import atomic_destination


def _organ_glb_filename(organ: dict[str, Any]) -> str:
    """Match services.mesh_generation.organ_glb_filename without importing trimesh/nibabel."""
    key = re.sub(r"[^a-zA-Z0-9_\\-]+", "_", str(organ.get("key", ""))).lower()
    return str(organ.get("file") or f"{key}.glb")

try:
    import brotli  # type: ignore
except Exception:  # pragma: no cover - optional dependency
    brotli = None

MESH_PACK_VERSION = 1
SHARD_FILENAME_RE = re.compile(r"^pack_v1_[a-f0-9]{64}_s(?:[0-9]|1[0-5])\.bin$")
ALIGN_BYTES = 8

# Priority anatomy and tumour structures placed in Shard 0 so the first
# interactive 3D frame displays core clinical structures immediately.
PRIORITY_ORGAN_KEYS = frozenset(
    {
        "liver_lesion",
        "kidney_lesion",
        "colon_lesion",
        "pancreatic_lesion",
        "stomach_lesion",
        "adrenal_gland_lesion",
        "bladder_lesion",
        "prostate_lesion",
        "esophagus_lesion",
        "spleen_lesion",
        "uterus_lesion",
        "duodenum_lesion",
        "gallbladder_lesion",
        "liver",
        "spleen",
        "kidney_left",
        "kidney_right",
        "pancreas",
        "aorta",
        "stomach",
    }
)


def is_valid_shard_filename(filename: str) -> bool:
    return bool(SHARD_FILENAME_RE.fullmatch(filename))


def advertised_shard(manifest: dict[str, Any], filename: str) -> dict[str, Any] | None:
    """Only serve content-addressed shards from the current case manifest."""
    if not is_valid_shard_filename(filename):
        return None
    pack = manifest.get("meshPack")
    if not isinstance(pack, dict) or pack.get("version") != MESH_PACK_VERSION:
        return None
    for shard in pack.get("shards") or []:
        if isinstance(shard, dict) and shard.get("file") == filename:
            return shard
    return None


def _align_up(value: int, align: int = ALIGN_BYTES) -> int:
    rem = value % align
    return value if rem == 0 else value + (align - rem)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _choose_shard_count(organ_sizes: list[int], requested_shards: int | None) -> int:
    if requested_shards is not None:
        return max(1, min(16, int(requested_shards)))
    total = sum(organ_sizes)
    if len(organ_sizes) <= 12 or total <= 4 * 1024 * 1024:
        return 1
    if len(organ_sizes) <= 40 or total <= 16 * 1024 * 1024:
        return 2
    return 4


def _assign_balanced_shards(
    items: list[dict[str, Any]],
    num_shards: int,
) -> list[list[dict[str, Any]]]:
    """Assign organs to shards: priority structures into Shard 0, LPT balance across all."""
    if num_shards <= 1:
        # Order priority organs first within the single shard so streaming decode
        # paints priority structures first.
        priority = [it for it in items if it["key"] in PRIORITY_ORGAN_KEYS]
        rest = [it for it in items if it["key"] not in PRIORITY_ORGAN_KEYS]
        priority.sort(key=lambda it: (it["size"], it["id"]))
        rest.sort(key=lambda it: (it["size"], it["id"]))
        return [priority + rest]

    buckets: list[list[dict[str, Any]]] = [[] for _ in range(num_shards)]
    loads = [0] * num_shards
    total_bytes = sum(it["size"] for it in items)
    shard0_cap = int(total_bytes / num_shards * 1.15)

    priority = [it for it in items if it["key"] in PRIORITY_ORGAN_KEYS]
    rest = [it for it in items if it["key"] not in PRIORITY_ORGAN_KEYS]

    # Put smaller priority structures (e.g., tumours, kidneys, spleen) in Shard 0 first
    # so the very first streaming chunks already yield drawable priority anatomy.
    priority.sort(key=lambda it: (it["size"], it["id"]))
    overflow_priority: list[dict[str, Any]] = []
    for it in priority:
        if loads[0] + it["size"] <= shard0_cap or not buckets[0]:
            buckets[0].append(it)
            loads[0] += it["size"]
        else:
            overflow_priority.append(it)

    # Longest-Processing-Time (LPT) bin packing for remaining items across all shards
    # so all parallel streams finish nearly simultaneously without a tail straggler.
    remaining = sorted(overflow_priority + rest, key=lambda it: (-it["size"], it["id"]))
    for it in remaining:
        target = min(range(num_shards), key=lambda idx: loads[idx])
        buckets[target].append(it)
        loads[target] += it["size"]

    # Inside each shard, emit smaller GLBs first so progressive streaming starts
    # showing geometry immediately while large meshes stream behind them.
    for idx, bucket in enumerate(buckets):
        if idx == 0:
            prio = [it for it in bucket if it["key"] in PRIORITY_ORGAN_KEYS]
            other = [it for it in bucket if it["key"] not in PRIORITY_ORGAN_KEYS]
            prio.sort(key=lambda it: (it["size"], it["id"]))
            other.sort(key=lambda it: (it["size"], it["id"]))
            buckets[idx] = prio + other
        else:
            bucket.sort(key=lambda it: (it["size"], it["id"]))

    return [b for b in buckets if b]


def _write_precompressed(shard_path: Path, raw_bytes: bytes, enable_brotli: bool = True) -> dict[str, int]:
    """Write pre-compressed .gz (and optional .br) sidecars atomically."""
    sizes: dict[str, int] = {"raw": len(raw_bytes)}

    gz_bytes = gzip.compress(raw_bytes, compresslevel=6, mtime=0)
    if len(gz_bytes) < len(raw_bytes) * 0.97:
        gz_path = Path(f"{shard_path}.gz")
        with atomic_destination(str(gz_path), suffix=".part") as tmp:
            Path(tmp).write_bytes(gz_bytes)
        sizes["gzip"] = len(gz_bytes)

    if enable_brotli and brotli is not None:
        br_bytes = brotli.compress(raw_bytes, quality=6)
        if len(br_bytes) < len(raw_bytes) * 0.97:
            br_path = Path(f"{shard_path}.br")
            with atomic_destination(str(br_path), suffix=".part") as tmp:
                Path(tmp).write_bytes(br_bytes)
            sizes["br"] = len(br_bytes)

    return sizes


def build_mesh_pack(
    case_dir: str | Path,
    num_shards: int | None = None,
    precompress: bool = True,
    update_manifest: bool = True,
) -> dict[str, Any]:
    """Pack all precomputed organ GLBs in case_dir into balanced binary shards.

    Preserves every individual GLB file untouched for full fallback and rollback.
    """
    case_path = Path(case_dir)
    manifest_path = case_path / "manifest.json"
    manifest_text = manifest_path.read_text(encoding="utf-8")
    manifest = json.loads(manifest_text)
    organs = manifest.get("organs") or []
    if not organs:
        raise ValueError(f"No organs in {manifest_path}")

    items: list[dict[str, Any]] = []
    for organ in organs:
        filename = _organ_glb_filename(organ)
        glb_path = case_path / filename
        if not glb_path.is_file():
            raise FileNotFoundError(f"Missing organ GLB: {glb_path}")
        raw = glb_path.read_bytes()
        items.append(
            {
                "id": int(organ["id"]),
                "key": str(organ.get("key", "")),
                "file": filename,
                "size": len(raw),
                "bytes": raw,
                "sha256": _sha256_bytes(raw),
            }
        )

    shard_count = _choose_shard_count([it["size"] for it in items], num_shards)
    buckets = _assign_balanced_shards(items, shard_count)

    shard_records: list[dict[str, Any]] = []
    rev_hasher = hashlib.sha256()

    for idx, bucket in enumerate(buckets):
        buf = bytearray()
        entries: list[dict[str, Any]] = []
        for it in bucket:
            offset = _align_up(len(buf))
            if offset > len(buf):
                buf.extend(b"\x00" * (offset - len(buf)))
            raw = it["bytes"]
            buf.extend(raw)
            entries.append(
                {
                    "id": it["id"],
                    "key": it["key"],
                    "file": it["file"],
                    "offset": offset,
                    "length": len(raw),
                    "sha256": it["sha256"],
                }
            )
            rev_hasher.update(f"{it['id']}:{it['file']}:{it['sha256']}".encode("utf-8"))

        raw_shard = bytes(buf)
        sha256 = _sha256_bytes(raw_shard)
        shard_file = f"pack_v1_{sha256}_s{idx}.bin"
        shard_path = case_path / shard_file
        with atomic_destination(str(shard_path), suffix=".part") as tmp:
            Path(tmp).write_bytes(raw_shard)

        enc_sizes = _write_precompressed(shard_path, raw_shard) if precompress else {"raw": len(raw_shard)}
        shard_records.append(
            {
                "id": f"s{idx}",
                "file": shard_file,
                "bytes": len(raw_shard),
                "encodedBytes": enc_sizes,
                "sha256": sha256,
                "entries": entries,
            }
        )

    pack_meta = {
        "version": MESH_PACK_VERSION,
        "revision": rev_hasher.hexdigest()[:16],
        "totalBytes": sum(s["bytes"] for s in shard_records),
        "organCount": len(items),
        "shards": shard_records,
    }

    if update_manifest:
        if manifest_path.read_text(encoding="utf-8") != manifest_text:
            raise RuntimeError("Case manifest changed during packing; the new pack was not activated")
        updated = {**manifest, "meshPack": pack_meta}
        with atomic_destination(str(manifest_path), suffix=".part") as tmp:
            Path(tmp).write_text(json.dumps(updated, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    return pack_meta


def verify_mesh_pack(case_dir: str | Path) -> dict[str, Any]:
    """Verify every packed entry matches its original GLB byte-for-byte."""
    case_path = Path(case_dir)
    manifest = json.loads((case_path / "manifest.json").read_text(encoding="utf-8"))
    pack = manifest.get("meshPack")
    if not isinstance(pack, dict) or pack.get("version") != MESH_PACK_VERSION:
        raise ValueError("Missing or unsupported meshPack in manifest.json")

    expected_ids = {int(o["id"]) for o in manifest.get("organs", [])}
    seen_ids: set[int] = set()
    checked = 0

    for shard in pack.get("shards", []):
        shard_path = case_path / str(shard["file"])
        raw = shard_path.read_bytes()
        if len(raw) != int(shard["bytes"]):
            raise ValueError(f"Shard byte length mismatch for {shard['file']}")
        if _sha256_bytes(raw) != shard.get("sha256"):
            raise ValueError(f"Shard SHA-256 mismatch for {shard['file']}")
        for entry in shard.get("entries", []):
            oid = int(entry["id"])
            if oid in seen_ids:
                raise ValueError(f"Duplicate organ id {oid} in meshPack")
            seen_ids.add(oid)
            sliced = raw[int(entry["offset"]) : int(entry["offset"]) + int(entry["length"])]
            orig = (case_path / str(entry["file"])).read_bytes()
            if sliced != orig:
                raise ValueError(f"Byte mismatch for organ {oid} ({entry['file']})")
            checked += 1

    if seen_ids != expected_ids:
        raise ValueError(f"Organ set mismatch: missing={expected_ids - seen_ids}, extra={seen_ids - expected_ids}")

    return {"ok": True, "checkedOrgans": checked, "shards": len(pack["shards"]), "revision": pack["revision"]}


def remove_mesh_pack(case_dir: str | Path) -> None:
    """Disable a case pack while retaining its checked assets for rollback."""
    case_path = Path(case_dir)
    manifest_path = case_path / "manifest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if "meshPack" in manifest:
            manifest.pop("meshPack", None)
            with atomic_destination(str(manifest_path), suffix=".part") as tmp:
                Path(tmp).write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def is_brotli_only(manifest: dict[str, Any] | None) -> bool:
    """True for a case stored as Brotli shards alone: no GLB, .bin or .gz files on disk."""
    pack = (manifest or {}).get("meshPack")
    return isinstance(pack, dict) and pack.get("version") == MESH_PACK_VERSION and pack.get("storage") == "br"


def keep_only_brotli(case_dir: str | Path) -> None:
    """Drop every copy of a verified pack except the Brotli shards.

    Call after build_mesh_pack. Each .br is checked to decompress to exactly its shard before the
    manifest is switched over, and files are removed only after that.
    """
    if brotli is None:
        raise RuntimeError("brotli is required to store a case as Brotli shards")
    case_path = Path(case_dir)
    manifest_path = case_path / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    pack = manifest["meshPack"]
    redundant: list[Path] = []
    for shard in pack["shards"]:
        raw_path = case_path / shard["file"]
        br_path = Path(f"{raw_path}.br")
        if not br_path.is_file():  # build skips a variant that barely shrinks
            br_path.write_bytes(brotli.compress(raw_path.read_bytes(), quality=6))
        packed = br_path.read_bytes()
        if _sha256_bytes(brotli.decompress(packed)) != shard["sha256"]:
            raise ValueError(f"Brotli copy of {shard['file']} does not match the shard")
        shard["encodedBytes"] = {"raw": shard["bytes"], "br": len(packed)}
        redundant += [raw_path, Path(f"{raw_path}.gz")]
        redundant += [case_path / entry["file"] for entry in shard["entries"]]
    pack["storage"] = "br"
    with atomic_destination(str(manifest_path), suffix=".part") as tmp:
        Path(tmp).write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    for path in redundant:
        path.unlink(missing_ok=True)


@functools.lru_cache(maxsize=4)
def _decompressed(path: str, mtime_ns: int) -> bytes:
    return brotli.decompress(Path(path).read_bytes())


def read_shard(case_dir: str | Path, shard_file: str) -> bytes:
    """The uncompressed bytes of a Brotli-only shard."""
    path = Path(case_dir) / f"{shard_file}.br"
    return _decompressed(str(path), path.stat().st_mtime_ns)


def read_packed_glb(manifest: dict[str, Any], case_dir: str | Path, filename: str) -> bytes | None:
    """One part's GLB cut out of a Brotli-only pack, or None when the pack has no such file."""
    for shard in manifest["meshPack"]["shards"]:
        for entry in shard["entries"]:
            if entry["file"] == filename and advertised_shard(manifest, shard["file"]):
                raw = read_shard(case_dir, shard["file"])
                return raw[entry["offset"] : entry["offset"] + entry["length"]]
    return None


def pack_shards_are_fresh(manifest: dict[str, Any], case_dir: str | Path) -> bool:
    """Return True iff meshPack is valid, complete, and at least as new as every organ GLB."""
    pack = manifest.get("meshPack")
    if not isinstance(pack, dict) or pack.get("version") != MESH_PACK_VERSION:
        return False
    shards = pack.get("shards")
    if not isinstance(shards, list) or not shards:
        return False

    case_path = Path(case_dir)
    brotli_only = is_brotli_only(manifest)
    organ_files = {int(o["id"]): _organ_glb_filename(o) for o in manifest.get("organs", []) if isinstance(o, dict) and "id" in o}
    covered: set[int] = set()
    oldest_shard_mtime: float | None = None

    for shard in shards:
        if not isinstance(shard, dict):
            return False
        shard_file = str(shard.get("file") or "")
        if not advertised_shard(manifest, shard_file):
            return False
        shard_path = case_path / (f"{shard_file}.br" if brotli_only else shard_file)
        try:
            st = shard_path.stat()
        except OSError:
            return False
        expected = (shard.get("encodedBytes") or {}).get("br") if brotli_only else shard.get("bytes")
        if st.st_size != int(expected if expected is not None else -1):
            return False
        oldest_shard_mtime = st.st_mtime if oldest_shard_mtime is None else min(oldest_shard_mtime, st.st_mtime)
        for entry in shard.get("entries") or []:
            if not isinstance(entry, dict) or "id" not in entry:
                return False
            oid = int(entry["id"])
            if oid in covered or oid not in organ_files:
                return False
            covered.add(oid)

    if covered != set(organ_files.keys()) or oldest_shard_mtime is None:
        return False
    if brotli_only:
        return True

    # If any individual GLB was re-baked after the shards were built, treat the pack as stale.
    for filename in organ_files.values():
        try:
            if (case_path / filename).stat().st_mtime > oldest_shard_mtime + 1e-6:
                return False
        except OSError:
            return False

    return True
