const COOKIE_NAME = "rapidofly_session";
const PBKDF2_ITERATIONS = 310000;
const COOKIE_MAX_AGE = 34560000;
const MIN_ORDER = 10000;
const DELIVERY_STD = 3500;
const DELIVERY_PROMO = 3000;
const TIERS = [
  { id: "nouveau", plafond: 20000,   min: 0   },
  { id: "ancien",  plafond: 35000,   min: 20  },
  { id: "fidele",  plafond: 50000,   min: 50  },
  { id: "pro",     plafond: 100000,  min: 100 },
  { id: "vip",     plafond: 1000000, min: 200 }
];

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...headers }
  });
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
  const row = await env.DB.prepare(`
    SELECT users.id, users.name, users.first_name, users.phone, users.email
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND (sessions.expires_at = 0 OR sessions.expires_at > ?)
    LIMIT 1
  `).bind(tokenHash, Math.floor(Date.now() / 1000)).first();
  return row || null;
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name || user.first_name || "",
    firstName: user.first_name || user.name || "",
    phone: user.phone,
    email: user.email
  };
}

// ============================================================
// AUTH
// ============================================================
async function register(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }

  const firstName = String(body.firstName || "").trim();
  const phone = String(body.phone || "").trim();
  const password = body.password;

  if (!firstName || firstName.length > 60) return json({ success: false, message: "Prénom invalide." }, 400);
  if (!/^243[0-9]{9}$/.test(phone)) return json({ success: false, message: "Le numéro doit commencer par 243 et contenir 12 chiffres." }, 400);
  if (typeof password !== "string" || password.length < 8 || password.length > 128)
    return json({ success: false, message: "Le mot de passe doit contenir entre 8 et 128 caractères." }, 400);

  const email = `${phone}@gmail.com`;
  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? LIMIT 1").bind(phone).first();
  if (existing) return json({ success: false, message: "Ce numéro possède déjà un compte." }, 409);

  const passwordHash = await hashPassword(password);
  const userId = crypto.randomUUID();

  try {
    await env.DB.prepare(`
      INSERT INTO users (id, name, first_name, phone, email, password_hash, points, tier, discount_rate, promo_code, order_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 'nouveau', 0.02, ?, 0, ?)
    `).bind(
      userId, firstName, firstName, phone, email, passwordHash,
      "FLY" + phone.slice(-4) + Math.random().toString(36).substring(2, 5).toUpperCase(),
      Math.floor(Date.now() / 1000)
    ).run();
  } catch (e) {
    return json({ success: false, message: "Impossible de créer le compte. Vérifiez les informations." }, 409);
  }

  const token = await createSession(env, userId);
  return json({ success: true, message: "Compte créé avec succès.", user: { id: userId, firstName, phone, email } }, 201, { "Set-Cookie": cookieHeader(token) });
}

async function login(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim();
  const password = body.password;

  if (!/^243[0-9]{9}$/.test(phone) || typeof password !== "string" || password.length === 0)
    return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);

  const user = await env.DB.prepare(`
    SELECT id, name, first_name, phone, email, password_hash
    FROM users WHERE phone = ? LIMIT 1
  `).bind(phone).first();

  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash)))
    return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);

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
  if (token) {
    const tokenHash = await sha256(token);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return json({ success: true, message: "Déconnexion réussie." }, 200, { "Set-Cookie": clearCookie() });
}

async function updatePhone(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim();
  if (!/^243[0-9]{9}$/.test(phone)) return json({ success: false, message: "Numéro invalide." }, 400);

  const existing = await env.DB.prepare("SELECT id FROM users WHERE phone = ? AND id != ? LIMIT 1").bind(phone, user.id).first();
  if (existing) return json({ success: false, message: "Ce numéro est déjà utilisé." }, 409);

  await env.DB.prepare("UPDATE users SET phone = ?, email = ? WHERE id = ?").bind(phone, `${phone}@gmail.com`, user.id).run();
  return json({ success: true, message: "Téléphone modifié." });
}

// ============================================================
// PROFILE
// ============================================================
async function profile(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  const row = await env.DB.prepare(`
    SELECT id, name, first_name, phone, email, points, tier, discount_rate, promo_code, order_count,
           conso_prize, parrain_prize, unlocked_sunday, first_delivered_at, phone_changed_at, referrals, year_reset_at
    FROM users WHERE id = ? LIMIT 1
  `).bind(user.id).first();

  if (!row) return json({ success: false, message: "Profil introuvable." }, 404);

  let referrals = [];
  try { referrals = row.referrals ? JSON.parse(row.referrals) : []; } catch {}

  return json({
    ...publicUser(row),
    points: row.points || 0,
    tier: row.tier || "nouveau",
    discountRate: row.discount_rate || 0.02,
    promoCode: row.promo_code || "RAPIDO-—",
    orderCount: row.order_count || 0,
    consoPrize: row.conso_prize || 0,
    parrainPrize: row.parrain_prize || 0,
    unlockedSunday: !!row.unlocked_sunday,
    firstDeliveredAt: row.first_delivered_at || null,
    phoneChangedAt: row.phone_changed_at || null,
    referrals,
    yearResetAt: row.year_reset_at || new Date().getFullYear()
  });
}

// ============================================================
// PRODUCTS
// ============================================================
async function products(request, env) {
  const rows = await env.DB.prepare(`
    SELECT id, name, price, image, category, stock, unit, desc
    FROM product ORDER BY name ASC
  `).all();

  const list = (rows.results || []).map(p => ({
    id: p.id,
    name: p.name,
    price: Number(p.price) || 0,
    image: p.image || "",
    category: p.category || "Alimentation",
    stock: Number(p.stock) || 0,
    unit: p.unit || "pièce",
    desc: p.desc || ""
  }));

  return json({ success: true, products: list });
}

// ============================================================
// ORDERS
// ============================================================
function genOrderCode() {
  const d = new Date();
  return `RPD-${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}
function genDeliveryCode() { return String(Math.floor(1000 + 9000 * Math.random())); }

function getTier(points) {
  let t = TIERS[0];
  for (const x of TIERS) if (points >= x.min) t = x;
  return t;
}

async function createOrder(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }

  const items = Array.isArray(body.items) ? body.items : [];
  const subtotal = Number(body.subtotal) || 0;
  const delivery = Number(body.delivery) || 0;
  const total = Number(body.total) || 0;
  const address = String(body.address || "").trim();
  const points = Number(body.points) || Math.floor(subtotal / 1000);

  if (!items.length) return json({ success: false, message: "Panier vide." }, 400);
  if (address.length < 5) return json({ success: false, message: "Adresse invalide." }, 400);
  if (subtotal < MIN_ORDER) return json({ success: false, message: "Montant inférieur au minimum." }, 400);

  const profile = await env.DB.prepare("SELECT points, promo_code, name, phone FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  const plafond = getTier(profile?.points || 0).plafond;
  if (subtotal > plafond) return json({ success: false, message: "Plafond dépassé." }, 400);

  const orderId = crypto.randomUUID();
  const orderCode = genOrderCode();
  const deliveryCode = genDeliveryCode();
  const now = Math.floor(Date.now() / 1000);

  await env.DB.prepare(`
    INSERT INTO orders (
      id, user_id, user_name, user_phone, order_code, delivery_code,
      items, subtotal, delivery, total, address, status, points,
      discount_rate, delivery_promo, delivery_slot,
      editable_until, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?)
  `).bind(
    orderId, user.id, profile?.name || "", profile?.phone || "",
    orderCode, deliveryCode, JSON.stringify(items),
    subtotal, delivery, total, address, points,
    body.discountRate || 0.02, body.deliveryPromo ? 1 : 0, body.deliverySlot || "standard",
    now + 600, now
  ).run();

  // Mise à jour points + compteur + first_delivered_at (si pas encore)
  const newPoints = (profile?.points || 0) + points;
  const newTier = getTier(newPoints).id;
  await env.DB.prepare(`
    UPDATE users SET points = ?, tier = ?, order_count = COALESCE(order_count, 0) + 1 WHERE id = ?
  `).bind(newPoints, newTier, user.id).run();

  return json({ success: true, message: "Commande enregistrée.", orderId, orderCode, deliveryCode });
}

async function listOrders(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  const rows = await env.DB.prepare(`
    SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50
  `).bind(user.id).all();

  const list = (rows.results || []).map(o => {
    let items = [];
    try { items = o.items ? JSON.parse(o.items) : []; } catch {}
    return {
      id: o.id,
      userId: o.user_id,
      userName: o.user_name,
      userPhone: o.user_phone,
      orderCode: o.order_code,
      deliveryCode: o.delivery_code,
      items,
      subtotal: o.subtotal,
      delivery: o.delivery,
      total: o.total,
      address: o.address,
      status: o.status,
      points: o.points,
      discountRate: o.discount_rate,
      deliveryPromo: !!o.delivery_promo,
      deliverySlot: o.delivery_slot,
      deliveryUserName: o.delivery_user_name || null,
      deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null,
      editableUntil: o.editable_until ? new Date(o.editable_until * 1000).toISOString() : null,
      createdAt: o.created_at ? { seconds: o.created_at } : null
    };
  });

  return json({ success: true, orders: list });
}

async function updateOrder(request, env, orderId) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
  if (!existing) return json({ success: false, message: "Commande introuvable." }, 404);
  if (!["ordered","pending","verification","confirmed"].includes(existing.status))
    return json({ success: false, message: "Modification impossible à ce stade." }, 400);
  if (existing.editable_until && existing.editable_until < Math.floor(Date.now() / 1000))
    return json({ success: false, message: "Délai de modification dépassé." }, 400);

  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }

  const items = Array.isArray(body.items) ? body.items : [];
  const subtotal = Number(body.subtotal) || 0;
  const delivery = Number(body.delivery) || 0;
  const total = Number(body.total) || 0;
  const address = String(body.address || "").trim();

  if (!items.length) return json({ success: false, message: "Panier vide." }, 400);
  if (address.length < 5) return json({ success: false, message: "Adresse invalide." }, 400);

  await env.DB.prepare(`
    UPDATE orders SET items = ?, subtotal = ?, delivery = ?, total = ?, address = ?, updated_at = ? WHERE id = ?
  `).bind(JSON.stringify(items), subtotal, delivery, total, address, Math.floor(Date.now() / 1000), orderId).run();

  return json({ success: true, message: "Commande modifiée." });
}

async function cancelOrder(request, env, orderId) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
  if (!existing) return json({ success: false, message: "Commande introuvable." }, 404);
  if (["delivered_paid","cancelled"].includes(existing.status))
    return json({ success: false, message: "Commande déjà terminée." }, 400);

  await env.DB.prepare("UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ?")
    .bind(Math.floor(Date.now() / 1000), orderId).run();

  return json({ success: true, message: "Commande annulée." });
}

// ============================================================
// WINNERS
// ============================================================
async function exchangeWinner(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);

  let body;
  try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const productId = body.productId;
  const price = Number(body.price) || 0;

  // À adapter à tes prix réels
  const u = await env.DB.prepare("SELECT conso_prize FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  const balance = u?.conso_prize || 0;
  if (balance < price) return json({ success: false, message: "Solde insuffisant." }, 400);

  await env.DB.prepare("UPDATE users SET conso_prize = conso_prize - ? WHERE id = ?").bind(price, user.id).run();
  await env.DB.prepare(`
    INSERT INTO winner_orders (id, user_id, product_id, price, status, created_at)
    VALUES (?, ?, ?, ?, 'pending_delivery', ?)
  `).bind(crypto.randomUUID(), user.id, productId, price, Math.floor(Date.now() / 1000)).run();

  return json({ success: true, message: "Échange confirmé." });
}

// ============================================================
// ROUTEUR
// ============================================================
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      // AUTH
      if (method === "POST" && path === "/api/auth/register") return await register(request, env);
      if (method === "POST" && path === "/api/auth/login")    return await login(request, env);
      if (method === "GET"  && path === "/api/auth/me")       return await me(request, env);
      if (method === "POST" && path === "/api/auth/logout")   return await logout(request, env);
      if (method === "PUT"  && path === "/api/auth/phone")    return await updatePhone(request, env);

      // PROFILE
      if (method === "GET" && path === "/api/profile") return await profile(request, env);

      // PRODUCTS
      if (method === "GET" && path === "/api/products") return await products(request, env);

      // ORDERS
      if (method === "GET"  && path === "/api/orders")    return await listOrders(request, env);
      if (method === "POST" && path === "/api/orders")    return await createOrder(request, env);
      if (method === "PUT"  && path.startsWith("/api/orders/")) {
        const id = path.split("/")[3];
        return await updateOrder(request, env, id);
      }
      if (method === "POST" && path.startsWith("/api/orders/") && path.endsWith("/cancel")) {
        const id = path.split("/")[3];
        return await cancelOrder(request, env, id);
      }

      // WINNERS
      if (method === "POST" && path === "/api/winners/exchange") return await exchangeWinner(request, env);

      // 404 API
      if (path.startsWith("/api/")) return json({ success: false, message: "Route API introuvable." }, 404);

      // Assets statiques
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Worker error:", error);
      return json({ success: false, message: "Erreur interne du serveur." }, 500);
    }
  }
};
