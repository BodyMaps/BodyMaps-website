// How far along opening a scan is, as a share of the time it takes rather than of one download: both files arriving,
// their slices being prepared, and the drawing at the end, which reports nothing and holds the page while it runs.

// Seconds per million voxels, measured on a laptop. Each machine's own speed is learned from its last load.
export const PREPARE_SECONDS_PER_MVOXEL = 0.004;
export const DRAW_SECONDS_PER_MVOXEL = 0.016;
const SPEED_KEY = "bodymaps.loadSpeed";
// A download speed taken over less time than this says nothing yet.
const RATE_SECONDS = 0.4;

export type FileProgress = { loaded: number; total: number; voxels: number; prepared: number };
export type LoadState = { fraction: number; remaining: number; drawing: boolean };

/** null until there is something to estimate from. `speed` is how much slower this machine is than the reference. */
export function estimate(files: readonly FileProgress[], downloading: number, speed: number): { remaining: number; drawing: boolean } | null {
	const loaded = files.reduce((sum, file) => sum + file.loaded, 0);
	const total = files.reduce((sum, file) => sum + file.total, 0);
	// Every file has to have started, or the ones still unknown would be left out of the guess.
	if (!total || files.some((file) => !file.total)) return null;
	if (loaded < total && (!loaded || downloading < RATE_SECONDS)) return null;
	const voxels = files.reduce((sum, file) => sum + file.voxels, 0) / 1e6;
	const unprepared = files.reduce((sum, file) => sum + file.voxels * (1 - file.prepared), 0) / 1e6;
	const download = loaded < total ? ((total - loaded) * downloading) / loaded : 0;
	return {
		remaining: download + speed * (unprepared * PREPARE_SECONDS_PER_MVOXEL + voxels * DRAW_SECONDS_PER_MVOXEL),
		drawing: loaded >= total && unprepared === 0,
	};
}

const files = new Map<string, FileProgress>();
const listeners = new Set<(state: LoadState) => void>();
let started = 0;
let firstByte = 0;
let prepared = 0;
let shown = 0;

const now = () => performance.now() / 1000;

function readSpeed(): number {
	try {
		const speed = Number(localStorage.getItem(SPEED_KEY));
		return speed > 0.2 && speed < 8 ? speed : 1;
	} catch {
		return 1;
	}
}

/** Call when a scan starts to open. */
export function resetLoadProgress() {
	files.clear();
	started = now();
	firstByte = prepared = shown = 0;
}

/** News about one file: its bytes so far, and once they are all in, its size in voxels and the share prepared. */
export function reportFile(url: string, news: Partial<FileProgress>) {
	const file = files.get(url) ?? { loaded: 0, total: 0, voxels: 0, prepared: 0 };
	Object.assign(file, news);
	files.set(url, file);
	if (!firstByte && file.loaded) firstByte = now();
	const all = [...files.values()];
	if (!prepared && all.every((each) => each.prepared === 1)) prepared = now();
	const time = now();
	const next = estimate(all, time - firstByte, readSpeed());
	if (!next) return;
	const elapsed = time - started;
	// Never backwards, and never full before the scan is on screen.
	shown = Math.max(shown, Math.min(0.99, elapsed / (elapsed + next.remaining)));
	for (const listener of listeners) listener({ fraction: shown, ...next });
}

/** Call when the scan is on screen: remembers how fast this machine drew it, for next time. */
export function finishLoadProgress() {
	const voxels = [...files.values()].reduce((sum, file) => sum + file.voxels, 0) / 1e6;
	if (!prepared || !voxels) return;
	const speed = (now() - prepared) / (voxels * DRAW_SECONDS_PER_MVOXEL);
	try {
		localStorage.setItem(SPEED_KEY, String(Math.min(8, Math.max(0.2, speed)).toFixed(2)));
	} catch {
		// Storage can be blocked; the reference speed is used then.
	}
	prepared = 0;
}

export function subscribeToLoadProgress(listener: (state: LoadState) => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}
