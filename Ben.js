const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const sqlite3 = require("sqlite3").verbose();
const cron = require("node-cron");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "breusug.db");
const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("Set JWT_SECRET to a random secret of at least 32 characters before starting the server.");
  process.exit(1);
}

app.use(express.json({ limit: "20kb" }));

// Allow the configured GitHub Pages origin to call this API. Keep the origin exact.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowedOrigin = process.env.FRONTEND_ORIGIN;
  if (origin && allowedOrigin && origin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(origin && origin === allowedOrigin ? 204 : 403);
  next();
});

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error("DB error:", err);
  else console.log("Connected to SQLite:", DB_PATH);
});

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
  });
}

async function ensureColumn(table, column, definition) {
  const columns = await all(`PRAGMA table_info(${table})`);
  if (!columns.some((item) => item.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function initializeDatabase() {
  await run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    referral_code TEXT UNIQUE NOT NULL,
    referred_by TEXT,
    balance REAL DEFAULT 0,
    daily_earnings REAL DEFAULT 375000,
    last_income_at INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch()),
    username TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user'
  )`);
  await ensureColumn("users", "username", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("users", "role", "TEXT NOT NULL DEFAULT 'user'");
  await run(`CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  )`);
  await run(`CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_user_id INTEGER NOT NULL,
    child_user_id INTEGER NOT NULL,
    level INTEGER NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  )`);

  // Provision an administrator only when credentials are explicitly configured.
  const { ADMIN_PHONE, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_PHONE && !ADMIN_PASSWORD) {
    console.warn("Admin account not provisioned. Set ADMIN_PHONE and ADMIN_PASSWORD to enable admin access.");
    return;
  }
  if (!ADMIN_PHONE || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
    throw new Error("Set both ADMIN_PHONE and ADMIN_PASSWORD (at least 12 characters) to provision admin access.");
  }
  const phone = ADMIN_PHONE.trim();
  const existing = await get("SELECT id FROM users WHERE phone = ?", [phone]);
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  if (existing) {
    await run("UPDATE users SET role = 'admin', password_hash = ?, username = CASE WHEN username = '' THEN 'Administrator' ELSE username END WHERE id = ?", [passwordHash, existing.id]);
    console.log("Configured administrator account:", phone);
  } else {
    await run("INSERT INTO users (username, phone, password_hash, referral_code, balance, daily_earnings, last_income_at, role) VALUES (?, ?, ?, ?, 0, 0, ?, 'admin')", ["Administrator", phone, passwordHash, generateReferralCode(), Date.now()]);
    console.log("Provisioned administrator account:", phone);
  }
}

function generateReferralCode() {
  return "BR" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

function createToken(user) {
  return jwt.sign({ id: user.id, phone: user.phone }, JWT_SECRET, { expiresIn: "7d" });
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const [scheme, token] = authHeader.split(" ");
  if (scheme !== "Bearer" || !token) return res.status(401).json({ error: "Please sign in to continue" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
}

async function adminMiddleware(req, res, next) {
  try {
    const user = await get("SELECT role FROM users WHERE id = ?", [req.user.id]);
    if (!user || user.role !== "admin") return res.status(403).json({ error: "Administrator access is required" });
    next();
  } catch (error) {
    console.error("Admin authorization error:", error);
    res.status(500).json({ error: "Could not verify administrator access" });
  }
}

function addTransaction(userId, type, amount, note) {
  return run("INSERT INTO transactions (user_id, type, amount, note) VALUES (?, ?, ?, ?)", [userId, type, amount, note]).then((result) => result.lastID);
}

function getUserById(id) {
  return get("SELECT * FROM users WHERE id = ?", [id]);
}

function getUserByPhone(phone) {
  return get("SELECT * FROM users WHERE phone = ?", [phone]);
}

function getUserByReferralCode(code) {
  return get("SELECT * FROM users WHERE referral_code = ?", [code]);
}

app.use(express.static(path.join(__dirname, ".")));

app.post("/api/signup", async (req, res) => {
  try {
    const { username, phone, password, confirmPassword, referralCode } = req.body;
    const cleanName = typeof username === "string" ? username.trim() : "";
    const cleanPhone = typeof phone === "string" ? phone.trim() : "";
    if (cleanName.length < 2 || cleanName.length > 60 || !cleanPhone || !password || !confirmPassword) {
      return res.status(400).json({ error: "Enter your name, phone number, and password" });
    }
    if (String(password).length < 8 || String(password).length > 128) {
      return res.status(400).json({ error: "Password must be between 8 and 128 characters" });
    }
    if (password !== confirmPassword) return res.status(400).json({ error: "Passwords do not match" });
    if (await getUserByPhone(cleanPhone)) return res.status(409).json({ error: "Phone number already registered" });

    const parentUser = referralCode ? await getUserByReferralCode(String(referralCode).trim()) : null;
    const passwordHash = await bcrypt.hash(password, 12);
    const referral = generateReferralCode();
    const result = await run("INSERT INTO users (username, phone, password_hash, referral_code, referred_by, balance, daily_earnings, last_income_at, role) VALUES (?, ?, ?, ?, ?, 0, 375000, ?, 'user')", [cleanName, cleanPhone, passwordHash, referral, parentUser ? parentUser.referral_code : null, Date.now()]);
    const newUser = await getUserById(result.lastID);

    if (parentUser) {
      const bonus = Number(newUser.daily_earnings) * 0.25;
      await run("UPDATE users SET balance = balance + ? WHERE id = ?", [bonus, parentUser.id]);
      await addTransaction(parentUser.id, "referral", bonus, "Level 1 referral bonus");
      await run("INSERT INTO referrals (parent_user_id, child_user_id, level) VALUES (?, ?, ?)", [parentUser.id, newUser.id, 1]);
    }

    res.status(201).json({ token: createToken(newUser), user: { id: newUser.id, username: newUser.username, phone: newUser.phone, role: newUser.role, referralCode: newUser.referral_code, balance: newUser.balance, dailyEarnings: newUser.daily_earnings } });
  } catch (error) {
    console.error("Signup error:", error);
    if (error.code === "SQLITE_CONSTRAINT") return res.status(409).json({ error: "Phone number already registered" });
    res.status(500).json({ error: "Could not create account" });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    const password = req.body.password;
    if (!phone || typeof password !== "string") return res.status(400).json({ error: "Phone number and password are required" });
    const user = await getUserByPhone(phone);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: "Invalid phone number or password" });
    res.json({ token: createToken(user), user: { id: user.id, username: user.username, phone: user.phone, role: user.role, referralCode: user.referral_code, balance: user.balance, dailyEarnings: user.daily_earnings } });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Could not sign in" });
  }
});

// Administrative endpoints expose account summaries only, never credentials or password hashes.
app.get("/api/admin/summary", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const stats = await get(`SELECT COUNT(*) AS userCount,
      COALESCE(SUM(balance), 0) AS totalBalance,
      SUM(CASE WHEN created_at >= strftime('%s','now','start of month') THEN 1 ELSE 0 END) AS joinedThisMonth
      FROM users WHERE role != 'admin'`);
    res.json({ userCount: Number(stats.userCount || 0), totalBalance: Number(stats.totalBalance || 0), joinedThisMonth: Number(stats.joinedThisMonth || 0) });
  } catch (error) {
    console.error("Admin summary error:", error);
    res.status(500).json({ error: "Could not load account summary" });
  }
});

app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 80) : "";
    const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    const where = "role != 'admin' AND (? = '' OR username LIKE ? ESCAPE '\\\\' OR phone LIKE ? ESCAPE '\\\\' OR referral_code LIKE ? ESCAPE '\\\\')";
    const params = [search, pattern, pattern, pattern];
    const countRow = await get(`SELECT COUNT(*) AS total FROM users WHERE ${where}`, params);
    const users = await all(`SELECT id, username, phone, referral_code AS referralCode, balance, daily_earnings AS dailyEarnings, created_at AS createdAt FROM users WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
    res.json({ users, page, limit, total: Number(countRow.total || 0) });
  } catch (error) {
    console.error("Admin users error:", error);
    res.status(500).json({ error: "Could not load user accounts" });
  }
});

app.get("/api/dashboard", authMiddleware, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    const transactions = await all("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20", [user.id]);
    res.json({ user: { id: user.id, username: user.username, phone: user.phone, referralCode: user.referral_code, balance: user.balance, dailyEarnings: user.daily_earnings, lastIncomeAt: user.last_income_at }, transactions });
  } catch (error) {
    console.error("Dashboard error:", error);
    res.status(500).json({ error: "Failed to fetch dashboard" });
  }
});

app.post("/api/deposit", authMiddleware, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Invalid deposit amount" });
    const user = await getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    await run("UPDATE users SET balance = balance + ? WHERE id = ?", [amount, user.id]);
    await addTransaction(user.id, "deposit", amount, "Deposit");
    res.json({ balance: Number(user.balance) + amount });
  } catch (error) {
    console.error("Deposit error:", error);
    res.status(500).json({ error: "Could not process deposit" });
  }
});

app.post("/api/withdraw", authMiddleware, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    const { name, phone } = req.body;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Invalid withdrawal amount" });
    const user = await getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    if (Number(user.balance) < amount) return res.status(400).json({ error: "Insufficient balance" });
    await run("UPDATE users SET balance = balance - ? WHERE id = ?", [amount, user.id]);
    await addTransaction(user.id, "withdraw", amount, `Withdrawal by ${String(name || "").slice(0, 80)} (${String(phone || "").slice(0, 30)})`);
    res.json({ balance: Number(user.balance) - amount });
  } catch (error) {
    console.error("Withdrawal error:", error);
    res.status(500).json({ error: "Could not process withdrawal" });
  }
});

app.post("/api/collect-daily", authMiddleware, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    const now = Date.now();
    if (now - Number(user.last_income_at) < 24 * 60 * 60 * 1000) return res.status(400).json({ error: "Income can only be collected once every 24 hours" });
    const amount = Number(user.daily_earnings);
    await run("UPDATE users SET balance = balance + ?, last_income_at = ? WHERE id = ?", [amount, now, user.id]);
    await addTransaction(user.id, "daily_income", amount, "Daily earnings");
    res.json({ amount, balance: Number(user.balance) + amount });
  } catch (error) {
    console.error("Daily collection error:", error);
    res.status(500).json({ error: "Could not collect daily earnings" });
  }
});

cron.schedule("0 * * * *", async () => {
  try {
    const now = Date.now();
    const eligible = await all("SELECT id, daily_earnings FROM users WHERE role != 'admin' AND ? - last_income_at >= ?", [now, 24 * 60 * 60 * 1000]);
    for (const user of eligible) {
      await run("UPDATE users SET balance = balance + ?, last_income_at = ? WHERE id = ?", [Number(user.daily_earnings), now, user.id]);
      await addTransaction(user.id, "daily_income", Number(user.daily_earnings), "Auto daily income");
    }
  } catch (error) {
    console.error("Scheduled earnings error:", error);
  }
});

initializeDatabase().then(() => {
  app.listen(PORT, () => console.log(`breus-ug backend running on port ${PORT}`));
}).catch((error) => {
  console.error("Database initialization failed:", error);
  process.exit(1);
});
