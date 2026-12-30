// src/services/session-service.mjs
// Session & SQLite Database Maintenance Service

import { getNode, runDbHelperOnNode } from '../core/node-transport.mjs';
import {
  deleteOpenCodeApiSession,
  getOpenCodeApiSession,
  getOpenCodeApiStats,
  listOpenCodeApiSessions
} from './opencode-api-service.mjs';

const LEGACY_LIST_LIMIT = 300;

function mergeSessionLists(apiSessions, legacySessions) {
  const byId = new Map();
  // Prefer the V2 representation when both sources contain the same session.
  for (const session of legacySessions) {
    if (session?.id) byId.set(session.id, session);
  }
  for (const session of apiSessions) {
    if (session?.id) byId.set(session.id, session);
  }
  return [...byId.values()]
    .sort((a, b) => Number(b.time_updated || 0) - Number(a.time_updated || 0))
    .slice(0, LEGACY_LIST_LIMIT);
}

async function readLegacySessions(node, workspace) {
  try {
    const sessions = await runDbHelperOnNode(node, ['sessions', workspace || 'all']);
    return Array.isArray(sessions) ? sessions : null;
  } catch {
    return null;
  }
}

export async function getSessionStats(nodeId = 'local') {
  const node = getNode(nodeId);
  try {
    const stats = await getOpenCodeApiStats(node);
    if (stats) return stats;
  } catch {
    // Fall through to the legacy SQLite helper.
  }
  return await runDbHelperOnNode(node, ['stats']);
}

export async function listSessions(nodeId = 'local', workspace = 'all') {
  const node = getNode(nodeId);
  const selectedWorkspace = workspace || 'all';
  let apiSessions = null;
  try {
    apiSessions = await listOpenCodeApiSessions(node, selectedWorkspace);
  } catch {
    // Fall through to the legacy SQLite helper.
  }

  if (apiSessions !== null) {
    // V2 and the old SQLite file can coexist during an upgrade. Add only
    // legacy-only records; never let a locked/old DB hide a successful V2 read.
    const legacySessions = await readLegacySessions(node, selectedWorkspace);
    return legacySessions ? mergeSessionLists(apiSessions, legacySessions) : apiSessions;
  }
  return await runDbHelperOnNode(node, ['sessions', selectedWorkspace]);
}

export async function getSessionDetail(nodeId = 'local', sessionId) {
  if (!sessionId) throw new Error('Missing session id');
  const node = getNode(nodeId);
  try {
    const detail = await getOpenCodeApiSession(node, sessionId);
    if (detail) return detail;
  } catch {
    // Fall through to the legacy SQLite helper.
  }
  return await runDbHelperOnNode(node, ['detail', sessionId]);
}

export async function deleteSession(nodeId = 'local', sessionId) {
  if (!sessionId) throw new Error('Missing session id');
  const node = getNode(nodeId);
  try {
    const deleted = await deleteOpenCodeApiSession(node, sessionId);
    if (deleted) return { ok: true, source: 'opencode-api-v2' };
  } catch {
    // Fall through to the legacy SQLite helper.
  }
  return await runDbHelperOnNode(node, ['delete', sessionId]);
}

export async function cleanSession(nodeId = 'local', sessionId, options = 'errors,reasoning,outputs,files,steps') {
  if (!sessionId) throw new Error('Missing session id');
  const node = getNode(nodeId);
  const optsStr = Array.isArray(options) ? options.join(',') : String(options || 'errors,reasoning,outputs,files,steps');
  return await runDbHelperOnNode(node, ['clean', sessionId, optsStr]);
}

export async function vacuumDatabase(nodeId = 'local') {
  const node = getNode(nodeId);
  return await runDbHelperOnNode(node, ['vacuum']);
}
