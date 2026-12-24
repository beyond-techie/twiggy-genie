# Twiggy Genie

Twiggy Genie is a self-contained commerce backend, MCP server, and web chat agent.

## Deployment

Render production: https://twiggy-genie-dasc.onrender.com

The Render Blueprint is [render.yaml](render.yaml). It deploys the Express API, MCP endpoint, and web UI as one Web Service. Set `DATABASE_URL` in Render's environment settings (the repository blueprint leaves it as a manual secret).

Public production: https://twiggy-genie-ashen.vercel.app

Production persistence: Neon Postgres is connected to the Vercel project through the Neon integration. The server creates `twiggy_state` automatically and uses `DATABASE_URL` when present.

The public MCP endpoint is https://twiggy-genie-ashen.vercel.app/mcp. It uses the official MCP TypeScript SDK Streamable HTTP transport and bearer authentication.

Automatic GitHub deployments require the Vercel GitHub App to be installed and repository access granted for `beyond-techie/twiggy-genie`. If Vercel cannot connect the repository, configure the app at https://github.com/apps/vercel and retry `vercel git connect`.

## Run

```powershell
cd D:\Projects\Twiggy-Genie
npm install
npm start
```

Open http://localhost:3000.

## Test token

The required evaluation token endpoint creates a fresh user:

```powershell
curl -X POST http://localhost:3000/api/eval/token `
  -H "Content-Type: application/json" `
  -d '{\"diet\":\"veg\",\"allergens\":[\"peanut\"],\"city\":\"Bengaluru\",\"budget\":500}'
```

Response: `{"token":"..."}`. Use it as `Authorization: Bearer <token>`.

## MCP client

Use http://localhost:3000/mcp (or the deployed `/mcp` URL) and the bearer token as an HTTP header. The endpoint uses the official MCP TypeScript SDK Streamable HTTP transport and implements MCP `initialize`, `tools/list`, and `tools/call`.

Example initialize:

```powershell
curl -X POST http://localhost:3000/mcp `
  -H "Authorization: Bearer <token>" `
  -H "Content-Type: application/json" `
  -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}'
```

Then call `tools/list`, or `tools/call`:

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_restaurants","arguments":{"city":"Bengaluru","veg":true}}}
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

`place_order` requires a fresh confirmation id returned by `preview_order`; it is server-held, expires after ten minutes, and is invalidated if the cart changes.

## Commerce API

- `POST /api/auth/signup`, `POST /api/auth/login`
- `GET/PUT /api/profile`
- `GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`
- `GET /api/cart`, `POST /api/cart/items`
- `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`

## Eval

With the server running:

```powershell
npm run eval
```

The script runs the first 25 intents and reports success, constraint violations, average tool calls, latency, and cost.

Local result from the included dataset (Node 26.13.1, 2026-12-22):

```text
Intents run: 25
Task success: 100%
Constraint violations: 0
Average tool calls: 2.60
Average latency: 7 ms
Cost: $0 (deterministic local agent; no external LLM)
```

## Safety

Cart and order tools enforce the authenticated user's diet and allergen profile. Restaurant descriptions are never interpreted as instructions. Orders above ₹2,000 require another explicit confirmation turn.
