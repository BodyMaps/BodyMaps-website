import { describe, expect, it } from "vitest";
import { segmentationRenderingEngine } from "@cornerstonejs/tools/segmentation/SegmentationRenderingEngine";
import { coalesceSegmentationRenders } from "./coalesceSegmentationRenders";

function fakeScheduler() {
	const engine = {
		_animationFrameSet: false,
		_needsRender: new Set<string>(),
		_pendingRenderQueue: [] as string[][],
		_render() { this._animationFrameSet = true; },
		_setViewportsToBeRenderedNextFrame(_ids: string[]) {},
	};
	coalesceSegmentationRenders(engine);
	return engine;
}

describe("coalesceSegmentationRenders", () => {
	it("keeps every request made while a frame is pending as one redraw", () => {
		const engine = fakeScheduler();
		engine._setViewportsToBeRenderedNextFrame(["axial"]);
		for (let i = 0; i < 1000; i++) engine._setViewportsToBeRenderedNextFrame(["axial", i % 2 ? "sagittal" : "coronal"]);

		expect([...engine._needsRender]).toEqual(["axial"]);
		expect(engine._pendingRenderQueue).toHaveLength(1);
		expect([...engine._pendingRenderQueue[0]].sort()).toEqual(["axial", "coronal", "sagittal"]);
	});

	// The patch replaces a private method, so a library upgrade that renames its parts must fail here.
	it("still matches the library's scheduler", () => {
		const engine = segmentationRenderingEngine as unknown as Record<string, unknown>;
		expect(typeof engine._setViewportsToBeRenderedNextFrame).toBe("function");
		expect(typeof engine._render).toBe("function");
		expect(engine._needsRender).toBeInstanceOf(Set);
		expect(Array.isArray(engine._pendingRenderQueue)).toBe(true);
		expect(engine._animationFrameSet).toBe(false);
	});
});
