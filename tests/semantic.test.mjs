import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TidalRuntime, ADMIN } from '../src/runtime.js';
import { MemorySpace } from '../src/store.js';
import { semanticChunks } from '../src/semantic-index.js';
import { MemoryError, hash } from '../src/model.js';
import { readModelPack, normalizedVector, packFile } from '../src/embedding.js';
import { packBackup, restoreBackup } from '../src/transfer.js';

class TestEmbedding {
  constructor() {
    this.calls = [];
    this.state = {};
    this.wait = Promise.resolve();
  }
  configure(config) {
    this.key = JSON.stringify([config.embeddingMode, config.embeddingModelPath]);
    this.pack = { fingerprint: hash(this.key), modelId: 'synthetic-local', dimension: 32,
      chunkSize: 384, minScore: 0.7, relativeFloor: 0.9 };
  }
  async ready() {
    await this.wait;
    if (this.closed) throw new MemoryError('CLOSED', 'test model closed');
    return this.pack;
  }
  async embed(texts, kind) {
    this.calls.push({ texts, kind });
    return texts.map(text => {
      const vector = new Float32Array(32);
      vector[/SQLite|PostgreSQL|数据库|数据保存/.test(text) ? 0 : /帆船|水上运动/.test(text) ? 1 : 31] = 1;
      return vector;
    });
  }
  pause() { this.wait = new Promise(resolve => { this.resume = resolve; }); }
  reload() { this.key += ':reload'; this.pack.fingerprint = hash(this.key); }
  async close() { this.closed = true; this.resume?.(); }
}
function fixture(t, patch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tidal-semantic-'));
  const cwd = join(root, 'workspace'), embedding = new TestEmbedding();
  const config = { dataRoot: root, embeddingMode: 'cpu', autoBackup: false, residentBudget: 0,
    bindings: [{ cwd, space: 'shared' }], privateWriters: ['test-author'], ...patch };
  const agent = { id: 'session-b', session: { id: 'session-b', header: { cwd }, snapshotEvents: () => [] } };
  const ctx = { agents: { get: id => id === agent.id ? agent : undefined, list: () => [agent] },
    settings: { describe: () => [] }, logger: { warn() {} } };
  const runtime = new TidalRuntime(ctx, config, root, { embedding });
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, runtime, embedding, agent, config, store: runtime.space('shared') };
}
const message = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const admit = text => async () => ({ kind: 'accept', messages: [message(text)] });

test('mixed semantic, resident and association recall keeps nullable scores lossless', async t => {
  const { runtime, store, agent } = fixture(t, { residentBudget: 16000 });
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  const resident = store.create({ layer: 'L3', text: 'stable background' }, ADMIN);
  const association = store.create({ layer: 'L2', text: 'second evidence', parents: [memory.id] }, ADMIN);
  const result = await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  const picked = new Map(result.picked.map(item => [item.id, item]));
  assert.equal(picked.size, 3);
  assert.equal(picked.get(memory.id).semanticScore, 1);
  assert.ok(picked.get(memory.id).fusionScore > 0);
  assert.equal(picked.get(resident.id).semanticScore, null);
  assert.equal(picked.get(resident.id).fusionScore, 0);
  assert.equal(picked.get(association.id).semanticScore, null);
  assert.equal(picked.get(association.id).fusionScore, null);
});

test('semantic recall indexes only ordinary persistent memory and reaches every async surface', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite', sessionId: 'session-a' }, ADMIN);
  store.capture({ text: 'BUFFER_CANARY', sessionId: 's', eventId: 1, role: 'user' });
  store.appendPrivate('test-author', 'PRIVATE_CANARY');
  const result = await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.ok(result.picked.some(item => item.id === memory.id && item.semanticScore === 1));
  assert.equal(result.semanticStatus.state, 'ready');
  assert.equal(store.semanticIndex.status().indexed, 1);
  assert.equal(JSON.stringify(embedding.calls).includes('CANARY'), false);
  assert.equal(JSON.stringify(store.snapshot()).includes('vector'), false);
  const api = await runtime.api('POST', '/recall', new URLSearchParams({ space: 'shared' }), { query: '数据保存在哪里？' });
  assert.ok(api.picked.some(item => item.id === memory.id));
  assert.equal(runtime.recallForAgent(agent, '数据保存在哪里？').semanticStatus.state, 'lexical');
  await assert.rejects(runtime.recallForAgentAsync({ ...agent, id: 'intruder' }, '数据保存在哪里？'), { code: 'NO_AGENT' });
});

test('first admitted input supplies semantic recall before capture, strengthening waits for its real event', async t => {
  const { runtime, store, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.preStep({ agent }, admit('数据保存在哪里？'));
  assert.equal(store.db('L0').prepare('SELECT count(*) AS n FROM memories').get().n, 0);
  assert.match(runtime.context({ agent }), /SQLite/);
  assert.equal(store.raw(memory.id).recallCount, 0);
  const event = { type: 'user/message', seq: 1, time: Date.now(), data: message('数据保存在哪里？') };
  runtime.onEvent(agent.session, event);
  runtime.onEvent(agent.session, event);
  assert.equal(store.raw(memory.id).recallCount, 1);
});

test('exact identifiers use lexical evidence without starting embeddings and do not confuse prefixes', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const exact = store.create({ layer: 'L2', text: '宿主版本为 0.2.2-rc.5。' }, ADMIN);
  const prefix = store.create({ layer: 'L2', text: '另一版本为 0.2.2-rc.50。' }, ADMIN);
  embedding.pause();
  const result = await runtime.recallForAgentAsync(agent, '0.2.2-rc.5');
  assert.equal(result.semanticStatus.state, 'exact');
  assert.equal(result.picked[0].id, exact.id);
  assert.equal(result.picked.find(item => item.id === exact.id).reason,
    '精确标识符匹配（不等于事实验证）');
  assert.equal(result.picked.find(item => item.id === prefix.id)?.reason,
    undefined);
  assert.equal(embedding.calls.length, 0);
  await runtime.preStep({ agent }, admit('0.2.2-rc.5'));
  assert.match(runtime.context({ agent }), /0\.2\.2-rc\.5/);
  assert.doesNotMatch(runtime.context({ agent }), /语义联想尚未完整就绪/);
  assert.equal(embedding.calls.length, 0);
});

test('exact identifier boundaries reject longer dotted versions and file extensions', t => {
  const { store, agent } = fixture(t);
  const exact = store.create({ layer: 'L2', text: '版本 0.2.2-rc.5。文件 index.js。' }, ADMIN);
  const longer = store.create({ layer: 'L2', text: '版本 0.2.2-rc.5.1，文件 index.js.map。' }, ADMIN);
  const prefix = store.create({ layer: 'L2', text: '版本 1.0.2.2-rc.5。' }, ADMIN);
  for (const query of ['0.2.2-rc.5', 'index.js']) {
    const ids = store.exactIdentifierRecords(query, { sessionId: agent.id }).map(record => record.id);
    assert.ok(ids.includes(exact.id));
    assert.equal(ids.includes(longer.id), false);
    assert.equal(ids.includes(prefix.id), false);
  }
});

test('exact identifier lookup checks matches beyond the first FTS candidates', t => {
  const { store, agent } = fixture(t);
  const filler = Array.from({ length: 60 }, (_, index) => `filler${index}`).join(' ');
  const wanted = store.create({ layer: 'L2', text: `0.2.2-rc.5 ${filler}` }, ADMIN);
  for (let index = 0; index < 205; index++)
    store.create({ layer: 'L2', text: `0.2.2-rc.5.${index}` }, ADMIN);
  assert.equal(store.searchRecords('0.2.2-rc.5', {
    persistentOnly: true, mode: 'all', statuses: ['active'], limitPerLayer: 200,
  }).some(record => record.id === wanted.id), false);
  const ids = store.exactIdentifierRecords('0.2.2-rc.5', { sessionId: agent.id }).map(record => record.id);
  assert.deepEqual(ids, [wanted.id]);
});

test('private-history sessions never embed automatic or explicitly requested queries', async t => {
  const { runtime, store, embedding, agent, config } = fixture(t);
  agent.session.requestContext = () => ({ provider: 'synthetic', model: 'test' });
  config.privateMainSessions = [{ space: 'shared', sessionId: agent.id, provider: 'synthetic', model: 'test' }];
  runtime.syncConfig();
  runtime.privateAgentDisposers.set(agent.id, () => {});
  runtime.privateSessionRegistry().markExposed({ sessionId: agent.id, space: 'shared',
    lineageId: store.lineageId, provider: 'synthetic', model: 'test', now: new Date().toISOString() });
  store.create({ layer: 'L3', text: '允许使用的普通背景', pinned: true }, ADMIN);
  await runtime.preStep({ agent }, admit('PRIVATE_QUERY_CANARY'));
  runtime.context({ agent });
  assert.equal(embedding.calls.some(call => JSON.stringify(call).includes('PRIVATE_QUERY_CANARY')), false);
  assert.equal(runtime.sessions.get(agent.id).query, '');
  const result = await runtime.recallForAgentAsync(agent, 'PRIVATE_QUERY_CANARY');
  assert.equal(result.semanticStatus.state, 'privacy-lexical');
  assert.equal(embedding.calls.length, 0);
  assert.equal(JSON.stringify(store.traces(ADMIN)).includes('PRIVATE_QUERY_CANARY'), false);
});

test('credential-shaped messages do not enter ordinary capture, recall traces or embeddings', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const text = '记住：api_key = sk-synthetic1234567890abcdef';
  await runtime.preStep({ agent }, admit(text));
  runtime.onEvent(agent.session, { type: 'user/message', seq: 1, time: Date.now(), data: message(text) });
  assert.equal(store.all().some(record => JSON.stringify(record).includes('synthetic1234567890abcdef')), false);
  assert.equal(JSON.stringify(store.traces(ADMIN)).includes('synthetic1234567890abcdef'), false);
  assert.equal(JSON.stringify(embedding.calls).includes('synthetic1234567890abcdef'), false);
  assert.equal(runtime.lastError.code, 'SENSITIVE_CONTENT_SKIPPED');
  await assert.rejects(runtime.recallForAgentAsync(agent, text), { code: 'SENSITIVE_QUERY_EXCLUDED' });
});

test('index revisions update without recomputing unchanged content; edits and forgetting remove old vectors', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  let memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  const documentCalls = () => embedding.calls.filter(call => call.kind === 'document').length;
  assert.equal(documentCalls(), 1);
  store.recordRetrieval(memory.id, 'new-evidence');
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.equal(documentCalls(), 1);
  memory = store.raw(memory.id);
  store.update(memory.id, { text: '我喜欢帆船。' }, memory.revision, ADMIN);
  assert.equal(store.semanticIndex.status().indexed, 0);
  const oldQuery = await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.equal(oldQuery.picked.some(item => item.id === memory.id), false);
  assert.equal(documentCalls(), 2);
  const fresh = await runtime.recallForAgentAsync(agent, '水上运动');
  assert.ok(fresh.picked.some(item => item.id === memory.id));
  store.forget(memory.id, ADMIN);
  assert.equal(store.semanticIndex.db.prepare('SELECT count(*) AS n FROM vectors').get().n, 0);
  assert.equal((await runtime.recallForAgentAsync(agent, '水上运动')).picked.length, 0);
});

test('unchanged preparation and usage reinforcement perform no semantic document writes', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  const db = store.semanticIndex.db;
  db.exec(`CREATE TEMP TABLE document_writes (kind TEXT NOT NULL);
    CREATE TEMP TRIGGER document_inserted AFTER INSERT ON main.documents BEGIN INSERT INTO document_writes VALUES('insert'); END;
    CREATE TEMP TRIGGER document_updated AFTER UPDATE ON main.documents BEGIN INSERT INTO document_writes VALUES('update'); END;
    CREATE TEMP TRIGGER document_deleted AFTER DELETE ON main.documents BEGIN INSERT INTO document_writes VALUES('delete'); END;`);
  const documentsBefore = embedding.calls.filter(call => call.kind === 'document').length;
  await store.semanticIndex.sync(embedding);
  store.recordRetrieval(memory.id, 'new-evidence');
  await store.semanticIndex.sync(embedding);
  assert.equal(embedding.calls.filter(call => call.kind === 'document').length, documentsBefore);
  assert.equal(db.prepare('SELECT count(*) AS n FROM document_writes').get().n, 0);
  assert.ok((await runtime.recallForAgentAsync(agent, '数据保存在哪里？')).picked.some(item => item.id === memory.id));
});

test('semantic result cache respects actor, time mode, eligibility transitions and usage revisions', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  let now = Date.parse('2026-01-01T00:00:00Z');
  runtime.clock = () => new Date(now);
  const old = store.create({ layer: 'L2', text: 'SQLite old',
    validUntil: '2026-01-02T00:00:00Z' }, ADMIN);
  const future = store.create({ layer: 'L2', text: 'SQLite future',
    validFrom: '2026-01-02T00:00:00Z' }, ADMIN);
  const query = '数据保存在哪里？';
  assert.deepEqual((await runtime.recallForAgentAsync(agent, query)).picked.map(item => item.id), [old.id]);
  const search = store.semanticIndex.search.bind(store.semanticIndex);
  let searches = 0;
  store.semanticIndex.search = (...args) => { searches++; return search(...args); };
  const queryCalls = embedding.calls.filter(call => call.kind === 'query').length;
  store.recordRetrieval(old.id, 'cache-evidence');
  assert.deepEqual((await runtime.recallForAgentAsync(agent, query)).picked.map(item => item.id), [old.id]);
  assert.equal(searches, 0);
  const history = await runtime.recallForAgentAsync(agent, query, { mode: 'history' });
  assert.deepEqual(new Set(history.picked.map(item => item.id)), new Set([old.id, future.id]));
  const past = await runtime.recallForAgentAsync(agent, query, { mode: 'as-of', asOf: '2025-12-31T12:00:00Z' });
  assert.deepEqual(past.picked.map(item => item.id), [old.id]);
  await runtime.recallAsync(store, ADMIN, query);
  assert.equal(searches, 3);
  now = Date.parse('2026-01-02T00:00:00Z');
  assert.deepEqual((await runtime.recallForAgentAsync(agent, query)).picked.map(item => item.id), [future.id]);
  assert.equal(searches, 4);
  assert.equal(embedding.calls.filter(call => call.kind === 'query').length, queryCalls);
});

test('idle maintenance prewarms only ordinary vectors and foreground work can preempt it', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  store.capture({ text: 'BUFFER_CANARY', sessionId: 's', eventId: 1, role: 'user' });
  store.appendPrivate('test-author', 'PRIVATE_CANARY');
  const embed = embedding.embed.bind(embedding);
  let started, release;
  const startedDocument = new Promise(resolve => { started = resolve; });
  const pausedDocument = new Promise(resolve => { release = resolve; });
  let pause = true;
  embedding.embed = async (texts, kind) => {
    if (kind === 'document' && pause) {
      pause = false;
      started();
      await pausedDocument;
    }
    return embed(texts, kind);
  };
  await runtime.tick(true, 'shared');
  await startedDocument;
  const foreground = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await new Promise(resolve => setImmediate(resolve));
  release();
  const result = await foreground;
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(result.semanticStatus.state, 'ready');
  assert.ok(result.picked.some(item => item.id === memory.id));
  assert.equal(store.semanticIndex.status().indexed, 1);
  assert.equal(JSON.stringify(embedding.calls).includes('CANARY'), false);
  assert.equal(embedding.calls.filter(call => call.kind === 'document').length, 1);
});

test('idle prewarm prioritizes the last real conversation, ignores unbound events and deduplicates work', async t => {
  const { runtime, config, store, agent, embedding, root } = fixture(t, { idleMinutes: 1 });
  config.bindings.push({ space: 'aaa', cwd: join(root, 'aaa') });
  runtime.syncConfig();
  const other = runtime.space('aaa');
  other.create({ layer: 'L2', text: 'older project' }, ADMIN);
  store.create({ layer: 'L2', text: 'active project' }, ADMIN);
  runtime.onEvent(agent.session, { type: 'user/message', seq: 1, time: Date.now(), data: message('hello') });
  await runtime.tick();
  assert.equal(embedding.calls.length, 0);
  const later = Date.now() + 120000;
  runtime.clock = () => new Date(later);
  embedding.pause();
  await runtime.tick();
  assert.equal(runtime.requestPrewarm(other).state, 'busy');
  agent.session.header.cwd = join(root, 'unbound');
  runtime.onEvent(agent.session, { type: 'turn/start', data: { turn: 2 } });
  await runtime.preStep({ agent }, admit('ignored'));
  embedding.resume();
  await Promise.all([...runtime.jobs]);
  assert.match(embedding.calls[0].texts[0], /active project/);
  assert.equal(other.semanticIndex.status().indexed, 1);
  assert.equal(runtime.semanticTasks.size, 0);
});

test('a paused background space waits for both foreground queries and preserves the queued space', async t => {
  const { runtime, embedding, store, agent } = fixture(t);
  const background = runtime.space('background'), queued = runtime.space('queued');
  for (const text of ['first doc', 'second doc']) background.create({ layer: 'L2', text }, ADMIN);
  queued.create({ layer: 'L2', text: 'third doc' }, ADMIN);
  store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const queries = Promise.withResolvers(), finish = Promise.withResolvers();
  const embed = embedding.embed.bind(embedding);
  let count = 0, paused = false;
  embedding.embed = async (texts, kind) => {
    if (kind === 'document' && !paused) {
      paused = true;
      started.resolve();
      await release.promise;
    }
    if (kind === 'query' && ++count === 2) { queries.resolve(); await finish.promise; }
    return embed(texts, kind);
  };
  runtime.requestPrewarm(background, true);
  runtime.requestPrewarm(queued, true);
  await started.promise;
  const a = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  const b = runtime.recallForAgentAsync(agent, '数据库');
  release.resolve();
  await queries.promise;
  const first = await Promise.race([a, b]);
  const progress = background.semanticIndex.status().indexed;
  const waiting = !queued.semanticIndex;
  finish.resolve();
  await Promise.all([a, b, ...runtime.jobs]);
  assert.equal(first.semanticStatus.state, 'ready');
  assert.equal(progress, 1);
  assert.ok(waiting);
  assert.equal(background.semanticIndex.status().indexed, 2);
  assert.equal(queued.semanticIndex.status().indexed, 1);
  assert.equal(embedding.calls.filter(call => call.kind === 'document').length, 4);
});

test('handoff rechecks edited and forgotten documents before committing the foreground batch', async t => {
  const { runtime, embedding, store, agent } = fixture(t);
  const records = ['SQLite old', 'SQLite remove', 'SQLite keep'].map(text => store.create({ layer: 'L2', text }, ADMIN));
  const embed = embedding.embed.bind(embedding);
  let foreground, calls = 0;
  embedding.embed = async (texts, kind) => {
    const vectors = await embed(texts, kind);
    if (kind === 'document' && ++calls === 3) {
      foreground = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
      store.update(records[0].id, { text: '帆船' }, records[0].revision, ADMIN);
      store.forget(records[1].id, ADMIN);
    }
    return vectors;
  };
  runtime.requestPrewarm(store, true);
  await Promise.allSettled([...runtime.jobs]);
  const result = await foreground;
  assert.equal(result.semanticStatus.state, 'ready');
  assert.equal(calls, 4);
  assert.deepEqual(result.picked.map(row => row.id), [records[2].id]);
  assert.equal(store.semanticIndex.status().indexed, 2);
});

test('privacy changes during prewarm prevent even a completed document from entering a foreground batch', async t => {
  const { runtime, embedding, store, agent } = fixture(t);
  store.create({ layer: 'L2', text: 'SQLite', sessionId: 'prior-session' }, ADMIN);
  const embed = embedding.embed.bind(embedding);
  let foreground;
  embedding.embed = async (texts, kind) => {
    if (kind === 'document' && !foreground) {
      foreground = runtime.recallForAgentAsync(agent, '数据库');
      runtime.privateSessionRegistry().markExposed({ sessionId: 'prior-session', space: store.name,
        lineageId: store.lineageId, provider: 'synthetic', model: 'test', now: new Date().toISOString() });
    }
    return embed(texts, kind);
  };
  runtime.requestPrewarm(store, true);
  await Promise.allSettled([...runtime.jobs]);
  const result = await foreground;
  assert.equal(result.picked.length, 0);
  assert.equal(store.semanticIndex.status().indexed, 0);
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(runtime.semanticTasks.size, 0);
});

test('a partial long document is never committed when prewarm yields to a different space', async t => {
  const { runtime, embedding, agent } = fixture(t);
  const other = runtime.space('other');
  other.create({ layer: 'L2', text: 'long '.repeat(1400) }, ADMIN);
  const embed = embedding.embed.bind(embedding);
  let foreground, duringQuery;
  embedding.embed = async (texts, kind) => {
    if (kind === 'document' && !foreground) {
      assert.equal(texts.length, 16);
      foreground = runtime.recallForAgentAsync(agent, '数据库');
    }
    if (kind === 'query') duringQuery = other.semanticIndex.status().indexed;
    return embed(texts, kind);
  };
  runtime.requestPrewarm(other, true);
  await Promise.all([...runtime.jobs]);
  await foreground;
  assert.equal(duringQuery, 0);
  assert.equal(other.semanticIndex.status().indexed, 1);
});

test('unbinding a paused prewarm discards uncommitted vectors and settles queued jobs', async t => {
  const { runtime, store, embedding, config } = fixture(t);
  store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const embed = embedding.embed.bind(embedding);
  embedding.embed = async (...args) => { started.resolve(); await release.promise; return embed(...args); };
  runtime.requestPrewarm(store, true);
  runtime.requestPrewarm(runtime.space('queued'), true);
  await started.promise;
  config.bindings = [];
  runtime.syncConfig();
  release.resolve();
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(store.semanticIndex.status().indexed, 0);
  assert.equal(runtime.semanticTasks.size, 0);
  assert.equal(runtime.jobs.size, 0);
  assert.equal(runtime.lastError, null);
});

test('background failure releases the queue and shutdown cancels queued preparations', async t => {
  const { runtime, store, embedding } = fixture(t);
  const other = runtime.space('other');
  store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  other.create({ layer: 'L2', text: 'other' }, ADMIN);
  const embed = embedding.embed.bind(embedding);
  embedding.embed = async (...args) => {
    embedding.embed = embed;
    throw new MemoryError('TEST_FAILURE', 'synthetic failure');
  };
  runtime.requestPrewarm(store, true);
  runtime.requestPrewarm(other, true);
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(runtime.lastError.code, 'TEST_FAILURE');
  assert.equal(other.semanticIndex.status().indexed, 1);
  embedding.pause();
  runtime.requestPrewarm(store, true);
  runtime.requestPrewarm(other, true);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.close();
  assert.equal(runtime.semanticTasks.size, 0);
  assert.equal(runtime.jobs.size, 0);
});

test('a late embedding cannot replace a record changed or forgotten while it was running', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  const embed = embedding.embed.bind(embedding);
  let started, release;
  const startedDocument = new Promise(resolve => { started = resolve; });
  const pausedDocument = new Promise(resolve => { release = resolve; });
  let pause = true;
  embedding.embed = async (texts, kind) => {
    if (kind === 'document' && pause) {
      pause = false;
      started();
      await pausedDocument;
    }
    return embed(texts, kind);
  };
  const first = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await startedDocument;
  store.update(memory.id, { text: '我喜欢帆船。' }, memory.revision, ADMIN);
  release();
  const stale = await first;
  assert.equal(stale.picked.some(item => item.id === memory.id), false);
  assert.equal(stale.semanticStatus.state, 'partial');
  const current = await runtime.recallForAgentAsync(agent, '水上运动');
  assert.ok(current.picked.some(item => item.id === memory.id));
  store.forget(memory.id, ADMIN);
  assert.equal((await runtime.recallForAgentAsync(agent, '水上运动')).picked.length, 0);
});

test('a late embedding cannot recreate vectors forgotten by another process in the same lineage', async t => {
  const { root, runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  restoreBackup(root, 'other-process-copy', packBackup(store), '', store.config);
  const embed = embedding.embed.bind(embedding);
  let started, release;
  const startedDocument = new Promise(resolve => { started = resolve; });
  const pausedDocument = new Promise(resolve => { release = resolve; });
  embedding.embed = async (texts, kind) => {
    if (kind === 'document') { started(); await pausedDocument; }
    return embed(texts, kind);
  };
  const pending = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await startedDocument;
  const script = `
    import { MemorySpace } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)};
    const space = new MemorySpace(process.argv[1], 'other-process-copy');
    try { space.forget(process.argv[2], { admin: true }); } finally { space.close(); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, root, memory.id],
    { encoding: 'utf8', timeout: 15000 });
  release();
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const result = await pending;
  assert.equal(result.picked.some(item => item.id === memory.id), false);
  assert.equal(store.semanticIndex.db.prepare('SELECT count(*) AS n FROM vectors').get().n, 0);
  assert.equal(store.raw(memory.id), undefined);
});

test('semantic rebuild does not reject unrelated ordinary jobs', async t => {
  const { runtime, store } = fixture(t);
  store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  let finish;
  const ordinaryJob = new Promise(resolve => { finish = resolve; });
  runtime.jobs.add(ordinaryJob);
  try {
    const result = await runtime.api('POST', '/semantic/rebuild', new URLSearchParams({ space: 'shared' }), {});
    assert.equal(result.state, 'ready');
  } finally {
    finish();
    runtime.jobs.delete(ordinaryJob);
  }
});

test('semantic candidates respect time modes, hidden statuses and space boundaries before ranking', async t => {
  const { runtime, store, agent } = fixture(t);
  const old = store.create({ layer: 'L2', text: '过去使用 SQLite。', status: 'superseded', validUntil: '2020-01-01' }, ADMIN);
  const current = store.create({ layer: 'L2', text: '现在使用 PostgreSQL。', validFrom: '2020-01-01' }, ADMIN);
  store.create({ layer: 'L2', text: 'SQLite 待核查', status: 'review' }, ADMIN);
  runtime.space('other').create({ layer: 'L2', text: 'OTHER_SPACE_SQLite' }, ADMIN);
  const result = await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.deepEqual(result.picked.map(item => item.id), [current.id]);
  const past = await runtime.recallForAgentAsync(agent, '数据保存在哪里？', { mode: 'as-of', asOf: '2019-01-01' });
  assert.deepEqual(past.picked.map(item => item.id), [old.id]);
  const history = await runtime.recallForAgentAsync(agent, '数据保存在哪里？', { mode: 'history' });
  assert.equal(history.picked.length, 2);
  await assert.rejects(runtime.recallForAgentAsync(agent, '数据保存在哪里？', { mode: 'as-of' }), { code: 'INVALID_TIME' });
  assert.equal(store.semanticIndex.status().indexed, 2);
});

test('cancelled and configuration-obsolete preparation never injects late semantic results', async t => {
  const { runtime, store, agent, embedding, config } = fixture(t);
  store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  embedding.pause();
  const signal = new AbortController();
  const cancelled = runtime.preStep({ agent, signal: signal.signal }, admit('数据保存在哪里？'));
  await new Promise(resolve => setImmediate(resolve));
  signal.abort();
  await cancelled;
  assert.equal(runtime.sessions.get(agent.id).semantic, undefined);
  embedding.resume();
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(runtime.sessions.get(agent.id).semantic, undefined);
  assert.equal(runtime.semanticQueries.size, 0);
  assert.equal(store.semanticIndex.status().indexed, 0);
  embedding.pause();
  const obsolete = runtime.preStep({ agent }, admit('数据保存在哪里？'));
  await new Promise(resolve => setImmediate(resolve));
  config.embeddingMode = 'off';
  runtime.syncConfig();
  assert.deepEqual(runtime.semanticDiagnostics(store.name).tasks, []);
  embedding.resume();
  await obsolete;
  await Promise.allSettled([...runtime.jobs]);
  assert.equal(runtime.semanticDiagnostics(store.name).lastTask, null);
  assert.equal(runtime.semanticDiagnostics(store.name).index, null);
  assert.equal(runtime.sessions.get(agent.id).semantic, null);
});

test('missing local model is an explicit lexical fallback and does not prevent storage', async t => {
  const { runtime, store, embedding, agent } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  embedding.ready = async () => { throw new MemoryError('MODEL_NOT_INSTALLED', 'synthetic missing model'); };
  await runtime.preStep({ agent }, admit('SQLite'));
  const text = runtime.context({ agent });
  assert.match(text, /SQLite/);
  assert.match(text, /未完整就绪/);
  assert.equal(runtime.lastError.code, 'MODEL_NOT_INSTALLED');
  const result = await runtime.recallForAgentAsync(agent, 'SQLite');
  assert.equal(result.semanticStatus.state, 'degraded');
  assert.ok(result.picked.some(item => item.id === memory.id));
  assert.equal(store.create({ layer: 'L2', text: 'new memory' }, ADMIN).status, 'active');
});

test('switching embedding modes drops obsolete errors, tasks and index status without clearing unrelated errors', async t => {
  const { runtime, config, embedding, agent, store } = fixture(t);
  const status = () => runtime.api('GET', '/status', new URLSearchParams({ space: store.name }));
  embedding.ready = async () => { throw new MemoryError('MODEL_NOT_INSTALLED', 'synthetic missing model'); };
  await runtime.recallForAgentAsync(agent, 'SQLite');
  const failed = await status();
  assert.equal(failed.error.code, 'MODEL_NOT_INSTALLED');
  assert.equal(failed.semantic.index.error.code, 'MODEL_NOT_INSTALLED');
  const other = await runtime.api('GET', '/status', new URLSearchParams({ space: 'other' }));
  assert.equal(other.error, null);
  assert.equal(other.semantic.lastTask, null);
  assert.equal(other.semantic.index, null);
  config.embeddingMode = 'off';
  const off = await status();
  assert.equal(off.error, null);
  assert.equal(off.semantic.lastTask, null);
  assert.equal(off.semantic.index, null);
  runtime.noteError('CAPTURE_FAILED', 'synthetic capture failure', { operation: 'capture', space: store.name });
  config.embeddingMode = 'enhanced';
  embedding.ready = () => assert.fail('reading status should not start a model');
  assert.equal((await status()).error.code, 'CAPTURE_FAILED');
});

test('async tool retrieval rechecks workspace authorization after local preparation', async t => {
  const { runtime, agent, embedding, root } = fixture(t);
  embedding.pause();
  const pending = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await new Promise(resolve => setImmediate(resolve));
  agent.session.header.cwd = join(root, 'unbound');
  embedding.resume();
  await assert.rejects(pending, { code: 'UNBOUND_WORKSPACE' });
});

test('closing while local preparation waits releases pending work', { timeout: 60000 }, async t => {
  const { runtime, agent, embedding } = fixture(t);
  await t.test('shutdown cancels the paused request within 15 seconds after fixture setup', { timeout: 15000 }, async () => {
    embedding.pause();
    const pending = runtime.recallForAgentAsync(agent, '数据保存在哪里？');
    const rejected = assert.rejects(pending, { code: 'CLOSED' });
    await new Promise(resolve => setImmediate(resolve));
    await runtime.close();
    await rejected;
    assert.equal(runtime.jobs.size, 0);
  });
});

test('disabled injection does not invoke embeddings and model changes rebuild only derived data', async t => {
  const { runtime, store, embedding, agent, config } = fixture(t, { injectContext: false });
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.preStep({ agent }, admit('数据保存在哪里？'));
  assert.equal(embedding.calls.length, 0);
  assert.equal(runtime.context({ agent }), '');
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  const before = store.semanticIndex.status().fingerprint;
  config.embeddingModelPath = join(runtime.root, 'different-pack');
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.notEqual(store.semanticIndex.status().fingerprint, before);
  assert.equal(store.raw(memory.id).text, 'SQLite');
});

test('restart into standard mode still purges persisted vectors on forget', async t => {
  const { runtime, store, agent, root } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await runtime.close();
  const reopened = new MemorySpace(root, 'shared', { config: { embeddingMode: 'off' } });
  try {
    assert.equal(reopened.semanticIndex.status().indexed, 1);
    reopened.forget(memory.id, ADMIN);
    assert.equal(reopened.semanticIndex.status().indexed, 0);
  } finally { reopened.close(); }
});

test('incomplete persisted chunks are rebuilt and forgetting clears query caches', async t => {
  const { runtime, store, agent, embedding } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite '.repeat(100) }, ADMIN);
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  store.semanticIndex.db.prepare('DELETE FROM vectors WHERE id=? AND part=0').run(memory.id);
  assert.equal(store.semanticIndex.status().pending, 1);
  const before = embedding.calls.filter(call => call.kind === 'document').length;
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  assert.equal(embedding.calls.filter(call => call.kind === 'document').length, before + 1);
  assert.equal(store.semanticIndex.status().pending, 0);
  assert.ok(runtime.semanticQueries.size);
  store.forget(memory.id, ADMIN);
  assert.equal(runtime.semanticQueries.size, 0);
});

test('corrupt derived index leaves primary data available and can be removed while forgetting', async t => {
  const { runtime, store, agent, root } = fixture(t);
  const memory = store.create({ layer: 'L2', text: 'SQLite' }, ADMIN);
  await runtime.recallForAgentAsync(agent, '数据保存在哪里？');
  await runtime.close();
  const file = join(store.directory, 'indexes', 'semantic.sqlite3');
  writeFileSync(file, 'corrupt derived file');
  const reopened = new MemorySpace(root, 'shared');
  try {
    assert.ok(reopened.errors.some(error => error.code === 'SEMANTIC_INDEX_INVALID'));
    assert.equal(reopened.raw(memory.id).text, 'SQLite');
    reopened.forget(memory.id, ADMIN);
    assert.equal(existsSync(file), false);
  } finally { reopened.close(); }
});

test('chunking preserves long input and validates pack paths and numeric vectors', () => {
  const text = '中文🙂'.repeat(3000);
  const chunks = semanticChunks(text, 384);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => [...chunk].length <= 384 && chunk.isWellFormed()));
  assert.equal(chunks[0] + chunks.slice(1).map(chunk => [...chunk].slice(48).join('')).join(''), text);
  assert.throws(() => packFile(process.cwd(), '..\\outside-model'), { code: 'INVALID_MODEL_PACK' });
  assert.throws(() => readModelPack(join(process.cwd(), 'nonexistent-model-pack')), { code: 'MODEL_NOT_INSTALLED' });
  assert.throws(() => normalizedVector([NaN, 1], 2), { code: 'INVALID_EMBEDDING' });
  assert.throws(() => normalizedVector([0, 0], 2), { code: 'INVALID_EMBEDDING' });
});
