import { beforeEach, describe, expect, it, vi } from "vitest";

const decache = vi.fn();
let failing = "";
vi.mock("@cornerstonejs/nifti-volume-loader", () => ({
	cornerstoneNiftiImageLoader: (imageId: string) => ({
		promise: imageId === failing ? Promise.reject(new Error("no")) : Promise.resolve({ imageId }),
		decache,
	}),
}));

import { niftiImageLoader, rememberSliceCount } from "./niftiImageLoader";

const ids = (file: string, count: number) => Array.from({ length: count }, (_, i) => `nifti:${file}?frame=${i}`);
const load = async (list: string[]) => { await Promise.allSettled(list.map((id) => niftiImageLoader(id).promise)); await Promise.resolve(); };

describe("niftiImageLoader", () => {
	beforeEach(() => { decache.mockClear(); failing = ""; });

	it("releases the unpacked file only once every slice has been cut from it", async () => {
		const slices = ids("/ct.nii.gz", 4);
		rememberSliceCount(slices);
		await load(slices.slice(0, 3));
		expect(decache).not.toHaveBeenCalled();
		await load([slices[0]]); // asking twice is not a new slice
		expect(decache).not.toHaveBeenCalled();
		await load([slices[3]]);
		expect(decache).toHaveBeenCalledTimes(1);
	});

	it("keeps the file when a slice failed, and when the slice count is unknown", async () => {
		const slices = ids("/mask.nii.gz", 2);
		rememberSliceCount(slices);
		failing = slices[1];
		await load(slices);
		await load(ids("/other.nii.gz", 2));
		expect(decache).not.toHaveBeenCalled();
	});
});
