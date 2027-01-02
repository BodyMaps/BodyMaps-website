import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";

const progress = vi.fn();
vi.mock("@cornerstonejs/core", () => ({
	eventTarget: {},
	triggerEvent: (_target: unknown, _name: string, detail: unknown) => progress(detail),
	metaData: { get: () => ({ rows: 2, columns: 2 }) },
	utilities: { VoxelManager: { createImageVoxelManager: ({ scalarData }: { scalarData: Int16Array }) => ({ getScalarData: () => scalarData }) } },
	Enums: { MetadataModules: {} },
}));
vi.mock("@cornerstonejs/nifti-volume-loader", () => ({
	Enums: { Events: { NIFTI_VOLUME_PROGRESS: "progress" } },
	helpers: { modalityScaleNifti: (_header: unknown, image: ArrayBuffer) => ({ scalarData: new Int16Array(image) }) },
}));
vi.mock("nifti-reader-js", () => ({
	isNIFTI: (buffer: ArrayBuffer) => buffer.byteLength === 16,
	readHeader: () => ({}),
	readImage: (_header: unknown, buffer: ArrayBuffer) => buffer,
}));

import { niftiImageLoader, rememberSliceCount } from "./niftiImageLoader";

const raw = new Uint8Array(new Int16Array([1, 2, 3, 4, 5, -6, 7, 8]).buffer);
const ids = (file: string) => [0, 1].map((i) => `nifti:${file}?frame=${i}`);
const respond = vi.fn();
const answer = (body: Uint8Array) => () => Promise.resolve(new Response(body, { headers: { "Content-Length": String(body.length) } }));

describe("niftiImageLoader", () => {
	beforeEach(() => {
		progress.mockClear();
		respond.mockReset().mockImplementation(answer(new Uint8Array(gzipSync(raw))));
		vi.stubGlobal("fetch", respond);
	});

	it("unpacks a gzipped file once and cuts every slice from it", async () => {
		const slices = ids("/a.nii.gz");
		rememberSliceCount(slices);
		const [first, second] = await Promise.all(slices.map((id) => niftiImageLoader(id).promise));
		expect(Array.from(first.getPixelData() as Int16Array)).toEqual([1, 2, 3, 4]);
		expect(Array.from(second.getPixelData() as Int16Array)).toEqual([5, -6, 7, 8]);
		expect([second.minPixelValue, second.maxPixelValue]).toEqual([-6, 8]);
		expect(respond).toHaveBeenCalledTimes(1);
		expect(progress).toHaveBeenCalled();
	});

	it("reads a file that is not gzipped", async () => {
		respond.mockImplementation(answer(raw));
		const slice = await niftiImageLoader(ids("/plain.nii")[1]).promise;
		expect(Array.from(slice.getPixelData() as Int16Array)).toEqual([5, -6, 7, 8]);
	});

	it("releases the unpacked file only after the last slice", async () => {
		const slices = ids("/b.nii.gz");
		rememberSliceCount(slices);
		await niftiImageLoader(slices[0]).promise;
		await niftiImageLoader(slices[0]).promise;
		expect(respond).toHaveBeenCalledTimes(1);
		await niftiImageLoader(slices[1]).promise;
		await niftiImageLoader(slices[1]).promise; // dropped from the cache later: fetched again
		expect(respond).toHaveBeenCalledTimes(2);
	});

	it("retries a download that failed", async () => {
		respond.mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 500 })));
		const id = ids("/c.nii.gz")[0];
		rememberSliceCount(ids("/c.nii.gz"));
		await expect(niftiImageLoader(id).promise).rejects.toThrow("500");
		await expect(niftiImageLoader(id).promise).resolves.toBeTruthy();
	});
});
