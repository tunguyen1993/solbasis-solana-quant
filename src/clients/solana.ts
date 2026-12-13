import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import type { DataCitation, OnchainPoolVerification } from "../types.js";
import { safeHostname } from "./coingecko.js";

export const MEMO_V2_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const KNOWN_DEX_PROGRAMS: Record<string, string> = {
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool (CLMM)",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CPMM",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora Dynamic AMM",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap AMM",
  "9H6tua7jkLhdm3w8BvgpTn5LZNU7g4ZynDmCiNN3q6Rp": "HumidiFi Prop AMM",
};

export function getSolanaRpcUrl(): string {
  return (process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com").trim();
}

export function isValidSolanaAddress(value: string): boolean {
  if (!value || value.length < 32 || value.length > 48) return false;
  try {
    const pk = new PublicKey(value);
    return pk.toBase58() === value;
  } catch {
    return false;
  }
}

async function rpcCall<T>(method: string, params: unknown[]): Promise<T> {
  const rpcUrl = getSolanaRpcUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const resp = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`Solana RPC HTTP ${resp.status} (${safeHostname(rpcUrl)})`);
    }
    const body = (await resp.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) {
      throw new Error(`Solana RPC error ${body.error.code ?? ""}: ${body.error.message ?? "unknown"} (${safeHostname(rpcUrl)})`);
    }
    return body.result as T;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Solana RPC")) throw err;
    throw new Error(`Solana RPC unreachable (${safeHostname(rpcUrl)})`);
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyPoolOnchain(
  poolAddress: string,
  baseMint: string,
  quoteMint: string
): Promise<{ onchain: OnchainPoolVerification; citation: DataCitation }> {
  const rpcHost = safeHostname(getSolanaRpcUrl());
  const addrs: string[] = [poolAddress];
  const baseIdx = isValidSolanaAddress(baseMint) ? addrs.push(baseMint) - 1 : -1;
  const quoteIdx = isValidSolanaAddress(quoteMint) ? addrs.push(quoteMint) - 1 : -1;

  try {
    const result = await rpcCall<{ value?: Array<Record<string, unknown> | null> }>("getMultipleAccounts", [
      addrs,
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]);
    const list = result?.value || [];
    const poolAcc = list[0];
    if (!poolAcc) {
      return {
        onchain: {
          poolAddress,
          existsOnChain: false,
          ownerProgram: null,
          dexProgramLabel: "Account Not Found on Mainnet",
          lamports: null,
          dataBytes: null,
          baseMintDecimals: null,
          quoteMintDecimals: null,
          rpcEndpointHost: rpcHost,
          error: "Pool account does not exist on Solana mainnet",
        },
        citation: {
          id: "SOL-POOL",
          source: "Solana Mainnet RPC",
          endpoint: `${rpcHost} (getMultipleAccounts)`,
          observedAt: new Date().toISOString(),
        },
      };
    }

    const ownerProgram = typeof poolAcc.owner === "string" ? poolAcc.owner : null;
    const dexProgramLabel = ownerProgram ? KNOWN_DEX_PROGRAMS[ownerProgram] || `Solana Program (${ownerProgram.slice(0, 8)}...)` : "Unknown";
    const lamports = typeof poolAcc.lamports === "number" ? poolAcc.lamports : null;
    const dataBytes = typeof poolAcc.space === "number" ? poolAcc.space : null;

    const extractDecimals = (idx: number): number | null => {
      if (idx < 0) return null;
      const acc = list[idx];
      const parsed = (acc?.data as Record<string, unknown> | undefined)?.parsed as Record<string, unknown> | undefined;
      if (!parsed || parsed.type !== "mint") return null;
      const info = (parsed.info || {}) as Record<string, unknown>;
      return typeof info.decimals === "number" ? info.decimals : null;
    };

    return {
      onchain: {
        poolAddress,
        existsOnChain: true,
        ownerProgram,
        dexProgramLabel,
        lamports,
        dataBytes,
        baseMintDecimals: extractDecimals(baseIdx),
        quoteMintDecimals: extractDecimals(quoteIdx),
        rpcEndpointHost: rpcHost,
        error: null,
      },
      citation: {
        id: "SOL-POOL",
        source: "Solana Mainnet RPC",
        endpoint: `${rpcHost} (getMultipleAccounts)`,
        observedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    return {
      onchain: {
        poolAddress,
        existsOnChain: false,
        ownerProgram: null,
        dexProgramLabel: "Unverified (RPC unavailable)",
        lamports: null,
        dataBytes: null,
        baseMintDecimals: null,
        quoteMintDecimals: null,
        rpcEndpointHost: rpcHost,
        error: err instanceof Error ? err.message : "RPC verification failed",
      },
      citation: {
        id: "SOL-POOL",
        source: "Solana Mainnet RPC",
        endpoint: `${rpcHost} (getMultipleAccounts)`,
        observedAt: new Date().toISOString(),
      },
    };
  }
}

export interface RpcTxVerification {
  verified: boolean;
  feeLamports: number | null;
  computeUnits: number | null;
  err: string | null;
}

export async function verifySampleTransactionsOnchain(txHashes: string[], maxChecks = 3): Promise<Map<string, RpcTxVerification>> {
  const results = new Map<string, RpcTxVerification>();
  const slice = txHashes.filter((h) => h && h.length >= 64).slice(0, maxChecks);
  for (const sig of slice) {
    try {
      const tx = await rpcCall<{ meta?: { fee?: number; computeUnitsConsumed?: number; err?: unknown } } | null>("getTransaction", [
        sig,
        { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
      ]);
      if (tx && tx.meta) {
        results.set(sig, {
          verified: true,
          feeLamports: typeof tx.meta.fee === "number" ? tx.meta.fee : null,
          computeUnits: typeof tx.meta.computeUnitsConsumed === "number" ? tx.meta.computeUnitsConsumed : null,
          err: tx.meta.err ? JSON.stringify(tx.meta.err).slice(0, 120) : null,
        });
      } else {
        results.set(sig, { verified: false, feeLamports: null, computeUnits: null, err: "not_found_on_rpc" });
      }
    } catch (err) {
      results.set(sig, {
        verified: false,
        feeLamports: null,
        computeUnits: null,
        err: err instanceof Error ? err.message.slice(0, 120) : "rpc_error",
      });
    }
  }
  return results;
}

export function sanitizeMemoText(raw: string, maxBytes = 480): string {
  const ascii = raw.replace(/[^\x20-\x7E]/g, " ").replace(/\s+/g, " ").trim();
  const buf = Buffer.from(ascii, "utf8");
  if (buf.length <= maxBytes) return ascii;
  return buf.subarray(0, maxBytes).toString("utf8").trim();
}

export async function buildZeroSolMemoAttestationTx(
  signerAddress: string,
  memoPayload: string
): Promise<{ transactionBase64: string; memoText: string; blockhash: string }> {
  if (!isValidSolanaAddress(signerAddress)) {
    throw new Error("Invalid Solana signer public key");
  }
  const signer = new PublicKey(signerAddress);
  const memoText = sanitizeMemoText(memoPayload, 480);
  const bhRes = await rpcCall<{ value?: { blockhash?: string } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const blockhash = bhRes?.value?.blockhash;
  if (!blockhash || typeof blockhash !== "string") {
    throw new Error(`Solana RPC did not return a valid recent blockhash (${safeHostname(getSolanaRpcUrl())})`);
  }

  const ix = new TransactionInstruction({
    programId: MEMO_V2_PROGRAM_ID,
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: Buffer.from(memoText, "utf8"),
  });
  const tx = new Transaction({ feePayer: signer, recentBlockhash: blockhash }).add(ix);
  const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return {
    transactionBase64: serialized.toString("base64"),
    memoText,
    blockhash,
  };
}
