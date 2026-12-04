import { Switch } from '@mantine/core';
import { withController } from '~/libs/form/hoc/withController';

export const InputSwitch = withController(Switch, ({ field }) => ({
  value: field.value ?? false,
  checked: field.value ?? false,
}));
