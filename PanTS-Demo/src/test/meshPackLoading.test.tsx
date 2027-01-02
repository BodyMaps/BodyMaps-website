import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type { MeshManifest } from "../types";

const mocks = vi.hoisted(() => {
  const bounds = { refresh: vi.fn(), clip: vi.fn(), fit: vi.fn() };
  bounds.refresh.mockReturnValue(bounds);
  bounds.clip.mockReturnValue(bounds);
  return {
    bounds,
    controls: {},
    individualRequests: vi.fn(),
    parseGlb: vi.fn(),
  };
});

vi.mock("@react-three/fiber", () => ({
  Canvas: ({ children }: { children: React.ReactNode }) => <div data-testid="mesh-canvas">{children}</div>,
  useThree: (selector: (state: { controls: object }) => unknown) => selector({ controls: mocks.controls }),
}));
vi.mock("@react-three/drei", () => ({
  Bounds: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  OrbitControls: () => <span data-testid="orbit-controls" />,
  useBounds: () => mocks.bounds,
  useGLTF: Object.assign(vi.fn(), { clear: vi.fn() }),
}));
vi.mock("../helpers/constants", () => ({ APP_CONSTANTS: { API_ORIGIN: "" } }));
vi.mock("../helpers/utils", () => ({ cornerstoneLpsMmToThree: (position: number[]) => position }));
vi.mock("../helpers/viewer/meshCapture", () => ({ registerMeshRoot: vi.fn() }));
vi.mock("../components/viewer/LiveSegmentMesh", () => ({
  LiveSegmentMesh: ({ segmentIndex }: { segmentIndex: number }) => <span data-testid={`live-${segmentIndex}`} />,
}));
vi.mock("../components/viewer/CrosshairOverlay", () => ({ CrosshairCamera: () => null, CrosshairOverlay: () => <span data-testid="crosshair" /> }));
vi.mock("../components/viewer/MeshDetail", () => ({ MeshDetail: () => null }));
vi.mock("../components/viewer/OrganMesh", async () => {
  const { useEffect } = await import("react");
  return {
    OrganMesh: ({ organ, visible, onLoaded }: { organ: { id: number; url: string }; visible: boolean; onLoaded: (id: number) => void }) => {
      useEffect(() => {
        mocks.individualRequests(organ.url);
        onLoaded(organ.id);
      }, [organ.id, organ.url, onLoaded]);
      return <span data-testid={`fallback-mesh-${organ.id}`} data-visible={visible}>{organ.url}</span>;
    },
    PackedOrganMesh: ({ organ, visible }: { organ: { id: number }; visible: boolean }) => (
      <span data-testid={`packed-mesh-${organ.id}`} data-visible={visible} />
    ),
  };
});
vi.mock("../helpers/viewer/meshPackLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../helpers/viewer/meshPackLoader")>();
  return {
    ...actual,
    streamMeshPack: (pack: Parameters<typeof actual.streamMeshPack>[0], opts: Parameters<typeof actual.streamMeshPack>[1]) =>
      actual.streamMeshPack(pack, {
        ...opts,
        parseGlb: (buf, id) => mocks.parseGlb(buf, id),
      }),
  };
});

import { SegmentationMeshViewer } from "../components/viewer/MeshViewer";

function makePackedManifest(): { data: MeshManifest; shardBytes: Record<string, Uint8Array> } {
  const s0 = new Uint8Array(32);
  s0.fill(1, 0, 16);
  s0.fill(2, 16, 32);
  const s1 = new Uint8Array(32);
  s1.fill(3, 0, 16);
  s1.fill(4, 16, 32);

  const data: MeshManifest = {
    caseId: "packed1",
    center: [0, 0, 0],
    bounds: { min: [-100, -100, -100], max: [100, 100, 100] },
    organs: [1, 2, 3, 4].map((id) => ({
      id,
      key: `organ${id}`,
      name: `Organ ${id}`,
      color: "#ffffff",
      url: `/api/cases/packed1/render_only/organ${id}.glb`,
      vertices: 12,
      faces: 8,
    })),
    meshPack: {
      version: 1,
      revision: "abc123",
      totalBytes: 64,
      organCount: 4,
      shards: [
        {
          id: "s0",
          file: "pack_v1_s0.bin",
          url: "/api/cases/packed1/render_only/pack_v1_s0.bin?v=1",
          bytes: 32,
          entries: [
            { id: 1, offset: 0, length: 16 },
            { id: 2, offset: 16, length: 16 },
          ],
        },
        {
          id: "s1",
          file: "pack_v1_s1.bin",
          url: "/api/cases/packed1/render_only/pack_v1_s1.bin?v=1",
          bytes: 32,
          entries: [
            { id: 3, offset: 0, length: 16 },
            { id: 4, offset: 16, length: 16 },
          ],
        },
      ],
    },
  };
  return {
    data,
    shardBytes: {
      "/api/cases/packed1/render_only/pack_v1_s0.bin?v=1": s0,
      "/api/cases/packed1/render_only/pack_v1_s1.bin?v=1": s1,
    },
  };
}

const baseProps = {
  caseId: "packed1",
  loading: false,
  checkState: [false, true, true, true, true],
  opacity: 50,
  crosshairMm: [0, 0, 0] as [number, number, number],
};

beforeEach(() => {
  mocks.individualRequests.mockClear();
  mocks.parseGlb.mockReset();
  mocks.parseGlb.mockImplementation(async () => new THREE.Group());
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("meshPack streaming loader", () => {
  it("loads all organs from parallel shards without individual GLB fetches", async () => {
    const { data, shardBytes } = makePackedManifest();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("mesh-manifest")) {
          return { ok: true, json: async () => data } as Response;
        }
        const bytes = shardBytes[url];
        return {
          ok: true,
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }),
    );

    render(<SegmentationMeshViewer {...baseProps} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("4 of 4 meshes loaded."));
    for (const id of [1, 2, 3, 4]) {
      expect(screen.getByTestId(`packed-mesh-${id}`)).toBeInTheDocument();
    }
    expect(mocks.individualRequests).not.toHaveBeenCalled();
  });

  it("falls back to individual organ GLB URLs only for a failed shard", async () => {
    const { data, shardBytes } = makePackedManifest();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("mesh-manifest")) {
          return { ok: true, json: async () => data } as Response;
        }
        if (url.includes("pack_v1_s1.bin")) {
          return { ok: false, status: 500 } as Response;
        }
        const bytes = shardBytes[url];
        return {
          ok: true,
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }),
    );

    render(<SegmentationMeshViewer {...baseProps} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("4 of 4 meshes loaded."));
    expect(screen.getByTestId("packed-mesh-1")).toBeInTheDocument();
    expect(screen.getByTestId("packed-mesh-2")).toBeInTheDocument();
    expect(screen.getByTestId("fallback-mesh-3")).toBeInTheDocument();
    expect(screen.getByTestId("fallback-mesh-4")).toBeInTheDocument();
    expect(mocks.individualRequests).toHaveBeenCalledTimes(2);
  });

  it("switches a packed organ to LiveSegmentMesh when edited", async () => {
    const { data, shardBytes } = makePackedManifest();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("mesh-manifest")) {
          return { ok: true, json: async () => data } as Response;
        }
        const bytes = shardBytes[url];
        return {
          ok: true,
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }),
    );

    const view = render(<SegmentationMeshViewer {...baseProps} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("4 of 4 meshes loaded."));
    expect(screen.getByTestId("packed-mesh-2")).toBeInTheDocument();

    act(() => {
      view.rerender(
        <SegmentationMeshViewer
          {...baseProps}
          editedOrgans={[{ id: 2, label: "organ2" }]}
          maskRevisions={{ 2: 1 }}
        />,
      );
    });
    expect(screen.getByTestId("live-2")).toBeInTheDocument();
    expect(screen.queryByTestId("packed-mesh-2")).not.toBeInTheDocument();
    expect(screen.getByTestId("packed-mesh-1")).toBeInTheDocument();
  });
});
