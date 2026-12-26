import type { BuzzAccountType } from '~/shared/constants/buzz.constants';
import { buzzSpendTypes, TransactionType } from '~/shared/constants/buzz.constants';

export type BuzzTipAttribution = {
  direction: 'received' | 'sent';
  username: string | null;
};

type TransactionParty = { id: number; username: string | null };

type LedgerRow = {
  fromAccountId: number;
  fromAccountType: BuzzAccountType;
  toAccountId: number;
  toAccountType: BuzzAccountType;
  details?: Record<string, unknown> | null;
  fromUser?: TransactionParty;
  toUser?: TransactionParty;
};

export function withBuzzTipAttribution<T extends LedgerRow>(
  ledgerType: unknown,
  accountId: number,
  row: T
): T & { tipAttribution?: BuzzTipAttribution } {
  // The display parsers can fall back to Tip for unknown types. Check the original ledger type.
  const tipCode = String(TransactionType.Tip);
  if (
    ledgerType !== 'Tip' &&
    ledgerType !== 'tip' &&
    ledgerType !== TransactionType.Tip &&
    ledgerType !== tipCode &&
    ledgerType !== `unknown_${tipCode}`
  )
    return row;

  const sent = row.fromAccountId === accountId;
  const received = row.toAccountId === accountId;
  if (sent === received) return row;

  const otherId = sent ? row.toAccountId : row.fromAccountId;
  const otherType = sent ? row.toAccountType : row.fromAccountType;
  const other = sent ? row.toUser : row.fromUser;
  const username =
    row.details?.anonymous !== true &&
    otherId > 0 &&
    buzzSpendTypes.some((type) => type === otherType) &&
    other?.id === otherId
      ? other.username || null
      : null;
  return { ...row, tipAttribution: { direction: sent ? 'sent' : 'received', username } };
}
