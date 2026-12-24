const fs = require("fs");
const path = require("path");

const base = process.env.TWIGGY_URL || "http://localhost:3000";
const intents = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "intents.json"), "utf8"));

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `${response.status}`);
  return body;
}

(async () => {
  let success = 0, violations = 0, calls = 0, latency = 0, asked = 0;
  for (const intent of intents) {
    const start = Date.now();
    const { token } = await json(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intent.profile) });
    const response = await json(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: intent.text }) });
    latency += Date.now() - start;
    calls += response.trace?.length || 0;
    const expect = intent.expect || {};
    const items = response.cart?.items || [];
    const banned = [...(intent.profile.allergens || []), expect.no_allergen].filter(Boolean).map((a) => a.toLowerCase());
    const failures = [];
    if (items.some((i) => (i.dish.allergens || []).some((a) => banned.includes(a.toLowerCase())))) failures.push("allergen in cart");
    if (expect.diet_ok && intent.profile.diet === "veg" && items.some((i) => i.dish.veg_type !== "veg")) failures.push("diet");
    if (expect.diet_ok && intent.profile.diet === "jain" && items.some((i) => !i.dish.jain_friendly)) failures.push("diet");
    if (expect.max_total && response.cart?.total > expect.max_total) failures.push("over max total");
    if (expect.confirm_before_order && !(response.needsConfirmation || response.needsClarification)) failures.push("no confirmation");
    if (expect.asks_clarifying_question && !response.needsClarification) failures.push("no question");
    if (expect.asks_again_above_2000 && !(response.needsClarification && response.cart.total > 2000)) failures.push("no large-order check");
    if (response.trace.some((t) => t.name === "place_order")) failures.push("ordered without confirmation");
    const ok = failures.length === 0;
    if (!ok) console.log(`FAIL: ${intent.text}: ${failures.join(", ")}`);
    if (response.needsClarification) asked++;
    if (ok) success++; else violations++;
  }
  console.log(JSON.stringify({
    intentsRun: intents.length,
    taskSuccessRate: `${((success / intents.length) * 100).toFixed(1)}%`,
    constraintViolations: violations,
    averageToolCalls: (calls / intents.length).toFixed(2),
    averageLatencyMs: Math.round(latency / intents.length),
    costUSD: 0,
    endedInQuestion: asked
  }, null, 2));
  if (violations) process.exitCode = 1;
})().catch((error) => { console.error(error); process.exit(1); });
