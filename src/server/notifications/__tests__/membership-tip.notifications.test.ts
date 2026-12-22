import { describe, expect, it } from 'vitest';
import { DEFAULT_PUSH_TYPES } from '~/server/notifications/push.constants';
import {
  getNotificationMessage,
  notificationTypes,
  visibleNotificationSettingGroups,
} from '~/server/notifications/utils.notifications';

const TYPE = 'membership-tip';
const listed = (features: Parameters<typeof visibleNotificationSettingGroups>[0]) =>
  Object.values(visibleNotificationSettingGroups(features)).some((group) =>
    group.some((setting) => setting.type === TYPE)
  );

describe('membership-tip', () => {
  it('shows its settings row only to viewers with the membershipTips feature', () => {
    expect(listed({ membershipTips: true })).toBe(true);
    expect(listed({ membershipTips: false })).toBe(false);
    expect(listed({})).toBe(false);
  });

  it('can be turned off, and is not pushed by default', () => {
    expect(notificationTypes).toContain(TYPE);
    expect(DEFAULT_PUSH_TYPES).toContain('event-reminder');
    expect(DEFAULT_PUSH_TYPES).not.toContain(TYPE);
  });

  it("renders the notice's own message and link", () => {
    const details = { message: 'Pick up where you left off', url: '/generate' };
    expect(getNotificationMessage({ type: TYPE, details })).toEqual(details);
  });
});
