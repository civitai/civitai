/**
 * Publishing an app's outputs to its shared grid WITHOUT the host's confirm, on the viewer's
 * per-app opt-in (`blocks.publishGenerationOutputsStanding`). The host decides here whether a
 * `PUBLISH_GENERATION_OUTPUTS` request may even try it; the server checks the opt-in, the flag
 * and the burst bound again. A refusal falls back to the confirm, except a BAD_REQUEST
 * (`isPublishBodyRefusal`), which the block hears as-is.
 */

/**
 * A real click (or key press) inside THIS app's frame, read synchronously at the top of the
 * handler: `navigator.userActivation` is transient and page-wide (a click on host chrome counts
 * too), so it must be active AND focus must be on this iframe. No `userActivation` API: `null`.
 */
export type FrameActivation = { userActivation: boolean | null; frameHasFocus: boolean };

export function readFrameActivation(iframe: HTMLIFrameElement | null): FrameActivation {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const activation = (nav as { userActivation?: { isActive?: boolean } } | undefined)
    ?.userActivation;
  return {
    userActivation: activation ? activation.isActive === true : null,
    frameHasFocus:
      iframe != null && typeof document !== 'undefined' && document.activeElement === iframe,
  };
}

/**
 * May this publish try the standing path? Every condition must hold; otherwise the host draws
 * the confirm.
 *
 * - `flagOn`: the viewer's client flag (the server checks its own copy).
 * - not `reviewMode`: a review mount always asks.
 * - `activation`: a real gesture in this frame (bound: a remembered consent never publishes from
 *   a timer, on load, or from a background call).
 * - at least one workflow is named, and every one was SUBMITTED from this page since it loaded
 *   (`submitted`), never one the app only queried.
 * - `inFlight`: one standing publish at a time.
 */
export function mayTryPublishStanding(opts: {
  flagOn: boolean;
  reviewMode: boolean;
  activation: FrameActivation;
  workflowIds: readonly string[];
  submitted: ReadonlySet<string>;
  inFlight: boolean;
}): boolean {
  return (
    opts.flagOn &&
    !opts.reviewMode &&
    opts.activation.userActivation === true &&
    opts.activation.frameHasFocus &&
    opts.workflowIds.length > 0 &&
    opts.workflowIds.every((id) => opts.submitted.has(id)) &&
    !opts.inFlight
  );
}

/**
 * Records the workflow a submit reply names, for `mayTryPublishStanding`. Only the host's own
 * submit bridges call this, with the server's reply: never a query result, never block input.
 */
export function rememberSubmittedWorkflow(submitted: Set<string>, snapshot: unknown): void {
  const id = (snapshot as { workflowId?: unknown } | null | undefined)?.workflowId;
  if (typeof id === 'string' && id.length > 0) submitted.add(id);
}

/**
 * Which standing-publish refusals the block hears as-is rather than as a confirm: a refusal from
 * the shared publish body that the confirm would meet again (an output that cannot be
 * published, a malformed request). Every other refusal (not opted in, flag off, burst, an older
 * server without the procedure, a session that must ask) draws the confirm for the same request.
 */
export function isPublishBodyRefusal(err: unknown): boolean {
  const code = (err as { data?: { code?: unknown } } | null)?.data?.code;
  return code === 'BAD_REQUEST';
}

/** The images a publish created, for the notice after a publish without asking. */
export function publishedImageIds(result: unknown): number[] {
  const ids = (result as { imageIds?: unknown } | null)?.imageIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === 'number') : [];
}

export function describePublishStandingNotice(count: number, appName: string | null): string {
  const grid = appName ? `“${appName}”` : 'this app';
  return `Published ${count} ${
    count === 1 ? 'image' : 'images'
  } to ${grid}’s shared grid without asking.`;
}

export function publishStandingOfferLabel(appName: string | null): string {
  const app = appName ? `“${appName}”` : 'this app';
  return `Let ${app} publish your generations to its shared grid without asking each time, until the app updates. You can turn this off in Apps › Activity.`;
}
