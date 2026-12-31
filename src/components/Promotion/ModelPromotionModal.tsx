import { Alert, Anchor, Button, Loader, Modal, Stack, Text, UnstyledButton } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { IconAlertTriangle } from '@tabler/icons-react';
import { keepPreviousData } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { PromotionCheckout } from '~/components/Promotion/PromotionCheckout';
import { SearchPickerPanel } from '~/components/SearchPickerPanel/SearchPickerPanel';
import type { RouterOutput } from '~/types/router';
import type { PromotionRunDays } from '~/shared/utils/promotion';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { getDisplayName } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';

type PromotableModel = RouterOutput['promotion']['getPromotableModels'][number];

/** Paying to show one of your own models, marked Sponsored, in this model page's Suggested Resources. */
export function ModelPromotionModal({ hostModelId }: { hostModelId: number }) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const [picked, setPicked] = useState<PromotableModel | null>(null);
  const [days, setDays] = useState<PromotionRunDays>(1);

  const {
    data: offer,
    isLoading,
    isError,
  } = trpc.promotion.getModelOffer.useQuery({ modelId: hostModelId });
  const quote = offer?.open ? offer : null;
  // The list the picker opens on, so this is not a second request. Always stale, so reopening the dialog
  // after publishing a model finds it.
  const { data: newest } = trpc.promotion.getPromotableModels.useQuery(
    { hostModelId, query: undefined },
    { enabled: !!quote, staleTime: 0 }
  );

  const create = trpc.promotion.createModelPromotion.useMutation({
    onSuccess: () => {
      showSuccessNotification({
        title: 'Request sent',
        message: 'It is waiting for the page owner to review it.',
      });
      utils.promotion.invalidate();
      dialog.onClose();
    },
    onError: (error) => {
      showErrorNotification({
        title: "Couldn't sponsor that slot",
        error: new Error(error.message),
      });
      // The refusal may be a moved price or fee: show the new one, so a retry doesn't resend the old.
      utils.promotion.getModelOffer.invalidate({ modelId: hostModelId });
      utils.promotion.getPromotableModels.invalidate();
    },
  });

  return (
    <Modal
      {...dialog}
      title={
        <span className="flex flex-col gap-0.5">
          <span>Sponsor a slot</span>
          {quote && (
            <Text span size="xs" fw={400} c="dimmed" className="block leading-snug">
              Show your model, marked Sponsored, on {quote.name}
              {quote.ownerUsername ? ` by ${quote.ownerUsername}` : ''}.
            </Text>
          )}
        </span>
      }
      size="md"
      classNames={{ header: 'items-start' }}
    >
      {isLoading ? (
        <Loader size="sm" className="mx-auto my-6 block" />
      ) : isError ? (
        <Alert color="red" icon={<IconAlertTriangle />}>
          Couldn&apos;t check this model page. Try again.
        </Alert>
      ) : !quote ? (
        <Text size="sm">{offer && !offer.open ? offer.reason : null}</Text>
      ) : newest?.length === 0 ? (
        <Text size="sm">
          <Anchor component={Link} href="/models/create" onClick={dialog.onClose}>
            Publish a model
          </Anchor>{' '}
          first, then you can sponsor it here.
        </Text>
      ) : (
        <Stack gap="md">
          {picked ? (
            <div>
              <Text size="sm" fw={500} mb={4}>
                Your model
              </Text>
              <div className="flex items-center gap-2.5 rounded-md border border-blue-6 px-3 py-2">
                <ModelName model={picked} />
                <Button
                  size="compact-sm"
                  variant="subtle"
                  className="shrink-0"
                  onClick={() => setPicked(null)}
                >
                  Change
                </Button>
              </div>
            </div>
          ) : (
            <OwnModelPicker hostModelId={hostModelId} onPick={setPicked} />
          )}
          <PromotionCheckout
            quote={quote}
            buyLabel="Sponsor"
            days={days}
            onDaysChange={setDays}
            disabled={!picked}
            loading={create.isPending}
            onBuy={(expected) =>
              picked &&
              create.mutate({
                modelId: hostModelId,
                promotedModelId: picked.id,
                days,
                ...expected,
              })
            }
          />
        </Stack>
      )}
    </Modal>
  );
}

function ModelName({ model }: { model: PromotableModel }) {
  return (
    <span className="min-w-0 flex-1 text-left">
      <Text size="sm" lineClamp={1} c={model.reason ? 'dimmed' : undefined}>
        {model.name}
      </Text>
      <Text size="xs" c={model.reason ? 'yellow' : 'dimmed'}>
        {model.reason ?? getDisplayName(model.type)}
      </Text>
    </span>
  );
}

function OwnModelPicker({
  hostModelId,
  onPick,
}: {
  hostModelId: number;
  onPick: (model: PromotableModel) => void;
}) {
  const [query, setQuery] = useState('');
  const [debounced] = useDebouncedValue(query, 400);
  const term = debounced.trim();
  const { data, isFetching, isError } = trpc.promotion.getPromotableModels.useQuery(
    { hostModelId, query: term || undefined },
    { placeholderData: keepPreviousData }
  );

  const matches = data?.length ?? 0;
  const message = isError
    ? "Couldn't load your models. Try again."
    : !data || isFetching || matches
    ? null
    : 'None of your models match that.';

  return (
    <SearchPickerPanel
      label="Your model"
      value={query}
      onChange={setQuery}
      placeholder="Search your models, or paste a link or ID"
      maxLength={100}
      loading={isFetching}
      header={
        matches
          ? term
            ? `${matches} ${matches === 1 ? 'match' : 'matches'}`
            : matches === 1
            ? null
            : `Your ${matches} newest models`
          : null
      }
      empty={
        message ? (
          <Text size="xs" c="dimmed">
            {message}
          </Text>
        ) : null
      }
    >
      {data?.map((model) => (
        <UnstyledButton
          key={model.id}
          disabled={!!model.reason}
          onClick={() => onPick(model)}
          className="flex w-full items-center px-3 py-2 enabled:hover:bg-gray-1 disabled:cursor-not-allowed dark:enabled:hover:bg-dark-6"
        >
          <ModelName model={model} />
        </UnstyledButton>
      ))}
    </SearchPickerPanel>
  );
}
