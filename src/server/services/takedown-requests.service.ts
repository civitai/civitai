import * as z from 'zod';
import {
  answerLimitErrors,
  caseIntakeInput,
  createModeratorClient,
  ModeratorClientError,
} from '@civitai/moderation';
import type {
  AnswersFor,
  CaseActInput,
  CaseDetailInput,
  CaseIntakeInput,
  CasePartyActionInput,
  CasePartyViewInput,
} from '@civitai/moderation';
import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';
import { TRPCError } from '@trpc/server';
import { hasModeratorPageAccess } from '~/server/services/moderator-grants';
import { asRefusal } from '~/server/utils/moderator-refusal';
import { createTtlMemo } from '~/server/utils/ttl-memoize';

// Filed in the moderator app, which owns the case engine. This client holds only the scoped intake
// credential (MOD_CASES_TOKEN).
const casesClient = createModeratorClient({
  endpoint: env.MODERATOR_APP_INTERNAL_URL || env.MODERATOR_APP_URL,
  token: env.MOD_CASES_TOKEN,
  onFailure: (failure) =>
    logToAxiom({
      type: 'error',
      name: 'takedown-request-failed',
      action: failure.action,
      status: failure.status,
      message: failure.message,
    }),
});

export const takedownRequestsConfigured = () => !!env.MOD_CASES_TOKEN;

// One case for a moderator, on a credential of its own: `casesClient`'s cannot read a case.
const caseDetailClient = createModeratorClient({
  endpoint: env.MODERATOR_APP_INTERNAL_URL || env.MODERATOR_APP_URL,
  token: env.MOD_CASE_DETAIL_TOKEN,
  actorSigningKey: env.MOD_ACTOR_SIGNING_KEY,
  onFailure: (failure) =>
    logToAxiom({
      type: 'error',
      name: 'case-detail-failed',
      action: failure.action,
      status: failure.status,
      message: failure.message,
    }),
});

type Actor = { id: number; roles?: string[] };

function requireToken(token: string | undefined, message: string) {
  if (!token?.trim()) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message });
}

const caseDetailShape = z.looseObject({ ref: z.string(), pii: z.boolean() });

export type CaseReadDeps = {
  hasPageAccess: (actor: Actor) => Promise<boolean>;
  read: (input: CaseDetailInput) => Promise<unknown>;
};

const caseReadDeps: CaseReadDeps = {
  hasPageAccess: (actor) => hasModeratorPageAccess(actor, '/cases'),
  read: (input) => caseDetailClient.caseDetail(input),
};

/** One case as the moderator app's /cases page shows it to `actor`; `pii` says whether contact is included. */
export async function readCaseAs(actor: Actor, ref: string, deps: CaseReadDeps = caseReadDeps) {
  requireToken(env.MOD_CASE_DETAIL_TOKEN, 'Case reads are not configured.');
  if (!(await deps.hasPageAccess(actor)))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Reading cases needs access to the moderator app’s /cases page.',
    });
  const detail = await deps.read({ ref, userId: actor.id }).catch(asRefusal);
  return caseDetailShape.parse(detail);
}

// Deciding or reopening a case for a moderator, on its own credential: reading a case must not let a
// holder change one.
const caseActClient = createModeratorClient({
  endpoint: env.MODERATOR_APP_INTERNAL_URL || env.MODERATOR_APP_URL,
  token: env.MOD_CASE_ACT_TOKEN,
  actorSigningKey: env.MOD_ACTOR_SIGNING_KEY,
  onFailure: (failure) =>
    logToAxiom({
      type: 'error',
      name: 'case-act-failed',
      action: failure.action,
      status: failure.status,
      message: failure.message,
    }),
});

type CaseAct = CaseActInput extends infer T
  ? T extends unknown
    ? Omit<T, 'userId'>
    : never
  : never;

const caseActResult = z.looseObject({ ref: z.string(), action: z.enum(['decide', 'reopen']) });

export type CaseActDeps = {
  hasPageAccess: (actor: Actor) => Promise<boolean>;
  act: (input: CaseActInput) => Promise<unknown>;
};

const caseActDeps: CaseActDeps = {
  hasPageAccess: (actor) => hasModeratorPageAccess(actor, '/cases'),
  act: (input) => caseActClient.caseAct(input),
};

/** The /cases page's decide or reopen, as `actor`. The moderator app re-checks their `cases.act` grant. */
export async function actOnCaseAs(actor: Actor, act: CaseAct, deps: CaseActDeps = caseActDeps) {
  requireToken(env.MOD_CASE_ACT_TOKEN, 'Case actions are not configured.');
  if (!(await deps.hasPageAccess(actor)))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Deciding cases needs access to the moderator app’s /cases page.',
    });
  const result = await deps.act({ ...act, userId: actor.id }).catch(asRefusal);
  return caseActResult.parse(result);
}

const caseTickResult = z.object({
  evaluated: z.number(),
  alerted: z.number(),
  overdue: z.number(),
  // A moderator app older than this field sends none.
  unsent: z.number().default(0),
});

/** One clock evaluation in the moderator app, which records and alerts on its own. */
export async function runCaseTick() {
  return resultOf(caseTickResult, await casesClient.caseTick());
}

const fieldSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(['text', 'textarea', 'email', 'url', 'urlList', 'checkbox', 'signature', 'select']),
  required: z.boolean(),
  help: z.string().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
});
export type RequestField = z.infer<typeof fieldSchema>;

const formSchema = z.object({
  key: z.string(),
  title: z.string(),
  mailbox: z.string().email(),
  fields: z.array(fieldSchema),
});
export type RequestForm = z.infer<typeof formSchema>;

const caseViewSchema = z.object({
  publicRef: z.string(),
  title: z.string(),
  role: z.string(),
  state: z.object({ id: z.string(), label: z.string(), terminal: z.boolean() }),
  receivedAt: z.string(),
  items: z.array(z.object({ url: z.string(), state: z.string() })),
  actions: z.array(z.object({ id: z.string(), label: z.string(), fields: z.array(fieldSchema) })),
  // Nullish: the moderator app may be a release behind.
  decided: z.object({ decision: z.string(), at: z.string() }).nullish(),
});
export type CaseView = z.infer<typeof caseViewSchema>;

/** The moderator app answers every action as `{ ok, result }` (modActionResponse). */
const resultOf = <T extends z.ZodType>(schema: T, answer: unknown): z.infer<T> =>
  schema.parse(z.object({ result: z.unknown() }).parse(answer).result);

// Definitions change only by a hand-applied version, so a minute's staleness costs nothing and keeps
// every form page view from being a cross-app call (single-flight, failures not cached).
// Each form is checked on its own, so one bad definition takes down only its own form.
export const getRequestForms = createTtlMemo(async (): Promise<RequestForm[]> => {
  const { definitions } = resultOf(
    z.object({ definitions: z.array(z.unknown()) }),
    await casesClient.caseDefinitions()
  );
  const forms: RequestForm[] = [];
  for (const d of definitions) {
    const form = formSchema.safeParse(d);
    if (form.success) forms.push(form.data);
    else
      logToAxiom({
        type: 'error',
        name: 'takedown-request-form-skipped',
        payload: { processKey: (d as { key?: unknown } | null)?.key },
      });
  }
  return forms;
}, 60_000);

export type SubmitResult =
  | { ok: true; publicRef: string; receiptUnsent: boolean }
  | { ok: false; fieldErrors?: Record<string, string>; message: string; status?: number };

/**
 * Only a refusal the moderator app worded for the person keeps its message. Anything else, including an
 * ingress 4xx (a bad credential, an action one app doesn't know yet), is "unavailable", so the page
 * offers the mailbox instead of internal text or a false "link expired".
 */
function refusal(e: unknown): Extract<SubmitResult, { ok: false }> {
  if (e instanceof ModeratorClientError && e.isPublic && e.status)
    return { ok: false, message: e.message, fieldErrors: e.fieldErrors, status: e.status };
  return { ok: false, message: 'unavailable', status: 503 };
}

/**
 * Intake's answers for a receipt it knows did not go. `queued` can still fail after it has answered.
 * `capped` is left out: it would tell a submitter that others have filed with that address.
 */
const RECEIPT_UNSENT = new Set(['no-address', 'no-notice', 'error']);

/** Refuses answers past the wire limits, naming each one, or of a shape no form sends. */
function refusedAnswers(
  values: Record<string, unknown>,
  sending: AnswersFor
): Extract<SubmitResult, { ok: false }> | null {
  const fieldErrors = answerLimitErrors(values, sending);
  if (Object.keys(fieldErrors).length)
    return { ok: false, message: 'Some answers are too long.', fieldErrors, status: 400 };
  return caseIntakeInput.shape.values.safeParse(values).success
    ? null
    : { ok: false, message: 'Some answers could not be read.', status: 400 };
}

export async function submitRequest(
  input: Omit<CaseIntakeInput, 'values'> & { values: Record<string, unknown> }
): Promise<SubmitResult> {
  const refused = refusedAnswers(input.values, 'request');
  if (refused) return refused;
  try {
    const res = resultOf(
      z.object({ publicRef: z.string(), receipt: z.string().optional() }),
      await casesClient.caseIntake(input as CaseIntakeInput)
    );
    return {
      ok: true,
      publicRef: res.publicRef,
      receiptUnsent: RECEIPT_UNSENT.has(res.receipt ?? ''),
    };
  } catch (e) {
    return refusal(e);
  }
}

export async function viewCase(input: CasePartyViewInput) {
  try {
    return {
      ok: true as const,
      view: resultOf(caseViewSchema, await casesClient.casePartyView(input)),
    };
  } catch (e) {
    return refusal(e);
  }
}

export async function actOnCase(
  input: Omit<CasePartyActionInput, 'values'> & { values: Record<string, unknown> }
) {
  const refused = refusedAnswers(input.values, 'update');
  if (refused) return refused;
  try {
    await casesClient.casePartyAction(input as CasePartyActionInput);
    return { ok: true as const };
  } catch (e) {
    return refusal(e);
  }
}
