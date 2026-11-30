import { createJsDebuggerEnvironmentAtoms } from "@t3tools/client-runtime/state/jsDebugger";

import { connectionAtomRuntime } from "../connection/runtime";

export const jsDebuggerEnvironment = createJsDebuggerEnvironmentAtoms(connectionAtomRuntime);
