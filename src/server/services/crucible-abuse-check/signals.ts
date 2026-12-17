import {
  buildCohortSignals,
  emptyCohortSignals,
  type RegistrationIpRow,
} from '~/server/services/bot-account-detection/evidence';
import {
  domainClusterIsNamedInReason,
  domainClusterSize,
  largestIpCluster,
} from '~/server/services/bot-account-detection/heuristics/clustering';
import type { CrucibleAbuseCheckConfig } from './config';
import type { EntrantEntry } from './read';

const HOUR_MS = 60 * 60 * 1000;

/** The filing signal, then the ones recorded beside it in shadow. */
export const SIGNALS = ['youngTopN', 'burst', 'entriesPerYoung', 'cluster'] as const;
export type SignalName = (typeof SIGNALS)[number];
export type Signal = { fired: boolean; score: number };

export type Member = {
  userId: number;
  userCreatedAt: Date;
  firstEntryAt: Date;
  young: boolean;
  entryIds: number[];
  /** 1-based, the best of this member's entries. */
  bestRank: number;
  votesReceived: number;
  ipCluster: number;
  domainCluster: number;
  /** Named only when the domain cluster is large enough to name, as the bot detector does. */
  domain: string | null;
  banned: boolean;
  participationBanned: boolean;
  priorReports: number;
};

export type CrucibleSignals = {
  signals: Record<SignalName, Signal>;
  members: Member[];
  /** Whether the IP half could be read. The domain half needs no extra read. */
  ipSource: boolean;
};

/** Entries in standing order: final positions once set, else score. */
export function rankEntries(entries: EntrantEntry[]): EntrantEntry[] {
  return [...entries].sort((a, b) => {
    if (a.position != null || b.position != null)
      return (a.position ?? Infinity) - (b.position ?? Infinity) || a.entryId - b.entryId;
    return b.score - a.score || a.entryId - b.entryId;
  });
}

/** The most accounts whose creation falls inside one window of `windowMs`. */
function densestWindow(createdAt: number[], windowMs: number): number {
  const sorted = [...createdAt].sort((a, b) => a - b);
  let best = 0;
  for (let lo = 0, hi = 0; hi < sorted.length; hi++) {
    while (sorted[hi] - sorted[lo] > windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

export function computeSignals(
  config: CrucibleAbuseCheckConfig,
  entries: EntrantEntry[],
  registrationIps: RegistrationIpRow[] | null
): CrucibleSignals {
  const ranked = rankEntries(entries);
  const byUser = new Map<number, Member>();
  ranked.forEach((entry, i) => {
    let member = byUser.get(entry.userId);
    if (!member) {
      member = {
        userId: entry.userId,
        userCreatedAt: entry.userCreatedAt,
        firstEntryAt: entry.createdAt,
        young: false,
        entryIds: [],
        bestRank: i + 1,
        votesReceived: 0,
        ipCluster: 0,
        domainCluster: 0,
        domain: null,
        banned: entry.banned,
        participationBanned: entry.participationBanned,
        priorReports: entry.priorReports,
      };
      byUser.set(entry.userId, member);
    }
    member.entryIds.push(entry.entryId);
    member.votesReceived += entry.voteCount;
    if (entry.createdAt < member.firstEntryAt) member.firstEntryAt = entry.createdAt;
  });
  const members = [...byUser.values()];
  for (const m of members)
    m.young =
      m.firstEntryAt.getTime() - m.userCreatedAt.getTime() < config.youngAccountHours * HOUR_MS;

  const domains = new Map(entries.map((e) => [e.userId, e.emailDomain]));
  const cohort = buildCohortSignals({
    members: members.map((m) => ({ userId: m.userId, emailDomain: domains.get(m.userId) ?? null })),
    registrationIps: registrationIps ?? [],
    sources: { ...emptyCohortSignals().sources, registrationIps: registrationIps !== null },
  });
  for (const m of members) {
    m.ipCluster = largestIpCluster(m.userId, cohort).size;
    const domain = domains.get(m.userId) ?? null;
    m.domainCluster = domainClusterSize(domain, cohort.membersPerDomain);
    m.domain = domainClusterIsNamedInReason(m.domainCluster) ? domain : null;
  }

  const young = members.filter((m) => m.young);
  const youngInTopN = young.filter((m) => m.bestRank <= config.topN).length;
  const youngEntries = young.reduce((n, m) => n + m.entryIds.length, 0);
  const entriesPerYoung = young.length ? youngEntries / young.length : 0;
  const burst = densestWindow(
    members.map((m) => m.userCreatedAt.getTime()),
    config.burstWindowHours * HOUR_MS
  );
  const ipCluster = Math.max(0, ...members.map((m) => m.ipCluster));
  const domainCluster = Math.max(0, ...members.map((m) => m.domainCluster));

  return {
    signals: {
      youngTopN: { fired: youngInTopN >= config.minYoungInTopN, score: youngInTopN },
      burst: { fired: burst >= config.minBurst, score: burst },
      entriesPerYoung: {
        fired:
          young.length >= config.minYoungAccounts && entriesPerYoung >= config.minEntriesPerYoung,
        score: Math.round(entriesPerYoung * 100) / 100,
      },
      cluster: {
        fired: ipCluster >= config.minIpCluster || domainCluster >= config.minDomainCluster,
        score: Math.max(ipCluster, domainCluster),
      },
    },
    members,
    ipSource: registrationIps !== null,
  };
}
