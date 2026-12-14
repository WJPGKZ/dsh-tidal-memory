# Contributing

Tidal Memory uses workspace-shared, four-layer memory for DeepSeek Harness 0.3.0-rc.2 and 0.2.2-rc.5. Capture, deterministic classification and local rule-based consolidation do not call a model. Optional model-assisted consolidation uses the configured host or API route; embedding inference is local, with BGE-small CPU and Qwen3/Vulkan packs kept outside plugin code.

## Areas where help is welcome

- Tests and labeled, synthetic benchmarks for local classification and recall.
- Chinese and mixed-language rule coverage, especially false-positive and conflicting-memory cases.
- Local embedding adapters and quality benchmarks. Preserve the model-free edition, explicit lexical fallback, workspace-isolated indexes, and source/time checks. Vectors must never decide whether a memory is true or safe to merge.
- Graph navigation and recall evaluation. Keep L0 and private journals out of ordinary indexes, retain manual decisions across rebuild and backup, and recheck source revisions, eligibility, and forgetting before returning results. Semantic suggestions are not verified facts. Graph-assisted recall stays off by default until the effectiveness, privacy, and performance gates all pass.
- Future memory-organizer adapters. No `MemoryModelProvider` registration or execution interface exists yet. Design it explicitly; adapters must be opt-in, return proposals rather than write directly, and document exactly what data leaves the machine. Host-model extraction and query expansion are deferred, not silently enabled by the reference plan.

New local-rule and tool memories are automatically recallable; human approval is not a normal ingestion prerequisite. Automatic eligibility must not imply verified truth. Preserve provenance, conflict isolation, optional human correction, and protection against tools rewriting user statements. Future adapters must use the same validated store boundary rather than mutate databases directly.

## Privacy requirements

Do not include real conversation histories, private journal entries, credentials, API keys, personal databases, or embedding vectors derived from private data in issues, pull requests, fixtures, or benchmarks. Use synthetic data only. Private journal content must remain outside ordinary retrieval, generated views, and plaintext backups.

New backups exclude L0 records/history and source excerpts, including encrypted backups. Selected L1-L3 memory text is still sensitive. Test the entire snapshot, not just its `records` array; do not silently delete or rewrite old backups to satisfy a retention claim.

## Checks

Run the relevant checks before opening a pull request:

```powershell
pnpm install:host
pnpm install:rc2
pnpm test:rc2
pnpm test
pnpm test:host
pnpm check
pnpm test:ui
pnpm bench:graph
pnpm bench 10000
```

Core compatibility targets DeepSeek Harness `0.2.2-rc.5` and `0.3.0-rc.2` on Node.js 24. Run each fixture in its own process with `TIDAL_HOST_MODULES` unset. `tests/core-requests.mjs` exercises both real agent loops with synthetic memory and an in-process transport; this does not certify the desktop UI or an external provider.

For first-turn contention, set `TIDAL_MODEL_ROOT` to the directory containing the installed `models` folder and run `node scripts/bench-semantic.mjs --first-turn`. Run separately from the test suite. `firstMs` measures pre-step through context assembly, not provider latency. Stage totals overlap: `syncMs` includes index queueing and model work, including background work after the foreground returns. The same-space and cross-space probes interrupt five new documents after the third inference. Compare document calls, final indexed counts, hits and repeated-run medians, not a single cold start. The probe uses temporary stores and prints aggregate data only.

With the same model root, `node scripts/bench-semantic.mjs --contrast` writes `.preview/semantic-contrast.json` separately from the default 200 labels. Six synthetic pairs differ by project, environment or decision. For each direction, measure the top five query-channel picks with both records present, then repeat in a separate store with the target side withheld. `both` is exposure, not a ranking error; `wrongFirstOfPair` counts only co-retrieved pairs with the distractor ahead. `withheldDistractor` counts returns of the designated alternative when the target is absent. In the initial run all three modes ranked the target ahead in 12/12 but also returned the alternative in 12/12 withheld cases. This probes candidate selection, not final answers or real-world accuracy. Do not tune thresholds against these examples.

Host dependencies are pinned in `tests/host-fixture`, separately from the plugin package. Missing or mismatched dependencies fail the tests instead of skipping. The CI host step exercises the real host agent loop up to a fake transport's received request; it does not call a provider or cover compaction and long-conversation continuity.

The benchmark compares a pinned original 0.1.0 commit with the working tree in separate processes. Its labeled development fixtures include unrelated active tasks and known semantic misses; they are not representative field data. Keep the failing semantic probes, report metric denominators and negative-query counts, and do not claim competitor or general-quality improvements from these fixtures. Local results go to `.preview/benchmark.json`.

With installed local model packs, `scripts/evaluate-graph-semantic.mjs` measures the exact shipped suggestion thresholds; `scripts/evaluate-graph-recall.mjs` compares against the pinned 0.6.1 baseline. Set `TIDAL_GRAPH_SPLIT=challenge` for confirmed-edge hard negatives. That challenge currently fails: a confirmed navigation link can still be irrelevant to the current query. Keep this failure visible rather than replacing it with a favorable fixture or enabling graph recall by default.
