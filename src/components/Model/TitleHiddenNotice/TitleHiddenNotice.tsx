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

/** `titleHidden` is the server's answer (`model.getById`): the neutral name was served on .red, where the viewer can turn on a mature level. .com serves it too, with the flag false. */
export function TitleHiddenNotice({
  titleHidden,
  signedIn,
  returnUrl,
}: {
  titleHidden: boolean | undefined;
  signedIn: boolean;
  returnUrl: string;
}) {
  if (!titleHidden) return null;
  return (
    <Alert variant="outline" color="blue" icon={<IconInfoCircle size={18} />} p="sm">
      {signedIn ? (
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
