import { getApi } from "../chain";
import { assert } from "../utils";
import { formatBalanceWithTokenProperties } from "../utils/token";
import type { CurrencyId } from "../chain/types";

export interface Balance {
  free: bigint;
  reserved: bigint;
  frozen: bigint;
  /** Free balance formatted with the chain's token symbol/decimals, e.g. "1.5 PALI". */
  formatted: string;
}

/** Reads an account's free/reserved/frozen balance from `system.account`. */
export async function getBalance(address: string): Promise<Balance> {
  const api = await getApi();
  assert(api, "API not initialized");

  const account = (await api.query.system.account(address)).toPrimitive() as {
    data: { free: string | number; reserved: string | number; frozen: string | number };
  };

  const free = BigInt(account.data.free);
  const reserved = BigInt(account.data.reserved);
  const frozen = BigInt(account.data.frozen);

  return {
    free,
    reserved,
    frozen,
    formatted: await formatBalanceWithTokenProperties(free),
  };
}

export interface TokenBalance {
  currency: CurrencyId;
  free: bigint;
  reserved: bigint;
  frozen: bigint;
}

/**
 * Reads an account's balance in a non-native currency from `tokens.accounts`.
 * Amounts are raw: the chain does not store a token's decimals, so scale them
 * with the decimals the token was registered with (USDC 6, an 18-decimal bridge 18).
 */
export async function getTokenBalance(address: string, currency: CurrencyId): Promise<TokenBalance> {
  const api = await getApi();
  assert(api, "API not initialized");

  const account = (await api.query.tokens.accounts(address, currency)).toPrimitive() as {
    free: string | number; reserved: string | number; frozen: string | number;
  };

  return {
    currency,
    free: BigInt(account.free),
    reserved: BigInt(account.reserved),
    frozen: BigInt(account.frozen),
  };
}
