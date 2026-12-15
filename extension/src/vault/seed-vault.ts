/**
 * Seed Vault — Web Crypto AES-GCM with PBKDF2-SHA256 key derivation.
 * Atomic writes via chrome.storage.local with versioned envelope.
 */

const STORAGE_KEY = "maza_seed_vault";
const ALGO = "AES-GCM";
const KDF_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

interface VaultEnvelope {
  v: 1;
  salt: string;   // hex
  iv: string;     // hex
  ct: string;     // hex ciphertext
  ts: number;     // epoch ms of last write
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  let h = "";
  for (const byte of b) h += byte.toString(16).padStart(2, "0");
  return h;
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: KDF_ITERATIONS, hash: "SHA-256" },
    { name: ALGO, length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function lockVault(mnemonic: string, password: string): Promise<void> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(password, salt);
  const enc = new TextEncoder();
  const ct = await crypto.subtle.encrypt({ name: ALGO, iv }, key, enc.encode(mnemonic));
  const envelope: VaultEnvelope = {
    v: 1,
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ct: bytesToHex(new Uint8Array(ct)),
    ts: Date.now(),
  };
  // Atomic write: single key, JSON envelope
  await chrome.storage.local.set({ [STORAGE_KEY]: JSON.stringify(envelope) });
}

export async function unlockVault(password: string): Promise<string | null> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const raw = result[STORAGE_KEY];
  if (!raw) return null;
  let env: VaultEnvelope;
  try { env = JSON.parse(raw); } catch { return null; }
  if (env.v !== 1) return null;
  try {
    const key = await deriveKey(password, hexToBytes(env.salt));
    const pt = await crypto.subtle.decrypt(
      { name: ALGO, iv: hexToBytes(env.iv) },
      key,
      hexToBytes(env.ct)
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null; // wrong password or corruption
  }
}

export async function hasVault(): Promise<boolean> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return !!result[STORAGE_KEY];
}

export async function clearVault(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEY);
}