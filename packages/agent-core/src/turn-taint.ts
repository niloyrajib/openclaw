import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isTaintedModelContext } from "./operator-messages.js";
import type { AgentLoopConfig, AgentMessage, ToolResultContentSource } from "./types.js";

export type RunTaint = {
  markTainted: () => void;
  isTainted: () => boolean;
};

// A host can load the controller and the Agent from different source/bundle graphs.
// Bind their exact operation, Agent and loop config to the same run-owned flag.
export function runTaintBindings(): WeakMap<object, RunTaint> {
  const bindings = Symbol.for("openclaw.agentCore.runTaintByOwner");
  const host: typeof globalThis & { [bindings]?: WeakMap<object, RunTaint> } = globalThis;
  return (host[bindings] ??= new WeakMap<object, RunTaint>());
}

export function getRunTaint(owner?: object): RunTaint {
  const existing = owner && runTaintBindings().get(owner);
  if (existing) {
    return existing;
  }
  let tainted = false;
  const state = {
    markTainted() {
      tainted = true;
    },
    isTainted: () => tainted,
  };
  if (owner) {
    runTaintBindings().set(owner, state);
  }
  return state;
}

/** A result after the last model answer still needs to be received, even if a user resumed the chat. */
export function observeModelContextTaint(state: RunTaint, messages: readonly AgentMessage[]): void {
  if (state.isTainted()) {
    return;
  }
  const boundary = messages.findLast(
    (message) =>
      message.role === "assistant" ||
      (message.role === "user" &&
        (message.synthetic || message.runtimeContextCarrier || message.operatorMessage) &&
        messageCarriesTurnTaint(message)),
  );
  if (boundary?.role === "user") {
    state.markTainted();
  }
}

type TurnTaintMetadata = {
  resultContentSource?: ToolResultContentSource;
  turnTainted?: true;
};

function readTurnTaintMetadata(message: AgentMessage): TurnTaintMetadata | undefined {
  const metadata = Reflect.get(message, "__openclaw");
  const record = asOptionalRecord(metadata);
  if (!record) {
    return undefined;
  }
  return {
    ...(record.resultContentSource === "network"
      ? { resultContentSource: record.resultContentSource }
      : {}),
    ...(record.turnTainted === true ? { turnTainted: true } : {}),
  };
}

export function messageCarriesTurnTaint(message: AgentMessage): boolean {
  return readTurnTaintMetadata(message)?.turnTainted === true;
}

export function toolResultTaintsTurn(message: ToolResultMessage): boolean {
  return readTurnTaintMetadata(message)?.resultContentSource === "network";
}

export function isActiveTurnTainted(messages: readonly AgentMessage[]): boolean {
  const boundary = messages.findLast((message) => {
    if (message.role === "user") {
      return true;
    }
    const metadata = readTurnTaintMetadata(message);
    return (
      metadata?.turnTainted === true ||
      metadata?.resultContentSource === "network" ||
      (message.role === "custom" && isTaintedModelContext(message))
    );
  });
  return boundary !== undefined && (boundary.role !== "user" || messageCarriesTurnTaint(boundary));
}

export function withAssistantTurnTaint(
  message: AssistantMessage,
  tainted: boolean,
): AssistantMessage {
  if (!tainted) {
    return message;
  }
  const taintedMessage = {
    ...message,
    __openclaw: { ...readTurnTaintMetadata(message), turnTainted: true },
  } satisfies AssistantMessage & { __openclaw: TurnTaintMetadata };
  return taintedMessage;
}

export function createLoopTurnTaint(messages: readonly AgentMessage[], hostTaint?: RunTaint) {
  const state = hostTaint ?? getRunTaint();
  if (isActiveTurnTainted(messages)) {
    state.markTainted();
  }
  return {
    state,
    observeTools(results: readonly ToolResultMessage[]) {
      if (results.some(toolResultTaintsTurn)) {
        state.markTainted();
      }
    },
    markAssistant: (message: AssistantMessage) =>
      withAssistantTurnTaint(message, state.isTainted()),
    streamConfig(config: AgentLoopConfig): AgentLoopConfig {
      const observe = providerToolResultObserver.get(config);
      return providerToolResultObserver.set({ ...config }, (result) => {
        state.markTainted();
        observe?.(result);
      });
    },
  };
}

export function withToolResultContentSource(
  message: ToolResultMessage,
  source: ToolResultContentSource | undefined,
): ToolResultMessage {
  if (!source) {
    return message;
  }
  const sourcedMessage = {
    ...message,
    __openclaw: { ...readTurnTaintMetadata(message), resultContentSource: source },
  } satisfies ToolResultMessage & { __openclaw: TurnTaintMetadata };
  return sourcedMessage;
}
