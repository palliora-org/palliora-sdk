// Pays for an inference contract in USDC instead of PALI.
//
// Same flow as test-inference.mjs - an Active contract that runs the native Inference
// program on the first guardian, input inline, result read back from compute.result -
// with the contract's `currencyId` set to USDC:
//
//   1. the deposit (`fees`) is reserved from the signer's USDC balance;
//   2. at settlement the guardian's decryption fee and the result submitter's fee
//      (storage fee + compute rate x duration) are paid out of it in USDC;
//   3. the rest is unreserved back to the signer.
//
// The agreement transaction's own fee is paid in USDC as well (FEE_CURRENCY=USDC, which
// needs a USDC rate in currencyTxPayment.exchangeRates), so a USDC-only account works;
// FEE_CURRENCY=PALI pays it in PALI instead.
//
// Needs an SDK build with getTokenBalance() and createAgreement()'s feeCurrency argument
// (uncommitted on feat/alt-currency-fees as of 2026-12-10): run `pnpm build` first.
//
//   KEY_FILE=~/my-account/account.key node scripts/test-inference-usdc.mjs
//
//   PALLIORA_WS    node to use (default wss://manas-rpc.palliora.org)
//   KEY_FILE       palliora-cli account.key to sign with; or SURI; default //Bob
//   USDC_ASSET_ID  bridge asset id USDC is registered under in vector.bridgedAssets
//                  (default: Ethereum mainnet USDC's address, left-padded to 32 bytes)
//   USDC_DECIMALS  decimals USDC was registered with; the chain does not store them (default 6)
//   MODEL, PROMPT  what to ask (default gemma3:12b, a one-line question)
//   DEPOSIT        USDC reserved for the job; the unspent part is refunded (default 1)
//   COMPUTE_RATE   USDC per millisecond of compute (default 0.00002, i.e. 72 USDC per hour)
//   FEE_CURRENCY   USDC or PALI: what pays the agreement transaction's fee (default USDC)
//
// Gaps found running this on live Manas (spec 34, 2026-12-10):
//
// Chain
//   1. No USDC is registered on live Manas; the only bridged stablecoin is an 18-decimal
//      test USDT (asset id "USDT-TEST", ForeignAsset(0)). Run with USDC_ASSET_ID set to it.
//   2. Decimals are not stored on chain (registerBridgedAsset only emits them), so they have
//      to be passed in; a wrong USDC_DECIMALS shifts every amount by 10^12.
//   3. The fee floor and guardian minimum rate are PALI numbers applied unchanged to USDC
//      units: 0.0215 USDT and 0.00001 USDT/ms here, 10x PALI's dollar price at the chain's
//      0.10 USDT per PALI. With 6-decimal USDC the same floor is about 21.5 billion USDC.
//   4. Failed jobs are charged in full: a 404 "model not found" in 27 ms still paid the
//      storage and decryption fees. Not specific to USDC.
//   5. The storage fee always covers MaxDaStorageSize (10 MiB): 0.0105 of a 0.027 job whose
//      answer was about 250 bytes. Not specific to USDC.
//   6. Model loading is billed: the same prompt took 11,994 ms cold (0.25 USDT) and 772 ms
//      warm (0.027 USDT). Not specific to USDC.
//
// SDK
//   7. inferenceCompute() takes no currencyId, so this script builds its contract by hand.
//   8. buildFee() and estimateMinFee() convert amounts as 18-decimal PALI, so the floor is
//      computed here from getFeeParams() in USDC base units.
//   9. createAgreement() could not choose the transaction fee currency, so the signer needed
//      PALI. Addressed by its feeCurrency argument on feat/alt-currency-fees (uncommitted).
//  10. No helper resolves a bridged token's CurrencyId (vector.bridgedAssets is a raw query).
//      Balances are covered by getTokenBalance() on feat/alt-currency-fees (uncommitted);
//      getBalance() reads PALI only.
//  11. signAndSend() lets a pool rejection (RPC 1010) escape as an unhandled rejection
//      instead of rejecting its promise; see the process handler in main().
//  12. fetchAndDecodeExtrinsic() returns human-formatted values: 11994 arrives as "11,994".
//  13. scanForBlockEvent() only sees blocks after it starts, so the result scan has to
//      start before waiting for the guardian's verdict.
//
// Services
//  14. The live guardian's Ollama has no gemma3:12b (test-inference.mjs's model; 404) but has
//      llama3.2:1b, and nothing lets a user see a guardian's models before paying.
import fs from "node:fs";
import os from "node:os";
import {
  init, getApi, getKeyring, getGuardianAddress, getFeeParams, getTokenBalance, createAgreement,
  scanForBlockEvent, fetchAndDecodeExtrinsic, pairFromPrivateKeyHex, disconnectApi,
} from "../dist/index.js";

const ETH_USDC = "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_ASSET_ID = process.env.USDC_ASSET_ID ?? `0x${"00".repeat(12)}${ETH_USDC}`;
const DECIMALS = Number(process.env.USDC_DECIMALS ?? 6);
const MODEL = process.env.MODEL ?? "gemma3:12b";
const PROMPT = process.env.PROMPT ?? "What is 2 + 2? Answer with one number.";
const DEPOSIT = process.env.DEPOSIT ?? "1";
const COMPUTE_RATE = process.env.COMPUTE_RATE ?? "0.00002";
const FEE_CURRENCY = (process.env.FEE_CURRENCY ?? "USDC").toUpperCase();

// USDC in and out of base units, exactly: at 18 decimals amounts pass 2^53, so no floats.
const toUnits = (text) => {
  const [whole, frac = ""] = String(text).split(".");
  return BigInt(whole + frac.padEnd(DECIMALS, "0").slice(0, DECIMALS));
};
const usdc = (units) => {
  const u = BigInt(units);
  const digits = (u < 0n ? -u : u).toString().padStart(DECIMALS + 1, "0");
  const frac = digits.slice(-DECIMALS).replace(/0+$/, "");
  return `${u < 0n ? "-" : ""}${digits.slice(0, -DECIMALS)}${frac ? `.${frac}` : ""} USDC`;
};

async function loadSigner() {
  const keyring = await getKeyring();
  if (process.env.KEY_FILE) {
    const file = process.env.KEY_FILE.replace(/^~/, os.homedir());
    const { privateKey } = JSON.parse(fs.readFileSync(file, "utf8"));
    return keyring.addFromPair(pairFromPrivateKeyHex(privateKey, "sr25519"));
  }
  if (process.env.SURI) return keyring.addFromUri(process.env.SURI);
  return keyring.getPairs()[0]; // //Bob, the SDK's development default
}

async function main() {
  // signAndSend does not reject when the pool refuses a transaction (RPC 1010); the error
  // surfaces here instead, and the createAgreement promise never settles.
  process.on("unhandledRejection", (e) => {
    console.error(`transaction refused: ${e?.message ?? e}`);
    process.exit(1);
  });

  init({ pallioraWs: process.env.PALLIORA_WS ?? "wss://manas-rpc.palliora.org" });
  const api = await getApi();
  const signer = await loadSigner();
  console.log("Signer:", signer.address);

  // 1. Find USDC's CurrencyId. Bridged tokens are ForeignAsset(n), allocated when Root
  //    registers the token's bridge asset id; the mapping is the only record of it.
  const registered = await api.query.vector.bridgedAssets(USDC_ASSET_ID);
  if (registered.isNone) {
    throw new Error(`nothing is registered under ${USDC_ASSET_ID} in vector.bridgedAssets: USDC is not enabled on this chain`);
  }
  const currencyId = registered.unwrap().toJSON();
  const balance = () => getTokenBalance(signer.address, currencyId);
  console.log("USDC currency:", JSON.stringify(currencyId), `(${DECIMALS} decimals assumed)`);

  // The agreement's transaction fee can be paid in USDC only if Root set a USDC rate.
  let feeCurrency; // undefined pays in PALI
  if (FEE_CURRENCY === "USDC") {
    if ((await api.query.currencyTxPayment.exchangeRates(currencyId)).isNone) {
      throw new Error("USDC has no rate in currencyTxPayment.exchangeRates, so it cannot pay transaction fees; run with FEE_CURRENCY=PALI");
    }
    feeCurrency = currencyId;
  }
  console.log("Transaction fee paid in:", FEE_CURRENCY);

  // 2. Pick the guardian, as test-inference.mjs does.
  const guardians = (await getGuardianAddress()).slice(0, 1).map((g) => g.address);
  if (!guardians.length) throw new Error("No guardians available on-chain");
  console.log("Guardian:", guardians[0]);

  // 3. Check the two price gates before paying for a transaction. Both compare raw
  //    numbers: values set for PALI's 18 decimals are applied unchanged to USDC units.
  const deposit = toUnits(DEPOSIT);
  const rate = toUnits(COMPUTE_RATE);

  //    a) The fee floor, enforced by the transaction pool and again at settlement.
  //       estimateMinFee() takes the rate in PALI, so the floor is built from getFeeParams().
  const p = await getFeeParams();
  const resultFee = p.maxDaStorageSize * p.providerStorageRate;
  const floor = resultFee + p.thresholdDecryptionFee + rate * p.millisecondsPerBlock;
  console.log(`Fee floor: ${usdc(floor)} (storage ${usdc(resultFee)} + decryption ${usdc(p.thresholdDecryptionFee)} + one block of compute ${usdc(rate * p.millisecondsPerBlock)})`);
  if (deposit < floor) throw new Error(`DEPOSIT ${usdc(deposit)} is below the fee floor ${usdc(floor)}`);

  //    b) The guardian's own minimum rate for this kind of compute, from this era's prefs.
  const era = (await api.query.staking.currentEra()).unwrap();
  const prefs = (await api.query.staking.erasGuardianPrefs(era, guardians[0])).toJSON();
  const threshold = BigInt((prefs?.feeThresholds ?? []).find(([kind]) => kind === "Trusted")?.[1] ?? 0);
  console.log(`Guardian minimum rate: ${usdc(threshold)} per ms; offering ${usdc(rate)} per ms`);
  if (rate < threshold) throw new Error(`COMPUTE_RATE is below the guardian's minimum of ${usdc(threshold)} per ms; it would reject the agreement`);

  const before = await balance();
  if (before.free < deposit) throw new Error(`signer holds ${usdc(before.free)}, less than DEPOSIT ${usdc(deposit)}`);
  console.log(`Signer balance: ${usdc(before.free)} free, ${usdc(before.reserved)} reserved`);

  // 4. The inference contract: inferenceCompute()'s contract with currencyId set to USDC
  //    and the fee terms in USDC base units.
  const request = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: PROMPT }], stream: false });
  const contract = {
    contractType: "Active",
    guardians,
    compute: {
      cipher: "Plaintext",
      computerIndices: guardians.map((_, i) => i),
      fees: deposit,
      computeRate: rate,
      deadline: 0,
      confidentiality: { Trusted: 0 },
      feeFunction: null,
      input: { Inline: { data: Array.from(new TextEncoder().encode(request)) } },
      program: { NativeExecute: "Inference" },
    },
    resultCipher: "Plaintext",
    currencyId,
  };

  const agreement = await createAgreement(contract, signer, undefined, feeCurrency);
  if (!agreement.agreementId) throw new Error(`no AgreementCreated event in block ${agreement.blockNumber}`);
  const { agreementId } = agreement;
  const reserved = await balance();
  const reservedNow = reserved.reserved - before.reserved;
  console.log(`\nAgreement ${agreementId} in block ${agreement.blockNumber}`);
  console.log(`Reserved ${usdc(reservedNow)} for the job`);
  if (feeCurrency) console.log(`Transaction fee: ${usdc(before.free - reserved.free - reservedNow)}`);

  // 5. Watch for the result from now on (the scan only sees blocks after it starts), and
  //    meanwhile wait for the guardian's verdict.
  const resultScan = scanForBlockEvent(api, {
    predicate: async (block, _event, phase) => {
      if (!block || !phase.isApplyExtrinsic) return false;
      const xt = block.block.extrinsics[phase.asApplyExtrinsic.toNumber()];
      return xt?.method?.section === "compute" && xt.method.method === "result" && xt.method.args[0].toHex() === agreementId;
    },
  }, agreement.blockNumber + 1, 0);

  let status = "Pending";
  for (let i = 0; i < 120 && status === "Pending"; i++) {
    status = (await api.query.compute.contracts(agreementId)).toJSON()?.status ?? "Pending";
    if (status === "Pending") await new Promise((r) => setTimeout(r, 1000));
  }
  console.log("Guardian verdict:", status);
  if (status === "Rejected") {
    const after = await balance();
    console.log(`Refunded: ${usdc(reserved.reserved - after.reserved)}`);
    process.exit(1);
  }

  console.log("Waiting for compute result...");
  const match = await resultScan;

  // 6. The answer, carried in the result's contract input.
  const { decoded } = await fetchAndDecodeExtrinsic(match.blockNumber, match.extrinsicIndex ?? 0);
  const args = decoded.method.args;
  // fetchAndDecodeExtrinsic returns human-formatted values: 11994 arrives as "11,994".
  const durationMs = BigInt(String(args.compute_duration_ms ?? args.computeDurationMs ?? 0).replaceAll(",", ""));
  const data = args.contract.compute.input.Inline.data;
  const text = (typeof data === "string" ? Buffer.from(data.slice(2), "hex") : Buffer.from(data.map(Number))).toString("utf8");
  console.log(`\nResult in block ${match.blockNumber}: ${args.execution_outcome ?? args.executionOutcome}, ${durationMs} ms`);
  try {
    const parsed = JSON.parse(text);
    console.log("Model says:", JSON.stringify(parsed?.choices?.[0]?.message?.content ?? parsed?.message?.content ?? parsed));
  } catch {
    console.log("Result text:", text);
  }

  // 7. Where the USDC went, from the result extrinsic's own events.
  const events = match.events.filter((r) => r.phase.isApplyExtrinsic && r.phase.asApplyExtrinsic.toNumber() === match.extrinsicIndex);
  const named = (section, method) => events.filter((r) => r.event.section === section && r.event.method === method).map((r) => r.event.data);
  const toGuardians = named("compute", "DecryptionFeePaid").flatMap((d) => d[0].map(([, amount]) => amount.toBigInt()));
  const toSubmitter = named("compute", "SubmitorFeePaid").map((d) => d[1].toBigInt());
  const toInputOwner = named("compute", "InputFeePaid").map((d) => d[1].toBigInt());
  const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
  const after = await balance();
  const refunded = after.free - reserved.free;

  console.log("\nSettlement, in USDC:");
  console.log(`  deposit reserved        ${usdc(deposit)}`);
  console.log(`  to the guardian         ${usdc(sum(toGuardians))}  (decryption fee)`);
  console.log(`  to the result submitter ${usdc(sum(toSubmitter))}  (storage ${usdc(resultFee)} + ${durationMs} ms x ${usdc(rate)})`);
  if (toInputOwner.length) console.log(`  to the input's owner    ${usdc(sum(toInputOwner))}`);
  console.log(`  refunded to the signer  ${usdc(refunded)}`);
  console.log(`  signer's USDC now       ${usdc(after.free)} free, ${usdc(after.reserved)} reserved (was ${usdc(before.free)})`);

  await disconnectApi();
  process.exit(0);
}

main().catch((err) => {
  console.error("Inference test failed:", err.message ?? err);
  process.exit(1);
});
