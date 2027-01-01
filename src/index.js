import { DurableObject } from "cloudflare:workers";
import CONFIG from "./config.json";

const COOKIE_NAME = CONFIG.cookie_name;
const PBKDF2_ITERATIONS = CONFIG.pbkdf2_iterations;
const COOKIE_MAX_AGE = CONFIG.cookie_max_age;
const MIN_ORDER = CONFIG.min_order;
const DELIVERY_STD = CONFIG.delivery_std;
const DELIVERY_PROMO = CONFIG.delivery_promo;
const MAX_CODE_ATTEMPTS = CONFIG.max_code_attempts;
const CAMP_RATE_USD = CONFIG.camp_rate_usd;
const TIERS = CONFIG.tiers;
const STAFF_ROLES = CONFIG.staff_roles;
const DISCOUNT_RATE = typeof CONFIG.discount_rate === "number" ? CONFIG.discount_rate : 0.10;
const ORDER_CEILING = 100000;

export class RapidoSync extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/broadcast" && request.method === "POST") {
      try {
        const payload = await request.json();
        const msg = JSON.stringify(payload);
        let sent = 0;
        for (const client of this.ctx.getWebSockets()) {
          try { client.send(msg); sent++; } catch (e) {}
        }
        return Response.json({ ok: true, sent });
      } catch (e) {
        return Response.json({ ok: false, error: String(e) }, { status: 500 });
      }
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 400 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ sessionId: crypto.randomUUID() });
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    try {
      const data = JSON.parse(message);
      if (data.type === "ping") {
        try { ws.send(JSON.stringify({ type: "pong" })); } catch (e) {}
      }
    } catch {}
  }
  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (e) {}
  }
  async webSocketError(ws) {}
}

async function syncBroadcast(env, payload) {
  try {
    const id = env.RAPIDO_SYNC.idFromName("rapido");
    const stub = env.RAPIDO_SYNC.get(id);
    await stub.fetch("https://internal/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    console.error("Sync broadcast error:", e);
  }
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

const hex = buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
const randomHex = (bytes = 32) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

async function sha256(v) {
  const r = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return hex(r);
}

async function hashPassword(password) {
  const salt = randomHex(16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: new Uint8Array(salt.match(/.{2}/g).map(x => parseInt(x, 16))), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key, 256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt}$${hex(derived)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [alg, iter, salt, expected] = stored.split("$");
    if (alg !== "pbkdf2") return false;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const derived = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: new Uint8Array(salt.match(/.{2}/g).map(x => parseInt(x, 16))), iterations: Number(iter), hash: "SHA-256" },
      key, 256
    );
    return hex(derived) === expected;
  } catch { return false; }
}

const cookieHeader = token => `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
const clearCookie = () => `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

function getCookie(request) {
  const cookies = request.headers.get("Cookie") || "";
  const item = cookies.split(";").map(x => x.trim()).find(x => x.startsWith(`${COOKIE_NAME}=`));
  return item ? item.substring(COOKIE_NAME.length + 1) : null;
}

async function createSession(env, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256(token);
  await env.DB.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, 0)")
    .bind(crypto.randomUUID(), userId, tokenHash).run();
  return token;
}

async function getAuthenticatedUser(request, env) {
  const token = getCookie(request);
  if (!token) return null;
  const tokenHash = await sha256(token);
  return (await env.DB.prepare(`
    SELECT users.id, users.name, users.first_name, users.phone, users.email, users.role, users.blocked
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND (sessions.expires_at = 0 OR sessions.expires_at > ?)
      AND (users.blocked IS NULL OR users.blocked = 0)
    LIMIT 1
  `).bind(tokenHash, Math.floor(Date.now() / 1000)).first()) || null;
}

function publicUser(user) {
  return { id: user.id, name: user.name || user.first_name || "", firstName: user.first_name || user.name || "", phone: user.phone, email: user.email };
}

const getTier = p => { let t = TIERS[0]; for (const x of TIERS) if (p >= x.min) t = x; return t; };

async function getGlobalConfig(env) {
  const row = await env.DB.prepare("SELECT value FROM app_config WHERE key = 'settings' LIMIT 1").first();
  let stored = {};
  try { stored = row?.value ? JSON.parse(row.value) : {}; } catch {}
  const defDel = (typeof CONFIG.delivery_promo === "number") ? CONFIG.delivery_promo : 2000;
  return {
    minOrderProche: Number(stored.minOrderProche) > 0 ? Number(stored.minOrderProche) : 3000,
    minOrderLoin: Number(stored.minOrderLoin) > 0 ? Number(stored.minOrderLoin) : (Number(CONFIG.min_order) || 10000),
    deliveryPromo: Number.isFinite(Number(stored.deliveryPromo)) ? Number(stored.deliveryPromo) : defDel,
    discountRate: DISCOUNT_RATE
  };
}

async function setGlobalConfig(env, patch) {
  const current = await getGlobalConfig(env);
  const next = { ...current, ...patch };
  await env.DB.prepare(
    "INSERT INTO app_config (key, value, updated_at) VALUES ('settings', ?, ?) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = ?"
  ).bind(JSON.stringify(next), Math.floor(Date.now() / 1000), JSON.stringify(next), Math.floor(Date.now() / 1000)).run();
  return next;
}

function slugAvenue(avenue) {
  const clean = String(avenue || "")
    .replace(/^(avenue|boulevard|route)\s+/i, "")
    .replace(/[^a-zA-Z]/g, "")
    .toUpperCase();
  return clean.slice(0, 3) || "AVE";
}

async function generateHouseholdCode(env, avenue, slugUsed) {
  let slug = slugAvenue(avenue);
  let baseSlug = slug;
  let suffix = 1;
  while (slugUsed[slug]) {
    suffix++;
    slug = baseSlug + suffix;
  }
  let row = await env.DB.prepare("SELECT count FROM avenue_counters WHERE slug = ? LIMIT 1").bind(slug).first();
  let count = (row?.count || 0) + 1;
  const code = `${slug}-${String(count).padStart(3, "0")}`;
  await env.DB.prepare("INSERT INTO avenue_counters (slug, count, updated_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET count = ?, updated_at = ?")
    .bind(slug, count, Math.floor(Date.now() / 1000), count, Math.floor(Date.now() / 1000)).run();
  slugUsed[slug] = true;
  return { slug, code, count };
}

async function getHouseholdForClient(env, clientId) {
  const p = await env.DB.prepare("SELECT household_id FROM persons WHERE client_id = ? LIMIT 1").bind(clientId).first();
  if (!p || !p.household_id) return null;
  return await env.DB.prepare("SELECT * FROM households WHERE id = ? LIMIT 1").bind(p.household_id).first();
}

async function getHouseholdFull(env, householdId) {
  const h = await env.DB.prepare("SELECT * FROM households WHERE id = ? LIMIT 1").bind(householdId).first();
  if (!h) return null;
  const members = await env.DB.prepare("SELECT * FROM persons WHERE household_id = ? ORDER BY role = 'chef' DESC, created_at ASC").bind(householdId).all();
  const persons = (members.results || []).map(p => ({
    id: p.id, clientId: p.client_id, name: p.name, phone: p.phone, role: p.role, source: p.source,
    createdAt: p.created_at ? { seconds: p.created_at } : null
  }));
  return {
    id: h.id, code: h.code, avenue: h.avenue, avenueSlug: h.avenue_slug,
    latitude: h.latitude, longitude: h.longitude, landmark: h.landmark || null,
    headName: h.head_name, headPhone: h.head_phone, androidCount: h.android_count || 0,
    prospecteurId: h.prospecteur_id, prospecteurName: h.prospecteur_name,
    source: h.source,
    zone: h.zone === "proche" ? "proche" : "loin",
    createdAt: h.created_at ? { seconds: h.created_at } : null,
    updatedAt: h.updated_at ? { seconds: h.updated_at } : null,
    memberCount: persons.length,
    persons
  };
}

async function presenceHeartbeat(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, u.id).run();
  return json({ success: true });
}

async function presenceOffline(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  await env.DB.prepare("UPDATE users SET last_seen = 0 WHERE id = ?").bind(u.id).run();
  return json({ success: true });
}

async function getConfig(request, env) {
  const cfg = await getGlobalConfig(env);
  return json({ success: true, config: cfg });
}

async function staffUpdateConfig(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false, message: "Réservé au gérant." }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const patch = {};
  if (body.minOrderProche !== undefined) {
    const v = Number(body.minOrderProche);
    if (!isFinite(v) || v < 0) return json({ success: false, message: "Minimum proche invalide." }, 400);
    patch.minOrderProche = Math.round(v);
  }
  if (body.minOrderLoin !== undefined) {
    const v = Number(body.minOrderLoin);
    if (!isFinite(v) || v < 0) return json({ success: false, message: "Minimum loin invalide." }, 400);
    patch.minOrderLoin = Math.round(v);
  }
  if (body.deliveryPromo !== undefined) {
    const v = Number(body.deliveryPromo);
    if (!isFinite(v) || v < 0) return json({ success: false, message: "Frais de livraison invalides." }, 400);
    patch.deliveryPromo = Math.round(v);
  }
  if (!Object.keys(patch).length) return json({ success: false, message: "Rien à modifier." }, 400);
  const next = await setGlobalConfig(env, patch);
  await syncBroadcast(env, { type: "config_updated", config: next });
  return json({ success: true, config: next, message: "Configuration mise à jour." });
}

async function register(request, env) {
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const firstName = String(body.firstName || "").trim(), phone = String(body.phone || "").trim(), password = body.password;
  if (!firstName || firstName.length > 60) return json({ success: false, message: "Prénom invalide." }, 400);
  if (!/^243[0-9]{9}$/.test(phone)) return json({ success: false, message: "Le numéro doit commencer par 243 et contenir 12 chiffres." }, 400);
  if (typeof password !== "string" || password.length < 8 || password.length > 128) return json({ success: false, message: "Le mot de passe doit contenir entre 8 et 128 caractères." }, 400);
  const email = `${phone}@gmail.com`;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(phone).first();
  if (existing) return json({ success: false, message: "Ce numéro possède déjà un compte." }, 409);
  const passwordHash = await hashPassword(password);
  const userId = crypto.randomUUID();
  try {
    await env.DB.prepare(`INSERT INTO users (id, name, first_name, phone, email, password_hash, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'nouveau', ?, ?, 0, ?)`)
      .bind(userId, firstName, firstName, phone, email, passwordHash, DISCOUNT_RATE, "FLY" + phone.slice(-4) + Math.random().toString(36).substring(2, 5).toUpperCase(), Math.floor(Date.now() / 1000)).run();
  } catch (err) {
    console.error("REGISTER INSERT ERROR:", err);
    return json({ success: false, message: "REGISTER_ERROR: " + (err.message || String(err)) }, 500);
  }
  const token = await createSession(env, userId);
  return json({ success: true, message: "Compte créé avec succès.", user: { id: userId, firstName, phone, email } }, 201, { "Set-Cookie": cookieHeader(token) });
}

async function login(request, env) {
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim(), password = body.password;
  if (!/^243[0-9]{9}$/.test(phone) || typeof password !== "string" || password.length === 0) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
  const user = await env.DB.prepare("SELECT id, name, first_name, phone, email, password_hash, blocked FROM users WHERE phone = ? LIMIT 1").bind(phone).first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
  if (user.blocked) return json({ success: false, message: "Ce compte est bloqué." }, 403);
  const token = await createSession(env, user.id);
  return json({ success: true, message: "Connexion réussie.", user: publicUser(user) }, 200, { "Set-Cookie": cookieHeader(token) });
}

async function me(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, authenticated: false, message: "Utilisateur non connecté." }, 401);
  const token = getCookie(request);
  return json({ success: true, authenticated: true, user: publicUser(user) }, 200, { "Set-Cookie": cookieHeader(token) });
}

async function logout(request, env) {
  const token = getCookie(request);
  const u = token ? await getAuthenticatedUser(request, env) : null;
  if (u) await env.DB.prepare("UPDATE users SET last_seen = 0 WHERE id = ?").bind(u.id).run();
  if (token) {
    const tokenHash = await sha256(token);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return json({ success: true, message: "Déconnexion réussie." }, 200, { "Set-Cookie": clearCookie() });
}

async function updatePhone(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim();
  if (!/^243[0-9]{9}$/.test(phone)) return json({ success: false, message: "Numéro invalide." }, 400);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? AND id != ? LIMIT 1").bind(phone, user.id).first();
  if (existing) return json({ success: false, message: "Ce numéro est déjà utilisé." }, 409);
  await env.DB.prepare("UPDATE users SET phone = ?, email = ?, phone_changed_at = ? WHERE id = ?").bind(phone, `${phone}@gmail.com`, Math.floor(Date.now() / 1000), user.id).run();
  return json({ success: true, message: "Téléphone modifié." });
}

async function updatePassword(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const oldPassword = String(body.oldPassword || ""), newPassword = String(body.newPassword || "");
  if (newPassword.length < 8 || newPassword.length > 128) return json({ success: false, message: "Le nouveau mot de passe doit contenir entre 8 et 128 caractères." }, 400);
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  if (!row || !row.password_hash || !(await verifyPassword(oldPassword, row.password_hash))) return json({ success: false, message: "Mot de passe actuel incorrect." }, 401);
  const newHash = await hashPassword(newPassword);
  await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(newHash, user.id).run();
  return json({ success: true, message: "Mot de passe modifié." });
}

async function profile(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const row = await env.DB.prepare(`
    SELECT id, name, first_name, phone, email, points, tier, discount_rate, promo_code, order_count,
           conso_prize, parrain_prize, first_delivered_at, phone_changed_at, referrals, year_reset_at
    FROM users WHERE id = ? LIMIT 1
  `).bind(user.id).first();
  if (!row) return json({ success: false, message: "Profil introuvable." }, 404);
  let referrals = []; try { referrals = row.referrals ? JSON.parse(row.referrals) : []; } catch {}
  let household = null;
  const hRow = await getHouseholdForClient(env, user.id);
  if (hRow) {
    const hFull = await getHouseholdFull(env, hRow.id);
    if (hFull) {
      household = {
        id: hFull.id, code: hFull.code, avenue: hFull.avenue, landmark: hFull.landmark,
        memberCount: hFull.memberCount,
        zone: hFull.zone,
        latitude: hFull.latitude, longitude: hFull.longitude
      };
    }
  }
  const cfg = await getGlobalConfig(env);
  return json({
    ...publicUser(row), points: row.points || 0, tier: row.tier || "nouveau",
    discountRate: cfg.discountRate, promoCode: row.promo_code || "RAPIDO-—",
    orderCount: row.order_count || 0, consoPrize: row.conso_prize || 0, parrainPrize: row.parrain_prize || 0,
    firstDeliveredAt: row.first_delivered_at || null,
    phoneChangedAt: row.phone_changed_at || null, referrals,
    yearResetAt: row.year_reset_at || new Date().getFullYear(),
    household,
    minOrderProche: cfg.minOrderProche,
    minOrderLoin: cfg.minOrderLoin,
    deliveryPromo: cfg.deliveryPromo,
    orderCeiling: ORDER_CEILING
  });
}

async function products(request, env) {
  const rows = await env.DB.prepare('SELECT id, name, price, image, category, stock, unit, "desc" as description FROM product ORDER BY name ASC').all();
  const list = (rows.results || []).map(p => ({ id: p.id, name: p.name, price: Number(p.price) || 0, image: p.image || "", category: p.category || "Alimentation", stock: Number(p.stock) || 0, unit: p.unit || "pièce", desc: p.description || "" }));
  return json({ success: true, products: list });
}

function genOrderCode() { const d = new Date(); return `RPD-${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`; }
const genDeliveryCode = () => String(Math.floor(1000 + 9000 * Math.random()));

async function createOrder(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const items = Array.isArray(body.items) ? body.items : [];
  const subtotal = Number(body.subtotal) || 0;
  const address = String(body.address || "").trim(), points = Number(body.points) || Math.floor(subtotal / 1000);
  if (!items.length) return json({ success: false, message: "Panier vide." }, 400);
  if (address.length < 5) return json({ success: false, message: "Adresse invalide." }, 400);
  const cfg = await getGlobalConfig(env);
  const household = await getHouseholdForClient(env, user.id);
  const zone = household && household.zone === "proche" ? "proche" : "loin";
  const minOrder = zone === "proche" ? cfg.minOrderProche : cfg.minOrderLoin;
  if (subtotal < minOrder) return json({ success: false, message: "Montant inférieur au minimum (" + (zone === "proche" ? "proche" : "loin") + ") de " + minOrder + " FC." }, 400);
  if (subtotal > ORDER_CEILING) return json({ success: false, message: "Plafond dépassé (" + ORDER_CEILING + " FC)." }, 400);
  const profileRow = await env.DB.prepare("SELECT points, name, phone FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  const delivery = cfg.deliveryPromo ?? DELIVERY_PROMO;
  const total = Math.max(0, subtotal) + delivery;
  const orderId = crypto.randomUUID(), orderCode = genOrderCode(), deliveryCode = genDeliveryCode(), now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(`
    INSERT INTO orders (id, user_id, user_name, user_phone, order_code, delivery_code, items, subtotal, delivery, total, address, status, points, discount_rate, delivery_promo, delivery_slot, editable_until, created_at, household_id, household_code, delivery_latitude, delivery_longitude, delivery_landmark, zone)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    orderId, user.id, profileRow?.name || "", profileRow?.phone || "", orderCode, deliveryCode,
    JSON.stringify(items), subtotal, delivery, total, address, points,
    cfg.discountRate, 1, "standard", now + 600, now,
    household?.id || null, household?.code || null,
    household?.latitude || null, household?.longitude || null, household?.landmark || null,
    zone
  ).run();
  const newPoints = (profileRow?.points || 0) + points;
  await env.DB.prepare("UPDATE users SET points = ?, tier = ?, order_count = COALESCE(order_count, 0) + 1 WHERE id = ?").bind(newPoints, getTier(newPoints).id, user.id).run();
  await syncBroadcast(env, {
    type: "order_created",
    orderId,
    orderCode,
    status: "ordered",
    total,
    zone,
    userName: profileRow?.name || "",
    createdAt: now
  });
  return json({ success: true, message: "Commande enregistrée.", orderId, orderCode, deliveryCode, zone });
}

async function listOrders(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const rows = await env.DB.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(user.id).all();
  const list = (rows.results || []).map(o => {
    let items = []; try { items = o.items ? JSON.parse(o.items) : []; } catch {}
    return { id: o.id, userId: o.user_id, userName: o.user_name, userPhone: o.user_phone, orderCode: o.order_code, deliveryCode: o.delivery_code, items, subtotal: o.subtotal, delivery: o.delivery, total: o.total, address: o.address, status: o.status, points: o.points, discountRate: o.discount_rate, deliveryPromo: !!o.delivery_promo, deliverySlot: o.delivery_slot, deliveryUserName: o.delivery_user_name || null, deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null, editableUntil: o.editable_until ? new Date(o.editable_until * 1000).toISOString() : null, createdAt: o.created_at ? { seconds: o.created_at } : null, householdId: o.household_id || null, householdCode: o.household_code || null, householdLandmark: o.delivery_landmark || null, zone: o.zone || "loin" };
  });
  return json({ success: true, orders: list });
}

async function updateOrder(request, env, orderId) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
  if (!existing) return json({ success: false, message: "Commande introuvable." }, 404);
  if (!["ordered","pending","verification","confirmed"].includes(existing.status)) return json({ success: false, message: "Modification impossible à ce stade." }, 400);
  if (existing.editable_until && existing.editable_until < Math.floor(Date.now() / 1000)) return json({ success: false, message: "Délai dépassé." }, 400);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const items = Array.isArray(body.items) ? body.items : [], subtotal = Number(body.subtotal) || 0, delivery = Number(body.delivery) || 0, total = Number(body.total) || 0, address = String(body.address || "").trim();
  if (!items.length) return json({ success: false, message: "Panier vide." }, 400);
  if (address.length < 5) return json({ success: false, message: "Adresse invalide." }, 400);
  const cfg = await getGlobalConfig(env);
  const household = await getHouseholdForClient(env, user.id);
  const zone = household && household.zone === "proche" ? "proche" : "loin";
  const minOrder = zone === "proche" ? cfg.minOrderProche : cfg.minOrderLoin;
  if (subtotal < minOrder) return json({ success: false, message: "Montant inférieur au minimum " + (zone === "proche" ? "proche" : "loin") + " de " + minOrder + " FC." }, 400);
  if (subtotal > ORDER_CEILING) return json({ success: false, message: "Plafond dépassé (" + ORDER_CEILING + " FC)." }, 400);
  await env.DB.prepare("UPDATE orders SET items = ?, subtotal = ?, delivery = ?, total = ?, address = ?, zone = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(items), subtotal, delivery, total, address, zone, Math.floor(Date.now() / 1000), orderId).run();
  await syncBroadcast(env, {
    type: "order_updated",
    orderId,
    status: existing.status,
    updatedAt: Math.floor(Date.now() / 1000)
  });
  return json({ success: true, message: "Commande modifiée." });
}

async function cancelOrder(request, env, orderId) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
  if (!existing) return json({ success: false, message: "Commande introuvable." }, 404);
  if (["delivered_paid","cancelled"].includes(existing.status)) return json({ success: false, message: "Commande déjà terminée." }, 400);
  await env.DB.prepare("UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), orderId).run();
  await syncBroadcast(env, {
    type: "order_cancelled",
    orderId,
    status: "cancelled"
  });
  return json({ success: true, message: "Commande annulée." });
}

async function exchangeWinner(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const productId = String(body.productId || "").trim();
  const price = Number(body.price) || 0;
  const name = String(body.name || "").trim();
  const image = String(body.image || "").trim();
  if (!productId) return json({ success: false, message: "Produit invalide." }, 400);
  if (price <= 0) return json({ success: false, message: "Prix invalide." }, 400);
  const u = await env.DB.prepare("SELECT conso_prize FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  const balance = u?.conso_prize || 0;
  if (balance < price) return json({ success: false, message: "Solde insuffisant." }, 400);
  const orderId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const code = "WIN-" + String(now).slice(-6) + "-" + Math.random().toString(36).substring(2, 6).toUpperCase();
  await env.DB.prepare("UPDATE users SET conso_prize = conso_prize - ? WHERE id = ?").bind(price, user.id).run();
  await env.DB.prepare(`
    INSERT INTO winner_orders (id, user_id, product_id, product_name, product_image, price, status, code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).bind(orderId, user.id, productId, name, image, price, code, now).run();
  return json({ success: true, message: "Réservation enregistrée.", id: orderId, code, productName: name, price });
}

async function listWinnerOrders(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const rows = await env.DB.prepare("SELECT * FROM winner_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(user.id).all();
  const list = (rows.results || []).map(o => ({
    id: o.id, productId: o.product_id, productName: o.product_name || "—",
    productImage: o.product_image || "", price: o.price, status: o.status || "pending",
    code: o.code || null, createdAt: o.created_at ? { seconds: o.created_at } : null
  }));
  return json({ success: true, orders: list });
}

async function staffMe(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false, authenticated: false }, 401);
  const row = await env.DB.prepare("SELECT id, name, first_name, phone, email, role, prospection_mode, camp_start FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!row || !STAFF_ROLES.includes(row.role)) return json({ success: false, message: "Réservé au staff." }, 403);
  return json({ success: true, authenticated: true, user: { id: row.id, name: row.name, firstName: row.first_name, phone: row.phone, email: row.email, role: row.role, prospectionMode: !!row.prospection_mode, campStart: row.camp_start } });
}

async function staffUpdateProfile(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const name = String(body.name || "").trim();
  if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
  await env.DB.prepare("UPDATE users SET name = ?, first_name = ? WHERE id = ?").bind(name, name, u.id).run();
  return json({ success: true, message: "Profil modifié." });
}

async function staffLogin(request, env) {
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim(), password = body.password;
  if (!/^\d{9}$/.test(phone) || typeof password !== "string" || password.length === 0) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
  const fullPhone = "243" + phone;
  const user = await env.DB.prepare("SELECT id, name, first_name, phone, email, password_hash, role, blocked FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
  if (user.blocked) return json({ success: false, message: "Ce compte est bloqué." }, 403);
  if (!STAFF_ROLES.includes(user.role)) return json({ success: false, message: "Cette app est réservée à l'équipe." }, 403);
  const token = await createSession(env, user.id);
  return json({ success: true, message: "Connexion réussie.", user: { id: user.id, name: user.name || user.first_name, phone: user.phone, role: user.role } }, 200, { "Set-Cookie": cookieHeader(token) });
}

async function staffOrders(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false, message: "Non authentifié." }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  let rows;
  if (profileRow.role === "livreur") rows = await env.DB.prepare("SELECT * FROM orders WHERE status IN ('ready','delivering') ORDER BY created_at DESC LIMIT 100").all();
  else { const start = new Date(); start.setHours(0, 0, 0, 0); rows = await env.DB.prepare("SELECT * FROM orders WHERE created_at >= ? ORDER BY created_at DESC LIMIT 200").bind(Math.floor(start.getTime() / 1000)).all(); }
  const list = (rows.results || []).map(o => {
    let items = []; try { items = o.items ? JSON.parse(o.items) : []; } catch {}
    return { id: o.id, userId: o.user_id, userName: o.user_name, userPhone: o.user_phone, orderCode: o.order_code, deliveryCode: o.delivery_code, items, subtotal: o.subtotal, delivery: o.delivery, total: o.total, address: o.address, addressAvenue: o.address_avenue || null, addressNumber: o.address_number || null, status: o.status, points: o.points, discountRate: o.discount_rate, deliveryPromo: !!o.delivery_promo, deliverySlot: o.delivery_slot, deliveryUserName: o.delivery_user_name || null, deliveryCodeAttempts: o.delivery_code_attempts || 0, tourneeId: o.tournee_id, tourneeCode: o.tournee_code, tourneeOrdre: o.tournee_ordre, approvisionneurName: o.approvisionneur_name || null, deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null, createdAt: o.created_at ? { seconds: o.created_at } : null, householdId: o.household_id || null, householdCode: o.household_code || null, deliveryLatitude: o.delivery_latitude || null, deliveryLongitude: o.delivery_longitude || null, deliveryLandmark: o.delivery_landmark || null, zone: o.zone || "loin" };
  });
  return json({ success: true, orders: list });
}

async function staffPurgeCancelled(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false, message: "Réservé au gérant." }, 403);
  const r = await env.DB.prepare("DELETE FROM orders WHERE status = 'cancelled'").run();
  await syncBroadcast(env, { type: "orders_purged" });
  return json({ success: true, deleted: r.meta?.changes || 0 });
}

async function staffAdvance(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const existing = await env.DB.prepare("SELECT id, status FROM orders WHERE id = ? LIMIT 1").bind(id).first();
  if (!existing) return json({ success: false, message: "Introuvable." }, 404);
  const now = Math.floor(Date.now() / 1000);
  let fields;
  if (profileRow.role === "gerant" && ["ordered","pending","verification"].includes(existing.status)) fields = { status: "confirmed", confirmed_at: now, confirmed_by: u.id };
  else if (profileRow.role === "approvisionneur" && existing.status === "confirmed") fields = { status: "supplying", supplying_at: now, approvisionneur_id: u.id, approvisionneur_name: profileRow.name || "" };
  else if (profileRow.role === "approvisionneur" && existing.status === "supplying") fields = { status: "ready", ready_at: now, approvisionneur_id: u.id, approvisionneur_name: profileRow.name || "" };
  else if (profileRow.role === "livreur" && existing.status === "ready") fields = { status: "delivering", delivering_at: now, delivery_user_id: u.id, delivery_user_name: profileRow.name || "" };
  else return json({ success: false, message: "Transition invalide." }, 400);
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE orders SET ${keys.map(k => k + " = ?").join(", ")} WHERE id = ?`).bind(...keys.map(k => fields[k]), id).run();
  await syncBroadcast(env, {
    type: "order_status",
    orderId: id,
    status: fields.status
  });
  return json({ success: true, status: fields.status });
}

async function staffValidateCode(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "livreur") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { body = {}; }
  const code = String(body.code || "").trim();
  if (!/^\d{4}$/.test(code)) return json({ success: false, message: "Code invalide." }, 400);
  const o = await env.DB.prepare("SELECT * FROM orders WHERE id = ? LIMIT 1").bind(id).first();
  if (!o) return json({ success: false }, 404);
  if (o.status !== "delivering") return json({ success: false, message: "Statut incorrect." }, 400);
  if ((o.delivery_code_attempts || 0) >= MAX_CODE_ATTEMPTS) return json({ success: false, message: "Trop d'essais." }, 403);
  if (code !== String(o.delivery_code)) {
    await env.DB.prepare("UPDATE orders SET delivery_code_attempts = ? WHERE id = ?").bind((o.delivery_code_attempts || 0) + 1, id).run();
    return json({ success: false, message: "Code incorrect.", attempts: (o.delivery_code_attempts || 0) + 1 }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  let householdId = o.household_id || null;
  let householdCode = o.household_code || null;
  let deliveryLatitude = o.delivery_latitude || null;
  let deliveryLongitude = o.delivery_longitude || null;
  let deliveryLandmark = o.delivery_landmark || null;
  if (!householdId && body.newHousehold && typeof body.newHousehold === "object") {
    const nh = body.newHousehold;
    const avenue = String(nh.avenue || o.address || "").trim() || "Adresse inconnue";
    try {
      const slugUsed = {};
      const codeGen = await generateHouseholdCode(env, avenue, slugUsed);
      householdId = crypto.randomUUID();
      await env.DB.prepare(`
        INSERT INTO households (id, code, avenue, avenue_slug, latitude, longitude, landmark, head_name, head_phone, android_count, prospecteur_id, prospecteur_name, source, created_at, zone)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'livraison', ?, ?)
      `).bind(
        householdId, codeGen.code, avenue, codeGen.slug,
        Number(nh.latitude) || null, Number(nh.longitude) || null, String(nh.landmark || "").trim() || null,
        String(nh.headName || o.user_name || "").trim() || null,
        String(nh.headPhone || o.user_phone || "").trim() || null,
        u.id, profileRow.name || "", now,
        nh.zone === "proche" ? "proche" : "loin"
      ).run();
      householdCode = codeGen.code;
      deliveryLatitude = Number(nh.latitude) || null;
      deliveryLongitude = Number(nh.longitude) || null;
      deliveryLandmark = String(nh.landmark || "").trim() || null;
      if (o.user_id) {
        await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, 'chef', 'livraison', ?, ?)")
          .bind(crypto.randomUUID(), householdId, o.user_id, o.user_name || "", o.user_phone || "", u.id, now).run();
      }
    } catch (err) {
      console.error("HOUSEHOLD CREATE ERROR:", err);
      return json({ success: false, message: "Erreur ménage: " + (err.message || String(err)) }, 500);
    }
  } else if (body.existingHouseholdId) {
    const h = await env.DB.prepare("SELECT * FROM households WHERE id = ? LIMIT 1").bind(body.existingHouseholdId).first();
    if (h) {
      householdId = h.id;
      householdCode = h.code;
      deliveryLatitude = h.latitude;
      deliveryLongitude = h.longitude;
      deliveryLandmark = h.landmark || null;
      const existingLink = await env.DB.prepare("SELECT id FROM persons WHERE client_id = ? LIMIT 1").bind(o.user_id).first();
      if (!existingLink) {
        const isChef = !(h.head_phone && o.user_phone && h.head_phone === o.user_phone);
        await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'livraison', ?, ?)")
          .bind(crypto.randomUUID(), h.id, o.user_id, o.user_name || "", o.user_phone || "", isChef ? "chef" : "membre", u.id, now).run();
      }
    }
  }
  await env.DB.prepare(`
    UPDATE orders SET status = 'delivered_paid', delivered_at = ?, delivered_by = ?, delivery_user_name = ?,
      delivery_status = 'validated', household_id = ?, household_code = ?,
      delivery_latitude = ?, delivery_longitude = ?, delivery_landmark = ?
    WHERE id = ?
  `).bind(now, u.id, profileRow.name || "", householdId, householdCode, deliveryLatitude, deliveryLongitude, deliveryLandmark, id).run();
  await syncBroadcast(env, {
    type: "order_delivered",
    orderId: id,
    status: "delivered_paid",
    householdId,
    householdCode
  });
  return json({ success: true, status: "delivered_paid", householdId, householdCode });
}

async function staffTournees(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !["gerant","livreur"].includes(profileRow.role)) return json({ success: false }, 403);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const rows = await env.DB.prepare("SELECT * FROM tournees WHERE created_at >= ? ORDER BY created_at DESC LIMIT 100").bind(Math.floor(start.getTime() / 1000)).all();
  const list = (rows.results || []).map(t => ({ id: t.id, code: t.code, status: t.status, orderIds: JSON.parse(t.order_ids || "[]"), totalEncaissement: t.total_encaissement, totalLivrees: t.total_livrees, quartier: t.quartier, createdBy: t.created_by, startedAt: t.started_at ? { seconds: t.started_at } : null, completedAt: t.completed_at ? { seconds: t.completed_at } : null, createdAt: t.created_at ? { seconds: t.created_at } : null }));
  return json({ success: true, tournees: list });
}

async function staffCreateTournee(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds : [];
  if (orderIds.length < 2) return json({ success: false, message: "Sélectionnez 2 commandes min." }, 400);
  const placeholders = orderIds.map(() => "?").join(",");
  const orders = await env.DB.prepare(`SELECT id, status, total, order_code FROM orders WHERE id IN (${placeholders})`).bind(...orderIds).all();
  const list = orders.results || [];
  if (list.length !== orderIds.length) return json({ success: false, message: "Commande introuvable." }, 404);
  if (list.some(o => o.status !== "ready")) return json({ success: false, message: "Seules les prêtes." }, 400);
  const total = list.reduce((s, o) => s + (o.total || 0), 0);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const count = await env.DB.prepare("SELECT COUNT(*) as n FROM tournees WHERE created_at >= ?").bind(Math.floor(start.getTime() / 1000)).first();
  const code = "TRN-" + String((count?.n || 0) + 1).padStart(3, "0");
  const id = crypto.randomUUID(), now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT INTO tournees (id, code, status, created_by, order_ids, total_encaissement, quartier, created_at) VALUES (?, ?, 'en_attente', ?, ?, ?, ?, ?)").bind(id, code, u.id, JSON.stringify(orderIds), total, body.quartier || "", now).run();
  const sorted = [...list].sort((a, b) => (a.order_code || "").localeCompare(b.order_code || ""));
  for (let i = 0; i < sorted.length; i++) {
    await env.DB.prepare("UPDATE orders SET tournee_id = ?, tournee_code = ?, tournee_ordre = ? WHERE id = ?").bind(id, code, i + 1, sorted[i].id).run();
  }
  await syncBroadcast(env, {
    type: "tournee_created",
    tourneeId: id,
    code,
    orderIds
  });
  return json({ success: true, id, code, message: "Tournée créée." });
}

async function staffStartTournee(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "livreur") return json({ success: false }, 403);
  const t = await env.DB.prepare("SELECT * FROM tournees WHERE id = ? LIMIT 1").bind(id).first();
  if (!t) return json({ success: false }, 404);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE tournees SET status = 'en_cours', started_at = ?, started_by = ? WHERE id = ?").bind(now, u.id, id).run();
  const orderIds = JSON.parse(t.order_ids || "[]");
  for (const oid of orderIds) {
    await env.DB.prepare("UPDATE orders SET status = 'delivering', delivering_at = ?, delivery_user_id = ?, delivery_user_name = ? WHERE id = ?").bind(now, u.id, profileRow.name || "", oid).run();
  }
  await syncBroadcast(env, {
    type: "tournee_started",
    tourneeId: id,
    code: t.code,
    orderIds
  });
  return json({ success: true });
}

async function staffFinishTournee(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "livreur") return json({ success: false }, 403);
  await env.DB.prepare("UPDATE tournees SET status = 'terminee', completed_at = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), id).run();
  await syncBroadcast(env, {
    type: "tournee_finished",
    tourneeId: id
  });
  return json({ success: true });
}

async function staffProducts(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const rows = await env.DB.prepare('SELECT id, name, price, image, category, stock, unit, "desc" as description FROM product').all();
  return json({ success: true, products: rows.results || [] });
}

async function staffUpdateProduct(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  await env.DB.prepare('UPDATE product SET name = ?, category = ?, price = ?, stock = ?, unit = ?, image = ?, "desc" = ? WHERE id = ?').bind(body.name || "", body.category || "", Number(body.price) || 0, Number(body.stock) || 0, body.unit || "pièce", body.image || "", body.desc || "", id).run();
  return json({ success: true });
}

async function staffTeam(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const rows = await env.DB.prepare("SELECT id, name, first_name, phone, email, role FROM users WHERE role IN ('gerant','approvisionneur','livreur')").all();
  return json({ success: true, team: rows.results || [] });
}

async function staffTeamList(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false, message: "Réservé au gérant." }, 403);
  const rows = await env.DB.prepare("SELECT id, name, first_name, phone, role, blocked FROM users WHERE role IN ('approvisionneur','livreur') ORDER BY created_at DESC LIMIT 100").all();
  const list = (rows.results || []).map(x => ({
    id: x.id, name: x.name || x.first_name || "", phone: x.phone || "",
    role: x.role, blocked: !!x.blocked
  }));
  return json({ success: true, team: list });
}

async function staffTeamAdd(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false, message: "Réservé au gérant." }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").replace(/\D/g, "");
  const password = String(body.password || "");
  const role = String(body.role || "");
  if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
  if (!/^\d{9}$/.test(phone)) return json({ success: false, message: "Téléphone invalide (9 chiffres)." }, 400);
  if (password.length < 6) return json({ success: false, message: "Mot de passe : 6 caractères min." }, 400);
  if (!["approvisionneur","livreur"].includes(role)) return json({ success: false, message: "Rôle invalide." }, 400);
  const fullPhone = "243" + phone;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (existing) return json({ success: false, message: "Ce numéro existe déjà." }, 409);
  const hash = await hashPassword(password);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'nouveau', ?, ?, 0, ?, 0)"
  ).bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, role, DISCOUNT_RATE, "STAFF" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Membre ajouté." });
}

async function staffTeamBlock(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const blocked = body.blocked ? 1 : 0;
  await env.DB.prepare("UPDATE users SET blocked = ? WHERE id = ? AND role IN ('approvisionneur','livreur')").bind(blocked, id).run();
  return json({ success: true, blocked: !!blocked });
}

async function staffTeamUpdate(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const row = await env.DB.prepare("SELECT id, role FROM users WHERE id = ? LIMIT 1").bind(id).first();
  if (!row || !["approvisionneur","livreur"].includes(row.role)) return json({ success: false, message: "Membre introuvable." }, 404);
  const updates = [], values = [];
  if (body.name !== undefined && String(body.name).trim().length >= 2) { updates.push("name = ?", "first_name = ?"); values.push(String(body.name).trim(), String(body.name).trim()); }
  if (body.phone !== undefined) {
    const ph = String(body.phone).replace(/\D/g, "");
    if (!/^\d{9}$/.test(ph)) return json({ success: false, message: "Téléphone invalide." }, 400);
    updates.push("phone = ?", "email = ?"); values.push("243" + ph, "243" + ph + "@rapidodrc.app");
  }
  if (body.password && String(body.password).length >= 6) { updates.push("password_hash = ?"); values.push(await hashPassword(String(body.password))); }
  if (!updates.length) return json({ success: false, message: "Rien à modifier." }, 400);
  values.push(id);
  await env.DB.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).bind(...values).run();
  return json({ success: true, message: "Membre modifié." });
}

async function staffClearMeeting(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false, message: "Réservé au gérant." }, 403);
  await syncBroadcast(env, { type: "meeting_clear" });
  return json({ success: true });
}

async function staffPresence(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const now = Math.floor(Date.now() / 1000);
  const onlineThreshold = 60;
  const rows = await env.DB.prepare(`
    SELECT p.client_id, p.household_id, p.name, p.phone, p.role,
           h.code AS household_code, h.avenue AS household_avenue,
           u.last_seen AS last_seen
    FROM persons p
    LEFT JOIN households h ON h.id = p.household_id
    LEFT JOIN users u ON u.id = p.client_id
  `).all();
  const list = (rows.results || []).map(r => ({
    clientId: r.client_id, householdId: r.household_id, name: r.name, phone: r.phone, role: r.role,
    householdCode: r.household_code, householdAvenue: r.household_avenue,
    lastSeen: r.last_seen || 0,
    online: r.last_seen && (now - r.last_seen) < onlineThreshold
  }));
  return json({ success: true, presence: list });
}

async function staffPresenceHeartbeat(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, u.id).run();
  return json({ success: true });
}

async function staffInvite(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const name = String(body.name || "").trim(), phone = String(body.phone || "").replace(/\D/g, ""), password = String(body.password || ""), role = String(body.role || "");
  if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
  if (!/^\d{9}$/.test(phone)) return json({ success: false, message: "Téléphone invalide." }, 400);
  if (password.length < 6) return json({ success: false, message: "Mot de passe min 6 car." }, 400);
  if (!["approvisionneur","livreur"].includes(role)) return json({ success: false, message: "Rôle invalide." }, 400);
  const fullPhone = "243" + phone;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (existing) return json({ success: false, message: "Compte existant." }, 409);
  const hash = await hashPassword(password);
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'nouveau', ?, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@gmail.com", hash, role, DISCOUNT_RATE, "STAFF" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Compte créé." });
}

async function staffProspects(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const since = Math.floor(Date.now() / 1000) - 90 * 86400;
  const rows = await env.DB.prepare("SELECT * FROM prospects WHERE created_at >= ? ORDER BY created_at DESC LIMIT 300").bind(since).all();
  const list = (rows.results || []).map(p => ({
    id: p.id, headName: p.head_name, phone: p.phone, avenue: p.avenue, parcel: p.parcel,
    androidCount: p.android_count, accounts: JSON.parse(p.accounts || "[]"),
    countable: !!p.countable, status: p.status, note: p.note,
    prospecteurId: p.prospecteur_id, prospecteurName: p.prospecteur_name, prospecteurRole: p.prospecteur_role,
    createdAt: p.created_at ? { seconds: p.created_at } : null
  }));
  return json({ success: true, prospects: list });
}

async function staffCreateProspect(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const accounts = Array.isArray(body.accounts) ? body.accounts : [];
  const countable = accounts.length >= 2 && (Number(body.androidCount) || 0) >= 2;
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO prospects (id, head_name, phone, avenue, parcel, android_count, accounts, countable, status, note, prospecteur_id, prospecteur_name, prospecteur_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'validated', ?, ?, ?, ?, ?)").bind(id, body.headName || "", body.phone || "", body.avenue || "", body.parcel || "", Number(body.androidCount) || 0, JSON.stringify(accounts), countable ? 1 : 0, body.note || "", u.id, profileRow.name || "", profileRow.role, Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, countable });
}

async function staffCampagneToggle(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  if (body.enabled) await env.DB.prepare("UPDATE users SET prospection_mode = 1, camp_start = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), u.id).run();
  else await env.DB.prepare("UPDATE users SET prospection_mode = 0 WHERE id = ?").bind(u.id).run();
  return json({ success: true });
}

async function staffWinnerOrders(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const rows = await env.DB.prepare(`
    SELECT w.*, u.name as user_name, u.phone as user_phone
    FROM winner_orders w LEFT JOIN users u ON u.id = w.user_id
    ORDER BY w.created_at DESC LIMIT 200
  `).all();
  const list = (rows.results || []).map(o => ({
    id: o.id, userId: o.user_id, userName: o.user_name || "—", userPhone: o.user_phone || "—",
    productId: o.product_id, productName: o.product_name || "—", productImage: o.product_image || "",
    price: o.price, status: o.status || "pending", code: o.code || null,
    createdAt: o.created_at ? { seconds: o.created_at } : null
  }));
  return json({ success: true, winnerOrders: list });
}

async function staffUpdateWinnerOrder(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !["gerant","livreur"].includes(profileRow.role)) return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const next = String(body.status || "");
  if (!["pending","preparing","delivering","delivered","cancelled"].includes(next))
    return json({ success: false, message: "Statut invalide." }, 400);
  await env.DB.prepare("UPDATE winner_orders SET status = ? WHERE id = ?").bind(next, id).run();
  return json({ success: true, status: next });
}

async function staffHouseholds(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const url = new URL(request.url);
  const avenue = url.searchParams.get("avenue");
  let rows;
  if (avenue) rows = await env.DB.prepare("SELECT * FROM households WHERE avenue = ? ORDER BY created_at DESC LIMIT 500").bind(avenue).all();
  else rows = await env.DB.prepare("SELECT * FROM households ORDER BY created_at DESC LIMIT 500").all();
  const list = [];
  for (const h of (rows.results || [])) {
    const m = await env.DB.prepare("SELECT COUNT(*) as n FROM persons WHERE household_id = ?").bind(h.id).first();
    list.push({
      id: h.id, code: h.code, avenue: h.avenue, avenueSlug: h.avenue_slug,
      latitude: h.latitude, longitude: h.longitude, landmark: h.landmark || null,
      headName: h.head_name, headPhone: h.head_phone, androidCount: h.android_count || 0,
      prospecteurId: h.prospecteur_id, prospecteurName: h.prospecteur_name, source: h.source,
      zone: h.zone === "proche" ? "proche" : "loin",
      memberCount: m?.n || 0,
      createdAt: h.created_at ? { seconds: h.created_at } : null,
      updatedAt: h.updated_at ? { seconds: h.updated_at } : null
    });
  }
  return json({ success: true, households: list });
}

async function staffCreateHousehold(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const avenue = String(body.avenue || "").trim();
  if (!avenue) return json({ success: false, message: "Avenue requise." }, 400);
  const zone = body.zone === "proche" ? "proche" : "loin";
  const now = Math.floor(Date.now() / 1000);
  const slugUsed = {};
  const codeGen = await generateHouseholdCode(env, avenue, slugUsed);
  const id = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO households (id, code, avenue, avenue_slug, latitude, longitude, landmark, head_name, head_phone, android_count, prospecteur_id, prospecteur_name, source, created_at, zone)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
  `).bind(
    id, codeGen.code, avenue, codeGen.slug,
    Number(body.latitude) || null, Number(body.longitude) || null,
    String(body.landmark || "").trim() || null,
    String(body.headName || "").trim() || null,
    String(body.headPhone || "").trim() || null,
    profileRow.id, profileRow.name || "",
    body.source || (STAFF_ROLES.includes(profileRow.role) && profileRow.role !== "gerant" ? "prospection" : "gerant"),
    now, zone
  ).run();
  const persons = Array.isArray(body.persons) ? body.persons : [];
  for (const p of persons) {
    if (!p || (!p.name && !p.phone && !p.clientId)) continue;
    await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), id, p.clientId || null, String(p.name || "").trim() || null, String(p.phone || "").trim() || null, p.role === "chef" ? "chef" : "membre", "prospection", profileRow.id, now).run();
  }
  return json({ success: true, id, code: codeGen.code, message: "Ménage créé." });
}

async function staffUpdateHousehold(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const h = await env.DB.prepare("SELECT * FROM households WHERE id = ? LIMIT 1").bind(id).first();
  if (!h) return json({ success: false, message: "Ménage introuvable." }, 404);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const updates = [], values = [];
  const set = (col, val) => { updates.push(col + " = ?"); values.push(val); };
  if (body.avenue !== undefined && String(body.avenue).trim()) set("avenue", String(body.avenue).trim());
  if (body.latitude !== undefined) set("latitude", body.latitude === null ? null : Number(body.latitude));
  if (body.longitude !== undefined) set("longitude", body.longitude === null ? null : Number(body.longitude));
  if (body.landmark !== undefined) set("landmark", String(body.landmark || "").trim() || null);
  if (body.headName !== undefined) set("head_name", String(body.headName || "").trim() || null);
  if (body.headPhone !== undefined) set("head_phone", String(body.headPhone || "").trim() || null);
  if (body.zone !== undefined) set("zone", body.zone === "proche" ? "proche" : "loin");
  if (!updates.length) return json({ success: false, message: "Rien à modifier." }, 400);
  set("updated_at", Math.floor(Date.now() / 1000));
  values.push(id);
  await env.DB.prepare(`UPDATE households SET ${updates.join(", ")} WHERE id = ?`).bind(...values).run();
  return json({ success: true, message: "Ménage modifié." });
}

async function staffDeleteHousehold(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const h = await env.DB.prepare("SELECT id FROM households WHERE id = ? LIMIT 1").bind(id).first();
  if (!h) return json({ success: false, message: "Introuvable." }, 404);
  await env.DB.prepare("DELETE FROM persons WHERE household_id = ?").bind(id).run();
  await env.DB.prepare("DELETE FROM households WHERE id = ?").bind(id).run();
  return json({ success: true, message: "Ménage supprimé." });
}

async function staffHouseholdDetail(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const h = await getHouseholdFull(env, id);
  if (!h) return json({ success: false, message: "Introuvable." }, 404);
  const orders = await env.DB.prepare("SELECT id, order_code, total, status, created_at, delivered_at FROM orders WHERE household_id = ? ORDER BY created_at DESC LIMIT 50").bind(id).all();
  h.orders = (orders.results || []).map(o => ({
    id: o.id, orderCode: o.order_code, total: o.total, status: o.status,
    createdAt: o.created_at ? { seconds: o.created_at } : null,
    deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null
  }));
  return json({ success: true, household: h });
}

async function staffHouseholdLookup(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const url = new URL(request.url);
  const phoneRaw = String(url.searchParams.get("phone") || "").replace(/\D/g, "");
  if (!phoneRaw) return json({ success: false, message: "Téléphone requis." }, 400);
  const variants = new Set([phoneRaw]);
  if (phoneRaw.startsWith("243")) variants.add("0" + phoneRaw.slice(3));
  if (phoneRaw.startsWith("0")) { variants.add("243" + phoneRaw.slice(1)); variants.add(phoneRaw.slice(1)); }
  if (phoneRaw.length === 9) { variants.add("243" + phoneRaw); variants.add("0" + phoneRaw); }
  const arr = [...variants];
  const ph = arr.map(() => "?").join(",");
  const found = await env.DB.prepare(`SELECT DISTINCT household_id FROM persons WHERE phone IN (${ph}) LIMIT 5`).bind(...arr).all();
  const households = [];
  for (const row of (found.results || [])) {
    const h = await getHouseholdFull(env, row.household_id);
    if (h) households.push({ id: h.id, code: h.code, avenue: h.avenue, landmark: h.landmark, headName: h.headName, memberCount: h.memberCount, zone: h.zone });
  }
  if (!households.length) {
    const hDirect = await env.DB.prepare(`SELECT id FROM households WHERE head_phone IN (${ph}) LIMIT 5`).bind(...arr).all();
    for (const row of (hDirect.results || [])) {
      const h = await getHouseholdFull(env, row.id);
      if (h) households.push({ id: h.id, code: h.code, avenue: h.avenue, landmark: h.landmark, headName: h.headName, memberCount: h.memberCount, zone: h.zone });
    }
  }
  return json({ success: true, households });
}

async function staffClients(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const url = new URL(request.url);
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
  const rows = await env.DB.prepare(`
    SELECT u.id, u.name, u.first_name, u.phone, u.points, u.tier, u.order_count,
      p.household_id, p.role as household_role, p.name as person_name,
      h.code as household_code, h.avenue as household_avenue, h.head_name as household_head
    FROM users u
    LEFT JOIN persons p ON p.client_id = u.id
    LEFT JOIN households h ON h.id = p.household_id
    WHERE (u.role IS NULL OR u.role = '' OR u.role = 'client')
    ORDER BY u.created_at DESC
    LIMIT 500
  `).all();
  let list = (rows.results || []).map(c => ({
    id: c.id, name: c.name || c.first_name || "", phone: c.phone,
    points: c.points || 0, tier: c.tier || "nouveau", orderCount: c.order_count || 0,
    householdId: c.household_id || null,
    householdCode: c.household_code || null,
    householdAvenue: c.household_avenue || null,
    householdHead: c.household_head || null,
    householdRole: c.household_role || null
  }));
  if (q) list = list.filter(c => (c.name || "").toLowerCase().includes(q) || (c.phone || "").includes(q) || (c.householdCode || "").toLowerCase().includes(q));
  return json({ success: true, clients: list });
}

async function staffLinkClient(request, env, clientId) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const householdId = String(body.householdId || "").trim();
  if (!householdId) return json({ success: false, message: "householdId requis." }, 400);
  const h = await env.DB.prepare("SELECT * FROM households WHERE id = ? LIMIT 1").bind(householdId).first();
  if (!h) return json({ success: false, message: "Ménage introuvable." }, 404);
  const client = await env.DB.prepare("SELECT id, name, first_name, phone FROM users WHERE id = ? LIMIT 1").bind(clientId).first();
  if (!client) return json({ success: false, message: "Client introuvable." }, 404);
  const existing = await env.DB.prepare("SELECT id, household_id FROM persons WHERE client_id = ? LIMIT 1").bind(clientId).first();
  if (existing) {
    if (existing.household_id === householdId) return json({ success: true, message: "Déjà lié." });
    await env.DB.prepare("UPDATE persons SET household_id = ?, linked_by = ? WHERE id = ?").bind(householdId, profileRow.id, existing.id).run();
  } else {
    const isChef = !h.head_phone || (h.head_phone === client.phone);
    await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'manuel_gerant', ?, ?)")
      .bind(crypto.randomUUID(), householdId, clientId, client.name || client.first_name || "", client.phone || "", isChef ? "chef" : "membre", profileRow.id, Math.floor(Date.now() / 1000)).run();
    if (isChef && !h.head_phone) {
      await env.DB.prepare("UPDATE households SET head_name = COALESCE(head_name, ?), head_phone = COALESCE(head_phone, ?) WHERE id = ?")
        .bind(client.name || client.first_name || "", client.phone || "", householdId).run();
    }
  }
  return json({ success: true, message: "Client lié au ménage." });
}

async function staffUnlinkClient(request, env, clientId) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const existing = await env.DB.prepare("SELECT id FROM persons WHERE client_id = ? LIMIT 1").bind(clientId).first();
  if (!existing) return json({ success: true, message: "Déjà non lié." });
  await env.DB.prepare("DELETE FROM persons WHERE client_id = ?").bind(clientId).run();
  return json({ success: true, message: "Client délié." });
}

async function staffCreateHouseholdFromClient(request, env, clientId) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  const client = await env.DB.prepare("SELECT id, name, first_name, phone FROM users WHERE id = ? LIMIT 1").bind(clientId).first();
  if (!client) return json({ success: false, message: "Client introuvable." }, 404);
  let body; try { body = await request.json(); } catch { body = {}; }
  const avenue = String(body.avenue || "").trim();
  if (!avenue) return json({ success: false, message: "Avenue requise." }, 400);
  const zone = body.zone === "proche" ? "proche" : "loin";
  const now = Math.floor(Date.now() / 1000);
  const slugUsed = {};
  const codeGen = await generateHouseholdCode(env, avenue, slugUsed);
  const id = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO households (id, code, avenue, avenue_slug, latitude, longitude, landmark, head_name, head_phone, android_count, prospecteur_id, prospecteur_name, source, created_at, zone)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'gerant', ?, ?)
  `).bind(
    id, codeGen.code, avenue, codeGen.slug,
    Number(body.latitude) || null, Number(body.longitude) || null,
    String(body.landmark || "").trim() || null,
    client.name || client.first_name || "", client.phone || "",
    profileRow.id, profileRow.name || "", now, zone
  ).run();
  await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, 'chef', 'manuel_gerant', ?, ?)")
    .bind(crypto.randomUUID(), id, clientId, client.name || client.first_name || "", client.phone || "", profileRow.id, now).run();
  const persons = Array.isArray(body.persons) ? body.persons : [];
  for (const p of persons) {
    if (!p || (!p.name && !p.phone)) continue;
    await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, 'membre', 'manuel_gerant', ?, ?)")
      .bind(crypto.randomUUID(), id, p.clientId || null, String(p.name || "").trim() || null, String(p.phone || "").trim() || null, profileRow.id, now).run();
  }
  return json({ success: true, id, code: codeGen.code, message: "Ménage créé et client lié." });
}

async function staffAddPerson(request, env, householdId) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || !STAFF_ROLES.includes(profileRow.role)) return json({ success: false }, 403);
  const h = await env.DB.prepare("SELECT id FROM households WHERE id = ? LIMIT 1").bind(householdId).first();
  if (!h) return json({ success: false, message: "Ménage introuvable." }, 404);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  if (!body.name && !body.phone && !body.clientId) return json({ success: false, message: "Nom ou téléphone requis." }, 400);
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO persons (id, household_id, client_id, name, phone, role, source, linked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'manuel_gerant', ?, ?)")
    .bind(id, householdId, body.clientId || null, String(body.name || "").trim() || null, String(body.phone || "").trim() || null, body.role === "chef" ? "chef" : "membre", profileRow.id, Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Personne ajoutée." });
}

async function staffDeletePerson(request, env, personId) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "gerant") return json({ success: false }, 403);
  await env.DB.prepare("DELETE FROM persons WHERE id = ?").bind(personId).run();
  return json({ success: true, message: "Personne retirée." });
}

async function adminLogin(request, env) {
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim(), password = body.password;
  if (!/^\d{9}$/.test(phone) || typeof password !== "string" || password.length === 0)
    return json({ success: false, message: "Identifiants incorrects." }, 401);
  const fullPhone = "243" + phone;
  const user = await env.DB.prepare("SELECT id, name, phone, password_hash, role FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash)))
    return json({ success: false, message: "Identifiants incorrects." }, 401);
  if (user.role !== "admin")
    return json({ success: false, message: "Accès administrateur requis." }, 403);
  const token = await createSession(env, user.id);
  return json({ success: true, user: { id: user.id, name: user.name, phone: user.phone, role: user.role } }, 200, { "Set-Cookie": cookieHeader(token) });
}

async function adminMe(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false, authenticated: false }, 401);
  const row = await env.DB.prepare("SELECT id, name, phone, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!row || row.role !== "admin") return json({ success: false, message: "Accès admin requis." }, 403);
  return json({ success: true, authenticated: true, user: { id: row.id, name: row.name, phone: row.phone, role: row.role } });
}

async function adminCreateStaff(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "admin") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const name = String(body.name || "").trim(), phone = String(body.phone || "").replace(/\D/g, ""), password = String(body.password || ""), role = String(body.role || "");
  if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
  if (!/^\d{9}$/.test(phone)) return json({ success: false, message: "Téléphone invalide." }, 400);
  if (password.length < 6) return json({ success: false, message: "Mot de passe min 6 car." }, 400);
  if (!["gerant","approvisionneur","livreur"].includes(role)) return json({ success: false, message: "Rôle invalide." }, 400);
  const fullPhone = "243" + phone;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (existing) return json({ success: false, message: "Ce numéro est déjà inscrit." }, 409);
  const hash = await hashPassword(password);
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'nouveau', ?, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, role, DISCOUNT_RATE, "STAFF" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Compte créé." });
}

async function adminListStaff(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "admin") return json({ success: false }, 403);
  const rows = await env.DB.prepare("SELECT id, name, first_name, phone, email, role FROM users WHERE role IN ('admin','gerant','approvisionneur','livreur') ORDER BY created_at DESC LIMIT 200").all();
  return json({ success: true, staff: rows.results || [] });
}

async function adminCreateAdmin(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false, message: "Non authentifié." }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "admin") return json({ success: false, message: "Admin requis." }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").replace(/\D/g, "");
  const password = String(body.password || "");
  if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
  if (!/^\d{9}$/.test(phone)) return json({ success: false, message: "Téléphone invalide (9 chiffres)." }, 400);
  if (password.length < 6) return json({ success: false, message: "Mot de passe : 6 caractères minimum." }, 400);
  const fullPhone = "243" + phone;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (existing) return json({ success: false, message: "Ce numéro est déjà inscrit." }, 409);
  const hash = await hashPassword(password);
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, 'admin', 0, 'nouveau', ?, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, DISCOUNT_RATE, "ADMIN" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Compte admin créé." });
}

async function adminIA(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "admin") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const question = String(body.question || "").trim();
  if (!question) return json({ success: false, message: "Question vide." }, 400);
  const today = Math.floor(Date.now() / 1000) - 86400;
  const stats = await env.DB.prepare(`
    SELECT COUNT(*) as total_orders,
      SUM(CASE WHEN status = 'delivered_paid' THEN 1 ELSE 0 END) as delivered,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
      SUM(CASE WHEN status = 'delivered_paid' THEN total ELSE 0 END) as ca_delivered,
      SUM(total) as ca_total
    FROM orders WHERE created_at >= ?
  `).bind(today).first();
  const byStatus = await env.DB.prepare("SELECT status, COUNT(*) as n FROM orders WHERE created_at >= ? GROUP BY status").bind(today).all();
  const topLivreurs = await env.DB.prepare(`
    SELECT delivery_user_name, COUNT(*) as n, SUM(total) as ca
    FROM orders WHERE status = 'delivered_paid' AND created_at >= ? AND delivery_user_name IS NOT NULL
    GROUP BY delivery_user_name ORDER BY n DESC LIMIT 5
  `).bind(today).all();
  const context = {
    date: new Date().toISOString(),
    commandes_24h: stats?.total_orders || 0,
    livrees: stats?.delivered || 0,
    annulees: stats?.cancelled || 0,
    ca_livre: stats?.ca_delivered || 0,
    ca_total: stats?.ca_total || 0,
    par_statut: (byStatus.results || []).map(s => ({ status: s.status, count: s.n })),
    top_livreurs: (topLivreurs.results || []).map(l => ({ nom: l.delivery_user_name, livraisons: l.n, ca: l.ca }))
  };
  try {
    const r = await fetch("https://parent.netube-a97.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, userName: "Admin RAPIDOFLY", context, mode: "admin" })
    });
    if (!r.ok) return json({ success: false, message: "Erreur IA (" + r.status + ")." }, 502);
    const data = await r.json();
    return json({ success: true, answer: data.answer || "(réponse vide)" });
  } catch (e) {
    return json({ success: false, message: "IA indisponible : " + e.message }, 502);
  }
}

async function setupAdmin(request, env) {
  try {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
    const existing = await env.DB.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first();
    if (existing) return json({ success: false, message: "Un administrateur existe déjà. Cette route est désactivée." }, 403);
    const name = String(body.name || "").trim();
    const phone = String(body.phone || "").replace(/\D/g, "");
    const password = String(body.password || "");
    if (name.length < 2) return json({ success: false, message: "Nom requis." }, 400);
    if (!/^\d{9}$/.test(phone)) return json({ success: false, message: "Téléphone invalide (9 chiffres)." }, 400);
    if (password.length < 6) return json({ success: false, message: "Mot de passe : 6 caractères minimum." }, 400);
    const fullPhone = "243" + phone;
    const dup = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
    if (dup) return json({ success: false, message: "Ce numéro est déjà inscrit." }, 409);
    const hash = await hashPassword(password);
    const id = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'admin', 0, 'nouveau', ?, ?, 0, ?)
    `).bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, DISCOUNT_RATE, "ADMIN" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
    return json({ success: true, id, message: "Compte admin créé.", user: { id, name, phone: fullPhone, role: "admin" } });
  } catch (err) {
    console.error("SETUP_ERROR:", err);
    return json({ success: false, message: "SETUP_ERROR: " + (err.message || String(err)), stack: String(err.stack || "").slice(0, 500) }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    try {
      if (path === "/ws/sync") {
        const id = env.RAPIDO_SYNC.idFromName("rapido");
        const stub = env.RAPIDO_SYNC.get(id);
        return stub.fetch(request);
      }
      if (method === "POST" && path === "/api/auth/register") return await register(request, env);
      if (method === "POST" && path === "/api/auth/login") return await login(request, env);
      if (method === "GET"  && path === "/api/auth/me") return await me(request, env);
      if (method === "POST" && path === "/api/auth/logout") return await logout(request, env);
      if (method === "PUT"  && path === "/api/auth/phone") return await updatePhone(request, env);
      if (method === "PUT"  && path === "/api/auth/password") return await updatePassword(request, env);
      if (method === "POST" && path === "/api/presence/heartbeat") return await presenceHeartbeat(request, env);
      if (method === "POST" && path === "/api/presence/offline") return await presenceOffline(request, env);
      if (method === "GET"  && path === "/api/config") return await getConfig(request, env);
      if (method === "GET"  && path === "/api/profile") return await profile(request, env);
      if (method === "GET"  && path === "/api/products") return await products(request, env);
      if (method === "GET"  && path === "/api/orders") return await listOrders(request, env);
      if (method === "POST" && path === "/api/orders") return await createOrder(request, env);
      if (method === "PUT"  && path.startsWith("/api/orders/")) return await updateOrder(request, env, path.split("/")[3]);
      if (method === "POST" && path.startsWith("/api/orders/") && path.endsWith("/cancel")) return await cancelOrder(request, env, path.split("/")[3]);
      if (method === "POST" && path === "/api/winners/exchange") return await exchangeWinner(request, env);
      if (method === "GET"  && path === "/api/winners/orders") return await listWinnerOrders(request, env);
      if (method === "POST" && path === "/api/staff/login") return await staffLogin(request, env);
      if (method === "GET"  && path === "/api/staff/me") return await staffMe(request, env);
      if (method === "PUT"  && path === "/api/staff/profile") return await staffUpdateProfile(request, env);
      if (method === "PUT"  && path === "/api/staff/config") return await staffUpdateConfig(request, env);
      if (method === "GET"  && path === "/api/staff/orders") return await staffOrders(request, env);
      if (method === "POST" && path === "/api/staff/orders/purge-cancelled") return await staffPurgeCancelled(request, env);
      if (method === "POST" && path.startsWith("/api/staff/orders/") && path.endsWith("/advance")) return await staffAdvance(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/orders/") && path.endsWith("/validate")) return await staffValidateCode(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/tournees") return await staffTournees(request, env);
      if (method === "POST" && path === "/api/staff/tournees") return await staffCreateTournee(request, env);
      if (method === "POST" && path.startsWith("/api/staff/tournees/") && path.endsWith("/start")) return await staffStartTournee(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/tournees/") && path.endsWith("/finish")) return await staffFinishTournee(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/products") return await staffProducts(request, env);
      if (method === "PUT"  && path.startsWith("/api/staff/products/")) return await staffUpdateProduct(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/team") return await staffTeam(request, env);
      if (method === "GET"  && path === "/api/staff/team/list") return await staffTeamList(request, env);
      if (method === "POST" && path === "/api/staff/team/add") return await staffTeamAdd(request, env);
      if (method === "PUT"  && path.startsWith("/api/staff/team/") && path.endsWith("/block")) return await staffTeamBlock(request, env, path.split("/")[4]);
      if (method === "PUT"  && path.startsWith("/api/staff/team/")) return await staffTeamUpdate(request, env, path.split("/")[4]);
      if (method === "POST" && path === "/api/staff/invite") return await staffInvite(request, env);
      if (method === "POST" && path === "/api/staff/meeting/clear") return await staffClearMeeting(request, env);
      if (method === "GET"  && path === "/api/staff/presence") return await staffPresence(request, env);
      if (method === "POST" && path === "/api/staff/presence/heartbeat") return await staffPresenceHeartbeat(request, env);
      if (method === "GET"  && path === "/api/staff/prospects") return await staffProspects(request, env);
      if (method === "POST" && path === "/api/staff/prospects") return await staffCreateProspect(request, env);
      if (method === "POST" && path === "/api/staff/campagne/toggle") return await staffCampagneToggle(request, env);
      if (method === "GET"  && path === "/api/staff/winner-orders") return await staffWinnerOrders(request, env);
      if (method === "PUT"  && path.startsWith("/api/staff/winner-orders/")) return await staffUpdateWinnerOrder(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/households") return await staffHouseholds(request, env);
      if (method === "POST" && path === "/api/staff/households") return await staffCreateHousehold(request, env);
      if (method === "GET"  && path === "/api/staff/households/lookup") return await staffHouseholdLookup(request, env);
      if (method === "GET"  && path.startsWith("/api/staff/households/") && !path.endsWith("/lookup")) {
        const parts = path.split("/");
        if (parts.length === 5 && parts[4]) return await staffHouseholdDetail(request, env, parts[4]);
      }
      if (method === "PATCH" && path.startsWith("/api/staff/households/")) return await staffUpdateHousehold(request, env, path.split("/")[4]);
      if (method === "DELETE" && path.startsWith("/api/staff/households/")) return await staffDeleteHousehold(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/households/") && path.endsWith("/persons")) return await staffAddPerson(request, env, path.split("/")[4]);
      if (method === "DELETE" && path.startsWith("/api/staff/persons/")) return await staffDeletePerson(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/clients") return await staffClients(request, env);
      if (method === "POST" && path.startsWith("/api/staff/clients/") && path.endsWith("/link")) return await staffLinkClient(request, env, path.split("/")[4]);
      if (method === "DELETE" && path.startsWith("/api/staff/clients/") && path.endsWith("/link")) return await staffUnlinkClient(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/clients/") && path.endsWith("/household")) return await staffCreateHouseholdFromClient(request, env, path.split("/")[4]);
      if (method === "POST" && path === "/api/admin/login") return await adminLogin(request, env);
      if (method === "GET"  && path === "/api/admin/me") return await adminMe(request, env);
      if (method === "POST" && path === "/api/admin/staff") return await adminCreateStaff(request, env);
      if (method === "GET"  && path === "/api/admin/staff") return await adminListStaff(request, env);
      if (method === "POST" && path === "/api/admin/create-admin") return await adminCreateAdmin(request, env);
      if (method === "POST" && path === "/api/admin/ia") return await adminIA(request, env);
      if (method === "POST" && path === "/api/setup/admin") return await setupAdmin(request, env);
      if (path.startsWith("/api/")) return json({ success: false, message: "Route API introuvable." }, 404);
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Worker error:", error);
      return json({ success: false, message: "Erreur interne du serveur.", error: String(error.message || error) }, 500);
    }
  }
};
