import { HEARTBEAT_TOKEN, isSilentReplyText } from "../../../auto-reply/tokens.js";
import type { ObservedAgentRunTerminalReply } from "../../agent-run-terminal-reply.types.js";

export type SubagentOutput = { text: string; turnTainted?: true };

type SubagentResultEntry = {
  completion?: {
    resultText?: string | null;
    resultTurnTainted?: true;
    fallbackResultText?: string | null;
    fallbackResultTurnTainted?: true;
    terminalReply?: ObservedAgentRunTerminalReply;
  };
  execution: {
    outcome?: { status: "ok" | "error" | "timeout" | "unknown" };
  };
};

export function resolveSubagentCompletionResult(
  entry: SubagentResultEntry,
): SubagentOutput | undefined {
  const terminalReply = entry.completion?.terminalReply;
  if (terminalReply) {
    return terminalReply.disposition === "visible" ? terminalReply : undefined;
  }
  const primary = entry.completion?.resultText?.trim();
  const fallback = entry.completion?.fallbackResultText?.trim();
  const success = entry.execution.outcome?.status === "ok";
  if (success && primary === HEARTBEAT_TOKEN) {
    return undefined;
  }
  if (primary && (!success || !isSilentReplyText(primary))) {
    return { text: primary, turnTainted: entry.completion?.resultTurnTainted };
  }
  if (fallback && (!success || (fallback !== HEARTBEAT_TOKEN && !isSilentReplyText(fallback)))) {
    return { text: fallback, turnTainted: entry.completion?.fallbackResultTurnTainted };
  }
  return undefined;
}

// Text-only views share the same selection as provenance-aware delivery.
export function resolveSubagentCompletionResultText(
  entry: SubagentResultEntry,
): string | undefined {
  return resolveSubagentCompletionResult(entry)?.text;
}
