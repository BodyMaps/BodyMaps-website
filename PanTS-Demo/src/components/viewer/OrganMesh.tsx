import { invalidate } from "@react-three/fiber";
import { useGLTF } from "@react-three/drei";
import type { Color } from "@cornerstonejs/core/types";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { segmentation_category_colors } from '../../helpers/constants';
import type { OrganMeshInfo } from "../../types";

type OrganMeshProps = {
  organ: OrganMeshInfo;
  visible: boolean;
  opacity?: number;
  color?: Color;
  // A shell is drawn over what it contains without hiding it, even when everything is see-through.
  shell?: boolean;
  // Drawn before everything else, so it never paints over another structure.
  behind?: boolean;
  onLoaded?: (id: number) => void;
};

type PackedOrganMeshProps = {
  organ: OrganMeshInfo;
  scene: THREE.Group;
  visible: boolean;
  opacity?: number;
  color?: Color;
  shell?: boolean;
  behind?: boolean;
};

export const rgbToHex = (r: number, g: number, b: number, _a: number) =>
  '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');

function applyMaterialProps(
  materials: THREE.MeshStandardMaterial[],
  opacity: number,
  hex: string,
) {
  const transparent = opacity < 1;
  for (const material of materials) {
    material.color.set(hex);
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.opacity = opacity;
  }
}

function useOrganMaterials(
  object: THREE.Object3D,
  organId: number,
  opacity: number,
  color?: Color,
  shell = false,
) {
  const materialsRef = useRef<THREE.MeshStandardMaterial[]>([]);
  // The effects follow the colour itself, not the array holding it: the page hands out new arrays on every
  // slice scrolled, and each one redrew every organ.
  const hex = rgbToHex(...(color ?? segmentation_category_colors[organId] ?? [200, 200, 200, 255]));

  useEffect(() => {
    const created: THREE.MeshStandardMaterial[] = [];
    object.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      const material = new THREE.MeshStandardMaterial({
        color: new THREE.Color(hex),
        roughness: 0.75,
        metalness: 0.0,
        transparent: opacity < 1,
        opacity,
        side: THREE.DoubleSide,
        // Without this three.js draws a see-through double-sided part twice and rebuilds its shader
        // settings on every frame, which freezes the page with a hundred or more parts.
        forceSinglePass: true,
      });
      child.material = material;
      child.frustumCulled = true;
      created.push(material);
    });
    materialsRef.current = created;
    invalidate();
    return () => {
      for (const material of created) material.dispose();
      materialsRef.current = [];
    };
    // Create materials once per mounted scene object; mutate color/opacity in place below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [object, organId]);

  useEffect(() => {
    if (materialsRef.current.length === 0) return;
    applyMaterialProps(materialsRef.current, opacity, hex);
    for (const material of materialsRef.current) material.depthWrite = !shell;
    // Changed in place, so React cannot see it: ask for the frame.
    invalidate();
  }, [opacity, hex, shell]);
}

export function OrganMesh({ organ, visible, opacity = 1, color, shell, behind, onLoaded }: OrganMeshProps) {
  const gltf = useGLTF(organ.url);
  const object = useMemo(() => {
    return gltf.scene.clone(true);
  }, [gltf.scene]);

  useOrganMaterials(object, organ.id, opacity, color, shell);

  useEffect(() => {
    onLoaded?.(organ.id);
  }, [object, organ.id, onLoaded]);

  return <primitive object={object} visible={visible} renderOrder={behind ? -1 : 0} />;
}

/**
 * Renders an organ scene decoded from a case-owned binary meshPack shard.
 * Avoids scene.clone(true) because the decoded THREE.Group is exclusively owned
 * by this CaseMeshViewer instance and disposed when the case unmounts.
 */
export function PackedOrganMesh({ organ, scene, visible, opacity = 1, color, shell, behind }: PackedOrganMeshProps) {
  useOrganMaterials(scene, organ.id, opacity, color, shell);
  return <primitive object={scene} visible={visible} renderOrder={behind ? -1 : 0} />;
}
