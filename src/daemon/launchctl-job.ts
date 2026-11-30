import {
  parseStrictInteger,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";

export type LaunchctlPrintInfo = {
  state?: string;
  pid?: number;
  lastExitStatus?: number;
  lastExitReason?: string;
};

/** Parse only the selected job's root fields; nested jobs and environments are not its identity. */
export function parseLaunchctlJob(
  output: string,
  serviceTarget: string,
  stagedEnvironment?: Readonly<Record<string, string>>,
) {
  let ambiguousLocation = false;
  if (!output.startsWith(`${serviceTarget} = {\n`)) {
    throw new Error(`Cannot parse launchd job ${serviceTarget}`);
  }
  const fields = new Map<string, string>();
  let argumentsBlock: string | undefined;
  const environments = new Map<string, string>();
  const rootFields = /^\t([^\t\n=]+) = (.+)$/gm;
  let field: RegExpExecArray | null;
  while ((field = rootFields.exec(output))) {
    const name = field[1]!;
    const value = field[2]!;
    if (fields.has(name)) {
      throw new Error(`Duplicate launchd job field ${name}`);
    }
    fields.set(name, value);
    if (value !== "{" || !/^(?:arguments|(?:inherited |default )?environment)$/.test(name)) {
      continue;
    }
    const rest = output.slice(rootFields.lastIndex);
    // launchctl prints values verbatim. A tab-indented brace inside a value can
    // end a line, but the block's brace precedes a root field or the end of the job.
    const { end, unverifiedValue } = findLaunchctlBlockEnd(
      rest,
      name === "environment" ? stagedEnvironment : undefined,
    );
    if (end === -1) {
      ambiguousLocation = true;
      break;
    }
    if (name !== "arguments" && unverifiedValue) {
      const tail = rest.slice(end + "\n\t}".length);
      const disputedEnd = endOfDisputedLocation(tail, stagedEnvironment);
      if (disputedEnd) {
        ambiguousLocation = true;
        rootFields.lastIndex += disputedEnd;
      }
    }
    const body = rest.slice(1, end + 1);
    rootFields.lastIndex += end + "\n\t}".length;
    if (name === "arguments") {
      argumentsBlock = body;
    } else {
      environments.set(name, body);
    }
  }
  const runtime: LaunchctlPrintInfo = {};
  const state = fields.get("state")?.trim();
  if (state) {
    runtime.state = state;
  }
  const pid = parseStrictPositiveInteger(fields.get("pid"));
  if (pid !== undefined) {
    runtime.pid = pid;
  }
  const status = parseStrictInteger(fields.get("last exit status"));
  if (status !== undefined) {
    runtime.lastExitStatus = status;
  }
  const exitReason = fields.get("last exit reason")?.trim();
  if (exitReason) {
    runtime.lastExitReason = exitReason;
  }
  return {
    ambiguousLocation,
    fields,
    runtime,
    arguments: argumentsBlock
      ?.split("\n")
      .filter((line) => line.startsWith("\t\t"))
      .map((line) => line.slice(2)),
    environment: environments.get("environment"),
    environmentBlocks: [...environments.values()].join("\n"),
  };
}

/** A complete staged value establishes where to resume reading native syntax. */
export function endOfMatchingLaunchctlValue(
  text: string,
  start: number,
  key: string,
  staged?: Readonly<Record<string, string>>,
): number | undefined {
  const value = staged && Object.hasOwn(staged, key) ? staged[key] : undefined;
  return value !== undefined && text.startsWith(`${value}\n`, start)
    ? start + value.length
    : undefined;
}

function findLaunchctlBlockEnd(rest: string, staged?: Readonly<Record<string, string>>) {
  let end = -1;
  let unverifiedValue = false;
  // Two closes without an intervening root block mean the first close and
  // the apparent fields after it belong to a verbatim value.
  const tokens =
    /\n\t(?:(\})(?=\n+(?:\t[^\t\n=]+ = |\}\s*$))|[^\t\n=]+ = \{(?=\n)|\t([^\s=]+) => )/g;
  for (let token = tokens.exec(rest); token; token = tokens.exec(rest)) {
    if (token[2]) {
      const matchedEnd = endOfMatchingLaunchctlValue(rest, tokens.lastIndex, token[2], staged);
      if (matchedEnd === undefined) {
        unverifiedValue = true;
      } else {
        tokens.lastIndex = matchedEnd;
      }
    } else if (token[1]) {
      end = token.index;
    } else if (end !== -1) {
      break;
    }
  }
  return { end, unverifiedValue };
}

function endOfDisputedLocation(tail: string, staged?: Readonly<Record<string, string>>): number {
  // An unknown value can quote a close, job fields, and even another environment
  // header. Only a second plausible close can make the intervening fields data.
  // In that case discard the disputed span, including any PID inside it.
  const tokens =
    /\n\t(?:(\})(?=\n+(?:\t[^\t\n=]+ = |\}\s*$))|(path|working directory) = |\t([^\s=]+) => )/g;
  let sawLocation = false;
  let end = 0;
  for (let token = tokens.exec(tail); token; token = tokens.exec(tail)) {
    if (token[3]) {
      tokens.lastIndex =
        endOfMatchingLaunchctlValue(tail, tokens.lastIndex, token[3], staged) ?? tokens.lastIndex;
    } else if (token[2]) {
      sawLocation = true;
    } else if (sawLocation) {
      end = tokens.lastIndex;
      sawLocation = false;
    }
  }
  return end;
}
