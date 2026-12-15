import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, LLMClient, AgentLoop, buildDefaultRegistry } from '../index.js';

// Each case starts from a fresh, disposable repository and has an independent oracle.
const cases = [
  { id: 'boundary', task: 'Fix clamp in math.js so it clamps a number to the inclusive min and max.', source: 'export function clamp(n, min, max) { return Math.min(n, min); }\n', test: "import {clamp} from './math.js'; import assert from 'node:assert/strict'; assert.equal(clamp(5,0,10),5); assert.equal(clamp(-2,0,10),0); assert.equal(clamp(15,0,10),10);" },
  { id: 'empty', task: 'Fix average in math.js: return 0 for an empty array, otherwise the arithmetic mean.', source: 'export function average(xs) { return xs.reduce((a,b)=>a+b) / xs.length; }\n', test: "import {average} from './math.js'; import assert from 'node:assert/strict'; assert.equal(average([]),0); assert.equal(average([2,4,6]),4);" },
  { id: 'off-by-one', task: 'Fix range in math.js to return all integers from start through end inclusive, or an empty array if start exceeds end.', source: 'export function range(start,end) { const out=[]; for(let i=start;i<end;i++) out.push(i); return out; }\n', test: "import {range} from './math.js'; import assert from 'node:assert/strict'; assert.deepEqual(range(1,3),[1,2,3]); assert.deepEqual(range(2,2),[2]); assert.deepEqual(range(3,1),[]);" },
  { id: 'cross-file', task: 'Implement normalize in normalize.js (trim and lowercase a string), then use it in matches in math.js to compare two strings.', source: "import {normalize} from './normalize.js'; export function matches(a,b) { return a === b; }\n", extra: 'export function normalize(s) { return s; }\n', test: "import {matches} from './math.js'; import assert from 'node:assert/strict'; assert.equal(matches(' Hello ','hello'),true); assert.equal(matches('a','b'),false);" },
  { id: 'validation', task: 'Fix divide in math.js so dividing by zero throws a RangeError and other divisions return the quotient.', source: 'export function divide(a,b) { return a/b; }\n', test: "import {divide} from './math.js'; import assert from 'node:assert/strict'; assert.throws(()=>divide(1,0),RangeError); assert.equal(divide(6,2),3);" },
];

async function main() {
  const cfg = loadConfig();
  const selected = process.argv[2] ? cases.filter(c => c.id === process.argv[2]) : cases;
  if (!selected.length) throw new Error(`Unknown case. Choose: ${cases.map(c => c.id).join(', ')}`);
  const results = [];
  for (const c of selected) {
    const dir = await mkdtemp(join(tmpdir(), 'swe-agent-eval-'));
    const registry = buildDefaultRegistry();
    try {
      await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
      await writeFile(join(dir, 'math.js'), c.source);
      if (c.extra) await writeFile(join(dir, 'normalize.js'), c.extra);
      const start = Date.now();
      const result = await new AgentLoop({ config: { ...cfg, workdir: dir }, client: new LLMClient(cfg), registry }).run(c.task);
      await registry.dispose();
      // The oracle is injected only after the agent finishes, so it cannot edit it.
      await writeFile(join(dir, '__oracle.mjs'), c.test);
      const check = spawnSync(process.execPath, ['__oracle.mjs'], { cwd: dir, encoding: 'utf8', timeout: 10000 });
      results.push({ id: c.id, passed: check.status === 0, reason: result.stoppedReason, steps: result.steps, usage: result.totalUsage, durationMs: Date.now() - start, checkError: check.status === 0 ? undefined : (check.stderr || check.error?.message) });
      console.log(JSON.stringify(results[results.length - 1]));
    } finally { await registry.dispose(); await rm(dir, { recursive: true, force: true }); }
  }
  await mkdir('eval-results', { recursive: true });
  const file = join('eval-results', `run-${Date.now()}.json`);
  await writeFile(file, JSON.stringify({ provider: cfg.provider, model: cfg.model, results }, null, 2));
  console.log(`Results saved to ${file}`);
  if (results.some(r => !r.passed)) process.exitCode = 1;
}
main().catch(err => { console.error(err); process.exitCode = 1; });
