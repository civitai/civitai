import { Checkbox } from '@mantine/core';
import { withController } from '~/libs/form/hoc/withController';

export const InputCheckbox = withController(Checkbox, ({ field }) => ({
  value: field.value ?? false,
  checked: field.value ?? false,
}));
