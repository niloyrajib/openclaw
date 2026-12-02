import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  statementBody,
  statementLabel,
  statementWords,
  type Envelope,
  type Evidence,
  type LoadedRecord,
  type PublishedStatement,
} from "./model.js";
import type { ClaimInput } from "./mutation-contract.js";
import type { RememberInput, RememberItem, RememberResult } from "./remember-contract.js";
import { exactLookup } from "./retrieval.js";
import { digest } from "./scan-primitives.js";
import {
  publishedStatement,
  statementCitation,
  statementPassageKey,
} from "./source-descriptors.js";
import { inferSubject, resolveHint } from "./subject-infer.js";
import type { SampleVault } from "./vault.js";

export function publicationSource(
  item: RememberItem,
  hash: string,
  attribution: string,
): PublishedStatement | undefined {
  const source = item.statement;
  if (!source) {
    return undefined;
  }
  return {
    format: "knowledge-statement-v1",
    speaker: source.speaker,
    ...(source.saidAt ? { saidAt: source.saidAt } : {}),
    passageKey: statementPassageKey(hash, attribution, source.startLine, source.endLine),
  };
}

type Snapshot = Awaited<ReturnType<SampleVault["scan"]>>;
type Resolution = Pick<RememberResult, "subject" | "subjectId" | "candidates">;
/** One item's resolved subject plus, when it repeats saved knowledge, the claim it repeats. */
export type PlannedItem = Resolution & { duplicateOf?: string; sameAs?: number };
export type ClaimPayload = Omit<
  ClaimInput,
  "requestId" | "expectedVaultId" | "expectedOntologyFingerprint"
>;

const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v) => b.includes(v));

/** Preserve source precision and assertion scope instead of treating equal words as equal facts. */
const assertionKey = (
  metadata: Pick<
    Envelope,
    | "assertion_origin"
    | "occurred_at"
    | "due_at"
    | "valid_from"
    | "valid_until"
    | "expires_at"
    | "owner"
  >,
) =>
  JSON.stringify([
    metadata.assertion_origin ?? "source",
    metadata.occurred_at,
    metadata.due_at,
    metadata.valid_from,
    metadata.valid_until,
    metadata.expires_at,
    metadata.owner,
  ]);

/**
 * Resolve one item's subject. A named subject uses exact ID/title/alias
 * lookup and never guesses; an omitted one is inferred from the `about` hint,
 * then the claim text, only when it names exactly one entity page and no
 * competing name.
 */
function resolveSubject(data: Snapshot, item: RememberItem, withdrawn: Set<string>): Resolution {
  const subject = item.subject;
  if (!subject?.trim()) {
    if (item.infer_subject === false) {
      return { subject: "none" };
    }
    const hinted = item.about ? resolveHint(data, item.about, withdrawn) : undefined;
    const inferred = hinted?.id ? hinted : inferSubject(data, item.text, withdrawn);
    return inferred.id ? { subject: "inferred", subjectId: inferred.id } : { subject: "none" };
  }
  const found = exactLookup(data, { query: subject, kind: "page", limit: 10 }, withdrawn);
  if (found.outcome === "found") {
    return { subject: "attached", subjectId: found.hits[0]!.record.id };
  }
  if (found.outcome === "ambiguous") {
    return {
      subject: "ambiguous",
      candidates: found.hits.map((h) => ({ id: h.record.id, title: h.record.title })),
    };
  }
  return { subject: "missing" };
}

/**
 * Plan one remember call against the current authorized snapshot.
 * Each item gets a subject resolution and, when an active claim with the same
 * normalized text, kind, linked subjects and assertion metadata exists (or an earlier item
 * in this call says the same thing), a duplicate marker so nothing is rewritten.
 */
export function planRemember(
  data: Snapshot,
  active: LoadedRecord[],
  input: Pick<RememberInput, "items"> & Partial<Pick<RememberInput, "attribution" | "excerpt">>,
  withdrawn: Set<string>,
): PlannedItem[] {
  const claims = active.filter((r) => r.kind === "claim" && r.lifecycle === "active");
  const hash =
    input.excerpt && input.items.some((item) => item.statement) ? digest(input.excerpt) : undefined;
  const planned: PlannedItem[] = [];
  const keys: string[] = [];
  for (const item of input.items) {
    const resolution = resolveSubject(data, item, withdrawn);
    const entities = resolution.subjectId ? [resolution.subjectId] : [];
    const text = normalize(item.text);
    const assertion = assertionKey({ ...item, assertion_origin: item.origin ?? "source" });
    // Both saved and within-call duplicates must describe the same assertion.
    const source =
      hash && input.attribution ? publicationSource(item, hash, input.attribution) : undefined;
    const existing = claims.find((r) => {
      const saved = publishedStatement(r.metadata.source_quotation);
      if (saved || source) {
        return Boolean(
          saved &&
          source &&
          statementCitation(r.metadata, source.passageKey) &&
          saved.speaker === source.speaker &&
          saved.saidAt === source.saidAt &&
          saved.passageKey === source.passageKey,
        );
      }
      return (
        r.metadata.claim_kind === item.kind &&
        normalize(r.body) === text &&
        sameSet(r.metadata.entities ?? [], entities) &&
        assertionKey(r.metadata) === assertion
      );
    });
    // Exact repeat inside this call collapses to its first occurrence.
    const key = source?.passageKey ?? `${item.kind}\0${text}\0${entities.join(",")}\0${assertion}`,
      earlier = keys.indexOf(key);
    keys.push(key);
    planned.push({
      ...resolution,
      ...(existing ? { duplicateOf: existing.id } : earlier >= 0 ? { sameAs: earlier } : {}),
    });
  }
  return planned;
}

/** Shorten a long claim to a title at a word boundary. */
function title(text: string): string {
  const clean = text.trim().replace(/\s+/gu, " ");
  if (clean.length <= 200) {
    return clean;
  }
  const cut = truncateUtf16Safe(clean, 199),
    space = cut.lastIndexOf(" ");
  return `${(space > 100 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Build the claim one remembered item publishes, citing the retained excerpt.
 * An unmatched subject leaves the claim without entities; nothing is guessed. */
export function claimPayload(
  item: RememberItem,
  plan: PlannedItem,
  evidence: Evidence,
  attribution: string,
  excerpt?: string,
): ClaimPayload {
  const source = item.statement;
  let body = item.text;
  if (source) {
    const passage = excerpt
      ?.split("\n")
      .slice(source.startLine - 1, source.endLine)
      .join("\n");
    const words = passage && statementWords(source.speaker, passage);
    if (!words) {
      throw new Error("The selected turn does not match its retained speaker passage.");
    }
    body = statementBody(source, words);
  }
  const headline = title(item.text);
  const labeled = source ? `${statementLabel(source)}: ${headline}` : headline;
  return {
    title: labeled.length <= 200 ? labeled : headline,
    body,
    claim_kind: item.kind,
    assertion_origin: item.origin ?? "source",
    attribution,
    evidence: [
      item.statement
        ? { ...evidence, start_line: item.statement.startLine, end_line: item.statement.endLine }
        : evidence,
    ],
    ...(plan.subjectId ? { entities: [plan.subjectId] } : {}),
    ...(item.about ? { subject_hint: item.about.trim() } : {}),
    ...(item.occurred_at ? { occurred_at: item.occurred_at } : {}),
    ...(item.due_at ? { due_at: item.due_at } : {}),
    ...(item.valid_from ? { valid_from: item.valid_from } : {}),
    ...(item.expires_at ? { expires_at: item.expires_at } : {}),
  };
}
