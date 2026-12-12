import { Button, Group, Modal, Radio, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import {
  IconChristmasTree,
  IconCircleCheck,
  IconReceiptRefund,
  IconSparkles,
  IconUsers,
} from '@tabler/icons-react';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { useQueryBuzz } from '~/components/Buzz/useBuzz';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { CollectionInviteLink } from '~/components/Collections/CollectionInviteLink';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { useCurrentUserRequired } from '~/hooks/useCurrentUser';
import { showErrorNotification } from '~/utils/notifications';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { Currency } from '~/shared/utils/prisma/enums';
import { PRIVATE_TREE_ACCOUNT_TYPES } from '~/shared/constants/treefarm2026.constants';
import { trpc } from '~/utils/trpc';
import {
  clearPlantAttemptId,
  loadPlantAttemptId,
  plantErrorSettled,
  savePlantAttemptId,
} from './tree-farm.plant-attempt';
import { privateTreePath } from './tree-farm.utils';

const POINTS = [
  { icon: IconUsers, text: 'You and up to 19 friends' },
  { icon: IconSparkles, text: 'Ships to the feed under your name at 20 ornaments' },
  { icon: IconReceiptRefund, text: 'Buzz back if it does not ship', paidOnly: true },
];

/** Pays for a private tree and hands back its invite link; the tree shows in Your private trees. */
export default function TreeFarmPlantDialog() {
  const dialog = useDialogContext();
  const currentUser = useCurrentUserRequired();
  const [attempt, setAttempt] = useState(() =>
    loadPlantAttemptId(currentUser.id, PRIVATE_TREE_ACCOUNT_TYPES)
  );
  const utils = trpc.useUtils();
  const { data: price } = trpc.treeFarm.getPrivatePlantPrice.useQuery(undefined, {
    refetchOnMount: 'always',
    // A dialog left open on a full farm opens up after the reset or a raised cap. A minute, not a
    // timer to the reset: a clock ahead of the server would re-read too early, then wait a day.
    refetchInterval: (query) => (query.state.data?.farmFull ? 60_000 : false),
  });
  const plant = trpc.treeFarm.plantPrivate.useMutation({
    onSettled: () => utils.treeFarm.getPrivatePlantPrice.invalidate(),
    onSuccess: () =>
      clearPlantAttemptId(currentUser.id, PRIVATE_TREE_ACCOUNT_TYPES, attempt.attemptId),
    onError: (error) => {
      if (plantErrorSettled(error.data?.code)) {
        clearPlantAttemptId(currentUser.id, PRIVATE_TREE_ACCOUNT_TYPES, attempt.attemptId);
        setAttempt(loadPlantAttemptId(currentUser.id, PRIVATE_TREE_ACCOUNT_TYPES));
      } else setAttempt((current) => ({ ...current, resumed: true }));
      showErrorNotification({ title: 'Could not plant a tree', error });
    },
  });
  const [payWith, setPayWith] = useState<PayWith>('auto');
  const submit = () => {
    // A resumed plant sends the colour its first try sent, never a new pick.
    const accountType = attempt.resumed
      ? (attempt.accountType as BuzzSpendType | undefined)
      : payWith !== 'auto'
      ? payWith
      : undefined;
    // A resumed plant is checked against the price its first try showed, never a new read.
    const expectedPrice = attempt.resumed ? attempt.expectedPrice : price?.price;
    savePlantAttemptId(
      currentUser.id,
      PRIVATE_TREE_ACCOUNT_TYPES,
      attempt.attemptId,
      undefined,
      accountType,
      expectedPrice
    );
    // Kept on the attempt too, so "Finish planting" in this dialog resends them after a failure.
    setAttempt((current) => ({ ...current, accountType, expectedPrice }));
    plant.mutate({ attemptId: attempt.attemptId, accountType, expectedPrice });
  };
  // A resumed plant may already hold a charge, so it can still finish on a full day.
  const farmFull = price?.farmFull && !attempt.resumed;
  const planted = plant.data;
  const path = planted ? privateTreePath(planted.inviteCode) : null;

  return (
    <Modal {...dialog} title={null} withCloseButton={false} radius="lg" centered size="sm">
      {path ? (
        <Stack gap="md" align="center" data-testid="tree-farm-planted">
          <ThemeIcon size={56} radius="xl" variant="light" color="green">
            <IconCircleCheck size={32} />
          </ThemeIcon>
          <Stack gap={2} align="center">
            <Title order={3}>Your tree is planted</Title>
            <Text size="sm" c="dimmed">
              It is in Your private trees. Share the link to invite friends.
            </Text>
          </Stack>
          <CollectionInviteLink
            joinUrl={`${window.location.origin}${path}`}
            ariaLabel="Copy your tree's invite link"
            testId="tree-farm-invite-link"
          />
          <Button onClick={dialog.onClose} radius="xl" fullWidth>
            Done
          </Button>
        </Stack>
      ) : (
        <Stack gap="lg">
          <Stack gap="xs" align="center">
            <ThemeIcon size={56} radius="xl" variant="light" color="green">
              <IconChristmasTree size={32} />
            </ThemeIcon>
            <Title order={3}>Plant a private tree</Title>
          </Stack>
          <Stack gap="sm">
            {POINTS.filter((p) => !(p.paidOnly && price?.price === 0)).map(
              ({ icon: Icon, text }) => (
                <Group key={text} gap="sm" wrap="nowrap">
                  <ThemeIcon size="md" radius="xl" variant="default">
                    <Icon size={16} />
                  </ThemeIcon>
                  <Text size="sm">{text}</Text>
                </Group>
              )
            )}
          </Stack>
          {farmFull ? (
            <Stack gap="xs" align="center" data-testid="tree-farm-plant-full">
              <Text size="sm" ta="center">
                The farm has planted all it can today. Planting opens again at{' '}
                {nextUtcDayStart().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.
              </Text>
              <Button radius="xl" color="green" fullWidth disabled>
                Farm is full
              </Button>
            </Stack>
          ) : attempt.resumed ? (
            // An earlier plant may have charged and not finished. Its charge may have spent the
            // balance, so the button's balance check would block the retry that continues from it.
            <Button
              onClick={submit}
              loading={plant.isPending}
              radius="xl"
              color="green"
              fullWidth
              data-testid="tree-farm-plant-resume"
            >
              Finish planting
            </Button>
          ) : price?.price === 0 ? (
            <Button
              onClick={submit}
              loading={plant.isPending}
              radius="xl"
              color="green"
              fullWidth
              data-testid="tree-farm-plant"
            >
              Plant for free
            </Button>
          ) : (
            <>
              <BuzzPicker price={price?.price ?? 0} value={payWith} onChange={setPayWith} />
              <BuzzTransactionButton
                buzzAmount={price?.price ?? 0}
                disabled={!price}
                exactAccountTypes={payWith === 'auto' ? PRIVATE_TREE_ACCOUNT_TYPES : [payWith]}
                label="Plant"
                loading={plant.isPending}
                onPerformTransaction={submit}
                radius="xl"
                fullWidth
                data-testid="tree-farm-plant"
              />
            </>
          )}
          {attempt.resumed && (
            <Text size="xs" c="dimmed" ta="center">
              Picks up your last try. You are never charged twice.
            </Text>
          )}
        </Stack>
      )}
    </Modal>
  );
}

type PayWith = 'auto' | BuzzSpendType;

/** The private-plant count resets at the UTC day start. */
function nextUtcDayStart() {
  const date = new Date();
  date.setUTCHours(24, 0, 0, 0);
  return date;
}

/** Which Buzz pays: Auto spends PRIVATE_TREE_ACCOUNT_TYPES in order, or one colour pays it all. */
function BuzzPicker({
  price,
  value,
  onChange,
}: {
  price: number;
  value: PayWith;
  onChange: (v: PayWith) => void;
}) {
  const { data } = useQueryBuzz(PRIVATE_TREE_ACCOUNT_TYPES);
  return (
    <Radio.Group value={value} onChange={(v) => onChange(v as PayWith)} label="Pay with">
      <Stack gap="xs" mt={6}>
        <Radio.Card value="auto" radius="md" p="sm" data-testid="tree-farm-pay-auto">
          <Group gap="sm" wrap="nowrap">
            <Radio.Indicator />
            <div>
              <Text size="sm" fw={600}>
                Auto
              </Text>
              <Text size="xs" c="dimmed">
                Uses any of your Buzz, Blue first
              </Text>
            </div>
          </Group>
        </Radio.Card>
        {PRIVATE_TREE_ACCOUNT_TYPES.map((type) => {
          const balance = data.accounts.find((a) => a.type === type)?.balance ?? 0;
          const short = balance < price;
          return (
            <Radio.Card
              key={type}
              value={type}
              disabled={short}
              radius="md"
              p="sm"
              className={short ? 'cursor-not-allowed opacity-50' : undefined}
              data-testid={`tree-farm-pay-${type}`}
            >
              <Group gap="sm" wrap="nowrap">
                <Radio.Indicator disabled={short} />
                <CurrencyIcon currency={Currency.BUZZ} type={type} size={18} />
                <div className="flex-1">
                  <Text size="sm" fw={600} tt="capitalize">
                    {type}
                  </Text>
                  {short && (
                    <Text size="xs" c="red">
                      Not enough
                    </Text>
                  )}
                </div>
                <Text size="sm" fw={600}>
                  {balance.toLocaleString()}
                </Text>
              </Group>
            </Radio.Card>
          );
        })}
      </Stack>
    </Radio.Group>
  );
}
