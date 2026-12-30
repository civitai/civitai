import { sql, type RawBuilder } from 'kysely';

/** The `receipt-unsent` reason for a case filed without an email address. */
export const NO_ADDRESS = 'no-address';

/** Whether the submitter left no email address, so every notice on the case goes out by hand. */
export const noAddressSql = (caseId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM case_event e WHERE e.case_id = ${caseId}
    AND e.type = 'receipt-unsent' AND e.data->>'reason' = ${NO_ADDRESS})`;

/** Whether the case is marked as having no receipt sent, for want of an address or any other reason. */
export const receiptUnsentSql = (caseId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM case_event e WHERE e.case_id = ${caseId} AND e.type = 'receipt-unsent')`;
