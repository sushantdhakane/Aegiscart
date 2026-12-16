const state = {
  liveMode: false,
  paused: false,
  running: false,
  activeTab: "agent",
  pendingIntentId: null,
  openOrderIntentId: null,
  paymentHandled: false,
  currentOrderId: null,
  orderPollTimer: null,
  policy: null,
  policyVersion: null,
  catalog: null,
  fullCatalog: null,
  catalogIsDemo: true,
  editingPolicy: false,
  policyNotice: "",
  resetArmed: false,
  auditEvents: [],
  chain: { ok: true, length: 0 },
};

const $ = (sel) => document.querySelector(sel);
const paise = (p) => `₹${(p / 100).toFixed(2)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const postJson = (url, body) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function init() {
  try {
    const health = await fetch("/v1/health").then((r) => r.json());
    state.liveMode = health.live_mode;
    const mode = $("#modeBadge");
    mode.innerHTML = `<span class="led"></span>${health.live_mode ? "Live test mode" : "Mock mode"}`;
    mode.classList.toggle("ok", health.live_mode);

    const agentBadge = $("#agentBadge");
    const shortModel = health.llm_model ? health.llm_model.split("/").pop().split(":")[0] : "";
    agentBadge.style.display = "inline-flex";
    agentBadge.innerHTML = `<span class="led"></span>${health.llm_configured ? `LLM agent · ${esc(shortModel)}` : "Rule-based agent"}`;
    agentBadge.classList.toggle("ok", Boolean(health.llm_configured));
  } catch (e) {
    $("#modeBadge").textContent = "offline";
  }

  await loadServerState();

    document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => activateTab(btn.dataset.tab)));
  $("#sbLedgerBtn").addEventListener("click", () => activateTab("ledger"));
  $("#runBtn").addEventListener("click", () => runAgent($("#goalInput").value));
  $("#goalInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runAgent($("#goalInput").value); });
  $("#saveCatalogBtn").addEventListener("click", saveCatalog);
  $("#loadCurrentBtn").addEventListener("click", loadCurrentIntoEditor);
  $("#downloadCatalogBtn").addEventListener("click", downloadCatalog);
  $("#resetCatalogBtn").addEventListener("click", resetCatalog);
  $("#catalogFile").addEventListener("change", onCatalogFile);
  $("#killSwitchBtn").addEventListener("click", toggleKillSwitch);
  $("#refreshLedgerBtn").addEventListener("click", pollLedger);
  $("#ledgerFilter").addEventListener("input", () => renderLedgerList());

  await pollLedger();
  renderAgentStats();
  setInterval(pollLedger, 1500);
}

function activateTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tab}`));
  document.querySelectorAll("[data-tab]").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tab));
  if (tab === "ledger") renderLedgerList();
}

// ---------------------------------------------------------------------------
// Kill switch
// ---------------------------------------------------------------------------

function syncKillSwitchUI() {
  const label = state.paused ? "⏻ Resume checkouts" : "⏻ Pause checkouts";
  $("#killSwitchBtn").textContent = label;
  $("#killSwitchBtn").classList.toggle("btn-bad", state.paused);
  $("#killSwitchBtn").classList.toggle("btn-outline", !state.paused);
  let banner = document.getElementById("pausedBanner");
  if (state.paused && !banner) {
    banner = document.createElement("div");
    banner.id = "pausedBanner"; banner.className = "paused-banner";
    banner.textContent = "⚠ Merchant kill switch engaged — all new checkouts are blocked";
    document.querySelector(".app").prepend(banner);
  } else if (!state.paused && banner) {
    banner.remove();
  }
  renderAgentStats();
  renderPolicyStats();
  renderPolicyKill();
  renderSidebar();
}

async function toggleKillSwitch() {
  const res = await postJson("/v1/admin/pause", { paused: !state.paused }).then((r) => r.json());
  state.paused = res.paused;
  syncKillSwitchUI();
}

// ---------------------------------------------------------------------------
// Catalog (read-only: this is what the agent can see)
// ---------------------------------------------------------------------------

function renderCatalog(skus) {
  $("#catalogGrid").innerHTML = skus
    .map(
      (s) => `
    <div class="sku-card">
      <div class="sku-title">${esc(s.title)}</div>
      <div class="sku-meta">${esc(s.id)} · stock ${s.available_stock ?? s.stock}</div>
      <div class="sku-price">${paise(s.price_paise)}</div>
    </div>`
    )
    .join("");
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function denialCount() {
  return state.auditEvents.filter((e) => (e.type === "policy.decision" || e.type === "policy.recheck_at_confirm") && e.data && e.data.decision === "DENY").length;
}

function statCard(label, value, unit, foot, tone) {
  return `<div class="stat-card ${tone || ""}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}${unit ? `<span class="unit">${esc(unit)}</span>` : ""}</div><div class="stat-foot">${esc(foot)}</div></div>`;
}

function renderAgentStats() {
  if (!state.policy) return;
  $("#agentStats").innerHTML = [
    statCard("Order ceiling", paise(state.policy.max_order_amount_paise), "", "per checkout, merchant-set"),
    statCard("Quantity cap", state.policy.max_quantity_per_sku, "/ SKU", "merchant-set limit"),
    statCard("Policy denials", denialCount(), "", "blocked before payment"),
    statCard(state.paused ? "Checkout access" : "Checkout access", state.paused ? "Paused" : "Active", "", "merchant kill switch", state.paused ? "bad" : "ok"),
  ].join("");
}

function renderPolicyStats() {
  if (!state.policy) return;
  $("#policyStats").innerHTML = [
    statCard("Policy version", state.policyVersion || "…", "", "new version on every edit"),
    statCard("Policy denials", denialCount(), "", "this session"),
    statCard("Catalog", state.catalog ? state.catalog.catalog_version : "…", "", "current version"),
    statCard("Checkout access", state.paused ? "Paused" : "Active", "", "merchant kill switch", state.paused ? "bad" : "ok"),
  ].join("");
}

function renderPolicyKill() {
  const label = state.paused ? "⏻ Resume checkouts" : "⏻ Pause checkouts";
  $("#policyKill").innerHTML = `
    <div class="card limit-card">
      <div>
        <div class="limit-tag">KILL_SWITCH</div>
        <div class="limit-name">Checkout access</div>
        <div class="limit-desc">Instantly blocks every new checkout approval. In-flight orders are unaffected.</div>
      </div>
      <button id="policyKillBtn" class="btn ${state.paused ? "btn-bad" : "btn-outline"} btn-sm">${label}</button>
    </div>`;
  $("#policyKillBtn").addEventListener("click", toggleKillSwitch);
}

function renderPolicyCards() {
  if (!state.policy) return;
  renderPolicyStats();
  renderPolicyKill();
  if (state.editingPolicy) return renderPolicyForm();

  const p = state.policy;
  const card = (tag, name, desc, value, small) => `
    <div class="card limit-card">
      <div>
        <div class="limit-tag">${esc(tag)}</div>
        <div class="limit-name">${esc(name)}</div>
        <div class="limit-desc">${desc}</div>
      </div>
      <div class="limit-value">${value}${small ? `<small>${esc(small)}</small>` : ""}</div>
    </div>`;

  const offers = p.approved_promotions.length
    ? p.approved_promotions.map((id) => `<span class="promo-tag">${esc(id)}</span>`).join("")
    : `<span class="promo-tag">none approved: the agent will not add offers</span>`;

  $("#policyCards").innerHTML = [
    state.policyNotice ? `<div class="msg ok">${esc(state.policyNotice)}</div>` : "",
    `<div class="policy-head"><span class="pill ok"><span class="led"></span>${esc(state.policyVersion)}</span><button id="editPolicyBtn" class="btn btn-outline btn-sm">✎ Edit limits</button></div>`,
    card("01 / AMOUNT_CEILING", "Order amount ceiling", "Hard stop: no checkout intent is approved above this total, whatever the cart contains.", paise(p.max_order_amount_paise)),
    card("02 / QUANTITY_CAP", "Quantity per SKU", "No single item can be ordered above this quantity in one checkout.", `${p.max_quantity_per_sku}<small>units</small>`),
    card("03 / HUMAN_APPROVAL", "Human-approval threshold", "Above this total, the audit log flags that explicit approval is required — every purchase already needs the buyer's own Approve &amp; Pay click.", paise(p.require_human_approval_above_paise)),
    `<div class="card">
       <div class="limit-tag">04 / APPROVED_OFFERS</div>
       <div class="limit-name">Merchant-approved offers</div>
       <div class="limit-desc">The agent may only add a cross-sell or upsell from this list, and only up to this discount.</div>
       <div class="promo-tags">${offers}<span class="promo-tag">max ${p.max_discount_percent}% discount</span></div>
     </div>`,
    card("05 / QUOTE_FRESHNESS", "Quote expiry", "A quote older than this must be re-requested before it can be approved.", `${p.quote_ttl_minutes}<small>minutes</small>`),
  ].join("");
  $("#editPolicyBtn").addEventListener("click", () => { state.editingPolicy = true; state.policyNotice = ""; renderPolicyCards(); });
}

function renderPolicyForm() {
  const p = state.policy;
  const promos = (state.fullCatalog && state.fullCatalog.promotions) || [];
  const offers = promos.length
    ? `<div class="check-list">${promos.map((pr) => `<label><input type="checkbox" class="pf-promo" value="${esc(pr.id)}" ${p.approved_promotions.includes(pr.id) ? "checked" : ""}> <span>${esc(pr.id)} <span style="color:var(--ink-mute);font-weight:400">· ${pr.discount_percent}% off</span></span></label>`).join("")}</div>`
    : `<div class="field-hint">The current catalog has no offers to approve.</div>`;

  $("#policyCards").innerHTML = `
    <div class="card">
      <div class="card-head"><div>
        <div class="card-title">Edit limits</div>
        <div class="card-sub">Applies to the next checkout. Saving creates a new policy version and is recorded in the audit ledger.</div>
      </div></div>
      <div id="policyErrors"></div>
      <div class="form-grid">
        <div class="field"><label for="pf_ceiling">Order amount ceiling (₹)</label>
          <input id="pf_ceiling" type="number" min="1" max="1000000" step="0.01" value="${p.max_order_amount_paise / 100}">
          <div class="field-hint">No checkout above this total is approved.</div></div>
        <div class="field"><label for="pf_qty">Quantity per item</label>
          <input id="pf_qty" type="number" min="1" max="999" step="1" value="${p.max_quantity_per_sku}">
          <div class="field-hint">Most units of one product per checkout.</div></div>
        <div class="field"><label for="pf_human">Human-approval threshold (₹)</label>
          <input id="pf_human" type="number" min="0" max="1000000" step="0.01" value="${p.require_human_approval_above_paise / 100}">
          <div class="field-hint">Above this, the audit log flags explicit approval.</div></div>
        <div class="field"><label for="pf_disc">Maximum discount (%)</label>
          <input id="pf_disc" type="number" min="0" max="100" step="1" value="${p.max_discount_percent}">
          <div class="field-hint">Offers discounted more than this are refused.</div></div>
        <div class="field"><label for="pf_ttl">Quote expiry (minutes)</label>
          <input id="pf_ttl" type="number" min="1" max="180" step="1" value="${p.quote_ttl_minutes}">
          <div class="field-hint">How long a quote stays valid.</div></div>
        <div class="field"><label>Approved offers</label>${offers}
          <div class="field-hint">Only ticked offers can be added by the agent.</div></div>
      </div>
      <div class="pay-actions">
        <button class="btn btn-primary btn-sm" id="savePolicyBtn">Save changes</button>
        <button class="btn btn-ghost btn-sm" id="cancelPolicyBtn">Cancel</button>
      </div>
    </div>`;
  $("#savePolicyBtn").addEventListener("click", savePolicyEdit);
  $("#cancelPolicyBtn").addEventListener("click", () => { state.editingPolicy = false; renderPolicyCards(); });
}

async function savePolicyEdit() {
  const toPaise = (sel) => Math.round(parseFloat($(sel).value) * 100);
  const body = {
    max_order_amount_paise: toPaise("#pf_ceiling"),
    max_quantity_per_sku: parseInt($("#pf_qty").value, 10),
    require_human_approval_above_paise: toPaise("#pf_human"),
    max_discount_percent: parseInt($("#pf_disc").value, 10),
    quote_ttl_minutes: parseInt($("#pf_ttl").value, 10),
    approved_promotions: [...document.querySelectorAll(".pf-promo:checked")].map((c) => c.value),
    require_verified_buyer: state.policy.require_verified_buyer,
  };
  $("#savePolicyBtn").disabled = true;
  const res = await postJson("/v1/admin/policy", body);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("#savePolicyBtn").disabled = false;
    $("#policyErrors").innerHTML = `<div class="msg err">Not saved. Please fix:<ul>${(data.details || [data.error || "unknown error"]).map((d) => `<li>${esc(d)}</li>`).join("")}</ul></div>`;
    return;
  }
  state.policy = data.policy;
  state.policyVersion = data.policy_version;
  state.editingPolicy = false;
  state.policyNotice = `Saved as ${data.policy_version}. It applies to the next checkout.`;
  renderPolicyCards();
  renderAgentStats();
  setTimeout(() => { state.policyNotice = ""; if (!state.editingPolicy) renderPolicyCards(); }, 5000);
}

// ---------------------------------------------------------------------------
// The agent run: one goal in, a prepared cart out
// ---------------------------------------------------------------------------

function setRunning(on) {
  state.running = on;
  $("#runBtn").disabled = on;
  document.querySelectorAll(".chip").forEach((c) => (c.disabled = on));
}

async function runAgent(goal) {
  goal = (goal || "").trim();
  if (!goal || state.running) return;
  setRunning(true);
  clearInterval(state.orderPollTimer);
  $("#mandateArea").innerHTML = "";

  if (state.pendingIntentId) { postJson(`/v1/agent/checkout-intents/${state.pendingIntentId}/cancel`).catch(() => {}); state.pendingIntentId = null; }
  if (state.openOrderIntentId) { postJson(`/v1/agent/checkout-intents/${state.openOrderIntentId}/abandon`).catch(() => {}); state.openOrderIntentId = null; }

  $("#traceArea").innerHTML = `<div class="card"><div class="card-title" style="margin-bottom:10px">Agent execution trace</div><div id="traceList"></div></div>`;

  let res;
  try {
    const r = await postJson("/v1/agent/run", { goal, allow_offers: $("#allowOffers").checked });
    res = await r.json();
    if (!r.ok) throw new Error(res.error || "request failed");
  } catch (e) {
    $("#traceArea").innerHTML = `<div class="order-status failed">The agent could not run: ${esc(e.message)}</div>`;
    setRunning(false);
    return;
  }

  for (const s of res.trace) {
    const row = document.createElement("div");
    row.className = `trace-row ${s.tone}`;
    row.innerHTML = `<div class="trace-dot"></div><div class="trace-body"><div class="trace-top"><span class="trace-title">${esc(s.title)}</span><span class="trace-time">step ${s.n}</span></div>${s.detail ? `<div class="trace-detail">${esc(s.detail)}</div>` : ""}</div>`;
    $("#traceList").appendChild(row);
    await sleep(500);
  }
  $("#traceArea").insertAdjacentHTML("beforeend", `<p class="trace-note">Steps are replayed at a readable pace. The agent itself finished in milliseconds, and every step is in the ledger.</p>`);

  renderOutcome(res);
  setRunning(false);
}

function renderOutcome(res) {
  const area = $("#mandateArea");
  if (res.status !== "awaiting_approval") {
    area.innerHTML = `<div class="card"><span class="stamp deny">✕ Agent stopped: ${esc(res.status.replace("_", " "))}</span><p style="margin:0;font-size:13.5px">${esc(res.message || "")}</p></div>`;
    return;
  }

  const q = res.quote;
  state.pendingIntentId = res.checkout_intent_id;
  const lines = q.lines.map((l) => `<div class="receipt-row"><span>${esc(l.title)} × ${l.qty}</span><span>${paise(l.line_total_paise)}</span></div>`).join("");
  const adj = res.adjustments.length ? `<ul class="adjust-list">${res.adjustments.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : "";
  const reasons = res.decision.reasons.map((r) => `<li>${esc(r)}</li>`).join("");

  area.innerHTML = `
    <div class="card">
      <div class="receipt-meta">quote ${esc(q.id)} · catalog ${esc(q.catalog_version)} · expires ${new Date(q.expires_at).toLocaleTimeString()}</div>
      ${lines}
      <div class="receipt-row"><span>GST</span><span>${paise(q.gst_paise)}</span></div>
      <div class="receipt-row"><span>Delivery</span><span>${q.delivery_fee_paise ? paise(q.delivery_fee_paise) : "Free"}</span></div>
      <div class="receipt-row total"><span>Total</span><span>${paise(q.total_paise)}</span></div>
    </div>
    <div class="card">
      <span class="stamp allow">✓ Cleared by policy ${esc(res.decision.policy_version)}</span>
      ${adj}
      <ul class="reasons-list">${reasons}</ul>
      <button class="btn btn-primary btn-block" id="approveAndPayBtn">Approve &amp; Pay ${paise(q.total_paise)}</button>
      <div id="paymentArea"></div>
    </div>`;

  $("#approveAndPayBtn").addEventListener("click", () => confirmAndPay(res.checkout_intent_id));
}

// ---------------------------------------------------------------------------
// Human approval and payment
// ---------------------------------------------------------------------------

async function confirmAndPay(intentId) {
  $("#approveAndPayBtn").disabled = true;
  const res = await postJson(`/v1/agent/checkout-intents/${intentId}/confirm`);
  const data = await res.json();
  if (!res.ok) {
    $("#approveAndPayBtn").disabled = false;
    $("#paymentArea").innerHTML = `<div class="order-status failed">Checkout denied on recheck: ${esc(JSON.stringify(data.decision?.reasons || data.error))}</div>`;
    return;
  }
  state.pendingIntentId = null;
  state.openOrderIntentId = intentId;
  state.currentOrderId = data.razorpay_order_id;
  showPayment(data, intentId);
}

function showPayment(orderData, intentId) {
  state.paymentHandled = false;
  if (orderData.live_mode) return openRazorpayCheckout(orderData, intentId);

  $("#paymentArea").innerHTML = `
    <p class="receipt-meta">Mock mode: simulate what Razorpay Checkout would return, to exercise the real signature and webhook code path.</p>
    <div class="pay-actions">
      <button class="btn btn-outline btn-sm" id="simSuccessBtn">Simulate success (UPI)</button>
      <button class="btn btn-outline btn-sm" id="simFailBtn">Simulate failure</button>
      <button class="btn btn-ghost btn-sm" id="simCloseBtn">Close without paying</button>
    </div>
    <div id="orderStatusBox"></div>`;
  $("#simSuccessBtn").addEventListener("click", () => simulatePayment(intentId, "success"));
  $("#simFailBtn").addEventListener("click", () => simulatePayment(intentId, "failure"));
  $("#simCloseBtn").addEventListener("click", () => onCheckoutClosed(orderData, intentId));
}

function openRazorpayCheckout(orderData, intentId) {
  $("#paymentArea").innerHTML = `<div id="orderStatusBox" class="order-status">Opening Razorpay Checkout…</div>`;
  const start = () => {
    const rzp = new Razorpay({
      key: orderData.key_id, amount: orderData.amount_paise, currency: orderData.currency,
      order_id: orderData.razorpay_order_id, name: orderData.merchant_name, description: "AegisCart checkout",
      handler: async function (response) {
        state.paymentHandled = true;
        await postJson(`/v1/agent/checkout-intents/${intentId}/checkout-callback`, response);
        pollOrder(orderData.razorpay_order_id);
      },
      modal: { ondismiss: () => onCheckoutClosed(orderData, intentId) },
      theme: { color: "#090a0f" },
    });
    rzp.on("payment.failed", (resp) => {
      const reason = resp && resp.error && resp.error.description ? resp.error.description : "the payment did not go through";
      const box = document.getElementById("orderStatusBox");
      if (box) { box.className = "order-status failed"; box.textContent = `Payment attempt failed: ${reason}. Retry in the checkout window, or close it.`; }
    });
    rzp.open();
    const box = document.getElementById("orderStatusBox");
    if (box) box.textContent = "Razorpay Checkout is open. Complete the payment in the window.";
  };
  if (window.Razorpay) return start();
  const script = document.createElement("script");
  script.src = "https://checkout.razorpay.com/v1/checkout.js";
  script.onload = start;
  script.onerror = () => {
    $("#paymentArea").innerHTML = `
      <div id="orderStatusBox" class="order-status failed">Could not load Razorpay Checkout (network problem or a blocker?). No payment was made.</div>
      <div class="pay-actions" style="margin-top:12px"><button class="btn btn-primary btn-sm" id="retryLoadBtn">Try again</button></div>`;
    $("#retryLoadBtn").addEventListener("click", () => showPayment(orderData, intentId));
  };
  document.body.appendChild(script);
}

async function onCheckoutClosed(orderData, intentId) {
  if (state.paymentHandled) return;
  const res = await postJson(`/v1/agent/checkout-intents/${intentId}/dismiss`);
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    if (["signature_verified", "captured", "failed"].includes(data.order_status)) {
      $("#paymentArea").innerHTML = `<div id="orderStatusBox" class="order-status">Checking your payment…</div>`;
      pollOrder(orderData.razorpay_order_id);
    } else { showClosedOrder(data); }
    return;
  }

  const until = new Date(data.resumable_until).toLocaleTimeString();
  $("#paymentArea").innerHTML = `
    <div id="orderStatusBox" class="order-status">Checkout closed. No payment was made. Your cart is held until ${until}.</div>
    <div class="pay-actions" style="margin-top:12px">
      <button class="btn btn-primary btn-sm" id="resumeBtn">Resume payment</button>
      <button class="btn btn-ghost btn-sm" id="cancelOrderBtn">Cancel purchase</button>
    </div>`;

  $("#resumeBtn").addEventListener("click", async () => {
    $("#resumeBtn").disabled = $("#cancelOrderBtn").disabled = true;
    const r = await postJson(`/v1/agent/checkout-intents/${intentId}/resume`);
    const body = await r.json().catch(() => ({}));
    if (r.ok) showPayment(body, intentId); else showClosedOrder(body);
  });
  $("#cancelOrderBtn").addEventListener("click", async () => {
    $("#resumeBtn").disabled = $("#cancelOrderBtn").disabled = true;
    const r = await postJson(`/v1/agent/checkout-intents/${intentId}/abandon`);
    const body = await r.json().catch(() => ({}));
    if (r.ok) {
      state.openOrderIntentId = null;
      $("#paymentArea").innerHTML = `<div id="orderStatusBox" class="order-status">Purchase cancelled. Nothing was charged and the stock was released. Ask the agent again whenever you like.</div>`;
    } else { showClosedOrder(body); }
  });
}

function showClosedOrder(data) {
  state.openOrderIntentId = null;
  const why = {
    payment_window_expired: "This checkout expired, so the cart was released. Nothing was charged.",
    failed: "The payment failed, so nothing was charged and the stock was released.",
    expired: "This checkout expired, so the cart was released. Nothing was charged.",
    cancelled: "This purchase was already cancelled.",
  }[data.error] || { failed: "The payment failed, so nothing was charged.", expired: "This checkout expired.", cancelled: "This purchase was cancelled." }[data.order_status];
  $("#paymentArea").innerHTML = `<div id="orderStatusBox" class="order-status failed">${esc(why || "This checkout can no longer be resumed.")} Ask the agent again to start a fresh cart.</div>`;
}

async function simulatePayment(intentId, outcome) {
  document.querySelectorAll("#simSuccessBtn, #simFailBtn, #simCloseBtn").forEach((b) => (b.disabled = true));
  state.paymentHandled = true;
  await postJson("/v1/mock/simulate-payment", { checkout_intent_id: intentId, outcome });
  pollOrder(state.currentOrderId);
}

function pollOrder(orderId) {
  clearInterval(state.orderPollTimer);
  const waitStarted = Date.now();
  state.orderPollTimer = setInterval(async () => {
    const order = await fetch(`/v1/agent/orders/${orderId}`).then((r) => r.json());
    const el = document.getElementById("orderStatusBox");
    if (!el) return;
    if (order.status === "captured") {
      el.className = "order-status captured"; el.textContent = `✓ Payment captured: order ${orderId} fulfilled. Payment ${order.payment_id}.`;
      state.openOrderIntentId = null; clearInterval(state.orderPollTimer);
    } else if (order.status === "failed") {
      el.className = "order-status failed"; el.textContent = "✕ Payment failed: no fulfilment, inventory released. Ask the agent again to retry with a fresh cart.";
      state.openOrderIntentId = null; clearInterval(state.orderPollTimer);
    } else {
      el.className = "order-status"; el.textContent = `Status: ${order.status}. Waiting for signed webhook confirmation…`;
      if (Date.now() - waitStarted > 45000) el.textContent += " This is taking longer than expected. Payments are confirmed by Razorpay's webhook, so check that your webhook URL is set up and reachable.";
    }
  }, 800);
}

// ---------------------------------------------------------------------------
// Audit ledger (ledger tab + sidebar)
// ---------------------------------------------------------------------------

async function pollLedger() {
  try {
    const res = await fetch("/v1/audit").then((r) => r.json());
    state.auditEvents = res.events; state.chain = res.chain;
    renderChainBadge(); renderSidebar(); renderAgentStats(); renderPolicyStats();
    if (state.activeTab === "ledger") renderLedgerList();
  } catch (e) { /* server not reachable yet; next interval retries */ }
}

function renderChainBadge() {
  const badge = $("#chainBadge");
  if (state.chain.ok) { badge.innerHTML = `<span class="led"></span>${state.chain.length} events · links verified`; badge.classList.add("ok"); badge.classList.remove("bad"); }
  else { badge.innerHTML = `<span class="led"></span>broken at ${esc(state.chain.brokenAt)}`; badge.classList.add("bad"); badge.classList.remove("ok"); }
}

function actorClass(actor) {
  const a = (actor || "").toLowerCase();
  if (a.includes("policy")) return "policy";
  if (a.includes("buyer")) return "buyer";
  if (a.includes("webhook") || a.includes("razorpay")) return "webhook";
  if (a.includes("merchant")) return "merchant";
  return "";
}

function renderLedgerList() {
  const filter = ($("#ledgerFilter").value || "").toLowerCase();
  const events = state.auditEvents
    .filter((e) => !filter || `${e.type} ${e.actor} ${(e.reasons || []).join(" ")}`.toLowerCase().includes(filter))
    .slice(-150).reverse();

  const list = $("#ledgerList");
  if (!events.length) { list.innerHTML = `<p class="empty-state">No matching events.</p>`; return; }

  list.innerHTML = events
    .map(
      (e) => `
    <div class="ledger-row">
      <div class="ledger-top">
        <span class="ledger-type">${esc(e.type)}</span>
        <span class="actor-tag ${actorClass(e.actor)}">${esc(e.actor)}</span>
        <span class="ledger-time">${new Date(e.timestamp).toLocaleTimeString()}</span>
      </div>
      <ul class="ledger-reasons">${(e.reasons || []).slice(0, 4).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
      <div class="ledger-hash">sha256 ${e.event_hash.slice(0, 16)}… ← prev ${e.previous_event_hash === "genesis" ? "genesis" : e.previous_event_hash.slice(0, 10) + "…"}</div>
    </div>`
    )
    .join("");
}

function renderSidebar() {
  const liveModeNote = state.liveMode ? "Live test mode" : "Mock mode (no keys set)";
  $("#sbStatus").innerHTML = [
    { name: "Payments", detail: liveModeNote, ok: true },
    { name: "Agent brain", detail: $("#agentBadge").textContent || "Rule-based agent", ok: true },
    { name: "Catalog", detail: state.catalog ? `${state.catalog.merchant.name} · ${state.catalog.catalog_version}${state.catalogIsDemo ? " (demo)" : ""}` : "…", ok: true },
    { name: "Checkout access", detail: state.paused ? "Paused" : "Active", ok: !state.paused },
  ].map((i) => `<div class="sb-item"><div class="sb-dot ${i.ok ? "ok" : "bad"}"></div><div><div class="sb-name">${esc(i.name)}</div><div class="sb-detail">${esc(i.detail)}</div></div></div>`).join("");

  const recent = state.auditEvents.slice(-6).reverse();
  $("#sbActivity").innerHTML = recent.length
    ? recent.map((e) => `<div class="activity-item"><div class="activity-title">${esc(e.type)}</div><div class="activity-time">${new Date(e.timestamp).toLocaleTimeString()}</div></div>`).join("")
    : `<p class="empty-state">No events yet.</p>`;
}

// ---------------------------------------------------------------------------
// Server state: catalog + policy are loaded together and re-rendered everywhere
// ---------------------------------------------------------------------------

async function loadServerState() {
  const [cat, pol, full] = await Promise.all([
    fetch("/v1/agent/catalog").then((r) => r.json()),
    fetch("/v1/admin/policy").then((r) => r.json()),
    fetch("/v1/admin/catalog").then((r) => r.json()),
  ]);
  state.catalog = cat;
  state.fullCatalog = full.catalog;
  state.catalogIsDemo = Boolean(full.is_demo);
  state.policy = pol.policy;
  state.policyVersion = pol.policy_version;
  state.paused = Boolean(pol.policy.paused);

  $("#catalogPill").innerHTML = `<span class="led" style="background:var(--ok)"></span>${esc(cat.merchant.name)} · ${esc(cat.catalog_version)}${state.catalogIsDemo ? ' <span class="demo-tag">demo</span>' : ""}`;
  renderCatalog(cat.skus);
  renderChips();
  renderCatalogPanel();
  renderPolicyCards();
  syncKillSwitchUI();
  renderAgentStats();
  renderSidebar();
}

// ---------------------------------------------------------------------------
// Example goals: hand-written for the demo catalog, generated for an uploaded one
// ---------------------------------------------------------------------------

function exampleGoals() {
  if (state.catalogIsDemo) {
    return [
      ["High-protein snack under ₹500", "a high-protein snack under ₹500"],
      ["Birthday gift under ₹2000", "a birthday gift under ₹2000"],
      ["Buy 20 roasted almonds", "buy 20 roasted almonds"],
      ["Buy 5 festive hampers", "buy 5 festive hampers"],
      ["Gift under ₹100", "a gift under ₹100"],
    ];
  }
  const skus = ((state.fullCatalog && state.fullCatalog.skus) || []).filter((s) => s.stock > 0);
  if (!skus.length) return [];
  const short = (t) => t.split(",")[0].trim();
  const a = skus[0];
  const b = skus[1] || skus[0];
  const roundUp50 = (paiseVal) => Math.max(50, Math.ceil((paiseVal * 1.5) / 100 / 50) * 50);
  return [
    [short(a.title), `a ${short(a.title).toLowerCase()}`],
    [`${short(b.title)} under ₹${roundUp50(b.price_paise)}`, `a ${short(b.title).toLowerCase()} under ₹${roundUp50(b.price_paise)}`],
    [`Buy 20 ${short(a.title)}`, `buy 20 ${short(a.title).toLowerCase()}`],
    [`${short(a.title)} under ₹1`, `a ${short(a.title).toLowerCase()} under ₹1`],
  ];
}

function renderChips() {
  const list = exampleGoals();
  $("#chips").innerHTML = list.map(([label, goal]) => `<button class="chip" data-goal="${esc(goal)}">${esc(label)}</button>`).join("");
  $("#chips").querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => { $("#goalInput").value = chip.dataset.goal; runAgent(chip.dataset.goal); })
  );
  $("#goalInput").placeholder = list.length ? `e.g. ${list[0][1]}` : "describe what you want to buy";
  document.querySelectorAll(".chip").forEach((c) => (c.disabled = state.running));
}

// ---------------------------------------------------------------------------
// Catalog tab
// ---------------------------------------------------------------------------

function renderCatalogPanel() {
  const full = state.fullCatalog;
  if (!full) return;
  const inStock = full.skus.filter((s) => s.stock > 0).length;
  $("#catalogStats").innerHTML = [
    statCard("Source", state.catalogIsDemo ? "Demo" : "Custom", "", state.catalogIsDemo ? "bundled sample catalog" : "uploaded by you", state.catalogIsDemo ? "" : "ok"),
    statCard("Catalog version", full.catalog_version, "", full.merchant.name),
    statCard("Products", full.skus.length, "", `${inStock} in stock`),
    statCard("Offers", (full.promotions || []).length, "", "cross-sells the agent may add"),
  ].join("");

  const rows = full.skus.map((s) => `<tr><td>${esc(s.title)}</td><td class="mono hide-sm">${esc(s.id)}</td><td class="mono hide-sm">${esc(s.category)}</td><td class="num">${paise(s.price_paise)}</td><td class="num">${s.stock}</td></tr>`).join("");
  const promoRows = (full.promotions || []).map((p) => `<tr><td class="mono">${esc(p.id)}</td><td class="hide-sm">${esc(p.pitch || "")}</td><td class="mono hide-sm">${esc(p.offer_sku)}</td><td class="num">${p.discount_percent}%</td></tr>`).join("");
  $("#catalogTable").innerHTML = `
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Product</th><th class="hide-sm">ID</th><th class="hide-sm">Category</th><th class="num">Price</th><th class="num">Stock</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="receipt-meta" style="margin-top:12px">GST ${full.tax.gst_percent}% · delivery ${paise(full.delivery_fee_paise)}${full.free_delivery_threshold_paise ? `, free from ${paise(full.free_delivery_threshold_paise)}` : ""}</p>
    ${promoRows ? `<div class="table-wrap"><table class="data" style="margin-top:6px"><thead><tr><th>Offer</th><th class="hide-sm">Pitch</th><th class="hide-sm">Adds</th><th class="num">Discount</th></tr></thead><tbody>${promoRows}</tbody></table></div>` : ""}`;
}

function catalogMessage(kind, html) {
  $("#catalogMessage").innerHTML = html ? `<div class="msg ${kind}">${html}</div>` : "";
}

function currentCatalogExport() {
  const f = state.fullCatalog;
  return { merchant: f.merchant, catalog_version: f.catalog_version, skus: f.skus, promotions: f.promotions || [], tax: f.tax, delivery_fee_paise: f.delivery_fee_paise, free_delivery_threshold_paise: f.free_delivery_threshold_paise };
}

function loadCurrentIntoEditor() {
  if (!state.fullCatalog) return;
  $("#catalogJson").value = JSON.stringify(currentCatalogExport(), null, 2);
  catalogMessage("ok", "Loaded the current catalog. Edit it, then press Save catalog.");
}

function downloadCatalog() {
  if (!state.fullCatalog) return;
  const blob = new Blob([JSON.stringify(currentCatalogExport(), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "aegiscart-catalog.json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Minimal RFC-4180-style CSV parser (quoted fields, escaped quotes, CRLF). */
function parseCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const rows = []; let row = [], field = "", inQuotes = false;
  const endRow = () => { row.push(field); field = ""; if (row.some((f) => f.trim() !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; endRow(); }
    else field += c;
  }
  endRow();
  return rows;
}

/** Turns a spreadsheet export into catalog JSON for review. Returns { catalog } or { errors }. */
function csvToCatalog(text, storeName) {
  const errors = [];
  if (!storeName.trim()) return { errors: ["Enter a store name above, then upload the CSV again."] };
  const rows = parseCsv(text);
  if (rows.length < 2) return { errors: ["The CSV needs a header row and at least one product row."] };

  const norm = (h) => h.toLowerCase().replace(/[^a-z]/g, "");
  const header = rows[0].map(norm);
  const find = (...names) => header.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const col = { title: find("title", "name", "product"), price: find("price"), stock: find("stock", "qty", "quantity"), id: find("id", "sku"), category: find("category"), tags: find("tags") };
  const missing = ["title", "price", "stock"].filter((k) => col[k] < 0);
  if (missing.length) return { errors: [`The CSV header is missing: ${missing.join(", ")}. Found: ${rows[0].join(", ")}`] };

  const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "item";
  const seen = new Set();
  const skus = [];
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const title = (r[col.title] || "").trim();
    const price = parseFloat((r[col.price] || "").replace(/[₹,\s]|rs\.?/gi, ""));
    const stock = parseInt((r[col.stock] || "").trim(), 10);
    if (!title) errors.push(`Row ${line}: title is empty`);
    if (!(price > 0)) errors.push(`Row ${line}: price must be a number above 0 (got "${r[col.price] || ""}")`);
    if (!Number.isInteger(stock) || stock < 0) errors.push(`Row ${line}: stock must be a whole number, 0 or more (got "${r[col.stock] || ""}")`);
    let id = col.id >= 0 && (r[col.id] || "").trim() ? r[col.id].trim() : `SKU-${slug(title).toUpperCase()}`;
    let unique = id, n = 2;
    while (seen.has(unique)) unique = `${id}-${n++}`;
    seen.add(unique);
    skus.push({
      id: unique, title, category: (col.category >= 0 && (r[col.category] || "").trim()) || "general",
      price_paise: Math.round(price * 100), stock,
      tags: col.tags >= 0 ? (r[col.tags] || "").split(/[|;]/).map((t) => t.trim().toLowerCase()).filter(Boolean) : [],
    });
  });
  if (errors.length) return { errors };
  return { catalog: { merchant: { id: `mer_${slug(storeName).replace(/-/g, "_")}`, name: storeName.trim() }, skus } };
}

function onCatalogFile(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const text = String(reader.result || "");
    e.target.value = ""; // allow choosing the same file again
    if (/\.csv$/i.test(file.name) || file.type === "text/csv") {
      const out = csvToCatalog(text, $("#csvStoreName").value);
      if (out.errors) { catalogMessage("err", `Could not read ${esc(file.name)}:<ul>${out.errors.slice(0, 12).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`); return; }
      $("#catalogJson").value = JSON.stringify(out.catalog, null, 2);
      catalogMessage("ok", `Converted ${esc(file.name)} to ${out.catalog.skus.length} products. Check the JSON below (add tax, delivery or offers if you like), then press Save catalog.`);
    } else {
      let shown = text;
      try { shown = JSON.stringify(JSON.parse(text), null, 2); } catch (_) { /* leave as-is; Save will explain the problem */ }
      $("#catalogJson").value = shown;
      catalogMessage("ok", `Loaded ${esc(file.name)}. Review it, then press Save catalog.`);
    }
  };
  reader.onerror = () => catalogMessage("err", "Could not read that file.");
  reader.readAsText(file);
}

/** A cart prepared against the old catalog is meaningless after a swap: release it and clear the screen. */
async function dropPreparedCart() {
  clearInterval(state.orderPollTimer);
  if (state.pendingIntentId) { await postJson(`/v1/agent/checkout-intents/${state.pendingIntentId}/cancel`).catch(() => {}); state.pendingIntentId = null; }
  if (state.openOrderIntentId) { await postJson(`/v1/agent/checkout-intents/${state.openOrderIntentId}/abandon`).catch(() => {}); state.openOrderIntentId = null; }
  $("#traceArea").innerHTML = "";
  $("#mandateArea").innerHTML = "";
}

async function saveCatalog() {
  const raw = $("#catalogJson").value.trim();
  if (!raw) { catalogMessage("err", "Paste catalog JSON or upload a file first."); return; }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (err) { catalogMessage("err", `That is not valid JSON: ${esc(err.message)}`); return; }

  $("#saveCatalogBtn").disabled = true;
  try {
    const res = await postJson("/v1/admin/catalog", { catalog: parsed });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const list = (data.details || [data.error || "unknown error"]).slice(0, 15);
      const more = (data.details || []).length - list.length;
      catalogMessage("err", `Not saved. The catalog was left unchanged. Please fix:<ul>${list.map((d) => `<li>${esc(d)}</li>`).join("")}${more > 0 ? `<li>…and ${more} more</li>` : ""}</ul>`);
      return;
    }
    await dropPreparedCart();
    await loadServerState();
    await pollLedger();
    catalogMessage("ok", `Saved: ${data.sku_count} products and ${data.promotion_count} offers. The agent now sells from this catalog, and its offers are approved by default (see the Policy tab).`);
  } finally {
    $("#saveCatalogBtn").disabled = false;
  }
}

async function resetCatalog() {
  const btn = $("#resetCatalogBtn");
  if (state.catalogIsDemo) { catalogMessage("ok", "You are already using the demo catalog."); return; }
  if (!state.resetArmed) {
    state.resetArmed = true;
    btn.textContent = "Click again to confirm";
    setTimeout(() => { state.resetArmed = false; btn.textContent = "Use the demo catalog"; }, 4000);
    return;
  }
  state.resetArmed = false;
  btn.textContent = "Use the demo catalog";
  await postJson("/v1/admin/catalog/reset");
  await dropPreparedCart();
  await loadServerState();
  await pollLedger();
  $("#catalogJson").value = "";
  catalogMessage("ok", "Back on the demo catalog. Your uploaded catalog was discarded (download it first next time if you want to keep it).");
}

init();
