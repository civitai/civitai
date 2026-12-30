import { Loader, Text, TextInput } from '@mantine/core';
import { IconSearch } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';

/**
 * A search box over a framed list of rows. The caller owns the query, the rows and every message;
 * this owns only the layout, so pickers that search different things look the same.
 */
export function SearchPickerPanel({
  value,
  onChange,
  label,
  placeholder,
  loading,
  disabled,
  autoFocus,
  maxLength,
  flush,
  above,
  listHidden,
  header,
  headerAction,
  children,
  empty,
  footer,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder: string;
  loading?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  maxLength?: number;
  /** Edge to edge, for a container that already draws its own frame (a popover). */
  flush?: boolean;
  /** Sits over the search box, such as tabs. */
  above?: ReactNode;
  /** The search box alone, with no list under it. */
  listHidden?: boolean;
  /** One line over the rows, such as a count. */
  header?: ReactNode;
  headerAction?: ReactNode;
  /** The rows. */
  children?: ReactNode;
  /** A message under the rows. It does not replace them, so pass it only when there are none. */
  empty?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className={clsx('flex flex-col', !flush && 'gap-2')}>
      {above}
      <TextInput
        value={value}
        label={label}
        disabled={disabled}
        autoFocus={autoFocus}
        maxLength={maxLength}
        placeholder={placeholder}
        leftSection={loading ? <Loader size={14} /> : <IconSearch size={16} />}
        onChange={(event) => onChange(event.currentTarget.value)}
        className={clsx(flush && 'p-2')}
      />

      {!listHidden && (
        <div
          className={clsx(
            'border-gray-3 dark:border-dark-4',
            flush ? 'border-t' : 'overflow-hidden rounded-md border'
          )}
        >
          {header && (
            <div className="flex items-center gap-2 bg-gray-1 px-3 py-1.5 dark:bg-dark-7">
              <Text size="xs" c="dimmed" lineClamp={1}>
                {header}
              </Text>
              {headerAction}
            </div>
          )}
          {children && <div className="max-h-72 overflow-y-auto">{children}</div>}
          {empty && <div className="flex flex-col gap-1 px-3 py-4">{empty}</div>}
          {footer && (
            <Text size="xs" c="dimmed" className="px-3 pb-2 pt-1.5">
              {footer}
            </Text>
          )}
        </div>
      )}
    </div>
  );
}
