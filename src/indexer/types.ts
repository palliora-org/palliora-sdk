// ---------------------------------------------------------------------------
// @statescan/indexer REST API — TypeScript type definitions
// ---------------------------------------------------------------------------

import { StoreType } from "../compute";

/** Common `indexer` subdocument present on most indexed documents. */
export interface IndexerMeta {
  blockHeight: number;
  blockHash: string;
  blockTime: number;
  extrinsicIndex: number;
  eventIndex: number;
}

// ── Artefacts ───────────────────────────────────────────────────────────────

/** @deprecated Prefer {@link StoreType}. Kept for backward compatibility. */
export type ArtefactType = StoreType | "Data";

export interface ArtefactDocument {
  contractId: string;
  creator: string;
  owner: string;
  storeType: StoreType | string | null;
  contractType: string;
  status?: string;
  groupId: string | null;
  name?: string | null;
  description?: string | null;
  /** @deprecated Prefer `storeType`. May be absent on newer documents. */
  artefactType?: ArtefactType;
  blobRefs?: Array<[number, number] | unknown>;
  indexer: IndexerMeta;
  [key: string]: unknown;
}

export interface ArtefactsQuery {
  /** Server-side filter when supported by the indexer. Prefer client helpers for `storeType`. */
  artefactType?: ArtefactType;
  storeType?: StoreType;
}

export interface ArtefactAccessQuery {
  blockHeight?: number;
  extrinsicIndex?: number;
  retriver?: string;
}

export interface ArtefactContractsQuery {
  blockHeight?: number;
  extrinsicIndex?: number;
  retriver?: string;
}

// ── Contracts ───────────────────────────────────────────────────────────────

export interface ContractResponse {
  peerId?: string;
  acceptance?: boolean;
  creationTime?: number;
  [key: string]: unknown;
}

export interface ContractDocument extends CurrencyInfo, ExtrinsicFeeCurrencyInfo {
  contractId: string;
  creator?: string;
  owner?: string;
  storeType?: string;
  contractType?: string;
  status?: string;
  groupId?: string;
  artefactType?: string;
  parties?: string[];
  responses?: ContractResponse[];
  fee?: string | number;
  /** Currency of every compute amount on this contract (deposit, fees, refund). */
  currency?: IndexedCurrency;
  /** Currency that paid the agreement extrinsic's transaction fee. */
  extrinsicFeeCurrency?: IndexedCurrency;
  /** Storage fee a `Dormant` contract paid the protocol treasury, in `currency`. Absent when none was charged. */
  storageFee?: ResultFeeParty;
  creationTime?: number;
  computeTx?: unknown;
  indexer?: IndexerMeta;
  [key: string]: unknown;
}

export interface ContractsQuery {
  page?: number;
  page_size?: number;
  /** Only contracts whose deposit and settlement are in this currency. */
  currency?: IndexedCurrency;
}

/** Added by the indexer to documents whose currency has known metadata. */
export interface CurrencyInfo {
  /** Raw amounts carry `10^decimals` units per whole token. */
  decimals?: number;
  symbol?: string;
}

/** Added to contracts and results when the currency that paid their extrinsic's fee is known. */
export interface ExtrinsicFeeCurrencyInfo {
  extrinsicFeeDecimals?: number;
  extrinsicFeeSymbol?: string;
}

export interface ComputeDocument {
  jobId?: string;
  contractId?: string;
  orchestrator?: string;
  parties?: string[];
  resultTx?: unknown;
  computeReward?: string | number;
  decryptionFee?: unknown;
  fee?: string | number;
  indexer?: IndexerMeta;
  [key: string]: unknown;
}

export interface ResultFeeParty {
  recipient?: string;
  amount?: string;
  kind?: string;
  [key: string]: unknown;
}

export interface ResultFeeBreakdown {
  inputFee?: ResultFeeParty | null;
  programFee?: ResultFeeParty | null;
  thresholdDecryptionFee?: unknown;
  computeFee?: ResultFeeParty | null;
  submitorFee?: ResultFeeParty | null;
  /**
   * The protocol treasury's share of the compute fee, cut from `submitorFee` rather than
   * charged on top. `null` when the chain took none; absent on results indexed before it.
   */
  protocolFee?: ResultFeeParty | null;
  resultFee?: string;
  totalCharged?: string;
  reservedFee?: string;
  refundedAmount?: string;
  [key: string]: unknown;
}

/** One execution stored in `palliora-compute.results`. */
export interface ResultDocument extends CurrencyInfo, ExtrinsicFeeCurrencyInfo {
  resultId: string;
  contractId: string;
  contractType?: string;
  /** Currency of every amount in `feeBreakdown`, inherited from the contract. */
  currency?: IndexedCurrency;
  /** Currency that paid the `compute.result` extrinsic's transaction fee. */
  extrinsicFeeCurrency?: IndexedCurrency;
  submitor?: string;
  computeDurationMs?: number;
  executionOutcome?: unknown;
  feeBreakdown?: ResultFeeBreakdown;
  indexer?: IndexerMeta;
  [key: string]: unknown;
}

/**
 * With only `contractId`, every result of that contract, oldest first. With any other
 * field (or none), a page of results, newest first, with `total`.
 */
export interface ResultsQuery {
  /** Filter by parent contract. */
  contractId?: string;
  /** Filter by the account that submitted the result. */
  submitor?: string;
  page?: number;
  page_size?: number;
}

export type ContractFlowStatus = "PENDING" | "ACCEPTED" | "PROCESSING" | "COMPLETED";

export interface ContractFlowPhase {
  id: "phase-1" | "phase-2" | "phase-3" | "phase-4" | "phase-5";
  title: string;
  status: string;
  description: string;
  json: Record<string, unknown>;
  active: boolean;
  complete: boolean;
  pending: boolean;
}

/** Combined compute-contract lifecycle assembled from `/api/contract/:id` + `/api/compute/:id` + `/api/results`. */
export interface ContractFlow {
  agreement: ContractDocument;
  /** Latest compute request, if any. Prefer {@link ContractFlow.computes} for session flows. */
  compute: ComputeDocument | null;
  /** Every compute request on this agreement, oldest first. */
  computes: ComputeDocument[];
  /** Execution rows from `palliora-compute.results` for this contract. */
  results: ResultDocument[];
  status: ContractFlowStatus;
  phases: ContractFlowPhase[];
}

/** Combined artefact + access + blobs for a dataset/model/agent detail page. */
export interface ArtefactFlow {
  artefact: ArtefactDocument;
  access: unknown[];
  blobs: BlobDocument[];
}

// ── Blocks ──────────────────────────────────────────────────────────────────

export interface BlockDocument {
  height: number;
  hash: string;
  time: number;
  validator?: string;
  parentHash?: string;
  stateRoot?: string;
  extrinsicsRoot?: string;
  eventsCount?: number;
  extrinsicsCount?: number;
  [key: string]: unknown;
}

/** Payload inside `GET /api/blocks` — `{ data: { blocks, stats } }`. */
export interface BlocksData {
  blocks: BlockDocument[];
  stats?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BlocksQuery {
  page?: number;
  page_size?: number;
}

export interface Overview {
  accounts: number;
  transfers: number;
  latestHeight: number;
  avgBlockTime: number;
  activeValidators: number | null;
}

export interface ChainEvent {
  indexer: IndexerMeta;
  section: string;
  method: string;
  [key: string]: unknown;
}

export interface EventsData {
  items: ChainEvent[];
  page: number;
  pageSize: number;
  /** Events matching the query, across all pages. */
  total: number;
}

export interface EventsQuery {
  page?: number;
  page_size?: number;
  /** Pallet name as the chain reports it, e.g. `"tokens"`, `"currencyTxPayment"`. */
  section?: string;
  /** Event name, e.g. `"Transfer"`, `"ExchangeRateSet"`. */
  method?: string;
  block_height?: number;
  /** With `block_height`: only that extrinsic's events. */
  extrinsic_index?: number;
}

// ── Calls ───────────────────────────────────────────────────────────────────

export interface CallDocument {
  [key: string]: unknown;
}

export interface CallQuery {
  blockHeight: number;
  extrinsicIndex: number;
}

export interface CallMetadataDocument {
  [key: string]: unknown;
}

export interface CallMetadataQuery {
  blockHeight: number;
  extrinsicIndex: number;
}

export interface CallArgsDocument {
  [key: string]: unknown;
}

export interface CallArgsQuery {
  metadataHash: string;
}

// ── Transfers ───────────────────────────────────────────────────────────────

/**
 * Currency as the indexer stores it: "Native", "USDC" or "ForeignAsset:<id>".
 * Amounts beside it are raw units of that currency.
 */
export type IndexedCurrency = "Native" | "USDC" | `ForeignAsset:${number}` | string;

export interface TransferDocument extends CurrencyInfo {
  indexer: IndexerMeta;
  from?: string;
  to?: string;
  /**
   * Raw amount as a decimal string. Transfers indexed before amounts were normalized may
   * hold a number, or a hex string above 2^53; `BigInt()` reads all three.
   */
  balance?: string | number;
  /** Absent on transfers indexed before token transfers were tracked (all native). */
  currency?: IndexedCurrency;
  [key: string]: unknown;
}

export interface TransfersQuery {
  page?: number;
  page_size?: number;
  /** Only transfers of this currency. */
  currency?: IndexedCurrency;
  /** Transfers sent or received by this address. */
  address?: string;
  /** Transfers sent by this address. */
  from?: string;
  /** Transfers received by this address. */
  to?: string;
}

// ── Extrinsics ──────────────────────────────────────────────────────────────

export interface ExtrinsicDocument {
  indexer: {
    blockHeight: number;
    extrinsicIndex: number;
    blockHash?: string;
    blockTime?: number;
    eventIndex?: number;
  };
  hash: string;
  isSigned: boolean;
  /** Signed only: the currency that paid the transaction fee. */
  feeCurrency?: IndexedCurrency;
  /** Signed only: raw fee, tip included, in `feeCurrency` units (decimal string). */
  fee?: string;
  /** `feeCurrency`'s decimals and symbol, when known. */
  feeDecimals?: number;
  feeSymbol?: string;
  [key: string]: unknown;
}

export interface ExtrinsicsQuery {
  page?: number;
  page_size?: number;
  /** Set to `"true"` to return only signed extrinsics. */
  signed_only?: "true" | "false" | boolean;
  /** Only extrinsics whose fee was paid in this currency. */
  fee_currency?: IndexedCurrency;
  /** Only extrinsics signed by this address. */
  signer?: string;
}

// ── Addresses ───────────────────────────────────────────────────────────────

export interface AddressDocument {
  address: string;
  /** Native (PALI) balance, raw units as decimal strings. */
  data?: {
    free: string;
    reserved: string;
    total: string;
    miscFrozen: string;
    [key: string]: unknown;
  };
  /** Non-native balances (served by `getAddress` only). */
  tokens?: TokenBalanceDocument[];
  [key: string]: unknown;
}

export interface AddressesQuery {
  page?: number;
  page_size?: number;
}

/** One non-native currency balance of an address, raw units as decimal strings. */
export interface TokenBalanceDocument {
  currency: IndexedCurrency;
  /** The on-chain CurrencyId as JSON, e.g. `{ "foreignAsset": 0 }`. */
  currencyId: unknown;
  /** The currency's decimals; `null` until its metadata is registered on chain. */
  decimals: number | null;
  /** The currency's symbol; `null` until its metadata is registered on chain. */
  symbol: string | null;
  free: string;
  reserved: string;
  frozen: string;
  total: string;
}

// ── Currencies ──────────────────────────────────────────────────────────────

/**
 * A non-native currency: its registered metadata (vector pallet) and its fee exchange rate
 * (currencyTxPayment). A currency can have a rate before its metadata, so `decimals` and
 * `symbol` may be absent.
 */
export interface CurrencyDocument {
  currency: IndexedCurrency;
  /** The on-chain CurrencyId as JSON, e.g. `{ "foreignAsset": 0 }`. */
  currencyId: unknown;
  /** Raw amounts carry `10^decimals` units per whole token. */
  decimals?: number;
  symbol?: string;
  /** Bridge-side asset id; only for assets registered through `registerBridgedAsset`. */
  assetId?: string;
  /**
   * Raw FixedU128 (`1e18` = 1.0): the currency's raw units charged per raw unit of PALI fee.
   * `formatTokenAmount(feeRate, decimals)` is whole tokens per PALI. Absent if never set;
   * `null` once cleared, when the currency can no longer pay fees.
   */
  feeRate?: string | null;
}

/** One `currencyTxPayment.ExchangeRateSet`; `rate` as in {@link CurrencyDocument.feeRate}. */
export interface FeeRateChange {
  rate: string | null;
  indexer: IndexerMeta;
}

/** `GET /api/currency/:currency`: the currency plus its last 50 rate changes, newest first. */
export interface CurrencyDetailDocument extends CurrencyDocument {
  feeRateHistory: FeeRateChange[];
}

// ── Blobs ───────────────────────────────────────────────────────────────────

export interface BlobDocument {
  indexer: IndexerMeta;
  [key: string]: unknown;
}

// ── Guardians ───────────────────────────────────────────────────────────────

/**
 * Identity-enriched guardian from `GET /api/guardian-groups`.
 * `displayName` is the on-chain identity display, or `null` if none is set.
 */
export interface GuardianDocument {
  account: string;
  displayName: string | null;
}

export interface GuardianGroupDocument {
  groupId: string;
  creator?: string;
  guardians: string[];
  /**
   * Parallel to {@link GuardianGroupDocument.guardians}.
   * Identity display name for each address, or `null` if unset.
   */
  guardianNames: Array<string | null>;
  groupPk?: string;
  tauParams?: string;
  aggKey?: string;
  status?: string;
  success?: boolean;
  indexer?: IndexerMeta;
  creationTime?: number;
  [key: string]: unknown;
}

export interface GuardianGroupsQuery {
  guardian?: string;
}

// ── Access (legacy) ─────────────────────────────────────────────────────────

export interface AccessDocument {
  [key: string]: unknown;
}

export interface AccessQuery {
  blockHeight?: number;
  extrinsicIndex?: number;
  retriver?: string;
}

// ── Response Envelopes ──────────────────────────────────────────────────────

/** Standard success response: `{ success: true, data: T }`. */
export interface SuccessResponse<T> {
  success: true;
  data: T;
}

/** Paginated success response: `{ success: true, data: T[], total: number }`. */
export interface PaginatedResponse<T> {
  success: true;
  data: T[];
  total: number;
}

/** Access-style success response: `{ success: true, data: T[], message: string }`. */
export interface AccessResponse<T> {
  success: true;
  data: T[];
  message: string;
}

/** Address-style response (no `success` flag): `{ data: T }`. */
export interface DataOnlyResponse<T> {
  data: T;
}

/** Error response from the indexer. */
export interface ErrorResponse {
  success: false;
  message: string;
}
