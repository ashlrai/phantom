import {canonicalJson} from '../authority/canonical-json.js';
import {CustodyError, signDesktopUpdateApproval, verifyDesktopUpdateApproval,
  type DesktopUpdateApprovalBinding, type SignedDesktopUpdateApproval} from '../authority/custody-client.js';
import {ledgerSnapshot, type LedgerSnapshot} from '../authority/ledger.js';
import {installStandingGrant, readInstalledGrant, standingGrantEnvelopeDigest, verifyStandingGrant} from '../authority/standing-grant.js';
import type {StandingGrantV1} from '../authority/types.js';
import {currentHostBinding} from '../authority/surface.js';
import {STANDING_GRANT_TRUST_ROOTS} from '../authority/trust-roots.js';
import {canWriteStandingGrantHere} from '../drive/nodes/pool-host.js';
import type {AppProof} from './qualified-update.js';

export interface ConsumerApprovalRequest {
  binding: DesktopUpdateApprovalBinding;
  grant: StandingGrantV1;
  authority: string;
  previous: string;
  app: AppProof;
}

export interface ConsumerApprovalAuthority {
  snapshot(): string;
  draft(surface: string, now: number): Promise<StandingGrantV1>;
  sign(request: ConsumerApprovalRequest): Promise<SignedDesktopUpdateApproval>;
  verify(request: ConsumerApprovalRequest, approval: unknown, now: number): approval is SignedDesktopUpdateApproval;
  accept(request: ConsumerApprovalRequest, approval: SignedDesktopUpdateApproval, now: number): boolean;
}

function authorityIdentity(snapshot: LedgerSnapshot): string {
  const current = readInstalledGrant();
  return canonicalJson({
    chain: snapshot.chain, genesis: snapshot.genesisHash, last: snapshot.index.lastAccepted?.envelopeDigest ?? null,
    accepted: snapshot.index.maxAcceptedGrantSeq, floor: snapshot.index.minGrantSeq,
    installed: current.state === 'ok' ? standingGrantEnvelopeDigest(current.envelope) : current.state,
    revoked: [...snapshot.index.revokedGrantIds].sort(),
  });
}

export const consumerApprovalAuthority: ConsumerApprovalAuthority = {
  snapshot: () => authorityIdentity(ledgerSnapshot('prefix')),
  draft: async (surface, now) => (await import('../verse/authority-api.js')).draftDesktopUpdateGrant(surface, now),
  sign: request => signDesktopUpdateApproval(request.binding, request.grant),
  verify(request, approval, now): approval is SignedDesktopUpdateApproval {
    const snapshot = ledgerSnapshot('prefix');
    const key = STANDING_GRANT_TRUST_ROOTS.find(root => root.keyId === request.grant.keyId);
    if (!key || authorityIdentity(snapshot) !== request.authority ||
        !verifyDesktopUpdateApproval(request.binding, approval, key, now) ||
        canonicalJson(request.grant) !== canonicalJson(approval.grant.payload)) return false;
    const verdict = verifyStandingGrant(approval.grant, {
      nowMs: now, hostBinding: currentHostBinding(), surfaceDigest: request.binding.surfaceDigest,
      minGrantSeq: Math.max(snapshot.index.maxAcceptedGrantSeq + 1, snapshot.index.minGrantSeq),
      revokedGrantIds: snapshot.index.revokedGrantIds,
    }, STANDING_GRANT_TRUST_ROOTS);
    return verdict.ok;
  },
  accept(request, approval, now) {
    return installStandingGrant(approval.grant, {surface:'installed', nowMs:now,
      expectedAuthority: snapshot => authorityIdentity(snapshot) === request.authority}).ok;
  },
};

/**
 * Owner-confirmed manual upgrade (`--owner-confirm`) for a host that has no grant
 * to carry (grantState 'none') or may never hold one (a node-pool worker). The
 * ports below only gate and draft; the Touch ID signature itself always comes
 * from this Mac's custody helper and is checked by verifyOwnerUpgradeConfirmation,
 * which no dependency can replace.
 */
export interface OwnerUpgradeConfirmation {
  /** The owner is at a terminal. Unattended runs never reach the Touch ID prompt. */
  interactive(): boolean;
  /** This host is a node-pool worker and may never hold a standing grant. */
  worker(): boolean;
  /** Draft the carrier grant the helper signs with the approval. It is never installed. */
  draft(surface: string, now: number): Promise<StandingGrantV1>;
}

export const ownerUpgradeConfirmation: OwnerUpgradeConfirmation = {
  interactive: () => process.stdin.isTTY === true,
  worker: () => !canWriteStandingGrantHere(),
  draft: consumerApprovalAuthority.draft,
};

export type OwnerConfirmationOutcome =
  | {ok: true; keyId: string}
  | {ok: false; reason: 'owner-confirmation-unavailable' | 'owner-confirmation-unverified'};

/**
 * One Touch ID gesture for exactly this binding. Fails closed: the approval must
 * verify against a compiled trust root (not merely the key the helper reports),
 * be bound to this Mac, and match the binding and the drafted carrier grant.
 */
export async function confirmOwnerUpgrade(binding: DesktopUpdateApprovalBinding, grant: StandingGrantV1,
  now: () => number): Promise<OwnerConfirmationOutcome> {
  let approval: SignedDesktopUpdateApproval;
  try {
    approval = await signDesktopUpdateApproval(binding, grant);
  } catch (error) {
    const mismatch = error instanceof CustodyError && (error.code === 'signature-mismatch' || error.code === 'keyid-mismatch');
    return {ok: false, reason: mismatch ? 'owner-confirmation-unverified' : 'owner-confirmation-unavailable'};
  }
  return verifyOwnerUpgradeConfirmation(binding, grant, approval, now())
    ? {ok: true, keyId: grant.keyId} : {ok: false, reason: 'owner-confirmation-unverified'};
}

export function verifyOwnerUpgradeConfirmation(binding: DesktopUpdateApprovalBinding, grant: StandingGrantV1,
  approval: unknown, now: number): approval is SignedDesktopUpdateApproval {
  const key = STANDING_GRANT_TRUST_ROOTS.find(root => root.keyId === grant.keyId);
  const host = currentHostBinding();
  return Boolean(key && host && grant.hostBinding === host &&
    verifyDesktopUpdateApproval(binding, approval, key, now) &&
    canonicalJson(approval.grant.payload) === canonicalJson(grant));
}
