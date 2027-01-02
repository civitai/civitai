import type { ButtonProps, DefaultMantineColor } from '@mantine/core';
import { Text, Group } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { ScanResultCode } from '~/shared/utils/prisma/enums';
import { IconAlertTriangle, IconRadar2, IconRadarOff } from '@tabler/icons-react';
import { CustomMarkdown } from '~/components/Markdown/CustomMarkdown';
import dayjs from '~/shared/utils/dayjs';

type VerifiedFile = {
  name: string;
  type: string;
  virusScanResult: ScanResultCode;
  virusScanMessage: string | null;
  pickleScanResult: ScanResultCode;
  pickleScanMessage: string | null;
  scannedAt: Date | null;
};
type Props = Omit<ButtonProps, 'children'> & { file: VerifiedFile | undefined; iconOnly?: boolean };
const statusColors: Record<ScanResultCode, DefaultMantineColor> = {
  Pending: 'gray',
  Success: 'green',
  Danger: 'red',
  Error: 'gray',
};
const statusIcon: Record<ScanResultCode, JSX.Element> = {
  Pending: <IconRadarOff size={12} />,
  Success: <IconRadar2 size={12} />,
  Danger: <IconAlertTriangle size={12} />,
  Error: <IconRadarOff size={12} />,
};
const statusMessage: Record<ScanResultCode, string> = {
  Pending: "This file hasn't been scanned yet, check back soon.",
  Success: 'This file appears to be safe.',
  Danger: 'This file appears to be dangerous.',
  Error: "We couldn't scan this file. Be extra cautious.",
};

const StatusCodeOrder = ['Pending', 'Danger', 'Error', 'Success'] as const;

export function VerifiedText({ file, iconOnly }: Props) {
  if (!file) return null;

  const {
    name,
    type,
    virusScanResult,
    virusScanMessage,
    pickleScanResult,
    pickleScanMessage,
    scannedAt,
  } = file;

  // A Training Data zip is judged by its virus scan while it has no pickle result; one it has counts.
  const virusScanOnly =
    type === 'Training Data' &&
    name.toLowerCase().endsWith('.zip') &&
    pickleScanResult === ScanResultCode.Pending;
  const results = virusScanOnly ? [virusScanResult] : [virusScanResult, pickleScanResult];
  const minimumStatus =
    StatusCodeOrder.find((code) => results.includes(code)) ?? ScanResultCode.Pending;
  const color = statusColors[minimumStatus];
  const icon = statusIcon[minimumStatus];
  const verified = minimumStatus === ScanResultCode.Success;
  const defaultMessage =
    virusScanOnly && verified ? 'This file passed a virus scan.' : statusMessage[minimumStatus];
  const scannedDate = !scannedAt ? null : dayjs(scannedAt);

  return (
    <Group gap={4} wrap="nowrap" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
      <Text c={`${color}.6`} lh={1} style={{ display: 'flex' }}>
        {icon}
      </Text>
      {!iconOnly ? (
        <Text c={`${color}.6`} fz={10}>
          <Text span inherit>
            {verified ? 'Verified' : 'Unverified'}:{' '}
          </Text>
          <Popover withArrow width={350} position="bottom" withinPortal>
            <Popover.Target>
              <Text
                component="a"
                style={{ cursor: 'pointer' }}
                onClick={(e: React.MouseEvent<HTMLAnchorElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                inherit
              >
                {scannedDate ? (
                  <abbr title={scannedDate.format()}>{scannedDate.fromNow()}</abbr>
                ) : (
                  <>Scan requested</>
                )}
              </Text>
            </Popover.Target>
            <Popover.Dropdown>
              <Text fw={500} size="md" c={verified ? 'green' : 'red'} pb={5}>
                File {verified ? 'Verified' : 'Unverified'}
              </Text>
              <Text pb={5}>{defaultMessage}</Text>
              {virusScanMessage && (
                <CustomMarkdown className="popover-markdown">{virusScanMessage}</CustomMarkdown>
              )}
              {pickleScanMessage && (
                <CustomMarkdown className="popover-markdown">{pickleScanMessage}</CustomMarkdown>
              )}
              <Text
                component="a"
                href="https://github.com/civitai/civitai/wiki/Model-Safety-Checks"
                target="_blank"
                rel="nofollow noreferrer"
                size="xs"
                c="dimmed"
                td="underline"
              >
                What does this mean?
              </Text>
            </Popover.Dropdown>
          </Popover>
        </Text>
      ) : null}
    </Group>
  );
}
