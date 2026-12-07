// Submits a compute agreement whose post_check is the attestation_verifier image, waits for
// compute.result, and prints the result and the attestation document that landed on chain.
// The orchestrator must run with ATTESTATION_URL pointing at an attestation server (here the
// stub serving the captured samples on :8091).
import {
  init, getApi, getKeyring, signAndSend, toAtomicPaliAmount,
  fetchAndDecodeExtrinsic, watchForSubmissionReceipt, findEvent, disconnectApi, hexToU8a,
} from "../dist/index.js";

const WORKLOAD_IMAGE = process.env.WORKLOAD_IMAGE ?? "docker.io/library/hello-world:latest";
const VERIFIER_IMAGE = process.env.VERIFIER_IMAGE ?? "docker.io/ujjwalpal/attestation-verifier:0.1.0";

const bytes = (s) => Array.from(new TextEncoder().encode(s));

// A guardian RPC: guardian.guardianList is empty on validators.
init({ pallioraWs: "wss://manas-rpc.palliora.org", pallioraRpcUrl: "wss://manas-rpc.palliora.org" });
const api = await getApi();
const keyring = await getKeyring();
const signer = keyring.getPairs()[0]; // //Bob dev account
if (!signer) throw new Error("No signer account in keyring");
console.log(`signer ${signer.address}`);
const guardians = ["5DCdsRMqSZJzDCJEs4ydMP4JoQxbZhZDavMtNVt1pi3KpaUs"];
if (guardians.length === 0) throw new Error("no guardians visible");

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
  program: { Inline: { data: bytes(program) } },
  metadata: null,
});

const contract = {
  contractType: "Active",
  guardians,
  preCheck: null,
  compute: step(WORKLOAD_IMAGE, { Inline: { data: bytes("palliora") } }, toAtomicPaliAmount("1"), toAtomicPaliAmount("0.00001")),
  postCheck: step(VERIFIER_IMAGE, "Null", 0, 0),
  resultCipher: "Plaintext",
  currencyId: "Native",
};

const tx = api.tx.compute.agreement(contract, null);
const submitted = await signAndSend(tx, signer, { compute: { daType: 1, verification: 0, compute: 1 } });
const created = findEvent(submitted.tx_result.events, "compute", "AgreementCreated");
if (!created) throw new Error("AgreementCreated not emitted");
const agreementId = created.event.data[0].toHex();
console.log(`agreement ${agreementId} included at block ${submitted.blockNumber} index ${submitted.index}`);

console.log("waiting for compute.result …");
const receipt = await watchForSubmissionReceipt(agreementId, 15 * 60 * 1000);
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
console.log(JSON.stringify(payload));
console.log(`on-chain attestation document (contract.post_check.input, ${Buffer.byteLength(attestationDoc ?? "")} bytes):`);
if (attestationDoc == null) {
  console.log("  <none>");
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
