/// Gather Wormhole SignatureSet accounts eligible for
/// close_signature_set_and_posted_vaa.
///
/// A SignatureSet is eligible when either:
///   1. Its corresponding PostedVAA exists and submission_time is past the
///      retention period, OR
///   2. Its corresponding PostedVAA does not exist and the guardian set that
///      produced the signatures has expired.
///
/// Prints eligible SignatureSet pubkeys to stdout.
///
/// Environment variables:
///   RPC_URL  – Solana JSON-RPC endpoint (must support getProgramAccountsV2)
///
/// Usage:
///   RPC_URL=https://... bun run gather-closeable-vaas.ts [--network mainnet|devnet] [--limit N]
///
/// Pipe into close-signature-sets-and-posted-vaas.ts:
///   RPC_URL=https://... bun run gather-closeable-vaas.ts --network mainnet \
///     | xargs bun run close-signature-sets-and-posted-vaas.ts \
///       --network mainnet --key <KEY> --signature-sets

import { getProgramDerivedAddress, type Address } from "@solana/kit";

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  stderr: { write(s: string): void };
  exit(code?: number): never;
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const NETWORKS: Record<
  string,
  { programId: string; retentionSeconds: number; guardianCount: number }
> = {
  mainnet: {
    programId: "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth",
    retentionSeconds: 30 * 24 * 60 * 60, // 30 days
    guardianCount: 19,
  },
  devnet: {
    programId: "3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5",
    retentionSeconds: 24 * 60 * 60, // 1 day
    guardianCount: 1,
  },
};

const PAGE_SIZE = 10000;

// Max accounts per getMultipleAccounts RPC call.
const MULTI_ACCOUNT_BATCH = 100;

// Legacy PostedVAA accounts with submission_time == 0 are treated on-chain as
// having this default timestamp (2026-04-10 in unix seconds).
const DEFAULT_SUBMISSION_TIME = 1775833078;

// Hardcoded rejection of the initial mainnet guardian set (index 0, created at
// timestamp 1628099186) — the on-chain check_active function always considers
// this set expired.
const INITIAL_MAINNET_GS_INDEX = 0;
const INITIAL_MAINNET_GS_CREATION_TIME = 1628099186;

// SignatureSetData (Borsh-serialized):
//   Vec<bool> signatures         4 + N bytes
//   [u8; 32]  hash               32 bytes
//   u32       guardian_set_index  4 bytes
//
// Total = 40 + guardianCount bytes. The hash starts at offset 4 + guardianCount.
function sigSetDataSize(guardianCount: number): number {
  return 4 + guardianCount + 32 + 4;
}
function sigSetHashOffset(guardianCount: number): number {
  return 4 + guardianCount;
}

// GuardianSetData (Borsh-serialized):
//   u32                index             4 bytes
//   Vec<[u8; 20]>      keys              4 + N*20 bytes
//   u32                creation_time     4 bytes
//   u32                expiration_time   4 bytes
function gsCreationTimeOffset(keyCount: number): number {
  return 4 + 4 + keyCount * 20;
}
function gsExpirationTimeOffset(keyCount: number): number {
  return gsCreationTimeOffset(keyCount) + 4;
}

// PostedVAA account layout shares the same MessageData struct as PostedMessage,
// preceded by the 3-byte "vaa" tag. submission_time (u32 LE) is at offset 41.
const SUBMISSION_TIME_OFFSET = 41;
const SUBMISSION_TIME_LENGTH = 4;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function readU32LEFromBase64(b64: string): number {
  return readU32LE(base64ToBytes(b64), 0);
}

function u32BeBytes(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, n, false);
  return buf;
}

async function fetchWithRetry(
  rpcUrl: string,
  body: object,
  retries = 5,
  delayMs = 2000,
) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const text = await res.text();

    if (text.trimStart().startsWith("<")) {
      if (attempt === retries)
        throw new Error(`Rate limited after ${retries} attempts`);
      process.stderr.write(
        `\r  [rate limited, retrying in ${delayMs}ms... attempt ${attempt}/${retries}]`,
      );
      await new Promise((r) => setTimeout(r, delayMs * attempt));
      continue;
    }

    const json = JSON.parse(text);
    if (json.error) throw new Error(JSON.stringify(json.error));
    return json;
  }
}

// ---------------------------------------------------------------------------
// PDA derivation
// ---------------------------------------------------------------------------

async function derivePostedVaaPda(
  hash: Uint8Array,
  programId: string,
): Promise<string> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: programId as Address,
    seeds: ["PostedVAA", hash],
  });
  return addr;
}

async function deriveGuardianSetPda(
  index: number,
  programId: string,
): Promise<string> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: programId as Address,
    seeds: ["GuardianSet", u32BeBytes(index)],
  });
  return addr;
}

// ---------------------------------------------------------------------------
// Batch-check PostedVAA submission_times via getMultipleAccounts
// ---------------------------------------------------------------------------

type VaaStatus = "eligible" | "ineligible" | "no-vaa";

async function checkPostVaaStatus(
  rpcUrl: string,
  vaaPdas: string[],
  cutoff: number,
): Promise<VaaStatus[]> {
  const status: VaaStatus[] = new Array(vaaPdas.length).fill("ineligible");

  for (let i = 0; i < vaaPdas.length; i += MULTI_ACCOUNT_BATCH) {
    const batch = vaaPdas.slice(i, i + MULTI_ACCOUNT_BATCH);
    const json = await fetchWithRetry(rpcUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [
        batch,
        {
          encoding: "base64",
          dataSlice: {
            offset: SUBMISSION_TIME_OFFSET,
            length: SUBMISSION_TIME_LENGTH,
          },
        },
      ],
    });

    const accounts = json.result?.value ?? [];
    for (let j = 0; j < batch.length; j++) {
      const acct = accounts[j];
      if (!acct) {
        status[i + j] = "no-vaa";
        continue;
      }
      let submissionTime = readU32LEFromBase64(acct.data[0]);
      if (submissionTime === 0) submissionTime = DEFAULT_SUBMISSION_TIME;
      if (submissionTime <= cutoff) {
        status[i + j] = "eligible";
      }
    }
  }

  return status;
}

// ---------------------------------------------------------------------------
// Check guardian set expiry
// ---------------------------------------------------------------------------

// Cache: guardian_set_index → expired boolean. Persists across pages.
const guardianSetExpiryCache = new Map<number, boolean>();

async function isGuardianSetExpired(
  rpcUrl: string,
  programId: string,
  gsIndex: number,
  nowSeconds: number,
): Promise<boolean> {
  const cached = guardianSetExpiryCache.get(gsIndex);
  if (cached !== undefined) return cached;

  const pda = await deriveGuardianSetPda(gsIndex, programId);
  const json = await fetchWithRetry(rpcUrl, {
    jsonrpc: "2.0",
    id: 1,
    method: "getMultipleAccounts",
    params: [[pda], { encoding: "base64" }],
  });

  const acct = json.result?.value?.[0];
  if (!acct) {
    // GuardianSet account doesn't exist — treat as expired.
    guardianSetExpiryCache.set(gsIndex, true);
    return true;
  }

  const data = base64ToBytes(acct.data[0]);
  const index = readU32LE(data, 0);
  const keyCount = readU32LE(data, 4);
  const creationTime = readU32LE(data, gsCreationTimeOffset(keyCount));
  const expirationTime = readU32LE(data, gsExpirationTimeOffset(keyCount));

  // Matches the on-chain check_active logic:
  // 1. Hardcoded rejection of initial mainnet guardian set.
  // 2. expiration_time != 0 && expiration_time < now.
  const expired =
    (index === INITIAL_MAINNET_GS_INDEX &&
      creationTime === INITIAL_MAINNET_GS_CREATION_TIME) ||
    (expirationTime !== 0 && expirationTime < nowSeconds);

  guardianSetExpiryCache.set(gsIndex, expired);
  return expired;
}

// ---------------------------------------------------------------------------
// Paginated fetch with retention filter
// ---------------------------------------------------------------------------

async function gatherCloseable(
  rpcUrl: string,
  programId: string,
  guardianCount: number,
  cutoff: number,
  nowSeconds: number,
  remaining: number,
): Promise<string[]> {
  const closeable: string[] = [];
  let totalScanned = 0;
  let paginationKey: string | undefined;
  let page = 0;
  const dataSize = sigSetDataSize(guardianCount);
  const hashOffset = sigSetHashOffset(guardianCount);
  const label = `SignatureSet (${guardianCount} guardians)`;

  do {
    // Fetch a page of SignatureSet accounts. DataSlice covers 36 bytes
    // starting at the hash: 32 bytes hash + 4 bytes guardian_set_index.
    const json = await fetchWithRetry(rpcUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "getProgramAccountsV2",
      params: [
        programId,
        {
          encoding: "base64",
          dataSlice: { offset: hashOffset, length: 36 },
          filters: [{ dataSize }],
          limit: PAGE_SIZE,
          ...(paginationKey ? { paginationKey } : {}),
        },
      ],
    });

    const accounts: { pubkey: string; account: { data: [string, string] } }[] =
      json.result?.accounts ?? [];
    paginationKey = json.result?.paginationKey;
    page++;
    totalScanned += accounts.length;

    // Parse hash and guardian_set_index from each SignatureSet.
    const sigSets: {
      pubkey: string;
      hash: Uint8Array;
      guardianSetIndex: number;
    }[] = [];
    const vaaPdas: string[] = [];
    for (const a of accounts) {
      const sliceData = base64ToBytes(a.account.data[0]);
      const hash = sliceData.slice(0, 32);
      const guardianSetIndex = readU32LE(sliceData, 32);
      sigSets.push({ pubkey: a.pubkey, hash, guardianSetIndex });
      vaaPdas.push(await derivePostedVaaPda(hash, programId));
    }

    // Batch-check PostedVAA submission_times.
    const vaaStatus = await checkPostVaaStatus(rpcUrl, vaaPdas, cutoff);

    // For "no-vaa" entries, check guardian set expiry.
    for (let k = 0; k < sigSets.length; k++) {
      let eligible = vaaStatus[k] === "eligible";
      if (!eligible && vaaStatus[k] === "no-vaa") {
        eligible = await isGuardianSetExpired(
          rpcUrl,
          programId,
          sigSets[k].guardianSetIndex,
          nowSeconds,
        );
      }
      if (eligible) {
        closeable.push(sigSets[k].pubkey);
        if (closeable.length >= remaining) {
          process.stderr.write(
            `\r${label}: page ${page}, scanned ${totalScanned.toLocaleString()}, closeable ${closeable.length.toLocaleString()} (limit reached)`,
          );
          process.stderr.write("\n");
          return closeable;
        }
      }
    }

    process.stderr.write(
      `\r${label}: page ${page}, scanned ${totalScanned.toLocaleString()}, closeable ${closeable.length.toLocaleString()}`,
    );
  } while (paginationKey);

  process.stderr.write("\n");
  return closeable;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);

  let network = "mainnet";
  let limit = Infinity;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--network" || args[i] === "-n") {
      network = args[++i];
    } else if (args[i] === "--limit" || args[i] === "-l") {
      limit = parseInt(args[++i], 10);
    }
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

  const nowSeconds = Math.floor(Date.now() / 1000);
  const cutoff = nowSeconds - config.retentionSeconds;
  const cutoffDate = new Date(cutoff * 1000).toISOString();

  console.error(`Network: ${network} | Program: ${config.programId}`);
  console.error(
    `Retention: ${config.retentionSeconds}s | Cutoff: ${cutoffDate}`,
  );

  const keys = await gatherCloseable(
    rpcUrl,
    config.programId,
    config.guardianCount,
    cutoff,
    nowSeconds,
    limit,
  );
  for (const pk of keys) {
    console.log(pk);
  }

  console.error(`\nTotal closeable: ${keys.length.toLocaleString()}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
