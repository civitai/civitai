import { dateTime } from '$lib/format';

/** The reopen confirm. The party's case page shows a decision as soon as it is made, notice or not. */
export function reopenConfirmText(c: {
  publicRef: string;
  decidedAt: Date | string | null;
  partyNotified?: boolean;
}) {
  const shown = c.decidedAt
    ? ` The party's case page has shown this decision since ${dateTime(c.decidedAt)}${
        c.partyNotified ? ', and a notice was sent' : ''
      }.`
    : '';
  return `Reopen ${c.publicRef}? Its clocks run again, unless a step stopped them or the case is in a closed state.${shown}`;
}
