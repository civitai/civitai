import {
  Anchor,
  Button,
  Group,
  Modal,
  Radio,
  Skeleton,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core';
import clsx from 'clsx';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { CurrencyBadge } from '~/components/Currency/CurrencyBadge';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import {
  isRefusal,
  mayHaveCharged,
  QUANT_KEEP_DAYS,
  useQuantQuotes,
  useIsSubmitHeld,
  useStartQuants,
  WINDOW_FORMATS,
} from '~/components/QuantStudio/my-quants';
import { hasUseLimits, quantLicense } from '~/components/QuantStudio/quant-license';
import { QUANT_BUZZ_TYPES, quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { useRedHref } from '~/hooks/useRedHref';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { Currency } from '~/shared/utils/prisma/enums';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';

export default function QuantizeModal({
  versionId,
  baseModel,
}: {
  versionId: number;
  baseModel: string;
}) {
  const license = quantLicense(baseModel);
  const dialog = useDialogContext();
  const features = useFeatureFlags();
  const redHref = useRedHref();
  const quotes = useQuantQuotes(versionId);
  const start = useStartQuants(versionId);
  const isSubmitHeld = useIsSubmitHeld();
  const [picked, setPicked] = useState<string>(WINDOW_FORMATS[0].format);

  const priced = WINDOW_FORMATS.map((f, i) => ({ ...f, quote: quotes[i] }));
  // A format whose quote failed, or whose last paid submit may still be landing, can't be bought.
  const chosen = priced.find(
    (f) => f.format === picked && !f.quote.isError && !isSubmitHeld(versionId, f.format)
  );
  const retryable = quotes.filter((q) => q.isError && !isRefusal(q.error));
  const quoteReady = typeof chosen?.quote.data === 'number' && !chosen.quote.isFetching;

  const submit = () => {
    if (!chosen) return;
    start.mutate([chosen.format], {
      onSuccess: ({ started, failed, unconfirmed }) => {
        // Unconfirmed may have been charged: close rather than leave the same submit armed.
        if (unconfirmed && !started.length) dialog.onClose();
        if (started.length) {
          dialog.onClose();
          showSuccessNotification({
            title: 'Quant started',
            message: 'Progress shows here and in the header. You can leave this page.',
          });
        }
        for (const error of failed)
          showErrorNotification({
            title: mayHaveCharged(error) ? 'Quant may have started' : 'Quant not started',
            error,
          });
      },
    });
  };

  return (
    <Modal {...dialog} title="Make a quantized copy" size="md">
      <Stack gap="xs">
        <Text size="sm" c="dimmed">
          A smaller copy of this version, made for you. Pick one format. This is general advice; the
          best fit depends on your GPU, VRAM and RAM.
        </Text>
        {priced.map(({ format, advice, quote, ...rest }) => {
          const held = isSubmitHeld(versionId, format);
          const unavailable = quote.isError || held;
          const on = picked === format && !unavailable;
          return (
            <UnstyledButton
              key={format}
              onClick={() => !unavailable && setPicked(format)}
              disabled={unavailable}
              aria-pressed={on}
              className={clsx(
                'rounded-md border px-3 py-2',
                on
                  ? 'border-violet-5 bg-violet-0 dark:border-violet-7 dark:bg-violet-9/20'
                  : 'border-gray-3 dark:border-dark-4',
                unavailable && 'opacity-60'
              )}
            >
              <Group wrap="nowrap" align="flex-start" gap="sm">
                <Radio
                  checked={on}
                  readOnly
                  tabIndex={-1}
                  mt={2}
                  aria-label={quantFormatLabel(format)}
                />
                <div className="min-w-0 flex-1">
                  <Group gap={6}>
                    <Text size="sm" fw={600}>
                      {quantFormatLabel(format).toLowerCase()}
                    </Text>
                    {'badge' in rest && (
                      <Text
                        span
                        size="xs"
                        className="bg-violet-1 text-violet-8 dark:bg-violet-9/40 dark:text-violet-2 rounded px-1.5"
                      >
                        {rest.badge}
                      </Text>
                    )}
                  </Group>
                  <Text size="xs" c="dimmed">
                    {held
                      ? 'A copy may already be starting. Check your quants before trying again.'
                      : unavailable
                      ? (quote.error as Error).message
                      : advice}
                  </Text>
                </div>
                {quote.isLoading ? (
                  <Skeleton height={22} width={56} radius="xl" />
                ) : typeof quote.data === 'number' ? (
                  <CurrencyBadge currency={Currency.BUZZ} unitAmount={quote.data} />
                ) : null}
              </Group>
            </UnstyledButton>
          );
        })}
        {retryable.length > 0 && (
          <Button
            variant="light"
            size="xs"
            onClick={() => retryable.forEach((q) => void q.refetch())}
          >
            Try loading prices again
          </Button>
        )}
        {license && hasUseLimits(baseModel) && (
          <Text size="xs" c="dimmed" mt="xs">
            By converting, you accept{' '}
            <Anchor
              href={license.url}
              target="_blank"
              rel="nofollow noreferrer"
              td="underline"
              inherit
            >
              this model&apos;s license
            </Anchor>{' '}
            and its use limits.
          </Text>
        )}
        {features.isGreen && (
          <Text size="xs" mt="xs">
            Copies are paid with Yellow or Blue Buzz. Green Buzz can&apos;t be used here. You can
            buy Yellow Buzz on{' '}
            <Anchor
              href={redHref('/purchase/buzz')}
              target="_blank"
              rel="noreferrer nofollow"
              td="underline"
              inherit
            >
              civitai.red
            </Anchor>
            .
          </Text>
        )}
        <BuzzTransactionButton
          mt="xs"
          buzzAmount={chosen?.quote.data ?? 0}
          exactAccountTypes={QUANT_BUZZ_TYPES}
          label={chosen ? 'Make a copy' : 'Choose a format'}
          onPerformTransaction={submit}
          loading={start.isPending}
          disabled={!chosen || !quoteReady}
        />
        <Text size="xs" c="dimmed">
          A few minutes. You can leave this page: progress shows in the header. Available to
          download for {QUANT_KEEP_DAYS} days.
        </Text>
      </Stack>
    </Modal>
  );
}
