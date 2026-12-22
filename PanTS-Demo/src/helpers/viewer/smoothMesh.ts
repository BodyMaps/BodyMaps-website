import type * as THREE from "three";

/** Takes the voxel staircase off without shrinking the shape (Taubin smoothing). Display only. */
export function smooth(geometry: THREE.BufferGeometry, rounds = 4) {
	const pos = geometry.getAttribute("position").array as Float32Array;
	const index = geometry.index!.array;
	const count = pos.length / 3;
	const sum = new Float32Array(count * 3);
	const degree = new Float32Array(count);
	for (let step = 0; step < rounds * 2; step++) {
		const weight = step % 2 ? -0.53 : 0.5;
		sum.fill(0);
		degree.fill(0);
		for (let t = 0; t < index.length; t += 3) {
			for (let edge = 0; edge < 3; edge++) {
				const a = index[t + edge];
				const b = index[t + ((edge + 1) % 3)];
				for (let c = 0; c < 3; c++) {
					sum[a * 3 + c] += pos[b * 3 + c];
					sum[b * 3 + c] += pos[a * 3 + c];
				}
				degree[a]++;
				degree[b]++;
			}
		}
		for (let i = 0; i < count; i++) {
			if (!degree[i]) continue;
			for (let c = 0; c < 3; c++) pos[i * 3 + c] += weight * (sum[i * 3 + c] / degree[i] - pos[i * 3 + c]);
		}
	}
	geometry.computeVertexNormals();
}
