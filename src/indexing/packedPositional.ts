/**
 * Packed positional postings: retained `(doc, tf, positions)` per
 * (field, term) in typed arrays carved from ONE `ArrayBuffer`, replacing the
 * retained `Map<number, number[]>` structure of `positionalIndex.ts`.
 *
 * Memory accounting (buffer bytes are exact; retained totals also keep the
 * vocab `termIndex` maps and `terms` arrays): the buffer costs
 * ~8 B/entry + 4 B/position — 13.08 B/entry at the bench corpus shape
 * (350 terms, mean df ≈ 2,300, where vocab overhead is negligible) but
 * 16 B/entry buffer-only at df=1, where true retained incremental cost is
 * ~98 B/entry (vs ~317 B/entry for the legacy Maps on the same shape).
 * Quote the buffer figure only with its df context.
 *
 * Layout per field (terms sorted lexicographically, documents ascending —
 * i.e. sorted-id ordinal order — within each term, positions ascending):
 *   termEntryOffset u32[T+1]  entry index where each term's entries start
 *   entryDocs       u32[E]    document ordinal per entry
 *   entryPosOffset  u32[E+1]  position index where each entry's positions
 *                             start; the sentinel at [E] is the total
 *   positions       u32[P]    token positions concatenated term-major
 * `tf(entry) = entryPosOffset[e+1] - entryPosOffset[e]`.
 *
 * Builders pre-size from source cardinalities and throw
 * `PackedStoreOverflowError` (via `packedStore`) before allocating when a
 * count, offset, or the total byte size exceeds its u32/limit bound. There
 * is no growth path: rebuild from the full source to change size. The
 * default packed-store cap (1 GiB) applies to `buildIndex`'s eager packed
 * build, so `buildIndex` itself hard-fails with that explicit error at
 * ≳65–80M entries (df-dependent) where the former lazy Map build would
 * have succeeded until first positional use — intended fail-loud
 * behavior, disclosed here and in the packed-store report. Builders
 * snapshot token streams at build time; later mutation of document token
 * arrays is not reflected (the legacy lazy build reflected mutations made
 * before first positional use).
 *
 * Term strings stay outside the buffer (vocab is cold metadata shared with
 * the lookup `Map`); only fixed-width posting columns are packed.
 *
 * `packedAsPositionalIndex` facade non-goals (documented limits, not
 * drop-in `Map` equivalence): not a `Map` (`instanceof` false, no
 * `set`/`delete`/`forEach` mutation surface), term iteration is sorted
 * (legacy Maps were insertion-ordered), `get(term)` returns a fresh
 * wrapper per call (identity unstable), `byDoc.get` returns a copy
 * (mutating a returned row never writes back — unlike legacy live rows),
 * and `structuredClone` of a built index is unsupported (layout closures
 * throw `DataCloneError`; a cloned facade loses its prototype methods).
 * Raw views (`packedPositionView`, `fields.*` typed arrays) are live and
 * writable trusted-internal surfaces: writing through them corrupts the
 * store by design of the shared buffer.
 */

import { ArtifactValidationError } from "../errors.js";
import {
  PHRASE_FIELDS,
  tokensOf,
  type PhraseField,
  type PositionalIndex,
} from "./positionalIndex.js";
import {
  PackedStoreOverflowError,
  PackedStoreValidationError,
  carvePackedStore,
  type PackedStoreLayout,
} from "./packedStore.js";
import type { IndexedDocument, SearchIndex } from "../types.js";

export type { PhraseField };

const U32_MAX = 0xffffffff;
const LEXICAL_FORMAT = "search-lexical-index";

export interface PackedFieldPostings {
  readonly field: PhraseField;
  /** Sorted surface terms. */
  readonly terms: readonly string[];
  readonly termIndex: ReadonlyMap<string, number>;
  readonly termEntryOffset: Uint32Array;
  readonly entryDocs: Uint32Array;
  readonly entryPosOffset: Uint32Array;
  readonly positions: Uint32Array;
  readonly entryCount: number;
  readonly positionCount: number;
}

export interface PackedPositionalIndex {
  readonly fields: Record<PhraseField, PackedFieldPostings>;
  readonly documentCount: number;
  readonly tokenCount: number;
  readonly entryCount: number;
  readonly positionCount: number;
  /** The single backing allocation shared by every field view. */
  readonly buffer: ArrayBuffer;
  readonly byteLength: number;
  readonly layout: PackedStoreLayout;
}

export interface PackedPositionalOptions {
  maxBytes?: number;
}

interface FieldPlan {
  terms: string[];
  df: number[];
  posCounts: number[];
}

function failLexical(message: string, field: string): never {
  throw new ArtifactValidationError(message, { format: LEXICAL_FORMAT, field });
}

function requireU32Count(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new PackedStoreOverflowError(`${label} ${value} exceeds the unsigned 32-bit offset range`, {
      requestedBytes: value,
    });
  }
}

/**
 * Exclusive prefix sums with the overflow check on the JS-number running
 * total BEFORE storing (storing first would wrap modulo 2^32 and defeat
 * the check). Exported for overflow unit tests and reuse by validation
 * passes that need per-document token offsets.
 */
export function prefixSums(counts: readonly number[]): Uint32Array {
  const out = new Uint32Array(counts.length + 1);
  let total = 0;
  for (let i = 0; i < counts.length; i++) {
    total += counts[i];
    requireU32Count(total, "packed offset");
    out[i + 1] = total;
  }
  return out;
}

function sectionName(field: PhraseField, column: string): string {
  return `${field}.${column}`;
}

/**
 * Carve one buffer for all three fields from per-field plans, then let
 * `fill` write entries/positions through the carved views.
 */
function assemblePackedIndex(
  plans: Record<PhraseField, FieldPlan>,
  documentCount: number,
  tokenCount: number,
  options: PackedPositionalOptions,
  fill: (
    views: Record<PhraseField, { entryDocs: Uint32Array; entryPosOffset: Uint32Array; positions: Uint32Array }>,
    cursors: Record<PhraseField, { entry: Uint32Array; pos: Uint32Array }>
  ) => void
): PackedPositionalIndex {
  const sections: Array<{ name: string; kind: "u32"; count: number }> = [];
  const termEntryOffsets: Record<PhraseField, Uint32Array> = {} as Record<PhraseField, Uint32Array>;
  const totals: Record<PhraseField, { entries: number; positions: number }> = {} as Record<
    PhraseField,
    { entries: number; positions: number }
  >;
  for (const field of PHRASE_FIELDS) {
    const plan = plans[field];
    const termEntryOffset = prefixSums(plan.df);
    prefixSums(plan.posCounts);
    const entries = termEntryOffset[plan.df.length];
    let positions = 0;
    for (const count of plan.posCounts) positions += count;
    requireU32Count(positions, `${field} position count`);
    termEntryOffsets[field] = termEntryOffset;
    totals[field] = { entries, positions };
    sections.push(
      { name: sectionName(field, "termEntryOffset"), kind: "u32", count: plan.terms.length + 1 },
      { name: sectionName(field, "entryDocs"), kind: "u32", count: entries },
      { name: sectionName(field, "entryPosOffset"), kind: "u32", count: entries + 1 },
      { name: sectionName(field, "positions"), kind: "u32", count: positions }
    );
  }
  const layout = carvePackedStore(sections, { maxBytes: options.maxBytes });
  const views: Record<
    PhraseField,
    { entryDocs: Uint32Array; entryPosOffset: Uint32Array; positions: Uint32Array }
  > = {} as Record<PhraseField, { entryDocs: Uint32Array; entryPosOffset: Uint32Array; positions: Uint32Array }>;
  const cursors: Record<PhraseField, { entry: Uint32Array; pos: Uint32Array }> = {} as Record<
    PhraseField,
    { entry: Uint32Array; pos: Uint32Array }
  >;
  const fields: Record<PhraseField, PackedFieldPostings> = {} as Record<PhraseField, PackedFieldPostings>;
  let entryCount = 0;
  let positionCount = 0;
  for (const field of PHRASE_FIELDS) {
    const plan = plans[field];
    const termEntryOffset = layout.u32(sectionName(field, "termEntryOffset"));
    termEntryOffset.set(termEntryOffsets[field]);
    const entryDocs = layout.u32(sectionName(field, "entryDocs"));
    const entryPosOffset = layout.u32(sectionName(field, "entryPosOffset"));
    const positions = layout.u32(sectionName(field, "positions"));
    views[field] = { entryDocs, entryPosOffset, positions };
    cursors[field] = { entry: termEntryOffset.slice(0, plan.terms.length), pos: prefixSums(plan.posCounts).slice(0, plan.terms.length) };
    entryCount += totals[field].entries;
    positionCount += totals[field].positions;
    const termIndex = new Map<string, number>();
    for (let i = 0; i < plan.terms.length; i++) termIndex.set(plan.terms[i], i);
    fields[field] = Object.freeze({
      field,
      terms: Object.freeze([...plan.terms]),
      termIndex,
      termEntryOffset,
      entryDocs,
      entryPosOffset,
      positions,
      entryCount: totals[field].entries,
      positionCount: totals[field].positions,
    });
  }
  fill(views, cursors);
  for (const field of PHRASE_FIELDS) {
    views[field].entryPosOffset[totals[field].entries] = totals[field].positions;
  }
  return Object.freeze({
    fields,
    documentCount,
    tokenCount,
    entryCount,
    positionCount,
    buffer: layout.buffer,
    byteLength: layout.byteLength,
    layout,
  });
}

function groupDocTokens(tokens: ArrayLike<string>): Map<string, number[]> {
  const grouped = new Map<string, number[]>();
  for (let p = 0; p < tokens.length; p++) {
    const term = tokens[p];
    if (!term) continue;
    const row = grouped.get(term);
    if (row) row.push(p);
    else grouped.set(term, [p]);
  }
  return grouped;
}

/**
 * Build packed postings from analyzed documents in ordinal order (the order
 * `buildIndex` produces: duplicate ids collapsed last-wins, sorted by id).
 * Ordinal `d` is the array index, exactly as `buildPositionalIndex` assigns
 * it. Only the current document's term groups are held transiently.
 */
export function buildPackedPositionalFromDocuments(
  documents: readonly IndexedDocument[],
  options: PackedPositionalOptions = {}
): PackedPositionalIndex {
  requireU32Count(documents.length, "document count");
  const plans = {} as Record<PhraseField, FieldPlan>;
  let tokenCount = 0;
  for (const field of PHRASE_FIELDS) {
    const stats = new Map<string, { df: number; pos: number }>();
    for (let d = 0; d < documents.length; d++) {
      const tokens = tokensOf(documents[d], field);
      tokenCount += tokens.length;
      for (const [term, rows] of groupDocTokens(tokens)) {
        const stat = stats.get(term);
        if (stat) {
          stat.df += 1;
          stat.pos += rows.length;
        } else {
          stats.set(term, { df: 1, pos: rows.length });
        }
      }
    }
    const terms = [...stats.keys()].sort();
    const df: number[] = [];
    const posCounts: number[] = [];
    for (const term of terms) {
      const stat = stats.get(term) as { df: number; pos: number };
      df.push(stat.df);
      posCounts.push(stat.pos);
    }
    plans[field] = { terms, df, posCounts };
  }
  const termIndexes = {} as Record<PhraseField, Map<string, number>>;
  for (const field of PHRASE_FIELDS) {
    termIndexes[field] = new Map(plans[field].terms.map((term, i) => [term, i]));
  }
  return assemblePackedIndex(plans, documents.length, tokenCount, options, (views, cursors) => {
    for (let d = 0; d < documents.length; d++) {
      for (const field of PHRASE_FIELDS) {
        const packedField = views[field];
        const cursor = cursors[field];
        const termIndexOf = termIndexes[field];
        for (const [term, rows] of groupDocTokens(tokensOf(documents[d], field))) {
          const t = termIndexOf.get(term) as number;
          const e = cursor.entry[t]++;
          packedField.entryDocs[e] = d;
          packedField.entryPosOffset[e] = cursor.pos[t];
          packedField.positions.set(rows, cursor.pos[t]);
          cursor.pos[t] += rows.length;
        }
      }
    }
  });
}

/**
 * Build packed postings from a retained `Map` positional index (conversion
 * path: build Maps at compile time, pack once, drop the Maps). Documents
 * and positions are sorted ascending so the packed form is canonical
 * regardless of Map insertion order (a malformed row's order is thus
 * canonicalized, duplicates preserved). Rows are nonetheless range-checked
 * fail-loud (`PackedStoreValidationError`): non-integer/out-of-u32 docs or
 * positions and structurally missing posting rows never reach the typed
 * arrays, where they would silently wrap.
 */
export function buildPackedPositionalFromPositionalIndex(
  index: PositionalIndex,
  options: PackedPositionalOptions = {}
): PackedPositionalIndex {
  const plans = {} as Record<PhraseField, FieldPlan>;
  const sortedEntries: Record<
    PhraseField,
    Array<{ term: string; docs: number[]; rows: number[][] }>
  > = {} as Record<PhraseField, Array<{ term: string; docs: number[]; rows: number[][] }>>;
  for (const field of PHRASE_FIELDS) {
    const termsMap = index.fields[field].terms;
    const terms = [...termsMap.keys()].sort();
    const df: number[] = [];
    const posCounts: number[] = [];
    const entries: Array<{ term: string; docs: number[]; rows: number[][] }> = [];
    for (const term of terms) {
      const termPostings = termsMap.get(term) as { byDoc?: Map<number, number[]> } | undefined;
      const byDoc = termPostings?.byDoc;
      if (!(byDoc instanceof Map)) {
        throw new PackedStoreValidationError(
          `positional index term ${JSON.stringify(term)} (${field}) must carry a byDoc Map`
        );
      }
      const docs = [...byDoc.keys()].sort((a, b) => a - b);
      const rows: number[][] = [];
      let pos = 0;
      for (const doc of docs) {
        if (!Number.isInteger(doc) || doc < 0 || doc > U32_MAX) {
          throw new PackedStoreValidationError(
            `positional index doc ${String(doc)} for term ${JSON.stringify(term)} (${field}) is not an unsigned 32-bit integer`
          );
        }
        const rawRow = byDoc.get(doc) as number[] | undefined;
        if (!Array.isArray(rawRow)) {
          throw new PackedStoreValidationError(
            `positional index row for term ${JSON.stringify(term)} doc ${doc} (${field}) must be an array`
          );
        }
        for (const position of rawRow) {
          if (!Number.isInteger(position) || position < 0 || position > U32_MAX) {
            throw new PackedStoreValidationError(
              `positional index position ${String(position)} for term ${JSON.stringify(term)} (${field}) is not an unsigned 32-bit integer`
            );
          }
        }
        const row = [...rawRow].sort((a, b) => a - b);
        rows.push(row);
        pos += row.length;
      }
      df.push(docs.length);
      posCounts.push(pos);
      entries.push({ term, docs, rows });
    }
    plans[field] = { terms, df, posCounts };
    sortedEntries[field] = entries;
  }
  return assemblePackedIndex(plans, index.documentCount, index.tokenCount, options, (views, cursors) => {
    for (const field of PHRASE_FIELDS) {
      const packedField = views[field];
      const cursor = cursors[field];
      for (let t = 0; t < sortedEntries[field].length; t++) {
        const { docs, rows } = sortedEntries[field][t];
        for (let i = 0; i < docs.length; i++) {
          const e = cursor.entry[t]++;
          packedField.entryDocs[e] = docs[i];
          packedField.entryPosOffset[e] = cursor.pos[t];
          packedField.positions.set(rows[i], cursor.pos[t]);
          cursor.pos[t] += rows[i].length;
        }
      }
    }
  });
}

export interface LexicalPackedTermInput {
  term: string;
  lemma?: string;
  title: ArrayLike<number>;
  body: ArrayLike<number>;
}

export interface LexicalPackedInput {
  documentCount: number;
  titleLengths: ArrayLike<number>;
  bodyLengths: ArrayLike<number>;
  terms: readonly LexicalPackedTermInput[];
}

function validateFlatPostings(
  flat: ArrayLike<number>,
  field: "title" | "body",
  termIndex: number,
  term: string,
  documentCount: number,
  fieldLengths: ArrayLike<number>,
  coverage?: { stamps: Uint32Array; offsets: Uint32Array; stamp: number }
): { df: number; pos: number } {
  const fieldName = `data.terms[${termIndex}]${field === "title" ? "[2]" : "[3]"}`;
  let cursor = 0;
  let previousDoc = -1;
  let df = 0;
  let pos = 0;
  while (cursor < flat.length) {
    if (cursor + 2 > flat.length) {
      failLexical(`Truncated posting header for ${JSON.stringify(term)} in ${field}`, fieldName);
    }
    const doc = flat[cursor++];
    const tf = flat[cursor++];
    if (!Number.isInteger(doc) || doc < 0 || doc >= documentCount || doc <= previousDoc) {
      failLexical(`Invalid document ordinal ${doc} in postings for ${JSON.stringify(term)} (${field})`, fieldName);
    }
    if (!Number.isInteger(tf) || tf < 1 || cursor + tf > flat.length) {
      failLexical(`Invalid position count ${tf} in postings for ${JSON.stringify(term)} (${field})`, fieldName);
    }
    const limit = fieldLengths[doc];
    if (!Number.isInteger(limit) || limit < 0) {
      failLexical(`Missing field length for document ${doc} in postings for ${JSON.stringify(term)}`, fieldName);
    }
    let previousPosition = -1;
    for (let i = 0; i < tf; i++) {
      const position = flat[cursor++];
      if (!Number.isInteger(position) || position <= previousPosition || position >= limit) {
        failLexical(`Invalid token position ${position} in postings for ${JSON.stringify(term)} (${field})`, fieldName);
      }
      if (coverage) {
        const slot = coverage.offsets[doc] + position;
        if (coverage.stamps[slot] !== 0) {
          failLexical(`Overlapping token positions in postings for ${JSON.stringify(term)} (${field})`, fieldName);
        }
        coverage.stamps[slot] = coverage.stamp;
      }
      previousPosition = position;
    }
    previousDoc = doc;
    df += 1;
    pos += tf;
  }
  return { df, pos };
}

/**
 * Build packed title/body postings from lexical-index term rows (flat
 * `[doc, tf, ...positions]` postings, schema v1). Re-validates term
 * order/uniqueness, per-term posting monotonicity and bounds, cross-term
 * position overlap, and full token coverage (transient u32 stamp arrays,
 * O(total tokens)) — failing with `ArtifactValidationError`. This is NOT
 * a `parsePayload` replacement (extensions, stats, and document-tuple
 * tail fields are not validated here) and the builder currently has no
 * production caller: do not wire it into the payload path without
 * `parsePayload` + `compactStoreFromPayload` validation upstream.
 * Per-field term lists contain only terms with df > 0 in that field,
 * matching the documents builder. The summary field has no
 * lexical-artifact postings and is built empty — hydrate it from caller
 * documents (`buildPackedPositionalFromDocuments`) when needed.
 */
export function buildPackedPositionalFromLexicalTerms(
  input: LexicalPackedInput,
  options: PackedPositionalOptions = {}
): PackedPositionalIndex {
  if (!Number.isInteger(input?.documentCount) || input.documentCount < 0) {
    failLexical("documentCount must be a non-negative integer", "corpus.documentCount");
  }
  if (input.titleLengths.length !== input.documentCount || input.bodyLengths.length !== input.documentCount) {
    failLexical("titleLengths/bodyLengths must cover every document ordinal", "data.documents");
  }
  if (!Array.isArray(input.terms)) failLexical("terms must be an array", "data.terms");
  const plans: Record<PhraseField, FieldPlan> = {
    title: { terms: [], df: [], posCounts: [] },
    summary: { terms: [], df: [], posCounts: [] },
    body: { terms: [], df: [], posCounts: [] },
  };
  const titleLengths: number[] = [];
  const bodyLengths: number[] = [];
  let tokenCount = 0;
  for (let d = 0; d < input.documentCount; d++) {
    const titleLength = input.titleLengths[d];
    const bodyLength = input.bodyLengths[d];
    if (!Number.isInteger(titleLength) || titleLength < 0) {
      failLexical(`data.documents[${d}][1] must be a token length`, `data.documents[${d}][1]`);
    }
    if (!Number.isInteger(bodyLength) || bodyLength < 0) {
      failLexical(`data.documents[${d}][2] must be a token length`, `data.documents[${d}][2]`);
    }
    titleLengths.push(titleLength);
    bodyLengths.push(bodyLength);
    tokenCount += titleLength + bodyLength;
    if (tokenCount > U32_MAX) {
      throw new PackedStoreOverflowError(`token count ${tokenCount} exceeds the unsigned 32-bit range`, {
        requestedBytes: tokenCount,
      });
    }
  }
  const titleOffsets = prefixSums(titleLengths);
  const bodyOffsets = prefixSums(bodyLengths);
  const titleTotal = titleOffsets[titleOffsets.length - 1];
  const bodyTotal = bodyOffsets[bodyOffsets.length - 1];
  if (titleTotal > 0x7fffffff || bodyTotal > 0x7fffffff) {
    throw new PackedStoreOverflowError("lexical validation stamp arrays exceed the typed-array length bound", {
      requestedBytes: Math.max(titleTotal, bodyTotal),
    });
  }
  const titleStamps = new Uint32Array(titleTotal);
  const bodyStamps = new Uint32Array(bodyTotal);
  const titleRows: number[] = [];
  const bodyRows: number[] = [];
  for (let i = 0; i < input.terms.length; i++) {
    const row = input.terms[i];
    if (!row || typeof row.term !== "string" || !row.term) {
      failLexical(`data.terms[${i}][0] must be a non-empty term`, `data.terms[${i}][0]`);
    }
    if (i > 0 && !(input.terms[i - 1].term < row.term)) {
      failLexical("Lexical index terms must be unique and sorted", "data.terms");
    }
    const title = validateFlatPostings(row.title, "title", i, row.term, input.documentCount, titleLengths, {
      stamps: titleStamps,
      offsets: titleOffsets,
      stamp: i + 1,
    });
    const body = validateFlatPostings(row.body, "body", i, row.term, input.documentCount, bodyLengths, {
      stamps: bodyStamps,
      offsets: bodyOffsets,
      stamp: i + 1,
    });
    if (title.df > 0) {
      plans.title.terms.push(row.term);
      plans.title.df.push(title.df);
      plans.title.posCounts.push(title.pos);
      titleRows.push(i);
    }
    if (body.df > 0) {
      plans.body.terms.push(row.term);
      plans.body.df.push(body.df);
      plans.body.posCounts.push(body.pos);
      bodyRows.push(i);
    }
  }
  for (let slot = 0; slot < titleStamps.length; slot++) {
    if (titleStamps[slot] === 0) failLexical("Posting positions do not cover data.documents.titleTokens", "data.documents");
  }
  for (let slot = 0; slot < bodyStamps.length; slot++) {
    if (bodyStamps[slot] === 0) failLexical("Posting positions do not cover data.documents.bodyTokens", "data.documents");
  }
  return assemblePackedIndex(plans, input.documentCount, tokenCount, options, (views, cursors) => {
    for (const field of ["title", "body"] as const) {
      const packedField = views[field];
      const cursor = cursors[field];
      const rows = field === "title" ? titleRows : bodyRows;
      for (let t = 0; t < rows.length; t++) {
        const flat = field === "title" ? input.terms[rows[t]].title : input.terms[rows[t]].body;
        let at = 0;
        while (at < flat.length) {
          const doc = flat[at++];
          const tf = flat[at++];
          const e = cursor.entry[t]++;
          packedField.entryDocs[e] = doc;
          packedField.entryPosOffset[e] = cursor.pos[t];
          for (let i = 0; i < tf; i++) packedField.positions[cursor.pos[t] + i] = flat[at++];
          cursor.pos[t] += tf;
        }
      }
    }
  });
}

/**
 * Adapter for a parsed schema-v1 lexical payload (`data`): document tuples
 * `[id, titleLength, bodyLength, ...]` and term tuples
 * `[term, lemma, titleFlat, bodyFlat]`. Tuple shapes, unique/sorted
 * document ids, and (via the terms builder) posting overlap/coverage are
 * validated with `ArtifactValidationError`. This is deliberately NOT
 * `parsePayload`-equivalent validation (extensions, stats, and
 * document-tuple tail fields are unchecked) and the adapter is unwired:
 * TODO — do not wire into the payload path without `parsePayload` +
 * `compactStoreFromPayload` validation upstream first.
 */
export function buildPackedPositionalFromLexicalPayload(
  payload: { documents: readonly unknown[]; terms: readonly unknown[] },
  options: PackedPositionalOptions = {}
): PackedPositionalIndex {
  if (!Array.isArray(payload?.documents) || !Array.isArray(payload?.terms)) {
    failLexical("Lexical index payload requires documents and terms arrays", "data");
  }
  const titleLengths: number[] = [];
  const bodyLengths: number[] = [];
  let previousId = "";
  for (let i = 0; i < payload.documents.length; i++) {
    const row = payload.documents[i];
    if (!Array.isArray(row) || row.length !== 7) {
      failLexical(`data.documents[${i}] must be a 7-value document tuple`, `data.documents[${i}]`);
    }
    const [id, titleLength, bodyLength] = row;
    if (typeof id !== "string" || !id) failLexical(`data.documents[${i}][0] must be a non-empty id`, `data.documents[${i}][0]`);
    if (i > 0 && !(previousId < id)) {
      failLexical("Lexical index documents must have unique, sorted ids", "data.documents");
    }
    previousId = id;
    if (!Number.isInteger(titleLength) || (titleLength as number) < 0) {
      failLexical(`data.documents[${i}][1] must be a token length`, `data.documents[${i}][1]`);
    }
    if (!Number.isInteger(bodyLength) || (bodyLength as number) < 0) {
      failLexical(`data.documents[${i}][2] must be a token length`, `data.documents[${i}][2]`);
    }
    titleLengths.push(titleLength as number);
    bodyLengths.push(bodyLength as number);
  }
  const terms: LexicalPackedTermInput[] = [];
  for (let i = 0; i < payload.terms.length; i++) {
    const row = payload.terms[i];
    if (!Array.isArray(row) || row.length !== 4) {
      failLexical(`data.terms[${i}] must be a 4-value term tuple`, `data.terms[${i}]`);
    }
    const [term, lemma, title, body] = row;
    if (typeof term !== "string" || !term) failLexical(`data.terms[${i}][0] must be a non-empty term`, `data.terms[${i}][0]`);
    if (typeof lemma !== "string" || !lemma) failLexical(`data.terms[${i}][1] must be a non-empty lemma`, `data.terms[${i}][1]`);
    if (!Array.isArray(title) || title.some((n) => !Number.isInteger(n) || (n as number) < 0)) {
      failLexical(`data.terms[${i}][2] must be non-negative integers`, `data.terms[${i}][2]`);
    }
    if (!Array.isArray(body) || body.some((n) => !Number.isInteger(n) || (n as number) < 0)) {
      failLexical(`data.terms[${i}][3] must be non-negative integers`, `data.terms[${i}][3]`);
    }
    terms.push({ term, lemma, title: title as number[], body: body as number[] });
  }
  return buildPackedPositionalFromLexicalTerms(
    { documentCount: payload.documents.length, titleLengths, bodyLengths, terms },
    options
  );
}

export function packedTermIndex(packed: PackedPositionalIndex, field: PhraseField, term: string): number {
  return packed.fields[field].termIndex.get(term) ?? -1;
}

export function packedDf(packed: PackedPositionalIndex, field: PhraseField, term: string): number {
  const postings = packed.fields[field];
  const t = postings.termIndex.get(term);
  if (t === undefined) return 0;
  return postings.termEntryOffset[t + 1] - postings.termEntryOffset[t];
}

function findEntry(postings: PackedFieldPostings, termIndex: number, doc: number): number {
  const start = postings.termEntryOffset[termIndex];
  const end = postings.termEntryOffset[termIndex + 1];
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (postings.entryDocs[mid] < doc) lo = mid + 1;
    else hi = mid;
  }
  return lo < end && postings.entryDocs[lo] === doc ? lo : -1;
}

/** Zero-copy view of one (term, doc) positions segment. Treat as read-only. */
export function packedPositionView(
  packed: PackedPositionalIndex,
  field: PhraseField,
  term: string,
  doc: number
): Uint32Array | undefined {
  const postings = packed.fields[field];
  const t = postings.termIndex.get(term);
  if (t === undefined) return undefined;
  const e = findEntry(postings, t, doc);
  if (e < 0) return undefined;
  return postings.positions.subarray(postings.entryPosOffset[e], postings.entryPosOffset[e + 1]);
}

/** Copy of one (term, doc) positions row, matching `Map` row semantics. */
export function packedPositions(
  packed: PackedPositionalIndex,
  field: PhraseField,
  term: string,
  doc: number
): number[] | undefined {
  const view = packedPositionView(packed, field, term, doc);
  return view === undefined ? undefined : Array.from(view);
}

export function packedHasPosition(
  packed: PackedPositionalIndex,
  field: PhraseField,
  term: string,
  doc: number,
  position: number
): boolean {
  const view = packedPositionView(packed, field, term, doc);
  if (!view) return false;
  let lo = 0;
  let hi = view.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (view[mid] < position) lo = mid + 1;
    else hi = mid;
  }
  return lo < view.length && view[lo] === position;
}

/** Zero-copy view of one term's document ordinals, ascending. Read-only. */
export function packedDocView(
  packed: PackedPositionalIndex,
  field: PhraseField,
  term: string
): Uint32Array | undefined {
  const postings = packed.fields[field];
  const t = postings.termIndex.get(term);
  if (t === undefined) return undefined;
  return postings.entryDocs.subarray(postings.termEntryOffset[t], postings.termEntryOffset[t + 1]);
}

export function* packedDocIds(
  packed: PackedPositionalIndex,
  field: PhraseField,
  term: string
): Generator<number> {
  const view = packedDocView(packed, field, term);
  if (!view) return;
  for (let i = 0; i < view.length; i++) yield view[i];
}

/** Retained postings bytes (the single buffer) per (term, doc) entry. */
export function packedBytesPerEntry(packed: PackedPositionalIndex): number {
  return packed.entryCount === 0 ? 0 : packed.byteLength / packed.entryCount;
}

class PackedByDocFacade {
  constructor(
    private readonly postings: PackedFieldPostings,
    private readonly termIndex: number
  ) {}

  get size(): number {
    return this.postings.termEntryOffset[this.termIndex + 1] - this.postings.termEntryOffset[this.termIndex];
  }

  get(doc: number): number[] | undefined {
    const e = findEntry(this.postings, this.termIndex, doc);
    if (e < 0) return undefined;
    return Array.from(
      this.postings.positions.subarray(this.postings.entryPosOffset[e], this.postings.entryPosOffset[e + 1])
    );
  }

  has(doc: number): boolean {
    return findEntry(this.postings, this.termIndex, doc) >= 0;
  }

  *keys(): Generator<number> {
    const start = this.postings.termEntryOffset[this.termIndex];
    const end = this.postings.termEntryOffset[this.termIndex + 1];
    for (let e = start; e < end; e++) yield this.postings.entryDocs[e];
  }

  *values(): Generator<number[]> {
    const start = this.postings.termEntryOffset[this.termIndex];
    const end = this.postings.termEntryOffset[this.termIndex + 1];
    for (let e = start; e < end; e++) {
      yield Array.from(
        this.postings.positions.subarray(this.postings.entryPosOffset[e], this.postings.entryPosOffset[e + 1])
      );
    }
  }

  *entries(): Generator<[number, number[]]> {
    const start = this.postings.termEntryOffset[this.termIndex];
    const end = this.postings.termEntryOffset[this.termIndex + 1];
    for (let e = start; e < end; e++) {
      yield [
        this.postings.entryDocs[e],
        Array.from(
          this.postings.positions.subarray(this.postings.entryPosOffset[e], this.postings.entryPosOffset[e + 1])
        ),
      ];
    }
  }

  [Symbol.iterator](): Generator<[number, number[]]> {
    return this.entries();
  }
}

class PackedTermsFacade {
  constructor(private readonly postings: PackedFieldPostings) {}

  get size(): number {
    return this.postings.terms.length;
  }

  get(term: string): { byDoc: PackedByDocFacade } | undefined {
    const t = this.postings.termIndex.get(term);
    if (t === undefined) return undefined;
    return { byDoc: new PackedByDocFacade(this.postings, t) };
  }

  has(term: string): boolean {
    return this.postings.termIndex.has(term);
  }

  keys(): IterableIterator<string> {
    return this.postings.terms[Symbol.iterator]();
  }

  *values(): Generator<{ byDoc: PackedByDocFacade }> {
    for (let t = 0; t < this.postings.terms.length; t++) {
      yield { byDoc: new PackedByDocFacade(this.postings, t) };
    }
  }

  *entries(): Generator<[string, { byDoc: PackedByDocFacade }]> {
    for (let t = 0; t < this.postings.terms.length; t++) {
      yield [this.postings.terms[t], { byDoc: new PackedByDocFacade(this.postings, t) }];
    }
  }

  [Symbol.iterator](): Generator<[string, { byDoc: PackedByDocFacade }]> {
    return this.entries();
  }
}

/**
 * Duck-typed `PositionalIndex` over packed storage. `get`/`values`/`entries`
 * materialize only the single requested row; nothing per-entry is retained.
 * This lets existing consumers (`retrieval/positionalQueries.ts`,
 * `ranking/evidence/*`) run unchanged on packed storage. It is NOT a real
 * `Map` — see the module header for the documented non-goals
 * (structuredClone, copy-not-live rows, sorted term iteration).
 */
export function packedAsPositionalIndex(packed: PackedPositionalIndex): PositionalIndex {
  const fields = {} as PositionalIndex["fields"];
  for (const field of PHRASE_FIELDS) {
    fields[field] = {
      terms: new PackedTermsFacade(packed.fields[field]) as unknown as Map<
        string,
        { byDoc: Map<number, number[]> }
      >,
    };
  }
  return {
    fields,
    documentCount: packed.documentCount,
    tokenCount: packed.tokenCount,
  };
}

/** Lazy packed index attached to a `SearchIndex`, mirroring `positionalIndexOf`. */
export function packedPositionalOf(index: SearchIndex): PackedPositionalIndex {
  const holder = index as SearchIndex & { packedPositional?: PackedPositionalIndex };
  if (holder.packedPositional) return holder.packedPositional;
  const built = buildPackedPositionalFromDocuments(index.documents);
  holder.packedPositional = built;
  return built;
}

export { PackedStoreOverflowError, PackedStoreValidationError };
