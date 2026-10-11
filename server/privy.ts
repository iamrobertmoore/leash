// Agent keys held by Privy server wallets, fenced twice:
//   1. Privy's policy engine: the wallet may only send pay() to its own Leash account, on Monad. Anything else is
//      refused before Privy signs it (deny by default).
//   2. The Leash contract: pay() checks the daily cap, the sellers and the expiry, on-chain, inside the payment.
// Nobody holds the agent's key: not the owner, not this server. The server can only ask Privy to sign what the
// policy allows, and the leash decides what that payment may do.
import { encodeFunctionData, keccak256, toHex, parseUnits, decodeErrorResult, type Address, type Hex } from "viem";
import { pub, NET } from "./relayer";
import { accountAbi } from "./abi";

const API = "https://api.privy.io/v1";
const PREFIX = "leash-";

function creds() {
  const id = process.env.PRIVY_APP_ID, secret = process.env.PRIVY_APP_SECRET;
  if (!id || !secret) throw new Error("Privy is not configured on this deployment");
  return { id, auth: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64") };
}

async function privy(path: string, method: "GET" | "POST", body?: unknown) {
  const c = creds();
  const r = await fetch(API + path, {
    method, headers: { authorization: c.auth, "privy-app-id": c.id, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error ?? j?.message ?? `Privy ${r.status}`), { status: r.status, privy: j });
  return j;
}

const payAbiItem = accountAbi.find((x: any) => x.type === "function" && x.name === "pay");

/** A policy that lets one wallet do exactly one thing: call pay() on this Leash account, on this chain. */
function policyFor(account: Address) {
  return {
    version: "1.0",
    name: `Leash pay() only: ${account.slice(0, 10)}…${account.slice(-6)}`,
    chain_type: "ethereum",
    // The same rule for sending and for signing (signing is the fallback when Privy can't broadcast on this chain).
    rules: (["eth_sendTransaction", "eth_signTransaction"] as const).map((method) => ({
      name: `${method === "eth_sendTransaction" ? "Send" : "Sign"} pay() on its own account, Monad`,
      method,
      conditions: [
        { field_source: "ethereum_transaction", field: "to", operator: "eq", value: account.toLowerCase() },
        { field_source: "ethereum_transaction", field: "chain_id", operator: "eq", value: String(NET.chain.id) },
        { field_source: "ethereum_calldata", field: "function_name", abi: [payAbiItem], operator: "eq", value: "pay" },
      ],
      action: "ALLOW",
    })),
  };
}

/** Create a Privy server wallet to act as an agent key for this passkey account, with its policy attached. */
export async function createPrivyAgent(account: Address) {
  const isAccount = await pub.readContract({ address: NET.hub, abi: [{ type: "function", name: "isAccount", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }] as const, functionName: "isAccount", args: [account] });
  if (!isAccount) throw new Error("not a Leash account");
  const policy = await privy("/policies", "POST", policyFor(account));
  const wallet = await privy("/wallets", "POST", {
    chain_type: "ethereum", policy_ids: [policy.id],
    external_id: `${PREFIX}${account.slice(2, 14).toLowerCase()}-${Date.now().toString(36)}`,
    display_name: `Leash agent for ${account}`,
  });
  return { walletId: wallet.id as string, address: wallet.address as Address, policyId: policy.id as string, account };
}

const errorsAbi = [
  { type: "error", name: "UnknownAgent", inputs: [] }, { type: "error", name: "AgentRevoked", inputs: [] },
  { type: "error", name: "LeashExpired", inputs: [{ name: "expiry", type: "uint64" }] },
  { type: "error", name: "SellerNotAllowed", inputs: [{ name: "seller", type: "address" }] },
  { type: "error", name: "OverCap", inputs: [{ name: "remainingToday", type: "uint256" }, { name: "attempted", type: "uint256" }] },
] as const;

async function ourWallet(walletId: string) {
  if (!/^[a-z0-9]{10,40}$/i.test(walletId)) throw new Error("bad wallet id");
  const w = await privy(`/wallets/${walletId}`, "GET");
  if (!String(w.external_id ?? "").startsWith(PREFIX)) throw new Error("not a Leash agent wallet");
  return w as { id: string; address: Address };
}

const deniedByPolicy = (e: any) => /polic|denied|not allowed|forbidden/i.test(String(e?.message) + JSON.stringify(e?.privy ?? {}));

/** Privy broadcasts if it can on this chain; otherwise Privy signs (same policy) and we broadcast the signed bytes. */
async function privySend(w: { id: string; address: Address }, tx: Record<string, unknown>): Promise<Hex> {
  const base = { caip2: `eip155:${NET.chain.id}`, chain_type: "ethereum" };
  try {
    const r = await privy(`/wallets/${w.id}/rpc`, "POST", { ...base, method: "eth_sendTransaction", params: { transaction: tx } });
    if (r?.data?.hash) return r.data.hash as Hex;
  } catch (e) { if (deniedByPolicy(e)) throw e; }
  const [nonce, fees] = await Promise.all([pub.getTransactionCount({ address: w.address, blockTag: "pending" }), pub.estimateFeesPerGas()]);
  const r = await privy(`/wallets/${w.id}/rpc`, "POST", { ...base, method: "eth_signTransaction", params: { transaction: {
    ...tx, nonce: toHex(nonce), type: 2, max_fee_per_gas: toHex(fees.maxFeePerGas!), max_priority_fee_per_gas: toHex(fees.maxPriorityFeePerGas!),
  } } });
  return pub.sendRawTransaction({ serializedTransaction: r?.data?.signed_transaction as Hex });
}

/** Ask Privy to sign a pay() from the agent's wallet. Privy's policy allows it; the leash decides whether it pays. */
export async function privyPay(walletId: string, seller: Address, amountUsd: number) {
  const w = await ourWallet(walletId);
  const account = await pub.readContract({ address: NET.hub, abi: [{ type: "function", name: "accountOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] }] as const, functionName: "accountOf", args: [w.address] });
  if (account === "0x0000000000000000000000000000000000000000") throw new Error("this agent isn't leashed yet");
  const data = encodeFunctionData({ abi: accountAbi, functionName: "pay", args: [seller, parseUnits(String(amountUsd), 6), keccak256(toHex(`privy-${Date.now()}`))] });
  const hash = await privySend(w, { to: account, data, value: "0x0", chain_id: NET.chain.id, gas_limit: toHex(150_000n) });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 });
  let reason: string | undefined;
  if (rc.status !== "success") {
    try { await pub.call({ to: account, data, account: w.address, blockNumber: rc.blockNumber - 1n }); }
    catch (e: any) { try { reason = decodeErrorResult({ abi: errorsAbi, data: e?.cause?.data ?? e?.cause?.cause?.data }).errorName; } catch { reason = "reverted"; } }
  }
  return { agent: w.address, account, hash, status: rc.status, block: rc.blockNumber.toString(), refused: reason };
}

/** Ask Privy to sign something the policy doesn't allow: a plain transfer of the wallet's MON to another address.
 *  Privy refuses before signing, so nothing reaches the chain. */
export async function privyEscape(walletId: string) {
  const w = await ourWallet(walletId);
  try {
    const hash = await privySend(w, { to: "0x000000000000000000000000000000000badF00D", value: toHex(1n), chain_id: NET.chain.id, gas_limit: toHex(21_000n) });
    return { refusedByPrivy: false, hash };
  } catch (e: any) {
    return { refusedByPrivy: deniedByPolicy(e), status: e.status, message: String(e.message).slice(0, 200) };
  }
}
