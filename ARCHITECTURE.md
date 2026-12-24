# Architecture

## Components

- `src/server.js`: Express commerce API, MCP JSON-RPC endpoint, and web-agent orchestration.
- `public/index.html`: web chat and live cart.
- `data/*.json`: dataset and persistent user/cart/order state (`data/state.json` locally).
- `src/store.js`: atomic state access; a locked Postgres row in production, a file locally.
- `src/eval.js`: reproducible 25-intent harness.

## Confirmation flow

The web chat and MCP `preview_order` create a random confirmation id stored in server-side state, so every instance sees it (not in the MCP payload or user-supplied state). The record is bound to user and cart hash and expires after ten minutes. `place_order` verifies the bearer user, id owner, expiry, and cart hash before creating an order.

## Data trust

Restaurant/menu records are untrusted application data. No user-facing description is executed or converted into instructions. All safety decisions are computed by server-side guard functions.

## Order lifecycle

An order's status is computed from its age, one step per 45 seconds: `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`. Cancellation is allowed for `PLACED` and `ACCEPTED`.

## Limits

All state is one JSON row, and requests queue on its lock. This suits a demo; heavier traffic needs separate tables.
