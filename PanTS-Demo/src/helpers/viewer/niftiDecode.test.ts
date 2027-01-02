import { describe, expect, it, vi } from "vitest";

vi.mock("@cornerstonejs/core", () => ({ cache: { isCacheable: () => true, decacheIfNecessaryUntilBytesAvailable: () => {} }, Enums: { Events: {} } }));

import modalityScaleNifti from "../../../node_modules/@cornerstonejs/nifti-volume-loader/dist/esm/helpers/modalityScaleNifti.js";
import { cutSlices } from "./niftiDecode";

const stored = [
	[2, Uint8Array], [4, Int16Array], [8, Int32Array], [16, Float32Array],
	[64, Float64Array], [256, Int8Array], [512, Uint16Array], [768, Uint32Array],
] as const;

describe("cutSlices", () => {
	it("gives the values and types Cornerstone's loader gives, for every stored type and scaling", () => {
		for (const [datatypeCode, Type] of stored) {
			for (const [scl_slope, scl_inter] of [[0, 0], [1, 0], [2, 0], [0.5, 0], [1, -1024], [2, 5], [0.0305, -12.5], [-1, 3], [Number.NaN, Number.NaN]]) {
				const image = new Type([1, 2, 3, 4, 5, 100, 7, 0]).buffer as ArrayBuffer;
				const header = { datatypeCode, scl_slope, scl_inter, dims: [3, 2, 2, 2] };
				const theirs = modalityScaleNifti({ ...header }, image).scalarData;
				const ours = cutSlices(image, header);
				const label = `type ${datatypeCode}, slope ${scl_slope}, inter ${scl_inter}`;
				expect(ours.slices.map((slice) => slice.constructor.name), label).toEqual([theirs.constructor.name, theirs.constructor.name]);
				expect(ours.slices.flatMap((slice) => Array.from(slice)), label).toEqual(Array.from(theirs));
				expect([ours.min[1], ours.max[1]], label).toEqual([Math.min(...theirs.slice(4)), Math.max(...theirs.slice(4))]);
			}
		}
	});
});
