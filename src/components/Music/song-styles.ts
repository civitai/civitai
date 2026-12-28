// The music surfaces' text colours (Pencil `$text-bright`, `$text-dimmed`), dark and light.
export const songTextBright = 'text-black dark:text-white';
export const songTextDimmed = 'text-gray-6 dark:text-dark-2';

/**
 * A `UserAvatar` byline that shrinks to its cell: the name truncates rather than overflowing. It
 * is a link, so it stays 24px tall however small the avatar.
 */
export const songBylineFit =
  'flex min-h-6 min-w-0 max-w-full items-center [&_.mantine-Group-root]:min-w-0 [&_.mantine-Group-root]:max-w-full [&_.mantine-Stack-root]:min-w-0';
