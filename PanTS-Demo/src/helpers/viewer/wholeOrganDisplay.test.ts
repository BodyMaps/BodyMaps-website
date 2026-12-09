import { describe, expect, it } from "vitest";
import { segmentation_categories } from "../constants";
import { WHOLE_ORGAN_PARTS, wholeOrganDisplay, withWholeOrganColors } from "./wholeOrganDisplay";

const id = (key: string) => segmentation_categories.indexOf(key as (typeof segmentation_categories)[number]) + 1;
const PANCREAS = id("pancreas");
const HEAD = id("pancreas_head");
const BODY = id("pancreas_body");
const TAIL = id("pancreas_tail");
const DUCT = id("pancreatic_duct");
const LESION = id("pancreatic_lesion");
const LIVER = id("liver");

/** Tick boxes with only the given ids on (index 0 is the background entry, always on). */
function ticks(...on: number[]): boolean[] {
	const state = new Array<boolean>(segmentation_categories.length + 1).fill(false);
	state[0] = true;
	for (const i of on) state[i] = true;
	return state;
}

describe("wholeOrganDisplay", () => {
	it("maps the pancreas to its head, body, tail and duct", () => {
		expect(WHOLE_ORGAN_PARTS.get(PANCREAS)).toEqual([HEAD, BODY, TAIL, DUCT]);
		expect([PANCREAS, HEAD, BODY, TAIL, DUCT].every((i) => i > 0)).toBe(true);
	});

	it("draws every part of the pancreas, in the pancreas colour, when only the pancreas is on", () => {
		const { visible, borrowed } = wholeOrganDisplay(ticks(PANCREAS));
		for (const part of [HEAD, BODY, TAIL, DUCT]) {
			expect(visible[part]).toBe(true);
			expect(borrowed.get(part)).toBe(PANCREAS);
		}
	});

	it("never borrows the lesion, which is a finding and can reach past the organ", () => {
		const { visible, borrowed } = wholeOrganDisplay(ticks(PANCREAS));
		expect(visible[LESION]).toBe(false);
		expect(borrowed.has(LESION)).toBe(false);
	});

	it("keeps a part that is on in its own colour on top of the whole", () => {
		const { visible, borrowed } = wholeOrganDisplay(ticks(PANCREAS, HEAD));
		expect(visible[HEAD]).toBe(true);
		expect(borrowed.has(HEAD)).toBe(false);
		expect(borrowed.get(BODY)).toBe(PANCREAS);
	});

	it("shows only the parts that are on when the pancreas is off", () => {
		const { visible, borrowed } = wholeOrganDisplay(ticks(HEAD, BODY, TAIL));
		expect([visible[HEAD], visible[BODY], visible[TAIL]]).toEqual([true, true, true]);
		expect(visible[DUCT]).toBe(false);
		expect(borrowed.size).toBe(0);
	});

	it("leaves organs without parts and the input array untouched", () => {
		const state = ticks(LIVER);
		const { visible, borrowed } = wholeOrganDisplay(state);
		expect(visible).toEqual(state);
		expect(visible).not.toBe(state);
		expect(borrowed.size).toBe(0);
	});

	it("ignores parts past the end of a short tick box array", () => {
		const short = [true, ...new Array<boolean>(PANCREAS).fill(false)];
		short[PANCREAS] = true;
		const { visible, borrowed } = wholeOrganDisplay(short);
		expect(visible.length).toBe(short.length);
		expect(borrowed.size).toBe(0);
	});
});

describe("withWholeOrganColors", () => {
	it("gives each borrowed part its whole organ's colour and keeps the rest", () => {
		const colors = { [PANCREAS]: "pink", [HEAD]: "red", [BODY]: "blue", [LIVER]: "brown" };
		const out = withWholeOrganColors(colors, new Map([[BODY, PANCREAS]]));
		expect(out[BODY]).toBe("pink");
		expect(out[HEAD]).toBe("red");
		expect(out[LIVER]).toBe("brown");
		expect(colors[BODY]).toBe("blue");
	});

	it("returns the same map when nothing is borrowed", () => {
		const colors = { [PANCREAS]: "pink" };
		expect(withWholeOrganColors(colors, new Map())).toBe(colors);
	});
});
