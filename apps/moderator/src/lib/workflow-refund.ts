import type { RefundRequest } from '$lib/refund-amounts';

/**
 * Refunding all or part of a generation request's Buzz from Mods Studio, each account's part back to
 * that account. On since its first live test (an overturn's refund on prod); `ready: false` turns it
 * off, apart from the output actions' switches.
 */
export const WORKFLOW_REFUND = { ready: true, note: 'Refunds are off' };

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
      /**
       * Per decision key (`dispute:<id>`, `submission:<uuid>`) that has credited something: what it
       * paid per account, the refund it asked for, and whether every account that covers is paid.
       */
      byDecision: Record<
        string,
        { paid: Record<string, number>; request: RefundRequest; finished: boolean }
      >;
    };
