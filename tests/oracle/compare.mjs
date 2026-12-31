/**
 * Canonical result-row comparison for lane differentials.
 *
 * Compares complete public rows: id, title, rank, score at 6-decimal
 * precision, relevanceKind, directClass, and the full relationship
 * payload on both `results` and `related`. With explain rows it also
 * compares features (stable-key-order), retrievalSources, and the
 * constraint ids. Score equality is string equality of toFixed(6):
 * production decorates score as Number(scoreFeatures(f).toFixed(6)),
 * so any drift beyond the 6th decimal is a real divergence.
 */

export function fmt6(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n.toFixed(6) : String(value);
}

export function score6(value) {
  return Number(fmt6(value));
}

/** JSON with recursively sorted object keys. Arrays keep order (order is semantic). */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function canonicalRelationship(rel, depth = 0, seen = new Set()) {
  if (rel == null) return null;
  if (depth > 4 || seen.has(rel)) return "[truncated]";
  seen.add(rel);
  return {
    sourceId: rel.sourceId ?? null,
    sourceTitle: rel.sourceTitle ?? null,
    type: rel.type ?? null,
    strength: rel.strength == null ? null : Number(rel.strength),
    provenance: rel.provenance ?? null,
    rank: rel.rank ?? null,
    sources: Array.isArray(rel.sources)
      ? rel.sources.map((s) => canonicalRelationship(s, depth + 1, seen))
      : null,
  };
}

export function canonicalRow(row, { explain = false } = {}) {
  const out = {
    id: row.id,
    title: row.title,
    rank: row.rank,
    score: fmt6(row.score),
    relevanceKind: row.relevanceKind,
    directClass: row.directClass ?? null,
    relationship: canonicalRelationship(row.relationship),
  };
  if (explain) {
    out.retrievalSources = [...(row.retrievalSources || [])];
    out.features = row.features ? stableStringify(row.features) : null;
    out.constraintIds = Array.isArray(row.constraints)
      ? row.constraints.map((c) => c?.id ?? null)
      : null;
  }
  return out;
}

export function canonicalRows(rows, opts) {
  return (rows || []).map((row) => canonicalRow(row, opts));
}

export function canonicalSearchOutput(output, opts) {
  return {
    results: canonicalRows(output?.results, opts),
    related: canonicalRows(output?.related, opts),
  };
}

function firstRowMismatch(actual, expected) {
  const fields = [...new Set([...Object.keys(actual), ...Object.keys(expected)])];
  for (const field of fields) {
    const a = stableStringify(actual[field] ?? null);
    const e = stableStringify(expected[field] ?? null);
    if (a !== e) return { field, actual: actual[field] ?? null, expected: expected[field] ?? null };
  }
  return null;
}

/**
 * Diff two canonical row lists. Returns { equal, lengths, firstMismatch }
 * where firstMismatch = { section, index, field, actual, expected }.
 */
export function diffCanonicalRows(actualRows, expectedRows, section = "results") {
  const a = actualRows || [];
  const e = expectedRows || [];
  if (a.length !== e.length) {
    return {
      equal: false,
      lengths: { actual: a.length, expected: e.length },
      firstMismatch: { section, index: Math.min(a.length, e.length), field: "length", actual: a.length, expected: e.length },
    };
  }
  for (let i = 0; i < a.length; i++) {
    const m = firstRowMismatch(a[i], e[i]);
    if (m) return { equal: false, lengths: { actual: a.length, expected: e.length }, firstMismatch: { section, index: i, ...m } };
  }
  return { equal: true, lengths: { actual: a.length, expected: e.length }, firstMismatch: null };
}

export function diffSearchOutputs(actual, expected, opts) {
  const a = canonicalSearchOutput(actual, opts);
  const e = canonicalSearchOutput(expected, opts);
  const results = diffCanonicalRows(a.results, e.results, "results");
  if (!results.equal) return results;
  return diffCanonicalRows(a.related, e.related, "related");
}

/** Throws with a compact, copy-pasteable divergence report. */
export function assertRowsEqual(actual, expected, label, opts) {
  const diff = diffSearchOutputs(actual, expected, opts);
  if (!diff.equal) {
    throw new Error(
      `row mismatch [${label}] ${diff.firstMismatch?.section}#${diff.firstMismatch?.index} ` +
        `field=${diff.firstMismatch?.field} actual=${JSON.stringify(diff.firstMismatch?.actual)?.slice(0, 400)} ` +
        `expected=${JSON.stringify(diff.firstMismatch?.expected)?.slice(0, 400)} lengths=${JSON.stringify(diff.lengths)}`,
    );
  }
  return diff;
}
