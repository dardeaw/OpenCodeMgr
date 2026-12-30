// src/services/opencode-api-service.mjs
// OpenCode V2 HTTP API adapter. SQLite remains the fallback for older nodes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function getTarget(node) {
  if (!node || (node.type !== 'local' && node.id !== 'local')) return null;

  const home = os.homedir();
  const configDir = node.configDir || path.join(home, '.config', 'opencode');
  const registrationPaths = unique([
    path.join(home, '.local', 'state', 'opencode', 'service.json'),
    path.join(home, 'Library', 'Application Support', 'opencode', 'service.json')
  ]);
  let registration = null;
  for (const file of registrationPaths) {
    const value = readJson(file);
    if (value?.url) {
      registration = value;
      break;
    }
  }

  const privatePaths = unique([
    path.join(configDir, 'service.json'),
    path.join(home, '.config', 'opencode', 'service.json')
  ]);
  let privateConfig = null;
  for (const file of privatePaths) {
    const value = readJson(file);
    if (value?.password) {
      privateConfig = value;
      break;
    }
  }

  const url = process.env.OPENCODE_URL || registration?.url || node.apiUrl;
  if (!url) return null;
  const passwords = unique([
    process.env.OPENCODE_PASSWORD,
    registration?.password,
    privateConfig?.password,
    node.apiPassword
  ]);
  return {
    url,
    passwords,
    version: registration?.version || ''
  };
}

async function apiRequest(target, pathname, options = {}) {
  const passwords = target.passwords.length ? target.passwords : [null];
  let lastError = null;

  for (const password of passwords) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const headers = {};
      if (password) {
        headers.authorization = 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
      }
      const response = await fetch(new URL(pathname, target.url), {
        method: options.method || 'GET',
        headers,
        signal: controller.signal
      });
      if (response.status === 401 && passwords.length > 1) {
        lastError = new Error('OpenCode API authentication failed');
        continue;
      }
      if (!response.ok) {
        throw new Error(`OpenCode API HTTP ${response.status}`);
      }
      if (response.status === 204) return null;
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    } catch (error) {
      lastError = error;
      if (error.message === 'OpenCode API authentication failed' && passwords.length > 1) continue;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('OpenCode API request failed');
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function modelName(model) {
  if (!model) return '';
  if (typeof model === 'string') return model;
  return model.id || model.modelID || '';
}

export function mapOpenCodeApiSession(session, version = '') {
  const time = session.time || {};
  const tokens = session.tokens || {};
  const location = session.location || {};
  return {
    id: session.id,
    title: session.title || '(未命名對話)',
    directory: location.directory || session.directory || '',
    model: modelName(session.model),
    time_created: numberOrZero(time.created ?? session.time_created),
    time_updated: numberOrZero(time.updated ?? session.time_updated),
    tokens_input: numberOrZero(tokens.input ?? session.tokens_input),
    tokens_output: numberOrZero(tokens.output ?? session.tokens_output),
    message_count: numberOrZero(session.message_count ?? session.messageCount),
    part_count: numberOrZero(session.part_count ?? session.partCount),
    parent_id: session.parentID || session.parentId || session.parent_id || '',
    size_bytes: numberOrZero(session.size_bytes ?? session.sizeBytes),
    agent: session.agent || '',
    version: session.version || version || '2.0',
    tokens_reasoning: numberOrZero(tokens.reasoning ?? session.tokens_reasoning),
    cost: numberOrZero(session.cost)
  };
}

function mapApiPart(part, message, index) {
  const time = part.time || {};
  if (part.data) {
    return {
      id: part.id || `${message.id}-part-${index}`,
      time_created: numberOrZero(time.created ?? part.time_created),
      data: part.data
    };
  }
  const data = { ...part };
  if (part.type === 'tool') {
    data.tool = part.name || part.tool || '';
    data.state = part.state || {};
  }
  return {
    id: part.id || `${message.id}-part-${index}`,
    time_created: numberOrZero(time.created ?? part.time_created ?? message.time?.created),
    data
  };
}

function mapApiMessage(message) {
  const time = message.time || {};
  const metadata = message.metadata || {};
  const content = Array.isArray(message.content) ? message.content : [];
  const parts = content.map((part, index) => mapApiPart(part, message, index));
  if (parts.length === 0 && message.text) {
    parts.push({
      id: `${message.id}-text`,
      time_created: numberOrZero(time.created ?? message.time_created),
      data: { type: 'text', text: message.text }
    });
  }
  return {
    id: message.id,
    time_created: numberOrZero(time.created ?? message.time_created),
    role: message.type || message.role || (metadata.model ? 'assistant' : 'user'),
    agent: message.agent || metadata.agent || '',
    model: message.model || metadata.model || {},
    parts
  };
}

export async function listOpenCodeApiSessions(node, workspace = 'all') {
  const target = getTarget(node);
  if (!target) return null;
  const sessions = [];
  const seenCursors = new Set();
  let cursor = null;

  // The session endpoint is paginated too. Keep the legacy 300-item UI cap in
  // the caller, but fetch every page here so older records are not truncated.
  for (let page = 0; page < 100; page += 1) {
    const params = new URLSearchParams({ limit: '200' });
    if (cursor) params.set('cursor', cursor);
    else params.set('order', 'desc');
    if (workspace && workspace !== 'all') params.set('directory', workspace);
    const payload = await apiRequest(target, `/api/session?${params.toString()}`);
    if (!payload || !Array.isArray(payload.data)) return null;
    sessions.push(...payload.data.map((session) => mapOpenCodeApiSession(session, target.version)));

    const nextCursor = payload.cursor?.next || (typeof payload.cursor === 'string' ? payload.cursor : null);
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (workspace && workspace !== 'all') {
    return sessions.filter((session) => session.directory === workspace);
  }
  return sessions;
}

async function getApiMessages(target, encodedId) {
  const messages = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ limit: '200' });
    if (cursor) params.set('cursor', cursor);
    else params.set('order', 'asc');
    try {
      const payload = await apiRequest(
        target,
        `/api/session/${encodedId}/message?${params.toString()}`
      );
      if (!Array.isArray(payload?.data)) break;
      messages.push(...payload.data.map(mapApiMessage));
      cursor = payload.cursor?.next || null;
      if (!cursor) break;
    } catch {
      // Keep any pages already fetched; metadata remains available.
      break;
    }
  }
  return messages;
}

export async function getOpenCodeApiSession(node, sessionId) {
  const target = getTarget(node);
  if (!target) return null;
  const encodedId = encodeURIComponent(sessionId);
  const payload = await apiRequest(target, `/api/session/${encodedId}`);
  const session = payload?.data || payload;
  if (!session?.id) return null;

  const messages = await getApiMessages(target, encodedId);
  return {
    session: mapOpenCodeApiSession(session, target.version),
    messages
  };
}

function databaseFile(node) {
  const home = os.homedir();
  const candidates = unique([
    process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming', 'rune-opencode.stable', 'opencode.sqlite')
      : '',
    path.join(home, '.local', 'share', 'opencode', 'opencode.sqlite'),
    path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
    node.dbPath
  ]);
  return candidates.find((file) => file && fs.existsSync(file)) || '';
}

function fileSize(file, suffix = '') {
  try {
    return fs.statSync(file + suffix).size;
  } catch {
    return 0;
  }
}

export async function getOpenCodeApiStats(node) {
  const target = getTarget(node);
  if (!target) return null;
  const payload = await apiRequest(target, '/api/experimental/session/stats');
  const data = payload?.data || payload;
  if (!data || typeof data.sessions !== 'number') return null;

  let sessions = [];
  try {
    sessions = await listOpenCodeApiSessions(node, 'all') || [];
  } catch {
    // Stats remain useful even if the list endpoint is unavailable.
  }
  const workspaceMap = new Map();
  for (const session of sessions) {
    const directory = session.directory || 'unknown';
    workspaceMap.set(directory, (workspaceMap.get(directory) || 0) + 1);
  }
  const dbPath = databaseFile(node);
  return {
    db_path: dbPath,
    size_bytes: dbPath ? fileSize(dbPath) : 0,
    wal_bytes: dbPath ? fileSize(dbPath, '-wal') : 0,
    session_count: numberOrZero(data.sessions) + numberOrZero(data.subagents),
    message_count: numberOrZero(data.prompts),
    part_count: numberOrZero(data.steps),
    workspaces: [...workspaceMap.entries()].map(([directory, count]) => ({ directory, count }))
  };
}

export async function deleteOpenCodeApiSession(node, sessionId) {
  const target = getTarget(node);
  if (!target) return false;
  await apiRequest(target, `/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  return true;
}
