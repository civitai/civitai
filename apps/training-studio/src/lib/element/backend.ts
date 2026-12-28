// The web-component's StudioBackend: the browser-direct half of the contract in
// docs/training-studio-web-component.md. Most calls run with a freshly-minted host token and talk to
// the orchestrator with the client-safe cores. Every call that spends (a training run, an edit, a
// suggestion, an epoch archive), plus pricing a continuation and Review's mature count, goes to the
// Studio's own server routes through the host's `studioServer` hook.
import { createCivitaiClient } from '@civitai/orchestration-client';
import type { StudioBackend } from '$lib/backend';
import type {
  GenerateRequest,
  ModelPageRequest,
  PickedModel,
  PickModelRequest,
  PublishRequest,
  StudioLocation,
} from '$lib/host';
import { UploadError } from '$lib/upload';
import { AutoLabelRefusedError } from '$lib/autolabel-errors';
import { computeFromPrices } from '$lib/pricing-core';
import { KOHYA_FLAG_KEY } from '$lib/data/trainingModels';
import * as orch from '$lib/orchestrator-core';
import type { OrchestratorClient } from '$lib/orchestrator-core';
import * as train from '$lib/train-core';
import * as edit from '$lib/edit-helpers-core';
import type { TrainingTextCheckInput } from '$lib/training-text';
import { parseServiceStatus } from '$lib/service-status-core';
import { studioServerCalls, type StudioServerFetch } from '$lib/studio-server-calls';

/** What an embedding page must inject into <civitai-training-studio> (as a JS property, never an
 *  attribute — it carries a credential provider). */
export interface StudioElementHost {
  /** Called per request and again after a 401 — the host mints server-side and returns the raw token. */
  getOrchestratorToken(): Promise<string>;
  /** The Studio's server routes, reached through the host's server as this user: `path` is the
   *  Studio route's path and query (`/api/train`, `/api/continue-training?…`, `/api/dataset-rating`,
   *  `/api/edit-image`, `/api/suggest-instruction`, `/api/epoch-archive?…`). A host without it cannot
   *  start or price training, generate an edit or a suggestion, or build an archive: the element
   *  refuses rather than spend from the browser. */
  studioServer?: StudioServerFetch;
  /** Unused: an edit's prompt is now checked by the Studio server it is submitted to. Kept so
   *  existing hosts still type-check. */
  checkTrainingText?(
    input: TrainingTextCheckInput
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Whether the run's model (and, when given, the run's version on it) still counts for this user
   *  (not missing, not deleted by its owner), answered by the host's server; it should settle (time
   *  out) on its own. Omit and a run links its stored modelId unchecked. */
  modelLive?(modelId: number, modelVersionId?: number): Promise<boolean>;
  /** Spendable balances for the pricing UI; omit (or resolve null) to hide balances. */
  getBuzzBalances?(): Promise<{ yellow: number; green: number; blue: number } | null>;
  /** The main app's `training.getStatus` (available, moderator message, blocked models). Omit (or
   *  resolve null) and the element shows no status banner and blocks only the models the Studio itself
   *  can't train (Flux.2). */
  getTrainingStatus?(): Promise<{
    available: boolean;
    message?: string | null;
    blockedModels?: string[];
    blockedModelReasons?: Record<string, string>;
  } | null>;
  /** A membership plan to offer non-members on Review (the host runs the A/B and logs exposure).
   *  Omit, or resolve null, and Review shows no offer. */
  getMembershipOffer?: StudioBackend['getMembershipOffer'];
  /** Auto-label is free to the user, so it must run on the host's system-paid path: a workflow
   *  submitted with the user's token is charged to the user. A host without these makes
   *  auto-label unavailable rather than charge for it. */
  autoLabelSubmit?: StudioBackend['autoLabelSubmit'];
  autoLabelPoll?: StudioBackend['autoLabelPoll'];
  config: {
    orchestratorEndpoint: string;
    orchestratorMode?: 'dev' | 'prod';
    imageLocation?: string | null;
    /** The host page's Buzz color (green domain vs yellow). When set, the element locks the Buzz
     *  mode to it — no user toggle, and nothing persisted to localStorage. Omit to leave the
     *  user's own toggle in charge. `yellow` also reads dataset items unblurred (`datasetBlob`). */
    buzzMode?: 'yellow' | 'green';
    /** Whether this user may generate with UNPUBLISHED training results — the main app gates that
     *  on membership (member or moderator). Pass `false` for a non-member: the per-epoch Generate
     *  affordance disables with a membership explanation instead of silently doing nothing. Omit
     *  when the host doesn't know (behaves as before). */
    canGenerateUnpublished?: boolean;
    /** Whether this user holds a paid membership (tier other than `free`). Without one, a mature
     *  run's samples are blurred when Blue paid any of it, and Review says so. Omit when the host
     *  doesn't know. */
    isPaidMember?: boolean;
    /** The host's membership-plans page, linked from the membership explanations. Relative = same-tab
     *  in-host navigation, absolute = new tab. Omit to render the explanation without a link. */
    pricingUrl?: string;
    /** The host's support ticket portal, offered on a run held for review past the raise
     *  threshold. Opens in a new tab. Omit to render the panel without a link. */
    supportUrl?: string;
    /** The host's dataset storage policy, linked beside the dataset-sharing choice. */
    dataPolicyUrl?: string;
    /** The signed-in user's id. Keys the New training flow's browser-local autosave; omit and
     *  nothing is autosaved. */
    userId?: number;
    /** The per-model catalog gates (`ModelCard.flagKey`) this user may see, plus `KOHYA_FLAG_KEY`
     *  when they may train with Kohya — the embed's stand-in for the shell's server-side
     *  `allowedModelFlags`. Omitted => every gated model, and Kohya, stays hidden. */
    enabledModelFlags?: string[];
  };
  hrefFor(loc: StudioLocation): string;
  navigate(loc: StudioLocation, opts?: { refreshAll?: boolean }): Promise<void>;
  /** Open the host page's own generator in place, seeded with an epoch's weights — no navigation.
   *  Preferred over `generateUrl` when both are provided. */
  generate?(req: GenerateRequest): void;
  /** URL for the main app's `/generate` deep link primed with an epoch's weights; omit both this
   *  and `generate` to hide the per-epoch Generate affordance (e.g. the viewing user can't use
   *  the generator hand-off). */
  generateUrl?(req: GenerateRequest): string;
  /** URL for the main app's publish-from-workflow entry (draft model + wizard) for a run's
   *  checkpoint; omit to hide the Publish affordance. Relative = same-tab, absolute = new tab. */
  publishUrl?(req: PublishRequest): string;
  /** The same entry, adding the run as a new version of one of the owner's models; omit to offer
   *  only the new-model Publish. */
  publishVersionUrl?(req: PublishRequest): string;
  /** URL for the run's model page — draft or published (runs carry a modelId once a draft
   *  exists); omit to hide the "view model" affordance. Relative = same-tab, absolute = new tab. */
  modelPageUrl?(req: ModelPageRequest): string;
  /** Open the host's own model picker for the Custom base; resolves null when the user cancels.
   *  Omit to keep the paste-an-AIR input alone. */
  pickModel?(req: PickModelRequest): Promise<PickedModel | null>;
}

class UnauthorizedError extends Error {}

const AUTO_LABEL_UNAVAILABLE = 'Auto-labeling is unavailable right now.';
const TRAINING_UNAVAILABLE =
  'Training is unavailable on this page right now. Reload and try again.';
// Nothing was sent, so the image keeps its cap slot.
const autoLabelUnavailable = () =>
  Promise.reject(new AutoLabelRefusedError(AUTO_LABEL_UNAVAILABLE));

export function elementBackend(host: StudioElementHost): StudioBackend {
  // Orchestrator tokens are short-lived and a watched training outlives them, so a 401 anywhere in a
  // call gets ONE re-mint (host.getOrchestratorToken) + re-run before the failure surfaces. The cores
  // throw plain Errors with the status stripped; the interceptor is how a 401 stays detectable here.
  const call = async <T>(
    fn: (client: OrchestratorClient, token: string) => Promise<T>
  ): Promise<T> => {
    const attempt = async (): Promise<{ value: T } | { err: unknown; unauthorized: boolean }> => {
      const token = await host.getOrchestratorToken();
      const client = createCivitaiClient({
        baseUrl: host.config.orchestratorEndpoint,
        env: host.config.orchestratorMode === 'dev' ? 'dev' : 'prod',
        auth: token,
      });
      let unauthorized = false;
      client.interceptors.response.use((res) => {
        if (res.status === 401) unauthorized = true;
        return res;
      });
      try {
        return { value: await fn(client, token) };
      } catch (err) {
        return { err, unauthorized: unauthorized || err instanceof UnauthorizedError };
      }
    };
    const first = await attempt();
    if ('value' in first) return first.value;
    if (!first.unauthorized) throw first.err;
    const retried = await attempt();
    if ('value' in retried) return retried.value;
    throw retried.err;
  };

  const hostStatus = async () => {
    const raw = host.getTrainingStatus ? await host.getTrainingStatus() : null;
    return raw ? parseServiceStatus(raw) : null;
  };
  const kohyaAllowed = () => host.config.enabledModelFlags?.includes(KOHYA_FLAG_KEY) === true;
  const server = host.studioServer
    ? studioServerCalls(host.studioServer)
    : studioServerCalls(() => Promise.reject(new Error(TRAINING_UNAVAILABLE)));

  // A blob read through its run: a mature item of a restricted run comes back as the blocked placeholder.
  const readThroughRun = async (token: string, air: string, workflowId: string) => {
    const res = await fetch(
      orch.consumerBlobUrl(host.config.orchestratorEndpoint, air, workflowId),
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (res.status === 401) throw new UnauthorizedError(`Dataset image unavailable (401)`);
    if (!res.ok) throw new Error(`Dataset image unavailable (${res.status})`);
    // The orchestrator's CORS exposes X-NSFW-Level.
    return { blob: await res.blob(), nsfwLevel: res.headers.get('x-nsfw-level') ?? undefined };
  };

  return {
    listTrainings: () => call((client) => orch.listTrainingWorkflows(client)),

    getRunDetail: (workflowId) =>
      call(async (client) => {
        const detail = await orch.getTrainingWorkflow(client, workflowId);
        if (!detail) throw new Error('Training not found.');
        return detail;
      }),

    // No hook: the stored link stands unchecked.
    modelLive: (modelId, modelVersionId) =>
      host.modelLive ? host.modelLive(modelId, modelVersionId) : Promise.resolve(true),

    customModelProblem: (air) => call((client) => train.customModelProblem(client, air)),
    getRunDataset: (workflowId) => call((client) => orch.getRunDataset(client, workflowId)),

    datasetBlob: (air, workflowId) =>
      call(async (client, token) => {
        // Off the green domain, the user's own dataset is never blurred: read it outside the run,
        // whose mature restriction would serve a mature item as the blocked placeholder. Any failure
        // there (e.g. the signed URL's CORS) falls back to the run's read: blurred, never missing.
        if (host.config.buzzMode === 'yellow') {
          try {
            const { url, nsfwLevel } = await orch.signedBlobUrl(client, air);
            const res = await fetch(url);
            if (res.ok) return { blob: await res.blob(), nsfwLevel };
          } catch {
            // fall through
          }
        }
        return readThroughRun(token, air, workflowId);
      }),

    sampleBlob: (air, workflowId) =>
      call(async (_client, token) => (await readThroughRun(token, air, workflowId)).blob),

    listGenerations: (media) => call((client) => orch.listGenerations(client, media)),

    uploadUrl: async () => {
      try {
        return await call((client) => orch.blobUploadUrl(client));
      } catch (err) {
        // $lib/upload reads status/permanent off UploadError; a presign failure is always retryable.
        throw new UploadError(
          0,
          err instanceof Error ? err.message : 'Could not start the upload.'
        );
      }
    },

    autoLabelSubmit: (items, mode, media) =>
      host.autoLabelSubmit ? host.autoLabelSubmit(items, mode, media) : autoLabelUnavailable(),

    autoLabelPoll: (workflowId, signal) =>
      host.autoLabelPoll
        ? host.autoLabelPoll(workflowId, signal)
        : Promise.reject(new Error(AUTO_LABEL_UNAVAILABLE)),

    submitTraining: server.submitTraining,

    datasetRating: host.studioServer ? server.datasetRating : undefined,
    datasetLimit: host.studioServer ? server.datasetLimit : undefined,
    pendingLicenses: host.studioServer ? server.pendingLicenses : undefined,
    acceptLicense: host.studioServer ? server.acceptLicense : undefined,

    listEditGenerations: () => call((client) => edit.listEditGenerations(client)),

    editImageQuote: (imageUrl) => call((client) => edit.editImageQuote(client, imageUrl)),

    editImageSubmit: server.editImageSubmit,

    editImagePoll: (workflowId) => call((client) => edit.pollEditImage(client, workflowId)),

    suggestQuote: () => call((client) => edit.suggestQuote(client)),

    suggestSubmit: server.suggestSubmit,

    suggestPoll: (workflowId) => call((client) => edit.pollSuggest(client, workflowId)),

    rename: (workflowId, name) => call((client) => train.renameTraining(client, workflowId, name)),

    epochArchive: server.epochArchive,
    deleteTraining: (workflowId) => call((client) => train.deleteTraining(client, workflowId)),

    continueQuote: server.continueQuote,

    continueRun: server.continueRun,

    getFromPrices: () => call((client) => computeFromPrices(client)),

    quoteRun: (input) =>
      input.engine === 'kohya' && !kohyaAllowed()
        ? Promise.reject(new Error(train.KOHYA_UNAVAILABLE))
        : call((client) => orch.trainingPreview(client, input)),

    getBuzz: async () => (host.getBuzzBalances ? host.getBuzzBalances() : null),

    getServiceStatus: hostStatus,

    getMembershipOffer: async () => (host.getMembershipOffer ? host.getMembershipOffer() : null),
  };
}
