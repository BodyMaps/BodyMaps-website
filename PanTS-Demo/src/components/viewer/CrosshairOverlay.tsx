import { useFrame, type RootState } from "@react-three/fiber";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import * as THREE from "three";
import { registerMeshOverlay } from "../../helpers/viewer/meshCapture";

type Vec3 = [number, number, number];
export type SceneBounds = { min: Vec3; max: Vec3 };
export type CrosshairView = Pick<RootState, "camera" | "size" | "viewport">;

/** Keeps the latest camera and redraws the crosshair whenever the 3D scene draws a frame. Lives inside the Canvas. */
export function CrosshairCamera({ viewRef, drawRef }: { viewRef: RefObject<CrosshairView | null>; drawRef: RefObject<() => void> }) {
	useFrame((state) => {
		viewRef.current = state;
		drawRef.current();
	});
	return null;
}

/**
 * The white crosshair lines of the 3D pane, drawn on their own 2D layer above it.
 * They are always on top of the organs, so nothing is lost by drawing them apart, and moving
 * them (every slice scrolled) no longer redraws millions of organ triangles.
 */
export function CrosshairOverlay({ position, bounds, viewRef, drawRef, padding = 50 }: {
	position: Vec3 | null;
	bounds: SceneBounds | undefined;
	viewRef: RefObject<CrosshairView | null>;
	drawRef: RefObject<() => void>;
	padding?: number;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const draw = useCallback(() => {
		const canvas = canvasRef.current;
		const view = viewRef.current;
		if (!canvas || !view) return;
		const context = canvas.getContext("2d");
		if (!context) return;
		const width = Math.round(view.size.width * view.viewport.dpr);
		const height = Math.round(view.size.height * view.viewport.dpr);
		if (canvas.width !== width) canvas.width = width;
		if (canvas.height !== height) canvas.height = height;
		// Shown at exactly one canvas pixel per screen pixel: stretching a fraction of a pixel smears level lines.
		canvas.style.width = `${width / view.viewport.dpr}px`;
		canvas.style.height = `${height / view.viewport.dpr}px`;
		context.clearRect(0, 0, width, height);
		if (!position || !bounds) return;
		view.camera.updateMatrixWorld();
		context.strokeStyle = "white";
		context.lineWidth = 1;
		context.beginPath();
		for (let axis = 0; axis < 3; axis++) {
			const ends = [bounds.min[axis] - padding, bounds.max[axis] + padding].map((value) => {
				const point = new THREE.Vector3(...position);
				point.setComponent(axis, value);
				return point.applyMatrix4(view.camera.matrixWorldInverse);
			});
			// Cut the line at the near plane, as the 3D renderer would, before projecting it.
			const near = -((view.camera as THREE.PerspectiveCamera).near ?? 0.1);
			const [a, b] = ends;
			if (a.z > near && b.z > near) continue;
			if (a.z > near) a.lerp(b, (a.z - near) / (a.z - b.z));
			if (b.z > near) b.lerp(a, (b.z - near) / (b.z - a.z));
			ends.forEach((point, index) => {
				point.applyMatrix4(view.camera.projectionMatrix);
				// Centred on a pixel, so that a level line is one crisp pixel rather than two faint ones.
				const x = Math.floor(((point.x + 1) / 2) * width) + 0.5;
				const y = Math.floor(((1 - point.y) / 2) * height) + 0.5;
				if (index === 0) context.moveTo(x, y);
				else context.lineTo(x, y);
			});
		}
		context.stroke();
	}, [position, bounds, padding, viewRef]);

	useEffect(() => {
		drawRef.current = draw;
		draw();
	}, [draw, drawRef]);
	useEffect(() => {
		registerMeshOverlay(canvasRef.current);
		return () => registerMeshOverlay(null);
	}, []);

	return <canvas ref={canvasRef} data-testid="crosshair" aria-hidden="true"
		style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none" }} />;
}
