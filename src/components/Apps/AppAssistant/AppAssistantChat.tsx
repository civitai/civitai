import type { FC, MutableRefObject, ReactNode, Ref } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Alert, Center, Loader } from '@mantine/core';
import type {
  BeforeSendDetail,
  ChatMcpServer,
  ChatRemoteRunner,
  ChatSubagents,
  ChatTool,
  ChatToolCallsMode,
  ChatToolGate,
  ChatToolResult,
  CivitaiChat,
  ReplyChangeDetail,
  ReplyResumeDetail,
} from '@civitai/components-chat/civitai-chat';
import {
  APP_ASSISTANT_CHAT_CONFIG,
  APP_ASSISTANT_EXAMPLES,
  APP_ASSISTANT_MCP,
  APP_ASSISTANT_PLACEHOLDER,
} from '~/components/Apps/AppAssistant/assistantChatConfig';
import {
  buildAssistantSystemPrompt,
  buildAssistantSystemPromptWithSubagents,
} from '~/components/Apps/AppAssistant/assistantInstructions';
import {
  listenBeforeSend,
  listenChatChange,
  listenReplyResume,
} from '~/components/Apps/AppAssistant/chatAdapter';
import type { AssistantTokenProvider } from '~/components/Apps/AppAssistant/assistantToken';
import { applyRemoteRunner } from '~/components/Apps/AppAssistant/remoteRunner';
import { appAssistantHoldsScopes } from '~/shared/constants/app-assistant.constants';
import classes from './AppAssistant.module.scss';

const ChatTag = 'civitai-chat' as unknown as FC<{
  ref: Ref<HTMLElement>;
  scope: string;
  'tool-calls'?: ChatToolCallsMode;
  className?: string;
  children?: ReactNode;
}>;

export interface AppAssistantChatProps {
  tokens: AssistantTokenProvider;
  tools: Record<string, ChatTool>;
  instructions: () => string;
  /** Connections are kept while each entry's `id` and `url` stay the same. */
  mcpServers: ChatMcpServer[];
  /** While set, nothing can be sent and the message box shows this. */
  holdReason?: string;
  beforeToolCall?: ChatToolGate;
  onToolResult?: (result: ChatToolResult) => void;
  /** Set to the chat element once it has started. */
  chatRef?: MutableRefObject<CivitaiChat | null>;
  /** Told before each message goes out; `queue()` keeps it waiting (see `listenBeforeSend`). */
  /** `edit`: the user edited their latest message (or the page asked it again), not a new one. */
  onBeforeSend?: (text: string, queue: BeforeSendDetail['queue'], edit: boolean) => void;
  /** Asked before the chat asks again for a failed reply (no `before-send`); true keeps it from asking. */
  onReplyResume?: (trigger: ReplyResumeDetail['trigger']) => boolean;
  onChatChange?: (chatId: string | null) => void;
  /**
   * Each `reply-change` (the open chat's latest reply: running, its words). Listened to from before
   * the chat starts, so the chat it opens on start is announced here too.
   */
  onReplyChange?: (reply: ReplyChangeDetail) => void;
  /** Read-only subagents, read once when the chat starts; unset keeps them off. */
  subagents?: ChatSubagents;
  /**
   * Replies run on App Assistant's server runner (`runner="remote"`), read once when the chat starts;
   * unset keeps them in the browser, exactly as before.
   */
  remoteRunner?: ChatRemoteRunner;
  /** Called once the chat has started (`chatRef` is set). */
  onReady?: () => void;
  /** The page's own content just above the message box (the chat's `composer-top` slot). */
  composerTop?: ReactNode;
  /** The page's own content after the last message, in the thread's scroll (`thread-end` slot). */
  threadEnd?: ReactNode;
}

export function AppAssistantChat({
  tokens,
  tools,
  instructions,
  mcpServers,
  holdReason,
  beforeToolCall,
  onToolResult,
  chatRef,
  onBeforeSend,
  onReplyResume,
  onChatChange,
  onReplyChange,
  subagents,
  remoteRunner,
  onReady,
  composerTop,
  threadEnd,
}: AppAssistantChatProps) {
  const ref = useRef<HTMLElement>(null);
  // The page's flags cannot change while it is open, so these are read once, at setup.
  const subagentsAtStart = useRef(subagents);
  const remoteRunnerAtStart = useRef(remoteRunner);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onReplyChangeRef = useRef(onReplyChange);
  onReplyChangeRef.current = onReplyChange;
  useEffect(() => {
    if (ready) onReadyRef.current?.();
  }, [ready]);

  useEffect(() => {
    let cancelled = false;
    let stopReplies: (() => void) | undefined;
    (async () => {
      // Client-only: the element and its SDK touch `customElements` and `window` at import.
      const [{ initialize }, { configureChat }] = await Promise.all([
        import('@civitai/sdk'),
        import('@civitai/components-chat/civitai-chat'),
        import('@civitai/components-chat/civitai-chat/define'),
      ]);
      // Page-wide: any other chat on this page would inherit these limits.
      configureChat(APP_ASSISTANT_CHAT_CONFIG);
      await customElements.whenDefined('civitai-chat');
      const app = await initialize({
        token: () => tokens.getToken(),
        refresh: () => tokens.getToken({ refresh: true }),
        requestGrants: (scopes) => appAssistantHoldsScopes(scopes),
      });
      if (cancelled || !ref.current) return;
      // Set after upgrade: a property assigned before would shadow the element's accessor.
      const el = ref.current as CivitaiChat;
      // Before `app`, which starts the chat: the chat it opens on start announces its latest reply
      // before this component is ready, and that is the only time it is told.
      const onReply = (event: Event) =>
        onReplyChangeRef.current?.((event as CustomEvent<ReplyChangeDetail>).detail);
      el.addEventListener('reply-change', onReply);
      stopReplies = () => el.removeEventListener('reply-change', onReply);
      el.mcp = APP_ASSISTANT_MCP;
      // Never assigned while off, so the chat runs replies in the browser exactly as without it. Set
      // before `app`, which starts the chat on the runner it names.
      applyRemoteRunner(el, remoteRunnerAtStart.current);
      const initialSubagents = subagentsAtStart.current;
      // Never assigned while off, so the chat runs exactly as it does without the feature.
      if (initialSubagents) el.subagents = initialSubagents;
      el.systemPrompt = initialSubagents
        ? buildAssistantSystemPromptWithSubagents
        : buildAssistantSystemPrompt;
      el.examples = APP_ASSISTANT_EXAMPLES;
      el.placeholder = APP_ASSISTANT_PLACEHOLDER;
      el.app = app;
      if (chatRef) chatRef.current = el;
      setReady(true);
    })().catch(() => {
      if (!cancelled) setError('The assistant could not start. Reload the page to try again.');
    });
    return () => {
      cancelled = true;
      stopReplies?.();
      if (chatRef) chatRef.current = null;
    };
  }, [tokens, chatRef]);

  useEffect(() => {
    if (!ready || !ref.current) return;
    const el = ref.current as CivitaiChat;
    el.tools = tools;
    el.instructions = instructions;
  }, [ready, tools, instructions]);

  useEffect(() => {
    if (!ready || !ref.current) return;
    (ref.current as CivitaiChat).mcpServers = mcpServers;
  }, [ready, mcpServers]);

  useEffect(() => {
    if (!ready || !ref.current) return;
    const el = ref.current as CivitaiChat;
    el.holdReason = holdReason;
    el.beforeToolCall = beforeToolCall;
  }, [ready, holdReason, beforeToolCall]);

  useEffect(() => {
    const el = ref.current;
    if (!ready || !el || !onToolResult) return;
    const listener = (event: Event) => onToolResult((event as CustomEvent<ChatToolResult>).detail);
    el.addEventListener('tool-result', listener);
    return () => el.removeEventListener('tool-result', listener);
  }, [ready, onToolResult]);

  useEffect(() => {
    const el = ref.current;
    if (!ready || !el || !onBeforeSend) return;
    return listenBeforeSend(el, onBeforeSend);
  }, [ready, onBeforeSend]);

  useEffect(() => {
    const el = ref.current;
    if (!ready || !el || !onReplyResume) return;
    return listenReplyResume(el, onReplyResume);
  }, [ready, onReplyResume]);

  useEffect(() => {
    const el = ref.current;
    if (!ready || !el || !onChatChange) return;
    // The chat it opened on start can be announced before this listens.
    const opened = (el as CivitaiChat).chatId;
    if (opened) onChatChange(opened);
    return listenChatChange(el, onChatChange, opened ?? undefined);
  }, [ready, onChatChange]);

  if (error)
    return (
      <Alert color="red" variant="light" m="md">
        {error}
      </Alert>
    );

  return (
    <div className="relative min-h-0 flex-1">
      {!ready && (
        <Center className="absolute inset-0">
          <Loader size="sm" />
        </Center>
      )}
      {/* `details`: each tool call stays in the thread as a row the viewer can open (input and result). */}
      <ChatTag ref={ref} scope="app-assistant" tool-calls="details" className={classes.chat}>
        {/* Light-DOM children the chat shows in its named slots; the page's styles apply to them. */}
        {composerTop ? <div slot="composer-top">{composerTop}</div> : null}
        {threadEnd ? <div slot="thread-end">{threadEnd}</div> : null}
      </ChatTag>
    </div>
  );
}
