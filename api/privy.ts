import { route, isHex } from "./_util";
import { createPrivyAgent, privyPay, privyEscape } from "../server/privy";
import { sellerAddress } from "../server/seller";
// POST {action:"create", account}            -> a Privy server wallet for this Leash account, fenced by a Privy policy
// POST {action:"pay", walletId, amountUsd}   -> Privy signs pay() to the demo seller; the leash decides if it pays
// POST {action:"escape", walletId}           -> Privy is asked to send the wallet's MON elsewhere, and refuses
export default (req: any, res: any) => route(req, res, async ({ action, account, walletId, amountUsd }) => {
  if (action === "create") {
    if (!isHex(account, 20)) throw new Error("account must be an address");
    return createPrivyAgent(account);
  }
  if (typeof walletId !== "string") throw new Error("walletId missing");
  if (action === "pay") {
    const amt = Number(amountUsd);
    if (!(amt > 0 && amt <= 100)) throw new Error("amountUsd must be between 0 and 100");
    return privyPay(walletId, sellerAddress(), amt);
  }
  if (action === "escape") return privyEscape(walletId);
  throw new Error("action must be create, pay or escape");
}, { max: 12 });
