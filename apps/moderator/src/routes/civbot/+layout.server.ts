import type { LayoutServerLoad } from './$types';
import { childLinks } from '$lib/server/access';
import { CIVBOT_PATH } from '$lib/civbot/paths';

export const load: LayoutServerLoad = ({ locals }) => ({
  civbotTabs: childLinks(CIVBOT_PATH, locals.user).map((link) => ({
    label: link.label,
    href: link.path!,
  })),
});
