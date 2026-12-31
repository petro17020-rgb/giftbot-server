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
const PREMIUM_PRICE = 200;
const PREMIUM_BONUS = 50;
const DAILY_BONUS = 10;
const PREMIUM_BONUS_MULT = 1.1;
const ADMIN_INFINITE = 999999;
const PLINKO_MIN_BET = 10;
const UPGRADE_EDGE = 0.9;
const UPGRADE_MIN = 5;
const UPGRADE_MAX = 85;

function isAdmin(uid) { return Number(uid) === ADMIN_ID; }

// Етапи апгрейду (від серця до алмаза)
const UPGRADE_TIERS = [
  { id: "heart",   emoji: "💗", label: "Серце",   value: 15,  rarity: "common" },
  { id: "rose",    emoji: "🌹", label: "Роза",    value: 25,  rarity: "uncommon" },
  { id: "cake",    emoji: "🎂", label: "Торт",    value: 50,  rarity: "rare" },
  { id: "diamond", emoji: "💎", label: "Алмаз",   value: 100, rarity: "legendary" }
];

const CASES = {
  bronze: { id: "bronze", name: "Bronze кейс", emoji: "🥉", price: 10, prizes: [
    { stars: 0, chance: 30 }, { stars: 5, chance: 30 }, { stars: 10, chance: 25 },
    { stars: 20, chance: 10 }, { stars: 50, chance: 4 }, { stars: 100, chance: 1 }
  ]},
  silver: { id: "silver", name: "Silver кейс", emoji: "🥈", price: 25, prizes: [
    { stars: 0, chance: 25 }, { stars: 10, chance: 25 }, { stars: 25, chance: 20 },
    { stars: 50, chance: 15 }, { stars: 100, chance: 10 }, { stars: 250, chance: 5 }
  ]},
  gold: { id: "gold", name: "Gold кейс", emoji: "🥇", price: 50, prizes: [
    { stars: 0, chance: 20 }, { stars: 25, chance: 20 }, { stars: 50, chance: 20 },
    { stars: 100, chance: 20 }, { stars: 250, chance: 15 }, { stars: 500, chance: 5 }
  ]},
  premium: { id: "premium", name: "Premium кейс", emoji: "👑", price: 100, premiumOnly: true, prizes: [
    { stars: 50, chance: 30 }, { stars: 100, chance: 30 }, { stars: 250, chance: 20 },
    { stars: 500, chance: 15 }, { stars: 1000, chance: 5 }
  ]}
};

const PLINKO_SLOTS = [
  { mult: 5,   chance: 1 }, { mult: 2,   chance: 4 }, { mult: 1.2, chance: 15 },
  { mult: 0.5, chance: 30 }, { mult: 0.5, chance: 30 }, { mult: 1.2, chance: 15 },
  { mult: 2,   chance: 4 }, { mult: 5,   chance: 1 }
];

const RAFFLE_DEFS = [
  { prize_name: "Новорічна мішка 🧸", prize_emoji: "🧸", prize_cost: 50, ticket_price: 50, max_tickets: 30 },
  { prize_name: "Кільце 💍", prize_emoji: "💍", prize_cost: 100, ticket_price: 100, max_tickets: 20 }
];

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
    const p = new URLSearchParams(initData);
    const hash = p.get("hash"); if (!hash) return null;
    p.delete("hash");
    const dcs = Array.from(p.entries()).map(([k, v]) => `${k}=${v}`).sort().join("\n");
    const sk = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const ch = crypto.createHmac("sha256", sk).update(dcs).digest("hex");
    if (ch !== hash) return null;
    const ad = Number(p.get("auth_date") || 0);
    if (Date.now() / 1000 - ad > 86400) return null;
    const u = JSON.parse(p.get("user") || "{}");
    return u.id ? u : null;
  } catch (e) { return null; }
}
function getAuthUser(req) { return verifyInitData((req.body && req.body.initData) || req.query.initData || ""); }
function requireAuth(req, res) {
  const u = getAuthUser(req);
  if (!u) { res.status(401).json({ ok: false, error: "Відкрийте через Telegram" }); return null; }
  return u;
}

function getKyivParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const p = {};
  fmt.formatToParts(d).forEach(x => { if (x.type !== "literal") p[x.type] = x.value; });
  return p;
}
function getKyivDate(d = new Date()) { const p = getKyivParts(d); return `${p.year}-${p.month}-${p.day}`; }
function getKyivPeriodKey(d = new Date()) { const p = getKyivParts(d); return `${p.year}-${p.month}-${p.day}-${Number(p.hour) < 12 ? "A" : "B"}`; }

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
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS nearmiss_counter INTEGER DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS leaderboard_state (id INTEGER PRIMARY KEY, week_start TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`INSERT INTO leaderboard_state (id, week_start) VALUES (1, NOW()) ON CONFLICT (id) DO NOTHING`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mines_games (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, bet INTEGER NOT NULL, mines_count INTEGER NOT NULL, field TEXT NOT NULL, opened_cells TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS game_history (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, game TEXT NOT NULL, bet INTEGER NOT NULL, win INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promos (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, bonus_percent INTEGER NOT NULL, period_key TEXT NOT NULL, valid_until TIMESTAMPTZ NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promo_uses (id SERIAL PRIMARY KEY, code_id INTEGER NOT NULL REFERENCES deposit_promos(id), user_id BIGINT NOT NULL, used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(code_id, user_id))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS raffles (id SERIAL PRIMARY KEY, prize_name TEXT NOT NULL, prize_emoji TEXT NOT NULL, prize_cost INTEGER NOT NULL, ticket_price INTEGER NOT NULL, max_tickets INTEGER NOT NULL, tickets_sold INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', winner_id BIGINT, winner_name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS raffle_tickets (id SERIAL PRIMARY KEY, raffle_id INTEGER NOT NULL REFERENCES raffles(id), user_id BIGINT NOT NULL, bought_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS upgrade_history (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, from_tier TEXT NOT NULL, target_tier TEXT NOT NULL, stake INTEGER NOT NULL, bonus INTEGER NOT NULL, chance REAL NOT NULL, success BOOLEAN NOT NULL, won INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    console.log("DB ready");
  } catch (e) { console.error("DB init error:", e.message); }
}
initDb();

async function getBalance(uid) {
  if (isAdmin(uid)) return ADMIN_INFINITE;
  const r = await pool.query("SELECT balance FROM users WHERE user_id = $1", [Number(uid)]);
  return r.rows[0] ? r.rows[0].balance : 0;
}

async function addStars(uid, amt) {
  if (isAdmin(uid)) return ADMIN_INFINITE;
  await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
  const r = await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2 RETURNING balance", [amt, uid]);
  return r.rows[0].balance;
}

async function deductStars(uid, amt) {
  if (isAdmin(uid)) return ADMIN_INFINITE;
  const r = await pool.query("UPDATE users SET balance = balance - $2 WHERE user_id = $1 AND balance >= $2 RETURNING balance", [uid, amt]);
  return r.rows.length ? r.rows[0].balance : null;
}

async function checkDailyLoss(uid, bet) {
  if (isAdmin(uid)) return { ok: true };
  const today = getKyivDate();
  const r = await pool.query("SELECT daily_lost, daily_lost_date FROM users WHERE user_id = $1", [uid]);
  const row = r.rows[0] || {};
  let lost = Number(row.daily_lost || 0);
  if (row.daily_lost_date !== today) lost = 0;
  if (lost + bet > DAILY_LOSS_LIMIT) return { ok: false, error: `Денний ліміт: ${DAILY_LOSS_LIMIT} ⭐️` };
  return { ok: true };
}

async function recordLoss(uid, amt) {
  if (isAdmin(uid)) return;
  const today = getKyivDate();
  await pool.query(`UPDATE users SET daily_lost = CASE WHEN daily_lost_date = $2 THEN COALESCE(daily_lost,0) + $3 ELSE $3 END, daily_lost_date = $2 WHERE user_id = $1`, [uid, today, amt]);
}

async function isPremium(uid) {
  if (isAdmin(uid)) return true;
  const r = await pool.query("SELECT premium_until FROM users WHERE user_id = $1", [uid]);
  const pu = r.rows[0]?.premium_until;
  return pu && new Date(pu) > new Date();
}

async function checkUserEligibilityForRaffle(uid) {
  try {
    if (!bot) return { ok: false, error: "Bot not ready" };
    const member = await bot.getChatMember(CHANNEL_USERNAME, Number(uid));
    const okStatus = ["member", "administrator", "creator"].includes(member.status) || (member.status === "restricted" && member.is_member);
    if (!okStatus) return { ok: false, error: "Спочатку підпишись на канал " + CHANNEL_USERNAME, needSubscribe: true };
    const ur = await pool.query("SELECT spins FROM users WHERE user_id = $1", [Number(uid)]);
    const spins = ur.rows[0]?.spins || 0;
    if (spins < 1) return { ok: false, error: "Зроби хоч 1 прокрут рулетки, щоб брати участь" };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "Не вдалося перевірити підписку. Бот має бути адмін @rodon_official." };
  }
}

async function ensureActiveRaffles() {
  if (!pool) return;
  try {
    for (const def of RAFFLE_DEFS) {
      const r = await pool.query("SELECT id FROM raffles WHERE prize_name = $1 AND status = 'active' LIMIT 1", [def.prize_name]);
      if (r.rows.length === 0) {
        await pool.query(
          "INSERT INTO raffles (prize_name, prize_emoji, prize_cost, ticket_price, max_tickets) VALUES ($1,$2,$3,$4,$5)",
          [def.prize_name, def.prize_emoji, def.prize_cost, def.ticket_price, def.max_tickets]
        );
      }
    }
  } catch (e) { console.error("ensureActiveRaffles:", e.message); }
}

async function drawRaffleWinner(raffleId) {
  try {
    const tickets = await pool.query("SELECT user_id FROM raffle_tickets WHERE raffle_id = $1", [raffleId]);
    if (!tickets.rows.length) return;
    const winnerId = tickets.rows[Math.floor(Math.random() * tickets.rows.length)].user_id;
    const userR = await pool.query("SELECT first_name FROM users WHERE user_id = $1", [winnerId]);
    const winnerName = userR.rows[0]?.first_name || "Гравець";
    const rfR = await pool.query("SELECT prize_name, prize_emoji, prize_cost FROM raffles WHERE id = $1", [raffleId]);
    const rf = rfR.rows[0];

    let sent = false;
    if (bot) {
      try {
        const balance = await bot._request("getMyStarBalance", {});
        if (balance.amount >= rf.prize_cost) {
          const giftsData = await bot._request("getAvailableGifts", {});
          let gift = giftsData.gifts.find(g => g.sticker && g.sticker.emoji === rf.prize_emoji);
          if (!gift) gift = giftsData.gifts.find(g => g.star_count === rf.prize_cost);
          if (gift) {
            await bot._request("sendGift", {
              user_id: winnerId,
              gift_id: gift.id,
              text: "🎉 Ви виграли " + rf.prize_name + "! Вітаємо!"
            });
            sent = true;
          }
        } else {
          await notifyAdmin(`⚠️ Баланс бота ${balance.amount}⭐ < ${rf.prize_cost}⭐. Не можу відправити "${rf.prize_name}". Поповни бота і відправ вручну: <code>${winnerId}</code>`);
        }
      } catch (e) { console.error("sendGift raffle:", e.message); }
    }

    await pool.query("UPDATE raffles SET status = 'finished', winner_id = $1, winner_name = $2, finished_at = NOW() WHERE id = $3", [winnerId, winnerName, raffleId]);

    const announce = `🎉 <b>Розіграш завершено!</b>\n\n🏆 Переможець: <b>${winnerName}</b>\n🎁 Приз: <b>${rf.prize_name}</b>\n\n${sent ? "✅ Подарунок уже в чаті переможця!" : "⏳ Подарунок надійде найближчим часом."}\n\n🎄 Новий розіграш уже стартував!`;
    try { await bot.sendMessage(CHANNEL_USERNAME, announce, { parse_mode: "HTML" }); } catch (e) {}
    try { await bot.sendMessage(winnerId, `🎉 Вітаємо! Ви виграли ${rf.prize_name}!\n${sent ? "Подарунок уже в твоєму чаті!" : "Очікуй — подарунок надійде скоро."}`); } catch (e) {}
    await notifyAdmin(`🎅 <b>Розіграш завершено</b>\n\n🏆 ${winnerName} (<code>${winnerId}</code>)\n🎁 ${rf.prize_name}\n${sent ? "✅ Відправлено" : "⚠️ Не відправлено — перевір баланс"}`);
    await ensureActiveRaffles();
  } catch (e) { console.error("drawRaffleWinner:", e.message); }
}

async function checkWeeklyReset() {
  if (!pool) return;
  try {
    const st = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    if (!st.rows.length) return;
    if (Date.now() - new Date(st.rows[0].week_start).getTime() < WEEK_MS) return;
    const cnt = await pool.query("SELECT COUNT(*) as c FROM users WHERE COALESCE(weekly_spins,0) > 0");
    if (Number(cnt.rows[0].c) >= MIN_PARTICIPANTS) {
      const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE COALESCE(weekly_spins,0) > 0 ORDER BY weekly_spins DESC LIMIT 3");
      const rw = [30, 20, 15];
      for (let i = 0; i < top.rows.length; i++) {
        const r = top.rows[i];
        await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [rw[i], r.user_id]);
        if (bot) try { await bot.sendMessage(r.user_id, `🏆 Ти зайняв ${i+1} місце! +${rw[i]} ⭐️`); } catch(e) {}
      }
    }
    await pool.query("UPDATE users SET weekly_spins = 0");
    await pool.query("UPDATE leaderboard_state SET week_start = NOW() WHERE id = 1");
  } catch (e) { console.error("Weekly reset:", e.message); }
}
setInterval(checkWeeklyReset, 60 * 60 * 1000);

async function ensurePeriodPromo() {
  if (!pool) return;
  try {
    const key = getKyivPeriodKey();
    const ex = await pool.query("SELECT 1 FROM deposit_promos WHERE period_key = $1 AND is_active = TRUE", [key]);
    if (ex.rows.length) return;
    await pool.query("UPDATE deposit_promos SET is_active = FALSE WHERE is_active = TRUE");
    const bonus = [15, 20, 25, 30][Math.floor(Math.random() * 4)];
    const p = getKyivParts();
    const ddmm = p.day + p.month;
    const period = Number(p.hour) < 12 ? "A" : "B";
    const rnd = Math.floor(10 + Math.random() * 90);
    const code = `RODON${ddmm}${period}${rnd}`;
    await pool.query("INSERT INTO deposit_promos (code, bonus_percent, period_key, valid_until, is_active) VALUES ($1,$2,$3,$4,TRUE)", [code, bonus, key, new Date(Date.now() + 24*60*60*1000)]);
    if (bot) {
      const text = `💎 <b>Промокод на бонус до поповнення!</b>\n\n🎁 Бонус: <b>+${bonus}%</b>\n📝 Код: <code>${code}</code>\n⏰ Дійсний 12 годин`;
      const opts = { parse_mode: "HTML" };
      if (botUsername) opts.reply_markup = { inline_keyboard: [[{ text: "💎 Поповнити", url: `https://t.me/${botUsername}?start=topup` }]] };
      try { await bot.sendMessage(CHANNEL_USERNAME, text, opts); } catch (e) {}
    }
  } catch (e) { console.error("ensurePeriodPromo:", e.message); }
}
setInterval(ensurePeriodPromo, 60 * 1000);

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling:", err.message));
  (async () => {
    try {
      const me = await bot.getMe(); botUsername = me.username;
      setTimeout(ensurePeriodPromo, 5000);
      setTimeout(ensureActiveRaffles, 6000);
    } catch (e) {}
  })();

  bot.on("successful_payment", async (msg) => {
    try {
      const pl = JSON.parse(msg.successful_payment.invoice_payload);
      const uid = Number(pl.userId);
      if (pl.type === "premium") {
        const until = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [uid]);
        await pool.query("UPDATE users SET premium_until = GREATEST(COALESCE(premium_until, NOW()), NOW()) + interval '30 days', balance = balance + $2 WHERE user_id = $1", [uid, PREMIUM_BONUS]);
        try { await bot.sendMessage(uid, `👑 Premium на 30 днів!\n🎁 +${PREMIUM_BONUS} ⭐️\n📅 До: ${until.toLocaleDateString("uk-UA")}`); } catch(e){}
        await notifyAdmin(`👑 <b>Premium куплено</b>\n👤 <code>${uid}</code>\n💰 ${PREMIUM_PRICE} ⭐️`);
        return;
      }
      const amt = Number(pl.amount || 0);
      const bp = Number(pl.bonusPercent || 0);
      const bonus = bp > 0 ? Math.round(amt * bp / 100) : 0;
      const total = amt + bonus;
      await addStars(uid, total);
      if (pl.promoId) await pool.query("INSERT INTO deposit_promo_uses (code_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [Number(pl.promoId), uid]);
      const payer = msg.from || {};
      const pn = payer.username ? "@"+payer.username : (payer.first_name || "Гравець");
      let txt = `💳 <b>Нове поповнення!</b>\n👤 ${pn}\n💰 ${amt} ⭐️`;
      if (bonus > 0) txt += `\n🎟️ +${bp}% → +${bonus} ⭐️`;
      txt += `\n📊 Нараховано: ${total} ⭐️`;
      await notifyAdmin(txt);
      try { await bot.sendMessage(uid, `✅ Оплата! +${total} ⭐️`); } catch(e){}
    } catch (e) { console.error("Payment:", e.message); }
  });

  bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const userId = msg.from.id;
    const fn = msg.from.first_name || "Гравець";
    const pl = (match && match[1] ? match[1] : "").trim();
    try {
      const ex = await pool.query("SELECT user_id, referred_by, spins FROM users WHERE user_id = $1", [userId]);
      if (!ex.rows.length) {
        let refBy = null;
        if (pl.startsWith("ref_")) { const ri = Number(pl.replace("ref_","")); if (ri && ri !== userId) refBy = ri; }
        await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins, referred_by) VALUES ($1,$2,0,0,0,$3)", [userId, fn, refBy]);
      } else {
        const row = ex.rows[0];
        if (!row.referred_by && (row.spins||0) === 0 && pl.startsWith("ref_")) {
          const ri = Number(pl.replace("ref_",""));
          if (ri && ri !== userId) await pool.query("UPDATE users SET referred_by = $1 WHERE user_id = $2", [ri, userId]);
        }
        await pool.query("UPDATE users SET first_name = $1 WHERE user_id = $2", [fn, userId]);
      }
    } catch (e) {}
    if (msg.from.id === ADMIN_ID) {
      try { const r = await bot._request("getMyStarBalance", {}); bot.sendMessage(msg.chat.id, `👋 Адмін! Баланс: ⭐️ ${r.amount}`); }
      catch (err) { bot.sendMessage(msg.chat.id, "Помилка: " + err.message); }
    } else {
      bot.sendMessage(msg.chat.id, "👋 Натисни «Open» щоб відкрити гру 🎰");
    }
  });

  bot.onText(/\/stars/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    try { const r = await bot._request("getMyStarBalance", {}); bot.sendMessage(msg.chat.id, "⭐️ Баланс: " + r.amount); }
    catch (err) { bot.sendMessage(msg.chat.id, "Помилка: " + err.message); }
  });
  bot.onText(/\/newtopup/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    await pool.query("UPDATE deposit_promos SET is_active = FALSE WHERE is_active = TRUE");
    await ensurePeriodPromo();
    bot.sendMessage(msg.chat.id, "Промокод створено.");
  });
}

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));

app.post("/confirm-age", async (req, res) => {
  const au = requireAuth(req, res); if (!au) return;
  await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [Number(au.id)]);
  await pool.query("UPDATE users SET age_confirmed = TRUE WHERE user_id = $1", [Number(au.id)]);
  res.json({ ok: true });
});

app.get("/profile/:userId", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const r = await pool.query("SELECT balance, spins, age_confirmed, premium_until, nearmiss_counter, EXTRACT(EPOCH FROM (daily_claimed_at + interval '24 hours' - NOW())) AS daily_remaining FROM users WHERE user_id = $1", [uid]);
    const row = r.rows[0] || {};
    const admin = isAdmin(uid);
    const isPrem = admin || (row.premium_until && new Date(row.premium_until) > new Date());
    let premiumMs = null;
    if (isPrem && row.premium_until) premiumMs = new Date(row.premium_until).getTime() - Date.now();
    if (admin) premiumMs = 100 * 365 * 86400000;
    res.json({
      ok: true,
      balance: admin ? ADMIN_INFINITE : (row.balance || 0),
      spins: row.spins || 0,
      ageConfirmed: !!row.age_confirmed,
      isPremium: isPrem,
      premiumMs,
      premiumUntil: row.premium_until || null,
      dailyRemaining: admin ? 0 : Math.max(0, Math.ceil(Number(row.daily_remaining || 0))),
      isAdmin: admin
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/user-info", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const fn = req.body.firstName || au.first_name || null;
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1,$2,0,0,0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [Number(au.id), fn]);
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/daily-bonus", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const prem = await isPremium(uid);
    const reward = prem ? Math.round(DAILY_BONUS * PREMIUM_BONUS_MULT) : DAILY_BONUS;
    if (isAdmin(uid)) return res.json({ ok: true, reward, balance: ADMIN_INFINITE, isPremium: true });
    const r = await pool.query(
      `UPDATE users SET balance = balance + $2, daily_claimed_at = NOW()
       WHERE user_id = $1 AND (daily_claimed_at IS NULL OR daily_claimed_at <= NOW() - interval '24 hours')
       RETURNING balance`,
      [uid, reward]
    );
    if (!r.rows.length) return res.json({ ok: false, error: "Бонус вже отримано" });
    res.json({ ok: true, reward, balance: r.rows[0].balance, isPremium: prem });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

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
function rollPrize() {
  const t = SPIN_PRIZES.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * t, acc = 0;
  for (const p of SPIN_PRIZES) { acc += p.chance; if (r <= acc) return p; }
  return SPIN_PRIZES[0];
}

app.post("/spin", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1,$2,0,0,0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [uid, au.first_name || "Гравець"]);
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, SPIN_COST); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, SPIN_COST); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollPrize();
    await addStars(uid, prize.price);
    await pool.query("UPDATE users SET spins = spins + 1, weekly_spins = COALESCE(weekly_spins,0) + 1, nearmiss_counter = COALESCE(nearmiss_counter,0) + 1 WHERE user_id = $1", [uid]);
    const nmR = await pool.query("SELECT nearmiss_counter FROM users WHERE user_id = $1", [uid]);
    const nm = Number(nmR.rows[0].nearmiss_counter);
    const nearMiss = (nm % 4 === 0);

    const refR = await pool.query("SELECT referred_by, referral_paid FROM users WHERE user_id = $1", [uid]);
    const row = refR.rows[0];
    if (row && row.referred_by && !row.referral_paid) {
      await addStars(row.referred_by, 10);
      await pool.query("UPDATE users SET referral_paid = TRUE WHERE user_id = $1", [uid]);
      try { await bot.sendMessage(row.referred_by, "🎉 Друг зробив перший прокрут! +10 ⭐️"); } catch(e){}
    }

    if (prize.price <= 15) await recordLoss(uid, SPIN_COST - prize.price);
    const fb = await getBalance(uid);
    res.json({ ok: true, balance: fb, win: prize, nearMiss });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

function rollCase(caseId) {
  const c = CASES[caseId]; if (!c) return null;
  const t = c.prizes.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * t, acc = 0;
  for (const p of c.prizes) { acc += p.chance; if (r <= acc) return p; }
  return c.prizes[0];
}

app.get("/cases", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const prem = await isPremium(Number(au.id));
    const list = Object.values(CASES).map(c => ({ id: c.id, name: c.name, emoji: c.emoji, price: c.price, premiumOnly: !!c.premiumOnly, locked: !!c.premiumOnly && !prem, prizes: c.prizes }));
    res.json({ ok: true, cases: list });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/case-open", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const caseId = req.body.caseId;
    const c = CASES[caseId]; if (!c) return res.json({ ok: false, error: "Кейс не знайдено" });
    if (c.premiumOnly && !(await isPremium(uid))) return res.json({ ok: false, error: "Тільки для Premium 👑" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, c.price); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, c.price); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollCase(caseId);
    if (prize.stars > 0) await addStars(uid, prize.stars);
    if (prize.stars < c.price) await recordLoss(uid, c.price - prize.stars);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,$2,$3,$4)", [uid, "case_" + caseId, c.price, prize.stars]);
    const fb = await getBalance(uid);
    res.json({ ok: true, balance: fb, win: prize.stars });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

function minesMult(total, mines, picked) {
  if (picked === 0) return 1;
  let m = 1;
  for (let i = 0; i < picked; i++) { m *= total / (total - mines); total--; }
  return Math.round(m * 0.97 * 100) / 100;
}

app.post("/mines-start", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const bet = Number(req.body.bet), mc = Number(req.body.mines);
    if (!bet || bet < 10 || ![3, 5, 10].includes(mc)) return res.json({ ok: false, error: "Некоректні параметри" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, bet); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, bet); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });
    const idxs = Array.from({ length: 25 }, (_, i) => i);
    for (let i = idxs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idxs[i], idxs[j]] = [idxs[j], idxs[i]]; }
    const field = idxs.slice(0, mc).sort((a, b) => a - b);
    const ins = await pool.query("INSERT INTO mines_games (user_id, bet, mines_count, field, opened_cells) VALUES ($1,$2,$3,$4,'') RETURNING id", [uid, bet, mc, JSON.stringify(field)]);
    res.json({ ok: true, gameId: ins.rows[0].id, balance: nb, multiplier: 1, picks: 0 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/mines-pick", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const gid = Number(req.body.gameId), cell = Number(req.body.cell);
    const r = await pool.query("SELECT * FROM mines_games WHERE id = $1 AND user_id = $2 AND status = 'active'", [gid, uid]);
    if (!r.rows.length) return res.json({ ok: false, error: "Гру не знайдено" });
    const g = r.rows[0];
    const field = JSON.parse(g.field);
    const opened = g.opened_cells ? g.opened_cells.split(",").filter(Boolean).map(Number) : [];
    if (opened.includes(cell)) return res.json({ ok: false, error: "Вже відкрито" });
    if (field.includes(cell)) {
      await pool.query("UPDATE mines_games SET status = 'lost', opened_cells = $1 WHERE id = $2", [opened.concat([cell]).join(","), gid]);
      await recordLoss(uid, g.bet);
      await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,'mines',$2,0)", [uid, g.bet]);
      return res.json({ ok: true, hitMine: true, balance: await getBalance(uid), gameId: gid });
    }
    const no = opened.concat([cell]);
    const m = minesMult(25, g.mines_count, no.length);
    await pool.query("UPDATE mines_games SET opened_cells = $1 WHERE id = $2", [no.join(","), gid]);
    res.json({ ok: true, hitMine: false, cell, multiplier: m, picks: no.length });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/mines-cashout", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const gid = Number(req.body.gameId);
    const r = await pool.query("SELECT * FROM mines_games WHERE id = $1 AND user_id = $2 AND status = 'active'", [gid, uid]);
    if (!r.rows.length) return res.json({ ok: false, error: "Гру не знайдено" });
    const g = r.rows[0];
    const opened = g.opened_cells ? g.opened_cells.split(",").filter(Boolean).map(Number) : [];
    if (!opened.length) return res.json({ ok: false, error: "Відкрий хоч одну" });
    const m = minesMult(25, g.mines_count, opened.length);
    const win = Math.round(g.bet * m);
    await pool.query("UPDATE mines_games SET status = 'cashed' WHERE id = $1", [gid]);
    await addStars(uid, win);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,'mines',$2,$3)", [uid, g.bet, win]);
    res.json({ ok: true, win, multiplier: m, balance: await getBalance(uid) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

const SYM = ["7️⃣", "💎", "🍒", "🍋", "🍇", "🔔"];
app.post("/slots-spin", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const bet = Number(req.body.bet) || 10;
    if (bet < 10) return res.json({ ok: false, error: "Мінімум 10 ⭐️" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, bet); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, bet); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });
    const a = SYM[Math.floor(Math.random() * 6)], b = SYM[Math.floor(Math.random() * 6)], c = SYM[Math.floor(Math.random() * 6)];
    let m = 0;
    if (a === b && b === c) m = a === "7️⃣" ? 100 : a === "💎" ? 20 : 5;
    else if (a === b || b === c || a === c) m = 0.5;
    const win = Math.round(bet * m);
    if (win > 0) await addStars(uid, win); else await recordLoss(uid, bet);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,'slots',$2,$3)", [uid, bet, win]);
    res.json({ ok: true, reels: [a, b, c], mult: m, win, balance: await getBalance(uid) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/plinko-play", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const bet = Number(req.body.bet);
    if (!bet || bet < PLINKO_MIN_BET) return res.json({ ok: false, error: `Мінімум ${PLINKO_MIN_BET} ⭐️` });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, bet); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, bet); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });
    const total = PLINKO_SLOTS.reduce((s, p) => s + p.chance, 0);
    let r = Math.random() * total, acc = 0, slotIdx = 0;
    for (let i = 0; i < PLINKO_SLOTS.length; i++) { acc += PLINKO_SLOTS[i].chance; if (r <= acc) { slotIdx = i; break; } }
    const mult = PLINKO_SLOTS[slotIdx].mult;
    const win = Math.round(bet * mult);
    if (win > 0) await addStars(uid, win);
    if (win < bet) await recordLoss(uid, bet - win);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,'plinko',$2,$3)", [uid, bet, win]);
    res.json({ ok: true, slotIndex: slotIdx, mult, win, balance: await getBalance(uid) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// ---- UPGRADE (новий, без NFT) ----
app.get("/upgrade-tiers", (req, res) => {
  res.json({ ok: true, tiers: UPGRADE_TIERS });
});

app.post("/upgrade", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const { fromTier, targetTier, bonusStars } = req.body;
    if (!fromTier || !targetTier) return res.json({ ok: false, error: "Обери рівень та ціль" });
    const fromDef = UPGRADE_TIERS.find(t => t.id === fromTier);
    const targetDef = UPGRADE_TIERS.find(t => t.id === targetTier);
    if (!fromDef || !targetDef) return res.json({ ok: false, error: "Невідомий рівень" });
    if (targetDef.value <= fromDef.value) return res.json({ ok: false, error: "Ціль має бути вища" });

    const bonus = Math.max(0, Number(bonusStars) || 0);
    const totalBet = fromDef.value + bonus;

    let chance = (totalBet / targetDef.value) * UPGRADE_EDGE * 100;
    if (chance > UPGRADE_MAX) chance = UPGRADE_MAX;
    if (chance < UPGRADE_MIN) return res.json({ ok: false, error: `Шанс замалий (${chance.toFixed(1)}%). Додай бонус.` });

    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });

    const lim = await checkDailyLoss(uid, totalBet); if (!lim.ok) return res.json({ ok: false, error: lim.error });

    const nb = await deductStars(uid, totalBet);
    if (nb === null) return res.json({ ok: false, error: `Недостатньо ⭐️ (треба ${totalBet})` });

    const roll = Math.random() * 100;
    const success = roll < chance;
    let won = 0;
    if (success) { await addStars(uid, targetDef.value); won = targetDef.value; }
    else { await recordLoss(uid, totalBet); }

    await pool.query("INSERT INTO upgrade_history (user_id, from_tier, target_tier, stake, bonus, chance, success, won) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [uid, fromTier, targetTier, fromDef.value, bonus, chance, success, won]);
    await pool.query("INSERT INTO game_history (user_id, game, bet, win) VALUES ($1,'upgrade',$2,$3)", [uid, totalBet, won]);

    res.json({
      ok: true,
      success,
      chance: Math.round(chance * 10) / 10,
      balance: await getBalance(uid),
      won,
      fromDef,
      targetDef
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/premium-buy", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    if (isAdmin(Number(au.id))) {
      await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [Number(au.id)]);
      await pool.query("UPDATE users SET premium_until = NOW() + interval '100 years' WHERE user_id = $1", [Number(au.id)]);
      return res.json({ ok: true, freeForAdmin: true });
    }
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const link = await bot.createInvoiceLink("👑 Premium 30 днів", `Бонус +${PREMIUM_BONUS} ⭐️, x${PREMIUM_BONUS_MULT}`, JSON.stringify({ type: "premium", userId: Number(au.id) }), "", "XTR", [{ label: "Premium 30 днів", amount: PREMIUM_PRICE }]);
    res.json({ ok: true, link, price: PREMIUM_PRICE });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// ---- RAFFLES ----
app.get("/raffles", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    await ensureActiveRaffles();
    const list = await pool.query("SELECT id, prize_name, prize_emoji, prize_cost, ticket_price, max_tickets, tickets_sold FROM raffles WHERE status = 'active' ORDER BY id");
    const raffles = [];
    for (const r of list.rows) {
      const userTickets = await pool.query("SELECT COUNT(*) as c FROM raffle_tickets WHERE raffle_id = $1 AND user_id = $2", [r.id, Number(au.id)]);
      const top = await pool.query("SELECT rt.user_id, u.first_name, COUNT(*) as c FROM raffle_tickets rt LEFT JOIN users u ON u.user_id = rt.user_id WHERE rt.raffle_id = $1 GROUP BY rt.user_id, u.first_name ORDER BY c DESC LIMIT 3", [r.id]);
      raffles.push({
        id: r.id,
        prize_name: r.prize_name,
        prize_emoji: r.prize_emoji,
        prize_cost: r.prize_cost,
        ticket_price: r.ticket_price,
        max_tickets: r.max_tickets,
        tickets_sold: r.tickets_sold,
        user_tickets: Number(userTickets.rows[0].c),
        top: top.rows.map(t => ({ name: t.first_name || "User", count: Number(t.c) }))
      });
    }
    const lastR = await pool.query("SELECT prize_name, prize_emoji, winner_name, finished_at FROM raffles WHERE status = 'finished' ORDER BY id DESC LIMIT 5");
    res.json({ ok: true, raffles, lastWinners: lastR.rows });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/raffle-buy", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const raffleId = Number(req.body.raffleId);
    if (!raffleId) return res.json({ ok: false, error: "Не вказано розіграш" });

    const elig = await checkUserEligibilityForRaffle(uid);
    if (!elig.ok) return res.json({ ok: false, error: elig.error, needSubscribe: !!elig.needSubscribe });

    const rR = await pool.query("SELECT * FROM raffles WHERE id = $1 AND status = 'active'", [raffleId]);
    if (!rR.rows.length) return res.json({ ok: false, error: "Розіграш завершено" });
    const raffle = rR.rows[0];
    if (raffle.tickets_sold >= raffle.max_tickets) return res.json({ ok: false, error: "Усі квитки продані" });

    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });

    const lim = await checkDailyLoss(uid, raffle.ticket_price); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, raffle.ticket_price);
    if (nb === null) return res.json({ ok: false, error: `Недостатньо ⭐️ (треба ${raffle.ticket_price})` });

    await pool.query("INSERT INTO raffle_tickets (raffle_id, user_id) VALUES ($1, $2)", [raffleId, uid]);
    const upd = await pool.query("UPDATE raffles SET tickets_sold = tickets_sold + 1 WHERE id = $1 RETURNING tickets_sold, max_tickets", [raffleId]);

    if (upd.rows[0].tickets_sold >= upd.rows[0].max_tickets) {
      await drawRaffleWinner(raffleId);
      return res.json({ ok: true, balance: nb, tickets_sold: upd.rows[0].tickets_sold, max_tickets: upd.rows[0].max_tickets, justFinished: true });
    }
    res.json({ ok: true, balance: nb, tickets_sold: upd.rows[0].tickets_sold, max_tickets: upd.rows[0].max_tickets });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/tasks/:userId", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const r = await pool.query("SELECT spins, last_claim, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1", [uid]);
    const row = r.rows[0] || {};
    let rem = row.remaining ? Math.ceil(Number(row.remaining)) : 0; if (rem < 0) rem = 0;
    res.json({ ok: true, spins: row.spins || 0, remaining: rem, canClaim: (row.spins||0) >= 7 && rem === 0 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/claim-task", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const reward = Math.floor(Math.random() * 6) + 5;
    const r = await pool.query(
      `UPDATE users SET spins = spins - 7, balance = balance + $2, last_claim = NOW()
       WHERE user_id = $1 AND spins >= 7 AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours')
       RETURNING balance, spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`,
      [uid, reward]
    );
    if (!r.rows.length) return res.json({ ok: false, error: "Потрібно 7 прокрутів або ще не час" });
    let rem = r.rows[0].remaining ? Math.ceil(Number(r.rows[0].remaining)) : 0; if (rem < 0) rem = 0;
    res.json({ ok: true, reward, balance: r.rows[0].balance, spins: r.rows[0].spins, remaining: rem });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/leaderboard", async (req, res) => {
  try {
    await checkWeeklyReset();
    const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE COALESCE(weekly_spins,0) > 0 ORDER BY weekly_spins DESC LIMIT 10");
    const st = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    const ws = st.rows[0] ? new Date(st.rows[0].week_start) : new Date();
    const rem = Math.max(0, Math.floor((new Date(ws.getTime() + WEEK_MS) - new Date()) / 1000));
    const p = await pool.query("SELECT COUNT(*) as c FROM users WHERE COALESCE(weekly_spins,0) > 0");
    res.json({ ok: true, leaderboard: top.rows.map((r, i) => ({ rank: i+1, name: r.first_name || ("User_"+String(r.user_id).slice(-4)), spins: r.weekly_spins })), remaining: rem, minParticipants: MIN_PARTICIPANTS, participants: Number(p.rows[0].c) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/referral/:userId", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    if (!botUsername && bot) { try { const me = await bot.getMe(); botUsername = me.username; } catch(e){} }
    const link = botUsername ? `https://t.me/${botUsername}?start=ref_${uid}` : null;
    const p = await pool.query("SELECT COUNT(*) as c FROM users WHERE referred_by = $1 AND referral_paid = TRUE", [uid]);
    const pe = await pool.query("SELECT COUNT(*) as c FROM users WHERE referred_by = $1 AND referral_paid = FALSE", [uid]);
    res.json({ ok: true, link, paidReferrals: Number(p.rows[0].c), pendingReferrals: Number(pe.rows[0].c), totalEarned: Number(p.rows[0].c) * 10 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/create-invoice", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const amt = Number(req.body.amount);
    if (!amt || amt < 1) return res.json({ ok: false, error: "Invalid" });
    let bp = 0, pid = null;
    const pc = req.body.promoCode;
    if (pc) {
      const clean = String(pc).trim().toUpperCase();
      const pr = await pool.query("SELECT * FROM deposit_promos WHERE code = $1 AND is_active = TRUE AND valid_until > NOW()", [clean]);
      if (!pr.rows.length) return res.json({ ok: false, error: "Невірний промокод" });
      const pr2 = pr.rows[0];
      const used = await pool.query("SELECT 1 FROM deposit_promo_uses WHERE code_id = $1 AND user_id = $2", [pr2.id, Number(au.id)]);
      if (used.rows.length) return res.json({ ok: false, error: "Вже використано" });
      bp = pr2.bonus_percent; pid = pr2.id;
    }
    const payload = { userId: Number(au.id), amount: amt };
    if (pid) { payload.promoId = pid; payload.bonusPercent = bp; }
    const link = await bot.createInvoiceLink("Поповнення зірок", bp > 0 ? `+${bp}% бонус` : "Поповнення", JSON.stringify(payload), "", "XTR", [{ label: "Зірки", amount: amt }]);
    res.json({ ok: true, link, bonusPercent: bp });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
