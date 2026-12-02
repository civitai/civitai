// Who a chat report is about. The moderator app's `chatReportSubject` and the main app's
// `reportConcernsUser` each implement this rule in SQL; both suites run this one table.

export const CHAT_SUBJECT = 501;
export const CHAT_OTHER = 502;
export const CHAT_REPORTER = 503;
export const CHAT_SYSTEM = -1;

export type ChatReportCase = {
  name: string;
  members: number[];
  reporter: number;
  alsoReportedBy?: number[];
  /** Each id the rule must name; every other id in `members`, the reporter and CHAT_OTHER must not be. */
  subjects: number[];
};

export const CHAT_REPORT_CASES: ChatReportCase[] = [
  {
    name: 'two-party chat: the member who did not report',
    members: [CHAT_REPORTER, CHAT_SUBJECT],
    reporter: CHAT_REPORTER,
    subjects: [CHAT_SUBJECT],
  },
  {
    name: 'two-party chat both members reported: nobody',
    members: [CHAT_REPORTER, CHAT_SUBJECT],
    reporter: CHAT_REPORTER,
    alsoReportedBy: [CHAT_SUBJECT],
    subjects: [],
  },
  {
    name: 'automated report, whose reporter is in no chat: nobody',
    members: [CHAT_OTHER, CHAT_SUBJECT],
    reporter: CHAT_SYSTEM,
    subjects: [],
  },
  {
    name: 'reporter outside the chat: nobody',
    members: [CHAT_OTHER, CHAT_SUBJECT],
    reporter: CHAT_REPORTER,
    subjects: [],
  },
  {
    name: 'group chat: nobody',
    members: [CHAT_REPORTER, CHAT_SUBJECT, CHAT_OTHER],
    reporter: CHAT_REPORTER,
    subjects: [],
  },
];

/** Everyone a case could wrongly name. */
export function chatReportCandidates(c: ChatReportCase): number[] {
  return [...new Set([...c.members, c.reporter, CHAT_OTHER, CHAT_SUBJECT])];
}
