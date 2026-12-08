"""Keep the dataset folders in step with the website's shared corrections.

"Save to JHU server" stores the corrected mask beside the dataset, in the website's own label numbering
(``services/shared_annotations.py``), and every reader of the website prefers it. This module also puts the correction
into the dataset itself, so the folders that are uploaded or downloaded carry the corrected mask, and keeps the original:

  <PANTS_PATH>/mask_only/<case>/combined_labels.nii.gz       becomes the corrected mask, in the dataset's own numbering
  <PANTS_PATH>/mask_only/<case>/segmentations/<organ>.nii.gz  per-organ masks: only the voxels the correction added or removed
  <PANTS_PATH>/render_only/<case>/<organ>.glb                 3D models of the organs the correction changed, if the dataset has them
  <DATASET_BACKUP_PATH>/PanTS/...                             the ORIGINAL of every file replaced, under the same names
  <DATASET_BACKUP_PATH>/ledger.jsonl, ledger_organ_files.jsonl  who saved what, when, and a checksum of each original

An original is kept as a second name for the very same file (a hard link), so nothing is copied and it can never change.
It is kept once, the first time the file is replaced: later saves leave it alone, so it is always the file as released.

The per-organ masks overlap each other and the combined mask holds one label per voxel, so they cannot be rebuilt from the
combined mask. Instead each organ whose label was painted or erased gets exactly those voxels added or removed, and every
other voxel of the file stays as it was. Files are written to a new name and swapped in, so the original is never written to,
and the combined mask is swapped in last: a run that stops half way is repeated by the next save.

Only PanTS scans, and only a mask whose labels all exist in the dataset's own numbering (0 to 28), are published. A mask that
uses anything else (a lesion class, a custom structure) is left on the website only and the reason is logged.

The whole feature is off unless ``DATASET_BACKUP_PATH`` is set. It runs after the website has already answered the annotator,
in the background, and a failure here never fails the save.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from typing import Callable, Optional

import nibabel as nib
import numpy as np

from constants import Constants
from services.label_scheme import PANTS_LABELS

log = logging.getLogger(__name__)

CASE = re.compile(r"^PanTS_\d{8}$")
# the whole-pancreas file also covers its three parts
GROUPS = {17: {17, 18, 19, 20}}
MAX_DATASET_LABEL = 28

# The website's label numbering -> the dataset's own: the inverse of services/pants_labelmap.py (dataset 22..28 -> website 23..28, 22).
VIEWER_TO_DATASET = np.arange(256, dtype=np.uint8)
VIEWER_TO_DATASET[[23, 24, 25, 26, 27, 28, 22]] = [22, 23, 24, 25, 26, 27, 28]

_LOCKS: dict = {}
_LOCKS_GUARD = threading.Lock()


class PublishSkipped(Exception):
    """The correction stays on the website only; ``reason`` says why."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(f"{reason}{': ' + detail if detail else ''}")
        self.reason = reason


def backup_root() -> Optional[str]:
    path = (os.environ.get("DATASET_BACKUP_PATH") or "").strip()
    return path if path and os.path.isdir(path) else None


def dataset_root() -> Optional[str]:
    path = (Constants.PANTS_PATH or "").strip()
    return path if path and os.path.isdir(os.path.join(path, "mask_only")) else None


def enabled() -> bool:
    return backup_root() is not None and dataset_root() is not None


def _inside(path: str, folder: str) -> str:
    resolved, root = os.path.realpath(path), os.path.realpath(folder)
    if not resolved.startswith(root + os.sep):
        raise PublishSkipped("path_outside_dataset")
    return resolved


def _case_dirs(case_key: str):
    if not isinstance(case_key, str) or not CASE.match(case_key):
        raise PublishSkipped("not_a_pants_case", str(case_key))
    data, backup = dataset_root(), backup_root()
    if data is None or backup is None:
        raise PublishSkipped("not_configured")
    return data, os.path.join(backup, "PanTS")


def _write_like(path_old: str, array: np.ndarray, dst: str) -> None:
    old = nib.load(path_old)
    header = old.header.copy()
    qform, qcode = header.get_qform(coded=True)
    sform, scode = header.get_sform(coded=True)
    out = nib.Nifti1Image(array.astype(old.get_data_dtype()), old.affine, header=header)
    out.set_data_dtype(old.get_data_dtype())
    out.set_qform(qform, int(qcode))
    out.set_sform(sform, int(scode))
    nib.save(out, dst)


def _keep(original: str, kept: str) -> None:
    """Keep the original under a second name, once. Never copies and never replaces an existing backup."""
    os.makedirs(os.path.dirname(kept), exist_ok=True)
    if not os.path.exists(kept):
        os.link(original, kept)


def _ledger(name: str, row: dict) -> None:
    with open(os.path.join(backup_root(), name), "a", encoding="utf-8") as handle:
        handle.write(json.dumps(row) + "\n")


def _ids(label: int) -> list:
    return list(GROUPS.get(label, {label}))


def _case_lock(case_key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(case_key, threading.Lock())


def _default_glb(organ_key: str, mask_path: str) -> bytes:
    from services.mesh_generation import generate_organ_glb_bytes
    return generate_organ_glb_bytes(organ_key, mask_path)


def publish(case_key: str, override_path: str, *, saved_by: Optional[str] = None, saved_at: Optional[str] = None,
            version=None, make_glb: Optional[Callable[[str, str], bytes]] = None) -> dict:
    """Put one shared correction into the dataset folders. Returns what was done; raises PublishSkipped when it is left alone."""
    data, backup = _case_dirs(case_key)
    make_glb = make_glb or _default_glb
    combined = _inside(os.path.join(data, "mask_only", case_key, "combined_labels.nii.gz"), data)
    if not os.path.isfile(combined):
        raise PublishSkipped("no_dataset_mask")
    if not os.path.isfile(override_path):
        raise PublishSkipped("no_correction")
    labels = np.asanyarray(nib.load(override_path).dataobj)
    if labels.size == 0 or labels.min() < 0 or labels.max() > MAX_DATASET_LABEL:
        extra = sorted(int(v) for v in np.unique(labels) if v > MAX_DATASET_LABEL or v < 0)
        raise PublishSkipped("labels_outside_dataset", f"labels {extra[:12]}")
    current = nib.load(combined)
    if tuple(labels.shape) != tuple(current.shape):
        raise PublishSkipped("shape_differs", f"{tuple(labels.shape)} vs {tuple(current.shape)}")
    new = VIEWER_TO_DATASET[labels.astype(np.uint8)]
    old = np.asanyarray(current.dataobj)
    changed = [k for k in sorted(PANTS_LABELS) if
               not np.array_equal(np.isin(old, _ids(k)), np.isin(new, _ids(k)))]
    done = {"masks": [], "models": [], "skipped_models": []}
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    seg_dir = os.path.join(data, "mask_only", case_key, "segmentations")
    glb_dir = os.path.join(data, "render_only", case_key)

    for k in changed:
        key = PANTS_LABELS[k]
        before, after = np.isin(old, _ids(k)), np.isin(new, _ids(k))
        seg = _inside(os.path.join(seg_dir, f"{key}.nii.gz"), data)
        if os.path.isfile(seg):
            organ = np.asanyarray(nib.load(seg).dataobj).astype(bool)
            added, removed = after & ~before, before & ~after
            updated = (organ & ~removed) | added
            if not np.array_equal(updated, organ):
                _keep(seg, os.path.join(backup, "mask_only", case_key, "segmentations", f"{key}.nii.gz"))
                tmp = os.path.join(os.path.dirname(seg), f".{key}.new.nii.gz")
                _write_like(seg, updated, tmp)
                check = np.asanyarray(nib.load(tmp).dataobj).astype(bool)
                if not np.array_equal(check, updated):
                    os.remove(tmp)
                    raise RuntimeError(f"{key}: the written mask does not read back")
                os.replace(tmp, seg)
                done["masks"].append(key)
                _ledger("ledger_organ_files.jsonl", {"case": case_key, "organ": key, "kind": "mask", "voxels_added": int((added & ~organ).sum()),
                                                      "voxels_removed": int((organ & removed).sum()), "at": stamp})
        glb = _inside(os.path.join(glb_dir, f"{key}.glb"), data)
        if os.path.isfile(glb):
            try:
                payload = make_glb(key, override_path)
            except ValueError:                      # the organ has no voxels now: the old model stays
                done["skipped_models"].append(key)
                continue
            _keep(glb, os.path.join(backup, "render_only", case_key, f"{key}.glb"))
            tmp = os.path.join(os.path.dirname(glb), f".{key}.new.glb")
            with open(tmp, "wb") as handle:
                handle.write(payload)
            os.replace(tmp, glb)
            done["models"].append(key)
            _ledger("ledger_organ_files.jsonl", {"case": case_key, "organ": key, "kind": "3d_model", "at": stamp})

    # last, so a run that stopped before this point is repeated in full by the next save
    if not np.array_equal(new, old):
        original_backup = os.path.join(backup, "mask_only", case_key, "combined_labels.nii.gz")
        _keep(combined, original_backup)
        tmp = os.path.join(os.path.dirname(combined), ".combined_labels.new.nii.gz")
        _write_like(combined, new, tmp)
        if not np.array_equal(np.asanyarray(nib.load(tmp).dataobj), new):
            os.remove(tmp)
            raise RuntimeError("the written combined mask does not read back")
        os.replace(tmp, combined)
        sha = hashlib.sha256(open(original_backup, "rb").read()).hexdigest()
        _ledger("ledger.jsonl", {"case": case_key, "version": version, "saved_by": saved_by, "saved_at": saved_at, "applied_at": stamp,
                                 "voxels_changed": int((new != old).sum()), "original_sha256": sha})
    done["changed_organs"] = [PANTS_LABELS[k] for k in changed]
    return done


def restore_original(case_key: str) -> dict:
    """Put the original files back in the dataset folders (the website's revert). The backups stay, as second names."""
    data, backup = _case_dirs(case_key)
    restored = []
    for kind in ("mask_only", "render_only"):
        top = os.path.join(backup, kind, case_key)
        if not os.path.isdir(top):
            continue
        for folder, _dirs, files in os.walk(top):
            for name in files:
                kept = os.path.join(folder, name)
                relative = os.path.relpath(kept, os.path.join(backup))
                target = _inside(os.path.join(data, relative), data)
                if os.path.exists(target) and os.stat(target).st_ino == os.stat(kept).st_ino:
                    continue
                tmp = os.path.join(os.path.dirname(target), f".{name}.restore")
                if os.path.exists(tmp):
                    os.remove(tmp)
                os.link(kept, tmp)
                os.replace(tmp, target)
                restored.append(relative)
    if restored:
        _ledger("ledger.jsonl", {"case": case_key, "restored_original": len(restored), "at": time.strftime("%Y-%m-%dT%H:%M:%S")})
    return {"restored": len(restored)}


def queue_publish(case_key: Optional[str], override_path: str, *, saved_by=None, saved_at=None, version=None) -> bool:
    """Publish in the background after the save has been answered. Never raises. False when there is nothing to do."""
    if not case_key or not CASE.match(str(case_key)) or not enabled():
        return False

    def run():
        with _case_lock(case_key):
            try:
                result = publish(case_key, override_path, saved_by=saved_by, saved_at=saved_at, version=version)
                log.info("Dataset folders updated for %s: %s", case_key, {k: v for k, v in result.items() if v})
            except PublishSkipped as skipped:
                log.warning("Correction for %s left on the website only: %s", case_key, skipped)
            except Exception:
                log.exception("Updating the dataset folders for %s failed; the website's correction is saved", case_key)

    threading.Thread(target=run, name=f"dataset-publish-{case_key}", daemon=True).start()
    return True


def revert(case_key: Optional[str]) -> None:
    """The website's revert: restore the original files in the dataset folders. Never raises."""
    if not case_key or not CASE.match(str(case_key)) or not enabled():
        return
    with _case_lock(case_key):
        try:
            result = restore_original(case_key)
            log.info("Dataset folders for %s restored to the original: %s", case_key, result)
        except Exception:
            log.exception("Restoring the dataset folders for %s failed", case_key)
