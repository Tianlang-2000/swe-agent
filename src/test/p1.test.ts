import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '../tools/registry.js';
import { editFileTool } from '../tools/file.js';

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
