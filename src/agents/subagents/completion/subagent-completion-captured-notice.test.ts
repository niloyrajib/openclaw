import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../../config/config.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { readSessionTranscriptAccountingAsync } from "../../../gateway/session-transcript-readers.js";
import { loadSubagentRegistryFromSqlite } from "../registry/subagent-registry-state.fixture.test-support.js";
import { useCompletionDatabase } from "./completion-database.test-support.js";
import {
  armRequesterWake,
  records,
  seedSubagentCompletionOwner,
  settleRequesterCompletionBatch,
} from "./subagent-completion-admission.test-helpers.js";

const db = useCompletionDatabase("openclaw-completion-failure-notice-");

async function fixture(count: number) {
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:main",
    storePath: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json"),
    sessionId: "notice-requester",
  };
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
  const batch = Array.from({ length: count }, (_, index) => {
    const { subagent } = records();
    const id = String(index).padStart(3, "0");
    subagent.runId = `notice-run-${id}`;
    subagent.childSessionKey = `agent:main:subagent:notice-${id}`;
    subagent.requesterStorePath = scope.storePath;
    subagent.delivery = { status: "pending", generation: 1 };
    subagent.completion!.resultText = `answer-${id}\n${"🌊".repeat(3_000)}\nTAIL-${id}`;
    return subagent;
  });
  const readNotice = async () => {
    const notices = (await loadTranscriptEvents(scope)).filter(
      (event): event is Record<string, unknown> =>
        isRecord(event) &&
        event.type === "custom_message" &&
        event.customType === "subagent-completion",
    );
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(typeof notice.content).toBe("string");
    return { ...notice, text: String(notice.content) };
  };
  return { batch, readNotice, scope };
}

it.each([false, true])(
  "propagates the selected child source in the stored completion report (%s)",
  async (network) => {
    const { batch, readNotice, scope } = await fixture(1);
    const child = batch[0]!;
    child.completion = {
      required: true,
      resultText: "Collected weather summary.",
      ...(network ? { resultTurnTainted: true } : {}),
    };
    armRequesterWake({ subagent: child });
    seedSubagentCompletionOwner({ subagent: child, databaseOptions: { database: db.value } });
    await settleRequesterCompletionBatch({
      entries: batch,
      outcome: { delivered: false, path: "direct" },
    });

    const notice = await readNotice();
    expect(notice.text).toContain("Collected weather summary.");
    if (network) {
      expect(notice).toHaveProperty("details.turnTainted", true);
    } else {
      expect(notice).not.toHaveProperty("details.turnTainted");
    }
    await captureRuntimeConfigAsyncReader()();
    const accounting = await readSessionTranscriptAccountingAsync(scope, {
      includeByteSize: false,
      includeUsage: false,
      includeTurnTaint: true,
    });
    expect(accounting.turnTainted).toBe(network);
  },
);

it("preserves captured results in model-visible requester history", async () => {
  const { batch, readNotice } = await fixture(4);
  batch[1]!.completionTarget = "parent";
  const runIds = batch.map((child) => child.runId);
  for (const subagent of batch) {
    armRequesterWake({ subagent }, runIds);
  }
  batch[2]!.requesterSettleWake!.privateInput = {
    runId: "private-wake",
    message: "private input",
  };
  batch[3]!.completion!.resultText = null;
  batch[3]!.execution.outcome = { status: "error", error: "Gateway stopped" };
  for (const subagent of batch) {
    seedSubagentCompletionOwner({ subagent, databaseOptions: { database: db.value } });
  }
  await settleRequesterCompletionBatch({
    entries: batch,
    outcome: { delivered: false, path: "direct" },
  });
  const notice = await readNotice();
  expect(notice).toMatchObject({
    display: false,
    details: { childRunIds: batch.map((child) => child.runId) },
  });
  expect(notice).not.toHaveProperty("excludeFromContext");
  for (let index = 0; index < 3; index++) {
    const child = batch[index]!;
    expect(notice.text).toContain(
      `(session ${child.childSessionKey}, run ${child.runId}): completed`,
    );
    expect(notice.text).toContain(child.completion!.resultText);
  }
  expect(notice.text).toContain("interrupted by Gateway restart");
  expect(loadSubagentRegistryFromSqlite().get(batch[0]!.runId)?.completion?.resultText).toBe(
    batch[0]!.completion!.resultText,
  );
});
