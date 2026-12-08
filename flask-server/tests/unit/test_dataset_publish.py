"""A shared correction ("Save to JHU server") is put into the dataset folders, and the original is kept."""
import hashlib
import os
import time

import nibabel as nib
import numpy as np
import pytest

import services.dataset_publish as dp
from services.label_scheme import PANTS_LABELS
from services.pants_labelmap import _IPANTSMINI_TO_VIEWER

KEY = {v: k for k, v in PANTS_LABELS.items()}          # organ name -> dataset label id
CASE = "PanTS_00000001"
SHAPE = (12, 12, 12)
AFFINE = np.diag([2.0, 2.0, 3.0, 1.0])


def save(path, array, dtype=np.int16):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = nib.Nifti1Image(np.asarray(array).astype(dtype), AFFINE)
    img.set_data_dtype(dtype)
    nib.save(img, str(path))


def load(path):
    return np.asanyarray(nib.load(str(path)).dataobj)


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def tree_digest(root):
    out = {}
    for folder, _, files in os.walk(root):
        for name in files:
            p = os.path.join(folder, name)
            out[os.path.relpath(p, root)] = sha(p)
    return out


_TO_VIEWER = np.arange(256, dtype=np.uint8)
_TO_VIEWER[:29] = _IPANTSMINI_TO_VIEWER          # ids above 28 are the website's own (lesions, custom structures): left as they are


def to_viewer(dataset_labels):
    """The website's numbering of a mask in the dataset's own numbering, as the save stores it."""
    return _TO_VIEWER[np.asarray(dataset_labels).astype(np.uint8)]


@pytest.fixture()
def world(tmp_path, monkeypatch):
    data, backup, site = tmp_path / "data" / "PanTS", tmp_path / "backup", tmp_path / "site"
    monkeypatch.setattr(dp.Constants, "PANTS_PATH", str(data))
    monkeypatch.setenv("DATASET_BACKUP_PATH", str(backup))
    backup.mkdir()
    comb = np.zeros(SHAPE, dtype=np.int16)
    comb[1:5, 1:5, 1:5] = KEY["liver"]
    comb[6:9, 1:5, 1:5] = KEY["aorta"]
    comb[1:4, 6:9, 6:9] = KEY["pancreas_head"]
    comb[5:8, 6:9, 6:9] = KEY["spleen"]
    save(data / "mask_only" / CASE / "combined_labels.nii.gz", comb)
    seg = data / "mask_only" / CASE / "segmentations"
    for name in ("liver", "aorta", "pancreas", "pancreas_head", "spleen", "veins"):
        mask = np.isin(comb, list(dp.GROUPS.get(KEY[name], {KEY[name]}))).astype(np.uint8)
        if name in ("liver", "aorta"):
            mask[10, 10, 10 if name == "liver" else 11] = 1      # an organ file may hold a voxel the combined mask gave to something else
        save(seg / f"{name}.nii.gz", mask, np.uint8)
    for name in ("liver", "aorta", "spleen"):
        (data / "render_only" / CASE).mkdir(parents=True, exist_ok=True)
        (data / "render_only" / CASE / f"{name}.glb").write_bytes(f"old-{name}".encode())
    (site).mkdir()

    def correction(edit):
        new = comb.copy()
        edit(new)
        path = site / "combined_labels.nii.gz"
        save(path, to_viewer(new), np.uint8)
        return str(path), new

    glb_calls = []

    def fake_glb(key, mask_path):
        glb_calls.append(key)
        return f"new-{key}".encode()

    return dict(data=data, backup=backup, comb=comb, correction=correction, glb=fake_glb, calls=glb_calls,
                combined=data / "mask_only" / CASE / "combined_labels.nii.gz", seg=seg,
                glb_dir=data / "render_only" / CASE, bcomb=backup / "PanTS" / "mask_only" / CASE / "combined_labels.nii.gz")


def veins_edit(arr):
    arr[1:4, 1:4, 9:11] = KEY["veins"]        # paint veins where nothing was
    arr[6, 1, 1] = 0                          # and erase one aorta voxel


# ---- the numbering -----------------------------------------------------------------------------------------------

def test_the_website_numbering_converts_back_exactly():
    for i in range(29):
        assert dp.VIEWER_TO_DATASET[_IPANTSMINI_TO_VIEWER[i]] == i
    assert all(dp.VIEWER_TO_DATASET[i] == i for i in range(29, 256))


# ---- publishing --------------------------------------------------------------------------------------------------

def test_the_combined_mask_becomes_the_correction_in_the_datasets_own_numbering(world):
    path, new = world["correction"](veins_edit)
    out = dp.publish(CASE, path, make_glb=world["glb"])
    assert np.array_equal(load(world["combined"]), new)
    assert "veins" in out["changed_organs"] and "aorta" in out["changed_organs"]
    img = nib.load(str(world["combined"]))
    assert img.get_data_dtype() == np.int16 and np.allclose(img.affine, AFFINE)


def test_the_original_is_kept_as_the_same_file_and_never_changes(world):
    before = sha(world["combined"])
    inode = os.stat(world["combined"]).st_ino
    path, _ = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    assert os.stat(world["bcomb"]).st_ino == inode, "the backup is the very same file, not a copy"
    assert sha(world["bcomb"]) == before
    assert os.stat(world["combined"]).st_ino != inode


def test_each_organ_file_gets_only_the_voxels_the_correction_added_or_removed(world):
    path, new = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    veins = load(world["seg"] / "veins.nii.gz").astype(bool)
    assert np.array_equal(veins, new == KEY["veins"])
    aorta = load(world["seg"] / "aorta.nii.gz").astype(bool)
    # one voxel erased, and the file's own extra voxel (10, 10, 11) kept
    assert not aorta[6, 1, 1] and aorta[10, 10, 11] and aorta.sum() == (world["comb"] == KEY["aorta"]).sum() - 1 + 1


def test_voxels_that_only_the_organ_file_holds_are_kept_even_in_an_organ_that_was_edited(world):
    path, _ = world["correction"](lambda a: a.__setitem__((slice(6, 9), slice(1, 5), slice(1, 5)), 0))   # erase the whole aorta
    dp.publish(CASE, path, make_glb=world["glb"])
    aorta = load(world["seg"] / "aorta.nii.gz")
    assert aorta[10, 10, 11] == 1, "a voxel the combined mask never gave to the aorta is not this correction's to remove"
    assert aorta.sum() == 1, "everything the correction erased is gone from the file"
    assert load(world["seg"] / "liver.nii.gz")[10, 10, 10] == 1


def test_organs_the_correction_did_not_touch_are_left_exactly_alone_with_no_backup(world):
    seg = world["seg"]
    untouched = {n: sha(seg / f"{n}.nii.gz") for n in ("liver", "spleen", "pancreas", "pancreas_head")}
    path, _ = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    for n, digest in untouched.items():
        assert sha(seg / f"{n}.nii.gz") == digest
        assert not (world["backup"] / "PanTS" / "mask_only" / CASE / "segmentations" / f"{n}.nii.gz").exists()
    assert "liver" not in world["calls"] and "spleen" not in world["calls"]


def test_the_whole_pancreas_file_follows_its_parts(world):
    path, new = world["correction"](lambda a: a.__setitem__((1, 6, 6), 0))        # one head voxel erased
    dp.publish(CASE, path, make_glb=world["glb"])
    assert not load(world["seg"] / "pancreas.nii.gz")[1, 6, 6] and not load(world["seg"] / "pancreas_head.nii.gz")[1, 6, 6]
    assert load(world["seg"] / "pancreas.nii.gz")[2, 7, 7] == 1


def test_3d_models_are_rebuilt_for_changed_organs_that_have_one_and_the_old_ones_kept(world):
    path, _ = world["correction"](veins_edit)
    out = dp.publish(CASE, path, make_glb=world["glb"])
    assert world["calls"] == ["aorta"], "veins has no 3D model in the dataset, liver and spleen did not change"
    assert out["models"] == ["aorta"]
    assert (world["glb_dir"] / "aorta.glb").read_bytes() == b"new-aorta"
    assert (world["backup"] / "PanTS" / "render_only" / CASE / "aorta.glb").read_bytes() == b"old-aorta"
    assert (world["glb_dir"] / "liver.glb").read_bytes() == b"old-liver"


def test_an_organ_with_no_voxels_left_keeps_its_old_model(world):
    path, _ = world["correction"](lambda a: a.__setitem__(a == KEY["aorta"], 0))
    def no_voxels(key, mask):
        raise ValueError("no voxels")
    out = dp.publish(CASE, path, make_glb=no_voxels)
    assert out["skipped_models"] == ["aorta"] and (world["glb_dir"] / "aorta.glb").read_bytes() == b"old-aorta"


def test_a_second_save_builds_on_the_first_and_the_backup_stays_the_original(world):
    original = sha(world["combined"])
    first, new1 = world["correction"](veins_edit)
    dp.publish(CASE, first, make_glb=world["glb"])
    second, new2 = world["correction"](lambda a: (veins_edit(a), a.__setitem__((10, 3, 3), KEY["veins"])))
    out = dp.publish(CASE, second, make_glb=world["glb"])
    assert sha(world["bcomb"]) == original, "the backup is still the file as released, not the first correction"
    assert np.array_equal(load(world["combined"]), new2)
    assert load(world["seg"] / "veins.nii.gz")[10, 3, 3] == 1
    assert out["changed_organs"] == ["veins"]


def test_the_ledger_says_who_saved_it_and_carries_the_checksum_of_the_original(world):
    original = sha(world["combined"])
    path, _ = world["correction"](veins_edit)
    dp.publish(CASE, path, saved_by="Dr Example", saved_at="2026-12-07T10:00:00", version=3, make_glb=world["glb"])
    import json
    row = json.loads((world["backup"] / "ledger.jsonl").read_text().splitlines()[-1])
    assert row["case"] == CASE and row["saved_by"] == "Dr Example" and row["version"] == 3 and row["original_sha256"] == original
    organ_rows = [json.loads(l) for l in (world["backup"] / "ledger_organ_files.jsonl").read_text().splitlines()]
    assert {(r["organ"], r["kind"]) for r in organ_rows} >= {("veins", "mask"), ("aorta", "mask"), ("aorta", "3d_model")}


# ---- what is left alone ------------------------------------------------------------------------------------------

@pytest.mark.parametrize("bad_label", [29, 33, 40, 200])
def test_a_mask_with_labels_the_dataset_does_not_have_changes_nothing(world, bad_label):
    before = tree_digest(world["data"])
    path, _ = world["correction"](lambda a: a.__setitem__((9, 9, 9), bad_label))
    with pytest.raises(dp.PublishSkipped) as e:
        dp.publish(CASE, path, make_glb=world["glb"])
    assert e.value.reason == "labels_outside_dataset"
    assert tree_digest(world["data"]) == before and not (world["backup"] / "PanTS").exists()


def test_a_mask_on_another_grid_changes_nothing(world, tmp_path):
    before = tree_digest(world["data"])
    other = tmp_path / "other.nii.gz"
    save(other, np.zeros((5, 5, 5)), np.uint8)
    with pytest.raises(dp.PublishSkipped) as e:
        dp.publish(CASE, str(other), make_glb=world["glb"])
    assert e.value.reason == "shape_differs" and tree_digest(world["data"]) == before


@pytest.mark.parametrize("case", ["CV_00000001", "BDMAP_00000001", "PanTS_1", "PanTS_00000001/../x", "../PanTS_00000001", "", None, 17])
def test_only_pants_case_ids_are_published(world, case):
    path, _ = world["correction"](veins_edit)
    with pytest.raises(dp.PublishSkipped):
        dp.publish(case, path, make_glb=world["glb"])
    assert dp.queue_publish(case, path) is False


def test_the_feature_is_off_without_a_backup_folder(world, monkeypatch):
    monkeypatch.delenv("DATASET_BACKUP_PATH")
    path, _ = world["correction"](veins_edit)
    assert dp.enabled() is False and dp.queue_publish(CASE, path) is False
    with pytest.raises(dp.PublishSkipped):
        dp.publish(CASE, path, make_glb=world["glb"])


# ---- stopping half way, and the revert ------------------------------------------------------------------------------

def test_a_run_that_stops_half_way_is_finished_by_the_next_save_and_the_combined_mask_is_swapped_in_last(world):
    path, new = world["correction"](veins_edit)
    boom = {"n": 0}

    def flaky(key, mask):
        boom["n"] += 1
        raise RuntimeError("the machine fell over")
    with pytest.raises(RuntimeError):
        dp.publish(CASE, path, make_glb=flaky)
    assert np.array_equal(load(world["combined"]), world["comb"]), "the combined mask is untouched until everything else is done"
    out = dp.publish(CASE, path, make_glb=world["glb"])
    assert np.array_equal(load(world["combined"]), new)
    assert load(world["seg"] / "veins.nii.gz")[2, 2, 9] == 1 and out["models"] == ["aorta"]
    again = dp.publish(CASE, path, make_glb=world["glb"])
    assert again["changed_organs"] == [] and again["models"] == [] and again["masks"] == [], "repeating a finished run changes nothing"


def test_publishing_the_same_correction_twice_changes_nothing_the_second_time(world):
    path, _ = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    after_first = tree_digest(world["data"])
    backup_first = tree_digest(world["backup"])
    out = dp.publish(CASE, path, make_glb=world["glb"])
    assert out["masks"] == [] and out["models"] == [] and out["changed_organs"] == []
    assert tree_digest(world["data"]) == after_first and tree_digest(world["backup"]) == backup_first


def test_reverting_puts_the_original_files_back_as_the_very_same_files(world):
    originals = {p: sha(p) for p in (world["combined"], world["seg"] / "aorta.nii.gz", world["glb_dir"] / "aorta.glb")}
    inodes = {p: os.stat(p).st_ino for p in originals}
    path, _ = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    assert sha(world["combined"]) != originals[world["combined"]]
    result = dp.restore_original(CASE)
    assert result["restored"] >= 3
    for p, digest in originals.items():
        assert sha(p) == digest and os.stat(p).st_ino == inodes[p], p
    assert not any(n.startswith(".") for n in os.listdir(world["seg"])), "no temporary files left behind"


def test_reverting_a_case_that_was_never_published_does_nothing(world):
    before = tree_digest(world["data"])
    assert dp.restore_original(CASE) == {"restored": 0}
    assert tree_digest(world["data"]) == before


def test_a_save_after_a_revert_works_and_still_keeps_the_original(world):
    original = sha(world["combined"])
    path, new = world["correction"](veins_edit)
    dp.publish(CASE, path, make_glb=world["glb"])
    dp.restore_original(CASE)
    dp.publish(CASE, path, make_glb=world["glb"])
    assert np.array_equal(load(world["combined"]), new) and sha(world["bcomb"]) == original


# ---- in the background -------------------------------------------------------------------------------------------

def test_the_background_publish_does_its_work_and_never_raises(world, monkeypatch):
    monkeypatch.setattr(dp, "_default_glb", world["glb"])
    path, new = world["correction"](veins_edit)
    assert dp.queue_publish(CASE, path, saved_by="x", saved_at="t", version=1) is True
    for _ in range(100):
        if np.array_equal(load(world["combined"]), new):
            break
        time.sleep(0.1)
    assert np.array_equal(load(world["combined"]), new)


def test_a_failure_in_the_background_is_logged_not_raised(world, monkeypatch, caplog):
    def broken(key, mask):
        raise RuntimeError("boom")
    monkeypatch.setattr(dp, "_default_glb", broken)
    path, _ = world["correction"](veins_edit)
    with caplog.at_level("ERROR"):
        assert dp.queue_publish(CASE, path) is True
        for _ in range(100):
            if any("failed" in r.getMessage() for r in caplog.records):
                break
            time.sleep(0.1)
    assert any("failed" in r.getMessage() for r in caplog.records)
    assert np.array_equal(load(world["combined"]), world["comb"])
