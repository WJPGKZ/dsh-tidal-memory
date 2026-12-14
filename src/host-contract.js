import { canonicalCwd, requireValue } from './model.js';

export function managementRejection(connection, req, peer) {
  if (typeof connection?.requestRejection === 'function') return connection.requestRejection(req);
  requireValue(typeof connection?.admit === 'function', 'AUTH_UNAVAILABLE', '宿主认证服务不可用。', 503);
  return peer?.principal?.kind === 'owner' && peer.signal?.aborted === false ? undefined : 403;
}

export function sessionMetadata(projections, cache, header, live) {
  const keys = ['title', 'modelSelection'];
  if (live) return projections?.getProjections?.(live, keys) ?? projections?.cachedSnapshot?.(live);
  if (typeof projections?.getProjectionsFromCache === 'function') {
    const current = projections.getProjectionsFromCache(header, keys);
    if (current) return current;
    const old = projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true });
    return { values: { title: old?.values?.title } };
  }
  return cache?.cachedSnapshot?.(header) ?? cache?.cachedPredecessorTitle?.(header);
}

export function activeWorkspace(binding, local, registry) {
  if (!binding || local?.error || (local && (canonicalCwd(local.cwd) !== canonicalCwd(binding.cwd) ||
    (binding.workspaceId && local.id !== binding.workspaceId)))) return undefined;
  const id = binding.workspaceId || local?.id;
  if (!id) return binding;
  const row = registry?.get?.(id);
  return row?.id === id && canonicalCwd(row.path) === canonicalCwd(binding.cwd) ? binding : undefined;
}
