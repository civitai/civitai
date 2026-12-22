import { MAX_REASON_LENGTH, type AbuseReportInput } from '@civitai/moderation';
import { parseConfig } from './config';
import type { RegistrationIpRow } from '~/server/services/bot-account-detection/evidence';
import type { CrucibleAbuseReader, DueCrucible } from './read';
import { SIGNALS, computeSignals, type CrucibleSignals, type Member } from './signals';

export const CRUCIBLE_ABUSE_DETECTOR = 'crucible-abuse-check';
/** One check per crucible, when its entries close. Part of the finding's key, (crucible, kind). */
export const ENTRY_CLOSE_RUN = 'entry-close';

const MINUTE_MS = 60 * 1000;
/** Entries close inside the insert's transaction; this lets the replica catch up first. */
export const SETTLE_MS = 2 * MINUTE_MS;
/** How far back a first run, or one after a long pause, looks. */
export const LOOKBACK_MS = 2 * 24 * 60 * MINUTE_MS;
/** Members filed per crucible, and ids carried by the bulk-ban link. */
export const MAX_MEMBERS = 200;
export const MAX_LINK_IDS = 100;

export type GateRead = { on: boolean; attachment: string | null | undefined };

export type CrucibleAbuseCheckDeps = {
  readGate: () => Promise<GateRead>;
  reader: CrucibleAbuseReader;
  cursor: { get: () => Promise<Date | null>; set: (until: Date) => Promise<void> };
  sendReport: (report: AbuseReportInput) => Promise<unknown>;
  moderatorAppUrl: string;
  now: () => Date;
  log: (level: 'info' | 'error', name: string, data: Record<string, unknown>) => void;
};

export type CrucibleAbuseCheckResult =
  | { status: 'off' }
  | { status: 'not-configured'; error: string }
  | { status: 'ran'; checked: number; findings: number; degraded: number };

export const groupKeyOf = (crucibleId: number, kind: string) => `crucible:${crucibleId}:${kind}`;

/** Ids only: an `ips` or `domains` param would widen the list to accounts nobody flagged. */
export function bulkBanLink(baseUrl: string, userIds: number[]) {
  const url = new URL('/retool/bulk-ban', baseUrl);
  url.searchParams.set('ids', userIds.slice(0, MAX_LINK_IDS).join(','));
  return url.toString();
}

const iso = (d: Date) => d.toISOString().slice(0, 16) + 'Z';
const yesNo = (b: boolean) => (b ? 'yes' : 'no');

function reason(
  crucible: DueCrucible,
  check: CrucibleSignals,
  filed: Member[],
  member: Member,
  votesCast: Map<number, number> | null,
  link: string
) {
  const { signals } = check;
  const shadow = SIGNALS.filter((s) => s !== 'youngTopN')
    .map((s) => `${s} ${signals[s].score} (would file: ${yesNo(signals[s].fired)})`)
    .join(', ');
  const placed = member.bestRank <= crucible.prizePositions ? 'in a prize position' : 'unplaced';
  const linked = filed.filter((m) => m.userId !== member.userId);
  const parts = [
    `Crucible #${crucible.id}, owner #${crucible.ownerId}, ${crucible.status}, ends ${iso(
      crucible.endAt
    )}, ${crucible.prizePositions} prize positions.`,
    `Signal youngTopN: ${signals.youngTopN.score} young entrants in the top entries. Shadow: ${shadow}.`,
    `This account: created ${iso(member.userCreatedAt)}, first entry ${iso(
      member.firstEntryAt
    )}, ` +
      `${member.entryIds.length} entries (${member.entryIds.join(', ')}), best rank #${
        member.bestRank
      } (${placed}), votes received ${member.votesReceived}, votes cast ${
        votesCast ? votesCast.get(member.userId) ?? 0 : 'unknown'
      }.`,
    `Ties: shares a registration IP with ${
      check.ipSource ? Math.max(0, member.ipCluster - 1) : 'unknown (IP source missing)'
    } other entrants; email domain ${member.domain ?? 'not shared'}${
      member.domain ? ` (${member.domainCluster} entrants)` : ''
    }.`,
    `Already: banned ${yesNo(member.banned)}, participation-banned ${yesNo(
      member.participationBanned
    )}, ${member.priorReports} prior reports.`,
    `Group of ${filed.length}: ${
      linked.filter((m) => m.banned).length
    } others banned, ${linked.reduce(
      (n, m) => n + m.priorReports,
      0
    )} prior reports on the others, ${
      filed.filter((m) => m.bestRank <= crucible.prizePositions).length
    } in prize positions.`,
    `Bulk ban (these accounts only${
      filed.length > MAX_LINK_IDS ? `, first ${MAX_LINK_IDS}` : ''
    }): ${link}`,
  ];
  const text = parts.join(' ');
  // The link goes last and must survive, so trim from the middle when over.
  if (text.length <= MAX_REASON_LENGTH) return text;
  const tail = parts.slice(-1)[0];
  return `${parts
    .slice(0, -1)
    .join(' ')
    .slice(0, MAX_REASON_LENGTH - tail.length - 2)}… ${tail}`;
}

export async function runCrucibleAbuseCheck(
  deps: CrucibleAbuseCheckDeps,
  kind = ENTRY_CLOSE_RUN
): Promise<CrucibleAbuseCheckResult> {
  const gate = await deps.readGate();
  if (!gate.on) return { status: 'off' };
  const parsed = parseConfig(gate.attachment);
  if (!parsed.ok) {
    deps.log('error', 'crucible-abuse-check-not-configured', { error: parsed.error });
    return { status: 'not-configured', error: parsed.error };
  }
  const { config } = parsed;

  const startedAt = deps.now();
  const until = new Date(startedAt.getTime() - SETTLE_MS);
  const floor = new Date(until.getTime() - LOOKBACK_MS);
  const cursor = await deps.cursor.get();
  const after = cursor && cursor > floor ? cursor : floor;
  const due = await deps.reader.dueCrucibles(after, until);

  const totals = { checked: 0, findings: 0, degraded: 0 };
  // One report per crucible, sent in close order, and the cursor follows each send: a board
  // outage leaves the unsent crucibles for the next run, and a group never spans two reports.
  for (const [i, crucible] of due.entries()) {
    const entries = await deps.reader.entries(crucible.id);
    if (!entries.length) continue;
    const findings: AbuseReportInput['findings'] = [];
    const counters: Record<string, number> = { checked: 1, degraded: 0, filedCrucibles: 0 };
    for (const s of SIGNALS) counters[`wouldFile.${s}`] = 0;
    const missing: string[] = [];

    let ips: RegistrationIpRow[] | null = null;
    if (!deps.reader.registrationIps) missing.push('registration IPs (ClickHouse not configured)');
    else {
      const oldest = Math.min(...entries.map((e) => e.userCreatedAt.getTime()));
      try {
        ips = await deps.reader.registrationIps(
          [...new Set(entries.map((e) => e.userId))],
          new Date(oldest - 60 * MINUTE_MS)
        );
      } catch (e) {
        missing.push(`registration IPs (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    const check = computeSignals(config, entries, ips);
    for (const s of SIGNALS) {
      if (!check.signals[s].fired) continue;
      counters[`wouldFile.${s}`]++;
      deps.log('info', 'crucible-abuse-check-signal', {
        crucibleId: crucible.id,
        signal: s,
        score: check.signals[s].score,
      });
    }

    if (check.signals.youngTopN.fired) {
      counters.filedCrucibles++;
      const filed = check.members
        .filter((m) => m.young)
        .sort((a, b) => a.bestRank - b.bestRank)
        .slice(0, MAX_MEMBERS);
      let votesCast: Map<number, number> | null = null;
      if (!deps.reader.votesCast) missing.push('votes cast (ClickHouse not configured)');
      else {
        try {
          votesCast = await deps.reader.votesCast(
            crucible.id,
            filed.map((m) => m.userId)
          );
        } catch (e) {
          missing.push(`votes cast (${e instanceof Error ? e.message : String(e)})`);
        }
      }
      const link = bulkBanLink(
        deps.moderatorAppUrl,
        filed.map((m) => m.userId)
      );
      const confidence = Math.min(1, check.signals.youngTopN.score / config.topN);
      for (const member of filed)
        findings.push({
          userId: member.userId,
          confidence,
          reason: reason(crucible, check, filed, member, votesCast, link),
          actioned: false,
          groupKey: groupKeyOf(crucible.id, kind),
        });
    }

    if (missing.length) {
      counters.degraded = 1;
      deps.log('error', 'crucible-abuse-check-degraded', { crucibleId: crucible.id, missing });
    }

    await deps.sendReport({
      detector: CRUCIBLE_ABUSE_DETECTOR,
      startedAt: startedAt.toISOString(),
      finishedAt: deps.now().toISOString(),
      summary: `${kind}: crucible #${crucible.id}, ${findings.length} findings (shadow).`,
      counters,
      findings,
      requireGroupKey: true,
    });
    // Crucibles can close at the same instant, and the next run reads strictly after the cursor:
    // move it only past a close time whose crucibles have all been sent.
    const next = due[i + 1];
    if (!next || next.entriesCloseAt > crucible.entriesCloseAt)
      await deps.cursor.set(crucible.entriesCloseAt);
    totals.checked++;
    totals.findings += findings.length;
    totals.degraded += counters.degraded;
  }
  await deps.cursor.set(until);
  return { status: 'ran', ...totals };
}
