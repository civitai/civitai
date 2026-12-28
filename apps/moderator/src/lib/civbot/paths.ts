export const CIVBOT_PATH = '/civbot';
export const CIVBOT_CAPABILITIES_PATH = '/civbot/capabilities';
export const CIVBOT_KNOWLEDGE_PATH = '/civbot/knowledge';
export const CIVBOT_PERSONAS_PATH = '/civbot/personas';
export const CIVBOT_TEST_PATH = '/civbot/test';

export const CIVBOT_TABS = [
  { path: CIVBOT_CAPABILITIES_PATH, label: 'Capabilities' },
  { path: CIVBOT_KNOWLEDGE_PATH, label: 'Knowledge' },
  { path: CIVBOT_PERSONAS_PATH, label: 'Personas' },
  { path: CIVBOT_TEST_PATH, label: 'Test chat' },
] as const;
