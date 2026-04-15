/// Close Wormhole PostedMessage accounts on Solana using @solana/kit.
///
/// Environment variables:
///   RPC_URL  – Solana JSON-RPC endpoint (required)
///
/// Usage:
///   RPC_URL=https://api.mainnet-beta.solana.com \
///   bun run scripts/close-posted-messages.ts \
///     --network mainnet \
///     --key <base58-private-key> \
///     --messages <pubkey1> <pubkey2> ...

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

// Instruction discriminator for ClosePostedMessage (enum index 9 in the
// solitaire dispatch, borsh-serialized as a single byte).
const CLOSE_POSTED_MESSAGE_DATA = new Uint8Array([9]);

// A single close_posted_message ix uses 6 accounts. With shared accounts
// (bridge, fee_collector, clock, event_authority, program) deduplicated in the
// compiled message, each additional ix only adds 1 unique message key (32 bytes)
// + 1 ix body (10 bytes) = 42 bytes per ix. The first ix compiles to 338 bytes
// so 22 ixs = 1220 bytes, within the 1232-byte v0 packet limit.
const MAX_IX_PER_TX = 22;

// ---------------------------------------------------------------------------
// PDA helpers
// ---------------------------------------------------------------------------

async function findPda(
  seeds: string[],
  programId: Address,
): Promise<Address> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds,
  });
  return addr;
}

// ---------------------------------------------------------------------------
// Build one close_posted_message instruction
// ---------------------------------------------------------------------------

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
      { address: bridgePda, role: 1 /* WritableAccount */ },
      { address: messageAccount, role: 1 /* WritableAccount */ },
      { address: feeCollectorPda, role: 1 /* WritableAccount */ },
      { address: CLOCK_SYSVAR, role: 0 /* ReadonlyAccount */ },
      { address: eventAuthorityPda, role: 0 /* ReadonlyAccount */ },
      { address: programId, role: 0 /* ReadonlyAccount */ },
    ],
    data: CLOSE_POSTED_MESSAGE_DATA,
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

  // Parse args
  let network = "mainnet";
  let keyB58 = "";
  const messages: string[] = [];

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
      case "--messages":
      case "-m":
        i++;
        while (i < args.length && !args[i].startsWith("-")) {
          messages.push(args[i++]);
        }
        i--; // back up so the loop increment lands on the next flag
        break;
      default:
        if (!args[i].startsWith("-")) messages.push(args[i]);
    }
  }

  if (!keyB58) {
    console.error("Missing --key <base58-private-key>");
    process.exit(1);
  }
  if (messages.length === 0) {
    console.error("Missing --messages <pubkey> ...");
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
    `Network: ${network} | Program: ${config.programId} | Messages: ${messages.length}`,
  );

  // Decode private key (base58 -> 64-byte ed25519 key pair)
  const keyBytes = getBase58Encoder().encode(keyB58);
  const signer = await createKeyPairSignerFromBytes(keyBytes);
  console.log(`Payer: ${signer.address}`);

  // Build instructions
  const ixs: Instruction[] = [];
  for (const msg of messages) {
    ixs.push(await buildCloseIx(config.programId, address(msg)));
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
