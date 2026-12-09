"""The route that serves an AbdomenAtlas case's second label map (liver segments, hepatic vessels) to the 2D viewer."""
import nibabel as nib
import numpy as np
import pytest
from flask import Flask

import api.api_blueprint as bp
from constants import Constants
from services import abdomenatlas_catalog as at
from services.label_scheme import VIEWER_IDS

CASE = "BDMAP_00000007"


def client():
    app = Flask(__name__)
    app.register_blueprint(bp.api_blueprint, url_prefix="/api")
    return app.test_client()


@pytest.fixture
def overlay(tmp_path, monkeypatch):
    root = tmp_path / "atlas-overlay"
    monkeypatch.setattr(Constants, "ABDOMENATLAS_OVERLAY_PATH", str(root))
    return root


def write_parts(overlay):
    """A synthetic parts map: two liver segments and a hepatic vessel, in viewer ids."""
    folder = overlay / "mask_only" / CASE
    folder.mkdir(parents=True)
    labels = np.zeros((10, 8, 6), dtype=np.uint8)
    labels[0:5, :, :] = VIEWER_IDS["liver_segment_7"]
    labels[5:10, :, :] = VIEWER_IDS["liver_segment_8"]
    labels[4:6, 3:5, :] = VIEWER_IDS["hepatic_vessel"]
    path = folder / at.PARTS_FILENAME
    nib.save(nib.Nifti1Image(labels, np.eye(4)), str(path))
    return path


def test_resolve_parts_path_finds_a_built_map_and_nothing_else(overlay):
    assert at.resolve_parts_path(CASE, str(overlay)) is None
    assert at.resolve_parts_path(CASE, None) is None
    path = write_parts(overlay)
    assert at.resolve_parts_path(CASE, str(overlay)) == str(path)


def test_an_atlas_case_gets_its_parts_map_as_stored(overlay):
    path = write_parts(overlay)
    response = client().get(f"/api/get-parts-segmentations/{CASE}.nii.gz")
    assert response.status_code == 200
    assert response.mimetype == "application/gzip"
    assert response.data == path.read_bytes()
    # Rebuilt in place like the main mask, so browsers must revalidate.
    assert response.headers["Cache-Control"] == "public, no-cache"


def test_an_atlas_case_without_a_built_map_says_no_masks(overlay):
    response = client().get(f"/api/get-parts-segmentations/{CASE}.nii.gz")
    assert response.status_code == 200
    assert response.get_json() == {"masks_available": False}


@pytest.mark.parametrize("case", ["8854", "PanTS_00008854", "CV_00000001"])
def test_other_datasets_never_have_a_parts_map(overlay, case):
    write_parts(overlay)
    response = client().get(f"/api/get-parts-segmentations/{case}.nii.gz")
    assert response.status_code == 200
    assert response.get_json() == {"masks_available": False}


def test_an_unsafe_id_is_refused(overlay):
    response = client().get("/api/get-parts-segmentations/..%2Fetc.nii.gz")
    assert response.status_code in (400, 404)
