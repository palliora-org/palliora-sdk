import type { IndexerClient } from "./client";
import { PALI_DECIMALS } from "../utils/token";
import type { CurrencyDetailDocument, CurrencyDocument, DataOnlyResponse, IndexedCurrency } from "./types";

/**
 * Fetch every currency whose decimals and symbol are registered on chain.
 *
 * `GET /api/currencies`
 *
 * @param client  Configured {@link IndexerClient}
 */
export async function getCurrencies(
  client: IndexerClient,
): Promise<DataOnlyResponse<CurrencyDocument[]>> {
  return client.get("/api/currencies");
}

/**
 * Fetch one currency's decimals, symbol, fee rate and fee-rate history.
 *
 * `GET /api/currency/:currency`
 *
 * @param client    Configured {@link IndexerClient}
 * @param currency  "USDC" or "ForeignAsset:<id>"
 * @throws {IndexerHttpError} `404` when the chain has neither metadata nor a fee rate for it
 */
export async function getCurrency(
  client: IndexerClient,
  currency: IndexedCurrency,
): Promise<DataOnlyResponse<CurrencyDetailDocument>> {
  return client.get(`/api/currency/${encodeURIComponent(currency)}`);
}

const decimalsCache = new Map<string, number>();

/**
 * A currency's decimals: 18 for "Native" (PALI), otherwise its registered metadata from
 * the indexer. Cached per indexer and currency, since registered decimals do not change.
 *
 * @throws {IndexerHttpError} `404` when the indexer does not know the currency
 * @throws {Error} when it knows the currency (e.g. from a fee rate) but no decimals are registered
 */
export async function getCurrencyDecimals(
  client: IndexerClient,
  currency: IndexedCurrency,
): Promise<number> {
  if (currency === "Native") return PALI_DECIMALS;

  const key = `${client.baseUrl}|${currency}`;
  const cached = decimalsCache.get(key);
  if (cached !== undefined) return cached;

  const { data } = await getCurrency(client, currency);
  if (data.decimals == null) {
    throw new Error(`${currency} has no registered decimals on chain`);
  }
  decimalsCache.set(key, data.decimals);
  return data.decimals;
}
