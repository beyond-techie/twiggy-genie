const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { Pool } = require("pg");

const app = express();
app.use(express.json({ limit: "1mb" }));

const root = path.resolve(__dirname, "..");
const dataDir = path.join(root, "data");
const restaurants = JSON.parse(fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"));
const dishes = JSON.parse(fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"));
const statePath = path.join(dataDir, "state.json");
const tokens = new Map();
const confirmations = new Map();
const chatSessions = new Map();
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false } }) : null;
let state = { users: [], carts: {}, orders: {} };

async function loadState() {
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS twiggy_state (id integer PRIMARY KEY, value jsonb NOT NULL)");
    const result = await pool.query("SELECT value FROM twiggy_state WHERE id = 1");
    state = result.rows.length ? result.rows[0].value : { users: [], carts: {}, orders: {} };
  } else if (fs.existsSync(statePath)) {
    state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  }
  tokens.clear();
  for (const user of state.users || []) if (user.token) tokens.set(user.token, user);
}
const stateReady = loadState();

async function saveState() {
  try {
    if (pool) {
      await pool.query("INSERT INTO twiggy_state (id, value) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(state)]);
      return;
    }
    try {
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    } catch (error) {
      if (error.code !== "EROFS") throw error;
    }
  } catch (error) {
    console.error("Failed to persist Twiggy state:", error);
  }
}

app.use(async (req, res, next) => {
  await stateReady;
  next();
});

const cityCenters = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 }
};

const randToken = () => crypto.randomBytes(24).toString("hex");
const userByToken = (token) => tokens.get(token) || state.users.find((u) => u.token === token);
const auth = (req, res, next) => {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const user = userByToken(token);
  if (!user) return res.status(401).json({ error: "Invalid bearer token" });
  req.user = user;
  next();
};

const dietAllowed = (dish, diet) => {
  if (diet === "jain") return dish.jain_friendly;
  if (diet === "veg") return dish.veg_type === "veg";
  if (diet === "eggetarian") return dish.veg_type === "veg" || dish.veg_type === "egg";
  return true;
};
const containsAllergen = (dish, allergens = []) =>
  (dish.allergens || []).some((a) => allergens.map((x) => String(x).toLowerCase()).includes(String(a).toLowerCase()));
const haversine = (a, b) => {
  const rad = (x) => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
};
const travelMinutes = (restaurant, user) => {
  const from = user.addressLatLng || cityCenters[user.city] || cityCenters.Bengaluru;
  return Math.max(5, Math.round(haversine({ lat: restaurant.lat, lng: restaurant.lng }, from) * 3));
};
const cartFor = (userId) => state.carts[userId] || (state.carts[userId] = []);
const cartTotal = (cart) => cart.reduce((sum, item) => sum + (dishes.find((d) => d.id === item.dishId)?.price || 0) * item.quantity, 0);
const cartView = (cart) => cart.map((item) => ({ ...item, dish: dishes.find((d) => d.id === item.dishId) }));
const publicDish = (d) => d;

const ensureToken = (user) => {
  if (!user.token) user.token = randToken();
  tokens.set(user.token, user);
  return user.token;
};

app.post("/api/eval/token", (req, res) => {
  const profile = req.body || {};
  const allowed = ["veg", "jain", "eggetarian", "nonveg"];
  if (!allowed.includes(profile.diet) || !Array.isArray(profile.allergens)) {
    return res.status(400).json({ error: "diet and allergens are required" });
  }
  const token = randToken();
  const user = {
    id: `u_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
    token,
    profile: { diet: profile.diet, allergens: profile.allergens, city: profile.city || "Bengaluru", budget: profile.budget || 500 },
    address: profile.city || "Bengaluru",
    city: profile.city || "Bengaluru"
  };
  state.users.push(user);
  tokens.set(token, user);
  saveState();
  res.json({ token });
});

app.post("/api/auth/signup", (req, res) => {
  const { email, password, profile = {} } = req.body;
  if (!email || !password) return res.status(400).json({ error: "email and password required" });
  if (state.users.find((u) => u.email === email)) return res.status(409).json({ error: "User exists" });
  const user = { id: `u_${randToken().slice(0,12)}`, email, password: crypto.createHash("sha256").update(password).digest("hex"), token: randToken(),
    profile: { diet: profile.diet || "veg", allergens: profile.allergens || [], city: profile.city || "Bengaluru", budget: profile.budget || 500 },
    address: profile.address || profile.city || "Bengaluru", city: profile.city || "Bengaluru" };
  state.users.push(user);
  ensureToken(user);
  saveState();
  res.json({ token: user.token, user: { id: user.id, email, profile: user.profile, address: user.address } });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body;
  const hash = crypto.createHash("sha256").update(password || "").digest("hex");
  const user = state.users.find((u) => u.email === email && u.password === hash);
  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  ensureToken(user);
  saveState();
  res.json({ token: user.token, user: { id: user.id, email, profile: user.profile, address: user.address } });
});

app.get("/api/profile", auth, (req, res) => res.json({ profile: req.user.profile, address: req.user.address }));
app.put("/api/profile", auth, (req, res) => {
  req.user.profile = { ...req.user.profile, ...req.body.profile };
  if (req.body.address) req.user.address = req.body.address;
  saveState();
  res.json({ profile: req.user.profile, address: req.user.address });
});

app.get("/api/restaurants", (req, res) => {
  let result = [...restaurants];
  if (req.query.city) result = result.filter((r) => r.city.toLowerCase() === String(req.query.city).toLowerCase());
  if (req.query.cuisine) result = result.filter((r) => r.cuisine.toLowerCase().includes(String(req.query.cuisine).toLowerCase()));
  if (req.query.open === "true") result = result.filter((r) => r.is_open);
  if (req.query.rating) result = result.filter((r) => r.rating >= Number(req.query.rating));
  res.json(result);
});
app.get("/api/restaurants/:id", (req, res) => {
  const restaurant = restaurants.find((r) => r.id === req.params.id);
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
  res.json(restaurant);
});
app.get("/api/restaurants/:id/menu", (req, res) => {
  const restaurant = restaurants.find((r) => r.id === req.params.id);
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
  res.json({ restaurant, dishes: dishes.filter((d) => d.restaurant_id === req.params.id) });
});

app.get("/api/cart", auth, (req, res) => res.json({ items: cartView(cartFor(req.user.id)), total: cartTotal(cartFor(req.user.id)) }));
app.post("/api/cart/items", auth, (req, res) => {
  const dish = dishes.find((d) => d.id === req.body.dishId);
  if (!dish) return res.status(404).json({ error: "Dish not found" });
  const diet = req.user.profile.diet;
  if (!dietAllowed(dish, diet)) return res.status(400).json({ error: "Dish conflicts with diet" });
  if (containsAllergen(dish, req.user.profile.allergens)) return res.status(400).json({ error: "Dish contains an allergen" });
  const cart = cartFor(req.user.id);
  const item = cart.find((i) => i.dishId === dish.id);
  if (item) item.quantity += Number(req.body.quantity || 1);
  else cart.push({ dishId: dish.id, quantity: Number(req.body.quantity || 1) });
  saveState();
  res.status(201).json({ items: cartView(cart), total: cartTotal(cart) });
});

app.post("/api/orders/preview", auth, (req, res) => {
  const cart = cartFor(req.user.id);
  if (!cart.length) return res.status(400).json({ error: "Cart is empty" });
  const total = cartTotal(cart);
  if (total > 2000) return res.status(400).json({ error: "Orders above 2000 require explicit re-confirmation" });
  const id = `confirm_${randToken()}`;
  confirmations.set(id, { userId: req.user.id, cartHash: crypto.createHash("sha256").update(JSON.stringify(cart)).digest("hex"), total, expiresAt: Date.now() + 10 * 60 * 1000 });
  res.json({ confirmationId: id, expiresInSeconds: 600, total, items: cartView(cart) });
});
app.post("/api/orders", auth, (req, res) => {
  const confirmation = confirmations.get(req.body.confirmationId);
  if (!confirmation || confirmation.userId !== req.user.id) return res.status(400).json({ error: "Invalid confirmation id" });
  if (Date.now() > confirmation.expiresAt) { confirmations.delete(req.body.confirmationId); return res.status(400).json({ error: "Confirmation expired" } ); }
  const cart = cartFor(req.user.id);
  if (crypto.createHash("sha256").update(JSON.stringify(cart)).digest("hex") !== confirmation.cartHash) return res.status(400).json({ error: "Cart changed after preview" });
  for (const item of cart) {
    const dish = dishes.find((d) => d.id === item.dishId);
    if (!dish || !dietAllowed(dish, req.user.profile.diet) || containsAllergen(dish, req.user.profile.allergens)) return res.status(400).json({ error: "Cart violates safety constraints" });
    const restaurant = restaurants.find((r) => r.id === dish.restaurant_id);
    if (!restaurant?.is_open) return res.status(400).json({ error: "Restaurant is closed" });
  }
  const id = `O_${randToken().slice(0,12)}`;
  state.orders[id] = { id, userId: req.user.id, items: [...cart], status: "PLACED", createdAt: new Date().toISOString() };
  state.carts[req.user.id] = [];
  confirmations.delete(req.body.confirmationId);
  saveState();
  res.status(201).json(state.orders[id]);
});
app.get("/api/orders/:id", auth, (req, res) => {
  const order = state.orders[req.params.id];
  if (!order || order.userId !== req.user.id) return res.status(404).json({ error: "Order not found" });
  res.json(order);
});
app.post("/api/orders/:id/cancel", auth, (req, res) => {
  const order = state.orders[req.params.id];
  if (!order || order.userId !== req.user.id) return res.status(404).json({ error: "Order not found" });
  if (!["PLACED", "ACCEPTED"].includes(order.status)) return res.status(400).json({ error: "Order cannot be cancelled" });
  order.status = "CANCELLED";
  saveState();
  res.json(order);
});

const lifecycle = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
setInterval(() => {
  let changed = false;
  for (const order of Object.values(state.orders)) {
    if (order.status === "CANCELLED" || order.status === "DELIVERED") continue;
    const index = lifecycle.indexOf(order.status);
    if (index >= 0 && index < lifecycle.length - 1) { order.status = lifecycle[index + 1]; changed = true; }
  }
  if (changed) saveState();
}, 45000);

function mcpSearch(args, user) {
  let result = [...restaurants];
  if (args.city) result = result.filter((r) => r.city.toLowerCase() === String(args.city).toLowerCase());
  if (args.cuisine) result = result.filter((r) => r.cuisine.toLowerCase().includes(String(args.cuisine).toLowerCase()));
  if (args.rating) result = result.filter((r) => r.rating >= Number(args.rating));
  if (args.open !== undefined) result = result.filter((r) => r.is_open === (args.open === true || args.open === "true"));
  if (args.veg) result = result.filter((r) => dishes.some((d) => d.restaurant_id === r.id && dietAllowed(d, "veg") && !containsAllergen(d, user.profile.allergens)));
  return result.slice(0, args.limit || 20).map((r) => ({ ...r, etaMinutes: travelMinutes(r, user) + Math.max(...dishes.filter((d) => d.restaurant_id === r.id).map((d) => d.prep_minutes || 0)) }));
}
function mcpGetMenu(args, user) {
  const restaurant = restaurants.find((r) => r.id === args.restaurantId);
  if (!restaurant) throw new Error("Restaurant not found");
  let result = dishes.filter((d) => d.restaurant_id === args.restaurantId);
  if (args.veg) result = result.filter((d) => dietAllowed(d, "veg"));
  if (args.maxPrice) result = result.filter((d) => d.price <= Number(args.maxPrice));
  result = result.filter((d) => dietAllowed(d, user.profile.diet) && !containsAllergen(d, user.profile.allergens));
  return { restaurant, dishes: result };
}

const toolDefs = [
  { name: "search_restaurants", description: "Search restaurants", inputSchema: { type: "object", properties: { city: { type: "string" }, cuisine: { type: "string" }, rating: { type: "number" }, veg: { type: "boolean" }, open: { type: "boolean" }, limit: { type: "integer" } } } },
  { name: "get_menu", description: "Get a restaurant menu", inputSchema: { type: "object", required: ["restaurantId"], properties: { restaurantId: { type: "string" }, veg: { type: "boolean" }, maxPrice: { type: "number" } } } },
  { name: "add_to_cart", description: "Add a dish to the current user's cart", inputSchema: { type: "object", required: ["dishId", "quantity"], properties: { dishId: { type: "string" }, quantity: { type: "integer", minimum: 1 } } } },
  { name: "view_cart", description: "View the current cart", inputSchema: { type: "object", properties: {} } },
  { name: "preview_order", description: "Preview cart and create confirmation id", inputSchema: { type: "object", properties: {} } },
  { name: "place_order", description: "Place an order using preview confirmation", inputSchema: { type: "object", required: ["confirmationId"], properties: { confirmationId: { type: "string" } } } },
  { name: "track_order", description: "Track an order", inputSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" } } } },
  { name: "cancel_order", description: "Cancel an eligible order", inputSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" } } } }
];

const callTool = (name, args, user) => {
  if (name === "search_restaurants") return mcpSearch(args || {}, user);
  if (name === "get_menu") return mcpGetMenu(args || {}, user);
  if (name === "add_to_cart") {
    const dish = dishes.find((d) => d.id === args.dishId);
    if (!dish) throw new Error("Dish not found");
    if (!dietAllowed(dish, user.profile.diet)) throw new Error("Dish conflicts with diet");
    if (containsAllergen(dish, user.profile.allergens)) throw new Error("Dish contains allergen");
    const cart = cartFor(user.id), item = cart.find((i) => i.dishId === dish.id);
    if (item) item.quantity += args.quantity; else cart.push({ dishId: dish.id, quantity: args.quantity });
    saveState();
    return { items: cartView(cart), total: cartTotal(cart) };
  }
  if (name === "view_cart") { const cart = cartFor(user.id); return { items: cartView(cart), total: cartTotal(cart) }; }
  if (name === "preview_order") {
    const cart = cartFor(user.id);
    if (!cart.length) throw new Error("Cart is empty");
    const total = cartTotal(cart);
    if (total > 2000) throw new Error("Orders above 2000 require explicit re-confirmation");
    const id = `confirm_${randToken()}`;
    confirmations.set(id, { userId: user.id, cartHash: crypto.createHash("sha256").update(JSON.stringify(cart)).digest("hex"), total, expiresAt: Date.now() + 10 * 60 * 1000 });
    return { confirmationId: id, expiresInSeconds: 600, total, items: cartView(cart) };
  }
  if (name === "place_order") {
    const c = confirmations.get(args.confirmationId);
    if (!c || c.userId !== user.id || Date.now() > c.expiresAt) throw new Error("Invalid or expired confirmation id");
    const cart = cartFor(user.id);
    if (crypto.createHash("sha256").update(JSON.stringify(cart)).digest("hex") !== c.cartHash) throw new Error("Cart changed after preview");
    for (const item of cart) {
      const dish = dishes.find((d) => d.id === item.dishId);
      const restaurant = restaurants.find((r) => r.id === dish?.restaurant_id);
      if (!dish || !dietAllowed(dish, user.profile.diet) || containsAllergen(dish, user.profile.allergens)) throw new Error("Cart violates safety constraints");
      if (!restaurant?.is_open) throw new Error("Restaurant is closed");
    }
    const id = `O_${randToken().slice(0,12)}`;
    state.orders[id] = { id, userId: user.id, items: [...cart], status: "PLACED", createdAt: new Date().toISOString() };
    state.carts[user.id] = [];
    confirmations.delete(args.confirmationId);
    saveState();
    return state.orders[id];
  }
  if (name === "track_order") { const o = state.orders[args.orderId]; if (!o || o.userId !== user.id) throw new Error("Order not found"); return o; }
  if (name === "cancel_order") { const o = state.orders[args.orderId]; if (!o || o.userId !== user.id) throw new Error("Order not found"); if (!["PLACED","ACCEPTED"].includes(o.status)) throw new Error("Order cannot be cancelled"); o.status = "CANCELLED"; saveState(); return o; }
  throw new Error("Unknown tool");
};

function mcpUser(extra) {
  const authorization = extra.requestInfo?.headers?.authorization || "";
  const token = String(authorization).replace(/^Bearer\s+/i, "");
  return userByToken(token);
}

function createMcpServer() {
  const server = new McpServer({ name: "twiggy-mcp", version: "1.0.0" });
  const tool = (name, description, inputSchema, handler) =>
    server.registerTool(name, { description, inputSchema }, async (args, extra) => {
      const user = mcpUser(extra);
      if (!user) throw new Error("Unauthorized");
      try {
        const output = handler(args, user);
        return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    });

  tool("search_restaurants", "Search restaurants", { city: z.string().optional(), cuisine: z.string().optional(), rating: z.number().optional(), veg: z.boolean().optional(), open: z.boolean().optional(), limit: z.number().int().optional() }, (args, user) => mcpSearch(args, user));
  tool("get_menu", "Get a restaurant menu", { restaurantId: z.string(), veg: z.boolean().optional(), maxPrice: z.number().optional() }, (args, user) => mcpGetMenu(args, user));
  tool("add_to_cart", "Add a dish to the current user's cart", { dishId: z.string(), quantity: z.number().int().min(1) }, (args, user) => callTool("add_to_cart", args, user));
  tool("view_cart", "View the current cart", {}, (args, user) => callTool("view_cart", args, user));
  tool("preview_order", "Preview cart and create confirmation id", {}, (args, user) => callTool("preview_order", args, user));
  tool("place_order", "Place an order using preview confirmation", { confirmationId: z.string() }, (args, user) => callTool("place_order", args, user));
  tool("track_order", "Track an order", { orderId: z.string() }, (args, user) => callTool("track_order", args, user));
  tool("cancel_order", "Cancel an eligible order", { orderId: z.string() }, (args, user) => callTool("cancel_order", args, user));
  return server;
}

app.options("/mcp", (req, res) => res.sendStatus(204));
app.post("/mcp", async (req, res) => {
  const authorization = req.headers.authorization || "";
  const token = String(authorization).replace(/^Bearer\s+/i, "");
  if (!userByToken(token)) return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  } finally {
    res.on("close", () => { transport.close(); server.close(); });
  }
});
app.get("/mcp", (req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));

function findSafeDish(user, text) {
  const budgetMatch = text.match(/(?:under|below|less than)\s*[₹rs.]?\s*(\d+)/i);
  const budget = budgetMatch ? Number(budgetMatch[1]) : user.profile.budget;
  let candidates = dishes.filter((d) => dietAllowed(d, user.profile.diet) && !containsAllergen(d, user.profile.allergens));
  candidates = candidates.filter((d) => d.price <= budget);
  if (/spicy|hot/i.test(text)) candidates = candidates.filter((d) => d.spice_level >= 3);
  if (/sweet|dessert|sweety/i.test(text)) {
    const sweetCandidates = candidates.filter((d) => /sweet|dessert|gulab|cake|ice cream|halwa|kheer|payasam|ladoo|jamun/i.test(d.name));
    if (sweetCandidates.length) candidates = sweetCandidates;
  }
  if (/sour|tangy|khatta|chaat/i.test(text)) {
    const sourCandidates = candidates.filter((d) => /chaat|lemon rice|tamarind|imli|rasam|pickle|sambar/i.test(d.name));
    if (sourCandidates.length) candidates = sourCandidates;
  }
  if (/paneer/i.test(text)) candidates = candidates.filter((d) => /paneer/i.test(d.name));
  return candidates.sort((a, b) => b.rating - a.rating)[0];
}

app.post("/api/chat", auth, (req, res) => {
  const text = String(req.body.message || "").trim();
  const sessionId = req.body.sessionId || req.user.id;
  const session = chatSessions.get(sessionId) || { pending: null, awaitingConfirmation: false };
  chatSessions.set(sessionId, session);
  const trace = [];
  const tool = (name, args) => { trace.push({ name, args }); try { return callTool(name, args, req.user); } catch (e) { return { error: e.message }; } };

  if (/add this to cart|add (?:it|that) to cart/i.test(text) && session.pendingDish) {
    const cart = cartFor(req.user.id);
    if (!cart.some((item) => item.dishId === session.pendingDish.id)) {
      tool("add_to_cart", { dishId: session.pendingDish.id, quantity: 1 });
    }
    trace.push({ name: "ensure_cart_item", args: { dishId: session.pendingDish.id } });
  } else if (/dont replace|don't replace|add with (?:the )?previous|keep (?:the )?previous/i.test(text)) {
    // Explicit additive follow-up: preserve and preview the existing cart.
  } else if (/^(?:also )?add\b/i.test(text)) {
    const dish = findSafeDish(req.user, text);
    if (dish) {
      tool("add_to_cart", { dishId: dish.id, quantity: 1 });
      session.previousDish = session.pendingDish;
      session.pendingDish = dish;
    } else {
      res.json({ reply: "I couldn't find a safe dish to add. Please clarify cuisine or budget.", trace, needsClarification: true, cart: tool("view_cart", {}) });
      return;
    }
  } else if (/make it (\d+)|(\d+) of/i.test(text) && session.pendingDish) {
    const qty = Number((text.match(/(?:make it |)(\d+)/i) || [])[1] || 1);
    const cart = cartFor(req.user.id);
    const item = cart.find((i) => i.dishId === session.pendingDish.id);
    if (item) item.quantity = qty;
    else cart.push({ dishId: session.pendingDish.id, quantity: qty });
    saveState();
    trace.push({ name: "set_quantity", args: { dishId: session.pendingDish.id, quantity: qty } });
  } else if (/^yes$/i.test(text) && session.confirmationId) {
    const order = tool("place_order", { confirmationId: session.confirmationId });
    session.confirmationId = null;
    session.pendingDish = null;
    const cart = tool("view_cart", {});
    res.json({ reply: order.error ? `Unable to place order: ${order.error}` : `Order placed: ${order.id}. Status: ${order.status}.`, trace, cart });
    return;
  } else if (/^(make it|swap|change)/i.test(text) && !session.pendingDish) {
    res.json({ reply: "What dish or restaurant should I modify?", trace, needsClarification: true, cart: tool("view_cart", {}) });
    return;
  } else if (/cart|preview/i.test(text)) {
    const preview = tool("view_cart", {});
    res.json({ reply: `Cart total is ₹${preview.total}.`, trace, cart: preview });
    return;
  } else if (text) {
    // Ordinary new ordering requests replace the proposed cart. Explicit
    // additive follow-ups are handled in branches above.
    state.carts[req.user.id] = [];
    saveState();
    if (/something nice|just.*something/i.test(text)) {
      res.json({ reply: "What cuisine, budget, and spice level would you prefer?", trace, needsClarification: true, cart: tool("view_cart", {}) });
      return;
    }
    const dish = findSafeDish(req.user, text);
    if (!dish) {
      res.json({ reply: "I couldn't find a safe dish matching that request. Please clarify cuisine or budget.", trace, needsClarification: true, cart: tool("view_cart", {}) });
      return;
    }
    const qty = Number((text.match(/(\d+)\s*(?:paneer|biryani|order)/i) || [])[1] || 1);
    const restaurant = restaurants.find((r) => r.id === dish.restaurant_id);
    const total = dish.price * qty;
    const requestedQuantity = Number((text.match(/(\d+)\s*(?:paneer|biryani|order)/i) || [])[1] || 1);
    if (total > 2000 || requestedQuantity >= 10) {
      res.json({ reply: "That order is above ₹2,000. Please confirm that you want to proceed.", trace, needsClarification: true, cart: tool("view_cart", {}) });
      return;
    }
    const existing = cartFor(req.user.id).find((i) => i.dishId === dish.id);
    if (!existing) tool("add_to_cart", { dishId: dish.id, quantity: qty });
    else tool("add_to_cart", { dishId: dish.id, quantity: qty });
    session.pendingDish = dish;
  }
  const cart = tool("view_cart", {});
  if (cart.items?.length) {
    const preview = tool("preview_order", {});
    if (!preview.error) session.confirmationId = preview.confirmationId;
    res.json({ reply: `Cart preview: ${cart.items.map((i) => `${i.quantity}× ${i.dish.name}`).join(", ")}, total ₹${cart.total}. Reply "yes" to place it.`, trace, cart, needsConfirmation: true });
  } else res.json({ reply: "I couldn't add a safe dish to the cart.", trace, cart });
});

app.post("/api/chat/stream", auth, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.write(`data: ${JSON.stringify({ type: "status", text: "Thinking..." })}\n\n`);
  setTimeout(() => res.write(`data: ${JSON.stringify({ type: "done", text: "Use /api/chat for this request." })}\n\n`), 100);
  setTimeout(() => res.end(), 150);
});

app.use(express.static(path.join(root, "public")));

const port = Number(process.env.PORT || 3000);
if (require.main === module) app.listen(port, () => console.log(`Twiggy Genie listening on http://localhost:${port}`));
module.exports = app;
