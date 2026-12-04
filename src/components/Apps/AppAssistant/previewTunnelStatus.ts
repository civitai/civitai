/** How long the page waits for the app's sandbox to say whether its tunnel is up. */
export const TUNNEL_STATUS_TIMEOUT_MS = 10_000;

/** What the app's sandbox says of its tunnel: running or not, and the host it runs to. */
export interface SandboxTunnelStatus {
  running: boolean;
  host: string | null;
}

/**
 * Asks the app's sandbox (its MCP endpoint, `mcpUrl`, with the user's sandbox token) whether its
 * tunnel is up: the sandbox's own `tunnel_status`, as the server runner asks it. The endpoint is
 * stateless, so one `tools/call` needs no session. Asks for a fresh token once after a 401.
 *
 * `null` whenever the answer is not a clear one — the sandbox did not answer in time, answered with
 * an error status, or said something unreadable. A caller must not read `null` as "down": a sandbox
 * that cannot be reached right now says nothing about the preview.
 *
 * Any authorised request to that endpoint counts as activity for the sandbox's idle clock, so a
 * caller asks only when the user is there (see `AppAssistantPreview`).
 */
export async function fetchSandboxTunnelStatus(
  mcpUrl: string,
  getToken: (opts?: { refresh?: boolean }) => Promise<string>,
  fetchImpl: typeof fetch = (...args) => fetch(...args)
): Promise<SandboxTunnelStatus | null> {
  const body = await callSandboxTool(mcpUrl, getToken, 'tunnel_status', {}, fetchImpl);
  return body === null ? null : tunnelStatusOf(body);
}

/** What the app's sandbox says of its dev server: running or not. */
export interface SandboxDevServerStatus {
  running: boolean;
}

/**
 * Asks the app's sandbox whether its dev server is up: the sandbox's own `dev_server_status`. A
 * direct preview (no tunnel) is served straight from that dev server, so this is its sandbox side,
 * as `tunnel_status` is a tunnel's. `null` exactly as for `fetchSandboxTunnelStatus`: no clear
 * answer, never "down".
 */
export async function fetchSandboxDevServerStatus(
  mcpUrl: string,
  getToken: (opts?: { refresh?: boolean }) => Promise<string>,
  fetchImpl: typeof fetch = (...args) => fetch(...args)
): Promise<SandboxDevServerStatus | null> {
  const body = await callSandboxTool(mcpUrl, getToken, 'dev_server_status', {}, fetchImpl);
  if (body === null) return null;
  const status = runningStatusOf(body);
  return status && { running: status.running };
}

/**
 * Calls one tool of the app's sandbox (its MCP endpoint, `mcpUrl`, with the user's sandbox token) as
 * a single stateless `tools/call`, and answers the response body; `null` when the sandbox did not
 * answer in time or answered with an error status. Asks for a fresh token once after a 401. Any
 * authorised request counts as activity for the sandbox's idle clock: call only while the user is there.
 */
export async function callSandboxTool(
  mcpUrl: string,
  getToken: (opts?: { refresh?: boolean }) => Promise<string>,
  name: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  refresh = false,
  /** How long to wait for the answer: a status read's 10 s unless set (a capture takes longer). */
  timeoutMs = TUNNEL_STATUS_TIMEOUT_MS
): Promise<string | null> {
  let res: Response;
  try {
    const token = await getToken(refresh ? { refresh } : undefined);
    res = await fetchImpl(mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (res.status === 401 && !refresh)
    return callSandboxTool(mcpUrl, getToken, name, args, fetchImpl, true, timeoutMs);
  if (!res.ok) return null;
  return res.text().catch(() => null);
}

/**
 * A `tools/call` answer, as JSON or as one server-sent event: whether the tool failed and its text;
 * `null` when the body is not such an answer.
 */
export function toolResultOf(body: string): { isError: boolean; text: string | undefined } | null {
  const result = toolContentOf(body);
  if (!result) return null;
  const text = result.content.find((part) => part?.type === 'text' && typeof part.text === 'string')
    ?.text as string | undefined;
  return { isError: result.isError, text };
}

/** A `tools/call` answer's content parts (text and images), as JSON or as one server-sent event. */
export function toolContentOf(body: string): {
  isError: boolean;
  content: { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }[];
} | null {
  const message = parseJson(body) ?? parseJson(lastEventData(body));
  const result = (message as { result?: { isError?: unknown; content?: unknown } } | null)?.result;
  if (!result || !Array.isArray(result.content)) return null;
  return { isError: result.isError === true, content: result.content };
}

/**
 * The tunnel status in an MCP `tools/call` answer, as JSON or as one server-sent event; `null` when
 * the answer is an error or does not say.
 */
export function tunnelStatusOf(body: string): SandboxTunnelStatus | null {
  const status = runningStatusOf(body);
  if (!status) return null;
  const { running, host } = status;
  return { running, host: typeof host === 'string' && host ? host : null };
}

/**
 * A sandbox status tool's answer (`tunnel_status`, `dev_server_status`): its JSON object, when it
 * says `running` as a boolean; `null` when the answer is an error or does not say.
 */
function runningStatusOf(body: string): ({ running: boolean } & Record<string, unknown>) | null {
  const result = toolResultOf(body);
  if (!result || result.isError) return null;
  const status = result.text === undefined ? null : parseJson(result.text);
  if (!status || typeof status !== 'object') return null;
  const { running } = status as { running?: unknown };
  if (typeof running !== 'boolean') return null;
  return status as { running: boolean } & Record<string, unknown>;
}

function lastEventData(body: string): string {
  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim());
  return data[data.length - 1] ?? '';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
