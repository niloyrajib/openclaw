import { getRunTaint } from "../../../../packages/agent-core/src/turn-taint.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
import type { ToolOutcomeObservation } from "../../tool-outcome-observation.js";

/** The operation keeps the same flag across steering, retries and runtime-specific tool owners. */
export function createAgentTurnTaintState(initiallyTainted = false, operation?: ReplyOperation) {
  const state = getRunTaint(operation);
  if (initiallyTainted) {
    state.markTainted();
  }
  return {
    ...state,
    observe: (observation: ToolOutcomeObservation): void => {
      if (!observation.presentationOnly && observation.resultContentSource === "network") {
        state.markTainted();
      }
    },
  };
}
