import { Checkbox, Group, Modal, Skeleton, Stack, Text, UnstyledButton } from '@mantine/core';
import clsx from 'clsx';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { CurrencyBadge } from '~/components/Currency/CurrencyBadge';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import {
  mayHaveCharged,
  QUANT_KEEP_DAYS,
  useQuantQuotes,
  useIsSubmitHeld,
  useStartQuants,
  WINDOW_FORMATS,
} from '~/components/QuantStudio/my-quants';
import { quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { Currency } from '~/shared/utils/prisma/enums';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';

export default function QuantizeModal({ versionId }: { versionId: number }) {
  const dialog = useDialogContext();
  const quotes = useQuantQuotes(versionId, { fresh: true });
  const start = useStartQuants(versionId);
  const isSubmitHeld = useIsSubmitHeld();
  const [picked, setPicked] = useState<string[]>([WINDOW_FORMATS[0].format]);

  const priced = WINDOW_FORMATS.map((f, i) => ({ ...f, quote: quotes[i] }));
  // A format whose quote failed, or whose last paid submit may still be landing, can't be bought.
  const chosen = priced.filter(
    (f) => picked.includes(f.format) && !f.quote.isError && !isSubmitHeld(versionId, f.format)
  );
  const quotesReady = chosen.every((f) => typeof f.quote.data === 'number' && !f.quote.isFetching);
  const total = chosen.reduce((sum, f) => sum + (f.quote.data ?? 0), 0);

  const toggle = (format: string) =>
    setPicked((p) => (p.includes(format) ? p.filter((f) => f !== format) : [...p, format]));

  const submit = () =>
    start.mutate(
      chosen.map((f) => f.format),
      {
        onSuccess: ({ started, failed, unconfirmed }) => {
          // Unconfirmed may have been charged: close rather than leave the same submit armed.
          if (unconfirmed && !started.length) dialog.onClose();
          if (started.length) {
            dialog.onClose();
            showSuccessNotification({
              title: started.length === 1 ? 'Quant started' : `${started.length} quants started`,
              message: 'Progress shows here and in the header. You can leave this page.',
            });
          }
          for (const error of failed)
            showErrorNotification({
              title: mayHaveCharged(error) ? 'Quant may have started' : 'Quant not started',
              error,
            });
        },
      }
    );

  return (
    <Modal {...dialog} title="Make a quantized copy" size="md">
      <Stack gap="xs">
        <Text size="sm" c="dimmed">
          Smaller copies of this version, made for you. Tick one or more. This is general advice;
          the best fit depends on your GPU, VRAM and RAM.
        </Text>
        {priced.map(({ format, advice, quote, ...rest }) => {
          const held = isSubmitHeld(versionId, format);
          const unavailable = quote.isError || held;
          const on = picked.includes(format) && !unavailable;
          return (
            <UnstyledButton
              key={format}
              onClick={() => !unavailable && toggle(format)}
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
                <Checkbox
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
        <BuzzTransactionButton
          mt="xs"
          buzzAmount={total}
          accountTypes={['yellow', 'blue']}
          label={
            !chosen.length
              ? 'Choose a format'
              : chosen.length === 1
              ? 'Make 1 copy'
              : `Make ${chosen.length} copies`
          }
          onPerformTransaction={submit}
          loading={start.isPending}
          disabled={!chosen.length || !quotesReady}
        />
        <Text size="xs" c="dimmed">
          A few minutes each. You can leave this page: progress shows in the header. Available to
          download for {QUANT_KEEP_DAYS} days.
        </Text>
      </Stack>
    </Modal>
  );
}
