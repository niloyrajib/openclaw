import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { resetGatewayWorkAdmission } from "../../../process/gateway-work-admission.js";
import { SUBAGENT_ENDED_REASON_COMPLETE } from "./subagent-lifecycle-events.js";
import { persistSubagentSessionTiming } from "./subagent-registry-helpers.js";
import {
  makeKilledSubagentCompletion,
  makeSubagentCompletion,
} from "./subagent-registry-lifecycle-completion.test-support.js";
import {
  createCaptureFixture,
  createLifecycleControllerFixture,
  createRunEntry,
  readLifecycleRun,
  type LifecycleTestDrivers,
} from "./subagent-registry-lifecycle-controller.test-support.js";

vi.mock("./subagent-registry-helpers.js", { spy: true });

beforeEach(() => {
  resetGatewayWorkAdmission();
  setRuntimeConfigSnapshot({});
  vi.mocked(persistSubagentSessionTiming).mockResolvedValue(undefined);
});
afterEach(clearRuntimeConfigSnapshot);

const createLifecycleController: LifecycleTestDrivers["createLifecycleController"] = (params) =>
  createLifecycleControllerFixture(params, {
    callGateway: vi.fn().mockImplementation(async () => ({})),
    cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
    ownersByEntry: new Map(),
  });

describe("subagent registry completion capture", () => {
  it("keeps provider success canonical while a killed callback waits behind capture", async () => {
    const { entry, controller, captured, captureSubagentCompletionReply } = createCaptureFixture(
      createLifecycleController,
      createRunEntry({
        expectsCompletionMessage: false,
        execution: {
          status: "running",
          transcriptTarget: {
            agentId: "main",
            sessionId: "session-id",
            sessionKey: "agent:main:subagent:child",
            storePath: "/tmp/openclaw-agent.sqlite",
          },
        },
      }),
    );
    const success = controller.completeSubagentRun(
      makeSubagentCompletion(entry, { terminalReply: undefined }),
    );
    await vi.waitFor(() => expect(captureSubagentCompletionReply).toHaveBeenCalledOnce(), {
      interval: 1,
    });
    const competing = controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, { endedAt: 4_001 }),
    );
    const reply = "Canonical final reply.";
    captured.resolve({ text: reply, turnTainted: true });
    await Promise.all([success, competing]);

    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      execution: { endedAt: 4_000, outcome: { status: "ok" } },
      completion: { resultText: reply, resultTurnTainted: true },
    });
  });
});
