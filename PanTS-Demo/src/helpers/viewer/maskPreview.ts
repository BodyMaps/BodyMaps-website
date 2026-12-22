export type Grid = [number, number, number];
export type MaskPreview = {
  segment: number;
  dimensions: Grid;
  spacing: Grid;
  direction?: ArrayLike<number>;
  ct?: ArrayLike<number>;
  // Zero is background, one is unchanged target, two is added, three is removed.
  overlay: Uint8Array;
  added: number;
  removed: number;
  kept: number;
  slices: Uint32Array[];
  fallback: boolean;
  refine: boolean;
};
export type ReviewMask = (preview: MaskPreview, signal?: AbortSignal) => Promise<boolean>;
export class PreviewDismissed extends Error {}

// Reuse the decoded binary proposal. No labelmap writes or undo allocations
// until a reader has approved the effective changes, excluding other labels.
export function preparePreview(overlay: Uint8Array, labels: ArrayLike<number>, seed: Uint8Array,
  segment: number, dimensions: Grid) {
  const [w, h] = dimensions;
  const slices = dimensions.map(size => new Uint32Array(size));
  let added = 0, removed = 0, kept = 0;
  for (let i = 0; i < overlay.length; i++) {
    const inside = labels[i] === segment;
    if (inside !== !!seed[i]) throw new Error("The mask changed during prediction. Request a new preview.");
    if (inside && overlay[i]) { overlay[i] = 1; kept++; continue; }
    if (inside) { overlay[i] = 3; removed++; }
    else if (overlay[i] && labels[i] === 0) { overlay[i] = 2; added++; }
    else { overlay[i] = 0; continue; }
    slices[0][i % w]++;
    slices[1][Math.floor(i / w) % h]++;
    slices[2][Math.floor(i / (w * h))]++;
  }
  if (removed && !kept && !added) throw new Error("This change would erase the entire structure. Try another prompt.");
  return { overlay, segment, dimensions, slices, added, removed, kept };
}

export function validatePreview(preview: MaskPreview, labels: ArrayLike<number>) {
  const { overlay, segment } = preview;
  for (let i = 0; i < overlay.length; i++) {
    if ((labels[i] === segment) !== (overlay[i] === 1 || overlay[i] === 3)
      || (overlay[i] === 2 && labels[i] !== 0)) {
      throw new Error("The mask changed during review. Request a new preview.");
    }
  }
}

// Each column of the Cornerstone direction matrix describes one storage
// axis in LPS. Choose the closest one-to-one mapping for oblique volumes.
export function previewAxes(direction?: ArrayLike<number>) {
  const permutations = [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]];
  if (!direction || direction.length !== 9) return permutations[0];
  const score = (order: number[]) => order.reduce((sum, axis, i) => sum + Math.abs(direction[3 * axis + i]), 0);
  return permutations.reduce((best, order) => score(order) > score(best) ? order : best);
}

export function previewPlane(preview: MaskPreview, plane: number, slice: number) {
  const { dimensions, spacing, direction } = preview;
  const axes = previewAxes(direction);
  const horizontal = plane === 0 ? 1 : 0;
  const vertical = plane === 2 ? 1 : 2;
  const x = axes[horizontal], y = axes[vertical];
  const strides = [1, dimensions[0], dimensions[0] * dimensions[1]];
  const flipX = (direction?.[3 * x + horizontal] ?? 1) < 0;
  const flipY = ((direction?.[3 * y + vertical] ?? 1) < 0) !== (vertical === 2);
  const width = dimensions[x], height = dimensions[y];
  return {
    width, height, ratio: width * spacing[x] / (height * spacing[y]),
    start: slice * strides[axes[plane]] + (flipX ? (width - 1) * strides[x] : 0)
      + (flipY ? (height - 1) * strides[y] : 0),
    dx: flipX ? -strides[x] : strides[x],
    dy: flipY ? -strides[y] : strides[y],
  };
}
