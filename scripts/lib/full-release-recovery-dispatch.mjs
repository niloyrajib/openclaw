// The operator retains one request; receipt owners remain the authorities.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  authenticateReceiptRecovery,
  receiptRecoveryPolicyRequest,
  receiptRecoverySourceRequest,
  validateReceiptRecoveryRequest,
  verifyReceiptRecoveryPolicy,
  verifyWaiverPolicyCommit,
} from "../full-release-receipt-recovery.mjs";
import {
  composeReleaseAttemptJobs,
  releaseChildSpec,
  terminalPolicyPass,
  validateReleaseChildDispatchBinding,
} from "../full-release-validation-policy.mjs";
import { restoreOriginalPublicationAdmission } from "../release-ci-summary.mjs";
import { validateQualificationAdmissionRequest } from "../release-qualification-admission.mjs";
import { readBoundedRegularFile } from "./actions-artifact-archive.mjs";
import { assertRequestPath } from "./full-release-dispatch-request.mts";
import { FULL_RELEASE_CHILD_EVIDENCE_JOB } from "./full-release-evidence.mjs";
import {
  artifactJson,
  discoverPublicationArtifacts,
  one,
  witnessedRun,
} from "./full-release-publication-artifacts.mjs";
import {
  evaluateReleaseChildPolicy,
  firstIncompleteReleaseStep,
  isWaived,
  readReleaseValidationWaiversAsync,
} from "./release-validation-waivers.mjs";

const REPOSITORY = "openclaw/openclaw";
const WORKFLOW = ".github/workflows/full-release-receipt-recovery.yml";
const KIND = "openclaw.full-release-recovery-dispatch/v1";
const ADMISSION_WORKFLOW = ".github/workflows/openclaw-release-prepare.yml";
const WAIVER_KIND = "openclaw.full-release-waiver-admission/v1";
const MAX_MAIN_ATTEMPTS = 4;
const SHA = /^[a-f0-9]{40}$/u;
const RUN_ID = /^[1-9][0-9]*$/u;
const MAIN = "refs/heads/main";

class RecoveryMainMovedError extends Error {}
const MAX_BYTES = 256 * 1024;
function requireValue(value, message) {
  if (!value) {
    throw new Error("Receipt recovery: " + message);
  }
}
export function parseReceiptRecoveryArgs(args) {
  const options = { command: "recover", repository: REPOSITORY, runId: "", json: false };
  const names = {
    "--run": "runId",
    "--workflow-sha": "workflowSha",
    "--request-file": "requestFile",
    "--reconcile-request": "reconcileRequest",
    "--policy-sha": "policySha",
    "--policy-admission-run": "policyAdmissionRun",
  };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    requireValue(!seen.has(flag), "duplicate recovery option: " + flag);
    seen.add(flag);
    if (flag === "--prepare-policy-admission") {
      options.preparePolicyAdmission = true;
      continue;
    }
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    requireValue(
      Object.hasOwn(names, flag) && args[index + 1] && !args[index + 1].startsWith("--"),
      "invalid recovery option: " + flag,
    );
    options[names[flag]] = args[++index];
  }
  if (options.reconcileRequest) {
    requireValue(
      !options.runId &&
        !options.workflowSha &&
        !options.requestFile &&
        !options.policySha &&
        !options.policyAdmissionRun &&
        !options.preparePolicyAdmission,
      "--reconcile-request cannot change the retained request",
    );
  } else {
    requireValue(
      /^[1-9][0-9]*$/u.test(options.runId) &&
        /^[a-f0-9]{40}$/u.test(options.workflowSha ?? "") &&
        (options.preparePolicyAdmission ? !options.requestFile : options.requestFile),
      "recover requires --run ORIGINAL --workflow-sha P and a request file unless preparing policy admission",
    );
    requireValue(
      options.preparePolicyAdmission
        ? /^[a-f0-9]{40}$/u.test(options.policySha ?? "") && !options.policyAdmissionRun
        : (!options.policySha && !options.policyAdmissionRun) ||
            (/^[a-f0-9]{40}$/u.test(options.policySha ?? "") &&
              /^[1-9][0-9]*$/u.test(options.policyAdmissionRun ?? "")),
      "policy recovery requires --policy-sha Q and --policy-admission-run ID (or --prepare-policy-admission)",
    );
  }
  return options;
}

export function parseReceiptWaiverArgs(args) {
  const options = { command: "waive", repository: REPOSITORY, json: false };
  const names = { "--run": "runId", "--policy-sha": "policySha", "--request-file": "requestFile" };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    requireValue(!seen.has(flag), "duplicate waiver option: " + flag);
    seen.add(flag);
    if (flag === "--json") {
      options.json = true;
    } else {
      requireValue(
        Object.hasOwn(names, flag) && args[index + 1] && !args[index + 1].startsWith("--"),
        "invalid waiver option: " + flag,
      );
      options[names[flag]] = args[++index];
    }
  }
  requireValue(
    RUN_ID.test(options.runId ?? "") && SHA.test(options.policySha ?? "") && options.requestFile,
    "waive requires --run ORIGINAL --policy-sha POLICY_Q --request-file PATH",
  );
  return options;
}

// A rerun can remove parent artifacts. Read only the successful runner input
// group; the admission owner still authenticates its descriptor and every input.
async function discoverOriginalAdmission(parent, jobs, client) {
  const workflow = parseYaml(client.getWorkflowSource(parent.head_sha));
  const definition = one(
    (workflow.jobs?.resolve_target?.steps ?? []).filter(
      (step) => step.env?.QUALIFICATION_ADMISSION_JSON && step.env.QUALIFICATION_INPUTS_JSON,
    ),
    "frozen admission input step",
  );
  const job = one(
    jobs.filter((entry) => entry.name === workflow.jobs.resolve_target.name),
    "original resolve job",
  );
  const step = one(
    job.steps.filter((entry) => entry.name === definition.name),
    "original admission input step",
  );
  requireValue(
    step.status === "completed" && step.conclusion === "success",
    "original admission inputs did not succeed",
  );
  const log = await client.getJobLog(job.id);
  requireValue(
    typeof log === "string" && Buffer.byteLength(log) <= 8 * 1024 * 1024,
    "resolve log exceeds limit",
  );
  const groups = [
    ...stripVTControlCharacters(log).matchAll(
      /^(\d{4}-\d\d-\d\dT\S+Z) ##\[group\]Run [\s\S]*?^\d{4}-\d\d-\d\dT\S+Z ##\[endgroup\]/gmu,
    ),
  ].filter(
    (match) =>
      Date.parse(match[1]) >= Date.parse(step.started_at) &&
      Date.parse(match[1]) < Date.parse(step.completed_at) + 1000 &&
      match[0].includes("  QUALIFICATION_INPUTS_JSON: "),
  );
  const header = one(groups, "original admission runner inputs")[0]
    .replace(/^\d{4}-\d\d-\d\dT\S+Z /gmu, "")
    .split("\nenv:\n");
  requireValue(header.length === 2, "original admission environment differs");
  const env = {};
  let key;
  for (const line of header[1].split("\n").slice(0, -1)) {
    const match = /^ {2}([A-Z][A-Z0-9_]*): (.*)$/u.exec(line);
    if (match) {
      requireValue(!Object.hasOwn(env, match[1]), "duplicate admission input");
      key = match[1];
      env[key] = match[2];
    } else {
      requireValue(key, "invalid admission environment");
      env[key] += "\n" + line;
    }
  }
  const descriptor = JSON.parse(env.QUALIFICATION_ADMISSION_JSON);
  const admission = await client.verifyQualificationAdmission({
    descriptor,
    repository: REPOSITORY,
    candidateSha: env.CANDIDATE_SHA,
    qualificationSha: parent.head_sha,
    workflowRef: parent.head_branch,
    inputs: JSON.parse(env.QUALIFICATION_INPUTS_JSON),
  });
  return {
    ...receiptRecoverySourceRequest(admission, {
      runId: String(parent.id),
      runAttempt: 1,
      fullRef: "refs/heads/" + parent.head_branch,
      sha: parent.head_sha,
    }),
    qualificationAdmission: descriptor,
  };
}

async function discoverOriginalQualification(runId, client) {
  const parent = await client.getRunAttempt(runId, 1);
  requireValue(
    String(parent.id) === runId &&
      parent.run_attempt === 1 &&
      parent.repository?.full_name === REPOSITORY &&
      parent.head_repository?.full_name === REPOSITORY &&
      parent.event === "workflow_dispatch" &&
      String(parent.path).split("@")[0] === ".github/workflows/full-release-validation.yml",
    "original parent identity differs",
  );
  const jobs = await client.getRunAttemptJobs(runId, 1, { requireComplete: true });
  const inventory = await client.getRunArtifacts(runId);
  const sourceName = "full-release-source-admission-parent-" + runId + "-1";
  const source = inventory.some((entry) => entry.name === sourceName)
    ? (await artifactJson(client, parent, sourceName, "publication-source-admission.json")).value
    : await discoverOriginalAdmission(parent, jobs, client);
  requireValue(source.qualificationAdmission, "original source has no qualification admission");
  const admission = await client.verifyQualificationAdmission({
    descriptor: source.qualificationAdmission,
    repository: REPOSITORY,
    candidateSha: source.candidateSha,
    qualificationSha: parent.head_sha,
    workflowRef: parent.head_branch,
  });
  return { parent, jobs, inventory, source, admission };
}

export async function discoverReceiptRecoveryRequest(
  runId,
  workflowSha,
  client,
  policyOptions = {},
) {
  requireValue(
    /^[1-9][0-9]*$/u.test(runId) && /^[a-f0-9]{40}$/u.test(workflowSha),
    "original run and exact P are required",
  );
  const { parent, jobs, inventory, source, admission } = await discoverOriginalQualification(
    runId,
    client,
  );
  let plan;
  if (inventory.some((entry) => entry.name === "full-release-execution-plan-" + runId)) {
    // An invalid existing plan is not a reason to fall back to discovery.
    ({ plan } = await restoreOriginalPublicationAdmission({ request: source, client }));
  }
  const descriptors = await discoverPublicationArtifacts(
    parent,
    source,
    jobs,
    client,
    plan?.candidate,
    admission.request.inputs,
  );
  const requestId = randomUUID();
  let policyQualification;
  if (policyOptions.policyAdmissionRun) {
    const admissionRunId = Number(policyOptions.policyAdmissionRun);
    const run = await client.getRun(policyOptions.policyAdmissionRun);
    requireValue(
      Number.isSafeInteger(admissionRunId) && run.id === admissionRunId && run.run_attempt === 1,
      "waiver policy admission must identify its current first attempt",
    );
    policyQualification = {
      sha: policyOptions.policySha,
      admission: client.resolveQualificationAdmissionDescriptor({
        repository: REPOSITORY,
        runId: admissionRunId,
        runAttempt: 1,
        workflowRef: run.head_branch,
        workflowSha: run.head_sha,
      }),
    };
  }
  const policy = await verifyReceiptRecoveryPolicy(
    { requestId, policyQualification },
    admission,
    client,
  );
  const waivers =
    policy?.waiverPolicy ??
    (await readReleaseValidationWaiversAsync((path) =>
      client.getWorkflowSource(parent.head_sha, path),
    ));
  const scope = {
    targetSha: source.candidateSha,
    targetVersion: admission.baselinePolicy.candidateVersion,
  };
  const children = {};
  for (const coverage of admission.coverage.children) {
    const role = coverage.key;
    if (isWaived({ ...scope, childRole: role }, waivers)) {
      continue;
    }
    if (plan?.childReuse?.[role]) {
      children[role] = plan.childReuse[role];
      continue;
    }
    const { run, log, reused } = await witnessedRun(
      client,
      jobs,
      coverage.parentJobName,
      releaseChildSpec(role).workflow,
      true,
    );
    const receipt = await artifactJson(
      client,
      run,
      "full-release-child-evidence-" +
        source.candidateSha +
        "-" +
        role +
        "-" +
        run.id +
        "-" +
        run.run_attempt,
      "full-release-child-evidence.json",
    );
    const value = receipt.value;
    children[role] = {
      repository: REPOSITORY,
      role,
      targetSha: value.targetSha,
      runId: String(run.id),
      runAttempt: run.run_attempt,
      workflowSha: value.workflowSha,
      workflowRef: value.workflowRef,
      displayTitle: value.displayTitle,
      sourceParentRunId: value.sourceParentRunId,
      sourceParentAttempt: value.sourceParentAttempt,
      inputs: reused
        ? Object.fromEntries(
            Object.entries(value.inputs)
              .filter(([key, input]) => key !== "dispatch_id" && input !== "")
              .map(([key, input]) => [key, String(input)]),
          )
        : value.inputs,
      receiptSha256: value.sha256,
      url: "https://github.com/" + REPOSITORY + "/actions/runs/" + run.id,
      artifact: {
        id: String(receipt.metadata.id),
        name: receipt.metadata.name,
        digest: receipt.metadata.digest,
        expiresAt: receipt.metadata.expires_at,
        sizeInBytes: receipt.metadata.size_in_bytes,
      },
    };
    if (reused) {
      // Reconstruct exactly what the original reuse owner selected, then bind it
      // to that parent's canonical adoption digest. Final authentication still
      // validates the receipt, origin, live attempts, and admitted inputs.
      validateReleaseChildDispatchBinding({
        child: { key: role, runId: String(run.id) },
        childReuse: children[role],
        coveragePolicy: source.coverage?.coverage_policy,
        log,
        plannedRunAttempt: 1,
        repository: REPOSITORY,
        targetSha: source.candidateSha,
      });
    }
  }
  // The qualification remains attempt 1 even after a failed reseal. Pin the
  // separately observed latest attempt so another rerun invalidates this request.
  const currentParent = await client.getRun(runId);
  requireValue(
    String(currentParent.id) === runId &&
      currentParent.head_sha === parent.head_sha &&
      Number.isSafeInteger(currentParent.run_attempt) &&
      currentParent.run_attempt >= 1 &&
      currentParent.status === "completed" &&
      ["success", "failure"].includes(currentParent.conclusion),
    "current parent must be a terminal attempt of the original qualification",
  );
  return validateReceiptRecoveryRequest({
    ...(policyQualification && { policyQualification }),
    schema: "openclaw.full-release-receipt-recovery/v1",
    requestId,
    workflowSha,
    repository: REPOSITORY,
    originalParent: { runId, runAttempt: 1, currentRunAttempt: currentParent.run_attempt },
    qualificationAdmission: source.qualificationAdmission,
    candidateBinding: descriptors.candidate,
    children,
    publicationArtifacts: descriptors.publicationArtifacts,
  });
}

function validateRecord(record) {
  requireValue(
    record?.kind === KIND &&
      ["prepared", "attempted", "not-sent"].includes(record.phase) &&
      Object.keys(record).toSorted().join(",") === "kind,phase,request",
    "invalid retained recovery record",
  );
  validateReceiptRecoveryRequest(record.request);
  requireValue(
    /^[a-f0-9]{40}$/u.test(record.request.workflowSha),
    "retained request omitted exact P",
  );
  return record;
}
function readRecord(path) {
  assertRequestPath(path);
  const bytes = readBoundedRegularFile(path, { maxBytes: MAX_BYTES, label: "Recovery request" });
  const record = validateRecord(JSON.parse(bytes.toString("utf8")));
  requireValue(
    bytes.equals(Buffer.from(JSON.stringify(record) + "\n")),
    "retained request is not canonical JSON",
  );
  return record;
}
function retain(path, record, previous) {
  if (record.kind === KIND) {
    validateRecord(record);
  }
  const bytes = JSON.stringify(record) + "\n";
  requireValue(Buffer.byteLength(bytes) <= MAX_BYTES, "retained request exceeds limit");
  assertRequestPath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertRequestPath(path);
  const temporary = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (previous) {
      requireValue(isDeepStrictEqual(readRecord(path), previous), "retained request changed");
      renameSync(temporary, path);
    } else {
      linkSync(temporary, path);
    }
    const directory = openSync(dirname(path), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function reconcileReceiptRecovery(path, client) {
  const { request, phase } = readRecord(path);
  const runs = await client.listRecoveryRuns();
  requireValue(Array.isArray(runs) && runs.length <= 100, "recovery run inventory exceeds limit");
  const matches = runs.filter(
    (run) => run.display_title === "Receipt Recovery " + request.requestId,
  );
  requireValue(matches.length <= 1, "ambiguous recovery runs; never redispatch");
  const run = matches[0];
  if (run) {
    requireValue(
      run.head_sha === request.workflowSha &&
        run.head_branch === "main" &&
        run.event === "workflow_dispatch" &&
        String(run.path).split("@")[0] === WORKFLOW &&
        run.run_attempt === 1 &&
        run.repository?.full_name === REPOSITORY &&
        run.head_repository?.full_name === REPOSITORY &&
        Number.isSafeInteger(run.id) &&
        run.id > 0,
      "observed recovery identity differs; never redispatch",
    );
  }
  let requestAuthenticated = false;
  if (run) {
    const inventory = await client.getRunArtifacts(String(run.id));
    const name = "full-release-recovery-request-" + run.id + "-1";
    if (inventory.some((entry) => entry.name === name)) {
      const workflow = client.getWorkflowSource(request.workflowSha, WORKFLOW);
      requireValue(
        /^ {2}FULL_RELEASE_RECEIPT_RECOVERY_REQUEST_CONTRACT: ["']?1["']?$/mu.test(workflow),
        "P lacks request witness contract",
      );
      const witness = await artifactJson(client, run, name, "request.json");
      requireValue(
        witness.bytes.equals(Buffer.from(JSON.stringify(request) + "\n")),
        "recovery request witness differs from retained bytes",
      );
      const jobs = await client.getRunAttemptJobs(String(run.id), 1, { requireComplete: true });
      const job = one(
        jobs.filter((entry) => entry.name === "Recover original qualification receipts"),
        "recovery request job",
      );
      const retainStep = one(
        job.steps.filter((step) => step.name === "Retain exact recovery request"),
        "retain request step",
      );
      const uploadStep = one(
        job.steps.filter((step) => step.name === "Upload exact recovery request"),
        "upload request step",
      );
      const created = Date.parse(witness.metadata.created_at);
      requireValue(
        job.run_attempt === 1 &&
          retainStep.conclusion === "success" &&
          uploadStep.conclusion === "success" &&
          retainStep.number < uploadStep.number &&
          Date.parse(retainStep.completed_at) <= Date.parse(uploadStep.started_at) &&
          Date.parse(uploadStep.started_at) <= created &&
          created <= Date.parse(uploadStep.completed_at) &&
          witness.metadata.workflow_run?.id === run.id &&
          witness.metadata.workflow_run?.head_sha === request.workflowSha &&
          witness.metadata.workflow_run?.head_branch === "main",
        "request witness producer or upload ordering differs",
      );
      requestAuthenticated = true;
    }
  }
  let authenticated = false;
  if (run?.status === "completed" && run.conclusion === "success") {
    const { manifest, artifact } = await client.loadManifest(String(run.id), 1);
    requireValue(
      isDeepStrictEqual(manifest.receiptRecovery, request),
      "completed recovery request differs from retained bytes",
    );
    await authenticateReceiptRecovery({ manifest, artifact, run, client });
    const current = await client.getRun(String(run.id));
    requireValue(
      current.id === run.id &&
        current.run_attempt === 1 &&
        current.head_sha === request.workflowSha &&
        current.status === "completed" &&
        current.conclusion === "success",
      "recovery attempt changed during authentication",
    );
    authenticated = true;
  }
  if (run) {
    const current = await client.getRun(String(run.id));
    requireValue(
      current.id === run.id &&
        current.run_attempt === 1 &&
        current.head_sha === request.workflowSha,
      "recovery attempt changed during observation",
    );
  }
  // The original command can advance after our phase read. A matching run always
  // goes through the same authentication, even if this observer read "prepared".
  const prepared = phase !== "attempted" && !run;
  const pendingAction = prepared ? "recovery-prepared" : "recovery-unconfirmed";
  return {
    requestAuthenticated,
    action: authenticated
      ? "recovery-authenticated"
      : requestAuthenticated
        ? "recovery-observed"
        : pendingAction,
    ...(prepared && {
      guidance:
        "No dispatch attempt was recorded when reconciliation started. Wait for the original command to exit, then reconcile again. If the request is still prepared with no matching run, resolve the original error before starting a fresh recovery with a new --request-file.",
    }),
    authenticated,
    phase,
    requestId: request.requestId,
    workflowSha: request.workflowSha,
    runId: run ? String(run.id) : null,
    status: run?.status ?? null,
    conclusion: run?.conclusion ?? null,
    nextCommand: "pnpm frv recover --reconcile-request " + JSON.stringify(path),
    complete: authenticated,
  };
}

async function mainSha(client) {
  const { object } = await client.getRef(MAIN);
  requireValue(object?.type === "commit" && SHA.test(object.sha), "trusted main ref is unreadable");
  return object.sha;
}

function requireLocalEvaluator(workflowSha, client) {
  // Evaluate locally, never execute source fetched from Q (or a moving ref).
  for (const path of [
    "full-release-validation-policy.mjs",
    "lib/release-validation-waivers.mjs",
    "lib/canonical-json.mjs",
    "npm-prepared-bundle.mjs",
  ]) {
    requireValue(
      client.getSourceFile(workflowSha, "scripts/" + path) ===
        readFileSync(new URL("../" + path, import.meta.url), "utf8"),
      "the local evaluator differs from main at " +
        workflowSha +
        " (" +
        path +
        "); update your checkout before waiving",
    );
  }
}

function checkOriginalChildWaivers(children, scope, previous, proposed) {
  const results = [];
  for (const { child, requiredJobs } of children) {
    const input = { child, requiredJobs, ...scope, waiverPolicy: proposed };
    const next = evaluateReleaseChildPolicy(input);
    const before = evaluateReleaseChildPolicy({ ...input, waiverPolicy: previous });
    if (!terminalPolicyPass(child, scope.targetVersion, scope.targetSha, proposed, requiredJobs)) {
      const blocking = [
        ...next.blockingJobs.map((job) => {
          const step = job.firstIncompleteStep ?? firstIncompleteReleaseStep(job.steps);
          return step ? job.name + " (step: " + step + ")" : job.name;
        }),
        ...next.missingRequiredJobs.map((job) => job + " (required; missing or skipped)"),
      ];
      results.push(
        child.key + ": " + (blocking.join(", ") || "child terminal/advisory policy did not pass"),
      );
    }
    for (const grant of proposed
      .slice(previous.length)
      .filter((row) => row.childRole === child.key)) {
      const { aggregates: _aggregates, ...recorded } = grant;
      if (
        !next.waivers.some((used) => isDeepStrictEqual(used, recorded)) ||
        (grant.jobName === undefined
          ? before.workflowWaived
          : before.waivedJobNames.has(grant.jobName))
      ) {
        results.push(
          child.key +
            " / " +
            (grant.jobName ?? "whole child") +
            ": new grant is unused for the original work; use the exact job name and, for a step-scoped grant, P's step selector with the first incomplete step",
        );
      }
    }
  }
  requireValue(!results.length, "offline waiver preflight failed:\n" + results.join("\n"));
}

async function collectWaiverPreflight(options, client) {
  const { parent, jobs, inventory, source, admission } = await discoverOriginalQualification(
    options.runId,
    client,
  );
  const current = await client.getRun(options.runId);
  requireValue(
    parent.status === "completed" &&
      String(current.id) === options.runId &&
      current.status === "completed" &&
      (options.preparePolicyAdmission ? ["success", "failure"] : ["failure"]).includes(
        current.conclusion,
      ) &&
      current.head_sha === parent.head_sha &&
      ["success", "failure"].includes(parent.conclusion),
    "original qualification is not a terminal attempt eligible for policy recovery",
  );
  const proposed = await verifyWaiverPolicyCommit(client, admission, options.policySha, {
    preparing: true,
  });
  const previous = await readReleaseValidationWaiversAsync((path) =>
    client.getWorkflowSource(parent.head_sha, path),
  );
  const scope = {
    targetSha: source.candidateSha,
    targetVersion: admission.baselinePolicy.candidateVersion,
  };
  let plan;
  if (inventory.some((entry) => entry.name === "full-release-execution-plan-" + options.runId)) {
    ({ plan } = await restoreOriginalPublicationAdmission({ request: source, client }));
  }
  const children = [];
  for (const { key, parentJobName, requiredJobs } of admission.coverage.children) {
    let child = { key, status: "completed", conclusion: "skipped", jobs: [] };
    if (!isWaived({ ...scope, childRole: key }, proposed)) {
      const selected = plan?.children.find((entry) => entry.key === key && entry.selected);
      const run = selected?.runId
        ? await client.getRun(selected.runId)
        : (await witnessedRun(client, jobs, parentJobName, releaseChildSpec(key).workflow, true))
            .run;
      requireValue(
        run.status === "completed" &&
          Number.isSafeInteger(run.run_attempt) &&
          run.run_attempt >= 1 &&
          run.run_attempt <= 32,
        key + " is not a bounded terminal child",
      );
      const attempts = [];
      for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
        attempts.push({
          runAttempt: attempt,
          jobs: await client.getRunAttemptJobs(String(run.id), attempt, { requireComplete: true }),
        });
      }
      const composite = composeReleaseAttemptJobs(attempts, {
        effectiveRunAttempt: run.run_attempt,
        effectiveRunStatus: run.status,
        plannedRunAttempt: 1,
      });
      child = {
        key,
        status: run.status,
        conclusion: run.conclusion,
        jobs: composite.jobs.filter((job) => job.name !== FULL_RELEASE_CHILD_EVIDENCE_JOB),
      };
    }
    children.push({ child, requiredJobs });
  }
  return { admission, children, scope, previous, proposed };
}

async function prepareWaiver(options, client) {
  const { admission, children, scope, previous, proposed } = await collectWaiverPreflight(
    options,
    client,
  );
  // Pin P after evidence discovery: reading long child histories can take minutes.
  for (let attempt = 0; attempt < MAX_MAIN_ATTEMPTS; attempt += 1) {
    const workflowSha = await mainSha(client);
    requireLocalEvaluator(workflowSha, client);
    checkOriginalChildWaivers(children, scope, previous, proposed);
    const workflow = parseYaml(client.getSourceFile(workflowSha, ADMISSION_WORKFLOW));
    requireValue(
      workflow.env?.RELEASE_QUALIFICATION_ADMISSION_CONTRACT === "1" &&
        workflow["run-name"]?.includes("fromJSON(inputs.qualification_request).requestId") &&
        workflow.on?.workflow_dispatch?.inputs?.operation?.options?.includes("admit-qualification"),
      "P lacks qualification admission dispatch identity",
    );
    const qualificationRequest = receiptRecoveryPolicyRequest(
      admission,
      options.policySha,
      randomUUID(),
    );
    const inputs = {
      operation: "admit-qualification",
      qualification_request: JSON.stringify(qualificationRequest),
    };
    requireValue(
      Buffer.byteLength(JSON.stringify(inputs)) <= 65_535,
      "admission exceeds GitHub workflow input limit",
    );
    if ((await mainSha(client)) !== workflowSha) {
      continue; // No durable send reservation and no POST yet.
    }
    const record = {
      kind: WAIVER_KIND,
      originalRun: options.runId,
      workflowSha,
      qualificationRequest,
    };
    // Creation is exclusive, even if two invocations both prepared the same waiver.
    // From here a crash or transport error is uncertain; re-entry only observes.
    retain(options.requestFile, record);
    try {
      await client.postPolicyAdmission(JSON.stringify({ ref: "main", inputs }));
    } catch {
      /* observation owns uncertain transport outcomes */
    }
    return record;
  }
  throw new Error("Receipt recovery: main kept moving before admission; no admission was sent");
}

async function observeWaiverAdmission(record, client, pause) {
  const deadline = Date.now() + 15 * 60_000;
  do {
    const runs = await client.listPolicyAdmissionRuns();
    requireValue(
      Array.isArray(runs) && runs.length <= 100,
      "admission run inventory exceeds limit",
    );
    const matches = runs.filter(
      (run) =>
        run.display_title === "Qualification Admission " + record.qualificationRequest.requestId,
    );
    requireValue(matches.length <= 1, "ambiguous policy admission runs; never redispatch");
    if (matches.length) {
      const run = matches[0];
      requireValue(
        run.head_sha === record.workflowSha &&
          run.head_branch === "main" &&
          run.event === "workflow_dispatch" &&
          String(run.path).split("@")[0] === ADMISSION_WORKFLOW &&
          run.run_attempt === 1 &&
          run.repository?.full_name === REPOSITORY &&
          run.head_repository?.full_name === REPOSITORY &&
          Number.isSafeInteger(run.id) &&
          run.id > 0,
        "observed policy admission identity differs; never redispatch",
      );
      if (run.status === "completed") {
        requireValue(
          run.conclusion === "success",
          "policy admission failed (run " + run.id + "); keep the retained request",
        );
        const descriptor = client.resolveQualificationAdmissionDescriptor({
          repository: REPOSITORY,
          runId: run.id,
          runAttempt: 1,
          workflowRef: "main",
          workflowSha: record.workflowSha,
        });
        const request = record.qualificationRequest;
        const authenticated = await client.verifyQualificationAdmission({
          descriptor,
          repository: REPOSITORY,
          candidateSha: request.candidateSha,
          qualificationSha: request.qualificationSha,
          workflowRef: request.transportRef,
        });
        requireValue(
          isDeepStrictEqual(authenticated.request, request),
          "policy admission did not authenticate the retained request",
        );
        return String(run.id);
      }
    }
    await pause(15_000);
  } while (Date.now() < deadline);
  throw new Error(
    "Receipt recovery: policy admission unconfirmed; rerun waive with the same request file to reconcile, never repeat the POST",
  );
}

export async function waiveReceiptRecovery(options, client, pause = sleep) {
  const path = options.requestFile;
  assertRequestPath(path);
  const bytes = existsSync(path)
    ? readBoundedRegularFile(path, { maxBytes: MAX_BYTES, label: "Waiver admission request" })
    : undefined;
  const record = bytes ? JSON.parse(bytes.toString("utf8")) : await prepareWaiver(options, client);
  requireValue(
    (!bytes || bytes.equals(Buffer.from(JSON.stringify(record) + "\n"))) &&
      record?.kind === WAIVER_KIND &&
      record.originalRun === options.runId &&
      SHA.test(record.workflowSha) &&
      record.qualificationRequest?.qualificationSha === options.policySha,
    "retained waiver admission differs from the requested original run or policy SHA",
  );
  validateQualificationAdmissionRequest(record.qualificationRequest);
  const policyAdmissionRun = await observeWaiverAdmission(record, client, pause);
  let discovered;
  for (let attempt = 1; attempt <= MAX_MAIN_ATTEMPTS; attempt += 1) {
    const requestFile = path + ".recovery-" + attempt + ".json";
    assertRequestPath(requestFile);
    const recovery = existsSync(requestFile) ? readRecord(requestFile) : undefined;
    if (recovery?.phase === "not-sent") {
      continue;
    }
    if (!recovery && !discovered) {
      // Discover and authenticate once, then choose P as late as possible. No
      // child locators, artifacts or admissions change when only P advances.
      discovered = await discoverReceiptRecoveryRequest(options.runId, record.workflowSha, client, {
        policySha: options.policySha,
        policyAdmissionRun,
      });
    }
    const workflowSha = recovery?.request.workflowSha ?? (await mainSha(client));
    if (!recovery) {
      requireLocalEvaluator(workflowSha, client);
    }
    try {
      const result = await dispatchRecovery(
        { ...options, requestFile, workflowSha, policyAdmissionRun },
        client,
        discovered,
      );
      return { ...result, policyAdmissionRun };
    } catch (error) {
      if (!(error instanceof RecoveryMainMovedError)) {
        throw error;
      }
    }
  }
  throw new Error(
    "Receipt recovery: main kept moving; no recovery request was sent. Reuse admission " +
      policyAdmissionRun +
      " with frv recover at current main and a fresh recovery request file",
  );
}

export function dispatchReceiptRecovery(options, client) {
  return dispatchRecovery(options, client, undefined);
}

async function dispatchRecovery(options, client, discovered) {
  if (options.reconcileRequest) {
    return reconcileReceiptRecovery(options.reconcileRequest, client);
  }
  if (options.preparePolicyAdmission) {
    const { admission, children, scope, previous, proposed } = await collectWaiverPreflight(
      options,
      client,
    );
    requireLocalEvaluator(options.workflowSha, client);
    checkOriginalChildWaivers(children, scope, previous, proposed);
    return {
      qualificationRequest: receiptRecoveryPolicyRequest(
        admission,
        options.policySha,
        randomUUID(),
      ),
    };
  }
  assertRequestPath(options.requestFile);
  if (existsSync(options.requestFile)) {
    const retained = readRecord(options.requestFile);
    requireValue(
      retained.request.originalParent.runId === options.runId &&
        retained.request.workflowSha === options.workflowSha &&
        retained.request.policyQualification?.sha === options.policySha &&
        retained.request.policyQualification?.admission.runId ===
          (options.policyAdmissionRun ? Number(options.policyAdmissionRun) : undefined),
      "existing request differs from requested original run, P or policy admission",
    );
    return reconcileReceiptRecovery(options.requestFile, client);
  }
  const request = discovered
    ? validateReceiptRecoveryRequest({
        ...discovered,
        workflowSha: options.workflowSha,
        requestId: randomUUID(),
      })
    : await discoverReceiptRecoveryRequest(options.runId, options.workflowSha, client, options);
  const wire = JSON.stringify({ ref: "main", inputs: { request: JSON.stringify(request) } });
  requireValue(
    Buffer.byteLength(JSON.stringify({ request: JSON.stringify(request) })) <= 65_535,
    "request exceeds GitHub workflow input limit",
  );
  const prepared = { kind: KIND, phase: "prepared", request };
  retain(options.requestFile, prepared);
  const workflow = client.getWorkflowSource(request.workflowSha, WORKFLOW);
  requireValue(
    /^ {2}FULL_RELEASE_RECEIPT_RECOVERY_CONTRACT: ["']?1["']?$/mu.test(workflow) &&
      workflow.includes("fromJSON(inputs.request).requestId") &&
      /^ {2}FULL_RELEASE_RECEIPT_RECOVERY_REQUEST_CONTRACT: ["']?1["']?$/mu.test(workflow),
    "P lacks retained recovery dispatch identity",
  );
  // Authenticate live admission here; the workflow owns full receipt verification.
  // Repeating that multi-minute scan locally makes the selected main SHA go stale.
  if (!discovered) {
    const parent = await client.getRunAttempt(request.originalParent.runId, 1);
    const originalAdmission = await client.verifyQualificationAdmission({
      descriptor: request.qualificationAdmission,
      repository: request.repository,
      candidateSha: request.candidateBinding.request.targetSha,
      qualificationSha: request.candidateBinding.request.toolingSha,
      workflowRef: parent.head_branch,
    });
    await verifyReceiptRecoveryPolicy(request, originalAdmission, client);
  }
  if ((await mainSha(client)) !== request.workflowSha) {
    if (discovered) {
      retain(options.requestFile, { ...prepared, phase: "not-sent" }, prepared);
    }
    throw new RecoveryMainMovedError(
      "Receipt recovery: main moved from exact P; retained request was not sent",
    );
  }
  // A crash after this durable transition is uncertain, including before send.
  // An empty run inventory never proves non-execution.
  retain(options.requestFile, { ...prepared, phase: "attempted" }, prepared);
  try {
    await client.postRecovery(wire);
  } catch {
    /* observation owns uncertain transport outcomes */
  }
  return reconcileReceiptRecovery(options.requestFile, client);
}
