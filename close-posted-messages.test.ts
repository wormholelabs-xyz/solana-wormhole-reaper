import { test, expect } from "bun:test";
import {
  address,
  createTransactionMessage,
  generateKeyPairSigner,
  getProgramDerivedAddress,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  getTransactionMessageSize,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";

// Duplicated from close-posted-messages.ts so the test doesn't depend on
// exporting internals from a script entry-point.
const PROGRAM_ID = address("worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth");
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const CLOSE_POSTED_MESSAGE_DATA = new Uint8Array([9]);
const MAX_IX_PER_TX = 22;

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

/** Derive a unique address for a dummy message account. */
async function dummyMessageAddress(n: number): Promise<Address> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [`test_msg_${n}`],
  });
  return addr;
}

// v0 transaction size limit (1232 bytes).
const V0_TX_SIZE_LIMIT = 1232;

async function buildTxMessage(ixCount: number) {
  const signer = await generateKeyPairSigner();
  const ixs: Instruction[] = [];
  for (let i = 0; i < ixCount; i++) {
    ixs.push(await buildCloseIx(PROGRAM_ID, await dummyMessageAddress(i)));
  }

  const msg = createTransactionMessage({ version: 0 });
  const withPayer = setTransactionMessageFeePayerSigner(signer, msg);
  const withLifetime = setTransactionMessageLifetimeUsingBlockhash(
    {
      blockhash: "11111111111111111111111111111111" as Blockhash,
      lastValidBlockHeight: 0n,
    },
    withPayer,
  );
  return appendTransactionMessageInstructions(ixs, withLifetime);
}

test(`${MAX_IX_PER_TX} close instructions fit within the tx size limit`, async () => {
  const txMessage = await buildTxMessage(MAX_IX_PER_TX);
  const size = getTransactionMessageSize(txMessage);
  expect(size).toBeLessThanOrEqual(V0_TX_SIZE_LIMIT);
});

test(`${MAX_IX_PER_TX + 1} close instructions exceed the tx size limit`, async () => {
  const txMessage = await buildTxMessage(MAX_IX_PER_TX + 1);
  const size = getTransactionMessageSize(txMessage);
  expect(size).toBeGreaterThan(V0_TX_SIZE_LIMIT);
});
