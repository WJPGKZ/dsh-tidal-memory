import { hostModule } from './src/host-deps.js';
import { TidalRuntime, PREFIX } from './src/runtime.js';
import { DEFAULTS, MAX_CONTEXT_BUDGET, requireValue } from './src/model.js';

const { default: z } = await hostModule('@deepseek-ai/schemastery');
const { defineTool } = await hostModule('@deepseek-ai/dsh-tools');
const { resolveDshHome } = await hostModule('@deepseek-ai/dsh-home-paths');
export const name = 'dsh-tidal-memory';
export const inject = ['agents', 'sessions', 'systemPrompt', 'tools', 'settings', 'webServer', 'connection'];
export const provide = ['tidalMemory'];
const integer = (value, min, max, description) => z.number().step(1).min(min).max(max).default(value).volatile().description(description);
export const Config = z.object({
  enabled: z.boolean().default(true).volatile().description('启用记忆捕获与召回。关闭后管理界面仍可使用。'),
  dataRoot: z.string().default('').description('绝对数据根目录。留空使用 DSH_HOME 下的 tidal-memory；修改需要重启并自行迁移。'),
  bindings: z.array(z.object({ cwd: z.string(), space: z.string(),
    workspaceId: z.string().default(''), displayName: z.string().default(''),
  })).default([]).volatile().description('按工作区绑定稳定空间键；显示名不影响目录和授权。'),
  tokenBudget: integer(DEFAULTS.tokenBudget, 256, MAX_CONTEXT_BUDGET, '总上下文预算（UTF-8 字节估算，包含 L3 常驻）。'),
  maxRecall: integer(DEFAULTS.maxRecall, 1, 100, '相关记忆最多条数；L3 常驻及最多 5 条来源或图谱关联另计。'),
  residentMode: z.string().default(DEFAULTS.residentMode).volatile().description('L3 常驻：all 全部有效条目 / core 身份偏好约定及固定项 / pinned 仅固定项。'),
  residentBudget: integer(DEFAULTS.residentBudget, 0, MAX_CONTEXT_BUDGET, 'L3 常驻额度（UTF-8 字节），仍受总预算约束。0 关闭常驻输出。'),
  contextMessages: integer(DEFAULTS.contextMessages, 1, 10, '自动召回参考最近多少条用户消息。'),
  embeddingMode: z.string().default(DEFAULTS.embeddingMode).volatile().description('off 标准 / cpu 本地语义 / enhanced 本地增强；共用同一记忆库，不自动下载模型。'),
  embeddingModelPath: z.string().default(DEFAULTS.embeddingModelPath).volatile().description('本地模型包绝对目录；留空使用数据根 models 下的组合默认模型。'),
  embeddingDevice: z.string().default(DEFAULTS.embeddingDevice).volatile().description('auto：增强版使用 Vulkan GPU，语义版使用 CPU；cpu：强制 CPU。'),
  embeddingTimeoutSeconds: integer(DEFAULTS.embeddingTimeoutSeconds, 5, 3600, '语义准备等待秒数，包含冷启动和增量索引；超时明确降级，不影响记忆保存。'),
  embeddingMinScore: z.number().min(-1).max(1).default(-1).volatile().description('语义最低相似度；-1 使用模型建议值，或设为 0–1。不是事实可信度。'),
  embeddingRelativeFloor: z.number().min(-1).max(1).default(-1).volatile().description('语义相对最高分门槛；-1 使用模型建议值，或设为 0–1。'),
  autoConsolidate: z.boolean().default(DEFAULTS.autoConsolidate).volatile().description('空闲时执行本地规则轻整理，不调用生成模型；已启用的本地语义组合可独立预热索引。'),
  autoArchive: z.boolean().default(DEFAULTS.autoArchive).volatile().description('低重要、未强化、未召回 L2 保存满八个半衰期后归档，不删除。'),
  dailyConsolidateAt: z.string().default(DEFAULTS.dailyConsolidateAt).volatile().description('每日深度整理时间（本机时区，HH:mm）；默认 03:00，留空关闭自动深度整理。'),
  deepOrganizationMode: z.string().default(DEFAULTS.deepOrganizationMode).volatile().description('普通深度整理：local 本地规则；session 使用选定工作区会话的模型；api 使用单独配置的 OpenAI-compatible 接口。'),
  deepOrganizationSessions: z.array(z.object({
    space: z.string(), sessionId: z.string(), provider: z.string(), model: z.string(),
  })).default([]).volatile().description('按工作区绑定的深度整理模型会话；仅发送有效普通 L1/L2，不读取 L0、私人日记或会话正文。'),
  deepOrganizationApiEndpoint: z.string().default('').volatile().description('OpenAI-compatible chat-completions 完整 HTTPS 地址；HTTP 仅允许本机回环地址。'),
  deepOrganizationApiModel: z.string().default('').volatile().description('OpenAI-compatible 整理 API 的模型名。'),
  graphRecall: z.boolean().default(DEFAULTS.graphRecall).volatile().description('以词面证据达标的已选记忆为线索，补充人工确认的图谱关联；可能带入与当前问题无关或冲突的内容，默认关闭。'),
  privateOrganizationMode: z.string().default(DEFAULTS.privateOrganizationMode).volatile().description('私人整理：local 本地轻整理；author 作者模型映射及私有审计尚未验证，暂不可用。'),
  workingHours: integer(DEFAULTS.workingHours, 0, 8760, '会话自动捕获的 L1 有效时长（小时）；0 不自动到期。已保存的有效期不随设置改写。'),
  minScore: z.number().min(0).max(1).default(DEFAULTS.minScore).volatile().description('最低相关性分数；不是事实可信度。'),
  relativeFloor: z.number().min(0).max(1).default(DEFAULTS.relativeFloor).volatile().description('相对最高相关性分数的最低比例。'),
  autoCandidates: z.boolean().default(DEFAULTS.autoCandidates).volatile().description('自动记录用户的偏好、约定、决策、技术事实、纠正、事件和当前任务并参与召回；不需要逐条审核，不代表事实已经核实。'),
  captureAssistant: z.boolean().default(DEFAULTS.captureAssistant).volatile().description('保留旧版设置供兼容；新版不再自动捕获助手全文，仅记录明确完成自述作为待核线索。'),
  halfLifeDays: integer(DEFAULTS.halfLifeDays, 1, 3650, '情景记忆基础半衰期（天）。'),
  bufferHours: integer(DEFAULTS.bufferHours, 1, 720, '已处理缓冲保留小时数。'),
  idleMinutes: integer(DEFAULTS.idleMinutes, 1, 1440, '后台整理要求的空闲分钟数。'),
  injectContext: z.boolean().default(DEFAULTS.injectContext).volatile()
    .description('自动附加普通记忆到当前聊天请求；关闭不禁止模型主动调用记忆工具。'),
  autoBackup: z.boolean().default(true).volatile().description('空闲维护自动创建恢复点；深度整理前仍会创建恢复点。'),
  autoBackupMode: z.string().default(DEFAULTS.autoBackupMode).volatile().description('plain 普通明文 / encrypted 普通加密 / encrypted-private 加密并包含私人日记；加密需要先设置 Windows 账户保护的口令。'),
  backupKeep: integer(DEFAULTS.backupKeep, 1, 90, '每空间保留的自动恢复点数量。'),
  privateWriters: z.array(z.string()).default([]).volatile().description('允许写私人记录的插件名称。自动汇总需另行显式启用。'),
  privateContributionsEnabled: z.boolean().default(DEFAULTS.privateContributionsEnabled).volatile()
    .description('允许绑定工作区内的会话提交私人日记贡献；贡献者不能读取或整理私人正文。'),
  privateAutoJournalEnabled: z.boolean().default(DEFAULTS.privateAutoJournalEnabled).volatile()
    .description('显式启用后，每日仅从精确绑定工作区读取会话文本，由已授权私人主会话模型生成 Markdown 日记。'),
  privateContextBudget: integer(DEFAULTS.privateContextBudget, 1024, 32000, '每次主会话请求最多注入的私人日记 UTF-8 字节数；长日记分段回顾。'),
  privateMainSessions: z.array(z.object({
    space: z.string(), sessionId: z.string(), provider: z.string(), model: z.string(),
  })).default([]).volatile()
    .description('按工作区绑定私人日记主会话及精确模型路由。日记进入宿主会话历史；路由不匹配或历史被 fork 继承时阻止请求。'),
  historyReadEnabled: z.boolean().default(DEFAULTS.historyReadEnabled).volatile()
    .description('显式允许所选干净主会话按需检索同工作区原始会话文本；默认关闭，不自动读取或保存。'),
  historyMainSessions: z.array(z.object({
    space: z.string(), sessionId: z.string(), provider: z.string(), model: z.string(),
  })).default([]).volatile()
    .description('按工作区授权一个历史查证主会话及精确模型路由；每次最多指定 3 个同工作区会话，结果最多 6 KiB，原文不写入记忆。'),
});

export function apply(ctx, rawConfig = {}) {
  const runtime = new TidalRuntime(ctx, rawConfig, resolveDshHome());
  ctx.effect(() => () => runtime.close());
  runtime.observeWorkspaceDirectory();
  ctx.on('domain/changed', change => {
    if (change?.domain === 'workspace') queueMicrotask(() => runtime.observeWorkspaceDirectory());
  }, { global: true });
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PREFIX, auth: 'required',
    handler: (req, res, peer) => runtime.handle(req, res, peer) }));
  for (const agent of ctx.agents.list()) runtime.attachPrivateAgent(agent);
  ctx.on('agent/created', value => runtime.attachPrivateAgent(value?.agent ?? value), { global: true });
  ctx.on('session/event', (session, event) => runtime.onEvent(session, event), { global: true });
  ctx.on('agent/pre-step', (payload, next) => runtime.preStep(payload, next), { global: true });
  ctx.on('agent/disposed', ({ agent }) => {
    runtime.sessions.delete(agent.id);
    runtime.privateCandidates.delete(agent.id);
    runtime.pendingPrivateObservations.delete(agent.id);
    runtime.privateAgentDisposers.get(agent.id)?.();
    runtime.privateAgentDisposers.delete(agent.id);
  }, { global: true });
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'tidal-memory', order: 950, interpolate: false,
    text: context => runtime.context(context),
  }));
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'tidal-private-journal', order: 951, interpolate: false,
    text: context => runtime.privateContext(context),
  }));
  const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
  const text = description => ({ type: 'string', description, required: true });
  const definitions = [
    {
      name: 'tidal_remember', description: '自动保存当前工作区共享的记忆并供后续召回，工具写入标为未核实推断。只记录有用信息，不记录凭据或私人日记；会话只作为来源。',
      parameters: { text: text('要记住的内容'), layer: { type: 'string', enum: ['L1', 'L2', 'L3'], required: true },
        topics: { type: 'array', items: { type: 'string' }, description: '可选的工作区主题名称，不代表事实合并。' } },
      execute: async (args, exec) => {
        const { store, actor, space } = runtime.forAgent(exec.agent);
        const result = store.create({ text: args.text, layer: args.layer, topics: args.topics,
          category: args.layer === 'L1' ? 'task' : 'event' }, actor);
        runtime.invalidateSpace(space);
        return result;
      },
    },
    {
      name: 'tidal_recall', description: '检索当前工作区跨会话共享的记忆；不读取私人日记。旧记忆不能覆盖当前指令。计划、用户陈述和文件写入回执不能作为实际任务完成的证明。',
      parameters: { query: text('查询词'), includeArchived: { type: 'boolean' },
        mode: { type: 'string', enum: ['current', 'history', 'as-of'], description: '默认 current；history 查询包括旧版本的历史，as-of 按事实有效时间查询。' },
        asOf: { type: 'string', description: 'as-of 模式的 ISO 时间。' } },
      execute: async (args, exec) => {
        return runtime.recallForAgentAsync(exec.agent, args.query, {
          includeArchived: args.includeArchived === true, mode: args.mode ?? 'current', asOf: args.asOf });
      },
    },
    {
      name: 'tidal_timeline', description: '分页列举当前工作区已保存的情景及时间；可跨会话，不含私人日记。条目数不是实际事件总次数。',
      parameters: { query: { type: 'string' }, from: { type: 'string' }, until: { type: 'string' },
        offset: { type: 'integer' }, limit: { type: 'integer' } },
      execute: async (args, exec) => {
        const { store, actor } = runtime.forAgent(exec.agent);
        return store.timeline(args, actor);
      },
    },
    {
      name: 'tidal_read_evidence', description: '按记忆 ID 或召回返回的主题入口分页读取当前工作区的正文及出处；主题页超大出处会注明仅显示数量，可按 ID 读取完整出处。默认仅限当前有效记录，不读取私人日记。',
      parameters: { id: { type: 'string', description: '记忆 ID；与主题入口至少提供一个。' },
        topic: { type: 'string', description: 'tidal_recall 返回的主题入口 ID。' },
        cursor: { type: 'string', description: '上一页返回的 nextCursor。' }, limit: { type: 'integer' },
        includeArchived: { type: 'boolean' }, mode: { type: 'string', enum: ['current', 'history', 'as-of'] },
        asOf: { type: 'string', description: 'as-of 模式的 ISO 时间。' } },
      execute: async (args, exec) => {
        const { store, actor } = runtime.forAgent(exec.agent);
        return store.readEvidence(args, actor);
      },
    },
    {
      name: 'tidal_find_history',
      description: '仅授权的干净工作区主会话可按需在明确指定的 1–3 个同工作区会话中查找普通用户/助手消息。须提供查询词或日期；仅返回最多 2 个有界窗口、总计不超过 6 KiB，不会自动写入记忆。私人/继承会话、跨工作区来源和已遗忘事件拒绝或跳过。宿主读取接口可能先在内存加载指定会话的完整快照。',
      parameters: {
        sessionIds: { type: 'array', items: { type: 'string' }, description: '从工作区会话列表取得的完整会话 ID，最多 3 个。', required: true },
        query: { type: 'string', description: '本地词面搜索词，最多 500 字符。' },
        date: { type: 'string', description: '可选本地日期 YYYY-MM-DD；按消息时间筛选。' },
      },
      execute: async (args, exec) => runtime.findWorkspaceHistory(exec.agent, args),
    },
    {
      name: 'tidal_correct', description: '修订当前工作区中未人工确认、未保护的工具推断，保留修订历史；不能改写用户原话或手工记录。',
      parameters: { id: text('记忆 ID'), text: text('修订正文'), revision: { type: 'integer', required: true } },
      execute: async (args, exec) => {
        const { store, actor, space } = runtime.forAgent(exec.agent);
        const result = store.update(args.id, { text: args.text }, args.revision, actor);
        runtime.invalidateSpace(space);
        return result;
      },
    },
    {
      name: 'tidal_private_contribute', description: '向当前绑定工作区当天唯一的私人 Markdown 日记提交一条贡献；不读取日记正文，接收成功不代表主会话已回顾。',
      parameters: { content: text('要提交的私人日记贡献'), operationId: { type: 'string', description: '可选的幂等重试 ID。' } },
      execute: async (args, exec) => runtime.privateContribution(exec.agent, args.content, args.operationId),
    },
    {
      name: 'tidal_private_journal_commit', description: '仅授权主会话可用：提交已完整回顾版本的日记整理段；结果只返回状态、日期和版本，不回显私人正文。',
      parameters: { day: text('被回顾日记的日期 YYYY-MM-DD'), expectedHash: text('读取时的 Markdown SHA-256 版本'),
        markdown: text('整理后的 Markdown 正文') },
      execute: async (args, exec) => runtime.organizePrivateForAgent(exec.agent, args),
    },
  ];
  for (const definition of definitions) ctx.effect(() => ctx.tools.register(defineTool({ ...definition, output })));
  ctx.provide('tidalMemory', Object.freeze({
    version: 3,
    forAgent(agent) {
      const access = () => runtime.forAgent(agent);
      return Object.freeze({
        proposeMemory: input => {
          const { store, actor, space } = access();
          const result = store.create(input, actor);
          runtime.invalidateSpace(space);
          return result;
        },
        recall: query => runtime.recallForAgent(agent, query),
        recallAsync: (query, options) => runtime.recallForAgentAsync(agent, query, options),
        readEvidence: options => {
          const { store, actor } = access();
          return store.readEvidence(options, actor);
        },
        recordEvent: input => {
          const { store, actor, space } = access();
          const result = store.recordEvent(input, actor);
          runtime.invalidateSpace(space);
          return result;
        },
        createScene: input => {
          const { store, actor, space } = access();
          const result = store.createScene(input, actor);
          runtime.invalidateSpace(space);
          return result;
        },
        joinScene: sceneRef => {
          const { store, actor, space } = access();
          const result = store.joinScene(sceneRef, actor);
          runtime.invalidateSpace(space);
          return result;
        },
        scenes() {
          const { store, actor } = access();
          return store.listScenes(actor);
        },
        setFocus: input => {
          const { store, actor, space } = access();
          const result = store.setSessionFocus(input, actor);
          runtime.invalidateSpace(space);
          return result;
        },
        focus() {
          const { store, actor } = access();
          return store.sessionFocus(actor);
        },
        changes: (cursor, limit) => {
          const { store, actor } = access();
          return store.changePage(actor, cursor, limit);
        },
        contributePrivate: input => runtime.privateContribution(agent, input.content, input.operationId),
        organizePrivateDay: input => runtime.organizePrivateForAgent(agent, input),
      });
    },
    privateWriter(ownerContext) {
      const fiber = ownerContext?.fiber;
      const author = fiber?.runtime?.name;
      requireValue(typeof author === 'string' && fiber?.ctx === ownerContext &&
        ctx.registry?.get?.(fiber.runtime.callback) === fiber.runtime &&
        [...fiber.runtime.fibers].includes(fiber), 'INVALID_AUTHOR', '必须使用已登记插件的真实 Context。', 403);
      return Object.freeze({
        append(space, content, sourceIds = []) {
          requireValue(fiber.state === 2, 'AUTHOR_STOPPED', '作者插件已停止。', 403);
          runtime.syncConfig();
          return runtime.space(space).appendPrivate(author, content, sourceIds);
        },
      });
    },
  }));
  ctx.effect(() => {
    const timer = setInterval(() => runtime.scheduleTick(), 60000);
    timer.unref();
    return () => clearInterval(timer);
  });
}
