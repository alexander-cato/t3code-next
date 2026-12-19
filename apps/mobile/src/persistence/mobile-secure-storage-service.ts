import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MobileSecureStorageOperation = Schema.Literals(["read", "write", "delete"]);

export class MobileSecureStorageError extends Schema.TaggedError<MobileSecureStorageError>()(
  "MobileSecureStorageError",
  {
    operation: MobileSecureStorageOperation,
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile secure storage operation ${this.operation} failed for key ${this.key}.`;
  }
}

export class MobileSecureStorage extends Context.Service<
  MobileSecureStorage,
  {
    readonly getItem: (key: string) => Effect.Effect<string | null, MobileSecureStorageError>;
    readonly setItem: (key: string, value: string) => Effect.Effect<void, MobileSecureStorageError>;
    readonly removeItem: (key: string) => Effect.Effect<void, MobileSecureStorageError>;
  }
>()("@t3tools/mobile/persistence/mobile-secure-storage-service/MobileSecureStorage") {}

/** The device store is passed in because expo-secure-store only loads on a device. */
export const make = (
  store: Pick<
    typeof import("expo-secure-store"),
    "getItemAsync" | "setItemAsync" | "deleteItemAsync"
  >,
) =>
  MobileSecureStorage.of({
    getItem: Effect.fn("MobileSecureStorage.getItem")((key) =>
      Effect.tryPromise({
        try: () => store.getItemAsync(key),
        catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
      }),
    ),
    setItem: Effect.fn("MobileSecureStorage.setItem")((key, value) =>
      Effect.tryPromise({
        try: () => store.setItemAsync(key, value),
        catch: (cause) => new MobileSecureStorageError({ operation: "write", key, cause }),
      }),
    ),
    removeItem: Effect.fn("MobileSecureStorage.removeItem")((key) =>
      Effect.tryPromise({
        try: () => store.deleteItemAsync(key),
        catch: (cause) => new MobileSecureStorageError({ operation: "delete", key, cause }),
      }),
    ),
  });
