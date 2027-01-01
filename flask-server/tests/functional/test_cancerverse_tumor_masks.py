"""CancerVerse tumor masks through the real routes: the mask, its 3D meshes, and the unchanged cases.

CancerVerse has tumor masks only, for the scans with an annotated tumor, built into the overlay by
scripts/build_cancerverse_masks.py. These tests lay such an overlay down and call the API.

api.api_blueprint has import-time side effects (it creates directories from env-configured paths),
so the fixture points every path at a temp dir before the import. The module is imported once per
pytest process: run this file on its own, as tests/run_all.py does.
"""
import importlib
import os

import nibabel as nib
import numpy as np
import pytest

pytest.importorskip("asgiref")      # get-segmentations is an `async def` route
pytest.importorskip("trimesh")
pytest.importorskip("skimage")

CASE = "CV_00000007"          # has a tumor mask: liver (33) and stomach (36)
NO_MASK = "CV_00000008"       # in the library, no annotated tumor


def _label_volume():
    data = np.zeros((48, 44, 40), dtype=np.uint8)
    data[8:24, 10:30, 10:30] = 33
    data[30:42, 10:24, 10:24] = 36
    return data


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    base = tmp_path_factory.mktemp("cv_masks")
    overlay = base / "overlay"
    for var, value in [
        ("DATABASE_URL", f"sqlite:///{base / 'cv.db'}"),
        ("PANTS_PATH", str(base / "data")),
        ("PANTS_LOWRES_PATH", str(base / "lowres")),
        ("PERMISSIONS_DIR", str(base / "perm")),
        ("BODYMAPS_UPLOAD_CHUNK_DIR", str(base / "chunks")),
        ("CANCERVERSE_OVERLAY_PATH", str(overlay)),
        ("MOUNT_GUARD", "0"),
    ]:
        os.environ[var] = value

    mask_dir = overlay / "mask_only" / CASE
    mask_dir.mkdir(parents=True)
    affine = np.array([[-0.8, 0, 0, 120.0], [0, -0.8, 0, 90.0], [0, 0, 2.0, -300.0], [0, 0, 0, 1.0]])
    image = nib.Nifti1Image(_label_volume(), affine)
    image.set_data_dtype(np.uint8)
    nib.save(image, str(mask_dir / "combined_labels.nii.gz"))

    import constants
    importlib.reload(constants)
    import models.engine as engine
    importlib.reload(engine)
    import models.user  # noqa: F401
    import models.auth_session  # noqa: F401
    import models.usage_event  # noqa: F401
    import services.auth_store as auth_store
    importlib.reload(auth_store)
    import services.plan_store as plan_store
    importlib.reload(plan_store)
    import api.auth as auth_mod
    importlib.reload(auth_mod)
    import api.auth_blueprint as auth_bp
    importlib.reload(auth_bp)
    import api.api_blueprint as api_bp           # heavy; imported once

    engine.reset_engine_for_tests()
    engine.create_all()
    auth_store.ensure_system_user()

    from flask import Flask
    flask_app = Flask(__name__)
    flask_app.register_blueprint(auth_bp.auth_blueprint, url_prefix="/api")
    flask_app.register_blueprint(api_bp.api_blueprint, url_prefix="/api")
    return {"app": flask_app, "api": api_bp, "base": base, "overlay": overlay,
            "mask": mask_dir / "combined_labels.nii.gz"}


@pytest.fixture()
def client(env):
    return env["app"].test_client()


# ------------------------------------------------------------------------------- the mask itself
def test_the_tumor_mask_is_served_as_the_scans_segmentation(env, client):
    resp = client.get(f"/api/get-segmentations/{CASE}.nii.gz")
    assert resp.status_code == 200
    assert resp.headers["Content-Type"].startswith("application/gzip")
    assert resp.get_data() == env["mask"].read_bytes()
    assert resp.headers["Cache-Control"] == "public, no-cache", "a rebuilt mask must be revalidated"


def test_a_scan_without_a_mask_still_gets_the_graceful_no_masks_answer(client):
    resp = client.get(f"/api/get-segmentations/{NO_MASK}.nii.gz")
    assert resp.status_code == 200
    assert resp.get_json() == {"masks_available": False}


def test_a_malformed_cancerverse_id_is_not_an_error(client):
    resp = client.get("/api/get-segmentations/CV_abc.nii.gz")
    assert resp.status_code == 200 and resp.get_json() == {"masks_available": False}


def test_the_mask_is_served_while_the_dataset_mount_is_down(env, client):
    """The mask lives in the overlay on local disk, so a storage outage does not take it away."""
    from services import mount_health as mh
    mon = mh.MountMonitor(["/x"], probe=lambda p: True)
    mon._down = True
    mh.reset_for_tests(mon)
    try:
        assert client.get(f"/api/get-segmentations/{CASE}.nii.gz").status_code == 200
        assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    finally:
        mh.reset_for_tests(None)


def test_case_paths_report_the_mask(env):
    from api.utils import get_case_nifti_paths
    with_mask = get_case_nifti_paths(CASE)
    assert with_mask["masks_available"] is True and with_mask["mask"].endswith("combined_labels.nii.gz")
    without = get_case_nifti_paths(NO_MASK)
    assert without["masks_available"] is False and without["mask"] is None


def test_pants_segmentations_are_unchanged(env, client, monkeypatch):
    """A PanTS case still reads PANTS_PATH/mask_only (here: absent -> the route's own error, not ours)."""
    resp = client.get("/api/get-segmentations/17.nii.gz")
    assert resp.status_code != 200 or resp.get_json(silent=True) != {"masks_available": False}


# ------------------------------------------------------------------------------------- 3D meshes
def test_meshes_of_the_tumors_are_baked_from_the_mask(env, client):
    resp = client.get(f"/api/cases/{CASE}/mesh-manifest")
    assert resp.status_code == 200, resp.get_data(as_text=True)[:300]
    manifest = resp.get_json()
    assert manifest["caseId"] == CASE and manifest["bounds"] and manifest["center"]
    assert {o["key"] for o in manifest["organs"]} == {"liver_lesion", "stomach_lesion"}
    assert {o["id"] for o in manifest["organs"]} == {33, 36}
    for organ in manifest["organs"]:
        assert organ["url"].split("?", 1)[0] == f"/api/cases/{CASE}/render_only/{organ['key']}.glb"
        glb = client.get(organ["url"])
        assert glb.status_code == 200 and glb.headers["Content-Type"] == "model/gltf-binary"
        assert glb.get_data()[:4] == b"glTF"


def test_baked_meshes_are_cached_and_rebaked_when_the_mask_is_rebuilt(env, client):
    from constants import Constants
    manifest_path = os.path.join(Constants.MESH_PATH, CASE, "manifest.json")
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    first = os.path.getmtime(manifest_path)
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    assert os.path.getmtime(manifest_path) == first, "a second request must reuse the cached meshes"
    later = first + 100                                    # the mask is rebuilt after the meshes were baked
    os.utime(env["mask"], (later, later))
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    assert os.path.getmtime(manifest_path) > first, "a mask newer than the meshes must be re-meshed"


def test_a_missing_mesh_file_is_regenerated_from_the_mask(env, client):
    from constants import Constants
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    glb = os.path.join(Constants.MESH_PATH, CASE, "liver_lesion.glb")
    os.remove(glb)
    resp = client.get(f"/api/cases/{CASE}/render_only/liver_lesion.glb")
    assert resp.status_code == 200 and resp.get_data()[:4] == b"glTF"


def test_a_tumor_type_the_case_does_not_have_has_no_mesh(env, client):
    resp = client.get(f"/api/cases/{CASE}/render_only/spleen_lesion.glb")
    assert resp.status_code == 404


def test_a_case_without_a_mask_has_no_meshes(client):
    assert client.get(f"/api/cases/{NO_MASK}/mesh-manifest").status_code == 404
    assert client.get(f"/api/cases/{NO_MASK}/render_only/liver_lesion.glb").status_code == 404


def test_mesh_routes_still_refuse_malformed_ids(client):
    assert client.get("/api/cases/CV_12/render_only/liver_lesion.glb").status_code == 400
    assert client.get(f"/api/cases/{CASE}/render_only/../../etc.glb").status_code in (400, 404)
    assert client.get("/api/cases/CV_abc/mesh-manifest").status_code == 404


def test_pants_mesh_routes_are_unchanged(client):
    assert client.get("/api/cases/abc/mesh-manifest").status_code == 400            # numeric ids only
    assert client.get("/api/cases/PanTS_00000001/render_only/../x.glb").status_code in (400, 404)


# ------------------------------------------------------------ no exception text reaches the browser
SECRET = "secret /home/visitor/private/path Traceback"


def _fresh_case(env, name):
    """A case with a mask but no cached meshes, so the bake path runs."""
    import shutil
    folder = env["overlay"] / "mask_only" / name
    folder.mkdir(parents=True, exist_ok=True)
    shutil.copy(env["mask"], folder / "combined_labels.nii.gz")
    return name


def test_a_failed_bake_returns_a_fixed_message_not_the_exception(env, client, monkeypatch, capsys):
    case = _fresh_case(env, "CV_00000009")

    def boom(*args, **kwargs):
        raise RuntimeError(SECRET)

    monkeypatch.setattr(env["api"], "bake_case_meshes", boom)
    resp = client.get(f"/api/cases/{case}/mesh-manifest")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Mesh generation failed"}
    assert "secret" not in resp.get_data(as_text=True) and "/home/visitor" not in resp.get_data(as_text=True)
    assert SECRET in capsys.readouterr().out, "the cause must still be logged on the server"


def test_a_failed_regeneration_returns_a_fixed_message_not_the_exception(env, client, monkeypatch, capsys):
    from constants import Constants
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    os.remove(os.path.join(Constants.MESH_PATH, CASE, "liver_lesion.glb"))

    def boom(*args, **kwargs):
        raise RuntimeError(SECRET)

    monkeypatch.setattr(env["api"], "generate_organ_glb_bytes", boom)
    resp = client.get(f"/api/cases/{CASE}/render_only/liver_lesion.glb")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Mesh generation failed"}
    assert "secret" not in resp.get_data(as_text=True)
    assert SECRET in capsys.readouterr().out


def test_a_missing_tumor_type_says_so_without_the_exceptions_own_text(env, client, monkeypatch):
    from constants import Constants
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200
    glb = os.path.join(Constants.MESH_PATH, CASE, "liver_lesion.glb")
    os.remove(glb)

    def no_such(*args, **kwargs):
        raise ValueError(SECRET)

    monkeypatch.setattr(env["api"], "generate_organ_glb_bytes", no_such)
    resp = client.get(f"/api/cases/{CASE}/render_only/liver_lesion.glb")
    assert resp.status_code == 404
    assert resp.get_json() == {"error": "This scan has no such tumor type"}
    assert "secret" not in resp.get_data(as_text=True)


@pytest.mark.parametrize("case", [NO_MASK, "PanTS_00000035", "BDMAP_00000019"])
def test_dataset_pack_preserves_auth_cache_policy_and_retires_old_urls(env, client, monkeypatch, case):
    import gzip
    from pathlib import Path

    from flask import Flask
    from api import access_policy
    from constants import Constants
    from services.mesh_pack import build_mesh_pack, remove_mesh_pack

    if case.startswith("PanTS_"):
        overlay = Path(Constants.PANTS_PATH)
    elif case.startswith("BDMAP_"):
        overlay = env["base"] / "atlas"
        monkeypatch.setattr(Constants, "ABDOMENATLAS_OVERLAY_PATH", str(overlay))
    else:
        overlay = env["overlay"]
    mask_dir = overlay / "mask_only" / case
    mask_dir.mkdir(parents=True)
    mask = mask_dir / "combined_labels.nii.gz"
    if case.startswith("PanTS_"):
        labels = _label_volume()
        labels[labels == 33] = 14
        labels[labels == 36] = 1
        nib.save(nib.Nifti1Image(labels, np.eye(4)), mask)
    else:
        mask.write_bytes(env["mask"].read_bytes())
    case_dir = Path(Constants.MESH_PATH) / case
    assert client.get(f"/api/cases/{case}/mesh-manifest").status_code == 200
    pack = build_mesh_pack(case_dir, num_shards=1)
    filename = pack["shards"][0]["file"]
    url = f"/api/cases/{case}/render_only/{filename}"
    raw = (case_dir / filename).read_bytes()
    (case_dir / (filename + ".gz")).write_bytes(gzip.compress(raw))

    app = Flask(__name__)
    app.register_blueprint(env["api"].api_blueprint, url_prefix="/api")
    access_policy.install_access_policy(app)
    protected = app.test_client()
    monkeypatch.setattr(access_policy.auth, "current_user", lambda: None)
    monkeypatch.setenv("BODYMAPS_ENABLE_MESH_PACK", "1")
    assert protected.get(url).status_code == 401
    monkeypatch.setattr(access_policy.auth, "current_user", lambda: {"id": 1})

    manifest_url = f"/api/cases/{case}/mesh-manifest"
    manifest = protected.get(manifest_url).get_json()
    assert manifest["meshPack"]["shards"][0]["url"].endswith("/" + filename)
    response = protected.get(url, headers={"Accept-Encoding": "gzip"})
    assert response.status_code == 200
    assert response.headers["Content-Encoding"] == "gzip"
    assert "Cookie" in response.vary and "Accept-Encoding" in response.vary
    assert "no-store" in response.headers["Cache-Control"]
    assert gzip.decompress(response.get_data()) == raw
    identity = protected.get(url, headers={"Accept-Encoding": "gzip;q=0"})
    assert identity.get_data() == raw and "Content-Encoding" not in identity.headers

    # A saved mask edit retires the previous shard immediately. A direct pack
    # request must never run a bake or download a mask to fulfill the stale URL.
    original_mtime = mask.stat().st_mtime_ns
    newer_mtime = (case_dir / "manifest.json").stat().st_mtime_ns + 2_000_000_000
    os.utime(mask, ns=(original_mtime, newer_mtime))
    with monkeypatch.context() as no_generation:
        def unexpected_work(*args, **kwargs):
            pytest.fail("a shard request must not generate meshes or download masks")

        for name in ("bake_case_meshes", "generate_organ_glb_bytes", "_ai_download_case_file"):
            no_generation.setattr(env["api"], name, unexpected_work)
        assert protected.get(url).status_code == 404
    os.utime(mask, ns=(original_mtime, original_mtime))
    monkeypatch.setenv("BODYMAPS_ENABLE_MESH_PACK", "0")
    assert protected.get(url).status_code == 404
    assert "meshPack" not in protected.get(manifest_url).get_json()
    monkeypatch.setenv("BODYMAPS_ENABLE_MESH_PACK", "1")
    remove_mesh_pack(case_dir)
    assert protected.get(url).status_code == 404
    assert "meshPack" not in protected.get(manifest_url).get_json()
    assert protected.get(manifest["organs"][0]["url"]).get_data().startswith(b"glTF")


# ------------------------------------------------------------------- merged masks and pre-built meshes
def test_parts_named_in_the_mask_header_are_meshed_too(env, tmp_path):
    from services.mesh_generation import bake_case_meshes
    from services.segmentation_metadata import write_structures

    data = _label_volume()
    data[10:20, 32:40, 32:38] = 59                          # a part the organ catalog does not have
    image = nib.Nifti1Image(data, np.diag([0.8, 0.8, 2.0, 1.0]))
    write_structures(image, {"59": {"name": "Left Psoas", "color": [170, 85, 0, 255]}})
    mask = tmp_path / "combined_labels.nii.gz"
    nib.save(image, str(mask))

    manifest = bake_case_meshes(CASE, str(mask), str(tmp_path / "meshes"), smooth=False)
    part = next(organ for organ in manifest["organs"] if organ["id"] == 59)
    assert (part["key"], part["name"]) == ("cv_anatomy_59", "Left Psoas")
    assert (tmp_path / "meshes" / "cv_anatomy_59.glb").is_file()
    assert {organ["id"] for organ in manifest["organs"]} == {33, 36, 59}


def test_current_prebuilt_meshes_are_served_and_old_ones_are_not(env, client, tmp_path, monkeypatch):
    from constants import Constants
    from services.mesh_generation import bake_case_meshes

    monkeypatch.setattr(Constants, "CANCERVERSE_MESH_PATH", str(tmp_path))
    prebuilt = tmp_path / CASE
    bake_case_meshes(CASE, str(env["mask"]), str(prebuilt), smooth=False)
    os.utime(prebuilt / "manifest.json", (os.path.getmtime(env["mask"]) + 500,) * 2)
    with env["app"].test_request_context():
        assert env["api"]._dataset_mesh_directory(CASE) == str(prebuilt)
    assert client.get(f"/api/cases/{CASE}/mesh-manifest").status_code == 200

    os.utime(prebuilt / "manifest.json", (os.path.getmtime(env["mask"]) - 500,) * 2)
    with env["app"].test_request_context():
        assert env["api"]._dataset_mesh_directory(CASE) != str(prebuilt)


def test_a_case_stored_only_as_brotli_bundles_is_served_in_full(env, client, tmp_path, monkeypatch):
    brotli = pytest.importorskip("brotli")
    from constants import Constants
    from services.mesh_generation import bake_case_meshes
    from services.mesh_pack import build_mesh_pack, keep_only_brotli

    monkeypatch.setattr(Constants, "CANCERVERSE_MESH_PATH", str(tmp_path))
    monkeypatch.setenv("BODYMAPS_ENABLE_MESH_PACK", "1")
    folder = tmp_path / CASE
    bake_case_meshes(CASE, str(env["mask"]), str(folder), smooth=False)
    originals = {path.name: path.read_bytes() for path in folder.glob("*.glb")}
    build_mesh_pack(str(folder))
    keep_only_brotli(str(folder))
    os.utime(folder / "manifest.json", (os.path.getmtime(env["mask"]) + 500,) * 2)
    assert {path.suffix for path in folder.iterdir()} == {".json", ".br"}

    manifest = client.get(f"/api/cases/{CASE}/mesh-manifest").get_json()
    shard = manifest["meshPack"]["shards"][0]
    url = f"/api/cases/{CASE}/render_only/{shard['file']}"
    packed = client.get(url, headers={"Accept-Encoding": "br"})
    assert packed.headers["Content-Encoding"] == "br"
    raw = client.get(url, headers={"Accept-Encoding": "identity"}).data
    assert brotli.decompress(packed.data) == raw and len(raw) == shard["bytes"]
    for name, data in originals.items():                 # the per-part fallback the viewer uses
        assert client.get(f"/api/cases/{CASE}/render_only/{name}").data == data
    assert {path.suffix for path in folder.iterdir()} == {".json", ".br"}, "nothing is written back"
