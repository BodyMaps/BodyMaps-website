import { Bounds, OrbitControls, useBounds, useGLTF } from "@react-three/drei";
import { Canvas, useThree, type RootState } from "@react-three/fiber";
import { registerMeshRoot } from "../../helpers/viewer/meshCapture";
import { Component, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Box3, Group, Object3D, Vector3 } from "three";
import { APP_CONSTANTS } from "../../helpers/constants";
import { cornerstoneLpsMmToThree, type Vec3 } from "../../helpers/utils";
import type { MeshManifest } from "../../types";
import { OrganMesh, PackedOrganMesh } from "./OrganMesh";
import { disposeSceneResources, streamMeshPack } from "../../helpers/viewer/meshPackLoader";
import { MeshDetail } from "./MeshDetail";
import { CrosshairCamera, CrosshairOverlay, type CrosshairView } from "./CrosshairOverlay";
import type { Color } from "@cornerstonejs/core/types";
import { LiveSegmentMesh } from "./LiveSegmentMesh";
import type { CheckBoxData } from "../../types";
import ErrorBoundary from "../ErrorBoundary";
import { IconCube } from "@tabler/icons-react";
import { BONE_COLOR, isBone, isFocusViewAsked, partLooks, type ViewName } from "../../helpers/viewer/anatomySystems";
import "./MeshViewer.css";

// The 3D library resizes, and so redraws every organ, each time this component renders, even when the size is the
// same. It renders on every slice scrolled, so only real size changes are let through.
function ignoreUnchangedSize({ get, set }: RootState) {
  const resize = get().setSize;
  set({
    setSize: (width, height, top = 0, left = 0) => {
      const size = get().size;
      if (size.width !== width || size.height !== height || size.top !== top || size.left !== left) resize(width, height, top, left);
    },
  });
}

type MeshLoadState = "queued" | "loading" | "loaded" | "failed";
const MAX_CONCURRENT_MESH_LOADS = 2;
const PACK_COMMIT_BATCH_MS = 50;

type MeshPerfSnapshot = {
  caseId: string;
  mode: "pack" | "legacy";
  organCount: number;
  shardCount: number;
  manifestStartMs: number;
  manifestReadyMs: number | null;
  firstMeshMs: number | null;
  allLoadedMs: number | null;
  allPaintedMs: number | null;
  fallbackCount: number;
};

function isMeshPackDisabledByUrl(): boolean {
  try {
    return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("meshPack") === "0";
  } catch {
    return false;
  }
}

function publishMeshPerf(snapshot: MeshPerfSnapshot): void {
  try {
    (window as unknown as { __BODYMAPS_MESH_PERF__?: MeshPerfSnapshot }).__BODYMAPS_MESH_PERF__ = { ...snapshot };
  } catch {
    // Ignore in restricted environments.
  }
}

function admitQueuedMeshes(states: Record<number, MeshLoadState>, organIds: number[]) {
  const next = { ...states };
  let slots = MAX_CONCURRENT_MESH_LOADS - Object.values(next).filter((state) => state === "loading").length;
  for (const id of organIds) {
    if (slots <= 0) break;
    if (next[id] === "queued") { next[id] = "loading"; slots -= 1; }
  }
  return next;
}

// A failed organ must not unmount the other meshes or the camera controls.
class OrganLoadBoundary extends Component<{
  id: number;
  onFailed: (id: number) => void;
  children: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch() { this.props.onFailed(this.props.id); }

  render() { return this.state.failed ? null : this.props.children; }
}

function InitialMeshBounds({ bounds, loadedCount }: {
  bounds: MeshManifest["bounds"];
  loadedCount: number;
}) {
  const api = useBounds();
  const controls = useThree((state) => state.controls);
  const framed = useRef(false);
  useEffect(() => {
    if (!controls || framed.current) return;
    const validBounds = bounds && [bounds.min, bounds.max].every((point) =>
      Array.isArray(point) && point.length === 3 && point.every(Number.isFinite),
    ) && bounds.min.every((value, axis) => value < bounds.max[axis]);
    if (!validBounds && loadedCount === 0) return;
    // Manifest bounds use the same centered Three.js space as the GLBs. Fit
    // once, without waiting for all requests or resetting a user's camera on retry.
    api.refresh(validBounds
      ? new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max))
      : undefined).clip().fit();
    framed.current = true;
  }, [api, bounds, controls, loadedCount]);
  return null;
}

/** Refit the camera to visible mesh bounds when visibility or the canvas changes. */
export function RefitToVisibleOrgans({ groupRef, signature }: {
  groupRef: RefObject<Group | null>;
  signature: string;
}) {
  const api = useBounds();
  const size = useThree((state) => state.size);
  useEffect(() => {
    const group = groupRef.current;
    if (!group || typeof group.updateMatrixWorld !== "function") return;
    group.updateMatrixWorld(true);
    const bounds = new Box3();
    const includeVisible = (object: Object3D, ancestorsVisible: boolean) => {
      const visible = ancestorsVisible && object.visible;
      if (!visible) return;
      if ((object as { isMesh?: boolean }).isMesh) bounds.expandByObject(object);
      object.children.forEach((child) => includeVisible(child, visible));
    };
    includeVisible(group, true);
    if (bounds.isEmpty()) return;
    api.refresh(bounds).clip().fit();
  }, [api, groupRef, signature, size?.width, size?.height]);
  return null;
}

function RestoreOpeningBounds({ enabled, bounds }: { enabled: boolean; bounds: MeshManifest["bounds"] }) {
  const api = useBounds();
  const previous = useRef(enabled);
  useEffect(() => {
    if (previous.current && !enabled) {
      api.refresh(new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max))).clip().fit();
    }
    previous.current = enabled;
  }, [api, enabled, bounds]);
  return null;
}

type SegmentationMeshViewerProps = {
  caseId: string;
  loading: boolean
  checkState: boolean[];
  opacity: number;
  crosshairMm: Vec3 | null
  customOrgans?: CheckBoxData[];
  editedOrgans?: CheckBoxData[];
  maskRevisions?: Record<number, number>;
  fitVisible?: boolean;
  labelColorMap?: { [key: number]: Color };
  onSwitchToVolume?: () => void;
  // Uploaded scans have no pre-baked meshes; fetch from the session route, which
  // builds them on demand from the session's combined_labels.
  isSession?: boolean;
  // All / Organs / Tumour from the pane's bottom bar (?view3d=new): which structures are drawn, and how strongly.
  focusView?: ViewName;
};

function MeshUnavailableState({ onSwitchToVolume }: Pick<SegmentationMeshViewerProps, "onSwitchToVolume">) {
  return (
    <div className="mesh-viewer-unavailable" role="status">
      <IconCube className="mesh-viewer-unavailable__icon" size={28} stroke={1.6} aria-hidden="true" />
      <div className="mesh-viewer-unavailable__copy">
        <strong>3D structures unavailable</strong>
        <span>You can still view this scan in 3D.</span>
      </div>
      {onSwitchToVolume && (
        <button type="button" className="mesh-viewer-unavailable__action" onClick={onSwitchToVolume}>
          View CT volume
        </button>
      )}
    </div>
  );
}

export async function fetchMeshManifest(caseId: string, isSession = false): Promise<MeshManifest> {
  const base = isSession
    ? `${APP_CONSTANTS.API_ORIGIN}/api/sessions/${caseId}/mesh-manifest`
    : `${APP_CONSTANTS.API_ORIGIN}/api/cases/${caseId}/mesh-manifest`;
  const res = await fetch(base);
  if (!res.ok) throw new Error(`Failed to fetch mesh manifest: ${res.status}`);
  const data = await res.json() as Partial<MeshManifest>;
  if (!Array.isArray(data.organs) || !Array.isArray(data.center)) {
    throw new Error("Mesh manifest response is invalid");
  }
  return data as MeshManifest;
}

export function SegmentationMeshViewer(props: SegmentationMeshViewerProps) {
  // A case switch disposes its statuses, error boundaries, and pending callbacks.
  return <CaseMeshViewer key={`${props.isSession ? "session" : "case"}:${props.caseId}`} {...props} />;
}

function CaseMeshViewer({ caseId, checkState, loading, opacity, crosshairMm, customOrgans = [], editedOrgans = [], maskRevisions = {}, fitVisible = false, labelColorMap = {}, onSwitchToVolume, isSession = false, focusView}: SegmentationMeshViewerProps) {
  const [manifest, setManifest] = useState<MeshManifest | null>(null);
  const [manifestError, setManifestError] = useState(false);
  const [manifestAttempt, setManifestAttempt] = useState(0);
  const [meshStates, setMeshStates] = useState<Record<number, MeshLoadState>>({});
  const [meshAttempts, setMeshAttempts] = useState<Record<number, number>>({});
  const [packedScenes, setPackedScenes] = useState<Record<number, Group>>({});
  const [fallbackIds, setFallbackIds] = useState<Record<number, true>>({});
  const organIds = useRef<number[]>([]);
  const meshGroupRef = useRef<Group | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);
  const focusAfterRetry = useRef(false);
  const [canvasAttempt, setCanvasAttempt] = useState(0);
  const perfRef = useRef<MeshPerfSnapshot | null>(null);
  useEffect(() => {
    if (manifest && !manifestError && focusAfterRetry.current && paneRef.current) {
      paneRef.current.focus();
      focusAfterRetry.current = false;
    }
  }, [manifest, manifestError, canvasAttempt]);

  // Drop the renderer handle when this pane goes away, so a capture can never
  // reach into a disposed WebGL context.
  useEffect(() => () => registerMeshRoot(null), []);

  const crosshairView = useRef<CrosshairView | null>(null);
  const drawCrosshair = useRef<() => void>(() => {});
  const crosshairPosition = useMemo(() => {
    if (!manifest || !crosshairMm) return null;
    return cornerstoneLpsMmToThree(crosshairMm, manifest.center);
  }, [manifest, crosshairMm]);

  useEffect(() => {
    let alive = true;
    const manifestStartMs = performance.now();
    setManifest(null);
    setManifestError(false);
    setMeshStates({});
    setMeshAttempts({});
    setPackedScenes({});
    setFallbackIds({});
    organIds.current = [];
    perfRef.current = {
      caseId,
      mode: "legacy",
      organCount: 0,
      shardCount: 0,
      manifestStartMs,
      manifestReadyMs: null,
      firstMeshMs: null,
      allLoadedMs: null,
      allPaintedMs: null,
      fallbackCount: 0,
    };
    fetchMeshManifest(caseId, isSession)
      .then((data) => {
        if (!alive) return;
        const usePack = Boolean(data.meshPack?.shards?.length) && !isMeshPackDisabledByUrl();
        organIds.current = data.organs.map((organ) => organ.id);
        if (perfRef.current) {
          perfRef.current.mode = usePack ? "pack" : "legacy";
          perfRef.current.organCount = data.organs.length;
          perfRef.current.shardCount = usePack ? (data.meshPack?.shards.length ?? 0) : 0;
          perfRef.current.manifestReadyMs = performance.now();
          publishMeshPerf(perfRef.current);
        }
        if (usePack) {
          // Packed shards stream in parallel; all organs start in "loading" until decoded or fallen back.
          setMeshStates(Object.fromEntries(organIds.current.map((id) => [id, "loading"] as const)));
        } else {
          setMeshStates(admitQueuedMeshes(Object.fromEntries(organIds.current.map((id) => [id, "queued"])), organIds.current));
        }
        setManifest(data);
      })
      .catch((error: unknown) => {
        if (!alive) return;
        console.error("Failed to load 3D segmentation manifest", error);
        setManifestError(true);
      });
    return () => { alive = false; };
  }, [caseId, isSession, manifestAttempt]);

  const useMeshPack = Boolean(manifest?.meshPack?.shards?.length) && !isMeshPackDisabledByUrl();

  useEffect(() => {
    const pack = manifest?.meshPack;
    if (!useMeshPack || !pack) return;
    const controller = new AbortController();
    const ownedScenes = new Map<number, Group>();
    const pendingScenes = new Map<number, Group>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let firstCommitted = false;

    const flush = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingScenes.size === 0 || controller.signal.aborted) return;
      const batch = [...pendingScenes.entries()];
      pendingScenes.clear();
      setPackedScenes((prev) => {
        const next = { ...prev };
        for (const [id, scene] of batch) next[id] = scene;
        return next;
      });
      setMeshStates((prev) => {
        const next = { ...prev };
        for (const [id] of batch) next[id] = "loaded";
        return admitQueuedMeshes(next, organIds.current);
      });
    };

    void streamMeshPack(pack, {
      signal: controller.signal,
      onOrganDecoded: (organId, scene) => {
        if (controller.signal.aborted) {
          disposeSceneResources(scene);
          return;
        }
        ownedScenes.set(organId, scene);
        pendingScenes.set(organId, scene);
        if (perfRef.current && perfRef.current.firstMeshMs === null) {
          perfRef.current.firstMeshMs = performance.now();
          publishMeshPerf(perfRef.current);
        }
        if (!firstCommitted) {
          firstCommitted = true;
          flush();
        } else if (flushTimer === null) {
          flushTimer = setTimeout(flush, PACK_COMMIT_BATCH_MS);
        }
      },
      onFallbackOrgans: (ids) => {
        if (controller.signal.aborted || ids.length === 0) return;
        flush();
        if (perfRef.current) {
          perfRef.current.fallbackCount += ids.length;
          publishMeshPerf(perfRef.current);
        }
        setFallbackIds((prev) => {
          const next = { ...prev };
          for (const id of ids) next[id] = true;
          return next;
        });
        setMeshStates((prev) => {
          const next = { ...prev };
          for (const id of ids) {
            if (next[id] !== "loaded") next[id] = "queued";
          }
          return admitQueuedMeshes(next, organIds.current);
        });
      },
    }).finally(() => {
      flush();
    });

    return () => {
      controller.abort();
      if (flushTimer !== null) clearTimeout(flushTimer);
      for (const scene of ownedScenes.values()) disposeSceneResources(scene);
      ownedScenes.clear();
      pendingScenes.clear();
    };
  }, [manifest, useMeshPack]);

  const organs = useMemo(() => manifest?.organs ?? [], [manifest]);
  // Without the opt-in this is empty, and every structure draws exactly as before.
  const looks = useMemo(
    () => (isFocusViewAsked() && !isSession ? partLooks(focusView ?? "all", organs) : {}),
    [focusView, organs, isSession],
  );
  // With the opt-in, bones are one see-through ivory, so the skeleton frames the organs without hiding them.
  const ivory = (organ: { name: string }) => isFocusViewAsked() && isBone(organ.name);
  const colorOf = (organ: { id: number; name: string }) => (ivory(organ) ? BONE_COLOR : labelColorMap[organ.id]);
  const seeThrough = (organ: { id: number; name: string }) => ivory(organ) || looks[organ.id] === "shell";
  const shows = (id: number) => !!checkState[id] && looks[id] !== "hidden";
  // With the opt-in the slider's starting position is already solid: half see-through organs read as running into each other.
  const strength = isFocusViewAsked() ? Math.min(1, opacity / (APP_CONSTANTS.DEFAULT_SEGMENTATION_OPACITY * 100)) : opacity / 100;
  const opacityOf = (organ: { id: number; name: string }) =>
    strength * (ivory(organ) ? 0.3 : looks[organ.id] === "shell" ? 0.22 : 1);
  const liveOrgans = useMemo(() => {
    const bakedIds = new Set(organs.map(organ => organ.id));
    // Imported classes may already have complete meshes in the manifest. Only
    // extract a new surface if that class was edited or has no usable bake.
    const result = new Map(
      customOrgans
        .filter(({ id }) => !bakedIds.has(id) || (maskRevisions[id] ?? 0) > 0 || meshStates[id] === "failed")
        .map(organ => [organ.id, organ]),
    );
    for (const organ of editedOrgans) result.set(organ.id, organ);
    return [...result.values()];
  }, [customOrgans, editedOrgans, organs, maskRevisions, meshStates]);
  const liveOrganIds = useMemo(() => new Set(liveOrgans.map(({ id }) => id)), [liveOrgans]);
  const loadedCount = organs.filter((organ) => meshStates[organ.id] === "loaded").length;
  const failedOrgans = organs.filter((organ) => meshStates[organ.id] === "failed");
  const loadingCount = organs.filter((organ) => meshStates[organ.id] === "loading").length;
  const queuedCount = organs.filter((organ) => meshStates[organ.id] === "queued").length;

  useEffect(() => {
    const perf = perfRef.current;
    if (!perf || organs.length === 0) return;
    if (loadedCount > 0 && perf.firstMeshMs === null) {
      perf.firstMeshMs = performance.now();
      publishMeshPerf(perf);
    }
    if (loadedCount === organs.length && perf.allLoadedMs === null) {
      perf.allLoadedMs = performance.now();
      publishMeshPerf(perf);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (perfRef.current && perfRef.current.allPaintedMs === null) {
            perfRef.current.allPaintedMs = performance.now();
            publishMeshPerf(perfRef.current);
          }
        });
      });
    }
  }, [loadedCount, organs.length]);
  const fitSignature = `${loadedCount}:${organs.map((organ) => `${organ.id}-${!!checkState[organ.id]}`).join(",")}:${customOrgans.map((organ) => `${organ.id}-${!!checkState[organ.id]}`).join(",")}`;
  const onLoaded = useCallback((id: number) => {
    setMeshStates((states) => states[id] !== "loading" ? states
      : admitQueuedMeshes({ ...states, [id]: "loaded" }, organIds.current));
  }, []);
  const onFailed = useCallback((id: number) => {
    setMeshStates((states) => states[id] !== "loading" ? states
      : admitQueuedMeshes({ ...states, [id]: "failed" }, organIds.current));
  }, []);
  const retryFailed = () => {
    // useGLTF also caches rejected requests. Clear only those entries, leaving
    // successful scenes and their materials mounted.
    for (const organ of failedOrgans) useGLTF.clear(organ.url);
    setMeshStates((states) => {
      const next = { ...states };
      for (const organ of failedOrgans) next[organ.id] = "queued";
      return admitQueuedMeshes(next, organIds.current);
    });
    setMeshAttempts((attempts) => {
      const next = { ...attempts };
      for (const organ of failedOrgans) next[organ.id] = (next[organ.id] ?? 0) + 1;
      return next;
    });
  };

  if (manifestError) return <div className="mesh-viewer-error" role="alert">
    <MeshUnavailableState onSwitchToVolume={onSwitchToVolume} />
    <button type="button" onClick={() => { focusAfterRetry.current = true; setManifestAttempt((attempt) => attempt + 1); }}>Retry 3D meshes</button>
  </div>;
  if (!manifest || loading || !checkState || checkState.length === 0) {
    return <div role="status">Loading 3D segmentation...</div>;
  }
  return (
    <div style={{ display: "flex", width: "100%", height: "100%" }}>
      <main ref={paneRef} tabIndex={-1} style={{ flex: 1, minWidth: 0, position: "relative" }}>
        {/*
          preserveDrawingBuffer is REQUIRED for the AI assistant's snapshots.
          WebGL clears the drawing buffer as soon as the frame is composited, so
          without it canvas.toDataURL() reads an already-cleared buffer and the
          captured "3D view" is a black rectangle. data-bodymaps-3d marks the
          canvas so the capture helper picks this one and never an unrelated
          canvas that happens to sit in the same pane.
        */}
        <ErrorBoundary resetKey={String(canvasAttempt)} fallback={<div role="alert">
          <span>3D segmentation unavailable.</span>
          <MeshUnavailableState onSwitchToVolume={onSwitchToVolume} />
          <button type="button" onClick={() => { focusAfterRetry.current = true; setCanvasAttempt(attempt => attempt + 1); }}>Retry 3D meshes</button>
        </div>}>
        <Canvas
          camera={{ position: [0, 250, -650], fov: 45, near: 0.1, far: 5000 }}
          gl={{ preserveDrawingBuffer: true, antialias: true }}
          // Drawn only when something changes: redrawing millions of see-through triangles nonstop froze the page.
          // The camera controls, the framing and every prop change ask for a frame by themselves.
          frameloop="demand"
          onCreated={(state) => {
            registerMeshRoot(state);
            state.gl.domElement.setAttribute("data-bodymaps-3d", "1");
            ignoreUnchangedSize(state);
            state.gl.domElement.addEventListener("webglcontextrestored", () => state.invalidate());
          }}
        >
          <color attach="background" args={["#050505"]} />
          <ambientLight intensity={0.7} />
          <directionalLight position={[300, 500, 300]} intensity={1.2} />
            <Bounds margin={1.2}>
              <InitialMeshBounds bounds={manifest.bounds} loadedCount={loadedCount} />
              <RestoreOpeningBounds enabled={fitVisible} bounds={manifest.bounds} />
              {fitVisible && <RefitToVisibleOrgans groupRef={meshGroupRef} signature={fitSignature} />}
              <group ref={meshGroupRef}>
                {organs.map((organ) => {
                  // Once a catalog organ is edited, use a surface extracted
                  // from the current labelmap after edits settle. Until then,
                  // retain the pre-baked mesh for fast initial loading.
                  if (liveOrganIds.has(organ.id) && (meshStates[organ.id] === "loaded" || meshStates[organ.id] === "failed")) return null;
                  const packedScene = packedScenes[organ.id];
                  if (packedScene) {
                    return (
                      <PackedOrganMesh
                        key={`packed:${organ.id}`}
                        organ={organ}
                        scene={packedScene}
                        visible={shows(organ.id)}
                        opacity={opacityOf(organ)}
                        color={colorOf(organ)}
                        shell={seeThrough(organ)}
                        behind={ivory(organ)}
                      />
                    );
                  }
                  // In pack mode, only mount individual useGLTF for organs whose shard fell back.
                  if (useMeshPack && !fallbackIds[organ.id]) return null;
                  // Admit only two individual network loads at a time. Completed meshes
                  // stay mounted, and retries wait without displacing active loads.
                  if (meshStates[organ.id] === "queued") return null;
                  return (
                    <OrganLoadBoundary key={`${organ.id}:${meshAttempts[organ.id] ?? 0}`} id={organ.id} onFailed={onFailed}>
                      <Suspense fallback={null}>
                        <OrganMesh
                          organ={organ}
                          visible={shows(organ.id)}
                          opacity={opacityOf(organ)}
                          color={colorOf(organ)}
                          shell={seeThrough(organ)}
                          behind={ivory(organ)}
                          onLoaded={onLoaded}
                        />
                      </Suspense>
                    </OrganLoadBoundary>
                  );
                })}
                {liveOrgans.filter((organ) => checkState[organ.id]).map((organ) => (
                  <LiveSegmentMesh
                    key={organ.id}
                    segmentIndex={organ.id}
                    maskRevision={maskRevisions[organ.id] ?? 0}
                    color={labelColorMap[organ.id] ?? [255, 255, 255, 255]}
                    visible={shows(organ.id)}
                    opacity={opacityOf({ id: organ.id, name: organ.label })}
                    manifestCenter={manifest.center as [number, number, number]}
                  />
                ))}
              </group>
            </Bounds>
          <MeshDetail groupRef={meshGroupRef} ready={loadedCount + failedOrgans.length >= organs.length} />
          <CrosshairCamera viewRef={crosshairView} drawRef={drawCrosshair} />
          <OrbitControls makeDefault />
        </Canvas>
        <CrosshairOverlay position={crosshairPosition} bounds={manifest.bounds} viewRef={crosshairView} drawRef={drawCrosshair} />
        <div className="mesh-viewer-status">
          <span role="status" aria-live="polite">
            {organs.length === 0 ? "No 3D meshes available." : `${loadedCount} of ${organs.length} meshes loaded.`}
            {loadingCount > 0 && ` ${loadingCount} loading.`}
            {queuedCount > 0 && ` ${queuedCount} queued.`}
            {failedOrgans.length > 0 && ` ${failedOrgans.length} unavailable.`}
          </span>
          {failedOrgans.length > 0 && <button type="button" onClick={retryFailed}>Retry failed meshes</button>}
        </div>
        </ErrorBoundary>
      </main>
    </div>
  );
}
