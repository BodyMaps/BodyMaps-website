import { cornerstoneNiftiImageLoader } from "@cornerstonejs/nifti-volume-loader";

// Cornerstone's loader unpacks a whole file, cuts one copy per slice from it, and then keeps the unpacked file too:
// a second full-size copy of every scan and mask for as long as the page is open (570 MB on a 768 x 768 x 774 scan).
// Once every slice has been cut, nothing reads it again, so it is released. A slice dropped from the cache later is
// simply fetched again, which the loader already does.
const sliceCounts = new Map<string, number>();
const slicesMade = new Map<string, Set<string>>();

const fileOf = (imageId: string) => imageId.split("?frame=")[0];

/** Record how many slices each file has; call with the ids from createNiftiImageIdsAndCacheMetadata. */
export function rememberSliceCount(imageIds: readonly string[]) {
	if (!imageIds?.length) return;
	sliceCounts.set(fileOf(imageIds[0]), imageIds.length);
	slicesMade.delete(fileOf(imageIds[0]));
}

export function niftiImageLoader(imageId: string) {
	const loading = cornerstoneNiftiImageLoader(imageId);
	const file = fileOf(imageId);
	void loading.promise.then(() => {
		const made = slicesMade.get(file) ?? new Set<string>();
		slicesMade.set(file, made.add(imageId));
		// Only after the last slice: one still waiting for the unpacked file would fail if it were gone.
		if (made.size === sliceCounts.get(file)) {
			slicesMade.delete(file);
			loading.decache?.();
		}
	}, () => {});
	return loading;
}
