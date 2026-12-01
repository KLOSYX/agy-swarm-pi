import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{3,127}$/i;

function windowsNpmCandidates(dir) {
  return [
    path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
  ];
}

async function listNvmClaudeCandidates() {
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    const entries = await fs.readdir(nvmDir);
    return entries
      .sort()
      .reverse()
      .map((ver) => path.join(nvmDir, ver, 'bin', 'claude'));
  } catch {
    return [];
  }
}

export async function resolveClaudeExecutable(setting = 'auto') {
  const windows = process.platform === 'win32';
  const auto = !setting || setting === 'auto';
  const command = auto
    ? 'claude'
    : /^~[\\/]/.test(setting)
      ? path.join(os.homedir(), setting.slice(2))
      : setting;

  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (auto) {
    dirs.push(path.join(os.homedir(), '.local', 'bin'));
    if (windows) {
      if (process.env.LOCALAPPDATA) {
        dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Claude', 'bin'));
      }
      if (process.env.APPDATA) {
        dirs.push(path.join(process.env.APPDATA, 'npm'));
      }
    } else {
      dirs.push('/opt/homebrew/bin', '/usr/local/bin');
    }
  }

  const baseCandidates = path.isAbsolute(command)
    ? [command]
    : [
        ...dirs.map((dir) => path.resolve(dir, command)),
        ...(auto && !windows ? await listNvmClaudeCandidates() : []),
      ];

  const searched = [];
  for (const candidate of new Set(baseCandidates.flatMap((file) => {
    if (!windows) return [file];
    const ext = path.extname(file).toLowerCase();
    if (ext === '.exe' || ['.js', '.cjs', '.mjs'].includes(ext)) return [file];
    const basename = path.basename(file, ext).toLowerCase();
    const native = ext ? [] : [`${file}.exe`];
    return basename === 'claude' && (!ext || ext === '.cmd' || ext === '.ps1')
      ? [...native, ...windowsNpmCandidates(path.dirname(file))]
      : native;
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

export function buildClaudeArgs({
  model,
  thinking,
  permissionMode,
  allowedTools,
  sessionPath,
  sessionId,
}) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (sessionId) {
    args.push('--resume', sessionId);
  } else if (!sessionPath) {
    args.push('--no-session-persistence');
  }
  if (permissionMode && permissionMode !== 'default') {
    args.push('--permission-mode', permissionMode);
  }
  if (model) {
    args.push('--model', model);
  }
  if (thinking) {
    args.push('--effort', thinking);
  }
  if (allowedTools) {
    args.push('--allowedTools', allowedTools);
  }
  return args;
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export function parseClaudeJsonOutput(stdout) {
  let jsonEvents = 0;
  let sessionId = null;
  let usage = null;
  let actualModel = null;
  let completed = false;
  let resultText = '';
  let lastAssistantText = '';
  let lastError = '';
  let turnError = '';
  const toolCalls = [];

  for (const line of String(stdout || '').split(/\r?\n/)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event.type !== 'string') continue;
    jsonEvents += 1;

    if (typeof event.session_id === 'string' && SESSION_ID.test(event.session_id)) {
      sessionId = event.session_id;
    }

    if (event.type === 'system' && event.subtype === 'init') {
      if (!actualModel && typeof event.model === 'string' && event.model.trim()) {
        actualModel = event.model.trim();
      }
    } else if (event.type === 'assistant' && event.message && typeof event.message === 'object') {
      const msg = event.message;
      if (typeof msg.model === 'string' && msg.model.trim()) {
        actualModel = msg.model.trim();
      }
      if (msg.usage) {
        usage = msg.usage;
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'tool_use' && typeof block.name === 'string' && block.name.trim()) {
            toolCalls.push(block.name.trim());
          }
        }
      }
      if (!event.parent_tool_use_id) {
        const text = extractTextBlocks(msg.content);
        if (text) lastAssistantText = text;
      }
    } else if (event.type === 'result') {
      if (event.usage) {
        usage = event.usage;
      }
      if (!actualModel && event.modelUsage && typeof event.modelUsage === 'object') {
        const firstModel = Object.keys(event.modelUsage)[0];
        if (firstModel) actualModel = firstModel;
      }
      const isError = event.is_error === true
        || (typeof event.subtype === 'string' && event.subtype.startsWith('error'));
      if (isError) {
        completed = false;
        resultText = '';
        const errorList = Array.isArray(event.errors)
          ? event.errors.map((item) => String(item || '').trim()).filter(Boolean).join('; ')
          : '';
        const denied = Array.isArray(event.permission_denials) && event.permission_denials.length
          ? `Permission denied: ${event.permission_denials.map((d) => d?.tool_name).filter(Boolean).join(', ')}`
          : '';
        turnError = errorList
          || (typeof event.error === 'string' && event.error.trim())
          || (typeof event.result === 'string' && event.result.trim())
          || denied
          || (event.subtype ? `Claude Code failed (${event.subtype})` : 'Claude Code turn failed');
      } else {
        completed = true;
        turnError = '';
        if (typeof event.result === 'string' && event.result.trim()) {
          resultText = event.result.trim();
        }
      }
    } else if (event.type === 'error') {
      lastError = event.error?.message || event.message || lastError;
    }
  }

  return {
    jsonEvents,
    sessionId,
    usage,
    toolCalls,
    completed,
    finalText: completed ? (resultText || lastAssistantText) : '',
    errorText: turnError || (completed ? '' : lastError),
    actualModel,
  };
}

export async function readClaudeSession(dataDir, cwd, key) {
  if (!key) return { sessionPath: null, sessionId: null };
  const id = createHash('sha256').update(JSON.stringify([await fs.realpath(cwd), key])).digest('hex');
  const dir = path.join(dataDir, 'claude-sessions');
  await fs.mkdir(dir, { recursive: true });
  const sessionPath = path.join(dir, id);
  let sessionId;
  try {
    sessionId = (await fs.readFile(sessionPath, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { sessionPath, sessionId: null };
  }
  if (!SESSION_ID.test(sessionId)) throw new Error(`Invalid Claude Code session in ${sessionPath}`);
  return { sessionPath, sessionId };
}
