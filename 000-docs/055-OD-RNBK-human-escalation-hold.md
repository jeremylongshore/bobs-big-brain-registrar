# Human-Escalation Hold Runbook

**Document:** 055-OD-RNBK-human-escalation-hold
**Date:** 2026-10-04
**Status:** Active
**Scope:** the bounded human-escalation hold for ambiguous audience and secret decisions: the
`curator-cli holds` subcommands, `GET /api/holds`, `POST /api/holds/:candidateId/recommend` and
`POST /api/holds/:candidateId/resolve` (Epic K bead K6).
**Decision record:** [`053-AT-DECR`](053-AT-DECR-claim-level-audience-governance-k1.md). The
recommend / pipeline-owns split it reuses is umbrella `014-AT-DECR` (agent-reviewed capture inbox).

---

## 1. What a hold is for

Some audience and secret questions the deterministic pipeline can detect and cannot decide. The
content classifies as PII or credentials, or a member declares an audience members cannot read. A
rule that only flags cannot say whether the claim belongs in durable memory, or for whom.

Before K6 such a candidate was left in the inbox with no exit: the promote endpoint answered 422
"flagged for manual review" every time, and nothing offered the review. A hold is that exit, and
it is bounded. The candidate is neither promoted tenant-wide nor dropped. It waits for a person,
for a fixed release window. After that window it cannot be promoted; closure of a
release-advised hold additionally requires a recorded final escalation attempt (section 13).

## 2. Who changes state

| Step              | Who                                          | What is written                                           |
| ----------------- | -------------------------------------------- | --------------------------------------------------------- |
| Enter the hold    | a deterministic rule outcome                 | status `quarantined` + a `held` receipt                   |
| Recommend         | anyone with an admin token, a model included | a `hold_recommended` receipt, and nothing else            |
| Release (promote) | a person with admin or owner standing        | the memory + `promoted` receipt + `hold_resolved` receipt |
| Reject            | a person with admin or owner standing        | status `rejected` + a `hold_resolved` receipt             |
| Expire            | the clock                                    | status `rejected` + a `hold_resolved` receipt (`expired`) |

A model may recommend. Nothing a model emits changes a candidate's status, its audience or durable
memory. This is the same split `014-AT-DECR` set for the capture inbox, applied to the one question
that split left open: a person, not the pipeline, has to choose the audience.

Every state change and its hash-chained receipt commit in one transaction.

## 3. State model (no new status, no migration)

A candidate is on hold when both are true:

1. its status is `quarantined`, the existing "awaiting a human" status the capture inbox uses; and
2. the audit chain carries a `held` receipt for it and no `hold_resolved` receipt.

The `held` receipt is what bounds the hold. It records the triggers, the declared and recommended
audience, the pattern ids that fired (never the matched text) and `expiresAt`. Its actor is the
hold gate, because the rule outcome places the hold. When an approval request ran into the hold
(`POST /api/candidates/:id/promote`), `details.triggeredBy` names that caller. A member-quarantined
candidate with no `held` receipt is not a K6 hold and has no expiry; that queue is unchanged.

The hold `AuditAction` values (`held`, `hold_recommended`, `hold_resolved`, and
`hold_escalated`) live in the
`audit_events.action` column, which has no CHECK constraint. Nothing in the store schema changed.

## 4. What triggers a hold

`evaluateHoldTriggers` (`packages/policy-engine/src/hold/hold-triggers.ts`) is pure and takes no
model output. A hard reject is never softened into a hold.

| Trigger                             | Fires when                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `audience_narrowing_flag`           | the `audience_narrowing` rule flags: declared audience wider than the content calls for     |
| `sensitivity_gate_flag`             | the `sensitivity_gate` rule fires under a non-reject action (credentials or PII classified) |
| `secret_scan_flag`                  | a `secret_detection` rule fires under a non-reject action                                   |
| `audience_above_proposer_clearance` | a `member` proposal declares `admins` or `owner`                                            |

The first three depend on the tenant's policy. The last is structural and fires with no policy.

The intake stamp records `admin` or `member`, not owner standing, so an `admin` proposal declaring
`owner` is not held: the stamp cannot show the proposer is not the owner.

A flag from any other rule (`contradiction_check`, `content_sanitization`, `relevance_score`,
`source_trust`) is not a hold trigger. Such a candidate is left in the inbox exactly as before.

## 5. Bounds

| Bound                    | Default | Setting                  |
| ------------------------ | ------- | ------------------------ |
| Days a hold stays open   | 14      | `TEAMKB_HOLD_TTL_DAYS`   |
| Open holds per tenant    | 100     | `TEAMKB_HOLD_MAX_ACTIVE` |
| Recommendations per hold | 10      | fixed                    |

**Expiry resolves to the safe default.** Past `expiresAt` a hold can only be closed unpromoted:
the candidate is stamped `rejected` (the row and its content are kept) and a `hold_resolved`
receipt records `resolution: expired`. A release attempted after the bound is refused.
If any release recommendation exists, both the sweep and resolve path defer closure until
a completed final escalation attempt is recorded. Deferred candidates remain quarantined and
non-releasable; this does not extend the release window. A candidate is
held at most once: a resolved or expired hold is never reopened.

**Past the cap the gate fails closed.** A candidate that would be held is left in the inbox,
unpromoted, and the run reports it (`holdCapBlocked` in the batch result, `hold_cap_reached` from
the API). Resolve open holds and the next run holds it.

Within one curator run the cap is read once after it is first reached. A slot that a person
frees while that run is still going is picked up by the next run, not the current one. This errs
toward not holding, never toward promoting.

An unset or unparseable environment value falls back to the default; it never widens a bound. A
cap of `0` holds nothing and promotes nothing that would have been held.

## 6. CLI

```bash
# What is waiting (read-only)
curator-cli holds list --db ~/.teamkb/teamkb.db --tenant intent-solutions
curator-cli holds list --db ~/.teamkb/teamkb.db --tenant intent-solutions --json

# Preview a release: opens the store READ-ONLY and runs the whole gate
curator-cli holds resolve --db ~/.teamkb/teamkb.db --tenant intent-solutions \
  --candidate-id <uuid> --resolution release --audience admins \
  --actor jeremy --reason "customer contact, admins only" --dry-run

# Release for real
curator-cli holds resolve --db ~/.teamkb/teamkb.db --tenant intent-solutions \
  --candidate-id <uuid> --resolution release --audience admins \
  --actor jeremy --reason "customer contact, admins only"

# Reject
curator-cli holds resolve --db ~/.teamkb/teamkb.db --tenant intent-solutions \
  --candidate-id <uuid> --resolution reject --actor jeremy --reason "not worth keeping"

# Close everything past its expiry (never promotes)
curator-cli holds expire --db ~/.teamkb/teamkb.db --tenant intent-solutions --dry-run
curator-cli holds expire --db ~/.teamkb/teamkb.db --tenant intent-solutions
```

`--role <admin|owner>` sets the resolver's standing and defaults to `owner`: the operator at the
store file has owner standing, as loopback dev mode does. `--role member` is refused.

Exit codes: `0` done, `3` resolution refused or expiry awaiting final escalation, `2` usage error, `1` I/O failure.
For expiry JSON, `expired` counts closures (or proposed closures in dry-run), while
`escalation_required` counts deferred holds. Each item exposes `escalation_required` too.

After a release, export reconciliation and indexing remain separate operations. Release at
`tenant` alone does not establish search visibility: sensitivity restrictions can still exclude
the memory. A memory released to `admins` or `owner` stays out of the shared export tree (K2).

## 7. API

All three routes are admin-only. A member token gets 403.

| Route                                    | Purpose                                                      |
| ---------------------------------------- | ------------------------------------------------------------ |
| `GET /api/holds?tenantId=`               | list open holds                                              |
| `POST /api/holds/:candidateId/recommend` | attach a recommendation: `{ verdict, audience?, reasoning }` |
| `POST /api/holds/:candidateId/resolve`   | `{ resolution, audience?, reason, acknowledgeWider? }`       |

`resolve` takes a person. It answers 403 `human_required` to a token whose record carries
`"agent": true` in `tokens.json`, to the `teamkb-review-agent` actor, and to a body that declares
`actorType` `ai` or `system`. Mark every automation's token with `"agent": true`.

A hold that declares an audience above the caller's standing is left out of the listing (counted
in `hiddenAboveStanding`) and answers 404 to `recommend` and `resolve`.

`POST /api/candidates/:id/promote` on a candidate with a hold trigger now puts it on hold and
answers 422 `held_for_review`. `POST /api/candidates/:id/reject` on a held candidate answers 422
`on_hold`. Neither path can release or retire a held candidate, whoever calls it.

## 8. What a release does

A release is not a bypass. The released candidate goes back through the whole deterministic gate:
the disclosure floor, exact-hash dedup, the redaction check, origin attestation, import exclusion
and the tenant's policy.

- The person chooses the audience. The memory is promoted with it; the candidate row keeps what
  was proposed, and the `hold_resolved` receipt records both.
- The release resolves the flags the hold covers (`audience_narrowing`, `sensitivity_gate`,
  `secret_detection` under a flag action) and no others. A flag from any other rule refuses the
  release with `still_flagged`, and the hold stays open.
- A hard reject, a duplicate, redacted content, or content the disclosure floor refuses, refuses
  the release with `gate_refused`. Nothing is promoted and the hold stays open.
- An audience **wider** than the recommended tier is refused (`wider_than_recommended`) unless the
  request acknowledges it: `--acknowledge-wider`, or `"acknowledgeWider": true`. The receipt then
  records `overridesRecommendation: true`.
- The `promoted` receipt says "flags resolved by a human releasing a hold" and lists them. It does
  not say the candidate passed every rule.

## 9. Reading the receipts

```sql
-- Open holds
SELECT h.memory_id, json_extract(h.details_json, '$.expiresAt') AS expires_at,
       json_extract(h.details_json, '$.triggers') AS triggers
FROM audit_events h
WHERE h.action = 'held'
  AND NOT EXISTS (SELECT 1 FROM audit_events r
                  WHERE r.memory_id = h.memory_id AND r.action = 'hold_resolved');

-- How holds ended
SELECT json_extract(details_json, '$.resolution') AS resolution, COUNT(*)
FROM audit_events WHERE action = 'hold_resolved' GROUP BY 1;
```

`memory_id` on all hold receipts is the candidate's id. `curator-cli verify-audit-chain`
covers them like any other receipt.

## 10. Measured escalation rate

Measured through the recommended policy, on its own, and not blended into any precision or recall
figure. Both are pinned in tests, so a change shows up as a diff.

| Fixture                                      | Cases | Held | Rate  | Rejected | Other flag | Approved |
| -------------------------------------------- | ----- | ---- | ----- | -------- | ---------- | -------- |
| K3 hand-labeled audience fixture             | 29    | 9    | 0.310 | 11       | 1          | 8        |
| govern-decision adversarial set (dataset v1) | 33    | 3    | 0.091 | 14       | 4          | 12       |

The K3 fixture is built to exercise the audience rule, so its rate is an upper bound, not a
forecast of real capture traffic. Three of its nine held cases (SSN, date of birth, background
check) are refused by the store's disclosure choke point at insert, so six can reach a hold in
practice. All nine carry `sensitivity_gate_flag`; six also carry `audience_narrowing_flag`.

Reproduce:

```bash
pnpm vitest run packages/policy-engine/src/__tests__/hold-triggers.test.ts
pnpm vitest run packages/eval-surface/src/__tests__/hold-escalation.test.ts
```

## 11. Limits

- **Owner standing is not stamped at intake.** An `admin` proposal declaring `owner` is not held.
- **A release cannot clear other flags.** A held candidate that also carries, say, a
  `content_sanitization` flag can be rejected or left to expire; it cannot be released.
- **Agent detection is by token.** An automation running under a person's unflagged admin token is
  indistinguishable from that person. Flag automation tokens with `"agent": true`.
- **Expiry needs a caller.** Holds are closed by `curator-cli holds expire`, by the plugin's govern
  sweep, or by the next resolve attempt. An overdue hold that nothing touches stays listed as
  `expired`; it cannot be released in the meantime. `scripts/bbb-hold-expire.sh` is a scheduled
  caller: it runs `holds expire` for `TEAMKB_TENANT_ID` (required; there is no default tenant),
  logs each result, treats exit 3 (waiting for the notifier's final attempt) as success, and calls
  the optional `TEAMKB_ALERT_CMD` when it cannot run or the curator fails. Its uninstalled hourly
  units and environment file are `scripts/systemd/examples/bbb-hold-expire.*` and
  `hold-expire.env.example`.
- **`merge-govern` is unchanged.** The merge gate quarantines flagged rows as before and does not
  place holds.
- **Rollback.** Reverting this change leaves held candidates as ordinary `quarantined` rows. Code
  older than this change cannot parse the three new audit actions, so revert before any hold is
  placed, or keep the enum members when reverting.

## 12. Pending inbox rejection library

The public curator export `rejectReviewedCandidate(input, connection)` provides
an atomic rejection primitive for a person-operated review surface. It accepts
`candidateId`, `tenantId`, an `Author` with `type: 'human'`, a string `role`
(only `admin` or `owner` accepted) and a nonblank `reason`. Other role strings
return `forbidden_role`. It checks the current candidate under `BEGIN IMMEDIATE`,
requires inbox status, no linked memory in any lifecycle and audience standing,
and refuses active holds. A direct Curator promotion may leave inbox status while
already creating a memory; the tenant-scoped linked-memory check refuses that
case too. Held work
still goes through `resolveHold`; this operation cannot release or reject a hold.

The function constructs all repositories on the supplied SQLite connection. It
retains candidate content and metadata, marks status `rejected`, and appends one
canonical `deleted` receipt naming the declared person, role and reason. A repeat
with the same authority returns `not_pending` with no new receipt. A later
caller with lower standing can instead receive `audience_above_standing`;
authority is checked first. `not_pending` covers non-inbox status or an existing
same-tenant memory whose `candidate_id` matches, not proof of prior human rejection.
Unknown and foreign-tenant IDs both
return `not_found`. Storage/schema failures throw and roll back both writes;
ordinary refusals return `{ ok: false, candidateId, code }`.

The typed library call expects a valid input object. Missing/non-string reasons
and missing/malformed human actor IDs defensively return refusal codes; this is
not a general JSON decoder. Other schema errors still throw without committing.

The caller must establish identity, standing and tenant binding at its own trust boundary. Local
self-declaration cannot distinguish a person from an agent with shell access.
Actor fields and reasons pass through the canonical audit schema, including its
whitespace normalization: do not put credentials or private source content in
reasons. This API does not authenticate a physical person, re-evaluate policy,
promote candidates, append external anchors or refresh derived exports/indexes.
It introduces no CLI, MCP tool or team API route. Installed plugin review and
hold resolution remain separate work (`compile-then-govern-eqw.10`).

Focused reproduction:

```bash
pnpm vitest run apps/curator/src/__tests__/reviewed-rejection.test.ts
```

The file-backed fixtures cover retained rows and exact receipt attribution,
read-only reopen, tenant/role/audience/status/hold refusals, repeated calls and SQL
trigger failures during status or audit insertion. Reverting the new module and
export removes this API; existing rejected rows and receipts remain valid and
must be preserved. No schema or data rollback is needed.

## 13. Expiry escalation receipts (2026-11-22 source update)

Source task `compile-then-govern-2i3.6.1` adds deterministic planning and durable
intent/outcome records. It does not install a scheduler, authenticate a transport,
send a message, or establish human receipt. The independently invoked governed
notification worker and staged delivery proof remain `compile-then-govern-2i3.6.2`.
The parent stays open until those acceptance requirements are verified.

`planHoldEscalations` is read-only. It selects a tenant's active holds starting
exactly 24 hours before expiry and changes from `warning` to `final` at expiry.
It returns candidate/tenant IDs, deadline, remaining milliseconds, phase, a
snapshot digest and deterministic attempt ID. It excludes titles, candidate
content, recommendation reasoning and source locations. The digest binds the
complete stored candidate row and its hold/recommendation/resolution receipts.
It is a local equality check, not independent authorization or a physical-store
witness. A changed row or recommendation requires a new plan.

A trusted worker calls `beginHoldEscalation` before external I/O, then
`completeHoldEscalation` with `delivered`, `failed` or `unknown`. Each function
owns an immediate transaction on one shared connection. Intent and outcome are
distinct `hold_escalated` events; ignored writes, altered receipts or a row
changed by an insertion trigger refuse and roll back. Identical intent/outcome
replays write nothing. Contradictory outcomes, stale snapshots, foreign tenants
and future-dated receipts refuse. There is no retry token that silently creates
a second attempt for unchanged state.

A recorded intent alone does not prove an attempt finished. A worker that finds
`alreadyStarted: true` must reconcile the prior attempt rather than blindly
send again. An unknown result must remain unknown; the core refuses changing it
to delivered through ordinary replay. Delivery reconciliation needs its own
explicit design before automation can resolve that uncertainty. The core stores
trusted caller assertions, not independently authenticated provider receipts.
It is an in-process interface, not a new HTTP endpoint or an agent permission.

For a hold with any release advice, expiry requires a completed **final** attempt
bound to the current snapshot. A warning receipt cannot substitute. All three
terminal transport outcomes satisfy the prerequisite of an attempt, but only
`delivered` claims transport delivery; none claims the human read or acted on it.
Failed delivery therefore remains visible even if the hold subsequently closes.
A started-only attempt leaves closure deferred. Both batch expiry and expired
human resolve enforce the same check under the write transaction. The release
window never extends, and expiry never promotes or deletes a candidate.

The `hold_resolved` expiry receipt now records candidate identity, snapshot and
content digests, release-recommendation IDs, deadline, and the final-attempt
outcome receipt ID when present. A human with authorized access can identify the
retained proposal by ID without copying its private lesson text into alerts or
audit metadata. These records are tamper-evident under the existing local audit
trust model; they do not protect against an operator rewriting the store and
its evidence together. External anchoring remains separate.

Deployment must coordinate readers of the additive `hold_escalated` audit action.
The SQL action column has no CHECK constraint, so no migration is needed, but
older schema readers may reject the new value. Rollback must retain that enum
member once receipts exist. Removing the expiry safeguard would restore the
old silent-closure behavior and is not a substitute for deploying the worker.
Until authorized worker installation, a release-advised expired hold will remain
listed as expired and deferred; no delivery is implied by this source update.

## 14. Independent worker source and opt-in scheduling

`curator-hold-expiry --config /absolute/private/worker.json` previews the current
plans without a write lock, receipt or notification process. Explicit `--apply`
permits at most one new external attempt per invocation, independently of the
compile loop. The worker does not run the expiry sweep or promote a candidate.
This source implementation and its disposable transport fixtures do not establish
installation, provider delivery, or production verification.

The strict version-1 configuration supplies `tenantId`, approval `expiresAt`, an
opaque `destinationId`, absolute `reviewExecutable`, `operatorId`, and `store`
with `databasePath`, `basePath`, `baseDevice`, `baseInode`, `databaseDevice` and
`databaseInode`. `transport` supplies an absolute canonical `executable`, its
`sha256`, and `timeoutMs` (1–30000). Optional `lockTimeoutMs` defaults to zero and
is bounded at 30000. Obtain physical-store values from the existing recovery
inspection interface against the intended store. The configuration must be a
private regular file in a private directory owned by the invoking user. Approval
expires, is reread before actions, and does not authorize other destinations or
stores. This is trusted local operator configuration, not protection against a
malicious process running as that operator.

Apply validates the executable and physical store, obtains the shared recovery
write lock, validates the notification payload, and persists intent before
external I/O. The durable attempt binds tenant, physical store, destination,
transport path and digest, review executable and operator. Renewing only the
approval expiry does not change that binding. Changing a bound setting does not
resend an existing attempt or reinterpret its outcome. Completed outcomes carry
the binding and, when a valid adapter receipt exists, its digest. Readers handling
these receipts must retain support for the optional transport fields on rollback.

The trusted Linux adapter receives one JSON line on stdin:

```json
{
  "version": 1,
  "attemptId": "<UUID>",
  "destinationId": "<approved-id>",
  "message": "<metadata-only review instructions>"
}
```

It must exit zero and return exactly one strict JSON object on stdout:

```json
{
  "version": 1,
  "mode": "live",
  "attemptId": "<same UUID>",
  "destinationId": "<same approved-id>",
  "outcome": "delivered"
}
```

`outcome` may instead be `failed` or `unknown`. Exit zero alone, dry-run or spool
results, extra fields, mismatched IDs, invalid output, process failure and timeout
cannot establish delivery. Combined stdout/stderr is capped at 16 KiB; raw output
and error text are not copied to the audit log. Receipt semantics are assertions
by the trusted adapter, not independently authenticated provider evidence.

The adapter entry must be a regular, singly linked executable owned by root or
the current user, without group/other write permission, no larger than 1 MiB.
Execution uses the verified open descriptor through `/proc/self/fd/3`, so replacing
the pathname after verification does not select different entry bytes. Use an
absolute interpreter and absolute dependency paths; relative entry-directory
resolution is unsuitable. Interpreter, dependencies, environment and same-user
in-place file mutation remain trust boundaries. The adapter must not daemonize
or escape its process group. The worker kills its group on timeout/exit and waits
for the direct child before completing the attempt.

Warning messages contain only candidate ID, phase, deadline, remaining window and
a shell-quoted `holds resolve ... --dry-run` command scoped to the approved store,
tenant, operator and recommended audience. Final messages offer a scoped listing
command and explicitly state that the release window has closed. Private titles,
bodies and classifier explanations remain in the governed store.

A started-only, failed or unknown attempt requires reconciliation; automatic
invocations never blindly resend it. Changing an unknown outcome to delivered
is not supported by ordinary replay. The worker reports reconciliation IDs and
continues considering other eligible holds. CLI exit 3 indicates reconciliation
is needed; exit 1 indicates refusal or cleanup failure. Neither means it is safe
to resend. Exit 4 means the scan completed but the approval ends within three days;
stderr gives the date. Once it lapses every run exits 1 with
`"refusalReason":"approval_expired"` and **no hold-expiry warning is sent** until an
operator renews `expiresAt`, here and in the adapter's own configuration if it has one. Retain receipts and provider evidence for an explicitly reviewed
reconciliation procedure. A cleanup failure preserves any recorded outcome in
the result instead of implying that delivery did not occur.

Uninstalled examples live in `scripts/systemd/examples/`: a user oneshot service,
a five-minute timer, and a placeholder environment file. Review absolute runtime
and configuration paths, approved recipients and every fallback channel before
installing or enabling them. No installation command runs as part of the build.
At one new attempt per invocation, operators must account for backlog and the
warning window when selecting a schedule. Disabling the timer stops future
scheduled attempts; retain compatible receipt readers and the expiry safeguard.

An estate-specific adapter for Intent OS's governed notification interface belongs
in Intent OS, not in this public repository. Its real status mapping, dry-run
handling, fallback authorization and staged delivery evidence are separate work.
Do not substitute a fixture's `mode: live` receipt for an actual delivery test.
