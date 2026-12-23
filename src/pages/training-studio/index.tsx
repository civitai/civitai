import type { FC, Ref } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Anchor, Text, useComputedColorScheme } from '@mantine/core';
import { IconShieldOff } from '@tabler/icons-react';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { useRouter } from 'next/router';
import { env } from '~/env/client';
import { trainingStudioUrl } from '~/utils/training-studio-url';
import { isPreview } from '~/env/other';
import { env as serverEnv } from '~/env/server';
import { Page } from '~/components/AppLayout/Page';
import { openResourceSelectModal } from '~/components/Dialog/triggers/resource-select';
import { seedRawAirResource } from '~/components/form-graph/generation/raw-air-seed';
import { checkStudioModelLive } from '~/components/Training/studio-model-live';
import { getModelUrl } from '~/utils/string-helpers';
import { studioPublishUrl } from '~/components/Training/studio-publish-url';
import { studioMembershipOffer } from '~/components/Training/studio-membership-offer';
import { usePaymentProvider } from '~/components/Payments/usePaymentProvider';
import { useTrackEvent } from '~/components/TrackView/track.utils';
import { checkStudioTriggerWord } from '~/components/Training/studio-trigger-word-check';
import { SUPPORT_LINKS } from '~/components/Support/support.constants';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  canGenerateWithEpochs,
  enabledStudioModelFlags,
  paidMemberHostFlag,
} from '~/utils/training';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { getBaseModelsByAir, getBaseModelsByTrainingAir } from '@civitai/shared/basemodel2';
import { stringifyAIR } from '~/shared/utils/air';
import { ModelType } from '~/shared/utils/prisma/enums';
import { generationGraphPanel } from '~/store/generation-graph.store';
import { trpc } from '~/utils/trpc';

/**
 * The Training Studio embedded in the main app (docs/training-studio-web-component.md), behind the
 * user-toggleable `trainingStudioUi` flag. This page is the HOST: it loads the
 * <civitai-training-studio> element from the studio origin and implements the host contract —
 * token minting via /api/training-studio/host, and the URL space. Every view renders inside the
 * element; navigation is shallow query-state on THIS route (?view=new, ?run=<id>), never a hop to
 * the studio origin.
 */

const STUDIO_URL = trainingStudioUrl();

type StudioLocation = { view: 'home' } | { view: 'new' } | { view: 'run'; workflowId: string };

const StudioTag = 'civitai-training-studio' as unknown as FC<{ ref: Ref<HTMLElement> }>;

const hrefFor = (loc: StudioLocation) =>
  loc.view === 'home'
    ? '/training-studio'
    : loc.view === 'new'
    ? '/training-studio?view=new'
    : `/training-studio?run=${encodeURIComponent(loc.workflowId)}`;

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ session }) => {
    if (!session) return { redirect: { destination: '/login', permanent: false } };
    if (session.user?.bannedAt) return { redirect: { destination: '/', permanent: false } };
    return {
      props: {
        session,
        studioUrl: isPreview ? '/training-studio' : STUDIO_URL,
        // Config rides in as props so el.host can be set the moment the element upgrades — a
        // config fetch on the critical path put ~600ms of "Waiting for a host context…" on every
        // mount. Tokens still mint per-call through /api/training-studio/host.
        //
        // 🔴 The orchestrator URL is deliberately NOT among these props. It is read from the CLIENT
        // env below instead, because the element calls the orchestrator from the BROWSER. Passing
        // `serverEnv.ORCHESTRATOR_ENDPOINT` here is what broke the embed: that value is the
        // in-cluster address, so the browser got a mixed-content warning and ERR_NAME_NOT_RESOLVED.
        // Sourcing it from the client env makes the mistake unavailable rather than merely fixed —
        // there is no server-only value in scope to pass.
        orchestratorMode:
          serverEnv.ORCHESTRATOR_MODE === 'dev' ? ('dev' as const) : ('prod' as const),
      },
    };
  },
});

function TrainingStudioEmbed({
  orchestratorMode,
  studioUrl,
}: {
  orchestratorMode: 'dev' | 'prod';
  studioUrl: string;
}) {
  // Browser-facing, so the PUBLIC origin — never the server's in-cluster `ORCHESTRATOR_ENDPOINT`.
  const orchestratorEndpoint = env.NEXT_PUBLIC_ORCHESTRATOR_ENDPOINT;
  const ref = useRef<HTMLElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [scriptBlocked, setScriptBlocked] = useState(false);
  const [elReady, setElReady] = useState(false);
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const utils = trpc.useUtils();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;

  // Providing generate/generateUrl is the capability signal: without them the element hides its
  // per-epoch Generate affordance. Only the form-graph lane consumes the seeded epoch resource —
  // the v2 lane ignores it — so both need BOTH flags or they would target a lane that silently
  // does nothing with the handoff.
  const features = useFeatureFlags();
  const canGenerate = features.generationAirResources;
  // The host knows its domain color; the element locks its Buzz mode to it (no user toggle).
  const buzzMode: 'yellow' | 'green' = features.isGreen ? 'green' : 'yellow';
  // Epoch generation runs off UNPUBLISHED weights, which this app gates on sign-in — the same
  // predicate as the training-results Generate button (TrainingSelectFile). Passed explicitly so
  // the element can explain the gate instead of a click silently doing nothing.
  const currentUser = useCurrentUser();
  const canGenerateUnpublished = canGenerateWithEpochs(currentUser);
  const isPaidMember = paidMemberHostFlag(currentUser);
  const paymentProvider = usePaymentProvider();
  const { trackAction } = useTrackEvent();
  // Read at call time, so the host effect needn't re-run (and re-set el.host) when these change.
  const membershipOfferRef = useRef<() => ReturnType<typeof studioMembershipOffer>>();
  membershipOfferRef.current = () =>
    studioMembershipOffer({
      userId: currentUser?.id,
      isPaidMember,
      features,
      // Same query keys as useExperiment and InlineMembershipUpsell, so these hit the cache after first load.
      fetchAssignments: () =>
        utilsRef.current.experiments.getAssignments.fetch(undefined, { staleTime: Infinity }),
      fetchPlans: () => utilsRef.current.subscriptions.getPlans.fetch({ paymentProvider }),
      trackAction,
    });
  const enabledModelFlagsKey = enabledStudioModelFlags(features).join(',');
  const enabledModelFlags = useMemo(
    () => enabledModelFlagsKey.split(',').filter(Boolean),
    [enabledModelFlagsKey]
  );

  const run = typeof router.query.run === 'string' ? router.query.run : null;
  const isNew = router.query.view === 'new';
  const studioLocation = useMemo<StudioLocation>(
    () => (run ? { view: 'run', workflowId: run } : isNew ? { view: 'new' } : { view: 'home' }),
    [run, isNew]
  );
  const locationRef = useRef(studioLocation);
  locationRef.current = studioLocation;

  useEffect(() => {
    // Dev-only cache-buster: the element bundle is rebuilt in place, and a cached stylesheet from a
    // previous build renders the studio with stale styling that reads as a theming bug. Prod URLs
    // stay stable for real caching.
    const bust = process.env.NODE_ENV === 'development' ? `?v=${Date.now()}` : '';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `${studioUrl}/element/civitai-training-studio.css${bust}`;
    document.head.appendChild(link);

    // Reuse an already-injected module script and never remove it on cleanup: removing a module
    // <script> does not un-execute it, and re-appending under a fresh cache-busted URL re-runs the
    // module on every remount. The element entry guards its define, but one script per document is
    // the contract.
    if (!document.head.querySelector('script[data-civitai-training-studio]')) {
      const script = document.createElement('script');
      script.type = 'module';
      script.dataset.civitaiTrainingStudio = '';
      script.src = `${studioUrl}/element/civitai-training-studio.js${bust}`;
      script.onerror = () => {
        // A failed tag would satisfy the reuse lookup forever; drop it so a later mount retries.
        script.remove();
        setScriptBlocked(true);
      };
      document.head.appendChild(script);
    }

    let cancelled = false;
    (async () => {
      await customElements.whenDefined('civitai-training-studio');
      if (cancelled || !ref.current) return;

      // Set AFTER upgrade: a property assigned pre-upgrade would shadow the element's accessor.
      const el = ref.current as HTMLElement & { host?: unknown; location?: StudioLocation };
      el.host = {
        getOrchestratorToken: async () => {
          const r = await fetch('/api/training-studio/host');
          if (!r.ok) throw new Error(`token mint failed (${r.status})`);
          return (await r.json()).token as string;
        },
        checkTrainingText: checkStudioTriggerWord,
        // Every paid call, pricing a continuation, and Review's mature count are the Studio
        // server's: this app forwards them (/api/training-studio/studio/*). The element refuses
        // them without it.
        studioServer: (path: string, init?: RequestInit) => {
          if (!path.startsWith('/api/')) return Promise.reject(new Error(`Unknown route ${path}`));
          return fetch(`/api/training-studio/studio/${path.slice('/api/'.length)}`, init);
        },
        // Auto-label is free: it runs on the system token here, never the user's (which would be
        // charged). The element refuses auto-label when a host lacks these.
        autoLabelSubmit: (
          items: { mediaUrl: string; key: string }[],
          mode: 'tag' | 'caption',
          media: 'image' | 'video' | 'audio'
        ) => utilsRef.current.client.training.studioAutoLabelSubmit.mutate({ items, mode, media }),
        autoLabelPoll: (workflowId: string, signal?: AbortSignal) =>
          utilsRef.current.client.training.studioAutoLabelPoll.query({ workflowId }, { signal }),
        // Without this the element has no Blue balance to compare against, and its Review step's
        // Yellow/Green spend confirmation degrades to the vaguer "up to the full price" wording.
        getBuzzBalances: async () => {
          try {
            const accounts = (await utilsRef.current.buzz.getBuzzAccount.fetch()) as Record<
              string,
              number
            >;
            const { yellow, green, blue } = accounts;
            // A missing/non-numeric balance must stay UNKNOWN (null → the element's fail-safe
            // "up to" confirmation), not read as a known zero — blue:0 would assert the whole
            // price is non-Blue with certainty.
            if ([yellow, green, blue].some((v) => typeof v !== 'number')) return null;
            return { yellow, green, blue };
          } catch {
            return null;
          }
        },
        // Same status the classic trainer's TrainStatusMessage reads; the element shows the notice and
        // disables Start when training is off. Null (e.g. the `imageTraining` flag is off) = no banner.
        getTrainingStatus: async () => {
          try {
            return await utilsRef.current.training.getStatus.fetch();
          } catch {
            return null;
          }
        },
        getMembershipOffer: () => membershipOfferRef.current?.() ?? Promise.resolve(null),
        // pricingUrl relative on purpose: the element treats it as an in-host same-tab navigation.
        config: {
          orchestratorEndpoint,
          orchestratorMode,
          buzzMode,
          canGenerateUnpublished,
          isPaidMember,
          pricingUrl: '/pricing',
          supportUrl: SUPPORT_LINKS.portal,
          dataPolicyUrl: '/content/training/data-policy',
          enabledModelFlags,
          userId: currentUser?.id,
        },
        hrefFor,
        navigate: async (loc: StudioLocation) => {
          await routerRef.current.push(hrefFor(loc), undefined, { shallow: true });
        },
        // In-place handoff: seed the epoch's raw-AIR resource and open the globally-mounted
        // sidebar generator (GenerationSidebar in BaseLayout) — no navigation. The element
        // prefers this over generateUrl, which stays as the link fallback.
        generate: canGenerate
          ? (req: { air: string; workflowId: string; name: string }) => {
              if (seedRawAirResource(req)) void generationGraphPanel.open();
            }
          : undefined,
        // Relative on purpose: the element treats a relative URL as a normal same-tab navigation
        // into this app's generator.
        generateUrl: canGenerate
          ? (req: { air: string; workflowId: string; name: string }) =>
              `/generate?${new URLSearchParams(req)}`
          : undefined,
        // Relative on purpose (same-tab). Not gated on canGenerate — the publish entry guards
        // muted/onboarding itself, and publishing doesn't ride the generation lanes.
        publishUrl: studioPublishUrl,
        publishVersionUrl: (req: Parameters<typeof studioPublishUrl>[0]) =>
          studioPublishUrl({ ...req, asVersion: true }),
        modelPageUrl: (req: { modelId: number; modelVersionId?: number }) => getModelUrl(req),
        modelLive: checkStudioModelLive,
        // The studio's Custom base: open this app's resource-select modal and hand back the picked
        // checkpoint as an AIR (the same urn:air:<eco>:checkpoint:civitai:<modelId>@<versionId>
        // shape the studio's paste input takes). Resolves null on cancel.
        pickModel: (req: { ecosystem?: string }) =>
          new Promise<{ air: string; name?: string } | null>((resolve) => {
            // Pre-filter to the base models the run's ecosystem name trains under or is the AIR
            // of; a name matching none shows all checkpoints instead.
            const ecosystemBaseModels = req.ecosystem
              ? [
                  ...new Set([
                    ...getBaseModelsByTrainingAir(req.ecosystem),
                    ...getBaseModelsByAir(req.ecosystem),
                  ]),
                ]
              : [];
            let settled = false;
            openResourceSelectModal({
              title: 'Select a model to train on',
              selectSource: 'training',
              options: {
                resources: [
                  {
                    type: ModelType.Checkpoint,
                    ...(ecosystemBaseModels.length ? { baseModels: ecosystemBaseModels } : {}),
                  },
                ],
              },
              onSelect: (resource) => {
                settled = true;
                resolve({
                  air: stringifyAIR({
                    baseModel: resource.baseModel,
                    type: resource.model.type,
                    modelId: resource.model.id,
                    id: resource.id,
                  }),
                  name:
                    resource.name && resource.name !== resource.model.name
                      ? `${resource.model.name} · ${resource.name}`
                      : resource.model.name,
                });
              },
              // Fires on dismissal only — the select path closes through the dialog store without
              // it, and `settled` guards the ordering either way.
              onClose: () => {
                if (!settled) resolve(null);
              },
            });
          }),
      };
      el.location = locationRef.current;
      setElReady(true);
    })().catch(() => {
      if (!cancelled) setError('Could not start the Training Studio session.');
    });

    return () => {
      cancelled = true;
      link.remove();
    };
  }, [
    orchestratorEndpoint,
    orchestratorMode,
    studioUrl,
    canGenerate,
    buzzMode,
    canGenerateUnpublished,
    isPaidMember,
    enabledModelFlags,
    currentUser?.id,
  ]);

  // Browser navigation (and the element's own host.navigate round-trip) drives the view: the query
  // is the source of truth, pushed into the element as a property whenever it changes.
  useEffect(() => {
    if (!elReady || !ref.current) return;
    (ref.current as HTMLElement & { location?: StudioLocation }).location = studioLocation;
  }, [elReady, studioLocation]);

  // The element follows the host's scheme: a `light` class on the tag flips its palette (the
  // element CSS maps dark styles onto :not(.light)); no class = dark. Root stays transparent
  // either way, so the host background shows through.
  const colorScheme = useComputedColorScheme('dark');
  useEffect(() => {
    ref.current?.classList.toggle('light', colorScheme === 'light');
  }, [elReady, colorScheme]);

  return (
    // The Studio's mobile sticky bar clears this inset: the footer bar while it shows, plus the
    // footer's floating help/scroll-to-top cluster (a 36px button and its 8px margin), which
    // stays at the viewport bottom even after the bar slides out on scroll. The cluster's
    // `no-scroll` variant (`mb-3`) doesn't apply: this page uses the scrollable layout.
    <div className="mx-auto max-w-[1100px] p-4 [--training-studio-bottom-inset:calc(var(--app-footer-offset,0px)+2.75rem)] sm:p-6">
      {scriptBlocked ? (
        <StudioScriptBlockedNotice studioUrl={studioUrl} />
      ) : error ? (
        <p>{error}</p>
      ) : (
        <StudioTag ref={ref} />
      )}
    </div>
  );
}

// The script's onerror can't tell an outage from a blocked request, and testers read a bare
// "unavailable" as an outage when an ad or content blocker had dropped the studio script.
function StudioScriptBlockedNotice({ studioUrl }: { studioUrl: string }) {
  const studio = new URL(studioUrl, window.location.href);
  const siteHost = window.location.hostname;
  // Previews serve the element same-origin (studioUrl is relative): no other host to name or open.
  const crossOrigin = studio.origin !== window.location.origin;

  return (
    <AlertWithIcon
      icon={<IconShieldOff size={16} />}
      iconColor="yellow"
      color="yellow"
      size="sm"
      title="The Training Studio could not load"
    >
      {crossOrigin ? (
        <Text size="sm">
          An ad blocker or content blocker may be blocking it, since it loads from {studio.host}.
          Allow {siteHost} in your blocker and reload the page, or{' '}
          <Anchor href={studio.origin} size="sm">
            open {studio.host} directly
          </Anchor>
          . If nothing is blocking it, the studio may be unavailable right now; please try again
          later.
        </Text>
      ) : (
        <Text size="sm">
          An ad blocker or content blocker may be blocking it. Allow {siteHost} in your blocker and
          reload the page. If nothing is blocking it, the studio may be unavailable right now;
          please try again later.
        </Text>
      )}
    </AlertWithIcon>
  );
}

export default Page(TrainingStudioEmbed, {
  features: (features) => features.trainingStudioUi,
});
