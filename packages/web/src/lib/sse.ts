import { API, ServerEvent } from '@crew/shared';
import { ApiRequestError, api } from './api.ts';

export type ConnectionStatus = 'connecting' | 'syncing' | 'connected' | 'reconnecting' | 'disconnected';

export interface SseClientCallbacks {
  onStatusChange: (status: ConnectionStatus) => void;
  /**
   * Called on `hello`. The SSE client buffers all subsequent events until the returned
   * Promise resolves, then delivers the buffered events via `flush` inside `onHello`!
   */
  onHello: (getAndClearBuffer: () => ServerEvent[]) => Promise<void>;
  /** Called for live events when not buffering during hello recovery. */
  onEvent: (event: ServerEvent) => void;
  /** Called when `/api/me` confirms 401 after SSE error. */
  onUnauthorized: () => void;
}

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;

/**
 * Manages the `/api/events` EventSource connection:
 * - Listens ONLY to default `message` frames (`data` = ServerEvent JSON)
 * - On `hello`: starts buffering subsequent events, awaits `onHello` HTTP recovery,
 *   then flushes buffered events in exact arrival order (design 8.3)
 * - On error: probes `/api/me`; if 401 closes EventSource & invokes `onUnauthorized`,
 *   otherwise closes and schedules exponential backoff reconnect
 */
export class CrewSseClient {
  private es: EventSource | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private buffering = false;
  private buffer: ServerEvent[] = [];
  private generation = 0;
  private probingError = false;
  private readonly callbacks: SseClientCallbacks;

  constructor(callbacks: SseClientCallbacks) {
    this.callbacks = callbacks;
  }

  start(): void {
    this.closed = false;
    this.attempt = 0;
    this.connect('connecting');
  }

  stop(): void {
    this.closed = true;
    this.generation++;
    this.buffering = false;
    this.buffer = [];
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.callbacks.onStatusChange('disconnected');
  }

  private connect(initialStatus: ConnectionStatus): void {
    if (this.closed) return;
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.probingError = false;
    const gen = ++this.generation;
    this.buffering = false;
    this.buffer = [];
    this.callbacks.onStatusChange(initialStatus);

    const es = new EventSource(API.events, { withCredentials: true });
    this.es = es;

    es.onmessage = (msgEvent) => {
      if (this.closed || gen !== this.generation) return;
      let parsed: ServerEvent;
      try {
        const raw: unknown = JSON.parse(msgEvent.data as string);
        const res = ServerEvent.safeParse(raw);
        if (!res.success) return;
        parsed = res.data;
      } catch {
        return;
      }

      if (parsed.type === 'hello') {
        this.attempt = 0;
        this.buffering = true;
        this.buffer = [];
        this.callbacks.onStatusChange('syncing');

        void this.callbacks
          .onHello(() => {
            const drained = this.buffer;
            this.buffer = [];
            this.buffering = false;
            return drained;
          })
          .then(() => {
            if (this.closed || gen !== this.generation) return;
            // Safety: if callback did not drain buffer, drain now
            if (this.buffering) {
              const leftover = this.buffer;
              this.buffer = [];
              this.buffering = false;
              for (const ev of leftover) {
                this.callbacks.onEvent(ev);
              }
            }
            this.callbacks.onStatusChange('connected');
          })
          .catch((err) => {
            if (this.closed || gen !== this.generation) return;
            if (err instanceof ApiRequestError && err.status === 401) {
              this.stop();
              this.callbacks.onUnauthorized();
              return;
            }
            // Recovery HTTP failed; close and schedule reconnect to retry cleanly
            this.scheduleReconnect();
          });
        return;
      }

      if (this.buffering) {
        this.buffer.push(parsed);
      } else {
        this.callbacks.onEvent(parsed);
      }
    };

    es.onerror = () => {
      if (this.closed || gen !== this.generation || this.probingError) return;
      this.probingError = true;
      // Close immediately so the browser doesn't auto-retry behind our back while we probe /api/me
      es.close();
      if (this.es === es) {
        this.es = null;
      }
      void this.handleErrorProbe(gen);
    };
  }

  private async handleErrorProbe(gen: number): Promise<void> {
    if (this.closed || gen !== this.generation) return;
    this.callbacks.onStatusChange('reconnecting');
    try {
      await api.getMe();
      if (this.closed || gen !== this.generation) return;
      this.scheduleReconnect();
    } catch (err) {
      if (this.closed || gen !== this.generation) return;
      if (err instanceof ApiRequestError && err.status === 401) {
        this.stop();
        this.callbacks.onUnauthorized();
        return;
      }
      // Network or 5xx error during /api/me probe -> retry with backoff
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    const expDelay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** this.attempt);
    const jitter = Math.floor(Math.random() * 400);
    this.attempt = Math.min(this.attempt + 1, 6);
    this.callbacks.onStatusChange('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect('reconnecting');
    }, expDelay + jitter);
  }
}
