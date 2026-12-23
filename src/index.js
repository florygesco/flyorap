const COOKIE_NAME = "rapidofly_session";
const PBKDF2_ITERATIONS = 310000;
const COOKIE_MAX_AGE = 34560000;
const MIN_ORDER = 10000;
const DELIVERY_STD = 3500;
const DELIVERY_PROMO = 3000;
const MAX_CODE_ATTEMPTS = 5;
const COMMISSION_FOURNISSEUR = 0.10;
const CAMP_RATE_USD = 1;
const TIERS = [
  { id: "nouveau", plafond: 20000,   min: 0   },
  { id: "ancien",  plafond: 35000,   min: 20  },
  { id: "fidele",  plafond: 50000,   min: 50  },
  { id: "pro",     plafond: 100000,  min: 100 },
  { id: "vip",     plafond: 1000000, min: 200 }
];
const STAFF_ROLES = ["gerant", "approvisionneur", "livreur"];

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
    SELECT users.id, users.name, users.first_name, users.phone, users.email
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND (sessions.expires_at = 0 OR sessions.expires_at > ?)
    LIMIT 1
  `).bind(tokenHash, Math.floor(Date.now() / 1000)).first()) || null;
}
function publicUser(user) {
  return { id: user.id, name: user.name || user.first_name || "", firstName: user.first_name || user.name || "", phone: user.phone, email: user.email };
}
const getTier = p => { let t = TIERS[0]; for (const x of TIERS) if (p >= x.min) t = x; return t; };

// ===== AUTH CLIENT =====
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
    await env.DB.prepare(`INSERT INTO users (id, name, first_name, phone, email, password_hash, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'nouveau', 0.02, ?, 0, ?)`)
      .bind(userId, firstName, firstName, phone, email, passwordHash, "FLY" + phone.slice(-4) + Math.random().toString(36).substring(2, 5).toUpperCase(), Math.floor(Date.now() / 1000)).run();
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
  const user = await env.DB.prepare("SELECT id, name, first_name, phone, email, password_hash FROM users WHERE phone = ? LIMIT 1").bind(phone).first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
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
  if (token) { const tokenHash = await sha256(token); await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run(); }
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
  await env.DB.prepare("UPDATE users SET phone = ?, email = ? WHERE id = ?").bind(phone, `${phone}@gmail.com`, user.id).run();
  return json({ success: true, message: "Téléphone modifié." });
}

// ===== PROFILE =====
async function profile(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const row = await env.DB.prepare(`
    SELECT id, name, first_name, phone, email, points, tier, discount_rate, promo_code, order_count,
           conso_prize, parrain_prize, unlocked_sunday, first_delivered_at, phone_changed_at, referrals, year_reset_at
    FROM users WHERE id = ? LIMIT 1
  `).bind(user.id).first();
  if (!row) return json({ success: false, message: "Profil introuvable." }, 404);
  let referrals = []; try { referrals = row.referrals ? JSON.parse(row.referrals) : []; } catch {}
  return json({
    ...publicUser(row), points: row.points || 0, tier: row.tier || "nouveau",
    discountRate: row.discount_rate || 0.02, promoCode: row.promo_code || "RAPIDO-—",
    orderCount: row.order_count || 0, consoPrize: row.conso_prize || 0, parrainPrize: row.parrain_prize || 0,
    unlockedSunday: !!row.unlocked_sunday, firstDeliveredAt: row.first_delivered_at || null,
    phoneChangedAt: row.phone_changed_at || null, referrals, yearResetAt: row.year_reset_at || new Date().getFullYear()
  });
}

// ===== PRODUCTS =====
async function products(request, env) {
  const rows = await env.DB.prepare('SELECT id, name, price, image, category, stock, unit, "desc" as description FROM product ORDER BY name ASC').all();
  const list = (rows.results || []).map(p => ({ id: p.id, name: p.name, price: Number(p.price) || 0, image: p.image || "", category: p.category || "Alimentation", stock: Number(p.stock) || 0, unit: p.unit || "pièce", desc: p.description || "" }));
  return json({ success: true, products: list });
}

// ===== ORDERS =====
function genOrderCode() { const d = new Date(); return `RPD-${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`; }
const genDeliveryCode = () => String(Math.floor(1000 + 9000 * Math.random()));

async function createOrder(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const items = Array.isArray(body.items) ? body.items : [];
  const subtotal = Number(body.subtotal) || 0, delivery = Number(body.delivery) || 0, total = Number(body.total) || 0;
  const address = String(body.address || "").trim(), points = Number(body.points) || Math.floor(subtotal / 1000);
  if (!items.length) return json({ success: false, message: "Panier vide." }, 400);
  if (address.length < 5) return json({ success: false, message: "Adresse invalide." }, 400);
  if (subtotal < MIN_ORDER) return json({ success: false, message: "Montant inférieur au minimum." }, 400);
  const profileRow = await env.DB.prepare("SELECT points, name, phone FROM users WHERE id = ? LIMIT 1").bind(user.id).first();
  const plafond = getTier(profileRow?.points || 0).plafond;
  if (subtotal > plafond) return json({ success: false, message: "Plafond dépassé." }, 400);
  const orderId = crypto.randomUUID(), orderCode = genOrderCode(), deliveryCode = genDeliveryCode(), now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(`
    INSERT INTO orders (id, user_id, user_name, user_phone, order_code, delivery_code, items, subtotal, delivery, total, address, status, points, discount_rate, delivery_promo, delivery_slot, editable_until, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?)
  `).bind(orderId, user.id, profileRow?.name || "", profileRow?.phone || "", orderCode, deliveryCode, JSON.stringify(items), subtotal, delivery, total, address, points, body.discountRate || 0.02, body.deliveryPromo ? 1 : 0, body.deliverySlot || "standard", now + 600, now).run();
  const newPoints = (profileRow?.points || 0) + points;
  await env.DB.prepare("UPDATE users SET points = ?, tier = ?, order_count = COALESCE(order_count, 0) + 1 WHERE id = ?").bind(newPoints, getTier(newPoints).id, user.id).run();
  return json({ success: true, message: "Commande enregistrée.", orderId, orderCode, deliveryCode });
}
async function listOrders(request, env) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const rows = await env.DB.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(user.id).all();
  const list = (rows.results || []).map(o => {
    let items = []; try { items = o.items ? JSON.parse(o.items) : []; } catch {}
    return { id: o.id, userId: o.user_id, userName: o.user_name, userPhone: o.user_phone, orderCode: o.order_code, deliveryCode: o.delivery_code, items, subtotal: o.subtotal, delivery: o.delivery, total: o.total, address: o.address, status: o.status, points: o.points, discountRate: o.discount_rate, deliveryPromo: !!o.delivery_promo, deliverySlot: o.delivery_slot, deliveryUserName: o.delivery_user_name || null, deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null, editableUntil: o.editable_until ? new Date(o.editable_until * 1000).toISOString() : null, createdAt: o.created_at ? { seconds: o.created_at } : null };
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
  await env.DB.prepare("UPDATE orders SET items = ?, subtotal = ?, delivery = ?, total = ?, address = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(items), subtotal, delivery, total, address, Math.floor(Date.now() / 1000), orderId).run();
  return json({ success: true, message: "Commande modifiée." });
}
async function cancelOrder(request, env, orderId) {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ success: false, message: "Non authentifié." }, 401);
  const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
  if (!existing) return json({ success: false, message: "Commande introuvable." }, 404);
  if (["delivered_paid","cancelled"].includes(existing.status)) return json({ success: false, message: "Commande déjà terminée." }, 400);
  await env.DB.prepare("UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), orderId).run();
  return json({ success: true, message: "Commande annulée." });
}

// ===== WINNER MARKET =====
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

// ===== STAFF =====
async function staffMe(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false, authenticated: false }, 401);
  const row = await env.DB.prepare("SELECT id, name, first_name, phone, email, role, prospection_mode, camp_start FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!row || !STAFF_ROLES.includes(row.role)) return json({ success: false, message: "Réservé au staff." }, 403);
  return json({ success: true, authenticated: true, user: { id: row.id, name: row.name, firstName: row.first_name, phone: row.phone, email: row.email, role: row.role, prospectionMode: !!row.prospection_mode, campStart: row.camp_start } });
}
async function staffLogin(request, env) {
  let body; try { body = await request.json(); } catch { return json({ success: false, message: "Données invalides." }, 400); }
  const phone = String(body.phone || "").trim(), password = body.password;
  if (!/^\d{9}$/.test(phone) || typeof password !== "string" || password.length === 0) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
  const fullPhone = "243" + phone;
  const user = await env.DB.prepare("SELECT id, name, first_name, phone, email, password_hash, role FROM users WHERE phone = ? LIMIT 1").bind(fullPhone).first();
  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) return json({ success: false, message: "Numéro ou mot de passe incorrect." }, 401);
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
    return { id: o.id, userId: o.user_id, userName: o.user_name, userPhone: o.user_phone, orderCode: o.order_code, deliveryCode: o.delivery_code, items, subtotal: o.subtotal, delivery: o.delivery, total: o.total, address: o.address, addressAvenue: o.address_avenue || null, addressNumber: o.address_number || null, status: o.status, points: o.points, discountRate: o.discount_rate, deliveryPromo: !!o.delivery_promo, deliverySlot: o.delivery_slot, deliveryUserName: o.delivery_user_name || null, deliveryCodeAttempts: o.delivery_code_attempts || 0, tourneeId: o.tournee_id, tourneeCode: o.tournee_code, tourneeOrdre: o.tournee_ordre, approvisionneurName: o.approvisionneur_name || null, deliveredAt: o.delivered_at ? { seconds: o.delivered_at } : null, createdAt: o.created_at ? { seconds: o.created_at } : null };
  });
  return json({ success: true, orders: list });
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
  return json({ success: true, status: fields.status });
}
async function staffValidateCode(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT id, name, role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "livreur") return json({ success: false }, 403);
  let body; try { body = await request.json(); } catch { return json({ success: false }, 400); }
  const code = String(body.code || "").trim();
  if (!/^\d{4}$/.test(code)) return json({ success: false, message: "Code invalide." }, 400);
  const o = await env.DB.prepare("SELECT id, status, delivery_code, delivery_code_attempts FROM orders WHERE id = ? LIMIT 1").bind(id).first();
  if (!o) return json({ success: false }, 404);
  if (o.status !== "delivering") return json({ success: false, message: "Statut incorrect." }, 400);
  if ((o.delivery_code_attempts || 0) >= MAX_CODE_ATTEMPTS) return json({ success: false, message: "Trop d'essais." }, 403);
  if (code !== String(o.delivery_code)) {
    await env.DB.prepare("UPDATE orders SET delivery_code_attempts = ? WHERE id = ?").bind((o.delivery_code_attempts || 0) + 1, id).run();
    return json({ success: false, message: "Code incorrect.", attempts: (o.delivery_code_attempts || 0) + 1 }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE orders SET status = 'delivered_paid', delivered_at = ?, delivered_by = ?, delivery_user_name = ?, delivery_status = 'validated' WHERE id = ?").bind(now, u.id, profileRow.name || "", id).run();
  return json({ success: true, status: "delivered_paid" });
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
  return json({ success: true });
}
async function staffFinishTournee(request, env, id) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const profileRow = await env.DB.prepare("SELECT role FROM users WHERE id = ? LIMIT 1").bind(u.id).first();
  if (!profileRow || profileRow.role !== "livreur") return json({ success: false }, 403);
  await env.DB.prepare("UPDATE tournees SET status = 'terminee', completed_at = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), id).run();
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
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'nouveau', 0.02, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@gmail.com", hash, role, "STAFF" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
  return json({ success: true, id, message: "Compte créé." });
}
async function staffProspects(request, env) {
  const u = await getAuthenticatedUser(request, env);
  if (!u) return json({ success: false }, 401);
  const since = Math.floor(Date.now() / 1000) - 90 * 86400;
  const rows = await env.DB.prepare("SELECT * FROM prospects WHERE created_at >= ? ORDER BY created_at DESC LIMIT 300").bind(since).all();
  const list = (rows.results || []).map(p => ({ id: p.id, headName: p.head_name, phone: p.phone, avenue: p.avenue, parcel: p.parcel, androidCount: p.android_count, accounts: JSON.parse(p.accounts || "[]"), countable: !!p.countable, commissionUsd: p.commission_usd, status: p.status, note: p.note, prospecteurId: p.prospecteur_id, prospecteurName: p.prospecteur_name, prospecteurRole: p.prospecteur_role, createdAt: p.created_at ? { seconds: p.created_at } : null }));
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
  await env.DB.prepare("INSERT INTO prospects (id, head_name, phone, avenue, parcel, android_count, accounts, countable, commission_usd, status, note, prospecteur_id, prospecteur_name, prospecteur_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'validated', ?, ?, ?, ?, ?)").bind(id, body.headName || "", body.phone || "", body.avenue || "", body.parcel || "", Number(body.androidCount) || 0, JSON.stringify(accounts), countable ? 1 : 0, countable ? CAMP_RATE_USD : 0, body.note || "", u.id, profileRow.name || "", profileRow.role, Math.floor(Date.now() / 1000)).run();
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

// ===== ADMIN =====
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
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'nouveau', 0.02, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, role, "STAFF" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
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
  await env.DB.prepare("INSERT INTO users (id, name, first_name, phone, email, password_hash, role, points, tier, discount_rate, promo_code, order_count, created_at) VALUES (?, ?, ?, ?, ?, ?, 'admin', 0, 'nouveau', 0.02, ?, 0, ?)").bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, "ADMIN" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();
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

// ===== SETUP ADMIN (une seule fois) — AVEC try/catch pour retourner l'erreur réelle =====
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
      VALUES (?, ?, ?, ?, ?, ?, 'admin', 0, 'nouveau', 0.02, ?, 0, ?)
    `).bind(id, name, name, fullPhone, fullPhone + "@rapidodrc.app", hash, "ADMIN" + phone.slice(-4), Math.floor(Date.now() / 1000)).run();

    return json({ success: true, id, message: "Compte admin créé.", user: { id, name, phone: fullPhone, role: "admin" } });
  } catch (err) {
    console.error("SETUP_ERROR:", err);
    return json({ success: false, message: "SETUP_ERROR: " + (err.message || String(err)), stack: String(err.stack || "").slice(0, 500) }, 500);
  }
}

// ===== ROUTER =====
export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    try {
      // AUTH
      if (method === "POST" && path === "/api/auth/register") return await register(request, env);
      if (method === "POST" && path === "/api/auth/login") return await login(request, env);
      if (method === "GET"  && path === "/api/auth/me") return await me(request, env);
      if (method === "POST" && path === "/api/auth/logout") return await logout(request, env);
      if (method === "PUT"  && path === "/api/auth/phone") return await updatePhone(request, env);
      // PROFILE
      if (method === "GET"  && path === "/api/profile") return await profile(request, env);
      // PRODUCTS
      if (method === "GET"  && path === "/api/products") return await products(request, env);
      // ORDERS
      if (method === "GET"  && path === "/api/orders") return await listOrders(request, env);
      if (method === "POST" && path === "/api/orders") return await createOrder(request, env);
      if (method === "PUT"  && path.startsWith("/api/orders/")) return await updateOrder(request, env, path.split("/")[3]);
      if (method === "POST" && path.startsWith("/api/orders/") && path.endsWith("/cancel")) return await cancelOrder(request, env, path.split("/")[3]);
      // WINNERS
      if (method === "POST" && path === "/api/winners/exchange") return await exchangeWinner(request, env);
      if (method === "GET"  && path === "/api/winners/orders") return await listWinnerOrders(request, env);
      // STAFF
      if (method === "POST" && path === "/api/staff/login") return await staffLogin(request, env);
      if (method === "GET"  && path === "/api/staff/me") return await staffMe(request, env);
      if (method === "GET"  && path === "/api/staff/orders") return await staffOrders(request, env);
      if (method === "POST" && path.startsWith("/api/staff/orders/") && path.endsWith("/advance")) return await staffAdvance(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/orders/") && path.endsWith("/validate")) return await staffValidateCode(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/tournees") return await staffTournees(request, env);
      if (method === "POST" && path === "/api/staff/tournees") return await staffCreateTournee(request, env);
      if (method === "POST" && path.startsWith("/api/staff/tournees/") && path.endsWith("/start")) return await staffStartTournee(request, env, path.split("/")[4]);
      if (method === "POST" && path.startsWith("/api/staff/tournees/") && path.endsWith("/finish")) return await staffFinishTournee(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/products") return await staffProducts(request, env);
      if (method === "PUT"  && path.startsWith("/api/staff/products/")) return await staffUpdateProduct(request, env, path.split("/")[4]);
      if (method === "GET"  && path === "/api/staff/team") return await staffTeam(request, env);
      if (method === "POST" && path === "/api/staff/invite") return await staffInvite(request, env);
      if (method === "GET"  && path === "/api/staff/prospects") return await staffProspects(request, env);
      if (method === "POST" && path === "/api/staff/prospects") return await staffCreateProspect(request, env);
      if (method === "POST" && path === "/api/staff/campagne/toggle") return await staffCampagneToggle(request, env);
      if (method === "GET"  && path === "/api/staff/winner-orders") return await staffWinnerOrders(request, env);
      if (method === "PUT"  && path.startsWith("/api/staff/winner-orders/")) return await staffUpdateWinnerOrder(request, env, path.split("/")[4]);
      // ADMIN
      if (method === "POST" && path === "/api/admin/login") return await adminLogin(request, env);
      if (method === "GET"  && path === "/api/admin/me") return await adminMe(request, env);
      if (method === "POST" && path === "/api/admin/staff") return await adminCreateStaff(request, env);
      if (method === "GET"  && path === "/api/admin/staff") return await adminListStaff(request, env);
      if (method === "POST" && path === "/api/admin/create-admin") return await adminCreateAdmin(request, env);
      if (method === "POST" && path === "/api/admin/ia") return await adminIA(request, env);
      // SETUP (usage unique)
      if (method === "POST" && path === "/api/setup/admin") return await setupAdmin(request, env);
      // 404 API
      if (path.startsWith("/api/")) return json({ success: false, message: "Route API introuvable." }, 404);
      // Assets
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Worker error:", error);
      return json({ success: false, message: "Erreur interne du serveur.", error: String(error.message || error) }, 500);
    }
  }
};
