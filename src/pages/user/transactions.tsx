import { keepPreviousData } from '@tanstack/react-query';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Center,
  Chip,
  Container,
  Group,
  Loader,
  Select,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconDownload } from '@tabler/icons-react';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { BuzzTipDescription } from '~/components/Buzz/BuzzTipDescription';
import { BankableCutoverNote, BankableMarkBadge } from '~/components/Buzz/BankableMarkBadge';
import dayjs from '~/shared/utils/dayjs';
import { useMemo, useState } from 'react';
import { useRouter } from 'next/router';
import { EndOfFeed } from '~/components/EndOfFeed/EndOfFeed';
import { NoContent } from '~/components/NoContent/NoContent';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { buzzBankTypes, buzzSpendTypes } from '~/shared/constants/buzz.constants';
import { BANKABLE_CUTOVER } from '~/shared/constants/creator-program.constants';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';
import { parseBuzzTransactionDetails } from '~/utils/buzz';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import {
  TRANSACTION_TYPE_FILTER_OPTIONS,
  filterTransactionsByDisplayType,
  formatSignedAmount,
  getServerTransactionType,
  getTransactionBadgeLabel,
  getTransactionDescription,
  mergeWorkflowRefundsAcrossPages,
} from '~/utils/buzz-transaction-display';
import { capitalize } from '~/utils/string-helpers';
import { showErrorNotification } from '~/utils/notifications';
import type {
  BuzzTransactionDetails,
  GetUserBuzzTransactionsMultiSchema,
} from '~/server/schema/buzz.schema';

function safeJsonParse(body: string): { error?: string } {
  try {
    return JSON.parse(body) ?? {};
  } catch {
    return {};
  }
}

// Built per-mount, not at module scope: dayjs() there is evaluated once per
// process, so a long-lived pod would serve last month's defaults and cap the
// "To" picker below the current month.
const buildDefaultFilters = () => ({
  accountTypes: ['yellow'] as BuzzSpendType[],
  start: dayjs().subtract(1, 'month').startOf('month').startOf('day').toDate(),
  end: dayjs().endOf('month').endOf('day').toDate(),
});

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ features }) => {
    if (!features?.buzz) {
      return { notFound: true };
    }
  },
});

export default function UserTransactions() {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const router = useRouter();

  // Get account type from query parameter
  const queryAccountType = router.query.accountType as BuzzSpendType | undefined;
  const initialAccountTypes =
    queryAccountType && buzzSpendTypes.includes(queryAccountType)
      ? [queryAccountType]
      : (['yellow'] as BuzzSpendType[]);

  const [defaultFilters] = useState(buildDefaultFilters);
  const [filters, setFilters] = useState<GetUserBuzzTransactionsMultiSchema>({
    ...defaultFilters,
    accountTypes: initialAccountTypes,
  });
  const { data, isLoading, error, fetchNextPage, isFetchingNextPage, hasNextPage } =
    trpc.buzz.getUserTransactions.useInfiniteQuery(filters, {
      getNextPageParam: (lastPage) => lastPage.cursor,
      placeholderData: keepPreviousData,
    });

  // The server filters by stored type, so the tip choice rides on Compensation and is narrowed here.
  const [typeChoice, setTypeChoice] = useState<string | null>(null);
  const transactions = useMemo(
    () =>
      filterTransactionsByDisplayType(
        // Over every loaded page, so a charge and refund that land on different pages still fold.
        mergeWorkflowRefundsAcrossPages(data?.pages.map((page) => page.transactions) ?? []),
        typeChoice
      ),
    [data, typeChoice]
  );

  const showsPreCutoverBankRows =
    filters.start < BANKABLE_CUTOVER &&
    filters.accountTypes.some((type) => buzzBankTypes.includes(type));

  const handleDateChange = (name: 'start' | 'end') => (value: Date | null) => {
    // Both bounds are required server-side, so a cleared date is a no-op.
    if (!value) return;
    setFilters((current) => ({ ...current, [name]: value }));
  };

  const [exporting, setExporting] = useState(false);

  // The export streams as a file download rather than a JSON response, so the
  // browser can write it to disk without buffering the CSV.
  const exportUrl = useMemo(() => {
    const params = new URLSearchParams({
      accountTypes: filters.accountTypes.join(','),
      start: filters.start.toISOString(),
      end: filters.end.toISOString(),
    });
    if (filters.type != null) params.set('type', String(filters.type));
    return `/api/download/user-transactions?${params.toString()}`;
  }, [filters]);

  // A browser-driven download has no way to show the user a server error, so we
  // ask first and only navigate once we know the export will be accepted.
  const handleExport = async () => {
    setExporting(true);
    try {
      const response = await fetch(`${exportUrl}&probe=1`);
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({ error: undefined }));
        showErrorNotification({
          title: 'Export unavailable',
          error: new Error(error ?? 'Could not export transactions right now.'),
        });
        return;
      }
      // A hidden iframe rather than a navigation, so a refusal between the probe
      // and here (a second tab, a double-click, the kill switch being flipped)
      // doesn't replace this page with a raw JSON document.
      //
      // A successful response carries Content-Disposition, which the browser
      // turns into a download WITHOUT firing `load` on the frame. So `load`
      // firing at all means what arrived was an error body, not a file — that's
      // the only signal available, and without it a failure is invisible.
      const frame = document.createElement('iframe');
      frame.style.display = 'none';
      frame.onload = () => {
        // Appending a src-less frame queues a load for its initial about:blank
        // document, so src is assigned first — otherwise that phantom event can
        // fire a false error and remove the frame before the real request runs.
        if (frame.contentWindow?.location.href === 'about:blank') return;

        window.clearTimeout(cleanup);
        const body = frame.contentDocument?.body?.textContent ?? '';
        const { error } = safeJsonParse(body);
        showErrorNotification({
          title: 'Export unavailable',
          error: new Error(error ?? 'Could not export transactions right now.'),
        });
        frame.remove();
      };
      frame.src = exportUrl;
      document.body.appendChild(frame);

      // Long enough never to interrupt a real download; only reclaims the node
      // if nothing ever arrives. A successful download detaches from the frame,
      // so removing it later is safe.
      const cleanup = window.setTimeout(() => frame.remove(), 30 * 60_000);
    } catch {
      showErrorNotification({
        title: 'Export unavailable',
        error: new Error('Could not reach the server. Check your connection and try again.'),
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <Container size="sm">
      <Stack gap="xl">
        <Title order={1}>Transaction History</Title>
        <Group justify="space-between" gap="sm">
          <Chip.Group
            multiple
            value={filters.accountTypes}
            onChange={(value) => {
              // Deselecting the last chip would leave nothing to query, so it's a no-op.
              if (!value.length) return;
              setFilters((current) => ({ ...current, accountTypes: value as BuzzSpendType[] }));
            }}
          >
            <Group gap="xs">
              {buzzSpendTypes.map((type) => (
                <Chip key={type} value={type}>
                  {capitalize(type)}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          {features.buzzTransactionExport && (
            <Button
              variant="light"
              loading={exporting}
              onClick={handleExport}
              leftSection={<IconDownload size={16} />}
            >
              Export CSV
            </Button>
          )}
        </Group>
        <Group gap="sm" grow align="flex-start">
          <DatePickerInput
            label="From"
            name="start"
            placeholder="Start date"
            onChange={handleDateChange('start')}
            value={filters.start}
            maxDate={dayjs(filters.end).subtract(1, 'day').toDate()}
          />
          <DatePickerInput
            label="To"
            name="end"
            placeholder="End date"
            onChange={handleDateChange('end')}
            value={filters.end}
            minDate={dayjs(filters.start).add(1, 'day').toDate()}
            maxDate={defaultFilters.end}
          />
          <Select
            label="Type"
            name="type"
            placeholder="Select a type"
            value={typeChoice}
            data={TRANSACTION_TYPE_FILTER_OPTIONS}
            onChange={(value) => {
              setTypeChoice(value);
              setFilters((current) => ({ ...current, type: getServerTransactionType(value) }));
            }}
            clearable
          />
        </Group>
        {isLoading ? (
          <Center py="xl">
            <Loader />
          </Center>
        ) : error ? (
          <Alert color="red">{error.message}</Alert>
        ) : transactions.length ? (
          <Stack gap="md">
            {showsPreCutoverBankRows && <BankableCutoverNote />}
            {transactions.map((transaction, index) => {
              const { amount, date, fromUser, toUser, details, type, workflowRefund } = transaction;
              const isDebit = amount < 0;
              // A merged workflow row is the charge, so its Buzz type is the debited side even when the
              // refund nets it to zero or above.
              const accountType =
                isDebit || workflowRefund ? transaction.fromAccountType : transaction.toAccountType;
              // The bolt is colored by buzz type, never by direction: green already NAMES a buzz type,
              // so tinting credits green labelled every yellow gain as green buzz (CU 868kk3aw1).
              const spendType = buzzSpendTypes.find((t) => t === accountType);
              const isImage = details?.entityType === 'Image';
              const { url, label }: { url?: string; label?: string } = details
                ? parseBuzzTransactionDetails(details as BuzzTransactionDetails, type)
                : {};
              const description = getTransactionDescription(transaction, label);

              return (
                <Card key={`${index}-${date.toISOString()}`} withBorder>
                  <Stack gap={4}>
                    <Group justify="space-between">
                      <Group gap={8}>
                        <Text fw="500">{formatDate(date)}</Text>
                        <Badge>{getTransactionBadgeLabel(transaction)}</Badge>
                        {filters.accountTypes.length > 1 && (
                          <Badge variant="light" color={accountType}>
                            {capitalize(accountType)}
                          </Badge>
                        )}
                        {transaction.bankable && <BankableMarkBadge mark={transaction.bankable} />}
                      </Group>
                      <Text c={isDebit ? 'red' : undefined}>
                        <Group gap={4}>
                          <CurrencyIcon currency="BUZZ" size={16} type={spendType} />
                          <Text style={{ fontVariantNumeric: 'tabular-nums' }} span>
                            {formatSignedAmount(amount)}
                          </Text>
                        </Group>
                      </Text>
                    </Group>
                    {transaction.tipAttribution && (
                      <Text c="dimmed">
                        <BuzzTipDescription {...transaction.tipAttribution} />
                      </Text>
                    )}
                    {!transaction.tipAttribution && fromUser && fromUser.id !== currentUser?.id && (
                      <Text c="dimmed">
                        <Group gap={4}>
                          {'From: '}
                          <Text fw="500" span>
                            {fromUser.username}
                          </Text>
                        </Group>
                      </Text>
                    )}
                    {!transaction.tipAttribution && toUser && toUser.id !== currentUser?.id && (
                      <Text c="dimmed">
                        <Group gap={4}>
                          {'To: '}
                          <Text fw="500" span>
                            {toUser.username}
                          </Text>
                        </Group>
                      </Text>
                    )}
                    {description && <Text c="dimmed">{description}</Text>}
                    {workflowRefund && (
                      // Both gross legs stay visible so a net row can be reconciled against the
                      // export, which still lists the charge and the refund separately.
                      <Text c="dimmed" size="xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        Charged {Math.abs(workflowRefund.grossAmount).toLocaleString()}, refunded{' '}
                        {workflowRefund.refundAmount.toLocaleString()} on{' '}
                        {formatDate(workflowRefund.refundDate)}
                      </Text>
                    )}
                    {isImage && details?.entityId ? (
                      <RoutedDialogLink
                        name="imageDetail"
                        state={{ imageId: details.entityId }}
                        style={{ fontSize: 12 }}
                      >
                        View {label}
                      </RoutedDialogLink>
                    ) : url ? (
                      <Link legacyBehavior href={url} passHref>
                        <Anchor size="xs">View {label}</Anchor>
                      </Link>
                    ) : null}
                  </Stack>
                </Card>
              );
            })}
            {hasNextPage && !isLoading && !isFetchingNextPage && (
              <Button variant="subtle" onClick={() => fetchNextPage()}>
                Show more
              </Button>
            )}
            {!hasNextPage && <EndOfFeed />}
          </Stack>
        ) : (
          <NoContent />
        )}
      </Stack>
    </Container>
  );
}
