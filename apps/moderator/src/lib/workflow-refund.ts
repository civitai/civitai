/**
 * Refunding a whole generation request's Buzz from Mods Studio: each charge leg back to the account it
 * came from, once. Off until its own `ready` is set, apart from the output actions' switches.
 */
export const WORKFLOW_REFUND = { ready: false, note: 'Waiting on a first live test' };

/** A refund's reason: required, and kept in the moderation history. */
export const REFUND_REASON_MAX = 500;

/** What the request view shows of a request's refund, per Buzz account. Carries no ledger id. */
export type RefundAccount = {
  accountType: string;
  charged: number;
  /** Already given back: by the orchestrator (a failed or canceled step), or a ledger refund. */
  refunded: number;
  /** When the ledger refund was made; null for the orchestrator's own or when unknown. */
  refundedAt: string | null;
};

export type RefundState =
  | { kind: 'none' }
  /** The ledger could not be asked: whether it is refunded is unknown, so nothing is offered. */
  | { kind: 'unknown'; error: string }
  | {
      kind: 'ready';
      accounts: RefundAccount[];
      /** Every leg is already refunded. */
      refunded: boolean;
      /** Why it cannot be refunded here, when it cannot (a partial or fund charge). */
      blocked: string | null;
    };
