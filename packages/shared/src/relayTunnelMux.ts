// oxlint-disable effecttsgo/node-builtin-import -- Binary stream multiplexing requires Node Duplex streams and Buffers.
// oxlint-disable effecttsgo/global-timers -- Socket timeout shims rely on standard timer handles bound to stream lifecycle.
import * as NodeStream from "node:stream";

const HEADER_BYTES = 9;
const MAX_DATA_CHUNK_BYTES = 32 * 1024;
const MAX_INCOMING_FRAME_PAYLOAD_BYTES = 64 * 1024;
const INITIAL_WINDOW_BYTES = 256 * 1024;
const WINDOW_UPDATE_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_MAX_CONCURRENT_STREAMS = 256;

const FRAME_OPEN = 0x01;
const FRAME_DATA = 0x02;
const FRAME_WINDOW_UPDATE = 0x03;
const FRAME_FIN = 0x04;
const FRAME_RST = 0x05;
const FRAME_PING = 0x06;
const FRAME_PONG = 0x07;
const FRAME_READY = 0x08;

export interface RelayTunnelReadyInfo {
  readonly hostname: string;
  readonly tunnelId: string;
}

export interface RelayTunnelWebSocketLike {
  readonly readyState: number;
  send(data: Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off?(event: string, listener: (...args: ReadonlyArray<unknown>) => void): unknown;
}

const WS_OPEN_STATE = 1;

function encodeFrame(type: number, streamId: number, valueOrLen: number, payload?: Buffer): Buffer {
  const payloadLength = payload?.byteLength ?? 0;
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payloadLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(streamId >>> 0, 1);
  frame.writeUInt32BE((payload ? payloadLength : valueOrLen) >>> 0, 5);
  if (payload && payloadLength > 0) {
    payload.copy(frame, HEADER_BYTES);
  }
  return frame;
}

function toBuffer(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part))) {
    return Buffer.concat(raw);
  }
  return null;
}

export class RelayTunnelStream extends NodeStream.Duplex {
  readonly streamId: number;
  readonly remoteAddress = "127.0.0.1";
  readonly remotePort = 0;
  readonly localAddress = "127.0.0.1";
  readonly localPort = 0;
  readonly connecting = false;

  private readonly mux: RelayTunnelMux;
  private sendWindow = INITIAL_WINDOW_BYTES;
  private receiveRemaining = INITIAL_WINDOW_BYTES;
  private unackedConsumed = 0;
  private heldBytes = 0;
  private readingPaused = false;
  private readonly incomingQueue: Array<Buffer> = [];
  private pendingWrite: {
    readonly buffer: Buffer;
    offset: number;
    readonly callback: (error?: Error | null) => void;
  } | null = null;
  private localFinSent = false;
  private remoteFinReceived = false;
  private streamClosed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(mux: RelayTunnelMux, streamId: number) {
    super({
      allowHalfOpen: true,
      readableHighWaterMark: 64 * 1024,
      writableHighWaterMark: 64 * 1024,
    });
    this.mux = mux;
    this.streamId = streamId;
  }

  setTimeout(timeoutMs: number, callback?: () => void): this {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (callback) {
      this.once("timeout", callback);
    }
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        this.emit("timeout");
      }, timeoutMs);
      this.idleTimer.unref?.();
    }
    return this;
  }

  setNoDelay(_noDelay = true): this {
    return this;
  }

  setKeepAlive(_enable = false, _initialDelay = 0): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  destroySoon(): void {
    this.end();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private maybeComplete(): void {
    if (this.localFinSent && this.remoteFinReceived && !this.streamClosed) {
      this.streamClosed = true;
      this.clearIdleTimer();
      this.mux._removeStream(this.streamId);
    }
  }

  private emitWindowUpdateIfNeeded(): void {
    if (this.streamClosed || this.remoteFinReceived) return;
    if (this.unackedConsumed >= WINDOW_UPDATE_THRESHOLD_BYTES) {
      const credit = this.unackedConsumed;
      this.unackedConsumed = 0;
      this.receiveRemaining += credit;
      this.mux._sendControl(FRAME_WINDOW_UPDATE, this.streamId, credit);
    }
  }

  private pushIncomingChunk(chunk: Buffer): boolean {
    const wantsMore = this.push(chunk);
    if (wantsMore) {
      this.unackedConsumed += chunk.byteLength;
      this.emitWindowUpdateIfNeeded();
    } else {
      this.readingPaused = true;
      this.heldBytes += chunk.byteLength;
    }
    return wantsMore;
  }

  /** @internal */
  _receiveData(payload: Buffer): void {
    if (this.streamClosed || this.remoteFinReceived) {
      return;
    }
    if (payload.byteLength > this.receiveRemaining) {
      this.destroy(new Error(`Tunnel stream ${this.streamId} exceeded receive flow window`));
      return;
    }
    this.receiveRemaining -= payload.byteLength;
    if (payload.byteLength === 0) {
      return;
    }
    if (this.readingPaused || this.incomingQueue.length > 0) {
      this.incomingQueue.push(payload);
      return;
    }
    this.pushIncomingChunk(payload);
  }

  /** @internal */
  _receiveFin(): void {
    if (this.streamClosed || this.remoteFinReceived) {
      return;
    }
    this.remoteFinReceived = true;
    if (this.incomingQueue.length === 0) {
      this.push(null);
      this.maybeComplete();
    }
  }

  /** @internal */
  _receiveWindowUpdate(credit: number): void {
    if (this.streamClosed || this.localFinSent || credit <= 0) {
      return;
    }
    this.sendWindow += credit;
    this.flushPendingWrite();
  }

  /** @internal */
  _receiveRst(reason = "Tunnel stream reset by peer"): void {
    if (this.streamClosed) return;
    this.streamClosed = true;
    this.clearIdleTimer();
    const error = new Error(reason);
    if (this.pendingWrite) {
      const pending = this.pendingWrite;
      this.pendingWrite = null;
      pending.callback(error);
    }
    this.destroy(error);
  }

  override _read(_size: number): void {
    if (this.streamClosed) return;
    this.readingPaused = false;
    if (this.heldBytes > 0) {
      this.unackedConsumed += this.heldBytes;
      this.heldBytes = 0;
    }
    while (!this.readingPaused && this.incomingQueue.length > 0) {
      const next = this.incomingQueue.shift()!;
      this.pushIncomingChunk(next);
    }
    this.emitWindowUpdateIfNeeded();
    if (this.remoteFinReceived && this.incomingQueue.length === 0 && !this.readableEnded) {
      this.push(null);
      this.maybeComplete();
    }
  }

  private flushPendingWrite(): void {
    const pending = this.pendingWrite;
    if (!pending) return;

    while (pending.offset < pending.buffer.byteLength && this.sendWindow > 0) {
      if (!this.mux.isOpen) {
        this.pendingWrite = null;
        pending.callback(new Error("Tunnel WebSocket is not open"));
        return;
      }
      const remaining = pending.buffer.byteLength - pending.offset;
      const chunkLen = Math.min(remaining, MAX_DATA_CHUNK_BYTES, this.sendWindow);
      const slice = pending.buffer.subarray(pending.offset, pending.offset + chunkLen);
      pending.offset += chunkLen;
      this.sendWindow -= chunkLen;
      this.mux._sendData(this.streamId, slice);
      if (this.pendingWrite !== pending) return;
    }

    if (pending.offset >= pending.buffer.byteLength) {
      this.pendingWrite = null;
      pending.callback(null);
    }
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.streamClosed || this.localFinSent) {
      callback(new Error("Cannot write to closed tunnel stream"));
      return;
    }
    if (!this.mux.isOpen) {
      callback(new Error("Tunnel WebSocket is not open"));
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (buffer.byteLength === 0) {
      callback(null);
      return;
    }
    this.pendingWrite = { buffer, offset: 0, callback };
    this.flushPendingWrite();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.streamClosed && !this.localFinSent) {
      this.localFinSent = true;
      this.mux._sendControl(FRAME_FIN, this.streamId, 0);
      this.maybeComplete();
    }
    callback(null);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.clearIdleTimer();
    const shouldSendRst = !this.streamClosed && (!this.localFinSent || !this.remoteFinReceived);
    this.streamClosed = true;
    this.incomingQueue.length = 0;
    if (this.pendingWrite) {
      const pending = this.pendingWrite;
      this.pendingWrite = null;
      pending.callback(error ?? new Error("Tunnel stream destroyed"));
    }
    this.mux._removeStream(this.streamId);
    if (shouldSendRst) {
      this.mux._sendControl(FRAME_RST, this.streamId, 0);
    }
    callback(error);
  }
}

export interface RelayTunnelMuxOptions {
  readonly role: "server" | "agent";
  readonly maxConcurrentStreams?: number;
  readonly onStream?: (stream: RelayTunnelStream) => void;
  readonly onReady?: (info: RelayTunnelReadyInfo) => void;
  readonly onPong?: () => void;
  readonly onClose?: (error?: Error) => void;
}

export class RelayTunnelMux {
  private readonly ws: RelayTunnelWebSocketLike;
  private readonly role: "server" | "agent";
  private readonly maxConcurrentStreams: number;
  private readonly streams = new Map<number, RelayTunnelStream>();
  private readonly onStream: ((stream: RelayTunnelStream) => void) | undefined;
  private readonly onReady: ((info: RelayTunnelReadyInfo) => void) | undefined;
  private readonly onPong: (() => void) | undefined;
  private readonly onClose: ((error?: Error) => void) | undefined;
  private nextStreamId: number;
  private closed = false;

  constructor(ws: RelayTunnelWebSocketLike, options: RelayTunnelMuxOptions) {
    this.ws = ws;
    this.role = options.role;
    this.maxConcurrentStreams = options.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
    this.onStream = options.onStream;
    this.onReady = options.onReady;
    this.onPong = options.onPong;
    this.onClose = options.onClose;
    this.nextStreamId = options.role === "server" ? 1 : 2;

    ws.on("message", (raw) => this.handleMessage(raw));
    ws.on("close", () => this.handleTransportClose());
    ws.on("error", (error) => this.handleTransportClose(error));
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WS_OPEN_STATE;
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  sendReady(info: RelayTunnelReadyInfo): void {
    const payload = Buffer.from(JSON.stringify(info), "utf8");
    this._sendRaw(encodeFrame(FRAME_READY, 0, payload.byteLength, payload));
  }

  ping(): void {
    this._sendControl(FRAME_PING, 0, 0);
  }

  openStream(): RelayTunnelStream | null {
    if (!this.isOpen) return null;
    if (this.streams.size >= this.maxConcurrentStreams) {
      return null;
    }
    const streamId = this.nextStreamId;
    this.nextStreamId = (this.nextStreamId + 2) >>> 0;
    if (this.nextStreamId === 0) {
      this.nextStreamId = this.role === "server" ? 1 : 2;
    }
    if (this.streams.has(streamId)) {
      return null;
    }
    const stream = new RelayTunnelStream(this, streamId);
    this.streams.set(streamId, stream);
    this._sendControl(FRAME_OPEN, streamId, 0);
    return stream;
  }

  close(code = 1000, reason = "Closing tunnel"): void {
    if (this.closed) return;
    this.handleTransportClose();
    try {
      if (this.ws.readyState === WS_OPEN_STATE) {
        this.ws.close(code, reason);
      } else {
        this.ws.terminate?.();
      }
    } catch {
      this.ws.terminate?.();
    }
  }

  /** @internal */
  _sendControl(type: number, streamId: number, value: number): void {
    if (!this.isOpen) return;
    this._sendRaw(encodeFrame(type, streamId, value));
  }

  /** @internal */
  _sendData(streamId: number, payload: Buffer): void {
    if (!this.isOpen) return;
    this._sendRaw(encodeFrame(FRAME_DATA, streamId, payload.byteLength, payload));
  }

  /** @internal */
  _removeStream(streamId: number): void {
    this.streams.delete(streamId);
  }

  private _sendRaw(frame: Buffer): void {
    if (!this.isOpen) return;
    try {
      this.ws.send(frame);
    } catch (error) {
      this.handleTransportClose(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleTransportClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.streams.values()];
    this.streams.clear();
    const reason = error?.message ?? "Tunnel WebSocket closed";
    for (const stream of active) {
      stream._receiveRst(reason);
    }
    this.onClose?.(error);
  }

  private handleMessage(raw: unknown): void {
    if (this.closed) return;
    const frame = toBuffer(raw);
    if (!frame || frame.byteLength < HEADER_BYTES) {
      return;
    }
    const type = frame.readUInt8(0);
    const streamId = frame.readUInt32BE(1);
    const valueOrLen = frame.readUInt32BE(5);
    const payload = frame.subarray(HEADER_BYTES);

    switch (type) {
      case FRAME_OPEN: {
        if (streamId === 0 || this.streams.has(streamId)) {
          this._sendControl(FRAME_RST, streamId, 0);
          return;
        }
        if (this.streams.size >= this.maxConcurrentStreams || !this.onStream) {
          this._sendControl(FRAME_RST, streamId, 0);
          return;
        }
        const stream = new RelayTunnelStream(this, streamId);
        this.streams.set(streamId, stream);
        this.onStream(stream);
        return;
      }
      case FRAME_DATA: {
        if (valueOrLen > MAX_INCOMING_FRAME_PAYLOAD_BYTES || payload.byteLength !== valueOrLen) {
          this.streams.get(streamId)?._receiveRst("Invalid tunnel data frame");
          this._sendControl(FRAME_RST, streamId, 0);
          return;
        }
        this.streams.get(streamId)?._receiveData(payload);
        return;
      }
      case FRAME_WINDOW_UPDATE: {
        this.streams.get(streamId)?._receiveWindowUpdate(valueOrLen);
        return;
      }
      case FRAME_FIN: {
        this.streams.get(streamId)?._receiveFin();
        return;
      }
      case FRAME_RST: {
        this.streams.get(streamId)?._receiveRst();
        return;
      }
      case FRAME_PING: {
        this._sendControl(FRAME_PONG, 0, valueOrLen);
        return;
      }
      case FRAME_PONG: {
        this.onPong?.();
        return;
      }
      case FRAME_READY: {
        if (
          payload.byteLength !== valueOrLen ||
          payload.byteLength > MAX_INCOMING_FRAME_PAYLOAD_BYTES
        ) {
          return;
        }
        try {
          const parsed: unknown = JSON.parse(payload.toString("utf8"));
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "hostname" in parsed &&
            typeof parsed.hostname === "string" &&
            "tunnelId" in parsed &&
            typeof parsed.tunnelId === "string"
          ) {
            this.onReady?.({ hostname: parsed.hostname, tunnelId: parsed.tunnelId });
          }
        } catch {
          // Ignore malformed ready frames.
        }
        return;
      }
      default:
        return;
    }
  }
}
