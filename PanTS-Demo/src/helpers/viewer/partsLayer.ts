import { segmentation_categories } from "../constants";

/**
 * The second, view-only labelmap of an AbdomenAtlas case.
 *
 * The eight liver segments and the hepatic vessels sit inside the liver. One voxel of the main labelmap holds one label,
 * so painting them there would erase the liver; the backend keeps them in a second map (parts_labels.nii.gz) that used
 * to reach only the 3D meshes. The viewer now lays that map over the main one in the 2D views, so a segment shows on top
 * of the liver when its box is ticked. It is never edited, saved or exported.
 */
export const PARTS_LAYER_KEYS = [
	"liver_segment_1",
	"liver_segment_2",
	"liver_segment_3",
	"liver_segment_4",
	"liver_segment_5",
	"liver_segment_6",
	"liver_segment_7",
	"liver_segment_8",
	"hepatic_vessel",
] as const;

/** Viewer ids (1-based positions in segmentation_categories) of the labels the parts map holds. */
export const PARTS_LAYER_IDS: readonly number[] = PARTS_LAYER_KEYS.map((key) => segmentation_categories.indexOf(key) + 1);

/** Where the backend serves a case's parts map. Cases without one get {"masks_available": false}. */
export function partsLayerUrl(apiBase: string, caseId: string): string {
	return `${apiBase}/api/get-parts-segmentations/${encodeURIComponent(caseId)}.nii.gz`;
}

/** True when a response is a NIfTI volume and not the "no masks" JSON, which would hang the volume loader. */
export function isGzipVolume(response: { ok: boolean; headers: { get(name: string): string | null } }): boolean {
	return response.ok && (response.headers.get("content-type") ?? "").includes("gzip");
}

/** The parts layer's visibility for a set of organ tick boxes: one [id, visible] pair per label it holds. */
export function partsLayerVisibility(checkState: readonly boolean[]): Array<[number, boolean]> {
	return PARTS_LAYER_IDS.map((id) => [id, !!checkState[id]]);
}
