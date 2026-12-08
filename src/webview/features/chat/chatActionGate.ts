export const CHAT_ACK_TIMEOUT_MS = 10_000;

/** 等待与操作类型及标识匹配的回执。轮次已受理后，继续等入队结果但不再计时。 */
export class ChatActionGate<Action extends { readonly kind: string; readonly id: string }> {
  private pending: Action | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  get busy(): boolean {
    return this.pending !== undefined;
  }

  start(action: Action, onTimeout: (action: Action) => void): boolean {
    if (this.pending) return false;
    this.pending = action;
    this.timer = setTimeout(() => {
      if (this.pending !== action) return;
      this.clear();
      onTimeout(action);
    }, CHAT_ACK_TIMEOUT_MS);
    return true;
  }

  confirm(kind: Action['kind'], id: string, complete: boolean): Action | undefined {
    const action = this.pending;
    if (!action || action.kind !== kind || action.id !== id) return;
    if (!complete && this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (complete) this.pending = undefined;
    return action;
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }
}
