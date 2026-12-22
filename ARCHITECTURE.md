# Architecture

## Components

- `src/server.js`: Express commerce API, in-process simulator, MCP JSON-RPC endpoint, and web-agent orchestration.
- `public/index.html`: web chat and live cart.
- `data/*.json`: dataset and persistent in-process user/cart/order state.
- `src/eval.js`: reproducible 25-intent harness.

## Confirmation flow

The web chat and MCP `preview_order` create a random confirmation id stored only on the server (not in the MCP payload or user-supplied state). The record is bound to user and cart hash and expires after ten minutes. `place_order` verifies the bearer user, id owner, expiry, and cart hash before creating an order.

## Data trust

Restaurant/menu records are untrusted application data. No user-facing description is executed or converted into instructions. All safety decisions are computed by server-side guard functions.

## Order lifecycle

Placed orders advance every 45 seconds through `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED`. Cancellation is allowed for `PLACED` and `ACCEPTED`.
