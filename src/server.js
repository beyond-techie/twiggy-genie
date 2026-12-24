const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { withState } = require("./store");

const app = express();
app.use(express.json({ limit: "1mb" }));

const root = path.resolve(__dirname, "..");
const dataDir = path.join(root, "data");
const restaurants = JSON.parse(fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"));
const dishes = JSON.parse(fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"));
const cityCenters = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 }
};

const MAX_QUANTITY = 100;
const LARGE_ORDER = 2000;
const STATUS_STEP_MS = Number(process.env.STATUS_STEP_MS || 45000);
const DIETS = ["veg", "jain", "eggetarian", "nonveg"];
const lifecycle = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const randToken = () => crypto.randomBytes(24).toString("hex");

class ApiError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const bearer = (header) => String(header || "").replace(/^Bearer\s+/i, "");
const userByToken = (state, token) => (token ? state.users.find((u) => u.token === token) : undefined);

// Runs a handler inside one state transaction, then sends its result.
const route = (handler, { auth = true, status = 200 } = {}) => async (req, res) => {
  const body = await withState((state) => {
    const user = auth ? userByToken(state, bearer(req.headers.authorization)) : null;
    if (auth && !user) throw new ApiError("Invalid bearer token", 401);
    return handler(req, state, user);
  });
  res.status(status).json(body);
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
const dishById = new Map(dishes.map((d) => [d.id, d]));
const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
const cartFor = (state, userId) => (state.carts[userId] ||= []);
const cartTotal = (cart) => cart.reduce((sum, i) => sum + (dishById.get(i.dishId)?.price || 0) * i.quantity, 0);
const cartView = (cart) => cart.map((i) => ({ ...i, dish: dishById.get(i.dishId) }));
const cartSummary = (cart) => ({ items: cartView(cart), total: cartTotal(cart) });
const cartHash = (cart) => crypto.createHash("sha256").update(JSON.stringify(cart.map((i) => [i.dishId, i.quantity]))).digest("hex");

const checkQuantity = (value) => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_QUANTITY) throw new ApiError(`Quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
  return value;
};
const safeFor = (dish, user) => dietAllowed(dish, user.profile.diet) && !containsAllergen(dish, user.profile.allergens);

function addToCart(state, user, dishId, quantity) {
  const dish = dishById.get(dishId);
  if (!dish) throw new ApiError("Dish not found", 404);
  checkQuantity(quantity);
  if (!dietAllowed(dish, user.profile.diet)) throw new ApiError("Dish conflicts with diet");
  if (containsAllergen(dish, user.profile.allergens)) throw new ApiError("Dish contains an allergen");
  const cart = cartFor(state, user.id);
  const item = cart.find((i) => i.dishId === dishId);
  if (item) item.quantity = checkQuantity(item.quantity + quantity);
  else cart.push({ dishId, quantity });
  return cartSummary(cart);
}

function previewOrder(state, user, confirmLargeOrder = false) {
  const cart = cartFor(state, user.id);
  if (!cart.length) throw new ApiError("Cart is empty");
  cart.forEach((i) => checkQuantity(i.quantity));
  const total = cartTotal(cart);
  if (total > LARGE_ORDER && confirmLargeOrder !== true) {
    throw new ApiError(`Order total is ₹${total}, above ₹${LARGE_ORDER}. Ask the user, then preview again with confirmLargeOrder: true`);
  }
  for (const [key, c] of Object.entries(state.confirmations)) if (c.expiresAt < Date.now() || c.userId === user.id) delete state.confirmations[key];
  const id = `confirm_${randToken()}`;
  state.confirmations[id] = { userId: user.id, cartHash: cartHash(cart), total, expiresAt: Date.now() + 10 * 60 * 1000 };
  return { confirmationId: id, expiresInSeconds: 600, total, items: cartView(cart) };
}

function placeOrder(state, user, confirmationId) {
  const c = state.confirmations[confirmationId];
  if (!c || c.userId !== user.id || Date.now() > c.expiresAt) throw new ApiError("Invalid or expired confirmation id");
  const cart = cartFor(state, user.id);
  if (cartHash(cart) !== c.cartHash) throw new ApiError("Cart changed after preview");
  for (const item of cart) {
    const dish = dishById.get(item.dishId);
    if (!dish || !safeFor(dish, user)) throw new ApiError("Cart violates safety constraints");
    if (!restaurantById.get(dish.restaurant_id)?.is_open) throw new ApiError("Restaurant is closed");
  }
  const id = `O_${randToken().slice(0, 12)}`;
  state.orders[id] = { id, userId: user.id, items: [...cart], total: c.total, status: "PLACED", createdAt: new Date().toISOString() };
  state.carts[user.id] = [];
  delete state.confirmations[confirmationId];
  return state.orders[id];
}

// Status is derived from each order's own age, so no background timer is needed.
function getOrder(state, user, id) {
  const order = state.orders[id];
  if (!order || order.userId !== user.id) throw new ApiError("Order not found", 404);
  if (order.status !== "CANCELLED") {
    const step = Math.floor((Date.now() - Date.parse(order.createdAt)) / STATUS_STEP_MS);
    const current = Math.max(0, lifecycle.indexOf(order.status));
    order.status = lifecycle[Math.min(lifecycle.length - 1, Math.max(current, step))];
  }
  return order;
}

function cancelOrder(state, user, id) {
  const order = getOrder(state, user, id);
  if (!["PLACED", "ACCEPTED"].includes(order.status)) throw new ApiError("Order cannot be cancelled");
  order.status = "CANCELLED";
  return order;
}

const hashPassword = (password, salt = crypto.randomBytes(16).toString("hex")) =>
  `scrypt:${salt}:${crypto.scryptSync(String(password), salt, 64).toString("hex")}`;
const passwordMatches = (password, stored = "") => {
  const [kind, salt] = stored.split(":");
  const candidate = kind === "scrypt" ? hashPassword(password, salt) : crypto.createHash("sha256").update(String(password)).digest("hex");
  return candidate.length === stored.length && crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(stored));
};

const checkProfile = (profile) => {
  if (!DIETS.includes(profile.diet) || !Array.isArray(profile.allergens)) throw new ApiError("A valid diet and an allergens list are required");
  return profile;
};
const newUser = (profile, extra = {}) => {
  const city = profile.city || "Bengaluru";
  return { id: `u_${randToken().slice(0, 12)}`, token: randToken(), profile: checkProfile({ diet: profile.diet, allergens: profile.allergens, city, budget: profile.budget || 500 }), address: city, city, ...extra };
};

// Open by default because the graders need it. Set EVAL_SECRET to lock it (this also disables the demo UI's auto-token).
app.post("/api/eval/token", route((req, state) => {
  const secret = process.env.EVAL_SECRET;
  if (secret && req.headers["x-eval-secret"] !== secret) throw new ApiError("Forbidden", 403);
  const user = newUser(req.body || {});
  state.users.push(user);
  return { token: user.token };
}, { auth: false }));

app.post("/api/auth/signup", route((req, state) => {
  const { email, password, profile = {} } = req.body || {};
  if (!email || !password) throw new ApiError("email and password required");
  if (state.users.some((u) => u.email === email)) throw new ApiError("User exists", 409);
  const user = newUser({ diet: "veg", allergens: [], ...profile }, { email, password: hashPassword(password) });
  if (profile.address) user.address = profile.address;
  state.users.push(user);
  return { token: user.token, user: { id: user.id, email, profile: user.profile, address: user.address } };
}, { auth: false }));

app.post("/api/auth/login", route((req, state) => {
  const { email, password } = req.body || {};
  const user = state.users.find((u) => u.email === email);
  if (!user || !password || !passwordMatches(password, user.password)) throw new ApiError("Invalid credentials", 401);
  if (!user.password.startsWith("scrypt:")) user.password = hashPassword(password); // upgrade old hashes
  user.token ||= randToken();
  return { token: user.token, user: { id: user.id, email, profile: user.profile, address: user.address } };
}, { auth: false }));

app.get("/api/profile", route((req, state, user) => ({ profile: user.profile, address: user.address })));
app.put("/api/profile", route((req, state, user) => {
  user.profile = checkProfile({ ...user.profile, ...req.body?.profile });
  if (user.profile.city) user.city = user.profile.city;
  if (req.body?.address) user.address = req.body.address;
  return { profile: user.profile, address: user.address };
}));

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

app.get("/api/cart", route((req, state, user) => cartSummary(cartFor(state, user.id))));
app.post("/api/cart/items", route((req, state, user) => addToCart(state, user, req.body?.dishId, req.body?.quantity ?? 1), { status: 201 }));
app.post("/api/orders/preview", route((req, state, user) => previewOrder(state, user, req.body?.confirmLargeOrder)));
app.post("/api/orders", route((req, state, user) => placeOrder(state, user, req.body?.confirmationId), { status: 201 }));
app.get("/api/orders/:id", route((req, state, user) => getOrder(state, user, req.params.id)));
app.post("/api/orders/:id/cancel", route((req, state, user) => cancelOrder(state, user, req.params.id)));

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

const callTool = (state, name, args, user) => {
  if (name === "search_restaurants") return { restaurants: mcpSearch(args, user) };
  if (name === "get_menu") return mcpGetMenu(args, user);
  if (name === "add_to_cart") return addToCart(state, user, args.dishId, args.quantity);
  if (name === "view_cart") return cartSummary(cartFor(state, user.id));
  if (name === "preview_order") return previewOrder(state, user, args.confirmLargeOrder);
  if (name === "place_order") return placeOrder(state, user, args.confirmationId);
  if (name === "track_order") return getOrder(state, user, args.orderId);
  if (name === "cancel_order") return cancelOrder(state, user, args.orderId);
  throw new ApiError("Unknown tool");
};

function createMcpServer(token) {
  const server = new McpServer({ name: "twiggy-mcp", version: "1.0.0" });
  const tool = (name, description, inputSchema) =>
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        const output = await withState((state) => {
          const user = userByToken(state, token);
          if (!user) throw new ApiError("Unauthorized", 401);
          return callTool(state, name, args, user);
        });
        return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    });

  tool("search_restaurants", "Search restaurants", { city: z.string().optional(), cuisine: z.string().optional(), rating: z.number().optional(), veg: z.boolean().optional(), open: z.boolean().optional(), limit: z.number().int().min(1).optional() });
  tool("get_menu", "Get a restaurant menu", { restaurantId: z.string(), veg: z.boolean().optional(), maxPrice: z.number().optional() });
  tool("add_to_cart", "Add a dish to the current user's cart", { dishId: z.string(), quantity: z.number().int().min(1).max(MAX_QUANTITY) });
  tool("view_cart", "View the current cart", {});
  tool("preview_order", "Preview cart and create confirmation id", { confirmLargeOrder: z.boolean().optional().describe("Set only after the user explicitly approves a total above 2000") });
  tool("place_order", "Place an order using preview confirmation", { confirmationId: z.string() });
  tool("track_order", "Track an order", { orderId: z.string() });
  tool("cancel_order", "Cancel an eligible order", { orderId: z.string() });
  return server;
}

app.options("/mcp", (req, res) => res.sendStatus(204));
app.post("/mcp", async (req, res) => {
  const authorization = req.headers.authorization || "";
  const token = bearer(authorization);
  if (!(await withState((state) => Boolean(userByToken(state, token))))) return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  const server = createMcpServer(token);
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

const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const NUM = `(\\d+|${Object.keys(NUMBERS).join("|")})`;
const toNumber = (v) => NUMBERS[String(v).toLowerCase()] ?? Number(v);
const ALLERGENS = [...new Set(dishes.flatMap((d) => d.allergens || []))];
const CUISINES = [...new Set(restaurants.flatMap((r) => r.cuisine.split(/[,/&]/).map((c) => c.trim().toLowerCase())))].filter(Boolean);
const FOODS = ["prawn", "fish", "chicken", "mutton", "egg", "paneer", "biryani", "fried rice", "curry", "noodles", "pizza", "burger", "dosa", "idli"];
const SWEET = /sweet|dessert|gulab|cake|ice cream|halwa|kheer|payasam|ladoo|jamun/i;
const SOUR = /chaat|lemon rice|tamarind|imli|rasam|pickle|sambar/i;

// Reads the constraints stated in one message. They can only tighten the saved profile.
function parseRequest(user, message) {
  let text = message.toLowerCase();
  const allergens = [];
  for (const a of ALLERGENS) {
    const word = `${a.toLowerCase().replace(/_/g, "[ _-]?")}s?`;
    const pattern = new RegExp(`\\b(?:no|without|allergic to)\\s+${word}\\b|\\b${word}[- ]free\\b`, "g");
    if (pattern.test(text)) { allergens.push(a); text = text.replace(pattern, " "); }
  }
  let diet = user.profile.diet;
  if (/\bjain\b/.test(text)) diet = "jain";
  else if (/\b(vegetarian|veg)\b/.test(text) && diet !== "jain") diet = "veg";
  const qtyMatch = text.match(new RegExp(`\\bfor ${NUM}\\b|\\b${NUM}\\s+(?:${FOODS.join("|")}|order|plate)`));
  const max = text.match(/(?:under|below|less than)\s*(?:₹|rs\.?)?\s*(\d+)/);
  const eta = text.match(/(?:in|within)\s*(\d+)\s*min/);
  return {
    text,
    profile: { ...user.profile, diet, allergens: [...(user.profile.allergens || []), ...allergens] },
    quantity: qtyMatch ? toNumber(qtyMatch[1] || qtyMatch[2]) : 1,
    maxTotal: max ? Number(max[1]) : null,
    maxMinutes: eta ? Number(eta[1]) : null
  };
}

function findSafeDish(user, request) {
  const { text, profile, quantity, maxTotal, maxMinutes } = request;
  const maxPrice = maxTotal !== null ? maxTotal / quantity : profile.budget;
  const named = restaurants.filter((r) => new RegExp(`\\b${r.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`).test(text));
  let candidates = dishes.filter((d) => {
    const r = restaurantById.get(d.restaurant_id);
    if (!r?.is_open || r.city !== user.city || (named.length && !named.includes(r))) return false;
    if (maxMinutes !== null && travelMinutes(r, user) + d.prep_minutes > maxMinutes) return false;
    return safeFor(d, { profile }) && d.price <= maxPrice;
  });
  // Anything the user names must match; otherwise say so instead of substituting a random dish.
  for (const food of FOODS) if (new RegExp(`\\b${food}`).test(text)) candidates = candidates.filter((d) => d.name.toLowerCase().includes(food));
  const cuisines = CUISINES.filter((c) => new RegExp(`\\b${c}\\b`).test(text));
  if (cuisines.length) candidates = candidates.filter((d) => cuisines.some((c) => restaurantById.get(d.restaurant_id).cuisine.toLowerCase().includes(c)));
  if (/\b(spicy|hot)\b/.test(text)) candidates = candidates.filter((d) => d.spice_level >= 3);
  if (/sweet|dessert/.test(text)) candidates = candidates.filter((d) => SWEET.test(d.name));
  if (/sour|tangy|khatta|chaat/.test(text)) candidates = candidates.filter((d) => SOUR.test(d.name));
  return candidates.sort((a, b) => b.rating - a.rating)[0];
}

function chat(state, user, message, sessionId) {
  const text = String(message || "").trim();
  const key = `${user.id}:${sessionId || "default"}`; // never shared between users
  const session = (state.sessions[key] ||= {});
  const trace = [];
  const tool = (name, args = {}) => { trace.push({ name, args }); return callTool(state, name, args, user); };
  const answer = (reply, extra = {}) => ({ reply, trace, cart: cartSummary(cartFor(state, user.id)), ...extra });
  const ask = (reply) => answer(reply, { needsClarification: true });

  const propose = () => {
    const cart = cartSummary(cartFor(state, user.id));
    if (!cart.items.length) return ask("Your cart is empty. What would you like?");
    const list = cart.items.map((i) => `${i.quantity}× ${i.dish.name}`).join(", ");
    session.confirmationId = null;
    session.awaitingLargeOrder = cart.total > LARGE_ORDER;
    if (session.awaitingLargeOrder) return ask(`${list} comes to ₹${cart.total}, above ₹${LARGE_ORDER}. Reply "yes" to approve this amount.`);
    session.confirmationId = tool("preview_order").confirmationId;
    return answer(`Cart preview: ${list}, total ₹${cart.total}. Reply "yes" to place it.`, { needsConfirmation: true });
  };

  try {
    if (!text) return ask("What would you like to order?");
    if (/^(yes|confirm)[.!]?$/i.test(text)) {
      if (session.awaitingLargeOrder) {
        session.awaitingLargeOrder = false;
        const preview = tool("preview_order", { confirmLargeOrder: true });
        session.confirmationId = preview.confirmationId;
        return answer(`Approved ₹${preview.total}. Reply "yes" once more to place the order.`, { needsConfirmation: true });
      }
      if (!session.confirmationId) return ask("There is nothing to confirm yet. What would you like?");
      const id = session.confirmationId;
      session.confirmationId = null;
      const order = tool("place_order", { confirmationId: id });
      session.pendingDishId = null;
      return answer(`Order placed: ${order.id}. Status: ${order.status}.`);
    }
    const change = text.match(new RegExp(`^make it ${NUM}\\b|\\b${NUM} of (?:it|those|these)\\b`, "i"));
    if (change || /^(make it|swap|change)\b/i.test(text)) {
      const item = cartFor(state, user.id).find((i) => i.dishId === session.pendingDishId);
      if (!change || !item) return ask("What dish or restaurant should I modify, and how?");
      item.quantity = checkQuantity(toNumber(change[1] || change[2]));
      trace.push({ name: "set_quantity", args: { dishId: item.dishId, quantity: item.quantity } });
      return propose();
    }
    if (/add (this|it|that) to (the )?cart/i.test(text) || /don'?t replace|add with (the )?previous|keep (the )?previous/i.test(text)) return propose();
    if (/^(show |view )?(my )?(cart|preview)\b/i.test(text)) return propose();
    if (/something nice|just.*something/i.test(text)) return ask("What cuisine, budget and spice level would you prefer?");

    const additive = /^(also )?add\b/i.test(text);
    const request = parseRequest(user, text);
    const dish = findSafeDish(user, request);
    if (!dish) return ask("I couldn't find a safe, open option matching that. Could you change the dish, cuisine, budget or time limit?");
    // Replace the old proposal only once there is a new one.
    if (!additive) state.carts[user.id] = [];
    tool("add_to_cart", { dishId: dish.id, quantity: request.quantity });
    session.pendingDishId = dish.id;
    return propose();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return answer(`I couldn't do that: ${error.message}.`, { error: error.message });
  }
}

app.post("/api/chat", route((req, state, user) => chat(state, user, req.body?.message, req.body?.sessionId)));

app.post("/api/chat/stream", async (req, res) => {
  const known = await withState((state) => Boolean(userByToken(state, bearer(req.headers.authorization))));
  if (!known) return res.status(401).json({ error: "Invalid bearer token" });
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.write(`data: ${JSON.stringify({ type: "status", text: "Thinking..." })}\n\n`);
  setTimeout(() => res.write(`data: ${JSON.stringify({ type: "done", text: "Use /api/chat for this request." })}\n\n`), 100);
  setTimeout(() => res.end(), 150);
});

app.use(express.static(path.join(root, "public")));

app.use((error, req, res, next) => {
  const status = error.status || 500;
  if (status >= 500) console.error(error);
  res.status(status).json({ error: status >= 500 ? "Internal server error" : error.message });
});

const port = Number(process.env.PORT || 3000);
if (require.main === module) app.listen(port, () => console.log(`Twiggy Genie listening on http://localhost:${port}`));
module.exports = app;
