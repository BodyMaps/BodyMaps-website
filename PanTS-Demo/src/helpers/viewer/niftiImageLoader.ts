import { eventTarget, metaData, triggerEvent, utilities, Enums as CoreEnums, type Types } from "@cornerstonejs/core";
import { Enums } from "@cornerstonejs/nifti-volume-loader";
import { decodeNifti, type Decoded } from "./niftiDecode";
import { reportFile } from "./loadProgress";

// Cornerstone's own loader unpacks each .nii.gz in JavaScript on the main thread, which froze the page for seconds
// on a large scan. This one hands the download, unpacking and slicing to a worker (niftiDecode), so the page stays
// responsive and the scan and its mask are prepared side by side.

// One set of slices per file. Once every slice has been handed to Cornerstone, its own cache holds them and this one is
// released. A slice dropped from that cache later simply fetches the file again.
const files = new Map<string, Promise<Decoded>>();
const sliceCounts = new Map<string, number>();
const slicesMade = new Map<string, Set<string>>();

const urlOf = (imageId: string) => imageId.substring("nifti:".length).split("?frame=")[0];

/** Record how many slices each file has; call with the ids from createNiftiImageIdsAndCacheMetadata. */
export function rememberSliceCount(imageIds: readonly string[]) {
	if (!imageIds?.length) return;
	sliceCounts.set(urlOf(imageIds[0]), imageIds.length);
	slicesMade.delete(urlOf(imageIds[0]));
}

function read(url: string, imageId: string): Promise<Decoded> {
	// The size is known from the header before the download starts, so the progress bar counts it from the beginning.
	const plane = metaData.get(CoreEnums.MetadataModules.IMAGE_PLANE, imageId);
	const voxels = (sliceCounts.get(url) ?? 0) * (plane?.rows ?? 0) * (plane?.columns ?? 0);
	if (voxels) reportFile(url, { voxels });
	const report = (loaded: number, total: number) => {
		reportFile(url, { loaded, total });
		triggerEvent(eventTarget, Enums.Events.NIFTI_VOLUME_PROGRESS, { data: { url, loaded, total } });
	};
	const sliced = (voxels: number, prepared: number) => reportFile(url, { voxels, prepared });
	// Without workers, or if the worker cannot start, the same work is done here.
	if (typeof Worker === "undefined") return decodeNifti(url, report, sliced);
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL("./niftiDecode.worker.ts", import.meta.url), { type: "module" });
		const finish = () => worker.terminate();
		worker.onmessage = ({ data }) => {
			// A short pause lets the progress bar start its last stretch before the drawing takes over the page.
			if (data.decoded) { finish(); setTimeout(() => resolve(data.decoded), 60); }
			else if (data.error) { finish(); reject(new Error(data.error)); }
			else if (data.voxels) sliced(data.voxels, data.prepared);
			else report(data.loaded, data.total);
		};
		worker.onerror = (event) => {
			event.preventDefault();
			finish();
			decodeNifti(url, report, sliced).then(resolve, reject);
		};
		worker.postMessage(url);
	});
}

function createSlice(imageId: string, data: Decoded) {
	const plane = metaData.get(CoreEnums.MetadataModules.IMAGE_PLANE, imageId);
	const pixel = metaData.get(CoreEnums.MetadataModules.IMAGE_PIXEL, imageId);
	const { rows, columns } = plane;
	const frame = Number(imageId.split("?frame=")[1]);
	const pixels = data.slices[frame];
	const voxelManager = utilities.VoxelManager.createImageVoxelManager({
		width: columns, height: rows, numberOfComponents: 1, scalarData: pixels,
	});
	return {
		imageId,
		dataType: pixels.constructor.name,
		columnPixelSpacing: plane.columnPixelSpacing,
		columns: plane.columns,
		height: plane.rows,
		invert: pixel.photometricInterpretation === "MONOCHROME1",
		rowPixelSpacing: plane.rowPixelSpacing,
		rows: plane.rows,
		sizeInBytes: rows * columns * pixels.BYTES_PER_ELEMENT,
		width: plane.columns,
		getPixelData: () => voxelManager.getScalarData(),
		getCanvas: undefined,
		numberOfComponents: undefined,
		voxelManager,
		minPixelValue: data.min[frame],
		maxPixelValue: data.max[frame],
	};
}

export function niftiImageLoader(imageId: string) {
	const url = urlOf(imageId);
	let file = files.get(url);
	if (!file) {
		file = read(url, imageId);
		files.set(url, file);
		// A failed download is forgotten, so that asking again retries it.
		void file.catch(() => files.delete(url));
	}
	const promise = file.then((data) => createSlice(imageId, data) as unknown as Types.IImage);
	void promise.then(() => {
		const made = slicesMade.get(url) ?? new Set<string>();
		slicesMade.set(url, made.add(imageId));
		// Only after the last slice, so that no slice still to be cut needs a second download.
		if (made.size === sliceCounts.get(url)) {
			slicesMade.delete(url);
			files.delete(url);
		}
	}, () => {});
	return { promise, cancelFn: undefined, decache: () => { files.delete(url); } };
}
