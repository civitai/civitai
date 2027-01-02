/**
 * Shared utilities for ResourceSelectInput and ResourceSelectMultipleInput
 *
 * Contains common types, hydration helpers, and UI components used by both
 * single and multiple resource selection inputs.
 */

import { Group, Skeleton } from '@mantine/core';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import type { GenerationResource, GenerationResourceValue } from '~/shared/types/generation.types';
import type { ResourceSelectOptions } from '~/components/ImageGeneration/GenerationForm/resource-select.types';

// =============================================================================
// Types
// =============================================================================

/** Resource data as returned by ResourceDataProvider (GenerationResource with air field) */
export type ResourceData = GenerationResource & { air: string };

/**
 * Value type for resource select inputs - stores the full GenerationResource.
 * Input schema accepts just an id (number) and the component hydrates to full resource.
 */
export type ResourceSelectValue = GenerationResourceValue;

/**
 * Partial resource value that can be passed to the input.
 * This matches what the resource field's output schema produces.
 */
/**
 * Pre-hydration values (localStorage, graph defaults, remix payloads) carry as
 * little as an id — nested objects may themselves be partial and `model.type`
 * is a plain string on the wire. The picker hydrates by id when fields are
 * missing, so the prop type reflects that.
 */
export type PartialResourceValue = Partial<
  Omit<GenerationResourceValue, 'model' | 'epochDetails' | 'settings'>
> & {
  id: number;
  settings?: Partial<GenerationResource['settings']>;
  model?: { type?: string } & Partial<Omit<GenerationResource['model'], 'type'>>;
  epochDetails?: Partial<NonNullable<GenerationResource['epochDetails']>>;
};

// =============================================================================
// Hydration Helpers
// =============================================================================

/**
 * Helper to check if a value needs hydration.
 * A value needs hydration if it's missing essential fields like model or name.
 * This can happen when the value came from URL params, minimal input, or a field default.
 *
 * A field default only includes { id, baseModel, model: { type } } - no name fields.
 */
export function needsHydration(value: PartialResourceValue | undefined): boolean {
  if (!value) return false;
  // If we're missing name or model.name, we need to hydrate
  return !isFullyHydrated(value);
}

/**
 * Helper to check if a value is fully hydrated (has all required data).
 * Used to display resource data from localStorage before fetch completes.
 */
export function isFullyHydrated(value: PartialResourceValue): value is ResourceSelectValue {
  return 'model' in value && !!value.model && 'name' in value && !!value.name;
}

// =============================================================================
// Options Helpers
// =============================================================================

/**
 * Resolves resource options, adding resourceType filter if not already set.
 * Used by both single and multiple resource select inputs.
 */
export function resolveResourceOptions(
  options: ResourceSelectOptions,
  resourceType?: 'Checkpoint' | 'LORA' | 'VAE' | 'TextualInversion'
): ResourceSelectOptions {
  // Add resourceType filter if provided and options.resources not already set
  if (resourceType && !options?.resources?.length) {
    return { ...options, resources: [{ type: resourceType }] };
  }
  return options;
}

// =============================================================================
// UI Components
// =============================================================================

/**
 * Loading skeleton for a resource card: the selected resource's card while its data is fetched.
 *
 * The same box as the loaded card (ResourceSelectInput's ResourceCard around ResourceItemContent):
 * the card's border (none when `flush`) and `p-2`, then a row as tall as the 56px (`size-14`)
 * preview, so swapping in the loaded card moves nothing below it. A resource shown without a preview
 * still loads into a shorter card; most selected models have one.
 */
export function ResourceCardSkeleton({
  flush,
  children,
}: {
  /** As the card's `flush`: no border or radius. */
  flush?: boolean;
  /** As the card's `children`, drawn under the row. */
  children?: ReactNode;
}) {
  return (
    <div
      className={clsx(
        !flush && 'rounded-lg border border-solid border-[var(--mantine-color-default-border)]',
        'bg-[var(--mantine-color-body)] p-2'
      )}
    >
      <Group gap="xs" justify="space-between" wrap="nowrap">
        <Skeleton height={56} width={56} radius="sm" className="shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Skeleton height={14} width="70%" />
          <Skeleton height={12} width="40%" />
        </div>
        <Group gap={4} className="shrink-0">
          <Skeleton height={24} width={50} radius="xl" />
          <Skeleton height={24} width={24} radius="sm" />
        </Group>
      </Group>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

/**
 * Inline loading skeleton for resource items in a list.
 * More compact than ResourceCardSkeleton.
 */
export function ResourceItemSkeleton() {
  return (
    <Group gap="xs" justify="space-between" wrap="nowrap">
      <Skeleton height={20} width="60%" />
      <Skeleton height={24} width={24} radius="sm" />
    </Group>
  );
}
