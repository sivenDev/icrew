import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AnswerNeedRequest,
  AnswerNeedResponse,
  Approval,
  Bot,
  CreateBotRequest,
  CreateRoomRequest,
  ResolveApprovalRequest,
  RoomChat,
  UpdateBotRequest,
  UpdateRoomRequest,
} from '@crew/shared';
import { ApiRequestError, api, setUnauthorizedHandler } from '../lib/api.ts';
import { extractLoginFragmentToken } from '../lib/format.ts';
import { loadPagesForJump, type JumpLoadOutcome } from '../lib/jump.ts';
import { CrewSseClient, type ConnectionStatus } from '../lib/sse.ts';
import {
  applyMessagesPage,
  applyMessagesSync,
  applyNeedAnswerResponse,
  applyReconnectRecovery,
  applyServerEvent,
  createInitialStoreState,
  mergeEntityByVer,
  replaceApprovalsSnapshot,
  upsertMessageInWindow,
  type ChatMessagesState,
  type CrewStoreState,
} from '../lib/store.ts';

export type AuthStatus = 'checking' | 'unauthenticated' | 'authenticated';

export interface LocalPendingSend {
  clientId: string;
  chatId: string;
  text: string;
  createdAt: string;
  status: 'sending' | 'network_failed';
  error?: string;
}

interface CrewContextValue {
  authStatus: AuthStatus;
  authError: string | null;
  connectionStatus: ConnectionStatus;
  store: CrewStoreState;
  activeChatId: string | null;
  setActiveChatId: (chatId: string | null) => void;
  pendingSendsByChat: Record<string, LocalPendingSend[]>;
  loginWithToken: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  recheckAuth: () => Promise<void>;
  loadChatInitial: (chatId: string) => Promise<void>;
  loadChatOlder: (chatId: string) => Promise<void>;
  loadChatForJump: (opts: {
    chatId: string;
    messageId: string;
    seq: number;
    isCancelled: () => boolean;
    signal?: AbortSignal;
  }) => Promise<JumpLoadOutcome>;
  sendMessage: (chatId: string, text: string) => Promise<void>;
  retryNetworkSend: (chatId: string, clientId: string) => Promise<void>;
  dismissNetworkSend: (chatId: string, clientId: string) => void;
  markRead: (chatId: string, throughSeq: number) => Promise<void>;
  refreshApprovals: () => Promise<void>;
  resolveApproval: (approvalId: string, req: ResolveApprovalRequest) => Promise<Approval>;
  refreshMachines: () => Promise<void>;
  createBot: (req: CreateBotRequest) => Promise<Bot>;
  updateBot: (id: string, req: UpdateBotRequest) => Promise<Bot>;
  startBot: (id: string) => Promise<Bot>;
  stopBot: (id: string) => Promise<Bot>;
  interruptBot: (id: string) => Promise<void>;
  deleteBot: (id: string) => Promise<void>;
  createRoom: (req: CreateRoomRequest) => Promise<RoomChat>;
  updateRoom: (id: string, req: UpdateRoomRequest) => Promise<RoomChat>;
  deleteRoom: (id: string) => Promise<void>;
  stopRoom: (id: string) => Promise<RoomChat>;
  continueRoom: (id: string) => Promise<RoomChat>;
  discardRoomPending: (id: string) => Promise<RoomChat>;
  answerNeed: (chatId: string, messageId: string, req: AnswerNeedRequest) => Promise<AnswerNeedResponse>;
}

const CrewContext = createContext<CrewContextValue | null>(null);

export function CrewProvider({ children }: { children: ReactNode }) {
  const [authStatus, setAuthStatus] = useState<AuthStatus>('checking');
  const [authError, setAuthError] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');
  const [store, setStore] = useState<CrewStoreState>(() => createInitialStoreState());
  const [activeChatId, setActiveChatIdState] = useState<string | null>(null);
  const [pendingSendsByChat, setPendingSendsByChat] = useState<Record<string, LocalPendingSend[]>>({});

  const storeRef = useRef(store);
  storeRef.current = store;

  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;

  const pendingSendsRef = useRef(pendingSendsByChat);
  pendingSendsRef.current = pendingSendsByChat;

  const sseRef = useRef<CrewSseClient | null>(null);
  const inFlightInitialRef = useRef<Map<string, Promise<ChatMessagesState | undefined>>>(new Map());
  const loadingOlderRef = useRef<Set<string>>(new Set());
  const lastReadSentRef = useRef<Record<string, number>>({});

  const setActiveChatId = useCallback((chatId: string | null) => {
    activeChatIdRef.current = chatId;
    setActiveChatIdState(chatId);
  }, []);

  const handleUnauthorized = useCallback(() => {
    sseRef.current?.stop();
    sseRef.current = null;
    setAuthStatus('unauthenticated');
    setConnectionStatus('disconnected');
    setStore(createInitialStoreState());
    setPendingSendsByChat({});
    setActiveChatId(null);
    lastReadSentRef.current = {};
  }, [setActiveChatId]);

  useEffect(() => {
    setUnauthorizedHandler(handleUnauthorized);
    return () => setUnauthorizedHandler(null);
  }, [handleUnauthorized]);

  const checkAuthAndBootstrap = useCallback(async () => {
    setAuthStatus('checking');
    setAuthError(null);

    const fragmentToken = extractLoginFragmentToken(window.location.pathname, window.location.hash);
    if (fragmentToken) {
      try {
        await api.login(fragmentToken);
        // Clear fragment & /login path after successful auto-login
        window.history.replaceState(null, '', '/');
        setAuthStatus('authenticated');
        return;
      } catch (err) {
        // Always strip token from URL even on failure so it never lingers
        window.history.replaceState(null, '', '/login');
        const msg = err instanceof ApiRequestError ? err.message : '自动登录失败，请手动粘贴 token';
        setAuthError(msg);
        setAuthStatus('unauthenticated');
        return;
      }
    }

    try {
      await api.getMe();
      if (window.location.pathname === '/login') {
        window.history.replaceState(null, '', '/');
      }
      setAuthStatus('authenticated');
    } catch (err) {
      if (err instanceof ApiRequestError && err.status !== 401) {
        setAuthError(err.message);
      }
      setAuthStatus('unauthenticated');
    }
  }, []);

  useEffect(() => {
    void checkAuthAndBootstrap();
  }, [checkAuthAndBootstrap]);

  // Connect / disconnect SSE based on authStatus
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      sseRef.current?.stop();
      sseRef.current = null;
      return;
    }

    const client = new CrewSseClient({
      onStatusChange: (status) => setConnectionStatus(status),
      onHello: async (drainBuffer) => {
        const currentChatId = activeChatIdRef.current;
        const currentChatMsgs = currentChatId ? storeRef.current.messagesByChat[currentChatId] : undefined;
        const shouldSyncActiveChat = Boolean(currentChatId && currentChatMsgs?.loaded);

        const [bots, chats, approvals, machines, activeSync] = await Promise.all([
          api.getBots(),
          api.getChats(),
          api.getApprovals(),
          api.getMachines(),
          shouldSyncActiveChat && currentChatId && currentChatMsgs
            ? api.syncChatMessages(currentChatId, currentChatMsgs.syncRev)
            : Promise.resolve(null),
        ]);

        const buffered = drainBuffer();
        setStore((prev) =>
          applyReconnectRecovery(
            prev,
            {
              bots,
              chats,
              approvals,
              machines,
              activeChatId: currentChatId,
              activeChatSync:
                activeSync && currentChatId ? { chatId: currentChatId, sync: activeSync } : undefined,
            },
            buffered,
          ),
        );
      },
      onEvent: (event) => {
        setStore((prev) => applyServerEvent(prev, event));
      },
      onUnauthorized: () => {
        handleUnauthorized();
      },
    });

    sseRef.current = client;
    client.start();

    return () => {
      client.stop();
      if (sseRef.current === client) {
        sseRef.current = null;
      }
    };
  }, [authStatus, handleUnauthorized]);

  const loginWithToken = useCallback(async (token: string) => {
    setAuthError(null);
    await api.login(token.trim());
    if (window.location.pathname === '/login' || window.location.hash) {
      window.history.replaceState(null, '', '/');
    }
    setAuthStatus('authenticated');
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      handleUnauthorized();
    }
  }, [handleUnauthorized]);

  const loadChatInitial = useCallback(async (chatId: string) => {
    if (storeRef.current.messagesByChat[chatId]?.loaded) return;
    if (inFlightInitialRef.current.has(chatId)) {
      await inFlightInitialRef.current.get(chatId);
      return;
    }

    const task = (async (): Promise<ChatMessagesState | undefined> => {
      const page = await api.getChatMessages(chatId, { limit: 50 });
      let latest = applyMessagesPage(storeRef.current.messagesByChat[chatId], page, 'initial');
      setStore((prev) => ({
        ...prev,
        messagesByChat: {
          ...prev.messagesByChat,
          [chatId]: applyMessagesPage(prev.messagesByChat[chatId], page, 'initial'),
        },
      }));
      // W2: catch up any SSE message.upsert that arrived after server snapshotted page
      // and before `loaded` flipped to true
      try {
        const sync = await api.syncChatMessages(chatId, page.rev);
        latest = applyMessagesSync(latest, sync);
        setStore((prev) => {
          const current = prev.messagesByChat[chatId];
          if (!current || !current.loaded) return prev;
          return {
            ...prev,
            messagesByChat: {
              ...prev.messagesByChat,
              [chatId]: applyMessagesSync(current, sync),
            },
          };
        });
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) throw err;
        // Non-fatal: page is already rendered and SSE / next reconnect sync will converge
      }
      return latest;
    })();

    inFlightInitialRef.current.set(chatId, task);
    try {
      await task;
    } finally {
      if (inFlightInitialRef.current.get(chatId) === task) {
        inFlightInitialRef.current.delete(chatId);
      }
    }
  }, []);

  const loadChatOlder = useCallback(async (chatId: string) => {
    const current = storeRef.current.messagesByChat[chatId];
    if (!current || !current.hasMore || current.minLoadedSeq === null) return;
    if (loadingOlderRef.current.has(chatId) || inFlightInitialRef.current.has(chatId)) return;
    loadingOlderRef.current.add(chatId);
    try {
      const page = await api.getChatMessages(chatId, {
        beforeSeq: current.minLoadedSeq,
        limit: 50,
      });
      setStore((prev) => ({
        ...prev,
        messagesByChat: {
          ...prev.messagesByChat,
          [chatId]: applyMessagesPage(prev.messagesByChat[chatId], page, 'prepend'),
        },
      }));
    } finally {
      loadingOlderRef.current.delete(chatId);
    }
  }, []);

  const loadChatForJump = useCallback(
    async (opts: {
      chatId: string;
      messageId: string;
      seq: number;
      isCancelled: () => boolean;
      signal?: AbortSignal;
    }): Promise<JumpLoadOutcome> => {
      const { chatId, messageId, seq, isCancelled, signal } = opts;

      // Wait for any in-flight initial load of this chat so we never race concurrently with loadChatInitial
      let awaitedState: ChatMessagesState | undefined;
      const inFlight = inFlightInitialRef.current.get(chatId);
      if (inFlight) {
        try {
          awaitedState = await inFlight;
        } catch {
          // Ignore error from previous load; proceed to check state / retry below
        }
      }
      if (isCancelled() || signal?.aborted) {
        return { status: 'cancelled' };
      }

      let outcome: JumpLoadOutcome = { status: 'cancelled' };
      let latestState: ChatMessagesState | undefined =
        storeRef.current.messagesByChat[chatId]?.loaded
          ? storeRef.current.messagesByChat[chatId]
          : awaitedState;

      const task = (async (): Promise<ChatMessagesState | undefined> => {
        const chat = storeRef.current.chats[chatId];
        outcome = await loadPagesForJump({
          chatId,
          messageId,
          seq,
          chatLastSeq: chat?.lastSeq,
          getCurrentState: () => {
            const cur = storeRef.current.messagesByChat[chatId];
            return cur?.loaded ? cur : latestState;
          },
          isCancelled,
          signal,
          fetchPage: (pageOpts, sig) => api.getChatMessages(chatId, pageOpts, sig),
          syncAfter: (afterRev, sig) => api.syncChatMessages(chatId, afterRev, sig),
          applyPage: (page, mode) => {
            latestState = applyMessagesPage(latestState, page, mode);
            setStore((prev) => ({
              ...prev,
              messagesByChat: {
                ...prev.messagesByChat,
                [chatId]: applyMessagesPage(prev.messagesByChat[chatId], page, mode),
              },
            }));
          },
          applySync: (sync) => {
            latestState = applyMessagesSync(latestState, sync);
            setStore((prev) => {
              const cur = prev.messagesByChat[chatId];
              if (!cur || !cur.loaded) return prev;
              return {
                ...prev,
                messagesByChat: {
                  ...prev.messagesByChat,
                  [chatId]: applyMessagesSync(cur, sync),
                },
              };
            });
          },
        });
        return latestState;
      })();

      inFlightInitialRef.current.set(chatId, task);
      try {
        await task;
      } finally {
        if (inFlightInitialRef.current.get(chatId) === task) {
          inFlightInitialRef.current.delete(chatId);
        }
      }
      return outcome;
    },
    [],
  );

  const dispatchSend = useCallback(async (chatId: string, text: string, clientId: string) => {
    try {
      const msg = await api.sendMessage(chatId, { text, clientId });
      setPendingSendsByChat((prev) => {
        const list = prev[chatId];
        if (!list) return prev;
        const filtered = list.filter((item) => item.clientId !== clientId);
        return { ...prev, [chatId]: filtered };
      });
      setStore((prev) => {
        const existing = prev.messagesByChat[chatId];
        if (!existing || !existing.loaded) return prev;
        const nextChat = upsertMessageInWindow(existing, msg);
        if (nextChat === existing) return prev;
        return {
          ...prev,
          messagesByChat: { ...prev.messagesByChat, [chatId]: nextChat },
        };
      });
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        return;
      }
      const message = err instanceof Error ? err.message : '发送失败';
      setPendingSendsByChat((prev) => {
        const list = prev[chatId] ?? [];
        return {
          ...prev,
          [chatId]: list.map((item) =>
            item.clientId === clientId
              ? { ...item, status: 'network_failed', error: message }
              : item,
          ),
        };
      });
    }
  }, []);

  const sendMessage = useCallback(
    async (chatId: string, text: string) => {
      const clientId = crypto.randomUUID();
      const entry: LocalPendingSend = {
        clientId,
        chatId,
        text,
        createdAt: new Date().toISOString(),
        status: 'sending',
      };
      setPendingSendsByChat((prev) => ({
        ...prev,
        [chatId]: [...(prev[chatId] ?? []), entry],
      }));
      await dispatchSend(chatId, text, clientId);
    },
    [dispatchSend],
  );

  const retryNetworkSend = useCallback(
    async (chatId: string, clientId: string) => {
      // W3: read text synchronously from ref instead of inside React setState updater
      const found = pendingSendsRef.current[chatId]?.find((item) => item.clientId === clientId);
      if (!found) return;

      setPendingSendsByChat((prev) => {
        const list = prev[chatId] ?? [];
        return {
          ...prev,
          [chatId]: list.map((item) =>
            item.clientId === clientId ? { ...item, status: 'sending', error: undefined } : item,
          ),
        };
      });
      // Reuse exact same clientId for idempotent retry after network failure
      await dispatchSend(chatId, found.text, clientId);
    },
    [dispatchSend],
  );

  const dismissNetworkSend = useCallback((chatId: string, clientId: string) => {
    setPendingSendsByChat((prev) => {
      const list = prev[chatId];
      if (!list) return prev;
      return { ...prev, [chatId]: list.filter((item) => item.clientId !== clientId) };
    });
  }, []);

  const markRead = useCallback(async (chatId: string, throughSeq: number) => {
    const chat = storeRef.current.chats[chatId];
    const lastSent = lastReadSentRef.current[chatId] ?? 0;
    if (throughSeq <= 0) return;
    if (chat && throughSeq <= chat.readThroughSeq) return;
    if (throughSeq <= lastSent) return;

    lastReadSentRef.current[chatId] = throughSeq;
    try {
      const updated = await api.markChatRead(chatId, throughSeq);
      setStore((prev) => ({
        ...prev,
        chats: mergeEntityByVer(prev.chats, updated.id, updated),
      }));
    } catch {
      // Allow future attempts if read receipt fails
      if (lastReadSentRef.current[chatId] === throughSeq) {
        lastReadSentRef.current[chatId] = chat?.readThroughSeq ?? 0;
      }
    }
  }, []);

  const refreshApprovals = useCallback(async () => {
    const list = await api.getApprovals();
    setStore((prev) => ({
      ...prev,
      approvals: replaceApprovalsSnapshot(list),
    }));
  }, []);

  const resolveApproval = useCallback(
    async (approvalId: string, req: ResolveApprovalRequest): Promise<Approval> => {
      try {
        const updated = await api.resolveApproval(approvalId, req);
        setStore((prev) => ({
          ...prev,
          approvals: mergeEntityByVer(prev.approvals, updated.id, updated),
        }));
        return updated;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 409 && err.code === 'APPROVAL_STALE') {
          void refreshApprovals();
        }
        throw err;
      }
    },
    [refreshApprovals],
  );

  const refreshMachines = useCallback(async () => {
    const machines = await api.getMachines();
    setStore((prev) => {
      const next = { ...prev.machines };
      for (const m of machines) {
        const existing = next[m.name];
        if (!existing || m.ver > existing.ver) {
          next[m.name] = m;
        }
      }
      return { ...prev, machines: next };
    });
  }, []);

  const createBot = useCallback(async (req: CreateBotRequest): Promise<Bot> => {
    const bot = await api.createBot(req);
    setStore((prev) => ({
      ...prev,
      bots: mergeEntityByVer(prev.bots, bot.id, bot),
    }));
    // Ensure chat list contains the new DM right away even if SSE lags slightly
    try {
      const chats = await api.getChats();
      setStore((prev) => {
        let nextChats = prev.chats;
        for (const c of chats) {
          nextChats = mergeEntityByVer(nextChats, c.id, c);
        }
        return nextChats === prev.chats ? prev : { ...prev, chats: nextChats };
      });
    } catch {
      // SSE chat.upsert will also deliver it
    }
    return bot;
  }, []);

  const updateBot = useCallback(async (id: string, req: UpdateBotRequest): Promise<Bot> => {
    const bot = await api.updateBot(id, req);
    setStore((prev) => ({
      ...prev,
      bots: mergeEntityByVer(prev.bots, bot.id, bot),
    }));
    return bot;
  }, []);

  const startBot = useCallback(async (id: string): Promise<Bot> => {
    const bot = await api.startBot(id);
    setStore((prev) => ({
      ...prev,
      bots: mergeEntityByVer(prev.bots, bot.id, bot),
    }));
    return bot;
  }, []);

  const stopBot = useCallback(async (id: string): Promise<Bot> => {
    const bot = await api.stopBot(id);
    setStore((prev) => ({
      ...prev,
      bots: mergeEntityByVer(prev.bots, bot.id, bot),
    }));
    return bot;
  }, []);

  const interruptBot = useCallback(async (id: string): Promise<void> => {
    await api.interruptBot(id);
  }, []);

  const deleteBot = useCallback(
    async (id: string): Promise<void> => {
      await api.deleteBot(id);
      const dmId = `dm-${id}`;
      setStore((prev) => {
        let next = applyServerEvent(prev, { type: 'bot.removed', botId: id });
        next = applyServerEvent(next, { type: 'chat.removed', chatId: dmId });
        return next;
      });
      if (activeChatIdRef.current === dmId) {
        setActiveChatId(null);
      }
    },
    [setActiveChatId],
  );

  const createRoom = useCallback(async (req: CreateRoomRequest): Promise<RoomChat> => {
    const room = await api.createRoom(req);
    setStore((prev) => ({
      ...prev,
      chats: mergeEntityByVer(prev.chats, room.id, room),
    }));
    return room;
  }, []);

  const updateRoom = useCallback(async (id: string, req: UpdateRoomRequest): Promise<RoomChat> => {
    const room = await api.updateRoom(id, req);
    setStore((prev) => ({
      ...prev,
      chats: mergeEntityByVer(prev.chats, room.id, room),
    }));
    return room;
  }, []);

  const deleteRoom = useCallback(
    async (id: string): Promise<void> => {
      await api.deleteRoom(id);
      setStore((prev) => applyServerEvent(prev, { type: 'chat.removed', chatId: id }));
      if (activeChatIdRef.current === id) {
        setActiveChatId(null);
      }
    },
    [setActiveChatId],
  );

  const stopRoom = useCallback(async (id: string): Promise<RoomChat> => {
    const room = await api.stopRoom(id);
    setStore((prev) => ({
      ...prev,
      chats: mergeEntityByVer(prev.chats, room.id, room),
    }));
    return room;
  }, []);

  const continueRoom = useCallback(async (id: string): Promise<RoomChat> => {
    const room = await api.continueRoom(id);
    setStore((prev) => ({
      ...prev,
      chats: mergeEntityByVer(prev.chats, room.id, room),
    }));
    return room;
  }, []);

  const discardRoomPending = useCallback(async (id: string): Promise<RoomChat> => {
    const room = await api.discardRoomPending(id);
    setStore((prev) => ({
      ...prev,
      chats: mergeEntityByVer(prev.chats, room.id, room),
    }));
    return room;
  }, []);

  const answerNeed = useCallback(
    async (chatId: string, messageId: string, req: AnswerNeedRequest): Promise<AnswerNeedResponse> => {
      try {
        const res = await api.answerNeed(chatId, messageId, req);
        setStore((prev) => applyNeedAnswerResponse(prev, chatId, res));
        return res;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 409 && err.code === 'APPROVAL_STALE') {
          // Refresh this chat's messages so the answered need card updates immediately
          const current = storeRef.current.messagesByChat[chatId];
          if (current?.loaded) {
            void api
              .syncChatMessages(chatId, current.syncRev)
              .then((sync) => {
                setStore((prev) => {
                  const cur = prev.messagesByChat[chatId];
                  if (!cur || !cur.loaded) return prev;
                  return {
                    ...prev,
                    messagesByChat: {
                      ...prev.messagesByChat,
                      [chatId]: applyMessagesSync(cur, sync),
                    },
                  };
                });
              })
              .catch(() => {});
          }
        }
        throw err;
      }
    },
    [],
  );

  const value = useMemo<CrewContextValue>(
    () => ({
      authStatus,
      authError,
      connectionStatus,
      store,
      activeChatId,
      setActiveChatId,
      pendingSendsByChat,
      loginWithToken,
      logout,
      recheckAuth: checkAuthAndBootstrap,
      loadChatInitial,
      loadChatOlder,
      loadChatForJump,
      sendMessage,
      retryNetworkSend,
      dismissNetworkSend,
      markRead,
      refreshApprovals,
      resolveApproval,
      refreshMachines,
      createBot,
      updateBot,
      startBot,
      stopBot,
      interruptBot,
      deleteBot,
      createRoom,
      updateRoom,
      deleteRoom,
      stopRoom,
      continueRoom,
      discardRoomPending,
      answerNeed,
    }),
    [
      authStatus,
      authError,
      connectionStatus,
      store,
      activeChatId,
      setActiveChatId,
      pendingSendsByChat,
      loginWithToken,
      logout,
      checkAuthAndBootstrap,
      loadChatInitial,
      loadChatOlder,
      loadChatForJump,
      sendMessage,
      retryNetworkSend,
      dismissNetworkSend,
      markRead,
      refreshApprovals,
      resolveApproval,
      refreshMachines,
      createBot,
      updateBot,
      startBot,
      stopBot,
      interruptBot,
      deleteBot,
      createRoom,
      updateRoom,
      deleteRoom,
      stopRoom,
      continueRoom,
      discardRoomPending,
      answerNeed,
    ],
  );

  return <CrewContext.Provider value={value}>{children}</CrewContext.Provider>;
}

export function useCrew(): CrewContextValue {
  const ctx = useContext(CrewContext);
  if (!ctx) {
    throw new Error('useCrew must be used within CrewProvider');
  }
  return ctx;
}
