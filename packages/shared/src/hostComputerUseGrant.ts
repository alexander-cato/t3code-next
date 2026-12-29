import { HostComputerUseGrant } from "@t3tools/contracts/hostComputerUse";

import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Every process of this user can read and replace the grant file, other chats' agents included.
 * So it holds no bearer, and a changed file is refused: both derive from the secret the desktop app
 * hands only the server it launches. The bearer derives from the share's id alone, so it outlives a
 * change of windows. The desktop app checks each window itself, so an old list opens nothing.
 */
const derive = Effect.fnUntraced(function* (secret: string, purpose: string, payload: string) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, new TextEncoder().encode(secret));
  return yield* mac.sign(
    key,
    new TextEncoder().encode(`t3-host-computer-use:${purpose}:${payload}`),
  );
}, Effect.orDie);

const encodeGrant = Schema.encodeEffect(Schema.fromJsonString(HostComputerUseGrant));
const decodeGrant = Schema.decodeUnknownOption(Schema.fromJsonString(HostComputerUseGrant));

export const sealHostComputerUseGrant = Effect.fn("hostComputerUseGrant.seal")(function* (
  secret: string,
  grant: HostComputerUseGrant,
) {
  const payload = yield* encodeGrant(grant).pipe(Effect.orDie);
  return {
    text: `${Hex.encode(yield* derive(secret, "seal", payload))}\n${payload}`,
    token: Hex.encode(yield* derive(secret, "bearer", grant.shareId)),
  };
});

export const openHostComputerUseGrant = Effect.fn("hostComputerUseGrant.open")(function* (
  secret: string,
  text: string,
) {
  const split = text.indexOf("\n");
  const payload = text.slice(split + 1);
  const seal = new TextEncoder().encode(text.slice(0, Math.max(split, 0)));
  const expected = new TextEncoder().encode(Hex.encode(yield* derive(secret, "seal", payload)));
  if (!Mac.timingSafeEqual(expected, seal)) return Option.none();
  const grant = decodeGrant(payload);
  if (Option.isNone(grant)) return Option.none();
  return Option.some({
    grant: grant.value,
    token: Hex.encode(yield* derive(secret, "bearer", grant.value.shareId)),
  });
});
