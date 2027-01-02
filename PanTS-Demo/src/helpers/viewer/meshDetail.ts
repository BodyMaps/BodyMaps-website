import * as THREE from "three";
import type { DetailReply, DetailRequest } from "./meshDetail.worker";

// A large case holds millions of triangles, many times more than its pane has pixels, and drawing them all on every
// turn of the view is what lags the computer. Each part gets coarser triangle lists, and each frame draws the coarsest
// one that stays within half a pixel of the true surface, so zooming in brings the full detail back.
export const DETAIL_ERRORS_MM = [0.15, 0.6];
export const PIXEL_TOLERANCE = 0.5;
// Small parts are cheap to draw as they are.
export const MIN_TRIANGLES = 2000;

type Detail = { full: THREE.BufferGeometry; levels: { error: number; geometry: THREE.BufferGeometry }[] };

/** The coarsest level whose error is within what is allowed; null for full detail. */
export function chooseLevel<T extends { error: number }>(levels: readonly T[], allowed: number): T | null {
	let chosen: T | null = null;
	for (const level of levels) if (level.error <= allowed && (!chosen || level.error > chosen.error)) chosen = level;
	return chosen;
}

const details = new WeakMap<THREE.Mesh, Detail>();
const asked = new WeakSet<THREE.Mesh>();
const waiting = new Map<number, (levels: Uint32Array[]) => void>();
const queue: { mesh: THREE.Mesh; done: () => void }[] = [];
let idle: Worker[] | null = null;
let nextId = 0;

function workers(): Worker[] {
	if (idle) return idle;
	idle = [];
	if (typeof Worker === "undefined") return idle;
	const count = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 2));
	for (let i = 0; i < count; i++) {
		const worker = new Worker(new URL("./meshDetail.worker.ts", import.meta.url), { type: "module" });
		worker.onerror = (event) => {
			// A worker that cannot start leaves its parts at full detail.
			event.preventDefault();
			queue.length = 0;
		};
		worker.onmessage = ({ data }: MessageEvent<DetailReply>) => {
			waiting.get(data.id)?.(data.levels);
			waiting.delete(data.id);
			idle?.push(worker);
			work();
			// Once nothing is left the workers are shut down, which gives back the memory they worked in.
			if (!queue.length && !waiting.size) {
				idle?.forEach((each) => each.terminate());
				idle = null;
			}
		};
		idle.push(worker);
	}
	return idle;
}

function work() {
	while (queue.length && workers().length) {
		const { mesh, done } = queue.shift()!;
		const full = mesh.geometry;
		const position = full.getAttribute("position");
		const scale = mesh.getWorldScale(new THREE.Vector3());
		const positions = new Float32Array(position.count * 3);
		for (let i = 0; i < position.count; i++) {
			positions[i * 3] = position.getX(i) * scale.x;
			positions[i * 3 + 1] = position.getY(i) * scale.y;
			positions[i * 3 + 2] = position.getZ(i) * scale.z;
		}
		const indices = new Uint32Array(full.index!.array);
		const worker = workers().pop()!;
		const id = nextId++;
		let disposed = false;
		const forget = () => { disposed = true; };
		full.addEventListener("dispose", forget);
		waiting.set(id, (levels) => {
			full.removeEventListener("dispose", forget);
			if (disposed) return;
			const built = levels.map((index, i) => {
				const geometry = new THREE.BufferGeometry();
				for (const [name, attribute] of Object.entries(full.attributes)) geometry.setAttribute(name, attribute);
				// Two bytes a corner where the part has few enough points, which halves what the level costs.
				geometry.setIndex(new THREE.BufferAttribute(position.count <= 65535 ? new Uint16Array(index) : index, 1));
				full.computeBoundingSphere();
				geometry.boundingSphere = full.boundingSphere;
				geometry.boundingBox = full.boundingBox;
				return { error: DETAIL_ERRORS_MM[i], geometry };
			});
			details.set(mesh, { full, levels: built });
			full.addEventListener("dispose", () => built.forEach(({ geometry }) => geometry.dispose()));
			done();
		});
		worker.postMessage({ id, positions, indices, errors: DETAIL_ERRORS_MM } satisfies DetailRequest, [positions.buffer, indices.buffer]);
	}
}

const center = new THREE.Vector3();

/** Call before each frame with every mesh group shown: asks for missing levels and puts the right one on each part. */
export function applyDetail(group: THREE.Object3D, camera: THREE.PerspectiveCamera, heightPx: number, done: () => void) {
	const perPixelAtOne = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / camera.zoom / Math.max(1, heightPx);
	group.traverse((child) => {
		if (!(child instanceof THREE.Mesh)) return;
		const detail = details.get(child);
		if (!detail) {
			const index = child.geometry.index;
			if (!asked.has(child) && index && index.count / 3 >= MIN_TRIANGLES) {
				asked.add(child);
				queue.push({ mesh: child, done });
			}
			return;
		}
		const sphere = detail.full.boundingSphere!;
		center.copy(sphere.center).applyMatrix4(child.matrixWorld);
		// The nearest the part comes to the camera, where a pixel covers the least.
		const distance = Math.max(camera.near, center.distanceTo(camera.position) - sphere.radius * child.matrixWorld.getMaxScaleOnAxis());
		child.geometry = chooseLevel(detail.levels, distance * perPixelAtOne * PIXEL_TOLERANCE)?.geometry ?? detail.full;
	});
	work();
}
