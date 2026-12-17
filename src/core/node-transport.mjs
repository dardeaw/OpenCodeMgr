// src/core/node-transport.mjs
// Cross-Node Transport Layer (Local FS, Paramiko SSH, Jump SSH, and Remote Python DB Helper)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MANAGER_ROOT_DIR = path.resolve(__dirname, '..', '..');
export const BASE_OPENCODE_DIR = path.resolve(MANAGER_ROOT_DIR, '..');
const USER_CONFIG_NODES = path.join(os.homedir(), '.config', 'opencode', 'nodes.json');
export const NODES_CONFIG_FILE = fs.existsSync(path.join(MANAGER_ROOT_DIR, 'nodes.json'))
  ? path.join(MANAGER_ROOT_DIR, 'nodes.json')
  : USER_CONFIG_NODES;
export const RUN_SSH_SCRIPT = path.join(BASE_OPENCODE_DIR, 'run_ssh.py');
export const JUMP_SSH_SCRIPT = path.join(BASE_OPENCODE_DIR, 'jump_ssh.py');
export const LOCAL_DB_HELPER = path.join(MANAGER_ROOT_DIR, 'db_helper.py');

const DEFAULT_NODES = [
  {
    id: 'local',
    name: '💻 本機 (.102 Windows)',
    type: 'local',
    ip: '192.168.68.102',
    configDir: path.join(os.homedir(), '.config', 'opencode'),
    dbPath: path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
  },
  {
    id: 'remote55',
    name: '🌐 Fedora (.55)',
    type: 'ssh',
    ip: '192.168.68.55',
    user: 'dardeaw',
    configDir: '/home/dardeaw/.config/opencode',
    dbPath: '/home/dardeaw/.local/share/opencode/opencode.db'
  }
];

export function expandNodePaths(node) {
  if (node.configDir) node.configDir = expandHome(node.configDir);
  if (node.dbPath) node.dbPath = expandHome(node.dbPath);
  return node;
}

export function loadNodes() {
  if (!fs.existsSync(NODES_CONFIG_FILE)) {
    return DEFAULT_NODES;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(NODES_CONFIG_FILE, 'utf-8'));
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.map(expandNodePaths) : DEFAULT_NODES;
  } catch (err) {
    console.error('[node-transport] Failed to parse nodes.json:', err.message);
    return DEFAULT_NODES;
  }
}

export function saveNodes(nodes) {
  fs.writeFileSync(NODES_CONFIG_FILE, JSON.stringify(nodes, null, 2) + '\n', 'utf-8');
}

export function getNode(nodeId = 'local') {
  const nodes = loadNodes();
  return nodes.find(n => n.id === nodeId) || nodes[0];
}

export function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  if (s.startsWith('$HOME/')) return path.join(os.homedir(), s.slice(6));
  return s;
}

export function getNodePaths(node) {
  // v1.14.0: a local node inherits the MANAGER host OS (the manager itself
  // may run on Linux/macOS/Windows); only remote nodes are inferred from the
  // configDir spelling. The old `node.type === 'local' || ...` test forced
  // every local node to Windows semantics and broke Linux-hosted managers.
  const isWindows = node.type === 'local'
    ? process.platform === 'win32'
    : String(node.configDir || '').includes('\\');
  const sep = isWindows ? '\\' : '/';
  const configDir = expandHome(node.configDir).replace(/[\\/]+$/, '');
  return {
    isWindows,
    sep,
    configDir,
    cfgFile: `${configDir}${sep}opencode.jsonc`,
    cliFile: `${configDir}${sep}cli.json`,
    tuiFile: `${configDir}${sep}tui.json`,
    promptLocal: `${configDir}${sep}AGENTS.local.md`,
    promptGlobal: `${configDir}${sep}AGENTS.md`,
    promptSsh: `${configDir}${sep}SSH_WORKFLOW.md`,
    agentDir: `${configDir}${sep}agent`,
    agentDirAlt: `${configDir}${sep}agents`,
    // v2.4.3 慣用目錄是 plugins/（複數）。pluginDir 指向它；單數舊名保留為 legacy。
    pluginDir: `${configDir}${sep}plugins`,
    pluginDirLegacy: `${configDir}${sep}plugin`,
    pluginDirAlt: `${configDir}${sep}plugin`,
    // _mgr_scope.js（per-agent scope helper）不是 plugin，放被掃描目錄會變幽靈 failed entry，移到 config 根。
    mgrScopeFile: `${configDir}${sep}_mgr_scope.js`,
    skillDir: `${configDir}${sep}skills`,
    pluginScopesFile: `${configDir}${sep}plugin-scopes.json`,
    trimTools: `${configDir}${sep}plugins${sep}trim-tools.js`
  };
}

export async function runNodeCmd(node, cmd, timeoutMs = null) {
  // Remote branches keep the historical 25s default; callers that legitimately
  // run longer (db_helper catalog refresh) pass an explicit timeoutMs.
  // The local branch stays unlimited unless a timeout is explicitly given,
  // preserving long-running local operations (e.g. DB vacuum).
  const remoteTimeout = timeoutMs ?? 25000;
  if (node.type === 'local') {
    const opts = { encoding: 'utf-8', maxBuffer: 1024 * 1024 * 32 };
    if (timeoutMs) opts.timeout = timeoutMs;
    const { stdout } = await execAsync(cmd, opts);
    return stdout;
  } else if (node.type === 'jump') {
    const pyCmd = `python "${JUMP_SSH_SCRIPT}" "${cmd.replace(/"/g, '\\"')}"`;
    const { stdout } = await execAsync(pyCmd, { encoding: 'utf-8', timeout: remoteTimeout, maxBuffer: 1024 * 1024 * 32 });
    return stdout;
  } else {
    const pyCmd = `python "${RUN_SSH_SCRIPT}" ${node.ip} "${cmd.replace(/"/g, '\\"')}"`;
    const { stdout } = await execAsync(pyCmd, { encoding: 'utf-8', timeout: remoteTimeout, maxBuffer: 1024 * 1024 * 32 });
    return stdout;
  }
}

export async function uploadToNode(node, localPath, remotePath) {
  if (node.type === 'local') {
    const dir = path.dirname(remotePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(localPath, remotePath);
  } else {
    const pyCmd = `python "${RUN_SSH_SCRIPT}" ${node.ip} --upload "${localPath}" "${remotePath}"`;
    await execAsync(pyCmd, { encoding: 'utf-8', timeout: 30000 });
  }
}

export async function downloadFromNode(node, remotePath, localPath) {
  const dir = path.dirname(localPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (node.type === 'local') {
    if (fs.existsSync(remotePath)) {
      fs.copyFileSync(remotePath, localPath);
      return true;
    }
    return false;
  } else {
    const pyCmd = `python "${RUN_SSH_SCRIPT}" ${node.ip} --download "${remotePath}" "${localPath}"`;
    await execAsync(pyCmd, { encoding: 'utf-8', timeout: 30000 });
    return fs.existsSync(localPath);
  }
}

/**
 * True when shell commands for this node must use Windows (cmd.exe) syntax:
 * a local node follows the manager host OS, a remote node follows its
 * configDir spelling. Central helper so every remote branch stays in sync.
 */
export function isWindowsNode(node) {
  if (!node || node.type === 'local') return process.platform === 'win32';
  return String(node.configDir || '').includes('\\');
}

/**
 * Backup file on node with .bak-TIMESTAMP suffix at the end so it never matches *.md or *.js globs
 */
export async function backupNodeFile(node, filePath) {
  if (node.type === 'local') {
    if (!fs.existsSync(filePath)) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.copyFileSync(filePath, `${filePath}.bak-${ts}`);
  } else if (isWindowsNode(node)) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    await runNodeCmd(node, `if exist "${filePath}" copy /Y "${filePath}" "${filePath}.bak-${ts}"`);
  } else {
    const cmd = `[ -f "${filePath}" ] && cp "${filePath}" "${filePath}.bak-$(date +%Y%m%d-%H%M%S)" || true`;
    await runNodeCmd(node, cmd);
  }
}

export async function readNodeFile(node, targetPath) {
  if (node.type === 'local') {
    return fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf-8') : '';
  }
  if (isWindowsNode(node)) {
    return await runNodeCmd(node, `if exist "${targetPath}" (type "${targetPath}")`);
  }
  return await runNodeCmd(node, `cat "${targetPath}" 2>/dev/null || true`);
}

export async function writeNodeFile(node, targetPath, content, doBackup = true) {
  if (doBackup) {
    await backupNodeFile(node, targetPath);
  }
  if (node.type === 'local') {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf-8');
  } else {
    const tempPath = path.join(os.tmpdir(), `oc_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.tmp`);
    fs.writeFileSync(tempPath, content, 'utf-8');
    try {
      await uploadToNode(node, tempPath, targetPath);
    } finally {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
  }
}

export async function deleteNodeFile(node, targetPath, doBackup = true) {
  if (doBackup) {
    await backupNodeFile(node, targetPath);
  }
  if (node.type === 'local') {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  } else if (isWindowsNode(node)) {
    await runNodeCmd(node, `if exist "${targetPath}" del /F "${targetPath}"`);
  } else {
    await runNodeCmd(node, `rm -f "${targetPath}"`);
  }
}

/**
 * Check whether a single file exists on a node.
 */
export async function nodeFileExists(node, targetPath) {
  if (node.type === 'local') {
    return fs.existsSync(targetPath);
  }
  if (isWindowsNode(node)) {
    const out = await runNodeCmd(node, `if exist "${targetPath}" (echo YES) else (echo NO)`);
    return String(out || '').trim().endsWith('YES');
  }
  const out = await runNodeCmd(node, `test -f "${targetPath}" && echo YES || echo NO`);
  return String(out || '').trim().endsWith('YES');
}

/**
 * Rename a file on a node (used for file-level plugin enable/disable:
 * `<name>.js` <-> `<name>.js.disabled`). opencode only loads `*.js`/`*.mjs`,
 * so the `.disabled` suffix unloads the plugin after an opencode restart.
 */
export async function renameNodeFile(node, oldPath, newPath) {
  if (node.type === 'local') {
    if (!fs.existsSync(oldPath)) return false;
    fs.renameSync(oldPath, newPath);
    return true;
  }
  if (isWindowsNode(node)) {
    await runNodeCmd(node, `move /Y "${oldPath}" "${newPath}"`);
    return true;
  }
  await runNodeCmd(node, `mv -f "${oldPath}" "${newPath}"`);
  return true;
}

/**
 * Create a directory (including parents) on a node.
 */
export async function ensureNodeDir(node, dirPath) {
  if (node.type === 'local') {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
  } else if (isWindowsNode(node)) {
    await runNodeCmd(node, `if not exist "${dirPath}" mkdir "${dirPath}"`);
  } else {
    await runNodeCmd(node, `mkdir -p "${dirPath}"`);
  }
}

// Remote nodes execute their OWN copy of db_helper.py from <configDir>/db_helper.py,
// which historically drifted from the Manager's copy (e.g. .55 carried a
// months-old helper), so db_helper fixes never reached remote nodes. Root fix:
// upload the Manager's helper to each remote node once per Manager process
// (first db_helper use for that node), then reuse it. Upload failure (node
// unreachable, configDir missing, jump nodes without upload support) is
// non-fatal: warn once and fall back to whatever copy is already there.
const dbHelperSyncInflight = new Map();
async function ensureRemoteDbHelper(node, remoteHelper) {
  if (!node || node.type === 'local') return;
  const key = node.id || remoteHelper;
  if (dbHelperSyncInflight.has(key)) return dbHelperSyncInflight.get(key);
  const task = (async () => {
    try {
      await uploadToNode(node, LOCAL_DB_HELPER, remoteHelper);
      const md5 = crypto.createHash('md5').update(fs.readFileSync(LOCAL_DB_HELPER)).digest('hex');
      console.log(`[node-transport] synced db_helper.py (md5 ${md5}) to ${node.id}`);
    } catch (e) {
      console.warn(`[node-transport] db_helper sync to ${node.id} failed (continuing with existing remote copy):`, e.message);
    }
  })();
  dbHelperSyncInflight.set(key, task);
  return task;
}

export async function runDbHelperOnNode(node, args) {
  const { sep, configDir } = getNodePaths(node);
  const remoteHelper = `${configDir}${sep}db_helper.py`;

  const quotedArgs = args.map(a => {
    const s = String(a ?? '');
    if (s.startsWith('"') && s.endsWith('"')) return s;
    return `"${s.replace(/"/g, '\\"')}"`;
  });

  if (node.type === 'local') {
    const env = { ...process.env };
    if (node.dbPath) env.OPENCODE_DB_PATH = node.dbPath;
    const cmd = `python "${LOCAL_DB_HELPER}" ${quotedArgs.join(' ')}`;
    const { stdout } = await execAsync(cmd, { encoding: 'utf-8', env, maxBuffer: 1024 * 1024 * 32 });
    return JSON.parse(stdout.trim());
  } else {
    await ensureRemoteDbHelper(node, remoteHelper);
    const envPrefix = node.dbPath ? `OPENCODE_DB_PATH="${node.dbPath}" ` : '';
    const cmd = `${envPrefix}python3 "${remoteHelper}" ${quotedArgs.join(' ')}`;
    // 120s (was the generic 25s runNodeCmd cap): a stale-catalog refresh inside
    // db_helper may legitimately take up to ~60s on a slow link
    // (2 fetch attempts + Zen live check, all internally time-bounded).
    const out = await runNodeCmd(node, cmd, 120000);
    return JSON.parse(out.trim());
  }
}

/**
 * Parse an `opencode --version` string into a native-config flag.
 * Native config format flipped at major version 2 (agents/providers plural,
 * disable->disabled, prompt->system, small_model folded into agents.title).
 * Robust to prefixes like "v", "opencode ", trailing build metadata.
 */
export function isOpenCodeV2(versionStr) {
  const m = String(versionStr || '').match(/(\d+)\.(\d+)/);
  if (!m) return false;
  return parseInt(m[1], 10) >= 2;
}

/**
 * Candidate opencode binaries that do not depend on PATH.
 * v1.13.0: a long-running (or detached-respawned) manager can carry a stale
 * PATH that no longer resolves `opencode` (npm-global installs, reboots), so
 * version detection must also try well-known absolute locations before
 * giving up and falling back to the pre-v2 default.
 */
function opencodeBinaryCandidates() {
  const out = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    out.push(
      path.join(appData, 'npm', 'opencode.exe'),
      path.join(appData, 'npm', 'opencode.cmd'),
      path.join(os.homedir(), '.opencode', 'bin', 'opencode.exe')
    );
  } else {
    out.push(path.join(os.homedir(), '.opencode', 'bin', 'opencode'));
    out.push('/usr/local/bin/opencode', '/opt/homebrew/bin/opencode');
  }
  return out;
}

export async function localOpenCodeVersion() {
  // 1. PATH lookup (works when the manager's env is healthy).
  try {
    const { stdout } = await execAsync('opencode --version', { timeout: 5000 });
    if (stdout && stdout.trim()) return stdout.trim();
  } catch {}
  // 2. Absolute well-known locations (immune to stale PATH).
  for (const bin of opencodeBinaryCandidates()) {
    try {
      if (!fs.existsSync(bin)) continue;
      const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 5000 });
      if (stdout && stdout.trim()) return stdout.trim();
    } catch {}
  }
  return '';
}
/**
 * Persistent per-node version cache. A stale-but-real version beats the
 * blind 1.19.4 fallback when live detection fails (e.g. manager process
 * with a stale PATH that can no longer spawn `opencode`).
 */
const NODE_VERSION_CACHE_FILE = path.join(MANAGER_ROOT_DIR, '.mgr-node-versions.json');

function readVersionCache() {
  try {
    if (!fs.existsSync(NODE_VERSION_CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(NODE_VERSION_CACHE_FILE, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function writeVersionCacheEntry(nodeId, version) {
  try {
    const all = readVersionCache();
    all[nodeId || 'local'] = { version, isV2: isOpenCodeV2(version), at: new Date().toISOString() };
    fs.writeFileSync(NODE_VERSION_CACHE_FILE, JSON.stringify(all, null, 2) + '\n', 'utf-8');
  } catch {}
}

/**
 * Detect OpenCode version running on a node and return compatibility flags.
 * `source` is 'live', 'cached', or 'fallback' for diagnosability.
 */
export async function detectNodeOpenCodeVersion(node) {
  const nodeId = (node && node.id) || 'local';
  try {
    if (node.type === 'local') {
      const probed = await localOpenCodeVersion();
      if (probed) {
        writeVersionCacheEntry(nodeId, probed);
        return { version: probed, isV2: isOpenCodeV2(probed), v2Ready: true, source: 'live' };
      }
    } else {
      const out = await runNodeCmd(node, 'opencode --version 2>/dev/null || ~/.opencode/bin/opencode --version 2>/dev/null || echo "1.19.4"');
      const ver = (out || '').trim().split(/\r?\n/).pop().trim() || '1.19.4';
      if (ver && ver !== '1.19.4') {
        writeVersionCacheEntry(nodeId, ver);
        return { version: ver, isV2: isOpenCodeV2(ver), v2Ready: true, source: 'live' };
      }
    }
  } catch {}
  const cached = readVersionCache()[nodeId];
  if (cached && cached.version) {
    return { version: cached.version, isV2: !!cached.isV2, v2Ready: true, source: 'cached' };
  }
  return { version: '1.19.4', isV2: false, v2Ready: true, source: 'fallback' };
}
