import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface HistoryEvent { type: string; [key: string]: unknown }
interface Summary { id: string; title: string; status: string; workdir: string; time: string }
export class HistoryStore {
  private summaries = new Map<string, { stamp: string; item: Summary }>();
  constructor(private directory: string) { mkdirSync(directory, { recursive: true }); }
  create(): string {
    const id = randomUUID();
    appendFileSync(this.path(id), '', { flag: 'wx' });
    return id;
  }
  append(id: string, event: HistoryEvent): void {
    this.summaries.delete(id);
    appendFileSync(this.path(id), JSON.stringify(event) + '\n', 'utf8');
  }
  read(id: string): HistoryEvent[] {
    const lines = readFileSync(this.path(id), 'utf8').split('\n');
    return lines.filter(Boolean).map(line => JSON.parse(line) as HistoryEvent);
  }
  list(): Summary[] {
    return readdirSync(this.directory).filter(name => /^[a-f0-9-]{36}\.jsonl$/.test(name)).map(name => {
      const id = name.slice(0, -6);
      try {
        const stat = statSync(this.path(id));
        const stamp = `${stat.size}:${stat.mtimeMs}`;
        const cached = this.summaries.get(id);
        if (cached?.stamp === stamp) return cached.item;
        const events = this.read(id);
        const start = events.find(e => e.type === 'start') ?? events.find(e => e.type === 'created');
        const done = events.at(-1);
        const result = done?.result as { stoppedReason?: string } | undefined;
        const item = { id, title: String(start?.task ?? 'Interrupted task'), workdir: String(start?.workdir ?? ''), status: done?.type === 'error' ? 'error' : result?.stoppedReason ?? 'interrupted', time: String([...events].reverse().find(e => e.type === 'start')?.time ?? start?.time ?? '') };
        this.summaries.set(id, { stamp, item });
        return item;
      } catch { return { id, title: 'Unreadable history', workdir: '', status: 'error', time: '' }; }
    }).sort((a, b) => b.time.localeCompare(a.time));
  }
  private path(id: string): string {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid history ID');
    return join(this.directory, `${id}.jsonl`);
  }
}
