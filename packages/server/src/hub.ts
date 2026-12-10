// SSE 订阅者管理：广播 ServerEvent，按登录会话断开（登出、token reset）。
import type { ServerEvent } from '@crew/shared';

export interface Subscriber {
  /** 登录会话的 hash；Bearer 认证时为 'bearer' */
  session: string;
  send(e: ServerEvent): void;
  close(): void;
}

export class Hub {
  private subs = new Set<Subscriber>();

  add(s: Subscriber): () => void {
    this.subs.add(s);
    return () => this.subs.delete(s);
  }

  emit(e: ServerEvent): void {
    for (const s of this.subs) {
      try {
        s.send(e);
      } catch {
        this.subs.delete(s);
        s.close();
      }
    }
  }

  closeSession(session: string): void {
    for (const s of [...this.subs]) {
      if (s.session === session) {
        this.subs.delete(s);
        s.close();
      }
    }
  }

  closeAll(): void {
    for (const s of [...this.subs]) s.close();
    this.subs.clear();
  }

  get size(): number {
    return this.subs.size;
  }
}
