# Dataset mesh-pack canary

The pack stores existing GLBs byte for byte in several balanced shards, with optional offline gzip or Brotli sidecars. The browser decodes a structure when its bytes arrive. Missing or retired shards fall back to the existing individual GLBs. The CT, metadata and mask files are unchanged.

The backend opts in through `BODYMAPS_ENABLE_MESH_PACK=1`. PanTS, AbdomenAtlas (AtlasNet), and CancerVerse cases with a verified pack in their current mesh manifest use it. A case without a pack keeps loading individual meshes. The production API retains its existing authenticated `no-store` policy. The builder assigns a content-derived filename to each shard and keeps old files separate, so a previously issued URL cannot serve bytes from a different pack revision.

## Local benchmark

From a checkout with the frontend dependencies and Playwright Chromium installed:

```sh
python benchmarks/mesh_speed/generate_synthetic_fixture.py
python benchmarks/mesh_speed/run_benchmark.py
```

The generated fixture and benchmark assets stay local. Compare legacy and pack with the same browser and network profile. The bundled fixture is sized like a large case, but has fewer triangles and a different encoding than the live CancerVerse meshes. Use it to measure transport effects. Run the research-lab browser replay before claiming a case-level improvement.

## Stage one case

On a research CPU, copy the live manifest and reference its matching precomputed GLBs from a staging directory. Use the same mask revision and the active mesh directory, including `render_only/shared/<case_id>` when a shared mask is active. Use the current viewer-label manifest for PanTS. Keep mesh generation off the production server.

```sh
python flask-server/scripts/build_mesh_pack.py /path/to/staged-case --shards 4 --verify
```

Verify every entry and each compressed sidecar, then publish the new shard files and manifest for the approved case only. Retain the old manifest and GLB files. Compare `?meshPack=0` with `?meshPack=1` on the same approved case. Check the known label inventory, visual alignment, editing, browser memory and responsiveness, and health and inference status on the server. Repeat for one case in each dataset before publishing more packs.

The optional replay harness accepts a disposable `bm_session` cookie scoped to the target URL. Use it on an authorized lab host. It rejects a run where the requested pack path did not activate. Keep raw credential and case data out of reports.

Remove `meshPack` from the case manifest or turn the feature off to restore individual loads. The offline `--rollback` command removes the manifest entry and keeps the stored assets.
