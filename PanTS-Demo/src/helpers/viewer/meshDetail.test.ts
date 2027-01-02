import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { applyDetail, chooseLevel } from "./meshDetail";

const levels = [{ error: 0.15 }, { error: 0.6 }];

describe("mesh detail", () => {
	it("draws the coarsest level that stays within what is allowed, and full detail up close", () => {
		expect(chooseLevel(levels, 0.1)).toBeNull();
		expect(chooseLevel(levels, 0.15)?.error).toBe(0.15);
		expect(chooseLevel(levels, 0.59)?.error).toBe(0.15);
		expect(chooseLevel(levels, 3)?.error).toBe(0.6);
	});

	it("leaves parts at full detail where there is no worker to simplify them", () => {
		const group = new THREE.Group();
		const geometry = new THREE.SphereGeometry(10, 64, 64);
		const mesh = new THREE.Mesh(geometry);
		group.add(mesh);
		applyDetail(group, new THREE.PerspectiveCamera(), 500, () => {});
		applyDetail(group, new THREE.PerspectiveCamera(), 500, () => {});
		expect(mesh.geometry).toBe(geometry);
	});
});
