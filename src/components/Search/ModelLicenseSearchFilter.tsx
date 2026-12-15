import { Accordion, Box, Checkbox, Group, Stack, Text } from '@mantine/core';
import type { ModelLicenseTermKey } from '~/shared/constants/model-license-terms.constants';
import { MODEL_LICENSE_TERMS } from '~/shared/constants/model-license-terms.constants';
import styles from './CustomSearchComponents.module.scss';

export function ModelLicenseSearchFilter({
  value,
  onChange,
}: {
  value: ModelLicenseTermKey[];
  onChange: (value: ModelLicenseTermKey[]) => void;
}) {
  return (
    <Accordion defaultValue="license" variant="filled">
      <Accordion.Item value="license">
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              Filter by License
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Checkbox.Group
            value={value}
            onChange={(next) => onChange(next as ModelLicenseTermKey[])}
            aria-label="Filter by License"
          >
            <Stack gap="xs">
              {MODEL_LICENSE_TERMS.map((term) => (
                <Checkbox key={term.key} value={term.key} label={term.label} />
              ))}
            </Stack>
          </Checkbox.Group>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
