import type { IndexerClient } from "./client";
import type {
  ContractDocument,
  ContractsQuery,
  ComputeDocument,
  PaginatedResponse,
  ResultDocument,
  ResultsQuery,
  SuccessResponse,
} from "./types";

/**
 * Fetch a paginated list of contracts.
 *
 * `GET /api/contracts`
 *
 * @param client  Configured {@link IndexerClient}
 * @param query   Pagination — `page` (0-indexed), `page_size` (default 25)
 * @returns `{ success: true, data: ContractDocument[], total: number }`
 */
export async function getContracts(
  client: IndexerClient,
  query?: ContractsQuery,
): Promise<PaginatedResponse<ContractDocument>> {
  return client.get("/api/contracts", query ? { ...query } : undefined);
}

/**
 * Fetch a single contract by its ID.
 *
 * `GET /api/contract/:id`
 *
 * @param client  Configured {@link IndexerClient}
 * @param id      The contract identifier
 */
export async function getContract(
  client: IndexerClient,
  id: string,
): Promise<SuccessResponse<ContractDocument>> {
  return client.get(`/api/contract/${encodeURIComponent(id)}`);
}

/**
 * Fetch compute request data for a specific contract.
 *
 * `GET /api/compute/:id`
 *
 * @param client  Configured {@link IndexerClient}
 * @param id      The contract identifier
 */
export async function getCompute(
  client: IndexerClient,
  id: string,
): Promise<SuccessResponse<ComputeDocument>> {
  return client.get(`/api/compute/${encodeURIComponent(id)}`);
}

/**
 * Fetch compute results from `palliora-compute.results`.
 *
 * `GET /api/results`
 *
 * With only `contractId`: every result of that contract, oldest first. With `submitor`,
 * `page` or `page_size` (or no query): a page of results, newest first, with `total`.
 */
export async function getResults(
  client: IndexerClient,
  query: { contractId: string; submitor?: undefined; page?: undefined; page_size?: undefined },
): Promise<SuccessResponse<ResultDocument[]>>;
export async function getResults(
  client: IndexerClient,
  query?: ResultsQuery,
): Promise<PaginatedResponse<ResultDocument>>;
export async function getResults(
  client: IndexerClient,
  query?: ResultsQuery,
): Promise<SuccessResponse<ResultDocument[]> | PaginatedResponse<ResultDocument>> {
  return client.get("/api/results", query ? { ...query } : undefined);
}

/**
 * Fetch a single compute result by `resultId`.
 *
 * `GET /api/result/:id`
 */
export async function getResult(
  client: IndexerClient,
  id: string,
): Promise<SuccessResponse<ResultDocument>> {
  return client.get(`/api/result/${encodeURIComponent(id)}`);
}
