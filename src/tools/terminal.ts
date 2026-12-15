import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ToolResult, ToolContext, RegisteredTool } from '../types.js';

const waitMs = z.number().int().min(0).max(10_000);
const ExecArgsSchema = z.object({
  command: z.string().trim().min(1).describe('Shell command (cmd.exe on Windows, /bin/sh elsewhere).'),
  max_wait_ms: z.number().int().positive().max(2_147_483_647).optional()
    .describe('Command lifetime limit. Defaults to the tool timeout, or one hour for background sessions.'),
  stdin: z.string().optional().describe('Initial stdin text. Foreground commands receive EOF after this input.'),
  background: z.boolean().optional().describe('Return a persistent session ID instead of waiting for exit. Use for servers or interactive commands.'),
  yield_time_ms: waitMs.optional().describe('Background start wait before returning output; defaults to 1000ms.'),
});
const SessionArgsSchema = z.object({
  session_id: z.string().min(1),
  action: z.enum(['read', 'write', 'stop']),
  input: z.string().optional().describe('Text to write, including a newline when submitting an answer.'),
  close_stdin: z.boolean().optional().describe('Send EOF after writing input.'),
  yield_time_ms: waitMs.optional().describe('Wait for exit or this many milliseconds before reading output; defaults to 1000ms.'),
}).superRefine((args, ctx) => {
  if (args.action === 'write' && args.input === undefined && !args.close_stdin) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'write requires input or close_stdin' });
  }
  if (args.action !== 'write' && (args.input !== undefined || args.close_stdin !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'input and close_stdin require action=write' });
  }
});

/** Drain output continuously while retaining a bounded prefix between reads. */
class OutputBuffer {
  private text = '';
  private total = 0;
  constructor(private cap: number) {}
  append(chunk: string) {
    this.total += chunk.length;
    this.text += chunk.slice(0, Math.max(0, this.cap - this.text.length));
  }
  take(): string {
    const text = this.text.replace(/[\uD800-\uDBFF]$/, '');
    const note = this.total > this.cap ? `\n[truncated: ${this.total} chars, cap=${this.cap}]` : '';
    this.text = '';
    this.total = 0;
    return text + note;
  }
}

/** Kill the shell and descendants, and report cleanup failure instead of hiding it. */
async function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<string | undefined> {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return (err as Error).message;
    }
    return;
  }
  return new Promise((done) => {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      killer.kill();
      done('taskkill timed out');
    }, 5000);
    killer.once('error', (err) => { clearTimeout(timer); done(err.message); });
    killer.once('close', (code) => {
      clearTimeout(timer);
      done(code === 0 ? undefined : `taskkill exit code ${code}`);
    });
  });
}

class TerminalSession {
  readonly id = randomUUID();
  readonly workdir: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<void>;
  finished = false;
  private stdout: OutputBuffer;
  private stderr: OutputBuffer;
  private error?: string;
  private cleanupError?: string;
  private stopping?: Promise<void>;
  private timeout: ReturnType<typeof setTimeout>;
  private releaseWait!: () => void;

  constructor(command: string, ctx: ToolContext, lifetime: number) {
    this.workdir = resolve(ctx.workdir);
    this.stdout = new OutputBuffer(ctx.maxOutputChars);
    this.stderr = new OutputBuffer(Math.floor(ctx.maxOutputChars / 2));
    const windows = process.platform === 'win32';
    this.child = spawn(windows ? 'cmd.exe' : '/bin/sh', windows ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command], {
      cwd: this.workdir, env: process.env, windowsHide: true, detached: !windows,
      // cmd /s strips one outer quote pair; Node argument escaping is not cmd syntax.
      windowsVerbatimArguments: windows,
    });
    // setEncoding uses a streaming decoder, preserving split UTF-8 characters.
    this.child.stdout.setEncoding('utf8').on('data', (text: string) => this.stdout.append(text));
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => this.stderr.append(text));
    this.child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') this.error ??= `stdin_error: ${err.message}`;
    });
    this.timeout = setTimeout(() => { void this.stop('timeout'); }, lifetime);
    this.done = new Promise((done) => {
      this.releaseWait = done;
      this.child.once('error', (err) => { this.error = `spawn_error: ${err.message}`; });
      this.child.once('close', (code, signal) => {
        clearTimeout(this.timeout);
        this.finished = true;
        this.error ??= signal ? `signal:${signal}` : code === 0 ? undefined : `exit_code:${code}`;
        done();
      });
    });
  }

  async write(input = '', close = false): Promise<void> {
    if (this.finished || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error('Session stdin is closed');
    }
    await new Promise<void>((done, reject) => {
      this.child.stdin.write(input, (err) => err ? reject(err) : done());
    });
    if (close) this.child.stdin.end();
  }

  async wait(ms: number): Promise<void> {
    if (this.finished || ms === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.done, new Promise<void>((done) => { timer = setTimeout(done, ms); })]);
    clearTimeout(timer);
  }

  stop(reason = 'stopped'): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.finished) return Promise.resolve();
    this.error = reason;
    clearTimeout(this.timeout);
    this.stopping = (async () => {
      this.cleanupError = await killProcessTree(this.child);
      // A failed cleanup or inherited pipe must not hang the caller forever.
      await this.wait(1000);
      if (!this.finished) {
        this.cleanupError ??= 'process did not close after termination';
        this.child.stdin.destroy();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        this.child.unref();
        this.releaseWait();
      }
    })();
    return this.stopping;
  }

  async result(background: boolean): Promise<ToolResult> {
    await this.stopping;
    const parts: string[] = [];
    if (background) parts.push(`[session_id=${this.id} status=${this.finished ? 'exited' : 'running'}]`);
    const stdout = this.stdout.take();
    const stderr = this.stderr.take();
    if (stdout) parts.push(`[stdout]\n${stdout}`);
    if (stderr) parts.push(`[stderr]\n${stderr}`);
    if (this.cleanupError) parts.push(`[process tree cleanup failed: ${this.cleanupError}]`);
    return { ok: !this.error && !this.cleanupError, output: parts.join('\n\n'), error: this.error };
  }
}

/** A separate tool pair per registry keeps session IDs out of unrelated tasks. */
export function createTerminalTools(): { terminalStates: () => { id: string; status: string }[]; terminalExecTool: RegisteredTool; terminalSessionTool: RegisteredTool; dispose: () => Promise<void> } {
  const sessions = new Map<string, TerminalSession>();
  const expiry = new Map<string, ReturnType<typeof setTimeout>>();
  const remove = (id: string) => {
    sessions.delete(id);
    clearTimeout(expiry.get(id));
    expiry.delete(id);
  };
  return {
    terminalStates: () => Array.from(sessions.values(), s => ({ id: s.id, status: s.finished ? 'exited' : 'running' })),
    terminalExecTool: {
      definition: {
        name: 'terminal_exec',
        description: 'Execute a shell command and capture bounded stdout/stderr. Foreground commands receive EOF and are killed with descendants on timeout. Use background=true for servers or interactive commands; returns a session_id for terminal_session. Sessions use pipes, not a PTY; TTY-only applications are unsupported.',
        schema: ExecArgsSchema,
      },
      handler: async (args, ctx) => {
        const parsed = ExecArgsSchema.parse(args);
        if (parsed.background && sessions.size >= 16) {
          return { ok: false, output: 'Stop or read exited sessions before starting another.', error: 'session_limit' };
        }
        const session = new TerminalSession(parsed.command, ctx, parsed.max_wait_ms ?? (parsed.background ? 3_600_000 : ctx.timeoutMs));
        if (parsed.background) {
          sessions.set(session.id, session);
          void session.done.then(() => {
            if (!sessions.has(session.id)) return;
            const timer = setTimeout(() => remove(session.id), 300_000);
            timer.unref();
            expiry.set(session.id, timer);
          });
        }
        const abort = () => { void session.stop('cancelled'); };
        ctx.signal?.addEventListener('abort', abort, { once: true });
        if (ctx.signal?.aborted) abort();
        try {
          if (parsed.stdin !== undefined) await session.write(parsed.stdin, !parsed.background);
          else if (!parsed.background) session.child.stdin.end();
          if (parsed.background) await session.wait(parsed.yield_time_ms ?? 1000);
          else await session.done;
          return await session.result(Boolean(parsed.background));
        } catch (err) {
          await session.stop();
          remove(session.id);
          throw err;
        } finally {
          ctx.signal?.removeEventListener('abort', abort);
        }
      },
    },
    terminalSessionTool: {
      definition: {
        name: 'terminal_session',
        description: 'Read new output, write stdin, send EOF, or stop a background terminal session and its process tree. Output is consumed on each read. Exited sessions are removed after the next read, or after five minutes. Sessions have a one-hour default lifetime. Sending Ctrl+C text is not a signal; use action=stop.',
        schema: SessionArgsSchema,
      },
      handler: async (args, ctx) => {
        const parsed = SessionArgsSchema.parse(args);
        const session = sessions.get(parsed.session_id);
        if (!session || session.workdir !== resolve(ctx.workdir)) {
          return { ok: false, output: '', error: 'unknown_session' };
        }
        if (parsed.action === 'stop') await session.stop();
        else {
          if (parsed.action === 'write') await session.write(parsed.input, parsed.close_stdin);
          await session.wait(parsed.yield_time_ms ?? 1000);
        }
        const result = await session.result(true);
        if (session.finished) remove(session.id);
        return result;
      },
    },
    dispose: async () => {
      await Promise.all([...sessions.values()].map((session) => session.stop()));
      for (const id of sessions.keys()) remove(id);
    },
  };
}

// Backwards-compatible standalone exports share a manager; prefer the factory for isolation.
export const { terminalExecTool, terminalSessionTool } = createTerminalTools();
