import { Alert, Badge, Button, Card, Group, Stack, Text, Textarea, Title } from '@mantine/core';
import { IconSend, IconSparkles } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { openLoginHere } from '~/components/Login/requireLogin';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsClient } from '~/providers/IsClientProvider';
import { useSession } from '~/providers/SessionProvider';
import { submitAppAccessRequestSchema } from '~/server/schema/app-access-request.schema';
import {
  APP_ACCESS_WHAT_TO_BUILD_MAX,
  REQUEST_ACCESS_PARAM,
  REQUEST_ACCESS_RETURN_TO_PARAM,
  type AppAccessRequestStatus,
} from '~/shared/constants/app-access-request.constants';
import { safeAppsReturnTo } from '~/shared/utils/apps-return-to';
import { formatDate } from '~/utils/date-helpers';
import { showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

const STATUS_BADGE: Record<AppAccessRequestStatus, { label: string; color: string }> = {
  pending: { label: 'Pending review', color: 'yellow' },
  approved: { label: 'Approved', color: 'green' },
  declined: { label: 'Not approved', color: 'gray' },
};

/** A full page load, so `getServerSideProps` runs again with the session that holds the grant. */
function assignLocation(href: string) {
  window.location.assign(href);
}

/** The form's text box, which opening the form (by click or deep link) focuses. */
const WHAT_TO_BUILD_ID = 'app-access-what-to-build';

/** An example, not a requirement: the answer stays optional. */
const WHAT_TO_BUILD_PLACEHOLDER =
  'e.g. A comic maker that turns my rough sketches into coloured panels, for my followers to remix.';

/**
 * Acts on the deep link once the panel's state is known, then drops the param with a shallow
 * replace so a refresh or Back does not act again.
 *
 * - Signed out: the same sign-in the button uses, returning to the URL WITH the param, so the
 *   form is in front of them after sign-in. The param is dropped first, so Back from sign-in
 *   lands on the plain page instead of bouncing into sign-in again.
 * - A pending or approved request: nothing; the panel already shows that status.
 * - No request, or a declined one: `openForm` — the form is opened if it is still behind the
 *   big Request access button, and its text box is focused. Not a submit, so nothing is sent
 *   and no tracking fires.
 *
 * Waits for the session to resolve (a loading session is not a signed-out one) and for
 * `getMine`'s answer, and acts at most once per mount.
 */
function useRequestAccessDeepLink({
  signedOut,
  ready,
  canRequest,
  openForm,
}: {
  signedOut: boolean;
  ready: boolean;
  canRequest: boolean;
  openForm: () => void;
}) {
  const router = useRouter();
  const handled = useRef(false);
  const wanted = router.isReady && router.query[REQUEST_ACCESS_PARAM] !== undefined;

  useEffect(() => {
    if (!wanted || handled.current || !ready) return;
    handled.current = true;

    const returnUrl = router.asPath;
    const query = { ...router.query };
    delete query[REQUEST_ACCESS_PARAM];
    const dropped = router
      .replace({ pathname: router.pathname, query }, undefined, { shallow: true })
      .catch(() => undefined);

    if (signedOut) void dropped.then(() => openLoginHere('perform-action', returnUrl));
    else if (canRequest) openForm();
  }, [wanted, ready, signedOut, canRequest, openForm, router]);
}

/**
 * The request itself: an OPTIONAL "what do you want to build?" and one Submit button: the pitch's
 * big Request access button opens this form, and one Submit sends the request. Validated by the
 * same schema the server uses (only the length cap is left).
 *
 * The server decides what a request becomes. Approved on the spot (`app-access-auto-approve`, for
 * an account that passes its checks), the grant is already on the person's refreshed session, so
 * the page loads again with it — the page mode is decided in `getServerSideProps` from the
 * session's flags, which a client re-render would not re-run. With a valid `returnTo` (an `/apps`
 * page sent them here, `resolveStorePageGate`) that load is a full navigation to it, so they land
 * where they started; without one, the page reloads into the build surface. Pending or declined,
 * the panel shows that status instead and nothing navigates.
 */
function AppAccessRequestForm({
  submitLabel,
  onRequest,
  navigate,
  statusLoading = false,
  focusRequest = 0,
  onSubmitted,
}: {
  submitLabel: string;
  onRequest?: () => void;
  navigate: (href: string) => void;
  /** The viewer's request status has not loaded yet: the button waits, so a click cannot race it. */
  statusLoading?: boolean;
  /**
   * Bumped each time the form is OPENED (the big button, or the deep link): every new value
   * focuses the text box. `0` never focuses, so a form that is simply on the page (the declined
   * state) does not steal focus on load. A counter rather than a boolean so the deep link can
   * focus a form that is already mounted.
   */
  focusRequest?: number;
  /** A request was sent and left for review; the panel stops asking for focus. */
  onSubmitted?: () => void;
}) {
  const router = useRouter();
  const utils = trpc.useUtils();
  const [whatToBuild, setWhatToBuild] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);
  const textBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (focusRequest > 0) textBox.current?.focus();
  }, [focusRequest]);

  const submit = trpc.appAccessRequest.submit.useMutation({
    onSuccess: async (request) => {
      if (request.status === 'approved') {
        const returnTo = safeAppsReturnTo(router.query[REQUEST_ACCESS_RETURN_TO_PARAM]);
        showSuccessNotification({
          title: 'You have access',
          message: returnTo ? 'Taking you back…' : 'Opening the App Assistant…',
        });
        if (returnTo) navigate(returnTo);
        else router.reload();
        return;
      }
      // A later remount of the form (say, the request comes back declined) must not steal focus.
      onSubmitted?.();
      await utils.appAccessRequest.getMine.invalidate();
      showSuccessNotification({
        title: 'Request sent',
        message: 'A moderator will review it. You can check its status on this page.',
      });
    },
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = submitAppAccessRequestSchema.safeParse({ whatToBuild });
    if (!parsed.success) {
      setInvalid(parsed.error.issues[0]?.message ?? 'Check your answer.');
      return;
    }
    setInvalid(null);
    onRequest?.();
    submit.mutate(parsed.data);
  };

  return (
    <form onSubmit={onSubmit} style={{ width: '100%' }}>
      <Stack gap="sm" align="flex-start" data-testid="app-access-request-form">
        <Textarea
          ref={textBox}
          id={WHAT_TO_BUILD_ID}
          value={whatToBuild}
          onChange={(e) => setWhatToBuild(e.currentTarget.value)}
          error={invalid}
          label="What do you want to build? (optional)"
          description="The idea, who it's for, and what it should do. Add links if they help — a sketch, a similar app, your work."
          placeholder={WHAT_TO_BUILD_PLACEHOLDER}
          autosize
          minRows={3}
          maxLength={APP_ACCESS_WHAT_TO_BUILD_MAX}
          w="100%"
          data-testid="app-access-what-to-build"
        />
        {submit.error && (
          <Alert color="red" variant="light" data-testid="app-access-submit-error">
            {submit.error.message}
          </Alert>
        )}
        <Button
          type="submit"
          leftSection={<IconSend size={16} />}
          loading={submit.isPending || statusLoading}
          data-testid="app-access-request-submit"
        >
          {submitLabel}
        </Button>
      </Stack>
    </form>
  );
}

/**
 * The big "Request access" call to action — the pitch's primary button. Full width on a phone,
 * its natural width from `sm` up. Signed in, a click opens the form in place (it does NOT send a
 * request: the request is the form's Submit). Signed out, `LoginRedirect` intercepts the click
 * and sends the viewer through sign-in first.
 */
export function RequestAccessCta({
  onClick,
  loading = false,
}: {
  onClick?: () => void;
  /** The viewer's request status has not loaded yet (a pending viewer is about to see it instead). */
  loading?: boolean;
}) {
  return (
    <Button
      size="xl"
      radius="md"
      variant="gradient"
      gradient={{ from: 'blue', to: 'cyan', deg: 90 }}
      w={{ base: '100%', sm: 'auto' }}
      leftSection={<IconSparkles size={24} />}
      onClick={onClick}
      loading={loading}
      data-testid="app-access-request-button"
    >
      Request access
    </Button>
  );
}

/**
 * The bordered card the request area sits in, styled like the pitch's "What you get" card, so
 * the button, the form and the status read as one block instead of sitting bare on the page.
 * One heading for every state. Full width of its slot, so the big button (full width on a phone)
 * fills the card's content box. Props-only, so the geometry tier can render it without mocks.
 */
export function AppAccessRequestCard({ children }: { children: ReactNode }) {
  return (
    <Card withBorder radius="md" padding="lg" w="100%" data-testid="app-access-request-card">
      {/* Not the default stretch: the big button keeps its natural width from `sm` up. */}
      <Stack gap="md" align="flex-start">
        <Title order={2} size="h3">
          Early access
        </Title>
        {children}
      </Stack>
    </Card>
  );
}

/**
 * The "Request access" control on the `/apps/build` pitch, and where the viewer sees what became
 * of their request. Signed out, the button goes through the sign-in flow first.
 *
 * Approval is the grant: it puts the viewer on the builder flags (App Assistant included) and
 * busts their session, so the next page load renders the assistant here. That is why the approved
 * state offers a full page load rather than a client navigation — the page mode is decided in
 * `getServerSideProps` from the session's flags.
 *
 * The status comes from a client-only query, so the server render and the first client paint
 * both show the big button, and the status replaces it once the query lands.
 *
 * STATES. Signed out: the big button, through sign-in. No request yet: the big button, which
 * gives way IN PLACE to the form ("What do you want to build?", optional, focused) and its
 * Submit request button. Pending: the status only — no button, no form (one open request at a
 * time). Approved: the status and a full-load link into the App Assistant. Declined: the status
 * and the form, already open, to ask again.
 *
 * `navigate` is the full page load to a valid `returnTo` after an instant approval; it defaults to
 * `window.location.assign` and is a prop only so a test can observe it.
 */
export function AppAccessRequestPanel(props: {
  onRequest?: () => void;
  navigate?: (href: string) => void;
}) {
  // The card wraps every state, so the server render and the first client paint share it too.
  return (
    <AppAccessRequestCard>
      <AppAccessRequestState {...props} />
    </AppAccessRequestCard>
  );
}

function AppAccessRequestState({
  onRequest,
  navigate = assignLocation,
}: {
  onRequest?: () => void;
  navigate?: (href: string) => void;
}) {
  const currentUser = useCurrentUser();
  const isClient = useIsClient();
  const { status: sessionStatus } = useSession();
  const { data: request, isLoading } = trpc.appAccessRequest.getMine.useQuery(undefined, {
    enabled: !!currentUser,
  });
  const signedOut = !currentUser && sessionStatus === 'unauthenticated';
  const [formOpen, setFormOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const openForm = useCallback(() => {
    setFormOpen(true);
    setFocusRequest((n) => n + 1);
  }, []);
  const resetFocus = useCallback(() => setFocusRequest(0), []);
  useRequestAccessDeepLink({
    signedOut,
    // `getMine` answers null for "never asked", so undefined means not loaded yet (or failed, in
    // which case nothing opens and the big button is still there).
    ready: signedOut || (!!currentUser && request !== undefined),
    canRequest: !request || request.status === 'declined',
    openForm,
  });

  if (!currentUser) {
    return (
      <LoginRedirect reason="perform-action">
        <RequestAccessCta />
      </LoginRedirect>
    );
  }

  if (!request) {
    if (!formOpen) {
      // `isClient`-deferred like `statusLoading` below: the server render reports the query idle.
      return <RequestAccessCta onClick={openForm} loading={isClient && isLoading} />;
    }
    return (
      <AppAccessRequestForm
        submitLabel="Submit request"
        onRequest={onRequest}
        navigate={navigate}
        // Deferred to after mount: React Query reports the first CLIENT render as fetching and
        // the server render as idle, and a differing `loading` would be a hydration mismatch.
        statusLoading={isClient && isLoading}
        focusRequest={focusRequest}
        onSubmitted={resetFocus}
      />
    );
  }

  const badge = STATUS_BADGE[request.status];
  return (
    <Stack gap="xs" data-testid="app-access-request-status" data-status={request.status} w="100%">
      <Group gap="xs">
        <Badge color={badge.color} variant="light">
          {badge.label}
        </Badge>
        <Text size="sm" c="dimmed">
          {request.reviewedAt
            ? `Reviewed ${formatDate(request.reviewedAt)}`
            : `Sent ${formatDate(request.createdAt)}`}
        </Text>
      </Group>
      <Text size="sm">
        {request.status === 'pending' && 'A moderator will review your request.'}
        {request.status === 'approved' &&
          'You can build apps now. Reload this page and the App Assistant opens here.'}
        {request.status === 'declined' && 'Your request was not approved. You can send a new one.'}
      </Text>
      {request.status === 'approved' && (
        // A full page load, not a client navigation: the assistant view is chosen server-side.
        // Sized like `RequestAccessCta`: full width on a phone, its natural width from `sm` up
        // (`alignSelf`, or this stack's default stretch would widen it anyway).
        <Button
          component="a"
          href="/apps/build"
          w={{ base: '100%', sm: 'auto' }}
          style={{ alignSelf: 'flex-start' }}
          data-testid="app-access-request-open-assistant"
        >
          Open the App Assistant
        </Button>
      )}
      {request.status === 'declined' && (
        <AppAccessRequestForm
          submitLabel="Request access again"
          onRequest={onRequest}
          navigate={navigate}
          focusRequest={focusRequest}
          onSubmitted={resetFocus}
        />
      )}
    </Stack>
  );
}
