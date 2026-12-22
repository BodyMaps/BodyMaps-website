/** Smooths one part and builds its click index away from the main thread. */
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { smooth } from "./smoothMesh";

export type PrepareRequest = { job: number; positions: Float32Array; index: Uint32Array };

self.onmessage = ({ data }: MessageEvent<PrepareRequest>) => {
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
	geometry.setIndex(new THREE.BufferAttribute(data.index, 1));
	smooth(geometry);
	const tree = MeshBVH.serialize(new MeshBVH(geometry), { cloneBuffers: false });
	const positions = geometry.getAttribute("position").array as Float32Array;
	const normals = geometry.getAttribute("normal").array as Float32Array;
	self.postMessage({ job: data.job, positions, normals, tree }, { transfer: [positions.buffer, normals.buffer] });
};
