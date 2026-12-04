import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  DEFAULT_SETTINGS,
  SettingsStore,
  resolveEffectiveProfile,
} from '../src/config.mjs';
import {
  PiTaskManager,
  buildPiArgs,
  parseListModelsOutput,
  parsePiJsonOutput,
} from '../src/pi-runner.mjs';
import { createSwarmPiServer } from '../src/server.mjs';
import {
  buildCodexArgs,
  findCodexRolloutPath,
  listCodexModels,
  normalizeCodexModels,
  parseCodexJsonOutput,
  readCodexRolloutModel,
} from '../src/codex-runner.mjs';
import {
  buildClaudeArgs,
  listClaudeModels,
  normalizeClaudeModels,
  parseClaudeJsonOutput,
} from '../src/claude-runner.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-pi-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function createMockPiBinary(dir) {
  const binPath = path.join(dir, process.platform === 'win32' ? 'mock-pi.cjs' : 'mock-pi');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
if (args.includes('--list-models')) {
  console.log('Provider  Model                     Context');
  console.log('anthropic/claude-sonnet-4-5         200k');
  console.log('openai    gpt-5.4                   400k');
  process.exit(0);
}

const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};

const prompt = fs.readFileSync(0, 'utf8');
const sessionDir = getArg('--session-dir');
const hadContinue = args.includes('--continue');
const model = getArg('--model') || '(default)';
const thinking = getArg('--thinking') || 'off';
const tools = getArg('--tools') || '';

if (prompt.includes('SETTLED_WITH_OPEN_HANDLE')) {
  console.log(JSON.stringify({type: 'message_end', message: {role: 'assistant', content: 'Ready'}}));
  console.log(JSON.stringify({type: 'agent_settled', aborted: false}));
  setInterval(() => {}, 10000);
} else if (prompt.includes('SLEEP_LONG')) {
  setTimeout(() => process.exit(0), 10000);
} else {
  if (prompt.includes('WRITE_FILE')) {
    fs.writeFileSync(path.join(process.cwd(), 'README.txt'), 'edited by pi\\n');
  }
  if (sessionDir) {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), JSON.stringify({ prompt }) + '\\n');
  }
  console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'read' }));
  console.log(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'mock-provider',
      model: model,
      usage: { input: 10, output: 20 },
      content: [{
        type: 'text',
        text: JSON.stringify({ model, thinking, tools, hadContinue, prompt, cwd: process.cwd() })
      }]
    }
  }));
}
`;
  await fs.writeFile(binPath, script, { encoding: 'utf8', mode: 0o755 });
  return binPath;
}

test('SettingsStore persists and resolves default + role + override precedence', async () => {
  await withTempDir(async (dir) => {
    const store = new SettingsStore(dir);
    const initial = await store.load();
    assert.equal(initial.default.thinking, DEFAULT_SETTINGS.default.thinking);
    assert.equal(initial.roles.verifier.thinking, 'high');

    const updated = await store.patch({
      default: { model: 'anthropic/claude-sonnet-4-5', thinking: 'low' },
      roles: {
        coder: { model: 'openai/gpt-5.4', thinking: 'inherit' },
        architect: { model: '', thinking: 'xhigh', tools: 'read,grep' },
      },
    });

    const coderProfile = resolveEffectiveProfile(updated, { role: 'coder' });
    assert.equal(coderProfile.model, 'openai/gpt-5.4');
    assert.equal(coderProfile.thinking, 'low');

    const architectProfile = resolveEffectiveProfile(updated, { role: 'architect' });
    assert.equal(architectProfile.model, 'anthropic/claude-sonnet-4-5');
    assert.equal(architectProfile.thinking, 'xhigh');
    assert.equal(architectProfile.tools, 'read,grep');

    const overridden = resolveEffectiveProfile(updated, {
      role: 'coder',
      thinking: 'max',
    });
    assert.equal(overridden.thinking, 'max');

    await assert.rejects(
      () => store.patch({ default: { thinking: 'invalid-level' } }),
      /Invalid thinking level/,
    );
  });
});

test('legacy Pi presets and Codex role settings resolve independently', async () => {
  await withTempDir(async (dir) => {
    const store = new SettingsStore(dir);
    await fs.writeFile(store.filePath, JSON.stringify({
      version: 1, default: { model: 'pi-configured', thinking: 'off' },
      roles: { coder: { model: 'pi-coder', tools: 'read,bash', timeoutSec: 120 } },
    }));
    const initial = await store.load();
    assert.equal(initial.harness, 'pi');
    assert.equal(resolveEffectiveProfile(initial, { role: 'coder' }).model, 'pi-coder');
    const selected = await store.save({
      ...initial, harness: 'codex',
      default: { ...initial.default, codexModel: 'codex-configured' },
    });
    const coder = resolveEffectiveProfile(selected, { role: 'coder', thinking: 'ultra' });
    assert.equal(coder.model, 'codex-configured');
    assert.equal(coder.thinking, 'ultra');
    assert.equal(coder.tools, '');
    assert.equal(coder.timeoutSec, 120);
    assert.equal(coder.sandbox, 'workspace-write');
    assert.equal(resolveEffectiveProfile(selected).sandbox, 'read-only');
    assert.throws(() => resolveEffectiveProfile(selected, { tools: 'read' }), /Pi only/);
    await assert.rejects(() => store.save({ ...selected, harness: 'both' }), /Invalid harness/);
  });
});

test('only the panel selects a harness, active work blocks switches, and old boards cannot dispatch', async () => {
  await withTempDir(async (dir) => {
    const { server, settingsStore, taskManager } = createSwarmPiServer({ dataDir: path.join(dir, 'data') });
    const piPath = await createMockPiBinary(dir);
    await settingsStore.patch({ piPath, codexPath: path.join(dir, 'missing-codex') });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'harness-settings', version: '1.0.0' });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const call = (name, args = {}) => client.callTool({ name, arguments: args });
      const initial = (await call('pi_get_settings')).structuredContent.settings;
      const setCodex = () => call('app_save_settings', { settings: { ...initial, harness: 'codex' } });
      const boardArgs = { title: 'Swarm', cwd: dir, members: [{ name: 'worker' }] };
      assert.deepEqual((await call('app_read_board')).structuredContent.boards, []);
      const piBoard = (await call('pi_create_swarm', boardArgs)).structuredContent;
      assert.equal(piBoard.harness, 'pi');
      const modelTools = (await client.listTools()).tools;
      assert.equal(modelTools.find(({ name }) => name === 'pi_update_settings').inputSchema.properties.harness, undefined);
      assert.equal(modelTools.find(({ name }) => name === 'pi_submit_task').inputSchema.properties.harness, undefined);

      const active = await taskManager.submit({ prompt: 'SLEEP_LONG', cwd: dir });
      try {
        const switchAttempt = await setCodex();
        assert.equal(switchAttempt.isError, true);
        assert.match(switchAttempt.content[0].text, /before switching harnesses/);
      } finally {
        await taskManager.cancel(active.task_id);
      }
      assert.equal((await setCodex()).structuredContent.settings.harness, 'codex');
      const refused = await call('pi_swarm_post', { boardId: piBoard.id, to: 'worker', assignmentKey: 'continue', text: 'Continue' });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /This swarm uses pi/);
      assert.equal((await call('pi_create_swarm', boardArgs)).structuredContent.harness, 'codex');
      assert.deepEqual((await call('app_read_board')).structuredContent.boards.map(({ harness }) => harness), ['codex', 'pi']);
      const codexModels = await call('pi_list_models');
      assert.notEqual(codexModels.isError, true);
      assert.ok(Array.isArray(codexModels.structuredContent.models));
      if (!codexModels.structuredContent.executablePath) {
        assert.deepEqual(codexModels.structuredContent.models, []);
        assert.match(codexModels.structuredContent.error, /Codex executable not found/);
      }
      assert.equal((await call('app_refresh_models')).structuredContent.settings.harness, 'codex');
      const missing = await call('pi_submit_task', { prompt: 'Hello', cwd: dir });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /Codex executable not found/);
      assert.equal(taskManager.listTasks().length, 1);
    } finally {
      await client.close();
    }
  });
});

test('Codex uses stdin and parses completion, usage, and terminal errors', () => {
  const threadId = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const options = { model: 'my-model', sandbox: 'read-only', thinking: 'high', outputPath: '/output with spaces' };
  assert.deepEqual(buildCodexArgs({ ...options, sessionPath: '/session', threadId }), [
    'exec', 'resume', threadId, '--json', '--skip-git-repo-check', '--output-last-message', '/output with spaces',
    '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', '--model', 'my-model',
    '-c', 'model_reasoning_effort="high"', '-',
  ]);
  assert.ok(buildCodexArgs(options).includes('--ephemeral'));
  const output = [
    'CLI prelude',
    JSON.stringify({ type: 'thread.started', thread_id: threadId }),
    '{"type":"error","message":"Reconnecting"}',
    '{"type":"item.completed","item":{"type":"command_execution"}}',
    '{"type":"item.completed","item":{"type":"mcp_tool_call","server":"demo","tool":"status"}}',
  ].join('\r\n');
  const done = parseCodexJsonOutput(`${output}\n{"type":"turn.completed","usage":{"input_tokens":20}}`);
  assert.equal(done.threadId, threadId);
  assert.deepEqual(done.toolCalls, ['command_execution', 'demo/status']);
  assert.deepEqual(done.usage, { input_tokens: 20 });
  assert.equal(done.actualModel, null);
  assert.equal(done.errorText, '');
  assert.equal(done.completed, true);
  const failed = parseCodexJsonOutput(`${output}\n{"type":"turn.failed","error":{"message":"Login failed"}}`);
  assert.equal(failed.completed, false);
  assert.equal(failed.errorText, 'Login failed');
});

test('Claude Code settings resolve independently and validate permission modes and effort levels', async () => {
  await withTempDir(async (dir) => {
    const store = new SettingsStore(dir);
    const initial = await store.load();
    assert.equal(initial.claudePath, 'auto');
    assert.equal(initial.default.claudePermissionMode, 'dontAsk');
    assert.equal(initial.roles.coder.claudePermissionMode, 'acceptEdits');
    assert.equal(initial.roles.verifier.claudePermissionMode, 'inherit');

    const saved = await store.save({
      ...initial,
      harness: 'claude',
      default: {
        ...initial.default,
        claudeModel: 'sonnet',
        claudeThinking: 'medium',
        claudePermissionMode: 'dontask',
        claudeAllowedTools: 'Read, Grep , Glob',
      },
      roles: {
        ...initial.roles,
        coder: {
          ...initial.roles.coder,
          claudePermissionMode: 'acceptedits',
          claudeAllowedTools: 'Read,Edit,Write,Bash',
        },
      },
    });
    assert.equal(saved.default.claudePermissionMode, 'dontAsk');
    assert.equal(saved.roles.coder.claudePermissionMode, 'acceptEdits');

    const coder = resolveEffectiveProfile(saved, { role: 'coder', thinking: 'max' });
    assert.equal(coder.harness, 'claude');
    assert.equal(coder.model, 'sonnet');
    assert.equal(coder.thinking, 'max');
    assert.equal(coder.permissionMode, 'acceptEdits');
    assert.equal(coder.allowedTools, 'Read,Edit,Write,Bash');
    assert.equal(coder.tools, '');

    const verifier = resolveEffectiveProfile(saved, { role: 'verifier' });
    assert.equal(verifier.permissionMode, 'dontAsk');
    assert.equal(verifier.allowedTools, 'Read,Grep,Glob');
    assert.equal(verifier.thinking, 'medium');

    assert.throws(() => resolveEffectiveProfile(saved, { tools: 'read' }), /Pi only/);
    assert.throws(() => resolveEffectiveProfile(saved, { thinking: 'ultra' }), /Invalid Claude Code effort level/);
    await assert.rejects(
      () => store.patch({ default: { claudePermissionMode: 'invalid-mode' } }),
      /Invalid Claude Code permission mode/,
    );
  });
});

test('Claude Code builds CLI args and parses stream-json events, tool calls, model, and errors', () => {
  const sid = '7f3a1c2e-9b40-4d8e-a12f-6c8b9e0d1a2b';
  assert.deepEqual(
    buildClaudeArgs({
      model: 'opus',
      thinking: 'high',
      permissionMode: 'acceptEdits',
      allowedTools: 'Read,Edit,Bash',
      sessionPath: '/session',
      sessionId: sid,
    }),
    [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--resume', sid,
      '--permission-mode', 'acceptEdits',
      '--model', 'opus',
      '--effort', 'high',
      '--allowedTools', 'Read,Edit,Bash',
    ],
  );
  const ephemeralArgs = buildClaudeArgs({ permissionMode: 'default' });
  assert.ok(ephemeralArgs.includes('--no-session-persistence'));
  assert.ok(!ephemeralArgs.includes('--permission-mode'));

  const stream = [
    'non-json prelude',
    JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }),
    JSON.stringify({
      type: 'assistant',
      session_id: sid,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'text', text: 'Checking files...' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
          { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: {} },
        ],
      },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sid,
      result: 'All green.',
      usage: { input_tokens: 100, output_tokens: 40 },
    }),
  ].join('\r\n');
  const parsed = parseClaudeJsonOutput(stream);
  assert.equal(parsed.jsonEvents, 3);
  assert.equal(parsed.sessionId, sid);
  assert.equal(parsed.actualModel, 'claude-sonnet-4-6');
  assert.deepEqual(parsed.toolCalls, ['Read', 'Bash']);
  assert.deepEqual(parsed.usage, { input_tokens: 100, output_tokens: 40 });
  assert.equal(parsed.completed, true);
  assert.equal(parsed.finalText, 'All green.');
  assert.equal(parsed.errorText, '');

  const fallback = parseClaudeJsonOutput([
    JSON.stringify({
      type: 'assistant',
      session_id: sid,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fallback text' }] },
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '' }),
  ].join('\n'));
  assert.equal(fallback.completed, true);
  assert.equal(fallback.finalText, 'Fallback text');

  const denied = parseClaudeJsonOutput(JSON.stringify({
    type: 'result',
    subtype: 'error',
    is_error: true,
    session_id: sid,
    result: '',
    permission_denials: [{ tool_name: 'Bash' }],
  }));
  assert.equal(denied.completed, false);
  assert.equal(denied.finalText, '');
  assert.match(denied.errorText, /Permission denied: Bash/);
});

test('MCP server supports selecting Claude Code harness, updating settings, and reporting missing binary', async () => {
  await withTempDir(async (dir) => {
    const { server, settingsStore } = createSwarmPiServer({ dataDir: path.join(dir, 'data') });
    await settingsStore.patch({ claudePath: path.join(dir, 'missing-claude') });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-settings', version: '1.0.0' });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const call = (name, args = {}) => client.callTool({ name, arguments: args });
      const initial = (await call('pi_get_settings')).structuredContent;
      assert.equal(initial.claudeStatus.found, false);

      const patched = (await call('pi_update_settings', {
        default: { claudeModel: 'opus', claudeThinking: 'high', claudePermissionMode: 'auto', claudeAllowedTools: 'Read,Bash' },
      })).structuredContent;
      assert.equal(patched.settings.default.claudeModel, 'opus');
      assert.equal(patched.settings.default.claudePermissionMode, 'auto');
      assert.equal(patched.settings.default.claudeAllowedTools, 'Read,Bash');

      const switched = (await call('app_save_settings', {
        settings: { ...patched.settings, harness: 'claude' },
      })).structuredContent;
      assert.equal(switched.settings.harness, 'claude');

      const board = (await call('pi_create_swarm', {
        title: 'Claude Swarm', cwd: dir, members: [{ name: 'coder', role: 'coder' }],
      })).structuredContent;
      assert.equal(board.harness, 'claude');

      const claudeModels = await call('pi_list_models');
      assert.notEqual(claudeModels.isError, true);
      assert.ok(Array.isArray(claudeModels.structuredContent.models));
      if (!claudeModels.structuredContent.executablePath) {
        assert.deepEqual(claudeModels.structuredContent.models, []);
        assert.match(claudeModels.structuredContent.error, /Claude Code executable not found/);
      }
      assert.equal((await call('app_refresh_models')).structuredContent.settings.harness, 'claude');

      const missing = await call('pi_submit_task', { prompt: 'Hello', cwd: dir });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /Claude Code executable not found/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test('buildPiArgs, parsePiJsonOutput, and parseListModelsOutput handle edge cases', () => {
  const args = buildPiArgs({
    model: 'anthropic/claude-sonnet-4-5',
    thinking: 'high',
    tools: 'read,edit',
    sessionDir: '/tmp/sess',
    continueSession: true,
  });
  assert.deepEqual(args, [
    '--mode',
    'json',
    '--session-dir',
    '/tmp/sess',
    '--continue',
    '--model',
    'anthropic/claude-sonnet-4-5',
    '--thinking',
    'high',
    '--tools',
    'read,edit',
    '-p',
  ]);

  const parsed = parsePiJsonOutput(
    [
      JSON.stringify({
        type: 'message_start',
        message: { role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-5' },
      }),
      JSON.stringify({ type: 'tool_execution_start', toolName: 'bash' }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: 'All tests passed.' },
      }),
    ].join('\n'),
  );
  assert.deepEqual(parsed.toolCalls, ['bash']);
  assert.equal(parsed.actualModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(parsed.finalText, 'All tests passed.');

  const models = parseListModelsOutput(
    'Provider Model\nanthropic/claude-sonnet-4-5 200k\nopenai gpt-5.4 400k',
  );
  assert.deepEqual(
    models.map((m) => m.id),
    ['anthropic/claude-sonnet-4-5', 'openai/gpt-5.4'],
  );
});

test('PiTaskManager supports batch waitTasks, sessions, worktree isolation, cleanup, and cancel', async () => {
  await withTempDir(async (dir) => {
    const mockPi = await createMockPiBinary(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'README.txt'), 'initial\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['add', 'README.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const store = new SettingsStore(path.join(dir, 'data'));
    await store.patch({
      piPath: mockPi,
      default: { model: 'anthropic/claude-sonnet-4-5', thinking: 'medium' },
    });

    const manager = new PiTaskManager({
      dataDir: path.join(dir, 'data'),
      settingsStore: store,
    });

    const modelsRes = await manager.listModels({ refresh: true });
    assert.equal(modelsRes.error, null);
    assert.equal(modelsRes.models.length, 2);

    // Parallel batch submit: one read-only + one isolated worktree writer
    const [t1, t2] = await Promise.all([
      manager.submit({
        prompt: 'Turn 1',
        cwd: repoDir,
        label: 'rev-1',
        role: 'verifier',
        sessionKey: 'worker-1',
      }),
      manager.submit({
        prompt: 'WRITE_FILE',
        cwd: repoDir,
        label: 'coder-1',
        role: 'coder',
        worktree: true,
      }),
    ]);

    const batch = await manager.waitTasks([t1.task_id, t2.task_id], {
      waitMs: 5000,
      mode: 'all',
    });
    assert.equal(batch.all_done, true);
    assert.equal(batch.completed_count, 2);

    const snap1 = batch.tasks[0];
    assert.equal(snap1.actual_model, 'mock-provider/anthropic/claude-sonnet-4-5');
    assert.equal(JSON.parse(snap1.result_text).hadContinue, false);

    const snap2 = batch.tasks[1];
    assert.equal(snap2.worktree.enabled, true);
    assert.match(snap2.worktree.branch, /^swarm-pi\/coder-1-/);
    assert.match(snap2.worktree.status_short, /README\.txt/);
    // Main repo stays untouched
    assert.equal(await fs.readFile(path.join(repoDir, 'README.txt'), 'utf8'), 'initial\n');

    const cleaned = await manager.cleanupWorktree(t2.task_id, { deleteBranch: true });
    assert.equal(cleaned.cleaned, true);
    assert.equal(cleaned.branch_deleted, true);

    // Session continuation check
    const followUp = `Turn 2\n${'多语言任务 '.repeat(30000)}\nEnd of instructions`;
    const t3 = await manager.submit({
      prompt: followUp,
      cwd: repoDir,
      role: 'verifier',
      sessionKey: 'worker-1',
    });
    const p3 = await manager.poll(t3.task_id, { waitMs: 5000 });
    const resumedTurn = JSON.parse(p3.result_text);
    assert.equal(resumedTurn.hadContinue, true);
    assert.equal(resumedTurn.prompt, followUp);

    const settledTask = await manager.submit({
      prompt: 'SETTLED_WITH_OPEN_HANDLE', cwd: repoDir, finishOnSettled: true,
    });
    const settled = await manager.poll(settledTask.task_id, { waitMs: 5000 });
    assert.equal(settled.status, 'completed');
    assert.equal(settled.result_text, 'Ready');

    // Cancel check
    const longTask = await manager.submit({
      prompt: 'SLEEP_LONG',
      cwd: repoDir,
      role: 'coder',
    });
    const cancelRes = await manager.cancel(longTask.task_id);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.status, 'cancelled');
  });
});

test('MCP server exposes task tools and serves the bundled Pi Swarm MCP App', async () => {
  await withTempDir(async (dir) => {
    const uiDistPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'ui',
      'dist',
      'settings.html',
    );
    const { server } = createSwarmPiServer({
      dataDir: path.join(dir, 'data'),
      uiHtmlPath: uiDistPath,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const toolsList = await client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    for (const expected of [
      'open_pi_swarm_settings',
      'app_get_state',
      'app_set_language',
      'app_save_settings',
      'app_refresh_models',
      'app_cancel_task',
      'app_cleanup_worktree',
      'pi_get_settings',
      'pi_update_settings',
      'pi_list_models',
      'pi_submit_task',
      'pi_poll_task',
      'pi_wait_tasks',
      'pi_cancel_task',
      'pi_cleanup_worktree',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }

    const res = await client.readResource({ uri: 'ui://swarm-pi/settings.html' });
    assert.equal(res.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(res.contents[0].text.includes('<html lang="en">'));
    assert.match(res.contents[0].text, /<style>\s*\S[\s\S]*?<\/style>/);
    assert.match(res.contents[0].text, /<div id="app"><\/div>\s*<script>\s*\S[\s\S]*?<\/script>/);
    assert.ok(res.contents[0].text.includes('Shared message board'));
    assert.ok(res.contents[0].text.includes('任务看板'));
    assert.ok(res.contents[0].text.includes('共享消息板'));
    assert.ok(res.contents[0].text.includes('role="combobox"'));
    assert.ok(res.contents[0].text.includes('btn-refresh-models-inline'));
    assert.ok(res.contents[0].text.includes('Waiting for model…'));
    assert.ok(res.contents[0].text.includes('等待上报'));
    assert.ok(Buffer.byteLength(res.contents[0].text, 'utf8') < 10 * 1024 * 1024);

    const opened = await client.callTool({
      name: 'open_pi_swarm_settings',
      arguments: { tab: 'tasks' },
    });
    assert.equal(opened.structuredContent.initialTab, 'tasks');

    await client.close();
    await server.close();
  });
});


test('panel language defaults to English and survives reconnects independently of model settings', async () => {
  await withTempDir(async (dataDir) => {
    async function withServer(run) {
      const { server } = createSwarmPiServer({ dataDir });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'language-test', version: '1.0.0' });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await run((name, args = {}) => client.callTool({ name, arguments: args }));
      } finally {
        await client.close();
        await server.close();
      }
    }

    await withServer(async (call) => {
      const initial = (await call('app_get_state')).structuredContent;
      assert.equal(initial.language, 'en');
      await call('app_set_language', { language: 'zh-CN' });
      assert.equal((await call('app_set_language', { language: 'fr' })).isError, true);
      const updated = (await call('app_get_state')).structuredContent;
      assert.equal(updated.language, 'zh-CN');
      assert.deepEqual(updated.settings, initial.settings);
      assert.equal((await call('app_save_settings', { settings: initial.defaults })).structuredContent.language, 'zh-CN');
    });
    await withServer(async (call) => {
      assert.equal((await call('open_pi_swarm_settings')).structuredContent.language, 'zh-CN');
      await call('app_set_language', { language: 'en' });
    });
    await withServer(async (call) => {
      assert.equal((await call('open_pi_swarm_settings')).structuredContent.language, 'en');
    });
  });
});

test('normalizeCodexModels and listCodexModels handle app-server pagination, omitted jsonrpc, open stdin, and hidden filtering', {
  skip: process.platform === 'win32' && 'The mock Codex executable uses a POSIX shebang',
}, async () => {
  const unit = normalizeCodexModels([
    { id: 'hidden-model', hidden: true, displayName: 'Hidden' },
    {
      id: 'gpt-5.6-codex',
      displayName: 'GPT-5.6 Codex',
      description: 'Default coding model',
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      defaultReasoningEffort: 'high',
    },
    { id: 'gpt-5.6-codex', displayName: 'Duplicate ignored' },
    {
      model: 'o4-mini',
      display_name: 'O4 Mini',
      is_default: false,
      supported_reasoning_efforts: ['medium', { effort: 'high' }],
      default_reasoning_effort: 'medium',
    },
  ]);
  assert.equal(unit.defaultModel, 'gpt-5.6-codex');
  assert.deepEqual(unit.defaultSupportedEfforts, ['low', 'high']);
  assert.deepEqual(unit.models, [
    {
      id: 'gpt-5.6-codex',
      label: 'GPT-5.6 Codex',
      description: 'Default coding model',
      isDefault: true,
      supportedEfforts: ['low', 'high'],
      defaultEffort: 'high',
    },
    {
      id: 'o4-mini',
      label: 'O4 Mini',
      isDefault: false,
      supportedEfforts: ['medium', 'high'],
      defaultEffort: 'medium',
    },
  ]);

  await withTempDir(async (dir) => {
    const mockCodex = path.join(dir, 'mock-codex');
    await fs.writeFile(mockCodex, `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['app-server']);
let stdinEnded = false;
let initializedSeen = false;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => { stdinEnded = true; });
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      assert.equal(stdinEnded, false);
      console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } }));
    } else if (msg.method === 'initialized') {
      initializedSeen = true;
    } else if (msg.method === 'model/list') {
      assert.equal(stdinEnded, false, 'stdin must remain open until final model/list page');
      assert.equal(initializedSeen, true);
      if (!msg.params || !msg.params.cursor) {
        console.log(JSON.stringify({
          id: msg.id,
          result: {
            data: [
              { id: 'internal-secret', hidden: true, displayName: 'Internal' },
              {
                id: 'gpt-5.6',
                displayName: 'GPT-5.6',
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'xhigh' }],
                defaultReasoningEffort: 'medium',
              },
            ],
            nextCursor: 'page-2',
          },
        }));
      } else {
        assert.equal(msg.params.cursor, 'page-2');
        console.log(JSON.stringify({
          id: msg.id,
          result: {
            data: [
              {
                id: 'gpt-5.6-mini',
                display_name: 'GPT-5.6 Mini',
                supported_reasoning_efforts: ['minimal', 'low'],
                default_reasoning_effort: 'low',
              },
            ],
            nextCursor: null,
          },
        }));
      }
    }
  }
});
`, { mode: 0o755 });

    const res = await listCodexModels(mockCodex);
    assert.equal(res.error, null);
    assert.equal(res.defaultModel, 'gpt-5.6');
    assert.deepEqual(res.defaultSupportedEfforts, ['low', 'medium', 'xhigh']);
    assert.deepEqual(res.models.map((m) => m.id), ['gpt-5.6', 'gpt-5.6-mini']);
    assert.deepEqual(res.models[1].supportedEfforts, ['minimal', 'low']);
    assert.equal(res.models[1].defaultEffort, 'low');
  });
});

test('normalizeClaudeModels and listClaudeModels avoid strict-mcp/bare flags, resolve default without listing default literally, and strip account', {
  skip: process.platform === 'win32' && 'The mock Claude executable uses a POSIX shebang',
}, async () => {
  const unit = normalizeClaudeModels([
    { value: 'default', resolvedModel: 'claude-opus-4-6', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'opus', displayName: 'Opus 4.6', resolvedModel: 'claude-opus-4-6', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'opus[1m]', displayName: 'Opus 4.6 1M', resolvedModel: 'claude-opus-4-6', supportedEffortLevels: ['high', 'max'] },
    { value: 'opus', displayName: 'Duplicate' },
  ]);
  assert.equal(unit.defaultModel, 'claude-opus-4-6');
  assert.deepEqual(unit.defaultSupportedEfforts, ['low', 'medium', 'high', 'max']);
  assert.equal(unit.models.some((m) => m.id === 'default'), false);
  assert.deepEqual(unit.models.map((m) => m.id), ['opus', 'opus[1m]']);
  assert.equal(unit.models[0].isDefault, true);
  assert.equal(unit.models[1].isDefault, false);

  await withTempDir(async (dir) => {
    const mockClaude = path.join(dir, 'mock-claude');
    await fs.writeFile(mockClaude, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.ok(args.includes('-p'));
assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
assert.ok(args.includes('--verbose'));
assert.ok(args.includes('--no-session-persistence'));
assert.ok(args.includes('--settings'));
assert.equal(args.includes('--strict-mcp-config'), false);
assert.equal(args.includes('--bare'), false);
assert.equal(process.env.CLAUDECODE, undefined);
assert.equal(process.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      console.log(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            models: [
              { value: 'default', displayName: 'Default (Sonnet 4.6)', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
              { value: 'sonnet', displayName: 'Sonnet 4.6', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
              { value: 'haiku', displayName: 'Haiku 4.5', resolvedModel: 'claude-haiku-4-5', supportedEffortLevels: ['low', 'medium'] },
            ],
            account: { email: 'secret@example.com', subscriptionType: 'max' },
          },
        },
      }));
    }
  }
});
`, { mode: 0o755 });

    const prevEnv = process.env.CLAUDECODE;
    process.env.CLAUDECODE = '1';
    try {
      const res = await listClaudeModels(mockClaude);
      assert.equal(res.error, null);
      assert.equal(res.defaultModel, 'claude-sonnet-4-6');
      assert.deepEqual(res.defaultSupportedEfforts, ['low', 'medium', 'high']);
      assert.deepEqual(res.models.map((m) => m.id), ['sonnet', 'haiku']);
      assert.equal(res.models[0].isDefault, true);
      assert.equal(JSON.stringify(res).includes('account'), false);
      assert.equal(JSON.stringify(res).includes('secret@example.com'), false);
    } finally {
      if (prevEnv === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevEnv;
    }
  });
});

test('findCodexRolloutPath and readCodexRolloutModel sort days descending, skip symlinks, and honor minOffset across resumed turns', async () => {
  await withTempDir(async (codexHome) => {
    const tid = '0199a213-81c0-7800-8aa1-bbab2a035a53';
    const dayOld = path.join(codexHome, 'sessions', '2026', '12', '01');
    const dayNew = path.join(codexHome, 'sessions', '2026', '12', '03');
    const outsideDir = path.join(codexHome, 'outside');
    await fs.mkdir(dayOld, { recursive: true });
    await fs.mkdir(dayNew, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const oldRollout = path.join(dayOld, `rollout-2026-12-01T00-00-00-${tid}.jsonl`);
    const newRollout = path.join(dayNew, `rollout-2026-12-03T12-00-00-${tid}.jsonl`);
    const symlinkTarget = path.join(outsideDir, `rollout-9999-99-99T00-00-00-${tid}.jsonl`);
    await fs.writeFile(oldRollout, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-old' } })}\n`);
    await fs.writeFile(newRollout, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } })}\n`);
    await fs.writeFile(symlinkTarget, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-symlink-trap' } })}\n`);

    if (process.platform !== 'win32') {
      await fs.symlink(outsideDir, path.join(codexHome, 'sessions', '2026', '12', '99')).catch(() => {});
      await fs.symlink(symlinkTarget, path.join(dayNew, `rollout-9999-99-99T00-00-00-${tid}.jsonl`)).catch(() => {});
    }

    const found = await findCodexRolloutPath(tid, { codexHome });
    assert.equal(found, newRollout);
    assert.equal(await readCodexRolloutModel(found), 'gpt-5.5');

    const minOffset = (await fs.stat(found)).size;
    assert.equal(await readCodexRolloutModel(found, { minOffset }), null);

    await fs.appendFile(found, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-codex' } })}\n`);
    assert.equal(await readCodexRolloutModel(found, { minOffset }), 'gpt-5.6-codex');
  });
});

test('MCP panel caches models per harness and non-blocking listModels allows switching harnesses while probing', {
  skip: process.platform === 'win32' && 'Mock harness scripts use POSIX shebangs',
}, async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, 'data');
    const mockPi = path.join(dir, 'mock-pi');
    const mockCodex = path.join(dir, 'mock-codex');
    const slowCodex = path.join(dir, 'slow-codex');
    const mockClaude = path.join(dir, 'mock-claude');

    await fs.writeFile(mockPi, `#!/usr/bin/env node
console.log('provider  model\\nopenai    gpt-5\\nanthropic claude-sonnet-4-6');
`, { mode: 0o755 });

    const codexServerScript = (delayMs) => `#!/usr/bin/env node
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ id: msg.id, result: {} }));
    } else if (msg.method === 'model/list') {
      setTimeout(() => {
        console.log(JSON.stringify({
          id: msg.id,
          result: {
            data: [
              { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
            ],
            nextCursor: null,
          },
        }));
      }, ${delayMs});
    }
  }
});
`;
    await fs.writeFile(mockCodex, codexServerScript(0), { mode: 0o755 });
    await fs.writeFile(slowCodex, codexServerScript(400), { mode: 0o755 });
    await fs.writeFile(mockClaude, `#!/usr/bin/env node
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      console.log(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            models: [
              { value: 'default', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
              { value: 'sonnet', displayName: 'Sonnet 4.6', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
            ],
          },
        },
      }));
    }
  }
});
`, { mode: 0o755 });

    const { server } = createSwarmPiServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'multi-harness-models-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = (name, argumentsObj = {}) => client.callTool({ name, arguments: argumentsObj });

    try {
      const initial = (await call('app_get_state')).structuredContent;
      const saved = (await call('app_save_settings', {
        settings: {
          ...initial.settings,
          piPath: mockPi,
          codexPath: mockCodex,
          claudePath: mockClaude,
        },
      })).structuredContent;

      await call('app_refresh_models', { harness: 'codex', executablePath: mockCodex });
      await call('app_refresh_models', { harness: 'claude', executablePath: mockClaude });
      const stateAfterPi = (await call('app_refresh_models', { harness: 'pi', executablePath: mockPi })).structuredContent;

      assert.deepEqual(stateAfterPi.modelsByHarness.codex.models.map((m) => m.id), ['gpt-5.6-luna']);
      assert.deepEqual(stateAfterPi.modelsByHarness.claude.models.map((m) => m.id), ['sonnet']);
      assert.deepEqual(stateAfterPi.modelsByHarness.pi.models.map((m) => m.id), ['openai/gpt-5', 'anthropic/claude-sonnet-4-6']);

      const codexListed = await call('pi_list_models', { harness: 'codex' });
      assert.notEqual(codexListed.isError, true);
      assert.deepEqual(codexListed.structuredContent.models.map((m) => m.id), ['gpt-5.6-luna']);

      const claudeListed = await call('pi_list_models', { harness: 'claude' });
      assert.notEqual(claudeListed.isError, true);
      assert.deepEqual(claudeListed.structuredContent.models.map((m) => m.id), ['sonnet']);

      const missingRes = (await call('app_refresh_models', {
        harness: 'codex',
        executablePath: path.join(dir, 'does-not-exist'),
      })).structuredContent;
      assert.deepEqual(missingRes.modelsByHarness.codex.models, []);
      assert.match(missingRes.modelsByHarness.codex.error, /Codex executable not found/);

      const slowProbePromise = call('app_refresh_models', {
        harness: 'codex',
        refresh: true,
        executablePath: slowCodex,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const switchRes = await call('app_save_settings', {
        settings: { ...saved.settings, harness: 'claude' },
      });
      assert.notEqual(switchRes.isError, true, JSON.stringify(switchRes.content));
      assert.equal(switchRes.structuredContent.settings.harness, 'claude');

      const slowResult = await slowProbePromise;
      assert.deepEqual(slowResult.structuredContent.modelsByHarness.codex.models.map((m) => m.id), ['gpt-5.6-luna']);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test('the plugin manifest starts the bundled MCP panel directly with Node', async () => {
  await withTempDir(async (dir) => {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const data = path.join(dir, 'plugin data with spaces');
    const config = JSON.parse(await fs.readFile(path.join(root, 'mcp_config.json'), 'utf8')).mcpServers.pi;
    assert.equal(config.command, 'node');
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args.map((arg) => arg.replace('${PLUGIN_ROOT}', root).replace('${PLUGIN_DATA}', data)),
    });
    const client = new Client({ name: 'bundle-smoke', version: '1.0.0' });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      const eager = Object.entries(config.tools ?? {}).filter(([, tool]) => tool.eager).map(([name]) => name);
      assert.deepEqual(eager.sort(), ['open_pi_swarm_settings', 'pi_create_swarm', 'pi_get_settings', 'pi_swarm_inbox', 'pi_swarm_post']);
      assert.ok(eager.every((name) => tools.some((tool) => tool.name === name)));
      const panel = tools.find(({ name }) => name === 'open_pi_swarm_settings');
      assert.ok(panel?._meta?.['com.google.antigravity/ui']?.entrypoints.some(({ type }) => type === 'aux_pane'));
      const app = await client.readResource({ uri: 'ui://swarm-pi/settings.html' });
      assert.match(app.contents[0].text, /Active harness/);
      const result = await client.callTool({ name: 'pi_get_settings', arguments: {} });
      assert.equal(result.structuredContent.settingsPath, path.join(data, 'settings.json'));
      const board = await client.callTool({
        name: 'pi_create_swarm',
        arguments: { title: 'Bundle smoke test', cwd: root, members: [{ name: 'coder', brief: 'Review the build' }] },
      });
      assert.equal(board.structuredContent.members[0].brief, 'Review the build');
      const watch = await client.callTool({
        name: 'pi_swarm_watch', arguments: { boardId: board.structuredContent.id },
      });
      assert.equal(watch.structuredContent.coordinatorWakeReady, false);
    } finally {
      await client.close();
    }
  });
});
