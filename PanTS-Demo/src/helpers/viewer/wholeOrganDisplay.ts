import { segmentation_categories } from "../constants";

/**
 * Whole organs that are drawn as the sum of their parts.
 *
 * The pancreas is segmented as head, body and tail (plus the duct inside it). In the
 * labelmap every pancreas voxel carries one of those part labels, so the `pancreas` label
 * itself is left with a handful of voxels and turning it on alone showed nothing, in 2D or
 * 3D. Here the whole organ borrows its parts: while it is on, any part that is off is drawn
 * anyway, in the whole organ's colour. A part the user turns on keeps its own colour, so
 * the subdivisions still show on top of the whole. Display only: no mask is changed.
 *
 * The pancreatic lesion is not a part: it is a finding and can reach past the organ.
 */
const WHOLE_ORGAN_PART_KEYS: Record<string, string[]> = {
	pancreas: ["pancreas_head", "pancreas_body", "pancreas_tail", "pancreatic_duct"],
};

/** Viewer id (1-based position in segmentation_categories) of a label key. */
function labelId(key: string): number {
	return segmentation_categories.indexOf(key as (typeof segmentation_categories)[number]) + 1;
}

/** Whole organ id -> its part ids, in viewer ids. */
export const WHOLE_ORGAN_PARTS: ReadonlyMap<number, readonly number[]> = new Map(
	Object.entries(WHOLE_ORGAN_PART_KEYS).map(([whole, parts]) => [labelId(whole), parts.map(labelId)]),
);

/** Every id that can borrow a whole organ's colour. */
export const WHOLE_ORGAN_PART_IDS: readonly number[] = [...WHOLE_ORGAN_PARTS.values()].flat();

export type WholeOrganDisplay = {
	/** What to draw: the tick boxes, plus every part of a whole organ that is on. */
	visible: boolean[];
	/** Part id -> whole organ id, for parts drawn only because their whole organ is on. */
	borrowed: Map<number, number>;
};

/** The draw state for a set of organ tick boxes (index 0 is the background entry). */
export function wholeOrganDisplay(checkState: readonly boolean[]): WholeOrganDisplay {
	const visible = [...checkState];
	const borrowed = new Map<number, number>();
	for (const [whole, parts] of WHOLE_ORGAN_PARTS) {
		if (!checkState[whole]) continue;
		for (const part of parts) {
			if (part >= checkState.length || checkState[part]) continue;
			visible[part] = true;
			borrowed.set(part, whole);
		}
	}
	return { visible, borrowed };
}

/** A colour map where each borrowed part takes its whole organ's colour. */
export function withWholeOrganColors<C>(colors: { [id: number]: C }, borrowed: ReadonlyMap<number, number>): { [id: number]: C } {
	if (borrowed.size === 0) return colors;
	const out = { ...colors };
	for (const [part, whole] of borrowed) {
		if (colors[whole] !== undefined) out[part] = colors[whole];
	}
	return out;
}
