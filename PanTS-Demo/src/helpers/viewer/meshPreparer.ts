import * as THREE from "three";
import { MeshBVH, type SerializedBVH } from "three-mesh-bvh";
import type { PrepareRequest } from "./meshPreparer.worker";

type Reply = { job: number; positions: Float32Array; normals: Float32Array; tree: SerializedBVH };

/** A small pool of workers; `prepare` smooths a geometry in place and attaches its bounds tree. */
export function createMeshPreparer(size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1))) {
	const waiting = new Map<number, (reply: Reply) => void>();
	const workers = Array.from({ length: size }, () => {
		const worker = new Worker(new URL("./meshPreparer.worker.ts", import.meta.url), { type: "module" });
		worker.onmessage = ({ data }: MessageEvent<Reply>) => {
			waiting.get(data.job)?.(data);
			waiting.delete(data.job);
		};
		return worker;
	});
	let jobs = 0;

	const prepare = (geometry: THREE.BufferGeometry) =>
		new Promise<void>((resolve) => {
			const job = jobs++;
			const positions = geometry.getAttribute("position").array as Float32Array;
			const index = new Uint32Array(geometry.index!.array);
			waiting.set(job, (reply) => {
				geometry.setAttribute("position", new THREE.BufferAttribute(reply.positions, 3));
				geometry.setAttribute("normal", new THREE.BufferAttribute(reply.normals, 3));
				geometry.boundsTree = MeshBVH.deserialize(reply.tree, geometry); // also sets the reordered index
				geometry.computeBoundingBox();
				resolve();
			});
			const request: PrepareRequest = { job, positions, index };
			workers[job % workers.length].postMessage(request, [positions.buffer, index.buffer]);
		});

	const dispose = () => {
		for (const worker of workers) worker.terminate();
		waiting.clear();
	};

	return { prepare, dispose };
}
