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

// Duplicated from close-signature-sets-and-posted-vaas.ts so the test doesn't
// depend on exporting internals from a script entry-point.
const PROGRAM_ID = address("worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth");
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const CLOSE_SIG_SET_AND_VAA_DATA = new Uint8Array([10]);
const MAX_IX_PER_TX = 11;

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

async function dummyHash(n: number): Promise<Uint8Array> {
  const hash = new Uint8Array(32);
  new DataView(hash.buffer).setUint32(0, n, false);
  return hash;
}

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

async function dummySigSetAddress(n: number): Promise<Address> {
  const [addr] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [`test_sigset_${n}`],
  });
  return addr;
}

const V0_TX_SIZE_LIMIT = 1232;

// All ixs share the same guardian_set_index (common case on-chain).
const SHARED_GUARDIAN_SET_INDEX = 4;

async function buildTxMessage(ixCount: number) {
  const signer = await generateKeyPairSigner();
  const ixs: Instruction[] = [];
  for (let i = 0; i < ixCount; i++) {
    const hash = await dummyHash(i);
    const sigSet = await dummySigSetAddress(i);
    ixs.push(
      await buildCloseIx(PROGRAM_ID, sigSet, hash, SHARED_GUARDIAN_SET_INDEX),
    );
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

test(`${MAX_IX_PER_TX} close VAA instructions fit within the tx size limit`, async () => {
  const txMessage = await buildTxMessage(MAX_IX_PER_TX);
  const size = getTransactionMessageSize(txMessage);
  expect(size).toBeLessThanOrEqual(V0_TX_SIZE_LIMIT);
});

test(`${MAX_IX_PER_TX + 1} close VAA instructions exceed the tx size limit`, async () => {
  const txMessage = await buildTxMessage(MAX_IX_PER_TX + 1);
  const size = getTransactionMessageSize(txMessage);
  expect(size).toBeGreaterThan(V0_TX_SIZE_LIMIT);
});
