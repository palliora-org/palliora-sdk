import { waitsForFinalization } from "../config";
import { getApi } from "./singleton";
import { isFunction } from "@polkadot/util";
import { DEFAULT_COMPUTE_PAYLOAD } from "./spec";
import bs58 from "bs58";
import { getGuardianList } from "../guardian";
import { assert, debugLog } from "../utils";
import type { KeyringPair } from "@polkadot/keyring/types";
import type { SubmittableExtrinsic } from "@polkadot/api/types";
import type { ISubmittableResult } from "@polkadot/types/types";
import type { EventRecord } from "@polkadot/types/interfaces";
import type { ApiPromise } from "@polkadot/api";
import type { Header, SignedBlock } from "@polkadot/types/interfaces";
import { AgreementStatus, ContractInfo, ContractType, InvocationInfo, SubmissionReceipt } from "./types";
import type { CurrencyId } from "./types";

/** ISubmittableResult extended with the concrete blockNumber present after finalization */
interface SubmittableResultExtended extends ISubmittableResult {
  readonly blockNumber?: { toNumber(): number };
}

/**
 * signAndSend option selecting the currency that pays the transaction fee (and tip).
 * "Native" (or omitted) pays in PALI; any other currency needs an exchange rate set
 * in `currencyTxPayment.exchangeRates`, or the pool rejects the extrinsic (1010).
 */
export function feeCurrencyOption(feeCurrency?: CurrencyId): { currencyId: CurrencyId | null } {
  return { currencyId: !feeCurrency || feeCurrency === "Native" ? null : feeCurrency };
}

export const signAndSend = async (request: SubmittableExtrinsic<'promise'>, account: KeyringPair, opts: Record<string, unknown> = DEFAULT_COMPUTE_PAYLOAD) => {
  // currencyId feeds ChargeCurrencyTransactionPayment's extra field; null (None) pays
  // fees in the native currency, matching pre-upgrade behavior. Callers may override.
  const signOpts = { currencyId: null, ...opts };
  const tx_result: SubmittableResultExtended = await new Promise((res, err) => {
    // opts contains custom chain-specific fields (daType, compute, etc.) that extend SignerOptions
    request.signAndSend(account, signOpts as Parameters<typeof request.signAndSend>[1], (result: SubmittableResultExtended) => {
      // console.trace(result.toHuman());
      if (result.isFinalized) {
        res(result);
      }
      if (!waitsForFinalization() && result.isInBlock) {
        res(result);
      }
      if (result.isError) err(result);
    });
  });
  // console.trace(tx_result.toHuman());

  if (tx_result.isError) {
    throw new Error(`Transaction failed with error: ${tx_result.dispatchError}`);
  }

  if (tx_result.dispatchError) {
    throw new Error(
      `Transaction dispatched with error: ${tx_result.dispatchError}`
    );
  }

  console.debug(
    `Transaction ${tx_result.txHash.toHex()} included in timepoint ${
      tx_result.blockNumber
    }-${tx_result.txIndex}`
  );

  return {
    blockNumber: tx_result.blockNumber?.toNumber() ?? 0,
    index: tx_result.txIndex ?? 0,
    hash: tx_result.txHash.toHex(),
    tx_result: tx_result as ISubmittableResult,
  };
};

/**
 * Retries {@link signAndSend} with exponential backoff, for RPC endpoints that
 * intermittently drop connections or time out mid-submission.
 *
 * @param request   Unsigned extrinsic to submit
 * @param account   Signing account
 * @param opts      Extra signer options, forwarded to `signAndSend` (see its defaults)
 * @param retries   Number of retry attempts after the initial try (default 3)
 * @param backoffMs Base delay before the first retry; doubles each subsequent attempt (default 1000)
 */
export const retrySignAndSend = async (
  request: SubmittableExtrinsic<'promise'>,
  account: KeyringPair,
  opts?: Record<string, unknown>,
  retries = 3,
  backoffMs = 1000,
) => {
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await signAndSend(request, account, opts);
    } catch (err) {
      lastError = err;
      if (attempt === retries) break;

      const delay = backoffMs * 2 ** attempt;
      debugLog(`retrySignAndSend: attempt ${attempt + 1} failed, retrying in ${delay}ms`, err);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
};

export const getFileMetadataCall = async (
  api: ApiPromise,
  metadataRef: [number, number]
) => {
  const block = await getBlock(api, metadataRef[0]);
  const call = block.block.extrinsics[metadataRef[1]];
  return call.method;
};

const getBlock = async (api: ApiPromise, blockNumber: number) => {
  const blockHash = await api.rpc.chain.getBlockHash(blockNumber);
  return await api.rpc.chain.getBlock(blockHash);
};

export const getGuardianAddress = async () => {
  const api = await getApi();

  if (!api) throw new Error("API not initialized");
  assert(
    isFunction(api.query["guardian"]?.["workerByKey"]),
    `api.query.guardian.workerByKey does not exist`,
  );

  const list = await getGuardianList();

  const addresses = await Promise.all(
    list.map(async (item) => {
      const peerid = bs58.decode(item).slice(6, 38);
      return ((await api.query["guardian"]["workerByKey"](peerid)).toString());
    })
  );

  return list.map((peerid, index) => ({ peerid, address: addresses[index] }));
};

export const getGuardianNwParams = async () => {
  try {
    const api = await getApi();
    if (!api) throw new Error("API not initialized");

    const rpc = api.rpc as unknown as Record<
      string,
      Record<string, (...params: unknown[]) => Promise<unknown>>
    >;
    const section = "guardian";
    const method = "guardianNwParams";

    assert(
      isFunction(rpc[section]?.[method]),
      `api.rpc.${section}.guardianNwParams does not exist`
    );

    const guardianNwParams = (await rpc[section][method]()) as Record<
      string,
      unknown
    >;
    if (
      typeof guardianNwParams === "object" &&
      guardianNwParams !== null &&
      "kzg" in guardianNwParams
    ) {
      return (guardianNwParams.kzg as { toHex(): string }).toHex().slice(2);
    } else {
      throw new Error(`Invalid ${guardianNwParams} format`);
    }
  } catch (error) {
    console.error({ error });
    throw error;
  }
};

/**
 * Reads back the on-chain record for an agreement/contract created via
 * `createAgreement`, from `compute.contracts`.
 *
 * @param contractId - Hex-encoded agreement ID (as returned by `createAgreement`).
 * @returns The decoded {@link ContractInfo}, or `null` if no contract exists for that ID.
 */
export async function getContractInfo(contractId: string): Promise<ContractInfo | null> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  assert(
    isFunction(api.query["compute"]?.["contracts"]),
    `api.query.compute.contracts does not exist`,
  );

  const raw = await api.query["compute"]["contracts"](contractId);
  const info = raw.toPrimitive() as {
    status: AgreementStatus;
    owner: string;
    originBlock: number;
    invocationCount: number;
    usagePrice: number | string;
    contractType: ContractType;
  } | null;

  if (!info) return null;

  return {
    status: info.status,
    owner: info.owner,
    originBlock: info.originBlock,
    invocationCount: info.invocationCount,
    usagePrice: BigInt(info.usagePrice),
    contractType: info.contractType,
  };
}

/**
 * Reads back one subscription invocation from `compute.invocations`.
 *
 * Invocations are removed once `compute.result` answers them, and with their contract when
 * it settles, so this returns `null` for an ID that never existed, for one whose result has
 * already landed, and for one whose contract has settled. To map a completed invocation
 * back to its contract, read the `contract_id` off the `compute.ComputeResult` event
 * instead.
 *
 * @param invocationId - Hex-encoded invocation ID, as emitted by `compute.ComputeInvoked`.
 */
export async function getInvocationInfo(invocationId: string): Promise<InvocationInfo | null> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  assert(
    isFunction(api.query["compute"]?.["invocations"]),
    `api.query.compute.invocations does not exist`,
  );

  const raw = await api.query["compute"]["invocations"](invocationId);
  const info = raw.toPrimitive() as {
    contractId: string;
    index: number;
    invoker: string;
    startedBlock: number;
  } | null;

  if (!info) return null;

  return {
    contractId: info.contractId,
    index: info.index,
    invoker: info.invoker,
    startedBlock: info.startedBlock,
  };
}

/**
 * Fetches the block at `blockHeight`, extracts the extrinsic at
 * `extrinsicIndex`, and returns both the raw codec object and its human-readable
 * decoded form.
 *
 * Throws if the block cannot be found or the index is out of range.
 */
export async function fetchAndDecodeExtrinsic(
  blockHeight: number,
  extrinsicIndex: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ raw: any; decoded: Record<string, unknown> }> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  const blockHash = await api.rpc.chain.getBlockHash(blockHeight);
  const signedBlock = await api.rpc.chain.getBlock(blockHash);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const extrinsics: any[] = signedBlock.block.extrinsics;
  if (extrinsicIndex >= extrinsics.length) {
    throw new Error(
      `extrinsic index ${extrinsicIndex} out of range — ` +
        `block ${blockHeight} has ${extrinsics.length} extrinsics`,
    );
  }

  const raw = extrinsics[extrinsicIndex];
  const decoded = raw.toHuman() as Record<string, unknown>;

  return { raw, decoded };
}

/**
 * Finds the first event record matching `section`/`method` (case-insensitive)
 * among a transaction's emitted events, e.g. `tx_result.events` from {@link signAndSend}.
 */
export function findEvent(
  events: EventRecord[],
  section: string,
  method: string,
): EventRecord | undefined {
  return events.find(
    (record) =>
      record.event.section.toLowerCase() === section.toLowerCase() &&
      record.event.method.toLowerCase() === method.toLowerCase(),
  );
}

export type BlockScanFilter =
  | {
      /** Pallet name, e.g. "dataAvailability" (case-insensitive) */
      section: string;
      /** Event name, e.g. "DaccGuardianGroup" (case-insensitive) */
      method: string;
      predicate?: never;
    }
  | {
      /**
       * Custom predicate called for every event record in each scanned block.
       * The full signed block is pre-fetched before any predicate call.
       * Return true to accept the match and resolve, false to skip and keep scanning.
       */
      predicate: (block: SignedBlock, event: EventRecord['event'], phase: EventRecord['phase']) => boolean | Promise<boolean>;
      section?: never;
      method?: never;
    };

export type BlockScanResult = {
  blockHash: string;
  blockNumber: number;
  /** Index of the extrinsic that emitted the event, or null for inherents */
  extrinsicIndex: number | null;
  /** Returns the full signed block; cached when predicate mode was used */
  block: () => Promise<SignedBlock>;
  /** All event records for this block */
  events: EventRecord[];
};

/**
 * Subscribes to new block headers and resolves with a match descriptor as soon
 * as a qualifying event is found.
 *
 * Supply exactly one of:
 * - `section` + `method` — lightweight name match, no block fetch
 * - `predicate(block, event, phase)` — full control; block is pre-fetched
 *
 * @param api        Connected ApiPromise instance
 * @param filter     Either a name filter or a predicate (mutually exclusive)
 * @param startBlock Ignore blocks with a number strictly below this value
 * @param maxBlocks  Reject after scanning this many blocks; pass 0 to wait indefinitely (default 20)
 */
export const scanForBlockEvent = (
  api: ApiPromise,
  filter: BlockScanFilter,
  startBlock?: number,
  maxBlocks = 20
): Promise<BlockScanResult> => {
  const hasPredicate = "predicate" in filter;
  let blocksScanned = 0;
  let done = false;

  return new Promise((resolve, reject) => {
    const unsubPromise: Promise<() => void> = api.rpc.chain.subscribeNewHeads(
      async (header: Header) => {
        if (done) return;

        const currentBlock: number = header.number.toNumber();
        if (startBlock !== undefined && currentBlock < startBlock) return;

        blocksScanned++;
        if (maxBlocks > 0 && blocksScanned > maxBlocks) {
          done = true;
          unsubPromise.then((unsub) => unsub());
          reject(new Error(`No matching event found within ${maxBlocks} blocks`));
          return;
        }

        try {
          const blockHash = await api.rpc.chain.getBlockHash(currentBlock);

          // Pre-fetch block when using predicate so the caller can inspect extrinsics
          const eventsResult = await api.query.system.events.at(blockHash);
          const events = eventsResult as unknown as EventRecord[];
          const blockData: SignedBlock | null = await (hasPredicate ? api.rpc.chain.getBlock(blockHash) : Promise.resolve(null));

          for (const record of events) {
            const { event, phase } = record;

            const matched: boolean = hasPredicate
              ? await (filter as { predicate: Function }).predicate(blockData, event, phase)
              : event.section.toLowerCase() === (filter as { section: string; method: string }).section.toLowerCase() &&
                event.method.toLowerCase() === (filter as { section: string; method: string }).method.toLowerCase();

            if (!matched) continue;

            done = true;
            unsubPromise.then((unsub) => unsub());
            resolve({
              blockHash: blockHash.toHex(),
              blockNumber: currentBlock,
              extrinsicIndex: phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : null,
              block: blockData ? () => Promise.resolve(blockData) : () => api.rpc.chain.getBlock(blockHash),
              events,
            });
            return;
          }
        } catch (err) {
          debugLog(`scanForBlockEvent: error scanning block ${currentBlock}: ${err}`);
        }
      }
    );
  });
};

/**
 * Resolves as soon as the next block header is produced. Useful as a plain
 * polling tick, e.g. between rounds of a manual wait loop.
 */
export async function waitForNextBlock(): Promise<{ blockNumber: number; blockHash: string }> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  return new Promise((resolve, reject) => {
    let unsubFn: (() => void) | undefined;
    let settled = false;

    api.rpc.chain.subscribeNewHeads((header: Header) => {
      if (settled) return;
      settled = true;
      unsubFn?.();
      resolve({ blockNumber: header.number.toNumber(), blockHash: header.hash.toHex() });
    }).then((fn) => {
      if (settled) fn();
      else unsubFn = fn;
    }).catch((err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Subscribes to new block headers and scans each block's extrinsics until a
 * `compute.result` extrinsic matching `requestId` is found.  Resolves with the
 * {@link SubmissionReceipt} (extrinsic hash, block height, and extrinsic index).
 *
 * The result-relay submits the extrinsic asynchronously, so this watcher may
 * need to observe several blocks before the tx lands.
 *
 * @param requestId  - The hex-encoded request ID to match (e.g. "0xabc123…").
 * @param timeoutMs  - Milliseconds to wait before giving up (default: 10 min).
 */
export async function watchForSubmissionReceipt(
  requestId: string,
  timeoutMs = 10 * 60 * 1_000,
): Promise<SubmissionReceipt> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  return new Promise<SubmissionReceipt>((resolve, reject) => {
    let unsubFn: (() => void) | undefined;
    let settled = false;

    const cleanup = (settleFn: () => void) => {
      if (settled) return;
      settled = true;
      unsubFn?.();
      settleFn();
    };

    const timer = setTimeout(
      () => cleanup(() => reject(new Error(`receipt watch timed out for requestId=${requestId}`))),
      timeoutMs,
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api.rpc.chain.subscribeNewHeads(async (header: any) => {
      if (settled) return;
      try {
        const blockNumber: number = header.number.toNumber();
        const blockHash = header.hash;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const signedBlock: any = await api.rpc.chain.getBlock(blockHash);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const extrinsics: any[] = signedBlock.block.extrinsics;

        for (let i = 0; i < extrinsics.length; i++) {
          const ext = extrinsics[i];
          const decoded = ext.toHuman() as Record<string, unknown>;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const method = decoded?.method as any;

          if (
            String(method?.section ?? '').toLowerCase() === 'compute' &&
            String(method?.method ?? '').toLowerCase() === 'result'
          ) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const args = method?.args as any;
            // The first argument to compute.result is the request ID.
            const onChainId = String(args?.request_id ?? args?.requestId ?? args?.[0] ?? '');

            if (onChainId === requestId) {
              clearTimeout(timer);
              cleanup(() =>
                resolve({
                  extrinsicHash: (ext.hash as { toHex(): string }).toHex(),
                  blockHeight: blockNumber,
                  extrinsicIndex: i,
                }),
              );
              return;
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[watchReceipt] block check failed requestId=${requestId}: ${msg}`);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }).then((fn: any) => {
      if (settled) {
        // Already resolved/rejected before the subscribe promise returned — unsub now.
        (fn as () => void)();
      } else {
        unsubFn = fn as () => void;
      }
    }).catch((err: unknown) => {
      clearTimeout(timer);
      cleanup(() => reject(err));
    });
  });
}

/**
 * Fetches block events at `blockHeight` and returns the request ID from the
 * `compute.AgreementCreated` event emitted by the extrinsic at `extrinsicIndex`.
 * Returns `null` if no matching event is found for that extrinsic.
 */
/**
 * Reads the invocation ID off the `compute.ComputeInvoked` event emitted by the
 * `compute.invoke` at `extrinsicIndex`, or `null` if that extrinsic emitted none.
 *
 * A `compute.invoke` emits no `ComputeInvoked` when the deadline or budget check settled
 * the contract instead — the call still succeeds, so `null` here means "no job started",
 * not "lookup failed".
 */
export async function getComputeInvokedInvocationId(
  blockHeight: number,
  extrinsicIndex: number,
): Promise<string | null> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  const blockHash = await api.rpc.chain.getBlockHash(blockHeight);
  const apiAt = await api.at(blockHash);
  const allEvents = (await apiAt.query.system.events()) as unknown as EventRecord[];

  const extrinsicEvents = allEvents.filter(
    (record) => record.phase.isApplyExtrinsic && record.phase.asApplyExtrinsic.toNumber() === extrinsicIndex,
  );

  const match = findEvent(extrinsicEvents, "compute", "ComputeInvoked");
  if (!match) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dataHuman = match.event.data.toHuman() as Record<string, unknown> | unknown[];
  if (Array.isArray(dataHuman)) {
    // Positional fallback: ComputeInvoked is { invocationId, contractId, who }, invocation first.
    const first = dataHuman[0];
    if (first != null) return String(first);
  } else if (dataHuman !== null && typeof dataHuman === "object") {
    const id = dataHuman["invocationId"] ?? dataHuman["invocation_id"];
    if (id != null) return String(id);
  }

  return null;
}

export async function getAgreementCreatedRequestId(
  blockHeight: number,
  extrinsicIndex: number,
): Promise<string | null> {
  const api = await getApi();
  if (!api) throw new Error("API not initialized");

  const blockHash = await api.rpc.chain.getBlockHash(blockHeight);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const apiAt = await api.at(blockHash);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allEvents = (await apiAt.query.system.events()) as unknown as EventRecord[];

  // Only consider events produced by the extrinsic at our index.
  const extrinsicEvents = allEvents.filter(
    (record) => record.phase.isApplyExtrinsic && record.phase.asApplyExtrinsic.toNumber() === extrinsicIndex,
  );

  const match = findEvent(extrinsicEvents, "compute", "AgreementCreated");
  if (!match) return null;

  // Decode event data and extract the request ID.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dataHuman = match.event.data.toHuman() as Record<string, unknown> | unknown[];
  if (Array.isArray(dataHuman)) {
    const first = dataHuman[0];
    if (first != null) return String(first);
  } else if (dataHuman !== null && typeof dataHuman === 'object') {
    const id = dataHuman['requestId'] ?? dataHuman['request_id'] ?? dataHuman['id'];
    if (id != null) return String(id);
  }

  return null;
}
