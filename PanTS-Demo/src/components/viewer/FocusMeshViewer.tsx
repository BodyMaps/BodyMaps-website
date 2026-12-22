/**
 * Opt-in 3D view (?view3d=new) for scans with very many structures. Every part is loaded and shown; what you are
 * studying is solid and its surroundings are see-through. Styled like the standard mesh viewer.
 */
import type { Color } from "@cornerstonejs/core/types";
import { useEffect, useMemo, useRef, useState } from "react";
import { segmentation_category_colors } from "../../helpers/constants";
import { cornerstoneLpsMmToThree, type Vec3 } from "../../helpers/utils";
import { modesFor, type SystemKey, type ViewName } from "../../helpers/viewer/anatomySystems";
import { createFocusScene, type FocusScene } from "../../helpers/viewer/focusScene";
import { parseGlbArrayBuffer, streamMeshPack } from "../../helpers/viewer/meshPackLoader";
import type { MeshManifest, OrganMeshInfo } from "../../types";
import { rgbToHex } from "./OrganMesh";
import "./FocusMeshViewer.css";

type Props = {
	caseId: string;
	checkState: boolean[];
	opacity: number;
	loadManifest: (caseId: string) => Promise<MeshManifest>;
	crosshairMm: Vec3 | null;
	labelColorMap?: { [key: number]: Color };
};

type Listed = { id: number; system: SystemKey };

const VIEWS: { key: ViewName; label: string }[] = [
	{ key: "tumour", label: "Tumour" },
	{ key: "organs", label: "Organs" },
	{ key: "all", label: "All" },
];

export default function FocusMeshViewer({ caseId, checkState, opacity, loadManifest, crosshairMm, labelColorMap }: Props) {
	const hostRef = useRef<HTMLDivElement>(null);
	const sceneRef = useRef<FocusScene | null>(null);
	const [total, setTotal] = useState(0);
	const [listed, setListed] = useState<Listed[]>([]);
	const [failed, setFailed] = useState(false);
	const [view, setView] = useState<ViewName>("tumour");
	const [focusedId, setFocusedId] = useState<number | null>(null);
	const [center, setCenter] = useState<Vec3 | null>(null);
	const colorsRef = useRef(labelColorMap);
	colorsRef.current = labelColorMap;
	const [tip, setTip] = useState<{ name: string; x: number; y: number } | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const controller = new AbortController();
		let scene: FocusScene;
		try {
			scene = createFocusScene(host);
		} catch (error) {
			console.error("Failed to start the 3D view", error);
			setFailed(true);
			return;
		}
		sceneRef.current = scene;
		setListed([]);
		setFocusedId(null);
		let pending: Listed[] = [];
		let timer: ReturnType<typeof setTimeout> | null = null;
		const flush = () => {
			timer = null;
			if (controller.signal.aborted || !pending.length) return;
			const batch = pending;
			pending = [];
			setListed((current) => [...current, ...batch]);
		};
		const adding: Promise<void>[] = [];
		const add = (organ: OrganMeshInfo, group: Parameters<FocusScene["add"]>[1]) => {
			if (controller.signal.aborted) return;
			// the same colour this part has in the slices and the standard viewer
			const rgba = colorsRef.current?.[organ.id] ?? segmentation_category_colors[organ.id] ?? [200, 200, 200, 255];
			adding.push(scene.add(organ, group, rgbToHex(...(rgba as [number, number, number, number]))).then((part) => {
				if (!part || controller.signal.aborted) return;
				pending.push({ id: part.id, system: part.system });
				timer ??= setTimeout(flush, 250);
			}).catch((error: unknown) => console.error(`Failed to prepare ${organ.name}`, error)));
		};
		const single = async (organ: OrganMeshInfo) => {
			try {
				const response = await fetch(organ.url, { signal: controller.signal, credentials: "same-origin" });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				add(organ, await parseGlbArrayBuffer(await response.arrayBuffer()));
			} catch (error) {
				if (!controller.signal.aborted) console.error(`Failed to load ${organ.name}`, error);
			}
		};
		const load = async () => {
			const manifest = await loadManifest(caseId);
			if (controller.signal.aborted) return;
			setTotal(manifest.organs.length);
			setCenter(manifest.center as Vec3);
			const byId = new Map(manifest.organs.map((organ) => [organ.id, organ]));
			let rest = manifest.organs;
			if (manifest.meshPack?.shards?.length) {
				const fallback: OrganMeshInfo[] = [];
				await streamMeshPack(manifest.meshPack, {
					signal: controller.signal,
					onOrganDecoded: (id, group) => {
						const organ = byId.get(id);
						if (organ) add(organ, group);
					},
					onFallbackOrgans: (ids) => fallback.push(...ids.flatMap((id) => byId.get(id) ?? [])),
				});
				rest = fallback;
			}
			const queue = [...rest];
			await Promise.all([0, 1].map(async () => {
				while (queue.length && !controller.signal.aborted) await single(queue.shift()!);
			}));
		};
		load().catch((error: unknown) => {
			if (controller.signal.aborted) return;
			console.error("Failed to load 3D segmentation", error);
			setFailed(true);
		});
		return () => {
			controller.abort();
			if (timer) clearTimeout(timer);
			scene.dispose();
			sceneRef.current = null;
		};
	}, [caseId, loadManifest]);

	const tumourId = useMemo(() => listed.find((part) => part.system === "tumour")?.id ?? null, [listed]);
	const targetId = focusedId ?? (view === "tumour" ? tumourId : null);
	const modes = useMemo(() => modesFor(view), [view]);

	useEffect(() => {
		sceneRef.current?.update({
			modes, targetId, opacity: opacity / 100,
			crosshair: center && crosshairMm ? cornerstoneLpsMmToThree(crosshairMm, center) : null,
			hidden: (id) => checkState[id] === false,
		});
	}, [listed, modes, targetId, opacity, checkState, center, crosshairMm]);

	const chooseView = (next: ViewName) => {
		setView(next);
		setFocusedId(null);
	};

	// A click (not a drag) picks a part; hovering names it.
	const down = useRef<[number, number] | null>(null);
	const hoverFrame = useRef(0);
	useEffect(() => () => cancelAnimationFrame(hoverFrame.current), []);

	return (
		<div className="focus3d">
			<div
				ref={hostRef}
				style={{ width: "100%", height: "100%" }}
				onPointerDown={(event) => { down.current = [event.clientX, event.clientY]; }}
				onPointerUp={(event) => {
					if (!down.current || Math.hypot(event.clientX - down.current[0], event.clientY - down.current[1]) > 4) return;
					const part = sceneRef.current?.pick(event);
					setFocusedId(part ? part.id : null);
				}}
				onPointerMove={(event) => {
					if (event.buttons || hoverFrame.current) return;
					const { clientX, clientY } = event;
					hoverFrame.current = requestAnimationFrame(() => {
						hoverFrame.current = 0;
						const part = sceneRef.current?.pick({ clientX, clientY });
						setTip(part ? { name: part.name, x: clientX + 14, y: clientY + 10 } : null);
					});
				}}
				onPointerLeave={() => setTip(null)}
			/>
			<div className="vp-3dbar focus3d__bar">
				<div className="vp-3dbar__modes" role="group" aria-label="3D focus">
					{VIEWS.map(({ key, label }) => (
						<button key={key} type="button" className={`vp-3dbar__btn ${view === key ? "is-active" : ""}`} aria-pressed={view === key} onClick={() => chooseView(key)}>{label}</button>
					))}
				</div>
			</div>
			<div className="mesh-viewer-status">
				<span role="status">{failed ? "3D structures unavailable." : `${listed.length} of ${total} meshes loaded.`}</span>
			</div>
			{tip && <div className="focus3d__tip" style={{ left: tip.x, top: tip.y }}>{tip.name}</div>}
		</div>
	);
}
