import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import type { MeshPackManifest, MeshPackShard } from "../../types";

let sharedLoaderPromise: Promise<GLTFLoader> | null = null;

async function getGltfLoader(): Promise<GLTFLoader> {
  if (!sharedLoaderPromise) {
    sharedLoaderPromise = (async () => {
      if (MeshoptDecoder && "ready" in MeshoptDecoder) {
        await (MeshoptDecoder as unknown as { ready: Promise<void> }).ready;
      }
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      return loader;
    })();
  }
  return sharedLoaderPromise;
}

export async function parseGlbArrayBuffer(buffer: ArrayBuffer): Promise<THREE.Group> {
  const loader = await getGltfLoader();
  return new Promise<THREE.Group>((resolve, reject) => {
    loader.parse(
      buffer,
      "",
      (gltf) => resolve(gltf.scene),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

export function disposeSceneResources(root: THREE.Object3D): void {
  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    child.geometry?.dispose();
    if (Array.isArray(child.material)) {
      for (const m of child.material) m.dispose();
    } else if (child.material) {
      child.material.dispose();
    }
  });
}

export type StreamMeshPackOptions = {
  signal: AbortSignal;
  maxDecodeConcurrency?: number;
  parseGlb?: (buffer: ArrayBuffer, organId: number) => Promise<THREE.Group>;
  onOrganDecoded: (organId: number, scene: THREE.Group, timing: { decodeMs: number }) => void;
  onFallbackOrgans: (organIds: number[], shardId: string, reason: unknown) => void;
};

const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Streams all balanced binary shards in parallel, slicing and decoding each
 * embedded GLB the moment its byte range arrives on the wire.
 *
 * Any failed shard or corrupted entry triggers `onFallbackOrgans` so the viewer
 * seamlessly falls back to individual per-organ GLB URLs without losing other organs.
 */
export async function streamMeshPack(
  pack: MeshPackManifest,
  options: StreamMeshPackOptions,
): Promise<void> {
  const {
    signal,
    maxDecodeConcurrency = 2,
    parseGlb = (buf) => parseGlbArrayBuffer(buf),
    onOrganDecoded,
    onFallbackOrgans,
  } = options;

  let activeDecodes = 0;
  const decodeQueue: Array<() => void> = [];
  const runDecode = <T,>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        activeDecodes += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            activeDecodes -= 1;
            const next = decodeQueue.shift();
            if (next) next();
          });
      };
      if (activeDecodes < maxDecodeConcurrency) start();
      else decodeQueue.push(start);
    });

  const processShard = async (shard: MeshPackShard): Promise<void> => {
    const entries = [...shard.entries].sort((a, b) => (a.offset + a.length) - (b.offset + b.length));
    const handled = new Set<number>();
    const pendingDecodes: Promise<void>[] = [];

    const fallbackRemaining = (reason: unknown) => {
      if (signal.aborted) return;
      const remaining = entries.map((e) => e.id).filter((id) => !handled.has(id));
      for (const id of remaining) handled.add(id);
      if (remaining.length > 0) {
        onFallbackOrgans(remaining, shard.id, reason);
      }
    };

    const scheduleEntry = (organId: number, buffer: ArrayBuffer, start: number, end: number) => {
      handled.add(organId);
      const p = runDecode(async () => {
        if (signal.aborted) return;
        const t0 = performance.now();
        try {
          const scene = await parseGlb(buffer.slice(start, end), organId);
          if (signal.aborted) {
            disposeSceneResources(scene);
            return;
          }
          onOrganDecoded(organId, scene, { decodeMs: performance.now() - t0 });
        } catch (err) {
          if (!signal.aborted) {
            onFallbackOrgans([organId], shard.id, err);
          }
        }
        // Yield briefly between decodes so 2D viewer scrolling and UI remain responsive.
        await yieldToMain();
      });
      pendingDecodes.push(p);
    };

    try {
      const res = await fetch(shard.url, { signal, credentials: "same-origin" });
      if (!res.ok) {
        throw new Error(`Shard ${shard.id} fetch failed: HTTP ${res.status}`);
      }

      const reader = res.body?.getReader?.();
      if (reader) {
        const buf = new Uint8Array(shard.bytes);
        let received = 0;
        let nextIdx = 0;

        try {
          while (true) {
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              return;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (received + value.byteLength > buf.byteLength) {
              throw new Error(`Shard ${shard.id} overflow: expected ${buf.byteLength} bytes`);
            }
            buf.set(value, received);
            received += value.byteLength;

            while (nextIdx < entries.length && received >= entries[nextIdx].offset + entries[nextIdx].length) {
              const entry = entries[nextIdx++];
              scheduleEntry(entry.id, buf.buffer, entry.offset, entry.offset + entry.length);
            }
          }
        } finally {
          reader.releaseLock();
        }

        if (received < shard.bytes) {
          throw new Error(`Shard ${shard.id} truncated: got ${received}/${shard.bytes} bytes`);
        }
      } else {
        const ab = await res.arrayBuffer();
        if (signal.aborted) return;
        if (ab.byteLength !== shard.bytes) {
          throw new Error(`Shard ${shard.id} size mismatch: got ${ab.byteLength}/${shard.bytes} bytes`);
        }
        for (const entry of entries) {
          if (signal.aborted) return;
          scheduleEntry(entry.id, ab, entry.offset, entry.offset + entry.length);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      fallbackRemaining(err);
    }

    await Promise.allSettled(pendingDecodes);
  };

  await Promise.allSettled(pack.shards.map((shard) => processShard(shard)));
}
