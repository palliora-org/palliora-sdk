import type { IndexerClient } from "./client";
import type { CurrencyDocument, DataOnlyResponse, IndexedCurrency } from "./types";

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
 * Fetch one currency's decimals and symbol.
 *
 * `GET /api/currency/:currency`
 *
 * @param client    Configured {@link IndexerClient}
 * @param currency  "USDC" or "ForeignAsset:<id>"
 * @throws {IndexerHttpError} `404` when the currency has no registered metadata
 */
export async function getCurrency(
  client: IndexerClient,
  currency: IndexedCurrency,
): Promise<DataOnlyResponse<CurrencyDocument>> {
  return client.get(`/api/currency/${encodeURIComponent(currency)}`);
}
