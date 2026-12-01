/** A Chrome DevTools Protocol client over Node's inspector WebSocket. */
export interface CdpConnection {
  readonly send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  readonly close: () => void;
}

export interface CdpConnectionHandlers {
  readonly onEvent: (method: string, params: unknown) => void;
  readonly onClose: () => void;
}

function protocolError(method: string, code?: number) {
  return new Error(`Inspector rejected ${method}${code === undefined ? "" : ` (${code})`}`);
}

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number };
}

export function openCdpConnection(
  url: string,
  handlers: CdpConnectionHandlers,
): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map<
      number,
      { readonly method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    let nextId = 1;
    let opened = false;

    const failPending = () => {
      for (const request of pending.values()) {
        request.reject(protocolError(request.method));
      }
      pending.clear();
    };

    socket.addEventListener("open", () => {
      opened = true;
      resolve({
        send: (method, params) =>
          new Promise((resolveSend, rejectSend) => {
            if (socket.readyState !== WebSocket.OPEN) {
              rejectSend(protocolError(method));
              return;
            }
            const id = nextId++;
            pending.set(id, { method, resolve: resolveSend, reject: rejectSend });
            socket.send(JSON.stringify({ id, method, params: params ?? {} }));
          }),
        close: () => socket.close(),
      });
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: CdpMessage;
      try {
        message = JSON.parse(event.data) as CdpMessage;
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) request.reject(protocolError(request.method, message.error.code));
        else request.resolve(message.result);
        return;
      }
      if (message.method) handlers.onEvent(message.method, message.params);
    });
    socket.addEventListener("close", () => {
      failPending();
      if (!opened) reject(new Error("Inspector connection closed before opening"));
      handlers.onClose();
    });
    socket.addEventListener("error", () => {
      if (!opened) reject(new Error("Inspector connection failed"));
    });
  });
}
