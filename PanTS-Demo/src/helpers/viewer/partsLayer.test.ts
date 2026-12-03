import { describe, expect, it } from "vitest";
import { HIDDEN_BY_DEFAULT_IDS, segmentation_categories } from "../constants";
import { isGzipVolume, PARTS_LAYER_IDS, PARTS_LAYER_KEYS, partsLayerUrl, partsLayerVisibility } from "./partsLayer";

const id = (key: string) => segmentation_categories.indexOf(key as (typeof segmentation_categories)[number]) + 1;
const response = (ok: boolean, type: string | null) => ({ ok, headers: { get: () => type } });

describe("parts layer", () => {
	it("holds the eight liver segments and the hepatic vessels, under their viewer ids", () => {
		expect(PARTS_LAYER_IDS).toEqual(PARTS_LAYER_KEYS.map(id));
		expect(PARTS_LAYER_IDS.every((value) => value > 0)).toBe(true);
		expect(new Set(PARTS_LAYER_IDS).size).toBe(9);
	});

	it("starts hidden, like the 3D meshes of the same structures", () => {
		for (const value of PARTS_LAYER_IDS) expect(HIDDEN_BY_DEFAULT_IDS.has(value)).toBe(true);
	});

	it("asks the parts route for the case", () => {
		expect(partsLayerUrl("https://api.example", "BDMAP_00000007")).toBe(
			"https://api.example/api/get-parts-segmentations/BDMAP_00000007.nii.gz",
		);
	});

	it("only accepts a gzip volume, never the no-masks JSON or an error", () => {
		expect(isGzipVolume(response(true, "application/gzip"))).toBe(true);
		expect(isGzipVolume(response(true, "application/json"))).toBe(false);
		expect(isGzipVolume(response(false, "application/gzip"))).toBe(false);
		expect(isGzipVolume(response(true, null))).toBe(false);
	});

	it("follows the organ tick boxes for its own labels only", () => {
		const state = new Array<boolean>(segmentation_categories.length + 1).fill(false);
		state[id("liver_segment_4")] = true;
		state[id("liver")] = true;
		const visibility = new Map(partsLayerVisibility(state));
		expect(visibility.get(id("liver_segment_4"))).toBe(true);
		expect(visibility.get(id("liver_segment_5"))).toBe(false);
		expect(visibility.has(id("liver"))).toBe(false);
		expect(visibility.size).toBe(9);
	});

	it("treats a short tick box array as all hidden", () => {
		expect(partsLayerVisibility([true]).every(([, visible]) => !visible)).toBe(true);
	});
});
