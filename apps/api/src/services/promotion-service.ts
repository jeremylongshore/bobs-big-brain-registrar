import { randomUUID } from 'node:crypto';
import {
  computeContentHash,
  assertDisclosureClean,
  DisclosureRejectedError,
} from '@qmd-team-intent-kb/common';
import {
  PolicyPipeline,
  evaluateHoldTriggers,
  type PipelineResult,
} from '@qmd-team-intent-kb/policy-engine';
import {
  promote,
  resolveCandidateMinimumSensitivity,
  placeHold,
  findActiveHold,
  type HoldLimits,
  planSupersession,
  DEFAULT_SUPERSESSION_THRESHOLD,
  checkOriginAttestation,
  checkImportExclusion,
  type BrainignoreRuleset,
} from '@qmd-team-intent-kb/curator';
import { AuditEvent as AuditEventSchema } from '@qmd-team-intent-kb/schema';
import type { CuratedMemory, Author } from '@qmd-team-intent-kb/schema';
import {
  CandidateRepository,
  MemoryRepository,
  type PolicyRepository,
  AuditRepository,
  type MemoryLinksRepository,
} from '@qmd-team-intent-kb/store';
import { badRequest, notFound, unprocessable } from '../errors.js';

/**
 * Title-similarity threshold for supersession — the production default,
 * consumed from the single source in policy-engine's supersession module (the
 * same constant the curator and the govern-decision eval use).
 */
const SUPERSESSION_THRESHOLD = DEFAULT_SUPERSESSION_THRESHOLD;

/**
 * Promotes an inbox candidate to a governed memory in one shot (bead `3iu.2`).
 *
 * Closes the brain-stack-audit Gap 1: candidates and memories are separate
 * stores, and the lifecycle/transition machine only operates on already-governed
 * memories — so without this an admin had to re-import a proposal by hand. This
 * service runs the SAME governance path the curator batch pipeline runs (dedup →
 * policy → `promote()`), so an admin promoting one candidate gets identical
 * dedup, policy evaluation, audit events, supersession, and wiki-linking.
 *
 * A candidate that policy rejects or flags is left untouched in the inbox (a 422
 * is returned) so the admin can fix the policy and retry — it is NOT marked
 * rejected the way the batch path does.
 */
/** Options for {@link PromotionService.promoteCandidate}. */
export interface PromoteOptions {
  /**
   * The approval is a person's review, made on the server (brain-admin), so it
   * clears policy flags. It never clears a rejection, a hold, the disclosure
   * gate, the origin gate or the import exclusion. Never set from an API request.
   */
  personClearsFlags?: boolean;
}

export class PromotionService {
  /**
   * @param originSecret  Per-installation origin secret for verifying candidate
   *                      `origin` attestations before promotion (GSB Wave-2 H1).
   *                      Resolved in main.ts via `loadOrCreateOriginSecret()`.
   *                      When unset, unattested candidates promote normally but
   *                      an origin-CLAIMING candidate is refused fail-closed
   *                      (`origin_token_unverifiable`).
   */
  constructor(
    private readonly candidateRepo: CandidateRepository,
    private readonly memoryRepo: MemoryRepository,
    private readonly policyRepo: PolicyRepository,
    private readonly auditRepo: AuditRepository,
    private readonly linksRepo?: MemoryLinksRepository,
    private readonly originSecret?: string,
    /**
     * Brainignore ruleset for the import exclusion gate (5kw.1). Omitted →
     * the committed defaults; pass `loadBrainignoreRuleset()` to honor the
     * per-brain override file. Only import-source candidates are checked.
     */
    private readonly importExclusions?: BrainignoreRuleset,
    /** Bounds on the human-escalation hold queue (K6). Omitted → the defaults. */
    private readonly holdLimits?: HoldLimits,
  ) {}

  /**
   * Promote the candidate identified by `candidateId` (scoped to `tenantId`) to
   * a curated memory, returning the new memory.
   *
   * `promotedBy` / `promotionReason` name the acting reviewer on the 'promoted'
   * receipt (the agent-review path passes `teamkb-review-agent` + its verdict, so
   * the chain is filterable by the reviewing actor — 014-AT-DECR). Omitted → the
   * batch curator identity, so existing callers are unchanged.
   *
   * @throws 404 if the candidate does not exist.
   * @throws 400 if the candidate belongs to a different tenant than requested.
   * @throws 422 if the content carries a secret/PII (disclosure hard floor), is
   *   already promoted, or policy rejects it, or flags it (unless
   *   `options.personClearsFlags`). Code `held_for_review` when a
   *   hold trigger fired (K6): the candidate is put on a bounded human-escalation
   *   hold, which an approval cannot release.
   */
  promoteCandidate(
    candidateId: string,
    tenantId: string,
    promotedBy?: Author,
    promotionReason?: string,
    options: PromoteOptions = {},
  ): CuratedMemory {
    const candidate = this.candidateRepo.findById(candidateId);
    if (candidate === null) {
      throw notFound(`Candidate ${candidateId} not found`);
    }
    if (candidate.tenantId !== tenantId) {
      throw badRequest('Candidate does not belong to the requested tenant scope');
    }

    // Deterministic hard floor (014-AT-DECR constraint #1): re-scan for
    // secrets/PII at promotion, independent of whether the tenant has an enabled
    // policy. The intake gate already blocks disclosures at capture, but this
    // makes the promote path unlaunderable on its own — an agent's "promote"
    // verdict can NEVER move a secret into durable memory, policy config or not.
    try {
      assertDisclosureClean(candidate);
    } catch (err) {
      if (err instanceof DisclosureRejectedError) {
        throw unprocessable(
          `Candidate rejected at the promotion disclosure gate — content contains disallowed material. Nothing was promoted.`,
        );
      }
      throw err;
    }

    // Write-time provenance gate (GSB Wave-2 H1): a candidate CLAIMING an
    // origin must verify its HMAC against this installation's secret BEFORE any
    // promotion work. Runs the same structural gate as the curator sweep, so
    // the single-candidate admin path and the batch path agree. Unattested
    // candidates (no `origin`) pass through — their promotion receipt records
    // channel `unattested` (H2). The candidate is left in the inbox (a 422),
    // consistent with policy rejects on this path.
    const originGate = checkOriginAttestation(candidate, this.originSecret);
    if (originGate.verdict === 'rejected') {
      throw unprocessable(
        originGate.code === 'origin_token_invalid'
          ? 'Candidate rejected: origin token does not verify against the installation secret — claimed provenance is invalid. Left in the inbox for review.'
          : 'Candidate rejected: it claims an origin attestation but no origin secret is configured on this server — cannot verify. Left in the inbox for review.',
        originGate.code,
      );
    }

    // Import exclusion gate (5kw.1): the same structural brainignore check the
    // curator batch pipeline runs, so the single-candidate admin path and the
    // batch path agree (the H1 invariant). Import-source candidates matching a
    // vendored-path pattern or a content heuristic are refused with the
    // deterministic evidence; the candidate stays in the inbox. An operator who
    // genuinely wants such a doc re-admits it with a `!pattern` line in the
    // brainignore override file.
    //
    // RECEIPT PARITY (PR #309 review finding 1): the curator batch path receipts
    // every rejection via reject() → an on-chain audit event. This admin path
    // must do the same or the determinism+receipt contract holds on one surface
    // but not the other. So we write the rejection receipt BEFORE throwing,
    // mirroring the curator reject() shape exactly: action 'deleted' (the schema
    // has no 'rejected' AuditAction — 'deleted' IS the curator's rejection
    // semantics: no curated memory was created), the gate's pipelineResult in
    // details, and the acting reviewer as actor (promotedBy when named, else the
    // curator system identity — same default reject() uses).
    const importGate = checkImportExclusion(candidate, this.importExclusions);
    if (importGate.verdict === 'rejected') {
      this.auditRepo.insert(
        AuditEventSchema.parse({
          id: randomUUID(),
          action: 'deleted',
          memoryId: candidate.id,
          tenantId,
          actor: promotedBy ?? { type: 'system', id: 'curator' },
          reason: `Rejected by rule: ${importGate.match.code}`,
          details: {
            candidateId: candidate.id,
            outcome: importGate.pipelineResult.outcome,
            evaluations: importGate.pipelineResult.evaluations,
          },
          timestamp: new Date().toISOString(),
        }),
      );
      throw unprocessable(
        `Candidate rejected by the import exclusion gate (${importGate.match.code}): ` +
          `${importGate.match.evidence}. Left in the inbox for review.`,
        importGate.match.code,
      );
    }

    const contentHash = computeContentHash(candidate.content);

    // Tenant-scoped governed memories — load once and use for BOTH the dedup
    // check and the policy's existing-hash set. Dedup must NOT cross tenant
    // boundaries: a global hash lookup would let tenant A's candidate be blocked
    // as a "duplicate" of tenant B's memory, leaking cross-tenant state.
    const tenantMemories = this.memoryRepo.findByTenant(tenantId);

    const duplicate = tenantMemories.find((m) => m.contentHash === contentHash);
    if (duplicate !== undefined) {
      throw unprocessable(`Candidate already promoted — content matches memory ${duplicate.id}`);
    }

    // Redacted text must not come back (K3): a governed redaction changes the
    // stored hash, so the check above no longer matches the ORIGINAL content.
    // The redaction receipt still records its hash.
    if (this.auditRepo.findRedactionByOldContentHash(contentHash, tenantId) !== null) {
      throw unprocessable(
        'Candidate content was removed by a governed redaction — it cannot be promoted again.',
        'redacted_content',
      );
    }

    // Run the tenant's enabled policy (or auto-approve when none), exactly as the
    // curator batch pipeline does — but with a tenant-scoped existing-hash set.
    const minimumSensitivity = resolveCandidateMinimumSensitivity(candidate, this.auditRepo);
    const policy = this.policyRepo.findByTenant(tenantId).find((p) => p.enabled);
    let pipelineResult: PipelineResult;
    if (policy === undefined) {
      pipelineResult = { candidateId: candidate.id, outcome: 'approved', evaluations: [] };
    } else {
      const pipeline = new PolicyPipeline(policy);
      pipelineResult = pipeline.evaluate(candidate, {
        minimumSensitivity,
        existingHashes: new Set(tenantMemories.map((m) => m.contentHash)),
        tenantId,
        // contradiction_check lookup (E1): reuse the tenant-scoped memory load
        // above — ACTIVE lifecycle only, filtered to the requested category.
        getActiveMemoriesInCategory: (category) =>
          tenantMemories
            .filter((m) => m.lifecycle === 'active' && m.category === category)
            .map((m) => ({ id: m.id, content: m.content })),
      });
    }

    if (pipelineResult.outcome === 'rejected') {
      const rule = pipelineResult.rejectedBy;
      throw unprocessable(
        `Candidate rejected by policy${rule ? ` rule '${rule}'` : ''} — left in the inbox for review.`,
      );
    }

    // Human-escalation hold (K6): an audience or secret question the rules can
    // detect but not decide. The same deterministic decision the batch curator
    // makes — so an approval (a person's or the review agent's) can never
    // promote such a candidate; it goes on a bounded hold that only a human
    // with standing resolves, through `resolveHold`.
    const holdDecision = evaluateHoldTriggers(candidate, pipelineResult, policy);
    if (holdDecision !== null) {
      const triggers = holdDecision.triggers.join(', ');
      const placed = placeHold(
        candidate,
        holdDecision,
        {
          candidateRepo: this.candidateRepo,
          memoryRepo: this.memoryRepo,
          auditRepo: this.auditRepo,
        },
        {
          limits: this.holdLimits,
          // Whose approval ran into the hold. The actor stays the hold gate.
          ...(promotedBy !== undefined ? { triggeredBy: promotedBy } : {}),
        },
      );
      if (placed.status === 'held' || placed.status === 'already_held') {
        throw unprocessable(
          `Candidate is on hold for human review until ${placed.hold.expiresAt} (${triggers}). ` +
            'A person with admin or owner standing resolves it; an approval cannot release it. Nothing was promoted.',
          'held_for_review',
        );
      }
      if (placed.status === 'cap_reached') {
        throw unprocessable(
          `Candidate needs human review (${triggers}) but the hold queue is full ` +
            `(${placed.active}/${placed.max}). Resolve open holds first. Nothing was promoted.`,
          'hold_cap_reached',
        );
      }
      throw unprocessable(
        `Candidate needs human review (${triggers}) and cannot be held: ` +
          `${placed.status === 'not_holdable' ? placed.reason : 'no hold was placed'}. Nothing was promoted.`,
        'needs_human_review',
      );
    }

    let reason = promotionReason;
    if (pipelineResult.outcome === 'flagged') {
      const flags = pipelineResult.flaggedBy ?? [];
      if (options.personClearsFlags !== true) {
        throw unprocessable(
          `Candidate flagged for manual review${flags.length > 0 ? ` (${flags.join(', ')})` : ''} — left in the inbox.`,
        );
      }
      // A flag asks for a person's review, and this approval is that review.
      // Only the server-side CLI sets personClearsFlags; no API caller can.
      // The receipt names the flags the person approved over.
      const over = `approved by a person over flags: ${flags.join(', ') || 'unnamed'}`;
      reason = reason !== undefined && reason !== '' ? `${reason} (${over})` : over;
    }

    // Approved → promote atomically: inserts the memory, writes the 'promoted'
    // audit event (actor = promotedBy), and applies supersession + wiki-links.
    // A blocked plan (subject over the per-promotion cap) retires nothing and
    // the memory still promotes; the cap is the fail-safe against mass-supersede.
    const supersessionPlan = planSupersession(candidate, this.memoryRepo, {
      threshold: SUPERSESSION_THRESHOLD,
    });
    const memory = promote(
      {
        candidate,
        contentHash,
        pipelineResult,
        ...(minimumSensitivity !== undefined ? { minimumSensitivity } : {}),
        supersessions: supersessionPlan.matches,
        promotedBy,
        promotionReason: reason,
      },
      this.memoryRepo,
      this.auditRepo,
      false,
      this.linksRepo,
    );

    // Retire the candidate from the inbox/quarantine queue (jfv.8 status-flip fix).
    // Before this, promote() only inserted the curated memory and never touched
    // the candidates table, so an approved candidate kept its `inbox`/`quarantined`
    // status and re-appeared in `brain_inbox` forever (re-promotion then 422'd on
    // the dedup check). The flip is tenant-scoped; a 0-row result (already retired
    // by a racing sweep) is benign — the memory exists, which is the durable truth.
    this.candidateRepo.updateStatus(candidateId, 'promoted', tenantId);

    return memory;
  }

  /**
   * Retire a reviewed candidate as `rejected` WITHOUT promoting it — the
   * agent-review path's "this is noise, don't keep proposing it" marker (jfv.8 /
   * 014-AT-DECR). A non-destructive status flip (the row survives — `candidates`
   * is Tier-A source of truth, never deleted) plus an on-chain receipt naming the
   * acting reviewer + reason, so every agent decision (promote AND reject) is
   * auditable. Uses the 'deleted' audit action (the curator's rejection semantics:
   * no curated memory was created).
   *
   * @throws 404 if the candidate does not exist.
   * @throws 400 if the candidate belongs to a different tenant than requested.
   * @throws 422 if held, terminal, or already linked to a governed memory.
   * Status and receipt settle atomically, including nested transaction callers.
   */
  rejectCandidate(candidateId: string, tenantId: string, actor: Author, reason: string): void {
    // Construct every repository from the one transaction connection. The API
    // reviewer may be AI/system; human-only hold resolution remains separate.
    const connection = this.memoryRepo.connection;
    const candidateRepo = new CandidateRepository(connection);
    const memoryRepo = new MemoryRepository(connection);
    const auditRepo = new AuditRepository(connection);
    connection
      .transaction(() => {
        const candidate = candidateRepo.findById(candidateId);
        if (candidate === null) throw notFound(`Candidate ${candidateId} not found`);
        if (candidate.tenantId !== tenantId) {
          throw badRequest('Candidate does not belong to the requested tenant scope');
        }
        const hold = findActiveHold(candidateId, tenantId, {
          candidateRepo,
          memoryRepo,
          auditRepo,
        });
        if (hold !== null) {
          throw unprocessable(
            'Candidate is on hold for human review. A person with admin or owner standing resolves it; ' +
              'a reviewer may attach a recommendation. Nothing was changed.',
            'on_hold',
          );
        }
        // Member intake uses quarantined status without necessarily being on a
        // human hold. Preserve that review path, but never reject admitted work
        // (including older promotions whose candidate marker remained in inbox).
        if (
          (candidate.status !== 'inbox' && candidate.status !== 'quarantined') ||
          memoryRepo.existsForCandidate(candidateId, tenantId)
        ) {
          throw unprocessable(
            'Candidate is no longer pending review. Nothing was changed.',
            'not_pending',
          );
        }
        const receipt = AuditEventSchema.parse({
          id: randomUUID(),
          action: 'deleted',
          memoryId: candidate.id,
          tenantId,
          actor,
          reason,
          details: { candidateId: candidate.id, disposition: 'rejected' },
          timestamp: new Date().toISOString(),
        });
        if (candidateRepo.updateStatus(candidateId, 'rejected', tenantId) !== 1) {
          throw new Error('Reviewer rejection status was not persisted');
        }
        auditRepo.insert(receipt);
        if (
          !auditRepo
            .findByMemoryAndTenant(candidateId, tenantId)
            .some((event) => event.id === receipt.id)
        ) {
          throw new Error('Reviewer rejection receipt was not persisted');
        }
      })
      .immediate();
  }
}
