import type { HistoryEvent } from './history.js';
import type { ChatMessage, ToolCall } from './types.js';
import { assistantTurn, toolResult, userTurn } from './agent/prompt.js';
import { PlanTracker } from './agent/scheduler.js';

// Older UI logs only recorded names and arguments. Their tool runner was serial.
export function restoreSession(events: HistoryEvent[]) {
  const messages: ChatMessage[] = [];
  const plan = new PlanTracker();
  let workdir = '';
  let legacy: ChatMessage | undefined;
  const pending = new Map<string, ToolCall>();
  function closeIncompleteCalls() {
    for (const call of pending.values()) {
      messages.push(toolResult(call.id, 'Interrupted. Outcome unknown. Check state before retrying.', false));
    }
    pending.clear();
    legacy = undefined;
  }
  for (const [index, e] of events.entries()) {
    if (e.type === 'start') {
      closeIncompleteCalls();
      workdir = String(e.workdir);
      messages.push(userTurn(String(e.task)));
    } else if (e.type === 'assistant') {
      closeIncompleteCalls();
      const calls = e.toolCalls as ToolCall[] | undefined;
      const message = assistantTurn(String(e.content ?? ''), calls?.length ? calls : undefined);
      messages.push(message);
      if (!calls) legacy = message;
      for (const call of calls ?? []) pending.set(call.id, call);
    } else if (e.type === 'tool_call' && legacy) {
      const call = { id: 'legacy_' + index, name: String(e.name), arguments: e.args as ToolCall['arguments'] };
      (legacy.tool_calls ??= []).push(call);
      pending.set(call.id, call);
    } else if (e.type === 'tool_result') {
      const call = e.callId ? pending.get(String(e.callId)) : pending.values().next().value;
      if (!call || call.name !== e.name) throw new Error('工具调用与结果不匹配，请新建会话。');
      messages.push(toolResult(call.id, String(e.output), e.ok === true));
      pending.delete(call.id);
      if (e.ok && call.name === 'update_plan') plan.applyUpdate(call.arguments);
    }
  }
  closeIncompleteCalls();
  return { initialHistory: messages, initialPlan: plan.getSnapshot(), workdir };
}
