/**
 * ROT State Client — implements wire contract with height-regression refusal,
 * stale-state refusal, atomic snapshot application, and delta merge.
 */

export interface Utxo {
  txid: string;
  vout: number;
  value_sats: number;
  height?: number;
}

export interface TxEntry {
  txid: string;
  height: number;
  time: number;
  value_sats: number;
  direction: "in" | "out";
}

export interface AddressState {
  balance_sats: number;
  utxos: Utxo[];
  txs: TxEntry[];
  truncated: boolean;
}

export interface WalletSnapshot {
  height: number;
  addresses: Record<string, AddressState>;
}

export interface RotClientOptions {
  baseUrl: string;
  addresses: string[];
}

export class RotClient {
  private baseUrl: string;
  private addresses: string[];
  private currentHeight = 0;
  private snapshot: WalletSnapshot | null = null;

  constructor(opts: RotClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.addresses = opts.addresses;
  }

  getHeight(): number {
    return this.currentHeight;
  }

  getSnapshot(): WalletSnapshot | null {
    return this.snapshot;
  }

  async sync(): Promise<{ kind: "snapshot" | "delta" | "not_modified" | "stale"; height: number }> {
    const params = new URLSearchParams({
      since_height: String(this.currentHeight),
      addresses: this.addresses.join(","),
    });
    const url = `${this.baseUrl}/api/v1/state?${params}`;
    let resp: Response;
    try {
      resp = await fetch(url);
    } catch (e) {
      throw new Error(`ROT network error: ${(e as Error).message}`);
    }

    if (resp.status === 304) {
      return { kind: "not_modified", height: this.currentHeight };
    }

    if (resp.status === 409) {
      // Stale-state refusal: server says our since_height > its current
      const body = await resp.json().catch(() => ({}));
      const serverHeight = body.current_height ?? parseInt(resp.headers.get("X-Maza-Height") ?? "0");
      if (serverHeight < this.currentHeight) {
        throw new Error(`ROT height regression refused: local=${this.currentHeight} server=${serverHeight}`);
      }
      return { kind: "stale", height: serverHeight };
    }

    if (!resp.ok) {
      throw new Error(`ROT error ${resp.status}: ${await resp.text()}`);
    }

    const data = await resp.json();
    const newHeight = data.height;

    // Height-regression refusal
    if (newHeight < this.currentHeight) {
      throw new Error(`ROT height regression: ${this.currentHeight} → ${newHeight}`);
    }

    if (data.snapshot) {
      this.snapshot = data.snapshot as WalletSnapshot;
      this.currentHeight = newHeight;
      return { kind: "snapshot", height: newHeight };
    }

    if (data.delta) {
      // MVP: delta is a partial snapshot to merge
      this.mergeDelta(data.delta);
      this.currentHeight = newHeight;
      return { kind: "delta", height: newHeight };
    }

    throw new Error("ROT response has neither snapshot nor delta");
  }

  private mergeDelta(delta: Partial<WalletSnapshot>): void {
    if (!this.snapshot) {
      this.snapshot = delta as WalletSnapshot;
      return;
    }
    if (delta.addresses) {
      for (const [addr, state] of Object.entries(delta.addresses)) {
        if (state) this.snapshot.addresses[addr] = state as AddressState;
      }
    }
  }

  async broadcast(hex: string): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/api/v1/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hex }),
    });
    if (!resp.ok) throw new Error(`broadcast failed: ${resp.status}`);
    const data = await resp.json();
    return data.txid;
  }
}

// Export to global scope for popup.html script loading
(globalThis as any).RotClient = RotClient;