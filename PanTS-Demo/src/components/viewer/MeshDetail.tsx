import { invalidate, useFrame } from "@react-three/fiber";
import { useEffect, type RefObject } from "react";
import type * as THREE from "three";
import { applyDetail } from "../../helpers/viewer/meshDetail";

/** Draws each organ with no more detail than the screen can show. Starts once every organ has arrived. */
export function MeshDetail({ groupRef, ready }: { groupRef: RefObject<THREE.Group | null>; ready: boolean }) {
	useFrame(({ camera, size, viewport }) => {
		if (ready && groupRef.current) applyDetail(groupRef.current, camera as THREE.PerspectiveCamera, size.height * viewport.dpr, () => invalidate());
	});
	useEffect(() => { if (ready) invalidate(); }, [ready]);
	return null;
}
