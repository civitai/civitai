import { Badge, Text, UnstyledButton } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import {
  BANKABLE_CUTOVER,
  PLACEMENT_NETTING_START,
} from '~/shared/constants/creator-program.constants';
import { formatDate } from '~/utils/date-helpers';
import type { BankableMark } from '~/server/services/creator-program-bankable';

const cutover = formatDate(BANKABLE_CUTOVER, 'MMM D', true);
const placementStart = formatDate(PLACEMENT_NETTING_START, 'MMM D', true);

const MARKS: Record<BankableMark, { label: string; color: string; explanation: string }> = {
  bankable: {
    label: 'Bankable',
    color: 'green',
    explanation: 'Counts toward your bankable Buzz.',
  },
  notBankable: {
    label: 'Not bankable',
    color: 'gray',
    explanation: `Received after ${cutover}, but not a kind of earning that counts toward bankable Buzz (generation compensation, for example).`,
  },
  usesBankable: {
    label: 'Uses bankable',
    color: 'orange',
    explanation: `Paid to another user, so it comes out of your bankable Buzz. Tips you add to generations, shop items and services you buy, and stickers, remixes and promotions you place from ${placementStart} also come out of it, but those rows aren't marked.`,
  },
  banked: {
    label: 'Banked',
    color: 'blue',
    explanation: 'Banked with the Creator Program.',
  },
};

// A Popover, not a Tooltip, so a tap opens it on the phone.
export function BankableMarkBadge({ mark }: { mark: BankableMark }) {
  const { label, color, explanation } = MARKS[mark];
  return (
    <Popover width={240} withArrow shadow="md" position="bottom" withinPortal>
      <Popover.Target>
        {/* A Badge given `component="button"` loses its fill to the global button reset. */}
        <UnstyledButton aria-label={`${label}: what this means`}>
          <Badge variant="light" color={color} className="cursor-pointer">
            {label}
          </Badge>
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown>
        <Text size="sm">{explanation}</Text>
      </Popover.Dropdown>
    </Popover>
  );
}

export function BankableCutoverNote() {
  return (
    <Text size="sm" c="dimmed">
      Buzz from before {cutover} is counted in your starting bankable balance, so those rows are not
      marked.
    </Text>
  );
}
