import { IconChevronLeft, IconChevronRight, IconSparkles, IconX } from "@tabler/icons-react";
import { GuidedAction } from "./GuidedDialog";
import "../viewer/AnnotationToolbar.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { previewPlane, previewAxes, type MaskPreview, type ReviewMask } from "../../helpers/viewer/maskPreview";
import "./MaskReview.css";

type Review = { preview: MaskPreview; finish: (accept: boolean) => void };

export function useMaskReview(target: string) {
  const [review, setReview] = useState<Review | null>(null);
  const pending = useRef<Review | null>(null);
  useLayoutEffect(() => () => pending.current?.finish(false), [target]);
  const requestReview = useCallback<ReviewMask>((preview, signal) => new Promise(resolve => {
    if (signal?.aborted || pending.current) { resolve(false); return; }
    const cancel = () => finish(false);
    const finish = (accept: boolean) => {
      if (pending.current?.finish !== finish) return;
      signal?.removeEventListener("abort", cancel);
      pending.current = null;
      setReview(null);
      resolve(accept);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    pending.current = { preview, finish };
    setReview(pending.current);
  }), []);
  return { review, requestReview };
}

const planes = ["Sagittal", "Coronal", "Axial"];
const windows = { "Soft tissue": [40, 400], Lung: [-600, 1500], Bone: [400, 1800] };
const colors = [[0,0,0], [220,231,242], [44,229,153], [255,79,97]];

function busiest(counts: Uint32Array) {
  return counts.reduce((best, count, i) => count > counts[best] ? i : best, 0);
}

export default function MaskReview({ preview, finish, label }: Review & { label: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const axes = previewAxes(preview.direction);
  const [axis, setAxis] = useState(2);
  const [slice, setSlice] = useState(() => busiest(preview.slices[axes[2]]));
  const [view, setView] = useState("Changes");
  const [preset, setPreset] = useState<keyof typeof windows>("Soft tissue");
  const { slices, ct, added, removed, kept } = preview;
  const { width, height, ratio, start, dx, dy } = previewPlane(preview, axis, slice);
  const counts = slices[axes[axis]];
  const step = (direction: number) => {
    for (let i = slice + direction; i >= 0 && i < counts.length; i += direction) {
      if (counts[i]) return i;
    }
    return slice;
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector("input")?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    const ctx = canvas.current!.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    const [center, range] = windows[preset];
    for (let row = 0; row < height; row++) {
      const line = start + row * dy;
      for (let col = 0; col < width; col++) {
        const i = line + col * dx;
        const offset = 4 * (row * width + col);
        const grey = ct ? Math.max(0, Math.min(255, ((ct[i] - center) / range + .5) * 255)) : 14;
        const kind = preview.overlay[i];
        const mark = view === "Changes" ? kind : Number(kind === 1 || kind === (view === "Original" ? 3 : 2));
        const alpha = mark === 0 ? 0 : mark === 1 ? .38 : .82;
        for (let c = 0; c < 3; c++) image.data[offset + c] = grey * (1 - alpha) + colors[mark][c] * alpha;
        image.data[offset + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
  }, [view, preset, preview, ct, width, height, start, dx, dy]);

  return <dialog ref={dialog} className="guided-dialog mask-review" data-guided-overlay="true" aria-labelledby="review-title"
    onCancel={e => { e.preventDefault(); finish(false); }}
    onMouseDown={e => e.stopPropagation()}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
      if (e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLSelectElement)) {
        e.preventDefault(); finish(true);
      }
    }}>
    <header>
      <IconSparkles aria-hidden size={20} stroke={1.7} />
      <div>
        <h2 className="guided-dialog__title" id="review-title">Review mask · {label}</h2>
        <span>{preview.fallback ? "Region-based fallback" : preview.refine ? "Model refinement" : "AI segmentation"}</span>
      </div>
      <button className="atb__btn" type="button" onClick={() => finish(false)} aria-label="Close without applying">
        <IconX aria-hidden size={17} />
      </button>
    </header>
    <div className="mr-tools">
      <div className="atb-polarity" role="group" aria-label="Mask comparison">
        {["Original", "Changes", "Proposed"].map(v => (
          <button type="button" className={`atb-polarity__btn ${view === v ? "is-active" : ""}`}
            aria-pressed={view === v} key={v} onClick={() => setView(v)}>{v}</button>
        ))}
      </div>
      <select aria-label="Slice plane" value={axis} onChange={e => {
        const next = Number(e.target.value); setAxis(next); setSlice(busiest(slices[axes[next]]));
      }}>{planes.map((name, i) => <option key={name} value={i}>{name}</option>)}</select>
      {ct ? <select aria-label="CT window" value={preset} onChange={e => setPreset(e.target.value as keyof typeof windows)}>
        {Object.keys(windows).map(name => <option key={name}>{name}</option>)}</select> : <span>Mask only</span>}
    </div>
    <div className="mr-image">
      <canvas ref={canvas} width={width} height={height} style={{ width: `min(100cqw, ${100 * ratio}cqh)`, aspectRatio: String(ratio) }}
        aria-label={planes[axis] + " slice " + (slice + 1) + ", " + view} />
    </div>
    <div className="mr-slices">
      <button type="button" className="atb__btn" aria-label="Previous changed slice" disabled={step(-1) === slice} onClick={() => setSlice(step(-1))}><IconChevronLeft size={17} aria-hidden /></button>
      <input type="range" aria-label="Slice" min={1} max={counts.length} value={slice + 1} onChange={e => setSlice(Number(e.target.value) - 1)} />
      <button type="button" className="atb__btn" aria-label="Next changed slice" disabled={step(1) === slice} onClick={() => setSlice(step(1))}><IconChevronRight size={17} aria-hidden /></button>
      <span>Slice {slice + 1} / {counts.length}</span>
    </div>
    <div className="mr-counts">
      <span>All slices · voxels</span>
      <span><b>+{added.toLocaleString()}</b> added</span>
      <span><b>−{removed.toLocaleString()}</b> removed</span>
      <span><b>{kept.toLocaleString()}</b> unchanged</span>
    </div>
    {removed > kept && <p role="alert">This proposal removes more than half of the original mask.</p>}
    <footer>
      <span><kbd>Enter</kbd> Accept <kbd>Esc</kbd> Reject</span>
      <GuidedAction secondary onClick={() => finish(false)}>Reject</GuidedAction>
      <GuidedAction onClick={() => finish(true)}>Accept changes</GuidedAction>
    </footer>
  </dialog>;
}
