import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../agent/loop.js';
import { ToolRegistry } from '../tools/registry.js';
import { createTerminalTools } from '../tools/terminal.js';
import type { AgentConfig } from '../config.js';
import type { LLMClient } from '../llm/client.js';

test('cancel interrupts an outstanding model request', async () => {
  const controller = new AbortController();
  const client = { chat: ({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) } as unknown as LLMClient;
  const config = { workdir: process.cwd(), maxSteps: 3, toolTimeoutMs: 10000, maxOutputChars: 1000 } as AgentConfig;
  const run = new AgentLoop({ config, client, registry: new ToolRegistry(), signal: controller.signal }).run('test');
  controller.abort();
  assert.equal((await run).stoppedReason, 'cancelled');
});

test('cancel stops a running terminal command', async () => {
  const controller = new AbortController();
  const terminal = createTerminalTools();
  const registry = new ToolRegistry().register(terminal.terminalExecTool);
  const ctx = { workdir: process.cwd(), timeoutMs: 30000, maxOutputChars: 1000, signal: controller.signal };
  const run = registry.invoke('terminal_exec', { command: 'node -e "setTimeout(() => {}, 30000)"' }, ctx);
  setTimeout(() => controller.abort(), 300);
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'cancelled');
  assert.doesNotMatch(result.output, /cleanup failed/);
  await terminal.dispose();
});
