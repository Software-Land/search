//! Group Search kernel — WASM mirror of the TS reference kernel
//! (src/groups/kernel/kernel.ts). Phase 5, workstream J start.
//!
//! Deterministic integer math only: every export is a pure function of the
//! i32 fact tuples in linear memory (offsets are byte pointers managed by
//! the TS wrapper in kernel/wasm.ts). No allocation, no float, no std I/O.
//! Semantics must match the TS kernel bit-for-bit on the fx10000 grid;
//! the self-test differential (block 13) is the evidence. If the two
//! diverge, the TS kernel wins and this file is wrong — fix here first.
//!
//! Build: kernel/wasm/build.sh (single rustc invocation, no crates,
//! zero npm deps). See kernel/wasm/README.md.

#![no_std]
#![allow(clippy::missing_safety_doc)]

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Fact indices (mirror of `F` in src/groups/types.ts; count is 27).
const F_TITLE_MASK: i32 = 0;
const F_BODY_MASK: i32 = 1;
const F_FLAGS: i32 = 2;
const F_QC: i32 = 3;
const F_TC: i32 = 4;
const F_PQ: i32 = 5;
const F_BODY_LEX: i32 = 6;
const F_LEX_COV: i32 = 7;
const F_BP: i32 = 8;
const F_OCC: i32 = 9;
const F_PHRASE_Q4: i32 = 10;
const F_TYPO: i32 = 11;
const F_VERSION: i32 = 12;
const F_CONF_CLASS: i32 = 13;
const F_REL_KIND: i32 = 14;
const F_STRENGTH: i32 = 15;
const F_TITLE_TOKENS: i32 = 16;
const F_CONTEXTUAL: i32 = 17;
const F_STANDALONE_SCORE: i32 = 18;
const F_TOPICAL_SCORE: i32 = 19;
const F_EQUIV_SCORE: i32 = 20;
const F_CONF_FORM_EV: i32 = 21;
const F_CONF_PREFIX: i32 = 22;
const F_RETRIEVAL_SCORE: i32 = 23;
const F_EQUIV_OCC: i32 = 24;
const F_WEAK: i32 = 25;
const F_EQUIV_ONLY: i32 = 26;

// Band thresholds in fx10000 units (mirror kernel.ts FULL_MILLI etc.).
const FULL: i32 = 9990;
const TWO_THIRDS: i32 = 6667;
const MODERATE_PREFIX: i32 = 5000;
const TITLE_COV_BAND: i32 = 8000;

// DEFAULT_WEIGHTS_Q6 (mirror kernel.ts). Per-fx-unit coefficients.
const W_EXACT_TITLE: i32 = 5_000_000;
const W_EXACT_TITLE_TOKEN: i32 = 1_600_000;
const W_QC: i32 = 240;
const W_TC: i32 = 120;
const W_PQ: i32 = 180;
const W_CONF_FORM: i32 = 1_200_000;
const W_CONF_KEY: i32 = 1_500_000;
const W_CANONICAL: i32 = 1_300_000;
const W_MORPHOLOGY: i32 = 400_000;
const W_TYPO_PER_UNIT: i32 = 350_000;
const W_VERSION_WEAK: i32 = 770_000;
const W_VERSION_STRONG: i32 = 2_200_000;
const W_SHORT_LITERAL: i32 = 1_700_000;
const W_DOTTED: i32 = 900_000;
const W_PHRASE_ADJ_PER_Q4: i32 = 200_000;
const W_BODY_LEX: i32 = 25;
const W_RELATIONSHIP: i32 = 45;

const RETRIEVAL_FLAG_MASK: i32 = 2048 | 4096 | 8192 | 65536 | 131072 | 262144 | 524288 | 1048576;

#[inline(always)]
unsafe fn fact(facts_ptr: *const i32, slot: i32, idx: i32, fact_count: i32) -> i32 {
    *facts_ptr.add((slot * fact_count + idx) as usize)
}

#[inline(always)]
fn coverage_band(v: i32) -> u32 {
    if v <= 0 {
        0
    } else if v < TWO_THIRDS {
        1
    } else if v < FULL {
        2
    } else {
        3
    }
}

#[inline(always)]
fn phrase_count_band(n: i32) -> u32 {
    if n <= 0 {
        0
    } else if n < 2 {
        1
    } else {
        2
    }
}

#[inline(always)]
fn occurrence_band(n: i32) -> u32 {
    if n <= 0 {
        0
    } else if n == 1 {
        1
    } else {
        2
    }
}

/// FNV-1a over the fact tuple (mirror of TS hashFacts).
#[no_mangle]
pub unsafe extern "C" fn hash_facts(facts_ptr: *const i32, slot: i32, fact_count: i32) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    let base = (slot * fact_count) as usize;
    let mut i = 0;
    while i < fact_count {
        h ^= *facts_ptr.add(base + i as usize) as u32;
        h = h.wrapping_mul(0x01000193);
        i += 1;
    }
    h
}

/// Retrieval-only hash (mirror of TS hashRetrieval).
#[no_mangle]
pub unsafe extern "C" fn hash_retrieval(facts_ptr: *const i32, slot: i32, fact_count: i32) -> u32 {
    let mut h: u32 = 0x9e3779b9;
    h ^= fact(facts_ptr, slot, F_TITLE_MASK, fact_count) as u32;
    h = h.wrapping_mul(0x85ebca6b);
    h ^= fact(facts_ptr, slot, F_BODY_MASK, fact_count) as u32;
    h = h.wrapping_mul(0x85ebca6b);
    h ^= (fact(facts_ptr, slot, F_FLAGS, fact_count) & RETRIEVAL_FLAG_MASK) as u32;
    h.wrapping_mul(0x85ebca6b)
}

/// Banded 128-bit signature key (mirror of TS signatureKey128).
/// Writes 4 u32 words at out_ptr.
#[no_mangle]
pub unsafe extern "C" fn signature_key(
    facts_ptr: *const i32,
    slot: i32,
    fact_count: i32,
    out_ptr: *mut u32,
) {
    let flags = fact(facts_ptr, slot, F_FLAGS, fact_count);
    let multi = if flags & 32768 != 0 { 1u32 } else { 0 };
    let qc = fact(facts_ptr, slot, F_QC, fact_count);
    let tc = fact(facts_ptr, slot, F_TC, fact_count);
    let exactish = qc >= FULL && tc >= TITLE_COV_BAND;
    let title_tokens: u32 = if exactish {
        (fact(facts_ptr, slot, F_TITLE_TOKENS, fact_count) as u32) & 0xffff
    } else {
        0
    };
    let contextual: u32 = if flags & 1024 != 0 {
        (fact(facts_ptr, slot, F_CONTEXTUAL, fact_count) as u32) & 0xffff
    } else {
        0
    };
    let mut w0: u32 = 0;
    if flags & 1 != 0 { w0 |= 1; }
    if flags & 2 != 0 { w0 |= 2; }
    if flags & 4 != 0 { w0 |= 4; }
    w0 |= coverage_band(qc) << 3;
    if tc >= TITLE_COV_BAND { w0 |= 1 << 5; }
    let pq = fact(facts_ptr, slot, F_PQ, fact_count);
    let pq_band: u32 = if pq <= 0 { 0 } else if pq < MODERATE_PREFIX { 1 } else { 2 };
    w0 |= pq_band << 6;
    if flags & 1024 != 0 { w0 |= 1 << 8; }
    w0 |= (fact(facts_ptr, slot, F_CONF_CLASS, fact_count) as u32) << 9; // exact TS mirror (no mask)
    w0 |= (fact(facts_ptr, slot, F_VERSION, fact_count) as u32) << 11; // exact TS mirror (no mask)
    if flags & 64 != 0 { w0 |= 1 << 13; }
    if flags & 128 != 0 { w0 |= 1 << 14; }
    if flags & 32 != 0 { w0 |= 1 << 15; }
    w0 |= phrase_count_band(fact(facts_ptr, slot, F_BP, fact_count)) << 16;
    w0 |= occurrence_band(fact(facts_ptr, slot, F_OCC, fact_count)) << 18;
    if flags & 256 != 0 { w0 |= 1 << 20; }
    if flags & 512 != 0 { w0 |= 1 << 21; }
    w0 |= multi << 22;
    if multi != 0 {
        if fact(facts_ptr, slot, F_BODY_LEX, fact_count) >= FULL { w0 |= 1 << 23; }
        if fact(facts_ptr, slot, F_LEX_COV, fact_count) >= FULL { w0 |= 1 << 24; }
    }
    let mut w1: u32 = fact(facts_ptr, slot, F_REL_KIND, fact_count) as u32;
    w1 |= (fact(facts_ptr, slot, F_STRENGTH, fact_count) as u32).wrapping_shl(8);
    if flags & 2048 != 0 { w1 |= 1 << 28; }
    if flags & 4096 != 0 { w1 |= 1 << 29; }
    if flags & 8192 != 0 { w1 |= 1 << 30; }
    // Morphology (bit 14) score-only, excluded — mirrors TS.
    *out_ptr = w0;
    *out_ptr.add(1) = w1;
    *out_ptr.add(2) = title_tokens | (contextual << 16);
    let mut w3: u32 = 0;
    if flags & 65536 != 0 { w3 |= 1; }
    if flags & 131072 != 0 { w3 |= 2; }
    if flags & 262144 != 0 { w3 |= 4; }
    if flags & 524288 != 0 { w3 |= 8; }
    if flags & 1048576 != 0 { w3 |= 16; }
    w3 |= (((flags as u32) >> 23) & 3) << 5;
    *out_ptr.add(3) = w3;
}

/// Rounded score x1e6 (mirror of TS scoreQ6FromFacts with default weights).
#[no_mangle]
pub unsafe extern "C" fn score_q6(facts_ptr: *const i32, slot: i32, fact_count: i32) -> i32 {
    let flags = fact(facts_ptr, slot, F_FLAGS, fact_count);
    let mut s: i32 = 0;
    if flags & 1 != 0 { s = s.wrapping_add(W_EXACT_TITLE); }
    if flags & 2 != 0 { s = s.wrapping_add(W_EXACT_TITLE_TOKEN); }
    s = s.wrapping_add(fact(facts_ptr, slot, F_QC, fact_count).wrapping_mul(W_QC));
    s = s.wrapping_add(fact(facts_ptr, slot, F_TC, fact_count).wrapping_mul(W_TC));
    s = s.wrapping_add(fact(facts_ptr, slot, F_PQ, fact_count).wrapping_mul(W_PQ));
    let cc = fact(facts_ptr, slot, F_CONF_CLASS, fact_count);
    if cc == 1 {
        s = s.wrapping_add(W_CONF_FORM);
    } else if cc == 2 {
        s = s.wrapping_add(W_CONF_KEY);
    }
    if flags & 32 != 0 { s = s.wrapping_add(W_CANONICAL); }
    if flags & 16384 != 0 { s = s.wrapping_add(W_MORPHOLOGY); }
    let typo_packed = fact(facts_ptr, slot, F_TYPO, fact_count);
    // JS: Math.min(Math.floor((packed % 1000) / 10), 2) — % truncates toward
    // zero in both languages; div_euclid floors for a positive divisor.
    let typo_units = core::cmp::min((typo_packed % 1000).div_euclid(10), 2);
    s = s.wrapping_add(typo_units.wrapping_mul(W_TYPO_PER_UNIT));
    let vb = fact(facts_ptr, slot, F_VERSION, fact_count);
    if vb == 1 {
        s = s.wrapping_add(W_VERSION_WEAK);
    } else if vb >= 2 {
        s = s.wrapping_add(W_VERSION_STRONG);
    }
    if flags & 64 != 0 { s = s.wrapping_add(W_SHORT_LITERAL); }
    if flags & 128 != 0 { s = s.wrapping_add(W_DOTTED); }
    s = s.wrapping_add(fact(facts_ptr, slot, F_PHRASE_Q4, fact_count).wrapping_mul(W_PHRASE_ADJ_PER_Q4));
    s = s.wrapping_add(fact(facts_ptr, slot, F_BODY_LEX, fact_count).wrapping_mul(W_BODY_LEX));
    s = s.wrapping_add(fact(facts_ptr, slot, F_STRENGTH, fact_count).wrapping_mul(W_RELATIONSHIP));
    s = s.wrapping_add(fact(facts_ptr, slot, F_STANDALONE_SCORE, fact_count).wrapping_mul(100));
    s = s.wrapping_add(fact(facts_ptr, slot, F_TOPICAL_SCORE, fact_count).wrapping_mul(100));
    s = s.wrapping_add(fact(facts_ptr, slot, F_EQUIV_SCORE, fact_count).wrapping_mul(100));
    s = s.wrapping_add(fact(facts_ptr, slot, F_CONF_FORM_EV, fact_count).wrapping_mul(80));
    s = s.wrapping_add(fact(facts_ptr, slot, F_CONF_PREFIX, fact_count).wrapping_mul(W_BODY_LEX));
    s = s.wrapping_add(fact(facts_ptr, slot, F_RETRIEVAL_SCORE, fact_count).wrapping_mul(100));
    s
}

/// Chunked feature-dedup builder (mirror of the TS typed-builder hot loop).
///
/// Table: open addressing, linear probing, capacity a power of two >=
/// 2*slots so the load factor stays <= 0.5 and no growth is needed
/// (feature ids are assigned by first occurrence, identical to TS).
/// Per slot: validation (occ < 0, equivOcc < 0, order facts not in {0,1}
/// -> error return -(slot+2)), retrieval hash stored, facts hash probe
/// with full-tuple equality verification, insert or reuse.
///
/// Returns next unprocessed slot index (== slot_count when done), or
/// -(bad_slot + 2) on validation failure. out_ptr (i32 x2) receives
/// [feature_count, probe_count] cumulative values.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn build_chunk(
    facts_ptr: *const i32,
    slot_count: i32,
    fact_count: i32,
    hashes_ptr: *mut u32,
    vals_ptr: *mut i32,
    table_cap: i32,
    reps_ptr: *mut i32,
    slot_feature_ptr: *mut i32,
    retrieval_hashes_ptr: *mut u32,
    start_slot: i32,
    chunk_slots: i32,
    out_ptr: *mut i32,
) -> i32 {
    let mask: u32 = (table_cap as u32) - 1;
    let mut feature_count = *out_ptr;
    let mut probes: i32 = *out_ptr.add(1);
    let end = core::cmp::min(slot_count, start_slot + chunk_slots);
    let mut slot = start_slot;
    while slot < end {
        let base = (slot * fact_count) as usize;
        let occ = *facts_ptr.add(base + F_OCC as usize);
        let equiv_occ = *facts_ptr.add(base + F_EQUIV_OCC as usize);
        let weak = *facts_ptr.add(base + F_WEAK as usize);
        let equiv_only = *facts_ptr.add(base + F_EQUIV_ONLY as usize);
        if occ < 0 || equiv_occ < 0 || (weak != 0 && weak != 1) || (equiv_only != 0 && equiv_only != 1) {
            *out_ptr = feature_count;
            *out_ptr.add(1) = probes;
            return -(slot + 2);
        }
        *retrieval_hashes_ptr.add(slot as usize) = hash_retrieval(facts_ptr, slot, fact_count);
        let h = hash_facts(facts_ptr, slot, fact_count);
        let mut t = (h & mask) as usize;
        let mut found: i32 = -1;
        loop {
            probes += 1;
            let v = *vals_ptr.add(t);
            if v < 0 {
                found = feature_count;
                *reps_ptr.add(found as usize) = slot;
                *slot_feature_ptr.add(slot as usize) = found;
                *hashes_ptr.add(t) = h;
                *vals_ptr.add(t) = found;
                feature_count += 1;
                break;
            }
            if *hashes_ptr.add(t) == h {
                let rep = (*reps_ptr.add(v as usize) as usize) * (fact_count as usize);
                let mut eq = true;
                let mut i = 0;
                while i < fact_count {
                    if *facts_ptr.add(base + i as usize) != *facts_ptr.add(rep + i as usize) {
                        eq = false;
                        break;
                    }
                    i += 1;
                }
                if eq {
                    found = v;
                    break;
                }
            }
            t = ((t as u32).wrapping_add(1) & mask) as usize;
        }
        if found >= 0 && *slot_feature_ptr.add(slot as usize) != found {
            *slot_feature_ptr.add(slot as usize) = found;
        }
        slot += 1;
    }
    *out_ptr = feature_count;
    *out_ptr.add(1) = probes;
    slot
}

/// dst[w] |= src[w] for w in [start_word, start_word + word_count).
/// Chunked bitmap union for discovery scaffolding.
#[no_mangle]
pub unsafe extern "C" fn words_or_into(
    dst_ptr: *mut u32,
    src_ptr: *const u32,
    start_word: i32,
    word_count: i32,
) {
    let mut i = 0;
    while i < word_count {
        let idx = (start_word + i) as usize;
        *dst_ptr.add(idx) |= *src_ptr.add(idx);
        i += 1;
    }
}

/// dst[w] = a[w] | b[w] for w in [0, word_count).
#[no_mangle]
pub unsafe extern "C" fn words_or(
    dst_ptr: *mut u32,
    a_ptr: *const u32,
    b_ptr: *const u32,
    word_count: i32,
) {
    let mut i = 0;
    while i < word_count {
        *dst_ptr.add(i as usize) = *a_ptr.add(i as usize) | *b_ptr.add(i as usize);
        i += 1;
    }
}

/// Population count over a word range (discovery candidate counting).
#[no_mangle]
pub unsafe extern "C" fn words_popcount(ptr: *const u32, start_word: i32, word_count: i32) -> u32 {
    let mut total: u32 = 0;
    let mut i = 0;
    while i < word_count {
        total = total.wrapping_add((*ptr.add((start_word + i) as usize)).count_ones());
        i += 1;
    }
    total
}

/// Index of the first set bit at or after start_bit, or -1.
/// Bit i is word (i>>5), bit (i&31) — mirrors the TS block-bitmap layout.
#[no_mangle]
pub unsafe extern "C" fn words_first_set(ptr: *const u32, word_count: i32, start_bit: i32) -> i32 {
    let mut w = start_bit >> 5;
    if w < 0 {
        w = 0;
    }
    let mut mask: u32 = if start_bit <= 0 {
        0xffff_ffff
    } else {
        0xffff_ffffu32 << ((start_bit & 31) as u32)
    };
    while w < word_count {
        let word = *ptr.add(w as usize) & mask;
        if word != 0 {
            return w * 32 + word.trailing_zeros() as i32;
        }
        mask = 0xffff_ffff;
        w += 1;
    }
    -1
}
