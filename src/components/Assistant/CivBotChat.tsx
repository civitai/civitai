import type { FC, ReactNode, Ref } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Center, Loader, Stack, Text } from '@mantine/core';
import type { ChatToolCallsMode, CivitaiChat } from '@civitai/components-chat/civitai-chat';
import {
  AssistantTokenError,
  createAssistantTokenProvider,
} from '~/components/Apps/AppAssistant/assistantToken';
import {
  knowledgeInstructions,
  knowledgeTools,
  loadVoice,
  speakingAs,
} from '~/components/Assistant/knowledge';
import { usePageSuggestions } from '~/components/Assistant/suggestions';
import { useSiteTools } from '~/components/Assistant/webmcp';
import {
  CIVBOT_DAILY_BUZZ_CAP,
  CIVBOT_TOKEN_ROUTE,
  civBotHoldsScopes,
} from '~/shared/constants/civbot.constants';
import type { UserAssistantPersonality } from '~/server/schema/user.schema';
import classes from '~/components/Apps/AppAssistant/AppAssistant.module.scss';
import { isDev } from '~/env/other';

const ChatTag = 'civitai-chat' as unknown as FC<{
  ref: Ref<HTMLElement>;
  scope: string;
  layout?: string;
  placeholder?: string;
  'tool-calls'?: ChatToolCallsMode;
  className?: string;
  children?: ReactNode;
}>;

// App Assistant narrows these for its own page, and the chat's configuration is page-wide and never reset.
const CIVBOT_CHAT_CONFIG = {
  model: 'civitai/qwen3.8',
  models: [],
  modelsOnly: false,
  maxSteps: 10,
};

/** The documents apply per site; a local or preview host reads civitai.com's. */
function siteHost(): string {
  const host = window.location.hostname.replace(/^www\./, '');
  return /^civitai\.[a-z]+$/.test(host) ? host : 'civitai.com';
}

/**
 * CivBot: `<civitai-chat>` on the viewer's own token, answering from the knowledge registry as the
 * persona they chose, with whatever tools the page offers (`webmcp.ts`).
 */
export function CivBotChat({ personality }: { personality: UserAssistantPersonality }) {
  const ref = useRef<HTMLElement>(null);
  const tokens = useMemo(() => createAssistantTokenProvider({ route: CIVBOT_TOKEN_ROUTE }), []);
  const [state, setState] = useState<'checking' | 'off' | 'on' | 'failed'>('checking');
  const [ready, setReady] = useState(false);
  const site = useMemo(siteHost, []);
  const siteTools = useSiteTools();
  const pageSuggestions = usePageSuggestions();
  const [questions, setQuestions] = useState<string[]>([]);

  useEffect(() => {
    tokens.getToken().then(
      () => setState('on'),
      (error) =>
        setState(
          error instanceof AssistantTokenError && error.code === 'consent_required'
            ? 'off'
            : 'failed'
        )
    );
  }, [tokens]);

  useEffect(() => {
    if (state !== 'on') return;
    let cancelled = false;
    (async () => {
      // Client-only: the element and its SDK touch `customElements` and `window` at import.
      const [{ initialize }, { configureChat }, voice] = await Promise.all([
        import('@civitai/sdk'),
        import('@civitai/components-chat/civitai-chat'),
        loadVoice(personality, site),
        import('@civitai/components-chat/civitai-chat/define'),
      ]);
      configureChat({ ...CIVBOT_CHAT_CONFIG, name: voice.name });
      await customElements.whenDefined('civitai-chat');
      const app = await initialize({
        token: () => tokens.getToken(),
        refresh: () => tokens.getToken({ refresh: true }),
        requestGrants: (scopes) => civBotHoldsScopes(scopes),
      });
      if (cancelled || !ref.current) return;
      // Set after upgrade: a property assigned before would shadow the element's accessor.
      const el = ref.current as CivitaiChat;
      el.systemPrompt = (rules: string) => speakingAs(voice, rules);
      el.instructions = knowledgeInstructions(site);
      setQuestions(voice.questions);
      // Posting goes through the page's own editor (`start_post`), not the site MCP's post card.
      el.mcp = { site: false };
      el.app = app;
      setReady(true);
    })().catch(() => {
      if (!cancelled) setState('failed');
    });
    return () => {
      cancelled = true;
    };
  }, [state, tokens, personality, site]);

  useEffect(() => {
    if (!ready || !ref.current) return;
    (ref.current as CivitaiChat).examples = [
      ...pageSuggestions,
      ...questions.map((question) => ({ title: question, prompt: question })),
    ];
  }, [ready, pageSuggestions, questions]);

  useEffect(() => {
    if (!ready || !ref.current) return;
    (ref.current as CivitaiChat).tools = { ...siteTools, ...knowledgeTools(site) };
  }, [ready, siteTools, site]);

  if (state === 'failed')
    return (
      <Alert color="red" variant="light" m="md">
        CivBot could not start. Reload the page to try again.
      </Alert>
    );

  if (state === 'off')
    return (
      <Center h="100%" p="md">
        <Stack gap="sm" align="center">
          <Text ta="center" size="sm">
            CivBot answers questions about Civitai, helps you get around, and can make things for
            you. Replies use your free daily allowance; making things can spend up to{' '}
            {CIVBOT_DAILY_BUZZ_CAP.toLocaleString()} Buzz a day, which you can change under your
            connected apps.
          </Text>
          <Button
            onClick={() =>
              tokens.enable().then(
                () => setState('on'),
                () => setState('failed')
              )
            }
          >
            Turn on CivBot
          </Button>
        </Stack>
      </Center>
    );

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {!ready && (
        <Center className="absolute inset-0">
          <Loader size="sm" />
        </Center>
      )}
      <ChatTag
        ref={ref}
        scope="civbot"
        layout="compact"
        tool-calls={isDev ? 'details' : undefined}
        placeholder="Ask anything about Civitai, or for a picture, a video, a song…"
        className={classes.chat}
      />
    </div>
  );
}
