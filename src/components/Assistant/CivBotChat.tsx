import type { FC, ReactNode, Ref } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/router';
import { Alert, Badge, Button, Center, Group, Loader, Stack, Text } from '@mantine/core';
import type {
  ChatTool,
  ChatToolCallsMode,
  CivitaiChat,
} from '@civitai/components-chat/civitai-chat';
import {
  CIVBOT_CAPABILITIES,
  CIVBOT_CAPABILITIES_WITH_TOOLS,
  CIVBOT_CAPABILITY_LABELS,
  CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS,
  CIVBOT_MCP_ROUTE,
  CIVBOT_TOOLS,
  civBotOffInstructions,
  civBotSiteInstructions,
  civBotToolDecision,
  type CivBotCapability,
  type CivBotToolName,
} from '@civitai/shared/civbot';
import {
  AssistantTokenError,
  createAssistantTokenProvider,
} from '~/components/Apps/AppAssistant/assistantToken';
import {
  knowledgeInstructions,
  knowledgeTools,
  loadVoice,
  relatedQuestions,
  speakingAs,
} from '~/components/Assistant/knowledge';
import { CIVBOT_CHAT_MODEL } from '@civitai/shared/civbot-knowledge';
import { CivBotDisclosure } from '~/components/Assistant/CivBotDisclosure';
import { usePageSuggestions } from '~/components/Assistant/suggestions';
import { siteToolDecision, useSiteTools } from '~/components/Assistant/webmcp';
import {
  CIVBOT_DAILY_BUZZ_CAP,
  CIVBOT_TOKEN_ROUTE,
  civBotHoldsScopes,
} from '~/shared/constants/civbot.constants';
import type { UserAssistantPersonality } from '~/server/schema/user.schema';
import classes from '~/components/Apps/AppAssistant/AppAssistant.module.scss';
import { isDev } from '~/env/other';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';

const ALL_OFF = Object.fromEntries(CIVBOT_CAPABILITIES.map((key) => [key, false])) as Record<
  CivBotCapability,
  boolean
>;
const ALL_ON = Object.fromEntries(CIVBOT_CAPABILITIES.map((key) => [key, true])) as Record<
  CivBotCapability,
  boolean
>;

/** The page's tools CivBot may use with these capabilities on. */
function allowedTools(
  tools: Record<string, ChatTool>,
  capabilities: Record<CivBotCapability, boolean>
) {
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => {
      const capability = CIVBOT_TOOLS[name as CivBotToolName];
      return !capability || capabilities[capability];
    })
  );
}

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
  model: CIVBOT_CHAT_MODEL,
  models: [],
  modelsOnly: false,
  maxSteps: 10,
};

/** The documents apply per site; a local or preview host reads civitai.com's. */
function siteHost(): string {
  const host = window.location.hostname.replace(/^www\./, '');
  return /^civitai\.[a-z]+$/.test(host) ? host : 'civitai.com';
}

/** What the page says it is about, for a search of the help documents. */
function pageSubject(): string {
  const title = document.title.replace(/\s*\|?\s*Civitai\s*\|?\s*/gi, ' ').trim();
  const description =
    document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content ?? '';
  return `${title}\n${description}`.trim().slice(0, 300);
}

/**
 * CivBot: `<civitai-chat>` on the viewer's own token, answering from the knowledge registry as the
 * persona they chose, with whatever tools the page offers (`webmcp.ts`).
 */
export function CivBotChat({ personality }: { personality: UserAssistantPersonality }) {
  const ref = useRef<HTMLElement>(null);
  const tokens = useMemo(() => createAssistantTokenProvider({ route: CIVBOT_TOKEN_ROUTE }), []);
  const [state, setState] = useState<'checking' | 'off' | 'on' | 'failed' | 'disabled'>('checking');
  const currentUser = useCurrentUser();
  const isModerator = !!currentUser?.isModerator;
  const username = currentUser?.username;
  // Refetched while the chat is open, so a switch a moderator flips reaches open chats within minutes.
  const settingsQuery = trpc.system.getCivBotSettings.useQuery(undefined, {
    refetchInterval: 60_000,
    retry: 1,
  });
  const settings = settingsQuery.data;
  // Moderators keep every capability so they can test one before users get it; while the switches are
  // loading or unreadable, users get none.
  const capabilities = isModerator ? ALL_ON : settings?.capabilities ?? ALL_OFF;
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const closed = (!isModerator && settings?.enabled === false) || settings?.available === false;
  const [ready, setReady] = useState(false);
  const site = useMemo(siteHost, []);
  const siteTools = useSiteTools();
  const pageSuggestions = usePageSuggestions();
  const [questions, setQuestions] = useState<string[]>([]);
  const page = useRouter().asPath.split(/[?#]/)[0];
  const pageHasSuggestions = pageSuggestions.length > 0;
  const [related, setRelated] = useState<{ page: string; questions: string[] }>();

  useEffect(() => {
    tokens.getToken().then(
      () => setState('on'),
      (error) =>
        setState(
          error instanceof AssistantTokenError && error.code === 'consent_required'
            ? 'off'
            : error instanceof AssistantTokenError && error.code === 'civbot_off'
            ? 'disabled'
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
      configureChat({
        ...CIVBOT_CHAT_CONFIG,
        name: voice.name,
        orchestrationMcpUrl: new URL(CIVBOT_MCP_ROUTE, window.location.origin).toString(),
      });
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
      // Read on every call, so a switch turned off reaches a chat that is already open.
      el.beforeToolCall = (name, input, { reply }) => {
        const decision = civBotToolDecision(name, input, capabilitiesRef.current);
        return 'refuse' in decision ? decision : siteToolDecision(name, input, { reply });
      };
      setQuestions(voice.questions);
      // Posting goes through the page's own editor (`start_post`), not the site MCP's post card.
      el.mcp = {
        site: false,
        orchestration: { exclude: [...CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS] },
      };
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
    if (state !== 'on') return;
    if (pageHasSuggestions) return setRelated({ page, questions: [] });
    const leaving = new AbortController();
    // After the route's own effects, which is when its title and description are in the document.
    const reading = setTimeout(() => {
      const subject = pageSubject();
      (subject ? relatedQuestions(subject, site, leaving.signal) : Promise.resolve([])).then(
        (found) => {
          if (!leaving.signal.aborted) setRelated({ page, questions: found });
        }
      );
    });
    return () => {
      clearTimeout(reading);
      leaving.abort();
    };
  }, [state, page, pageHasSuggestions, site]);

  useEffect(() => {
    if (!ready || !ref.current || related?.page !== page) return;
    const asked = [...new Set([...related.questions, ...questions])];
    (ref.current as CivitaiChat).examples = [
      ...pageSuggestions,
      ...asked.map((question) => ({ title: question, prompt: question })),
    ];
  }, [ready, pageSuggestions, questions, related, page]);

  const userCapabilities = settings?.capabilities ?? ALL_OFF;
  useEffect(() => {
    if (!ready || !ref.current) return;
    const el = ref.current as CivitaiChat;
    el.tools = { ...allowedTools(siteTools, capabilities), ...knowledgeTools(site) };
    el.instructions = [
      knowledgeInstructions(site),
      civBotSiteInstructions(username),
      civBotOffInstructions(capabilities),
    ]
      .filter(Boolean)
      .join('\n\n');
  }, [ready, siteTools, site, capabilities, username]);

  if (state === 'disabled' || closed)
    return (
      <Center h="100%" p="md">
        <Text ta="center" size="sm">
          CivBot is off right now. Please try again later.
        </Text>
      </Center>
    );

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
      {CIVBOT_CAPABILITIES_WITH_TOOLS.length > 0 && (
        <Group gap={4} px="xs" py={4} aria-label="What CivBot can do">
          {CIVBOT_CAPABILITIES_WITH_TOOLS.map((capability) => {
            const on = userCapabilities[capability];
            return (
              <Badge
                key={capability}
                size="xs"
                variant="light"
                color={on ? 'green' : isModerator ? 'yellow' : 'gray'}
              >
                {CIVBOT_CAPABILITY_LABELS[capability]}:{' '}
                {on ? 'on' : isModerator ? 'off for users' : 'off'}
              </Badge>
            );
          })}
        </Group>
      )}
      <CivBotDisclosure chatRef={ref} />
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
