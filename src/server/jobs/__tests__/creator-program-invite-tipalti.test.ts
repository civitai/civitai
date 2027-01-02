import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { constants } from '~/server/common/constants';
import { getInviteMonth, inviteCreatorsToTipalti } from '~/server/jobs/creators-program-jobs';
import { createTipaltiPayee } from '~/server/services/user-payment-configuration.service';

const tipalti = { createPayee: vi.fn(), createPayeeInvitation: vi.fn() };
const refreshCash = vi.fn();

const CREATOR = 1;
const OTHER_CREATOR = 2;
const EXCLUDED = 3;
const OFFICIAL = constants.system.officialUserId;

let balances: { accountId: number; balance: number }[] = [];
const settledCash = (cents: Record<number, number>) => {
  balances = Object.entries(cents).map(([id, balance]) => ({ accountId: Number(id), balance }));
};

const run = () =>
  inviteCreatorsToTipalti({
    getParticipants: async () => balances.map((b) => ({ userId: b.accountId })),
    getBalances: async () => balances,
    createPayee: (input) => createTipaltiPayee(input, async () => tipalti),
    refreshCash,
  });
const invited = () => tipalti.createPayee.mock.calls.map(([payee]) => Number(payee.refCode));
const emailed = () => tipalti.createPayeeInvitation.mock.calls.map(([payeeId]) => payeeId);
const savedPayees = () =>
  dbMock.dbWrite.userPaymentConfiguration.upsert.mock.calls.map(
    ([args]) => (args as { create: { tipaltiAccountId: string } }).create.tipaltiAccountId
  );
const loggedFailures = () =>
  loggingMock.logToAxiom.mock.calls
    .map(([entry]) => entry as { payload?: { failures?: { userId: number }[] } })
    .flatMap((entry) => entry.payload?.failures?.map((f) => f.userId) ?? []);

beforeEach(() => {
  vi.clearAllMocks();
  tipalti.createPayee.mockImplementation(async ({ refCode }) => ({ id: `payee-${refCode}` }));
  tipalti.createPayeeInvitation.mockResolvedValue(undefined);
  dbMock.dbWrite.keyValue.findUnique.mockResolvedValue({ value: [EXCLUDED] });
  dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
  dbMock.dbRead.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: number } }) => ({
      id: where.id,
      email: `${where.id}@example.com`,
    })
  );
  dbMock.dbRead.userPaymentConfiguration.findFirst.mockResolvedValue(null);
});

describe('getInviteMonth', () => {
  it.each([
    ['scheduled run', '2027-01-31T23:50:00Z', '2026-12'],
    ['rerun after midnight', '2027-02-01T00:10:00Z', '2026-12'],
    ['scheduled run in a short month', '2027-02-28T23:50:00Z', '2027-01'],
    ['rerun after a short month', '2027-03-01T00:10:00Z', '2027-01'],
  ])('%s', (_, now, month) => {
    expect(getInviteMonth(new Date(now)).toISOString().slice(0, 7)).toBe(month);
  });
});

describe('creators-program-invite-tipalti', () => {
  it('never invites the official account', async () => {
    settledCash({ [OFFICIAL]: 1_000_000, [CREATOR]: 6_000 });
    await run();
    expect(invited()).toEqual([CREATOR]);
  });

  it('leaves out an account staff invite by hand, whatever it holds', async () => {
    settledCash({ [EXCLUDED]: 1_000_000, [CREATOR]: 6_000 });
    await run();
    expect(invited()).toEqual([CREATOR]);
  });

  it.each([
    ['missing', null],
    ['empty', { value: [] }],
    ['malformed', { value: ['3'] }],
  ])('fails and invites nobody when the exclusion list is %s', async (_, row) => {
    dbMock.dbWrite.keyValue.findUnique.mockResolvedValue(row);
    settledCash({ [CREATOR]: 6_000 });
    await expect(run()).rejects.toThrow('nobody was invited');
    expect(invited()).toEqual([]);
  });

  it('fails and invites nobody when the exclusion list cannot be read', async () => {
    dbMock.dbWrite.keyValue.findUnique.mockRejectedValue(new Error('db down'));
    settledCash({ [CREATOR]: 6_000 });
    await expect(run()).rejects.toThrow('db down');
    expect(invited()).toEqual([]);
  });

  it('finishes without a payee lookup when nobody is over the minimum', async () => {
    settledCash({ [CREATOR]: 5_000 });
    await run();
    // `Prisma.join` throws on an empty list.
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(invited()).toEqual([]);
  });

  it('still invites the others when one payee cannot be created, then fails', async () => {
    settledCash({ [CREATOR]: 6_000, [OTHER_CREATOR]: 6_000 });
    tipalti.createPayee.mockImplementation(async ({ refCode }) => {
      if (Number(refCode) === CREATOR) throw new Error('Tipalti 500');
      return { id: `payee-${refCode}` };
    });
    await expect(run()).rejects.toThrow('1 Tipalti invitation(s) failed');
    expect(emailed()).toEqual([`payee-${OTHER_CREATOR}`]);
    expect(refreshCash).toHaveBeenCalledWith([OTHER_CREATOR]);
    expect(loggedFailures()).toEqual([CREATOR]);
  });

  describe('when Tipalti does not send the email', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('tries again', async () => {
      settledCash({ [CREATOR]: 6_000 });
      tipalti.createPayeeInvitation.mockRejectedValueOnce(new Error('Tipalti 500'));
      const result = run();
      await vi.runAllTimersAsync();
      await result;
      expect(emailed()).toEqual([`payee-${CREATOR}`, `payee-${CREATOR}`]);
    });

    it('saves the payee, invites the others and fails once three tries are used up', async () => {
      settledCash({ [CREATOR]: 6_000, [OTHER_CREATOR]: 6_000 });
      tipalti.createPayeeInvitation.mockImplementation(async (payeeId) => {
        if (payeeId === `payee-${CREATOR}`) throw new Error('Tipalti 500');
      });
      const result = expect(run()).rejects.toThrow('1 Tipalti invitation(s) failed');
      await vi.runAllTimersAsync();
      await result;
      expect(emailed().filter((id) => id === `payee-${CREATOR}`)).toHaveLength(3);
      expect(emailed()).toContain(`payee-${OTHER_CREATOR}`);
      expect(savedPayees().sort()).toEqual([`payee-${CREATOR}`, `payee-${OTHER_CREATOR}`]);
      expect(loggedFailures()).toEqual([CREATOR]);
    });
  });
});
