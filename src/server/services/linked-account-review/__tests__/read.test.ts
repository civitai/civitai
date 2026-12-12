import { describe, expect, it } from 'vitest';
import type { LinkedAccountReviewConfig } from '../config';
import { buzzEdges, signIns, type ClickhousePort } from '../read';

// ClickHouse returns UInt64 aggregates as strings; compared as strings, '900' > '1000'.
const port = (rows: object[]): ClickhousePort => ({
  $query: async <T extends object>() => rows as T[],
});

describe('ClickHouse readers', () => {
  it('returns Buzz edges as numbers', async () => {
    const edges = await buzzEdges(
      port([{ sender: '11', payee: '12', amount: '900', senderTotal: '1000' }]),
      new Date(),
      {
        buzzAccountTypes: ['alpha'],
        buzzSenderMin: 1,
        buzzEdgeShare: 0.25,
      } as LinkedAccountReviewConfig
    );
    expect(edges).toEqual([{ from: 11, to: 12, amount: 900, senderTotal: 1000 }]);
  });

  it('scopes Buzz edges to the given senders only when asked', async () => {
    const queries: string[] = [];
    const recording: ClickhousePort = {
      $query: async <T extends object>(sql: string) => {
        queries.push(sql);
        return [] as T[];
      },
    };
    const config = {
      buzzAccountTypes: ['alpha'],
      buzzSenderMin: 1,
      buzzEdgeShare: 0.25,
    } as LinkedAccountReviewConfig;
    await buzzEdges(recording, new Date(), config);
    await buzzEdges(recording, new Date(), config, [11, 12]);
    expect(queries[0]).not.toMatch(/AccountId IN \(/);
    expect(queries[1]).toMatch(/fromAccountId IN \(11,12\)/);
    expect(queries[1]).not.toMatch(/toAccountId IN/);
  });

  it('returns sign-in account counts as numbers', async () => {
    const rows = await signIns(
      port([{ userId: '11', ip: 'x', ipAccounts: '9' }]),
      [11],
      new Date()
    );
    expect(rows).toEqual([{ userId: 11, ip: 'x', ipAccounts: 9 }]);
  });

  // Sign-ins are written with the signed-in account in targetUserId; userId is usually 0 on them.
  it('matches sign-ins and counts accounts per IP by the signed-in account', async () => {
    let sql = '';
    await signIns(
      {
        $query: async <T extends object>(q: string) => {
          sql = q;
          return [] as T[];
        },
      },
      [11],
      new Date()
    );
    expect(sql).toMatch(/SELECT DISTINCT targetUserId AS userId, ip FROM userActivities/);
    expect(sql).toMatch(/AND targetUserId IN \(11\)/);
    expect(sql).toMatch(/uniqExact\(targetUserId\) AS accounts/);
    expect(sql).not.toMatch(/\buserId IN\b/);
  });

  // A sign-in to account 42 on a device still holding account 7's session has userId 7: the
  // reader must never read that column, so account 7 cannot appear in its output.
  it('never reads the acting account of a sign-in', async () => {
    let sql = '';
    await signIns(
      {
        $query: async <T extends object>(q: string) => {
          sql = q;
          return [] as T[];
        },
      },
      [42],
      new Date()
    );
    const bareUserId = sql
      .replace(/targetUserId AS userId/g, '')
      .replace(/l\.userId AS userId/g, '')
      .match(/(?<!target)(?<![.\w])userId\b/g);
    expect(bareUserId).toBeNull();
  });

  it('reads every user when the list spans several queries', async () => {
    const asked: number[] = [];
    const counting: ClickhousePort = {
      $query: async <T extends object>(sql: string) => {
        const ids = /(?:userId|targetUserId) IN \(([\d,]+)\)/.exec(sql)![1].split(',').map(Number);
        asked.push(...ids);
        return ids.map((id) => ({ userId: String(id), ip: 'x', ipAccounts: '2' })) as T[];
      },
    };
    const users = Array.from({ length: 9_001 }, (_, i) => i + 1);
    const rows = await signIns(counting, users, new Date());
    expect(asked).toEqual(users);
    expect(rows).toHaveLength(users.length);
  });
});
