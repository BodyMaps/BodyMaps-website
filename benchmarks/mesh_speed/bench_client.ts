import * as THREE from "three";
import { parseGlbArrayBuffer, streamMeshPack, disposeSceneResources } from "../../PanTS-Demo/src/helpers/viewer/meshPackLoader";
import type { MeshManifest } from "../../PanTS-Demo/src/types";

type BenchResult = {
  mode: string;
  organCount: number;
  loadedCount: number;
  fallbackCount: number;
  httpRequests: number;
  manifestMs: number;
  firstMeshMs: number;
  allDecodedMs: number;
  allRenderedMs: number;
  longTaskCount: number;
  longTaskMaxMs: number;
  longTaskTotalMs: number;
  jsHeapMB: number | null;
  renderedMeshes: number;
  error?: string;
};

async function runBench(): Promise<BenchResult> {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") || "pack"; // legacy | legacy_c6 | pack | pack_raw | pack_corrupt_s1
  const concurrency = mode === "legacy_c6" ? 6 : 2;

  const longTasks: number[] = [];
  let observer: PerformanceObserver | null = null;
  if (typeof PerformanceObserver !== "undefined") {
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push(entry.duration);
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch {
      observer = null;
    }
  }

  // Real Three.js WebGL scene + renderer (or graceful fallback if headless software GL unavailable)
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
  camera.position.set(0, 250, 650);
  camera.lookAt(0, 0, 0);
  scene.add(new THREE.AmbientLight(0xffffff, 0.7));
  const dir = new THREE.DirectionalLight(0xffffff, 1.2);
  dir.position.set(300, 500, 300);
  scene.add(dir);

  let renderer: THREE.WebGLRenderer | null = null;
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  document.body.appendChild(canvas);
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(512, 512, false);
  } catch {
    renderer = null;
  }

  const group = new THREE.Group();
  scene.add(group);

  const tStart = performance.now();
  let httpRequests = 1; // manifest
  const manifestUrl = `/api/cases/SYNTH_00000130/mesh-manifest?mode=${encodeURIComponent(mode)}`;
  const res = await fetch(manifestUrl);
  if (!res.ok) throw new Error(`Manifest HTTP ${res.status}`);
  const manifest = (await res.json()) as MeshManifest;
  const manifestMs = performance.now() - tStart;

  let firstMeshMs = -1;
  let loadedCount = 0;
  let fallbackCount = 0;
  const mounted = new Map<number, THREE.Group>();

  const mountOrgan = (organId: number, obj: THREE.Group, cloneScene: boolean) => {
    const target = cloneScene ? obj.clone(true) : obj;
    target.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      child.material = new THREE.MeshStandardMaterial({
        color: new THREE.Color(organId === 33 ? "#e06060" : "#88b8e0"),
        roughness: 0.75,
        metalness: 0.0,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      child.frustumCulled = true;
    });
    group.add(target);
    mounted.set(organId, target);
    loadedCount += 1;
    if (firstMeshMs < 0) {
      firstMeshMs = performance.now() - tStart;
      renderer?.render(scene, camera);
    }
  };

  const loadIndividual = async (organIds: number[], maxConc: number) => {
    const byId = new Map(manifest.organs.map((o) => [o.id, o]));
    let cursor = 0;
    const worker = async () => {
      while (cursor < organIds.length) {
        const id = organIds[cursor++];
        const organ = byId.get(id);
        if (!organ) continue;
        httpRequests += 1;
        const r = await fetch(organ.url);
        if (!r.ok) throw new Error(`Organ ${id} HTTP ${r.status}`);
        const ab = await r.arrayBuffer();
        const gltfScene = await parseGlbArrayBuffer(ab);
        mountOrgan(id, gltfScene, true);
      }
    };
    await Promise.all(Array.from({ length: Math.min(maxConc, organIds.length) }, () => worker()));
  };

  if (mode.startsWith("pack") && manifest.meshPack?.shards?.length) {
    httpRequests += manifest.meshPack.shards.length;
    const controller = new AbortController();
    const fallbackQueue: number[] = [];
    await streamMeshPack(manifest.meshPack, {
      signal: controller.signal,
      maxDecodeConcurrency: 2,
      onOrganDecoded: (organId, obj) => {
        mountOrgan(organId, obj, false);
      },
      onFallbackOrgans: (ids) => {
        fallbackCount += ids.length;
        fallbackQueue.push(...ids);
      },
    });
    if (fallbackQueue.length > 0) {
      await loadIndividual(fallbackQueue, 2);
    }
  } else {
    await loadIndividual(manifest.organs.map((o) => o.id), concurrency);
  }

  const allDecodedMs = performance.now() - tStart;
  renderer?.render(scene, camera);
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const allRenderedMs = performance.now() - tStart;

  observer?.disconnect();
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  const jsHeapMB = mem ? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null;
  const renderedMeshes = mounted.size;

  for (const s of mounted.values()) disposeSceneResources(s);
  renderer?.dispose();

  return {
    mode,
    organCount: manifest.organs.length,
    loadedCount,
    fallbackCount,
    httpRequests,
    manifestMs: Math.round(manifestMs * 10) / 10,
    firstMeshMs: Math.round(firstMeshMs * 10) / 10,
    allDecodedMs: Math.round(allDecodedMs * 10) / 10,
    allRenderedMs: Math.round(allRenderedMs * 10) / 10,
    longTaskCount: longTasks.length,
    longTaskMaxMs: longTasks.length ? Math.round(Math.max(...longTasks) * 10) / 10 : 0,
    longTaskTotalMs: Math.round(longTasks.reduce((a, b) => a + b, 0) * 10) / 10,
    jsHeapMB,
    renderedMeshes,
  };
}

runBench()
  .then((result) => {
    (window as unknown as { __BENCH_RESULT__?: BenchResult }).__BENCH_RESULT__ = result;
  })
  .catch((err) => {
    (window as unknown as { __BENCH_RESULT__?: unknown }).__BENCH_RESULT__ = {
      error: err instanceof Error ? err.message : String(err),
    };
  });
