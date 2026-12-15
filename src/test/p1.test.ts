import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '../tools/registry.js';
import { editFileTool } from '../tools/file.js';
import { HistoryStore } from '../history.js';

test('edit_file changes one exact match and rejects missing or ambiguous matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'swe-edit-'));
  try {
    const file = join(dir, 'sample.txt');
    await writeFile(file, 'one\ntwo\none\n');
    const registry = new ToolRegistry().register(editFileTool);
    const ctx = { workdir: dir, timeoutMs: 1000, maxOutputChars: 1000 };
    const ambiguous = await registry.invoke('edit_file', { path: 'sample.txt', old_text: 'one', new_text: 'x' }, ctx);
    assert.equal(ambiguous.ok, false);
    const missing = await registry.invoke('edit_file', { path: 'sample.txt', old_text: 'absent', new_text: 'x' }, ctx);
    assert.equal(missing.ok, false);
    assert.equal(await readFile(file, 'utf8'), 'one\ntwo\none\n');
    const result = await registry.invoke('edit_file', { path: 'sample.txt', old_text: 'two', new_text: 'three' }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.output, /- two\n\+ three/);
    assert.equal(await readFile(file, 'utf8'), 'one\nthree\none\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('history persists events, lists final status, and rejects path traversal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'swe-history-'));
  try {
    const store = new HistoryStore(dir);
    const id = store.create();
    store.append(id, { type: 'start', task: 'Fix bug', workdir: '/repo', time: '2026-01-01' });
    store.append(id, { type: 'tool_result', output: 'edited' });
    store.append(id, { type: 'done', result: { stoppedReason: 'finished' } });
    const reloaded = new HistoryStore(dir);
    assert.equal(reloaded.read(id).length, 3);
    assert.equal(reloaded.list()[0].status, 'finished');
    assert.equal(reloaded.list()[0].title, 'Fix bug');
    assert.throws(() => reloaded.read('../outside'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
