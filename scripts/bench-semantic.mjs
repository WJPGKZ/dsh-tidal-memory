import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TidalRuntime, ADMIN } from '../src/runtime.js';
import { contrastPairs, semanticCases, semanticNegatives } from '../tests/semantic-fixtures.mjs';
import { SemanticIndex } from '../src/semantic-index.js';

async function firstTurn(mode) {
  const root = mkdtempSync(join(tmpdir(), 'tidal-first-'));
  const agent = { id: 'reader', session: { id: 'reader', header: { cwd: root }, snapshotEvents: () => [] } };
  const runtime = new TidalRuntime({ agents: { get: () => agent, list: () => [agent] },
    settings: { describe: () => [] }, logger: { warn: console.warn } }, {
    dataRoot: root, embeddingMode: mode, bindings: [{ cwd: root, space: 'one' }],
    residentBudget: 0, autoBackup: false, embeddingModelPath: mode === 'off' ? '' :
      join(process.env.TIDAL_MODEL_ROOT, 'models', mode === 'cpu' ? 'bge-small-zh-v1.5' : 'qwen3-embedding-0.6b'),
  }, root);
  try {
    const store = runtime.space('one'), other = runtime.space('two'), model = runtime.embedding;
    const [text, [query]] = semanticCases[0];
    store.create({ layer: 'L2', text }, ADMIN);
    const embed = model.embed.bind(model), ready = model.ready.bind(model);
    let measurement, gate;
    model.ready = async () => {
      const start = performance.now(), pack = await ready();
      measurement.readyMs += performance.now() - start;
      return pack;
    };
    model.embed = async (texts, kind) => {
      const start = performance.now(), result = await embed(texts, kind);
      measurement[kind + 'Ms'] += performance.now() - start;
      if (kind === 'document' && ++measurement.documents === 3 && gate) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return result;
    };
    for (const space of mode === 'off' ? [] : [store, other]) {
      const index = space.semanticIndex = new SemanticIndex(space);
      const sync = index.sync.bind(index);
      index.sync = async (...args) => {
        const start = performance.now();
        const queued = () => { measurement.queueMs += performance.now() - start; };
        index.queue.then(queued, queued);
        try { return await sync(...args); }
        catch (error) {
          if (error.code === 'SEMANTIC_CANCELLED') measurement.cancelled++;
          else measurement.failed++;
          throw error;
        } finally { measurement.syncMs += performance.now() - start; }
      };
      const search = index.search.bind(index);
      index.search = (...args) => {
        const start = performance.now(), hits = search(...args);
        measurement.searchMs += performance.now() - start;
        return hits;
      };
    }
    for (const [i, scenario] of ['cold', 'warm', 'incremental', 'same', 'cross'].entries()) {
      if (mode === 'off' && i > 1) break;
      measurement = { readyMs: 0, documentMs: 0, queryMs: 0, searchMs: 0, queueMs: 0, syncMs: 0,
        documents: 0, cancelled: 0, failed: 0 };
      gate = null;
      const space = scenario === 'cross' ? other : store;
      const added = i < 2 ? 0 : i === 2 ? 1 : 5;
      for (let n = 0; n < added; n++) space.create({ layer: 'L2', text: semanticCases[i * 6 + n][0] }, ADMIN);
      if (i >= 3) {
        gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
        runtime.requestPrewarm(space, true);
        const task = [...runtime.semanticTasks].find(item => item.kind === 'prewarm');
        await Promise.race([gate.started.promise, task.promise.then(() => { throw new Error('Missing preemption point'); })]);
      }
      const start = performance.now();
      const pending = runtime.preStep({ agent }, async () => ({ kind: 'accept', messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${query} ${scenario}` }] },
      ] }));
      await new Promise(resolve => setImmediate(resolve));
      gate?.release.resolve();
      await pending;
      const hit = runtime.context({ agent })?.includes(text);
      const firstMs = performance.now() - start;
      await Promise.allSettled([...runtime.jobs]);
      const indexed = space.semanticIndex?.status().indexed ?? 0;
      const state = runtime.sessions.get(agent.id)?.semantic?.status.state;
      if (!hit || (mode !== 'off' && state !== 'ready')) throw new Error(`${mode} ${scenario}: ${state}, hit=${hit}`);
      console.log(JSON.stringify({ mode, scenario, firstMs, hit, indexed, ...measurement },
        (_, v) => typeof v === 'number' ? Math.round(v * 10) / 10 : v));
    }
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
}

if (!process.env.TIDAL_MODEL_ROOT) throw new Error('Set TIDAL_MODEL_ROOT to the installed local model data root.');
const firstTurnOnly = process.argv.includes('--first-turn');
const contrast = process.argv.includes('--contrast');
if (contrast && firstTurnOnly) throw new Error('Run --contrast separately from --first-turn.');
const cases = contrast ? contrastPairs.flat() : semanticCases;
const report = contrast ? { corpus: 'contrast-v1', labels: cases.length * 2, metrics: {}, ranks: {} } :
  { corpus: 'synthetic-40-v1', labels: 200, metrics: {}, failures: {} };
for (const mode of ['off', 'cpu', 'enhanced']) {
  if (firstTurnOnly) { await firstTurn(mode); continue; }
  const root = mkdtempSync(join(tmpdir(), 'tidal-semantic-bench-'));
  const config = { dataRoot: root, embeddingMode: mode, residentBudget: 0, autoBackup: false,
    ...(mode === 'off' ? {} : { embeddingModelPath: join(process.env.TIDAL_MODEL_ROOT, 'models',
      mode === 'cpu' ? 'bge-small-zh-v1.5' : 'qwen3-embedding-0.6b') }) };
  const runtime = new TidalRuntime({ agents: { list: () => [] }, logger: { warn: line => console.error(line) } }, config, root);
  try {
    const store = runtime.space('benchmark');
    const records = cases.map(([text]) => store.create({ layer: 'L2', text, kind: 'user_statement',
      source: { kind: 'synthetic-fixture' } }, ADMIN));
    const started = performance.now();
    if (mode !== 'off') {
      const ready = await runtime.prepareSemantic(store, ADMIN, '');
      if (ready.status.state !== 'ready') throw new Error(JSON.stringify(ready.status));
    }
    const preparedMs = Math.round(performance.now() - started), failures = [], summary = {};
    if (contrast) {
      const ranks = [];
      for (const [i, [, query]] of cases.entries()) {
        const result = await runtime.recallAsync(store, ADMIN, query);
        if (mode !== 'off' && result.semanticStatus.state !== 'ready') throw new Error(JSON.stringify(result.semanticStatus));
        const ids = result.picked.filter(item => item.channel === 'query').slice(0, 5).map(item => item.id);
        const rank = n => ids.indexOf(records[n].id) + 1 || null;
        ranks.push({ case: i, target: rank(i), distractor: rank(i % 2 ? i - 1 : i + 1) });
      }
      // Withhold one side per pair in each store; never remove records from the positive corpus.
      for (const side of [0, 1]) {
        const subset = runtime.space(`missing-${side}`);
        const alternatives = contrastPairs.map(pair => subset.create({ layer: 'L2', text: pair[1 - side][0],
          kind: 'user_statement', source: { kind: 'synthetic-fixture' } }, ADMIN));
        for (const [n, pair] of contrastPairs.entries()) {
          const result = await runtime.recallAsync(subset, ADMIN, pair[side][1]);
          if (mode !== 'off' && result.semanticStatus.state !== 'ready') throw new Error(JSON.stringify(result.semanticStatus));
          const picked = result.picked.filter(item => item.channel === 'query').slice(0, 5);
          const row = ranks[2 * n + side];
          row.withheldDistractor = picked.some(item => item.id === alternatives[n].id);
          row.withheldEmpty = !picked.length;
        }
      }
      report.ranks[mode] = ranks;
      report.metrics[mode] = {
        queries: ranks.length, hits: ranks.filter(r => r.target).length,
        both: ranks.filter(r => r.target && r.distractor).length,
        wrongFirstOfPair: ranks.filter(r => r.target && r.distractor && r.distractor < r.target).length,
        distractorOnly: ranks.filter(r => !r.target && r.distractor).length,
        neither: ranks.filter(r => !r.target && !r.distractor).length,
        withheldQueries: ranks.length, withheldDistractor: ranks.filter(r => r.withheldDistractor).length,
        withheldEmpty: ranks.filter(r => r.withheldEmpty).length,
      };
      console.log(JSON.stringify({ mode, ...report.metrics[mode] }));
      continue;
    }
    for (const split of ['development', 'heldout']) {
      let hits = 0, reciprocal = 0, negativesRejected = 0;
      const latencies = [];
      for (let i = 0; i < semanticCases.length; i++) {
        const queries = semanticCases[i][1].slice(split === 'development' ? 0 : 2, split === 'development' ? 2 : 4);
        for (const query of queries) {
          const start = performance.now();
          const result = await runtime.recallAsync(store, ADMIN, query);
          latencies.push(performance.now() - start);
          if (mode !== 'off' && result.semanticStatus.state !== 'ready') throw new Error(JSON.stringify(result.semanticStatus));
          const picked = result.picked.filter(item => item.channel === 'query').slice(0, 5);
          const rank = picked.findIndex(item => item.id === records[i].id);
          if (rank >= 0) { hits++; reciprocal += 1 / (rank + 1); }
          else failures.push({ split, case: i, query, expected: records[i].text,
            found: picked.map(item => store.raw(item.id).text) });
        }
      }
      for (const query of semanticNegatives.slice(split === 'development' ? 0 : 20, split === 'development' ? 20 : 40)) {
        const result = await runtime.recallAsync(store, ADMIN, query);
        if (!result.picked.some(item => item.channel === 'query')) negativesRejected++;
        else failures.push({ split, negative: query, found: result.picked.map(item => store.raw(item.id).text) });
      }
      latencies.sort((a, b) => a - b);
      summary[split] = { positives: 80, hitAt5: hits / 80, hits, mrrAt5: reciprocal / 80,
        negatives: 20, negativesRejected, negativeRejection: negativesRejected / 20,
        warmP50Ms: Math.round(latencies[Math.floor(latencies.length * 0.5)]),
        warmP95Ms: Math.round(latencies[Math.floor(latencies.length * 0.95)]) };
    }
    report.metrics[mode] = { preparedMs, ...summary };
    report.failures[mode] = failures;
    console.log(JSON.stringify({ mode, ...report.metrics[mode] }));
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
}
if (!firstTurnOnly) {
  mkdirSync('.preview', { recursive: true });
  writeFileSync(join('.preview', contrast ? 'semantic-contrast.json' : 'semantic-benchmark.json'), JSON.stringify(report, null, 2));
}
