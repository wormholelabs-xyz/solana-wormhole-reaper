/// Integration test: proves the on-chain Wormhole program rejects
/// close_posted_message for a PostedMessage still within the retention window.
///
/// Requires:
///   RPC_URL  – Solana JSON-RPC endpoint
///   NETWORK  – "mainnet" or "devnet" (default: "mainnet")
///
/// Run:
///   RPC_URL=https://... NETWORK=devnet \
///     bun test close-posted-messages.integration.test.ts

import { test, expect } from "bun:test";
import {
  address,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  type Address,
  type Blockhash,
  type Instruction,
  type SignatureBytes,
} from "@solana/kit";

// ---------------------------------------------------------------------------
// Config (duplicated from close-posted-messages.ts)
// ---------------------------------------------------------------------------

const NETWORKS: Record<
  string,
  { programId: Address; retentionSeconds: number }
> = {
  mainnet: {
    programId: address("worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth"),
    retentionSeconds: 30 * 24 * 60 * 60,
  },
  devnet: {
    programId: address("3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5"),
    retentionSeconds: 24 * 60 * 60,
  },
};

const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const CLOSE_POSTED_MESSAGE_DATA = new Uint8Array([9]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function findPda(seeds: string[], programId: Address): Promise<Address> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds,
  });
  return addr;
}

async function buildCloseIx(
  programId: Address,
  messageAccount: Address,
): Promise<Instruction> {
  const bridgePda = await findPda(["Bridge"], programId);
  const feeCollectorPda = await findPda(["fee_collector"], programId);
  const eventAuthorityPda = await findPda(["__event_authority"], programId);
  return {
    programAddress: programId,
    accounts: [
      { address: bridgePda, role: 1 },
      { address: messageAccount, role: 1 },
      { address: feeCollectorPda, role: 1 },
      { address: CLOCK_SYSVAR, role: 0 },
      { address: eventAuthorityPda, role: 0 },
      { address: programId, role: 0 },
    ],
    data: CLOSE_POSTED_MESSAGE_DATA,
  };
}

async function rpcCall(rpcUrl: string, method: string, params: unknown) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result;
}

function base64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function readU32LE(data: Uint8Array, offset: number): number {
  return (
    (data[offset] |
      (data[offset + 1] << 8) |
      (data[offset + 2] << 16) |
      (data[offset + 3] << 24)) >>>
    0
  );
}

// ---------------------------------------------------------------------------
// Find a recent PostedMessage by scanning recent core bridge transactions
// ---------------------------------------------------------------------------

interface SearchResult {
  messagePubkey: string;
  feePayer: string; // an on-chain account we can reuse for simulation
}

async function findRecentPostedMessage(
  rpcUrl: string,
  programId: Address,
  cutoff: number,
  nowSeconds: number,
): Promise<SearchResult | undefined> {
  // Get recent transaction signatures for the core bridge program.
  const sigs = await rpcCall(rpcUrl, "getSignaturesForAddress", [
    programId,
    { limit: 20 },
  ]);

  // Collect unique account keys touched by these transactions, and remember
  // the fee payer (first account key) from the first successful tx.
  const candidateKeys = new Set<string>();
  let feePayer: string | undefined;
  for (const { signature, err } of sigs) {
    if (err) continue;
    const tx = await rpcCall(rpcUrl, "getTransaction", [
      signature,
      { encoding: "json", maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx) continue;
    const keys: string[] = tx.transaction.message.accountKeys;
    if (!feePayer) feePayer = keys[0];
    for (const key of keys) {
      if (key !== String(programId)) candidateKeys.add(key);
    }
  }

  if (!feePayer) return undefined;

  // Batch-check candidates: fetch the first 45 bytes (3 tag + 38 fields
  // through submission_time at offset 41–44).
  const keys = [...candidateKeys];
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const result = await rpcCall(rpcUrl, "getMultipleAccounts", [
      batch,
      { encoding: "base64", dataSlice: { offset: 0, length: 45 } },
    ]);
    const accounts = result.value ?? [];
    for (let j = 0; j < batch.length; j++) {
      const acct = accounts[j];
      if (!acct || acct.owner !== String(programId)) continue;
      const data = base64ToBytes(acct.data[0]);
      if (data.length < 45) continue;
      // Check "msg" tag (0x6d 0x73 0x67)
      if (data[0] !== 0x6d || data[1] !== 0x73 || data[2] !== 0x67) continue;
      const submissionTime = readU32LE(data, 41);
      if (submissionTime > cutoff && submissionTime <= nowSeconds) {
        return { messagePubkey: batch[j], feePayer };
      }
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

const RPC_URL = process.env.RPC_URL;

test.skipIf(!RPC_URL)(
  "close_posted_message rejects a message within the retention period",
  async () => {
    const rpcUrl = RPC_URL!;
    const network = process.env.NETWORK ?? "mainnet";
    const config = NETWORKS[network];
    if (!config) throw new Error(`Unknown network "${network}"`);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const cutoff = nowSeconds - config.retentionSeconds;

    // Find a PostedMessage within retention by scanning recent core bridge txs.
    // Also returns the fee payer from a recent tx so we can reuse an account
    // that actually exists on-chain for simulation.
    const found = await findRecentPostedMessage(
      rpcUrl,
      config.programId,
      cutoff,
      nowSeconds,
    );

    if (!found) {
      console.warn(
        "No PostedMessage within retention found in recent transactions",
      );
      return;
    }

    // Build a close_posted_message transaction. We use the fee payer address
    // from a recent on-chain tx so that the account exists during simulation
    // (sigVerify: false means we don't need the real private key).
    const ix = await buildCloseIx(
      config.programId,
      address(found.messagePubkey),
    );
    const msg = createTransactionMessage({ version: 0 });
    const m1 = setTransactionMessageFeePayer(address(found.feePayer), msg);
    const m2 = setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: "11111111111111111111111111111111" as Blockhash,
        lastValidBlockHeight: 0n,
      },
      m1,
    );
    const txMsg = appendTransactionMessageInstructions([ix], m2);

    // Compile and fill in a dummy 64-byte signature. The simulation runs
    // with sigVerify: false so the actual bytes don't matter.
    const compiled = compileTransaction(txMsg);
    const fakeSignature = new Uint8Array(64) as SignatureBytes;
    const signatures = { ...compiled.signatures };
    for (const addr of Object.keys(signatures)) {
      signatures[addr as Address] = fakeSignature;
    }
    const wireTx = getBase64EncodedWireTransaction({ ...compiled, signatures });

    // Simulate the transaction. replaceRecentBlockhash injects a valid
    // blockhash; sigVerify: false skips signature checks.
    const simResult = await rpcCall(rpcUrl, "simulateTransaction", [
      wireTx,
      {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
      },
    ]);

    // The simulation must have failed with a program error.
    const err = simResult.value.err;
    const logs: string[] = simResult.value.logs ?? [];
    expect(err).not.toBeNull();

    // Log details on unexpected error shape for debugging.
    if (!err.InstructionError) {
      console.error("Unexpected simulation error:", JSON.stringify(err));
      console.error("Logs:", logs);
    }

    expect(err).toHaveProperty("InstructionError");

    // The solitaire framework maps the Custom(21) error to Custom(0) in the
    // instruction error, but the original error code is preserved in the
    // program logs as "Error: Custom(21)".
    const hasRetentionLog = logs.some((line: string) =>
      line.includes("Custom(21)"),
    );
    expect(hasRetentionLog).toBe(true);
  },
  30_000,
);
