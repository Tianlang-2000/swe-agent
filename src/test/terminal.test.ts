import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTerminalTools } from '../tools/terminal.js';
import { ToolRegistry } from '../tools/registry.js';

const ctx = { workdir: process.cwd(), timeoutMs: 5000, maxOutputChars: 1000 };

// Base64 avoids shell-dependent quoting of fixture code on Windows and Unix.
function command(code: string): string {
  const encoded = Buffer.from(code).toString('base64');
  return `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

function setup() {
  const tools = createTerminalTools();
  const registry = new ToolRegistry().register(tools.terminalExecTool).register(tools.terminalSessionTool);
  return { ...tools, registry };
}

function sessionId(output: string): string {
  const match = output.match(/session_id=([^ ]+)/);
  assert.ok(match, output);
  return match[1];
}

test('foreground sends input and EOF, preserves output and exit failures', async () => {
  const { registry } = setup();
  const result = await registry.invoke('terminal_exec', {
    command: command("process.stdin.setEncoding('utf8'); let text=''; process.stdin.on('data',s=>text+=s); process.stdin.on('end',()=>{console.log(text);console.error('problem');process.exitCode=7})"),
    stdin: '你好\n',
  }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'exit_code:7');
  assert.match(result.output, /你好/);
  assert.match(result.output, /problem/);
});

test('UTF-8 split across writes is decoded and truncation counts characters', async () => {
  const { registry } = setup();
  const unicode = await registry.invoke('terminal_exec', {
    command: command("const b=Buffer.from('你好😀'); process.stdout.write(b.subarray(0,1)); setTimeout(()=>process.stdout.end(b.subarray(1)),50)"),
  }, { ...ctx, maxOutputChars: 4 });
  assert.equal(unicode.ok, true);
  assert.equal(unicode.output, '[stdout]\n你好😀');
  const capped = await registry.invoke('terminal_exec', {
    command: command("process.stdout.write('a😀xyz')"),
  }, { ...ctx, maxOutputChars: 2 });
  assert.match(capped.output, /\[stdout\]\na\n\[truncated:/);
  assert.doesNotMatch(capped.output, /\uFFFD|[\uD800-\uDBFF]/);
});

test('background sessions accept later input, consume output, close stdin and isolate registries', async () => {
  const tools = setup();
  try {
    const start = await tools.registry.invoke('terminal_exec', {
      command: command("process.stdin.setEncoding('utf8'); console.log('ready'); process.stdin.on('data',s=>process.stdout.write('reply:'+s)); process.stdin.on('end',()=>console.log('EOF'))"),
      background: true, yield_time_ms: 500,
    }, ctx);
    assert.equal(start.ok, true);
    const id = sessionId(start.output);
    assert.match(start.output, /status=running/);
    assert.match(start.output, /ready/);
    const other = setup();
    assert.equal((await other.registry.invoke('terminal_session', { session_id: id, action: 'read' }, ctx)).error, 'unknown_session');
    const write = await tools.registry.invoke('terminal_session', {
      session_id: id, action: 'write', input: 'answer\n', yield_time_ms: 100,
    }, ctx);
    assert.match(write.output, /reply:answer/);
    assert.doesNotMatch(write.output, /ready/);
    const empty = await tools.registry.invoke('terminal_session', { session_id: id, action: 'read', yield_time_ms: 0 }, ctx);
    assert.doesNotMatch(empty.output, /reply:/);
    const closed = await tools.registry.invoke('terminal_session', {
      session_id: id, action: 'write', close_stdin: true, yield_time_ms: 1000,
    }, ctx);
    assert.equal(closed.ok, true);
    assert.match(closed.output, /status=exited/);
    assert.match(closed.output, /EOF/);
    assert.equal((await tools.registry.invoke('terminal_session', { session_id: id, action: 'read' }, ctx)).error, 'unknown_session');
  } finally { await tools.dispose(); }
});

function treeCommand(): string {
  return command("const {spawn}=require('node:child_process'); spawn(process.execPath,['-e',\"console.log('descendant:'+process.pid);setInterval(()=>{},1000)\"],{stdio:['ignore','inherit','inherit']});setInterval(()=>{},1000)");
}

async function assertGone(output: string) {
  const match = output.match(/descendant:(\d+)/);
  assert.ok(match, output);
  const pid = Number(match[1]);
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw err;
    }
    await delay(50);
  }
  assert.fail(`Descendant ${pid} survived cleanup`);
}

test('timeout terminates descendants and returns promptly', { timeout: 10_000 }, async () => {
  const { registry } = setup();
  const result = await registry.invoke('terminal_exec', { command: treeCommand(), max_wait_ms: 1500 }, ctx);
  assert.equal(result.error, 'timeout');
  assert.doesNotMatch(result.output, /cleanup failed/);
  await assertGone(result.output);
});

test('explicit session stop terminates descendants', { timeout: 10_000 }, async () => {
  const tools = setup();
  try {
    const start = await tools.registry.invoke('terminal_exec', {
      command: treeCommand(), background: true, yield_time_ms: 1000,
    }, ctx);
    const stopped = await tools.registry.invoke('terminal_session', {
      session_id: sessionId(start.output), action: 'stop',
    }, ctx);
    assert.equal(stopped.error, 'stopped');
    assert.match(stopped.output, /status=exited/);
    assert.doesNotMatch(stopped.output, /cleanup failed/);
    await assertGone(start.output + stopped.output);
  } finally { await tools.dispose(); }
});

test('invalid workdir reports spawn failure; invalid session writes are rejected', async () => {
  const tools = setup();
  const result = await tools.registry.invoke('terminal_exec', { command: command('') }, { ...ctx, workdir: `${ctx.workdir}/missing-${Date.now()}` });
  assert.match(result.error ?? '', /^spawn_error:/);
  const invalid = await tools.registry.invoke('terminal_session', { session_id: 'missing', action: 'write' }, ctx);
  assert.match(invalid.error ?? '', /^invalid_args:/);
});
