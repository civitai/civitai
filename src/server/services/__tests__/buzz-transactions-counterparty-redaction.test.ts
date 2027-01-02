import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ClickhouseClient from '~/server/clickhouse/client';
import type * as UserService from '~/server/services/user.service';

const { mockQuery, mockGetUsers } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetUsers: vi.fn(),
}));

vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  clickhouse: { $query: (sql: string) => mockQuery(sql) },
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  getUsers: (...args: unknown[]) => mockGetUsers(...args),
}));

import {
  buzzService,
  getUserBuzzTransactions,
  getUserBuzzTransactionsMulti,
  streamUserBuzzTransactionsCsv,
} from '~/server/services/buzz.service';
import { buzzRouter } from '~/server/routers/buzz.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
loggingMock.logToAxiom.mockResolvedValue(null);

const ACCOUNT_ID = 4242;
// Distinct from every other number in the fixtures, so a substring search for it is exact.
const TRIGGERING_USER_ID = 98765;
const REWARD_DETAILS = { type: 'goodContent:image', forId: 123, byUserId: TRIGGERING_USER_ID };
const REWARD_EXT_ID = `goodContent:image:123-${ACCOUNT_ID}-${TRIGGERING_USER_ID}`;
const PURCHASE_EXT_ID = 'pi_own_purchase_ref';

const WINDOW = {
  start: new Date('2026-09-20T00:00:00Z'),
  end: new Date('2026-09-26T23:59:59Z'),
  accountTypes: ['blue', 'green', 'yellow'] as const,
};

function clickhouseRows() {
  const base = {
    date: '2026-09-26 16:51:00',
    amount: 2,
    fromAccountId: 0,
    toAccountId: ACCOUNT_ID,
    fromAccountType: 'blue',
    toAccountType: 'blue',
    description: '',
  };
  return [
    {
      ...base,
      transactionId: '00000000-0000-0000-0000-000000000002',
      type: 'reward',
      details: JSON.stringify(REWARD_DETAILS),
      externalTransactionId: REWARD_EXT_ID,
    },
    {
      ...base,
      transactionId: '00000000-0000-0000-0000-000000000001',
      type: 'purchase',
      details: JSON.stringify({ entityType: 'Model', entityId: 5 }),
      externalTransactionId: PURCHASE_EXT_ID,
    },
  ];
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockQuery.mockReset();
  mockGetUsers.mockReset();
  mockGetUsers.mockResolvedValue([]);
  mockQuery.mockResolvedValue([]);
});

describe('buzz transaction views omit the user who triggered a reward', () => {
  it('getUserBuzzTransactionsMulti', async () => {
    mockQuery.mockResolvedValueOnce(clickhouseRows());

    const { transactions } = await getUserBuzzTransactionsMulti({
      accountId: ACCOUNT_ID,
      ...WINDOW,
    } as Parameters<typeof getUserBuzzTransactionsMulti>[0]);

    expect(transactions).toHaveLength(2);
    const [reward, purchase] = transactions;
    expect(reward.type).toBe(TransactionType.Reward);
    expect(reward.details).toEqual({ type: 'goodContent:image', forId: 123 });
    expect(reward.externalTransactionId).toBeNull();
    expect(JSON.stringify(transactions)).not.toContain(String(TRIGGERING_USER_ID));
    // The account's own processor reference is still shown.
    expect(purchase.type).toBe(TransactionType.Purchase);
    expect(purchase.externalTransactionId).toBe(PURCHASE_EXT_ID);
  });

  it('getUserBuzzTransactions', async () => {
    vi.spyOn(buzzService, 'getAccountTransactions').mockResolvedValue({
      cursor: null,
      transactions: [
        {
          date: '2026-09-26T16:51:00Z',
          type: 'Reward',
          fromAccountId: 0,
          toAccountId: ACCOUNT_ID,
          fromAccountType: 'blue',
          toAccountType: 'blue',
          amount: 2,
          description: 'Buzz Reward',
          details: REWARD_DETAILS,
          externalTransactionId: REWARD_EXT_ID,
        },
        {
          date: '2026-09-26T16:50:00Z',
          type: 'Purchase',
          fromAccountId: 0,
          toAccountId: ACCOUNT_ID,
          fromAccountType: 'yellow',
          toAccountType: 'yellow',
          amount: 1000,
          description: 'Purchase',
          details: {},
          externalTransactionId: PURCHASE_EXT_ID,
        },
      ],
    } as never);

    const { transactions } = await getUserBuzzTransactions({ accountId: ACCOUNT_ID } as Parameters<
      typeof getUserBuzzTransactions
    >[0]);

    expect(transactions).toHaveLength(2);
    const [reward, purchase] = transactions;
    expect(reward.type).toBe(TransactionType.Reward);
    expect(reward.details).toEqual({ type: 'goodContent:image', forId: 123 });
    expect(reward.externalTransactionId).toBeNull();
    expect(JSON.stringify(transactions)).not.toContain(String(TRIGGERING_USER_ID));
    expect(purchase.externalTransactionId).toBe(PURCHASE_EXT_ID);
  });

  it('streamUserBuzzTransactionsCsv', async () => {
    mockQuery.mockResolvedValueOnce(clickhouseRows());

    const chunks: string[] = [];
    for await (const chunk of streamUserBuzzTransactionsCsv({
      accountId: ACCOUNT_ID,
      ...WINDOW,
    } as Parameters<typeof streamUserBuzzTransactionsCsv>[0]))
      chunks.push(chunk);
    const lines = chunks.join('').trim().split('\r\n').filter(Boolean);

    expect(lines).toHaveLength(3);
    const extIdColumn = lines[0].split(',').indexOf('externalTransactionId');
    expect(extIdColumn).toBeGreaterThan(-1);
    const [reward, purchase] = lines.slice(1).map((line) => line.split(','));
    expect(reward[1]).toBe('Reward');
    expect(reward[extIdColumn]).toBe('');
    expect(purchase[1]).toBe('Purchase');
    expect(purchase[extIdColumn]).toBe(PURCHASE_EXT_ID);
    expect(lines.join('\n')).not.toContain(String(TRIGGERING_USER_ID));
  });

  it('hides who placed a paid-out placement and keeps the image it links to', async () => {
    const { redactTransactionCounterparty } = await import(
      '~/server/services/buzz-transaction-redaction'
    );
    const row = {
      type: TransactionType.Fee,
      details: { entityType: 'Image', entityId: 99, placerId: 20, heldAt: 1 },
    };
    expect(redactTransactionCounterparty(row).details).toEqual({
      entityType: 'Image',
      entityId: 99,
      heldAt: 1,
    });
  });
});

describe('tip attribution in account transaction reads', () => {
  const base = {
    date: '2026-09-26T16:51:00Z',
    amount: 25,
    fromAccountId: 10,
    toAccountId: ACCOUNT_ID,
    fromAccountType: 'yellow',
    toAccountType: 'yellow',
    description: null,
  };

  beforeEach(() => {
    mockGetUsers.mockResolvedValue([
      { id: 10, username: 'tip-sender' },
      { id: 20, username: 'tip-recipient' },
      { id: ACCOUNT_ID, username: 'viewer' },
    ]);
  });

  it('attributes the recent dashboard tips using ledger types and a single username lookup', async () => {
    const ledger = vi.spyOn(buzzService, 'getAccountTransactions').mockResolvedValue({
      cursor: null,
      transactions: [
        { ...base, type: 'Tip' },
        {
          ...base,
          type: 0,
          fromAccountId: ACCOUNT_ID,
          toAccountId: 20,
          amount: -25,
          fromAccountType: 'green',
          toAccountType: 'green',
        },
        { ...base, type: 'Tip', fromAccountId: 30 },
        { ...base, type: 'Tip', fromAccountId: 0 },
        { ...base, type: 'Tip', details: { anonymous: true } },
        { ...base, type: 999 },
        { ...base, type: 'Reward' },
        { ...base },
      ],
    } as never);
    const caller = buzzRouter.createCaller({
      user: { id: ACCOUNT_ID, username: 'viewer', onboarding: 255 },
      acceptableOrigin: true,
      features: { buzz: true },
      tokenScope: TokenScope.Full,
      req: { headers: {}, socket: {} },
      res: { setHeader: () => undefined },
      track: { userActivity: vi.fn() },
    } as never);

    const { transactions } = await caller.getAccountTransactions({
      accountId: 999,
      accountType: 'yellow',
    });
    expect(ledger.mock.calls[0][0]).toBe(ACCOUNT_ID);
    expect(mockGetUsers).toHaveBeenCalledTimes(1);
    expect(transactions.map(({ tipAttribution }) => tipAttribution)).toEqual([
      { direction: 'received', username: 'tip-sender' },
      { direction: 'sent', username: 'tip-recipient' },
      { direction: 'received', username: null },
      { direction: 'received', username: null },
      { direction: 'received', username: null },
      undefined,
      undefined,
      undefined,
    ]);
    expect(transactions[1].amount).toBe(-25);
    expect(transactions[5].type).toBe(TransactionType.Tip);
    expect(transactions[0]).not.toHaveProperty('ledgerType');

    const direct = await getUserBuzzTransactions({ accountId: ACCOUNT_ID });
    expect(direct.transactions[0]).not.toHaveProperty('tipAttribution');
  });

  it('attributes historical tips using the owned ledger leg and leaves non-tips unchanged', async () => {
    const common = {
      ...base,
      date: '2026-09-26 16:51:00',
      fromAccountType: 'blue',
      toAccountType: 'blue',
    };
    mockQuery.mockResolvedValueOnce(
      [
        { ...common, type: 'tip', details: '' },
        { ...common, type: 'unknown_0', fromAccountId: ACCOUNT_ID, toAccountId: 20, details: '' },
        { ...common, type: 'tip', details: '{"anonymous":true}' },
        { ...common, type: 'unknown_999', details: '' },
        { ...common, type: 'compensation', details: '' },
      ].map((row, index) => ({
        ...row,
        transactionId: `00000000-0000-0000-0000-00000000000${5 - index}`,
      }))
    );
    const { transactions } = await getUserBuzzTransactionsMulti({
      accountId: ACCOUNT_ID,
      ...WINDOW,
    } as Parameters<typeof getUserBuzzTransactionsMulti>[0]);
    expect(mockGetUsers).toHaveBeenCalledTimes(1);
    expect(transactions.map(({ tipAttribution }) => tipAttribution)).toEqual([
      { direction: 'received', username: 'tip-sender' },
      { direction: 'sent', username: 'tip-recipient' },
      { direction: 'received', username: null },
      undefined,
      undefined,
    ]);
    expect(transactions[1].amount).toBe(-25);
  });

  it('keeps both transaction reads behind the signed-in account boundary', async () => {
    const ledger = vi.spyOn(buzzService, 'getAccountTransactions');
    const caller = buzzRouter.createCaller({
      acceptableOrigin: true,
      features: { buzz: true },
      tokenScope: TokenScope.Full,
      req: { headers: {}, socket: {} },
      res: { setHeader: () => undefined },
      track: { userActivity: vi.fn() },
    } as never);
    await expect(caller.getAccountTransactions({ accountId: ACCOUNT_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(
      caller.getUserTransactions({ ...WINDOW, accountTypes: [...WINDOW.accountTypes] })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(ledger).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('buzz transaction views name only members', () => {
  // The bank's account id is its month, and a member has the same number as their user id.
  const BANK_ID = 202612;
  const row = (id: number, from: [number, string], to: [number, string]) => ({
    transactionId: `00000000-0000-0000-0000-00000000000${id}`,
    date: `2026-09-26 16:51:0${id}`,
    type: 'bank',
    amount: 100,
    fromAccountId: from[0],
    fromAccountType: from[1],
    toAccountId: to[0],
    toAccountType: to[1],
    description: '',
    details: '',
    externalTransactionId: '',
  });

  beforeEach(() => {
    mockGetUsers.mockImplementation(async ({ ids }: { ids: number[] }) =>
      ids.map((id) => ({ id, username: `user-${id}` }))
    );
    mockQuery.mockResolvedValueOnce([
      row(3, [ACCOUNT_ID, 'yellow'], [BANK_ID, 'creatorProgramBank']),
      row(2, [BANK_ID, 'creatorProgramBank'], [ACCOUNT_ID, 'yellow']),
      row(1, [BANK_ID, 'yellow'], [ACCOUNT_ID, 'yellow']),
    ]);
  });

  it('getUserBuzzTransactionsMulti leaves a bank unnamed on either side', async () => {
    const { transactions } = await getUserBuzzTransactionsMulti({
      accountId: ACCOUNT_ID,
      ...WINDOW,
      accountTypes: [...WINDOW.accountTypes],
    });

    const me = `user-${ACCOUNT_ID}`;
    expect(transactions.map((t) => [t.fromUser?.username, t.toUser?.username])).toEqual([
      [me, undefined],
      [undefined, me],
      [`user-${BANK_ID}`, me],
    ]);
  });

  it('getUserBuzzTransactions leaves a bank unnamed on either side', async () => {
    const entry = (from: [number, string], to: [number, string]) => ({
      date: '2026-09-26T16:51:00Z',
      type: 'Bank',
      amount: 100,
      fromAccountId: from[0],
      fromAccountType: from[1],
      toAccountId: to[0],
      toAccountType: to[1],
    });
    // The member with the bank's number is on both sides too, so their name is looked up.
    vi.spyOn(buzzService, 'getAccountTransactions').mockResolvedValue({
      cursor: null,
      transactions: [
        entry([ACCOUNT_ID, 'yellow'], [BANK_ID, 'creatorProgramBank']),
        entry([BANK_ID, 'creatorProgramBank'], [ACCOUNT_ID, 'yellow']),
        entry([BANK_ID, 'yellow'], [ACCOUNT_ID, 'yellow']),
        entry([ACCOUNT_ID, 'yellow'], [BANK_ID, 'yellow']),
      ],
    } as never);

    const { transactions } = await getUserBuzzTransactions({ accountId: ACCOUNT_ID } as Parameters<
      typeof getUserBuzzTransactions
    >[0]);

    const me = `user-${ACCOUNT_ID}`;
    expect(transactions.map((t) => [t.fromUser?.username, t.toUser?.username])).toEqual([
      [me, undefined],
      [undefined, me],
      [`user-${BANK_ID}`, me],
      [me, `user-${BANK_ID}`],
    ]);
  });

  it('streamUserBuzzTransactionsCsv leaves a bank unnamed on either side', async () => {
    const chunks: string[] = [];
    for await (const chunk of streamUserBuzzTransactionsCsv({
      accountId: ACCOUNT_ID,
      ...WINDOW,
      accountTypes: [...WINDOW.accountTypes],
    }))
      chunks.push(chunk);
    const [header, ...lines] = chunks
      .join('')
      .trim()
      .split('\r\n')
      .map((line) => line.split(','));

    const [from, to] = [header.indexOf('fromUser'), header.indexOf('toUser')];
    const me = `user-${ACCOUNT_ID}`;
    expect(lines.map((line) => [line[from], line[to]])).toEqual([
      [me, ''],
      ['', me],
      [`user-${BANK_ID}`, me],
    ]);
  });
});
