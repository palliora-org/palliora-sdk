import { getApi, signAndSend, feeCurrencyOption, DEFAULT_COMPUTE_PAYLOAD } from "../chain";
import { assert, debugLog } from "../utils";
import { formatPaliAmount } from "../utils/token";
import type { KeyringPair } from "@polkadot/keyring/types";
import type { CurrencyId } from "../chain/types";

export interface TransferOptions {
  /** Currency to send. Defaults to "Native" (PALI). Amounts are in that currency's raw units. */
  currency?: CurrencyId;
  /** Currency that pays the transaction fee. Defaults to "Native" (PALI). */
  feeCurrency?: CurrencyId;
}

export async function transfer(account: KeyringPair, amountBaseUnits: bigint, address: string, options: TransferOptions = {}) {
  const api = await getApi();

  assert(api, "API not initialized");

  const { currency = "Native", feeCurrency } = options;
  const isNative = currency === "Native";
  debugLog(`\nTransferring funds to account: ${address} with amount: ${isNative ? formatPaliAmount(amountBaseUnits) : `${amountBaseUnits} raw ${JSON.stringify(currency)}`}`);

  const tx = isNative
    ? api.tx.balances.transferKeepAlive(address, amountBaseUnits)
    : api.tx.currencies.transfer(address, currency, amountBaseUnits);
  const hash = await signAndSend(tx, account, { ...DEFAULT_COMPUTE_PAYLOAD, ...feeCurrencyOption(feeCurrency) });

  debugLog(`Transfer transaction sent with hash: ${hash.hash}`);
  return hash;
}
