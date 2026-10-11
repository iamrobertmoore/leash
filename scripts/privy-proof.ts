// Privy holds the agent's key, the leash holds its budget. Runs the whole flow against the live site through the public
// API only (no server keys, no Privy secret here), then writes docs/privy.json for `npx leash-monad verify`.
//   npx tsx scripts/privy-proof.ts
import fs from "node:fs";
import { createPublicClient, http, encodeFunctionData, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { softPasskey } from "../lib/webauthn";

const SITE = process.env.SITE ?? "https://leash-monad.vercel.app";
const pub = createPublicClient({ transport: http("https://rpc.monad.xyz") });
const abi = parseAbi([
  "function nonce() view returns (uint256)", "function opDigest(bytes op, uint256 n) view returns (bytes32)",
  "function leash(address agent, address token, uint128 dailyCap, uint64 expiry, address[] sellers, string agentURI) returns (uint256)",
]);
const api = async (path: string, body: unknown) => {
  const r = await fetch(SITE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
  const j = await r.json(); if (!r.ok) throw new Error(`${path}: ${j.error}`); return j;
};
const CAP = 3;

async function main() {
  const pk = softPasskey({ rpId: "leash-monad.vercel.app" });
  const s = await api("/api/account", { x: pk.x, y: pk.y });
  console.log("passkey account", s.account);
  const w = await api("/api/privy", { action: "create", account: s.account });
  console.log("privy wallet", w.address, w.walletId, "policy", w.policyId);
  const op = encodeFunctionData({ abi, functionName: "leash", args: [w.address, s.token, parseUnits(String(CAP), 6), BigInt(Math.floor(Date.now() / 1000) + 7 * 86400), [], `${SITE}/agents/demo.json`] });
  const n = await pub.readContract({ address: s.account, abi, functionName: "nonce" });
  const d = await pub.readContract({ address: s.account, abi, functionName: "opDigest", args: [op, n] });
  const leash = (await api("/api/owner", { account: s.account, op, auth: pk.sign(d as Hex) })).hash;
  console.log("leashed", leash);
  console.log("gas", await api("/api/own", { account: s.account, agent: w.address }));
  await new Promise((r) => setTimeout(r, 6000)); // Monad checks gas against slightly older state
  const paid = await api("/api/privy", { action: "pay", walletId: w.walletId, amountUsd: 1 });
  console.log("pay $1", paid.status, paid.hash);
  const over = await api("/api/privy", { action: "pay", walletId: w.walletId, amountUsd: CAP + 1 });
  console.log(`pay $${CAP + 1}`, over.status, over.refused, over.hash);
  const esc = await api("/api/privy", { action: "escape", walletId: w.walletId });
  console.log("escape", esc);
  if (paid.status !== "success" || over.refused !== "OverCap" || !esc.refusedByPrivy) throw new Error("unexpected outcome; not writing docs/privy.json");
  fs.writeFileSync("docs/privy.json", JSON.stringify({
    account: s.account, agent: w.address, policyId: w.policyId, capUsd: CAP, leash,
    paid: { amountUsd: 1, hash: paid.hash }, overCap: { amountUsd: CAP + 1, hash: over.hash, reason: over.refused },
    escape: { refusedByPrivy: true, message: esc.message }, at: new Date().toISOString(),
  }, null, 1) + "\n");
  console.log("wrote docs/privy.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
