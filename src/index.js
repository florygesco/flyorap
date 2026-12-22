
const COOKIE_NAME = "rapidofly_session";
const PBKDF2_ITERATIONS = 310000;
const COOKIE_MAX_AGE = 34560000;

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function hex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomHex(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return hex(data);
}

async function sha256(value) {
  const result = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return hex(result);
}

async function hashPassword(password) {
  const salt = randomHex(16);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: new Uint8Array(
        salt.match(/.{2}/g).map(x => parseInt(x, 16))
      ),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256"
    },
    key,
    256
  );

  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt}$${hex(derived)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algorithm, iterations, salt, expected] = stored.split("$");

    if (algorithm !== "pbkdf2") return false;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );

    const derived = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: new Uint8Array(
          salt.match(/.{2}/g).map(x => parseInt(x, 16))
        ),
        iterations: Number(iterations),
        hash: "SHA-256"
      },
      key,
      256
    );

    return hex(derived) === expected;
  } catch {
    return false;
  }
}

function cookieHeader(token) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function getCookie(request) {
  const cookies = request.headers.get("Cookie") || "";
  const item = cookies.split(";").map(x => x.trim())
    .find(x => x.startsWith(`${COOKIE_NAME}=`));

  return item ? item.substring(COOKIE_NAME.length + 1) : null;
}

async function createSession(env, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256(token);

  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, 0)"
  ).bind(
    crypto.randomUUID(),
    userId,
    tokenHash
  ).run();

  return token;
}

async function getAuthenticatedUser(request, env) {
  const token = getCookie(request);

  if (!token) return null;

  const tokenHash = await sha256(token);

  const result = await env.DB.prepare(`
    SELECT users.id, users.first_name, users.phone, users.email
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ?
      AND (sessions.expires_at = 0 OR sessions.expires_at > ?)
    LIMIT 1
  `).bind(tokenHash, Math.floor(Date.now() / 1000)).first();

  return result || null;
}

function publicUser(user) {
  return {
    id: user.id,
    firstName: user.first_name,
    phone: user.phone,
    email: user.email
  };
}

async function register(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ success: false, message: "Données invalides." }, 400);
  }

  const firstName = String(body.firstName || "").trim();
  const phone = String(body.phone || "").trim();
  const password = body.password;

  if (!firstName || firstName.length > 60) {
    return json({ success: false, message: "Prénom invalide." }, 400);
  }

  if (!/^243[0-9]{9}$/.test(phone)) {
    return json({
      success: false,
      message: "Le numéro doit commencer par 243 et contenir 12 chiffres."
    }, 400);
  }

  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return json({
      success: false,
      message: "Le mot de passe doit contenir entre 8 et 128 caractères."
    }, 400);
  }

  const email = `${phone}@gmail.com`;

  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE phone = ? LIMIT 1"
  ).bind(phone).first();

  if (existing) {
    return json({
      success: false,
      message: "Ce numéro possède déjà un compte."
    }, 409);
  }

  const passwordHash = await hashPassword(password);
  const userId = crypto.randomUUID();

  try {
    await env.DB.prepare(`
      INSERT INTO users (id, name, first_name, phone, email, password_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      userId,
      firstName,
      firstName,
      phone,
      email,
      passwordHash
    ).run();
  } catch {
    return json({
      success: false,
      message: "Impossible de créer le compte. Vérifiez les informations."
    }, 409);
  }

  const token = await createSession(env, userId);

  return json({
    success: true,
    message: "Compte créé avec succès.",
    user: {
      id: userId,
      firstName,
      phone,
      email
    }
  }, 201, {
    "Set-Cookie": cookieHeader(token)
  });
}

async function login(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ success: false, message: "Données invalides." }, 400);
  }

  const phone = String(body.phone || "").trim();
  const password = body.password;

  if (!/^243[0-9]{9}$/.test(phone) ||
      typeof password !== "string" ||
      password.length === 0) {
    return json({
      success: false,
      message: "Numéro ou mot de passe incorrect."
    }, 401);
  }

  const user = await env.DB.prepare(`
    SELECT id, first_name, phone, email, password_hash
    FROM users
    WHERE phone = ?
    LIMIT 1
  `).bind(phone).first();

  if (!user || !user.password_hash ||
      !(await verifyPassword(password, user.password_hash))) {
    return json({
      success: false,
      message: "Numéro ou mot de passe incorrect."
    }, 401);
  }

  const token = await createSession(env, user.id);

  return json({
    success: true,
    message: "Connexion réussie.",
    user: publicUser(user)
  }, 200, {
    "Set-Cookie": cookieHeader(token)
  });
}

async function me(request, env) {
  const user = await getAuthenticatedUser(request, env);

  if (!user) {
    return json({
      success: false,
      authenticated: false,
      message: "Utilisateur non connecté."
    }, 401);
  }

  const token = getCookie(request);

  return json({
    success: true,
    authenticated: true,
    user: publicUser(user)
  }, 200, {
    "Set-Cookie": cookieHeader(token)
  });
}

async function logout(request, env) {
  const token = getCookie(request);

  if (token) {
    const tokenHash = await sha256(token);

    await env.DB.prepare(
      "DELETE FROM sessions WHERE token_hash = ?"
    ).bind(tokenHash).run();
  }

  return json({
    success: true,
    message: "Déconnexion réussie."
  }, 200, {
    "Set-Cookie": clearCookie()
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (request.method === "POST" &&
          url.pathname === "/api/auth/register") {
        return await register(request, env);
      }

      if (request.method === "POST" &&
          url.pathname === "/api/auth/login") {
        return await login(request, env);
      }

      if (request.method === "GET" &&
          url.pathname === "/api/auth/me") {
        return await me(request, env);
      }

      if (request.method === "POST" &&
          url.pathname === "/api/auth/logout") {
        return await logout(request, env);
      }

      if (url.pathname.startsWith("/api/")) {
        return json({
          success: false,
          message: "Route API introuvable."
        }, 404);
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      return json({
        success: false,
        message: "Erreur interne du serveur."
      }, 500);
    }
  }
};
