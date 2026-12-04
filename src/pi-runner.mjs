import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { HARNESSES, resolveEffectiveProfile } from './config.mjs';
import {
  buildCodexArgs,
  findCodexRolloutPath,
  getCodexRolloutSize,
  listCodexModels,
  parseCodexJsonOutput,
  readCodexRolloutModel,
  readCodexSession,
  resolveCodexExecutable,
} from './codex-runner.mjs';
import {
  buildClaudeArgs,
  listClaudeModels,
  parseClaudeJsonOutput,
  readClaudeSession,
  resolveClaudeExecutable,
} from './claude-runner.mjs';
import pluginManifest from '../plugin.json' with { type: 'json' };

const execFileAsync = promisify(execFile);

async function writeSessionIdAtomic(sessionPath, value, taskId) {
  const temporaryPath = `${sessionPath}.${taskId}.tmp`;
  try {
    await fs.writeFile(temporaryPath, value, { mode: 0o600 });
    await fs.rename(temporaryPath, sessionPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

async function runGit(cwd, args, timeout = 15000) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function isExecutable(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listNvmPiCandidates() {
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    const entries = await fs.readdir(nvmDir);
    return entries
      .sort()
      .reverse()
      .map((ver) => path.join(nvmDir, ver, 'bin', 'pi'));
  } catch {
    return [];
  }
}

export async function resolvePiExecutable(piPathSetting = 'auto') {
  const setting = String(piPathSetting || 'auto').trim();
  const searched = [];

  if (setting && setting !== 'auto') {
    const expanded = setting.startsWith('~/')
      ? path.join(os.homedir(), setting.slice(2))
      : setting;
    if (path.isAbsolute(expanded)) {
      searched.push(expanded);
      if (process.platform === 'win32') {
        return resolveWindowsPi(expanded, []);
      }
      if (await isExecutable(expanded)) {
        return { found: true, path: expanded, searched };
      }
      return { found: false, path: null, searched };
    }
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (process.platform === 'win32') return resolveWindowsPi(expanded, pathDirs);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, expanded);
      searched.push(candidate);
      if (await isExecutable(candidate)) {
        return { found: true, path: candidate, searched };
      }
    }
    return { found: false, path: null, searched };
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    if (process.env.APPDATA) pathDirs.push(path.join(process.env.APPDATA, 'npm'));
    return resolveWindowsPi('pi', pathDirs);
  }
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, 'pi')),
    path.join(os.homedir(), '.local', 'bin', 'pi'),
    '/opt/homebrew/bin/pi',
    '/usr/local/bin/pi',
    ...(await listNvmPiCandidates()),
  ];

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    searched.push(candidate);
    if (await isExecutable(candidate)) {
      return { found: true, path: candidate, searched };
    }
  }

  return { found: false, path: null, searched };
}

async function resolveWindowsPi(command, dirs) {
  const candidates = path.isAbsolute(command) ? [command] : dirs.map((dir) => path.resolve(dir, command));
  const searched = [];
  for (const candidate of new Set(candidates)) {
    const ext = path.extname(candidate).toLowerCase();
    const lookups = [];
    if (ext === '.exe' || ['.js', '.cjs', '.mjs'].includes(ext)) lookups.push(candidate);
    if (!ext) lookups.push(`${candidate}.exe`);
    if (path.basename(candidate, ext).toLowerCase() === 'pi' && (!ext || ext === '.cmd' || ext === '.ps1')) {
      lookups.push(path.join(path.dirname(candidate), 'node_modules', '@mariozechner', 'pi-coding-agent', 'dist', 'cli.js'));
    }
    for (const file of lookups) {
      searched.push(file);
      if (await isExecutable(file)) return { found: true, path: file, searched };
    }
  }
  return { found: false, path: null, searched };
}

function spawnWorker(executable, args, options) {
  if (process.platform === 'win32' && /\.(cjs|mjs|js)$/i.test(executable)) {
    return spawn(process.execPath, [executable, ...args], options);
  }
  return spawn(executable, args, options);
}

async function dirHasSessionFiles(sessionDir) {
  try {
    const entries = await fs.readdir(sessionDir);
    return entries.some((name) => name.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

export function buildPiArgs({
  model,
  thinking,
  tools,
  mode = 'json',
  sessionDir = null,
  continueSession = false,
  noSession = true,
}) {
  const args = ['--mode', mode];

  if (sessionDir) {
    args.push('--session-dir', sessionDir);
    if (continueSession) {
      args.push('--continue');
    }
  } else if (noSession) {
    args.push('--no-session');
  }

  if (model) {
    args.push('--model', model);
  }
  if (thinking) {
    args.push('--thinking', thinking);
  }
  if (tools) {
    args.push('--tools', tools);
  }

  args.push('-p');
  return args;
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export function parsePiJsonOutput(stdoutText) {
  const lines = String(stdoutText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let jsonLines = 0;
  let lastAssistantText = '';
  let lastError = '';
  let actualProvider = '';
  let actualModelId = '';
  let lastUsage = null;
  const toolCalls = [];
  const plainLines = [];

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
      jsonLines += 1;
    } catch {
      plainLines.push(line);
      continue;
    }

    if (!evt || typeof evt !== 'object') continue;

    if (
      (evt.type === 'message_start' || evt.type === 'message_end') &&
      evt.message?.role === 'assistant'
    ) {
      if (evt.message.provider) actualProvider = String(evt.message.provider);
      if (evt.message.model) actualModelId = String(evt.message.model);
      if (evt.message.usage) lastUsage = evt.message.usage;
      if (evt.type === 'message_end') {
        const text = extractTextFromMessageContent(evt.message.content);
        if (text) lastAssistantText = text;
        if (evt.message.errorMessage) lastError = String(evt.message.errorMessage);
      }
    } else if (evt.type === 'agent_end' && Array.isArray(evt.messages)) {
      for (let i = evt.messages.length - 1; i >= 0; i -= 1) {
        const msg = evt.messages[i];
        if (msg?.role === 'assistant') {
          if (msg.provider) actualProvider = String(msg.provider);
          if (msg.model) actualModelId = String(msg.model);
          if (msg.usage) lastUsage = msg.usage;
          const text = extractTextFromMessageContent(msg.content);
          if (text) {
            lastAssistantText = text;
            break;
          }
        }
      }
    } else if (evt.type === 'tool_execution_start' && evt.toolName) {
      toolCalls.push(String(evt.toolName));
    } else if (evt.type === 'error' && (evt.message || evt.error)) {
      lastError = String(evt.message || evt.error);
    } else if (typeof evt.result === 'string' && evt.result.trim()) {
      lastAssistantText = evt.result.trim();
    }
  }

  const finalText =
    lastAssistantText ||
    (jsonLines === 0 ? plainLines.join('\n').trim() : '');

  const actualModel =
    actualProvider && actualModelId
      ? `${actualProvider}/${actualModelId}`
      : actualModelId || null;

  return {
    jsonEvents: jsonLines,
    toolCalls,
    finalText,
    errorText: lastError,
    actualModel,
    usage: lastUsage,
  };
}

export function parseListModelsOutput(stdoutText) {
  const lines = String(stdoutText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const models = [];
  const seen = new Set();

  for (const line of lines) {
    if (
      line.startsWith('─') ||
      line.startsWith('=') ||
      /^provider\s+/i.test(line) ||
      /^model\s+/i.test(line)
    ) {
      continue;
    }

    const slashMatch = line.match(/\b([a-z0-9._-]+\/[a-z0-9._:@-]+)\b/i);
    if (slashMatch) {
      const id = slashMatch[1];
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, raw: line });
      }
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length >= 2 && /^[a-z0-9._-]+$/i.test(parts[0]) && /^[a-z0-9._:@-]+$/i.test(parts[1])) {
      const id = `${parts[0]}/${parts[1]}`;
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, raw: line });
      }
    }
  }

  return models;
}

function createEmptyModelsCache(harness) {
  return {
    harness,
    updatedAt: null,
    models: [],
    defaultModel: null,
    defaultSupportedEfforts: null,
    rawOutput: '',
    error: null,
    executablePath: null,
  };
}

export class PiTaskManager {
  constructor({ dataDir, settingsStore, claimWork }) {
    this.dataDir = dataDir;
    this.settingsStore = settingsStore;
    this.claimWork = claimWork;
    this.tasks = new Map();
    this.worktreeLeases = new Set();
    this.sessionLeases = new Set();
    this.pendingStarts = 0;
    this.updatingSettings = false;
    this.modelsByHarness = {
      pi: createEmptyModelsCache('pi'),
      codex: createEmptyModelsCache('codex'),
      claude: createEmptyModelsCache('claude'),
    };
    this.modelRefreshInFlight = new Map();
  }

  get modelsCache() {
    return this.modelsByHarness.pi;
  }

  getModelsCache(harness = 'pi') {
    return this.modelsByHarness[harness] || createEmptyModelsCache(harness);
  }

  getAllModelsCaches() {
    return {
      pi: { ...this.modelsByHarness.pi },
      codex: { ...this.modelsByHarness.codex },
      claude: { ...this.modelsByHarness.claude },
    };
  }

  async ensureDirs() {
    await fs.mkdir(path.join(this.dataDir, 'logs'), { recursive: true });
    await fs.mkdir(path.join(this.dataDir, 'sessions'), { recursive: true });
    await fs.mkdir(path.join(this.dataDir, 'worktrees'), { recursive: true });
  }

  hasActiveWork() {
    return this.pendingStarts > 0 || [...this.tasks.values()].some((task) => task.status === 'running');
  }

  async updateSettings(input, { fromPanel = false } = {}) {
    if (this.updatingSettings) throw new Error('A settings update is already in progress.');
    this.updatingSettings = true;
    try {
      if (!fromPanel) return await this.settingsStore.patch(input);
      const current = await this.settingsStore.load();
      const next = { ...input, harness: input.harness ?? current.harness };
      if (next.harness !== current.harness && this.hasActiveWork()) {
        throw new Error('Wait for active tasks to finish or cancel them before switching harnesses.');
      }
      return await this.settingsStore.save(next);
    } finally {
      this.updatingSettings = false;
    }
  }

  async listModels({ refresh = false, harness, executablePath } = {}) {
    const settings = await this.settingsStore.load();
    const targetHarness = harness !== undefined && harness !== null && String(harness).trim() !== ''
      ? String(harness).trim().toLowerCase()
      : settings.harness;
    if (!HARNESSES.includes(targetHarness)) {
      throw new Error(`Invalid harness "${harness}". Allowed: ${HARNESSES.join(', ')}`);
    }

    const settingPath = executablePath !== undefined && String(executablePath).trim() !== ''
      ? String(executablePath).trim()
      : targetHarness === 'codex'
        ? settings.codexPath
        : targetHarness === 'claude'
          ? settings.claudePath
          : settings.piPath;

    const resolved = targetHarness === 'codex'
      ? await resolveCodexExecutable(settingPath)
      : targetHarness === 'claude'
        ? await resolveClaudeExecutable(settingPath)
        : await resolvePiExecutable(settingPath);

    if (!resolved.found) {
      const error = targetHarness === 'codex'
        ? `Codex executable not found (codexPath="${settingPath}"). Install the Codex CLI or set codexPath in settings.`
        : targetHarness === 'claude'
          ? `Claude Code executable not found (claudePath="${settingPath}"). Install the Claude Code CLI or set claudePath in settings.`
          : `Pi executable not found (piPath="${settingPath}"). Install @mariozechner/pi-coding-agent or set piPath in settings.`;
      const cache = {
        harness: targetHarness,
        updatedAt: new Date().toISOString(),
        models: [],
        defaultModel: null,
        defaultSupportedEfforts: null,
        rawOutput: '',
        error,
        executablePath: null,
      };
      this.modelsByHarness[targetHarness] = cache;
      return cache;
    }

    const cached = this.modelsByHarness[targetHarness];
    if (!refresh && cached?.updatedAt && cached.executablePath === resolved.path && !cached.error) {
      return cached;
    }

    const inflightKey = `${targetHarness}:${resolved.path}`;
    const existing = this.modelRefreshInFlight.get(inflightKey);
    if (existing) {
      return existing;
    }

    const probePromise = (async () => {
      let nextCache;
      if (targetHarness === 'pi') {
        const output = await new Promise((resolve) => {
          const child = spawnWorker(resolved.path, ['--list-models'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: process.env,
          });
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => {
            child.kill('SIGTERM');
            resolve({ code: -1, stdout, stderr: `${stderr}\nTimed out running pi --list-models` });
          }, 15000);

          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            resolve({ code: -1, stdout, stderr: err.message });
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
          });
        });

        if (output.code !== 0) {
          nextCache = {
            harness: 'pi',
            updatedAt: new Date().toISOString(),
            models: [],
            defaultModel: null,
            defaultSupportedEfforts: null,
            rawOutput: output.stdout,
            error: (output.stderr || output.stdout || `pi --list-models exited with code ${output.code}`).trim(),
            executablePath: resolved.path,
          };
        } else {
          nextCache = {
            harness: 'pi',
            updatedAt: new Date().toISOString(),
            models: parseListModelsOutput(output.stdout),
            defaultModel: null,
            defaultSupportedEfforts: null,
            rawOutput: output.stdout,
            error: null,
            executablePath: resolved.path,
          };
        }
      } else if (targetHarness === 'codex') {
        const res = await listCodexModels(resolved.path, { clientVersion: pluginManifest.version });
        nextCache = {
          harness: 'codex',
          updatedAt: new Date().toISOString(),
          models: res.models || [],
          defaultModel: res.defaultModel || null,
          defaultSupportedEfforts: res.defaultSupportedEfforts || null,
          rawOutput: '',
          error: res.error || null,
          executablePath: resolved.path,
        };
      } else {
        const res = await listClaudeModels(resolved.path);
        nextCache = {
          harness: 'claude',
          updatedAt: new Date().toISOString(),
          models: res.models || [],
          defaultModel: res.defaultModel || null,
          defaultSupportedEfforts: res.defaultSupportedEfforts || null,
          rawOutput: '',
          error: res.error || null,
          executablePath: resolved.path,
        };
      }

      this.modelsByHarness[targetHarness] = nextCache;
      return nextCache;
    })().finally(() => {
      if (this.modelRefreshInFlight.get(inflightKey) === probePromise) {
        this.modelRefreshInFlight.delete(inflightKey);
      }
    });

    this.modelRefreshInFlight.set(inflightKey, probePromise);
    return probePromise;
  }

  async createWorktree({ cwd, taskId, label, role }) {
    const realCwd = await fs.realpath(cwd);
    let repoRoot;
    try {
      const res = await runGit(realCwd, ['rev-parse', '--show-toplevel']);
      repoRoot = await fs.realpath(res.stdout);
    } catch (err) {
      throw new Error(
        `worktree=true requires a git repository (cwd=${cwd}): ${err.message}`,
      );
    }

    const relSubdir = path.relative(repoRoot, realCwd);
    const slug = String(label || role || 'task')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'task';
    const branch = `swarm-pi/${slug}-${taskId}`;
    const wtRoot = path.join(this.dataDir, 'worktrees', taskId);

    await runGit(repoRoot, ['worktree', 'add', '-b', branch, wtRoot, 'HEAD']);

    const effectiveCwd = relSubdir ? path.join(wtRoot, relSubdir) : wtRoot;
    return {
      enabled: true,
      repo_root: repoRoot,
      path: wtRoot,
      effective_cwd: effectiveCwd,
      branch,
      cleaned: false,
      status_short: '',
      diff_stat: '',
    };
  }

  async inspectWorktree(worktree) {
    if (!worktree || !worktree.enabled || worktree.cleaned) return worktree;
    try {
      const [statusRes, diffRes] = await Promise.all([
        runGit(worktree.path, ['status', '--short']),
        runGit(worktree.path, ['diff', '--stat', 'HEAD']),
      ]);
      worktree.status_short = statusRes.stdout;
      worktree.diff_stat = diffRes.stdout;
    } catch {
      // Worktree may already have been removed externally
    }
    return worktree;
  }

  async withSelectedHarness(run) {
    if (this.updatingSettings) throw new Error('Wait for the settings update before submitting a task.');
    this.pendingStarts += 1;
    try {
      return await run();
    } finally {
      this.pendingStarts -= 1;
    }
  }

  async submit(options) {
    const release = this.claimWork?.();
    try {
      const result = await this.withSelectedHarness(() => this.prepareTask(options));
      if (release) void this.tasks.get(result.task_id).donePromise.then(release, release);
      return result;
    } catch (err) {
      release?.();
      throw err;
    }
  }

  async prepareTask({
    prompt,
    cwd,
    role,
    label,
    model,
    thinking,
    tools,
    timeoutSec,
    sessionKey,
    worktree = false,
    finishOnSettled = false,
    expectedHarness,
  }) {
    if (!prompt || !String(prompt).trim()) {
      throw new Error('prompt is required');
    }
    if (!cwd || !path.isAbsolute(cwd)) {
      throw new Error(`cwd must be an absolute directory path (got "${cwd || ''}")`);
    }

    const stat = await fs.stat(cwd).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`cwd does not exist or is not a directory: ${cwd}`);
    }

    await this.ensureDirs();
    const settings = await this.settingsStore.load();
    if (expectedHarness && settings.harness !== expectedHarness) {
      throw new Error(`This swarm uses ${expectedHarness}. Select ${expectedHarness} in Settings to continue it, or create a new swarm for ${settings.harness}.`);
    }
    const profile = resolveEffectiveProfile(settings, {
      role,
      model,
      thinking,
      tools,
      timeoutSec,
    });
    const harness = profile.harness;
    const resolved = harness === 'codex'
      ? await resolveCodexExecutable(settings.codexPath)
      : harness === 'claude'
        ? await resolveClaudeExecutable(settings.claudePath)
        : await resolvePiExecutable(settings.piPath);
    if (!resolved.found) {
      throw new Error(harness === 'codex'
        ? `Codex executable not found (codexPath="${settings.codexPath}"). Install the Codex CLI or configure its executable in Settings.`
        : harness === 'claude'
          ? `Claude Code executable not found (claudePath="${settings.claudePath}"). Install the Claude Code CLI or configure its executable in Settings.`
          : `Pi executable not found (piPath="${settings.piPath}"). Install @mariozechner/pi-coding-agent (e.g. npm i -g @mariozechner/pi-coding-agent) or configure piPath in Pi Swarm Settings.`);
    }
    const key = sessionKey && String(sessionKey).trim();
    const lease = (harness === 'codex' || harness === 'claude') && key ? `${harness}:${key}` : null;
    if (lease && this.sessionLeases.has(lease)) {
      throw new Error(`A task is already running for this ${harness === 'claude' ? 'Claude Code' : 'Codex'} session key.`);
    }
    if (lease) this.sessionLeases.add(lease);
    try {
      return await this.startTask({
        prompt, cwd, role, label, sessionKey: key, worktree, finishOnSettled,
        profile, executable: resolved.path, lease,
      });
    } catch (err) {
      if (lease) this.sessionLeases.delete(lease);
      throw err;
    }
  }

  async probeCodexTaskModel(task, { force = false, allowLegacyOffset = false } = {}) {
    if (task.profile.harness !== 'codex' || task.codexEphemeral) {
      return task.codexActualModel || null;
    }
    if (!force) {
      if (task.codexProbePromise) return task.codexActualModel || null;
      if (Date.now() - task.codexLastProbeAt < 400) return task.codexActualModel || null;
    } else if (task.codexProbePromise) {
      await task.codexProbePromise.catch(() => {});
    }

    const threadId = task.codexThreadId || parseCodexJsonOutput(task.stdout).threadId;
    if (!threadId) return null;
    task.codexThreadId = threadId;
    task.codexLastProbeAt = Date.now();

    const run = (async () => {
      if (!task.codexRolloutPath) {
        task.codexRolloutPath = await findCodexRolloutPath(threadId);
      }
      if (!task.codexRolloutPath) return null;
      let model = await readCodexRolloutModel(task.codexRolloutPath, {
        minOffset: task.codexRolloutMinOffset || 0,
      });
      if (!model && allowLegacyOffset && (task.codexRolloutMinOffset || 0) > 0) {
        model = await readCodexRolloutModel(task.codexRolloutPath, { minOffset: 0 });
      }
      if (model) task.codexActualModel = model;
      return task.codexActualModel || null;
    })().catch(() => task.codexActualModel || null)
      .finally(() => {
        if (task.codexProbePromise === run) {
          task.codexProbePromise = null;
        }
      });

    task.codexProbePromise = run;
    return run;
  }

  async refreshRunningCodexModels() {
    const running = Array.from(this.tasks.values()).filter(
      (task) => task.status === 'running' && task.profile.harness === 'codex' && !task.codexEphemeral,
    );
    await Promise.all(running.map((task) => this.probeCodexTaskModel(task)));
  }

  async startTask({
    prompt, cwd, role, label, sessionKey, worktree, finishOnSettled,
    profile, executable, lease,
  }) {
    const harness = profile.harness;
    const codex = harness === 'codex';
    const claude = harness === 'claude';
    const taskId = `${harness}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const logPath = path.join(this.dataDir, 'logs', `${taskId}.log`);

    let worktreeInfo = null;
    let runCwd = cwd;
    if (worktree) {
      worktreeInfo = await this.createWorktree({ cwd, taskId, label, role });
      runCwd = worktreeInfo.effective_cwd;
    }

    let sessionDir = null;
    let continueSession = false;
    if (harness === 'pi' && sessionKey) {
      const safeKey = String(sessionKey)
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, '_');
      sessionDir = path.join(this.dataDir, 'sessions', safeKey);
      await fs.mkdir(sessionDir, { recursive: true });
      continueSession = await dirHasSessionFiles(sessionDir);
    }

    const codexSession = codex ? await readCodexSession(this.dataDir, runCwd, sessionKey) : null;
    const codexEphemeral = Boolean(codex && !codexSession?.sessionPath);
    let initialRolloutPath = null;
    let initialRolloutOffset = 0;
    if (codex && !codexEphemeral && codexSession?.threadId) {
      initialRolloutPath = await findCodexRolloutPath(codexSession.threadId);
      if (initialRolloutPath) {
        initialRolloutOffset = await getCodexRolloutSize(initialRolloutPath);
      }
    }
    const claudeSession = claude ? await readClaudeSession(this.dataDir, runCwd, sessionKey) : null;
    const outputPath = codex ? `${logPath}.reply` : null;
    const args = codex
      ? buildCodexArgs({ ...profile, ...codexSession, outputPath })
      : claude
        ? buildClaudeArgs({ ...profile, ...claudeSession })
        : buildPiArgs({
            model: profile.model,
            thinking: profile.thinking,
            tools: profile.tools,
            mode: 'json',
            sessionDir,
            continueSession,
            noSession: !sessionDir,
          });

    const logStream = await fs.open(logPath, 'w');

    let spawnEnv = process.env;
    if (claude && Object.hasOwn(process.env, 'CLAUDECODE')) {
      spawnEnv = { ...process.env };
      delete spawnEnv.CLAUDECODE;
    }

    const child = spawnWorker(executable, args, {
      cwd: runCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
    });

    let resolveDone;
    const donePromise = new Promise((res) => {
      resolveDone = res;
    });

    const task = {
      taskId,
      label: label ? String(label).trim() : null,
      promptPreview: String(prompt).trim().slice(0, 180),
      status: 'running',
      cwd: runCwd,
      originalCwd: cwd,
      worktree: worktreeInfo,
      profile,
      sessionKey: sessionKey || null,
      createdAt: Date.now(),
      endedAt: null,
      exitCode: null,
      stdout: '',
      stderr: '',
      logPath,
      child,
      donePromise,
      timedOut: false,
      cancelled: false,
      timer: null,
      codexEphemeral,
      codexThreadId: codexSession?.threadId || null,
      codexRolloutPath: initialRolloutPath,
      codexRolloutMinOffset: initialRolloutOffset,
      codexActualModel: null,
      codexProbePromise: null,
      codexLastProbeAt: 0,
      codexProbeTimer: null,
    };

    task.timer = setTimeout(() => {
      if (task.status !== 'running') return;
      task.timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (task.status === 'running') child.kill('SIGKILL');
      }, 3000).unref();
    }, profile.timeoutSec * 1000);
    task.timer.unref();

    let settled = false;
    let settleTimer;
    let forceTimer;
    let pendingLine = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      task.stdout += text;
      logStream.write(text).catch(() => {});
      if (codex && !codexEphemeral && !task.codexActualModel) {
        if (text.includes('thread.started') || text.includes('turn.started') || text.includes('item.') || text.includes('thread_id')) {
          void this.probeCodexTaskModel(task);
          if (!task.codexProbeTimer) {
            task.codexProbeTimer = setTimeout(() => {
              task.codexProbeTimer = null;
              if (task.status === 'running' && !task.codexActualModel) {
                void this.probeCodexTaskModel(task, { force: true });
              }
            }, 350);
            task.codexProbeTimer.unref();
          }
        }
      }
      if (harness !== 'pi' || !finishOnSettled || settled) return;
      const lines = (pendingLine + text).split('\n');
      pendingLine = lines.pop() || '';
      for (const line of lines) {
        if (!line.includes('agent_settled')) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type !== 'agent_settled' || event.aborted) continue;
        settled = true;
        // A provider or extension may keep the process alive after Pi has
        // finished the run. Release it before dispatching another session turn.
        settleTimer = setTimeout(() => {
          child.kill('SIGTERM');
          forceTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
        }, 600);
        break;
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      task.stderr += text;
      logStream.write(`[stderr] ${text}`).catch(() => {});
    });

    let finalized = false;
    const finalize = async (code, spawnError = null) => {
      if (finalized) return;
      finalized = true;
      clearTimeout(task.timer);
      clearTimeout(settleTimer);
      clearTimeout(forceTimer);
      clearTimeout(task.codexProbeTimer);
      task.codexProbeTimer = null;
      task.exitCode = code;
      let status;
      if (task.cancelled) {
        status = 'cancelled';
      } else if (task.timedOut) {
        status = 'failed';
        task.stderr = `${task.stderr}\nTimed out after ${profile.timeoutSec}s`.trim();
      } else if (spawnError) {
        status = 'failed';
        task.stderr = `${task.stderr}\n${spawnError.message}`.trim();
      } else if (code === 0 || (settled && code === null)) {
        status = 'completed';
      } else {
        status = 'failed';
      }
      if (codex) {
        try {
          const parsed = parseCodexJsonOutput(task.stdout);
          if (parsed.threadId) task.codexThreadId = parsed.threadId;
          if (!parsed.actualModel && !task.codexEphemeral && task.codexThreadId) {
            await this.probeCodexTaskModel(task, {
              force: true,
              allowLegacyOffset: false,
            });
            for (let attempt = 0; attempt < 2 && !task.codexActualModel && status === 'completed'; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              await this.probeCodexTaskModel(task, { force: true, allowLegacyOffset: false });
            }
            if (!task.codexActualModel && status === 'completed' && (task.codexRolloutMinOffset || 0) > 0) {
              await this.probeCodexTaskModel(task, { force: true, allowLegacyOffset: true });
            }
          }
          if (status === 'completed') {
            if (parsed.errorText || !parsed.completed) {
              throw new Error(parsed.errorText || 'Codex exited without completing the turn');
            }
            const finalText = (await fs.readFile(outputPath, 'utf8').catch((err) => {
              if (err.code === 'ENOENT') return '';
              throw err;
            })).trim();
            if (!finalText) throw new Error('Codex completed the turn without a final reply');
            const { sessionPath, threadId } = codexSession;
            if (sessionPath && !threadId) {
              if (!parsed.threadId) throw new Error('Codex did not report a session ID');
              await writeSessionIdAtomic(sessionPath, parsed.threadId, taskId);
            }
            task.finalText = finalText;
          }
        } catch (error) {
          status = 'failed';
          task.runError = error.message;
        } finally {
          await fs.rm(outputPath, { force: true }).catch(() => {});
        }
      } else if (claude) {
        try {
          if (status === 'completed') {
            const parsed = parseClaudeJsonOutput(task.stdout);
            if (parsed.errorText || !parsed.completed) {
              throw new Error(parsed.errorText || 'Claude Code exited without completing the turn');
            }
            const finalText = parsed.finalText.trim();
            if (!finalText) throw new Error('Claude Code completed the turn without a final reply');
            const { sessionPath, sessionId } = claudeSession;
            if (sessionPath && (!sessionId || (parsed.sessionId && parsed.sessionId !== sessionId))) {
              if (!parsed.sessionId) throw new Error('Claude Code did not report a session ID');
              await writeSessionIdAtomic(sessionPath, parsed.sessionId, taskId);
            }
            task.finalText = finalText;
          }
        } catch (error) {
          status = 'failed';
          task.runError = error.message;
        }
      }
      if (task.worktree) {
        await this.inspectWorktree(task.worktree);
      }
      await logStream.close().catch(() => {});
      if (lease) this.sessionLeases.delete(lease);
      task.endedAt = Date.now();
      task.status = status;
      resolveDone(task);
    };

    child.on('error', (err) => {
      finalize(-1, err);
    });
    child.on('close', (code) => {
      finalize(code ?? (settled ? null : -1));
    });
    child.stdin.on('error', () => {}); // Early CLI failures are reported on stderr/close.
    child.stdin.end(String(prompt), 'utf8');

    this.tasks.set(taskId, task);

    return {
      task_id: taskId,
      label: task.label,
      status: task.status,
      harness,
      executable_path: executable,
      ...(harness === 'pi' ? { pi_path: executable } : {}),
      cwd: runCwd,
      worktree: worktreeInfo,
      profile,
      session_key: task.sessionKey,
      log_path: logPath,
      created_at: new Date(task.createdAt).toISOString(),
    };
  }

  formatTaskSnapshot(task) {
    const harness = task.profile.harness;
    const parsed = harness === 'codex'
      ? parseCodexJsonOutput(task.stdout)
      : harness === 'claude'
        ? parseClaudeJsonOutput(task.stdout)
        : parsePiJsonOutput(task.stdout);
    const elapsedMs = (task.endedAt || Date.now()) - task.createdAt;
    const stderrTail = task.stderr.trim().slice(-2000);

    let actualModel = parsed.actualModel;
    if (harness === 'codex') {
      actualModel = parsed.actualModel || task.codexActualModel || null;
      if (
        !actualModel &&
        task.profile.model &&
        (task.codexEphemeral
          ? (parsed.jsonEvents > 0 || task.status === 'completed')
          : task.status === 'completed')
      ) {
        actualModel = task.profile.model;
      }
    }

    return {
      task_id: task.taskId,
      label: task.label,
      prompt_preview: task.promptPreview,
      status: task.status,
      harness,
      cwd: task.cwd,
      worktree: task.worktree,
      profile: task.profile,
      actual_model: actualModel,
      usage: parsed.usage,
      elapsed_ms: elapsedMs,
      exit_code: task.exitCode,
      json_events: parsed.jsonEvents,
      tool_calls: parsed.toolCalls,
      result_text: (harness === 'pi' ? parsed.finalText : task.finalText) || '',
      error_text: task.runError || parsed.errorText || (task.status === 'failed' ? stderrTail : ''),
      stderr_tail: stderrTail,
      log_path: task.logPath,
      created_at: new Date(task.createdAt).toISOString(),
    };
  }

  async waitForCompletion(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    await task.donePromise;
    return this.formatTaskSnapshot(task);
  }

  async poll(taskId, { waitMs = 15000 } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id: ${taskId}`);
    }

    if (task.status === 'running' && waitMs > 0) {
      const cappedWait = Math.min(Math.max(0, Number(waitMs) || 0), 60000);
      await Promise.race([
        task.donePromise,
        new Promise((resolve) => setTimeout(resolve, cappedWait)),
      ]);
    }

    if (task.status === 'running' && task.profile.harness === 'codex' && !task.codexEphemeral) {
      await this.probeCodexTaskModel(task);
    }

    if (task.worktree && task.status !== 'running') {
      await this.inspectWorktree(task.worktree);
    }

    return this.formatTaskSnapshot(task);
  }

  async waitTasks(taskIds, { waitMs = 20000, mode = 'all' } = {}) {
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      throw new Error('taskIds must be a non-empty array');
    }
    const tasks = taskIds.map((id) => {
      const t = this.tasks.get(id);
      if (!t) throw new Error(`Unknown task_id: ${id}`);
      return t;
    });

    const running = tasks.filter((t) => t.status === 'running');
    const cappedWait = Math.min(Math.max(0, Number(waitMs) || 0), 60000);

    if (running.length > 0 && cappedWait > 0) {
      const waiter =
        mode === 'any'
          ? Promise.race(running.map((t) => t.donePromise))
          : Promise.all(running.map((t) => t.donePromise));
      await Promise.race([
        waiter,
        new Promise((resolve) => setTimeout(resolve, cappedWait)),
      ]);
    }

    for (const t of tasks) {
      if (t.status === 'running' && t.profile.harness === 'codex' && !t.codexEphemeral) {
        await this.probeCodexTaskModel(t);
      }
      if (t.worktree && t.status !== 'running') {
        await this.inspectWorktree(t.worktree);
      }
    }

    const snapshots = tasks.map((t) => this.formatTaskSnapshot(t));
    const runningCount = snapshots.filter((s) => s.status === 'running').length;
    return {
      all_done: runningCount === 0,
      running_count: runningCount,
      completed_count: snapshots.filter((s) => s.status === 'completed').length,
      failed_count: snapshots.filter((s) => s.status === 'failed').length,
      tasks: snapshots,
    };
  }

  async cancel(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id: ${taskId}`);
    }
    if (task.status !== 'running') {
      return { task_id: taskId, status: task.status, cancelled: false };
    }
    task.cancelled = true;
    task.child.kill('SIGTERM');
    setTimeout(() => {
      if (task.status === 'running') task.child.kill('SIGKILL');
    }, 3000).unref();
    await Promise.race([
      task.donePromise,
      new Promise((resolve) => setTimeout(resolve, 3500)),
    ]);
    return { task_id: taskId, status: task.status, cancelled: true };
  }

  async cleanupWorktree(taskId, { deleteBranch = false } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id: ${taskId}`);
    }
    if (!task.worktree || !task.worktree.enabled) {
      return { task_id: taskId, cleaned: false, reason: 'Task has no worktree' };
    }
    if (task.status === 'running') {
      throw new Error(`Cannot cleanup worktree while task ${taskId} is still running`);
    }
    if (this.worktreeLeases.has(taskId)) {
      throw new Error('Close the Pi Swarm before cleaning up its worktree');
    }
    if (task.worktree.cleaned) {
      return { task_id: taskId, cleaned: true, already_cleaned: true };
    }

    await runGit(task.worktree.repo_root, [
      'worktree',
      'remove',
      '--force',
      task.worktree.path,
    ]).catch(async () => {
      await fs.rm(task.worktree.path, { recursive: true, force: true });
      await runGit(task.worktree.repo_root, ['worktree', 'prune']).catch(() => {});
    });

    let branchDeleted = false;
    if (deleteBranch && task.worktree.branch) {
      try {
        await runGit(task.worktree.repo_root, ['branch', '-D', task.worktree.branch]);
        branchDeleted = true;
      } catch {
        branchDeleted = false;
      }
    }

    task.worktree.cleaned = true;
    return {
      task_id: taskId,
      cleaned: true,
      branch: task.worktree.branch,
      branch_deleted: branchDeleted,
    };
  }

  listTasks({ limit = 25 } = {}) {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((t) => {
        const snap = this.formatTaskSnapshot(t);
        return {
          ...snap,
          result_text: snap.result_text.slice(0, 4000),
        };
      });
  }
}
