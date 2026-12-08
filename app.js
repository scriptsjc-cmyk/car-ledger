"use strict";
// Car Ledger: a phone app that keeps the stock book on the phone (works with no signal and no box) and
// syncs with the OBD Scanner box when the phone is on its hotspot.

const CATEGORIES = ["Purchase", "Parts & Repairs", "Delivery / Transport", "Advertising / Listing", "Valet / Prep", "Other"];
const DEFAULT_BOX = "http://obd-scanner.local";
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const gbp = (n) => (n === null || n === undefined || n === "") ? "–"
  : `${n < 0 ? "−" : ""}£${Math.abs(Number(n)).toLocaleString("en-GB", Number.isInteger(Number(n)) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const round2 = (x) => Math.round(Number(x) * 100) / 100;
const normReg = (r) => String(r || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const today = () => new Date().toISOString().slice(0, 10);
const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const fmtDay = (d) => d ? new Date(d + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

// ------------------------------------------------------------------ storage (IndexedDB on the phone)
let dbp = null;
function db() {
  dbp = dbp || new Promise((resolve, reject) => {
    const r = indexedDB.open("car-ledger", 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("kv"); r.result.createObjectStore("assets"); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode), req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
// Files are kept as raw bytes: Safari is unreliable at storing Blobs in IndexedDB.
async function getAsset(id) {
  const a = await idb("assets", "readonly", (s) => s.get(id));
  if (!a) return null;
  return { type: a.type, blob: a.blob || new Blob([a.buf], { type: a.type }) };
}
async function putAsset(id, a) {
  const buf = a.buf || await a.blob.arrayBuffer();
  return idb("assets", "readwrite", (s) => s.put({ type: a.type, buf }, id));
}

let L = { cars: [], costs: [], docs: [], settings: [], scanLinks: {}, box: DEFAULT_BOX, lastSync: null };
async function load() {
  const saved = await idb("kv", "readonly", (s) => s.get("ledger"));
  if (saved) L = { ...L, ...saved };
}
async function save() { await idb("kv", "readwrite", (s) => s.put(L, "ledger")); }

// ------------------------------------------------------------------ maths (same rules as obdscan/ledger.py)
function summary(car) {
  const mine = L.costs.filter((c) => c.carId === car.id);
  const byCat = {};
  let spent = 0;
  for (const c of mine) {
    spent += Number(c.amount) || 0;
    byCat[c.category || "Other"] = round2((byCat[c.category || "Other"] || 0) + (Number(c.amount) || 0));
  }
  spent = round2(spent);
  const sold = car.salePrice !== null && car.salePrice !== undefined && car.salePrice !== "";
  const profit = sold ? round2(car.salePrice - spent) : null;
  const end = sold ? car.saleDate : today();
  const days = car.purchaseDate && end ? Math.round((new Date(end) - new Date(car.purchaseDate)) / 864e5) : null;
  return { car, mine, byCat, spent, sold, profit, days, margin: sold && car.salePrice ? profit / car.salePrice : null,
    scan: L.scanLinks[car.id] || null };
}
function totals(rows) {
  const stock = rows.filter((r) => !r.sold), sold = rows.filter((r) => r.sold);
  const sum = (a, f) => round2(a.reduce((t, r) => t + f(r), 0));
  return { inStock: stock.length, sold: sold.length, tiedUp: sum(stock, (r) => r.spent),
    revenue: sum(sold, (r) => Number(r.car.salePrice)), profit: sum(sold, (r) => r.profit) };
}
const carName = (c) => [c.year, c.make, c.model].filter(Boolean).join(" ") || "Unnamed car";
const plate = (reg) => reg ? `<span class="plate">${esc(reg)}</span>` : "";

// ------------------------------------------------------------------ views
const ui = { view: "stock", filter: "stock", carId: null };
function show(view) {
  ui.view = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  document.querySelectorAll(".tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  if (view === "stock") renderStock();
  if (view === "car") renderCar();
  if (view === "settings") renderSettings();
  window.scrollTo(0, 0);
}

function renderStock() {
  const rows = L.cars.map(summary);
  const t = totals(rows);
  const list = rows.filter((r) => ui.filter === "all" || (ui.filter === "sold") === r.sold)
    .sort((a, b) => String(b.car.saleDate || b.car.purchaseDate || "").localeCompare(String(a.car.saleDate || a.car.purchaseDate || "")) || (b.car.n || 0) - (a.car.n || 0));
  $("#view-stock").innerHTML = `
    <div class="totals">
      <div class="tot"><div class="k">In stock</div><div class="v">${t.inStock}</div></div>
      <div class="tot"><div class="k">Money tied up</div><div class="v">${gbp(t.tiedUp)}</div></div>
      <div class="tot"><div class="k">Sold</div><div class="v">${t.sold} <span class="small-text muted">for ${gbp(t.revenue)}</span></div></div>
      <div class="tot"><div class="k">Profit on sold</div><div class="v ${t.profit >= 0 ? "pos" : "neg"}">${gbp(t.profit)}</div></div>
    </div>
    <div class="seg">
      ${[["stock", "In stock"], ["sold", "Sold"], ["all", "All"]].map(([k, l]) => `<button class="btn small ${ui.filter === k ? "active" : ""}" data-action="filter" data-f="${k}">${l}</button>`).join("")}
    </div>
    ${list.length ? list.map((r) => `
      <div class="carrow" data-action="openCar" data-id="${esc(r.car.id)}">
        ${r.scan ? `<div class="score ${esc(r.scan.overall)}">${esc(r.scan.score)}</div>` : ""}
        <div class="main">
          <div>${plate(r.car.reg)} <strong>${esc(carName(r.car))}</strong></div>
          <div class="small-text muted">Spent ${gbp(r.spent)}${r.days !== null ? ` · ${r.days} days${r.sold ? "" : " so far"}` : ""}${r.car.pending ? " · from the box" : ""}</div>
        </div>
        <div class="money">${r.sold ? `<div class="${r.profit >= 0 ? "pos" : "neg"}">${gbp(r.profit)}</div><div class="small-text muted">sold ${gbp(r.car.salePrice)}</div>` : `<span class="pill info">In stock</span>`}</div>
      </div>`).join("") : `<div class="card empty muted">${L.cars.length ? "Nothing here." : "No cars yet. Tap <b>Add car</b>, or import your old ledger backup in Settings."}</div>`}`;
}

function renderCar() {
  const car = L.cars.find((c) => c.id === ui.carId);
  if (!car) { show("stock"); return; }
  const r = summary(car);
  const groups = CATEGORIES.concat(Object.keys(r.byCat).filter((k) => !CATEGORIES.includes(k)))
    .filter((cat) => r.byCat[cat] !== undefined);
  const docs = L.docs.filter((d) => d.carId === car.id);
  const buyer = car.buyer || {}, sale = car.sale || {}, pay = sale.pay || {};
  const payBits = ["cash", "card", "bank"].filter((k) => pay[k]).map((k) => k === "bank" ? "bank transfer" : k);
  if (pay.other) payBits.push(pay.otherText || "other");
  $("#view-car").innerHTML = `
    <button class="btn small" data-action="back">‹ Stock</button>
    <div class="card" style="margin-top:10px">
      <div>${plate(car.reg)} ${r.sold ? `<span class="pill green">Sold</span>` : `<span class="pill info">In stock</span>`}</div>
      <h2 style="margin:8px 0">${esc(carName(car))}</h2>
      <div class="kv">
        ${car.purchaseDate ? `<span class="k">Bought</span><span>${fmtDay(car.purchaseDate)}</span>` : ""}
        ${r.sold && car.saleDate ? `<span class="k">Sold</span><span>${fmtDay(car.saleDate)}</span>` : ""}
        ${r.days !== null ? `<span class="k">Days held</span><span>${r.days}</span>` : ""}
        <span class="k">Total spent</span><span>${gbp(r.spent)}</span>
        ${r.sold ? `<span class="k">Sale price</span><span>${gbp(car.salePrice)}</span>
          <span class="k">Profit</span><span class="${r.profit >= 0 ? "pos" : "neg"}"><b>${gbp(r.profit)}</b>${r.margin !== null ? ` (${Math.round(r.margin * 100)}%)` : ""}</span>` : ""}
        ${car.vin ? `<span class="k">VIN</span><span>${esc(car.vin)}</span>` : ""}
      </div>
      ${car.recon_estimate ? `<p class="small-text muted">Buy check estimated ${gbp(car.recon_estimate.low)}–${gbp(car.recon_estimate.high)} to put right.</p>` : ""}
      ${r.scan ? `<p class="small-text"><span class="score ${esc(r.scan.overall)}">${esc(r.scan.score)}</span> Latest scan health score${r.scan.created ? `, ${esc(String(r.scan.created).slice(0, 10))}` : ""}</p>` : ""}
      ${car.notes ? `<p class="small-text">${esc(car.notes)}</p>` : ""}
      <div class="btn-row" style="margin-top:10px">
        <button class="btn" data-action="editCar">Edit car</button>
        ${r.sold ? `<button class="btn" data-action="sellForm">Edit sale</button>` : `<button class="btn primary" data-action="sellForm">Mark sold</button>`}
      </div>
    </div>

    <div class="card">
      <div class="row space"><h3 style="margin:0">Costs</h3><button class="btn small primary" data-action="costForm">Add cost</button></div>
      ${groups.length ? groups.map((cat) => `
        <div class="cathead"><span>${esc(cat)}</span><span>${gbp(r.byCat[cat])}</span></div>
        ${r.mine.filter((c) => (c.category || "Other") === cat).sort((a, b) => (a.n || 0) - (b.n || 0)).map((c) => `
          <div class="costrow" data-action="costForm" data-cost="${esc(c.id)}">
            <span>${esc(c.item)}${c.receipt ? ` <span class="pill">receipt</span>` : ""}</span><span>${gbp(c.amount)}</span>
          </div>`).join("")}`).join("") : `<p class="muted">No costs yet. Add the purchase price first.</p>`}
    </div>

    ${r.sold && (buyer.name || sale.received || payBits.length) ? `<div class="card"><h3>Sale</h3><div class="kv">
      ${buyer.name ? `<span class="k">Buyer</span><span>${esc(buyer.name)}</span>` : ""}
      ${buyer.phone ? `<span class="k">Phone</span><span>${esc(buyer.phone)}</span>` : ""}
      ${buyer.email ? `<span class="k">Email</span><span>${esc(buyer.email)}</span>` : ""}
      ${buyer.addr ? `<span class="k">Address</span><span>${esc(buyer.addr)}</span>` : ""}
      ${sale.received ? `<span class="k">Received</span><span>${gbp(sale.received)}</span>` : ""}
      ${payBits.length ? `<span class="k">Paid by</span><span>${esc(payBits.join(", "))}</span>` : ""}
      ${sale.mileage ? `<span class="k">Mileage</span><span>${esc(sale.mileage)}</span>` : ""}
      ${sale.notes ? `<span class="k">Notes</span><span>${esc(sale.notes)}</span>` : ""}
    </div></div>` : ""}

    ${docs.length ? `<div class="card"><h3>Files</h3><div class="thumbs" id="thumbs">
      ${docs.map((d) => `<a href="#" data-action="openDoc" data-asset="${esc(d.assetId)}" data-doc="${esc(d.id)}">${esc(d.kind || d.name)}</a>`).join("")}
    </div></div>` : ""}

    <div class="btn-row">
      ${r.sold ? `<button class="btn" data-action="unsell">Put back in stock</button>` : ""}
      <button class="btn danger" data-action="deleteCar">Delete car</button>
    </div>`;
  fillThumbs(docs);
}

async function fillThumbs(docs) {
  for (const d of docs) {
    const a = await getAsset(d.assetId).catch(() => null);
    const el = document.querySelector(`#thumbs [data-doc="${CSS.escape(d.id)}"]`);
    if (a && el && String(a.type).startsWith("image/")) el.innerHTML = `<img alt="" src="${URL.createObjectURL(a.blob)}">`;
  }
}

// ------------------------------------------------------------------ forms
function formView(title, fields, submitLabel, onSubmit, extra = "") {
  $("#view-form").innerHTML = `
    <button class="btn small" data-action="cancelForm">‹ Back</button>
    <h2 style="margin-top:12px">${esc(title)}</h2>
    <form class="card form" id="theForm">${fields}<button class="btn primary" type="submit">${esc(submitLabel)}</button>${extra}</form>`;
  $("#theForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, v = {};
    for (const el of f.elements) if (el.name) v[el.name] = el.type === "checkbox" ? el.checked : el.value.trim();
    try { await onSubmit(v); } catch (err) { toast(err.message); }
  });
  show("form");
}
const field = (label, name, value = "", attrs = "") => `<label>${esc(label)}<input class="input" name="${name}" value="${esc(value ?? "")}" ${attrs}></label>`;
const moneyIn = (v) => v === "" || v === null || v === undefined ? null : round2(String(v).replace(/[£,\s]/g, ""));

function carForm(car) {
  const isNew = !car;
  car = car || {};
  formView(isNew ? "Add a car" : "Edit car", `
    ${field("Registration", "reg", car.reg, 'autocapitalize="characters"')}
    <div class="two">${field("Make", "make", car.make)}${field("Model", "model", car.model)}</div>
    <div class="two">${field("Year", "year", car.year, 'inputmode="numeric"')}${field("Bought on", "purchaseDate", car.purchaseDate || (isNew ? today() : ""), 'type="date"')}</div>
    ${isNew ? field("Purchase price (£)", "price", "", 'inputmode="decimal"') : ""}
    ${field("VIN", "vin", car.vin, 'autocapitalize="characters"')}
    <label>Notes<textarea class="input" name="notes" rows="2">${esc(car.notes || "")}</textarea></label>`,
  isNew ? "Add car" : "Save", async (v) => {
    if (!v.reg && !v.make && !v.model) throw new Error("Give it a registration, or a make and model.");
    const fields = { reg: normReg(v.reg), make: v.make, model: v.model, year: v.year ? Number(v.year) : null,
      purchaseDate: v.purchaseDate || null, vin: v.vin.toUpperCase(), notes: v.notes };
    if (isNew) {
      let id = (fields.reg || `${fields.make}-${fields.model}`).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "car";
      const base = id;
      for (let i = 2; L.cars.some((c) => c.id === id); i++) id = `${base}-${i}`;
      L.cars.push({ id, ...fields, saleDate: null, salePrice: null, n: Date.now() });
      const price = moneyIn(v.price);
      if (price) L.costs.push({ id: hex(), carId: id, item: "Purchase price", amount: price, category: "Purchase", receipt: false, n: Date.now() });
      ui.carId = id;
    } else {
      Object.assign(car, fields);
    }
    await save();
    show("car");
  });
}

function costForm(cost) {
  const isNew = !cost;
  cost = cost || { category: L.costs.some((c) => c.carId === ui.carId && c.category === "Purchase") ? "Parts & Repairs" : "Purchase" };
  formView(isNew ? "Add a cost" : "Edit cost", `
    ${field("What was it?", "item", cost.item, 'placeholder="e.g. Front pads and discs"')}
    ${field("Amount (£)", "amount", cost.amount, 'inputmode="decimal"')}
    <label>Category<select class="input" name="category">${CATEGORIES.map((c) => `<option ${c === cost.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
    <label class="check"><input type="checkbox" name="receipt" ${cost.receipt ? "checked" : ""}> Got a receipt</label>`,
  isNew ? "Add cost" : "Save", async (v) => {
    const amount = moneyIn(v.amount);
    if (!v.item || amount === null || Number.isNaN(amount)) throw new Error("Enter what it was and the amount.");
    if (isNew) L.costs.push({ id: hex(), carId: ui.carId, item: v.item, amount, category: v.category, receipt: v.receipt, n: Date.now() });
    else Object.assign(cost, { item: v.item, amount, category: v.category, receipt: v.receipt });
    await save();
    show("car");
  }, isNew ? "" : `<button class="btn danger" type="button" data-action="deleteCost" data-cost="${esc(cost.id)}">Delete cost</button>`);
}

function sellForm(car) {
  const b = car.buyer || {}, s = car.sale || {}, p = s.pay || {};
  const box = (k, l) => `<label class="check"><input type="checkbox" name="pay_${k}" ${p[k] ? "checked" : ""}> ${l}</label>`;
  formView("Mark sold", `
    <div class="two">${field("Sale price (£)", "salePrice", car.salePrice, 'inputmode="decimal"')}${field("Sold on", "saleDate", car.saleDate || today(), 'type="date"')}</div>
    ${field("Amount received (£)", "received", s.received, 'inputmode="decimal" placeholder="Same as sale price"')}
    <h3>Paid by</h3>${box("cash", "Cash")}${box("card", "Card")}${box("bank", "Bank transfer")}${box("other", "Other")}
    ${field("Other (details)", "otherText", p.otherText)}
    <h3>Buyer</h3>
    ${field("Name", "name", b.name)}${field("Phone", "phone", b.phone, 'type="tel"')}${field("Email", "email", b.email, 'type="email"')}
    <label>Address<textarea class="input" name="addr" rows="2">${esc(b.addr || "")}</textarea></label>
    ${field("Mileage at sale", "mileage", s.mileage, 'inputmode="numeric"')}
    <label>Sale notes<textarea class="input" name="notes" rows="2">${esc(s.notes || "")}</textarea></label>`,
  "Save sale", async (v) => {
    const price = moneyIn(v.salePrice);
    if (price === null || Number.isNaN(price)) throw new Error("Enter the sale price.");
    car.salePrice = price;
    car.saleDate = v.saleDate || today();
    car.buyer = { ...b, name: v.name, phone: v.phone, email: v.email, addr: v.addr };
    car.sale = { ...s, mileage: v.mileage, notes: v.notes, received: moneyIn(v.received) ?? price, signDate: s.signDate || car.saleDate,
      pay: { cash: v.pay_cash, card: v.pay_card, bank: v.pay_bank, other: v.pay_other, otherText: v.otherText } };
    await save();
    show("car");
  });
}

// ------------------------------------------------------------------ settings, import, export
function renderSettings() {
  const seller = (L.settings.find((s) => s.id === "main") || {}).seller || {};
  $("#view-settings").innerHTML = `
    <h2>Settings</h2>
    <form class="card form" id="setForm">
      ${field("Box address", "box", L.box, 'placeholder="http://obd-scanner.local"')}
      <p class="small-text muted" style="margin-top:-6px">Connect your phone to the box's hotspot, then tap <b>Sync with box</b>. If it can't find the box, use the address the installer printed (like http://172.20.10.3).
      ${L.lastSync ? `Last synced ${new Date(L.lastSync).toLocaleString("en-GB")}.` : "Not synced yet."}</p>
      <h3>Your details (for sale paperwork)</h3>
      ${field("Business or your name", "s_name", seller.name)}${field("Phone", "s_phone", seller.phone)}${field("Email", "s_email", seller.email)}
      <label>Address<textarea class="input" name="s_addr" rows="2">${esc(seller.addr || "")}</textarea></label>
      <button class="btn primary" type="submit">Save</button>
    </form>
    <div class="card form">
      <h3>Backups</h3>
      <p class="small-text muted">Everything is saved on this phone. Export a backup now and then, and keep it somewhere safe (Files or iCloud).</p>
      <label class="btn" style="text-align:center;color:var(--text);position:relative;overflow:hidden">Import a ledger backup
        <input type="file" id="importFile" style="position:absolute;inset:0;opacity:0;font-size:0;width:100%;height:100%"></label>
      <button class="btn" data-action="export">Export a backup</button>
      <div class="small-text muted">${L.cars.length} cars, ${L.costs.length} costs, ${L.docs.length} files on this phone.</div>
    </div>`;
  $("#setForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    L.box = (f.box.value.trim() || DEFAULT_BOX).replace(/\/+$/, "");
    if (!/^https?:\/\//.test(L.box)) L.box = "http://" + L.box;
    const s = { id: "main", seller: { name: f.s_name.value.trim(), addr: f.s_addr.value.trim(), phone: f.s_phone.value.trim(), email: f.s_email.value.trim() } };
    L.settings = [s, ...L.settings.filter((x) => x.id !== "main")];
    await save();
    toast("Saved");
  });
  $("#importFile").addEventListener("change", (e) => importFile(e.target.files[0]));
}

function dataUrlToBlob(url) {
  const m = /^data:([^;,]*)[^,]*,(.*)$/s.exec(url || "");
  if (!m) return null;
  const bin = atob(m[2].replace(/\s+/g, "")), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] || "application/octet-stream" });
}
const blobToDataUrl = (blob) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });

// Upsert by id, so importing the same backup twice changes nothing.
async function importFile(file) {
  if (!file) return;
  toast("Importing…");
  try { await importBackup(file); } catch (e) { toast(`Import failed: ${e && e.message ? e.message : e}`); }
}
async function importBackup(file) {
  let b;
  try { b = JSON.parse(await file.text()); } catch (_) { toast("That file isn't a ledger backup (it isn't JSON)."); return; }
  if (!b || !Array.isArray(b.cars)) { toast("That file isn't a ledger backup (no cars)."); return; }
  for (const [id, a] of Object.entries(b.assets || {})) {
    const blob = a && dataUrlToBlob(a.dataUrl);
    if (blob) await putAsset(id, { type: a.type || blob.type, blob });
  }
  for (const car of b.cars) {
    const sale = car.sale;
    for (const k of ["buyerSig", "sellerSig"]) {
      if (sale && typeof sale[k] === "string" && sale[k].startsWith("data:")) {
        const id = `sig-${k.slice(0, -3)}-${car.id}`;
        await putAsset(id, { type: "image/png", blob: dataUrlToBlob(sale[k]) });
        sale[k + "Asset"] = id;
        delete sale[k];
      }
    }
  }
  const counts = {};
  for (const key of ["cars", "costs", "docs", "settings"]) {
    const idx = new Map(L[key].map((x, i) => [x.id, i]));
    counts[key] = 0;
    for (const item of b[key] || []) {
      if (!item || !item.id) continue;
      if (key === "costs") item.amount = round2(item.amount || 0);
      if (idx.has(item.id)) L[key][idx.get(item.id)] = item; else { idx.set(item.id, L[key].length); L[key].push(item); }
      counts[key]++;
    }
  }
  await save();
  toast(`Imported ${counts.cars} cars, ${counts.costs} costs, ${counts.docs} files.`);
  show("stock");
}

async function exportBackup() {
  const out = { exportedAt: new Date().toISOString(), cars: structuredClone(L.cars), costs: L.costs, docs: L.docs, settings: L.settings, assets: {} };
  for (const d of L.docs) {
    const a = await getAsset(d.assetId);
    if (a) out.assets[d.assetId] = { type: a.type, dataUrl: await blobToDataUrl(a.blob) };
  }
  for (const car of out.cars) {
    for (const k of ["buyerSig", "sellerSig"]) {
      const id = car.sale && car.sale[k + "Asset"];
      const a = id && await getAsset(id);
      if (a) { car.sale[k] = await blobToDataUrl(a.blob); delete car.sale[k + "Asset"]; }
    }
  }
  const blob = new Blob([JSON.stringify(out)], { type: "application/json" });
  const name = `car-ledger-backup-${today()}.json`;
  const file = new File([blob], name, { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (_) { /* cancelled: fall back to a download */ }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
}

// ------------------------------------------------------------------ sync with the box
// The phone app is on a secure (https) address and the box isn't, so the browser won't let this page call
// the box directly. Instead it goes to the box's sync page with the ledger in the address (after the #, which
// never leaves the phone except to the box), and the box sends it back the same way.
function encode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decode(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}
const syncBody = () => ({ cars: L.cars, costs: L.costs, docs: L.docs, settings: L.settings });

async function applySync(res) {
  L.cars = res.cars.map((c) => { const x = { ...c }; delete x.pending; return x; });
  L.costs = res.costs;
  if (Array.isArray(res.docs)) L.docs = res.docs;
  if (Array.isArray(res.settings)) L.settings = res.settings;
  L.scanLinks = res.scans || {};
  L.lastSync = Date.now();
  await save();
  const n = (res.added || []).length;
  toast(n ? `Synced. ${n} car${n > 1 ? "s" : ""} added from the box.` : "Synced with the box.");
}

async function sync() {
  const box = (L.box || DEFAULT_BOX).replace(/\/+$/, "");
  if (new URL(box).origin === location.origin) {  // this copy is served by the box itself: just call it
    try {
      const r = await fetch("/api/ledger/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(syncBody()) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Sync failed");
      await applySync(data);
      show(ui.view === "form" ? "stock" : ui.view);
    } catch (e) { toast(e.message); }
    return;
  }
  const back = location.href.split("#")[0];
  location.href = `${box}/ledger/sync.html#d=${encode({ ...syncBody(), back })}`;
}

async function receiveFromBox() {
  const m = /^#from-box=(.+)$/.exec(location.hash);
  const err = /^#sync-error=(.+)$/.exec(location.hash);
  if (!m && !err) return;
  history.replaceState(null, "", location.pathname + location.search);
  if (err) { toast(decodeURIComponent(err[1])); return; }
  try { await applySync(decode(m[1])); } catch (_) { toast("Couldn't read the reply from the box. Nothing was changed."); }
}

// ------------------------------------------------------------------ events
document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-action],[data-view]");
  if (!el) return;
  if (el.dataset.view) { show(el.dataset.view); return; }
  const act = el.dataset.action;
  const car = L.cars.find((c) => c.id === ui.carId);
  if (act === "filter") { ui.filter = el.dataset.f; renderStock(); }
  if (act === "openCar") { ui.carId = el.dataset.id; show("car"); }
  if (act === "back") show("stock");
  if (act === "cancelForm") show(car ? "car" : "stock");
  if (act === "newCar") { ui.carId = null; carForm(null); }
  if (act === "editCar") carForm(car);
  if (act === "costForm") costForm(el.dataset.cost ? L.costs.find((c) => c.id === el.dataset.cost) : null);
  if (act === "sellForm") sellForm(car);
  if (act === "deleteCost") {
    if (!confirm("Delete this cost?")) return;
    L.costs = L.costs.filter((c) => c.id !== el.dataset.cost);
    await save();
    show("car");
  }
  if (act === "unsell") {
    if (!confirm("Put this car back in stock? The sale price and date are cleared (buyer details are kept).")) return;
    car.salePrice = null; car.saleDate = null;
    await save();
    renderCar();
  }
  if (act === "deleteCar") {
    if (!confirm(`Delete ${carName(car)} and all its costs from this phone?`)) return;
    L.cars = L.cars.filter((c) => c.id !== car.id);
    L.costs = L.costs.filter((c) => c.carId !== car.id);
    L.docs = L.docs.filter((d) => d.carId !== car.id);
    await save();
    show("stock");
  }
  if (act === "openDoc") {
    ev.preventDefault();
    const a = await getAsset(el.dataset.asset);
    if (a) window.open(URL.createObjectURL(a.blob), "_blank"); else toast("That file isn't on this phone.");
  }
  if (act === "export") exportBackup();
  if (act === "sync") sync();
});

(async function init() {
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await load();
  await receiveFromBox();
  show("stock");
})();
