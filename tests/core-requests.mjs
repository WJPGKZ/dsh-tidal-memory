import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostModule } from '../src/host-deps.js';
import { prepareHost } from './host-env.mjs';
import { MemorySpace } from '../src/store.js';
import { DatabaseSync } from 'node:sqlite';

export function coreRequests(directory) {
  prepareHost(directory);
  const modern = directory === 'rc2';
  test(`${directory}: first request, isolation and private routing`, async t => {
    const load = name => hostModule(`@deepseek-ai/${name}`);
    const { Context } = await load('cordis');
    const { createUserMessage, isAgentLoopRequest } = await load('dsh-llm');
    const ctx = new Context(), requests = [], fibers = [];
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tidal-dual-')));
    t.after(async () => {
      for (const fiber of fibers.reverse()) await fiber.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    const bindings = ['alpha', 'beta'].map(space => ({ space, cwd: join(root, space) }));
    for (const row of bindings) mkdirSync(row.cwd);
    const route = { provider: 'synthetic', model: 'local' };
    let registered;
    ctx.provide('webServer', { register(value) { registered = value; return () => { registered = null; }; } });
    ctx.provide('connection', modern ? { admit() { throw new Error('admission belongs to the host'); } } :
      { requestRejection: req => req.denied ? 403 : undefined });
    ctx.provide('settings', { describe: () => [] });
    ctx.provide('llm', { async prepareCall(config) {
      return { config, adapterDefaults: {}, async *stream(request) {
        assert.ok(isAgentLoopRequest(request));
        requests.push(JSON.stringify(request.messages));
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    } });
    async function install(service, config = {}) {
      const fiber = await ctx.plugin(service, config);
      fibers.push(fiber);
      assert.equal(fiber.state, 2, service.name);
    }
    if (modern) {
      const { SessionDataService, ArraySessionData } = await load('dsh-session-data');
      await install(class MemoryData extends SessionDataService {
        async createData(header) {
          return new ArraySessionData({ header, inheritedEventCount: 0, events: [] }, this);
        }
      });
    }
    await install((await load(modern ? 'dsh-session-store' : 'dsh-session')).SessionStore);
    await install((await load('dsh-session-projection')).SessionProjectionRegistry);
    await install((await load('dsh-agent')).AgentRegistry);
    await install((await load('dsh-system-prompt')).SystemPrompt);
    const tools = await load('dsh-tools');
    await install(modern ? tools.ToolsService : tools.ToolRuntime);
    await install(await load(modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'));
    await install((await load('dsh-agent-loop')).AgentLoop);
    const plugin = await import('../index.js');
    const config = { dataRoot: join(root, 'data'), bindings, residentBudget: 0, autoBackup: false,
      privateContributionsEnabled: true, privateMainSessions: [{ ...route, space: 'alpha', sessionId: 'journal' }] };
    const prior = new MemorySpace(config.dataRoot, 'alpha', {
      config: { privateWriters: ['fixture'] }, clock: () => Date.now() - 172800000,
    });
    try { prior.appendPrivate('fixture', 'PRIVATE_SENTINEL'); } finally { prior.close(); }
    await install(plugin, config);
    for (const name of ['remember', 'recall', 'timeline', 'read_evidence', 'find_history', 'correct',
      'private_contribute', 'private_journal_commit']) assert.ok(ctx.tools.get(`tidal_${name}`), name);
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
    async function status(peer, denied = false) {
      const res = { setHeader() {}, end(body) { this.body = body; } };
      await registered.handler({ method: 'GET', url: '/tidal-memory/status?space=alpha', denied }, res, peer);
      assert.doesNotMatch(res.body ?? '', /PRIVATE_SENTINEL/);
      return res.statusCode;
    }
    assert.equal(await status(undefined, true), 403);
    if (modern) {
      assert.equal(await status({ ...owner, principal: { kind: 'guest' } }), 403);
      assert.equal(await status({ ...owner, signal: AbortSignal.abort() }), 403);
    }
    const create = (id, i = 0) => ctx.agentLoop.create(id, route, { cwd: bindings[i].cwd });
    const author = await create('author');
    const api = ctx.tidalMemory.forAgent(author);
    api.proposeMemory({ layer: 'L2', text: 'omega protocol ALPHA_SENTINEL' });
    assert.equal(await status(owner), 200);
    async function send(agent, expected = true, text = 'omega protocol') {
      const count = requests.length;
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
      await agent.whenIdle();
      if (expected && requests.length === count) assert.fail(JSON.stringify(agent.session.snapshotEvents().slice(-3)));
    }
    const reader = await create('reader');
    await send(reader);
    await send(await create('outside', 1));
    assert.equal(requests.length, 2);
    assert.match(requests[0], /ALPHA_SENTINEL/);
    assert.doesNotMatch(requests[0], /PRIVATE_SENTINEL/);
    assert.doesNotMatch(requests[1], /ALPHA_SENTINEL|PRIVATE_SENTINEL/);
    const unsuppress = ctx.systemPrompt.suppressRuntimeContext();
    try { await send(await create('suppressed')); } finally { unsuppress(); }
    assert.doesNotMatch(requests[2], /ALPHA_SENTINEL|PRIVATE_SENTINEL/);
    const journal = await create('journal');
    await send(journal);
    assert.match(requests[3], /PRIVATE_SENTINEL/);
    const db = new DatabaseSync(join(config.dataRoot, 'spaces', 'alpha', 'system', 'private', 'journal.sqlite3'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM journal_observations WHERE session_id=?').get('journal').n, 1);
    } finally { db.close(); }
    if (journal.model?.select) {
      journal.model.select({ ...route, model: 'unapproved' });
      await send(journal, false);
      assert.equal(requests.length, 4);
      journal.model.select(route);
    }
    await fibers.pop().dispose();
    assert.equal(registered, null);
    await install(plugin, { ...config, privateMainSessions: [] });
    await send(journal, false);
    assert.equal(requests.length, 4, 'revoked journal must not reach transport');
    await send(await create('reopened'));
    assert.match(requests[4], /ALPHA_SENTINEL/);
    assert.doesNotMatch(requests[4], /PRIVATE_SENTINEL/);

    await fibers.pop().dispose();
    const rows = ['one', 'two', 'three'].map(id => ({ id, title: '同名项目', path: join(root, id), sessionIds: [] }));
    for (const row of rows) mkdirSync(row.path);
    ctx.provide('workspaceRegistry', { list: () => rows, get: id => rows.find(row => row.id === id) });
    const local = { dataRoot: join(root, 'local'), residentBudget: 0, autoBackup: false,
      bindings: rows.map(row => ({ space: row.id, cwd: row.path, workspaceId: row.id })) };
    async function ask(id, row, text = 'SQLite') {
      row.sessionIds.push(id);
      const agent = await ctx.agentLoop.create(id, route, { cwd: row.path });
      const before = requests.length;
      await send(agent, true, text);
      assert.equal(requests.length, before + 1);
      return requests[before];
    }
    await install(plugin, local);
    const fact = '这个项目用 SQLite 存储。';
    await ask('writer-one', rows[0], fact);
    await fibers.pop().dispose();
    await install(plugin, local);
    assert.ok((await ask('reader-one', rows[0])).includes(fact));
    for (const row of rows) {
      assert.ok(existsSync(join(row.path, '.tidal-memory', '.tidal-owner.json')));
      assert.ok(!existsSync(join(local.dataRoot, 'spaces', row.id)));
      if (row !== rows[0]) assert.ok(!(await ask(`reader-${row.id}`, row)).includes(fact));
    }
    assert.ok(!(await ask('unbound', { path: root, sessionIds: [] })).includes(fact));
    await fibers.pop().dispose();
    await install(plugin, { ...local, injectContext: false });
    assert.ok(!(await ask('no-injection', rows[0])).includes(fact));
  });
}
