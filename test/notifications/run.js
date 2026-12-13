// End-to-end notification scenario harness for Order Craft.
// Spawns the REAL backend (index.js) against a local MongoDB, seeds a demo
// tenant, connects real socket.io clients for the owner, every staff member
// and a guest, drives real HTTP/socket actions, and compares who received
// what against an oracle written from the product rules (not from the code).
//
// Usage: npm run test:notifications  (needs MongoDB as a replica set on
// localhost:27017, e.g. docker run -d -p 27017:27017 mongo:7 --replSet rs0
// then: docker exec <id> mongosh --eval "rs.initiate()").
// It DROPS the local database oc_notif_test only.
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const backendDir = path.resolve(__dirname, "../..");
const outFile = path.resolve(process.argv[2] || "notification-results.json");
const req = (m) => require(path.join(backendDir, "node_modules", m));
const mongoose = req("mongoose");
const jwt = req("jsonwebtoken");
const bcrypt = req("bcrypt");
const { io } = require(path.join(backendDir, "node_modules", "socket.io-client"));

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const MONGO = "mongodb://127.0.0.1:27017/oc_notif_test?replicaSet=rs0&directConnection=true";
const SECRET = "test-secret-for-harness";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── backend process ──────────────────────────────────────────
let server;
const startServer = async () => {
  server = spawn("node", ["index.js"], {
    cwd: backendDir,
    env: { ...process.env, MONGO, PORT: String(PORT), JWT_SECRET_KEY: SECRET, NODE_ENV: "test", DOTENV_CONFIG_PATH: "/dev/null" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  server.getLog = () => log;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (/Connected to MongoDB/.test(log)) return;
  }
  throw new Error("server did not start:\n" + log.slice(-2000));
};

const http = async (method, url, token, body) => {
  const r = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${text.slice(0, 300)}`);
  return json;
};

// ── socket listeners ─────────────────────────────────────────
const EVENTS = ["newOrder", "orderUpdated", "orderReady", "orderDelivered", "supportNotification"];
const listeners = {}; // name -> { socket, got: [] }
const connect = (name, token) =>
  new Promise((resolve, reject) => {
    const s = io(BASE, { auth: { token }, transports: ["websocket"], forceNew: true });
    const entry = { socket: s, got: [] };
    listeners[name] = entry;
    for (const e of EVENTS) s.on(e, (p) => entry.got.push({ event: e, payload: p }));
    s.on("connect", () => setTimeout(() => resolve(s), 300));
    s.on("connect_error", reject);
  });
const clearAll = () => Object.values(listeners).forEach((l) => (l.got = []));

// ── main ─────────────────────────────────────────────────────
(async () => {
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const User = require(path.join(backendDir, "models/User"));
  const { Table, Plan } = require(path.join(backendDir, "models/Table"));
  const Product = require(path.join(backendDir, "models/Product"));
  const { Support } = require(path.join(backendDir, "models/Support"));
  await Promise.all([User.init(), Table.init(), Plan.init(), Product.init(), Support.init()]);

  const pw = await bcrypt.hash("Demo2026!", 10);
  const owner = await User.create({
    fullName: "Demo Owner", email: "demo@order-craft.net", password: pw, verified: true,
    role: "superClient", phoneNumber: "1", contractNumber: "1", percentage: 5,
    placeName: "Demo Cafe", placeLocation: { long: "10", lat: "36" }, orderFlow: "four-step", pricingPlan: "percentage", proxyUrl: "x", defaultIP: "x",
  });
  const planA = await Plan.create({ name: "Terrace (A)", createdBy: owner._id });
  const planB = await Plan.create({ name: "Hall (B)", createdBy: owner._id });
  const T = {
    T1: await Table.create({ number: 1, superClient: owner._id, plan: planA._id }),
    T2: await Table.create({ number: 2, superClient: owner._id, plan: planB._id }),
    T3: await Table.create({ number: 3, superClient: owner._id, plan: planB._id }),
  };
  const product = await mongoose.connection.collection("products").insertOne({
    name: "Espresso", description: "x", price: 3, available: true, superClient: owner._id, types: [],
  });
  const productId = String(product.insertedId);
  const { RequestType } = require(path.join(backendDir, "models/Support"));
  const reqType = await RequestType.create({ name: "Call waiter", superClientId: owner._id });

  const mkStaff = (n, role) => User.create({
    fullName: n, email: `${n}@demo.test`, password: pw, verified: true, role: "client",
    superClient: owner._id, staffRole: role,
  });
  const staff = {
    preparer: await mkStaff("preparer", "preparer"),
    deliverer: await mkStaff("deliverer", "deliverer"),
    both: await mkStaff("both", "both"),
  };

  await startServer();

  const ownerToken = (await http("POST", "/auth/login", null, { email: "demo@order-craft.net", password: "Demo2026!" })).token
    || jwt.sign({ userId: owner._id, role: "superClient" }, SECRET);
  const staffToken = {};
  for (const k of Object.keys(staff)) staffToken[k] = jwt.sign({ userId: staff[k]._id, role: "client" }, SECRET);
  const guestToken = (t) => jwt.sign({ user: { id: String(owner._id), role: "superClient" }, table: { id: String(t._id) } }, SECRET);

  await connect("owner", ownerToken);
  for (const k of Object.keys(staff)) await connect(k, staffToken[k]);
  await connect("guestT1", guestToken(T.T1));
  await connect("guestT2", guestToken(T.T2));
  await connect("guestT3", guestToken(T.T3));

  const ownerPrefs = (p) => http("POST", "/auth/superClient/notification-preferences", ownerToken, { notificationPreferences: p });
  const setFlow = (flow) => User.updateOne({ _id: owner._id }, { orderFlow: flow });
  const assign = (k, body) => http("PUT", `/auth/superClient/update-user/${staff[k]._id}`, ownerToken, body);

  // actions
  const placeOrder = async (tableKey) => {
    const r = await http("POST", "/order", guestToken(T[tableKey]), { products: [{ product: productId, quantity: 1 }], orderType: "dine-in" });
    return String(r.order?._id || r._id);
  };
  const setStatus = (orderId, status, token = ownerToken) => http("PATCH", `/order/update-status/${orderId}`, token, { status });
  const support = (tableKey) =>
    new Promise((resolve) => {
      listeners[`guest${tableKey}`].socket.emit("supportRequest", {
        tableNumber: T[tableKey].number, requestType: String(reqType._id), requestTypeName: "Call waiter",
      });
      setTimeout(resolve, 50);
    });

  // Oracle
  const SCOPES = {
    "all tables / all plans": { plans: [], tables: [] },
    "all tables / plan A": { plans: [planA._id], tables: [] },
    "table T2 / all plans": { plans: [], tables: [T.T2._id] },
    "table T2 + plan A": { plans: [planA._id], tables: [T.T2._id] },
  };
  const tableCovered = (scope, tKey) => {
    const t = T[tKey];
    if (!scope.plans.length && !scope.tables.length) return true;
    return scope.plans.map(String).includes(String(t.plan)) || scope.tables.map(String).includes(String(t._id));
  };
  const ROLE_GETS = {
    newOrder: (role, flow) => (flow === "delivery-only" ? ["deliverer", "both"] : ["preparer", "both"]).includes(role),
    orderReady: (role) => ["deliverer", "both"].includes(role),
    orderDelivered: (role) => ["preparer", "both"].includes(role),
    supportNotification: (role) => ["deliverer", "both"].includes(role),
  };
  const PREF_KEY = { newOrder: "newOrder", orderReady: "orderReady", orderDelivered: "orderDelivered", supportNotification: "support" };
  const OWNER_MUTE = { newOrder: "muteOrderNotifications", orderReady: "muteOrderNotifications", orderDelivered: "muteOrderNotifications", supportNotification: "muteSupportNotifications" };

  const results = [];
  const record = (r) => { results.push(r); process.stdout.write(`${r.pass ? "PASS" : "FAIL"}  ${r.id}  ${r.detail || ""}\n`); };
  const alerted = (name, event, filter = () => true) =>
    (listeners[name].got || []).filter((g) => g.event === event && filter(g.payload));

  // Run one event on one table and check every listener.
  const runEvent = async ({ group, scopeName, roleOf, prefsOf, ownerP, flow, event, tKey }) => {
    clearAll();
    let orderId;
    if (event === "newOrder") orderId = await placeOrder(tKey);
    else if (event === "supportNotification") await support(tKey);
    else {
      // move a fresh order up to the step before, then check only the final step
      orderId = await placeOrder(tKey);
      await setStatus(orderId, "preparing");
      if (event === "orderDelivered") await setStatus(orderId, "ready");
      await sleep(150);
      clearAll();
      await setStatus(orderId, event === "orderReady" ? "ready" : "delivered");
    }
    await sleep(250);

    const mismatches = [];
    const matchOrder = (p) => (event === "supportNotification" ? true : String(p?._id || p?.orderId) === String(orderId));
    // staff
    for (const k of Object.keys(staff)) {
      const scope = SCOPES[scopeName];
      const expected = ROLE_GETS[event](roleOf[k], flow) && tableCovered(scope, tKey) && (prefsOf[k]?.[PREF_KEY[event]] !== false);
      const got = alerted(k, event, matchOrder);
      const gotAlert = got.length > 0 && got.every((g) => g.payload.playSound !== false);
      if (expected !== gotAlert) mismatches.push(`${k}(${roleOf[k]}) expected ${expected ? "alert" : "nothing"}, got ${got.length ? (gotAlert ? "alert" : "silent event") : "nothing"}`);
    }
    // owner
    const ownerExpected = !ownerP[OWNER_MUTE[event]];
    const og = alerted("owner", event, matchOrder);
    const ownerGot = og.length > 0 && og.every((g) => g.payload.playSound !== false);
    if (!ownerExpected && og.length === 0) mismatches.push("owner muted: expected a silent copy for the bell / live lists, got nothing");
    if (ownerExpected !== ownerGot) mismatches.push(`owner expected ${ownerExpected ? "alert" : "nothing"}, got ${og.length ? (ownerGot ? "alert" : "silent event") : "nothing"}`);
    // guests: never get staff/owner alerts for newOrder or support; get their OWN table's order progress only
    for (const g of ["guestT1", "guestT2", "guestT3"]) {
      const own = g.slice(5) === tKey;
      const ge = alerted(g, event);
      if (event === "newOrder" || event === "supportNotification") {
        if (ge.length) mismatches.push(`${g} received ${event} (guests must not get staff alerts)`);
      } else {
        if (!own && ge.length) mismatches.push(`${g} received ${event} for another table`);
        if (own && !ge.length) mismatches.push(`${g} did not receive ${event} for its own order`);
      }
    }
    const id = `${group} | ${scopeName} | ${event} @ ${tKey}`;
    const staffIssues = mismatches.filter((m) => !m.startsWith("guest"));
    const guestIssues = mismatches.filter((m) => m.startsWith("guest"));
    record({ id, group, scope: scopeName, event, table: tKey, flow, ownerPrefs: ownerP, roles: roleOf,
      staffPass: staffIssues.length === 0, guestPass: guestIssues.length === 0,
      pass: mismatches.length === 0, detail: mismatches.join("; ") });
  };

  const ROLE_SETS = {
    // each staff member keeps its own role; plus a run where every staff is rotated
    "roles P/D/B": { preparer: "preparer", deliverer: "deliverer", both: "both" },
    "roles rotated D/B/P": { preparer: "deliverer", deliverer: "both", both: "preparer" },
    "roles rotated B/P/D": { preparer: "both", deliverer: "preparer", both: "deliverer" },
  };
  const noMute = { muteOrderNotifications: false, muteSupportNotifications: false, muteStaffNotifications: false };
  const allOn = { newOrder: true, support: true, orderReady: true, orderDelivered: true };

  // ── Phase A: role × table scope × plan scope (four-step flow) ──
  await setFlow("four-step");
  await ownerPrefs(noMute);
  for (const [rsName, roleOf] of Object.entries(ROLE_SETS)) {
    for (const [scopeName, scope] of Object.entries(SCOPES)) {
      for (const k of Object.keys(staff)) {
        await assign(k, { staffRole: roleOf[k], assignedPlanIds: scope.plans.map(String), assignedTableIds: scope.tables.map(String), notifications: allOn });
      }
      for (const event of ["newOrder", "orderReady", "orderDelivered", "supportNotification"]) {
        for (const tKey of ["T1", "T2", "T3"]) {
          await runEvent({ group: `A ${rsName}`, scopeName, roleOf, prefsOf: {}, ownerP: noMute, flow: "four-step", event, tKey });
        }
      }
    }
  }

  // ── Phase B: owner notification settings on/off ──
  const roleOf = ROLE_SETS["roles P/D/B"];
  for (const k of Object.keys(staff)) await assign(k, { staffRole: roleOf[k], assignedPlanIds: [], assignedTableIds: [], notifications: allOn });
  const prefCombos = [];
  for (const o of [false, true]) for (const s of [false, true]) for (const st of [false, true])
    prefCombos.push({ muteOrderNotifications: o, muteSupportNotifications: s, muteStaffNotifications: st });
  for (const p of prefCombos) {
    const saved = await ownerPrefs(p);
    const label = `B owner mutes: orders=${p.muteOrderNotifications ? "on" : "off"} support=${p.muteSupportNotifications ? "on" : "off"} staff=${p.muteStaffNotifications ? "on" : "off"}`;
    for (const event of ["newOrder", "orderReady", "orderDelivered", "supportNotification"]) {
      await runEvent({ group: label, scopeName: "all tables / all plans", roleOf, prefsOf: {}, ownerP: p, flow: "four-step", event, tKey: "T1" });
    }
  }
  await ownerPrefs(noMute);

  // ── Phase C: each staff member's own toggles ──
  for (const key of ["newOrder", "support", "orderReady", "orderDelivered"]) {
    const prefs = { ...allOn, [key]: false };
    for (const k of Object.keys(staff)) await http("POST", "/auth/staff/notifications", staffToken[k], { notifications: prefs });
    const prefsOf = { preparer: prefs, deliverer: prefs, both: prefs };
    for (const event of ["newOrder", "orderReady", "orderDelivered", "supportNotification"]) {
      await runEvent({ group: `C staff toggle ${key}=off`, scopeName: "all tables / all plans", roleOf, prefsOf, ownerP: noMute, flow: "four-step", event, tKey: "T1" });
    }
  }
  for (const k of Object.keys(staff)) await http("POST", "/auth/staff/notifications", staffToken[k], { notifications: allOn });

  // ── Phase D: delivery-only flow — new orders must reach deliverers ──
  await setFlow("delivery-only");
  for (const [scopeName, scope] of Object.entries(SCOPES)) {
    for (const k of Object.keys(staff)) await assign(k, { staffRole: roleOf[k], assignedPlanIds: scope.plans.map(String), assignedTableIds: scope.tables.map(String) });
    for (const tKey of ["T1", "T2", "T3"]) {
      await runEvent({ group: "D delivery-only flow", scopeName, roleOf, prefsOf: {}, ownerP: noMute, flow: "delivery-only", event: "newOrder", tKey });
    }
  }

  fs.writeFileSync(outFile, JSON.stringify(results, null, 1));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  console.log(`staff/owner routing: ${results.filter((r) => r.staffPass).length}/${results.length}; guest isolation: ${results.filter((r) => r.guestPass).length}/${results.length}`);
  for (const l of Object.values(listeners)) l.socket.close();
  server.kill();
  await mongoose.disconnect();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  if (server) { console.error(server.getLog().slice(-3000)); server.kill(); }
  process.exit(1);
});
