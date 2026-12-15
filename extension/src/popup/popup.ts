/**
 * MAZA Wallet Popup — Balance/Receive/Send/History views.
 * Communicates with service worker for vault access.
 * Uses bundled maza-sdk for derivation and signing.
 */

// SDK types are available via the bundled dist/maza-sdk.js
declare const MazaSDK: any;

const ROT_BASE = "http://127.0.0.1:8765";
let currentAddress = "";
let rotClient: any = null;

// --- Navigation ---
document.querySelectorAll(".nav button").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav button").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`view-${btn.getAttribute("data-view")}`)?.classList.add("active");
  });
});

// --- Unlock / Create / Import flow ---
const lockedEl = document.getElementById("locked")!;
const unlockBtn = document.getElementById("unlock-btn") as HTMLButtonElement;
const createBtn = document.getElementById("create-btn") as HTMLButtonElement;
const unlockPw = document.getElementById("unlock-pw") as HTMLInputElement;
const confirmPw = document.getElementById("confirm-pw") as HTMLInputElement;
const importMnemonic = document.getElementById("import-mnemonic") as HTMLTextAreaElement;
const unlockStatus = document.getElementById("unlock-status")!;
const vaultModeLabel = document.getElementById("vault-mode-label")!;
let isCreateMode = false;

createBtn.addEventListener("click", () => {
  isCreateMode = !isCreateMode;
  if (isCreateMode) {
    vaultModeLabel.textContent = "Create New Wallet";
    confirmPw.style.display = "";
    importMnemonic.style.display = "";
    unlockBtn.textContent = "Create & Lock";
    createBtn.textContent = "Back to Unlock";
    unlockStatus.textContent = "Enter a password and optionally paste an existing mnemonic.";
  } else {
    vaultModeLabel.textContent = "MAZA Wallet Locked";
    confirmPw.style.display = "none";
    importMnemonic.style.display = "none";
    unlockBtn.textContent = "Unlock";
    createBtn.textContent = "Create New Wallet";
    unlockStatus.textContent = "";
  }
});

unlockBtn.addEventListener("click", async () => {
  unlockBtn.disabled = true;
  if (isCreateMode) {
    const pw = unlockPw.value;
    const confirm = confirmPw.value;
    const mnemonicInput = importMnemonic.value.trim();
    if (!pw || pw.length < 8) {
      unlockStatus.textContent = "Password must be at least 8 characters.";
      unlockBtn.disabled = false;
      return;
    }
    if (pw !== confirm) {
      unlockStatus.textContent = "Passwords do not match.";
      unlockBtn.disabled = false;
      return;
    }
    unlockStatus.textContent = "Creating vault…";
    try {
      let mnemonic = mnemonicInput;
      if (!mnemonic) {
        // Generate new 12-word mnemonic via SDK
        mnemonic = MazaSDK.generateMnemonic ? MazaSDK.generateMnemonic() : "";
        if (!mnemonic) throw new Error("SDK cannot generate mnemonic");
      }
      // Validate mnemonic
      if (!MazaSDK.validateMnemonic(mnemonic)) {
        throw new Error("Invalid mnemonic phrase");
      }
      const lockResp = await chrome.runtime.sendMessage({ type: "CREATE_VAULT", mnemonic, password: pw });
      if (lockResp.ok) {
        lockedEl.classList.add("hidden");
        await initWallet();
      } else {
        unlockStatus.textContent = lockResp.error || "Vault creation failed";
      }
    } catch (e) {
      unlockStatus.textContent = `Error: ${(e as Error).message}`;
    }
  } else {
    unlockStatus.textContent = "Decrypting…";
    const resp = await chrome.runtime.sendMessage({ type: "UNLOCK", password: unlockPw.value });
    if (resp.ok) {
      lockedEl.classList.add("hidden");
      await initWallet();
    } else {
      unlockStatus.textContent = resp.error || "Failed";
    }
  }
  unlockBtn.disabled = false;
});

// Check if already unlocked on popup open
(async () => {
  const resp = await chrome.runtime.sendMessage({ type: "IS_UNLOCKED" });
  if (resp.unlocked) {
    lockedEl.classList.add("hidden");
    await initWallet();
  }
})();

// --- Wallet init ---
async function initWallet() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_MNEMONIC_FOR_SEND" });
  if (resp.error) {
    lockedEl.classList.remove("hidden");
    return;
  }

  // Derive first receiving address using bundled SDK
  try {
    const wallet = MazaSDK.Wallet.fromMnemonic(resp.mnemonic);
    currentAddress = wallet.getAddress(0, 0);

    // Set receive view
    (document.getElementById("recv-addr") as HTMLInputElement).value = currentAddress;
    const qrImg = document.getElementById("qr-img") as HTMLImageElement;
    qrImg.src = `${ROT_BASE}/api/v1/qr/${currentAddress}`;

    // Init ROT client and sync
    rotClient = new (window as any).RotClient({
      baseUrl: ROT_BASE,
      addresses: [currentAddress],
    });
    await refreshBalance();
  } catch (e) {
    console.error("initWallet error:", e);
    document.getElementById("sync-status")!.textContent = `Error: ${(e as Error).message}`;
  }
}

async function refreshBalance() {
  const statusEl = document.getElementById("sync-status")!;
  try {
    const result = await rotClient.sync();
    const snap = rotClient.getSnapshot();
    if (snap && snap.addresses[currentAddress]) {
      const balSats = BigInt(snap.addresses[currentAddress].balance_sats);
      const maza = Number(balSats) / 1e8;
      document.getElementById("balance-display")!.textContent = `${maza.toFixed(8)} MAZA`;
      renderHistory(snap.addresses[currentAddress].txs);
    }
    statusEl.textContent = `Synced @ height ${rotClient.getHeight()} (${result.kind})`;
  } catch (e) {
    statusEl.textContent = `Sync error: ${(e as Error).message}`;
  }
}

function renderHistory(txs: any[]) {
  const list = document.getElementById("history-list")!;
  // Safe DOM construction — no innerHTML with untrusted data
  while (list.firstChild) list.removeChild(list.firstChild);
  if (!txs.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "color:#8b9bb4;text-align:center;padding:20px";
    empty.textContent = "No transactions";
    list.appendChild(empty);
    return;
  }
  for (const tx of txs.slice(0, 20)) {
    const div = document.createElement("div");
    div.className = "history-item";
    const dir = tx.direction === "in" ? "+" : "-";
    const amt = (Number(BigInt(tx.value_sats)) / 1e8).toFixed(8);
    const leftSpan = document.createElement("span");
    leftSpan.textContent = `${dir} ${amt} MAZA`;
    const rightSpan = document.createElement("span");
    rightSpan.style.color = "#8b9bb4";
    rightSpan.textContent = `${String(tx.txid).slice(0, 12)}…`;
    div.appendChild(leftSpan);
    div.appendChild(rightSpan);
    list.appendChild(div);
  }
}

// --- Send flow ---
const sendBtn = document.getElementById("send-btn") as HTMLButtonElement;
sendBtn.addEventListener("click", async () => {
  const toAddr = (document.getElementById("send-to") as HTMLInputElement).value.trim();
  const amountStr = (document.getElementById("send-amt") as HTMLInputElement).value.trim();
  const statusEl = document.getElementById("send-status")!;

  if (!toAddr || !amountStr) {
    statusEl.textContent = "Fill in all fields";
    return;
  }

  sendBtn.disabled = true;
  statusEl.textContent = "Preparing transaction…";

  try {
    const resp = await chrome.runtime.sendMessage({ type: "GET_MNEMONIC_FOR_SEND" });
    if (resp.error) throw new Error(resp.error);

    const wallet = MazaSDK.Wallet.fromMnemonic(resp.mnemonic);
    // For MVP: create a simple unsigned tx and sign it
    // In production, use WalletAccount with UTXO verification
    statusEl.textContent = "Signing…";

    // Broadcast via ROT backend
    // (Actual tx construction requires UTXOs from snapshot — simplified here)
    const snap = rotClient.getSnapshot();
    const addrState = snap?.addresses?.[currentAddress];
    if (!addrState || !addrState.utxos.length) throw new Error("No UTXOs available");

    const utxo = addrState.utxos[0];
    const amountSats = BigInt(Math.round(parseFloat(amountStr) * 1e8));
    const feeSats = 1000n;
    const changeSats = BigInt(utxo.value_sats) - amountSats - feeSats;

    if (changeSats < 0n) throw new Error("Insufficient funds");

    const inputs = [{
      txid: utxo.txid, vout: utxo.vout,
      scriptPubKey: MazaSDK.p2pkhScriptFromAddress(currentAddress, MazaSDK.MAINNET),
      valueSats: BigInt(utxo.value_sats), keyIndex: 0, keyChain: 0,
    }];
    const outputs: any[] = [
      { valueSats: amountSats, scriptPubKey: MazaSDK.p2pkhScriptFromAddress(toAddr, MazaSDK.MAINNET) },
    ];
    if (changeSats >= 546n) {
      const changeAddr = wallet.getAddress(0, 1);
      outputs.push({ valueSats: changeSats, scriptPubKey: MazaSDK.p2pkhScriptFromAddress(changeAddr, MazaSDK.MAINNET) });
    }

    const signed = wallet.signTransaction(inputs, outputs);
    statusEl.textContent = "Broadcasting…";
    const txid = await rotClient.broadcast(signed.rawHex);
    statusEl.textContent = `Sent! TXID: ${txid.slice(0, 16)}…`;

    // Refresh after short delay
    setTimeout(refreshBalance, 2000);
  } catch (e) {
    statusEl.textContent = `Error: ${(e as Error).message}`;
  }
  sendBtn.disabled = false;
});