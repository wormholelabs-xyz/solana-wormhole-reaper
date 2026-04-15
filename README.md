# Wormhole Core Bridge Account Cleanup

Scripts for inspecting and closing Wormhole Core Bridge accounts on Solana, reclaiming the rent SOL locked in them. Supports both `PostedMessage` cleanup via `close_posted_message` and `SignatureSet` + `PostedVAA` pair cleanup via `close_signature_set_and_posted_vaa` ([wormhole#4746](https://github.com/wormhole-foundation/wormhole/pull/4746)).

## Prerequisites

- [Bun](https://bun.sh/) runtime
- An RPC endpoint that supports `getProgramAccountsV2` (e.g. [Helius](https://helius.dev/)) for the gather and audit scripts

```bash
bun install
```

## Scripts

### `solana-core-accounts.ts` -- Audit account totals

Counts all Core Bridge account types (PostedVAA, PostedMessage, PostedMessageUnreliable, SignatureSet) and reports the total lamports locked in each.

```bash
RPC_URL=https://... bun run solana-core-accounts.ts --network mainnet
```

### `gather-closeable-messages.ts` -- Find closeable messages

Fetches `PostedMessage` and `PostedMessageUnreliable` accounts past the retention period and prints their public keys to stdout. Progress is written to stderr so the output is pipe-friendly.

Retention periods:

- **Mainnet**: 30 days
- **Devnet**: 1 day

```bash
# All expired messages
RPC_URL=https://... bun run gather-closeable-messages.ts --network mainnet

# First 100 only
RPC_URL=https://... bun run gather-closeable-messages.ts --network mainnet --limit 100

# Save to file
RPC_URL=https://... bun run gather-closeable-messages.ts --network mainnet > closeable.txt
```

| Flag        | Short | Default   | Description                     |
| ----------- | ----- | --------- | ------------------------------- |
| `--network` | `-n`  | `mainnet` | `mainnet` or `devnet`           |
| `--limit`   | `-l`  | unlimited | Max number of pubkeys to return |

### `close-posted-messages.ts` -- Close message accounts

Takes a list of `PostedMessage` account public keys and submits `close_posted_message` transactions to the Core Bridge program. Automatically batches into multiple transactions (up to 22 instructions each) to stay within Solana's 1232-byte v0 transaction size limit.

```bash
RPC_URL=https://... bun run close-posted-messages.ts \
  --network mainnet \
  --key <base58-private-key> \
  --messages <pubkey1> <pubkey2> ...
```

| Flag         | Short | Description                                                    |
| ------------ | ----- | -------------------------------------------------------------- |
| `--network`  | `-n`  | `mainnet` or `devnet` (default: `mainnet`)                     |
| `--key`      | `-k`  | Fee payer private key (base58-encoded 64-byte ed25519 keypair) |
| `--messages` | `-m`  | One or more PostedMessage account public keys                  |

### `gather-closeable-vaas.ts` -- Find closeable SignatureSet + PostedVAA pairs

Fetches `SignatureSet` accounts (19-guardian sets), derives the corresponding `PostedVAA` PDA for each, and checks whether the VAA's `submission_time` is past the retention period. Prints eligible SignatureSet pubkeys to stdout.

Accounts with `submission_time == 0` use the on-chain `DEFAULT_SUBMISSION_TIME` (2026-04-10) for comparison, matching the program's behavior.

```bash
# All expired signature sets
RPC_URL=https://... bun run gather-closeable-vaas.ts --network mainnet

# First 100 only
RPC_URL=https://... bun run gather-closeable-vaas.ts --network mainnet --limit 100
```

| Flag        | Short | Default   | Description                                  |
| ----------- | ----- | --------- | -------------------------------------------- |
| `--network` | `-n`  | `mainnet` | `mainnet` or `devnet`                        |
| `--limit`   | `-l`  | unlimited | Max number of SignatureSet pubkeys to return |

### `close-signature-sets-and-posted-vaas.ts` -- Close SignatureSet + PostedVAA pairs

Takes a list of `SignatureSet` public keys, fetches their on-chain data to derive the corresponding `PostedVAA` and `GuardianSet` PDAs, then submits batched `close_signature_set_and_posted_vaa` transactions. Up to 11 instructions per transaction.

```bash
RPC_URL=https://... bun run close-signature-sets-and-posted-vaas.ts \
  --network mainnet \
  --key <base58-private-key> \
  --signature-sets <pubkey1> <pubkey2> ...
```

| Flag               | Short | Description                                                    |
| ------------------ | ----- | -------------------------------------------------------------- |
| `--network`        | `-n`  | `mainnet` or `devnet` (default: `mainnet`)                     |
| `--key`            | `-k`  | Fee payer private key (base58-encoded 64-byte ed25519 keypair) |
| `--signature-sets` | `-s`  | One or more SignatureSet account public keys                   |

## End-to-end examples

Close expired messages:

```bash
export RPC_URL=https://...

bun run gather-closeable-messages.ts --network mainnet --limit 100 \
  | xargs bun run close-posted-messages.ts --network mainnet --key <KEY> --messages
```

Close expired SignatureSet + PostedVAA pairs:

```bash
export RPC_URL=https://...

bun run gather-closeable-vaas.ts --network mainnet --limit 100 \
  | xargs bun run close-signature-sets-and-posted-vaas.ts --network mainnet --key <KEY> --signature-sets
```

## Supported networks

| Network | Core Bridge Program                            |
| ------- | ---------------------------------------------- |
| Mainnet | `worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth`  |
| Devnet  | `3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5` |

## Tests

### Unit tests

```bash
bun test
```

Verifies that the transaction batching constants (`MAX_IX_PER_TX`) are the true maximums that fit within the v0 transaction size limit — 22 for `close_posted_message`, 11 for `close_signature_set_and_posted_vaa`.

### Integration tests

Prove that the on-chain Wormhole program rejects close attempts for accounts still within the retention window. These simulate transactions against a live cluster and check for the `Custom(21)` (`MessageWithinRetentionWindow`) error in the program logs.

```bash
RPC_URL=https://... NETWORK=devnet bun test close-posted-messages.integration.test.ts
RPC_URL=https://... NETWORK=devnet bun test close-signature-sets-and-posted-vaas.integration.test.ts
```

The tests scan recent core bridge transactions to find accounts within retention. Skipped automatically when `RPC_URL` is not set.

---

⚠ This software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License. Or plainly spoken - this is a very complex piece of software which targets a bleeding-edge, experimental smart contract runtime. Mistakes happen, and no matter how hard you try and whether you pay someone to audit it, it may eat your tokens, set your printer on fire or startle your cat. Cryptocurrencies are a high-risk investment, no matter how fancy.
