import { Group, Text, ThemeIcon } from '@mantine/core';
import { IconArrowUpRight, IconStack2 } from '@tabler/icons-react';
import { useMemo } from 'react';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { useTensorSummary } from '~/components/Model/ModelVersions/useTensorSummary';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { quantStudioNewHref } from '~/shared/constants/quant-studio.constants';
import { ModelType } from '~/shared/utils/prisma/enums';
import type { ModelById } from '~/types/router';

type FileType = ModelById['modelVersions'][number]['files'][number];

const FULL_PRECISIONS = new Set(['fp32', 'fp16', 'bf16']);

/**
 * Whether this version can be quantized in Quant Studio by the viewer: the flag is on, they may
 * download it, and its primary file is a full-precision safetensors checkpoint. The Studio checks
 * again server-side; this only decides whether to offer it.
 */
export function useQuantizable({
  files,
  modelType,
  canDownload,
}: {
  files: FileType[];
  modelType?: ModelType | null;
  canDownload: boolean;
}) {
  const features = useFeatureFlags();
  const primary = useMemo(() => getPrimaryFile(files), [files]);
  const candidate =
    features.quantStudio &&
    canDownload &&
    modelType === ModelType.Checkpoint &&
    primary?.metadata?.format === 'SafeTensor';
  const { data: summary } = useTensorSummary(candidate ? primary.id : undefined);
  return !!candidate && FULL_PRECISIONS.has(summary?.precision ?? '');
}

/** The download picker's last row: opens Quant Studio with this version preselected. */
export function QuantizeEntryRow({ versionId }: { versionId: number }) {
  return (
    <Link
      href={quantStudioNewHref(versionId)}
      className="block border-t border-gray-2 px-3 py-2 hover:bg-gray-1 dark:border-dark-5 dark:hover:bg-dark-6/50"
    >
      <Group justify="space-between" wrap="nowrap">
        <Group gap="sm" wrap="nowrap">
          <ThemeIcon size={36} radius="md" color="violet" variant="light">
            <IconStack2 size={20} />
          </ThemeIcon>
          <div>
            <Text size="sm" fw={500}>
              Make a quantized copy
            </Text>
            <Text size="xs" c="dimmed">
              int8, fp8, nvfp4, int4 and more, in Quant Studio
            </Text>
          </div>
        </Group>
        <IconArrowUpRight size={16} className="shrink-0 text-dark-2" />
      </Group>
    </Link>
  );
}
