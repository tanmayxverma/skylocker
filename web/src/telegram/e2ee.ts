// Client-side zero-knowledge AES-256-GCM encryption using native Web Crypto API.
// Format: "SLB1" (4) | salt (16) | iv (12) | AES-GCM([metaLen u32BE][metaJSON][fileBytes])
const MAGIC = new TextEncoder().encode("SLB1");
const SALT_LEN = 16;
const IV_LEN = 12;
const PBKDF2_ITERATIONS = 200_000;

export const E2EE_TAG = "#e2ee";

export interface E2eeMeta {
  name: string;
  size: number;
  type: string;
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Encrypts both the file's metadata (real name, size, MIME) AND its bytes
 * inside the browser before uploading to Telegram.
 */
export async function encryptFileInBrowser(
  file: File,
  passphrase: string,
): Promise<{ blob: Blob; opaqueName: string }> {
  if (!passphrase) {
    throw new Error("Vault passphrase is required for encryption.");
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const key = await deriveKey(passphrase, salt);

  const metaBytes = new TextEncoder().encode(
    JSON.stringify({
      name: file.name,
      size: file.size,
      type: file.type || "application/octet-stream",
    } satisfies E2eeMeta),
  );
  const fileBytes = new Uint8Array(await file.arrayBuffer());

  const payload = new Uint8Array(4 + metaBytes.length + fileBytes.length);
  new DataView(payload.buffer).setUint32(0, metaBytes.length, false);
  payload.set(metaBytes, 4);
  payload.set(fileBytes, 4 + metaBytes.length);

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, payload),
  );

  const out = new Uint8Array(MAGIC.length + SALT_LEN + IV_LEN + ciphertext.length);
  out.set(MAGIC, 0);
  out.set(salt, MAGIC.length);
  out.set(iv, MAGIC.length + SALT_LEN);
  out.set(ciphertext, MAGIC.length + SALT_LEN + IV_LEN);

  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return {
    blob: new Blob([out], { type: "application/octet-stream" }),
    opaqueName: `sl_enc_${Date.now()}_${rand}.bin`,
  };
}

const MAGIC_V2 = new TextEncoder().encode("SLB2");
const STREAM_PREFIX_LEN = 8;
const DEFAULT_SLB2_CHUNK_SIZE = 1024 * 1024; // 1 MiB plaintext chunks
const SLB2_META_AAD = new TextEncoder().encode("SLB2:META");

function makeSlb2Nonce(prefix: Uint8Array, index: number): Uint8Array {
  const iv = new Uint8Array(IV_LEN);
  iv.set(prefix, 0);
  new DataView(iv.buffer).setUint32(STREAM_PREFIX_LEN, index >>> 0, false);
  return iv;
}

function makeSlb2ChunkAad(index: number, isFinal: boolean): Uint8Array {
  // Bind chunk position + final flag into AES-GCM AAD so cut/swap/reorder/missing chunks fail.
  const aad = new Uint8Array(9);
  aad.set(MAGIC_V2, 0);
  new DataView(aad.buffer).setUint32(4, index >>> 0, false);
  aad[8] = isFinal ? 1 : 0;
  return aad;
}

/**
 * Encrypts a File/Blob using chunked SLB2 format (AES-256-GCM per chunk with
 * fresh deterministic nonces and AAD binding chunk index + isFinal flag).
 * Processes one chunk at a time to keep memory usage low for large files.
 */
export async function encryptFileChunkedSLB2(
  file: File,
  passphrase: string,
  chunkPlainSize = DEFAULT_SLB2_CHUNK_SIZE,
): Promise<{ blob: Blob; opaqueName: string }> {
  if (!passphrase) {
    throw new Error("Vault passphrase is required for encryption.");
  }
  const safeChunkSize = Math.max(4096, Math.floor(chunkPlainSize));
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const prefix = crypto.getRandomValues(new Uint8Array(STREAM_PREFIX_LEN));
  const key = await deriveKey(passphrase, salt);

  const metaBytes = new TextEncoder().encode(
    JSON.stringify({
      name: file.name,
      size: file.size,
      type: file.type || "application/octet-stream",
    } satisfies E2eeMeta),
  );
  const metaCipher = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: makeSlb2Nonce(prefix, 0xffffffff) as BufferSource,
        additionalData: SLB2_META_AAD as BufferSource,
      },
      key,
      metaBytes,
    ),
  );

  // Header: "SLB2" (4) | salt (16) | prefix (8) | chunkPlainSize (4) | metaCipherLen (4) | metaCipher
  const header = new Uint8Array(4 + SALT_LEN + STREAM_PREFIX_LEN + 4 + 4 + metaCipher.length);
  const hv = new DataView(header.buffer);
  header.set(MAGIC_V2, 0);
  header.set(salt, 4);
  header.set(prefix, 4 + SALT_LEN);
  hv.setUint32(4 + SALT_LEN + STREAM_PREFIX_LEN, safeChunkSize, false);
  hv.setUint32(4 + SALT_LEN + STREAM_PREFIX_LEN + 4, metaCipher.length, false);
  header.set(metaCipher, 4 + SALT_LEN + STREAM_PREFIX_LEN + 8);

  const parts: BlobPart[] = [header];
  const totalChunks = Math.max(1, Math.ceil(file.size / safeChunkSize));
  for (let i = 0; i < totalChunks; i++) {
    const start = i * safeChunkSize;
    const end = Math.min(file.size, start + safeChunkSize);
    const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
    const isFinal = i === totalChunks - 1;
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: makeSlb2Nonce(prefix, i) as BufferSource,
          additionalData: makeSlb2ChunkAad(i, isFinal) as BufferSource,
        },
        key,
        plain,
      ),
    );
    const lenBuf = new Uint8Array(4);
    new DataView(lenBuf.buffer).setUint32(0, cipher.length, false);
    parts.push(lenBuf, cipher);
  }

  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return {
    blob: new Blob(parts, { type: "application/octet-stream" }),
    opaqueName: `sl_enc_${Date.now()}_${rand}.bin`,
  };
}

/**
 * Decrypts an SLB2 chunked encrypted payload, verifying chunk order, completeness,
 * and final-chunk authenticity via AES-GCM AAD.
 */
export async function decryptBytesSLB2(
  encrypted: Uint8Array,
  passphrase: string,
): Promise<{ meta: E2eeMeta; bytes: Uint8Array }> {
  const fixedHeaderLen = 4 + SALT_LEN + STREAM_PREFIX_LEN + 8;
  if (encrypted.length < fixedHeaderLen + 16) {
    throw new Error("Encrypted file (SLB2) is incomplete or corrupted.");
  }
  const salt = encrypted.subarray(4, 4 + SALT_LEN);
  const prefix = encrypted.subarray(4 + SALT_LEN, 4 + SALT_LEN + STREAM_PREFIX_LEN);
  const hv = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
  const metaCipherLen = hv.getUint32(4 + SALT_LEN + STREAM_PREFIX_LEN + 4, false);
  const metaStart = fixedHeaderLen;
  const metaEnd = metaStart + metaCipherLen;
  if (metaEnd > encrypted.length) {
    throw new Error("Encrypted metadata length is invalid.");
  }

  const key = await deriveKey(passphrase, salt);
  let meta: E2eeMeta;
  try {
    const metaPlain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: makeSlb2Nonce(prefix, 0xffffffff) as BufferSource,
        additionalData: SLB2_META_AAD as BufferSource,
      },
      key,
      encrypted.subarray(metaStart, metaEnd) as BufferSource,
    );
    meta = JSON.parse(new TextDecoder().decode(metaPlain)) as E2eeMeta;
  } catch {
    throw new Error("Wrong Vault passphrase or corrupted encrypted file.");
  }

  const chunks: Uint8Array[] = [];
  let cursor = metaEnd;
  let chunkIndex = 0;
  let totalPlain = 0;

  while (cursor < encrypted.length) {
    if (cursor + 4 > encrypted.length) {
      throw new Error("Encrypted file is truncated.");
    }
    const cipherLen = new DataView(
      encrypted.buffer,
      encrypted.byteOffset + cursor,
      4,
    ).getUint32(0, false);
    cursor += 4;
    if (cipherLen < 16 || cursor + cipherLen > encrypted.length) {
      throw new Error("Encrypted chunk is truncated or corrupted.");
    }
    const cipher = encrypted.subarray(cursor, cursor + cipherLen);
    cursor += cipherLen;
    const isFinal = cursor === encrypted.length;
    try {
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: makeSlb2Nonce(prefix, chunkIndex) as BufferSource,
            additionalData: makeSlb2ChunkAad(chunkIndex, isFinal) as BufferSource,
          },
          key,
          cipher as BufferSource,
        ),
      );
      chunks.push(plain);
      totalPlain += plain.length;
    } catch {
      throw new Error("Encrypted file failed integrity check (wrong key, cut, swapped, or tampered chunk).");
    }
    chunkIndex++;
  }

  if (chunks.length === 0 || totalPlain !== meta.size) {
    throw new Error("Encrypted file size mismatch (missing or truncated chunks).");
  }

  const out = new Uint8Array(totalPlain);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return { meta, bytes: out };
}

/**
 * Decrypts an SLB1 OR SLB2 encrypted blob inside the browser and restores the original name and bytes.
 */
export async function decryptBytesInBrowser(
  encrypted: Uint8Array,
  passphrase: string,
): Promise<{ meta: E2eeMeta; bytes: Uint8Array }> {
  if (!passphrase) {
    throw new Error("Enter your Vault passphrase to decrypt this file.");
  }
  if (
    encrypted.length >= 4 &&
    encrypted[0] === MAGIC_V2[0] &&
    encrypted[1] === MAGIC_V2[1] &&
    encrypted[2] === MAGIC_V2[2] &&
    encrypted[3] === MAGIC_V2[3]
  ) {
    return decryptBytesSLB2(encrypted, passphrase);
  }
  const minLen = MAGIC.length + SALT_LEN + IV_LEN + 16;
  if (encrypted.length < minLen) {
    throw new Error("Encrypted file is incomplete or corrupted.");
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (encrypted[i] !== MAGIC[i]) {
      throw new Error("Invalid encrypted file header.");
    }
  }

  const salt = encrypted.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = encrypted.subarray(MAGIC.length + SALT_LEN, MAGIC.length + SALT_LEN + IV_LEN);
  const ciphertext = encrypted.subarray(MAGIC.length + SALT_LEN + IV_LEN);
  const key = await deriveKey(passphrase, salt);

  let plaintext: Uint8Array;
  try {
    const buf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    plaintext = new Uint8Array(buf);
  } catch {
    throw new Error("Wrong Vault passphrase or corrupted encrypted file.");
  }

  if (plaintext.length < 4) {
    throw new Error("Decrypted file metadata is invalid.");
  }
  const metaLen = new DataView(
    plaintext.buffer,
    plaintext.byteOffset,
    plaintext.byteLength,
  ).getUint32(0, false);
  if (4 + metaLen > plaintext.length) {
    throw new Error("Decrypted file metadata length is invalid.");
  }

  const metaJson = new TextDecoder().decode(plaintext.subarray(4, 4 + metaLen));
  const meta = JSON.parse(metaJson) as E2eeMeta;
  const bytes = plaintext.subarray(4 + metaLen);

  return { meta, bytes };
}

const FOLDER_NAME_PREFIX = "SLF1:";

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isEncryptedFolderName(value: string): boolean {
  return value.startsWith(FOLDER_NAME_PREFIX);
}

/**
 * Encrypts a folder name in the browser with AES-256-GCM (PBKDF2 200k + random salt/IV).
 * Format: "SLF1:<base64url(salt[16] | iv[12] | ciphertext)>"
 */
export async function encryptFolderName(name: string, passphrase: string): Promise<string> {
  if (!passphrase) {
    throw new Error("Vault passphrase is required to encrypt folder names.");
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const key = await deriveKey(passphrase, salt);
  const plain = new TextEncoder().encode(name);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, plain),
  );
  const out = new Uint8Array(SALT_LEN + IV_LEN + ciphertext.length);
  out.set(salt, 0);
  out.set(iv, SALT_LEN);
  out.set(ciphertext, SALT_LEN + IV_LEN);
  return `${FOLDER_NAME_PREFIX}${bytesToBase64Url(out)}`;
}

/**
 * Decrypts an SLF1 folder name encrypted by encryptFolderName().
 */
export async function decryptFolderName(encoded: string, passphrase: string): Promise<string> {
  if (!passphrase) {
    throw new Error("Vault passphrase is required to unlock this folder name.");
  }
  if (!encoded.startsWith(FOLDER_NAME_PREFIX)) {
    throw new Error("Invalid encrypted folder name format.");
  }
  const raw = base64UrlToBytes(encoded.slice(FOLDER_NAME_PREFIX.length));
  if (raw.length < SALT_LEN + IV_LEN + 16) {
    throw new Error("Encrypted folder name is incomplete or corrupted.");
  }
  const salt = raw.subarray(0, SALT_LEN);
  const iv = raw.subarray(SALT_LEN, SALT_LEN + IV_LEN);
  const ciphertext = raw.subarray(SALT_LEN + IV_LEN);
  const key = await deriveKey(passphrase, salt);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  return new TextDecoder().decode(plainBuf);
}
