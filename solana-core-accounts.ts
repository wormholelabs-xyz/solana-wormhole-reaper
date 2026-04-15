/// Audit Wormhole Core Bridge account totals on Solana.
///
/// Counts all Core Bridge account types and reports the total lamports locked
/// in each.
///
/// Environment variables:
///   RPC_URL  – Solana JSON-RPC endpoint (must support getProgramAccountsV2)
///
/// Usage:
///   RPC_URL=https://... bun run solana_core_accounts.ts [--network mainnet|devnet]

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

const NETWORKS: Record<string, { programId: string }> = {
  mainnet: {
    programId: "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth",
  },
  devnet: {
    programId: "3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5",
  },
};

const PAGE_SIZE = 10000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function utf8ToBase58(utf8: string): string {
  return getBase58Decoder().decode(getUtf8Encoder().encode(utf8));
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

    // If we got HTML back, it's a rate limit or error page
    if (text.trimStart().startsWith("<")) {
      if (attempt === retries)
        throw new Error(`Rate limited after ${retries} attempts`);
      process.stderr.write(
        `\r  [rate limited, retrying in ${delayMs}ms... attempt ${attempt}/${retries}]`,
      );
      await new Promise((r) => setTimeout(r, delayMs * attempt)); // exponential backoff
      continue;
    }

    const json = JSON.parse(text);
    if (json.error) throw new Error(JSON.stringify(json.error));
    return json;
  }
}

// ---------------------------------------------------------------------------
// Paginated fetch
// ---------------------------------------------------------------------------

async function getProgramAccountsPaginated(
  rpcUrl: string,
  programId: string,
  label: string,
  filters: object[],
) {
  const total = { count: 0, lamports: 0n };
  let paginationKey;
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
          dataSlice: { offset: 0, length: 0 },
          filters,
          limit: PAGE_SIZE,
          ...(paginationKey ? { paginationKey } : {}),
        },
      ],
    });

    const accounts = json.result?.accounts ?? [];
    paginationKey = json.result?.paginationKey;
    total.count += accounts.length;
    total.lamports += accounts.reduce(
      (sum: bigint, a: any) => sum + BigInt(a.account.lamports),
      0n,
    );
    page++;

    const sol = (Number(total.lamports) / 1e9).toFixed(4);
    process.stderr.write(
      `\r${label}: page ${page}, accounts ${total.count.toLocaleString()}, lamports ${total.lamports.toLocaleString()} (${sol} SOL)`,
    );
  } while (paginationKey);

  process.stderr.write("\n");
  return total;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);

  let network = "mainnet";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--network" || args[i] === "-n") {
      network = args[++i];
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

  console.error(`Network: ${network} | Program: ${config.programId}`);

  const accountTypes = [
    {
      label: "PostedVAA",
      filters: [{ memcmp: { offset: 0, bytes: utf8ToBase58("vaa") } }],
    },
    {
      label: "PostedMessage",
      filters: [{ memcmp: { offset: 0, bytes: utf8ToBase58("msg") } }],
    },
    {
      label: "PostedMessageUnreliable",
      filters: [{ memcmp: { offset: 0, bytes: utf8ToBase58("msu") } }],
    },
    {
      label: "SignatureSet",
      filters: [{ dataSize: 59 }],
    },
  ];

  const results: { [label: string]: { count: number; lamports: bigint } } = {};
  for (const { label, filters } of accountTypes) {
    results[label] = await getProgramAccountsPaginated(
      rpcUrl,
      config.programId,
      label,
      filters,
    );
  }

  console.log("\n=== Summary ===");
  let grandCount = 0;
  let grandLamports = 0n;
  for (const [label, { count, lamports }] of Object.entries(results)) {
    const sol = (Number(lamports) / 1e9).toFixed(4);
    console.log(
      `${label.padEnd(28)} ${count.toLocaleString().padStart(12)} accounts   ${sol} SOL`,
    );
    grandCount += count;
    grandLamports += lamports;
  }
  console.log(
    `${"Total".padEnd(28)} ${grandCount.toLocaleString().padStart(12)} accounts   ${(Number(grandLamports) / 1e9).toFixed(4)} SOL`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
