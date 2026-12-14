import { MAX_RECALL_QUERY_LENGTH, requireValue } from './model.js';

export function recallQuery(text) {
  if (text.length <= MAX_RECALL_QUERY_LENGTH) return text.toWellFormed();
  const half = Math.floor((MAX_RECALL_QUERY_LENGTH - 1) / 2);
  return `${text.slice(0, half)}\n${text.slice(-(MAX_RECALL_QUERY_LENGTH - half - 1))}`.toWellFormed();
}

export function recallWindow(state, focus, limit) {
  const pending = state.pendingQueries ?? [];
  const focusText = [focus.task?.text, focus.scene?.title].filter(Boolean).join(' ');
  const recent = (state.recent ?? []).map(item => item.text);
  const queries = [focusText, ...recent, ...pending].filter(Boolean).slice(-limit);
  const query = pending.at(-1) ?? (state.query ? recallQuery(state.query) : focusText);
  return { query, contextQueries: queries.filter(text => text !== query).reverse(), pending: pending.length > 0 };
}

export function verifyPrivateRoute(main, config, candidate, state, blocked) {
  requireValue(main && !blocked && state?.state !== 'inherited' &&
    (!candidate || (main.space === candidate.space && candidate.provider === main.provider && candidate.model === main.model)) &&
    config?.provider === main.provider && config.model === main.model,
  'PRIVATE_ROUTE_UNAUTHORIZED', '私人日记主会话或模型路由未获授权，已在模型请求前阻止。', 403);
}
