/**
 * multisig-tx.mjs
 *
 * Dispatches one call from a pallet_multisig account: each signer in SIGNER_KEYFILES
 * submits `multisig.asMulti` in turn, and the approval that reaches THRESHOLD executes
 * the call. On Manas the sudo key is the 2-of-5 multisig of the palliora-cli accounts
 * account12 to account16, so this is how a runtime upgrade is authorised:
 *
 *   PALLIORA_WS=ws://127.0.0.1:9944 \
 *   SIGNER_KEYFILES=~/palliora-cli/accounts/account12/account.key,~/palliora-cli/accounts/account13/account.key \
 *   node scripts/multisig-tx.mjs --sudo system.authorizeUpgrade 0x<blake2-256 of the wasm>
 *
 * followed by `system.applyAuthorizedUpgrade(wasm)` from any account.
 *
 * Usage:
 *   node scripts/multisig-tx.mjs [--sudo] <pallet.method> [arg ...]
 *
 * Environment:
 *   PALLIORA_WS       node endpoint (required; the default of most scripts is production)
 *   SIGNER_KEYFILES   comma-separated palliora-cli account.key files, at least THRESHOLD
 *   SIGNATORIES       every member of the multisig, comma-separated SS58; defaults to the
 *                     Manas sudo multisig
 *   THRESHOLD         approvals needed (default 2)
 *
 * Arguments parse as JSON when they can and are passed as strings otherwise. `@path`
 * reads a file and passes it as 0x-prefixed hex, for `system.setCode @runtime.wasm`.
 * `--sudo` wraps the call in `sudo.sudo`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keyring } from "@polkadot/api";
import { hexToU8a, u8aToHex } from "@polkadot/util";
import { blake2AsHex, cryptoWaitReady, sortAddresses } from "@polkadot/util-crypto";
import { init, getApi, disconnectApi, signAndSend } from "../dist/index.js";

const MANAS_SUDO_SIGNATORIES = [
  "5EWj8WtuSTuUkGzz1WdyDMpFz4ecHTE6i1LcoHCC8h9aXvUP",
  "5CAXq7YUyWjRUqwfmPdmPJWPV21X5PUNMBDfRktFL23hbQbW",
  "5DA93mPNk4Qh5wN1Ta6Dh8PPLtmEAmdrmjeJec94ucF1gV52",
  "5CwRCeGyaxKTGUBxiUgFDbPtigHVjGgfW8QVJ43B4vxwdPJS",
  "5Fo3JwEwMg4kx7hNGZGJGDvhX5VAygJMDapX8CXHDY1Ds3Hk",
];

function usage(message) {
  console.error(message);
  console.error("usage: node scripts/multisig-tx.mjs [--sudo] <pallet.method> [arg ...]");
  process.exit(2);
}

function expandHome(p) {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

function loadSigner(keyring, file) {
  const info = JSON.parse(fs.readFileSync(expandHome(file), "utf-8"));
  const type = info.type ?? info.meta?.type ?? "sr25519";
  if (type !== "sr25519") throw new Error(`${file}: expected an sr25519 palliora-cli key file`);
  let pair;
  if (info.privateKey) {
    // Current palliora-cli format: secretKey(64) ++ publicKey(32) as hex.
    pair = keyring.addFromPair(
      { publicKey: hexToU8a(`0x${info.publicKey}`), secretKey: hexToU8a(info.privateKey).slice(0, 64) },
      info.meta ?? {},
      "sr25519",
    );
  } else if (info.encoded) {
    // Legacy palliora-cli format: PKCS8 encoded with the address as passphrase.
    pair = keyring.addFromAddress(info.address, info.meta ?? {}, null, "sr25519");
    pair.decodePkcs8(info.address, hexToU8a(`0x${info.encoded}`));
  } else {
    throw new Error(`${file}: no privateKey or encoded field`);
  }
  if (pair.address !== info.address || pair.isLocked) {
    throw new Error(`${file}: key does not match its stored address ${info.address}`);
  }
  return pair;
}

function parseArg(arg) {
  if (arg.startsWith("@")) {
    return u8aToHex(fs.readFileSync(expandHome(arg.slice(1))));
  }
  try {
    return JSON.parse(arg);
  } catch {
    return arg;
  }
}

function describeDispatchError(api, dispatchError) {
  if (dispatchError.isModule) {
    const { section, name, docs } = api.registry.findMetaError(dispatchError.asModule);
    return `${section}.${name}: ${docs.join(" ")}`;
  }
  return dispatchError.toString();
}

async function main() {
  const argv = process.argv.slice(2);
  const sudo = argv.includes("--sudo");
  const positional = argv.filter((a) => a !== "--sudo");
  if (positional.length === 0) usage("missing <pallet.method>");
  const [section, method] = positional[0].split(".");
  if (!section || !method) usage(`not a pallet.method: ${positional[0]}`);

  const endpoint = process.env.PALLIORA_WS;
  if (!endpoint) usage("PALLIORA_WS is required");
  const keyfiles = (process.env.SIGNER_KEYFILES ?? "").split(",").filter(Boolean);
  if (keyfiles.length === 0) usage("SIGNER_KEYFILES is required");
  const threshold = Number(process.env.THRESHOLD ?? 2);
  const signatories = (process.env.SIGNATORIES ?? MANAS_SUDO_SIGNATORIES.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (keyfiles.length < threshold) {
    usage(`THRESHOLD is ${threshold} but only ${keyfiles.length} key file(s) given`);
  }

  await cryptoWaitReady();
  const keyring = new Keyring({ type: "sr25519" });
  const signers = keyfiles.map((f) => loadSigner(keyring, f));
  for (const s of signers) {
    if (!signatories.includes(s.address)) {
      throw new Error(`${s.address} is not one of the signatories`);
    }
  }

  init({ pallioraWs: endpoint, debug: false });
  const api = await getApi();
  if (!api.tx[section]?.[method]) throw new Error(`unknown call ${section}.${method}`);

  let call = api.tx[section][method](...positional.slice(1).map(parseArg));
  if (sudo) call = api.tx.sudo.sudo(call);
  const callHash = blake2AsHex(call.method.toU8a());
  const multisigAddress = api.registry.createType(
    "AccountId",
    (await import("@polkadot/util-crypto")).createKeyMulti(signatories, threshold),
  ).toString();
  console.log(`multisig account : ${multisigAddress} (${threshold} of ${signatories.length})`);
  console.log(`call             : ${call.method.section}.${call.method.method}`);
  console.log(`call hash        : ${callHash}`);

  const { weight } = await call.paymentInfo(signers[0].address);
  let timepoint = null;

  for (const signer of signers) {
    const others = sortAddresses(signatories.filter((a) => a !== signer.address));
    const tx = api.tx.multisig.asMulti(threshold, others, timepoint, call, weight);
    console.log(`\n${signer.address} submits asMulti${timepoint ? " (approval)" : " (first)"}`);
    const receipt = await signAndSend(tx, signer);
    const { events, status } = receipt.tx_result;
    const header = await api.rpc.chain.getHeader(status.asInBlock ?? status.asFinalized);
    const height = header.number.toNumber();
    const index = receipt.tx_result.txIndex;
    console.log(`  included at block ${height} index ${index}`);

    for (const { event } of events) {
      if (event.section !== "multisig" && event.section !== "sudo") continue;
      console.log(`  event ${event.section}.${event.method}`);
      if (event.method === "NewMultisig") {
        timepoint = { height, index };
      }
      if (event.method === "MultisigExecuted" || event.method === "Sudid") {
        const result = event.data.at(-1);
        if (result.isErr) {
          console.error(`  ${event.method} failed: ${describeDispatchError(api, result.asErr)}`);
          process.exitCode = 1;
        } else {
          console.log(`  ${event.method}: Ok`);
        }
      }
      if (event.method === "MultisigExecuted") {
        await disconnectApi();
        return;
      }
    }
  }

  console.log(`\n${signers.length} approval(s) recorded; ${threshold} needed. Timepoint:`, timepoint);
  await disconnectApi();
}

main().catch(async (e) => {
  console.error(e.message ?? e);
  process.exitCode = 1;
  try { await disconnectApi(); } catch {}
});
