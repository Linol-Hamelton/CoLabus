---
id: TOOL-protocol-index
version: 0.3
title: Addressable index of the decision log - advisory, derived, disposable
layer: L3
type: tool
status: active
owner_approval: PROTO-DEC-0184
decision: [PROTO-DEC-0184]
roles: [all]
stages: [any]
triggers: [decision-lookup, owner-directive]
inputs: [.ai/DECISIONS.md]
outputs: [decisions-index]
back_edges: []
enforcement: S
enforced_by: [.ai/bin/protocol-index.cjs]
script_candidate: yes
evidence_class: [A]
evidence: [PROTO-DEC-0044, PROTO-DEC-0034, .ai/bin/protocol-index.cjs:3, .ai/bin/protocol-index.cjs:7, .ai/bin/protocol-index.cjs:10, .ai/bin/protocol-index.cjs:17]
---

# TOOL-protocol-index Addressable index of the decision log

This draft record describes the decision-index interface. Activation is a separate owner act.

## Purpose

The decision log is append-only and never trimmed, so it grows without bound while every reviewer
needs the norms in it; this tool removes the cost of re-reading it to find which decision binds one
file, without ever letting a derived index become a second source of truth (FACT .ai/bin/protocol-index.cjs:5;
PROTO-DEC-0044 item 2).

What a block row says (rule 8): `in force`, `replaced in part` or `replaced`, and the blocks to read with it - the ones that
replace it, with the words that limit them when they replace a part, and the ones that refine it. A block that is neither
accepted nor replaced shows its Status words alone. A later text can change an item and name the block in no field, as
PROTO-DEC-0340 item 15 changes PROTO-DEC-0328 item 2 and PROTO-DEC-0254 item 2.

## Rules

- R-L3-protocol-index.1. The tool is the single script `.ai/bin/protocol-index.cjs`: it derives an index of `.ai/DECISIONS.md` into `.ai/runtime/decisions-index.md`, one deterministic first-sentence norm per block and a reverse index from path to the decisions that name it (FACT .ai/bin/protocol-index.cjs:184-233).
- R-L3-protocol-index.2. The source stays append-only and untouched; the index is derived, disposable, lives under `.ai/runtime/`, and is never a source of truth (FACT .ai/bin/protocol-index.cjs:7-8).
- R-L3-protocol-index.3. The output carries the sha256 of the file it was built from; a hash mismatch means the index is stale - discard it and read `.ai/DECISIONS.md`, never repair the index (FACT .ai/bin/protocol-index.cjs:8-10).
- R-L3-protocol-index.4. `--check` reports staleness without rewriting anything, so a certified read can verify its index before trusting it (FACT .ai/bin/protocol-index.cjs:306-318).
- R-L3-protocol-index.5. The index is advisory: never Evidence, never a gate input, never a verdict (PROTO-DEC-0044 item 4; PROTO-DEC-0034 item 1).
- R-L3-protocol-index.6. The script's only option is `--check`; every other flag is ignored and exits 0 instead of the standard's 2 (FACT .ai/bin/protocol-index.cjs:298) - an OPEN gap against the fail-closed rule of PROTO-DEC-0047 item 8.
- R-L3-protocol-index.7. The derived rows are a pure function of the source; two builds of one source differ in the build-time stamp alone (FACT .ai/bin/protocol-index.cjs:249).
- R-L3-protocol-index.8. A block row says, by the fields alone, `in force`, `replaced in part` or `replaced` and names the blocks to read with it (FACT .ai/bin/protocol-index.cjs:145-170); the text of the blocks decides.

## Steps

1. **Build** (any agent). Run the script without `--check` after `.ai/DECISIONS.md` changes; the derived rows come out deterministically from the source, with the build-time stamp as the only byte difference between two runs on an unchanged source (R-L3-protocol-index.7). Input: `.ai/DECISIONS.md`; output: the derived index.
2. **Verify** (the reader of the moment). Run with `--check` before trusting the index; a mismatch discards it (R-L3-protocol-index.3). Input: the index and its source hash; output: the staleness verdict.
3. **Read** (reviewer). Use the index to find blocks; the norm a block carries is read in `.ai/DECISIONS.md` itself - the index points at blocks and never restates them (PROTO-DEC-0044 item 2). Input: the index; output: the decision ids to open.

## Stop conditions

- A hash mismatch during a certified read: stop using the index, rebuild or read the source; the index is never repaired by hand (R-L3-protocol-index.3).
- A decision block the index cannot parse: the source is authoritative - record a `signal:procedure-gap` and read the source directly.

## Back edges

None; the tool derives and reports, it decides nothing and loops nowhere.

## Evidence

Decision basis: PROTO-DEC-0044 items 2 and 5 and PROTO-DEC-0034 item 1.
The derived index is advisory; the approved decision remains the source of truth.
No historical log-size measurement or measured saving is supplied.

## Risks

| Risk | Likelihood | Impact | Coverage | Cost | Residual |
|---|---|---|---|---|---|
| A stale index is treated as truth | medium | medium | the source sha256 in the output; `--check` (R-L3-protocol-index.3-4) | one check run | a reader who skips the check |
| A hand-edited index | low | high | the index is disposable under `.ai/runtime/` and rebuildable | one rebuild | a local edit that survives until the next mismatch |
| The block format of the source drifts | low | medium | the index fails to parse rather than guessing; stop condition above | one signal | an index that silently drops blocks |

## Change log

- 0.1 — 2026-10-05
- 0.2 — 2026-10-14
- 0.3 — 2026-12-27
