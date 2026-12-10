import {
  API,
  type AnswerNeedRequest,
  type AnswerNeedResponse,
  type Approval,
  type Bot,
  type Chat,
  type CreateBotRequest,
  type CreateRoomRequest,
  type ErrorCode,
  type Machine,
  type MeResponse,
  type Message,
  type MessagesPage,
  type ResolveApprovalRequest,
  type RoomChat,
  type ScreenResponse,
  type SearchResponse,
  type SendMessageRequest,
  type SyncResponse,
  type UpdateBotRequest,
  type UpdateRoomRequest,
} from '@crew/shared';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: ErrorCode | 'NETWORK' | 'UNKNOWN';

  constructor(status: number, code: ErrorCode | 'NETWORK' | 'UNKNOWN', message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Skip triggering global 401 redirect (used by /api/login and /api/me probes) */
  skipUnauthorizedHook?: boolean;
  signal?: AbortSignal;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, skipUnauthorizedHook = false, signal } = opts;
  const headers: Record<string, string> = {};
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    headers,
    signal,
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiRequestError(0, 'NETWORK', '网络连接失败，请检查网络或服务状态');
  }

  if (res.status === 401) {
    if (!skipUnauthorizedHook) {
      unauthorizedHandler?.();
    }
    const errPayload = await parseErrorBody(res);
    throw new ApiRequestError(401, errPayload?.code ?? 'UNAUTHORIZED', errPayload?.message ?? '请先登录');
  }

  if (!res.ok) {
    const errPayload = await parseErrorBody(res);
    throw new ApiRequestError(
      res.status,
      errPayload?.code ?? 'UNKNOWN',
      errPayload?.message ?? `请求失败 (${res.status})`,
    );
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

async function parseErrorBody(res: Response): Promise<{ code: ErrorCode; message: string } | null> {
  try {
    const data = (await res.json()) as { error?: { code?: ErrorCode; message?: string } };
    if (data?.error && typeof data.error.message === 'string' && typeof data.error.code === 'string') {
      return { code: data.error.code, message: data.error.message };
    }
    return null;
  } catch {
    return null;
  }
}

export const api = {
  getMe(signal?: AbortSignal): Promise<MeResponse> {
    return request<MeResponse>(API.me, { skipUnauthorizedHook: true, signal });
  },

  login(token: string): Promise<void> {
    return request<void>(API.login, {
      method: 'POST',
      body: { token },
      skipUnauthorizedHook: true,
    });
  },

  logout(): Promise<void> {
    return request<void>(API.logout, { method: 'POST', skipUnauthorizedHook: true });
  },

  getMachines(signal?: AbortSignal): Promise<Machine[]> {
    return request<Machine[]>(API.machines, { signal });
  },

  getBots(signal?: AbortSignal): Promise<Bot[]> {
    return request<Bot[]>(API.bots, { signal });
  },

  createBot(req: CreateBotRequest): Promise<Bot> {
    return request<Bot>(API.bots, { method: 'POST', body: req });
  },

  updateBot(id: string, req: UpdateBotRequest): Promise<Bot> {
    return request<Bot>(API.bot(id), { method: 'PATCH', body: req });
  },

  startBot(id: string): Promise<Bot> {
    return request<Bot>(API.botStart(id), { method: 'POST' });
  },

  stopBot(id: string): Promise<Bot> {
    return request<Bot>(API.botStop(id), { method: 'POST' });
  },

  interruptBot(id: string): Promise<void> {
    return request<void>(API.botInterrupt(id), { method: 'POST' });
  },

  deleteBot(id: string): Promise<void> {
    return request<void>(API.bot(id), { method: 'DELETE' });
  },

  getBotScreen(id: string, lines = 200, signal?: AbortSignal): Promise<ScreenResponse> {
    const params = new URLSearchParams({ lines: String(lines) });
    return request<ScreenResponse>(`${API.botScreen(id)}?${params.toString()}`, { signal });
  },

  getChats(signal?: AbortSignal): Promise<Chat[]> {
    return request<Chat[]>(API.chats, { signal });
  },

  createRoom(req: CreateRoomRequest): Promise<RoomChat> {
    return request<RoomChat>(API.rooms, { method: 'POST', body: req });
  },

  updateRoom(id: string, req: UpdateRoomRequest): Promise<RoomChat> {
    return request<RoomChat>(API.room(id), { method: 'PATCH', body: req });
  },

  deleteRoom(id: string): Promise<void> {
    return request<void>(API.room(id), { method: 'DELETE' });
  },

  stopRoom(id: string): Promise<RoomChat> {
    return request<RoomChat>(API.roomStop(id), { method: 'POST' });
  },

  continueRoom(id: string): Promise<RoomChat> {
    return request<RoomChat>(API.roomContinue(id), { method: 'POST' });
  },

  discardRoomPending(id: string): Promise<RoomChat> {
    return request<RoomChat>(API.roomDiscardPending(id), { method: 'POST' });
  },

  answerNeed(chatId: string, messageId: string, req: AnswerNeedRequest): Promise<AnswerNeedResponse> {
    return request<AnswerNeedResponse>(API.needAnswer(chatId, messageId), {
      method: 'POST',
      body: req,
    });
  },

  getChatMessages(
    chatId: string,
    opts: { beforeSeq?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<MessagesPage> {
    const params = new URLSearchParams();
    if (opts.beforeSeq !== undefined) params.set('beforeSeq', String(opts.beforeSeq));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return request<MessagesPage>(`${API.chatMessages(chatId)}${qs ? `?${qs}` : ''}`, { signal });
  },

  syncChatMessages(chatId: string, afterRev: number, signal?: AbortSignal): Promise<SyncResponse> {
    const params = new URLSearchParams({ afterRev: String(afterRev) });
    return request<SyncResponse>(`${API.chatSync(chatId)}?${params.toString()}`, { signal });
  },

  sendMessage(chatId: string, req: SendMessageRequest): Promise<Message> {
    return request<Message>(API.chatMessages(chatId), { method: 'POST', body: req });
  },

  markChatRead(chatId: string, throughSeq: number): Promise<Chat> {
    return request<Chat>(API.chatRead(chatId), { method: 'POST', body: { throughSeq } });
  },

  getApprovals(signal?: AbortSignal): Promise<Approval[]> {
    return request<Approval[]>(API.approvals, { signal });
  },

  resolveApproval(id: string, req: ResolveApprovalRequest): Promise<Approval> {
    return request<Approval>(API.approval(id), { method: 'POST', body: req });
  },

  search(q: string, limit = 20, signal?: AbortSignal): Promise<SearchResponse> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return request<SearchResponse>(`${API.search}?${params.toString()}`, { signal });
  },
};
