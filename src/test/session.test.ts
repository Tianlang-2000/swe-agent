import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkContext, CONTEXT_HINT, isContextError } from '../llm/client.js';
import { restoreSession } from '../session.js';

test('context checks use the input window and distinguish unrelated errors', async () => {
  await checkContext('a'.repeat(100), 50);
  await assert.rejects(checkContext('abc '.repeat(100), 50), /新会话/);
  assert.ok(isContextError({ code: 'context_length_exceeded' }));
  assert.equal(isContextError(new Error('bad credentials')), false);
});

test('legacy logs pair sequential results and mark missing outcomes without re-execution', () => {
  const { initialHistory: m } = restoreSession([
    { type: 'assistant', content: '' },
    { type: 'tool_call', name: 'a', args: {} },
    { type: 'tool_call', name: 'a', args: {} },
    { type: 'tool_result', name: 'a', ok: false, output: 'failed' },
    { type: 'start', task: 'continue', workdir: '.' },
  ]);
  assert.equal(m[1].tool_call_id, m[0].tool_calls![0].id);
  assert.equal(m[2].tool_call_id, m[0].tool_calls![1].id);
  assert.match(m[2].content, /unknown/);
  assert.equal(m[3].role, 'user');
});

test('web resumes tools, working directory, live pipes and plan across turns and reloads disk after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'swe-session-'));
  const requests: Array<Array<{ role: string; content: string; tool_call_id?: string }>> = [];
  const call = (id: string, name: string, args: unknown) =>
    ({ type: 'function', id, function: { name, arguments: JSON.stringify(args) } });
  const mock = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const messages = JSON.parse(raw).messages;
    requests.push(messages);
    const n = requests.length;
    res.setHeader('content-type', 'application/json');
    if (n === 5) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too large' } }));
      return;
    }
    const calls = n === 1 ? [
      call('plan1', 'update_plan', { plan: [{ step: 'verify pipe', status: 'in_progress' }] }),
      call('pipe1', 'terminal_exec', { background: true, command: 'node -e "process.stdin.pipe(process.stdout)"', max_wait_ms: 15000, yield_time_ms: 200 }),
    ] : n === 3 ? [call('write1', 'terminal_session', {
      session_id: /session_id=([^ ]+)/.exec(messages.find((m: { tool_call_id: string }) => m.tool_call_id === 'pipe1')?.content)?.[1],
      action: 'write', input: 'pipe works', close_stdin: true,
    })] : undefined;
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: calls ? '' : 'ok', tool_calls: calls } }] }));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const addr = mock.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const port = 32000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  let child: ChildProcess | undefined;
  async function waitForIdle() {
    for (let i = 0; i < 200; i++) {
      try { if (!(await (await fetch(base + '/status')).json() as { busy: boolean }).busy) return; } catch {}
      await delay(50);
    }
    throw new Error('server timed out');
  }
  async function start() {
    child = spawn(process.execPath, ['dist/server.js'], { stdio: 'ignore', env: {
      ...process.env, PORT: String(port), SWE_AGENT_HISTORY_DIR: dir, LLM_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'mock', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + (addr as { port: number }).port,
    } });
    await waitForIdle();
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  async function run(task: string, sessionId?: string) {
    const res = await fetch(base + '/run', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task, sessionId, workdir: sessionId ? '.' : dir }) });
    assert.equal(res.status, 202);
    const { historyId } = await res.json() as { historyId: string };
    await waitForIdle();
    return historyId;
  }
  try {
    await start();
    const id = await run('first');
    assert.equal(await run('second', id), id);
    assert.match(requests[3].at(-1)!.content, /pipe works/);
    await stop();
    await start();
    assert.equal(await run('third', id), id);
    const last = requests[4];
    assert.deepEqual(last.filter(m => m.role === 'user').map(m => m.content), ['first', 'second', 'third']);
    assert.deepEqual(last.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['plan1', 'pipe1', 'write1']);
    assert.match(last[0].content, /\[>\] 1\. "verify pipe"/);
    const list = await (await fetch(base + '/history')).json() as { workdir: string }[];
    assert.equal(list.length, 1);
    assert.equal(list[0].workdir, dir);
    const { events } = await (await fetch(base + '/history/' + id)).json() as { events: Array<{ type: string; workdir: string; result: { final: string } }> };
    assert.equal(events.at(-1)!.result.final, CONTEXT_HINT);
    assert.equal(events.filter(e => e.type === 'start').at(-1)!.workdir, dir);
  } finally {
    await stop();
    mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});