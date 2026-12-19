---
title: 'Embedder licence ruling: keep the Apache/MIT policy, evaluate Qwen3-Embedding-0.6B, EmbeddingGemma stays internal only'
filing_code: 076-AT-DECR
date: 2026-12-18
acting_head_of_board: Jeremy Longshore (Intent Solutions); call delegated to the CTO session on 2026-12-18
resolves: 064-RA-REPT (retrieval model decision packet), option A
supersedes: nothing; 044-AT-DECR stands, including its EmbeddingGemma exclusion
status: binding decision record, supersedes only by explicit later DECR
license: Apache-2.0
---

# Embedder licence ruling

## Decision

**Option A from [064](064-RA-REPT-retrieval-model-decision-packet.md).** The Apache/MIT-only weight
policy in [044](044-AT-DECR-wave0-retrieval-reconciliation.md) stands. Evaluate
Qwen3-Embedding-0.6B (Apache-2.0) as the dense embedder. If it misses the floors below, evaluate
BGE-M3 (option B) against the same floors.

**EmbeddingGemma-300M is internal-only until it is replaced.** The incumbent may stay selected on
our own team server, serving our own company's brain. It is never distributed:

- not bundled in the plugin, the npm package or any release artifact;
- not downloaded or configured by the installer;
- not part of the business install kit (Track A Phase 6) or any customer install;
- not offered as a hosted service to anyone outside intentsolutions.io LLC.

Today none of these happen: the plugin calls a local embedder URL and falls back to lexical
retrieval when there is none, and only our own team server runs the embedder service. This record
makes that a rule, not an accident.

**Deadline:** the replacement is promoted, or dense is disabled on the team server, by
**2027-03-31**. The business install kit's stranger proof must not pass with EmbeddingGemma in it.

## Why

- **The product is going to other businesses.** Gemma's terms treat hosted functionality as
  distribution, require recipient terms and use-restriction flow-down, and incorporate a
  prohibited-use policy. Every customer install would carry that paperwork. Apache-2.0 carries none.
- **Our differentiator is govern plus receipts, not a particular embedder.** Dense retrieval
  fails open to lexical by design, so swapping the model is an engineering task, not a product risk.
- **044 already ruled on this.** Shipping EmbeddingGemma by default was a deviation, recorded in 064. This record resolves that deviation instead of rewriting 044.

**Continuing internal use is an accepted risk.** Running the incumbent binds us to the Gemma terms,
including the prohibited-use policy. Retrieval over our own documents is not a listed prohibited
use. Legal counsel may review this; the review does not block the evaluation.

## Evaluation scope (fixed before any run)

| Item        | Ruling                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Candidate   | `Qwen/Qwen3-Embedding-0.6B`, a GGUF conversion pinned by revision, size and SHA-256 in the weight manifest before the first run |
| Corpus      | the frozen `governed-brain-v1` labels and scope used by the incumbent's measurement                                             |
| Comparators | incumbent EmbeddingGemma, lexical baseline, reranked-BM25 baseline (044 requires the last)                                      |
| Metrics     | stratified Recall@10, nDCG@10, MRR; query-embed p95 latency; peak memory                                                        |
| Host        | the team server, idle window only (the runbook shows load skews dense recall: 0.9643 idle vs 0.7679 at load 9.5)                |
| Budget      | one model download, up to 1 GB; peak RSS at most 1.5 GB; at most 2 cores                                                        |
| Index       | a new isolated index; the live index and service stay untouched until promotion                                                 |

**Floors.** The candidate passes when, on the same snapshot and an idle host:

1. semantic Recall@10 and nDCG@10 are each within 0.03 of the incumbent;
2. both are at or above the reranked-BM25 baseline;
3. query-embed p95 latency is at most twice the incumbent's;
4. peak RSS is at most 1.5 GB.

A run that degrades (embedder timeouts under contention) renders no verdict and is repeated.
Failures and partial coverage are kept in the evidence, not discarded.

## Rollout boundary

Passing the evaluation authorizes a rollout PR, not a silent switch. The rollout:

- binds model identity, conversion revision, weight hash and size, tokenizer, prefixes, pooling,
  normalization and vector dimensions together;
- builds the new index alongside the old one, and refuses to mix incompatible model/index pairs;
- keeps the incumbent runtime, model and index for rollback until the new tuple has served a week;
- corrects the weight manifest's stale status wording, keeping the historical capture dates.

If both candidates miss the floors, return with the numbers. The fallback for customer installs is
lexical plus reranker without a dense arm, never EmbeddingGemma.
