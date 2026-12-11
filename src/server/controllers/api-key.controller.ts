import { TRPCError } from '@trpc/server';
import type { ProtectedContext } from '~/server/createContext';
import type {
  AddAPIKeyInput,
  DeleteAPIKeyInput,
  GetAPIKeyInput,
  GetUserAPIKeysInput,
  SetBuzzLimitInput,
} from '~/server/schema/api-key.schema';
import {
  deleteApiKey,
  deleteApiKeys,
  getApiKey,
  getUserApiKeys,
  mintApiKey,
  setApiKeyBuzzLimit,
} from '~/server/services/api-key.service';
import { preventReplicationLag } from '~/server/db/db-lag-helpers';
import { throwDbError, throwNotFoundError } from '~/server/utils/errorHandling';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { trackModActivity } from '~/server/services/moderator.service';
import { generateSecretHash } from '~/server/utils/key-generator';
import { RESTRICTED_ACCOUNT_MESSAGE } from '~/server/common/content-restriction';
import { assertAccountNotRestricted } from '~/server/services/account-restriction.service';
import { getBuzzSpendForSubjects, type Subject } from '~/server/http/orchestrator/api-key-spend';
import { generationServiceCookie } from '~/shared/constants/generation.constants';
import { isDocsApiKey } from '~/shared/constants/docs-api-key.constants';

export async function getApiKeyHandler({
  input,
  ctx,
}: {
  input: GetAPIKeyInput;
  ctx: ProtectedContext;
}) {
  const { id } = input;

  try {
    // Scoped to the caller: an id belonging to someone else must be indistinguishable from one
    // that doesn't exist, or this enumerates the key table by owner and scope.
    const apiKey = await getApiKey({ id, userId: ctx.user.id });
    if (!apiKey) throw throwNotFoundError(`No api key with id ${id}`);

    return { success: !!apiKey, data: apiKey };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
}

export async function getUserApiKeysHandler({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: GetUserAPIKeysInput;
}) {
  const { user } = ctx;
  const apiKeys = await getUserApiKeys({ ...input, userId: user.id });

  return apiKeys;
}

export async function addApiKeyHandler({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: AddAPIKeyInput;
}) {
  const { user } = ctx;
  if (ctx.impersonatedBy != null) await assertNotModeratorAccount(user.id);
  await assertAccountNotRestricted(user.id, user);
  const apiKey = await mintApiKey(
    { ...input, userId: user.id },
    { refusalMessage: RESTRICTED_ACCOUNT_MESSAGE, logName: 'add-api-key-closed-account-expire' }
  );
  if (ctx.impersonatedBy != null)
    await auditImpersonatedMint(ctx.impersonatedBy, user.id, input.name, apiKey);
  await preventReplicationLag('userApiKeys', user.id);

  return apiKey;
}

/**
 * A key on a moderator account acts as a moderator, which an impersonation never may (see isMod).
 * Read from the account: an impersonated session's user always has `isModerator` false.
 */
async function assertNotModeratorAccount(userId: number) {
  // primary: decides whether a credential is minted.
  const account = await dbWrite.user.findUnique({
    where: { id: userId },
    select: { isModerator: true },
  });
  if (account?.isModerator)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: "API keys can't be created for a moderator account while impersonating",
    });
}

/**
 * A key whose audit row cannot be written is deleted again, so none is left unattributed. The
 * system-account route (api-routes/admin/system-account-api-key.ts) audits its mints the same way
 * but keeps the key when the audit fails.
 */
async function auditImpersonatedMint(
  moderatorId: number,
  userId: number,
  name: string,
  apiKey: string
) {
  const hash = generateSecretHash(apiKey);
  let apiKeyId: number | undefined;
  try {
    // primary: the key was inserted a moment ago.
    ({ id: apiKeyId } = await dbWrite.apiKey.findUniqueOrThrow({
      where: { key: hash },
      select: { id: true },
    }));
    await trackModActivity(moderatorId, {
      entityType: 'user',
      activity: 'mintApiKeyWhileImpersonating',
      entityId: userId,
      details: { apiKeyId: String(apiKeyId), name },
    });
  } catch (error) {
    // Should the delete fail too, this line is the only record of the key.
    await deleteApiKeys({ key: hash, userId }).catch((deleteError) =>
      logToAxiom({
        type: 'error',
        name: 'impersonated-api-key-unaudited',
        userId,
        moderatorId,
        payload: { apiKeyId },
        error: safeError(deleteError),
      })
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The API key could not be created. Try again.',
      cause: error,
    });
  }
}

export async function setBuzzLimitHandler({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: SetBuzzLimitInput;
}) {
  const { user } = ctx;

  // A key must not raise or clear its own limit; the credential gate alone allows it.
  const { subject } = ctx;
  if (subject && subject.type === 'apiKey' && subject.id === input.id) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'A token cannot modify its own spend limit. Use a different key or session auth.',
    });
  }

  // Verify the key belongs to the requesting user before mutating.
  const existing = await dbRead.apiKey.findFirst({
    where: { id: input.id, userId: user.id, type: 'User' },
    select: {
      id: true,
      name: true,
      type: true,
      expiresAt: true,
      tokenScope: true,
      tokenScopeWide: true,
    },
  });
  if (!existing) throw throwNotFoundError(`No api key with id ${input.id} on your account`);
  // The docs mint each key with a fixed limit and a 30-day life; a new one comes from the docs.
  if (isDocsApiKey(existing))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        'A developer docs key keeps the Buzz limit it was created with. Create your own key to set a different one.',
    });

  const updated = await setApiKeyBuzzLimit({
    id: input.id,
    userId: user.id,
    buzzLimit: input.buzzLimit,
  });
  await preventReplicationLag('userApiKeys', user.id);

  // Audit trail in ClickHouse `actions`. Fire-and-forget. Captures who
  // changed which subject's limit and what the new value is â€” useful when
  // diagnosing "why did my agent suddenly stop generating" later.
  ctx.track
    .action({
      type: 'BuzzLimit_Set',
      details: {
        subjectType: 'apiKey',
        subjectId: input.id,
        buzzLimit: input.buzzLimit,
        viaSubject: (ctx as unknown as { subject?: unknown }).subject ?? null,
      },
    })
    .catch(() => {});

  return updated;
}

export async function getApiKeySpendHandler({ ctx }: { ctx: ProtectedContext }) {
  const { user } = ctx;
  try {
    // Build the subject list from the user's User-type API keys plus their
    // OAuth consents â€” *only* those with a buzzLimit configured. Subjects
    // without a limit have nothing to display in the UI and would just
    // generate 404s on the orchestrator side.
    const [apiKeys, consents] = await Promise.all([
      dbRead.apiKey.findMany({
        where: { userId: user.id, type: 'User' },
        select: { id: true, name: true, buzzLimit: true },
      }),
      dbRead.oauthConsent.findMany({
        where: { userId: user.id },
        select: { clientId: true, buzzLimit: true },
      }),
    ]);

    const hasLimit = (raw: unknown) =>
      Array.isArray(raw) ? raw.length > 0 : raw != null && typeof raw === 'object'; // legacy { limit, period } shape

    const subjects: Subject[] = [
      ...apiKeys
        .filter((k) => k.name !== generationServiceCookie.name && hasLimit(k.buzzLimit))
        .map((k): Subject => ({ type: 'apiKey', id: k.id })),
      ...consents
        .filter((c) => hasLimit(c.buzzLimit))
        .map((c): Subject => ({ type: 'oauth', id: c.clientId })),
    ];

    if (subjects.length === 0) return [];
    return await getBuzzSpendForSubjects(user.id, subjects);
  } catch (err) {
    // The orchestrator endpoint may be unreachable / not yet deployed in some
    // environments â€” return an empty list rather than failing the page render.
    return [];
  }
}

export async function deleteApiKeyHandler({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: DeleteAPIKeyInput;
}) {
  const { user } = ctx;

  try {
    const deleted = await deleteApiKey({ ...input, userId: user.id });

    if (!deleted)
      throw throwNotFoundError(`No api key with id ${input.id} associated with your user account`);

    await preventReplicationLag('userApiKeys', user.id);

    return deleted;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
}
