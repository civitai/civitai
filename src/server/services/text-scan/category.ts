import type { ChatCompletionStepTemplate } from '@civitai/orchestration-client';
import { getWorkflow, submitWorkflow } from '@civitai/orchestration-client';
import { logToAxiom } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { getCategoryTags } from '~/server/services/system-cache';
import type { ChatCompletionStepLike } from '~/server/services/text-scan/parse';
import { tryParseJson } from '~/server/services/text-scan/parse';
import { getTextScanProfile, isTextScanEntityType } from '~/server/services/text-scan/profiles';
import { textScanTextHash } from '~/server/services/text-scan/prompt';
import { segmentUserText } from '~/server/services/text-scan/segment';
import type {
  TextScanCategoryHook,
  TextScanEntityType,
  TextScanSubject,
} from '~/server/services/text-scan/types';

export const TEXT_CATEGORY_TAG = 'text-category';
export const TEXT_CATEGORY_CALLBACK_PASS = 'category';
const MAX_OUTPUT_TOKENS = 256;
const CATEGORY_SENT_SECONDS = 31 * 24 * 60 * 60;

function log(type: 'error' | 'warning' | 'info', message: string, extra: Record<string, unknown>) {
  return logToAxiom({ name: 'text-category', type, message, ...extra });
}

/** Authors cannot pick adminOnly categories, so the model is not offered them either. */
export async function getPickableCategories(hook: TextScanCategoryHook) {
  const tags = await getCategoryTags(hook.tagType);
  return tags.filter((tag) => !tag.adminOnly).map(({ id, name }) => ({ id, name }));
}

export function buildTextCategorySystemPrompt(names: string[]) {
  return [
    'You sort a post into exactly one category. Read its title and content and choose the category',
    'that best describes what it is about, whatever category its author gave it.',
    'Answer with JSON: {"category": "<name>"}, where <name> is one of these, spelled exactly:',
    ...names.map((name) => `- ${name}`),
  ].join('\n');
}

export function buildTextCategoryResponseFormat(names: string[]) {
  return {
    type: 'json_schema' as const,
    jsonSchema: {
      name: 'text_category',
      schema: {
        type: 'object',
        properties: { category: { type: 'string', enum: [...names] } },
        required: ['category'],
        additionalProperties: false,
      },
      strict: true,
    },
  };
}

/** The offered name the model chose, or null for anything else. Never throws. */
export function parseTextCategoryStep(
  step: ChatCompletionStepLike | undefined,
  names: readonly string[]
): string | null {
  const content = step?.output?.choices?.[0]?.message?.content;
  const json = step?.output?.parsed ?? (content ? tryParseJson(content) : undefined);
  const value = (json as { category?: unknown } | undefined)?.category;
  return typeof value === 'string' && names.includes(value) ? value : null;
}

/** The scan callback URL, marked so the webhook routes it here instead of to the scan callback. */
export function textCategoryCallbackUrl(scanCallbackUrl: string) {
  const url = new URL(scanCallbackUrl);
  url.searchParams.set('pass', TEXT_CATEGORY_CALLBACK_PASS);
  return url.toString();
}

type TextCategoryWorkflowMetadata = {
  entityType?: string;
  entityId?: number;
  textHash?: string;
  categories?: string[];
  /** A re-ask of a category already written: a failed call or an unusable answer keeps it. */
  keepOnNoAnswer?: boolean;
};

/** The subject as the category call reads it: its `categoryFields` when the profile gives them. */
function categorySubject(subject: TextScanSubject): TextScanSubject {
  return subject.categoryFields ? { ...subject, fields: subject.categoryFields } : subject;
}

const categorySentKey = (entityType: TextScanEntityType, entityId: number) =>
  `${REDIS_KEYS.TEXT_SCAN.CATEGORY_SENT}:${entityType}:${entityId}` as const;

/**
 * Whether the text the category call reads differs from what the last submitted call read. The scan
 * skips by its own hash, which cannot see media markers. No record counts as changed; a failed
 * read does not (logged), so a Redis outage sends no extra calls.
 */
export async function textCategoryChanged(
  entityType: TextScanEntityType,
  entityId: number,
  subject: TextScanSubject
) {
  let sent: string | null;
  try {
    sent = await redis.get(categorySentKey(entityType, entityId));
  } catch (e) {
    await log('error', 'category record unreadable; no re-ask', {
      entityType,
      entityId,
      error: (e as Error).message,
    }).catch(() => undefined);
    return false;
  }
  return sent !== textScanTextHash(categorySubject(subject));
}

export type TextCategorySubmitOutcome = 'submitted' | 'no-categories' | 'empty' | 'failed';

/**
 * A separate workflow, not a scan step: the scan request must stay byte-identical. Returns the outcome
 * for an orchestrator rejection or an empty category list (both logged). Callers still need to catch a
 * thrown error from the category lookup or the transport.
 */
export async function submitTextCategoryScan({
  entityType,
  entityId,
  subject,
  hook,
  model,
  maxInputChars,
  scanCallbackUrl,
  keepOnNoAnswer = false,
}: {
  entityType: TextScanEntityType;
  entityId: number;
  subject: TextScanSubject;
  hook: TextScanCategoryHook;
  model: string;
  maxInputChars: number;
  scanCallbackUrl: string;
  keepOnNoAnswer?: boolean;
}): Promise<TextCategorySubmitOutcome> {
  const names = (await getPickableCategories(hook)).map((c) => c.name);
  if (!names.length) {
    await log('warning', 'no categories to offer', { entityType, entityId });
    return 'no-categories';
  }
  const input = categorySubject(subject);
  // One segment: the opening suffices and cost stays flat.
  const [user] = segmentUserText(input, { budget: maxInputChars, maxSegments: 1 }).segments;
  if (!user?.trim()) return 'empty';

  const textHash = textScanTextHash(input);
  const metadata: TextCategoryWorkflowMetadata = {
    entityType,
    entityId,
    textHash,
    categories: names,
    ...(keepOnNoAnswer && { keepOnNoAnswer: true }),
  };
  // The generated ChatCompletionMessage type declares only `role`; content is untyped upstream.
  const stepInput: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: buildTextCategorySystemPrompt(names) },
      { role: 'user', content: user },
    ],
    temperature: 0,
    maxTokens: MAX_OUTPUT_TOKENS,
    chatTemplateKwargs: { enable_thinking: false },
    responseFormat: buildTextCategoryResponseFormat(names),
  };
  const step = {
    $type: 'chatCompletion',
    name: 'textCategory',
    input: stepInput,
  } as ChatCompletionStepTemplate;

  const { data, error } = await submitWorkflow({
    client: internalOrchestratorClient,
    body: {
      metadata,
      tags: [TEXT_CATEGORY_TAG, entityType],
      currencies: [],
      steps: [step],
      callbacks: [
        {
          url: textCategoryCallbackUrl(scanCallbackUrl),
          type: ['workflow:succeeded', 'workflow:failed', 'workflow:expired', 'workflow:canceled'],
        },
      ],
    },
  });
  if (!data?.id) {
    await log('error', 'submit failed', {
      entityType,
      entityId,
      error: error instanceof Error ? error.message : error,
    });
    return 'failed';
  }
  await redis
    .set(categorySentKey(entityType, entityId), textHash, { EX: CATEGORY_SENT_SECONDS })
    .catch(() => null);
  return 'submitted';
}

/** Logs and returns on every failure: there is no record or retry for it to leave in a bad state. */
export async function handleTextCategoryCallback(event: { workflowId: string; status: string }) {
  const { workflowId } = event;
  try {
    const { data } = await getWorkflow({
      client: internalOrchestratorClient,
      path: { workflowId },
    });
    const metadata = (data?.metadata ?? {}) as TextCategoryWorkflowMetadata;
    const { entityType, entityId, categories } = metadata;
    const ctx = { workflowId, entityType, entityId };
    if (
      !data ||
      !(data.tags ?? []).includes(TEXT_CATEGORY_TAG) ||
      !entityType ||
      !isTextScanEntityType(entityType) ||
      entityId === undefined ||
      !Array.isArray(categories)
    )
      return log('warning', 'callback for a workflow text-category does not own', ctx);

    const profile = getTextScanProfile(entityType);
    if (!profile?.category) return log('warning', 'profile has no category hook', ctx);
    const { write } = profile.category;

    const subject = (await profile.load([entityId])).get(entityId);
    if (!subject) return log('info', 'subject gone', ctx);
    // An edit since submit has its own call in flight; this answer is about the old text.
    if (metadata.textHash && textScanTextHash(categorySubject(subject)) !== metadata.textHash)
      return log('info', 'text changed since submit', ctx);
    // From here the answer is about the current text, so no answer clears the old text's category.
    // `noAnswer`: there is no new answer, which on a re-ask leaves the written category alone.
    const clear = async (
      message: string,
      extra: Record<string, unknown> = {},
      noAnswer = false
    ) => {
      const keep = noAnswer && metadata.keepOnNoAnswer;
      if (!keep) await write(entityId, null);
      await log('info', `${message}; category ${keep ? 'kept' : 'cleared'}`, { ...ctx, ...extra });
    };
    const step = (data.steps ?? []).find((s) => s?.$type === 'chatCompletion');
    const output = (step as ChatCompletionStepLike | undefined)?.output;
    const choice = output?.choices?.[0];
    const finishReason = choice?.finishReason ?? choice?.finish_reason ?? null;
    // What the orchestrator says about the step, never the text sent or the answer's prose.
    if (event.status !== 'succeeded')
      return clear(
        `workflow ${event.status}`,
        {
          payload: {
            workflowStatus: data.status,
            stepStatus: step?.status,
            retries: step?.retries,
            startedAt: step?.startedAt,
            completedAt: step?.completedAt,
            warnings: step?.warnings,
            finishReason,
          },
        },
        true
      );
    if (subject.notPublic) return clear('subject not public');

    const name = parseTextCategoryStep(step as ChatCompletionStepLike | undefined, categories);
    if (!name) {
      const answer = (output?.parsed ?? tryParseJson(choice?.message?.content ?? '')) as
        | { category?: unknown }
        | undefined;
      return clear(
        'unusable output',
        {
          payload: {
            finishReason,
            contentLength: choice?.message?.content?.length ?? 0,
            parsed: output?.parsed != null,
            // An off-list name is short; anything longer may be prose, so only its length is logged.
            answer:
              typeof answer?.category !== 'string'
                ? typeof answer
                : answer.category.length <= 40
                ? answer.category
                : `${answer.category.length} chars`,
          },
        },
        true
      );
    }

    const tag = (await getPickableCategories(profile.category)).find((t) => t.name === name);
    if (!tag) return clear('category no longer offered', { name });

    await write(entityId, tag.id);
    await log('info', 'category written', { ...ctx, name, tagId: tag.id });
  } catch (error) {
    await log('error', 'callback failed', { workflowId, error: (error as Error).message }).catch(
      () => undefined
    );
  }
}
