
/**
 * 给 agent 用的极简 web UI：HTTP server + SSE 流。
 *
 *   GET  /         -> public/index.html
 *   GET  /events   -> 代理进度的 Server-Sent Events 流
 *   POST /run      -> 启动一个任务；body: { task, workdir?, sessionId? }
 *
 * /events 上发的事件：
 *   { type: 'start',        task, workdir }
 *   { type: 'assistant',    step, content }
 *   { type: 'tool_call',    step, name, args }
 *   { type: 'tool_result',  step, name, ok, output, durationMs }
 *   { type: 'error',        message }
 *   { type: 'done',         result: { stoppedReason, final, steps, usage } }
 *
 * 同一时间只能跑一个任务；忙时再次 POST /run 会返回 409。
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { statSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './config.js';
import { LLMClient } from './llm/client.js';
import { buildDefaultRegistry } from './index.js';
import { AgentLoop } from './agent/loop.js';
import { selectDirectory } from './ui/directory-picker.js';
import { restoreSession } from './session.js';
import type { ToolCall } from './types.js';
import { HistoryStore } from './history.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = resolve(__dirname, '../public');
const PORT = Number(process.env.PORT) || 3000;
const history = new HistoryStore(resolve(process.env.SWE_AGENT_HISTORY_DIR || resolve(__dirname, '../.swe-agent-history')));

if (!existsSync(PUBLIC_DIR)) {
  mkdirSync(PUBLIC_DIR, { recursive: true });
}

// ---------- Event types ----------
// ---------- 事件类型 ----------

type AgentEvent =
  | { type: 'start'; task: string; workdir: string; model: string; provider: string; time: string }
  | { type: 'assistant'; step: number; content: string; toolCalls: ToolCall[]; toolCallNames: string[] }
  | { type: 'tool_call'; callId: string; step: number; name: string; args: unknown }
  | { type: 'tool_result'; callId: string; step: number; name: string; ok: boolean; output: string; durationMs: number }
  | { type: 'error'; message: string }
  | {
      type: 'done';
      result: {
        stoppedReason: string;
        final: string;
        steps: number;
        usage: { promptTokens: number; completionTokens: number; totalTokens: number };
      };
    };

// ---------- 任务状态（同一时间只跑一个） ----------

interface Job {
  clients: Set<ServerResponse>;
  busy: boolean;
  controller?: AbortController;
  historyId?: string;
}

const job: Job = { clients: new Set(), busy: false };
let directoryPickerOpen = false;

// Only registries holding live or recently exited pipes survive a turn.
const terminals = new Map<string, ReturnType<typeof buildDefaultRegistry>>();
setInterval(() => {
  for (const [id, registry] of terminals) {
    if (job.historyId !== id && !registry.terminalStates().length) terminals.delete(id);
  }
}, 60_000).unref();

async function shutdown() {
  job.controller?.abort();
  await Promise.allSettled([...terminals.values()].map(r => r.dispose()));
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

function broadcast(event: AgentEvent): void {
  const recorded = { ...event, historyId: job.historyId };
  try { if (job.historyId) history.append(job.historyId, recorded); }
  catch (err) {
    console.error('Failed to save history:', err);
    if (event.type !== 'error') throw new Error('历史写入失败，任务已停止。请检查磁盘和目录权限。');
  }
  const payload = `data: ${JSON.stringify(recorded)}\n\n`;
  for (const client of job.clients) {
    try {
      client.write(payload);
    } catch {
      job.clients.delete(client);
    }
  }
}
// ---------- 跑 agent，把事件广播出去 ----------

async function runAgent(task: string, id: string, restored: ReturnType<typeof restoreSession>, controller: AbortController): Promise<void> {
  const registry = terminals.get(id) ?? buildDefaultRegistry();
  terminals.set(id, registry);
  let stepCounter = 0;
  try {
    const cfg = loadConfig();
    cfg.workdir = restored.workdir;

    const client = new LLMClient(cfg);

    const agent = new AgentLoop({
      initialHistory: restored.initialHistory,
      initialPlan: restored.initialPlan,
      terminalState: () => JSON.stringify(registry.terminalStates()),
      config: cfg,
      signal: controller.signal,
      client,
      registry,
      onAssistantTurn: (resp) => {
        stepCounter += 1;
        broadcast({
          type: 'assistant',
          step: stepCounter,
          content: resp.content,
          toolCalls: resp.toolCalls,
          toolCallNames: resp.toolCalls.map((c) => c.name),
        });
        // 每个 tool call 单独发一个 tool_call 事件，让 UI 在结果出来前先看到调用。
        for (const c of resp.toolCalls) {
          broadcast({
            type: 'tool_call', callId: c.id,
            step: stepCounter,
            name: c.name,
            args: c.arguments,
          });
        }
      },
      onToolResult: (call, output, ok, durationMs) => {
        broadcast({
          type: 'tool_result', callId: call.id,
          step: stepCounter,
          name: call.name,
          ok,
          output,
          durationMs,
        });
      },
    });

    broadcast({
      type: 'start',
      task,
      workdir: cfg.workdir,
      model: cfg.model,
      provider: cfg.provider,
      time: new Date().toISOString(),
    });

    const result = await agent.run(task);

    broadcast({
      type: 'done',
      result: {
        stoppedReason: result.stoppedReason,
        final: result.final,
        steps: result.steps,
        usage: result.totalUsage,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    broadcast({ type: 'error', message });
  } finally {
    if (controller.signal.aborted) await registry.dispose().catch(err => console.error('Terminal cleanup failed:', err));
    if (!registry.terminalStates().length) terminals.delete(id);
    job.controller = undefined;
    job.historyId = undefined;
    job.busy = false;
  }
}

// ---------- HTTP routing ----------
// ---------- HTTP 路由 ----------

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolveBody(data));
    req.on('error', rejectBody);
  });
}

const server = createServer(async (req, res) => {
  const address = req.socket.remoteAddress ?? '';
  let trusted = false;
  try {
    const host = new URL(`http://${req.headers.host}`);
    trusted = ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname) &&
      (!req.headers.origin || req.headers.origin === `http://${host.host}`) &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
  } catch { /* reject malformed headers */ }
  if (!trusted || req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { error: 'Only local same-origin requests are allowed.' });
    return;
  }
  if (req.method === 'POST' && !req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    return;
  }
  // Native dialogs belong to this computer, so allow only local, same-origin UI calls.
  // Handle this endpoint before the permissive CORS policy used by existing routes.
  if (req.url === '/select-directory') {
    const address = req.socket.remoteAddress ?? '';
    let localOrigin = false;
    try {
      const host = new URL(`http://${req.headers.host}`);
      const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname);
      localOrigin = localHost && (!req.headers.origin || new URL(req.headers.origin).host === host.host);
    } catch { /* Reject malformed hosts or origins. */ }
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || !localOrigin) {
      sendJson(res, 403, { error: '请在本机通过 localhost 打开页面后选择文件夹。' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (process.platform !== 'win32') {
      sendJson(res, 501, { error: '系统文件夹选择目前支持本机 Windows；请手动输入工作目录。' });
      return;
    }
    if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      sendJson(res, 415, { error: 'Content-Type must be application/json' });
      return;
    }
    let initialPath = '';
    try {
      const raw = await readBody(req);
      const body: unknown = JSON.parse(raw || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body');
      const initial = (body as Record<string, unknown>).initialPath;
      if (initial !== undefined && (typeof initial !== 'string' || initial.length > 32_767 || initial.includes('\0'))) {
        throw new Error('Invalid initialPath');
      }
      initialPath = typeof initial === 'string' ? initial : '';
    } catch {
      sendJson(res, 400, { error: '文件夹初始路径无效。' });
      return;
    }
    if (directoryPickerOpen) {
      sendJson(res, 409, { error: '文件夹选择窗口已打开，请先完成选择或取消。' });
      return;
    }
    directoryPickerOpen = true;
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const path = await selectDirectory(initialPath, controller.signal);
      if (!res.destroyed) sendJson(res, 200, { path, cancelled: path === null });
    } catch (err) {
      if (!res.destroyed) {
        console.error('Directory picker failed:', err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { error: '无法打开文件夹选择窗口或等待已超时，请重试或手动输入路径。' });
      }
    } finally {
      res.off('close', onClose);
      directoryPickerOpen = false;
    }
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = req.url ?? '/';

  if (req.method === 'GET' && url === '/history') {
    sendJson(res, 200, history.list()); return;
  }
  if (req.method === 'GET' && url.startsWith('/history/')) {
    try { sendJson(res, 200, { events: history.read(url.slice('/history/'.length)) }); }
    catch { sendJson(res, 404, { error: 'History not found.' }); }
    return;
  }

  if (req.method === 'POST' && url === '/stop') {
    if (!job.controller) { sendJson(res, 409, { error: 'No task is running.' }); return; }
    job.controller.abort();
    sendJson(res, 202, { ok: true });
    return;
  }

  // Static index.html
  // 静态 index.html
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    const indexPath = join(PUBLIC_DIR, 'index.html');
    if (!existsSync(indexPath)) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`index.html not found at ${indexPath}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(readFileSync(indexPath));
    return;
  }

  // SSE stream
  // SSE 流
  if (req.method === 'GET' && url === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    // Snapshot and subscribe synchronously so events cannot slip between them.
    const id = job.historyId;
    try {
      const snapshot = id ? { id, events: history.read(id) } : {};
      res.write(`event: sync\ndata: ${JSON.stringify(snapshot)}\n\n`);
    } catch {
      res.end();
      return;
    }
    job.clients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      job.clients.delete(res);
    });
    return;
  }

  // Start a task
  // 启动一个任务
  if (req.method === 'POST' && url === '/run') {
    if (job.busy) {
      sendJson(res, 409, { error: 'Agent is already running. Wait for the current task to finish.' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch {
      sendJson(res, 400, { error: 'Failed to read request body' });
      return;
    }
    let parsed: { task?: string; workdir?: string; sessionId?: string };
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      sendJson(res, 400, { error: 'Body must be valid JSON' });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.task !== 'string' ||
        (parsed.sessionId !== undefined && typeof parsed.sessionId !== 'string') ||
        (parsed.workdir !== undefined && typeof parsed.workdir !== 'string')) {
      sendJson(res, 400, { error: 'Invalid task or workdir' }); return;
    }
    const task = parsed.task.trim();
    if (!task) {
      sendJson(res, 400, { error: 'task is required' });
      return;
    }
    if (job.busy) { sendJson(res, 409, { error: 'Agent is already running.' }); return; }
    let restored = restoreSession([]);
    if (parsed.sessionId !== undefined) {
      try { restored = restoreSession(history.read(parsed.sessionId)); }
      catch { sendJson(res, 409, { error: '会话不存在或记录损坏，请新建会话。' }); return; }
      if (!restored.workdir) {
        sendJson(res, 409, { error: '无法确定原工作目录，请新建会话。' }); return;
      }
    } else {
      restored.workdir = parsed.workdir?.trim() || process.env.WORKDIR || '.';
    }
    restored.workdir = resolve(restored.workdir);
    try {
      if (!statSync(restored.workdir).isDirectory()) throw new Error();
    } catch {
      sendJson(res, 400, { error: '工作目录不可用，请恢复目录或新建会话。' }); return;
    }
    let historyId: string;
    try {
      historyId = parsed.sessionId ?? history.create();
      if (!parsed.sessionId) history.append(historyId, { type: 'created', task, workdir: restored.workdir, time: new Date().toISOString() });
    } catch { sendJson(res, 500, { error: 'Unable to create task history.' }); return; }
    job.busy = true;
    job.historyId = historyId;
    const controller = new AbortController();
    job.controller = controller;
    sendJson(res, 202, { ok: true, historyId, message: 'Task started. Watch /events for progress.' });
    // Fire-and-forget; runAgent manages job.busy in finally.
    // fire-and-forget；runAgent 在 finally 里会把 job.busy 复位。
    runAgent(task, historyId, restored, controller).catch((err) => {
      console.error('runAgent uncaught:', err);
      job.busy = false;
    });
    return;
  }

  // Status
  // 状态
  if (req.method === 'GET' && url === '/status') {
    sendJson(res, 200, { busy: job.busy, clients: job.clients.size });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`swe-agent web UI ready: http://localhost:${PORT}`);
  console.log(`  POST /run     start a task`);
  console.log(`  GET  /events  SSE stream of progress`);
  console.log(`  GET  /status  { busy, clients }`);
});
