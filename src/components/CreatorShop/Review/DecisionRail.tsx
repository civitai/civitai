import { ActionIcon, Button, Group, Stack, Text, Textarea, UnstyledButton } from '@mantine/core';
import {
  IconArrowBackUp,
  IconBan,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import clsx from 'clsx';
import { HistoryCard } from '~/components/CreatorShop/HistoryCard';
import type { reviewActions } from '~/components/CreatorShop/MysteryPack/review-actions';
import type { ReviewReason } from '~/components/CreatorShop/Review/review-reasons';
import { toggleReason } from '~/components/CreatorShop/Review/review-reasons';
import type { ReviewQueueItem } from '~/components/CreatorShop/Review/review.constants';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { numberWithCommas } from '~/utils/number-helpers';

export type AdverseVerdict = 'reject' | 'request-changes' | 'revert';
export type VerdictToastState = { text: string; onUndo?: () => void };

export function VerdictToast({ toast }: { toast: VerdictToastState }) {
  return (
    <Group
      role="status"
      gap={10}
      wrap="nowrap"
      px="md"
      py={10}
      className="border-b border-gray-3 bg-white dark:border-dark-4 dark:bg-dark-6"
    >
      <Text size="sm" className="flex-1">
        {toast.text}
      </Text>
      {toast.onUndo && (
        <Button size="compact-sm" variant="default" onClick={toast.onUndo}>
          Undo
        </Button>
      )}
    </Group>
  );
}

export function DecisionRail({
  item,
  position,
  total,
  onStep,
  actions,
  reasons,
  note,
  onNoteChange,
  noteError,
  onApprove,
  onVerdict,
  onTakedown,
  onDelete,
  onRetryTakedown,
  busy,
  toast,
  usernameOf,
  isMysteryPack,
}: {
  item: ReviewQueueItem;
  /** 1-based place of the item in the whole filtered queue. */
  position: number;
  total: number;
  onStep: (delta: 1 | -1) => void;
  actions: ReturnType<typeof reviewActions>;
  reasons: ReviewReason[];
  note: string;
  onNoteChange: (note: string) => void;
  noteError?: string | null;
  onApprove: () => void;
  onVerdict: (action: AdverseVerdict) => void;
  onTakedown: () => void;
  onDelete: () => void;
  onRetryTakedown: () => void;
  busy: { review: boolean; takedown: boolean; delete: boolean };
  toast?: VerdictToastState | null;
  usernameOf: (userId: number) => string;
  isMysteryPack: boolean;
}) {
  const archived = item.status === CosmeticShopItemStatus.Archived;
  const meta = (item.meta ?? {}) as CosmeticShopItemMeta;

  return (
    <div className="flex w-[340px] shrink-0 flex-col overflow-y-auto border-l border-gray-3 bg-gray-0 max-md:w-full max-md:border-l-0 dark:border-dark-4 dark:bg-dark-7">
      <Stack gap="sm" px="md" pt="sm" pb="md" className="border-b border-gray-3 dark:border-dark-4">
        <Group gap={8} wrap="nowrap">
          <Text fw={700} className="flex-1">
            Decision
          </Text>
          <Text size="sm" c="dimmed">
            {numberWithCommas(position)} of {numberWithCommas(total)}
          </Text>
          <ActionIcon
            variant="default"
            size={32}
            aria-label="Previous item"
            title="Previous item (Up arrow)"
            disabled={position <= 1}
            onClick={() => onStep(-1)}
          >
            <IconChevronUp size={14} />
          </ActionIcon>
          <ActionIcon
            variant="default"
            size={32}
            aria-label="Next item"
            title="Next item (Down arrow)"
            disabled={position >= total}
            onClick={() => onStep(1)}
          >
            <IconChevronDown size={14} />
          </ActionIcon>
        </Group>

        {archived ? (
          actions.retryTakedown ? (
            <Stack gap="xs">
              <Text size="sm" c="dimmed">
                This item was taken down. If refunds failed, retrying pays what is still owed.
              </Text>
              <Button
                color="red"
                variant="light"
                leftSection={<IconBan size={16} />}
                loading={busy.takedown}
                onClick={onRetryTakedown}
              >
                Retry takedown
              </Button>
            </Stack>
          ) : (
            <Text size="sm" c="dimmed">
              This item is archived and can&apos;t be reviewed. The creator can restore it from
              their shop&apos;s manage view.
            </Text>
          )
        ) : (
          <>
            {item.status === CosmeticShopItemStatus.Rejected && (
              <Text size="sm" c="dimmed">
                {isMysteryPack
                  ? 'Rejected, which is final for a mystery pack.'
                  : 'Rejected. Only a moderator can bring it back: request changes or approve.'}
              </Text>
            )}
            {(actions.waitingOnCreator ||
              (!isMysteryPack && item.status === CosmeticShopItemStatus.RequestedChanges)) && (
              <Text size="sm" c="dimmed">
                Sent back to the creator. Nothing to review until they edit it.
              </Text>
            )}

            {!!reasons.length && (
              <Group gap={6}>
                {reasons.map((reason) => {
                  const on = note.includes(reason.text);
                  return (
                    <UnstyledButton
                      key={reason.label}
                      aria-pressed={on}
                      onClick={() => onNoteChange(toggleReason(note, reason.text))}
                      className={clsx(
                        'min-h-[30px] rounded-full border px-3 text-[13px] font-semibold',
                        on
                          ? 'border-yellow-7 bg-yellow-1 text-yellow-9 dark:bg-yellow-9/20 dark:text-yellow-3'
                          : 'border-gray-3 dark:border-dark-4'
                      )}
                    >
                      {reason.label}
                    </UnstyledButton>
                  );
                })}
              </Group>
            )}

            <Textarea
              aria-label="Note to the creator"
              placeholder="Note to the creator. Needed for everything except Approve."
              autosize
              minRows={5}
              maxRows={12}
              maxLength={1000}
              value={note}
              onChange={(e) => onNoteChange(e.currentTarget.value)}
              error={noteError}
            />

            {actions.verdicts && (
              <Stack gap={8}>
                <Button
                  color="green"
                  size="md"
                  leftSection={<IconCheck size={18} />}
                  loading={busy.review}
                  disabled={actions.blocked}
                  onClick={onApprove}
                >
                  {actions.approveLabel}
                </Button>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    variant="default"
                    loading={busy.review}
                    disabled={actions.blocked}
                    onClick={() => onVerdict('request-changes')}
                  >
                    Request changes
                  </Button>
                  <Button
                    color="red"
                    variant="light"
                    leftSection={<IconX size={16} />}
                    loading={busy.review}
                    disabled={actions.blocked}
                    onClick={() => onVerdict('reject')}
                  >
                    {actions.rejectLabel}
                  </Button>
                </div>
              </Stack>
            )}
            {(actions.revert || actions.remove) && (
              <Stack gap={8}>
                {actions.revert && (
                  <Button
                    color="orange"
                    variant="light"
                    leftSection={<IconArrowBackUp size={16} />}
                    loading={busy.review}
                    onClick={() => onVerdict('revert')}
                  >
                    Revert to pending
                  </Button>
                )}
                {actions.remove && (
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      color="red"
                      variant="light"
                      leftSection={<IconBan size={16} />}
                      loading={busy.takedown}
                      onClick={onTakedown}
                    >
                      Take down
                    </Button>
                    <Button
                      color="red"
                      variant="light"
                      leftSection={<IconTrash size={16} />}
                      loading={busy.delete}
                      onClick={onDelete}
                    >
                      Delete
                    </Button>
                  </div>
                )}
              </Stack>
            )}
          </>
        )}
      </Stack>

      {!!toast && <VerdictToast toast={toast} />}

      <div className="px-4 pb-5 pt-3.5">
        <HistoryCard history={meta.history} usernameOf={usernameOf} />
      </div>
    </div>
  );
}
