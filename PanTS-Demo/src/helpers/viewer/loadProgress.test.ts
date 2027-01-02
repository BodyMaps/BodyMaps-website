import { afterEach, describe, expect, it, vi } from "vitest";
import { estimate, finishLoadProgress, reportFile, resetLoadProgress, subscribeToLoadProgress, type LoadState } from "./loadProgress";

const file = (loaded: number, total: number, voxels = 0, prepared = 0) => ({ loaded, total, voxels, prepared });

describe("load progress", () => {
	afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

	it("counts both downloads and the work left after them", () => {
		expect(estimate([file(0, 100)], 1, 1)).toBeNull();
		// Too soon to tell the speed, or a file that has not started.
		expect(estimate([file(1, 100)], 0.01, 1)).toBeNull();
		expect(estimate([file(50, 100), file(0, 0, 100e6)], 2, 1)).toBeNull();
		// Half the bytes in 2 s: 2 s more of downloading.
		expect(estimate([file(40, 40), file(10, 60)], 2, 1)!.remaining).toBeCloseTo(2);
		const preparing = estimate([file(40, 40, 100e6, 0.5), file(60, 60, 100e6, 0.5)], 2, 1)!;
		expect(preparing.remaining).toBeCloseTo(0.4 + 3.2);
		expect(preparing.drawing).toBe(false);
		expect(estimate([file(100, 100, 200e6, 1)], 2, 2)).toEqual({ remaining: 6.4, drawing: true });
	});

	it("only moves forward, stays short of full, and learns the machine's drawing speed", () => {
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => clock);
		const seen: LoadState[] = [];
		const stop = subscribeToLoadProgress((state) => seen.push(state));
		resetLoadProgress();
		clock = 1000; reportFile("ct", { loaded: 50, total: 100 });
		clock = 2000; reportFile("mask", { loaded: 1, total: 900 }); // a large file appears: the estimate grows
		clock = 3000; reportFile("ct", { loaded: 100, voxels: 100e6, prepared: 1 });
		reportFile("mask", { loaded: 900, voxels: 100e6, prepared: 1 });
		const fractions = seen.map((state) => state.fraction);
		expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
		expect(fractions.at(-1)).toBeLessThan(1);
		clock = 9400; finishLoadProgress();
		expect(Number(localStorage.getItem("bodymaps.loadSpeed"))).toBeCloseTo(2);
		stop();
	});
});
