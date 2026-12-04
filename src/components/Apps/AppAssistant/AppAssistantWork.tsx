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
  WORK_CHECK_FAILED,
  workLoadedPrompt,
  workNoticeText,
  workPausedNote,
  WORK_RESET_CHANGED,
  WORK_RESET_CHECK_FAILED,
  WORK_RESET_EXPORT_FAILED,
  WORK_RESET_FAILED,
  WORK_RESET_HAS_SLEEPING_COPY,
  workDriftNotice,
  workResetLabel,
  workResetNote,
} from '~/shared/constants/app-work.constants';
import { sourceFingerprint } from '~/shared/utils/app-source-fingerprint';
import { readExportedAppFiles } from '~/components/Apps/AppAssistant/assistantSubmit';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';

/**
 * "WORK ON THIS APP" — the App Assistant side (`/apps/build?work=<slug>`), for the app's owner and
 * accepted editors. Only an arrival through the button does anything here; an ordinary open of
 * the page is unchanged.
 *
 *   1. Read the work target (`appListings.getWorkTarget`): the team's newest submit.
 *   2. Once the app list has loaded, from fresh reads of it and (app hibernate) of the sleeping
 *      records, again on every Try again:
 *      (a) the app is in the workspace → open it, starting it if it is paused (the page's start);
 *          no new chat, no seed;
 *      (b) it is asleep → woken from its record, `.env*` included; never a seed over a sleeping
 *          record, and the sleeping records are read FRESH before any copy is created;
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
  /** The slug the address named (`?work=`), for the server reads. */
  ref: string;
  /** Freshly loaded from the seed: the "Loaded vX" card and the secrets note. */
  fresh: boolean;
  version: string;
  state: 'live' | 'in-review';
  notice: WorkTarget['notice'];
  /** A fresh copy: the app that was running, which creating it paused. */
  paused?: string | null;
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
  /**
   * The user's sleeping records as civitai has them NOW (app hibernate), read fresh before any
   * copy is created; `null` when they cannot be read, and then nothing is created.
   */
  readSleeping: () => Promise<ReadonlyArray<{ app: string }> | null>;
  /**
   * Wakes the app from its sleeping record (the page's wake, `.env*` included). Called only once a
   * fresh read found the record; a failure creates nothing in its place.
   */
  wake: (app: string) => Promise<{ sandbox: Sandbox }>;
  /** The page's start for a PAUSED app the user asked for (the paused notice's Start). */
  startPaused: (sandbox: Sandbox) => void;
  /** The app is open (`fresh`: just created with its files — the page starts a new chat). */
  onOpened: (sandbox: Sandbox, fresh: boolean) => void;
  /** The app open on the page: the drift check waits for the arrival's app to run. */
  active: Sandbox | null;
  /** The app's export, as the page's Export makes it (`exportAppZip`, started first if paused). */
  exportApp: (sandbox: Sandbox) => Promise<Blob>;
  /** Hands the export to the browser as `<app>.zip` (`saveBlob`). */
  saveExport: (blob: Blob, app: string) => void;
  /** Deletes the app's sandbox, as the page's Delete does (without asking). */
  removeApp: (name: string) => Promise<unknown>;
  /**
   * The app's sleeping record, read now, against this copy (app hibernate): `none`; `woken-from`,
   * the record this browser woke THIS copy from (its lineage), which the reset deletes with it;
   * `other`, a record this copy did not come from (it may be the app's only real copy), which
   * stops the reset; `null` when the records cannot be read, which stops it too.
   */
  sleepingRecordFor: (
    sandbox: Sandbox
  ) => Promise<
    { kind: 'none' } | { kind: 'woken-from'; sha256: string } | { kind: 'other' } | null
  >;
  /** Deletes the app's sleeping record, only while it still holds the archive `sha256`. */
  forgetSleeping: (app: string, sha256: string) => Promise<unknown>;
  /**
   * Asks the user to confirm the reset (its whole cost in words). `onConfirm` runs inside the
   * confirm click, so the download it starts there has the user's gesture.
   */
  confirmReset: (args: { app: string; version: string; onConfirm: () => void }) => Promise<boolean>;
}

/** The drift check of an arrival at an existing copy: whether it still holds the target. */
export type WorkDrift = { app: string; status: 'checking' | 'same' | 'differs' | 'unknown' };

/** A server refusal (tRPC error with a code) is in the user's words already; anything else is not. */
function serverRefusal(error: unknown): WorkProblem {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  const message = error instanceof Error ? error.message : '';
  if (typeof code === 'string' && message)
    return { kind: 'message', message, retry: code === 'SERVICE_UNAVAILABLE' };
  return { kind: 'message', message: WORK_CREATE_FAILED_MESSAGE, retry: true };
}

export function useAppWork({
  enabled,
  sandboxes,
  hibernate,
  readSleeping,
  wake,
  startPaused,
  onOpened,
  active,
  exportApp,
  saveExport,
  removeApp,
  sleepingRecordFor,
  forgetSleeping,
  confirmReset,
}: AppWorkOptions) {
  const router = useRouter();
  const workSlug = enabled ? workSlugFromQuery(router.query[WORK_QUERY_PARAM]) : null;
  const target = trpc.appListings.getWorkTarget.useQuery(
    { slug: workSlug ?? '' },
    { enabled: !!workSlug, retry: false }
  );
  const startWork = trpc.appListings.startWork.useMutation();
  const utils = trpc.useUtils();

  const handled = useRef(new Set<string>());
  const [creating, setCreating] = useState(false);
  /** `deleteName`: an EMPTY sandbox a seeded create left (`seed_lost`), deleted before a retry. */
  const [problem, setProblem] = useState<
    (WorkProblem & { slug: string; deleteName?: string | null }) | null
  >(null);
  const [arrival, setArrival] = useState<WorkArrival | null>(null);
  // Read through refs: the callbacks and mutations are new on every render.
  const deps = useRef({
    sandboxes,
    hibernate,
    readSleeping,
    wake,
    startPaused,
    onOpened,
    exportApp,
    saveExport,
    removeApp,
    sleepingRecordFor,
    forgetSleeping,
    confirmReset,
    startWork: startWork.mutateAsync,
    fingerprint: utils.appListings.getWorkFingerprint.fetch,
  });
  deps.current = {
    sandboxes,
    hibernate,
    readSleeping,
    wake,
    startPaused,
    onOpened,
    exportApp,
    saveExport,
    removeApp,
    sleepingRecordFor,
    forgetSleeping,
    confirmReset,
    startWork: startWork.mutateAsync,
    fingerprint: utils.appListings.getWorkFingerprint.fetch,
  };
  const targetRef = useRef<WorkTarget | null>(null);
  const [drift, setDrift] = useState<WorkDrift | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  /** Drop `?work=` from the address, so a reload does not load the app again. */
  const clearQuery = useCallback(() => {
    if (!(WORK_QUERY_PARAM in router.query)) return;
    const query = Object.fromEntries(
      Object.entries(router.query).filter(([key]) => key !== WORK_QUERY_PARAM)
    );
    void router.replace({ pathname: router.pathname, query }, undefined, { shallow: true });
  }, [router]);

  /**
   * The whole decision, from FRESH reads, on an arrival and again on every Try again: (a) a copy
   * in the workspace opens; (b) a sleeping one is woken; (c) only when the app list AND the
   * sleeping records, both read just now, hold no copy is one created from the seed. A list that
   * cannot be read creates nothing.
   */
  const run = useCallback(async (slug: string, t: WorkTarget, deleteName: string | null) => {
    const d = deps.current;
    const fail = (p: WorkProblem, del: string | null = null) =>
      setProblem({ slug, ...p, deleteName: del });
    setProblem(null);
    setCreating(true);
    try {
      // An EMPTY sandbox a seeded create left goes first; one already gone is done. Any other
      // failure stops here, with Try again, rather than deciding past it.
      const removeEmpty = async (name: string) => {
        try {
          await d.sandboxes.remove.mutateAsync(name);
          return true;
        } catch (error) {
          if (error instanceof SandboxApiError && error.status === 404) return true;
          fail(serverRefusal(null), name);
          return false;
        }
      };
      if (deleteName && !(await removeEmpty(deleteName))) return;
      const shown = {
        app: t.slug,
        ref: slug,
        version: t.version,
        state: t.state,
        notice: t.notice,
      };
      const listed = await d.sandboxes.list.refetch();
      const list = listed.data;
      if (listed.isError || !list) return fail(serverRefusal(null));
      // (a) In the workspace: open it as it is, starting it if it is paused.
      let existing = list.find((s) => s.app === t.slug);
      // A copy whose files never arrived is EMPTY, never the team's copy: it goes, and the
      // decision carries on as if it had not been there.
      if (existing?.state === 'seed_lost') {
        if (!(await removeEmpty(existing.name))) return;
        existing = undefined;
      }
      if (existing) {
        setArrival({ ...shown, fresh: false });
        d.onOpened(existing, false);
        if (existing.state === 'suspended') d.startPaused(existing);
        return;
      }
      const sleeping = d.hibernate ? await d.readSleeping() : [];
      if (sleeping === null)
        return fail({ kind: 'message', message: WORK_CHECK_FAILED, retry: true });
      // (b) Asleep: woken from its record (its `.env*` with it). Never seeded over, and a wake
      // that fails leaves the record as it is.
      if (sleeping.some((s) => s.app === t.slug)) {
        try {
          const { sandbox } = await d.wake(t.slug);
          setArrival({ ...shown, fresh: false });
          d.onOpened(sandbox, false);
        } catch (error) {
          // A wake whose seeded create did not apply left an EMPTY sandbox: Try again deletes it.
          const empty =
            error instanceof SandboxSeedNotAppliedError ? error.sandbox?.name ?? null : null;
          fail(seedProblem(error), empty);
        }
        return;
      }
      // (c) No copy anywhere: a copy from the seed. Creating it pauses the app that runs.
      const paused = list.find((s) => s.state === 'running')?.app ?? null;
      let result: Awaited<ReturnType<typeof d.startWork>>;
      try {
        result = await d.startWork({ slug });
      } catch (error) {
        return fail(serverRefusal(error));
      }
      await new Promise<void>((resolve) =>
        d.sandboxes.seed.mutate(
          { app: result.slug, seed: result.seed },
          {
            onSuccess: ({ sandbox }) => {
              setArrival({
                app: result.slug,
                ref: slug,
                fresh: true,
                version: result.version,
                state: result.state,
                notice: result.notice,
                paused,
              });
              deps.current.onOpened(sandbox, true);
              resolve();
            },
            onError: (error) => {
              // Made meanwhile (another tab, a double load): open it.
              if (error instanceof SandboxApiError && error.code === 'already_exists') {
                void deps.current.sandboxes.list
                  .refetch()
                  .then(({ data: fresh }) => {
                    const found = fresh?.find((s) => s.app === result.slug);
                    if (found) deps.current.onOpened(found, false);
                    else fail(serverRefusal(null));
                  })
                  .finally(resolve);
                return;
              }
              // A create the service did not seed made an EMPTY app: Try again deletes it first.
              const empty =
                error instanceof SandboxSeedNotAppliedError ? error.sandbox?.name ?? null : null;
              fail(seedProblem(error), empty);
              resolve();
            },
          }
        )
      );
    } finally {
      setCreating(false);
    }
  }, []);

  const list = sandboxes.list.data;
  useEffect(() => {
    if (!workSlug || handled.current.has(workSlug)) return;
    if (!target.isFetched || !list) return;
    handled.current.add(workSlug);
    clearQuery();
    const t = target.data ?? null;
    targetRef.current = t;
    if (!t) return setProblem({ slug: workSlug, kind: 'missing' });
    void run(workSlug, t, null);
  }, [workSlug, target.isFetched, target.data, list, clearQuery, run]);

  // DRIFT: on an arrival at an EXISTING copy (opened or woken) only, once it runs: its export's
  // source fingerprint against the target version's. Nothing changes without the user's press.
  const checkFor = arrival && !arrival.fresh && drift?.app !== arrival.app ? arrival : null;
  const activeRunning =
    !!checkFor && active?.app === checkFor.app && active.state === 'running' ? active : null;
  useEffect(() => {
    if (!checkFor || !activeRunning) return;
    const { app, ref } = checkFor;
    setDrift({ app, status: 'checking' });
    const d = deps.current;
    void Promise.all([
      d.fingerprint({ slug: ref }),
      d
        .exportApp(activeRunning)
        .then((blob) => readExportedAppFiles(blob, app))
        .then((files) => sourceFingerprint(files)),
    ])
      .then(([target, workspace]) =>
        setDrift({
          app,
          status: !target ? 'unknown' : target.fingerprint === workspace ? 'same' : 'differs',
        })
      )
      .catch(() => setDrift({ app, status: 'unknown' }));
  }, [checkFor, activeRunning]);

  /**
   * "Load vX instead", only on the user's press and only after they confirm what it costs:
   *   1. the app's sleeping records are read: a record this copy was not woken from (it may be the
   *      app's only real copy) stops the reset, as do records that cannot be read;
   *   2. the workspace is exported (a failure stops here);
   *   3. the user confirms, and the confirm click itself downloads the export as `<app>.zip`;
   *      the workspace is exported again, and a source that moved meanwhile stops the reset;
   *   4. the record this copy was woken from, if any, is deleted (a failure stops here, the copy
   *      untouched), then the copy (a seeded create refuses an existing one);
   *   5. the version loads through the arrival's own decision, from fresh reads.
   */
  const reset = useCallback(
    async (sandbox: Sandbox, ref: string, version: string) => {
      const d = deps.current;
      const t = targetRef.current;
      if (!t) return;
      setResetError(null);
      setResetting(true);
      try {
        const record = d.hibernate ? await d.sleepingRecordFor(sandbox) : { kind: 'none' as const };
        if (!record) return setResetError(WORK_RESET_CHECK_FAILED);
        if (record.kind === 'other') return setResetError(WORK_RESET_HAS_SLEEPING_COPY);
        let blob: Blob;
        try {
          blob = await d.exportApp(sandbox);
        } catch {
          return setResetError(WORK_RESET_EXPORT_FAILED);
        }
        const confirmed = await d.confirmReset({
          app: sandbox.app,
          version,
          onConfirm: () => d.saveExport(blob, sandbox.app),
        });
        if (!confirmed) return;
        // The download is the workspace as it was exported, before the user decided. A reply
        // still writing to it meanwhile would make it older than what is about to be deleted:
        // export again and stop, deleting nothing, if the source moved.
        try {
          const [before, after] = await Promise.all([
            readExportedAppFiles(blob, sandbox.app).then((files) => sourceFingerprint(files)),
            d
              .exportApp(sandbox)
              .then((again) => readExportedAppFiles(again, sandbox.app))
              .then((files) => sourceFingerprint(files)),
          ]);
          if (before !== after) return setResetError(WORK_RESET_CHANGED);
        } catch {
          return setResetError(WORK_RESET_FAILED);
        }
        if (record.kind === 'woken-from') {
          try {
            await d.forgetSleeping(sandbox.app, record.sha256);
          } catch {
            return setResetError(WORK_RESET_FAILED);
          }
        }
        try {
          await d.removeApp(sandbox.name);
        } catch {
          return setResetError(WORK_RESET_FAILED);
        }
        setDrift(null);
        setArrival(null);
        await run(ref, t, null);
      } finally {
        setResetting(false);
      }
    },
    [run]
  );

  const retryable = problem?.kind === 'message' && problem.retry;
  const retryWith = problem && targetRef.current ? { ...problem, t: targetRef.current } : null;
  return {
    /** The address names an app this page has not handled yet: nothing else may pick the app. */
    claimsActiveApp: !!workSlug && !handled.current.has(workSlug),
    creating,
    problem: problem as WorkProblem | null,
    /** Try again: the whole decision again, from fresh reads (never straight to a create). */
    retry:
      retryable && retryWith
        ? () => void run(retryWith.slug, retryWith.t, retryWith.deleteName ?? null)
        : null,
    arrival,
    dismissArrival: useCallback(() => setArrival(null), []),
    /** The drift check of the arrival's app, once it has run. */
    drift: drift && arrival && drift.app === arrival.app ? drift.status : null,
    /** "Load vX instead", for the open copy of the arrival's app. */
    reset:
      arrival &&
      drift?.app === arrival.app &&
      drift.status === 'differs' &&
      active?.app === arrival.app
        ? () => void reset(active, arrival.ref, arrival.version)
        : null,
    resetting,
    resetError,
  };
}

/** The load's progress and errors, above the chat. */
export function WorkStatus({
  creating,
  problem,
  retry,
}: Pick<ReturnType<typeof useAppWork>, 'creating' | 'problem' | 'retry'>) {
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
export function WorkArrivalCard({
  arrival,
  drift,
  reset,
  resetting,
  resetError,
}: {
  arrival: WorkArrival;
} & Pick<ReturnType<typeof useAppWork>, 'drift' | 'reset' | 'resetting' | 'resetError'>) {
  const notice = arrival.notice ? workNoticeText(arrival.notice, arrival) : null;
  const differs = drift === 'differs';
  if (!arrival.fresh && !notice && !differs && !resetError) return null;
  return (
    <Paper withBorder radius="md" p="md" data-testid="app-work-arrival">
      <Stack gap={4}>
        {arrival.fresh && <Text size="sm">{workLoadedPrompt(arrival.version, arrival.state)}</Text>}
        {notice && (
          <Text size="sm" c="dimmed" data-testid="app-work-notice">
            {notice}
          </Text>
        )}
        {arrival.fresh && arrival.paused && arrival.paused !== arrival.app && (
          <Text size="xs" c="dimmed">
            {workPausedNote(arrival.paused)}
          </Text>
        )}
        {arrival.fresh && (
          <Text size="xs" c="dimmed">
            {WORK_SECRETS_NOTE}
          </Text>
        )}
        {differs && (
          <Group justify="space-between" wrap="wrap" gap="xs" data-testid="app-work-drift">
            <Stack gap={0}>
              <Text size="sm">{workDriftNotice(arrival.version, arrival.state)}</Text>
              <Text size="xs" c="dimmed">
                {workResetNote(arrival.app)}
              </Text>
            </Stack>
            {reset && (
              <Button
                size="compact-sm"
                variant="light"
                className="min-h-11"
                loading={resetting}
                onClick={reset}
              >
                {workResetLabel(arrival.version)}
              </Button>
            )}
          </Group>
        )}
        {resetError && (
          <Text size="sm" c="red" data-testid="app-work-reset-error">
            {resetError}
          </Text>
        )}
      </Stack>
    </Paper>
  );
}
