import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

test('history selection survives remount, reconnect replaces messages, new chat clears selection', async () => {
  const html = readFileSync('public/index.html', 'utf8');
  const script = html.slice(html.indexOf('const { createApp'), html.lastIndexOf('</script>'));
  const id = '12345678-1234-4000-8000-123456789abc';
  const events = [
    { type: 'start', task: 'test', workdir: '/repo', historyId: id },
    { type: 'assistant', content: 'answer' },
    { type: 'done', result: { stoppedReason: 'finished' } },
  ];
  const storage = new Map<string, string>();
  let submitted: { sessionId?: string; task?: string } = {};
  let sync: (e: { data: string }) => void;
  async function mount() {
    const app = runInNewContext(script, {
      Vue: {
        createApp: (component: { setup: () => unknown }) => ({ mount: component.setup }),
        ref: (value: unknown) => ({ value }), computed: () => ({}),
        nextTick: queueMicrotask, onMounted: (fn: () => void) => fn(),
      },
      localStorage: {
        getItem: storage.get.bind(storage), setItem: storage.set.bind(storage),
        removeItem: storage.delete.bind(storage),
      },
      fetch: async (path: string, init: RequestInit) => {
        if (path === '/run') {
          submitted = JSON.parse(String(init.body));
          return Response.json({ historyId: id }, { status: 202 });
        }
        return Response.json(path === '/history' ? [{ id }] : { events });
      },
      EventSource: class {
        addEventListener(name: string, fn: typeof sync) { if (name === 'sync') sync = fn; }
      },
    });
    await setImmediate();
    return app;
  }
  const first = await mount();
  await first.loadHistory(first.history.value[0]);
  const reopened = await mount();
  assert.equal(reopened.currentId.value, id);
  assert.equal(reopened.messages.value[1].text, 'answer');
  assert.equal(reopened.status.value, 'done');
  reopened.taskInput.value = 'continue';
  await reopened.onSubmit();
  assert.equal(submitted.sessionId, id);
  assert.equal(submitted.task, 'continue');
  assert.equal(reopened.messages.value.length, 3);
  const snapshot = { data: JSON.stringify({ id, events: events.slice(0, 2) }) };
  sync!(snapshot);
  sync!(snapshot);
  assert.equal(reopened.messages.value.length, 2);
  assert.equal(reopened.busy.value, true);
  sync!({ data: '{}' });
  await setImmediate();
  assert.equal(reopened.status.value, 'done');
  reopened.newChat();
  const fresh = await mount();
  assert.equal(fresh.currentId.value, null);
  assert.equal(fresh.history.value.length, 1);
  fresh.taskInput.value = 'new';
  await fresh.onSubmit();
  assert.equal(submitted.sessionId, undefined);
});
