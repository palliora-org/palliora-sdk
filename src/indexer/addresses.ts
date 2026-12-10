import type { IndexerClient } from "./client";
import type {
  AddressDocument,
  AddressesQuery,
  DataOnlyResponse,
  PaginatedResponse,
  TokenBalanceDocument,
} from "./types";

/**
 * Fetch addresses by native balance, highest first.
 *
 * `GET /api/addresses`
 *
 * Without a query: the top 50 as a raw array, not a `{ success, data }` envelope. With
 * `page` or `page_size`: that page with `total`.
 *
 * @param client  Configured {@link IndexerClient}
 * @param query   Pagination — `page` (0-indexed), `page_size` (max 100)
 */
export async function getAddresses(client: IndexerClient): Promise<AddressDocument[]>;
export async function getAddresses(
  client: IndexerClient,
  query: AddressesQuery,
): Promise<PaginatedResponse<AddressDocument>>;
export async function getAddresses(
  client: IndexerClient,
  query?: AddressesQuery,
): Promise<AddressDocument[] | PaginatedResponse<AddressDocument>> {
  return client.get("/api/addresses", query ? { ...query } : undefined);
}

/**
 * Fetch a single address document.
 *
 * `GET /api/address/:address`
 *
 * **Note:** This endpoint returns `{ data }` without a `success` field.
 *
 * @param client   Configured {@link IndexerClient}
 * @param address  The substrate address to look up
 */
export async function getAddress(
  client: IndexerClient,
  address: string,
): Promise<DataOnlyResponse<AddressDocument>> {
  return client.get(`/api/address/${encodeURIComponent(address)}`);
}

/**
 * Fetch an address's non-native token balances (USDC, bridged assets).
 *
 * `GET /api/address/:address/tokens`
 *
 * Amounts are raw: scale them by the decimals the token was registered with.
 *
 * @param client   Configured {@link IndexerClient}
 * @param address  The substrate address to look up
 */
export async function getAddressTokens(
  client: IndexerClient,
  address: string,
): Promise<DataOnlyResponse<TokenBalanceDocument[]>> {
  return client.get(`/api/address/${encodeURIComponent(address)}/tokens`);
}
