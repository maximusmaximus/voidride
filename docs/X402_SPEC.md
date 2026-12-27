# x402 v2 Payment Specification — VØIDRIDE Sponsorship API

`POST /api/sponsor` (alias: `POST /api/v1/albums/sponsor`) implements the stateless **x402 v2** three-header handshake (with v1 `X-PAYMENT` / `X-PAYMENT-RESPONSE` compatibility).

## Headers

| Header | Direction | Format |
| --- | --- | --- |
| `PAYMENT-REQUIRED` | Server → Client (`402`) | Base64 JSON `PaymentRequired` (`x402Version: 2`) |
| `PAYMENT-SIGNATURE` | Client → Server (retry) | Base64 JSON `PaymentPayload` |
| `PAYMENT-RESPONSE` | Server → Client (`201`) | Base64 JSON `SettlementResponse` |

## Amounts (Base USDC — 6 decimals)

- Network: `eip155:8453` (Base Mainnet) or `eip155:84532` (Base Sepolia when configured)
- Asset (Mainnet USDC): `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- Asset (Sepolia USDC): `0x036CbD53842c5426634e7929541eC2318f3dCF7e`
- `upcoming`: `185000000` (`$185.00 USDC`)
- `previous`: `65000000` (`$65.00 USDC`)

## Flow

1. Client sends `POST /api/sponsor` with brand JSON body.
2. Server validates fields and responds **`402 Payment Required`** with `PAYMENT-REQUIRED`.
3. Client signs an `exact` USDC payment authorization for `accepts[0]` and retries `POST /api/sponsor` with `PAYMENT-SIGNATURE`.
4. Server calls the configured x402 facilitator (`POST /verify` → `POST /settle`).
5. On settlement, server records the order in D1 (`status: "pending_telegram"`), alerts Telegram, and returns **`201 Created`** with `PAYMENT-RESPONSE`, `orderId`, and `trackerUrl`.
6. If `X402_PAY_TO` is unset, settlement fails closed with `503` (never fakes settlement).

## Order Status Lifecycle

`pending_telegram` → `approved` → (`in_production` for upcoming) → `completed` (or `rejected`).

Poll `GET /api/orders/:id` or pass a public HTTPS `webhookUrl` to receive status-change POST events.
