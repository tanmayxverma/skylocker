// Test-only guard against an accidental real network connection. This is not
// a security sandbox: it catches normal Node TCP client connections before
// DNS or connecting, and permits only numeric loopback used by fixture servers.
import net from "node:net";

const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === "object"
    ? first.host ?? first.hostname
    : (typeof first === "number" || /^\d+$/.test(String(first))) && typeof args[1] === "string"
      ? args[1]
      : undefined;
  const isLoopback = typeof host === "string" &&
    ((net.isIP(host) === 4 && host.startsWith("127.")) || host === "::1");
  if (!isLoopback) {
    console.error("Offline regression suite attempted a non-loopback TCP connection. Add a synthetic fixture instead.");
    process.exit(1);
  }
  return original.apply(this, args);
};
