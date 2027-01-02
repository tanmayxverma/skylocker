import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { GiB, MiB, readStorageLimit, readStorageBytes } from "../storageLimits.js";

const key = "SKYLOCKER_TEST_NUMERIC_CONFIG";
try {
  delete process.env[key];
  assert.equal(readStorageLimit(key, 8, { min: 1 }), 8);
  process.env[key] = "  ";
  assert.equal(readStorageLimit(key, 8, { min: 1 }), 8);
  process.env[key] = "2.5";
  assert.equal(readStorageBytes(key, 8, GiB), 2.5 * GiB);
  assert.throws(() => readStorageLimit(key, 4, { min: 1, integer: true }), /finite integer/);
  for (const value of ["abc", "Infinity", "-1", "1e100"]) {
    process.env[key] = value;
    assert.throws(() => readStorageLimit(key, 8, { min: 1 }), new RegExp(key));
  }
  process.env[key] = "0";
  assert.equal(readStorageBytes(key, 512, MiB, true), 0);
  assert.throws(() => readStorageBytes(key, 512, MiB), new RegExp(key));
} finally {
  delete process.env[key];
}

// Exercise the actual modules at initialization, with no server or network.
const env = { ...process.env };
for (const name of ["MAX_FILE_SIZE_GB", "TEMP_DISK_PER_USER_GB", "TEMP_DISK_MAX_GB",
  "TEMP_DISK_RESERVE_MB", "UPLOAD_QUEUE_CONCURRENCY"]) delete env[name];
function load(module: "diskSpace" | "files", settings: Record<string, string>) {
  return spawnSync(process.execPath, [...process.execArgv, "--input-type=module", "-e",
    `await import("./src/${module}.ts");`], { env: { ...env, ...settings }, encoding: "utf8", timeout: 20_000 });
}
for (const module of ["diskSpace", "files"] as const) {
  const valid = load(module, { MAX_FILE_SIZE_GB: "2.5", TEMP_DISK_RESERVE_MB: "0", UPLOAD_QUEUE_CONCURRENCY: "2" });
  assert.equal(valid.status, 0, valid.stderr);
}
for (const [module, name, value] of [
  ["diskSpace", "MAX_FILE_SIZE_GB", "oops"],
  ["diskSpace", "TEMP_DISK_PER_USER_GB", "-2"],
  ["diskSpace", "TEMP_DISK_MAX_GB", "Infinity"],
  ["diskSpace", "TEMP_DISK_RESERVE_MB", "-1"],
  ["files", "UPLOAD_QUEUE_CONCURRENCY", "2.5"],
] as const) {
  const invalid = load(module, { [name]: value });
  assert.notEqual(invalid.status, 0, name);
  assert.match(invalid.stderr, new RegExp(name), name);
}
console.log("PASS: bounded numeric operator settings, byte conversion, and actual module configuration diagnostics.");
