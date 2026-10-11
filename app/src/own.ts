// "Leash your own agent": the owner's passkey leashes any agent address (e.g. one made by leash-monad-mcp).
import { isAddress, getAddress, type Address } from "viem";
import { NET, USDC, STATUS } from "./config";
import { createPasskey, passkeySupported, resumePasskey, type Signer } from "./passkey";
import { setupOwn, leashOwn, fundOwn, revokeOwn, sellerCheck, withdrawOwn, tokenBalance } from "./chain";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const short = (h: string) => h.slice(0, 6) + "…" + h.slice(-4);
const link = (kind: "tx" | "address", h: string) => `<a href="${NET.explorer}/${kind}/${h}" target="_blank" rel="noopener">${short(h)} ↗</a>`;
$("net").textContent = NET.name.toUpperCase();

let signer: Signer | null = null, account: Address | null = null, agent: Address | null = null;
let privy: { walletId: string; address: Address } | null = null, capUsd = 0;
const api = async (body: unknown) => {
  const r = await fetch("/api/privy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`); return j;
};
const busy = async (b: HTMLButtonElement, out: HTMLElement, f: () => Promise<void>) => {
  b.disabled = true;
  try { await f(); } catch (e: any) { out.innerHTML = `<span class="e">${e?.message ?? e}</span>`; } finally { b.disabled = false; }
};

$("pk").onclick = () => busy($("pk") as HTMLButtonElement, $("o1"), async () => {
  if (!(await passkeySupported())) throw new Error("This browser has no passkey support. Try Chrome, Safari or Edge.");
  $("o1").textContent = "Waiting for your passkey…";
  signer = resumePasskey() ?? (await createPasskey());
  $("o1").textContent = "Setting up your account on Monad…";
  account = (await setupOwn(signer)).account;
  $("acct").innerHTML = link("address", account);
  $("o1").textContent = "Ready. Your account holds $20 of demo dollars to start.";
  $("c3").classList.remove("dim"); $("c5").classList.remove("dim");
  balances();
});

async function balances() {
  const [u, t] = await Promise.all([tokenBalance(USDC, account!), tokenBalance(NET.token, account!)]);
  $("bal").textContent = `$${(Number(u) / 1e6).toFixed(2)} USDC and $${(Number(t) / 1e6).toFixed(2)} demo dollars`;
  return { u, t };
}

$("wd").onclick = () => busy($("wd") as HTMLButtonElement, $("o5"), async () => {
  const to = ($("to") as HTMLInputElement).value.trim();
  if (!isAddress(to)) throw new Error("Paste the wallet address you want the money sent to.");
  const { u, t } = await balances();
  if (u === 0n && t === 0n) throw new Error("There's nothing in this account to withdraw.");
  const out: string[] = [];
  if (u > 0n) { $("o5").textContent = "Sign the USDC withdrawal with your passkey…"; const r = await withdrawOwn(signer!, account!, USDC, getAddress(to), u); out.push(`$${(Number(u) / 1e6).toFixed(2)} USDC · ${link("tx", r.hash)}`); }
  if (t > 0n && u === 0n) { $("o5").textContent = "Sign the demo-dollar withdrawal with your passkey…"; const r = await withdrawOwn(signer!, account!, NET.token, getAddress(to), t); out.push(`$${(Number(t) / 1e6).toFixed(2)} tUSD · ${link("tx", r.hash)}`); }
  $("o5").innerHTML = `Sent to ${link("address", to)}: ${out.join(" · ")}`;
  await balances();
});

$("pv").onclick = () => busy($("pv") as HTMLButtonElement, $("o3"), async () => {
  if (!account) throw new Error("Use your passkey first.");
  $("o3").textContent = "Asking Privy for a server wallet with a pay()-only policy…";
  const w = await api({ action: "create", account });
  privy = { walletId: w.walletId, address: getAddress(w.address) };
  ($("agent") as HTMLInputElement).value = privy.address;
  $("o3").innerHTML = `Privy wallet ${link("address", privy.address)} made, policy <b>${w.policyId}</b> attached. Now sign the leash.`;
});

$("sign").onclick = () => busy($("sign") as HTMLButtonElement, $("o3"), async () => {
  const a = ($("agent") as HTMLInputElement).value.trim();
  if (!isAddress(a)) throw new Error("The agent address should look like 0x followed by 40 characters.");
  const cap = Math.round(Number(($("cap") as HTMLInputElement).value)), days = Math.round(Number(($("days") as HTMLInputElement).value));
  if (!(cap >= 1 && cap <= 50)) throw new Error("Pick a daily cap between $1 and $50.");
  if (!(days >= 1 && days <= 30)) throw new Error("Pick an expiry between 1 and 30 days.");
  const raw = ($("sellers") as HTMLInputElement).value.split(/[\s,]+/).filter(Boolean);
  const bad = raw.find((s) => !isAddress(s)); if (bad) throw new Error(`${bad} isn't an address.`);
  const usdc = (document.querySelector('input[name="tok"]:checked') as HTMLInputElement).value === "usdc";
  agent = getAddress(a);
  if (privy && privy.address !== agent) privy = null;
  capUsd = cap;
  $("o3").textContent = "Sign with your passkey…";
  const r = await leashOwn(signer!, account!, { agent, token: usdc ? USDC : NET.token, capUsd: cap, days, sellers: raw.map((s) => getAddress(s)) });
  $("o3").innerHTML = `Leashed in block ${Number(r.block).toLocaleString()} · ${link("tx", r.hash)} · $${cap}/day in ${usdc ? "USDC" : "tUSD"}, ${raw.length ? raw.length + " seller" + (raw.length > 1 ? "s" : "") : "any seller"}, ${days} days`;
  if (usdc) $("o3").innerHTML += `<br>Now send USDC on Monad to your account: <b>${account}</b>`;
  const g = await fundOwn(account!, agent).catch(() => null);
  $("o3").innerHTML += g ? `<br>Agent gas: ${g.gasMon.toFixed(2)} MON` : `<br>Couldn't top up gas right now; send the agent a little MON.`;
  if (privy) { $("pvw").innerHTML = link("address", privy.address); $("c6").hidden = false; $("c6").classList.remove("dim"); }
  const cfgNote = privy ? "No config needed for this agent: Privy holds its key and signs through the buttons above. For an MCP agent with its own key, use:\n\n" : "";
  $("cfg").textContent = cfgNote + JSON.stringify({ mcpServers: { leash: { command: "npx", args: ["-y", "leash-monad-mcp"], env: { LEASH_AGENT_KEY: "0x… the key printed with this address" } } } }, null, 2);
  $("c4").classList.remove("dim");
  live(raw[0] as Address | undefined);
});

async function live(seller?: Address) {
  const c = await sellerCheck(agent!, 1, seller);
  $("live").innerHTML = `<b class="${c.status === 0 ? "" : "red"}">${STATUS[c.status]}</b> · $${c.remaining.toFixed(2)} left today · ERC-8004 #${c.agentId}`;
}

$("rev").onclick = () => busy($("rev") as HTMLButtonElement, $("o4"), async () => {
  $("o4").textContent = "Sign with your passkey…";
  const r = await revokeOwn(signer!, account!, agent!);
  $("o4").innerHTML = `Revoked in block ${Number(r.block).toLocaleString()} · ${link("tx", r.hash)}. Every seller checking this agent now sees REVOKED.`;
  await live();
});

const paid = (r: any) => r.status === "success"
  ? `Paid. Privy signed it, the leash allowed it · ${link("tx", r.hash)}`
  : `Privy signed it, the leash refused it on-chain: <b class="red">${r.refused ?? "reverted"}</b> · ${link("tx", r.hash)}`;
$("pv1").onclick = () => busy($("pv1") as HTMLButtonElement, $("o6"), async () => {
  $("o6").textContent = "Privy is signing pay($1)…";
  const r = await api({ action: "pay", walletId: privy!.walletId, amountUsd: 1 });
  $("o6").innerHTML = paid(r); live();
});
$("pv2").onclick = () => busy($("pv2") as HTMLButtonElement, $("o6"), async () => {
  $("o6").textContent = `Privy is signing pay($${capUsd + 1}), over your $${capUsd} cap…`;
  const r = await api({ action: "pay", walletId: privy!.walletId, amountUsd: capUsd + 1 });
  $("o6").innerHTML = paid(r);
});
$("pv3").onclick = () => busy($("pv3") as HTMLButtonElement, $("o6"), async () => {
  $("o6").textContent = "Asking Privy to send 1 wei of MON to another address…";
  const r = await api({ action: "escape", walletId: privy!.walletId });
  $("o6").innerHTML = r.refusedByPrivy
    ? `Privy refused to sign it, so nothing reached the chain. Its policy only allows pay() on your account. <span class="m">(${r.message})</span>`
    : `<span class="e">Privy signed it. The policy isn't working.</span>`;
});
