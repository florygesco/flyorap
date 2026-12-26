const WHATSAPP_SERVICE = "243845048412",
  MIN_ORDER = 5000,
  DELIVERY_STD = 3000,
  DELIVERY_PROMO = 2500,
  SUNDAY_REWARD = 10000,
  SUNDAY_GOAL = 6,
  SUNDAY_WINDOW_START_HOUR = 16,
  SUNDAY_WINDOW_END_HOUR = 18,
  SUNDAY_COUNT_START_HOUR = 7,
  SUNDAY_COUNT_START_MIN = 30,
  SUNDAY_COUNT_END_HOUR = 18,
  IA_MAX_LEN = 500,
  FOOTER_SHOW_DELAY = 2000,
  ORDER_COLLAPSE_MS = 300000,
  TIERS = [
    { id: "nouveau", plafond: 20000, min: 0 },
    { id: "ancien", plafond: 35000, min: 20 },
    { id: "fidele", plafond: 50000, min: 50 },
    { id: "pro", plafond: 100000, min: 100 }
  ],
  state = {
    user: null,
    profile: null,
    products: [],
    orders: [],
    cart: JSON.parse(localStorage.getItem("cart") || "[]"),
    cat: "all",
    search: "",
    cartStep: 1,
    visibleCount: 6,
    loading: true,
    loadingOrders: true,
    editing: null,
    lastAddr: "",
    expandedOrders: new Set(),
    householdAddressDirty: false,
    householdAddress: ""
  },
  $ = id => document.getElementById(id),
  esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
  fmt = n => new Intl.NumberFormat("fr-FR").format(Math.round(n || 0)),
  ico = (n, c = "") => `<span class="ico ${c}"><svg><use href="#${n}"/></svg></span>`,
  fmtPhone = p => {
    if (!p) return "—";
    let s = String(p).replace(/\D/g, "");
    s.startsWith("243") && (s = s.slice(3));
    s.startsWith("0") && (s = s.slice(1));
    return "+243 " + s;
  },
  cleanUnit = u => {
    let s = String(u || "pièce").trim();
    s = s.replace(/^1\s+/i, "");
    return s || "pièce";
  };

const WM_BASE = "https://florygesco.github.io/flyora-im/",
  PRODUCTS_JSON = WM_BASE + "products.json",
  CAT_LABELS = {
    alim: "Alimentation", epic: "Épicerie", fruit: "Fruits & Légumes",
    bouch: "Boucherie", bois_s: "Boissons sans alcool", bois_l: "Produits laitiers",
    bois_a: "Boissons alcoolisées", gourm: "Gourmandises", boul: "Boulangerie",
    bijou: "Bijouterie", pharm: "Pharmacie", habill: "Habillement"
  };

const IMG_DB_NAME = "rapido_img_db",
  IMG_STORE = "images",
  IMG_CACHE_TTL = 24 * 60 * 60 * 1000;

let __imgDB = null;
const __blobURLs = new Map();

function openImgDB() {
  return new Promise((resolve, reject) => {
    if (__imgDB) return resolve(__imgDB);
    const req = indexedDB.open(IMG_DB_NAME, 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IMG_STORE)) {
        const store = db.createObjectStore(IMG_STORE, { keyPath: "url" });
        store.createIndex("exp", "exp", { unique: false });
      }
    };
    req.onsuccess = e => { __imgDB = e.target.result; resolve(__imgDB); };
    req.onerror = () => reject(req.error);
  });
}

async function imgCacheGet(url) {
  if (!url) return null;
  try {
    const db = await openImgDB();
    return await new Promise(resolve => {
      const tx = db.transaction(IMG_STORE, "readonly");
      const req = tx.objectStore(IMG_STORE).get(url);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && rec.exp > Date.now()) { resolve(rec.blob); }
        else { if (rec) imgCacheDelete(url); resolve(null); }
      };
      req.onerror = () => resolve(null);
    });
  } catch { return null; }
}

async function imgCacheSet(url, blob) {
  if (!url || !blob) return;
  try {
    const db = await openImgDB();
    await new Promise(resolve => {
      const tx = db.transaction(IMG_STORE, "readwrite");
      tx.objectStore(IMG_STORE).put({ url, blob, exp: Date.now() + IMG_CACHE_TTL, size: blob.size });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

async function imgCacheDelete(url) {
  try {
    const db = await openImgDB();
    await new Promise(resolve => {
      const tx = db.transaction(IMG_STORE, "readwrite");
      tx.objectStore(IMG_STORE).delete(url);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

async function imgCacheCleanup() {
  try {
    const db = await openImgDB(), now = Date.now();
    await new Promise(resolve => {
      const tx = db.transaction(IMG_STORE, "readwrite"),
        store = tx.objectStore(IMG_STORE),
        idx = store.index("exp"),
        range = IDBKeyRange.upperBound(now),
        req = idx.openCursor(range);
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

function getCachedImageURLSync(url) { return __blobURLs.get(url) || null; }

async function fetchAndCacheImage(url) {
  if (!url) return null;
  if (__blobURLs.has(url)) return __blobURLs.get(url);
  const cached = await imgCacheGet(url);
  if (cached) {
    const b = URL.createObjectURL(cached);
    __blobURLs.set(url, b);
    return b;
  }
  try {
    const r = await fetch(url, { mode: "cors" });
    if (!r.ok) return null;
    const blob = await r.blob();
    await imgCacheSet(url, blob);
    const b = URL.createObjectURL(blob);
    __blobURLs.set(url, b);
    return b;
  } catch { return null; }
}

imgCacheCleanup();
setInterval(imgCacheCleanup, 60 * 60 * 1000);

async function fetchWithRetry(url, opts = {}, cfg = {}) {
  const timeout = cfg.timeout ?? 4000, retries = cfg.retries ?? 2;
  for (let i = 0; i <= retries; i++) {
    try {
      const c = new AbortController, t = setTimeout(() => c.abort(), timeout);
      const r = await fetch(url, { ...opts, signal: c.signal });
      clearTimeout(t);
      if (!r.ok) throw Error("HTTP " + r.status);
      return r;
    } catch (e) {
      if (i === retries) throw e;
      await new Promise(r => setTimeout(r, 400 * (i + 1)));
    }
  }
}

function redirectToLogin() {
  sessionStorage.setItem("rapido_redirect_guard", String(Date.now()));
  window.location.replace("/login.html");
}

async function fetchMe() {
  try {
    const r = await fetchWithRetry("/api/auth/me", { credentials: "same-origin" }, { timeout: 5000, retries: 1 });
    if (r.status === 401) return null;
    if (!r.ok) return undefined;
    const d = await r.json();
    return d && d.authenticated ? d.user : null;
  } catch { return undefined; }
}

async function logoutUser() {
  try { await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }); } catch {}
  window.location.replace("/login.html");
}

function getDiscountRate() {
  if (!state.profile) return .02;
  const base = state.profile.discountRate ?? (state.profile.firstDeliveredAt ? ((Date.now() - new Date(state.profile.firstDeliveredAt).getTime()) / 86400000 >= 30 ? .03 : .02) : .02);
  const bonusUntil = state.profile.referralBonusExpiresAt ? new Date(state.profile.referralBonusExpiresAt).getTime() : 0;
  const bonus = bonusUntil > Date.now() ? .03 : 0;
  return Math.min(.05, base + bonus);
}

const applyDiscount = (p, r) => { p = Math.max(0, Number(p) || 0); return Math.ceil(p * (1 - r)); },
  getTier = p => { let t = TIERS[0]; for (const x of TIERS) p >= x.min && (t = x); return t; },
  getNextTier = p => { const i = TIERS.findIndex(t => t.id === getTier(p).id); return i < TIERS.length - 1 ? TIERS[i + 1] : null; };

let __cartSaveTimer = null;
const saveCart = () => {
  clearTimeout(__cartSaveTimer);
  __cartSaveTimer = setTimeout(() => { localStorage.setItem("cart", JSON.stringify(state.cart)); }, 300);
};
window.addEventListener("pagehide", () => {
  clearTimeout(__cartSaveTimer);
  localStorage.setItem("cart", JSON.stringify(state.cart));
});

const cartTotal = () => state.cart.reduce((s, it) => {
  const p = state.products.find(x => x.id === it.id) || it;
  const price = it.unitPrice != null ? it.unitPrice : getVariantPrice(p, it.unit);
  return s + applyDiscount(price, getDiscountRate()) * it.qty;
}, 0);

function lubNow() {
  const fmtD = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Lubumbashi",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, weekday: "short"
  });
  const parts = fmtD.formatToParts(new Date());
  const o = {}; parts.forEach(p => o[p.type] = p.value);
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[o.weekday];
  return {
    day: wd, hour: Number(o.hour), minute: Number(o.minute), second: Number(o.second),
    year: Number(o.year), month: Number(o.month), date: Number(o.day)
  };
}

function isPromoTime() {
  const d = lubNow();
  return d.hour >= 6 && (d.hour < 18 || (d.hour === 18 && d.minute < 30));
}

function isSundayWindowOpen() {
  const d = lubNow();
  return d.day === 0 && d.hour >= SUNDAY_WINDOW_START_HOUR && d.hour < SUNDAY_WINDOW_END_HOUR;
}

function getHousehold() { return state.profile?.household || null; }
function isHouseholdLinked() { const h = getHousehold(); return !!(h && h.id); }
function sundayEligible() {
  const h = getHousehold();
  if (!h) return false;
  return (h.sundayCount || 0) >= SUNDAY_GOAL && !h.sundayRewardUsed;
}
function sundayUsedByOther() {
  const h = getHousehold();
  if (!h) return false;
  if (!h.sundayRewardUsed) return false;
  if (!h.sundayUsedBy) return false;
  if (!state.user?.id) return false;
  return h.sundayUsedBy !== state.user.id;
}
function sundayUsedByMe() {
  const h = getHousehold();
  if (!h) return false;
  if (!h.sundayRewardUsed) return false;
  if (!state.user?.id) return false;
  return h.sundayUsedBy === state.user.id;
}
function getHouseholdAutoAddress() {
  const h = getHousehold();
  if (!h) return "";
  const parts = [];
  if (h.code) parts.push(h.code);
  if (h.avenue) parts.push(h.avenue);
  if (h.landmark) parts.push(h.landmark);
  return parts.join(" · ");
}

function toast(t, m) {
  const w = $("toastWrap"), e = document.createElement("div");
  e.className = "lat-toast";
  e.innerHTML = `<span class="t-ico">${ico("i-check")}</span><div><div style="font-size:10px;font-weight:900;color:var(--p);text-transform:uppercase">${esc(t)}</div><div style="font-size:12px;font-weight:700">${esc(m)}</div></div>`;
  w.appendChild(e);
  setTimeout(() => e.remove(), 2400);
}

const haptic = (ms = 10) => navigator.vibrate?.(ms);

const CAT_COLORS = {
  alim: ["#7c3aed", "#4c1d95"], epic: ["#b45309", "#78350f"], fruit: ["#16a34a", "#14532d"],
  bouch: ["#dc2626", "#7f1d1d"], bois_s: ["#0ea5e9", "#0c4a6e"], bois_l: ["#3b82f6", "#1e3a8a"],
  bois_a: ["#a855f7", "#581c87"], gourm: ["#ec4899", "#831843"], boul: ["#f59e0b", "#78350f"],
  bijou: ["#eab308", "#713f12"], pharm: ["#14b8a6", "#134e4a"], habill: ["#6366f1", "#312e81"],
  default: ["#0a214f", "#051332"]
};

const normalizeProduct = p => {
  if (p._section) return null;
  const variants = Array.isArray(p.v) ? p.v : [];
  const first = variants[0] || {};
  return {
    id: p.id, name: p.n || p.name || "Produit",
    category: p.c || p.category || "autre",
    image: p.img ? (WM_BASE + p.img) : (p.image || ""),
    desc: p.d || p.desc || "Produit de qualité, livré rapidement à Lubumbashi.",
    published: p.p !== false,
    unit: cleanUnit(first.u || p.unit || "pièce"),
    price: Number(first.pr) || Number(p.price) || 0,
    stock: Number(first.s) || Number(p.stock) || 10,
    variants: variants.map(v => ({
      unit: cleanUnit(v.u),
      price: Number(v.pr) || 0,
      stock: Number(v.s) || 10
    }))
  };
};

const cartKey = (id, unit) => id + "|" + cleanUnit(unit),
  findVariant = (p, unit) => {
    if (!p.variants || !p.variants.length) return null;
    return p.variants.find(v => v.unit === cleanUnit(unit)) || p.variants[0];
  },
  getVariantPrice = (p, unit) => { const v = findVariant(p, unit); return v ? v.price : p.price; },
  getVariantStock = (p, unit) => { const v = findVariant(p, unit); return v ? v.stock : p.stock; };

let __imgObserver = null;
function getImgObserver() {
  if (__imgObserver) return __imgObserver;
  __imgObserver = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target;
      __imgObserver.unobserve(img);
      const url = img.dataset.src;
      if (!url) continue;
      const sync = getCachedImageURLSync(url);
      if (sync) { img.src = sync; img.removeAttribute("data-src"); continue; }
      img.src = url; img.removeAttribute("data-src");
      fetchAndCacheImage(url).then(b => { if (b && img.isConnected) img.src = b; });
    }
  }, { root: $("mainScroll"), rootMargin: "200px 0px" });
  return __imgObserver;
}
function observeImages() {
  const obs = getImgObserver();
  $("cards").querySelectorAll("img[data-src]").forEach(img => obs.observe(img));
}

async function loadProducts() {
  try {
    const r = await fetchWithRetry(PRODUCTS_JSON + "?t=" + Date.now(), {}, { timeout: 8000, retries: 2 });
    const d = await r.json();
    const list = Array.isArray(d) ? d : (d.products || d.items || []);
    state.products = list.map(normalizeProduct).filter(Boolean).filter(p => p.published);
    if (!state.loading) { renderChips(); renderShop(); }
  } catch { state.products = []; }
}

async function loadOrders() {
  state.loadingOrders = true;
  try {
    const r = await fetchWithRetry("/api/orders", { credentials: "same-origin" }, { timeout: 6000, retries: 1 });
    const d = await r.json();
    state.orders = (Array.isArray(d) ? d : d.orders || []).sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
  } catch { state.orders = []; }
  finally { state.loadingOrders = false; }
}

async function loadProfile() {
  try {
    const r = await fetchWithRetry("/api/profile", { credentials: "same-origin" }, { timeout: 6000, retries: 1 });
    if (r.ok) {
      const d = await r.json();
      state.profile = { ...(state.profile || {}), ...d };
    }
  } catch {}
}

function renderChips() {
  const c = ["all", ...new Set(state.products.map(p => p.category).filter(Boolean))];
  $("chips").innerHTML = c.map(x => `<button class="cat-pill ${state.cat === x ? "on" : ""}" data-cat="${esc(x)}">${esc(x === "all" ? "Tous" : (CAT_LABELS[x] || x))}</button>`).join("");
  $("chips").querySelectorAll(".cat-pill").forEach(e => {
    e.onclick = () => {
      state.cat = e.dataset.cat;
      state.visibleCount = 6;
      renderChips(); filterShop(); haptic(8);
    };
  });
}

function renderShopSkeleton() {
  $("cards").innerHTML = Array.from({ length: 6 }).map(() => '<div class="skel" style="height:170px"></div>').join("");
}

function filterShop() {
  const q = state.search.toLowerCase().trim(),
    cards = $("cards").querySelectorAll(".card");
  let shown = 0;
  cards.forEach(card => {
    const p = state.products.find(x => x.id === card.dataset.id);
    if (!p) return;
    const matchCat = state.cat === "all" || p.category === state.cat,
      matchSearch = !q || (p.name || "").toLowerCase().includes(q),
      show = matchCat && matchSearch && shown < state.visibleCount;
    card.style.display = show ? "" : "none";
    if (show) shown++;
  });
  $("shopEmpty").classList.toggle("hidden", shown > 0);
  observeImages();
}

function isFullyInCart(p) {
  if (!p.variants || !p.variants.length) return state.cart.some(x => x.id === p.id);
  return p.variants.every(v => state.cart.some(x => x.key === cartKey(p.id, v.unit)));
}

function renderShop() {
  if (state.loading) return renderShopSkeleton();
  const rate = getDiscountRate(),
    h = state.products.map(p => {
      const out = (p.stock || 0) <= 0,
        inAll = isFullyInCart(p),
        price = applyDiscount(p.price, rate),
        old = p.price,
        unit = cleanUnit(p.unit),
        cols = CAT_COLORS[p.category] || CAT_COLORS.default,
        bg = `background:linear-gradient(135deg,${cols[0]},${cols[1]})`;
      return `<div class="card" data-id="${esc(p.id)}" style="display:none">
        <div class="card-img" style="${bg}">
          <img data-src="${esc(p.image)}" decoding="async" loading="lazy" onerror="this.style.display='none';this.parentElement.classList.add('no-img')">
        </div>
        <div class="card-body">
          <div class="card-name">${esc(p.name)}</div>
          <div class="card-foot">
            <div class="card-prices">
              <div class="card-price">${fmt(price)} FC</div>
              <div class="card-subline">
                ${old > price ? `<span class="card-old">${fmt(old)} FC</span><span class="card-sep"></span>` : ""}
                <span class="card-unit">/ ${esc(unit)}</span>
              </div>
            </div>
            <button class="card-add ${inAll ? "added" : ""}" data-add="${esc(p.id)}" ${out ? "disabled" : ""} aria-label="Ajouter au panier">${ico(out ? "i-x" : inAll ? "i-check" : "i-cart")}</button>
          </div>
        </div>
      </div>`;
    }).join("");
  $("cards").innerHTML = h;
  $("cards").querySelectorAll(".card").forEach(e => {
    e.onclick = t => { t.target.closest("[data-add]") || openProductModal(e.dataset.id); };
  });
  $("cards").querySelectorAll("[data-add]").forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      const p = state.products.find(x => x.id === b.dataset.add);
      if (!p) return;
      if (isFullyInCart(p)) { state.cartStep = 1; openCart(); return; }
      openProductModal(p.id);
    };
  });
  filterShop();
}

let __savedScroll = 0;
function openProductModal(id) {
  const p = state.products.find(x => x.id === id);
  if (!p) return;
  __savedScroll = $("mainScroll").scrollTop;
  const sheet = $("sheetProduct"), box = $("productBox");
  const close = () => {
    sheet.classList.remove("on");
    requestAnimationFrame(() => { $("mainScroll").scrollTop = __savedScroll; });
  };
  sheet.onclick = e => { if (e.target === sheet) close(); };
  let selectedUnit = (p.variants?.[0]?.unit) || p.unit || "pièce", q = 1;
  box.innerHTML = `<div class="pd-sheet">
    <div class="pd-head"><h3>Détails du produit</h3><button class="pd-close" id="pdClose" type="button" aria-label="Fermer">${ico("i-x")}</button></div>
    <div class="pd-top">
      <div class="pd-media" id="pdMedia"></div>
      <div class="pd-info">
        <div class="pd-name" id="pdName"></div>
        <div class="pd-price" id="pdPrice"></div>
        <div class="pd-old-row" id="pdOldRow"><span class="pd-old" id="pdOld"></span><span class="pd-off" id="pdOff"></span></div>
        <div class="pd-desc" id="pdDesc"></div>
        <div class="pd-stock" id="pdStock"></div>
      </div>
    </div>
    <div class="pd-sep"></div>
    <div class="pd-h">Choisissez votre quantité</div>
    <div class="pd-sub">Sélectionnez une unité de vente</div>
    <div class="pd-units" id="pdUnits"></div>
    <div class="pd-sep"></div>
    <div class="pd-qty-row">
      <div class="pd-h">Quantité</div>
      <div class="pd-stepper">
        <button id="pdMinus" type="button" aria-label="Moins">${ico("i-minus")}</button>
        <input id="pdQty" type="number" inputmode="numeric" min="1" value="${q}">
        <button id="pdPlus" type="button" aria-label="Plus">${ico("i-plus")}</button>
      </div>
    </div>
    <button class="pd-add" id="pdAdd" type="button"></button>
  </div>`;
  $("pdClose").onclick = close;
  (async () => {
    const media = $("pdMedia");
    if (!media) return;
    const sync = getCachedImageURLSync(p.image), src = sync || p.image,
      img = document.createElement("img");
    img.alt = p.name; img.decoding = "async";
    img.onerror = () => { img.remove(); media.classList.add("no-img"); };
    img.src = src;
    media.appendChild(img);
    if (!sync && p.image) {
      const fresh = await fetchAndCacheImage(p.image);
      if (fresh && img.isConnected) img.src = fresh;
    }
  })();
  $("pdName").textContent = p.name;
  $("pdDesc").textContent = p.desc;
  const renderUnits = () => {
    const rate = getDiscountRate();
    $("pdUnits").innerHTML = (p.variants || []).map(v => {
      const active = v.unit === selectedUnit, off = v.stock <= 0,
        pr = applyDiscount(v.price, rate),
        inCart = state.cart.some(x => x.key === cartKey(p.id, v.unit));
      return `<button type="button" class="pd-unit ${active ? "on" : ""} ${off ? "off" : ""}" data-unit="${esc(v.unit)}" ${off ? "disabled" : ""}><b>${esc(cleanUnit(v.unit))}</b><span>${fmt(pr)} FC</span><span class="pd-check">${inCart ? "✓" : ""}</span></button>`;
    }).join("");
    $("pdUnits").querySelectorAll("[data-unit]").forEach(b => {
      b.onclick = () => {
        selectedUnit = b.dataset.unit;
        q = 1; $("pdQty").value = q;
        renderUnits(); updatePrice(); haptic(8);
      };
    });
  };
  const updatePrice = () => {
    const rate = getDiscountRate(),
      basePrice = getVariantPrice(p, selectedUnit),
      price = applyDiscount(basePrice, rate),
      percent = Math.round((1 - price / basePrice) * 100),
      stock = getVariantStock(p, selectedUnit),
      key = cartKey(p.id, selectedUnit),
      already = state.cart.some(x => x.key === key),
      out = stock <= 0;
    $("pdPrice").textContent = fmt(price) + " FC";
    if (percent > 0) {
      $("pdOldRow").style.display = "";
      $("pdOld").textContent = fmt(basePrice) + " FC";
      $("pdOff").textContent = "-" + percent + "%";
    } else { $("pdOldRow").style.display = "none"; }
    const st = $("pdStock");
    st.textContent = stock > 0 ? "En stock" : "Rupture de stock";
    st.className = "pd-stock" + (stock > 0 ? "" : " out");
    const add = $("pdAdd");
    add.classList.toggle("added", already);
    if (out) {
      add.disabled = true;
      add.innerHTML = `${ico("i-x")} Rupture de stock`;
      add.onclick = null;
    } else if (already) {
      add.disabled = false;
      add.innerHTML = `${ico("i-check")} Déjà dans le panier · Voir le panier`;
      add.onclick = () => { close(); state.cartStep = 1; openCart(); };
    } else {
      add.disabled = false;
      add.innerHTML = `${ico("i-cart")} Ajouter au panier · ${fmt(price * q)} FC`;
      add.onclick = () => {
        if (getVariantStock(p, selectedUnit) <= 0) return;
        addToCart(p.id, selectedUnit, q);
        close();
      };
    }
  };
  $("pdMinus").onclick = () => { if (q > 1) { q--; $("pdQty").value = q; updatePrice(); } };
  $("pdPlus").onclick = () => { q++; $("pdQty").value = q; updatePrice(); };
  $("pdQty").oninput = e => { const v = parseInt(e.target.value, 10); if (!isNaN(v) && v >= 1) q = v; updatePrice(); };
  $("pdQty").onblur = e => { const v = parseInt(e.target.value, 10); q = isNaN(v) || v < 1 ? 1 : v; e.target.value = q; updatePrice(); };
  renderUnits(); updatePrice();
  sheet.classList.add("on");
}

function addToCart(id, unit, qty = 1) {
  const p = state.products.find(x => x.id === id);
  if (!p) return;
  unit = cleanUnit(unit);
  const unitPrice = getVariantPrice(p, unit),
    key = cartKey(id, unit),
    existing = state.cart.find(x => x.key === key);
  if (existing) { toast("Déjà au panier", p.name + " (" + unit + ")"); return; }
  state.cart.push({ key, id: p.id, name: p.name, unit, unitPrice, basePrice: unitPrice, image: p.image, qty });
  saveCart();
  updateCartPill();
  const btn = document.querySelector(`[data-add="${id}"]`);
  if (btn) { btn.classList.add("added"); btn.innerHTML = ico("i-check"); }
  haptic(15);
  toast("Panier", qty + "× " + p.name + " (" + unit + ")");
  try {
    const bc = new BroadcastChannel("rapidof-cart");
    bc.postMessage({ type: "cart-updated", cart: state.cart });
    bc.close();
  } catch {}
}

function updateCartPill() {
  $("cartCount").textContent = state.cart.reduce((s, x) => s + x.qty, 0);
  $("cartTotal").textContent = fmt(cartTotal()) + " FC";
}

const closeCart = () => $("cartFull").classList.remove("on");
function openCart() { $("cartFull").classList.add("on"); renderCart(); }

function updateCartFooter() {
  const f = $("cartFoot");
  if (state.cartStep === 1) {
    f.innerHTML = `<div class="totals"><div class="l"><span class="ic">${ico("i-cart")}</span><span>Sous-total</span></div><b>${fmt(cartTotal())} FC</b></div><button class="primary-btn" id="cartNext"><span class="btn-lbl">Continuer ${ico("i-chevron-right")}</span></button>`;
    $("cartNext").onclick = () => { state.cartStep = 2; renderCart(); };
  }
}

function updateCartPillPrices() {
  const sub = cartTotal();
  const tot = $("cartTotal");
  if (tot) tot.textContent = fmt(sub) + " FC";
}

function renderCart() {
  const b = $("cartBody"), f = $("cartFoot"), c = state.cart, rate = getDiscountRate();
  if (state.cartStep === 1) {
    $("cartHeadTitle").textContent = "Panier";
    $("cartStepTag").textContent = "1 / 2";
    if (!c.length) {
      b.innerHTML = '<div class="empty-state">Panier vide</div>';
      f.innerHTML = '<button class="ghost-btn" id="cClose">Fermer</button>';
      $("cClose").onclick = closeCart;
      return;
    }
    b.innerHTML = c.map(it => {
      const p = state.products.find(x => x.id === it.id) || it,
        basePrice = it.unitPrice != null ? it.unitPrice : getVariantPrice(p, it.unit),
        price = applyDiscount(basePrice, rate),
        unit = cleanUnit(it.unit),
        src = getCachedImageURLSync(it.image) || it.image || "";
      const imgHtml = src
        ? `<img src="${esc(src)}" onerror="this.style.visibility='hidden'">`
        : `<div class="no-img">${ico("i-bag")}</div>`;
      return `<div class="cart-item" data-key="${esc(it.key)}">
        ${imgHtml}
        <div class="info">
          <div class="nm">${esc(it.name)}</div>
          <div class="unit">${esc(it.qty)} ${esc(unit)}</div>
          <div class="pr">${fmt(price)} FC × ${esc(it.qty)}</div>
        </div>
        <div class="right">
          <div class="qty-ctrl">
            <button data-q="-1" data-key="${esc(it.key)}" aria-label="Moins">${ico("i-minus")}</button>
            <input type="number" min="1" inputmode="numeric" value="${it.qty}" data-qty="${esc(it.key)}" aria-label="Quantité">
            <button data-q="1" data-key="${esc(it.key)}" aria-label="Plus">${ico("i-plus")}</button>
          </div>
          <div class="line-total">${fmt(price * it.qty)} FC</div>
        </div>
      </div>`;
    }).join("");
    b.querySelectorAll("[data-q]").forEach(btn => {
      btn.onclick = () => {
        const x = state.cart.find(z => z.key === btn.dataset.key);
        if (!x) return;
        const delta = parseInt(btn.dataset.q, 10);
        x.qty += delta;
        const row = b.querySelector(`.cart-item[data-key="${btn.dataset.key}"]`);
        if (x.qty <= 0) {
          state.cart = state.cart.filter(z => z.key !== btn.dataset.key);
          row?.remove();
          if (!state.cart.length) { renderCart(); return; }
        } else {
          const p = state.products.find(z => z.id === x.id) || x,
            basePrice = x.unitPrice != null ? x.unitPrice : getVariantPrice(p, x.unit),
            price = applyDiscount(basePrice, getDiscountRate());
          if (row) {
            row.querySelector('.unit').textContent = `${x.qty} ${cleanUnit(x.unit)}`;
            row.querySelector('.pr').textContent = `${fmt(price)} FC × ${x.qty}`;
            row.querySelector('.line-total').textContent = `${fmt(price * x.qty)} FC`;
            const inp = row.querySelector('input');
            if (inp) inp.value = x.qty;
          }
        }
        saveCart();
        updateCartPill();
        updateCartFooter();
        updateCartPillPrices();
        haptic(8);
      };
    });
    b.querySelectorAll("[data-qty]").forEach(inp => {
      inp.onblur = () => {
        const x = state.cart.find(z => z.key === inp.dataset.qty);
        if (!x) return;
        const v = parseInt(inp.value, 10);
        x.qty = isNaN(v) || v < 1 ? 1 : v;
        saveCart();
        updateCartPill();
        updateCartFooter();
        updateCartPillPrices();
        renderCart();
      };
    });
    updateCartFooter();
    return;
  }

  $("cartHeadTitle").textContent = "Livraison";
  $("cartStepTag").textContent = "2 / 2";
  b.innerHTML = "";
  const sub = cartTotal(),
    plaf = state.profile ? getTier(state.profile.points || 0).plafond : 20000,
    promo = isPromoTime(),
    sunOpen = isSundayWindowOpen(),
    sunElig = sundayEligible(),
    sunActive = sunOpen && sunElig,
    del = sunActive ? 0 : (promo ? DELIVERY_PROMO : DELIVERY_STD),
    sunGift = sunActive ? Math.min(SUNDAY_REWARD, sub) : 0,
    total = Math.max(0, sub - sunGift) + del,
    low = sub < MIN_ORDER, high = sub > plaf,
    ed = !!state.editing;
  const autoAddr = getHouseholdAutoAddress();
  let addr = ed && state.editing.address ? state.editing.address : (state.householdAddressDirty ? state.householdAddress : (autoAddr || state.lastAddr || ""));
  if (!state.householdAddressDirty && autoAddr) { state.householdAddress = autoAddr; }
  const addrIsAuto = !state.householdAddressDirty && !!autoAddr && addr === autoAddr;
  const hasHousehold = isHouseholdLinked();

  let mb;
  if (low) {
    const rest = MIN_ORDER - sub, pct = Math.min(100, sub / MIN_ORDER * 100);
    mb = `<div class="del-min"><div class="top"><b>${ico("i-clock")}Minimum requis</b><span>${fmt(MIN_ORDER)} FC</span></div><div class="bar"><i style="width:${pct}%"></i></div><p>Ajoutez <b>${fmt(rest)} FC</b> pour atteindre le minimum de ${fmt(MIN_ORDER)} FC.</p></div>`;
  } else if (high) {
    const over = sub - plaf;
    mb = `<div class="del-min over"><div class="top"><b>${ico("i-alert")}Plafond dépassé</b><span>${fmt(plaf)} FC</span></div><div class="bar"><i style="width:100%"></i></div><p>Retirez <b>${fmt(over)} FC</b> pour respecter votre plafond.</p></div>`;
  } else {
    mb = `<div class="del-min ok"><div class="top"><b>${ico("i-clock")}Minimum atteint</b><span>${fmt(sub)} FC</span></div><div class="bar"><i style="width:100%"></i></div><p><span class="ok-ic">✓</span>Vous pouvez continuer votre commande.</p></div>`;
  }

  const giftRow = sunGift > 0
    ? `<div class="r gift"><span class="l">${ico("i-gift")} Offre gratuite du dimanche</span><b>−${fmt(sunGift)} FC</b></div>`
    : "";
  const addrTag = addrIsAuto
    ? `<span class="auto-tag">Auto</span>`
    : `<span class="auto-tag manual">Manuel</span>`;

  b.innerHTML = `
    <div class="del-addr">
      <svg class="del-addr-pin-bg" viewBox="0 0 24 24" fill="currentColor"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3" fill="#0b162b"/></svg>
      <div class="del-addr-top">
        <span class="ic">${ico("i-pin")}</span><b>Adresse de livraison</b>${addrTag}
      </div>
      <div class="del-addr-field">
        <span class="home-ic ico"><svg><use href="#i-home"/></svg></span>
        <textarea id="addrInput" rows="1" placeholder="Av. Kasavubu, quartier... référence">${esc(addr)}</textarea>
        <button type="button" class="edit-btn" id="addrEditBtn" aria-label="Modifier adresse">${ico("i-edit")}</button>
      </div>
      <small><span class="info-ic">i</span>${hasHousehold ? "Adresse du ménage pré-remplie · modifiable" : "Précisez votre avenue, quartier et référence."}</small>
    </div>
    <div class="del-sum">
      <h4>${ico("i-file")}Résumé de commande</h4>
      <div class="r"><span class="l">${ico("i-cart")} Sous-total</span><b>${fmt(sub)} FC</b></div>
      ${giftRow}
      <div class="r"><span class="l">${ico("i-truck")} Livraison${promo && !sunActive ? '<span class="promo-tag">PROMO</span>' : ""}</span><b>${sunActive ? "Offerte" : fmt(del) + " FC"}</b></div>
      <div class="total ${total === 0 ? "free" : ""}"><span>${ico("i-wallet")}Total à payer</span><b>${total === 0 ? "0 FC 🎉" : fmt(total) + " FC"}</b></div>
    </div>
    ${mb}`;

  const upd = () => {
    const v = ($("addrInput")?.value || "").trim(),
      ok = v.length >= 5,
      can = !low && !high && ok,
      btn = $("orderBtn");
    if (!btn) return;
    btn.disabled = !can;
    btn.className = "primary-btn " + (!can ? "danger" : (total === 0 ? "free" : ""));
    $("orderBtnLbl").innerHTML = low
      ? `${ico("i-bag")}Ajouter des articles · ${fmt(MIN_ORDER - sub)} FC restants`
      : high
        ? `${ico("i-alert")}Dépassement · Max ${fmt(plaf)} FC`
        : !ok
          ? `${ico("i-alert")}Adresse de livraison requise`
          : sunActive && total === 0
            ? `${ico("i-gift")}Commander gratuitement · 0 FC`
            : `${ico("i-check")}${ed ? "Enregistrer" : "Commander"} · ${fmt(total)} FC`;
  };

  f.innerHTML = `<button class="primary-btn danger" id="orderBtn" disabled><span class="prog-fill" id="orderProgFill"></span><span class="btn-lbl" id="orderBtnLbl"></span></button><button class="ghost-btn" id="cartBack2">${ico("i-arrow-left")} Retour au panier</button>`;
  upd();

  $("addrInput").oninput = () => {
    state.householdAddress = $("addrInput").value;
    state.householdAddressDirty = true;
    const tag = b.querySelector(".del-addr-top .auto-tag");
    if (tag) { tag.className = "auto-tag manual"; tag.textContent = "Manuel"; }
    upd();
  };
  const ae = $("addrEditBtn");
  ae && (ae.onclick = () => $("addrInput").focus());
  $("orderBtn").onclick = () => {
    const a = ($("addrInput").value || "").trim();
    if (a.length < 5) return toast("Adresse requise", "Renseignez votre adresse complète");
    state.lastAddr = a;
    submitOrder(ed);
  };
  $("cartBack2").onclick = () => { state.cartStep = 1; renderCart(); };
}

async function submitOrder(isEdit = false) {
  if (!state.user || !state.profile) return;
  const rate = getDiscountRate(),
    sub = cartTotal(),
    plaf = getTier(state.profile.points || 0).plafond;
  if (sub < MIN_ORDER) {
    toast("Minimum requis", "Ajoutez " + fmt(MIN_ORDER - sub) + " FC pour atteindre " + fmt(MIN_ORDER) + " FC");
    return;
  }
  if (sub > plaf) {
    toast("Plafond dépassé", "Maximum autorisé : " + fmt(plaf) + " FC");
    return;
  }
  const addr = ($("addrInput").value || "").trim();
  if (addr.length < 5) return void toast("Adresse requise", "Adresse invalide");
  const btn = $("orderBtn"), prog = $("orderProgFill"), lbl = $("orderBtnLbl");
  btn.disabled = true;
  btn.style.opacity = ".7";
  lbl.innerHTML = `${ico("i-clock")} Envoi en cours...`;
  let p = 0;
  const timer = setInterval(() => { p = Math.min(90, p + 15); prog.style.width = p + "%"; }, 180);
  const sunOpen = isSundayWindowOpen(),
    sunElig = sundayEligible(),
    sunActive = sunOpen && sunElig,
    del = sunActive ? 0 : (isPromoTime() ? DELIVERY_PROMO : DELIVERY_STD),
    sunGift = sunActive ? Math.min(SUNDAY_REWARD, sub) : 0,
    total = Math.max(0, sub - sunGift) + del,
    points = Math.floor(sub / 1000),
    household = getHousehold(),
    items = state.cart.map(it => {
      const pr = state.products.find(x => x.id === it.id) || it,
        basePrice = it.unitPrice != null ? it.unitPrice : getVariantPrice(pr, it.unit),
        unitPrice = applyDiscount(basePrice, rate);
      return { id: it.id, key: it.key, name: it.name, unit: cleanUnit(it.unit), basePrice, unitPrice, qty: it.qty, lineTotal: unitPrice * it.qty, image: it.image || "" };
    });
  try {
    const payload = {
      items, subtotal: sub, delivery: del, total, address: addr, points,
      deliveryPromo: isPromoTime(),
      deliverySlot: sunActive ? "sunday" : (isPromoTime() ? "promo" : "standard"),
      useSundayReward: sunActive,
      householdId: household?.id || null
    };
    let res;
    if (isEdit && state.editing) {
      res = await fetch(`/api/orders/${state.editing.id}`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        credentials: "same-origin", body: JSON.stringify(payload)
      });
      state.editing = null;
    } else {
      res = await fetch("/api/orders", {
        method: "POST", headers: { "Content-Type": "application/json" },
        credentials: "same-origin", body: JSON.stringify(payload)
      });
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw Error(err.message || "Commande impossible");
    }
    clearInterval(timer);
    prog.style.width = "100%";
    await new Promise(r => setTimeout(r, 250));
    state.cart = [];
    state.cartStep = 1;
    state.householdAddressDirty = false;
    state.householdAddress = "";
    saveCart();
    updateCartPill();
    renderShop();
    await loadProfile();
    await loadOrders();
    state.expandedOrders.clear();
    renderOrders();
    renderAccount();
    renderSundayBannerSmart();
    closeCart();
    haptic(25);
    document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("on"));
    document.querySelector('.nav-btn[data-tab="orders"]')?.classList.add("on");
    ["shop", "orders"].forEach(v => $("view" + v.charAt(0).toUpperCase() + v.slice(1)).classList.toggle("hidden", v !== "orders"));
    $("bottomNav").classList.remove("hide");
    $("mainScroll").scrollTop = 0;
  } catch (err) {
    clearInterval(timer);
    btn.disabled = false;
    btn.style.opacity = "";
    lbl.innerHTML = `${ico("i-check")}${isEdit ? "Enregistrer" : "Commander"}`;
    toast("Erreur", err.message || "Réessayez");
    renderCart();
  }
}

function getOrderTimeMs(o) {
  if (o.createdAt?.seconds) return o.createdAt.seconds * 1000;
  if (o.createdAt?.toDate) return o.createdAt.toDate().getTime();
  if (o.createdAt) return new Date(o.createdAt).getTime();
  return 0;
}
function isOrderCompact(o) {
  const t = getOrderTimeMs(o);
  return t && Date.now() - t > ORDER_COLLAPSE_MS;
}

function renderOrders() {
  const l = $("ordersList");
  if (!l) return;
  if (state.loadingOrders) {
    l.innerHTML = Array.from({ length: 3 }).map(() => '<div class="skel" style="height:90px;margin-bottom:12px"></div>').join("");
    return;
  }
  if (!state.orders.length) {
    l.innerHTML = '<div class="empty-state">Aucune commande</div>';
    return;
  }
  const labels = {
    ordered: "Commande reçue", pending: "Commande reçue", verification: "Commande reçue",
    confirmed: "Commande en préparation", supplying: "Commande en préparation", ready: "Commande en préparation",
    delivering: "Commande en livraison", delivered_paid: "Commande livrée", cancelled: "Commande annulée"
  };
  l.innerHTML = state.orders.map(o => {
    const code = o.orderCode || "RPD-" + String(o.id).slice(-8).toUpperCase();
    const dateStr = o.createdAt?.seconds
      ? new Date(o.createdAt.seconds * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })
      : "";
    const compact = isOrderCompact(o) && !state.expandedOrders.has(o.id);
    const cls = ["cancelled", "failed", "returned"].includes(o.status)
      ? "ko"
      : ["verification", "confirmed", "supplying", "ready", "delivering"].includes(o.status)
        ? "prog" : "pending";
    const totalQty = (o.items || []).reduce((s, x) => s + (x.qty || 0), 0);
    const created = getOrderTimeMs(o);
    const canCancel = created && Date.now() - created < 300000 && !["cancelled", "delivered_paid"].includes(o.status);
    const editableUntil = o.editableUntil?.toDate
      ? o.editableUntil.toDate().getTime()
      : o.editableUntil ? new Date(o.editableUntil).getTime() : 0;
    const canEdit = editableUntil > Date.now() && !["cancelled", "delivered_paid"].includes(o.status);
    const hasHousehold = !!o.householdId || !!o.householdCode;
    const householdBadge = hasHousehold
      ? `<div class="order-household-badge">${ico("i-home")}<div class="hb-txt">${o.householdCode ? `<b>${esc(o.householdCode)}</b>` : "Ménage"}${o.householdLandmark ? " · " + esc(o.householdLandmark) : ""}</div>${o.householdCode && (sundayUsedByOther() && o.deliverySlot === "sunday") ? `<span class="hb-chef">👑 ${esc(getHousehold()?.sundayUsedByName || "Chef")}</span>` : ""}</div>`
      : "";
    const bagBg = o.status === "delivered_paid" ? "linear-gradient(135deg,#22c55e,#16a34a)" : "";

    if (compact) {
      return `<div class="order-card compact" data-card="${esc(o.id)}">
        <div class="order-banner">
          <div class="order-bag" style="${bagBg}">${ico(o.status === "delivered_paid" ? "i-check" : "i-bag")}</div>
          <div class="order-banner-info">
            <div class="order-banner-code">${esc(code)}</div>
            <div class="order-banner-meta">
              <span class="order-status ${cls}" style="padding:3px 8px;font-size:8.5px">${labels[o.status] || o.status}</span>
              <span>${totalQty} art.</span>
              ${dateStr ? `<span>${esc(dateStr)}</span>` : ""}
            </div>
          </div>
          <div class="order-banner-total">${fmt(o.total)} FC</div>
          <div class="order-banner-toggle">${ico("i-chevron-right")}</div>
        </div>
      </div>`;
    }

    const itemsHtml = (o.items || []).map(i => {
      const src = getCachedImageURLSync(i.image) || i.image || "";
      const imgHtml = src
        ? `<img src="${esc(src)}" onerror="this.style.display='none'">`
        : `<div class="no-img">${ico("i-bag")}</div>`;
      return `<div class="order-art-row">
        <div class="p">${imgHtml}<div class="nm">${esc(i.name)}</div></div>
        <div class="q">${i.qty}</div>
        <div class="u">${esc(cleanUnit(i.unit || "pièce"))}</div>
      </div>`;
    }).join("");

    const digits = String(o.deliveryCode || "").replace(/\D/g, "").slice(0, 4);
    const deliveryCode = o.deliveryCode && o.status !== "delivered_paid"
      ? `<div class="order-delivery-code">
          <div class="dc-head">${ico("i-shield")}<b>Code de livraison</b></div>
          <div class="dc-row">
            <div class="dc-digits">${digits.split("").map(d => `<div class="dc-digit">${esc(d)}</div>`).join("")}</div>
            <button type="button" class="dc-copy" data-copy="${esc(o.deliveryCode)}">${ico("i-copy")}Copier</button>
          </div>
          <div class="dc-warn">${ico("i-alert")}<span>Ne communiquez ce code au livreur qu'à la réception de votre commande.</span></div>
        </div>`
      : "";

    const thanksBtn = o.status !== "cancelled"
      ? `<div class="order-thanks"><span class="ic">${ico("i-check")}</span>Merci pour votre commande !</div>`
      : "";

    const sundayBadge = o.deliverySlot === "sunday"
      ? `<div style="font-size:11px;font-weight:900;color:#fb923c;margin-bottom:6px">🎁 OFFRE GRATUITE DU DIMANCHE appliquée${o.sundayRewardApplied ? " · utilisée par vous" : (sundayUsedByOther() ? ` · utilisée par ${esc(getHousehold()?.sundayUsedByName || "un membre")}` : "")}</div>`
      : "";

    return `<div class="order-card ${o.deliverySlot === "sunday" ? "sunday" : ""}" data-card="${esc(o.id)}">
      <div class="order-details">
        <div class="order-top">
          <div class="order-bag" style="${o.status === "delivered_paid" ? "background:linear-gradient(135deg,#22c55e,#16a34a)" : ""}">${ico(o.status === "delivered_paid" ? "i-check" : "i-bag")}</div>
          <div class="order-ref">
            <div class="order-ref-row"><b>${esc(code)}</b><button type="button" data-copy="${esc(code)}" aria-label="Copier le code">${ico("i-copy")}</button></div>
            <div class="order-date">${ico("i-calendar")}<span>${esc(dateStr || "—")}</span></div>
          </div>
          <div class="order-top-right">
            <button type="button" class="order-collapse-btn" data-toggle="${esc(o.id)}" aria-label="Réduire">${ico("i-x")}</button>
          </div>
        </div>
        <div class="order-status ${cls}">${ico("i-truck")}${labels[o.status] || o.status}</div>
        <div class="order-articles">
          <div class="order-art-head"><div>Produit</div><div>Quantité</div><div>Unité</div></div>
          ${itemsHtml}
        </div>
        <div class="order-total-row">
          <div class="l">Total à payer :</div>
          <div class="order-total-val">${fmt(o.total)} FC</div>
        </div>
        <div class="order-eta-card">
          <div class="eta-ic">${ico("i-clock")}</div>
          <div class="eta-txt">
            <div class="lbl">Livraison estimée</div>
            <div class="val">30 à 45 minutes</div>
          </div>
        </div>
        ${sundayBadge}
        ${o.deliveryPromo ? `<div style="font-size:10.5px;font-weight:800;color:#4ade80;margin-bottom:6px">✓ Frais de livraison promo ${fmt(DELIVERY_PROMO)} FC appliqués</div>` : ""}
        ${householdBadge}
        ${deliveryCode}
        <div class="order-foot"><span>${esc(o.userName || state.profile?.name || "—")}</span><span class="qty">${ico("i-package")}${totalQty} article${totalQty > 1 ? "s" : ""}</span></div>
        ${thanksBtn}
        ${canEdit || canCancel
          ? `<div style="display:flex;gap:8px;margin-top:8px">
              ${canEdit ? `<button style="flex:1;padding:9px;border-radius:11px;font-size:11.5px;font-weight:900;background:linear-gradient(135deg,#f59e0b,#ea580c);color:#fff" data-edit="${esc(o.id)}">Modifier</button>` : ""}
              ${canCancel ? `<button style="flex:1;padding:9px;border-radius:11px;font-size:11.5px;font-weight:900;background:var(--sf2);color:var(--ink2)" data-cancel="${esc(o.id)}">Annuler</button>` : ""}
            </div>`
          : ""}
      </div>
    </div>`;
  }).join("");

  l.querySelectorAll(".order-card").forEach(card => {
    card.onclick = t => {
      if (t.target.closest("[data-copy]") || t.target.closest("[data-edit]") || t.target.closest("[data-cancel]")) return;
      const id = card.dataset.card;
      if (!id) return;
      if (state.expandedOrders.has(id)) state.expandedOrders.delete(id);
      else state.expandedOrders.add(id);
      renderOrders();
      haptic(6);
    };
  });
  l.querySelectorAll("[data-toggle]").forEach(e => {
    e.onclick = t => {
      t.stopPropagation();
      const id = e.dataset.toggle;
      if (state.expandedOrders.has(id)) state.expandedOrders.delete(id);
      else state.expandedOrders.add(id);
      renderOrders();
      haptic(6);
    };
  });
  l.querySelectorAll("[data-copy]").forEach(e => {
    e.onclick = t => {
      t.stopPropagation();
      navigator.clipboard?.writeText(e.dataset.copy);
      toast("Code copié", e.dataset.copy);
    };
  });
  l.querySelectorAll("[data-edit]").forEach(e => {
    e.onclick = t => {
      t.stopPropagation();
      const o = state.orders.find(x => x.id === e.dataset.edit);
      if (!o) return;
      state.editing = o;
      state.cart = (o.items || []).map(it => ({
        key: it.key || cartKey(it.id, it.unit || "pièce"),
        id: it.id, name: it.name,
        unit: cleanUnit(it.unit || "pièce"),
        unitPrice: it.unitPrice || it.price,
        basePrice: it.basePrice || it.price,
        image: it.image || "", qty: it.qty
      }));
      saveCart();
      updateCartPill();
      state.cartStep = 1;
      openCart();
    };
  });
  l.querySelectorAll("[data-cancel]").forEach(e => {
    e.onclick = t => {
      t.stopPropagation();
      confirmDialog("Annuler la commande ?", "Cette action est irréversible.", async () => {
        await fetch(`/api/orders/${e.dataset.cancel}/cancel`, { method: "POST", credentials: "same-origin" });
        await loadOrders();
        state.expandedOrders.clear();
        renderOrders();
      });
    };
  });
}

function renderAccount() {
  if (!state.profile) return;
  const p = state.profile,
    pts = p.points || 0,
    tier = getTier(pts),
    next = getNextTier(pts),
    rate = getDiscountRate();
  $("accAv").textContent = (p.firstName || p.name || "?").charAt(0).toUpperCase();
  $("accName").textContent = p.firstName || p.name || "—";
  $("accPhone").textContent = fmtPhone(p.phone);
  $("accTierTxt").textContent = tier.id.toUpperCase();
  $("accDisc").textContent = "-" + Math.round(100 * rate) + " %";
  const h = getHousehold(),
    hhBadge = $("accHouseholdBadge"), hhCode = $("accHouseholdCode"), hhCard = $("accHouseholdCard");
  if (h && h.id) {
    hhBadge.classList.remove("hidden");
    hhCode.textContent = h.code || "Ménage";
    const sc = Math.min(SUNDAY_GOAL, h.sundayCount || 0),
      used = h.sundayRewardUsed,
      sundayStatus = used
        ? `<span class="s-badge" style="background:rgba(148,163,184,.2);color:#94a3b8;border-color:rgba(148,163,184,.4)">Utilisée${h.sundayUsedByName ? " par " + esc(h.sundayUsedByName) : ""}</span>`
        : sc >= SUNDAY_GOAL
          ? `<span class="s-badge">Prête</span>`
          : `<span class="s-badge" style="background:rgba(251,191,36,.2);color:#fbbf24;border-color:rgba(251,191,36,.5)">${sc}/${SUNDAY_GOAL}</span>`;
    hhCard.innerHTML = `<div class="household-card">
      <div class="household-card-head">${ico("i-home")}<b>Mon ménage</b><span class="household-card-code">${esc(h.code || "—")}</span></div>
      <div class="household-card-meta">${h.avenue ? `<b>${esc(h.avenue)}</b>` : "Adresse non définie"}${h.landmark ? ` · ${esc(h.landmark)}` : ""}${h.memberCount ? ` · ${h.memberCount} membre${h.memberCount > 1 ? "s" : ""}` : ""}</div>
      <div class="household-card-sunday">
        <div class="s-ic">${ico("i-gift")}</div>
        <div class="s-txt">Offre dimanche : <b>${sc}/${SUNDAY_GOAL}</b>${used ? "" : " · encore " + Math.max(0, SUNDAY_GOAL - sc) + " commande" + (SUNDAY_GOAL - sc > 1 ? "s" : "")}</div>
        ${sundayStatus}
      </div>
    </div>`;
  } else {
    hhBadge.classList.add("hidden");
    hhCard.innerHTML = `<div class="household-card" style="background:linear-gradient(160deg,#2a1e08,#151009);border-color:rgba(245,158,11,.45)">
      <div class="household-card-head">${ico("i-alert")}<b style="color:#fbbf24">Aucun ménage lié</b></div>
      <div class="household-card-meta">Contactez-nous pour lier votre compte à votre maison et débloquer l'offre du dimanche.</div>
      <div style="display:flex;gap:8px;margin-top:10px">
        <a href="tel:+${WHATSAPP_SERVICE}" style="flex:1;padding:9px;border-radius:11px;background:rgba(16,185,129,.15);border:1px solid rgba(16,185,129,.4);color:#34d399;font-size:11.5px;font-weight:900;text-decoration:none;display:flex;align-items:center;justify-content:center;gap:6px">${ico("i-phone")}Appeler</a>
        <a href="https://wa.me/${WHATSAPP_SERVICE}" target="_blank" style="flex:1;padding:9px;border-radius:11px;background:rgba(37,211,102,.15);border:1px solid rgba(37,211,102,.4);color:#25d366;font-size:11.5px;font-weight:900;text-decoration:none;display:flex;align-items:center;justify-content:center;gap:6px">${ico("i-whatsapp")}WhatsApp</a>
      </div>
    </div>`;
  }
  if (next) {
    const pr = Math.min(100, (pts - tier.min) / (next.min - tier.min) * 100);
    $("accBar").style.width = pr + "%";
    $("accNextPts").textContent = (next.min - pts) + " PTS";
  } else {
    $("accBar").style.width = "100%";
    $("accNextPts").textContent = "MAX";
  }
  $("accPlafond").textContent = fmt(tier.plafond) + " FC";
  const bp = $("accBarPlaf");
  if (bp) {
    const maxPts = TIERS[TIERS.length - 1].min;
    bp.style.width = Math.min(100, pts / maxPts * 100) + "%";
  }
}

function openAccount() { renderAccount(); $("sheetAccount").classList.add("on"); }

function openSundayPopup() {
  const noLink = $("sundayPopNoLink");
  if (noLink) noLink.classList.toggle("hidden", isHouseholdLinked());
  renderSundayPopHousehold();
  renderSundayPopHistory();
  $("sheetSunday").classList.add("on");
}

function renderSundayPopHousehold() {
  const box = $("sundayPopHousehold"), txt = $("sundayPopHouseholdTxt"), code = $("sundayPopHouseholdCode");
  const h = getHousehold();
  if (!h || !h.id) { box.style.display = "none"; return; }
  box.style.display = "";
  code.textContent = h.code || "—";
  txt.innerHTML = `Offre valable pour <b>${esc(h.avenue || "votre ménage")}</b>${h.landmark ? ` · ${esc(h.landmark)}` : ""} · ${h.memberCount || 1} membre${(h.memberCount || 1) > 1 ? "s" : ""}`;
}

function renderSundayPopHistory() {
  const box = $("sundayPopHistory"), body = $("sundayPopHistoryBody");
  const h = getHousehold();
  if (!h || !h.sundayHistory || !h.sundayHistory.length) { box.style.display = "none"; return; }
  box.style.display = "";
  const now = Math.floor(Date.now() / 1000), cutoff = now - 30 * 86400;
  const list = (h.sundayHistory || [])
    .filter(x => x.weekStart && x.weekStart >= cutoff)
    .sort((a, b) => (b.weekStart || 0) - (a.weekStart || 0))
    .slice(0, 10);
  if (!list.length) { box.style.display = "none"; return; }
  body.innerHTML = list.map(x => {
    const ts = x.weekStart > 1e12 ? x.weekStart / 1000 : x.weekStart;
    const d = new Date((ts || 0) * 1000).toLocaleDateString("fr-FR", { day: "2-digit", month: "short" });
    let dot = "pending", info = "", amount = "";
    if (x.used) { dot = "ok"; info = `Utilisée${x.usedByName ? " par " + esc(x.usedByName) : ""}`; amount = "-10 000 FC"; }
    else if (x.count >= SUNDAY_GOAL) { dot = "ok"; info = "Débloquée non utilisée"; }
    else { dot = "fail"; info = `${x.count || 0}/${SUNDAY_GOAL} commandes`; }
    return `<div class="sunday-hist-row"><span class="sh-dot ${dot}"></span><span class="sh-date">Dim ${esc(d)}</span><span class="sh-info">${info}</span>${amount ? `<span class="sh-amount">${amount}</span>` : ""}</div>`;
  }).join("");
}

let __lastSundayRender = "";
function renderSundayBannerSmart() {
  const d = lubNow(), key = d.year + "-" + d.month + "-" + d.date + "-" + d.hour;
  if (key === __lastSundayRender) return;
  __lastSundayRender = key;
  renderSundayBanner();
}

function renderSundayBanner() {
  const banner = $("sundayBanner"), title = $("sundayTitle"), pill = $("sundayPill"),
    txt = $("sundayTxt"), amt = $("sundayAmount"), bar = $("sundayBar");
  if (!state.profile) return;
  banner.classList.remove("ready", "open", "off", "alert", "household-ready", "household-used");
  const h = getHousehold(), linked = isHouseholdLinked();
  if (!linked) {
    banner.classList.add("alert");
    title.textContent = "OFFRE GRATUITE DU DIMANCHE";
    pill.textContent = "—";
    txt.textContent = "Non lié · appuyez pour détails";
    amt.textContent = "10 000 FC";
    bar.style.width = "0%";
    return;
  }
  const sc = Math.min(SUNDAY_GOAL, h.sundayCount || 0);
  const d = lubNow(), day = d.day, hr = d.hour, m = d.minute;
  const code = h.code || "Ménage";
  pill.textContent = sc + "/" + SUNDAY_GOAL;
  bar.style.width = (sc / SUNDAY_GOAL * 100) + "%";
  const used = h.sundayRewardUsed;
  if (used) {
    banner.classList.add("household-used");
    title.textContent = "OFFRE DIMANCHE · " + code;
    txt.textContent = "Utilisée" + (h.sundayUsedByName ? " par " + h.sundayUsedByName : "") + " ce dimanche";
    amt.textContent = "";
    bar.style.width = "100%";
    return;
  }
  if (day === 0 && hr >= SUNDAY_WINDOW_START_HOUR && hr < SUNDAY_WINDOW_END_HOUR) {
    if (sc >= SUNDAY_GOAL) {
      banner.classList.add("open");
      title.textContent = "OFFRE GRATUITE · " + code;
      txt.textContent = "Commandez maintenant";
      amt.textContent = "10 000 FC + livraison 0 FC";
    } else {
      banner.classList.add("off");
      title.textContent = "OFFRE GRATUITE · " + code;
      txt.textContent = "Encore " + (SUNDAY_GOAL - sc) + " pour gagner";
      amt.textContent = "10 000 FC";
    }
    return;
  }
  if (day === 0 && hr >= SUNDAY_WINDOW_END_HOUR) {
    banner.classList.add("off");
    title.textContent = "Dimanche terminé";
    txt.textContent = "Reprise lundi 7h30";
    amt.textContent = "";
    return;
  }
  if (day === 0 && hr < SUNDAY_WINDOW_START_HOUR) {
    if (sc >= SUNDAY_GOAL) {
      const mins = (SUNDAY_WINDOW_START_HOUR - hr) * 60 - m;
      banner.classList.add("ready");
      title.textContent = "Prêt pour dimanche · " + code;
      txt.textContent = "Ouverture dans " + Math.floor(mins / 60) + "h" + String(mins % 60).padStart(2, "0");
      amt.textContent = "";
    } else {
      banner.classList.add("off");
      title.textContent = "OFFRE GRATUITE · " + code;
      txt.textContent = "Encore " + (SUNDAY_GOAL - sc) + " avant 16h";
      amt.textContent = "10 000 FC";
    }
    return;
  }
  if (day === 6 && (hr > SUNDAY_COUNT_END_HOUR || (hr === SUNDAY_COUNT_END_HOUR && m > 0))) {
    if (sc >= SUNDAY_GOAL) {
      banner.classList.add("ready");
      title.textContent = "Prêt pour dimanche · " + code;
      txt.textContent = "Ouverture dimanche 16h–18h";
    } else {
      banner.classList.add("off");
      title.textContent = "Trop tard cette semaine";
      txt.textContent = "Reprenez lundi 7h30";
    }
    amt.textContent = "";
    return;
  }
  if (sc >= SUNDAY_GOAL) {
    banner.classList.add("household-ready");
    title.textContent = "Prêt pour dimanche · " + code;
    txt.textContent = "Ouverture dimanche 16h–18h";
    amt.textContent = "";
  } else if (sc === SUNDAY_GOAL - 1) {
    banner.classList.add("alert");
    title.textContent = "Plus qu'UNE commande · " + code;
    txt.textContent = "Pour débloquer 10 000 FC dimanche";
    amt.textContent = "10 000 FC";
  } else {
    title.textContent = "OFFRE GRATUITE · " + code;
    txt.textContent = "Encore " + (SUNDAY_GOAL - sc) + " pour gagner";
    amt.textContent = "10 000 FC";
  }
}

let pendingConfirm = null;
function confirmDialog(t, m, a) {
  $("confirmTitle").textContent = t;
  $("confirmMsg").textContent = m;
  pendingConfirm = a;
  $("modalConfirm").classList.add("on");
}
$("modalConfirm").onclick = e => { if (e.target.id === "modalConfirm") { $("modalConfirm").classList.remove("on"); pendingConfirm = null; } };
$("confirmCancel").onclick = () => { $("modalConfirm").classList.remove("on"); pendingConfirm = null; };
$("confirmOk").onclick = async () => {
  const f = pendingConfirm;
  $("modalConfirm").classList.remove("on");
  f && await f();
};

document.querySelectorAll(".nav-btn[data-tab]").forEach(b => {
  b.onclick = () => {
    document.querySelectorAll(".nav-btn[data-tab]").forEach(x => x.classList.remove("on"));
    b.classList.add("on");
    ["shop", "orders"].forEach(v => $("view" + v.charAt(0).toUpperCase() + v.slice(1)).classList.toggle("hidden", v !== b.dataset.tab));
    if (b.dataset.tab === "shop") renderSundayBannerSmart();
    if (b.dataset.tab === "orders") { state.expandedOrders.clear(); renderOrders(); }
    $("bottomNav").classList.remove("hide");
    $("mainScroll").scrollTop = 0;
    haptic(8);
  };
});

$("profileBtn").onclick = () => { openAccount(); haptic(8); };
$("accClose").onclick = () => $("sheetAccount").classList.remove("on");
$("sheetAccount").onclick = e => { if (e.target.id === "sheetAccount") $("sheetAccount").classList.remove("on"); };
$("accEditPhone").onclick = () => {
  $("inNewPhone").value = (state.profile?.phone || "").replace(/^0/, "").replace(/^243/, "");
  $("phErr").textContent = "";
  $("sheetPhone").classList.add("on");
};
$("accSunday").onclick = () => { $("sheetAccount").classList.remove("on"); setTimeout(openSundayPopup, 300); };
$("accIa").onclick = () => { $("sheetAccount").classList.remove("on"); ia.navBtn.click(); };
$("accLogout").onclick = () => confirmDialog("Se déconnecter ?", "Votre session sera fermée.", logoutUser);
$("phClose").onclick = $("phCancel").onclick = () => $("sheetPhone").classList.remove("on");
$("sheetPhone").onclick = e => { if (e.target.id === "sheetPhone") $("sheetPhone").classList.remove("on"); };
$("phSave").onclick = async () => {
  const phone = ($("inNewPhone").value || "").replace(/\D/g, "");
  if (!/^\d{9}$/.test(phone)) return void ($("phErr").textContent = "Numéro invalide (9 chiffres)");
  try {
    const r = await fetch("/api/auth/phone", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      credentials: "same-origin", body: JSON.stringify({ phone: "243" + phone })
    }), d = await r.json();
    if (!r.ok || !d.success) throw Error(d.message || "Erreur");
    state.profile.phone = "243" + phone;
    renderAccount();
    $("sheetPhone").classList.remove("on");
    toast("Téléphone modifié", "Prochaine modification dans 7 jours");
  } catch (e) { $("phErr").textContent = e.message || "Erreur"; }
};
$("sundayBanner").onclick = openSundayPopup;
$("sundayPopOk").onclick = () => $("sheetSunday").classList.remove("on");
$("sheetSunday").onclick = e => { if (e.target.id === "sheetSunday") $("sheetSunday").classList.remove("on"); };
$("cartPill").onclick = () => {
  state.cartStep = 1; state.editing = null;
  state.householdAddressDirty = false; state.householdAddress = "";
  openCart();
};
$("cartBackBtn").onclick = () => {
  if (state.cartStep === 2 && !state.editing) { state.cartStep = 1; renderCart(); }
  else closeCart();
};
$("search").oninput = e => { state.search = e.target.value; state.visibleCount = 6; filterShop(); };
$("searchAiBtn").onclick = () => { ia.navBtn.click(); };
document.querySelector('.nav-btn[data-tab="orders"]').addEventListener("touchstart", () => { if (!state.orders.length && !state.loadingOrders) loadOrders(); }, { once: true, passive: true });
document.querySelector('.head-profile').addEventListener("touchstart", () => { if (!state.profile) loadProfile(); }, { once: true, passive: true });

let __scrollLock = false, __footerTimer = null, __scrollThrottle = null;
$("mainScroll").addEventListener("scroll", () => {
  if (__scrollThrottle) return;
  __scrollThrottle = setTimeout(() => {
    __scrollThrottle = null;
    const shopVisible = !$("viewShop").classList.contains("hidden");
    if (shopVisible) {
      $("bottomNav").classList.add("hide");
      if (__footerTimer) clearTimeout(__footerTimer);
      __footerTimer = setTimeout(() => { $("bottomNav").classList.remove("hide"); __footerTimer = null; }, FOOTER_SHOW_DELAY);
    }
    if (state.loading || __scrollLock) return;
    const el = $("mainScroll");
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200) {
      __scrollLock = true;
      state.visibleCount += 6;
      filterShop();
      setTimeout(() => { __scrollLock = false; }, 250);
    }
  }, 60);
}, { passive: true });

const IA_STORAGE = "rapido_ia_history",
  ia = {
    full: $("iaFull"), scroll: $("iaScroll"), msgs: $("iaMsgs"), input: $("iaInput"),
    send: $("iaSend"), clear: $("iaClear"), close: $("iaClose"), quit: $("iaQuit"),
    status: $("iaStatus"), navBtn: $("iaNavBtn"), dot: $("iaNavDot2"),
    head: $("iaHead"), grab: $("iaGrab"), nav: $("bottomNav")
  };

let iaHistory = [];
try { iaHistory = JSON.parse(localStorage.getItem(IA_STORAGE) || "[]"); } catch { iaHistory = []; }
const iaSave = () => { try { localStorage.setItem(IA_STORAGE, JSON.stringify(iaHistory.slice(-80))); } catch {} };

function iaSetStatus(t, l) {
  ia.status.textContent = "Assistant IA · " + l;
  ia.dot.className = "ia-online-dot" + (t === "error" ? " err" : t === "load" ? " load" : "");
}

function iaPush(m, persist = true) {
  const row = document.createElement("div");
  row.className = "ia-msg " + m.role;
  const avatar = document.createElement("div");
  avatar.className = "ia-avatar";
  if (m.role === "ai") avatar.innerHTML = `<img src="/favicon.ico" alt="RAPIDOF">`;
  else avatar.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>`;
  const time = m.time || new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
    tick = m.role === "user" ? `<span class="tick">✓✓</span>` : "";
  const bubble = document.createElement("div");
  bubble.className = "ia-bubble" + (m.type === "error" ? " err" : "");
  bubble.innerHTML = `${esc(m.text)}<div class="ia-meta"><span>${time}</span>${tick}</div>`;
  row.appendChild(avatar);
  row.appendChild(bubble);
  ia.msgs.appendChild(row);
  ia.scroll.scrollTop = ia.scroll.scrollHeight;
  if (persist) { iaHistory.push({ ...m, time }); iaSave(); }
}

const iaRemoveTyping = () => $("iaTyping")?.remove(),
  iaResize = () => { ia.input.style.height = "auto"; ia.input.style.height = Math.min(ia.input.scrollHeight, 100) + "px"; };
const iaCounter = $("iaCounter");
const iaUpdateCounter = () => {
  const len = ia.input.value.length;
  iaCounter.textContent = len + " / " + IA_MAX_LEN;
  iaCounter.style.color = len >= IA_MAX_LEN ? "#f87171" : "#94a3b8";
  if (len > IA_MAX_LEN) ia.input.value = ia.input.value.slice(0, IA_MAX_LEN);
};
ia.input.addEventListener("input", () => { iaUpdateCounter(); iaResize(); });
iaUpdateCounter();

function iaWelcome() {
  const firstName = state.profile?.firstName || state.profile?.name || "";
  iaPush({ role: "ai", text: `Allô${firstName ? " " + firstName : ""}, je suis l'assistant RAPIDOF. Posez votre question sur les produits, la livraison, votre commande ou l’offre gratuite du dimanche.` }, false);
}

let __iaAbort = null;
async function iaSend() {
  const q = ia.input.value.trim();
  if (!q) return;
  if (q.length > IA_MAX_LEN) { toast("Message trop long", "Maximum " + IA_MAX_LEN + " caractères"); return; }
  if (ia.send.disabled) return;
  __iaAbort?.abort();
  __iaAbort = new AbortController();
  const timeoutId = setTimeout(() => __iaAbort.abort(), 30000);
  iaPush({ role: "user", text: q });
  ia.input.value = "";
  iaResize();
  iaUpdateCounter();
  ia.send.disabled = true;
  const ty = document.createElement("div");
  ty.className = "ia-msg ai"; ty.id = "iaTyping";
  ty.innerHTML = `<div class="ia-avatar"><img src="/favicon.ico" alt="RAPIDOF"></div><div class="ia-bubble" style="padding:12px 14px"><div class="ia-typing"><span></span><span></span><span></span></div></div>`;
  ia.msgs.appendChild(ty);
  ia.scroll.scrollTop = ia.scroll.scrollHeight;
  iaSetStatus("load", "Écrit...");
  const body = { question: q };
  state.profile?.firstName && (body.userName = state.profile.firstName);
  const phone = String(state.profile?.phone || "").replace(/\D/g, "").replace(/^0/, "");
  phone && (body.userPhone = phone);
  const FALLBACK_SERVER_MSG = "Allô, je suis momentanément indisponible. J’ai redirigé votre message à l’assistant humain. Si c’est urgent, veuillez le joindre à ce numéro : +243 845 048 412.",
    FALLBACK_NETWORK_MSG = "Vous avez un problème de connexion. Veuillez le vérifier puis réessayer.";
  try {
    const r = await fetch("https://parent.netube-a97.workers.dev/", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: __iaAbort.signal
    });
    clearTimeout(timeoutId);
    iaRemoveTyping();
    if (!r.ok) { iaSetStatus("error", "Indisponible"); return iaPush({ role: "ai", type: "error", text: FALLBACK_SERVER_MSG }); }
    const d = await r.json(), answer = (d.answer || "").trim();
    if (!answer) { iaSetStatus("error", "Indisponible"); return iaPush({ role: "ai", type: "error", text: FALLBACK_SERVER_MSG }); }
    iaSetStatus("ok", "En ligne");
    iaPush({ role: "ai", text: answer, type: d.type || "ia" });
  } catch (e) {
    clearTimeout(timeoutId);
    iaRemoveTyping();
    if (e.name === "AbortError") {
      iaSetStatus("error", "Délai dépassé");
      iaPush({ role: "ai", type: "error", text: FALLBACK_SERVER_MSG });
      return;
    }
    const isNetworkError = !navigator.onLine || e.name === "TypeError" || /network|failed|fetch/i.test(e.message || "");
    if (isNetworkError) {
      iaSetStatus("error", "Hors ligne");
      iaPush({ role: "ai", type: "error", text: FALLBACK_NETWORK_MSG });
    } else {
      iaSetStatus("error", "Indisponible");
      iaPush({ role: "ai", type: "error", text: FALLBACK_SERVER_MSG });
    }
  } finally {
    ia.send.disabled = false;
    ia.input.focus();
  }
}

const iaClose = () => { __iaAbort?.abort(); ia.full.classList.remove("on"); ia.nav.classList.remove("hide"); };
let iaDrag = { active: false, startY: 0, curY: 0 };
function iaDragStart(y) { if (!ia.full.classList.contains("on")) return; iaDrag = { active: true, startY: y, curY: 0 }; ia.full.classList.add("dragging"); }
function iaDragMove(y) { if (!iaDrag.active) return; const d = y - iaDrag.startY; d > 0 && (iaDrag.curY = d, ia.full.style.transform = `translateY(${d}px)`); }
function iaDragEnd() { if (!iaDrag.active) return; iaDrag.active = false; ia.full.classList.remove("dragging"); ia.full.style.transform = ""; iaDrag.curY < -window.innerHeight * .18 && iaClose(); }
[ia.head, ia.grab].forEach(e => {
  e && (
    e.addEventListener("touchstart", e => iaDragStart(e.touches[0].clientY), { passive: true }),
    e.addEventListener("touchmove", e => iaDragMove(e.touches[0].clientY), { passive: true }),
    e.addEventListener("touchend", iaDragEnd, { passive: true }),
    e.addEventListener("mousedown", e => { iaDragStart(e.clientY); e.preventDefault(); })
  );
});
window.addEventListener("mousemove", e => { iaDrag.active && iaDragMove(e.clientY); });
window.addEventListener("mouseup", iaDragEnd);
ia.navBtn.onclick = () => {
  ia.msgs.innerHTML = "";
  iaHistory.length ? iaHistory.forEach(m => iaPush(m, false)) : iaWelcome();
  ia.nav.classList.add("hide");
  requestAnimationFrame(() => ia.full.classList.add("on"));
  setTimeout(() => ia.input.focus(), 280);
  haptic(8);
};
document.addEventListener("click", e => {
  if (e.target.closest("#iaClose")) iaClose();
  if (e.target.closest("#iaQuit")) iaClose();
  if (e.target.closest("#iaClear")) { iaHistory = []; iaSave(); ia.msgs.innerHTML = ""; iaWelcome(); }
  if (e.target.closest("#iaSend")) iaSend();
});
ia.input.addEventListener("keydown", e => { e.key === "Enter" && !e.shiftKey && (e.preventDefault(), iaSend()); });

const updateOfflineBar = () => $("offlineBar").classList.toggle("on", !navigator.onLine);
window.addEventListener("offline", () => { updateOfflineBar(); iaSetStatus("error", "Hors ligne"); toast("Hors ligne", "Vérifiez votre connexion Internet"); });
window.addEventListener("online", () => {
  updateOfflineBar();
  iaSetStatus("ok", "En ligne");
  toast("En ligne", "Connexion rétablie");
  if (state.loading && !state.products.length) loadProducts();
  if (state.loadingOrders) loadOrders();
  if (!state.profile) loadProfile();
});
updateOfflineBar();
document.addEventListener("visibilitychange", () => {
  document.body.classList.toggle("app-hidden", document.hidden);
  if (!document.hidden) renderSundayBannerSmart();
});
window.addEventListener("focus", renderSundayBannerSmart);
document.addEventListener("contextmenu", e => e.preventDefault());
document.addEventListener("dblclick", e => e.preventDefault(), { passive: false });
document.addEventListener("selectstart", e => { /INPUT|TEXTAREA/.test(e.target.tagName) || e.preventDefault(); });
const blockZoom = e => { if (e.touches && e.touches.length > 1) e.preventDefault(); };
document.addEventListener("touchstart", blockZoom, { passive: false });
document.addEventListener("touchmove", blockZoom, { passive: false });
let __lastTouchEnd = 0;
document.addEventListener("touchend", e => { const now = Date.now(); if (now - __lastTouchEnd <= 300) e.preventDefault(); __lastTouchEnd = now; }, { passive: false });
document.addEventListener("gesturestart", e => e.preventDefault(), { passive: false });
document.addEventListener("gesturechange", e => e.preventDefault(), { passive: false });
document.addEventListener("wheel", e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
setInterval(() => { if (document.hidden) return; renderSundayBannerSmart(); }, 60000);
try {
  const bc = new BroadcastChannel("rapidof-cart");
  bc.onmessage = e => {
    if (e.data?.type === "cart-updated") {
      state.cart = e.data.cart;
      updateCartPill();
      if ($("cartFull").classList.contains("on")) renderCart();
    }
  };
} catch {}
if ("serviceWorker" in navigator) { navigator.serviceWorker.register("/sw.js").catch(() => {}); }
const safeRender = fn => { try { return fn(); } catch (e) { console.error(e); setTimeout(() => location.reload(), 1500); } };
const idle = fn => ("requestIdleCallback" in window ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 1));
window.__rapidoReady = true;
(async function init() {
  try {
    const lastGuard = Number(sessionStorage.getItem("rapido_redirect_guard") || 0);
    if (Date.now() - lastGuard < 3000) sessionStorage.removeItem("rapido_redirect_guard");
    const user = await fetchMe();
    if (user === null) { redirectToLogin(); return; }
    if (user === undefined) {
      state.user = null; state.loading = false;
      updateOfflineBar(); renderShop(); return;
    }
    state.user = user;
    state.profile = null;
    state.loading = true;
    renderShop();
    await loadProfile();
    state.profile = { ...user, ...(state.profile || {}) };
    const loadAll = Promise.all([loadProducts(), loadOrders()]),
      timeout = new Promise(r => setTimeout(() => r("timeout"), 20000));
    await Promise.race([loadAll, timeout]);
    state.loading = false;
    updateCartPill();
    renderChips();
    safeRender(() => { renderShop(); renderOrders(); });
    idle(() => { renderAccount(); renderSundayBannerSmart(); });
  } catch {
    state.loading = false;
    renderChips();
    renderShop();
  }
})();
