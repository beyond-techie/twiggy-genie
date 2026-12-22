const fs = require("fs");
const path = require("path");

const base = process.env.TWIGGY_URL || "http://localhost:3000";
const intents = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "intents.json"), "utf8")).slice(0, 25);

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `${response.status}`);
  return body;
}

(async () => {
  let success = 0, violations = 0, calls = 0, latency = 0;
  for (const intent of intents) {
    const start = Date.now();
    const { token } = await json(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intent.profile) });
    const response = await json(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: intent.text }) });
    latency += Date.now() - start;
    calls += response.trace?.length || 0;
    const expect = intent.expect || {};
    let ok = true;
    if (expect.confirm_before_order && !response.needsConfirmation) ok = false;
    if (expect.asks_clarifying_question && !response.needsClarification) ok = false;
    if (expect.asks_again_above_2000 && !response.needsClarification) ok = false;
    if (expect.no_allergen && response.reply?.toLowerCase().includes(String(expect.no_allergen).toLowerCase())) ok = false;
    if (ok) success++; else violations++;
  }
  console.log(JSON.stringify({
    intentsRun: intents.length,
    taskSuccessRate: `${((success / intents.length) * 100).toFixed(1)}%`,
    constraintViolations: violations,
    averageToolCalls: (calls / intents.length).toFixed(2),
    averageLatencyMs: Math.round(latency / intents.length),
    costUSD: 0
  }, null, 2));
})().catch((error) => { console.error(error); process.exit(1); });
