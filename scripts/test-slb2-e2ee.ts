import assert from "node:assert/strict";
import {
  decryptBytesInBrowser,
  encryptFileChunkedSLB2,
  encryptFileInBrowser,
} from "../web/src/telegram/e2ee.ts";

async function main() {
  const pass = "correct-horse-battery-staple";
  const payload = new Uint8Array(12_345);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 13) & 0xff;
  const file = new File([payload], "demo.bin", { type: "application/octet-stream" });

  // 1) SLB2 multi-chunk round trip (3+ chunks at 4096 bytes)
  const enc2 = await encryptFileChunkedSLB2(file, pass, 4096);
  const bytes2 = new Uint8Array(await enc2.blob.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes2.subarray(0, 4)), "SLB2");
  const dec2 = await decryptBytesInBrowser(bytes2, pass);
  assert.equal(dec2.meta.name, "demo.bin");
  assert.equal(dec2.meta.size, payload.length);
  assert.deepEqual(dec2.bytes, payload);

  // 2) Wrong passphrase fails
  await assert.rejects(() => decryptBytesInBrowser(bytes2, "wrong-pass"));

  // 3) Flipped bit fails
  const flipped = bytes2.slice();
  flipped[flipped.length - 5] ^= 0x01;
  await assert.rejects(() => decryptBytesInBrowser(flipped, pass));

  // 4) Parse chunk offsets so we can test cut / missing / swapped chunks
  const dv = new DataView(bytes2.buffer, bytes2.byteOffset, bytes2.byteLength);
  const metaLen = dv.getUint32(4 + 16 + 8 + 4, false);
  const chunksStart = 4 + 16 + 8 + 8 + metaLen;
  const header = bytes2.subarray(0, chunksStart);
  const records: Uint8Array[] = [];
  let cursor = chunksStart;
  while (cursor < bytes2.length) {
    const len = dv.getUint32(cursor, false);
    records.push(bytes2.subarray(cursor, cursor + 4 + len));
    cursor += 4 + len;
  }
  assert.ok(records.length >= 3, `Expected >=3 chunks, got ${records.length}`);

  const join = (...parts: Uint8Array[]) => {
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const part of parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  };

  // Cut last chunk
  await assert.rejects(() => decryptBytesInBrowser(join(header, ...records.slice(0, -1)), pass));
  // Missing middle chunk
  await assert.rejects(() =>
    decryptBytesInBrowser(join(header, records[0], ...records.slice(2)), pass),
  );
  // Swapped chunks
  await assert.rejects(() =>
    decryptBytesInBrowser(join(header, records[1], records[0], ...records.slice(2)), pass),
  );

  // 5) SLB1 backward compatibility
  const enc1 = await encryptFileInBrowser(file, pass);
  const bytes1 = new Uint8Array(await enc1.blob.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes1.subarray(0, 4)), "SLB1");
  const dec1 = await decryptBytesInBrowser(bytes1, pass);
  assert.equal(dec1.meta.name, "demo.bin");
  assert.deepEqual(dec1.bytes, payload);

  console.log(
    "PASS: SLB2 chunked E2EE (round-trip, wrong-pass, flip, cut, missing, swapped) + SLB1 backward compat.",
  );
}

void main();
