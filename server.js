const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_ID = 8778610229;
const CHANNEL_USERNAME = "@rodon_official";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PARTICIPANTS = 3;
const SPIN_COST = 40;
const DAILY_LOSS_LIMIT = 1000;
const WELCOME_STARS = 0;

let pool = null;
let bot = null;
let botUsername = null;

async function notifyAdmin(text) {
  if (!bot || !ADMIN_ID) return;
  try { await bot.sendMessage(ADMIN_ID, text, { parse_mode: "HTML" }); } catch (e) {}
}

if (DATABASE_URL) pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
else console.error("DATABASE_URL is missing");

function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    if (!hash) return null;
    urlParams.delete("hash");
    const dataCheckString = Array.from(urlParams.entries()).map(([k, v]) => `${k}=${v}`).sort().join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    if (calculatedHash !== hash) return null;
    const authDate = Number(urlParams.get("auth_date") || 0);
    if (Date.now() / 1000 - authDate > 86400) return null;
    const user = JSON.parse(urlParams.get("user") || "{}");
    if (!user.id) return null;
    return user;
  } catch (e) { return null; }
}

function getAuthUser(req) {
  const raw = (req.body && req.body.initData) || req.query.initData || "";
  return verifyInitData(raw);
}

function requireAuth(req, res) {
  const user = getAuthUser(req);
  if (!user) { res.status(401).json({ ok: false, error: "Відкрийте через Telegram (невалідний initData)" }); return null; }
  return user;
}

function getKyivParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const parts = {};
  fmt.formatToParts(d).forEach(p => { if (p.type !== "literal") parts[p.type] = p.value; });
  return parts;
}
function getKyivDateString(d = new Date()) { const p = getKyivParts(d); return `${p.year}-${p.month}-${p.day}`; }
function getKyivPeriodKey(d = new Date()) { const parts = getKyivParts(d); return `${parts.year}-${parts.month}-${parts.day}-${Number(parts.hour) < 12 ? "A" : "B"}`; }

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS users (user_id BIGINT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0, spins INTEGER NOT NULL DEFAULT 0, last_claim TIMESTAMPTZ)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spins INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_claim TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by BIGINT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_paid BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_spins INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_claimed_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS age_confirmed BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_lost INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_lost_date TEXT`);

    await pool.query(`CREATE TABLE IF NOT EXISTS leaderboard_state (id INTEGER PRIMARY KEY, week_start TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`INSERT INTO leaderboard_state (id, week_start) VALUES (1, NOW()) ON CONFLICT (id) DO NOTHING`);

    await pool.query(`CREATE TABLE IF NOT EXISTS mines_games (
      id SERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      bet INTEGER NOT NULL,
      mines_count INTEGER NOT NULL,
      field TEXT NOT NULL,
      opened_cells TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    await pool.query(`CREATE TABLE IF NOT EXISTS game_history (
      id SERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      game TEXT NOT NULL,
      bet INTEGER NOT NULL,
      win INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promos (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, bonus_percent INTEGER NOT NULL, period_key TEXT NOT NULL, valid_until TIMESTAMPTZ NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promo_uses (id SERIAL PRIMARY KEY, code_id INTEGER NOT NULL REFERENCES deposit_promos(id), user_id BIGINT NOT NULL, used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(code_id, user_id))`);
    console.log("DB ready");
  } catch (e) { console.error("DB init error:", e.message); }
}
initDb();

async function getBalance(userId) {
  const res = await pool.query("SELECT balance FROM users WHERE user_id = $1", [Number(userId)]);
  return res.rows[0] ? res.rows[0].balance : 0;
}

async function checkDailyLoss(uid, bet) {
  const today = getKyivDateString();
  const r = await pool.query("SELECT daily_lost, daily_lost_date FROM users WHERE user_id = $1", [uid]);
  const row = r.rows[0] || { daily_lost: 0, daily_lost_date: null };
  let lost = Number(row.daily_lost || 0);
  if (row.daily_lost_date !== today) lost = 0;
  if (lost + bet > DAILY_LOSS_LIMIT) {
    return { ok: false, error: `Денний ліміт програшу: ${DAILY_LOSS_LIMIT} ⭐️. Спробуй завтра.` };
  }
  return { ok: true };
}

async function recordLoss(uid, amount) {
  const today = getKyivDateString();
  await pool.query(
    `UPDATE users SET
       daily_lost = CASE WHEN daily_lost_date = $2 THEN COALESCE(daily_lost, 0) + $3 ELSE $3 END,
       daily_lost_date = $2
     WHERE user_id = $1`,
    [uid, today, amount]
  );
}

async function deductStars(uid, amount) {
  const r = await pool.query(
    "UPDATE users SET balance = balance - $2 WHERE user_id = $1 AND balance >= $2 RETURNING balance",
    [uid, amount]
  );
  return r.rows.length > 0 ? r.rows[0].balance : null;
}

async function addStars(uid, amount) {
  await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
  const r = await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2 RETURNING balance", [amount, uid]);
  return r.rows[0].balance;
}

async function checkWeeklyReset() {
  if (!pool) return;
  try {
    const state = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    if (state.rows.length === 0) return;
    const weekStart = new Date(state.rows[0].week_start);
    if (Date.now() - weekStart.getTime() < WEEK_MS) return;
    const cntRes = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE COALESCE(weekly_spins, 0) > 0");
    const count = Number(cntRes.rows[0].cnt);
    if (count >= MIN_PARTICIPANTS) {
      const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE COALESCE(weekly_spins, 0) > 0 ORDER BY weekly_spins DESC LIMIT 3");
      const rewards = [30, 20, 15];
      let summary = `🏆 <b>Тижневий лідерборд завершено!</b>\n\n`;
      for (let i = 0; i < top.rows.length; i++) {
        const r = top.rows[i];
        await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [rewards[i], r.user_id]);
        const place = i === 0 ? "🥇" : i === 1 ? "🥈" : "🥉";
        summary += `${place} ${r.first_name || ("ID " + r.user_id)} — ${r.weekly_spins} прокрутів → +${rewards[i]} ⭐️\n`;
        if (bot) { try { await bot.sendMessage(r.user_id, `🏆 Ти зайняв ${i + 1} місце в тижневому лідерборді!\nНагорода: +${rewards[i]} ⭐️`); } catch (e) {} }
      }
      await notifyAdmin(summary);
    }
    await pool.query("UPDATE users SET weekly_spins = 0");
    await pool.query("UPDATE leaderboard_state SET week_start = NOW() WHERE id = 1");
  } catch (e) { console.error("Weekly reset error:", e.message); }
}
setInterval(checkWeeklyReset, 60 * 60 * 1000);

async function ensurePeriodPromo() {
  if (!pool) return;
  try {
    const key = getKyivPeriodKey();
    const existing = await pool.query("SELECT * FROM deposit_promos WHERE period_key = $1 AND is_active = TRUE", [key]);
    if (existing.rows.length > 0) return;
    await pool.query("UPDATE deposit_promos SET is_active = FALSE WHERE is_active = TRUE");
    const bonusOptions = [15, 20, 25, 30];
    const bonusPercent = bonusOptions[Math.floor(Math.random() * bonusOptions.length)];
    const parts = getKyivParts();
    const ddmm = parts.day + parts.month;
    const period = Number(parts.hour) < 12 ? "A" : "B";
    const rnd = Math.floor(10 + Math.random() * 90);
    const code = `RODON${ddmm}${period}${rnd}`;
    await pool.query("INSERT INTO deposit_promos (code, bonus_percent, period_key, valid_until, is_active) VALUES ($1, $2, $3, $4, TRUE)", [code, bonusPercent, key, new Date(Date.now() + 24 * 60 * 60 * 1000)]);
    if (bot) {
      const text = `💎 <b>Промокод на бонус до поповнення!</b>\n\n🎁 Бонус: <b>+${bonusPercent}%</b>\n📝 Код: <code>${code}</code>\n⏰ Дійсний 12 годин`;
      const opts = { parse_mode: "HTML" };
      if (botUsername) opts.reply_markup = { inline_keyboard: [[{ text: "💎 Поповнити", url: `https://t.me/${botUsername}?start=topup` }]] };
      try { await bot.sendMessage(CHANNEL_USERNAME, text, opts); } catch (e) {}
    }
  } catch (e) { console.error("ensurePeriodPromo error:", e.message); }
}
setInterval(ensurePeriodPromo, 60 * 1000);

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling error:", err.message));
  (async () => {
    try { const me = await bot.getMe(); botUsername = me.username; setTimeout(ensurePeriodPromo, 5000); } catch (e) {}
  })();

  bot.on("successful_payment", async (msg) => {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      const uid = Number(payload.userId);
      const amt = Number(payload.amount);
      const bonusPercent = Number(payload.bonusPercent || 0);
      const bonus = bonusPercent > 0 ? Math.round(amt * bonusPercent / 100) : 0;
      const total = amt + bonus;
      await addStars(uid, total);
      if (payload.promoId) await pool.query("INSERT INTO deposit_promo_uses (code_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [Number(payload.promoId), uid]);
      const payer = msg.from || {};
      const payerName = payer.username ? "@" + payer.username : (payer.first_name || "Гравець");
      let adminText = `💳 <b>Нове поповнення!</b>\n\n👤 ${payerName}\n🆔 <code>${payer.id || uid}</code>\n💰 Сплатив: ${amt} ⭐️\n`;
      if (bonus > 0) adminText += `🎟️ Промокод: +${bonusPercent}% → +${bonus} ⭐️\n`;
      adminText += `📊 Нараховано: ${total} ⭐️`;
      await notifyAdmin(adminText);
      if (bot) { try { await bot.sendMessage(uid, `✅ Оплата успішна! Нараховано ${total} ⭐️`); } catch (e) {} }
    } catch (e) { console.error("Payment error:", e.message); }
  });

  bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const userId = msg.from.id;
    const firstName = msg.from.first_name || "Гравець";
    const payload = (match && match[1] ? match[1] : "").trim();
    try {
      const existing = await pool.query("SELECT user_id, referred_by, spins FROM users WHERE user_id = $1", [userId]);
      if (existing.rows.length === 0) {
        let referredBy = null;
        if (payload.startsWith("ref_")) { const refId = Number(payload.replace("ref_", "")); if (refId && refId !== userId) referredBy = refId; }
        await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins, referred_by) VALUES ($1, $2, 0, 0, 0, $3)", [userId, firstName, referredBy]);
      } else {
        const row = existing.rows[0];
        if (!row.referred_by && (row.spins || 0) === 0 && payload.startsWith("ref_")) { const refId = Number(payload.replace("ref_", "")); if (refId && refId !== userId) await pool.query("UPDATE users SET referred_by = $1 WHERE user_id = $2", [refId, userId]); }
        await pool.query("UPDATE users SET first_name = $1 WHERE user_id = $2", [firstName, userId]);
      }
    } catch (e) {}
    if (msg.from.id === ADMIN_ID) {
      try { const result = await bot._request("getMyStarBalance", {}); bot.sendMessage(msg.chat.id, `👋 Привіт, адмін! Баланс: ⭐️ ${result.amount}`); } catch (err) { bot.sendMessage(msg.chat.id, "Не вдалося: " + err.message); }
    } else {
      bot.sendMessage(msg.chat.id, "👋 Привіт! Натисни «Open» знизу, щоб відкрити гру 🎰");
    }
  });

  bot.onText(/\/stars/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    try { const result = await bot._request("getMyStarBalance", {}); bot.sendMessage(msg.chat.id, "⭐️ Баланс: " + result.amount); } catch (err) { bot.sendMessage(msg.chat.id, "Помилка: " + err.message); }
  });
  bot.onText(/\/newtopup/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    await pool.query("UPDATE deposit_promos SET is_active = FALSE WHERE is_active = TRUE");
    await ensurePeriodPromo();
    bot.sendMessage(msg.chat.id, "Промокод створено (див. канал).");
  });
}

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));

// --- 18+ ---
app.post("/confirm-age", async (req, res) => {
  const authUser = requireAuth(req, res); if (!authUser) return;
  await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [Number(authUser.id)]);
  await pool.query("UPDATE users SET age_confirmed = TRUE WHERE user_id = $1", [Number(authUser.id)]);
  res.json({ ok: true });
});

// --- PROFILE ---
app.get("/profile/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const r = await pool.query("SELECT balance, age_confirmed, daily_lost, daily_lost_date, EXTRACT(EPOCH FROM (daily_claimed_at + interval '24 hours' - NOW())) AS daily_remaining FROM users WHERE user_id = $1", [uid]);
    const row = r.rows[0] || {};
    res.json({ ok: true, balance: row.balance || 0, ageConfirmed: !!row.age_confirmed, dailyRemaining: Math.max(0, Math.ceil(Number(row.daily_remaining || 0))) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/user-info", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const firstName = req.body.firstName || authUser.first_name || null;
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1, $2, 0, 0, 0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [Number(authUser.id), firstName]);
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/balance/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const bal = await getBalance(uid);
    res.json({ ok: true, balance: bal });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- ROULETTE ---
const SPIN_PRIZES = [
  { emoji: "💗", label: "Серце", chance: 50, price: 15 },
  { emoji: "🌹", label: "Роза", chance: 40, price: 25 },
  { emoji: "🎂", label: "Торт", chance: 3, price: 50 },
  { emoji: "💐", label: "Букет", chance: 2, price: 50 },
  { emoji: "🚀", label: "Ракета", chance: 2, price: 50 },
  { emoji: "🏆", label: "Кубок", chance: 1, price: 100 },
  { emoji: "💎", label: "Алмаз", chance: 1, price: 100 },
  { emoji: "💍", label: "Кільце", chance: 1, price: 100 }
];
function rollServerPrize() {
  const total = SPIN_PRIZES.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * total, acc = 0;
  for (const p of SPIN_PRIZES) { acc += p.chance; if (r <= acc) return p; }
  return SPIN_PRIZES[0];
}

app.post("/spin", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1, $2, 0, 0, 0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [uid, authUser.first_name || "Гравець"]);
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди, що тобі 18+", needAge: true });
    const limit = await checkDailyLoss(uid, SPIN_COST);
    if (!limit.ok) return res.json({ ok: false, error: limit.error });

    const newBal = await deductStars(uid, SPIN_COST);
    if (newBal === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollServerPrize();
    await addStars(uid, prize.price);
    await pool.query("UPDATE users SET spins = spins + 1, weekly_spins = COALESCE(weekly_spins, 0) + 1 WHERE user_id = $1", [uid]);

    const refR = await pool.query("SELECT referred_by, referral_paid FROM users WHERE user_id = $1", [uid]);
    const row = refR.rows[0];
    if (row && row.referred_by && !row.referral_paid) {
      await addStars(row.referred_by, 10);
      await pool.query("UPDATE users SET referral_paid = TRUE WHERE user_id = $1", [uid]);
      if (bot) { try { await bot.sendMessage(row.referred_by, "🎉 Твій друг зробив перший прокрут! +10 ⭐️"); } catch (e) {} }
    }

    const finalBal = await getBalance(uid);
    res.json({ ok: true, balance: finalBal, win: prize });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- CASES ---
const CASES = {
  bronze: { id: "bronze", name: "Bronze кейс", emoji: "🥉", price: 10, prizes: [
    { stars: 0, chance: 35 }, { stars: 5, chance: 30 }, { stars: 10, chance: 20 },
    { stars: 20, chance: 10 }, { stars: 50, chance: 4 }, { stars: 100, chance: 1 }
  ]},
  silver: { id: "silver", name: "Silver кейс", emoji: "🥈", price: 25, prizes: [
    { stars: 0, chance: 35 }, { stars: 10, chance: 30 }, { stars: 25, chance: 20 },
    { stars: 50, chance: 10 }, { stars: 100, chance: 4 }, { stars: 250, chance: 1 }
  ]},
  gold: { id: "gold", name: "Gold кейс", emoji: "🥇", price: 50, prizes: [
    { stars: 0, chance: 35 }, { stars: 25, chance: 30 }, { stars: 50, chance: 20 },
    { stars: 100, chance: 10 }, { stars: 250, chance: 4 }, { stars: 500, chance: 1 }
  ]}
};
function rollCase(caseId) {
  const c = CASES[caseId]; if (!c) return null;
  const total = c.prizes.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * total, acc = 0;
  for (const p of c.prizes) { acc += p.chance; if (r <= acc) return p; }
  return c.prizes[0];
}

app.get("/cases", (req, res) => {
  const list = Object.values(CASES).map(c => ({ id: c.id, name: c.name, emoji: c.emoji, price: c.price, prizes: c.prizes }));
  res.json({ ok: true, cases: list });
});

app.post("/case-open", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const caseId = req.body.caseId;
    const c = CASES[caseId]; if (!c) return res.json({ ok: false, error: "Кейс не знайдено" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const limit = await checkDailyLoss(uid, c.price);
    if (!limit.ok) return res.json({ ok: false, error: limit.error });

    const newBal = await deductStars(uid, c.price);
    if (newBal === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollCase(caseId);
    if (prize.stars > 0) await addStars(uid, prize.stars);
    else await recordLoss(uid, c.price);

    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1, $2, $3, $4)", [uid, "case_" + caseId, c.price, prize.stars]);
    const finalBal = await getBalance(uid);
    res.json({ ok: true, balance: finalBal, win: prize.stars });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- MINES ---
function minesMultiplier(totalCells, mines, safePicked) {
  if (safePicked === 0) return 1;
  let mult = 1;
  for (let i = 0; i < safePicked; i++) {
    mult *= totalCells / (totalCells - mines);
    totalCells--;
  }
  return Math.round(mult * 0.97 * 100) / 100;
}

app.post("/mines-start", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const bet = Number(req.body.bet);
    const minesCount = Number(req.body.mines);
    if (!bet || bet < 10 || ![3, 5, 10].includes(minesCount)) return res.json({ ok: false, error: "Некоректні параметри" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const limit = await checkDailyLoss(uid, bet);
    if (!limit.ok) return res.json({ ok: false, error: limit.error });
    const newBal = await deductStars(uid, bet);
    if (newBal === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const cells = 25;
    const indexes = Array.from({ length: cells }, (_, i) => i);
    for (let i = indexes.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [indexes[i], indexes[j]] = [indexes[j], indexes[i]]; }
    const minesField = indexes.slice(0, minesCount).sort((a, b) => a - b);

    const ins = await pool.query("INSERT INTO mines_games (user_id, bet, mines_count, field, opened_cells) VALUES ($1, $2, $3, $4, '') RETURNING id", [uid, bet, minesCount, JSON.stringify(minesField)]);
    res.json({ ok: true, gameId: ins.rows[0].id, balance: newBal, multiplier: 1, picks: 0 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/mines-pick", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const gameId = Number(req.body.gameId);
    const cell = Number(req.body.cell);
    const r = await pool.query("SELECT * FROM mines_games WHERE id = $1 AND user_id = $2 AND status = 'active'", [gameId, uid]);
    if (r.rows.length === 0) return res.json({ ok: false, error: "Гру не знайдено" });
    const g = r.rows[0];
    const field = JSON.parse(g.field);
    const opened = g.opened_cells ? g.opened_cells.split(",").filter(Boolean).map(Number) : [];
    if (opened.includes(cell)) return res.json({ ok: false, error: "Клітинка вже відкрита" });

    if (field.includes(cell)) {
      await pool.query("UPDATE mines_games SET status = 'lost', opened_cells = $1 WHERE id = $2", [opened.concat([cell]).join(","), gameId]);
      await recordLoss(uid, g.bet);
      await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1, 'mines', $2, 0)", [uid, g.bet]);
      const bal = await getBalance(uid);
      return res.json({ ok: true, hitMine: true, balance: bal, gameId });
    } else {
      const newOpened = opened.concat([cell]);
      const mult = minesMultiplier(25, g.mines_count, newOpened.length);
      await pool.query("UPDATE mines_games SET opened_cells = $1 WHERE id = $2", [newOpened.join(","), gameId]);
      return res.json({ ok: true, hitMine: false, cell, multiplier: mult, picks: newOpened.length, safeCells: 25 - g.mines_count });
    }
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/mines-cashout", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const gameId = Number(req.body.gameId);
    const r = await pool.query("SELECT * FROM mines_games WHERE id = $1 AND user_id = $2 AND status = 'active'", [gameId, uid]);
    if (r.rows.length === 0) return res.json({ ok: false, error: "Гру не знайдено" });
    const g = r.rows[0];
    const opened = g.opened_cells ? g.opened_cells.split(",").filter(Boolean).map(Number) : [];
    if (opened.length === 0) return res.json({ ok: false, error: "Відкрий хоч одну клітинку" });
    const mult = minesMultiplier(25, g.mines_count, opened.length);
    const win = Math.round(g.bet * mult);
    await pool.query("UPDATE mines_games SET status = 'cashed' WHERE id = $1", [gameId]);
    await addStars(uid, win);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1, 'mines', $2, $3)", [uid, g.bet, win]);
    const bal = await getBalance(uid);
    res.json({ ok: true, win, multiplier: mult, balance: bal });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- SLOTS ---
const SLOTS_SYMBOLS = ["7️⃣", "💎", "🍒", "🍋", "🍇", "🔔"];
function slotsSpin() {
  const a = SLOTS_SYMBOLS[Math.floor(Math.random() * SLOTS_SYMBOLS.length)];
  const b = SLOTS_SYMBOLS[Math.floor(Math.random() * SLOTS_SYMBOLS.length)];
  const c = SLOTS_SYMBOLS[Math.floor(Math.random() * SLOTS_SYMBOLS.length)];
  let mult = 0;
  if (a === b && b === c) {
    if (a === "7️⃣") mult = 100;
    else if (a === "💎") mult = 20;
    else mult = 5;
  } else if (a === b || b === c || a === c) {
    mult = 0.5;
  }
  return { reels: [a, b, c], mult };
}

app.post("/slots-spin", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const bet = Number(req.body.bet) || 10;
    if (bet < 10) return res.json({ ok: false, error: "Мінімальна ставка 10 ⭐️" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const limit = await checkDailyLoss(uid, bet);
    if (!limit.ok) return res.json({ ok: false, error: limit.error });
    const newBal = await deductStars(uid, bet);
    if (newBal === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const result = slotsSpin();
    const win = Math.round(bet * result.mult);
    if (win > 0) await addStars(uid, win);
    else await recordLoss(uid, bet);

    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1, 'slots', $2, $3)", [uid, bet, win]);
    const bal = await getBalance(uid);
    res.json({ ok: true, reels: result.reels, mult: result.mult, win, balance: bal });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- TASKS / LEADERBOARD / REFERRAL / TOPUP ---
app.get("/tasks/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const r = await pool.query("SELECT spins, last_claim, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1", [uid]);
    const row = r.rows[0] || {};
    let rem = row.remaining ? Math.ceil(Number(row.remaining)) : 0; if (rem < 0) rem = 0;
    res.json({ ok: true, spins: row.spins || 0, remaining: rem, canClaim: (row.spins || 0) >= 7 && rem === 0 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/claim-task", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    const reward = Math.floor(Math.random() * 6) + 5;
    const r = await pool.query(
      `UPDATE users SET spins = spins - 7, balance = balance + $2, last_claim = NOW()
       WHERE user_id = $1 AND spins >= 7 AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours')
       RETURNING balance, spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`,
      [uid, reward]
    );
    if (r.rows.length === 0) return res.json({ ok: false, error: "Потрібно 7 прокрутів або ще не час" });
    let rem = r.rows[0].remaining ? Math.ceil(Number(r.rows[0].remaining)) : 0; if (rem < 0) rem = 0;
    res.json({ ok: true, reward, balance: r.rows[0].balance, spins: r.rows[0].spins, remaining: rem });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/leaderboard", async (req, res) => {
  try {
    await checkWeeklyReset();
    const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE COALESCE(weekly_spins, 0) > 0 ORDER BY weekly_spins DESC LIMIT 10");
    const state = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    const weekStart = state.rows[0] ? new Date(state.rows[0].week_start) : new Date();
    const remaining = Math.max(0, Math.floor((new Date(weekStart.getTime() + WEEK_MS) - new Date()) / 1000));
    const participants = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE COALESCE(weekly_spins, 0) > 0");
    res.json({ ok: true, leaderboard: top.rows.map((r, i) => ({ rank: i + 1, userId: r.user_id, name: r.first_name || ("User_" + String(r.user_id).slice(-4)), spins: r.weekly_spins })), remaining, minParticipants: MIN_PARTICIPANTS, participants: Number(participants.rows[0].cnt) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/referral/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    const uid = Number(authUser.id);
    if (!botUsername && bot) { try { const me = await bot.getMe(); botUsername = me.username; } catch (e) {} }
    const link = botUsername ? `https://t.me/${botUsername}?start=ref_${uid}` : null;
    const paid = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE referred_by = $1 AND referral_paid = TRUE", [uid]);
    const pending = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE referred_by = $1 AND referral_paid = FALSE", [uid]);
    const paidCnt = Number(paid.rows[0].cnt);
    res.json({ ok: true, link, paidReferrals: paidCnt, pendingReferrals: Number(pending.rows[0].cnt), totalEarned: paidCnt * 10 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/create-invoice", async (req, res) => {
  try {
    const authUser = requireAuth(req, res); if (!authUser) return;
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { amount, promoCode } = req.body;
    const amt = Number(amount);
    if (!amt || amt < 1) return res.json({ ok: false, error: "Invalid" });
    let bonusPercent = 0, promoId = null;
    if (promoCode) {
      const clean = String(promoCode).trim().toUpperCase();
      const pr = await pool.query("SELECT * FROM deposit_promos WHERE code = $1 AND is_active = TRUE AND valid_until > NOW()", [clean]);
      if (pr.rows.length === 0) return res.json({ ok: false, error: "Невірний промокод" });
      const promo = pr.rows[0];
      const used = await pool.query("SELECT 1 FROM deposit_promo_uses WHERE code_id = $1 AND user_id = $2", [promo.id, Number(authUser.id)]);
      if (used.rows.length > 0) return res.json({ ok: false, error: "Вже використано" });
      bonusPercent = promo.bonus_percent; promoId = promo.id;
    }
    const payloadObj = { userId: Number(authUser.id), amount: amt };
    if (promoId) { payloadObj.promoId = promoId; payloadObj.bonusPercent = bonusPercent; }
    const link = await bot.createInvoiceLink("Поповнення зірок", bonusPercent > 0 ? `+${bonusPercent}% бонус` : "Поповнення", JSON.stringify(payloadObj), "", "XTR", [{ label: "Зірки", amount: amt }]);
    res.json({ ok: true, link, bonusPercent });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
