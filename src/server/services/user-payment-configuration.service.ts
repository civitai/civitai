import type Stripe from 'stripe';
import {
  isBlockedTipaltiStatus,
  NotificationCategory,
  StripeConnectStatus,
  type TipaltiStatus,
} from '~/server/common/enums';
import { env } from '../../env/server';
import { dbRead, dbWrite } from '../db/client';
import { logToAxiom } from '../logging/client';
import { throwBadRequestError, withRetries } from '../utils/errorHandling';
import { getServerStripe } from '../utils/get-server-stripe';
import { createNotification } from './notification.service';
import type { UserPaymentConfiguration } from '~/shared/utils/prisma/models';
import tipaltiCaller, { type TipaltiCaller } from '~/server/http/tipalti/tipalti.caller';
import type { GetTipaltiDashbordUrlSchema } from '~/server/schema/user-payment-configuration.schema';
import type { CashWithdrawalMethod } from '~/shared/utils/prisma/enums';
import { tipaltiTaxFormRequiredEmail } from '~/server/email/templates';

// Since these are stripe connect related, makes sense to log for issues for visibility.
const log = (data: MixedObject) => {
  logToAxiom({ name: 'user-payment-configuration', type: 'error', ...data });
};

export async function getUserPaymentConfiguration({ userId }: { userId: number }) {
  return dbRead.userPaymentConfiguration.findUnique({ where: { userId } });
}

export async function createStripeConnectAccount({ userId }: { userId: number }) {
  const stripe = await getServerStripe();
  if (!stripe) throw throwBadRequestError('Stripe not available');
  const user = await dbRead.user.findUnique({ where: { id: userId } });

  if (!user) throw throwBadRequestError(`User not found: ${userId}`);

  const existingConfig = await dbRead.userPaymentConfiguration.findFirst({
    where: { userId },
  });

  if (existingConfig && existingConfig.stripeAccountId) {
    return existingConfig;
  }

  try {
    const connectedAccount = await stripe.accounts.create({
      type: 'express',
      settings: {
        payouts: {
          schedule: {
            interval: 'manual',
          },
        },
      },
      metadata: {
        userId: user.id.toString(),
      },
    });

    const userStripeConnect = await dbWrite.userPaymentConfiguration.upsert({
      create: {
        userId,
        stripeAccountId: connectedAccount.id,
      },
      update: {
        stripeAccountId: connectedAccount.id,
      },
      where: {
        userId,
      },
    });

    return userStripeConnect;
  } catch (error) {
    log({ method: 'createStripeConnectAccount', error, userId });
    throw error;
  }
}

export async function getStripeConnectOnboardingLink({ userId }: { userId: number }) {
  if (!env.NEXT_PUBLIC_BASE_URL) throw throwBadRequestError('NEXT_PUBLIC_BASE_URL not set');

  const userPaymentConfig = await getUserPaymentConfiguration({ userId });
  if (!userPaymentConfig || !userPaymentConfig.stripeAccountId)
    throw throwBadRequestError('User stripe connect account not found');

  const stripe = await getServerStripe();

  if (!stripe) throw throwBadRequestError('Stripe not available');

  const accountLink = await stripe.accountLinks.create({
    account: userPaymentConfig.stripeAccountId,
    refresh_url: `${env.NEXT_PUBLIC_BASE_URL}/user/stripe-connect/onboard`,
    return_url: `${env.NEXT_PUBLIC_BASE_URL}/user/account#payments`,
    type: 'account_onboarding',
  });

  return accountLink;
}

export async function updateByStripeConnectAccount({
  stripeAccount,
}: {
  stripeAccount: Stripe.Account;
}) {
  const userPaymentConfig = await dbWrite.userPaymentConfiguration.findUnique({
    where: { stripeAccountId: stripeAccount.id },
  });

  if (!userPaymentConfig) throw throwBadRequestError('User stripe connect account not found');

  let updated: UserPaymentConfiguration = userPaymentConfig;

  const data = {
    stripePaymentsEnabled: stripeAccount.payouts_enabled,
  };

  if (stripeAccount.payouts_enabled && stripeAccount.details_submitted) {
    // If we're here, user is good to go!

    updated = await dbWrite.userPaymentConfiguration.update({
      where: { stripeAccountId: stripeAccount.id },
      data: {
        stripeAccountStatus: StripeConnectStatus.Approved,
        ...data,
      },
    });

    if (userPaymentConfig.stripeAccountStatus !== StripeConnectStatus.Approved) {
      await createNotification({
        userId: userPaymentConfig.userId,
        type: 'creators-program-payments-enabled',
        category: NotificationCategory.System,
        key: `creators-program-payments-enabled:${crypto.randomUUID()}`,
        details: {},
      }).catch((error) => {
        // The row is already written: a throw here would fail the webhook after the write.
        log({ method: 'createNotification', error, userId: userPaymentConfig.userId });
      });
    }
  } else if (stripeAccount.requirements?.disabled_reason) {
    // If we're here, user is not good to go!
    updated = await dbWrite.userPaymentConfiguration.update({
      where: { stripeAccountId: stripeAccount.id },
      data: {
        stripeAccountStatus: StripeConnectStatus.Rejected,
        ...data,
      },
    });

    if (userPaymentConfig.stripeAccountStatus !== StripeConnectStatus.Rejected) {
      await createNotification({
        userId: userPaymentConfig.userId,
        type: 'creators-program-rejected-stripe',
        category: NotificationCategory.System,
        key: `creators-program-rejected-stripe:${crypto.randomUUID()}`,
        details: {},
      }).catch((error) => {
        // The row is already written: a throw here would fail the webhook after the write.
        log({ method: 'createNotification', error, userId: userPaymentConfig.userId });
      });
    }
  } else if (stripeAccount.details_submitted) {
    updated = await dbWrite.userPaymentConfiguration.update({
      where: { stripeAccountId: stripeAccount.id },
      data: {
        stripeAccountStatus: StripeConnectStatus.PendingVerification,
        ...data,
      },
    });
  }

  return updated;
}

export const payToStripeConnectAccount = async ({
  byUserId,
  toUserId,
  amount,
  description,
  metadata,
}: {
  byUserId: number;
  toUserId: number;
  amount: number;
  description: string;
  metadata?: MixedObject;
}) => {
  const stripe = await getServerStripe();
  if (!stripe) throw throwBadRequestError('Stripe not available');

  const toUserPaymentConfig = await getUserPaymentConfiguration({ userId: toUserId });
  if (!toUserPaymentConfig || !toUserPaymentConfig.stripeAccountId)
    throw throwBadRequestError('User stripe connect account not found');

  if (!toUserPaymentConfig.stripePaymentsEnabled)
    throw throwBadRequestError('User stripe connect account not enabled for payments');

  try {
    const transfer = await stripe.transfers.create({
      amount,
      currency: 'usd',
      destination: toUserPaymentConfig.stripeAccountId,
      description,
      metadata: {
        byUserId: byUserId.toString(),
        toUserId: toUserId.toString(),
        ...(metadata ?? {}),
      },
    });

    return transfer;
  } catch (error) {
    log({ method: 'payToStripeConnectAccount', error, byUserId, toUserId, amount, description });
    throw error;
  }
};

export const revertStripeConnectTransfer = async ({ transferId }: { transferId: string }) => {
  const stripe = await getServerStripe();
  if (!stripe) throw throwBadRequestError('Stripe not available');

  try {
    const transfer = await stripe.transfers.retrieve(transferId, {
      expand: ['reversals'],
    });

    if (transfer.reversed) {
      return transfer.reversals.data[0];
    }

    const reversal = await stripe.transfers.createReversal(transferId);

    return reversal;
  } catch (error) {
    log({ method: 'revertStripeConnectTransfer', error, transferId });
    throw error;
  }
};

/** `invitationFailed`: the payee is saved, but Tipalti never emailed the creator. */
export async function createTipaltiPayee(
  { userId }: { userId: number },
  getClient: () => Promise<Pick<
    TipaltiCaller,
    'createPayee' | 'createPayeeInvitation'
  > | null> = tipaltiCaller
): Promise<{ invitationFailed: boolean }> {
  const client = await getClient();
  if (!client) {
    throw throwBadRequestError('Tipalti not available');
  }

  const user = await dbRead.user.findUnique({ where: { id: userId } });

  if (!user) throw throwBadRequestError(`User not found: ${userId}`);

  const existingConfig = await dbRead.userPaymentConfiguration.findFirst({
    where: { userId },
  });

  if (existingConfig && existingConfig.tipaltiAccountId) {
    return { invitationFailed: false };
  }

  try {
    const tipaltiPayee = await client.createPayee({
      refCode: user.id.toString(),
      entityType: 'INDIVIDUAL',
      contactInformation: {
        email: user.email as string,
      },
    });

    // Send invite right away:
    // TODO: store some info on the meta object.
    console.log('Tipalti payee created', tipaltiPayee.id);
    let invitationFailed = false;
    await withRetries(() => client.createPayeeInvitation(tipaltiPayee.id), 2, 1000).catch(
      (error) => {
        invitationFailed = true;
        log({
          method: 'createTipaltiPayeeInvitation',
          error,
          userId,
        });
      }
    );

    // Saved even when the email failed: without the id, the next run would create the payee again.
    await dbWrite.userPaymentConfiguration.upsert({
      create: {
        userId,
        tipaltiAccountId: tipaltiPayee.id,
      },
      update: {
        tipaltiAccountId: tipaltiPayee.id,
      },
      where: {
        userId,
      },
    });

    return { invitationFailed };
  } catch (error) {
    log({ method: 'createTipaltiPayee', error, userId });
    throw error;
  }
}

/** The row no longer held the state the caller expected; nothing was written or sent. */
export class TipaltiStaleWriteError extends Error {
  constructor() {
    super('Stored Tipalti state changed before the write');
    this.name = 'TipaltiStaleWriteError';
  }
}

export async function updateByTipaltiAccount({
  tipaltiAccountId,
  tipaltiAccountStatus,
  tipaltiPaymentsEnabled,
  tipaltiWithdrawalMethod,
  unpayableReasons,
  userId,
  expect,
}: {
  tipaltiAccountId?: string;
  tipaltiAccountStatus: TipaltiStatus;
  tipaltiPaymentsEnabled: boolean;
  tipaltiWithdrawalMethod?: CashWithdrawalMethod;
  unpayableReasons?: string[];
  userId?: number;
  /** Write only if the row still holds this state; otherwise throw TipaltiStaleWriteError. */
  expect?: { tipaltiAccountStatus: string; tipaltiPaymentsEnabled: boolean };
}) {
  const found = await dbWrite.userPaymentConfiguration.findUnique({
    where: { tipaltiAccountId, userId },
  });

  if (!found) throw throwBadRequestError('User tipalti account not found');
  let userPaymentConfig: UserPaymentConfiguration = found;

  let updated: UserPaymentConfiguration = userPaymentConfig;

  const data = {
    tipaltiAccountStatus,
    tipaltiPaymentsEnabled,
    tipaltiWithdrawalMethod,
  };

  if (expect) {
    const { count } = await dbWrite.userPaymentConfiguration.updateMany({
      where: {
        tipaltiAccountId,
        userId,
        tipaltiAccountStatus: expect.tipaltiAccountStatus,
        tipaltiPaymentsEnabled: expect.tipaltiPaymentsEnabled,
      },
      data,
    });
    if (count === 0) throw new TipaltiStaleWriteError();
    // The write landed only on the expected state, so that is what the edges below compare against.
    userPaymentConfig = { ...userPaymentConfig, ...expect };
    updated = {
      ...userPaymentConfig,
      tipaltiAccountStatus,
      tipaltiPaymentsEnabled,
      ...(tipaltiWithdrawalMethod !== undefined && { tipaltiWithdrawalMethod }),
    };
  } else {
    updated = await dbWrite.userPaymentConfiguration.update({
      where: { tipaltiAccountId, userId },
      data: {
        ...data,
      },
    });
  }

  // Both notifications are edge-triggered. Tipalti re-sends payeeDetailsChanged for a payee whose
  // state has not moved, and the uuid `key` dedupes nothing, so testing the state rather than the
  // transition re-notifies on every webhook for as long as the account sits in it.
  if (tipaltiPaymentsEnabled) {
    if (!userPaymentConfig.tipaltiPaymentsEnabled) {
      await createNotification({
        userId: userPaymentConfig.userId,
        type: 'creators-program-payments-enabled',
        category: NotificationCategory.System,
        key: `creators-program-payments-enabled:${crypto.randomUUID()}`,
        details: {},
      }).catch((error) => {
        // The row is already written: a throw here would hide that from the caller.
        log({ method: 'createNotification', error, userId: userPaymentConfig.userId });
      });
    }
  } else if (isBlockedTipaltiStatus(tipaltiAccountStatus)) {
    if (!isBlockedTipaltiStatus(userPaymentConfig.tipaltiAccountStatus)) {
      await createNotification({
        userId: userPaymentConfig.userId,
        type: 'creators-program-rejected-tipalti',
        category: NotificationCategory.System,
        key: `creators-program-rejected-tipalti:${crypto.randomUUID()}`,
        details: {},
      }).catch((error) => {
        log({ method: 'createNotification', error, userId: userPaymentConfig.userId });
      });
    }
  }

  // If the user just transitioned from payable -> not payable because of a Tax issue,
  // email them so they can resolve it and we can resume payouts.
  const wasPreviouslyPayable = userPaymentConfig.tipaltiPaymentsEnabled === true;
  const isNowUnpayable = tipaltiPaymentsEnabled === false;
  const hasTaxReason = unpayableReasons?.some((r) => r?.toLowerCase() === 'tax') ?? false;

  if (wasPreviouslyPayable && isNowUnpayable && hasTaxReason) {
    const user = await dbRead.user.findUnique({
      where: { id: userPaymentConfig.userId },
      select: { email: true, username: true },
    });

    if (user?.email) {
      await tipaltiTaxFormRequiredEmail
        .send({ email: user.email, username: user.username })
        .catch((error) => {
          log({
            method: 'tipaltiTaxFormRequiredEmail',
            error,
            userId: userPaymentConfig.userId,
          });
        });
    }
  }

  return updated;
}

export async function getTipaltiDashboardUrl({
  type,
  userId,
}: GetTipaltiDashbordUrlSchema & { userId: number }) {
  const userPaymentConfig = await getUserPaymentConfiguration({ userId });
  if (!userPaymentConfig || !userPaymentConfig.tipaltiAccountId)
    throw throwBadRequestError('User tipalti account not found');

  const client = await tipaltiCaller();
  const accountLink = await client.getPaymentDashboardUrl(userId.toString(), type);

  return accountLink;
}
export const payToTipaltiAccount = async ({
  byUserId,
  toUserId,
  amount,
  description,
  requestId,
}: {
  requestId: string;
  byUserId: number;
  toUserId: number;
  amount: number;
  description: string;
}) => {
  const toUserPaymentConfig = await getUserPaymentConfiguration({ userId: toUserId });
  if (!toUserPaymentConfig || !toUserPaymentConfig.tipaltiAccountId)
    throw throwBadRequestError('User tipalti account not found');

  if (!toUserPaymentConfig.tipaltiPaymentsEnabled)
    throw throwBadRequestError('User tipalti account not enabled for payments');

  const client = await tipaltiCaller();
  const key = `${requestId.slice(0, 16)}`;

  try {
    const paymentBatch = await client.createPaymentBatch([
      {
        payeeId: toUserPaymentConfig.tipaltiAccountId,
        amountSubmitted: {
          currency: 'USD',
          amount,
        },
        refCode: key,
      },
    ]);

    return {
      paymentBatchId: paymentBatch.id,
      paymentRefCode: key,
    };
  } catch (error) {
    log({ method: 'payToStripeConnectAccount', error, byUserId, toUserId, amount, description });
    throw error;
  }
};
