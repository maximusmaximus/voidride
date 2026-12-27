import { corsHeaders, decodeBase64Json, encodeBase64Json, securityHeaders } from "./security";

// Standard public USDC contract addresses (not private keys or merchant wallets).
export const USDC_BASE_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export type SponsorTier = "upcoming" | "previous";

export interface X402Requirement {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  maxAmountRequired: string;
  payTo: string;
  maxTimeoutSeconds: number;
  resource: string;
  description: string;
  mimeType: string;
  extra: { name: string; version: string };
}

export interface PaymentRequiredBody {
  x402Version: 2;
  error?: string;
  resource: {
    url: string;
    description: string;
    mimeType: string;
  };
  accepts: X402Requirement[];
}

export interface PaymentPayload {
  x402Version?: number;
  scheme?: string;
  network?: string;
  payload?: {
    signature?: string;
    from?: string;
    authorization?: { from?: string; [k: string]: unknown };
    [k: string]: unknown;
  };
}

export interface SettlementResult {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
  notConfigured?: boolean;
}

export function getX402RuntimeConfig(env: Env) {
  const network = (env.X402_NETWORK || "eip155:8453").trim();
  const isTestnet = network === "eip155:84532" || network === "base-sepolia";
  const asset = isTestnet ? USDC_BASE_SEPOLIA : USDC_BASE_MAINNET;
  const payTo = (env.X402_PAY_TO || "").trim();
  const facilitatorUrl = (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").trim().replace(/\/$/, "");
  const upcomingUsd = Number(env.SPONSOR_PRICE_UPCOMING_USD || "185");
  const previousUsd = Number(env.SPONSOR_PRICE_PREVIOUS_USD || "65");
  const creditPrefix = (env.CREDIT_PREFIX || "made with partial support from:").trim();

  return {
    network,
    isTestnet,
    asset,
    payTo,
    configured: Boolean(payTo),
    facilitatorUrl,
    creditPrefix,
    pricing: {
      upcoming: {
        tier: "upcoming" as const,
        priceUsd: upcomingUsd,
        amountAtomic: String(Math.round(upcomingUsd * 1_000_000)),
        label: "Upcoming Album Sponsorship",
        summary: "Co-brand an upcoming full 5-track VØIDRIDE release with custom phrase, visual concept, Hermes Telegram approval gates, and SoundCloud credit.",
      },
      previous: {
        tier: "previous" as const,
        priceUsd: previousUsd,
        amountAtomic: String(Math.round(previousUsd * 1_000_000)),
        label: "Previous Album Sponsorship",
        summary: "Stack your brand credit onto any released VØIDRIDE album across SoundCloud descriptions and the public portal sponsor wall.",
      },
    },
  };
}

export function buildPaymentRequired(
  env: Env,
  params: {
    tier: SponsorTier;
    resourceUrl: string;
    description: string;
    error?: string;
  }
): PaymentRequiredBody {
  const cfg = getX402RuntimeConfig(env);
  const tierInfo = cfg.pricing[params.tier];
  const reqItem: X402Requirement = {
    scheme: "exact",
    network: cfg.network,
    asset: cfg.asset,
    amount: tierInfo.amountAtomic,
    maxAmountRequired: tierInfo.amountAtomic,
    payTo: cfg.payTo || "UNCONFIGURED_SET_X402_PAY_TO_SECRET",
    maxTimeoutSeconds: 300,
    resource: params.resourceUrl,
    description: params.description,
    mimeType: "application/json",
    extra: { name: "USD Coin", version: "2" },
  };
  return {
    x402Version: 2,
    ...(params.error ? { error: params.error } : {}),
    resource: {
      url: params.resourceUrl,
      description: params.description,
      mimeType: "application/json",
    },
    accepts: [reqItem],
  };
}

export function paymentRequiredResponse(body: PaymentRequiredBody, origin?: string | null): Response {
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "PAYMENT-REQUIRED": encodeBase64Json(body),
      ...corsHeaders(origin),
      ...securityHeaders(),
    },
  });
}

export function readPaymentPayload(request: Request): { payload: PaymentPayload | null; version: number } {
  const v2 = request.headers.get("PAYMENT-SIGNATURE");
  if (v2) return { payload: decodeBase64Json<PaymentPayload>(v2), version: 2 };
  const v1 = request.headers.get("X-PAYMENT");
  if (v1) return { payload: decodeBase64Json<PaymentPayload>(v1), version: 1 };
  return { payload: null, version: 2 };
}

export function extractPayer(payload: PaymentPayload): string | null {
  const authFrom = payload.payload?.authorization?.from;
  if (typeof authFrom === "string" && authFrom.trim()) return authFrom.trim().toLowerCase();
  const from = payload.payload?.from;
  if (typeof from === "string" && from.trim()) return from.trim().toLowerCase();
  const sig = payload.payload?.signature;
  if (typeof sig === "string" && sig.length > 10) return `sig:${sig.slice(0, 24).toLowerCase()}`;
  return null;
}

export async function verifyAndSettleX402(
  env: Env,
  payload: PaymentPayload,
  requirement: X402Requirement
): Promise<SettlementResult> {
  const cfg = getX402RuntimeConfig(env);
  if (!cfg.configured) {
    return {
      success: false,
      notConfigured: true,
      errorReason:
        "Merchant settlement wallet (X402_PAY_TO) is not configured yet. Set it with `npx wrangler secret put X402_PAY_TO` before settling live payments.",
    };
  }

  const body = JSON.stringify({ paymentPayload: payload, paymentRequirements: requirement });
  const headers = { "Content-Type": "application/json" };

  let verifyRes: Response;
  try {
    verifyRes = await fetch(`${cfg.facilitatorUrl}/verify`, { method: "POST", headers, body });
  } catch (err) {
    return { success: false, errorReason: `Facilitator verify unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!verifyRes.ok) {
    const snippet = await verifyRes.text().catch(() => "");
    return { success: false, errorReason: `Facilitator verify failed (${verifyRes.status}): ${snippet.slice(0, 300)}` };
  }

  const verifyData = (await verifyRes.json()) as { isValid?: boolean; invalidReason?: string; payer?: string };
  if (verifyData.isValid === false) {
    return { success: false, errorReason: verifyData.invalidReason || "Payment authorization invalid." };
  }

  let settleRes: Response;
  try {
    settleRes = await fetch(`${cfg.facilitatorUrl}/settle`, { method: "POST", headers, body });
  } catch (err) {
    return { success: false, errorReason: `Facilitator settle unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!settleRes.ok) {
    const snippet = await settleRes.text().catch(() => "");
    return { success: false, errorReason: `Facilitator settle failed (${settleRes.status}): ${snippet.slice(0, 300)}` };
  }

  const settled = (await settleRes.json()) as {
    success?: boolean;
    transaction?: string;
    transactionHash?: string;
    network?: string;
    payer?: string;
    errorReason?: string;
  };
  if (!settled.success) {
    return { success: false, errorReason: settled.errorReason || "Facilitator settlement rejected." };
  }
  return {
    success: true,
    transaction: settled.transaction || settled.transactionHash || "unknown",
    network: settled.network || cfg.network,
    payer: settled.payer || verifyData.payer || extractPayer(payload) || "unknown",
  };
}
