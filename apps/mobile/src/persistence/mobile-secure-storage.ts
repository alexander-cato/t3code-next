import * as Layer from "effect/Layer";
import * as SecureStore from "expo-secure-store";

import { make, MobileSecureStorage } from "./mobile-secure-storage-service";

export { MobileSecureStorage, MobileSecureStorageError } from "./mobile-secure-storage-service";

export const layer = Layer.succeed(MobileSecureStorage, make(SecureStore));
