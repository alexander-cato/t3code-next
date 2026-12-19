// oxlint-disable effecttsgo/node-builtin-import -- The test creates files for the native enrollment reader.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { readConnectTlsEnrollment } from "./connectTlsEnrollment.ts";

it("selects an independently provisioned identity by environment ID and rejects ambiguous origins", async () => {
  await using cleanup = new AsyncDisposableStack();
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tls-enrollment-"));
  cleanup.defer(() => NodeFSP.rm(baseDir, { recursive: true, force: true }));
  const manifest = NodePath.join(baseDir, "connect-tls.json");
  const identity = {
    origin: "https://remote.example.test",
    environmentCert: NodePath.join(baseDir, "pinned.pem"),
    clientCert: NodePath.join(baseDir, "identity.pem"),
    clientKey: NodePath.join(baseDir, "identity.key"),
  };
  const write = (environments: object) =>
    NodeFSP.writeFile(manifest, JSON.stringify({ environments }), { mode: 0o600 });
  expect(await readConnectTlsEnrollment(baseDir, "dev")).toBeNull();
  await write({ dev: identity });
  expect(await readConnectTlsEnrollment(baseDir, "dev")).toEqual(identity);
  expect(await readConnectTlsEnrollment(baseDir, "unknown")).toBeNull();
  await write({ dev: identity, wrong: { ...identity, origin: `${identity.origin}:443/` } });
  await expect(readConnectTlsEnrollment(baseDir, "dev")).rejects.toThrow("Duplicate");
  await write({ dev: { ...identity, clientKey: "relative.key" } });
  await expect(readConnectTlsEnrollment(baseDir, "dev")).rejects.toThrow("Invalid");
});
