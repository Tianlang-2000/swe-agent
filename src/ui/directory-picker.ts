import { execFile } from 'node:child_process';
import { access, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { nativeDirectoryPickerSource } from './native-directory-picker.js';

const execFileAsync = promisify(execFile);

let helperPromise: Promise<string> | undefined;

async function buildHelper(): Promise<string> {
  const dotnet = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const compilers = ['Framework64', 'Framework'].map((arch) => join(dotnet, arch, 'v4.0.30319', 'csc.exe'));
  let compiler: string | undefined;
  for (const candidate of compilers) {
    if (await access(candidate).then(() => true, () => false)) { compiler = candidate; break; }
  }
  if (!compiler) throw new Error('Windows .NET Framework compiler is unavailable');
  const folder = await mkdtemp(join(tmpdir(), 'swe-agent-directory-picker-'));
  const source = join(folder, 'DirectoryPicker.cs');
  const executable = join(folder, 'swe-agent-directory-picker.exe');
  await writeFile(source, nativeDirectoryPickerSource, 'utf8');
  await execFileAsync(compiler, ['/nologo', '/codepage:65001', '/target:winexe', `/out:${executable}`, source], {
    windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
  });
  return executable;
}

/** Open a folder-only dialog on the local Windows host; cancel returns null. */
export async function selectDirectory(initialPath: string, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== 'win32') throw new Error('Native directory selection requires Windows');
  let initial = resolve(initialPath || process.cwd());
  if (!(await stat(initial).catch(() => null))?.isDirectory()) initial = process.cwd();
  const executable = await (helperPromise ??= buildHelper().catch((error) => {
    helperPromise = undefined;
    throw error;
  }));
  signal?.throwIfAborted();
  const { stdout } = await execFileAsync(executable, [], {
    // This process IS the visible native dialog, not a console to hide.
    windowsHide: false,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 64 * 1024,
    signal,
    env: { ...process.env, SWE_AGENT_PICKER_INITIAL: initial },
  });
  if (!stdout.trim()) return null;
  const selected = resolve(stdout.trim());
  if (!(await stat(selected)).isDirectory()) throw new Error('Selected path is not a directory');
  return selected;
}
