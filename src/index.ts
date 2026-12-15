import { loadConfig } from './config.js';
import { LLMClient } from './llm/client.js';
import { ToolRegistry } from './tools/registry.js';
import { createTerminalTools } from './tools/terminal.js';
import { readFileTool, writeFileTool, editFileTool, listDirTool, searchTool } from './tools/file.js';
import { AgentLoop } from './agent/loop.js';

export { loadConfig } from './config.js';
export { LLMClient } from './llm/client.js';
export { ToolRegistry } from './tools/registry.js';
export { AgentLoop } from './agent/loop.js';
export { PlanTracker } from './agent/scheduler.js';
export { updatePlanSchema, planStepSchema } from './agent/scheduler.js';
export type { PlanStep, PlanStatus, PlanUpdate, PlanSnapshot } from './agent/scheduler.js';
export { createUpdatePlanTool } from './tools/plan.js';
export { terminalExecTool, terminalSessionTool, createTerminalTools } from './tools/terminal.js';
export { readFileTool, writeFileTool, editFileTool, listDirTool, searchTool } from './tools/file.js';
export * from './types.js';

/** 构造默认工具注册表，每个注册表使用独立的终端会话。 */
export function buildDefaultRegistry(): ToolRegistry & Pick<ReturnType<typeof createTerminalTools>, 'dispose' | 'terminalStates'> {
  const { terminalExecTool, terminalSessionTool, terminalStates, dispose } = createTerminalTools();
  const registry = new ToolRegistry()
    .register(terminalExecTool)
    .register(terminalSessionTool)
    .register(readFileTool)
    .register(writeFileTool)
    .register(editFileTool)
    .register(listDirTool)
    .register(searchTool);
  return Object.assign(registry, { terminalStates, dispose });
}

/**
 * One-shot helper: load config, build registry + client, run a task, return
 * the result. Used by the demo script and by anyone who wants a turnkey run.
 */
/**
 * 一站式 helper：加载 config，构造 registry + client，跑一个任务，返回结果。
 * 演示脚本和想直接跑一次的人都会用到。
 */
export async function runTask(userTask: string, overrides?: { workdir?: string; maxSteps?: number }) {
  const cfg = loadConfig();
  if (overrides?.workdir) cfg.workdir = overrides.workdir;
  if (overrides?.maxSteps) cfg.maxSteps = overrides.maxSteps;

  const client = new LLMClient(cfg);
  const registry = buildDefaultRegistry();
  const agent = new AgentLoop({ config: cfg, client, registry });

  try { return await agent.run(userTask); }
  finally { await registry.dispose(); }
}
