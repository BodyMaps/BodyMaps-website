import { segmentationRenderingEngine } from "@cornerstonejs/tools/segmentation/SegmentationRenderingEngine";

type Scheduler = {
	_animationFrameSet: boolean;
	_needsRender: Set<string>;
	_pendingRenderQueue: string[][];
	_render: () => void;
	_setViewportsToBeRenderedNextFrame: (viewportIds: string[]) => void;
};

/**
 * Cornerstone queues every redraw requested while a frame is pending and then replays them one per frame, each
 * recolouring every structure. Opening a scan with a hundred or more structures makes about a thousand requests, so
 * the page kept redrawing the same picture for half a minute. A redraw reads the current state when it runs, so all
 * the waiting requests can be one.
 */
export function coalesceSegmentationRenders(engine: unknown = segmentationRenderingEngine) {
	const scheduler = engine as Scheduler;
	scheduler._setViewportsToBeRenderedNextFrame = function (this: Scheduler, viewportIds: string[]) {
		if (this._animationFrameSet) {
			this._pendingRenderQueue = [[...new Set([...(this._pendingRenderQueue[0] ?? []), ...viewportIds])]];
			return;
		}
		for (const viewportId of viewportIds) this._needsRender.add(viewportId);
		this._render();
	};
}
