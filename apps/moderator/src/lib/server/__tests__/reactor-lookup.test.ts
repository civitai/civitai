import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Three properties here fail silently — the page renders a full, plausible table in every case.
 *
 * `concentration` is the page's whole product: without it the ranking is raw count, which on the
 * account this was built against put the confirmed sock sixth among thirteen indistinguishable rows.
 *
 * The IPv6 `/64` grouping has to happen inside the query. Grouped afterwards, `HAVING uniq(...) > 1`
 * runs per exact address, and the rotation case it exists to catch — two accounts on one prefix, never
 * on the same suffix — is exactly what it drops.
 *
 * `totalAccounts: null` is not `0`. Zero sorts to the top as the strongest possible signal; the panel
 * orders narrowest-first, so an address with no login history behind it would lead the list.
 */

const chQueries = vi.hoisted(() => [] as string[]);
const chRows = vi.hoisted(() => [] as unknown[][]);
const chParamQueries = vi.hoisted(() => [] as { query: string; params: Record<string, number> }[]);

// 🔴 The fake HONOURS `LIMIT`. Ignoring it makes every assertion about a row budget vacuous — the
// caller gets all the canned rows however small the budget is, so shrinking `CLUSTER_SCAN` from 1000
// to 50 left this whole file green. A fake that answers more generously than the database is not a
// fake of the database.
vi.mock('$lib/server/clickhouse', () => ({
  getClickhouse: () => ({
    $query: (sql: string) => {
      chQueries.push(sql);
      const rows = chRows.shift() ?? [];
      const limit = Number(sql.match(/LIMIT\s+(\d+)\s*$/m)?.[1]);
      return Promise.resolve(Number.isInteger(limit) ? rows.slice(0, limit) : rows);
    },
    // The parameterized page read. Like `LIMIT` above, the fake honours the rank window the query
    // asks for, row 1 included, so an offset that never reaches the query shows.
    query: ({ query, query_params }: { query: string; query_params: Record<string, number> }) => {
      chParamQueries.push({ query, params: query_params });
      const { offset, limit } = query_params;
      const rows = (chRows.shift() ?? []) as { rn: string }[];
      const inWindow = rows.filter(
        (r) => Number(r.rn) === 1 || (Number(r.rn) > offset && Number(r.rn) <= offset + limit)
      );
      return Promise.resolve({ json: () => Promise.resolve(inWindow) });
    },
  }),
}));

const pgQueries = vi.hoisted(() => [] as string[]);

// Real Kysely on a driver that never connects, so `hydrate` resolves and the Postgres halves are
// asserted on the SQL they actually emit. Built inside the factory: `vi.hoisted` runs before imports.
vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../test/capture-sql');
  const db = capturingDb(pgQueries);
  return { dbRead: db, dbWrite: db };
});

vi.mock('$lib/server/users.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../users.service')>()),
  usersByIds: (ids: number[]) =>
    Promise.resolve(
      new Map(
        ids.map((id) => [id, { username: `u${id}`, bannedAt: null, muted: false, deletedAt: null }])
      )
    ),
}));

vi.mock('$lib/server/moderation-memory.service', () => ({
  strikeCountsByUserIds: () => Promise.resolve(new Map()),
}));

const { getInflationActors, getReactorsPage, getSharedIps, getSharedIpCoverage } = await import(
  '../reactor-lookup.service'
);
const { OWN_ACTIVITY_ONLY } = await import('../clickhouse-filters');

beforeEach(() => {
  chQueries.length = 0;
  chParamQueries.length = 0;
  chRows.length = 0;
  pgQueries.length = 0;
});

const runReactors = (days: number, minCount = 5) =>
  getInflationActors(990100027, { category: 'reactions', days, minCount });

describe('getReactors', () => {
  it('counts reactions GIVEN, never reactions withdrawn', async () => {
    await runReactors(3);

    expect(chQueries[0]).toContain("'Image_Delete'");
    expect(chQueries[0]).toMatch(/type NOT IN \(/);
    // The revert: an `IN` here counts withdrawals as engagement, and one account that reacted then
    // unreacted renders as two events.
    expect(chQueries[0]).not.toMatch(/type IN \(/);
  });

  it('ranks by concentration, and caps AFTER scoring', async () => {
    await runReactors(3);

    const q = chQueries[0];
    // The floor leads the ordering so the surviving rows come first, but concentration is still what
    // ranks them against each other.
    expect(q).toMatch(/ORDER BY count >= \d+ DESC, count \/ total DESC/);
    // 🔴 The revert that costs the page its purpose. Ranking by raw count and cutting at the limit
    // drops a 100%-on-one-creator account with 31 reactions — rank 151 by count on the measured
    // case — while keeping thirteen ordinary accounts with 380-410 each.
    expect(q).not.toMatch(/ORDER BY count DESC\s*\n?\s*LIMIT/);
  });

  it('computes the denominator over ALL owners, in the same pass', async () => {
    await runReactors(3);

    const q = chQueries[0];
    expect(q).toContain('countIf(ownerId = 990100027) AS count');
    expect(q).toContain('count() AS total');
    expect(q).toContain('uniq(ownerId) AS owners');
    // Filtering the pass to the target makes `total` equal `count`, every row 100%, and the ranking
    // it feeds meaningless.
    expect(q).not.toMatch(/WHERE[^]*ownerId = 990100027/);
  });

  it('applies the volume floor, and reports how many accounts it removed', async () => {
    chRows.push([
      {
        userId: '1',
        count: '9',
        entities: '9',
        total: '20',
        owners: '3',
        matched: '1',
        reactors: '4',
      },
      {
        userId: '2',
        count: '1',
        entities: '1',
        total: '80',
        owners: '60',
        matched: '1',
        reactors: '4',
      },
    ]);

    const report = await runReactors(3, 5);

    // Without the floor, concentration ordering puts accounts that reacted ONCE — trivially "100%" —
    // at the head of the list; 15 of the 20 such rows on the measured account were single reactions.
    expect(report.actors.map((a) => a.userId)).toEqual([1]);
    expect(report.total).toBe(1);
    expect(report.belowFloor).toBe(3);
    // 🔴 The two counts above are arithmetic on fields the FIXTURE supplies, so they say nothing about
    // the SQL that derives them. Both windows must be asserted on the statement: `count() OVER ()` in
    // place of the `sum(count >= n) OVER ()` pins `belowFloor` at 0 forever — the banner never renders
    // and the silent empty page this whole change exists to fix comes straight back, green.
    expect(chQueries[0]).toContain('sum(count >= 5) OVER () AS matched');
    expect(chQueries[0]).toContain('count() OVER () AS reactors');
    expect(chQueries[0]).not.toMatch(/count\(\) OVER \(\) AS matched/);
  });

  it('reports the floor cost even when NOTHING clears the floor', async () => {
    chRows.push([
      {
        userId: '2',
        count: '1',
        entities: '1',
        total: '80',
        owners: '60',
        matched: '0',
        reactors: '900',
      },
    ]);

    const report = await runReactors(3, 5);

    // 🔴 The revert this catches: applying the floor as a `WHERE` inside the query. That returns no
    // rows at all, so both window counts read 0 and the page reports "nobody is boosting this
    // creator" for the case where 900 accounts are — one reaction each, which is what a wide farm
    // looks like and what concentration cannot rank.
    expect(report.actors).toEqual([]);
    expect(report.total).toBe(0);
    expect(report.belowFloor).toBe(900);
    // Asserted on the SQL as well as the result: the fake returns its canned rows whatever the query
    // says, so it cannot simulate a floor moved back into the database, and the assertions above
    // would stay green through exactly that revert.
    // The negative is anchored rather than a `[2-9]` class: `HAVING count >= 12` satisfies a substring
    // check for `>= 1` AND misses that class, so the guard would go vacuous the day the floor default
    // reaches double digits.
    expect(chQueries[0]).toMatch(/HAVING count >= 1$/m);
    expect(chQueries[0]).not.toMatch(/(HAVING|WHERE) count >= (?!1$)\d+/m);
  });

  it('bounds the pass by the window', async () => {
    await runReactors(30);

    // `time` is the table's leading sort key across 844M rows; an unbounded pass scans all of it.
    expect(chQueries[0]).toContain('time >= now() - INTERVAL 30 DAY');
  });

  it('reports the population over the floor, not the page size', async () => {
    chRows.push([
      {
        userId: '1',
        count: '9',
        entities: '9',
        total: '9',
        owners: '1',
        matched: '1340',
        reactors: '1400',
      },
    ]);
    const report = await getInflationActors(990100027, {
      category: 'reactions',
      days: 3,
      minCount: 5,
    });

    // `.length` here would render the cap as the answer — "100 reactors" on a creator with 1,340.
    expect(report?.total).toBe(1340);
  });
});

describe('getReactorsPage', () => {
  const OWNER = 990100027;
  // Ranked rows as the query returns them: every reactor over a floor of 5 first, then one under it.
  const ranked = (overFloor: number, under = 1) =>
    Array.from({ length: overFloor + under }, (_, i) => ({
      userId: String(5000 + i),
      count: String(i < overFloor ? 50 - (i % 40) : 1),
      entities: '3',
      total: '60',
      owners: '2',
      matched: String(overFloor),
      reactors: String(overFloor + under),
      rn: String(i + 1),
    }));
  const page = (offset: number, limit: number, minCount = 5) =>
    getReactorsPage(OWNER, { days: 3, minCount, offset, limit });

  it("ranks in reactors_of's order, then by user id, so equal ranks never straddle a page", async () => {
    await runReactors(3, 5);
    chRows.push(ranked(3));
    await page(0, 10, 5);
    const [{ query, params }] = chParamQueries;
    const ofOrder = chQueries[0].match(/ORDER BY ([^\n]+)/)![1].trim();
    const pageOrder = query
      .match(/row_number\(\) OVER \(ORDER BY ([^)]+)\)/)![1]
      .replace('{floor:UInt32}', String(params.floor));
    expect(pageOrder).toBe(`${ofOrder}, userId ASC`);
  });

  it('binds every caller value as a parameter', async () => {
    chRows.push(ranked(3));
    await page(20, 40, 7);
    const [{ query, params }] = chParamQueries;
    expect(params).toEqual({ ownerId: OWNER, floor: 7, days: 3, offset: 20, limit: 40 });
    expect(query).not.toContain(String(OWNER));
    expect(query).toContain('rn > {offset:UInt32} AND rn <= {offset:UInt32} + {limit:UInt32}');
  });

  it('returns the page asked for, past the first 20', async () => {
    chRows.push(ranked(60));
    const out = await page(20, 20);
    expect(out.actors.map((a) => a.userId)).toEqual(Array.from({ length: 20 }, (_, i) => 5020 + i));
    expect(out.actors[0]).toMatchObject({ username: 'u5020', count: 30, concentration: 0.5 });
  });

  it('reports the true count on a page past the end, and on a counts-only read', async () => {
    chRows.push(ranked(291, 174));
    expect(await page(4000, 100)).toEqual({ actors: [], overFloor: 291, belowFloor: 174 });
    chRows.push(ranked(291, 174));
    expect(await page(0, 0)).toEqual({ actors: [], overFloor: 291, belowFloor: 174 });
  });

  it('drops a reactor under the floor that falls inside the page', async () => {
    chRows.push(ranked(4, 3));
    const out = await page(0, 10);
    expect(out.actors.map((a) => a.userId)).toEqual([5000, 5001, 5002, 5003]);
    expect(out).toMatchObject({ overFloor: 4, belowFloor: 3 });
  });

  it('reads nothing for an id outside int4', async () => {
    expect(await getReactorsPage(2 ** 31, { days: 3, minCount: 5, offset: 0, limit: 10 })).toEqual({
      actors: [],
      overFloor: 0,
      belowFloor: 0,
    });
    expect(chParamQueries).toHaveLength(0);
  });
});

describe('getStickerPlacers', () => {
  it('reads every placer and applies the floor and the cap in JS', async () => {
    const report = await getInflationActors(990100027, {
      category: 'stickers',
      days: 3,
      minCount: 5,
    });

    // The driver answers with no rows, so the chain stops at the early return and compiles exactly one
    // statement — asserted, because a count left unchecked is how a suite passes over a query that was
    // never built.
    expect(pgQueries).toHaveLength(1);
    // 🔴 A `having` or a `limit` here is the revert. Both make the rows under the floor unreadable, so
    // `belowFloor` is stuck at 0 and the page loses the only thing that tells a moderator its default
    // is why the table is empty — the same defect the reactions branch was just fixed for.
    expect(pgQueries[0]).toContain('"Placement"');
    expect(pgQueries[0]).not.toMatch(/having/i);
    expect(pgQueries[0]).not.toMatch(/limit/i);
    expect(report.belowFloor).toBe(0);
  });
});

describe('getSharedIps', () => {
  const twoAccounts = [1, 2];
  const TARGET = 990100027;

  it('groups and filters by the /64 cluster inside the query', async () => {
    chRows.push([], []);
    await getSharedIps(twoAccounts, { targetId: TARGET });

    const q = chQueries[0];
    expect(q).toContain('IPv6CIDRToRange(toIPv6OrDefault(ip), 64)');
    expect(q).toContain('GROUP BY cluster');
    // The revert. Grouping by the raw address puts the rotation case — the reason the clustering
    // exists — on the wrong side of the HAVING, and it is dropped before anything can regroup it.
    expect(q).not.toMatch(/GROUP BY ip\b/);
    expect(q).toContain('HAVING uniq(targetUserId) > 1');
  });

  it('keeps IPv4 out of the /64 branch', async () => {
    chRows.push([], []);
    await getSharedIps(twoAccounts, { targetId: TARGET });

    // `toIPv6` maps IPv4 into `::ffff:0:0/96`, so an unbranched /64 collapses every IPv4 address in
    // the table into one bucket carrying every account on the site.
    expect(chQueries[0]).toContain("position(ip, ':') > 0");
  });

  it('ranks clusters holding the creator above the LIMIT, then narrowest', async () => {
    chRows.push([], []);
    await getSharedIps(twoAccounts, { targetId: TARGET });

    // Ordered in SQL, not after: a cluster holding the creator has to beat the LIMIT, not just the
    // other rows that survived it.
    expect(chQueries[0]).toContain(`ORDER BY max(targetUserId = ${TARGET}) DESC`);
    // Narrowest next. Descending — the instinctive choice — puts VPN exits on top.
    expect(chQueries[0]).toContain('uniq(targetUserId) ASC');
  });

  it('correlates against the creator even when they are not a listed actor', async () => {
    chRows.push([], []);
    await getSharedIps([111, 222], { targetId: TARGET });

    // 🔴 A creator appears among their own reactors only via self-reactions, and plenty have none.
    // Left out, the panel cannot test the one thing it is best at — "this reactor and the account
    // they are boosting are the same person" — and simply shows fewer rows.
    expect(chQueries[0]).toContain(`IN (111,222,${TARGET})`);
  });

  it('reports unmeasured breadth as null, not zero', async () => {
    chRows.push(
      [{ cluster: '203.0.113.7', userIds: ['1', '2'], ips: ['203.0.113.7'] }],
      // `userActivities` holds no row for that address — nothing to measure breadth against.
      []
    );
    const [account] = await getSharedIps(twoAccounts, { targetId: TARGET });

    expect(account.addresses[0].totalAccounts).toBeNull();
  });

  it('carries breadth through from the activity log', async () => {
    chRows.push(
      [{ cluster: '203.0.113.7', userIds: ['1', '2'], ips: ['203.0.113.7'] }],
      [{ cluster: '203.0.113.7', total: '358' }]
    );
    const [account] = await getSharedIps(twoAccounts, { targetId: TARGET });

    expect(account.addresses[0].totalAccounts).toBe(358);
  });

  it('reads only rows the accounts made themselves, never a moderator action logged against them', async () => {
    chRows.push(
      [{ cluster: '203.0.113.7', userIds: ['1', '2'], ips: ['203.0.113.7'] }],
      [{ cluster: '203.0.113.7', total: '2' }]
    );
    await getSharedIps(twoAccounts, { targetId: TARGET });

    expect(chQueries).toHaveLength(2);
    for (const q of chQueries) expect(q).toContain(OWN_ACTIVITY_ONLY);
  });

  it('keys by account, folding one account’s many addresses into one entry', async () => {
    chRows.push(
      // The rotation case: one pair, six addresses. Address-keyed, this is six near-identical rows.
      [
        {
          cluster: '198.51.100.83',
          userIds: ['990100028', String(TARGET)],
          ips: ['198.51.100.83'],
        },
        {
          cluster: '198.51.100.107',
          userIds: ['990100028', String(TARGET)],
          ips: ['198.51.100.107'],
        },
        {
          cluster: '198.51.100.13',
          userIds: ['990100028', String(TARGET)],
          ips: ['198.51.100.13'],
        },
      ],
      [{ cluster: '198.51.100.83', total: '2' }]
    );
    const accounts = await getSharedIps([990100028], { targetId: TARGET });

    expect(accounts).toHaveLength(1);
    expect(accounts[0].userId).toBe(990100028);
    expect(accounts[0].addresses).toHaveLength(3);
    // The creator gets no entry of its own — it is a member of every finding, so its entry would be
    // a copy of the whole panel.
    expect(accounts.some((a) => a.userId === TARGET)).toBe(false);
    expect(accounts[0].withTarget).toBe(true);
    expect(accounts[0].peers.map((p) => p.isTarget)).toEqual([true]);
  });

  it('sorts a measured address above an unmeasured one', async () => {
    chRows.push(
      [
        { cluster: '198.51.100.9', userIds: ['1', '2'], ips: ['198.51.100.9'] },
        { cluster: '203.0.113.7', userIds: ['1', '2'], ips: ['203.0.113.7'] },
      ],
      [{ cluster: '203.0.113.7', total: '2' }]
    );
    const [account] = await getSharedIps(twoAccounts, { targetId: TARGET });

    // `null` breadth means "no history to measure", which is WEAKER than a measured 2. Sorting it as
    // `?? 0` would rank the one thing nothing is known about as the strongest evidence on the page.
    expect(account.addresses[0].cluster).toBe('203.0.113.7');
  });

  it('is NOT bounded by the page lookback', async () => {
    chRows.push([], []);
    await getSharedIps(twoAccounts, { targetId: TARGET });

    // 🔴 The revert that quietly costs the panel its best evidence. On the case this was built from,
    // the sock and the target share two addresses last used FIVE MONTHS ago — outside every lookback
    // the page offers. A window here is invisible: the panel still renders, just emptier.
    expect(chQueries[0]).not.toContain('INTERVAL');
    expect(chQueries[0]).not.toContain('time >=');
  });

  it('excludes private space, which correlates everyone', async () => {
    chRows.push([], []);
    await getSharedIps(twoAccounts, { targetId: TARGET });

    for (const range of ['10.0.0.0/8', '192.168.0.0/16', 'fc00::/7']) {
      expect(chQueries[0]).toContain(
        `NOT isIPAddressInRange(if((isIPv4String(ip) OR isIPv6String(ip)), ip, '0.0.0.0'), '${range}')`
      );
    }
  });

  it('does not query at all for a single account', async () => {
    // One account shares an address with nobody by definition, and the id list is interpolated
    // unescaped — an unguarded call is a scan with a one-element IN.
    expect(await getSharedIps([1], { targetId: 1 })).toEqual([]);
    expect(chQueries).toHaveLength(0);
  });
});

describe('PUBLIC_IP_ONLY', () => {
  it('never range-checks a value that is not an address', async () => {
    chRows.push([], []);
    await getSharedIps([1, 2], { targetId: 3 });

    // 🔴 `isIPAddressInRange` RAISES on '' and 'unknown', and ClickHouse does not evaluate an AND in
    // order: every call gets the substituted value, and such rows are excluded.
    const q = chQueries[0];
    expect(q).toContain('(isIPv4String(ip) OR isIPv6String(ip)) AND ');
    expect(q).not.toContain('isIPAddressInRange(ip,');
  });
});

describe('getCollectionAdders', () => {
  it('passes the image set as a subquery, never as a materialised id list', async () => {
    await getInflationActors(990100027, { category: 'collections', days: 3, minCount: 5 });

    const grouped = pgQueries.find((q) => q.includes('"CollectionItem"'));
    // The cap is 20k images. Fetched into JS and pasted back, that is 20k bind parameters and an
    // extra round trip, for a plan Postgres drives as the same nested loop of index probes either way.
    expect(grouped).toContain('select "id" from "Image"');
    expect(grouped).not.toMatch(/\$\d{4,}/);
  });

  it('excludes the creator collecting their own work', async () => {
    await getInflationActors(990100027, { category: 'collections', days: 3, minCount: 5 });

    // Left in, it takes the top row and pushes the rows worth reading off the end of the limit.
    expect(pgQueries.find((q) => q.includes('"CollectionItem"'))).toContain('"addedById" !=');
  });
});

describe('getSharedIps per-account budget', () => {
  const TARGET = 990100027;
  const HOARDER = 990100028;
  const QUIET = 990100029;

  // One rotating connection produces far more clusters than everyone else combined: measured on
  // one confirmed case, 29 of 31 belonged to a single reactor.
  const rotation = Array.from({ length: 400 }, (_, i) => ({
    cluster: `198.18.${Math.floor(i / 256)}.${i % 256}`,
    userIds: [String(HOARDER), String(TARGET)],
    ips: [`198.18.${Math.floor(i / 256)}.${i % 256}`],
  }));
  const quiet = {
    cluster: '203.0.113.7',
    userIds: [String(QUIET), String(TARGET)],
    ips: ['203.0.113.7'],
  };

  it('does not let one rotating account starve the others', async () => {
    // The quiet account's single address sits AFTER 400 rows, which is where a flat cluster budget
    // of 50 dropped it — the panel then renders one account and says nothing about the loss.
    chRows.push([...rotation, quiet], []);
    const accounts = await getSharedIps([HOARDER, QUIET], { targetId: TARGET });

    expect(accounts.map((a) => a.userId).sort()).toEqual([QUIET, HOARDER].sort());
  });

  it('caps what it renders per account but reports the true total', async () => {
    chRows.push([...rotation, quiet], []);
    const [hoarder] = await getSharedIps([HOARDER, QUIET], { targetId: TARGET }).then((a) =>
      a.filter((x) => x.userId === HOARDER)
    );

    // Rendering 400 rows is not a panel, and `addresses.length` as the headline would under-report
    // the rotation — which is itself the signal worth reading.
    expect(hoarder.addresses.length).toBeLessThanOrEqual(12);
    expect(hoarder.addressCount).toBe(400);
  });

  it('asks for breadth only on the clusters it kept', async () => {
    chRows.push([...rotation, quiet], []);
    await getSharedIps([HOARDER, QUIET], { targetId: TARGET });

    // The breadth query interpolates an `IN` list. Built from every scanned row it would carry
    // hundreds of addresses to answer about rows nothing renders.
    const ipsAsked = (chQueries[1].match(/'\d+\.\d+\.\d+\.\d+'/g) ?? []).length;
    expect(ipsAsked).toBeLessThanOrEqual(25);
  });
});

describe('getSharedIpCoverage', () => {
  const TARGET = 990100027;
  const row = (i: number) => ({
    cluster: `198.18.${Math.floor(i / 256)}.${i % 256}`,
    userIds: [String(990100028 + (i % 2)), String(TARGET)],
    ips: [`198.18.${Math.floor(i / 256)}.${i % 256}`],
  });
  const rows = (n: number) => Array.from({ length: n }, (_, i) => row(i));

  it('says when the address scan filled its row budget, and only then', async () => {
    chRows.push(rows(1500), []);
    expect(
      (await getSharedIpCoverage([990100028, 990100029], { targetId: TARGET })).scanCapped
    ).toBe(true);
    chRows.push(rows(400), []);
    expect(
      (await getSharedIpCoverage([990100028, 990100029], { targetId: TARGET })).scanCapped
    ).toBe(false);
  });

  it('puts a time limit on both queries when given one', async () => {
    chRows.push(rows(2), []);
    await getSharedIpCoverage([990100028, 990100029], { targetId: TARGET, timeoutSeconds: 15 });
    expect(chQueries).toHaveLength(2);
    for (const q of chQueries) expect(q).toMatch(/SETTINGS max_execution_time = 15\s*$/);
  });

  it('leaves the Reactor Lookup page queries unbounded', async () => {
    chRows.push(rows(2), []);
    await getSharedIps([990100028, 990100029], { targetId: TARGET });
    for (const q of chQueries) expect(q).not.toContain('max_execution_time');
  });
});
