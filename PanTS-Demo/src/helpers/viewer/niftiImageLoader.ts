import { eventTarget, metaData, triggerEvent, utilities, Enums as CoreEnums, type Types } from "@cornerstonejs/core";
import { Enums, helpers } from "@cornerstonejs/nifti-volume-loader";
import * as NiftiReader from "nifti-reader-js";

// Cornerstone's own loader unpacks each .nii.gz in JavaScript on the main thread, which froze the page for seconds
// on a large scan. This one hands the unpacking to the browser (DecompressionStream), which is several times faster
// and runs off the main thread; everything after that (scaling, slicing) gives the same numbers as before.
type Scalars = ReturnType<typeof helpers.modalityScaleNifti>["scalarData"];

// One unpacked copy per file, shared by all its slices. Once every slice has been cut, nothing reads it again, so it
// is released. A slice dropped from the cache later simply fetches the file again.
const files = new Map<string, Promise<Scalars>>();
const sliceCounts = new Map<string, number>();
const slicesMade = new Map<string, Set<string>>();

const urlOf = (imageId: string) => imageId.substring("nifti:".length).split("?frame=")[0];

/** Record how many slices each file has; call with the ids from createNiftiImageIdsAndCacheMetadata. */
export function rememberSliceCount(imageIds: readonly string[]) {
	if (!imageIds?.length) return;
	sliceCounts.set(urlOf(imageIds[0]), imageIds.length);
	slicesMade.delete(urlOf(imageIds[0]));
}

async function download(url: string): Promise<ArrayBuffer> {
	const response = await fetch(url);
	if (!response.ok || !response.body) throw new Error(`HTTP error! status: ${response.status}`);
	const total = Number(response.headers.get("Content-Length")) || 0;
	let loaded = 0;
	let gzipped: boolean | undefined;
	const reader = response.body.getReader();
	const first = await reader.read();
	const counted = new ReadableStream<Uint8Array>({
		start(controller) { push(controller, first); },
		async pull(controller) { push(controller, await reader.read()); },
		cancel(reason) { return reader.cancel(reason); },
	});
	function push(controller: ReadableStreamDefaultController<Uint8Array>, next: ReadableStreamReadResult<Uint8Array>) {
		if (next.done) return controller.close();
		gzipped ??= next.value[0] === 0x1f && next.value[1] === 0x8b;
		loaded += next.value.length;
		triggerEvent(eventTarget, Enums.Events.NIFTI_VOLUME_PROGRESS, { data: { url, loaded, total } });
		controller.enqueue(next.value);
	}
	const body = gzipped ? counted.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>) : counted;
	return new Response(body).arrayBuffer();
}

async function read(url: string): Promise<Scalars> {
	const buffer = await download(url);
	if (!NiftiReader.isNIFTI(buffer)) throw new Error("The provided buffer is not a valid NIFTI file.");
	const header = NiftiReader.readHeader(buffer)!;
	return helpers.modalityScaleNifti(header, NiftiReader.readImage(header, buffer)).scalarData;
}

function createSlice(imageId: string, data: Scalars) {
	const plane = metaData.get(CoreEnums.MetadataModules.IMAGE_PLANE, imageId);
	const pixel = metaData.get(CoreEnums.MetadataModules.IMAGE_PIXEL, imageId);
	const { rows, columns } = plane;
	const count = rows * columns;
	const offset = count * Number(imageId.split("?frame=")[1]);
	const pixels = new (data.constructor as new (length: number) => Scalars)(count);
	pixels.set(data.subarray(offset, offset + count));
	const voxelManager = utilities.VoxelManager.createImageVoxelManager({
		width: columns, height: rows, numberOfComponents: 1, scalarData: pixels,
	});
	let min = pixels[0];
	let max = pixels[0];
	for (let i = 1; i < pixels.length; i++) {
		const value = pixels[i];
		if (value < min) min = value;
		if (value > max) max = value;
	}
	return {
		imageId,
		dataType: data.constructor.name,
		columnPixelSpacing: plane.columnPixelSpacing,
		columns: plane.columns,
		height: plane.rows,
		invert: pixel.photometricInterpretation === "MONOCHROME1",
		rowPixelSpacing: plane.rowPixelSpacing,
		rows: plane.rows,
		sizeInBytes: rows * columns * data.BYTES_PER_ELEMENT,
		width: plane.columns,
		getPixelData: () => voxelManager.getScalarData(),
		getCanvas: undefined,
		numberOfComponents: undefined,
		voxelManager,
		minPixelValue: min,
		maxPixelValue: max,
	};
}

export function niftiImageLoader(imageId: string) {
	const url = urlOf(imageId);
	let file = files.get(url);
	if (!file) {
		file = read(url);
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
