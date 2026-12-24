# Palliora chain rules

The behavioural rules of the Palliora chain, for anyone — human or agent — building an
application on `@palliora.org/chainsdk`.

The SDK README documents *which function to call*. This document covers *what the chain
does with the call*: what it charges, what it reserves, who has to agree, and why a
correctly-shaped transaction still gets rejected. These rules are not visible from the
SDK's TypeScript signatures, which is why they are written down separately.

Source citations point into [`palliora-org/palliora`](https://github.com/palliora-org/palliora)
(the chain) and this SDK. Line numbers drift; the function and type names are the stable
anchors. When this document and the pallet disagree, the pallet is right.

These rules change with runtime upgrades. How such changes ship, and how the SDK stays
compatible across them, is in
[`palliora/docs/RUNTIME-UPGRADES.md`](https://github.com/palliora-org/palliora/blob/main/docs/RUNTIME-UPGRADES.md).

---

## 1. Orientation: which repository owns which fact

| Repository | Owns | You need it when |
|---|---|---|
| [`palliora`](https://github.com/palliora-org/palliora) | The chain. `pallets/compute` (agreements, fees, settlement), `pallets/dactr` (DA + guardian groups), `runtime` (constants), `guardian` (threshold crypto service) | Deciding what the chain will accept or charge |
| [`palliora-sdk`](https://github.com/palliora-org/chainsdk) | TypeScript wrappers, type registrations (`src/chain/spec.ts`), crypto helpers | Writing application code |
| `compute-core` | `orchestrator` (executes jobs), `result_relay` (submits `compute.result`), `docker_gateway` | Running a compute node, or understanding how a result reaches the chain |
| [`palliora-core`](https://github.com/palliora-org/palliora-core) | Kate commitments, DA primitives shared by the chain | Working on DA internals — rarely needed by applications |

**An application developer only ever signs transactions from `palliora-sdk`.** The
orchestrator and result relay are node-operator infrastructure: you do not call them,
but the fees you offer pay them, and the results you wait for come from them.

---

## 2. The money model

This is the single most common source of failure, so it comes first.

### 2.1 Two gates, not one

An `Active` or `Subscription` agreement must pass **two independent checks**. They test
different fields, they are enforced in different places, and passing one tells you nothing
about the other.

| | Gate 1 — the chain's fee floor | Gate 2 — the guardians' rate threshold |
|---|---|---|
| **Tests** | `compute.fees` (the absolute amount) | `compute.computeRate` (the per-ms rate) |
| **Against** | A formula over live chain parameters | Each guardian's own declared minimum |
| **Enforced by** | `CheckCompute` signed extension, at validation | Guardians' offchain workers, before inclusion |
| **Enforced in** | [`pallets/compute/src/lib.rs`](https://github.com/palliora-org/palliora/blob/main/pallets/compute/src/lib.rs) — `ensure_min_free_balance` | [`pallets/compute/src/offchain.rs`](https://github.com/palliora-org/palliora/blob/main/pallets/compute/src/offchain.rs) — `decide` |
| **Failure looks like** | Transaction rejected: `InsufficientFreeBalance` | Transaction included, then `AgreementFailed` event |
| **Failure timing** | Immediate, at submission | After all guardians respond — or never, if one is offline |

**How Gate 2 actually plays out.** `CheckCompute` gives a `compute.agreement` transaction a
`requires` tag *per named guardian*, satisfied only when that guardian submits its
`agreement_response`. Until all of them have, your transaction sits in the node's **future
queue** — not rejected, not included, no error. Guardians read that same future queue to
decide (`accept_agreements` in `offchain.rs`), which is what lets them judge an agreement
before it is ever in a block.

The consequences are worth stating explicitly, because the failure is silent:

- If a named guardian is offline or never responds, the agreement **never gets included and
  never errors**. A hanging `signAndSend` is the expected symptom.
- If every guardian responds and any one rejected, the transaction *is* included, and
  `compute.agreement` emits `AgreementFailed` and returns without reserving anything. A
  *free* agreement (§2.6) is the exception: it is dropped from the pool instead, and no
  `AgreementFailed` ever lands.
- Only the contract's own `guardians` count. One rejection from any of them rejects the
  agreement; acceptance needs every one of them. Responses from other guardians are ignored.
- So name guardians you have reason to believe are live — from `getGuardianList()` or the
  current era's `guardian.guardians` — and treat a stalled agreement as a guardian
  availability problem, not a fee problem.

A generous `fees` does not buy you past Gate 2, and a generous `computeRate` does not by
itself satisfy Gate 1 — though it does *raise* Gate 1, because `computeRate` is one of the
floor's four components. Raising the rate to satisfy guardians raises the minimum `fees`
you must also offer.

`Dormant` contracts are exempt from both gates. They reserve nothing, so they may offer
any `fees`, including zero. They do pay a storage fee instead (§2.7).

### 2.2 Gate 1: the fee floor

`fees` must be at least the sum of four components, and the signer must actually hold
that much free balance:

```
result_fee              = MaxDaStorageSize × ProviderStorageRate
input_fee               = usage_price of the input contract   (0 if no ContractId input)
threshold_decryption_fee = ThresholdDecryptionFee              (flat)
offered_component       = computeRate × MillisecondsPerBlock   (one block of compute)

min_fees = result_fee + input_fee + threshold_decryption_fee + offered_component
```

Defined once in `pallet_compute::Pallet::fee_components` and used from three places —
`ensure_min_free_balance` at validation, the guardian offchain worker, and `compute.result`
at settlement — specifically so the three cannot drift apart.

**Do not hard-code these numbers.** The first three parameters are root-settable at
runtime (`compute.setMaxDaStorageSize`, `setProviderStorageRate`,
`setThresholdDecryptionFee`). A stale copy fails silently, as an
`InsufficientFreeBalance` you cannot explain. Query them:

```ts
import { estimateMinFee, getFeeParams, fromAtomicPaliAmount } from "@palliora.org/chainsdk";

const floor = await estimateMinFee({ computeRate: "0.000000001" });
console.log(fromAtomicPaliAmount(floor.minFee));      // smallest acceptable `fees`
console.log(floor.resultFee, floor.offeredComponent); // the breakdown, in atomic units

const params = await getFeeParams(); // the four raw chain values
```

`estimateMinFee` mirrors `fee_components` exactly. Offer at least `minFee`; offer more to
buy more compute time.

Worked example, at the genesis parameters (`MaxDaStorageSize` 10485760,
`ProviderStorageRate` 1e9, `ThresholdDecryptionFee` 1e15, block time 500ms, 18 decimals):

```
result_fee               = 10485760 × 1e9 = 1.048576e16   ≈ 0.0105 PALI
threshold_decryption_fee = 1e15                            = 0.001  PALI
offered_component        = computeRate × 500
min_fees (no input contract, rate 0) ≈ 0.0115 PALI
```

Verify against the live chain rather than trusting these figures — they are genesis
values for one network, not constants.

### 2.3 How much compute your fee buys

Beyond the floor, `fees` is a *budget*. Compute is billed at `computeRate` per millisecond
of actual execution, settled when the result lands:

```
compute_fee   = computeRate × compute_duration_ms
budget_for_compute = fees − result_fee − input_fee − threshold_decryption_fee
max_duration_ms    = budget_for_compute ÷ computeRate
```

Anything unspent is returned to you when the contract settles.

### 2.4 Gate 2: guardian rate thresholds

Every guardian declares a minimum rate it will take work at, **per compute type**:

```rust
pub enum ComputeType { Trusted, Tee, Mpc, Fhe, Zkp }
pub type FeeThresholds = BoundedVec<(ComputeType, u128), ConstU32<8>>;
```

A compute type absent from a guardian's list carries **no threshold and reads as zero** —
that guardian accepts any rate for it. The compute type is not something you set directly;
it is derived from your contract's `confidentiality` field:

| `confidentiality` in your contract | `ComputeType` the threshold is looked up under |
|---|---|
| `{ Trusted: <index> }` | `Trusted` |
| `"TEE"` | `Tee` |
| `"SMPC"` | `Mpc` |
| `"FHE"` | `Fhe` |

Each guardian named in `contract.guardians` independently decides. If **any** of them
rejects, the agreement fails — `compute.agreement` emits `AgreementFailed` and returns
without reserving anything. Choosing a confidentiality level therefore changes the price
floor you must clear, because it changes which threshold applies.

A guardian may instead be pointed at an **oracle quote**: pass an `oracle_quote_id` to
`compute.agreement`, and guardians price against the oracle's quoted rate rather than
their own threshold. If the oracle is unreachable, times out (500ms), or does not know the
quote ID, each guardian silently falls back to its own threshold — so an oracle quote is a
hint, never a guarantee.

### 2.5 Who gets paid, and when

At `compute.result`, the reserved deposit is split:

| Recipient | Amount |
|---|---|
| Owner of the input contract | `input_fee` (only when **`compute.input`** is a `ContractId`) |
| The contract's guardians | `threshold_decryption_fee`, split equally among them |
| The result submitter (the allow-listed or staked account that signed `compute.result`, §5) | `result_fee + compute_fee − protocol_fee`, where `compute_fee = computeRate × compute_duration_ms` |
| The protocol treasury (`api.query.compute.protocolTreasury()`) | `protocol_fee = protocolFeeRate × compute_fee` |
| You, the contract owner | Everything still reserved, refunded at settlement |

The protocol fee is cut from the submitter's share, not charged on top: what you pay, and the
fee floor (§2.2), are the same whatever the rate. `protocolTreasury` and `protocolFeeRate`
(a `Perbill`, read with `api.query.compute.protocolFeeRate()`) are set at genesis and changed by
root with `compute.setProtocolTreasury(account)` and `compute.setProtocolFeeRate(rate)` (events
`ProtocolTreasurySet`, `ProtocolFeeRateSet`). No protocol fee is taken while no protocol treasury is set, or when the
protocol treasury cannot receive it (a native account holding nothing); the submitter then
keeps the whole compute fee. It is reported as `ProtocolFeePaid { treasury, amount }`.

The split divides by the contract's real guardian count; any remainder of the division goes
one unit each to the first guardians in the list. A single-guardian contract pays that
guardian the whole fee.

Only `compute.input` is billed. `SettlementInfo` records a `ContractId` from that field
alone, so referencing a contract from `compute.program` — a stored program, say — costs
nothing and pays its owner nothing.

Each payment stops at what is still reserved. If `compute_duration_ms` asks for more than
is left, the submitter receives the remainder and nothing fails, and the protocol fee is
`protocolFeeRate` of the compute fee actually paid; `SubmitorFeePaid`, `ProtocolFeePaid`,
`InputFeePaid` and `DecryptionFeePaid` report the amount that actually moved, not the
amount owed.

### 2.6 Gasless agreements and invokes

Root can make `compute.agreement` (every contract type) and `compute.invoke` free of the
weight-based transaction fee, without a runtime upgrade:

```ts
// Root only. `null` turns it off again; pooled free calls then become paid.
// maxLen 4294967295 (u32::MAX) leaves size uncapped; block length is then the only limit.
api.tx.compute.setGasless({ maxPerBlock: 20, maxLen: 4294967295 });
const policy = await api.query.compute.gasless(); // Option<GaslessPolicy>; None = off
```

It ships **off**. While it is on, an agreement whose encoded `Contract` is at most
`maxLen` bytes is dispatched with `Pays::No`: the signer pays no fee and needs no native
balance at all, only the contract currency the deposit (or storage fee) is paid in.
`payment.queryInfo` reports a `partialFee` of 0. A tip is still charged. A larger
contract pays as before. An `invoke` is free on the same terms when its `guardians`,
`cipher` and `input` together encode to at most `maxLen` bytes. The recommended `maxLen`
is `u32::MAX`, so no agreement or invoke pays for its size; root can lower it later,
without an upgrade, if large free calls are abused. **No other call becomes
free** — `submitData`, `result` and the guardian-group calls still pay. Free calls waive
only the transaction fee: deposits, the storage fee (§2.7) and everything paid out of the
deposit at `result` (§2.5) are unchanged.

Because a free agreement costs nothing to include, `CheckCompute` admits one to the pool
only if it is certain to succeed at dispatch:

- the contract checks pass (`ZeroComputeRate`, the `ContractAccess` rules of §3.8);
- no guardian has rejected it yet;
- its value actually moves: the `fees` deposit can be reserved (`Active`,
  `Subscription`), or the storage fee transferred (`Dormant`). Both are tried and rolled
  back, so a full reserve list or a fee below the receiver's existential deposit is caught
  here too.

Any failure makes it `Invalid: Custom(150)`. The fee floor and the guardian gates of §2.1
apply exactly as to a paid agreement.

A free invoke is admitted only if it would succeed: every `invoke` check of §3.6 passes,
including the funding rule, or the invoke settles an expired or exhausted subscription
(§3.6). That settling happens once per contract; after it, further invokes fail with
`ContractSettled`. A free invoke that would fail is `Invalid: Custom(150)`.

Two consequences differ from paid calls:

- **A rejected free agreement leaves no trace.** When a guardian's rejection arrives, the
  agreement is revalidated, fails, and is dropped from the pool. Watch for the
  transaction becoming invalid or dropped, not for `AgreementFailed`.
- **Free calls are capped per block** at `maxPerBlock`, free agreements and free invokes
  together. One over the cap is not rejected: it waits in the pool for a later block.
  Paid calls are not counted against the cap, and a tip still raises a free call's
  priority.

Every free agreement still locks or spends value — a deposit refunded at settlement, or a
non-refundable storage fee — and every free invoke is backed by a reserve that pays its
result. That is what keeps free calls from being free spam. A
free `Dormant` agreement costs nothing while the storage fee is zero, so root sets that fee
before turning gasless on.

### 2.7 The `Dormant` storage fee

Every `Dormant` agreement, free or paid, pays a storage fee to the protocol treasury
(`api.query.compute.protocolTreasury()`, §2.5) for the state and DA bytes it keeps for good:

```
storage_fee_native = base + per_byte × encoded size of the Contract
storage_fee        = storage_fee_native, priced into contract.currencyId
```

`base` and `per_byte` are native units, set by root with
`compute.setDormantStorageFee({ base, perByte })` and read with
`api.query.compute.dormantStorageFee()`. Both are zero by default, and a zero fee charges
nothing. A non-native `currencyId` is converted at the chain's exchange rate; while the
fee is non-zero, a currency with no rate cannot pay it (pallet error `UnpricedCurrency`).

The fee is a transfer, not a reserve: it is never refunded. It is paid inside
`compute.agreement` and reported as `StorageFeePaid { contractId, who, amount }`. A
`Dormant` agreement the guardians rejected pays nothing. One whose owner cannot pay the
fee — too little balance, an unpriced currency, or no protocol treasury set (pallet error
`ProtocolTreasuryUnset`) — is refused before inclusion (`Invalid: Payment` when paid,
`Invalid: Custom(150)` when free). The fee is unrelated to
`fees`, which on a `Dormant` contract is still its `usage_price` (§3.6).

---

## 3. The `Contract` object

`compute.agreement` takes exactly one structured argument, and you build it by hand. The
SDK types it loosely (`compute: Record<string, unknown>`, `preCheck?: unknown`,
`resultCipher: unknown`), so TypeScript will not catch a wrong shape — the chain will,
usually as an opaque decode failure. This section is the field reference.

Two conventions apply throughout, and both bite:

- **Field names are camelCase**, not the Rust snake_case. `computeRate`, not
  `compute_rate`; `resultCipher`, not `result_cipher`. The names come from the manual type
  registry in `src/chain/spec.ts`.
- **Omitted fields do not error.** `Option` fields default to `None`, and missing struct
  members default to zero. Passing `{ Url: { url } }` without `size` silently sends
  `size: 0`. Be explicit about anything that matters.

### 3.1 Shape at a glance

```ts
{
  contractType: "Dormant" | "Active" | "Subscription",
  guardians: string[],              // account IDs; indices referenced below
  preCheck: null,                   // Option<ComputeInfo> — input verification
  compute: {                        // ComputeInfo — the primary step
    cipher: "Plaintext",            // how `input` is encrypted
    computerIndices: [0, 1, 2],     // which of `guardians` execute this step
    fees: "10000000000000000",      // atomic units; see §2.2 for the floor
    computeRate: "1000000000",      // atomic units, per millisecond
    deadline: 0,                    // block number; 0 = none
    confidentiality: { Trusted: 0 },// selects the ComputeType priced in §2.4
    feeFunction: null,              // Option<u8>
    programEnv: null,               // Option<Vec<u8>> — env vars for the program
    input: { Inline: { data: [] } },// DAInput — the data
    program: { NativeExecute: "Inference" }, // DAInput — the code
    metadata: null,                 // Option<ComputeMetadata>
  },
  postCheck: null,                  // Option<ComputeInfo> — result verification
  resultCipher: "Plaintext",        // how the result is encrypted back to you
  currencyId: "Native",
}
```

`buildFee({ amount, computeRate })` fills in `fees` and `computeRate` from human PALI
strings — prefer it over writing atomic units by hand.

### 3.2 `Contract` fields

| Field | Type | Notes |
|---|---|---|
| `contractType` | enum | Governs reservation, settlement and invocability. See §3.6 |
| `guardians` | `Vec<AccountId>` | The participant set. Every index elsewhere in the contract points into **this list, in this order** |
| `preCheck` | `Option<ComputeInfo>` | Input verification step. `null` to skip |
| `compute` | `ComputeInfo` | The primary step. Required — this is what gets billed |
| `postCheck` | `Option<ComputeInfo>` | Result verification step. `null` to skip |
| `resultCipher` | `CipherSuite` | Encryption applied to the result on its way back to you |
| `currencyId` | enum | `"Native"` \| `"USDC"` \| `{ ForeignAsset: n }`. The deposit is reserved in, and settlement paid from, this currency. `createAgreement` defaults it to `"Native"` |

`guardians` is validated by `CheckCompute` before the contract is ever decoded by the
pallet, with three separate rules — each a distinct rejection code:

| Rule | Rejected as |
|---|---|
| Must be non-empty, unless `compute.program` is `"Null"` | `Custom(149)` |
| Entries must be unique — no duplicates | `Custom(145)` |
| Every entry must be a registered, staked guardian | `Custom(148)` |
| At most `compute.maxContractGuardians` (32) entries | `ExhaustsResources` in the pool, `TooManyGuardians` at dispatch |

### 3.3 `ComputeInfo` fields

The same struct is used for `preCheck`, `compute` and `postCheck`. **Only `compute` is
billed** — fee fields on the check steps are not what settlement reads.

| Field | Type | Notes |
|---|---|---|
| `cipher` | `CipherSuite` | How `input` is encrypted. `"Plaintext"` when it is not |
| `computerIndices` | `Vec<u32>` | Indices into `Contract.guardians` that execute this step. Usually all of them: `guardians.map((_, i) => i)` |
| `fees` | `u128` | Total offered, atomic units. Must clear the floor (§2.2) for `Active`/`Subscription` |
| `computeRate` | `u128` | Atomic units **per millisecond**. Must be non-zero except on `Dormant`. Weighed against guardian thresholds (§2.4) |
| `deadline` | `u64` | Block number by which the step must complete. `0` means no deadline — and is not the same as the contract-level deadline (§3.6) |
| `confidentiality` | enum | `{ Trusted: <index into guardians> }`, or `"TEE"` / `"FHE"` / `"SMPC"`. Determines which guardian threshold prices the offer |
| `feeFunction` | `Option<u8>` | Dynamic fee function selector. `null` in every current SDK helper |
| `programEnv` | `Option<Vec<u8>>` | Free-form bytes. Despite the name it never becomes container environment variables (§6.5); the orchestrator reads it for an access-grant pointer (§3.8). `storedCompute` and `accessContract` set it, the other helpers do not |
| `input` | `DAInput` | Where the data comes from |
| `program` | `DAInput` | Where the code comes from. Same type as `input` |
| `metadata` | `Option<ComputeMetadata>` | `{ name, description, storeType, groupId }`. `groupId` links the entry to a guardian group (§4.3). Used when registering datasets/models via `Dormant` contracts |

### 3.4 `DAInput` — how `input` and `program` are located

One enum serves both fields, which is why `program` can be a URL, a container image
reference, or a built-in. Variants:

| Variant | Shape | Use |
|---|---|---|
| `"Null"` | — | Nothing. On `program`, this is the one case where `guardians` may be empty |
| `Inline` | `{ data: number[] }` | Bytes carried in the extrinsic. Simplest, but counts against block size |
| `ChainTransaction` | `{ blockNumber, extrinsicIndex }` | Points at data already submitted on-chain |
| `ContractId` | `{ id: [u8; 32] }` | References another contract. **This is what triggers `input_fee`** — the referenced contract's owner is paid its `usage_price` (§2.5). Resolves under the *referenced* contract's cipher, so an encrypted one needs an access grant (§3.8) |
| `Ipfs` | `{ cid: number[], size: u64 }` | Content-addressed pointer |
| `Url` | `{ url: number[], size: u64, hash: Option<number[]> }` | Remote fetch. `url` is UTF-8 bytes, not a string |
| `NativeExecute` | `"Inference"` \| `"ContractAccess"` | Built-in programs. `"Inference"` routes to the orchestrator's Ollama path (§6.6); `"ContractAccess"` grants the key to a threshold-encrypted contract and runs nothing (§3.8) |
| `NativeData` | `"DaFalse"` \| `"DaTrue"` | Built-in static data flags |

`Subscription` contracts are intended to take a `ContractId` input on each invocation —
that is how a subscription references the dataset it runs against.

### 3.5 `CipherSuite` and confidentiality — two different things

These are easy to conflate, and they are unrelated:

- **`cipher` / `resultCipher`** are about *encryption of bytes*: `"Plaintext"`,
  `{ ThresholdHybrid: {...} }` (needs a guardian group, §4.3), or
  `{ AsymmetricHybrid: {...} }`. Use the `encryptedInference*` helpers rather than
  assembling these by hand — the parameter structs are large and order-sensitive.
- **`confidentiality`** is about *where execution happens*: `Trusted`, `TEE`, `FHE`,
  `SMPC`. It carries no key material. It selects which guardian fee threshold applies
  (§2.4), so it is also a pricing decision.

A `"Plaintext"` contract with `{ Trusted: 0 }` is the normal starting point: unencrypted
data, executed by the guardian at index 0.

### 3.6 Contract types and lifecycle

`ContractType` decides nearly everything about how a contract behaves.

| | `Dormant` | `Active` | `Subscription` |
|---|---|---|---|
| Reserves a deposit | No | Yes, `fees` | Yes, `fees` (upfront budget) |
| `computeRate` required non-zero | No | **Yes** (`ZeroComputeRate`) | **Yes** |
| Subject to the fee floor | No | Yes | Yes |
| Subject to guardian thresholds | No | Yes | Yes |
| Pays the storage fee (§2.7) | **Yes** | No | No |
| `compute.invoke` allowed | No | No | **Yes** |
| Settles on | Never (registration only) | First result, or its deadline | Budget exhausted, or its deadline |
| `usage_price` set to | `fees` | 0 | 0 |

**`Dormant`** registers something — a dataset, a model, a program, a set of terms — without
buying execution. Its `fees` becomes its `usage_price`: the amount another contract pays
its owner when referencing it via `DAInput::ContractId`. This is how you charge for data
you publish.

**`Active`** is one job. It reserves, runs, settles on the first result — or at its
deadline if no result arrives first.

**`Subscription`** is a long-lived funded contract, and its accepted lifetime is the
**session**: it opens when the agreement becomes `Accepted` and closes when the contract
settles. `compute.agreement` reserves the whole budget; each `compute.invoke` runs one
request under the session — an **invocation** (§3.7a). `compute.result` bills that
invocation but leaves the contract open. The contract settles when the remaining reserve
drops below one block of compute (`BudgetExhausted`, checked by `invoke`) or at its
deadline (`DeadlineReached`). An `invoke` that finds the budget exhausted **settles and
returns `Ok`** rather than erroring, so a successful `invoke` is not proof that a job
started; check for a `ComputeInvoked` event, and treat `ContractSettled` as the terminal
signal. Once the contract has settled, every further `invoke` fails with `ContractSettled`.

**Only the contract owner may `invoke`.** An invocation spends the budget the owner
reserved at agreement time, so any other signer fails with `NotContractOwner`. A contract
can have at most `compute.maxOpenInvocations` (64) requests waiting for a result; invoking
past that fails with `TooManyOpenInvocations` until a result frees a slot.

**Every invocation must be funded.** What is left of the reserve has to cover this
invocation and every open one at the fee floor — the §2.2 formula, with one block of
compute each — or `invoke` fails with `InvocationUnfunded`. A deposit of exactly the floor
therefore runs one invocation at a time. Results free the funding as they land; budget
for as many concurrent invocations as you mean to keep open.

**Every contract gets a deadline at creation:** `current_block + ContractDeadlineDuration`
(14400 blocks at genesis), independent of the `deadline` field inside `ComputeInfo`. An
agreed rate goes stale past it, so the runtime settles every `Active` and `Subscription`
contract in the first block after its deadline, in `on_initialize`, refunding whatever is
still reserved — whether or not a result arrived. A result submitted after that fails with
`ContractSettled`. Expiry is bounded per block (`compute.maxSettlementsPerBlock`), so a
contract expiring in a crowded block may settle a block or two late, never early. `Dormant`
contracts keep a deadline entry but never expire.

**Using an agreement for `dataAvailability.submitData` consumes it.** Only the contract's
owner may do so, and only while it is `Accepted`; the contract settles in the same call,
returns any deposit and emits `ContractSettled { reason: DataSubmitted }`. Anyone else's
`submitData` naming the agreement fails with `InvalidAgreement`.

**A rejection after the deposit was reserved is refunded.** The guardians' verdict can
land after `compute.agreement` was included. If it is a rejection, `on_finalize` returns
the whole deposit and emits `ContractSettled { reason: Rejected }`, but the contract keeps
its `Rejected` status rather than becoming `Settled`.

### 3.7 Contract IDs are derived, not returned

```
contract_id = blake2_256(signer_account_id ++ signer_nonce)
```

using the nonce the `agreement` call is applied with. `createAgreement` reads the ID off
the `AgreementCreated` event, which is the reliable way to get it. Note the consequence:
the ID depends on the nonce, so a resubmitted or reordered transaction produces a
different contract.

Read a contract back with `api.query.compute.contracts(contractId)` — status, owner,
`origin_block`, `invocation_count`, `usage_price`, `contract_type`.

**`origin_block` is zero on a `Dormant` contract.** The pallet sets it only for `Active`
and `Subscription`, because the field doubles as the settlement clock and a `Dormant`
contract never settles. `invocation_count` is zero on everything but a `Subscription`
that has been invoked. So neither field tells you where a registered artifact lives — which
matters, because a `ContractId` reference points at exactly the contracts that lack it.
The registration block survives in the deadline instead:

```ts
// ContractDeadlines[id] = registration_block + ContractDeadlineDuration,
// and a Dormant contract never settles, so the entry is never cleared.
const deadline = await api.query.compute.contractDeadlines(contractId);
const duration = await api.query.compute.contractDeadlineDuration();
const registrationBlock = BigInt(deadline.toString()) - BigInt(duration.toString());
```

This is a derivation, not a record: it is wrong if root changed
`ContractDeadlineDuration` between registration and lookup.

### 3.7a Invocation IDs — one per `invoke`, derived like contract IDs

A contract ID addresses a *subscription* — the session. It does not address the
individual requests run under it, and a long-lived subscription has many. Each
`compute.invoke` therefore mints an **invocation ID**:

```
invocation_id = blake2_256(contract_id ++ invocation_index_le_u32)
```

where `invocation_index` is the contract's `invocation_count` at the time of the call — 0
for the first invocation, 1 for the second, and so on. Derived, not random, so you can
compute it ahead of submitting; but read it off the `ComputeInvoked` event rather than
deriving it, for the same reason you read contract IDs off `AgreementCreated`.

```ts
const { invocationId } = await invokeAgreement(agreementId, input, account);
// invocationId is undefined when the invoke settled the contract instead of starting a job
```

**The invocation ID is what the result is addressed to.** `compute.result` takes it as
`request_id`; `ComputeResult`, `ExecutionSuccess` and the rest report it. The contract ID
stays the unit of budget and settlement — one reserve, one `SettlementInfo`, one deadline,
shared by every invocation under it.

| | addressed by | lives until |
|---|---|---|
| The funded agreement (the session) | `contract_id` | `BudgetExhausted` / `DeadlineReached` |
| One request under it | `invocation_id` | its `compute.result` lands, or the contract settles |

Read a pending invocation with `api.query.compute.invocations(invocationId)` —
`contract_id`, `index`, `invoker`, `started_block` — or `getInvocationInfo`. The row is
**removed when the result lands**, so a completed invocation reads back as `null`. To map
a completed invocation to its contract, take `contract_id` off the `ComputeResult` event,
which reports both (§5). `api.query.compute.openInvocations(contractId)` lists the ones
still waiting.

Invocations still waiting when the contract settles are removed with it: a settled
contract is never queried again, so nothing of its invocations lingers.

Non-`Subscription` contracts have no invocations: their results are addressed by contract
ID, and `ComputeResult` reports the same value in both fields.

### 3.8 Reading a threshold-encrypted contract

A `Dormant` contract registered under `ThresholdHybrid` stores ciphertext, and the key that
opens it exists nowhere on chain — the guardian set reconstructs it from partial
decryptions. Referencing it with `{ ContractId: { id } }` therefore yields bytes you cannot
read. Getting the key takes a second contract, whose program is the built-in
`{ NativeExecute: "ContractAccess" }`:

```ts
// 1. Publish, encrypted to a guardian group (§4.3 — you need its GuardianGroupInfo).
const stored = await encryptedDataContract({ data, guardianInfo, guardians, fee }, publisher);

// 2. Ask for the key. `cipher` is the stored contract's cipher, restated verbatim.
const grant = await accessContract({
  dataContractId: stored.agreementId,
  cipher: stored.cipher,
  recipientPublicKey,        // the granted key comes back wrapped to this
  guardians,
  fee,                       // floor includes the stored contract's usage price
}, consumer);

// 3. Run against the ciphertext, naming the grant.
await storedCompute({
  programContractId,
  inputContractId: stored.agreementId,
  programEnv: buildAccessGrantEnv({ contractId: grant.agreementId }),
  guardians,
  fee,
}, consumer);
```

Five rules govern this, and each is a distinct failure:

- **The access contract must pay.** It must be `Active` or `Subscription`; a `Dormant` one
  is refused in the pool (`Invalid: Payment`) and at dispatch (`ContractAccessMustPay`).

- **The access contract must restate the referenced contract's cipher as its own.**
  Guardians run partial decryption over the cipher of the contract in front of them, never
  over the one it points at, so restating is the only way the request reaches the right key.
- **The restatement is checked.** `agreement` records
  `blake2_256(td_params ++ tau_params ++ pk_bytes)` for every encrypted `Dormant` contract,
  in `compute.thresholdCommitments`, and compares an access request against it. A mismatch
  is `ThresholdCommitmentMismatch`; a reference to a contract with no commitment is
  `ReferencedContractNotEncrypted`.
- **`resultCipher` must be `AsymmetricHybrid.Ed25519`.** The grant's result *is* the key, so
  a plaintext result would publish it on chain; the orchestrator refuses to run without a
  recipient to wrap to.
- **The consuming contract must name the grant** in `programEnv`. Without it the
  orchestrator has no key and fails the run rather than handing the container ciphertext.

A grant is an ordinary `Active` contract: it is billed, it settles on its first result, and
referencing the encrypted contract pays that contract's owner the usual `input_fee` (§2.5).
Nothing executes — no container is started, and the referenced data is deliberately *not*
resolved, because a grant hands over the key rather than the plaintext.

**Who can open a grant.** The key is wrapped by ECDH between the executing node's
`STATIC_RESPONSE_KEY` and `recipientPublicKey`. A node recomputes that secret from its own
key and any recipient public key, so it can open every grant it issues. Treat a grant as
authorising *that node* to read the data, not as a secret only the requester holds — and
see §7 for why it is not confidentiality in the cryptographic sense either.

---

## 4. Guardians

### 4.1 Listing guardians

```ts
const guardians = await getGuardianList();          // custom RPC: guardian.guardianList
const detail    = await getGuardianParticipants();  // current + upcoming, with prefs and stake
```

`getGuardianParticipants` reads `guardian.guardians` (active this era) and
`guardian.nextGuardians` (active next era). The guardian set rotates per era, so a
long-lived contract should name guardians present in both.

> `getGuardianParticipants` calls `disconnectApi()` in its `finally` block. It tears down
> the shared API connection on the way out — call it before other SDK work, not between
> two transactions.

### 4.2 Joining as a guardian

`joinGuardian(account, prefs)` submits `staking.guard` with a `GuardianPrefs`. The chain
expects `fee_thresholds` as a list of `(ComputeType, rate)` pairs, one per compute type,
and `prefs.fee` accepts either shape:

```ts
// One rate for every compute type named in `compute`
await joinGuardian(account, { compute: "tee,fhe", fee: 1_500_000_000_000_000_000n });
//   -> fee_thresholds: [[Tee, 1.5e18], [Fhe, 1.5e18]]

// A rate per compute type
await joinGuardian(account, {
  compute: "tee,fhe",
  fee: { tee: 1_500_000_000_000_000_000n, fhe: 3_000_000_000_000_000_000n },
});
//   -> fee_thresholds: [[Tee, 1.5e18], [Fhe, 3e18]]

// No thresholds — accepts any rate for every compute type
await joinGuardian(account, { compute: "tee", standard: true });
//   -> fee_thresholds: []
```

`fee` is in **atomic units**, not PALI — the CLI converts with `tokenToBigint` before
calling. Pricing a compute type absent from `compute` throws rather than being sent, and
duplicate types are impossible in either shape: `staking.guard` rejects them with
`InvalidGuardianPrefs`.

### 4.3 Guardian groups — and why they are hard to find

**A guardian group has no on-chain storage.** Neither `dataAvailability.daccGuardianGroup`
nor `daccGuardianGroupInfo` writes anything; both only emit a `DaccGuardianGroup` event.
This single fact explains every difficulty around groups, so it is worth stating plainly:
there is no `api.query` that returns a group, and no way to enumerate groups from state.

What you get instead:

- **The group ID is derivable.** `group_id = blake2_256(concat(SCALE-encoded guardian
  account IDs, in order))`. Order matters — the same guardians in a different order are a
  different group.
- **The crypto parameters are not derivable.** `group_pk`, `tau_params` and `agg_key` come
  from the guardian network's distributed key generation and exist only as arguments to
  the `daccGuardianGroupInfo` extrinsic. To obtain them you must read that extrinsic back
  out of its block.

So there are exactly two supported ways to get a `GuardianGroupInfo`:

```ts
// 1. Create a group and watch for the follow-up extrinsic (3 to 63 guardians)
const info = await createGuardianGroupAndWatch(account, guardians);

// 2. Reconstruct one you created earlier, from the block+index you recorded at the time
const info = await getGuardianGroupInfo(
  { blockNumber, index },  // the daccGuardianGroup creation extrinsic
  undefined,               // optional: the daccGuardianGroupInfo extrinsic; scanned for if omitted
);
```

**Persist `{ blockNumber, index }` when you create a group.** It is the only handle that
lets you recover the group later. Losing it means scanning the chain, or creating a new
group. (The `sealed-bid-auction` demo stores exactly this in a `.group.json` file.)

Group creation is a **two-transaction protocol**: your `daccGuardianGroup` call registers
the intent, and the guardian network responds with a separate `daccGuardianGroupInfo`
transaction carrying the computed parameters, typically a few blocks later. `maxBlocks`
(default 20) bounds how long the SDK waits.

To *list* groups, index `DaccGuardianGroup` events or `daccGuardianGroupInfo` extrinsics
from block history yourself, and keep your own record. There is no chain-side index.

**Any number of guardians works; the threshold accounts for padding.** The threshold scheme
needs a power-of-two group size, so the guardians pad a group of `g` guardians to
`(g + 1).next_power_of_two()` slots: slot 0 is a dummy, then the guardians in list order,
then filler slots. The dummy and the fillers have a public secret key, so their shares are
public. `testCrypt` therefore encrypts with a threshold of `min(2, g)` guardians **plus the
number of fillers** (`groupThreshold`), and guardians refuse a ciphertext whose threshold the
fillers alone would meet. Encrypting to a padded group with a fixed threshold of 2 would let
anyone decrypt it — always go through `testCrypt`/`groupThreshold`.

You only need a group for **threshold-encrypted** work (`encryptedInference*`, encrypted
DA uploads). Plaintext and trusted compute need a guardian *list*, not a group.

---

## 5. Compute results

Applications submit agreements; **node operators submit results.** If you are building an
app, this section is about what to wait for, not what to call.

`compute.result(request_id, contract, submitor, compute_duration_ms, execution_outcome)`
is submitted by `result_relay` after the orchestrator finishes a job. The SDK deliberately
ships no wrapper for it.

The rules that make results fail:

- **Only result submitters may submit.** There are two ways to become one:
  - **Root's allow-list.** `compute.resultSubmitters` (at most
    `compute.maxResultSubmitters`, 16) is changed only by Root, through
    `compute.addResultSubmitter` (event `ResultSubmitterAdded`). It starts empty on a new
    chain.
  - **Self-registration with stake** (since `spec_version` 34). An account bonded, as its
    own controller, with at least `staking.minGuardianBond` of active stake calls
    `compute.registerResultSubmitter()` (event `ResultSubmitterRegistered`) and is recorded
    in `compute.stakedResultSubmitters`. Without that stake it fails with
    `InsufficientStake`; already being a submitter by either route fails with
    `AlreadyResultSubmitter`. The stake is checked again on every `result`, so unbonding
    below the minimum suspends the registration and bonding again restores it. The account
    withdraws itself with `compute.unregisterResultSubmitter()` (event
    `ResultSubmitterUnregistered`).

  `compute.removeResultSubmitter` (Root, event `ResultSubmitterRemoved`) withdraws either
  kind. Any other signer fails with `NotResultSubmitter`, and the pool already refuses it as
  `BadSigner`. The SDK's `isResultSubmitter`, `hasResultSubmitterStake` and
  `registerResultSubmitter` mirror these checks.
- **`submitor` must be the signer.** It is the account paid the result fee and the compute
  fee less the protocol fee (§2.5), and
  it stays a parameter only so the call keeps its encoding. Naming anyone else fails with
  `InvalidSubmittor`.
- **A `Subscription` result must answer an invocation.** `request_id` must be an invocation
  ID; the contract ID itself fails with `InvocationRequired`.

- **`compute_duration_ms` is bounded.** It must not exceed
  `(elapsed_blocks + ComputeDurationGraceBlocks) × MillisecondsPerBlock`, measured from the
  invocation's `started_block` (or `origin_block` for non-subscriptions). The grace is 4
  blocks by default and root can change it. Overstating duration fails with
  `ComputeDurationTooLarge`. A very fast chain (500ms blocks) makes this bound tight.
  Because each invocation carries its own start block, concurrent invocations of one
  subscription do not interfere with each other's bound.
- **The contract must exist.** `request_id` is the invocation ID for a `Subscription` and
  the contract ID otherwise; one that resolves to neither is `AgreementNotFound`.
- **The contract must still be open.** A result for a contract that has settled — including
  one the runtime settled at its deadline (§3.6) — fails with `ContractSettled`.
- **The `contract` argument is the result envelope, not the original agreement.** The chain
  never compares it with the agreement: `result_relay` builds a fresh one whose
  `compute.input` is `Inline` with the result bytes, and the chain indexes it as the result
  payload. Its `guardians` are still checked like an agreement's (§3.2): non-empty, unique,
  registered.
- **It must be a top-level extrinsic.** `compute.agreement`, `compute.result` and
  `compute.invoke` fail with `NotTopLevelCall` inside `utility.batch`, `proxy`, `multisig`
  or any other wrapping call.
- **`CheckCompute` gates the extrinsic.** `compute.result` is one of a small allowlist of
  calls permitted to carry a non-default `ComputePayload` (§8); anything else carrying one
  is rejected as `ForbiddenCompute`.

To observe a result as an application, watch for these events. On a `Subscription` they
are keyed by invocation ID, not contract ID — `ComputeResult` is what ties the two
together:

| Event | Meaning |
|---|---|
| `compute.ComputeResult { request_id, contract_id }` | A result landed. `request_id` is the invocation for a `Subscription`; `contract_id` is always the contract that settled, and is the only place the pair is reported |
| `compute.ExecutionSuccess` / `ExecutionFailed` / `ExecutionTerminated` | How the job ended |
| `compute.ExecutionFullSettlement` / `ExecutionPartialSettlement` | How the budget resolved |
| `compute.ContractSettled { refunded, reason }` | Funds returned. `reason` is `ResultReceived`, `DeadlineReached`, `BudgetExhausted`, `DataSubmitted` (§3.6) or `Rejected` — the last leaves the contract `Rejected`, not `Settled` (§3.6). Deadline settlements and rejection refunds are emitted from block hooks, not from an extrinsic |
| `compute.SubmitorFeePaid` / `ProtocolFeePaid` / `InputFeePaid` / `DecryptionFeePaid` | Who was paid, and how much actually moved (§2.5) |

`ComputeResult` and `ExecutionFailed` can both fire for the same request: a job that ran
and failed still consumed compute and still pays out.

---

## 6. Writing a compute image

This section is for whoever builds the Docker image a contract runs. Everything here is
enforced by the **orchestrator**, a sidecar every guardian node runs alongside its compute
node (`compute-core/orchestrator`). It watches the chain, resolves your program and inputs,
drives the container through `docker_gateway`, and submits the result. You never call it —
you satisfy its conventions.

### 6.1 How your image is located

`contract.compute.program` decides both *what* runs and *how the image is obtained*. The
variants are not interchangeable:

| `program` | Image resolution |
|---|---|
| `{ Inline: { data } }` | Bytes are UTF-8 decoded into an **image reference** (`"myorg/app:v1.2.3"`) and pulled from a registry. This is the normal path |
| `{ Url: { url } }` | The URL is fetched and its body written to `<staging>/program/image-<b>-<e>.tar`, then loaded as a **local archive**. The URL must serve a `docker save` tarball, *not* a registry reference |
| `{ Ipfs: { cid } }` | Same as `Url`, fetched via the configured IPFS gateway |
| `{ NativeExecute: "Inference" }` | No container at all — routed to Ollama (§6.6) |

A registry reference passed as `Url` will be downloaded as if it were a tarball and fail.

### 6.2 Inputs: `/input`, read-only

Every entry in `contract.compute.input` is resolved to bytes and written to a file before
your container starts:

```
/input/<blockHeight>-<extrinsicIndex>-<i>      read-only
/output/                                        read-write
```

`<i>` is the zero-based position of the input. A single-input job gets exactly one file.
The host side lives at `<STAGING_DIR>/<blockHeight>-<extrinsicIndex>/`, and the whole tree
is deleted once the result is submitted.

Rules worth building around:

- **Do not hard-code the filename.** It embeds the block height and extrinsic index, which
  you cannot know in advance. List `/input`, sort, and read — this is exactly what the
  built-in inference path does.
- **Inputs arrive decrypted.** If `contract.compute.cipher` is not `"Plaintext"`, the
  orchestrator decrypts before writing. Your container always sees plaintext.
- **Multi-input encrypted jobs are rejected**, because one `CipherSuite` carries one nonce
  and it cannot be safely reused across inputs. Multiple inputs are fine when plaintext.
- All DA variants (`Inline`, `Url`, `Ipfs`, `ChainTransaction`, `ContractId`) are resolved
  by the orchestrator. Your image only ever sees a file.

### 6.3 Output: **stdout is the result**

This is the single most important rule, and the one most likely to surprise you:

> **The result submitted on-chain is your container's combined stdout + stderr.**

`/output` is mounted read-write, but **nothing reads it.** The orchestrator collects the
container's logs, and then deletes the entire staging tree — `/output` included. Writing
your result to a file there means submitting an empty result.

The consequences:

- **stdout and stderr are interleaved** into one stream in chronological order. Anything
  you log for diagnostics — progress bars, warnings, a stray library banner on stderr —
  is concatenated into the on-chain result. Emit the result and nothing else; send
  diagnostics nowhere, or accept that they become part of your output.
- **Output is read as UTF-8 text.** Binary written to stdout is decoded lossily and
  corrupted. Base64- or hex-encode anything that is not text.
- **Keep it small.** The result is embedded *inline* in the `compute.result` extrinsic, so
  it is bounded by extrinsic and block size limits — far below the gateway's 100 MiB log
  ceiling. That ceiling protects the host's disk; it is not a budget for your result.
- **Encryption is applied for you.** If `contract.result_cipher` is not `"Plaintext"`, the
  orchestrator encrypts your bytes to the requester before submission. Emit plaintext.

### 6.4 Exit codes and execution outcome

Your exit code selects the `ExecutionOutcome` reported on-chain (§5):

| Container ends with | `ExecutionOutcome` |
|---|---|
| Exit code `0` | `Success` |
| Any non-zero exit code | `Failed` |
| Exceeds its timeout (container is force-removed) | `Terminated` |
| Orchestrator cannot determine the outcome | `Failed` |

**A failed run still submits a result and is still billed.** Compute time is metered from
container start regardless of outcome, so a crash costs the requester real money. Exit
non-zero to signal failure honestly — but note the logs captured up to that point are what
gets submitted as the result.

### 6.5 What you cannot rely on

Two fields look available from the contract but do not currently reach your container:

- **Environment variables.** `ComputeInfo.programEnv` exists on-chain and the orchestrator
  does read it — but only to find an access-grant pointer (§3.8). Container environment is
  sourced from a top-level extrinsic `env` argument that `compute.agreement` does not have,
  so a chain-submitted job still runs with **no environment variables** from the contract.
- **Port publications.** The orchestrator looks for `ports` on the compute step, but
  `ComputeInfo` has no such field. Ports are reachable only through the orchestrator's
  direct HTTP job API, not from an on-chain contract.

Design your image to take everything it needs from `/input`.

Also note that `contract.compute.deadline` is documented on-chain as a **block number**
(§3.3) but is consumed by the orchestrator as a **timeout in seconds**, defaulting to 300
when zero or absent. Until that is reconciled, treat it as your container's wall-clock
budget in seconds.

### 6.6 The built-in inference path

`{ NativeExecute: "Inference" }` runs no image of yours. The orchestrator reads the **first**
input file as a complete OpenAI-compatible `/v1/chat/completions` request body, POSTs it to
Ollama, and submits the raw JSON response as the result. Supply a full request body as your
input — not a bare prompt. A `postCheck` step (§6.8) runs after the inference call too, on
orchestrator 0.3.0 and later, and sees the raw response at `/result`.

`{ NativeExecute: "ContractAccess" }` also runs no image, and no container at all: it grants
the key to the threshold-encrypted contract its input references, and submits that key —
wrapped to the requester — as its result. See §3.8. Any other `NativeExecute` command is
rejected.

### 6.7 Minimal example

```dockerfile
FROM python:3.12-slim
COPY main.py /main.py
ENTRYPOINT ["python", "/main.py"]
```

```python
import os, sys, json, base64

input_dir = "/input"
files = sorted(os.listdir(input_dir))          # never hard-code the filename
with open(os.path.join(input_dir, files[0]), "rb") as f:
    payload = f.read()

result = {"length": len(payload), "sha": base64.b64encode(payload[:8]).decode()}

# The result is stdout. Nothing else may be printed - not even to stderr.
sys.stdout.write(json.dumps(result))
sys.exit(0)
```

---

### 6.8 The `postCheck` step: attesting a result

`contract.postCheck` names a second program the orchestrator runs **after a successful
compute step**, whether that step was a container or the built-in inference path (§6.6;
inference needs orchestrator 0.3.0 or later). The chain neither prices nor validates it
(§3.3): its fee fields are ignored and settlement reads only `compute`.

What the post-check container sees:

| Mount | Contents |
|---|---|
| `/input` | the step's own `input`, materialized as in §6.2; `"Null"` is allowed |
| `/result` | the compute output, read-only: the container's stdout+stderr, or the raw Ollama response |
| `/output` | scratch, never read |

- `postCheck.program` must be an `Inline` registry reference. `Url`, `Ipfs` and
  `NativeExecute` make the orchestrator reject the job before anything runs.
- Its combined stdout+stderr is submitted **alongside** the result, in the result envelope's
  `postCheck.input` (plaintext, never encrypted), not in place of it.
- Its exit code replaces the compute step's `ExecutionOutcome` (§6.4): `0` keeps `Success`,
  non-zero gives `Failed`, a timeout gives `Terminated`. Its run time is added to
  `compute_duration_ms`, which is bounded on-chain (§5).
- It gets `ATTESTATION_URL` and `PCCS_URL` from the orchestrator's environment when set, and
  nothing from the contract.

The reference program is compute-core's `attestation_verifier` image: it fetches the TDX
quote of the CVM the orchestrator runs in, verifies it with dcap-qvl, checks the compose
hash, and prints one JSON document. A `"TEE"` agreement naming that image as `postCheck`
gets a result whose envelope carries the attestation; `scripts/attested-compute-live.mjs`
and `scripts/attested-inference-live.mjs` show the container and inference shapes. The
compute-scan indexer maps the document to `verification` on the result and `tee` on the
contract and each invocation.

## 7. Known drift — read before debugging

Verified against the current `dev` branches at the time of writing. These are real
inconsistencies between the repositories, not documentation gaps.

1. **`joinGuardian` now tracks the `dev` runtime, not the deployed one.** `spec.ts` and
   `GuardianJoinPrefs` were updated together to `fee_thresholds: Vec<(ComputeType, u128)>`,
   matching `dev`. A runtime predating that change has either a scalar `fee_threshold` or
   no threshold field at all, and encoding against it fails or silently drops the value —
   check which runtime you target before debugging a threshold that did not take effect.

   Note that extrinsic arguments are encoded from *metadata*, not from `spec.ts` —
   `api.tx.staking.guard` resolves `prefs` through the metadata lookup id, so the
   `GuardianPrefs` entry in `spec.ts` is documentation, and the *shape* `joinGuardian`
   passes is what actually has to match.

   The general rule this illustrates: **entries in `spec.ts` that duplicate a metadata type
   are inert** — metadata wins for everything it describes. Only types reached by *name*
   (custom RPCs in `API_RPC`, signed extensions in `API_EXTENSIONS`) are load-bearing.

2. **`MillisecondsPerBlock` is not in metadata.** It is a plain `Get<u64>` on
   `pallet_compute::Config`, not a `#[pallet::constant]`, so `api.consts.compute` does not
   expose it. `getFeeParams()` reads `babe.expectedBlockTime` instead — the runtime wires
   both to the same `MILLISECS_PER_BLOCK`. Adding `#[pallet::constant]` would make this
   exact rather than inferred.

3. **`deadline` means two different things.** `ComputeInfo.deadline` is documented on-chain
   as a block number, but the chain never reads it — contract expiry comes from
   `ContractDeadlineDuration` (§3.6). The orchestrator reads the same field as a **timeout
   in seconds** when running a container, so it is effectively an execution timeout.

4. **`/output` is a dead mount.** The orchestrator bind-mounts
   `<staging>/output` at `/output` read-write, then never reads it and deletes the staging
   tree after submission. The result channel is stdout (§6.3). Either the mount should be
   removed or it should be collected — as it stands it silently invites data loss.

5. **Ports never reach the container.** The orchestrator sources `ports` from a top-level
   extrinsic argument that `compute.agreement` does not define, so port publications are
   reachable only through its direct HTTP job API (§6.5). `programEnv` is no longer in this
   category — it is read, but only for access grants, never as environment variables.

6. **Threshold encryption is bypassable as currently wired.** Two facts compound:

   - `Ciphertext.enc_key` — the `PairingOutput` the symmetric key is derived from — is
     serialized into `td_params`, which is public in the extrinsic. Since the key is
     `gen_stretched_key(enc_key)`, anyone who can read the chain can compute it without any
     guardian participation.
   - `derive_shared_secret` takes a `salt: &[u8; 32]` and shadows it with zeros before use,
     so the derived key is not bound to the contract that requested it.

   The guardian threshold round genuinely runs and produces the right key — but the answer
   is also sitting in the ciphertext. Access grants (§3.8) therefore control *who gets
   served* the data and *who pays for it*; until these are fixed they are not
   confidentiality. Do not put a secret in a `ThresholdHybrid` contract on the strength of
   the encryption alone.

7. **`ComputeInfo.metadata` is omitted by some helpers.** `dataContract`,
   `encryptedDataContract`, `storedCompute` and `accessContract` set it; `simpleCompute`
   and `inferenceCompute` do not. Supply it explicitly if you need a registered artifact to
   be identifiable on chain.

---

## 8. The `ComputePayload` signer option

Several SDK calls pass an `opts` object into `signAndSend` that is neither a normal
extrinsic argument nor a standard signer option:

```ts
{ compute: { daType: 1, verification: 0, compute: 1 } }
```

This is `ComputePayload`, extra data carried by the `CheckCompute` **signed extension** —
it travels with the transaction and is validated before dispatch. `CheckCompute` requires
it to be *default/empty* for every call except an allowlist: `dataAvailability.submitData`,
`compute.agreement`, `compute.result`, `compute.invoke`, and
`guardSession.agreementResponse`. Attaching a non-default payload to any other call is
rejected as `ForbiddenCompute`.

| Field | Meaning |
|---|---|
| `daType` | Only bit `4` is read: on `dataAvailability.submitData` it ties the data to the agreement in `agreement[0]`, which must be `Accepted` (`InvalidAgreement` otherwise). Any other value is carried and ignored — including the `1` the SDK sets on `compute.agreement` |
| `compute` | Carried, not read by the runtime. The SDK sets `0` for dormant, `1` for active |
| `verification` | Carried, not read by the runtime |
| `agreement` | With `daType` 4, its first entry is the 32-byte ID of the agreement the data belongs to |

The SDK sets this for you in `createAgreement`, `submitData` and the encrypted-inference
helpers. You need to construct one by hand only when calling `api.tx` directly.

---

## 9. Failure reference

| Symptom | Cause |
|---|---|
| `InsufficientFreeBalance` | `fees` below the floor (§2.2), or free balance below `fees`. Call `estimateMinFee`. |
| `ZeroComputeRate` | `computeRate` is 0 on an `Active`/`Subscription` contract. Only `Dormant` may be 0. |
| `AgreementFailed` event, nothing reserved | A guardian rejected the offer — `computeRate` under its threshold (§2.4). |
| Free `agreement` dropped from the pool, no `AgreementFailed` | A guardian rejected a free agreement (§2.6). Same cause as `AgreementFailed`. |
| `Invalid: Custom(150)` | A free agreement or invoke would fail at dispatch: rejected already, a contract check, a deposit that cannot be reserved, a storage fee that cannot be paid, or an invoke that fails its checks (§2.6). |
| `Invalid: Payment` on a `Dormant` agreement | The owner cannot pay the storage fee in `currencyId`, or that currency has no exchange rate (§2.7). |
| `ProtocolTreasuryUnset` | A `Dormant` agreement owes a storage fee, but the chain has no protocol treasury to pay it to (§2.7). |
| Free `agreement` or `invoke` waits several blocks | The per-block cap of free calls was full (§2.6). A tip raises its priority. |
| `ForbiddenCompute` | Non-default `ComputePayload` on a call not in the allowlist (§8). |
| `Invalid: Custom(149)` | `guardians` is empty while `compute.program` is not `"Null"` (§3.2). |
| `Invalid: Custom(145)` | Duplicate entries in `guardians` (§3.2). |
| `Invalid: Custom(148)` | A named guardian is not registered/staked (§3.2). |
| Opaque decode failure on `agreement` | Wrong field shape — snake_case keys, or a missing enum payload (§3). |
| `ComputeDurationTooLarge` | Reported duration exceeds `(elapsed_blocks + ComputeDurationGraceBlocks) × block_ms` (§5). |
| `ThresholdCommitmentMismatch` | A `ContractAccess` contract restated threshold params that are not the referenced contract's (§3.8). |
| `ReferencedContractNotEncrypted` | `ContractAccess` pointed at a contract with no threshold commitment — not `Dormant`, or not `ThresholdHybrid` (§3.8). |
| `ContractAccessNeedsContractId` | `ContractAccess` program paired with an input that is not a `ContractId` (§3.8). |
| `ContractAccessMustPay` (pool: `Invalid: Payment`) | A `ContractAccess` contract declared `Dormant`; it must be `Active` or `Subscription` (§3.8). |
| `ContractAccessNeedsThresholdCipher` | `ContractAccess` contract whose own cipher carries no `SilentThreshold` params (§3.8). |
| `InvalidContractType` | `invoke` called on a non-`Subscription` contract. |
| `NotTopLevelCall` | `agreement`, `result` or `invoke` wrapped in a batch, proxy or multisig (§5). |
| `TooManyGuardians` (pool: `ExhaustsResources`) | More than 32 entries in `guardians` (§3.2). |
| `NotResultSubmitter` (pool: `BadSigner`) | `compute.result` signed by an account neither in `compute.resultSubmitters` nor registered in `compute.stakedResultSubmitters` with enough stake (§5). |
| `InsufficientStake` | `compute.registerResultSubmitter` from an account without `staking.minGuardianBond` of active stake bonded as its own controller (§5, spec 34+). |
| `InvalidSubmittor` | `compute.result` whose `submitor` is not its signer (§5). |
| `InvocationRequired` | `compute.result` addressed to a `Subscription`'s contract ID instead of an invocation ID (§5). |
| `InvalidAgreement` on `submitData` | The agreement is not `Accepted`, or you are not its owner (§3.6). |
| `NotContractOwner` | `invoke` called by someone other than the contract owner (§3.6). |
| `TooManyOpenInvocations` | `invoke` while the contract already has `maxOpenInvocations` requests waiting for a result (§3.6). Wait for a result. |
| `InvocationUnfunded` | The remaining reserve does not cover this invocation and every open one at the fee floor (§3.6). Wait for results, or fund a larger subscription. |
| `ContractSettled` | Contract already closed — budget exhausted, deadline passed (the runtime settles it then, §3.6), result received, or refunded on rejection. |
| `AgreementNotFound` | Unknown contract ID, or a `compute.result` whose `request_id` is neither a pending invocation nor a contract (§3.7a). |
| `ContractExpired` | Declared but never returned by the current runtime; expiry surfaces as `ContractSettled`. |
| `invoke` returns Ok but nothing runs | The budget check (or, if settlement in that block was delayed, the deadline check) settled the contract instead (§3.6). |
| `compute.agreement` hangs, never included, no error | A named guardian has not submitted its `agreement_response`; the tx is parked in the future queue (§2.1). |
| Result is empty on-chain | The image wrote to `/output`; only stdout is collected (§6.3). |
| Result contains log noise or banners | stderr is interleaved into stdout (§6.3). |
| Result is corrupted / mojibake | Binary written to stdout; it is decoded as UTF-8 (§6.3). |
| Container sees no environment variables | `programEnv` never becomes env vars; it is only read for access grants (§6.5). |
| `input materialization failed: … names no access grant` | The input references an encrypted contract and `programEnv` names no grant (§3.8). |
| Grant result is `Failed`, orchestrator logs a missing `sharedKey` | The `ContractAccess` contract's cipher is not `ThresholdHybrid`, so no threshold round ran (§3.8). |
| Grant refused before running, `resultCipher` complaint | `ContractAccess` needs `AsymmetricHybrid.Ed25519`; a plaintext result would publish the key (§3.8). |
| Image pull fails for a `Url` program | `Url` expects a `docker save` tarball, not a registry reference (§6.1). |
| Group info cannot be found | No on-chain storage for groups; you need the creation block+index (§4.3). |
| API disconnects mid-flow | `getGuardianParticipants` disconnects the shared API on exit (§4.1). |

---

## 10. Conventions

- **Amounts.** PALI has 18 decimals. `Fee.amount` and `Fee.computeRate` take *human* PALI
  values (`"1.5"`); `buildFee` converts via `toAtomicPaliAmount`. Everything read back off
  the chain is in atomic units — convert with `fromAtomicPaliAmount`.
- **`computeRate` is per millisecond**, not per block or per second.
- **`deadline: 0` means no deadline.**
- **`computerIndices`** indexes into `contract.guardians`, as does `Trusted { trust_index }`.
- **Finality.** `signAndSend` resolves at in-block by default; pass
  `init({ txWaitFinalization: true })` to wait for finalization.
- **Currency.** `currencyId` defaults to `"Native"`; the deposit is reserved in and settled
  from that currency.
