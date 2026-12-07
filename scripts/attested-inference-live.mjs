// Submits a TEE inference agreement on live Manas - plaintext llama3.2 through the guardian's
// Ollama (program NativeExecute: Inference) - whose post_check is the attestation_verifier
// image, waits for compute.result, and prints the model's answer and the attestation document
// that landed on chain.
//
// Same shape as attested-compute-live.mjs, with the inference program in place of a container
// image. Note: compute-core 0.2.0's orchestrator runs post_check only after container jobs
// (lifecycle.ts watchContainerCompletion; chain.ts attaches the attestation for
// jobType === 'container' only). Until the Ollama path does the same, this result arrives
// without a document and the indexer marks it `unverified`; the script says so when it happens.
//
//   GUARDIAN       TEE guardian to name (default: the Manas TEE guardian)
//   MODEL          Ollama model on that guardian (default llama3.2:1b)
//   PROMPT         text to send
//   FEE            PALI budget for the compute step; the unspent part is refunded (default 1)
//   COMPUTE_RATE   PALI per ms offered (default 0.00001, accepted by this guardian before)
//   VERIFIER_IMAGE post_check image (default docker.io/ujjwalpal/attestation-verifier:0.1.0)
//   WAIT_MINUTES   how long to wait for compute.result (default 15)
import {
  init, getApi, getKeyring, signAndSend, toAtomicPaliAmount,
  fetchAndDecodeExtrinsic, watchForSubmissionReceipt, findEvent, disconnectApi, hexToU8a,
} from "../dist/index.js";

const GUARDIAN = process.env.GUARDIAN ?? "5DCdsRMqSZJzDCJEs4ydMP4JoQxbZhZDavMtNVt1pi3KpaUs";
// The tag the guardian's Ollama has (plain "llama3.2" was refused with 404 on 2026-12-07).
const MODEL = process.env.MODEL ?? "llama3.2:1b";
const PROMPT = process.env.PROMPT ?? "What is 2 + 2? Answer with one number.";
const FEE = process.env.FEE ?? "1";
const COMPUTE_RATE = process.env.COMPUTE_RATE ?? "0.00001";
const VERIFIER_IMAGE = process.env.VERIFIER_IMAGE ?? "docker.io/ujjwalpal/attestation-verifier:0.1.0";
const WAIT_MS = Number(process.env.WAIT_MINUTES ?? "15") * 60 * 1000;

const bytes = (s) => Array.from(new TextEncoder().encode(s));

init({ pallioraWs: "wss://manas-rpc.palliora.org", pallioraRpcUrl: "wss://manas-rpc.palliora.org" });
const api = await getApi();
const keyring = await getKeyring();
const signer = keyring.getPairs()[0]; // //Bob dev account
if (!signer) throw new Error("No signer account in keyring");
console.log(`signer ${signer.address}`);
const guardians = [GUARDIAN];
console.log(`guardian ${GUARDIAN}, model ${MODEL}, fee ${FEE} PALI, rate ${COMPUTE_RATE} PALI/ms, verifier ${VERIFIER_IMAGE}`);

// The body the orchestrator posts to Ollama's /v1/chat/completions.
const request = JSON.stringify({
  model: MODEL,
  messages: [{ role: "user", content: PROMPT }],
  stream: false,
});

const step = (program, input, fees, computeRate) => ({
  cipher: "Plaintext",
  computerIndices: guardians.map((_, i) => i),
  fees,
  computeRate,
  deadline: 0,
  confidentiality: "TEE",
  feeFunction: null,
  programEnv: null,
  input,
  program,
  metadata: null,
});

const contract = {
  contractType: "Active",
  guardians,
  preCheck: null,
  compute: step({ NativeExecute: "Inference" }, { Inline: { data: bytes(request) } }, toAtomicPaliAmount(FEE), toAtomicPaliAmount(COMPUTE_RATE)),
  postCheck: step({ Inline: { data: bytes(VERIFIER_IMAGE) } }, "Null", 0, 0),
  resultCipher: "Plaintext",
  currencyId: "Native",
};

const tx = api.tx.compute.agreement(contract, null);
const submitted = await signAndSend(tx, signer, { compute: { daType: 1, verification: 0, compute: 1 } });
const created = findEvent(submitted.tx_result.events, "compute", "AgreementCreated");
if (!created) throw new Error("AgreementCreated not emitted");
const agreementId = created.event.data[0].toHex();
console.log(`agreement ${agreementId} included at block ${submitted.blockNumber} index ${submitted.index}`);

console.log(`waiting up to ${WAIT_MS / 60000} min for compute.result …`);
const receipt = await watchForSubmissionReceipt(agreementId, WAIT_MS);
console.log(`result extrinsic ${receipt.extrinsicHash} at block ${receipt.blockHeight} index ${receipt.extrinsicIndex}`);

const { decoded } = await fetchAndDecodeExtrinsic(receipt.blockHeight, receipt.extrinsicIndex);
const args = decoded.method.args;
const inlineText = (daInput) => {
  const inline = daInput?.Inline?.data;
  if (inline == null) return null;
  return typeof inline === "string"
    ? (inline.startsWith("0x") ? Buffer.from(hexToU8a(inline)).toString("utf8") : inline)
    : Buffer.from(inline.map(Number)).toString("utf8");
};
const payload = inlineText(args.contract.compute.input);
const postCheck = args.contract.postCheck ?? args.contract.post_check;
const attestationDoc = postCheck ? inlineText(postCheck.input) : null;
console.log(`execution_outcome: ${args.execution_outcome ?? args.executionOutcome}`);
console.log(`compute_duration_ms: ${args.compute_duration_ms ?? args.computeDurationMs}`);

const blockHash = await api.rpc.chain.getBlockHash(receipt.blockHeight);
const events = await (await api.at(blockHash)).query.system.events();
const names = events
  .filter((r) => r.phase.isApplyExtrinsic && r.phase.asApplyExtrinsic.eq(receipt.extrinsicIndex))
  .map((r) => `${r.event.section}.${r.event.method}`);
console.log(`events: ${names.join(", ")}`);

console.log(`on-chain result (contract.compute.input, ${Buffer.byteLength(payload ?? "")} bytes):`);
try {
  const parsed = JSON.parse(payload);
  const answer = parsed?.choices?.[0]?.message?.content ?? parsed?.message?.content;
  console.log(answer != null ? `model says: ${JSON.stringify(answer)}` : JSON.stringify(parsed).slice(0, 600));
} catch {
  console.log(JSON.stringify(payload));
}

console.log(`on-chain attestation document (contract.post_check.input, ${Buffer.byteLength(attestationDoc ?? "")} bytes):`);
if (attestationDoc == null) {
  console.log("  <none> - the orchestrator did not run the post_check for this inference job (compute-core runs it after container jobs only); the indexer will mark this result `unverified`");
} else {
  const doc = JSON.parse(attestationDoc);
  console.log(JSON.stringify({
    source: doc.attestation.source,
    app_id: doc.attestation.info?.app_id,
    compose_hash: doc.attestation.info?.compose_hash,
    mrtd: doc.attestation.info?.tcb_info?.mrtd,
    quote_bytes: doc.attestation.quote ? doc.attestation.quote.length / 2 : null,
    event_log_entries: doc.attestation.event_log?.length,
    verification: { ...doc.verification, quote: doc.verification.quote?.status ? { status: doc.verification.quote.status, advisory_ids: doc.verification.quote.advisory_ids } : doc.verification.quote },
  }, null, 2));
}

await disconnectApi();
process.exit(0);
