/// Close Wormhole SignatureSet + PostedVAA account pairs on Solana using @solana/kit.
///
/// Takes a list of SignatureSet public keys, fetches the on-chain data to derive
/// the corresponding PostedVAA and GuardianSet PDAs, then submits batched
/// close_signature_set_and_posted_vaa transactions.
///
/// Environment variables:
///   RPC_URL  – Solana JSON-RPC endpoint (required)
///
/// Usage:
///   RPC_URL=https://... bun run close-signature-sets-and-posted-vaas.ts \
///     --network mainnet \
///     --key <base58-private-key> \
///     --signature-sets <pubkey1> <pubkey2> ...

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  exit(code?: number): never;
};

import {
  address,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  createKeyPairSignerFromBytes,
  type Address,
  type Instruction,
} from "@solana/kit";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const NETWORKS: Record<string, { programId: Address }> = {
  mainnet: {
    programId: address("worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth"),
  },
  devnet: {
    programId: address("3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5"),
  },
};

const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");

// Instruction discriminator for CloseSignatureSetAndPostedVAA (enum index 10
// in the solitaire dispatch, borsh-serialized as a single byte).
const CLOSE_SIG_SET_AND_VAA_DATA = new Uint8Array([10]);

// Each close_signature_set_and_posted_vaa ix uses 8 accounts. Shared accounts
// (bridge, guardian_set, fee_collector, clock, event_authority, program) are
// deduplicated; each additional ix adds 2 unique keys (signature_set +
// posted_vaa = 64 bytes) + 1 ix body (12 bytes) = 76 bytes per ix. The first
// ix compiles to 404 bytes, so 11 ixs = 1164 bytes within the 1232-byte limit.
const MAX_IX_PER_TX = 11;

// Max accounts per getMultipleAccounts RPC call.
const MULTI_ACCOUNT_BATCH = 100;

// ---------------------------------------------------------------------------
// PDA helpers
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

// ---------------------------------------------------------------------------
// SignatureSet parsing
// ---------------------------------------------------------------------------

// SignatureSetData (Borsh-serialized):
//   Vec<bool> signatures       4 + N bytes
//   [u8; 32]  hash             32 bytes
//   u32       guardian_set_index 4 bytes
//
// For a 19-guardian set: total 59 bytes.

interface SigSetInfo {
  pubkey: Address;
  hash: Uint8Array;
  guardianSetIndex: number;
}

function parseSignatureSet(data: Uint8Array): {
  hash: Uint8Array;
  guardianSetIndex: number;
} {
  const sigCount =
    (data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24)) >>> 0;
  const hashOffset = 4 + sigCount;
  const hash = data.slice(hashOffset, hashOffset + 32);
  const idxOffset = hashOffset + 32;
  const guardianSetIndex =
    (data[idxOffset] |
      (data[idxOffset + 1] << 8) |
      (data[idxOffset + 2] << 16) |
      (data[idxOffset + 3] << 24)) >>>
    0;
  return { hash, guardianSetIndex };
}

function base64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// Batch-fetch SignatureSet account data
// ---------------------------------------------------------------------------

async function fetchSignatureSetData(
  rpcUrl: string,
  pubkeys: Address[],
): Promise<SigSetInfo[]> {
  const results: SigSetInfo[] = [];

  for (let i = 0; i < pubkeys.length; i += MULTI_ACCOUNT_BATCH) {
    const batch = pubkeys.slice(i, i + MULTI_ACCOUNT_BATCH);
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getMultipleAccounts",
        params: [batch, { encoding: "base64" }],
      }),
    });
    const json = await res.json();
    if (json.error) throw new Error(JSON.stringify(json.error));

    const accounts = json.result?.value ?? [];
    for (let j = 0; j < batch.length; j++) {
      const acct = accounts[j];
      if (!acct) {
        console.error(`  SignatureSet ${batch[j]} not found, skipping`);
        continue;
      }
      const data = base64ToBytes(acct.data[0]);
      const { hash, guardianSetIndex } = parseSignatureSet(data);
      results.push({ pubkey: batch[j], hash, guardianSetIndex });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Build one close_signature_set_and_posted_vaa instruction
// ---------------------------------------------------------------------------

async function buildCloseIx(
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
      { address: bridgePda, role: 1 /* WritableAccount */ },
      { address: signatureSet, role: 1 /* WritableAccount */ },
      { address: postedVaaPda, role: 1 /* WritableAccount */ },
      { address: guardianSetPda, role: 0 /* ReadonlyAccount */ },
      { address: feeCollectorPda, role: 1 /* WritableAccount */ },
      { address: CLOCK_SYSVAR, role: 0 /* ReadonlyAccount */ },
      { address: eventAuthorityPda, role: 0 /* ReadonlyAccount */ },
      { address: programId, role: 0 /* ReadonlyAccount */ },
    ],
    data: CLOSE_SIG_SET_AND_VAA_DATA,
  };
}

// ---------------------------------------------------------------------------
// Chunk helper
// ---------------------------------------------------------------------------

function chunk<T>(arr: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);

  let network = "mainnet";
  let keyB58 = "";
  const signatureSets: string[] = [];

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--network":
      case "-n":
        network = args[++i];
        break;
      case "--key":
      case "-k":
        keyB58 = args[++i];
        break;
      case "--signature-sets":
      case "-s":
        i++;
        while (i < args.length && !args[i].startsWith("-")) {
          signatureSets.push(args[i++]);
        }
        i--;
        break;
      default:
        if (!args[i].startsWith("-")) signatureSets.push(args[i]);
    }
  }

  if (!keyB58) {
    console.error("Missing --key <base58-private-key>");
    process.exit(1);
  }
  if (signatureSets.length === 0) {
    console.error("Missing --signature-sets <pubkey> ...");
    process.exit(1);
  }

  const rpcUrl = process.env.RPC_URL;
  if (!rpcUrl) {
    console.error("Missing RPC_URL environment variable");
    process.exit(1);
  }

  const config = NETWORKS[network];
  if (!config) {
    console.error(`Unknown network "${network}". Use "mainnet" or "devnet".`);
    process.exit(1);
  }

  console.log(
    `Network: ${network} | Program: ${config.programId} | SignatureSets: ${signatureSets.length}`,
  );

  // Decode private key
  const keyBytes = getBase58Encoder().encode(keyB58);
  const signer = await createKeyPairSignerFromBytes(keyBytes);
  console.log(`Payer: ${signer.address}`);

  // Fetch SignatureSet account data
  console.log("Fetching SignatureSet account data...");
  const sigSetAddresses = signatureSets.map((s) => address(s));
  const sigSetData = await fetchSignatureSetData(rpcUrl, sigSetAddresses);
  console.log(
    `  Resolved ${sigSetData.length}/${signatureSets.length} SignatureSets`,
  );

  // Build instructions
  const ixs: Instruction[] = [];
  for (const { pubkey, hash, guardianSetIndex } of sigSetData) {
    ixs.push(
      await buildCloseIx(config.programId, pubkey, hash, guardianSetIndex),
    );
  }

  // Chunk into transactions
  const batches = chunk(ixs, MAX_IX_PER_TX);
  console.log(
    `Splitting into ${batches.length} transaction(s) (max ${MAX_IX_PER_TX} ixs each)`,
  );

  // Send
  const rpc = createSolanaRpc(rpcUrl);

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const { value: latestBlockhash } = await rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();

    const msg0 = createTransactionMessage({ version: 0 });
    const msg1 = setTransactionMessageFeePayerSigner(signer, msg0);
    const msg2 = setTransactionMessageLifetimeUsingBlockhash(
      latestBlockhash,
      msg1,
    );
    const txMessage = appendTransactionMessageInstructions(batch, msg2);

    console.log(
      `Sending tx ${i + 1}/${batches.length} (${batch.length} ixs)...`,
    );

    const signed = await signTransactionMessageWithSigners(txMessage);
    const wireTransaction = getBase64EncodedWireTransaction(signed);
    const sig = await rpc
      .sendTransaction(wireTransaction, { encoding: "base64" })
      .send();

    const cluster = network === "mainnet" ? "" : `?cluster=${network}`;
    console.log(`  https://explorer.solana.com/tx/${sig}${cluster}`);
  }

  console.log("Done.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
