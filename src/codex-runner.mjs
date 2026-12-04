import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function spawnCodex(executable, args, options) {
  if (process.platform === 'win32' && /\.(cjs|mjs|js)$/i.test(executable)) {
    return spawn(process.execPath, [executable, ...args], options);
  }
  return spawn(executable, args, options);
}

function windowsNpmCandidates(dir) {
  const targets = process.arch === 'arm64' ? ['arm64', 'x64'] : ['x64', 'arm64'];
  const scope = path.join(dir, 'node_modules', '@openai');
  const root = path.join(scope, 'codex');
  return targets.flatMap((arch) => {
    const triple = `${arch === 'x64' ? 'x86_64' : 'aarch64'}-pc-windows-msvc`;
    const platform = `codex-win32-${arch}`;
    return [
      path.join(root, 'node_modules', '@openai', platform),
      path.join(scope, platform),
      root,
    ].flatMap((pkg) => ['bin', 'codex'].map((folder) =>
      path.join(pkg, 'vendor', triple, folder, 'codex.exe')));
  });
}

export async function resolveCodexExecutable(setting = 'auto') {
  const windows = process.platform === 'win32';
  const auto = !setting || setting === 'auto';
  const command = auto ? 'codex' :
    /^~[\\/]/.test(setting) ? path.join(os.homedir(), setting.slice(2)) : setting;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (auto) {
    dirs.push(path.join(os.homedir(), '.local', 'bin'));
    if (windows) {
      if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
      if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    } else {
      dirs.push('/opt/homebrew/bin', '/usr/local/bin');
    }
  }
  const candidates = path.isAbsolute(command) ? [command] : dirs.map((dir) => path.resolve(dir, command));
  const searched = [];
  for (const candidate of new Set(candidates.flatMap((file) => {
    if (!windows) return [file];
    const ext = path.extname(file).toLowerCase();
    if (ext === '.exe') return [file];
    const basename = path.basename(file, ext).toLowerCase();
    const native = ext ? [] : [`${file}.exe`];
    return basename === 'codex' ? [...native, ...windowsNpmCandidates(path.dirname(file))] : native;
  }))) {
    searched.push(candidate);
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, fsConstants.X_OK);
      return { found: true, path: candidate, searched };
    } catch {
      // Continue through the locally installed candidates.
    }
  }
  return { found: false, path: null, searched };
}

export function normalizeCodexModels(items) {
  const models = [];
  const seen = new Set();
  let defaultModel = null;
  let defaultSupportedEfforts = null;

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.hidden === true) continue;
    const id = String(item.id || item.slug || item.model || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label = String(item.displayName || item.display_name || '').trim() || undefined;
    const description = String(item.description || '').trim() || undefined;
    const isDefault = Boolean(item.isDefault ?? item.is_default);

    const rawEfforts = item.supportedReasoningEfforts ?? item.supported_reasoning_efforts;
    const supportedEfforts = [];
    const seenEfforts = new Set();
    if (Array.isArray(rawEfforts)) {
      for (const entry of rawEfforts) {
        const effort = String(
          typeof entry === 'string'
            ? entry
            : entry?.reasoningEffort ?? entry?.reasoning_effort ?? entry?.effort ?? '',
        ).trim().toLowerCase();
        if (effort && !seenEfforts.has(effort)) {
          seenEfforts.add(effort);
          supportedEfforts.push(effort);
        }
      }
    }

    const defaultEffort = String(item.defaultReasoningEffort || item.default_reasoning_effort || '').trim().toLowerCase() || undefined;
    const normalized = {
      id,
      ...(label ? { label } : {}),
      ...(description ? { description } : {}),
      isDefault,
      ...(supportedEfforts.length ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
    models.push(normalized);

    if (isDefault && !defaultModel) {
      defaultModel = id;
      defaultSupportedEfforts = supportedEfforts.length ? supportedEfforts : null;
    }
  }

  return {
    models,
    defaultModel,
    defaultSupportedEfforts,
  };
}

export async function listCodexModels(executablePath, { timeoutMs = 15000, clientVersion = '0.7.0' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let closed = false;
    let stdoutBuffer = '';
    let stderr = '';
    let currentListId = 2;
    let expectedId = 1;
    let pages = 0;
    const rawItems = [];
    let killTimer = null;

    const child = spawnCodex(executablePath, ['app-server'], {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    const cleanup = () => {
      clearTimeout(timer);
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
        // Ignore stdin close errors during teardown.
      }
      if (!closed) {
        try {
          child.kill('SIGTERM');
          killTimer = setTimeout(() => {
            if (!closed) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore kill errors if already exited.
              }
            }
          }, 1500);
          killTimer.unref();
        } catch {
          // Ignore kill errors if process already exited.
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        models: [],
        defaultModel: null,
        defaultSupportedEfforts: null,
        error: `${stderr ? `${stderr.trim()}\n` : ''}Timed out waiting for Codex app-server model/list`.trim(),
      });
    }, timeoutMs);
    timer.unref?.();

    const sendLine = (payload) => {
      if (settled || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        finish({
          models: [],
          defaultModel: null,
          defaultSupportedEfforts: null,
          error: err.message || 'Failed to write to Codex app-server stdin',
        });
      }
    };

    child.stdin.on('error', () => {});

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';

      for (const line of lines) {
        if (settled) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!msg || typeof msg !== 'object' || msg.id !== expectedId) continue;

        if (msg.id === 1) {
          if (msg.error) {
            finish({
              models: [],
              defaultModel: null,
              defaultSupportedEfforts: null,
              error: String(msg.error?.message || msg.error || 'Codex app-server initialize failed'),
            });
            return;
          }
          sendLine({ jsonrpc: '2.0', method: 'initialized' });
          expectedId = currentListId;
          sendLine({ jsonrpc: '2.0', id: currentListId, method: 'model/list', params: {} });
        } else if (msg.id === currentListId) {
          if (msg.error) {
            finish({
              models: [],
              defaultModel: null,
              defaultSupportedEfforts: null,
              error: String(msg.error?.message || msg.error || 'Codex model/list failed'),
            });
            return;
          }
          const pageItems = Array.isArray(msg.result?.data)
            ? msg.result.data
            : Array.isArray(msg.result)
              ? msg.result
              : [];
          rawItems.push(...pageItems);

          const nextCursor = msg.result?.nextCursor;
          if (typeof nextCursor === 'string' && nextCursor && pages < 10) {
            pages += 1;
            currentListId += 1;
            expectedId = currentListId;
            sendLine({
              jsonrpc: '2.0',
              id: currentListId,
              method: 'model/list',
              params: { cursor: nextCursor },
            });
          } else {
            finish({
              ...normalizeCodexModels(rawItems),
              error: null,
            });
            return;
          }
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finish({
        models: [],
        defaultModel: null,
        defaultSupportedEfforts: null,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      closed = true;
      clearTimeout(killTimer);
      if (settled) return;
      const errMsg = stderr.trim() || `Codex app-server exited before returning models (code ${code ?? -1})`;
      finish({
        models: [],
        defaultModel: null,
        defaultSupportedEfforts: null,
        error: errMsg,
      });
    });

    sendLine({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'swarm-pi',
          title: 'Pi Swarm',
          version: clientVersion,
        },
      },
    });
  });
}

export function buildCodexArgs({ model, thinking, sandbox, sessionPath, threadId, outputPath }) {
  const args = ['exec'];
  if (threadId) args.push('resume', threadId);
  args.push('--json', '--skip-git-repo-check', '--output-last-message', outputPath);
  // Config overrides also work on `exec resume`, which has no --sandbox flag.
  args.push('-c', 'approval_policy="never"', '-c', `sandbox_mode="${sandbox}"`);
  if (!sessionPath) args.push('--ephemeral');
  if (model) args.push('--model', model);
  if (thinking) args.push('-c', `model_reasoning_effort="${thinking}"`);
  args.push('-');
  return args;
}

export function parseCodexJsonOutput(stdout) {
  let jsonEvents = 0;
  let threadId = null;
  let usage = null;
  let completed = false;
  let lastError = '';
  let turnError = '';
  let actualModel = null;
  const toolCalls = [];

  for (const line of String(stdout || '').split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event.type !== 'string') continue;
    jsonEvents += 1;

    const eventModel = typeof event.model === 'string'
      ? event.model.trim()
      : typeof event.turn?.model === 'string'
        ? event.turn.model.trim()
        : typeof event.thread?.model === 'string'
          ? event.thread.model.trim()
          : '';
    if (eventModel) actualModel = eventModel;

    if (event.type === 'thread.started' && THREAD_ID.test(event.thread_id)) {
      threadId = event.thread_id;
    } else if (event.type === 'turn.completed') {
      completed = true;
      usage = event.usage ?? null;
    } else if (event.type === 'turn.failed') {
      turnError = event.error?.message || 'Codex turn failed';
    } else if (event.type === 'error') {
      lastError = event.message || lastError;
    } else if (event.type === 'item.completed') {
      const item = event.item;
      if (item?.type === 'mcp_tool_call') {
        toolCalls.push(`${item.server}/${item.tool}`);
      } else if (['command_execution', 'file_change', 'web_search'].includes(item?.type)) {
        toolCalls.push(item.type);
      }
    }
  }

  return {
    jsonEvents, threadId, usage, toolCalls, completed,
    errorText: turnError || (completed ? '' : lastError),
    actualModel,
  };
}

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME && env.CODEX_HOME.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(os.homedir(), '.codex');
}

export async function findCodexRolloutPath(threadId, { codexHome = resolveCodexHome(), maxDayDirs = 60 } = {}) {
  if (!threadId || !THREAD_ID.test(threadId)) return null;
  const sessionsDir = path.join(codexHome, 'sessions');
  const suffix = `-${threadId}.jsonl`;
  const matchesRollout = (name) => name.startsWith('rollout-') && name.endsWith(suffix);

  const readDirSorted = async (dirPath) => {
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      return entries.sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      return null;
    }
  };

  const yearEntries = await readDirSorted(sessionsDir);
  if (!yearEntries) return null;

  for (const entry of yearEntries) {
    if (entry.isFile() && matchesRollout(entry.name)) {
      return path.join(sessionsDir, entry.name);
    }
  }

  let scannedDayDirs = 0;
  for (const yearEntry of yearEntries) {
    if (!yearEntry.isDirectory()) continue;
    const yearPath = path.join(sessionsDir, yearEntry.name);
    const monthEntries = await readDirSorted(yearPath);
    if (!monthEntries) continue;

    for (const entry of monthEntries) {
      if (entry.isFile() && matchesRollout(entry.name)) {
        return path.join(yearPath, entry.name);
      }
    }

    for (const monthEntry of monthEntries) {
      if (!monthEntry.isDirectory()) continue;
      const monthPath = path.join(yearPath, monthEntry.name);
      const dayEntries = await readDirSorted(monthPath);
      if (!dayEntries) continue;

      for (const entry of dayEntries) {
        if (entry.isFile() && matchesRollout(entry.name)) {
          return path.join(monthPath, entry.name);
        }
      }

      for (const dayEntry of dayEntries) {
        if (!dayEntry.isDirectory()) continue;
        scannedDayDirs += 1;
        if (scannedDayDirs > maxDayDirs) return null;

        const dayPath = path.join(monthPath, dayEntry.name);
        const files = await readDirSorted(dayPath);
        if (!files) continue;
        for (const fileEntry of files) {
          if (fileEntry.isFile() && matchesRollout(fileEntry.name)) {
            return path.join(dayPath, fileEntry.name);
          }
        }
      }
    }
  }

  return null;
}

export async function getCodexRolloutSize(rolloutPath) {
  try {
    const stat = await fs.stat(rolloutPath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export async function readCodexRolloutModel(rolloutPath, { minOffset = 0, maxBytes = 4 * 1024 * 1024 } = {}) {
  let stat;
  try {
    stat = await fs.stat(rolloutPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= minOffset) return null;

  const start = Math.max(minOffset, stat.size - maxBytes);
  const length = stat.size - start;
  if (length <= 0) return null;

  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  const handle = await fs.open(rolloutPath, 'r');
  try {
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, start + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
  } finally {
    await handle.close().catch(() => {});
  }

  if (totalRead === 0) return null;
  let text = buf.subarray(0, totalRead).toString('utf8');
  if (start > minOffset) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline === -1) return null;
    text = text.slice(firstNewline + 1);
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj && obj.type === 'turn_context') {
      const model = typeof obj.payload?.model === 'string'
        ? obj.payload.model.trim()
        : typeof obj.model === 'string'
          ? obj.model.trim()
          : '';
      if (model) return model;
    }
  }

  return null;
}

export async function readCodexSession(dataDir, cwd, key) {
  if (!key) return { sessionPath: null, threadId: null };
  const id = createHash('sha256').update(JSON.stringify([await fs.realpath(cwd), key])).digest('hex');
  const dir = path.join(dataDir, 'codex-sessions');
  await fs.mkdir(dir, { recursive: true });
  const sessionPath = path.join(dir, id);
  let threadId;
  try {
    threadId = (await fs.readFile(sessionPath, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { sessionPath, threadId: null };
  }
  if (!THREAD_ID.test(threadId)) throw new Error(`Invalid Codex session in ${sessionPath}`);
  return { sessionPath, threadId };
}
