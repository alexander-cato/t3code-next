import { VirtualMachineError } from "@t3tools/contracts/virtualMachine";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

const isVirtualMachineError = Schema.is(VirtualMachineError);

/** Whether Lume answered Cua with a 401. The error's own `message` is written for agents. */
export const isLumeRefusedError = (error: unknown) =>
  isVirtualMachineError(error) && error.lumeRefused === true;

export const LUME_REFUSED_MESSAGE = msg(
  "Lume refused Cua's request, so CCode can't start or create macOS VMs. Newer Lume versions need a sign-in token that older Cua Spaces versions don't send. Update Cua Spaces on the computer that runs the VMs, which may fix it, then try again. Some copied or adopted VMs may still not start after the update.",
);
