/// Integration test: proves the on-chain Wormhole program rejects
/// close_signature_set_and_posted_vaa for a PostedVAA still within the
/// retention window.
///
/// Requires:
///   RPC_URL  – Solana JSON-RPC endpoint
///   NETWORK  – "mainnet" or "devnet" (default: "mainnet")
///
/// Run:
///   RPC_URL=https://... NETWORK=devnet \
///     bun test close-signature-sets-and-posted-vaas.integration.test.ts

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
// Config
// ---------------------------------------------------------------------------

const NETWORKS: Record<
  string,
  { programId: Address; retentionSeconds: number; guardianCount: number }
> = {
  mainnet: {
    programId: address("worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth"),
    retentionSeconds: 30 * 24 * 60 * 60,
    guardianCount: 19,
  },
  devnet: {
    programId: address("3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5"),
    retentionSeconds: 24 * 60 * 60,
    guardianCount: 1,
  },
};

const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const CLOSE_SIG_SET_AND_VAA_DATA = new Uint8Array([10]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function findPda(
  seeds: (string | Uint8Array)[],
  programId: Address,
): Promise<Address> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds,
  });
  return addr;
}

function u32BeBytes(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, n, false);
  return buf;
}

async function buildCloseVaaIx(
  programId: Address,
  signatureSet: Address,
  hash: Uint8Array,
  guardianSetIndex: number,
): Promise<Instruction> {
  const bridgePda = await findPda(["Bridge"], programId);
  const postedVaaPda = await findPda(["PostedVAA", hash], programId);
  const guardianSetPda = await findPda(
    ["GuardianSet", u32BeBytes(guardianSetIndex)],
    programId,
  );
  const feeCollectorPda = await findPda(["fee_collector"], programId);
  const eventAuthorityPda = await findPda(["__event_authority"], programId);

  return {
    programAddress: programId,
    accounts: [
      { address: bridgePda, role: 1 },
      { address: signatureSet, role: 1 },
      { address: postedVaaPda, role: 1 },
      { address: guardianSetPda, role: 0 },
      { address: feeCollectorPda, role: 1 },
      { address: CLOCK_SYSVAR, role: 0 },
      { address: eventAuthorityPda, role: 0 },
      { address: programId, role: 0 },
    ],
    data: CLOSE_SIG_SET_AND_VAA_DATA,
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
// Find a recent SignatureSet with a PostedVAA within retention
// ---------------------------------------------------------------------------

interface SearchResult {
  signatureSetPubkey: string;
  hash: Uint8Array;
  guardianSetIndex: number;
  feePayer: string;
}

async function findRecentSignatureSet(
  rpcUrl: string,
  programId: Address,
  guardianCount: number,
  cutoff: number,
  nowSeconds: number,
): Promise<SearchResult | undefined> {
  const sigSetDataSize = 4 + guardianCount + 32 + 4;
  const hashOffset = 4 + guardianCount;

  // Get recent transaction signatures for the core bridge program.
  const sigs = await rpcCall(rpcUrl, "getSignaturesForAddress", [
    programId,
    { limit: 20 },
  ]);

  // Collect unique account keys touched by these transactions.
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

  // Batch-check candidates for SignatureSet accounts. Fetch full data since
  // SignatureSets are small (e.g. 59 bytes for 19-guardian sets).
  const keys = [...candidateKeys];
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const result = await rpcCall(rpcUrl, "getMultipleAccounts", [
      batch,
      { encoding: "base64" },
    ]);
    const accounts = result.value ?? [];
    for (let j = 0; j < batch.length; j++) {
      const acct = accounts[j];
      if (!acct || acct.owner !== String(programId)) continue;
      const data = base64ToBytes(acct.data[0]);
      if (data.length !== sigSetDataSize) continue;

      // Parse hash and guardian_set_index.
      const hash = data.slice(hashOffset, hashOffset + 32);
      const guardianSetIndex = readU32LE(data, hashOffset + 32);

      // Derive the PostedVAA PDA and check its submission_time.
      const [postedVaaPda] = await getProgramDerivedAddress({
        programAddress: programId,
        seeds: ["PostedVAA", hash],
      });
      const vaaResult = await rpcCall(rpcUrl, "getMultipleAccounts", [
        [postedVaaPda],
        { encoding: "base64", dataSlice: { offset: 41, length: 4 } },
      ]);
      const vaaAcct = vaaResult.value?.[0];
      if (!vaaAcct) continue;

      const submissionTime = readU32LE(base64ToBytes(vaaAcct.data[0]), 0);
      if (submissionTime > cutoff && submissionTime <= nowSeconds) {
        return {
          signatureSetPubkey: batch[j],
          hash,
          guardianSetIndex,
          feePayer,
        };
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
  "close_signature_set_and_posted_vaa rejects a VAA within the retention period",
  async () => {
    const rpcUrl = RPC_URL!;
    const network = process.env.NETWORK ?? "mainnet";
    const config = NETWORKS[network];
    if (!config) throw new Error(`Unknown network "${network}"`);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const cutoff = nowSeconds - config.retentionSeconds;

    const found = await findRecentSignatureSet(
      rpcUrl,
      config.programId,
      config.guardianCount,
      cutoff,
      nowSeconds,
    );

    if (!found) {
      console.warn(
        "No SignatureSet with PostedVAA within retention found in recent transactions",
      );
      return;
    }

    // Build a close_signature_set_and_posted_vaa transaction.
    const ix = await buildCloseVaaIx(
      config.programId,
      address(found.signatureSetPubkey),
      found.hash,
      found.guardianSetIndex,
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

    const compiled = compileTransaction(txMsg);
    const fakeSignature = new Uint8Array(64) as SignatureBytes;
    const signatures = { ...compiled.signatures };
    for (const addr of Object.keys(signatures)) {
      signatures[addr as Address] = fakeSignature;
    }
    const wireTx = getBase64EncodedWireTransaction({
      ...compiled,
      signatures,
    });

    // Simulate.
    const simResult = await rpcCall(rpcUrl, "simulateTransaction", [
      wireTx,
      {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
      },
    ]);

    const err = simResult.value.err;
    const logs: string[] = simResult.value.logs ?? [];
    expect(err).not.toBeNull();

    if (!err.InstructionError) {
      console.error("Unexpected simulation error:", JSON.stringify(err));
      console.error("Logs:", logs);
    }

    expect(err).toHaveProperty("InstructionError");

    // The program logs "Error: Custom(21)" for MessageWithinRetentionWindow.
    const hasRetentionLog = logs.some((line: string) =>
      line.includes("Custom(21)"),
    );
    expect(hasRetentionLog).toBe(true);
  },
  30_000,
);
