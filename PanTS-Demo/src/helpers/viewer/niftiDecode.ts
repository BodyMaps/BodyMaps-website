import * as NiftiReader from "nifti-reader-js";

// Downloads a .nii or .nii.gz and cuts it into slices. It runs in a worker, so the page stays responsive and the scan
// and its mask are unpacked at the same time. The numbers are the same as Cornerstone's loader gives.
export type Scalars = Uint8Array | Int8Array | Int16Array | Uint16Array | Float32Array | Float64Array;
export type Decoded = { slices: Scalars[]; min: number[]; max: number[] };

type Reader = { new (buffer: ArrayBufferLike, offset: number, length: number): ArrayLike<number>; BYTES_PER_ELEMENT: number };
type Writer = new (length: number) => Scalars;

// The type each stored type is shown as, following @cornerstonejs/nifti-volume-loader's modalityScaleNifti.
function types(datatype: number, fraction: boolean, negative: boolean): [Reader, Writer] {
	switch (datatype) {
		case 2: return [Uint8Array, fraction ? Float32Array : negative ? Int16Array : Uint8Array];
		case 4: return [Int16Array, fraction ? Float32Array : Int16Array];
		case 8: return [Int32Array, Float32Array];
		case 16: return [Float32Array, Float32Array];
		case 64: return [Float64Array, Float64Array];
		case 256: return [Int8Array, fraction ? Float32Array : Int16Array];
		case 512: return [Uint16Array, fraction || negative ? Float32Array : Uint16Array];
		case 768: return [Uint32Array, Float32Array];
		default: throw new Error(`NIFTI datatypeCode ${datatype} is not yet supported`);
	}
}

export function cutSlices(image: ArrayBuffer, header: { datatypeCode: number; scl_slope: number; scl_inter: number; dims: number[] }, onSlices?: (voxels: number, prepared: number) => void): Decoded {
	const slope = header.scl_slope || 1;
	const inter = header.scl_inter || 0;
	const [Source, Target] = types(header.datatypeCode, inter % 1 !== 0 || slope % 1 !== 0, inter < 0 || slope < 0);
	// Cornerstone rescales only when both differ from doing nothing.
	const rescale = slope !== 1 && inter !== 0;
	const count = header.dims[1] * header.dims[2];
	const total = Math.floor(image.byteLength / Source.BYTES_PER_ELEMENT / count);
	const decoded: Decoded = { slices: [], min: [], max: [] };
	for (let z = 0; z < total; z++) {
		if (z % 32 === 0) onSlices?.(count * total, z / total);
		const source = new Source(image, z * count * Source.BYTES_PER_ELEMENT, count);
		const slice = new Target(count);
		slice.set(source);
		if (rescale) for (let i = 0; i < count; i++) slice[i] = slice[i] * slope + inter;
		let min = slice[0];
		let max = slice[0];
		for (let i = 1; i < count; i++) {
			const value = slice[i];
			if (value < min) min = value;
			if (value > max) max = value;
		}
		decoded.slices.push(slice);
		decoded.min.push(min);
		decoded.max.push(max);
	}
	onSlices?.(count * total, 1);
	return decoded;
}

async function download(url: string, onProgress: (loaded: number, total: number) => void): Promise<ArrayBuffer> {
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
		onProgress(loaded, total);
		controller.enqueue(next.value);
	}
	const body = gzipped ? counted.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>) : counted;
	return new Response(body).arrayBuffer();
}

export async function decodeNifti(url: string, onProgress: (loaded: number, total: number) => void, onSlices?: (voxels: number, prepared: number) => void): Promise<Decoded> {
	const buffer = await download(url, onProgress);
	if (!NiftiReader.isNIFTI(buffer)) throw new Error("The provided buffer is not a valid NIFTI file.");
	const header = NiftiReader.readHeader(buffer)!;
	return cutSlices(NiftiReader.readImage(header, buffer) as ArrayBuffer, header, onSlices);
}
