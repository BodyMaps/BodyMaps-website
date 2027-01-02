import { MeshoptSimplifier } from "meshoptimizer/simplifier";

export type DetailRequest = { id: number; positions: Float32Array; indices: Uint32Array; errors: number[] };
export type DetailReply = { id: number; levels: Uint32Array[] };

const post = (self as unknown as { postMessage: (reply: DetailReply, transfer: Transferable[]) => void }).postMessage.bind(self);

self.onmessage = async ({ data: { id, positions, indices, errors } }: MessageEvent<DetailRequest>) => {
	let levels: Uint32Array[] = [];
	try {
		await MeshoptSimplifier.ready;
		// Only the triangle list changes: every level draws the part's own points, no further from its surface than the error.
		levels = errors.map((error) => new Uint32Array(MeshoptSimplifier.simplify(indices, positions, 3, 0, error, ["ErrorAbsolute"])[0]));
	} catch {
		levels = [];
	}
	post({ id, levels }, levels.map((level) => level.buffer));
};
