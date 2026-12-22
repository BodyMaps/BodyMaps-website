/** The three.js side of the focus 3D view. Materials, lights and background match the standard mesh viewer. */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { acceleratedRaycast } from "three-mesh-bvh";
import type { OrganMeshInfo } from "../../types";
import { systemOf, type DrawMode, type SystemKey } from "./anatomySystems";
import { createMeshPreparer } from "./meshPreparer";
import { disposeSceneResources } from "./meshPackLoader";

export type Part = {
	id: number;
	name: string;
	system: SystemKey;
	color: string;
	mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
	solid: THREE.MeshStandardMaterial;
	faint: THREE.MeshStandardMaterial;
	center: THREE.Vector3;
};

export type SceneState = {
	modes: Record<SystemKey, DrawMode>;
	targetId: number | null;
	focusedId: number | null;
	crosshair: [number, number, number] | null;
	spread: number;
	opacity: number;
	hidden: (id: number) => boolean;
};

/** Positions as plain floats in the scene's space (packed meshes are quantised and carry a node transform). */
function plainGeometry(source: THREE.Group): THREE.BufferGeometry | null {
	let found: THREE.Mesh | null = null;
	source.updateMatrixWorld(true);
	source.traverse((child) => {
		if (!found && child instanceof THREE.Mesh) found = child;
	});
	if (!found) return null;
	const mesh = found as THREE.Mesh;
	const from = mesh.geometry.getAttribute("position");
	const positions = new Float32Array(from.count * 3);
	for (let i = 0; i < from.count; i++) positions.set([from.getX(i), from.getY(i), from.getZ(i)], i * 3);
	let geometry = new THREE.BufferGeometry();
	geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
	if (mesh.geometry.index) geometry.setIndex(mesh.geometry.index.clone());
	geometry.applyMatrix4(mesh.matrixWorld);
	if (!geometry.index) geometry = mergeVertices(geometry);
	return geometry;
}

export function createFocusScene(host: HTMLElement) {
	const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
	renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
	renderer.toneMapping = THREE.ACESFilmicToneMapping; // what the standard viewer's canvas uses
	renderer.domElement.setAttribute("data-bodymaps-3d", "1");
	host.append(renderer.domElement);

	const scene = new THREE.Scene();
	scene.background = new THREE.Color("#050505");
	const sun = new THREE.DirectionalLight("#ffffff", 1.2);
	sun.position.set(300, 500, 300);
	scene.add(new THREE.AmbientLight("#ffffff", 0.7), sun);

	const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
	const controls = new OrbitControls(camera, renderer.domElement);

	// The same white crosshair as the standard viewer: three lines through the point shown in the slices.
	const cross = new THREE.LineSegments(
		new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(18), 3)),
		new THREE.LineBasicMaterial({ color: "white", depthTest: false, depthWrite: false, transparent: true }),
	);
	cross.renderOrder = 999;
	cross.frustumCulled = false;
	cross.visible = false;
	scene.add(cross);

	const parts = new Map<number, Part>();
	const middle = new THREE.Vector3();
	let dirty = true;
	let framed = false;

	const preparer = createMeshPreparer();
	let disposed = false;

	const add = async (organ: OrganMeshInfo, source: THREE.Group, color: string): Promise<Part | null> => {
		const geometry = plainGeometry(source);
		disposeSceneResources(source);
		if (!geometry) return null;
		await preparer.prepare(geometry); // smoothing and the click index, off the page's main thread
		if (disposed) return null;
		const system = systemOf(organ.name).key;
		const solid = new THREE.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0, side: THREE.DoubleSide });
		if (system === "tumour") {
			solid.emissive.set(color);
			solid.emissiveIntensity = 0.35;
		}
		// Surroundings keep their shape but give up their colour, or a hundred see-through parts turn to mud.
		// Organs keep a little of theirs, to stay readable around what they contain.
		const faint = new THREE.MeshStandardMaterial({
			color: system === "organs" ? color : "#9aa0aa",
			roughness: 0.75,
			metalness: 0,
			transparent: true,
			depthWrite: false,
			opacity: system === "organs" ? 0.2 : 0.045,
		});
		const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>(geometry, solid);
		mesh.raycast = acceleratedRaycast;
		scene.add(mesh);
		const part: Part = {
			id: organ.id, name: organ.name, system, color, mesh, solid, faint,
			center: geometry.boundingBox!.getCenter(new THREE.Vector3()),
		};
		parts.set(organ.id, part);
		return part;
	};

	const update = (next: SceneState) => {
		const bounds = new THREE.Box3();
		for (const part of parts.values()) bounds.union(part.mesh.geometry.boundingBox!);
		bounds.getCenter(middle);
		for (const part of parts.values()) {
			const mode = next.modes[part.system];
			part.mesh.visible = mode !== "off" && !next.hidden(part.id);
			part.mesh.material = part.id === next.targetId || mode === "solid" ? part.solid : part.faint;
			part.mesh.position.copy(part.center).sub(middle).multiplyScalar(next.spread * 1.6);
			const transparent = next.opacity < 1;
			if (part.solid.transparent !== transparent) {
				part.solid.transparent = transparent;
				part.solid.needsUpdate = true;
			}
			part.solid.opacity = next.opacity;
		}
		cross.visible = !!next.crosshair && parts.size > 0;
		if (next.crosshair) {
			const [x, y, z] = next.crosshair;
			const { min, max } = bounds;
			const reach = 50;
			const line = cross.geometry.getAttribute("position") as THREE.BufferAttribute;
			line.array.set([
				min.x - reach, y, z, max.x + reach, y, z,
				x, min.y - reach, z, x, max.y + reach, z,
				x, y, min.z - reach, x, y, max.z + reach,
			]);
			line.needsUpdate = true;
		}
		if (!framed && parts.size) {
			// the standard viewer's opening angle, far enough back to fit the body
			const size = bounds.getSize(new THREE.Vector3()).length();
			controls.target.copy(middle);
			camera.position.set(0, 250, 650).normalize().multiplyScalar(size * 1.25).add(middle);
			framed = true;
		}
		dirty = true;
	};

	const resize = () => {
		const width = Math.max(1, host.clientWidth);
		const height = Math.max(1, host.clientHeight);
		renderer.setSize(width, height);
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
		dirty = true;
	};
	const observer = new ResizeObserver(resize);
	observer.observe(host);
	resize();
	controls.addEventListener("change", () => { dirty = true; });

	renderer.setAnimationLoop(() => {
		controls.update();
		if (!dirty) return; // a still picture costs nothing
		dirty = false;
		renderer.render(scene, camera);
	});

	const raycaster = new THREE.Raycaster();
	const pointer = new THREE.Vector2();
	/** The part under the cursor; a solid part wins over the glass in front of it. */
	const pick = (event: { clientX: number; clientY: number }): Part | null => {
		const rect = renderer.domElement.getBoundingClientRect();
		pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
		raycaster.setFromCamera(pointer, camera);
		const all = [...parts.values()].filter((part) => part.mesh.visible);
		const hits = raycaster.intersectObjects(all.map((part) => part.mesh), false);
		const byMesh = new Map(all.map((part) => [part.mesh as THREE.Object3D, part]));
		const solid = hits.find((hit) => {
			const part = byMesh.get(hit.object)!;
			return part.mesh.material === part.solid;
		});
		const hit = solid ?? hits[0];
		return hit ? byMesh.get(hit.object)! : null;
	};

	const dispose = () => {
		disposed = true;
		preparer.dispose();
		renderer.setAnimationLoop(null);
		observer.disconnect();
		controls.dispose();
		for (const part of parts.values()) {
			part.mesh.geometry.dispose();
			part.solid.dispose();
			part.faint.dispose();
		}
		cross.geometry.dispose();
		cross.material.dispose();
		parts.clear();
		renderer.dispose();
		renderer.forceContextLoss();
		renderer.domElement.remove();
	};

	return { add, update, pick, dispose, parts, canvas: renderer.domElement };
}

export type FocusScene = ReturnType<typeof createFocusScene>;
