import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Group, Loader, Paper, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/router';

import { isAppBlockId } from '~/components/Apps/AppAssistant/appKey';
import type { Sandbox } from '~/components/Apps/AppAssistant/sandboxClient';
import {
  SandboxApiError,
  SandboxSeedNotAppliedError,
  isRunningLimit,
} from '~/components/Apps/AppAssistant/sandboxClient';
import type { SandboxesState } from '~/components/Apps/AppAssistant/useSandboxes';
import { AppError } from '~/components/Apps/AppAssistant/YourApps';
import { FORK_TRY_AGAIN_LABEL } from '~/shared/constants/app-fork.constants';
import {
  WORK_CREATE_FAILED_MESSAGE,
  WORK_LOADING_MESSAGE,
  WORK_QUERY_PARAM,
  WORK_SECRETS_NOTE,
  WORK_TARGET_MISSING_MESSAGE,
  WORK_TOO_LARGE_MESSAGE,
  workLoadedPrompt,
  workNoticeText,
} from '~/shared/constants/app-work.constants';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';

/**
 * "WORK ON THIS APP" — the App Assistant side (`/apps/build?work=<slug>`), for the app's owner and
 * accepted editors. Only an arrival through the button does anything here; an ordinary open of
 * the page is unchanged.
 *
 *   1. Read the work target (`appListings.getWorkTarget`): the team's newest submit.
 *   2. Once the app list (and, with app hibernate, the sleeping list) has loaded:
 *      (a) the app is in the workspace → open it, starting it if it is paused (the page's start);
 *          no new chat, no seed;
 *      (b) it is asleep → the page's one start (`startOrWakeApp`) wakes it, `.env*` included;
 *          never a seed over a sleeping record;
 *      (c) otherwise → `appListings.startWork` builds the seed and the app is CREATED WITH IT, a
 *          new chat opens with a card: "Loaded v0.1.3 (in review). What do you want to change?"
 *   3. Nothing is sent, and no Buzz is spent, until the user types.
 */

type WorkTarget = NonNullable<RouterOutput['appListings']['getWorkTarget']>;

/** What went wrong, as the status line shows it. */
export type WorkProblem =
  | { kind: 'missing' }
  | { kind: 'limit'; error: unknown }
  | { kind: 'message'; message: string; retry: boolean };

/** The line(s) shown above the chat after an arrival, for the app it opened. */
export type WorkArrival = {
  app: string;
  /** Freshly loaded from the seed: the "Loaded vX" card and the secrets note. */
  fresh: boolean;
  version: string;
  state: 'live' | 'in-review';
  notice: WorkTarget['notice'];
};

/** The slug in the page's address, when it is one. */
function workSlugFromQuery(value: unknown): string | null {
  return typeof value === 'string' && isAppBlockId(value) ? value : null;
}

const SEED_MESSAGES_WITHOUT_RETRY: Record<string, string> = {
  seed_too_large: WORK_TOO_LARGE_MESSAGE,
  seed_rejected_entry: 'This app’s files couldn’t be copied into your workspace.',
};

function seedProblem(error: unknown): WorkProblem {
  if (error instanceof SandboxApiError && error.kind === 'limit' && !isRunningLimit(error))
    return { kind: 'limit', error };
  const code =
    error instanceof SandboxApiError || error instanceof SandboxSeedNotAppliedError
      ? error.code
      : null;
  if (code && code in SEED_MESSAGES_WITHOUT_RETRY)
    return { kind: 'message', message: SEED_MESSAGES_WITHOUT_RETRY[code], retry: false };
  return { kind: 'message', message: WORK_CREATE_FAILED_MESSAGE, retry: true };
}

export interface AppWorkOptions {
  /** The `app-blocks-work-on-app` flag, on the client: off, `?work=` is ignored. */
  enabled: boolean;
  sandboxes: SandboxesState;
  /** App hibernate is on: a sleeping app is woken, never seeded over. */
  hibernate: boolean;
  /** The user's sleeping apps; `undefined` while not yet read. Ignored with hibernate off. */
  sleeping: ReadonlyArray<{ app: string }> | undefined;
  /** The page's one start of an app (`startOrWakeApp` with hibernate on). */
  open: (app: string) => Promise<{ sandbox: Sandbox }>;
  /** The page's start for a PAUSED app the user asked for (the paused notice's Start). */
  startPaused: (sandbox: Sandbox) => void;
  /** The app is open (`fresh`: just created with its files — the page starts a new chat). */
  onOpened: (sandbox: Sandbox, fresh: boolean) => void;
}

export function useAppWork({
  enabled,
  sandboxes,
  hibernate,
  sleeping,
  open,
  startPaused,
  onOpened,
}: AppWorkOptions) {
  const router = useRouter();
  const workSlug = enabled ? workSlugFromQuery(router.query[WORK_QUERY_PARAM]) : null;
  const target = trpc.appListings.getWorkTarget.useQuery(
    { slug: workSlug ?? '' },
    { enabled: !!workSlug, retry: false }
  );
  const startWork = trpc.appListings.startWork.useMutation();

  const handled = useRef(new Set<string>());
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState<(WorkProblem & { slug: string }) | null>(null);
  const [arrival, setArrival] = useState<WorkArrival | null>(null);
  // Read through refs inside the effect: the callbacks and mutations are new on every render.
  const deps = useRef({ sandboxes, open, startPaused, onOpened, startWork: startWork.mutateAsync });
  deps.current = { sandboxes, open, startPaused, onOpened, startWork: startWork.mutateAsync };

  /** Drop `?work=` from the address, so a reload does not load the app again. */
  const clearQuery = useCallback(() => {
    if (!(WORK_QUERY_PARAM in router.query)) return;
    const query = Object.fromEntries(
      Object.entries(router.query).filter(([key]) => key !== WORK_QUERY_PARAM)
    );
    void router.replace({ pathname: router.pathname, query }, undefined, { shallow: true });
  }, [router]);

  /** Path (c): build the seed and create the app with it. */
  const load = useCallback(async (slug: string, deleteName: string | null) => {
    const d = deps.current;
    setProblem(null);
    setCreating(true);
    try {
      if (deleteName) await d.sandboxes.remove.mutateAsync(deleteName);
      const result = await d.startWork({ slug });
      d.sandboxes.seed.mutate(
        { app: result.slug, seed: result.seed },
        {
          onSuccess: ({ sandbox }) => {
            setCreating(false);
            setArrival({
              app: result.slug,
              fresh: true,
              version: result.version,
              state: result.state,
              notice: result.notice,
            });
            deps.current.onOpened(sandbox, true);
          },
          onError: (error) => {
            setCreating(false);
            // Made meanwhile (another tab, a double load): open it.
            if (error instanceof SandboxApiError && error.code === 'already_exists') {
              void deps.current.sandboxes.list.refetch().then(({ data: fresh }) => {
                const found = fresh?.find((s) => s.app === result.slug);
                if (found) deps.current.onOpened(found, false);
                else
                  setProblem({
                    slug,
                    kind: 'message',
                    message: WORK_CREATE_FAILED_MESSAGE,
                    retry: true,
                  });
              });
              return;
            }
            setProblem({ slug, ...seedProblem(error) });
          },
        }
      );
    } catch (error) {
      setCreating(false);
      // The server's refusal is already in the user's words (rate limit, too large, not found).
      const message = error instanceof Error && error.message ? error.message : null;
      setProblem(
        message
          ? { slug, kind: 'message', message, retry: false }
          : { slug, kind: 'message', message: WORK_CREATE_FAILED_MESSAGE, retry: true }
      );
    }
  }, []);

  const list = sandboxes.list.data;
  const sleepingReady = !hibernate || sleeping !== undefined;
  useEffect(() => {
    if (!workSlug || handled.current.has(workSlug)) return;
    if (!target.isFetched || !list || !sleepingReady) return;
    handled.current.add(workSlug);
    clearQuery();
    const t = target.data ?? null;
    if (!t) return setProblem({ slug: workSlug, kind: 'missing' });
    const shown = { app: t.slug, version: t.version, state: t.state, notice: t.notice };
    // (a) In the workspace: open it as it is, starting it if it is paused.
    const existing = list.find((s) => s.app === t.slug);
    if (existing) {
      setArrival({ ...shown, fresh: false });
      deps.current.onOpened(existing, false);
      if (existing.state === 'suspended') deps.current.startPaused(existing);
      return;
    }
    // (b) Asleep: the page's one start wakes it (its `.env*` with it). Never seeded over.
    if (hibernate && sleeping?.some((s) => s.app === t.slug)) {
      setCreating(true);
      void deps.current
        .open(t.slug)
        .then(({ sandbox }) => {
          setArrival({ ...shown, fresh: false });
          deps.current.onOpened(sandbox, false);
        })
        .catch((error: unknown) => setProblem({ slug: workSlug, ...seedProblem(error) }))
        .finally(() => setCreating(false));
      return;
    }
    // (c) Not in the workspace: a copy from the seed.
    void load(workSlug, null);
  }, [
    workSlug,
    target.isFetched,
    target.data,
    list,
    sleepingReady,
    hibernate,
    sleeping,
    clearQuery,
    load,
  ]);

  const retryable = problem?.kind === 'message' && problem.retry;
  const retrySlug = problem?.slug ?? null;
  return {
    /** The address names an app this page has not handled yet: nothing else may pick the app. */
    claimsActiveApp: !!workSlug && !handled.current.has(workSlug),
    creating,
    problem: problem as WorkProblem | null,
    retry: retryable && retrySlug ? () => void load(retrySlug, null) : null,
    retrying: creating,
    arrival,
    dismissArrival: useCallback(() => setArrival(null), []),
  };
}

/** The load's progress and errors, above the chat. */
export function WorkStatus({
  creating,
  problem,
  retry,
  retrying,
}: Pick<ReturnType<typeof useAppWork>, 'creating' | 'problem' | 'retry' | 'retrying'>) {
  if (creating)
    return (
      <Group gap="xs" data-testid="app-work-loading">
        <Loader size="xs" />
        <Text size="sm">{WORK_LOADING_MESSAGE}</Text>
      </Group>
    );
  if (!problem) return null;
  if (problem.kind === 'limit') return <AppError error={problem.error} />;
  const message = problem.kind === 'missing' ? WORK_TARGET_MISSING_MESSAGE : problem.message;
  return (
    <Alert color="red" variant="light" data-testid="app-work-problem">
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Text size="sm">{message}</Text>
        {retry && (
          <Button
            size="compact-sm"
            variant="light"
            color="red"
            className="min-h-11"
            loading={retrying}
            onClick={retry}
          >
            {FORK_TRY_AGAIN_LABEL}
          </Button>
        )}
      </Group>
    </Alert>
  );
}

/**
 * The card after an arrival: on a fresh copy "Loaded v0.1.3 (in review). What do you want to
 * change?" and the secrets note; on any arrival the target's notice. Sends nothing.
 */
export function WorkArrivalCard({ arrival }: { arrival: WorkArrival }) {
  const notice = arrival.notice ? workNoticeText(arrival.notice, arrival) : null;
  if (!arrival.fresh && !notice) return null;
  return (
    <Paper withBorder radius="md" p="md" data-testid="app-work-arrival">
      <Stack gap={4}>
        {arrival.fresh && <Text size="sm">{workLoadedPrompt(arrival.version, arrival.state)}</Text>}
        {notice && (
          <Text size="sm" c="dimmed" data-testid="app-work-notice">
            {notice}
          </Text>
        )}
        {arrival.fresh && (
          <Text size="xs" c="dimmed">
            {WORK_SECRETS_NOTE}
          </Text>
        )}
      </Stack>
    </Paper>
  );
}
