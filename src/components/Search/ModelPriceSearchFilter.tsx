import { Accordion, Box, Group, NumberInput, Text } from '@mantine/core';
import { useDebouncedCallback } from '@mantine/hooks';
import { useState } from 'react';
import type { PriceRange } from '~/shared/search/model-price-range-filter';
import { toPriceBound } from '~/shared/search/model-price-range-filter';
import styles from './CustomSearchComponents.module.scss';

const isInvertedRange = ({ priceMin, priceMax }: PriceRange) =>
  !!priceMin && priceMax != null && priceMin > priceMax;

export function ModelPriceSearchFilter({
  value,
  onChange,
}: {
  value: PriceRange;
  onChange: (value: PriceRange) => void;
}) {
  // Each committed change is a new search, so typing "500" would otherwise search 5, 50 and 500.
  const [draft, setDraft] = useState(value);
  const [committed, setCommitted] = useState(value);
  // Bumped when the parent replaces the range (a Hide paid tick clears it), so a commit still pending
  // from typing before that cannot put the old range back.
  const [generation, setGeneration] = useState(0);
  if (value !== committed) {
    setCommitted(value);
    setDraft(value);
    setGeneration(generation + 1);
  }
  // Only the last call in a burst runs, so an inverted range cancels the valid one typed before it.
  // The callback is read at fire time, so `generation` here is the current one.
  const commit = useDebouncedCallback((next: PriceRange, from: number) => {
    if (from === generation && !isInvertedRange(next)) onChange(next);
  }, 400);
  const inverted = isInvertedRange(draft);
  const patch = (next: PriceRange) => {
    const merged = { ...draft, ...next };
    setDraft(merged);
    commit(merged, generation);
  };

  return (
    <Accordion defaultValue="price" variant="filled">
      <Accordion.Item value="price">
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              Filter by Price (Buzz)
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Group gap={8} wrap="nowrap">
            <NumberInput
              aria-label="Minimum price"
              placeholder="Min"
              min={0}
              allowDecimal={false}
              allowNegative={false}
              value={draft.priceMin ?? ''}
              onChange={(next) => patch({ priceMin: toPriceBound(next) })}
            />
            <NumberInput
              aria-label="Maximum price"
              placeholder="Max"
              min={0}
              allowDecimal={false}
              allowNegative={false}
              value={draft.priceMax ?? ''}
              onChange={(next) => patch({ priceMax: toPriceBound(next) })}
              error={inverted ? 'Below the minimum' : undefined}
            />
          </Group>
          <Text size="xs" c="dimmed" mt={4}>
            List price of any version; sales are not applied. A minimum of 1 shows paid models only;
            a maximum of 0 shows models with a free version.
          </Text>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
