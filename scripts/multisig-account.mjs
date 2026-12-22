/**
 * multisig-account.mjs
 *
 * Derives the pallet_multisig account for a set of signatories and a threshold, offline.
 * The address depends only on the signatory set and the threshold: the order the
 * accounts are given in does not matter, and nothing is written on chain. Fund the
 * printed address, then dispatch from it with scripts/multisig-tx.mjs.
 *
 *   node scripts/multisig-account.mjs --threshold 2 \
 *     5EWj8WtuSTuUkGzz1WdyDMpFz4ecHTE6i1LcoHCC8h9aXvUP \
 *     5CAXq7YUyWjRUqwfmPdmPJWPV21X5PUNMBDfRktFL23hbQbW \
 *     5DA93mPNk4Qh5wN1Ta6Dh8PPLtmEAmdrmjeJec94ucF1gV52
 *
 * Usage:
 *   node scripts/multisig-account.mjs --threshold <n> [--ss58 <prefix>] [--json] <account> ...
 *
 * Options:
 *   --threshold <n>   approvals needed to dispatch, 1 to the number of signatories (required)
 *   --ss58 <prefix>   SS58 prefix of the printed addresses (default 42, the Palliora prefix)
 *   --json            print the result as JSON
 *
 * Accounts are SS58 addresses of any prefix or 0x-prefixed 32-byte public keys, given as
 * separate arguments or comma-separated. Between 2 and 100 distinct accounts are accepted,
 * matching the runtime's MaxSignatories.
 */

import { u8aToHex } from "@polkadot/util";
import { createKeyMulti, cryptoWaitReady, decodeAddress, encodeAddress, sortAddresses } from "@polkadot/util-crypto";

const PALLIORA_SS58_PREFIX = 42;
const MAX_SIGNATORIES = 100;

function usage(message) {
  console.error(message);
  console.error("usage: node scripts/multisig-account.mjs --threshold <n> [--ss58 <prefix>] [--json] <account> ...");
  process.exit(2);
}

function parseArgs(argv) {
  const options = { threshold: null, ss58: PALLIORA_SS58_PREFIX, json: false, accounts: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--threshold" || arg === "--ss58") {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) usage(`${arg} needs a non-negative integer`);
      options[arg.slice(2)] = Number(value);
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("--")) {
      usage(`unknown option ${arg}`);
    } else {
      options.accounts.push(...arg.split(",").map((s) => s.trim()).filter(Boolean));
    }
  }
  return options;
}

function toPublicKey(account) {
  try {
    const key = decodeAddress(account);
    if (key.length !== 32) throw new Error(`${key.length} bytes`);
    return key;
  } catch (e) {
    usage(`not an SS58 address or 32-byte public key: ${account} (${e.message})`);
  }
}

async function main() {
  const { threshold, ss58, json, accounts } = parseArgs(process.argv.slice(2));
  if (threshold === null) usage("--threshold is required");
  if (accounts.length < 2) usage("at least 2 accounts are required");
  if (accounts.length > MAX_SIGNATORIES) usage(`at most ${MAX_SIGNATORIES} accounts are accepted`);

  await cryptoWaitReady();
  const signatories = accounts.map((a) => encodeAddress(toPublicKey(a), ss58));
  const duplicates = signatories.filter((a, i) => signatories.indexOf(a) !== i);
  if (duplicates.length > 0) usage(`duplicate account(s): ${[...new Set(duplicates)].join(", ")}`);
  if (threshold < 1 || threshold > signatories.length) {
    usage(`--threshold must be between 1 and ${signatories.length}`);
  }

  const accountId = createKeyMulti(signatories, threshold);
  const result = {
    address: encodeAddress(accountId, ss58),
    publicKey: u8aToHex(accountId),
    threshold,
    signatories: sortAddresses(signatories, ss58),
    ss58Prefix: ss58,
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`multisig address : ${result.address}`);
  console.log(`public key       : ${result.publicKey}`);
  console.log(`threshold        : ${threshold} of ${signatories.length}`);
  console.log("signatories      :");
  for (const s of result.signatories) console.log(`  ${s}`);
  if (threshold === 1) {
    console.log("\nthreshold 1: each signatory dispatches alone with multisig.asMultiThreshold1");
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exitCode = 1;
});
