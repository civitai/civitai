import type { NextApiRequest, NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import {
  CIVBOT_CAPABILITIES,
  CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS,
  CIVBOT_JOB_TOOLS,
  CIVBOT_MCP_REQUEST_HEADERS,
  CIVBOT_MCP_RESPONSE_HEADERS,
  civBotToolDecision,
  type CivBotCapability,
} from '@civitai/shared/civbot';
import { env } from '~/env/server';
import { dbRead } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { mutedAccountRefusal } from '~/server/services/account-restriction.service';
import { isAccountMuted } from '~/server/services/account-standing.service';
import { civBotAccessRefusal } from '~/server/services/assistant/civbot-access';
import { getCivBotSettings } from '~/server/services/assistant/civbot-settings';
import { checkAppStepResources } from '~/server/services/blocks/app-step-resources';
import { auditPassThroughPrompts } from '~/server/services/blocks/pass-through-prompt-audit';
import { assertGenerationAllowedNow } from '~/server/services/generation/generation-status-gate';
import { assertWorkflowOwner } from '~/server/services/orchestrator/assert-workflow-owner';
import { outputRestrictions } from '~/server/services/orchestrator/form-graph/output-restrictions';
import { submitWorkflow } from '~/server/services/orchestrator/workflows';
import { getBlockAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { outboundFetchWhileOpen, pipeResponseBody } from '~/server/utils/fetch-timeout';
import { BuzzTypes } from '~/shared/constants/buzz.constants';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { callerTagsRefusal } from '~/shared/utils/app-block-tags';
import type { SessionUser } from '~/types/session';

/** Whose call this is: the user the bearer token resolved to, the token itself, and the site's domain. */
export type CivBotCaller = {
  user: SessionUser;
  token: string;
  domain: ColorDomain;
};

type JsonRpcId = string | number | null;
type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: { name?: unknown; arguments?: unknown };
  result?: unknown;
};
type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const EXCLUDED_TOOLS: ReadonlySet<string> = new Set(CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS);
/** The job tools' arguments the checks read; a re-cased copy of one is refused. */
const JOB_ARGUMENT_KEYS: ReadonlySet<string> = new Set(['whatif', 'stepType', 'steps', 'input']);
const JOB_ARGUMENT_KEYS_FOLDED: ReadonlySet<string> = new Set(
  [...JOB_ARGUMENT_KEYS].map((key) => key.toLowerCase())
);
const EVERY_CAPABILITY = Object.fromEntries(
  CIVBOT_CAPABILITIES.map((key) => [key, true])
) as Record<CivBotCapability, boolean>;
// Names that differ from a tool CivBot gates only by case.
const GATED_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...CIVBOT_JOB_TOOLS, ...EXCLUDED_TOOLS].map((name) => name.toLowerCase())
);
const MAY_BE_QUEUED =
  'The run may already have been queued. Check your generations before trying again.';

// Calls that reach the orchestrator unchanged price, describe or look things up; the element waits
// 60 s for them. A GET is the server's own event stream, which the client reopens when it ends.
const FORWARD_TIMEOUT_MS: Record<string, number> = {
  POST: 120_000,
  GET: 300_000,
  DELETE: 15_000,
};
// A run that waits for its result (the element's dictation) is answered within the element's 60 s.
const BLOCKING_WAIT_SECONDS = 40;
const TOOLS_LIST_MAX_BYTES = 5_000_000;

const orchestratorMcpUrl = () =>
  env.ORCHESTRATOR_ENDPOINT ? `${env.ORCHESTRATOR_ENDPOINT.replace(/\/+$/, '')}/mcp/v2` : null;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A submit whose outcome is unknown: answered as a protocol error, not a tool's refusal. */
type Indeterminate = { indeterminate: string };

const toolError = (text: string): ToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

/**
 * CivBot's orchestrator MCP endpoint. Requests pass through to the orchestrator's MCP server with
 * the caller's own token, except that a real run (`run_step` / `run_workflow` with `whatif: false`)
 * is submitted here with the site generator's checks, and web search and page fetching are off.
 */
export async function relayCivBotMcp(
  req: NextApiRequest,
  res: NextApiResponse,
  caller: CivBotCaller
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return pipeUpstream(await forward(req, res, caller), res);

  const message: unknown = req.body;
  if (!isObject(message))
    return void res
      .status(400)
      .json(rpcError(null, -32600, 'Expected one JSON-RPC request object.'));

  let forwarded: Record<string, unknown> = message;
  const method = typeof message.method === 'string' ? message.method : '';
  if (method !== 'tools/call' && method.toLowerCase() === 'tools/call')
    return void res
      .status(400)
      .json(rpcError((message as JsonRpcMessage).id ?? null, -32601, 'Unknown method.'));
  if (method === 'tools/call') {
    const call = message as JsonRpcMessage;
    const id = call.id ?? null;
    const name = call.params?.name;
    if (typeof name !== 'string') return reply(req, res, id, toolError('Name the tool to call.'));
    if (typeof name === 'string' && EXCLUDED_TOOLS.has(name))
      return reply(req, res, id, toolError(`CivBot does not use ${name}.`));
    if (typeof name === 'string' && CIVBOT_JOB_TOOLS.has(name)) {
      const args = call.params?.arguments;
      if (!isObject(args)) return reply(req, res, id, toolError(`${name} needs its arguments.`));
      const recased = Object.keys(args).find(
        (key) => !JOB_ARGUMENT_KEYS.has(key) && JOB_ARGUMENT_KEYS_FOLDED.has(key.toLowerCase())
      );
      if (recased) return reply(req, res, id, toolError(`Unknown argument: ${recased}.`));
      if (args.whatif !== undefined && typeof args.whatif !== 'boolean')
        return reply(req, res, id, toolError('whatif must be true or false.'));
      const refusal = await jobRefusal(name, args, caller, req);
      if (refusal) return reply(req, res, id, toolError(refusal));
      if (args.whatif === false) return reply(req, res, id, await runJob(name, args, caller));
      // Priced only: the orchestrator is told so in as many words.
      forwarded = { ...message, params: { ...call.params, arguments: { ...args, whatif: true } } };
    } else if (typeof name === 'string' && GATED_TOOL_NAMES.has(name.toLowerCase()))
      return reply(req, res, id, toolError(`Unknown tool: ${name}.`));
  }

  const upstream = await forward(req, res, caller, forwarded);
  if (upstream && message.method === 'tools/list') return sendToolsList(upstream, res);
  return pipeUpstream(upstream, res);
}

/**
 * Why CivBot may not run or price this job now, or null: the `civbot` flag and the brake, then the
 * capability switches and the step types CivBot never runs. Moderators keep every capability, by
 * their account's own flag: a CivBot token's session withholds it.
 */
async function jobRefusal(
  name: string,
  args: Record<string, unknown>,
  caller: CivBotCaller,
  req: NextApiRequest
): Promise<string | null> {
  const account = await dbRead.user.findUnique({
    where: { id: caller.user.id },
    select: { isModerator: true },
  });
  const isModerator = !!account?.isModerator;
  const access = await civBotAccessRefusal({ user: { ...caller.user, isModerator }, req });
  if (access) return access.error;
  const capabilities = isModerator ? EVERY_CAPABILITY : (await getCivBotSettings()).capabilities;
  const decision = civBotToolDecision(name, args, capabilities);
  return 'refuse' in decision ? decision.refuse : null;
}

async function forward(
  req: NextApiRequest,
  res: NextApiResponse,
  caller: CivBotCaller,
  body?: Record<string, unknown>
): Promise<Response | null> {
  const headers = new Headers({ authorization: `Bearer ${caller.token}` });
  for (const name of CIVBOT_MCP_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  // The body sent is always this JSON, whatever the client declared.
  if (body) headers.set('content-type', 'application/json');
  const method = req.method ?? 'GET';
  const url = orchestratorMcpUrl();
  if (!url) return null;
  return outboundFetchWhileOpen(res, url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    timeoutMs: FORWARD_TIMEOUT_MS[method] ?? FORWARD_TIMEOUT_MS.POST,
    redirect: 'manual',
    onError: (error) =>
      logToAxiom({
        name: 'civbot-mcp',
        type: 'error',
        message: 'The orchestrator MCP server did not answer',
        error: safeError(error),
      }),
  });
}

function copyHeaders(upstream: Response, res: NextApiResponse) {
  for (const name of CIVBOT_MCP_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
}

async function pipeUpstream(upstream: Response | null, res: NextApiResponse): Promise<void> {
  if (!upstream) {
    if (!res.headersSent)
      res.status(502).json(rpcError(null, -32603, 'The generation service did not answer.'));
    return;
  }
  res.status(upstream.status);
  copyHeaders(upstream, res);
  if (!upstream.body) return void res.end();
  if (isEventStream(upstream.headers.get('content-type'))) {
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }
  await pipeResponseBody(upstream.body, res);
}

const isEventStream = (type: string | null) => /^text\/event-stream\b/i.test(type?.trim() ?? '');

/** The orchestrator's tool list without the tools CivBot leaves out, in the format it came in. */
async function sendToolsList(upstream: Response, res: NextApiResponse): Promise<void> {
  const type = upstream.headers.get('content-type');
  const declared = Number(upstream.headers.get('content-length'));
  if (!upstream.ok || declared > TOOLS_LIST_MAX_BYTES) return pipeUpstream(upstream, res);
  const text = await upstream.text().catch(() => null);
  if (text === null || text.length > TOOLS_LIST_MAX_BYTES)
    return void res.status(502).json(rpcError(null, -32603, 'The tool list could not be read.'));
  res.status(upstream.status);
  copyHeaders(upstream, res);
  res.send(isEventStream(type) ? filterEventStream(text) : filterJson(text));
}

function filterJson(text: string): string {
  try {
    return JSON.stringify(filterToolsMessage(JSON.parse(text)));
  } catch {
    return text;
  }
}

/** Rewrites each event's data; its `event:`, `id:` and `retry:` lines stay as they were. */
function filterEventStream(text: string): string {
  return text
    .split(/(\r?\n\r?\n)/)
    .map((event) => {
      const lines = event.split(/\r?\n/);
      const data = lines.filter((line) => line.startsWith('data:'));
      if (!data.length) return event;
      let message: unknown;
      try {
        message = JSON.parse(data.map((line) => line.slice(5).replace(/^ /, '')).join('\n'));
      } catch {
        return event;
      }
      const others = lines.filter((line) => !line.startsWith('data:'));
      return [...others, `data: ${JSON.stringify(filterToolsMessage(message))}`].join('\n');
    })
    .join('');
}

/**
 * The job tools lose their output schema too: the MCP client checks a declared schema against every
 * result, and a run submitted here answers with the workflow id alone.
 */
function filterToolsMessage(message: unknown): unknown {
  if (!isObject(message) || !isObject(message.result) || !Array.isArray(message.result.tools))
    return message;
  const tools = message.result.tools
    .filter((tool) => !(isObject(tool) && EXCLUDED_TOOLS.has(String(tool.name))))
    .map((tool) => {
      if (!isObject(tool) || !CIVBOT_JOB_TOOLS.has(String(tool.name))) return tool;
      const { outputSchema: _dropped, ...rest } = tool;
      return rest;
    });
  return { ...message, result: { ...message.result, tools } };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** A tools/call answer in the transport the client accepts: JSON, else one event on a stream. */
function reply(
  req: NextApiRequest,
  res: NextApiResponse,
  id: JsonRpcId,
  result: ToolResult | Indeterminate
) {
  const body = JSON.stringify(
    'indeterminate' in result
      ? rpcError(id, -32603, result.indeterminate)
      : { jsonrpc: '2.0', id, result }
  );
  const accept = String(req.headers.accept ?? '');
  const streamOnly =
    /text\/event-stream/i.test(accept) && !/application\/json|\*\/\*/i.test(accept);
  res.status(200);
  if (!streamOnly) {
    res.setHeader('Content-Type', 'application/json');
    res.send(body);
    return;
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.send(`event: message\ndata: ${body}\n\n`);
}

type Step = { $type: string; input: unknown } & Record<string, unknown>;

/** The orchestrator steps a job tool call runs, or null when the call names none. */
function jobSteps(
  name: string,
  args: Record<string, unknown>
): { steps: Step[]; workflowArguments?: Record<string, unknown> } | null {
  if (name === 'run_step') {
    if (typeof args.stepType !== 'string' || !args.stepType) return null;
    return { steps: [{ $type: args.stepType, input: args.input }] };
  }
  const listed = args.steps;
  const workflow = isObject(listed) ? listed : undefined;
  const steps = Array.isArray(listed) ? listed : workflow?.steps;
  if (!Array.isArray(steps) || !steps.length) return null;
  if (!steps.every((step) => isObject(step) && typeof step.$type === 'string' && step.$type))
    return null;
  const workflowArguments = isObject(workflow?.arguments)
    ? workflow.arguments
    : isObject(args.arguments)
    ? args.arguments
    : undefined;
  return { steps: steps as Step[], ...(workflowArguments ? { workflowArguments } : {}) };
}

function parseMetadata(value: unknown): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A real run: the generator's prompt checks, the generation switch and the site's content rules,
 * then the orchestrator's REST submit with the caller's own token, once (a submit is never retried:
 * the first may have been accepted).
 */
async function runJob(
  name: string,
  args: Record<string, unknown>,
  caller: CivBotCaller
): Promise<ToolResult | Indeterminate> {
  const job = jobSteps(name, args);
  if (!job)
    return toolError(
      name === 'run_step'
        ? 'run_step needs a stepType and its input.'
        : 'run_workflow needs a list of steps, each with a $type.'
    );
  const tagsRefusal = callerTagsRefusal(args.tags);
  if (tagsRefusal) return toolError(tagsRefusal);
  const metadata = parseMetadata(args.metadataJson);
  if (metadata === null) return toolError('metadataJson must be a JSON object.');

  const { user, domain, token } = caller;
  const isGreen = domain === 'green';
  const blocking = args.waitForCompletion !== false;
  try {
    if (user.muted || (await isAccountMuted(user.id, !!user.muted)))
      throw await mutedAccountRefusal(user.id, user);
    await assertGenerationAllowedNow(user);
    await auditPassThroughPrompts(
      {
        userId: user.id,
        assistant: 'civbot',
        isGreen,
        loadIsModerator: async () => !!user.isModerator,
        steps: job.steps,
      },
      'enforce'
    );
    // The App Blocks resource rule, with no moderator exemption: the model writes these steps.
    const { capOutput } = job.workflowArguments
      ? await checkAppStepResources(
          { steps: job.steps, arguments: job.workflowArguments },
          user.id,
          {
            workflow: true,
          }
        )
      : {
          capOutput: (
            await Promise.all(job.steps.map((step) => checkAppStepResources(step.input, user.id)))
          ).some((check) => check.capOutput),
        };
    const tags = (args.tags as string[] | undefined) ?? [];
    const workflow = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the steps are the caller's, checked by the orchestrator
        steps: job.steps as any,
        ...(job.workflowArguments ? { arguments: job.workflowArguments } : {}),
        tags: isGreen ? ['green', ...tags] : tags,
        ...(metadata ? { metadata } : {}),
        currencies: BuzzTypes.toOrchestratorType(getBlockAllowedAccountTypes(isGreen)),
        ...outputRestrictions(capOutput, isGreen ? false : undefined),
      },
      ...(blocking ? { query: { wait: BLOCKING_WAIT_SECONDS } } : {}),
      maxAttempts: 1,
    }).catch((error: unknown) => {
      if (!submitOutcomeUnknown(error)) throw error;
      logToAxiom({
        name: 'civbot-mcp',
        type: 'error',
        message: 'CivBot job submit outcome unknown',
        userId: user.id,
        error: safeError(error),
      });
      return null;
    });
    if (workflow === null) return { indeterminate: MAY_BE_QUEUED };
    if (!workflow?.id) return toolError('The generation service did not start the run.');
    await assertWorkflowOwner(workflow, user.id, token);
    return submitted(workflow, blocking);
  } catch (error) {
    if (error instanceof TRPCError)
      return toolError(error.message || 'This could not be started right now.');
    logToAxiom({
      name: 'civbot-mcp',
      type: 'error',
      message: 'CivBot job submit failed',
      userId: user.id,
      error: safeError(error),
    });
    return toolError('This could not be started right now. Please try again.');
  }
}

// A timeout, a lost connection or a 5xx: the orchestrator may have accepted the run before failing.
const UNKNOWN_OUTCOME_CODES: ReadonlySet<TRPCError['code']> = new Set([
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'TIMEOUT',
]);

function submitOutcomeUnknown(error: unknown): boolean {
  return !(error instanceof TRPCError) || UNKNOWN_OUTCOME_CODES.has(error.code);
}

type SubmittedWorkflow = Awaited<ReturnType<typeof submitWorkflow>>;

/**
 * The orchestrator MCP's own reply shape: a `Workflow <id> <status>.` line, then, for a run that
 * waited, one `{ name, stepType, status, output }` per step (the element's dictation reads it).
 */
function submitted(workflow: SubmittedWorkflow, blocking: boolean): ToolResult {
  const id = workflow.id as string;
  const status = workflow.status ?? 'submitted';
  const steps = (workflow.steps ?? []).map((step) => ({
    name: step.name,
    stepType: step.$type,
    status: step.status,
    ...('output' in step && step.output ? { output: step.output } : {}),
  }));
  const text = blocking
    ? `Workflow ${id} ${status}.\n${JSON.stringify(steps)}`
    : `Workflow ${id} ${status}.`;
  return { content: [{ type: 'text', text }], structuredContent: { workflowId: id } };
}
