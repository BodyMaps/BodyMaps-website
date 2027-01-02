import { decodeNifti } from "./niftiDecode";

const scope = self as unknown as { postMessage: (message: unknown, transfer?: Transferable[]) => void };

self.onmessage = async ({ data: url }: MessageEvent<string>) => {
	try {
		const decoded = await decodeNifti(url, (loaded, total) => scope.postMessage({ loaded, total }));
		scope.postMessage({ decoded }, decoded.slices.map((slice) => slice.buffer));
	} catch (error) {
		scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
	}
};
