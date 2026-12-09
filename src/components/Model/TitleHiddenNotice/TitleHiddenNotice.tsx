import { Alert, Anchor, Badge } from '@mantine/core';
import { IconInfoCircle } from '@tabler/icons-react';
import Link from 'next/link';
import { CONTENT_SETTINGS_HREF } from '~/components/Apps/appHiddenByBrowsingLevel';
import { getLoginLink } from '~/utils/login-helpers';

export function TitleHiddenPill() {
  return (
    <Badge variant="light" color="gray" size="sm" className="shrink-0">
      Title hidden
    </Badge>
  );
}

/** What a viewer who cannot turn mature content on (civitai.com) is told. */
export const TITLE_HIDDEN_NO_REVEAL_TEXT = 'This model is mature, so its title is hidden here.';

export function TitleHiddenNotice({
  titleHidden,
  canReveal,
  signedIn,
  returnUrl,
}: {
  titleHidden: boolean | undefined;
  canReveal: boolean | undefined;
  signedIn: boolean;
  returnUrl: string;
}) {
  if (!titleHidden) return null;
  return (
    <Alert variant="outline" color="blue" icon={<IconInfoCircle size={18} />} p="sm">
      {!canReveal ? (
        TITLE_HIDDEN_NO_REVEAL_TEXT
      ) : signedIn ? (
        <>
          This model&apos;s title is hidden at your content level.{' '}
          <Anchor component={Link} href={CONTENT_SETTINGS_HREF} inherit>
            Turn on a mature level
          </Anchor>{' '}
          in your content settings to see it.
        </>
      ) : (
        <>
          This model&apos;s title is hidden.{' '}
          <Anchor
            component={Link}
            href={getLoginLink({ returnUrl, reason: 'view-content' })}
            inherit
          >
            Sign in
          </Anchor>{' '}
          and turn on a mature level to see it.
        </>
      )}
    </Alert>
  );
}
