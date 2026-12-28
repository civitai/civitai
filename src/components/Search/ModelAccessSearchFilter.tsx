import { Accordion, Box, Checkbox, Group, Stack, Text } from '@mantine/core';
import styles from './CustomSearchComponents.module.scss';

export type ModelAccessFilter = 'hidePaid' | 'hideFree' | null;

export function ModelAccessSearchFilter({
  value,
  onChange,
}: {
  value: ModelAccessFilter;
  onChange: (value: ModelAccessFilter) => void;
}) {
  return (
    <Accordion defaultValue="access" variant="filled">
      <Accordion.Item value="access">
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              Filter by Access
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Stack gap="xs">
            <Checkbox
              label="Hide Early Access & paid models"
              checked={value === 'hidePaid'}
              onChange={(event) => onChange(event.currentTarget.checked ? 'hidePaid' : null)}
            />
            <Checkbox
              label="Hide free models"
              checked={value === 'hideFree'}
              onChange={(event) => onChange(event.currentTarget.checked ? 'hideFree' : null)}
            />
          </Stack>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
