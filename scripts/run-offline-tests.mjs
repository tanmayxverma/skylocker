import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = path.join(root, "server");
const guard = path.join(root, "scripts", "offline-network-guard.mjs");

// Deliberately explicit allowlist: only reviewed, synthetic fixtures that
// run against the public baseline. Classify every new test deliberately.
const tests = [
  "test-api-webdav", "test-backup-schedule", "test-batch2", "test-bot-cooldown-wait",
  "test-bot-pool", "test-disk-space", "test-download-stream-length", "test-fair-queue",
  "test-file-source-metadata", "test-google-nonce", "test-log-redact", "test-nested-folders", "test-sftp", "test-step3-trash-names",
  "test-storage-config", "test-teldrive-pool", "test-tier1", "test-trash-state",
  "test-upload-flood-wait-meta", "test-upload-retry-after",
].map((name) => `src/scripts/${name}.ts`);
tests.push(
  "../scripts/test-folder-manifest.ts",
  "../scripts/test-slb2-e2ee.ts",
  "../scripts/test-teldrive-import.ts",
  "../web/scripts/test-cloud-queue-dom.cjs",
  "../web/scripts/test-cloud-upload-api.ts",
  "../web/scripts/test-cloud-upload-queue.ts",
  "../web/scripts/test-drive-history.ts",
  "../web/scripts/test-folder-upload.ts",
  "../web/scripts/test-media-send-reliability.ts",
  "../web/scripts/test-static-startup-dom.cjs",
  "../web/scripts/test-takeout-dialog-dom.cjs",
  "../web/scripts/test-takeout-source-metadata.ts",
  "../web/scripts/test-takeout-upload-api.ts",
  "../web/scripts/test-upload-boundary.ts",
  "../web/scripts/test-upload-retry-after.ts",
  "../web/scripts/test-upload-stage-recovery.ts",
);

const excluded = new Map([
  ["src/scripts/test-transfer.ts", "live Telegram transfer test"],
  ["src/scripts/test-security.ts", "existing fixture attempts a non-loopback connection; needs synthetic transport isolation"],
  ["src/scripts/test-safety-net.ts", "existing fixture requires at least 20 GiB free on its temporary filesystem"],
]);
const known = new Set([...tests, ...excluded.keys()].map((file) => path.resolve(server, file)));
for (const dir of [path.join(server, "src/scripts"), path.join(root, "scripts"), path.join(root, "web/scripts")]) {
  for (const file of fs.readdirSync(dir)) {
    if (/^test-.*\.(?:ts|cjs|mjs|js)$/.test(file) && !known.has(path.join(dir, file))) {
      throw new Error(`Unclassified test ${path.relative(root, path.join(dir, file))}: confirm it is synthetic before adding to offline CI.`);
    }
  }
}

for (const [file, reason] of excluded) console.log(`Excluded: ${file} (${reason}).`);

let failed = 0;
let skipped = 0;
for (const test of tests) {
  // The unchanged disk fixture reserves two full rolling upload slices. It
  // allocates no such files, but checks real OS space. Give it headroom rather
  // than weakening its assertions or reporting a capacity failure as a bug.
  if (test === "src/scripts/test-disk-space.ts") {
    const stat = fs.statfsSync(os.tmpdir());
    const free = stat.bavail * stat.bsize;
    if (free < 8 * 1024 ** 3) {
      skipped++;
      console.warn(`SKIP: ${test} requires 8 GiB free; set TMPDIR to a larger temporary filesystem.`);
      continue;
    }
  }
  console.log(`\n=== ${test} ===`);
  const isWebTs = test.startsWith("../web/scripts/") && test.endsWith(".ts");
  const runCwd = isWebTs ? path.join(root, "web") : server;
  const runTarget = isWebTs ? path.relative(runCwd, path.resolve(server, test)) : test;
  const run = spawnSync(process.execPath, [
    ...(test.endsWith(".ts") ? ["--import", pathToFileURL(path.join(server, "node_modules/tsx/dist/loader.mjs")).href] : []),
    "--import", pathToFileURL(guard).href, runTarget,
  ], {
    cwd: runCwd,
    stdio: "inherit",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  if (run.error || run.status !== 0) {
    failed++;
    console.error(`FAIL: ${test}`, run.error?.message ?? run.signal ?? run.status);
  }
}
console.log(`\nOffline regressions: ${tests.length - skipped - failed}/${tests.length - skipped} executed tests passed; ${skipped} capacity skips, ${excluded.size} classified exclusions.`);
if (failed) process.exitCode = 1;
