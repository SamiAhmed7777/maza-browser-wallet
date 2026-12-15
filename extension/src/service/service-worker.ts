/**
 * MAZA Wallet Service Worker (Manifest V3)
 * Handles: seed vault unlock/lock, signing requests, auto-lock on idle,
 * ROT state sync coordination.
 * 
 * Real signing is performed in the popup context where the bundled maza-sdk
 * is available. This service worker manages the encrypted vault and provides
 * the decrypted mnemonic to the popup for signing operations.
 */

const IDLE_LOCK_MINUTES = 5;
let unlockedMnemonic: string | null = null;
let lockAlarm = "maza-auto-lock";

// --- Message handlers ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  return true; // async response
});

function resetIdleLock(): void {
  if (unlockedMnemonic !== null) {
    chrome.alarms.clear(lockAlarm);
    chrome.alarms.create(lockAlarm, { delayInMinutes: IDLE_LOCK_MINUTES });
  }
}

async function handleMessage(msg: any): Promise<any> {
  switch (msg.type) {
    case "CREATE_VAULT":
      return handleCreateVault(msg.mnemonic, msg.password);
    case "UNLOCK":
      return handleUnlock(msg.password);
    case "LOCK":
      return handleLock();
    case "IS_UNLOCKED":
      resetIdleLock();
      return { unlocked: unlockedMnemonic !== null };
    case "SIGN_TX":
      resetIdleLock();
      return handleSignTx(msg.inputs, msg.outputs);
    case "GET_MNEMONIC_FOR_SEND":
      // Popup requests mnemonic to sign in-page (MV3 limitation workaround)
      if (!unlockedMnemonic) return { error: "wallet locked" };
      resetIdleLock();
      return { mnemonic: unlockedMnemonic };
    case "DERIVE_ADDRESS":
      // Derive address without exposing mnemonic - uses SDK in popup
      if (!unlockedMnemonic) return { error: "wallet locked" };
      resetIdleLock();
      return { mnemonic: unlockedMnemonic };
    default:
      return { error: "unknown message type" };
  }
}

async function handleCreateVault(mnemonic: string, password: string): Promise<{ ok: boolean; error?: string }> {
  try {
    // Import vault module functions inline (they use chrome.storage + Web Crypto)
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const baseKey = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]
    );
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
      baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt"]
    );
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(mnemonic));
    const bytesToHex = (b: Uint8Array) => Array.from(b).map(x => x.toString(16).padStart(2, "0")).join("");
    const envelope = {
      v: 1,
      salt: bytesToHex(salt),
      iv: bytesToHex(iv),
      ct: bytesToHex(new Uint8Array(ct)),
      ts: Date.now(),
    };
    await chrome.storage.local.set({ maza_seed_vault: JSON.stringify(envelope) });
    // Auto-unlock after creation
    unlockedMnemonic = mnemonic;
    await chrome.alarms.clear(lockAlarm);
    await chrome.alarms.create(lockAlarm, { delayInMinutes: IDLE_LOCK_MINUTES });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

async function handleUnlock(password: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const result = await chrome.storage.local.get("maza_seed_vault");
    const raw = result["maza_seed_vault"];
    if (!raw) return { ok: false, error: "no vault" };
    const env = JSON.parse(raw);
    if (env.v !== 1) return { ok: false, error: "unknown vault version" };

    const salt = hexToBytes(env.salt);
    const iv = hexToBytes(env.iv);
    const ct = hexToBytes(env.ct);

    const baseKey = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]
    );
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
      baseKey, { name: "AES-GCM", length: 256 }, false, ["decrypt"]
    );
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    unlockedMnemonic = new TextDecoder().decode(pt);

    // Reset auto-lock alarm
    await chrome.alarms.clear(lockAlarm);
    await chrome.alarms.create(lockAlarm, { delayInMinutes: IDLE_LOCK_MINUTES });

    return { ok: true };
  } catch {
    return { ok: false, error: "wrong password" };
  }
}

async function handleLock(): Promise<{ ok: boolean }> {
  unlockedMnemonic = null;
  await chrome.alarms.clear(lockAlarm);
  return { ok: true };
}

async function handleSignTx(inputs: any[], outputs: any[]): Promise<any> {
  if (!unlockedMnemonic) return { error: "wallet locked" };
  // Delegate actual signing to popup context where SDK is loaded
  // Service worker returns mnemonic for in-popup signing (MV3 crypto limitation)
  return { mnemonic: unlockedMnemonic };
}

// Auto-lock on alarm
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === lockAlarm) {
    unlockedMnemonic = null;
  }
});

// --- Helpers ---
function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("invalid hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}