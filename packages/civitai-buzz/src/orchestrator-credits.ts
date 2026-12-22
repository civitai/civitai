/**
 * How a generation workflow's own orchestrator credits settle its debits, per account (colour). A
 * transaction is refunded whole or not at all, so only an account credited EXACTLY what it was
 * debited is settled (every debit leg of that colour is already given back). Anything else (part
 * of it, more than it, or a credit in a colour nothing was debited in) means the orchestrator's
 * books are not a whole-leg picture, and refunding legs on top of them could over-refund: those
 * colours are `unsettled`, and a caller refuses the whole workflow.
 */
export function settleOrchestratorCredits(
  debits: readonly { accountType: string; amount: number }[],
  credits: readonly { accountType: string; amount: number }[]
): {
  settled: Set<string>;
  unsettled: { accountType: string; debited: number; credited: number }[];
} {
  const sum = (legs: readonly { accountType: string; amount: number }[], colour: string) =>
    legs.filter((l) => l.accountType === colour && l.amount > 0).reduce((t, l) => t + l.amount, 0);
  const settled = new Set<string>();
  const unsettled: { accountType: string; debited: number; credited: number }[] = [];
  for (const colour of new Set(credits.filter((c) => c.amount > 0).map((c) => c.accountType))) {
    const credited = sum(credits, colour);
    const debited = sum(debits, colour);
    if (debited > 0 && credited === debited) settled.add(colour);
    else unsettled.push({ accountType: colour, debited, credited });
  }
  return { settled, unsettled };
}
