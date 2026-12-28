import { clearBuzzBalance } from '~/components/Buzz/buzz-balance-reuse';
import {
  Alert,
  Anchor,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
} from '@mantine/core';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import type { PlanChangePreview } from '~/server/services/stripe.service';
import { formatDate } from '~/utils/date-helpers';
import { getStripeCurrencyDisplay } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';

export type PlanChangeConfirmation = { amountDue: number; currency: string; display: string };

/**
 * Stripe's preview of changing the member's plan to `priceId`, built from the same update the
 * server sends. `confirmation` is what to send with the change, null until there is a change to
 * confirm: no pay button is shown without it.
 */
export function usePlanChangePreview(
  priceId: string,
  { enabled = true }: { enabled?: boolean } = {}
) {
  // Always fresh when opened: the amount shown is the amount the member confirms. Not refetched on
  // refocus, which would spend the preview's rate limit while the modal sits open.
  const query = trpc.stripe.previewSubscriptionChange.useQuery(
    { priceId },
    { staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false, enabled }
  );
  const data = query.data;
  const confirmation: PlanChangeConfirmation | null =
    data?.kind === 'change'
      ? {
          amountDue: data.chargedToday,
          currency: data.currency,
          display: getStripeCurrencyDisplay(data.chargedToday, data.currency),
        }
      : null;
  return { query, confirmation };
}

/** What the change charges today and at renewal, or why it cannot be made. */
export function PlanChangeCharge({
  query: { data, error, isLoading },
}: {
  query: ReturnType<typeof usePlanChangePreview>['query'];
}) {
  if (isLoading)
    return (
      <Center>
        <Loader size="sm" />
      </Center>
    );

  if (error || !data)
    return (
      <Alert color="red" title="This plan change can't be made right now">
        {error?.message ?? 'Please refresh the page and try again.'}
      </Alert>
    );

  if (data.kind === 'current') return <Alert color="blue">This is already your plan.</Alert>;

  if (data.kind === 'pending')
    return (
      <Alert color="orange" title="An earlier plan change is waiting for payment">
        {data.invoiceUrl ? (
          <>
            Pay{' '}
            <Anchor
              href={data.invoiceUrl}
              onClick={() => clearBuzzBalance()}
              target="_blank"
              rel="noopener noreferrer"
            >
              its invoice
            </Anchor>{' '}
            before changing your plan again.
          </>
        ) : (
          'Please check your payment method, then try again.'
        )}
      </Alert>
    );

  return (
    <ChargeSummary
      preview={data}
      money={(amount) => getStripeCurrencyDisplay(amount, data.currency)}
      isUpgrade={data.isUpgrade}
    />
  );
}

function ChargeSummary({
  preview,
  money,
  isUpgrade,
}: {
  preview: PlanChangePreview;
  money: (amount: number) => string;
  isUpgrade: boolean;
}) {
  const renewalDate = formatDate(preview.renewal.date * 1000);
  const per = preview.renewal.interval ? ` per ${preview.renewal.interval}` : '';

  if (!isUpgrade)
    return (
      <Alert color="blue">
        Your plan changes now. Nothing is charged today; you&rsquo;ll be billed{' '}
        <Text component="span" fw="bold">
          {money(preview.renewal.amount)}
        </Text>{' '}
        from {renewalDate}.
      </Alert>
    );

  return (
    <Stack gap={4} className="rounded-md border border-solid border-gray-3 p-3 dark:border-dark-4">
      <Row label="New plan" value={money(preview.planAmount)} />
      {preview.discountAmount > 0 && (
        <Row label="Discounts" value={`−${money(preview.discountAmount)}`} />
      )}
      {preview.appliedBalance > 0 && (
        <Row label="Account credit" value={`−${money(preview.appliedBalance)}`} />
      )}
      <Divider my={4} />
      <Row label="Charged today" value={money(preview.chargedToday)} bold />
      <Text size="xs" c="dimmed">
        Charged to your saved card when you confirm. The unused time on your current plan is not
        credited. Then {money(preview.renewal.amount)}
        {per}, from {renewalDate}.
      </Text>
    </Stack>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <Group justify="space-between" wrap="nowrap">
      <Text size="sm" fw={bold ? 700 : undefined}>
        {label}
      </Text>
      <Text size="sm" fw={bold ? 700 : undefined}>
        {value}
      </Text>
    </Group>
  );
}

/**
 * The confirm step for a plan change started from a button that did not show the amount, opened
 * when the server refuses that change for want of a confirmed amount.
 */
export function PlanChangeConfirmModal({
  priceId,
  onConfirm,
}: {
  priceId: string;
  onConfirm: (confirmation: PlanChangeConfirmation) => void;
}) {
  const dialog = useDialogContext();
  const { query, confirmation } = usePlanChangePreview(priceId);

  return (
    <Modal {...dialog} size="md" title="Confirm your plan change" radius="md">
      <Stack>
        <PlanChangeCharge query={query} />
        <Group grow>
          {(query.isLoading || confirmation) && (
            <Button
              radius="xl"
              disabled={!confirmation}
              onClick={() => {
                if (!confirmation) return;
                onConfirm(confirmation);
                dialog.onClose();
              }}
            >
              {confirmation && confirmation.amountDue > 0
                ? `Pay ${confirmation.display} and change plan`
                : 'Change plan'}
            </Button>
          )}
          <Button color="gray" radius="xl" onClick={dialog.onClose}>
            Don&rsquo;t change plan
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
