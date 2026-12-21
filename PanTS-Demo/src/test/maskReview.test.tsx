import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MaskReview, { useMaskReview } from "../components/segmentation/MaskReview";
import { preparePreview, previewPlane, type MaskPreview } from "../helpers/viewer/maskPreview";

function sample(): MaskPreview {
  const original = new Uint8Array(24);
  original[0] = 1;
  const proposal = new Uint8Array(24);
  proposal[18] = proposal[19] = 1;
  return {
    ...preparePreview(proposal, original, original, 1, [2, 3, 4]),
    spacing: [1, 1, 2], fallback: false, refine: false,
  };
}

describe("mask review", () => {
  beforeEach(() => {
    // jsdom has a dialog element but no native modal methods.
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.open = true; },
      close(this: HTMLDialogElement) { this.open = false; },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  });

  it("opens on the busiest slice and lets the reader compare before deciding", () => {
    const finish = vi.fn();
    render(<MaskReview preview={sample()} label="Liver" finish={finish} />);
    const slider = screen.getByRole("slider");
    expect(slider).toHaveFocus();
    expect(slider).toHaveValue("4");
    fireEvent.click(screen.getByLabelText("Previous changed slice"));
    expect(slider).toHaveValue("1");
    fireEvent.click(screen.getByText("Original"));
    expect(screen.getByLabelText("Axial slice 1, Original")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Slice plane"), { target: { value: "1" } });
    expect(screen.getByLabelText("Coronal slice 1, Original")).toBeInTheDocument();
    expect(finish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Accept changes"));
    expect(finish).toHaveBeenCalledWith(true);
  });

  it.each(["Enter", "Escape"])("handles %s from the focused slider", key => {
    const finish = vi.fn();
    render(<MaskReview preview={sample()} label="Liver" finish={finish} />);
    fireEvent.keyDown(screen.getByRole("slider"), { key });
    expect(finish).toHaveBeenCalledWith(key === "Enter");
  });

  it("dismisses outstanding decisions on case changes or cancellation", async () => {
    const { result, rerender } = renderHook((id: string) => useMaskReview(id), { initialProps: "a" });
    let decision!: Promise<boolean>;
    act(() => { decision = result.current.requestReview(sample()); });
    const old = result.current.review!;
    rerender("b");
    await expect(decision).resolves.toBe(false);
    const controller = new AbortController();
    act(() => { decision = result.current.requestReview(sample(), controller.signal); });
    act(() => { old.finish(true); controller.abort(); });
    await expect(decision).resolves.toBe(false);
    expect(result.current.review).toBeNull();
  });

  it("maps a flipped and permuted storage grid to LPS with correct spacing", () => {
    const preview = sample();
    preview.direction = [0, 1, 0, 0, 0, -1, -1, 0, 0];
    expect(previewPlane(preview, 2, 1)).toEqual({
      width: 4, height: 2, ratio: 4, start: 20, dx: -6, dy: 1,
    });
    expect(previewPlane(preview, 0, 0)).toMatchObject({ start: 0, dx: 1, dy: 2 });
  });
});
