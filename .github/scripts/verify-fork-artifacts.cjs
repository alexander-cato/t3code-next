const { createHash } = require("node:crypto");
const {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} = require("node:fs");
const { join } = require("node:path");

const REPOSITORY = "alexander-cato/t3code-next";
const WORKFLOW = ".github/workflows/fork-nightly-desktop.yml";
const APP_ID = "com.alexandercato.t3code.fork";
const SHA = /^[a-f0-9]{40}$/;
const VERSION = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const NOTES = "release-notes.md";

/** The name scripts/build-cli-archive.ts writes and the installers request. */
const linuxArchiveName = (version) => `t3-${version}-linux-x64.tar.gz`;
// Installers read SHA256SUMS, so a build without the archive does not offer one.
const checksumFiles = (payload, version) =>
  Object.hasOwn(payload, linuxArchiveName(version))
    ? ["SHA256SUMS", "SHA256SUMS.txt"]
    : ["SHA256SUMS.txt"];

async function digest(path, algorithm = "sha256", encoding = "hex") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

function readSmallFile(directory, name) {
  const path = join(directory, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 100_000) {
    throw new Error(`Invalid release metadata file: ${name}.`);
  }
  return readFileSync(path, "utf8");
}

function readManifest(raw, version) {
  if (!VERSION.test(version)) throw new Error("Expected a nightly version.");
  const prefix = `T3-Code-Fork-${version}-arm64`;
  const required = [`${prefix}.dmg`, `${prefix}.zip`];
  const manifest = raw.replaceAll("\r\n", "\n");
  const match =
    /^version: ([^\n]+)\nfiles:\n((?:  - url: [^\n]+\n    sha512: [A-Za-z0-9+/]{86}==\n    size: \d+\n){2})path: ([^\n]+)\nsha512: ([A-Za-z0-9+/]{86}==)\nreleaseDate: [^\n]+\n?$/.exec(
      manifest,
    );
  if (match?.[1] !== version) throw new Error("Unexpected updater manifest format or version.");
  const entries = [
    ...match[2].matchAll(/^  - url: (.+)\n    sha512: (.+)\n    size: (\d+)$/gm),
  ].map(([, name, sha512, size]) => ({ name, sha512, size: Number(size) }));
  if (
    new Set(entries.map(({ name }) => name)).size !== 2 ||
    entries.some(
      ({ name, size }) => !required.includes(name) || !Number.isSafeInteger(size) || size <= 0,
    )
  ) {
    throw new Error("Expected exactly the arm64 DMG and ZIP in the updater manifest.");
  }
  const zip = entries.find(({ name }) => name.endsWith(".zip"));
  if (match[3] !== zip.name || match[4] !== zip.sha512) {
    throw new Error("Updater's default path and hash must identify the verified ZIP.");
  }
  return entries;
}

async function hashAssets(directory, files) {
  return Object.fromEntries(
    await Promise.all(
      files.map(async (name) => {
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid release asset: ${name}.`);
        return [name, { sha256: await digest(path), size: stat.size }];
      }),
    ),
  );
}

async function verifyPayload(directory, version) {
  const entries = readManifest(readSmallFile(directory, "nightly-mac.yml"), version);
  for (const { name, sha512, size } of entries) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.size !== size ||
      (await digest(path, "sha512", "base64")) !== sha512
    ) {
      throw new Error(`Updater hash or size mismatch: ${name}.`);
    }
  }
  const linuxArchive = linuxArchiveName(version);
  return [
    "nightly-mac.yml",
    ...(existsSync(join(directory, linuxArchive)) ? [linuxArchive] : []),
    ...entries.map(({ name }) => name),
    ...readdirSync(directory).filter((name) =>
      entries.some((entry) => name === `${entry.name}.blockmap`),
    ),
  ].sort();
}

function verifyNotes(notes, { source, previousRef }) {
  const base = `https://github.com/${REPOSITORY}`;
  if (
    !notes.includes(`[Source](${base}/tree/${source})\n`) ||
    (previousRef && !notes.includes(`](${base}/compare/${previousRef}...${source})\n`)) ||
    // Promotion checks candidates built by earlier commits, so label wording is not matched.
    // Accept the grouped notes format (a fixed `##` section heading followed by plain
    // bullets), the older bold-bullet format, or an explicit empty summary.
    !(
      /^## (?:New|Fixes|Performance|Other)\n\n- /m.test(notes) ||
      /^(?:- \*\*|No user-facing )/m.test(notes)
    )
  ) {
    throw new Error(
      "Release notes must include highlights or an explicit empty summary and link the pinned source and baseline.",
    );
  }
}

function validateReceipt(receipt) {
  const {
    repository,
    workflow,
    source,
    version,
    runId,
    runAttempt,
    previousTag,
    previousRef,
    checks,
  } = receipt;
  if (
    repository !== REPOSITORY ||
    workflow !== WORKFLOW ||
    !SHA.test(source) ||
    !VERSION.test(version) ||
    !/^[1-9]\d*$/.test(runId) ||
    !/^[1-9]\d*$/.test(runAttempt) ||
    (previousTag !== null &&
      (typeof previousTag !== "string" ||
        !VERSION.test(previousTag.slice(1)) ||
        !previousTag.startsWith("v"))) ||
    (previousRef !== null && !SHA.test(previousRef)) ||
    (previousTag === null) !== (previousRef === null) ||
    receipt.appId !== APP_ID ||
    receipt.platform !== "darwin" ||
    receipt.arch !== "arm64" ||
    checks?.signedDmg !== "passed" ||
    checks?.signedZip !== "passed"
  ) {
    throw new Error("Invalid build provenance or missing signed startup checks.");
  }
}

function renderChecksums(assets) {
  return Object.entries(assets)
    .map(([name, { sha256 }]) => `${sha256}  ${name}\n`)
    .join("");
}

async function prepareCandidate(directory, build) {
  const receipt = {
    repository: REPOSITORY,
    workflow: WORKFLOW,
    appId: APP_ID,
    platform: "darwin",
    arch: "arm64",
    ...build,
    checks: { signedDmg: "passed", signedZip: "passed" },
  };
  validateReceipt(receipt);
  verifyNotes(readSmallFile(directory, NOTES), receipt);
  const files = await verifyPayload(directory, receipt.version);
  const assets = await hashAssets(directory, files);
  const checksums = checksumFiles(assets, receipt.version);
  for (const name of checksums) writeFileSync(join(directory, name), renderChecksums(assets));
  receipt.assets = { ...assets, ...(await hashAssets(directory, checksums)) };
  receipt.notes = await digest(join(directory, NOTES));
  writeFileSync(join(directory, "source.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  return [...files, ...checksums, "source.json", NOTES];
}

async function checkCandidate(directory, { runId, runAttempt }) {
  const receipt = JSON.parse(readSmallFile(directory, "source.json"));
  validateReceipt(receipt);
  if (receipt.runId !== runId || receipt.runAttempt !== runAttempt) {
    throw new Error("Provenance identifies a different workflow run or attempt.");
  }
  const files = await verifyPayload(directory, receipt.version);
  const payload = await hashAssets(directory, files);
  const checksums = checksumFiles(payload, receipt.version);
  if (checksums.some((name) => readSmallFile(directory, name) !== renderChecksums(payload))) {
    throw new Error("Release checksum list mismatch.");
  }
  const assets = {
    ...payload,
    ...(await hashAssets(directory, [...checksums, "source.json"])),
  };
  const { "source.json": _provenance, ...attestedAssets } = assets;
  if (
    Object.keys(receipt.assets || {}).length !== Object.keys(attestedAssets).length ||
    Object.entries(attestedAssets).some(
      ([name, { sha256, size }]) =>
        receipt.assets[name]?.sha256 !== sha256 || receipt.assets[name]?.size !== size,
    ) ||
    readdirSync(directory).length !== Object.keys(assets).length + 1
  ) {
    throw new Error("Candidate assets differ from the attested inventory.");
  }
  const notes = readSmallFile(directory, NOTES);
  verifyNotes(notes, receipt);
  if ((await digest(join(directory, NOTES))) !== receipt.notes) {
    throw new Error("Release notes differ from the attested notes.");
  }
  return { receipt, assets, notes };
}

if (require.main === module) {
  const [directory] = process.argv.slice(2);
  prepareCandidate(directory, {
    source: process.env.SOURCE_SHA,
    version: process.env.VERSION,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    previousTag: process.env.PREVIOUS_TAG || null,
    previousRef: process.env.PREVIOUS_REF || null,
  })
    .then((files) => console.log(files.join("\n")))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
module.exports = {
  REPOSITORY,
  WORKFLOW,
  VERSION,
  linuxArchiveName,
  verifyNotes,
  readManifest,
  prepareCandidate,
  checkCandidate,
};
