/** The three.js side of the focus 3D view: materials, smoothing, the see-through window and rendering. */
import { N8AOPass } from "n8ao";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { SMAAPass } from "three/examples/jsm/postprocessing/SMAAPass.js";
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
	mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
	solid: THREE.MeshPhysicalMaterial; // the target itself: never opened
	open: THREE.MeshPhysicalMaterial; // the same look, but opens in front of the target
	glass: THREE.ShaderMaterial;
	center: THREE.Vector3;
};

export type SceneState = {
	modes: Record<SystemKey, DrawMode>;
	targetId: number | null;
	focusedId: number | null;
	window: boolean;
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
	const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
	renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.domElement.setAttribute("data-bodymaps-3d", "1");
	host.append(renderer.domElement);

	const scene = new THREE.Scene();
	scene.background = new THREE.Color("#0d1118");
	const pmrem = new THREE.PMREMGenerator(renderer);
	const environment = pmrem.fromScene(new RoomEnvironment(), 0.04);
	scene.environment = environment.texture;
	scene.environmentIntensity = 0.55;
	const sun = new THREE.DirectionalLight("#fff2e0", 2.2);
	sun.position.set(-1, 1, -1.4);
	const back = new THREE.DirectionalLight("#7fa8ff", 1.6);
	back.position.set(1, 0.3, 1);
	scene.add(sun, back);

	const camera = new THREE.PerspectiveCamera(32, 1, 1, 8000);
	const controls = new OrbitControls(camera, renderer.domElement);
	controls.enableDamping = true;

	const composer = new EffectComposer(renderer);
	// Soft shadow where parts meet, which shows what is in front of what.
	const occlusion = new N8AOPass(scene, camera, 1, 1);
	Object.assign(occlusion.configuration, { aoRadius: 22, distanceFalloff: 1, intensity: 3.2, gammaCorrection: false, halfRes: true });
	const output = new OutputPass();
	const antialias = new SMAAPass();
	composer.addPass(occlusion);
	composer.addPass(output);
	composer.addPass(antialias);

	// The see-through window: inside a circle round the target, tissue in front of it keeps only its outline.
	const win = { uCentre: { value: new THREE.Vector2() }, uRadius: { value: 0 }, uDepth: { value: 0 } };
	const glassStrength = { value: 0.26 };

	const glassMaterial = (color: THREE.Color) =>
		new THREE.ShaderMaterial({
			transparent: true,
			depthWrite: false,
			uniforms: { color: { value: color }, strength: glassStrength },
			vertexShader: `varying vec3 n; varying vec3 v;
				void main() { vec4 p = modelViewMatrix * vec4(position, 1.0); n = normalize(normalMatrix * normal); v = -p.xyz; gl_Position = projectionMatrix * p; }`,
			fragmentShader: `uniform vec3 color; uniform float strength; varying vec3 n; varying vec3 v;
				void main() { float edge = pow(1.0 - abs(dot(normalize(n), normalize(v))), 3.2);
					gl_FragColor = vec4(color * (0.55 + 0.7 * edge), (0.02 + 0.75 * edge) * strength); }`,
		});

	const windowed = (material: THREE.MeshPhysicalMaterial) => {
		material.onBeforeCompile = (shader) => {
			Object.assign(shader.uniforms, win);
			shader.fragmentShader =
				"uniform vec2 uCentre; uniform float uRadius; uniform float uDepth;\n" +
				shader.fragmentShader.replace(
					"#include <normal_fragment_maps>",
					`#include <normal_fragment_maps>
					if (uRadius > 0.0 && vViewPosition.z < uDepth) {
						float inside = 1.0 - smoothstep(uRadius * 0.82, uRadius, length(gl_FragCoord.xy - uCentre));
						float edge = 1.0 - abs(dot(normalize(normal), normalize(vViewPosition)));
						float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
						if (noise < inside && edge < 0.86) discard;
					}`,
				);
		};
		material.customProgramCacheKey = () => "focus-window";
		return material;
	};

	const parts = new Map<number, Part>();
	const middle = new THREE.Vector3();
	let state: SceneState | null = null;
	let dirty = true;
	let framed = false;

	const preparer = createMeshPreparer();
	let disposed = false;

	const add = async (organ: OrganMeshInfo, source: THREE.Group): Promise<Part | null> => {
		const geometry = plainGeometry(source);
		disposeSceneResources(source);
		if (!geometry) return null;
		await preparer.prepare(geometry); // smoothing and the click index, off the page's main thread
		if (disposed) return null;
		const system = systemOf(organ.name);
		const color = new THREE.Color(system.color);
		if (system.key !== "tumour") color.offsetHSL(0, 0, (((organ.id * 37) % 11) - 5) / 100); // tell neighbours apart
		const solid = new THREE.MeshPhysicalMaterial({ color, roughness: 0.48, clearcoat: 0.35, clearcoatRoughness: 0.4, side: THREE.DoubleSide });
		if (system.key === "tumour") {
			solid.emissive.set("#b8c400");
			solid.emissiveIntensity = 0.9;
		}
		const open = windowed(solid.clone());
		const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(geometry, open);
		mesh.raycast = acceleratedRaycast;
		scene.add(mesh);
		const part: Part = {
			id: organ.id, name: organ.name, system: system.key, mesh, solid, open, glass: glassMaterial(color),
			center: geometry.boundingBox!.getCenter(new THREE.Vector3()),
		};
		parts.set(organ.id, part);
		return part;
	};

	const update = (next: SceneState) => {
		state = next;
		const bounds = new THREE.Box3();
		for (const part of parts.values()) bounds.union(part.mesh.geometry.boundingBox!);
		bounds.getCenter(middle);
		for (const part of parts.values()) {
			const mode = next.modes[part.system];
			part.mesh.visible = mode !== "off" && !next.hidden(part.id);
			part.mesh.material = part.id === next.targetId ? part.solid : mode === "glass" ? part.glass : part.open;
			part.mesh.renderOrder = part.mesh.material === part.glass ? 5 : 0;
			part.mesh.position.copy(part.center).sub(middle).multiplyScalar(next.spread * 1.6);
			for (const material of [part.solid, part.open]) {
				const transparent = next.opacity < 1;
				if (material.transparent !== transparent) {
					material.transparent = transparent;
					material.needsUpdate = true;
				}
				material.opacity = next.opacity;
			}
		}
		if (!framed && parts.size) {
			// front, a little to one side
			const size = bounds.getSize(new THREE.Vector3()).length();
			controls.target.copy(middle);
			camera.position.set(middle.x - size * 0.38, middle.y + size * 0.3, middle.z - size * 1.35);
			framed = true;
		}
		dirty = true;
	};

	const sphere = new THREE.Sphere();
	const projected = new THREE.Vector3();
	const placeWindow = () => {
		const goal = state?.targetId == null ? undefined : parts.get(state.targetId);
		if (!goal || !state?.window || !goal.mesh.visible) {
			win.uRadius.value = 0;
			return;
		}
		goal.mesh.geometry.boundingBox!.getBoundingSphere(sphere);
		sphere.center.add(goal.mesh.position);
		const depth = -projected.copy(sphere.center).applyMatrix4(camera.matrixWorldInverse).z;
		const height = renderer.domElement.height;
		const scale = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * depth);
		projected.copy(sphere.center).project(camera);
		win.uCentre.value.set(((projected.x + 1) / 2) * renderer.domElement.width, ((projected.y + 1) / 2) * height);
		win.uRadius.value = sphere.radius * scale * 0.95 + 12;
		win.uDepth.value = depth - sphere.radius * 0.35;
	};

	const resize = () => {
		const width = Math.max(1, host.clientWidth);
		const height = Math.max(1, host.clientHeight);
		renderer.setSize(width, height);
		composer.setPixelRatio(renderer.getPixelRatio());
		composer.setSize(width, height);
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
		dirty = true;
	};
	const observer = new ResizeObserver(resize);
	observer.observe(host);
	resize();
	let moving = false;
	controls.addEventListener("change", () => { dirty = true; });
	controls.addEventListener("start", () => { moving = true; });
	controls.addEventListener("end", () => { moving = false; dirty = true; });

	renderer.setAnimationLoop(() => {
		controls.update();
		if (!dirty) return; // a still picture costs nothing
		dirty = false;
		camera.updateMatrixWorld();
		placeWindow();
		// Soft shadows and smoothing of edges cost too much per frame while turning; they return when it stops.
		if (moving) renderer.render(scene, camera);
		else composer.render();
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
			return part.mesh.material !== part.glass;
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
			part.open.dispose();
			part.glass.dispose();
		}
		parts.clear();
		environment.dispose();
		pmrem.dispose();
		composer.dispose();
		renderer.dispose();
		renderer.forceContextLoss();
		renderer.domElement.remove();
	};

	return { add, update, pick, dispose, parts, canvas: renderer.domElement };
}

export type FocusScene = ReturnType<typeof createFocusScene>;
