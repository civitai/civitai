import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// The section's own path has no page; it opens on the first tab the moderator holds.
export const load: PageServerLoad = async ({ parent }) => {
  const { civbotTabs } = await parent();
  redirect(307, civbotTabs[0]?.href ?? '/');
};
