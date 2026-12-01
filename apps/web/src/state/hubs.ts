import { createHubEnvironmentAtoms } from "@t3tools/client-runtime/state/hubs";
import { connectionAtomRuntime } from "../connection/runtime";

export const hubEnvironment = createHubEnvironmentAtoms(connectionAtomRuntime);
