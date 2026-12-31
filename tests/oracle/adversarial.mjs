/**
 * Adversarial case builders: corrupt artifacts, duplicate ids,
 * relationship cycles, ties, deep ranks, ambiguous prefixes.
 * Each builder returns fresh objects so cases cannot mutate each other.
 */

export function corruptLexicalCases(validArtifact) {
  const withoutVersion = { ...validArtifact };
  delete withoutVersion.version;
  const withoutFormat = { ...validArtifact };
  delete withoutFormat.format;
  return [
    { label: "null", artifact: null, errorName: "ArtifactValidationError" },
    { label: "string", artifact: "not-an-artifact", errorName: "ArtifactValidationError" },
    { label: "array", artifact: [1, 2, 3], errorName: "ArtifactValidationError" },
    { label: "wrong-format", artifact: { ...validArtifact, format: "search-nope" }, errorName: "ArtifactValidationError" },
    { label: "missing-format", artifact: withoutFormat, errorName: "ArtifactValidationError" },
    { label: "missing-version", artifact: withoutVersion, errorName: "ArtifactValidationError" },
    { label: "future-version", artifact: { ...validArtifact, version: 2 }, errorName: "ArtifactVersionError" },
    { label: "version-zero", artifact: { ...validArtifact, version: 0 }, errorName: "ArtifactVersionError" },
    { label: "version-string-2", artifact: { ...validArtifact, version: "2" }, errorName: "ArtifactVersionError" },
    { label: "tampered-integrity", artifact: { ...validArtifact, integrity: "deadbeef" }, errorName: "ArtifactValidationError" },
    { label: "tampered-fingerprint", artifact: { ...validArtifact, corpus: { ...validArtifact.corpus, fingerprint: "deadbeef" } }, errorName: "ArtifactValidationError" },
    { label: "wrong-doccount", artifact: { ...validArtifact, corpus: { ...validArtifact.corpus, documentCount: validArtifact.corpus.documentCount + 999 } }, errorName: "ArtifactValidationError" },
    { label: "legacy-format-ok", artifact: { ...validArtifact, format: "search-v2-lexical-index" }, errorName: null },
  ];
}

export function corruptRelationshipCases() {
  return [
    { label: "wrong-format", artifact: { format: "nope", version: 1, relationships: {} }, errorName: "ArtifactValidationError" },
    { label: "missing-format", artifact: { version: 1, relationships: {} }, errorName: "ArtifactValidationError" },
    { label: "missing-version", artifact: { format: "search-relationships", relationships: {} }, errorName: "ArtifactValidationError" },
    { label: "future-version", artifact: { format: "search-relationships", version: 2, relationships: {} }, errorName: "ArtifactVersionError" },
    { label: "version-zero", artifact: { format: "search-relationships", version: 0, relationships: {} }, errorName: "ArtifactVersionError" },
    { label: "string", artifact: "nope", errorName: "ArtifactValidationError" },
    { label: "array", artifact: [], errorName: "ArtifactValidationError" },
  ];
}

export function duplicateIdCorpus() {
  return [
    { id: "dup-x", title: "First Duplicate Title", body: "alpha first body" },
    { id: "dup-y", title: "Other Document", body: "beta body" },
    { id: "dup-x", title: "Second Duplicate Title", body: "gamma second body" },
  ];
}

export function cycleRelationships() {
  return {
    format: "search-relationships",
    version: 1,
    relationships: {
      a: [{ target: "b", type: "related", strength: 0.9, provenance: "oracle-cycle" }],
      b: [{ target: "a", type: "related", strength: 0.9, provenance: "oracle-cycle" }],
      c: [{ target: "c", type: "related", strength: 1, provenance: "oracle-self-loop" }],
      missing: [{ target: "also-missing", type: "related", strength: 0.5, provenance: "oracle-dangling" }],
    },
  };
}

export function cycleCorpus() {
  return [
    { id: "a", title: "TLS Guide", body: "transport layer security handshake" },
    { id: "b", title: "VPN Settings", body: "virtual private network" },
    { id: "c", title: "Certificate Notes", body: "certificate pinning" },
  ];
}

/** Many documents with identical query-facing features (same signature). */
export function deepRankCorpus(count = 60) {
  const docs = [];
  for (let i = 0; i < count; i++) {
    docs.push({
      id: `deep-${String(i).padStart(3, "0")}`,
      title: "Deep Rank Topic",
      body: `deep rank topic evidence filler${"x".repeat(0)} segment${i}`,
    });
  }
  return docs;
}

/** Alpha-only prefix family: unique stubs vs ambiguous stubs. */
export function prefixCorpus() {
  return [
    { id: "px-alpha", title: "Alphabet Soup Recipe", body: "alphabet soup" },
    { id: "px-alpine", title: "Alpine Guide", body: "alpine mountaineering" },
    { id: "px-alpha-notes", title: "Alpha Notes", body: "alpha notes" },
    { id: "px-beta", title: "Beta Testing", body: "beta testing guide" },
    { id: "px-betamax", title: "Betamax History", body: "betamax history" },
  ];
}

export const LIMIT_SWEEP = Object.freeze([0, 1, 2, 5, 10, 25, 60, 100, 1000]);

export const STRATEGY_SWEEP = Object.freeze(["hybrid", "none", "mixed", "separate"]);

/** Duck-typed AbortSignal that flips after n `aborted` reads (existing-test pattern). */
export function abortAfterCalls(n) {
  let calls = 0;
  return {
    get aborted() {
      return ++calls > n;
    },
    addEventListener() {},
    removeEventListener() {},
  };
}
