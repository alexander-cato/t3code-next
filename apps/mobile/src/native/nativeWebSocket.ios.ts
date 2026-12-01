import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { Connection, Sockets, type NativeModule } from "./nativeWebSocketConnection";

export { Connection, Sockets, type NativeModule } from "./nativeWebSocketConnection";

function layerFromModule(native: NativeModule): Layer.Layer<Socket.WebSocketConstructor> {
  return Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => new Sockets(native)),
        (sockets) => Effect.sync(() => sockets.dispose()),
      ),
      (sockets) => (url, options) => {
        if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
          throw new TypeError("WebSocket client options are not supported by the native WebSocket");
        }
        return new Connection(sockets, url, options);
      },
    ),
  );
}

const native = requireOptionalNativeModule<NativeModule>("T3WebSocket");

// A dev client built before this module shipped still has SocketRocket.
export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  native === null ? Socket.layerWebSocketConstructorGlobal : layerFromModule(native);
