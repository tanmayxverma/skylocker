/* Adapt the actual Caddyfile under both supported environments, without
 * starting a server or issuing a network request. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const caddyfile = fileURLToPath(new URL("../Caddyfile", import.meta.url));
const caddy = process.env.CADDY_BINARY || "caddy";

function check(upstream, expected) {
  const env = { ...process.env };
  delete env.SKYLOCKER_UPSTREAM;
  if (upstream !== undefined) env.SKYLOCKER_UPSTREAM = upstream;
  const result = spawnSync(caddy, ["adapt", "--config", caddyfile, "--adapter", "caddyfile"], {
    env, encoding: "utf8"
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const found = [];
  function walk(value) {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (value.handler === "reverse_proxy") {
        found.push(...value.upstreams.map(item => item.dial));
      }
      Object.values(value).forEach(walk);
    }
  }
  walk(JSON.parse(result.stdout));
  assert.deepEqual(found, [expected, expected]);
}
check(undefined, "localhost:3000");
check("skylocker:3000", "skylocker:3000");
console.log("PASS: actual Caddyfile adapts both WebDAV and regular routes for host and Compose upstreams.");
