import { Group, Text, ThemeIcon, UnstyledButton } from '@mantine/core';
import { IconChevronRight, IconStack2 } from '@tabler/icons-react';
import { useMemo } from 'react';
import { openDialog } from '~/components/Dialog/openDialog';
import { useMyQuants, windowFormats } from '~/components/QuantStudio/my-quants';
import { MyQuantRow } from '~/components/QuantStudio/MyQuantRow';
import { useTensorSummary } from '~/components/Model/ModelVersions/useTensorSummary';
import { summaryPrecision } from '~/utils/model-tensor-metadata';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import {
  QUANT_EXCLUDED_BASE_MODELS,
  quantFormatLabel,
} from '~/shared/constants/quant-studio.constants';
import { ModelType } from '~/shared/utils/prisma/enums';
import type { ModelById } from '~/types/router';

type FileType = ModelById['modelVersions'][number]['files'][number];

const FULL_PRECISIONS = new Set(['fp32', 'fp16', 'bf16']);

/** Whether to offer Quantize to the viewer; the Studio checks again server-side. */
export function useQuantizable({
  files,
  modelType,
  baseModel,
  canDownload,
}: {
  files: FileType[];
  modelType?: ModelType | null;
  baseModel: string;
  canDownload: boolean;
}) {
  const features = useFeatureFlags();
  const primary = useMemo(() => getPrimaryFile(files), [files]);
  const candidate =
    features.quantStudio &&
    canDownload &&
    !(features.quantStudioExclusions && QUANT_EXCLUDED_BASE_MODELS.includes(baseModel)) &&
    windowFormats(baseModel).length > 0 &&
    modelType === ModelType.Checkpoint &&
    primary?.metadata?.format === 'SafeTensor';
  const { data: summary } = useTensorSummary(candidate ? primary.id : undefined);
  return !!candidate && !!summary && FULL_PRECISIONS.has(summaryPrecision(summary) ?? '');
}

/** Also renders for a viewer who can't quantize this version now but has quants of it. */
export function QuantizeEntryRow({
  versionId,
  baseModel,
  canQuantize,
}: {
  versionId: number;
  baseModel: string;
  canQuantize: boolean;
}) {
  const { quants } = useMyQuants();
  const mine = quants.filter((q) => q.modelVersionId === versionId && q.state !== 'expired');
  if (!canQuantize && !mine.length) return null;

  return (
    <div className="border-t border-gray-3 dark:border-dark-4">
      {canQuantize && (
        <UnstyledButton
          onClick={() =>
            openDialog(() => import('~/components/QuantStudio/QuantizeModal'), {
              versionId,
              baseModel,
            })
          }
          className="block w-full px-3 py-2 hover:bg-gray-1 dark:hover:bg-dark-6/50"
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
                  {windowFormats(baseModel)
                    .map((f) => quantFormatLabel(f.format).toLowerCase())
                    .join(', ')}
                </Text>
              </div>
            </Group>
            <IconChevronRight size={16} className="shrink-0 text-dark-2" />
          </Group>
        </UnstyledButton>
      )}
      {mine.length > 0 && (
        <div className="pb-0.5">
          <Text
            size="xs"
            fw={600}
            c="dimmed"
            tt="uppercase"
            px="sm"
            pt={canQuantize ? 0 : 'xs'}
            pb={4}
            style={{ letterSpacing: 0.5 }}
          >
            Your quants of this version
          </Text>
          <div className="divide-y divide-gray-3 dark:divide-dark-4">
            {mine.map((quant) => (
              <div key={quant.workflowId} className="px-3 py-1.5">
                <MyQuantRow quant={quant} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
