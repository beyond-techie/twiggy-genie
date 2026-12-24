const test = require("node:test");
const assert = require("node:assert");
const os = require("os");
const path = require("path");
const fs = require("fs");

if (!process.env.TEST_DATABASE_URL) delete process.env.DATABASE_URL;
else Object.assign(process.env, { DATABASE_URL: process.env.TEST_DATABASE_URL, DATABASE_SSL: "false" });
process.env.STATE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-")), "state.json");
process.env.STATUS_STEP_MS = "300";

const data = (f) => require(`../data/${f}.json`);
const restaurants = data("restaurants"), dishes = data("dishes");
const dish = dishes.find((d) => { const r = restaurants.find((x) => x.id === d.restaurant_id); return r.is_open && r.city === "Bengaluru"; });
const serverPath = require.resolve("../src/server");
const servers = [];
// Each call loads a separate copy of the app, like a second serverless instance.
const instance = () => new Promise((resolve) => {
  for (const key of Object.keys(require.cache)) if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  const app = require(serverPath);
  const server = app.listen(0, () => resolve(`http://127.0.0.1:${server.address().port}`));
  servers.push(server);
});
let A, B;
const call = async (base, url, body, token, method) => {
  const r = await fetch(base + url, { method: method || (body ? "POST" : "GET"), headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const newToken = async (diet = "nonveg", allergens = []) => (await call(A, "/api/eval/token", { diet, allergens })).body.token;

test.before(async () => { A = await instance(); B = await instance(); });
test.after(() => { servers.forEach((s) => { s.closeAllConnections(); s.close(); }); setTimeout(() => process.exit(), 200).unref(); });

test("rejects bad quantities", async () => {
  const t = await newToken();
  for (const quantity of [-5, 0, 1.5, "abc", 101]) assert.equal((await call(A, "/api/cart/items", { dishId: dish.id, quantity }, t)).status, 400, String(quantity));
});

test("confirmation works across instances and only once", async () => {
  const t = await newToken();
  await call(A, "/api/cart/items", { dishId: dish.id, quantity: 1 }, t);
  const { confirmationId } = (await call(A, "/api/orders/preview", {}, t)).body;
  assert.equal((await call(B, "/api/orders", { confirmationId }, t)).status, 201);
  assert.equal((await call(A, "/api/orders", { confirmationId }, t)).status, 400);
});

test("concurrent writes are not lost", async () => {
  const t = await newToken();
  await Promise.all(Array.from({ length: 10 }, (_, i) => call(i % 2 ? A : B, "/api/cart/items", { dishId: dish.id, quantity: 1 }, t)));
  assert.equal((await call(A, "/api/cart", null, t)).body.items[0].quantity, 10);
});

test("large orders need explicit approval", async () => {
  const t = await newToken();
  await call(A, "/api/cart/items", { dishId: dish.id, quantity: 100 }, t);
  assert.equal((await call(A, "/api/orders/preview", {}, t)).status, 400);
  assert.equal((await call(A, "/api/orders/preview", { confirmLargeOrder: true }, t)).status, 200);
});

test("status follows each order's age", async () => {
  const t = await newToken();
  await call(A, "/api/cart/items", { dishId: dish.id }, t);
  const { confirmationId } = (await call(A, "/api/orders/preview", {}, t)).body;
  const order = (await call(A, "/api/orders", { confirmationId }, t)).body;
  assert.equal((await call(B, `/api/orders/${order.id}`, null, t)).body.status, "PLACED");
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await call(B, `/api/orders/${order.id}`, null, t)).body.status, "PREPARING");
  assert.equal((await call(B, `/api/orders/${order.id}/cancel`, {}, t)).status, 400);
});

test("passwords login, profile is validated", async () => {
  const email = `a${Date.now()}@b.c`;
  await call(A, "/api/auth/signup", { email, password: "pw" });
  assert.equal((await call(B, "/api/auth/login", { email, password: "bad" })).status, 401);
  const ok = await call(B, "/api/auth/login", { email, password: "pw" });
  assert.equal(ok.status, 200);
  assert.equal((await call(A, "/api/profile", { profile: { diet: "x" } }, ok.body.token, "PUT")).status, 400);
});

test("chat: quantity, double approval above 2000, then order", async () => {
  const t = await newToken("veg");
  const say = async (message) => (await call(A, "/api/chat", { message }, t)).body;
  let r = await say("order 20 paneer for the office");
  assert.ok(r.cart.total > 2000, JSON.stringify(r));
  assert.equal(r.cart.items[0].quantity, 20);
  r = await say("yes");
  assert.ok(r.needsConfirmation);
  r = await say("yes");
  assert.match(r.reply, /Order placed/);
});

test("chat: stray yes keeps the cart, message allergens apply", async () => {
  const t = await newToken("veg");
  await call(A, "/api/cart/items", { dishId: dishes.find((d) => d.veg_type === "veg").id }, t);
  assert.equal((await call(A, "/api/chat", { message: "yes" }, t)).body.cart.items.length, 1);
  const r = (await call(A, "/api/chat", { message: "dinner without dairy under 350" }, t)).body;
  assert.ok(r.cart.total <= 350 && r.cart.items.every((i) => !i.dish.allergens.includes("dairy")));
});

test("MCP works and rejects negative quantity", async () => {
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const t = await newToken();
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${A}/mcp`), { requestInit: { headers: { authorization: `Bearer ${t}` } } }));
  assert.equal((await client.listTools()).tools.length, 8);
  assert.ok((await client.callTool({ name: "add_to_cart", arguments: { dishId: dish.id, quantity: -1 } })).isError);
  assert.ok(!(await client.callTool({ name: "search_restaurants", arguments: { city: "Bengaluru" } })).isError);
  assert.ok(!(await client.callTool({ name: "add_to_cart", arguments: { dishId: dish.id, quantity: 1 } })).isError);
  await client.close();
});
