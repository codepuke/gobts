# PROGRESS.md

Working log for implementing `gobts`. Claude Code reads this at the start of each session and updates it before ending work. The human may edit this file too — Claude should respect external edits and merge them in.

**Rules for Claude:**
- Read this file first, every session.
- Before ending a session (quota, fatigue, handoff), update "Current state" and "Next session should start with".
- When a phase completes, move it from "In progress" to "Done" and check the acceptance boxes.
- Don't skip phases. Phase N depends on Phase N-1 being solid.
- If you discover work that doesn't fit a phase, add it under "Discovered work" rather than rearranging phases.

---

## Current state

**Phase:** All phases complete ✅, plus documentation-snippet integration (2026-08-20), the wire-format fix port from the gobspect sweep (2026-12-11), the cross-port decisions D1-D10, the round-2 review items (released as v0.1.0), the round-3 items N1-N10 (2026-12-11) and the round-4 hunt items (2026-12-26), released as v0.2.0; dev dependencies updated 2026-12-27 (#16).
**Last session:** 2026-12-27 (Session 10): TypeScript 7, fast-check 5, @types/bun 1.5, CI on Bun 1.5.0. See Discovered work #16.
**Branch:** main (the #16 commits ahead of origin/main, not pushed, not tagged: the lead reviews, pushes and releases)

**Next session:** Watch the first CI run on Bun 1.5.0. Then Discovered work #15 and #17.

---

## Phases

### Phase 0 — Scaffolding ✅

See PRD §Implementation Plan → Phase 0.

- [x] `bun init --typescript` in repo root; replace template files.
- [x] `package.json`: name `gobts`, `"type": "module"`, correct `exports` map (root plus subpaths `./codecs/time`, `./codecs/uuid`, `./codecs`). No runtime `dependencies`.
- [x] `tsconfig.json`: `"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true`, `"moduleResolution": "bundler"`, `"target": "ES2022"`, `"lib": ["ES2022", "DOM"]`.
- [x] Dev deps: `@types/bun`, `fast-check`, `mitata`, `typescript`.
- [x] `testdata/`, `go_verify/main.go`, `generate_testdata.go` already present (pre-copied from pygob).
- [x] Source skeleton in place: all `src/` files and `src/codecs/` files exist as placeholders.
- [x] `bun test` runs (scaffold test passes).
- [x] `bunx tsc --noEmit` passes.

**Acceptance:** Fresh clone can install, type-check, and run `bun test` on an empty suite without errors. ✅

### Phase 1 — Codec Layer ✅

See PRD §Implementation Plan → Phase 1.

- [x] `GobWriter` in `src/codec.ts`: all required methods implemented.
- [x] `GobReader` in `src/codec.ts`: mirror; throws `EndOfStreamError` at EOF.
- [x] `Complex` class in `src/types.ts` with `ZERO` static and `equals(other)`.
- [x] `errors.ts`: all four error classes implemented.
- [x] Geometric growth buffer in `GobWriter`.
- [x] Float byte-reversal: discovered the correct approach — on little-endian systems, _f64bytes[0..7] interpreted as big-endian uint gives Go's ReverseBytes64 output. Tested against 3 Go fixtures.
- [x] `TextEncoder` / `TextDecoder` cached per instance.
- [x] `tests/codec.test.ts`: 46 tests covering all boundary values, EOS errors, fixture validation.
- [x] Out-of-range bigint throws `GobEncodeError`.

**Acceptance:** 46/46 tests pass; float byte-reversal validated against Go-generated scalar_float/*.gob fixtures. ✅

### Phase 2 — Wire Types ✅

See PRD §Implementation Plan → Phase 2.

- [x] Bootstrap type ID constants in `src/wire.ts`.
- [x] Wire-type interfaces all implemented.
- [x] `decodeWireType()` with correct delta dispatch for fields 0–6.
- [x] Empty `CommonType.Name` collection case handled (delta=2); dedicated test passes.
- [x] `tests/wire.test.ts`: 14 tests covering all variants + Go fixture integration.

**Acceptance:** 14/14 tests pass. ✅

### Phase 3 — Decoder ✅

See PRD §Implementation Plan → Phase 3.

- [x] Message framing with bounded sub-reader per message.
- [x] Type registry with all bootstrap IDs pre-populated.
- [x] All 8 bootstrap scalar types with 0x00 singleton wrapper.
- [x] Struct decoding: delta arithmetic, zero-value pre-population.
- [x] Collections: slice, array, map.
- [x] Interface decoding: inline type-def loop + deferred concrete value message.
- [x] GobObject for unregistered structs; registered factory override.
- [x] GobEncoded for marshaler types without a codec.
- [x] EndOfStreamError + tryDecode; feed(); [Symbol.iterator].
- [x] All testdata/*.gob fixtures decode correctly.

**Acceptance:** 62/62 decoder tests pass. ✅

**Key implementation notes:**
- Interface inline type defs end on EOF (not on raw_id > 0) in the current struct payload.
- Interface concrete value has inner uint N byte-count wrapper.
- Struct fields truncate due to EOF are treated as terminated (same as pygob).

### Phase 4 — Encoder ✅

See PRD §Implementation Plan → Phase 4.

- [x] Three type registries in `GobEncoder`: `schemaRegistry` (name → id), `collectionRegistry` (signature → id), `interfaceRegistry` (name → schema).
- [x] Type ID allocator starts at 65.
- [x] Message emission using a scratch `GobWriter` for payload → length prefix → outer writer.
- [x] Struct payload encoding with correct delta arithmetic and zero-value omission.
- [x] Field value encoding for all primitive and composite types.
- [x] Interface field encoding with deferred-message pattern.
- [x] Track `topLevelSchemas` and `inlineSchemas` separately — interface concrete types get ONLY an inline type def, never a top-level one.
- [x] `CommonType` empty-name shortcut for collection wire types (delta=2).
- [x] `bytes()` returns accumulated buffer and resets it; type-def state is preserved across calls until `reset()`.
- [x] `tests/encoder.test.ts` — encoder output is byte-identical to Go for scalars; structurally identical for non-scalars.
- [x] `tests/goVerify.test.ts` — TS output decodes cleanly in Go.

**Acceptance:** Every round-trip test passes AND every `go_verify` test passes. ✅ (168/168 tests, 15/15 go_verify)

### Phase 5 — Public API + Type Inference ✅

See PRD §Implementation Plan → Phase 5.

- [x] `encode<T>(value, options?)` / `decode<T>(bytes, options?)` convenience functions in `src/index.ts`.
- [x] `Schema` class with `new Schema(name, fields)` constructor; implements `GobFieldType` for nested-struct use.
- [x] `GobFieldType` discriminated union with `readonly kind` brand on each variant.
- [x] All primitive constants: `GOB_BOOL`, `GOB_INT`, `GOB_UINT`, `GOB_FLOAT`, `GOB_BYTES`, `GOB_STRING`, `GOB_COMPLEX`, `GOB_INTERFACE`, `GOB_DURATION`.
- [x] Composite factories: `SliceOf`, `MapOf`, `ArrayOf`, `Marshaler`, `SemanticType`.
- [x] `GobObject` with `type`, `schema`, `fields`, `get`, `has`, `keys`, `values`, `entries`, `[Symbol.iterator]`.
- [x] `GobEncoded` class.
- [x] `InferSchema<S>` type helper in `src/infer.ts` — type-level only, no runtime output.
- [x] `tests/types.test.ts` — 31 tests covering all new APIs.
- [x] Compile-time type assertions for `InferSchema<S>` on canonical shapes (Point, Person, Tags).
- [x] `EncodeOptions` / `DecodeOptions` named interfaces exported from `src/index.ts`.

**Acceptance:** All APIs work as specified. `InferSchema<S>` produces correct compile-time types. ✅ (199/199 tests, tsc clean)

### Phase 6 — Codecs ✅

See PRD §Implementation Plan → Phase 6.

- [x] `TimeCodec` in `src/codecs/time.ts` with `kind: 'gob'` — 15-byte format, BigInt for int64 safety.
- [x] `UuidCodec` in `src/codecs/uuid.ts` with `kind: 'binary'`, canonical hyphenated lowercase string.
- [x] `DEFAULT_CODECS` in `src/codecs/index.ts`: `{ Time: TimeCodec, UUID: UuidCodec }`.
- [x] `EncodeOptions.marshalerType` + `marshalerKind` added for top-level marshaler encoding.
- [x] `tests/codecs.test.ts`: 25 tests covering all codec cases including pre-epoch, sub-ms precision, all-zeros UUID, wrong byte count.
- [x] `go_verify` tests: scalar_time (TS Date → Go time.Time), scalar_uuid (TS string → Go uuid.UUID).

**Acceptance:** Go-generated `time.Time` and UUID values decode to correct `Date`/string; TS→Go round-trips pass go_verify. ✅ (226/226 tests, tsc clean)

### Phase 7 — Property Tests & Benchmarks ✅

See PRD §Testing Strategy → Layer 4 and §Benchmarks.

- [x] `tests/property.test.ts` with `fast-check` arbitraries: int64, bool, float, string, bytes, Complex, Point, Person, []int, []string, map[string]int, type-def idempotency. 13 tests, 1000 runs each.
- [x] `bench/index.bench.ts` with all scenarios: scalars, Point struct, Person struct, []int (1000), struct slice (1000), round-trip, warm-encoder.
- [x] Baseline results in `bench/results/baseline.md`.
- [x] Root-cause analysis documented — 2× target not met (expected for TS vs V8 built-in JSON).

**Acceptance:** Property tests green. ✅ (239/239 tests). 2× target exceeded across all scenarios — root-cause analysis in bench/results/baseline.md: V8 built-in vs TypeScript object allocation overhead, BigInt arithmetic, Map lookups. Identical structural causes to gobdotnet and pygob.

---

## In progress

_(none — all phases complete)_

---

## Done

- Phase 0 — Scaffolding (2026-04-18)
- Phase 1 — Codec Layer (2026-04-18)
- Phase 2 — Wire Types (2026-04-18)
- Phase 3 — Decoder (2026-04-18)
- Phase 4 — Encoder (2026-04-18)
- Phase 5 — Public API + Type Inference (2026-04-18)
- Phase 6 — Codecs (2026-04-18)
- Phase 7 — Property Tests & Benchmarks (2026-04-18)

---

## Discovered work

### 1. `SemanticField<T>` was unusable inside a `Schema` (fixed 2026-08-20)

`SemanticField<T>` declared `encode` as a readonly *property*, which TypeScript
checks contravariantly. That made `SemanticField<Status>` unassignable to
`SemanticField<unknown>`, so the README's own `SemanticType` example did not
compile once placed in a `Schema`. Changed to method syntax (bivariant) in
`src/types.ts`. Type-level only — no runtime or wire change.

### 2. `GobDecoder.register()` never fired for `interface{}` values (fixed 2026-08-20)

`_decodeInterface` read the package-qualified concrete type name off the wire
and discarded it, so the factory lookup in `_decodeStruct` saw only the struct's
own wire name. `dec.register('main.Point', …)` — exactly what README.md
documented — silently did nothing.

**Evidence.** An interface value carries two distinct names. The Go-generated
`tests/testdata/interface_value.gob` shows both: `0a "main.Point"` in the
interface header, then `05 "Point"` as the inline type definition's
`CommonType.Name`. Go's own decoder keys on the qualified one
(`encoding/gob/decode.go:700`, "name not registered for interface"), and
`gob.Register` builds it from the **full import path** — so it is `main.Point`
only in `package main`, otherwise `github.com/you/pkg.Point`.

**Sister-port precedent.** Both ports key their decode-side registry on the
*unqualified* name and document the asymmetry (qualified for encode, unqualified
for decode): `gobdotnet` README shows `dec.Register<Point>("Point")` alongside
`enc.Register("main.Point", …)`; `pygob`'s decoder `register()` is effectively
write-only and documented as not required, because decoding is self-describing.

**Resolution — accept both, qualified first.** `_decodeStruct` now takes an
optional `qualifiedName`, supplied only on the interface path, and prefers it
over `structT.common.name`. This makes the documented qualified form work,
disambiguates same-named types from different packages, and keeps the
unqualified name — the portable key the sister ports use, and the one top-level
structs already matched — as the fallback. `GobObject.type` is unchanged
(unqualified), so the testdata sidecars still match.

Regression tests in `tests/decoder.test.ts` → "interface decoding" cover all
four cases: qualified fires, unqualified fires, qualified wins when both are
registered, and an unrelated qualified name does not fire.

README.md's "Registering concrete types" section was rewritten — it was the
actual source of the wrong instruction — and `docs/04-go-interop.md` gained a
"Two names, one value" section. The `interface-values` snippet still shows the
`GobObject` path, which is the variant that stays honest across all four
languages.

### 3. Two pre-existing typecheck errors in `tests/encoder.test.ts` (fixed 2026-12-11)

Lines 470 and 485: `expect(...).toEqual(...)` resolves to the `(expected:
undefined)` overload under the current `bun-types`. Fixed by passing the type
to `decode<T>()`; `bunx tsc --noEmit` is clean.

### 4. Cross-language snippet topic contract (codepuke)

gobts was written believing itself the first mover — at the time no sibling repo
had any `snippet:start` marker and `content/manifest.json` listed every source
with `"topics": []`. That premise turned out to be wrong: all four repos landed
ids independently. See section 5 — the ids were reconciled on 2026-08-20 with
gobts's vocabulary winning the ties, so the 16 ids below did become the contract,
but by agreement rather than by precedence.

Topics and their host files (see CLAUDE.md → "Documentation snippets"; tables
updated 2026-08-20 by the harmonization pass, section 6):

| Topic | File |
|---|---|
| `define-schema`, `schema-type-inference`, `semantic-type` | `examples/schemas.test.ts` |
| `encode-struct`, `decode-struct`, `nested-struct`, `zero-fields-omitted`, `dynamic-field-access` | `examples/structs.test.ts` |
| `encode-scalars`, `encode-slice`, `encode-map` | `examples/collections.test.ts` |
| `stream-multiple-values`, `end-of-stream` | `examples/streaming.test.ts` |
| `interface-values` | `examples/interfaces.test.ts` |
| `time-values`, `uuid-values`, `custom-marshaler` | `examples/codecs.test.ts` |

Shared fixture data every port must mirror:

| Topic | Go shape | Value |
|---|---|---|
| `define-schema`, `encode-struct`, `decode-struct`, `dynamic-field-access` | `type Point struct { X, Y int }` | `{X: 3, Y: 4}` |
| `zero-fields-omitted` | `type Point struct { X, Y int }` | full `{3, 4}` vs partial `{3, 0}`; compare byte lengths, decode restores the zero |
| `nested-struct` | `type Line struct { From, To Point }` | `From{1,2}`, `To{3,4}` |
| `schema-type-inference` | `type Person struct { Name string; Age int }` | `{"Ada", 36}` |
| `stream-multiple-values`, `end-of-stream` | `type Point struct { X, Y int }` | one encoder: `{3, 4}` then `{5, 6}` |
| `encode-scalars` | `int` (+ a short idiomatic scalar tour) | anchor value `42` |
| `encode-slice` | `[]int` | `[1, 2, 3]` |
| `encode-map` | `map[string]int` | `{"one": 1, "two": 2}` |
| `interface-values` | `type Box struct { Value any }` | `main.Point{3, 4}` |
| `semantic-type` | `type Status string` | `"active"` |
| `time-values` | `time.Time` | `2009-11-10T23:00:00Z` |
| `uuid-values` | `uuid.UUID` | `6ba7b810-9dad-11d1-80b4-00c04fd430c8` |
| `custom-marshaler` | `type Celsius float64` (BinaryMarshaler, 8 big-endian bytes) | `21.5` |

`schema-type-inference` and `dynamic-field-access` are TypeScript-specific and
will render as single-tab blocks unless the other ports add equivalents.

### 5. Snippet topic ids reconciled across all four repos (resolved 2026-08-20)

`gobspect`, `pygob`, and `gobdotnet` each landed their own topic ids believing
themselves the first mover, so four vocabularies existed at once. Reconciled in
a `gobdotnet` session on 2026-08-20, with the maintainer breaking ties **toward
gobts** — the opposite direction from what this section originally proposed.
**gobts markers and `:::examples` references were left unchanged.** Do not
"fix" them back.

Renames applied elsewhere:

| repo | from | to |
|---|---|---|
| gobspect | `encode-nested-struct` | `nested-struct` |
| gobspect | `encode-interface` | `interface-values` |
| gobspect | `encode-time` | `time-values` |
| pygob | `interface-value` | `interface-values` |
| pygob | `decode-stream-until-eof` | `end-of-stream` |
| gobdotnet | `encode-scalar`, `stream-multiple`, `stream-eof`, `decode-interface`, `decode-time`, `decode-uuid`, `custom-codec`, `semantic-types` | `encode-scalars`, `stream-multiple-values`, `end-of-stream`, `interface-values`, `time-values`, `uuid-values`, `custom-marshaler`, `semantic-type` |

`go test ./...` green in gobspect and `pytest tests/test_examples.py` green in
pygob after their renames.

`custom-marshaler` vs gobspect's `gobencoder-type`: **not the same concept**, so
they were not merged. Ours registers a codec with the library; gobspect's shows
a Go type implementing `GobEncoder`/`GobDecode`, and stays a gobspect-only topic.

Still open at the time this section was written — both items were resolved on
the gobts side by the harmonization pass, section 6:

- **`stream-encode` + `stream-decode` vs `stream-multiple-values`.** gobspect,
  pygob, and gobdotnet each use one combined topic where we use two. Left as-is
  rather than renamed into a half-match; merging means rewriting our example
  bodies and the prose in `docs/01-encoding-decoding.md`. *(Merged in section 6.)*
- **Fixture data still diverges** on the shared multi-tab topics. gobspect uses
  `Dog`/`Pet` for `interface-values` and `2024-03-14T15:09:26Z` for
  `time-values`; ours uses `main.Point{3,4}` and `2009-11-10T23:00:00Z`;
  gobdotnet's are pinned to its `testdata/*.gob` fixtures. Same-id variants are
  supposed to show the same data, so a tabbed block currently shows four
  variants doing the same thing to different values. *(Canonical data agreed
  cross-port; gobts aligned in section 6.)*

**Not done here:** the codepuke side. `content/manifest.json` still pins gobts at
commit `bc04ab1` with `"topics": []` and `"docs": []`. The maintainer advances
`sources.json` and runs `go run ./cmd/sync` from that repo after this lands —
sync reads via git, so uncommitted changes here are invisible to it.

### 6. Snippet data harmonized to the cross-port canon (2026-08-20)

Follow-up to section 5: the canonical fixture data was agreed across all four
ports (running struct `Point{X: 3, Y: 4}`, bigint on our side), and gobts was
brought onto it. The tables in section 4 were updated in place and are current.

Changes:

- **Stream topics merged.** `stream-encode` + `stream-decode` replaced by the
  single combined `stream-multiple-values` (the id the other three ports already
  use): one `GobEncoder` encodes `Point{3n,4n}` then `Point{5n,6n}`, then a
  `GobDecoder` iterates both. The topic's point is that the type definition is
  sent once. The one-line comment that `bytes()` drains the buffer but keeps
  type state survives; the Person/Ada/Grace stream fixtures are gone from
  `examples/streaming.test.ts`.
- **`end-of-stream`** switched from the Person stream to the same canonical
  `Point{3n,4n}`, `{5n,6n}` stream. The tryDecode/hasMore vs decode-throws
  teaching is unchanged.
- **`define-schema`** trimmed to the hand-declared Point schema only; the Person
  schema left the marked region so all four tabs show the same thing.
- **New topic `encode-scalars`** in `examples/collections.test.ts`: anchor value
  `42`, plus a short idiomatic tour (string/bool/float one-shots).
- **New topic `zero-fields-omitted`** in `examples/structs.test.ts`: full
  `Point{3n,4n}` vs partial `Point{3n,0n}`, byte-length comparison shows the
  zero field absent on the wire, decode restores it.
- **Docs:** `docs/01-encoding-decoding.md` streaming prose reworked around the
  single `:::examples stream-multiple-values` block and a new Scalars section
  references `encode-scalars`; `docs/04-go-interop.md` gained a "Zero values on
  the wire" section referencing `zero-fields-omitted` (replacing the redundant
  wire-format-notes bullet).

Deliberately unchanged, verified against the canon: `encode-struct`,
`decode-struct`, `nested-struct`, `encode-slice`, `encode-map`,
`interface-values`, `time-values`, `uuid-values`, `custom-marshaler`,
`semantic-type`, and `schema-type-inference` (now shared with pygob; the
Person/Ada/36 content is the canon). `dynamic-field-access` stays a gobts-only
topic — merging it into `decode-struct` was considered and rejected because it
shows keys/values/iteration the other ports do not.

Topic count is now 17: 16 − 2 stream ids + 1 merged + 2 new.

### 7. Wire-format fixes ported from the gobspect sweep (fixed 2026-12-11)

A bug sweep of gobspect found wire-format bugs any standalone gob reader can
share; a probe confirmed gobts failed the headline one. Each item was checked
against encoding/gob (Go 1.27 source) and pinned by a test that fails on the
pre-fix code:

1. **Nested interfaces (broken, fixed).** `Outer{I: Inner{J: Leaf{1}}, Tail}`
   failed on value 0 with `field index 9 out of range for struct "Outer"`. The
   decoder now ports `decodeTypeSequence`/`decodeInterface`: one message reader
   per value, reloaded when it runs out; inline definitions followed by a
   skipped chunk length; the byte count ignored. Also fixed on the way: fields
   after an interface were silently dropped (`Tail`), non-struct concrete values
   (`I: 42`, `[]int`, maps) failed, and a top-level interface value (type ID 8)
   was rejected. Fixtures: `iface_*` (Go-generated, stream sidecars).
2. **Type IDs (broken, fixed).** Out-of-int32 IDs were rounded through
   `Number()` and accepted; reserved (< 64) and duplicate definitions were
   accepted; a 9-byte uint decoded to a value past 2^64.
3. **Struct field deltas (already correct for values).** Float arithmetic
   cannot wrap, so huge deltas already failed; now compared as bigints. Wire
   *types* were broken: an unknown field index was skipped without reading its
   value, desynchronising the definition.
4. **Untrusted counts (broken, fixed).** `new Array(count)` threw a raw
   `RangeError` for 2^32 and allocated for 1e8; a count of empty structs could
   loop on zero-byte elements. Now push-as-you-go, and an element may not start
   at the end of a message. Not checked against the message up front: a top-level
   slice of interfaces legitimately continues in later messages
   (`iface_top_level_slice`). Message length capped at 1 GiB; array count must
   equal the type's length; interface names capped at 1024 bytes.
5. **Nesting depth (broken, fixed).** `type S []S` 100,000 deep escaped as
   `RangeError: Maximum call stack size exceeded`. Now `maxDepth` (default
   1000), plus a backstop that reports an engine stack overflow as
   `GobDecodeError`. Measured: Node 24's default stack holds ~1,500 levels of the
   deepest shape (linked list through interfaces) on a cold first decode, ~1,950
   warm; Bun ~13,000.
6. **Truncation (broken, fixed).** A cut mid-message threw `EndOfStreamError`,
   and an in-message overrun did too, so `tryDecode()` reported a corrupt
   message as end of stream. Now: clean end between values → `EndOfStreamError`;
   partial value → `UnexpectedEndOfStreamError` (a `GobDecodeError`) with a full
   rollback, type definitions included, so `feed()` + retry works; overrun inside
   a complete message → `GobDecodeError`. Every fixture is cut at every offset
   and fed a byte at a time.
7. **Undefined type ID in a value message (already correct)** at the top level;
   now also checked for a continuation's concrete type.
8. **Encoder (broken, fixed).** Go rejected every interface value gobts wrote
   (stray `0x00` after inline defs, concrete value deferred to a separate
   message, definition re-sent on every occurrence). Ported `encodeInterface` /
   `sendTypeDescriptor` with a writer stack; `go_verify` covers nesting,
   collections, second occurrences, and a top-level slice of interfaces.
   `encode()` is now staged, so a value that throws leaves the stream valid.

Deliberate differences from encoding/gob: a cut between the messages of one
value is `UnexpectedEndOfStreamError` (Go returns `io.EOF` there, a quirk);
IDs outside int32 are rejected (Go truncates them). Kept from Go: bytes left
in a message after its value are ignored, and a struct may end at the end of
its message without a terminator.

### 8. Open items found during the 2026-12-11 port (resolved by #9)

- ~~**Zero-value pre-population amplifies.**~~ Resolved by D1 (3b19c2a): one
  zero-value budget per decoder (1 Mi plus 64 per message byte, a struct's
  declared field count per struct value) and a per-type zero template.
- ~~**Built-in codecs throw plain `Error`.**~~ Resolved by D7 (adbfb14): they
  throw `GobDecodeError`/`GobEncodeError`, and every codec error is wrapped
  in one naming the marshaler type, with the original as `cause`.
- ~~**Wire field names become plain-object keys** in `GobObject.fields`; a
  hostile field named `__proto__` sets that object's prototype.~~ Fixed: fields
  are defined as own properties (`Object.defineProperty`), so the object keeps
  `Object.prototype` and `__proto__` is an ordinary field.
- ~~**The encoder cannot put non-struct values in an interface.**~~ Resolved
  by D2 (2979d7d): `new GobInterface(goName, type, value)`.
- **codepuke:** docs pages 02, 04 and 05 changed (new prose, no new topics);
  the maintainer runs the sync. Still true after #9, which changed pages 00
  to 05 (no new topics, no marker changes).

### 9. Cross-port decisions D1-D10 (done 2026-12-11)

Implemented from the lead's decisions_final.md, in the order D9, D7, D3, D1,
D5, D2, D6, D10 (D4 and D8 had nothing for gobts). Each has tests; go_verify
cases where Go has to agree.

- **D9 (3e67a48).** The firstUserId note was wrong (Go's is 64 and a fresh
  process gives its first type 64; ours stays 65). Multi-entry map fixtures are
  written by `genSorted`, which re-encodes until the entries come out in a
  fixed order, so regenerating changes nothing. Map-key collapse documented.
- **D7 (adbfb14).** `GobEncoded.kind` (`'gob' | 'binary' | 'text'`); the
  encoder writes a `GobEncoded` verbatim, bypassing codecs. Decoded structs
  carry a schema (`GobObject.schema`, built lazily from the wire types) that
  describes marshaler fields as marshalers, so a decoded `Event{At time.Time,
  ID uuid.UUID}` re-encodes and Go reads it, with and without codecs.
  `TimeCodec` accepts exactly 15 (V1) or 16 (V2) bytes; a well-formed time a
  `Date` cannot hold stays `GobEncoded` (the codec returns the new
  `KEEP_ENCODED`). Codec errors are wrapped with `cause`. The encoder now omits
  empty type names, as Go does, so unnamed decoded types re-encode faithfully.
- **D3 (3f452e9).** Strict UTF-8 by default; `DecodeOptions.stringErrors:
  'strict' | 'replace'`; the error names the option. Fixture
  `map_invalid_utf8`. Also fixed: `TextDecoder` stripped a leading BOM from
  every string (fixture `string_bom`).
- **D1 (3b19c2a).** Zero-value budget as specified (a constant, not an
  option), restored by the truncation rollback; per-type zero templates. Tests:
  a 20,000-field definition plus tiny values stops at exactly the computed
  allowance in under a second; a 300-field mostly-zero slice of 3,000 decodes;
  the rollback test fails without the restore. Decoding 1000 Points went from
  ~775 µs to ~420 µs as a side effect.
- **D5 (b4856bd).** `Schema.ref(() => S)` / `SchemaRef<S>`; `InferSchema`
  types a ref as the struct or `null`. go_verify: linked list, two mutually
  recursive types, a tree, from TS schemas and from decoded Go values
  (fixture `struct_recursive`).
- **D2 (2979d7d).** `GobInterface(goName, type, value)` for any value in an
  interface position; on its own it is a top-level interface value (type ID
  8). go_verify registers `map[string]int` and `[]interface{}` and covers
  int, string, float64, bool, []int, []string, map[string]int, a struct,
  nesting, nil and a stream of top-level GobInterfaces. Layout matches Go's
  `iface_scalars` and `iface_top_level` message for message.
- **D6 (7a6a897).** `map[any]int{nil: 1, "a": 2}`: fixture `map_nil_key`, TS
  round trip, go_verify `map_any_int` from a TS-built map and from the decoded
  Go map.
- **D10 (992d2b4).** CHANGELOG.md (v0.1.0); go.mod/go.sum moved to `tests/`
  as module `gobts/tests` (fixtures regenerate with `go -C tests run
  generate_testdata.go`); install docs point at the release tarball and
  `github:codepuke/gobts#v0.1.0`, never `npm install gobts`; `prepare` script.
  Tarball built with `npm pack` from a clean `git archive` of 992d2b4 and
  smoke-tested with node 24 and bun 1.3 (install, run, consumer type check),
  plus a `git+file` install that ran `prepare`. Not committed, not tagged.

### 10. Open items found during #9 (resolved by #11 and #12)

- ~~**Decoded interface values lose their Go name.**~~ Resolved for structs by
  #11 (P5, `GobObject.goName`), and for every value by #12 (N1, 9c61291):
  `DecodeOptions.wrapInterfaces` returns each interface value as a
  `GobInterface`, opt-in, so the default is not a breaking change.
- **A codec's `kind` is not checked** against the wire's marshaler kind.
  Resolved by #11 (P8).
- ~~**`type S []S`**~~ (a cycle through composites only, no struct) decodes, but
  its decoded schema throws `GobDecodeError` when read: there is no struct to
  hang a `Schema.ref` on. #11 made the schema `undefined`; #12 (N2, 1e49bc9)
  resolved it: `SliceOf(() => S)` describes it, the decoder builds such
  descriptors, and the value re-encodes.
- ~~**The budget's cost on hostile input**~~ is inherent to its 64 slots per byte
  (now `DecodeOptions.zeroValueBudget`, #11 P3):
  a ~410 KB stream of tiny values against a wide definition takes ~2.6 s in
  Bun and ~3.9 s in Node before it is refused. Legitimate data near the limit:
  a slice of roughly 4,400 all-zero 300-field structs in one stream.
  Closed by #12 (N3, no code): those figures were measured after D1, so they
  already include per-type zero templates (`ZeroTemplate` and `copyTemplate`,
  src/decoder.ts:137-161; used in `_decodeStruct`, :623; built by
  `_zeroTemplate` and `_zeroValue`, :744-797). What is left is one slot per
  declared field per value, which only a shared-template overlay (store the
  sent fields, read the rest from the template) would remove: the "lazy"
  variant D1 rejected, which breaks object semantics. This also closes the
  round-2 "lazy shared zero templates" deferral.

### 11. Round-2 review items (done 2026-12-11)

From the lead's round-2 spec (P1-P8, G1-G9), which built on the review of
the three ports.

- **P8** (aa6f6ef): a codec's `kind` is read both ways. The decoder applies a
  codec only to wire values of its kind; the encoder's top-level kind comes
  from the codec; a conflicting explicit `marshalerKind` is a
  `GobEncodeError`. G1 (`time.Time` implements both interfaces) with it.
- **G9** (79ae321): Encoding and Decoding is page 01, Schemas and Types 02.
- **type S []S** (a78a1c8): `GobObject.schema` is `undefined` rather than a
  throwing getter; encoding it is a `GobEncodeError`. Fixture
  `struct_slice_cycle`.
- **P5** (b98d800): `GobObject.goName`, the interface name order (goName,
  then the registry, then the bare name), `register()` keyed by the schema's
  name. Fixtures `iface_any_point`, `iface_any_ptr_point` (fresh process,
  `gob.Register(&Point{})`); go_verify `iface_types`, `iface_types_ptr`.
- **P3** (2288170): `DecodeOptions.zeroValueBudget` and
  `DEFAULT_ZERO_VALUE_BUDGET`. Fixtures `zero_value_budget_fits` and
  `zero_value_budget_exceeds` (5,156 and 5,157 all-zero `Wide300`), byte for
  byte the same as pygob's and gobdotnet's. The arithmetic is in
  `tests/generate_testdata.go`.
- **P1** (bc57895): marshaler values without a name, documented with the
  manual codec route; fixture `time_unnamed` (fresh process).
- **P4, G6, G7** (1f66c19), **P2, G4, P6** (9b60524), **G2, G5** (9e45ab9),
  README (86ae62e), **P7** (d5a7de0, and in each docs commit): limits table,
  re-measured performance, overview, errors table, type ID 64/65,
  cross-links, no em-dashes.
- ~~Open: `package.json` has no top-level `types`/`main` (only `exports`), so
  consumers on `moduleResolution: "node"` (node10) find no types.~~ Resolved
  by the lead in 9e25a0e (v0.1.0).

### 12. Round-3 items (done 2026-12-11)

From the lead's round-3 spec (spec_ports3.md) and the judge's rulings
(judge_ports3.md), which override it. gobts's order: N4, N2, N1, N10, N8;
N3 needed no code.

- **N4** (074e14c): an absent array field decodes to `null` (Go omits an
  array field only as a nil `*[N]T`), and the encoder throws `GobEncodeError`
  naming the type's length and the count for an array of any other length,
  wherever it is. An array field is omitted only when null. Fixture
  `struct_array_fields`; go_verify `array_fields`.
- **N2** (1e49bc9): `SliceOf(() => S)`, `ArrayOf(() => A, n)`,
  `MapOf(key, () => M)`, type `ElemType`; the element is a getter that
  resolves once. The decoder's `WireSchemas` caches one descriptor per type
  ID, a collection before its element, so `type S []S` describes itself;
  `Indescribable` is gone and a decoded `GobObject.schema` is never
  undefined. The encoder's `_typeSignature` names a collection it re-enters
  by identity, and a collection gets its ID before its element. Fixtures
  `cycle_fields`, `cycle_top_level`; go_verify `slice_cycle`,
  `cycle_fields`, `cycle_top_level`.
- **N1** (9c61291): `DecodeOptions.wrapInterfaces`; every non-nil interface
  value decodes to `GobInterface(name as sent, cached descriptor, value)`,
  structs included. Fixtures `iface_wrap_fields`, `iface_wrap_top_level`
  (fresh processes) and `map_any_typed`; go_verify `box_typed`, `any_typed`,
  `map_any_typed` print `%T`, so a changed type fails the round trip.
- **N10** (bbd7953): `.github/workflows/test.yml`; every command run locally
  in a clean clone; actionlint 1.7.12 clean.
- **N8** (0b6bec5): CHANGELOG `## v0.2.0`, package.json 0.2.0, install
  snippets; #11's package.json item marked resolved. Release assets left to
  the lead.
- **N3**: closed without code (see #10).
- codepuke: docs pages 00, 01, 02, 04 and 05 changed; no topic or marker
  changed (17/17 markers, topic set equal to the docs references). The
  maintainer runs the sync.

### 13. Open items found during #12 (resolved by #14)

- ~~**Without `wrapInterfaces`, an interface value whose concrete type ID is 8
  (the interface type itself) decodes**, as the nested interface value it
  holds. Go rejects such a stream (a registered type is never an interface).
  With the option it is a `GobDecodeError`. Left alone: a behaviour change
  outside the rulings. Repro: the stream `0d 10 00 06 6d 61 69 6e 2e 58 10
  02 00 00` (a top-level interface named `main.X`, concrete type 8, holding
  a nil interface) decodes to `null` with the default options.~~ Resolved
  by #14 (S8, aca3af0): a `GobDecodeError` with or without the option.

### 14. Round-4 items (done 2026-12-26)

From the round-4 bug hunt (hunt-gobts/REPORT.md, T1-T13), the lead's
triage (triage_ports4.md) and the judge's rulings (judge_ports4.md), which
override it. Order: S1+T3, S5/T11, S2, S6, S7, S13, S4, S3, S8, S9, S12,
T4, T7, T8, X3, docs (T13), S11.

- **S1, T3** (c27bbfb): struct schemas map to a representative (identical
  name and fields, compared co-inductively); type IDs, definitions and
  `register()` are keyed by it. Collections are keyed by kind, element/key
  type IDs and length; a re-entered collection reserves its ID and registers
  its key. Fixtures `samename_pair`, `samename_fields`, `samename_stream`,
  `samename_iface` (Go packages `tests/samename/{a,b,c}`); go_verify
  `samename_*`, `twins`, `point_map`, `nodes`, `wsa`.
- **S5, T11** (b0ffe6c): every value is checked against its field type, with
  the position in the message; unknown struct keys are errors; user-code
  errors are wrapped; interface-slot errors name the value's kind.
- **S2, T2** (617e705): an empty `Map` field is sent. Fixture
  `struct_empty_map`; go_verify `has_map`.
- **S6, T6** (3090953): top-level inference treats `null`/`GobInterface`
  anywhere as an interface; `encode(null)` writes `03 10 00 00`. Fixtures
  `slice_any_nil_first`, `map_string_any_nil`, `map_nil_key_last`,
  `iface_nil_top_level`; go_verify `map_string_any`.
- **S7** (8732ab6): interface type names over 1,024 UTF-8 bytes are refused.
- **S13** (c150b83): lone surrogates are a `GobEncodeError`.
- **S4, T10** (3ce0f32): `EncodeOptions.maxDepth`, counted as the decoder
  counts; stack exhaustion is a `GobEncodeError`; a Node subprocess test
  (`tests/node/deep_interface.mjs`) checks the default under Node's stack.
- **S3, T5** (62f8830): registry factory errors are wrapped.
- **S8, X1** (aca3af0): concrete type ID 8 is always a `GobDecodeError`.
- **S9, T9** (9282187): framing errors are fatal and sticky.
- **S12** (426ef16): a map that loses entries to equal keys is a
  `GobDecodeError`. Fixture `map_nan_keys`.
- **T4** (0f67479): `feed()` is amortized linear (16 MiB in 16 KiB chunks:
  5.7 s before, about 40 ms after).
- **T7** (ba13510): generic `SliceField`/`MapField`/`ArrayField`/`ElemType`;
  `InferSchema` types collection elements.
- **T8** (c9542fe): `DecodeOptions.registry` is copied.
- **X3** (dcd4cf8): `bun run test` is `bun test --timeout 30000`, in CI and
  `prepublishOnly`.
- **T13** (cddd52a): absent marshaler fields documented (no code change, per
  the ruling).
- **S11** (31cc955): checked, and documented: V8 and JSC hash number and
  bigint `Map` keys without a seed, so keys brute-forced offline flood
  insertion (20,000 bigint keys: 1.2 s under Node 24 against 5 ms; 20,000
  doubles: 0.4 s under Node, 0.3 s under Bun). No cheap fix keeps decoded
  maps plain `Map`s; no limit added. The probes (a Go key finder for V8's
  `ComputeLongHash` and JSC's `wangsInt64Hash`, and a timing script) are in
  the round's scratchpad, `s11/`.
- **S10**: no change needed (gobts stages each `encode()` and rolls back its
  sent types; the judge verified it).
- CHANGELOG `## v0.2.0` extended (breaking changes listed), PRD and every
  docs page that describes a change updated; codepuke: no topic or marker
  changed (17/17 markers, topic set equal to the docs references).

### 15. Open items found during #14

- **Resolved (lead, 2026-12-26): CLAUDE.md now says what the encoder validates and that CI runs `bun run test`.** Was: CLAUDE.md is out of step with two changes, and was left to the user.
  The brief asked this session to update it; CLAUDE.md is the agent's own
  instruction file, so it was not edited without the user. Suggested text:
  in "Core design rules", replace "No runtime validation of values against
  schemas — that's Zod's job." with "Decoded values are not validated
  against schemas (that's Zod's job). The encoder does check each value it
  writes against its field type, since JavaScript's conversions would write
  garbage: the JavaScript types the decoder produces (plus safe integer
  numbers for ints), Maps for maps, plain objects or GobObjects with no
  unknown keys for structs; anything else is a GobEncodeError." In "Testing
  workflow", the CI line says `bun test`; it is now `bun run test` (`bun
  test --timeout 30000`).
- **`register()` with identical schemas under two names keeps the last.**
  Since S1, two identical schemas are one type, so `register('a.Point', A)`
  then `register('c.Point', C)` with `A` and `C` equal leaves only
  `c.Point`. Go itself cannot tell such types apart on the wire either; a
  GobObject's `goName` or a `GobInterface` names each. Not changed; maybe
  throw on a conflicting re-registration.
- ~~**A `GobEncoded` in a `Marshaler` slot of another kind is written as it
  is.** `_marshal` returns a `GobEncoded`'s bytes without comparing its
  `kind` with the slot's, so `GobEncoded('UUID', bytes, 'binary')` in a
  `Marshaler('Time', 'gob')` field is written, and Go fails to decode it.
  Type names cannot be compared (Go often sends none), but kinds could.~~
  Fixed in the commit after 9bff40d: a kind other than the slot's is a
  `GobEncodeError`; a top-level `marshalerKind` still relabels.
- **JSC's bigint `Map` hash was not probed** (only V8's, and both engines'
  number hashes); S11's documentation covers bigint keys in general.

### 16. Dev dependency update (done 2026-12-27)

Every dev dependency moved to its latest release, and CI to Bun 1.5.0.
`bun run test` 695 pass / 0 fail (19,883 `expect()` calls) under Bun
1.3.13 and Bun 1.5.0, before and after; both tsc checks, gofmt and
`go -C tests vet ./...` clean; every CI step run in clean clones with each
Bun.

- **typescript 5.9.3 -> 7.1.2** (b95aa16), the native compiler. TypeScript 6
  changed two defaults this repo relied on: `types` is now `[]`, so
  `tsconfig.json` lists `["bun"]`; `rootDir` is no longer inferred (TS5011),
  so `tsconfig.build.json` sets `./src`. The build emits the same 33 files;
  every `.d.ts` and `.js` matches 5.9.3's but for quote style (`'struct'`
  for `"struct"` in literal types, single-quoted import specifiers); the
  declaration maps drop an empty `sourceRoot` and gain segments, every old
  one mapping where it did. A packed tarball imports under Node 24 (every
  export path), and a consumer typechecks against it with TypeScript 5.4.5,
  5.9.3, 6.0.3 and 7.1.2 (NodeNext and bundler, `skipLibCheck` off). A
  `git+file` install ran `prepare` with 7.1.2 and built the same `dist/`.
- **fast-check 4.7.0 -> 5.0.1** (a62bb21). No default export (robustness
  tests import `* as fc`), and `fc.assert` always returns a Promise, so the
  twelve property tests are async and await it. Same properties, arbitraries
  and run counts.
- **@types/bun 1.3.12 -> 1.5.0** (7dbf4d7), specifier still `latest`.
- **Transitive** (2d6671c): pure-rand 8.4.2, @types/node 26.6.12,
  undici-types 8.14.1 (and 8.9.0 under @types/node).
- **CI: Bun 1.5.0** (3f0bd59). mitata 1.0.34, setup-bun v2.2.0,
  checkout@v7, setup-go@v7 and `tests/go.mod` (google/uuid v1.6.0) were
  already the latest.

### 17. Open items found during #16

- **Bun 1.5 writes `lockfileVersion: 2` when it creates `bun.lock`**, and
  Bun 1.3.13 ignores such a file ("Ignoring lockfile"; `--frozen-lockfile`
  fails). It keeps version 1 when it edits an existing one, so the
  committed lock (version 1) works with both. Regenerating the lock from
  scratch with Bun 1.5 ends 1.3.13 support for it.
- **The performance tables say "under Bun 1.3.13"** (README, docs page 05)
  and the hash-flooding figures "Bun 1.3": they are measurements and were
  not re-run, since the machine was under heavy load (load average 80-95
  on 32 threads). Re-measure on an idle machine to restate them for Bun 1.5.
- **CLAUDE.md says "TypeScript 5.4+"**; the toolchain is now TypeScript 7
  (5.4+ remains true for consumers of the `.d.ts`). Left to the user, with
  the suggested text in the session report.

---

## Decisions log

- **Project start**: Targeting Bun 1.1+ as the primary runtime and `bun test` as the primary test runner (matches the maintainer's stated preference for new TypeScript projects). Node 20+ and modern browsers are supported as a strict consequence of the zero-runtime-dependency rule — nothing in the code base uses Bun-specific APIs.
- **Project start**: `bigint` is the default representation for gob `int` and `uint`. Rejected "number if safe, bigint otherwise" — nondeterministic decoded types are a worse DX than `Number(x)` when narrowing.
- **Project start**: No decorators. Rejected stage-3 decorators (`@gobStruct`) because they require specific `tsconfig.json` settings and complicate consumer builds. `Schema` + `InferSchema<S>` is idiomatic, decorator-free, and works in any TS config.
- **Project start**: ESM only — rejected dual ESM/CJS publish to avoid doubling the build and test surface. CJS consumers use dynamic `import()`.
- **Project start**: `Date` for `time.Time` (with documented millisecond precision and offset loss). `Temporal` is forward-looking but not yet baseline; a `TemporalTimeCodec` can ship later as an additive change.
- **Project start**: `string` (canonical hyphenated lowercase) for `uuid.UUID`, not `Uint8Array`. Matches `crypto.randomUUID()` output and is JSON-friendly.
- **2026-12-11 (D7)**: A codec that recognises bytes it cannot represent returns `KEEP_ENCODED` rather than throwing, so the value stays a `GobEncoded` and round-trips. `TimeCodec` uses it for times beyond `Date`'s range and, since Go does not validate it, a nanosecond field outside [0, 1e9).
- **2026-12-11 (D7)**: Codec errors are always wrapped in `GobDecodeError` (with `cause`), even a `GobDecodeError` subclass such as `UnexpectedEndOfStreamError`, so a codec cannot make a complete message look truncated.
- **2026-12-11 (D7)**: `GobObject.schema` is built lazily from the wire types, once per type and shared by every value of it; unnamed wire types become `Schema`s with an empty name, told apart by identity in the encoder.
- **2026-12-11 (D3)**: Strict UTF-8 also covers type names and interface names, which are Go strings too.
- **2026-12-11 (D1)**: The hostile-input test uses a 20,000-field definition rather than the spec's example of 50,000, to keep the run under a second in Bun; it exercises the same bound.
- **2026-12-11 (D2)**: The decoder keeps returning interface values unwrapped; `GobInterface` is encode-side only.
- **2026-12-11 (D10)**: The Go tooling's module path is `gobts/tests`, not a URL, so nothing can mistake it for an importable module.
- **2026-12-11 (round 2, P3)**: `zeroValueBudget` accepts a non-negative integer or `Infinity`; a fraction is a `RangeError` too (the spec named negative and NaN), since a fractional rate would make the budget fractional for no use. `Infinity` skips the arithmetic (`Infinity * 0` is NaN).
- **2026-12-11 (round 2, P3)**: The shared threshold N is 5,156: 1,048,576 + 64 x (13 + 2,612 + N + 6) - 300 x N >= 0 holds up to N = 5,156.6. The fixtures come from a fresh Go process (`generate_testdata -fresh <name>`), so their type IDs are 64 and 65 like the siblings', and they carry the siblings' names.
- **2026-12-11 (round 2, P8)**: An explicit `marshalerKind` that differs from the codec's kind throws rather than winning, since Go would reject the bytes; a `GobEncoded` keeps its own kind unless `marshalerKind` overrides it.
- **2026-12-11 (round 2, P5)**: When a `GobObject` in an interface slot has neither `goName` nor a registered name, the encoder writes its bare type name, which Go reads only after `gob.RegisterName`. An empty name is a `GobEncodeError`.
- **2026-12-11 (round 2, P5)**: `register(goName, schema)` is keyed by `schema.name`, so a `GobObject` whose `type` is that name finds it; test fixtures now use bare names (`'Point'`, not `'main.Point'`) for `GobObject.type`.
- **2026-12-11 (round 2, G6)**: Performance numbers re-measured under Bun 1.3.13; the 1000-Point decode is ~440 µs on the round-1 code too, so the older 318 µs was from an earlier build. The 2x-of-JSON target is no longer claimed in the user docs; the PRD keeps its original target as history.
- **2026-12-11 (round 2, G2)**: The errors table lists `TypeError` and `RangeError` as JavaScript's own errors for values that do not fit their field type, since gobts does not validate values against schemas.
- **2026-12-11 (round 3, N4)**: The array length error reads "array value needs exactly N elements, its type's length, got M". `[]` for an array field is no longer silently omitted: Go would read it as an array of zeros, so it is an error like any other count.
- **2026-12-11 (round 3, N2)**: The decoder builds its collection descriptors with the public factories and an element function, and sets the element right after caching the descriptor, so a definition that cannot be described fails while the descriptor is built (a `GobDecodeError`), never later in a getter. A failed build caches nothing, and descriptors built during a `decode()` that is rolled back are forgotten with the types, so a retried value cannot meet a stale descriptor.
- **2026-12-11 (round 3, N2)**: ~~Cyclic collection descriptors are keyed by identity, so two separately built descriptors of one Go type get two type IDs in one stream. That is valid gob and Go reads it.~~ Wrong (round-4 T3): Go refuses a stream in which one field's type reaches a Go type through two IDs (`compatibleType`'s `inProgress` check), as `F: SliceOf(A)` with `A = ArrayOf(() => SliceOf(A), 2)` did. Since S1 (round 4), collections are keyed by element type IDs, and a re-entered one registers its key for its reserved ID, so that case shares one ID; two separately built descriptors of one self-referential type still get two, which is documented (build it once). Go also reads a top-level `[]S`, which is what `encode(s, { elemType: S })` writes, into an `S`.
- **2026-12-11 (round 3, N2)**: A hostile map type whose key type contains the map is a `GobDecodeError` when described; Go map keys cannot contain their map.
- **2026-12-11 (round 3, N1)**: With `wrapInterfaces`, the value is decoded before its descriptor is built, so a corrupt value reports the same error as without the option. A non-boolean `wrapInterfaces` is a `RangeError`, like the other options. The encoder's top-level inference treats a `GobInterface` as `GOB_INTERFACE`, so a decoded `[]any` or `map[any]T` re-encodes with no options.
- **2026-12-11 (round 3, N1)**: The fixtures that register types (`iface_wrap_fields`, `iface_wrap_top_level`) come from fresh processes; `map_any_typed` needs only Go's built-in names, so it is appended to the main run with `genSorted`. The Go types are `Celsius`, `Box{V any}`, and for N2 `SM map[string]SM`, `SA [2][]SA` and `Cycles{S; M SM; A SA}` (the generator already had `M` and `A`).
- **2026-12-11 (round 3, N10)**: CI pins Go 1.27.x and Bun 1.3.13 (Bun 1.5.0 since 2026-12-27), the toolchains the suite was run with locally, rather than `tests/go.mod`'s `go 1.21`. It builds go_verify once before the tests (Bun's default 5 s per-test timeout cannot be raised in bunfig.toml).
- **2026-12-11 (round 3, N8)**: The version bump and install snippets were done here, as the lead's brief for this round asked; the tag and the release tarball are the lead's.

- **2026-12-26 (round 4, S1)**: The representative is the first schema met whose definition is identical; candidates are those with the same field count and name, and a comparison assumes a pair under comparison equal, so recursive schemas terminate. Struct definitions are written from the representative. `register()` keeps one registration per representative, the last.
- **2026-12-26 (round 4, S5)**: Error positions read `Outer.Items[3] > Point.X`; map entries are `[key]` and `[key k]` for scalar keys, `[entry n]` otherwise; a path over 17 positions is shortened in the middle. String values are never quoted in messages (they may be secrets). A codec must return a `Uint8Array`. Field values are read with `fields[name]`, so class instances with getters work; unknown keys are found with `for...in`.
- **2026-12-26 (round 4, S4)**: The depth check sits in `_writeFieldValue` itself, not a wrapper, to keep one frame per level, as the decoder does. Under Node's default stack the encoder writes about 1,300 levels of a linked list through interface values; Bun about 6,500. `isStackOverflow` uses no regular expression: V8 compiling one lazily near the stack's end threw a SyntaxError ("Stack overflow"), which is now recognised too.
- **2026-12-26 (round 4, S9)**: `tryDecode()` after a framing error calls `decode()`, which throws, so `for...of` cannot end quietly. `feed()` still accepts bytes after it.
- **2026-12-26 (round 4, S12)**: The check compares `Map.size` with the wire count after the map is read; the error skips the value as other corrupt data does. Fixtures that never decode now (`map_invalid_utf8`, `map_nan_keys`) are left out of the truncation and wrapInterfaces sweeps.
- **2026-12-26 (round 4, T4)**: The constructor keeps the caller's array without copying and never writes to it; the first `feed()` copies into a buffer of the decoder's own (at least 4 KiB, twice what it needs).
- **2026-12-27 (deps)**: TypeScript 7 rather than the latest 6.x: it does everything this repo needs (both tsc configs, the build with declarations and declaration maps, `rewriteRelativeImportExtensions`, `prepare` on install from git). The build inherits `types: ["bun"]`, as it inherited the automatic `@types` inclusion before.
- **2026-12-27 (deps)**: `@types/bun` keeps the `latest` specifier (`bun update` rewrote it to `^1.5.0`; reverted). The lock is written by Bun 1.3.13, at `lockfileVersion: 1`, which both CI's Bun 1.5.0 and a local 1.3.13 install from with `--frozen-lockfile`.

---

## Session handoff template

### YYYY-MM-DD (Session N)
- Worked on: _(phase, component, specific task)_
- Completed: _(files created / modified, tests added, bugs fixed)_
- Partial / blocked: _(anything unfinished or blocked, and why)_
- Next session: _(what to do first in the next session)_

### 2026-08-20 (Session 3)
- Worked on: codepuke documentation integration — snippet markers and `docs/` pages.
- Completed:
  - New `examples/` directory with 6 doc-shaped test files defining 16 snippet
    topics. Regions wrap clean bodies; imports and assertions stay outside the
    markers. Picked up by `bun test` automatically (no `bunfig.toml` here).
  - New `docs/` with 6 numbered pages (`00-overview` … `05-limitations`),
    condensed from README.md, using `:::examples <topic>` in place of inline ts
    fences. All 16 topics referenced; README.md left untouched.
  - `tsconfig.json`: added `examples/**/*` to `include` so `bunx tsc --noEmit`
    actually covers the examples. `tsconfig.build.json` still builds only
    `src/**/*`, so examples never ship to `dist/`.
  - `CLAUDE.md`: new "Documentation snippets" section plus layout entries.
  - `src/types.ts`: `SemanticField<T>` variance fix (Discovered work #1).
- Verified: `bun test` 305 pass / 0 fail across 15 files; `bunx tsc --noEmit`
  clean apart from the two pre-existing `tests/encoder.test.ts` errors;
  16 `snippet:start` / 16 `snippet:end`, all marker lines conforming;
  defined topic set == referenced topic set; nothing in `../codepuke` touched.
- Partial / blocked: Discovered work #2 (interface factory registration) left
  open — it is a decoder behaviour question, not a docs one.
- Next session: decide #2, then decide whether README.md should point at the
  published docs pages rather than duplicating them.

### 2026-08-20 (Session 3, continued)
- Worked on: Discovered work #2 — interface-value factory registration.
- Completed: decoder fix (`src/decoder.ts`), 4 regression tests, README
  "Which name to register" rewrite, `docs/04-go-interop.md` update.
- Verified: `bun test` 309 pass / 0 fail; `go_verify` 17 pass (Go on PATH);
  `bunx tsc --noEmit` clean apart from the two pre-existing
  `tests/encoder.test.ts` errors (Discovered work #3).
- **New, needs a decision:** `../codepuke/content/manifest.json` changed under
  us. `gobspect` has since landed 19 snippet topics, so the "no ids to reuse"
  finding that drove this session's id choices is now stale. Four of our 16 ids
  match gobspect exactly (`encode-struct`, `decode-struct`, `encode-slice`,
  `encode-map`); several are near-misses that must be renamed to gobspect's
  spelling, and its fixture data differs from ours. See "Discovered work" #5.

### 2026-08-20 (Session 4)
- Worked on: cross-port snippet data harmonization (Discovered work #5 → #6).
- Completed: merged `stream-encode`/`stream-decode` into `stream-multiple-values`
  on the canonical Point stream; `end-of-stream` moved to the same stream;
  `define-schema` trimmed to Point only; new topics `encode-scalars` and
  `zero-fields-omitted`; docs pages 02 and 04 updated; sections 4/5/6 of this
  file updated. Working tree left dirty on purpose — the maintainer commits.
- Verified: `bun test` 310 pass / 0 fail; 17 `snippet:start` / 17 `snippet:end`;
  no duplicate topic ids; defined topic set equals the docs-referenced set; no
  `stream-encode`/`stream-decode` id remains in `examples/` or `docs/` (the old
  ids survive only as history in this file).
- Next session: nothing new — codepuke-side sync (`sources.json` + `cmd/sync`)
  still pending, as recorded in section 5.

### 2026-12-11 (Session 5)
- **Summary:** ported the gobspect sweep's wire-format fixes. Nested interface
  values now decode (the decoder ports encoding/gob's shared-cursor
  `decodeTypeSequence`/`decodeInterface`) and encode in a layout Go accepts (the
  encoder ports `encodeInterface`/`sendTypeDescriptor`); type IDs, deltas,
  counts, message length and nesting depth are validated; truncation is
  `UnexpectedEndOfStreamError`, distinct from a clean `EndOfStreamError`. New
  public API: `UnexpectedEndOfStreamError`, `DecodeOptions.maxDepth`,
  `DEFAULT_MAX_DEPTH`, `MAX_MESSAGE_SIZE`.
- Worked on: Discovered work #7 (brief from the gobspect sweep lead).
- Completed: commits 4f9de6f (encoder), 06db3dc (decoder + hardening +
  fixtures), c738d35 (tsc errors, Discovered work #3), 73e67ee (docs, PRD,
  CLAUDE.md). New tests: `tests/interfaces.test.ts`,
  `tests/robustness.test.ts`, go_verify cases `container_stream`,
  `iface_stream`, `iface_slice_stream`; six Go-generated `iface_*` fixtures.
  81 of the new tests fail on the pre-fix code.
- Verified: `bun test` 407 pass / 0 fail (go_verify ran, Go 1.27 on PATH);
  `bunx tsc --noEmit` and `bunx tsc -p tsconfig.build.json --noEmit` clean;
  17/17 snippet markers, topic set equals the docs-referenced set; fixture
  generator deterministic for the new fixtures (`map_int_string.gob` still
  churns on regeneration because of Go map order — reverted, not regenerated).
  `dist/` is gitignored and untouched.
- Partial / blocked: nothing blocked. Open questions in Discovered work #8.
- Next session: Discovered work #8.

### 2026-12-11 (Session 6)
- Worked on: the cross-port decisions D1-D10 from the lead (decisions_final.md),
  in the order D9, D7, D3, D1, D5, D2, D6, D10. See Discovered work #9.
- Completed: commits 3e67a48 (D9), adbfb14 (D7), 3f452e9 (D3), 3b19c2a (D1),
  b4856bd (D5), 2979d7d (D2), 7a6a897 (D6), 992d2b4 (D10). New test files:
  `tests/marshalers.test.ts`, `tests/strings.test.ts`,
  `tests/recursive.test.ts`, `tests/gobinterface.test.ts`; new Go fixtures
  `struct_event`, `time_edges`, `map_struct_key`, `map_invalid_utf8`,
  `string_bom`, `struct_recursive`, `map_nil_key`; go_verify cases
  `event_stream`, `map_struct_key`, `linked_list`, `mutual`, `tree`,
  `iface_any_stream`, `map_any_int`. New public API: `GobInterface`,
  `Schema.ref`/`SchemaRef`, `GobEncoded.kind`/`MarshalerKind`, `KEEP_ENCODED`,
  `GobObject.schema` (now set), `DecodeOptions.stringErrors`.
- Bugs found and fixed on the way: `TextDecoder` stripped a leading BOM from
  every decoded string; `GobObject.schema` was documented but never set.
- Verified: `bun test` 487 pass / 0 fail (go_verify ran, Go 1.27 on PATH);
  both tsc checks clean; 17/17 snippet markers, topic set equals the
  docs-referenced set; the fixture generator is deterministic from `tests/`.
- Release assets (not committed): `gobts-0.1.0.tgz`, its `.sha256` and
  `release-notes-v0.1.0.md` (the CHANGELOG entry), left for the lead in the
  session scratchpad.
- Partial / blocked: nothing. Not pushed, not tagged, no release created.
- Next session: release v0.1.0; then Discovered work #10.

### 2026-12-11 (Session 7)
- Worked on: the round-2 spec (spec_round2.md, triage.md, the gobts review
  report). See Discovered work #11 for the items and commits.
- Completed: P1-P8, G1-G9 and `type S []S`. New fixtures `struct_slice_cycle`,
  `iface_any_point`, `iface_any_ptr_point`, `time_unnamed`,
  `zero_value_budget_fits`, `zero_value_budget_exceeds`; the generator's
  `-fresh` mode re-runs itself for fixtures that need a fresh Go process. New
  API: `GobObject.goName`, `DecodeOptions.zeroValueBudget`,
  `DEFAULT_ZERO_VALUE_BUDGET`.
- Verified: `bun test` 519 pass / 0 fail with go_verify; both tsc checks
  clean; `go -C tests vet ./...` and gofmt clean; the generator is
  deterministic; 17/17 snippet markers, topic set unchanged and equal to the
  docs references; relative links and anchors in README and docs resolve.
- Release assets rebuilt in the session scratchpad.
- Partial / blocked: nothing. Not pushed, not tagged, no release created.
- Next session: release v0.1.0; then the open items in #10 and #11.

### 2026-12-11 (Session 8)
- Worked on: the round-3 rulings for gobts (judge_ports3.md over
  spec_ports3.md), in the order N4, N2, N1, N10, N8, with N3 closed. See
  Discovered work #12.
- Completed: commits 074e14c (N4), 1e49bc9 (N2), 9c61291 (N1), bbd7953 (N10),
  0b6bec5 (N8), and this PROGRESS update. New test files `tests/arrays.test.ts`
  and `tests/wrapinterfaces.test.ts`; N2 tests in `tests/recursive.test.ts`;
  hostile-descriptor tests and a `wrapInterfaces` fuzz run in
  `tests/robustness.test.ts`. New fixtures `struct_array_fields`,
  `cycle_fields`, `cycle_top_level`, `map_any_typed`, `iface_wrap_fields`,
  `iface_wrap_top_level`; go_verify cases `array_fields`, `slice_cycle`,
  `cycle_fields`, `cycle_top_level`, `box_typed`, `any_typed`,
  `map_any_typed`. New API: `DecodeOptions.wrapInterfaces`, element type
  functions for `SliceOf`/`MapOf`/`ArrayOf`, `ElemType`.
- Verified: `bun test` 568 pass / 0 fail with go_verify (Go 1.27.5); both tsc
  checks clean; `go -C tests vet ./...` and gofmt clean; the generator is
  deterministic (regenerating changes no fixture); 17/17 snippet markers,
  topic set unchanged; every CI command run in a clean clone; actionlint
  clean. One run of eight under heavy machine load had one failing test that
  did not recur (most likely a go_verify call past Bun's 5 s default).
- Partial / blocked: nothing. Not pushed, not tagged; release assets not
  rebuilt (the lead's).
- Next session: release v0.2.0; then #13.

### 2026-12-26 (Session 9)
- Worked on: the round-4 rulings for gobts (judge_ports4.md over
  triage_ports4.md and hunt-gobts/REPORT.md). See Discovered work #14.
- Completed: commits c27bbfb (S1, T3), b0ffe6c (S5, T11), 617e705 (S2),
  3090953 (S6), 8732ab6 (S7), c150b83 (S13), 3ce0f32 (S4), 62f8830 (S3),
  aca3af0 (S8), 9282187 (S9), 426ef16 (S12), 0f67479 (T4), ba13510 (T7),
  c9542fe (T8), dcd4cf8 (X3), cddd52a (T13), 31cc955 (S11), and the
  CHANGELOG/PRD/PROGRESS commit. New test files `tests/typeidentity`,
  `typechecks`, `maps`, `inference`, `depth`, `decodererrors`, `feed` and
  `infertypes` (`.test.ts`), and `tests/node/deep_interface.mjs`. New
  fixtures `samename_pair`, `samename_fields`, `samename_stream`,
  `samename_iface`, `struct_empty_map`, `slice_any_nil_first`,
  `map_string_any_nil`, `map_nil_key_last`, `iface_nil_top_level`,
  `map_nan_keys`; Go packages `tests/samename/{a,b,c}`; go_verify cases
  `samename_pair`, `samename_fields`, `samename_stream`, `samename_iface`,
  `twins`, `point_map`, `nodes`, `wsa`, `has_map`, `map_string_any`. New
  API: `EncodeOptions.maxDepth`; `encode(null)`; generic collection
  descriptor types.
- Verified: `bun run test` 691 pass / 0 fail with go_verify (Go 1.27.5);
  both tsc checks clean; gofmt and `go -C tests vet ./...` clean; the
  generator is deterministic (regenerating changes no fixture); 17/17
  snippet markers, topic set unchanged; relative links and anchors resolve;
  encode/decode speed unchanged within noise (1000 Points).
- Partial / blocked: CLAUDE.md not edited (see #15). Not pushed, not
  tagged.
- Next session: release v0.2.0; then #15.

### 2026-12-27 (Session 10)
- Worked on: the dev dependency update (Discovered work #16).
- Completed: commits b95aa16 (typescript 7.1.2), a62bb21 (fast-check
  5.0.1), 7dbf4d7 (@types/bun 1.5.0), 2d6671c (transitive refresh),
  3f0bd59 (CI on Bun 1.5.0), and this PROGRESS update.
- Verified: `bun run test` 695 pass / 0 fail under Bun 1.3.13 and 1.5.0,
  as before the update; both tsc checks, gofmt and vet clean; the
  generator is deterministic; `dist/` compared with TypeScript 5.9.3's;
  consumer checks from the packed tarball and from a `git+file` install.
- Partial / blocked: CLAUDE.md not edited (see #17); benchmarks not
  re-measured (#17). Not pushed, not tagged.
- Next session: watch the first CI run on Bun 1.5.0; then #15 and #17.
