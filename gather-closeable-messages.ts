/// Gather Wormhole PostedMessage accounts past the retention period.
///
/// Fetches PostedMessage ("msg") and PostedMessageUnreliable ("msu") accounts
/// from the Wormhole core bridge, filters by submission_time against the
/// network retention period, and prints eligible pubkeys to stdout.
///
/// Environment variables:
///   RPC_URL  – Solana JSON-RPC endpoint (must support getProgramAccountsV2)
///
/// Usage:
///   RPC_URL=https://... bun run gather-closeable-messages.ts [--network mainnet|devnet] [--limit N]
///
/// Pipe into close-posted-messages.ts:
///   RPC_URL=https://... bun run gather-closeable-messages.ts --network mainnet \
///     | xargs bun run close-posted-messages.ts --network mainnet --key <KEY> --messages

import { getBase58Decoder, getUtf8Encoder } from "@solana/kit";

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
  { programId: string; retentionSeconds: number }
> = {
  mainnet: {
    programId: "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth",
    retentionSeconds: 30 * 24 * 60 * 60, // 30 days
  },
  devnet: {
    programId: "3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5",
    retentionSeconds: 24 * 60 * 60, // 1 day
  },
};

const PAGE_SIZE = 10000;

// PostedMessage / PostedMessageUnreliable account layout (Borsh-serialized
// MessageData, preceded by a 3-byte account discriminator tag):
//
//   offset  size  field
//   ------  ----  -------------------------
//        0     3  tag ("msg" or "msu")
//        3     1  vaa_version          u8
//        4     1  consistency_level    u8
//        5     4  vaa_time             u32 LE
//        9    32  vaa_signature_account Pubkey
//       41     4  submission_time      u32 LE  <-- used for retention check
//       45     4  nonce                u32 LE
//       49     8  sequence             u64 LE
//       57     2  emitter_chain        u16 LE
//       59    32  emitter_address      [u8; 32]
//       91   4+N  payload              Vec<u8>
const SUBMISSION_TIME_OFFSET = 41;
const SUBMISSION_TIME_LENGTH = 4;

const MESSAGE_TYPES = [
  { label: "PostedMessage", tag: "msg" },
  { label: "PostedMessageUnreliable", tag: "msu" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function utf8ToBase58(utf8: string): string {
  return getBase58Decoder().decode(getUtf8Encoder().encode(utf8));
}

function readU32LE(base64: string): number {
  const raw = atob(base64);
  return (
    ((raw.charCodeAt(0) |
      (raw.charCodeAt(1) << 8) |
      (raw.charCodeAt(2) << 16) |
      (raw.charCodeAt(3) << 24)) >>>
      0)
  );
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
// Paginated fetch with retention filter
// ---------------------------------------------------------------------------

async function gatherCloseable(
  rpcUrl: string,
  programId: string,
  label: string,
  tag: string,
  cutoff: number,
  remaining: number,
): Promise<string[]> {
  const closeable: string[] = [];
  let totalScanned = 0;
  let paginationKey: string | undefined;
  let page = 0;

  do {
    const json = await fetchWithRetry(rpcUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "getProgramAccountsV2",
      params: [
        programId,
        {
          encoding: "base64",
          dataSlice: {
            offset: SUBMISSION_TIME_OFFSET,
            length: SUBMISSION_TIME_LENGTH,
          },
          filters: [{ memcmp: { offset: 0, bytes: utf8ToBase58(tag) } }],
          limit: PAGE_SIZE,
          ...(paginationKey ? { paginationKey } : {}),
        },
      ],
    });

    const accounts = json.result?.accounts ?? [];
    paginationKey = json.result?.paginationKey;
    page++;
    totalScanned += accounts.length;

    for (const a of accounts) {
      const submissionTime = readU32LE(a.account.data[0]);
      if (submissionTime <= cutoff) {
        closeable.push(a.pubkey);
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

  console.error(
    `Network: ${network} | Program: ${config.programId}`,
  );
  console.error(
    `Retention: ${config.retentionSeconds}s | Cutoff: ${cutoffDate}`,
  );

  let totalCloseable = 0;
  let remaining = limit;

  for (const { label, tag } of MESSAGE_TYPES) {
    if (remaining <= 0) break;
    const keys = await gatherCloseable(
      rpcUrl,
      config.programId,
      label,
      tag,
      cutoff,
      remaining,
    );
    totalCloseable += keys.length;
    remaining -= keys.length;
    for (const pk of keys) {
      console.log(pk);
    }
  }

  console.error(`\nTotal closeable: ${totalCloseable.toLocaleString()}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
