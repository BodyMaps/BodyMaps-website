import { describe, expect, it } from "vitest";
import streamingTexture from "../../../node_modules/@cornerstonejs/core/dist/esm/RenderingEngine/vtkClasses/vtkStreamingOpenGLTexture";
import { keepPixelsOnSamplerChange } from "./keepPixelsOnSamplerChange";

type Texture = {
	setMinificationFilter: (filter: number) => void;
	setUpdatedFrame: (index: number) => void;
	getUpdatedFrames: () => unknown[];
	getMTime: () => number;
	modified: () => void;
};

describe("keepPixelsOnSamplerChange", () => {
	it("applies a sampling change without marking every slice to be sent again", () => {
		keepPixelsOnSamplerChange();
		const texture = (streamingTexture as unknown as { newInstance: () => Texture }).newInstance();
		for (let i = 0; i < 5; i++) texture.setUpdatedFrame(i);
		texture.getUpdatedFrames().fill(null); // as after an upload

		const before = texture.getMTime();
		texture.setMinificationFilter(1);

		expect(texture.getMTime()).toBeGreaterThan(before); // vtk applies the filter on the next bind
		expect(texture.getUpdatedFrames().filter(Boolean)).toHaveLength(1);
	});
});
