import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../src/config.mjs';
import { PiTaskManager } from '../src/pi-runner.mjs';
import { SwarmBoards } from '../src/board.mjs';

const sessionId = '7f3a1c2e-9b40-4d8e-a12f-6c8b9e0d1a2b';

test('Claude Code worker keeps its worktree and resumes its exact session across board turns', {
  skip: process.platform === 'win32' && 'The mock Claude Code executable uses a POSIX shebang',
}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-claude-worker-'));
  const dataDir = path.join(dir, 'data with spaces');
  const repo = path.join(dir, 'repo');
  const mock = path.join(dir, 'mock-claude');
  const previousClaudeEnv = process.env.CLAUDECODE;
  process.env.CLAUDECODE = '1';
  try {
    await fs.mkdir(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'original\n');
    git('add', 'tracked.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial commit');
    await fs.writeFile(mock, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const emit = (evt) => console.log(JSON.stringify(evt));
assert.equal(process.env.CLAUDECODE, undefined);
assert.ok(args.includes('-p'));
assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
assert.ok(args.includes('--verbose'));
if (args.includes('--input-format')) {
  assert.equal(process.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(!args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--bare'));
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
        emit({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              models: [
                {
                  value: 'default',
                  displayName: 'Default (Sonnet 4.6)',
                  resolvedModel: 'claude-sonnet-4-6',
                  supportedEffortLevels: ['low', 'medium', 'high'],
                },
                {
                  value: 'sonnet',
                  displayName: 'Sonnet 4.6',
                  resolvedModel: 'claude-sonnet-4-6',
                  supportedEffortLevels: ['low', 'medium', 'high'],
                },
                {
                  value: 'opus',
                  displayName: 'Opus 4.6',
                  resolvedModel: 'claude-opus-4-6',
                  supportedEffortLevels: ['low', 'medium', 'high', 'max'],
                },
              ],
              account: { email: 'hidden@example.com' },
            },
          },
        });
        process.exit(0);
      }
    }
  });
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  const sessionId = '${sessionId}';
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'sonnet' });
  emit({
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [
        { type: 'text', text: 'SWARM_POST @coordinator Interim' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'tracked.txt' } },
      ],
    },
  });
  if (prompt.includes('FAIL_TURN')) {
    assert.ok(args.includes('--no-session-persistence'));
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: sessionId,
      result: 'This must not be routed',
      errors: ['Synthetic Claude failure'],
    });
  } else if (prompt.includes('写入文件')) {
    assert.ok(!args.includes('--resume'));
    assert.ok(!args.includes('--no-session-persistence'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Edit,Bash');
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: 'tracked.txt' } }],
      },
    });
    fs.writeFileSync('tracked.txt', 'edited by Claude Code\\n');
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      result: 'Edited\\nSWARM_POST @coordinator Ready for review',
      usage: { input_tokens: 12, output_tokens: 34 },
    });
  } else {
    assert.equal(args[args.indexOf('--resume') + 1], sessionId);
    assert.equal(fs.readFileSync('tracked.txt', 'utf8'), 'edited by Claude Code\\n');
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      result: 'Resumed',
      usage: { input_tokens: 20, output_tokens: 15 },
    });
  }
}
`, { mode: 0o755 });

    const settingsStore = new SettingsStore(dataDir);
    const taskManager = new PiTaskManager({ dataDir, settingsStore });
    const defaults = await settingsStore.load();
    await taskManager.updateSettings({
      ...defaults,
      harness: 'claude',
      claudePath: mock,
      default: {
        ...defaults.default,
        claudeModel: 'sonnet',
        claudeThinking: 'high',
        claudeAllowedTools: 'Read,Edit,Bash',
      },
    }, { fromPanel: true });

    const listed = await taskManager.listModels({ harness: 'claude', refresh: true });
    assert.equal(listed.error, null);
    assert.equal(listed.defaultModel, 'claude-sonnet-4-6');
    assert.deepEqual(listed.defaultSupportedEfforts, ['low', 'medium', 'high']);
    assert.deepEqual(listed.models.map((m) => m.id), ['sonnet', 'opus']);
    assert.equal(listed.models.find((m) => m.id === 'sonnet')?.isDefault, true);
    assert.equal(JSON.stringify(listed).includes('hidden@example.com'), false);
    assert.equal(JSON.stringify(listed).includes('"account"'), false);

    const boards = new SwarmBoards(taskManager, settingsStore);
    const { id } = await boards.create({
      title: 'Claude Code Swarm',
      cwd: repo,
      members: [{ name: 'coder', role: 'coder', worktree: true }],
    });
    const post = (text) => boards.post(id, 'coordinator', 'coder', text);
    await post('写入文件');
    await post('Continue');
    for (let attempt = 0; attempt < 50 && boards.read(id).members[0].status === 'working'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const board = boards.read(id);
    assert.equal(board.members[0].status, 'waiting', JSON.stringify(board.messages));
    assert.equal(board.harness, 'claude');
    assert.equal(board.members[0].actualModel, 'claude-sonnet-4-6');

    const turns = taskManager.listTasks().reverse();
    assert.deepEqual(
      turns.map((task) => task.result_text),
      ['Edited\nSWARM_POST @coordinator Ready for review', 'Resumed'],
    );
    assert.equal(turns[0].cwd, turns[1].cwd);
    assert.deepEqual(turns[0].tool_calls, ['Read', 'Edit']);
    assert.equal(turns[0].actual_model, 'claude-sonnet-4-6');
    assert.match(turns[0].worktree.diff_stat, /tracked.txt/);
    assert.equal(await fs.readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'original\n');
    assert.equal(board.messages.filter(({ text }) => text === 'Ready for review').length, 1);
    assert.equal(board.messages.some(({ text }) => text.includes('Interim')), false);

    const reopened = new PiTaskManager({ dataDir, settingsStore });
    const { task_id: resumed } = await reopened.submit({
      prompt: 'Continue after restart',
      cwd: turns[0].cwd,
      sessionKey: `board-${id}-coder`,
    });
    assert.equal((await reopened.waitForCompletion(resumed)).result_text, 'Resumed');

    const { task_id: failed } = await reopened.submit({ prompt: 'FAIL_TURN', cwd: repo });
    const result = await reopened.waitForCompletion(failed);
    assert.equal(result.status, 'failed');
    assert.equal(result.result_text, '');
    assert.equal(result.error_text, 'Synthetic Claude failure');
  } finally {
    if (previousClaudeEnv === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = previousClaudeEnv;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
