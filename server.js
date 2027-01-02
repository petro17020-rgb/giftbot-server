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

const SPIN_GIFT_COST = 40;
const SPIN_STAR_COST = 30;

const DAILY_LOSS_LIMIT = 1000;
const PREMIUM_PRICE = 200;
const PREMIUM_BONUS = 50;
const DAILY_BONUS = 10;
const PREMIUM_BONUS_MULT = 1.1;
const ADMIN_INFINITE = 999999;
const PLINKO_MIN_BET = 10;

const RAFFLE_TICKET_PRICE = 10;
const RAFFLE_MAX_TICKETS = 30;
const RAFFLE_PRIZE_EMOJI = "🧸";
const RAFFLE_PRIZE_NAME = "🎄 Новорічний ведмідь з мішком";
const RAFFLE_PRIZE_COST = 50;

function isAdmin(uid) { return Number(uid) === ADMIN_ID; }

// Рулетка подарунків — 11 подарунків, ціни 1-в-1 з каталогом Telegram
const SPIN_GIFTS = [
  { type: "gift", category: "heart",     emoji: "💝", label: "Серце",      chance: 45,  price: 15  },
  { type: "gift", category: "giftbox",   emoji: "🎁", label: "Подарунок",  chance: 12,  price: 25  },
  { type: "gift", category: "rose",      emoji: "🌹", label: "Роза",       chance: 15,  price: 25  },
  { type: "gift", category: "cake",      emoji: "🎂", label: "Торт",       chance: 3,   price: 50  },
  { type: "gift", category: "bouquet",   emoji: "💐", label: "Букет",      chance: 4,   price: 50  },
  { type: "gift", category: "rocket",    emoji: "🚀", label: "Ракета",     chance: 4,   price: 50  },
  { type: "gift", category: "champagne", emoji: "🍾", label: "Шампанське", chance: 4,   price: 50  },
  { type: "gift", category: "bear",      emoji: "🧸", label: "Ведмідь",    chance: 5,   price: 50  },
  { type: "gift", category: "cup",       emoji: "🏆", label: "Кубок",      chance: 2.5, price: 100 },
  { type: "gift", category: "diamond",   emoji: "💎", label: "Алмаз",      chance: 2.5, price: 100 },
  { type: "gift", category: "ring",      emoji: "💍", label: "Кільце",     chance: 3,   price: 100 }
];

const SPIN_STARS = [
  { emoji: "⭐", label: "10",  chance: 45, price: 10 },
  { emoji: "⭐", label: "15",  chance: 25, price: 15 },
  { emoji: "⭐", label: "25",  chance: 22, price: 25 },
  { emoji: "⭐", label: "50",  chance: 6,  price: 50 },
  { emoji: "⭐", label: "100", chance: 2,  price: 100 }
];

const PLINKO_SLOTS = [
  { mult: 5, chance: 1 }, { mult: 2, chance: 4 }, { mult: 1.2, chance: 15 },
  { mult: 0.5, chance: 30 }, { mult: 0.5, chance: 30 }, { mult: 1.2, chance: 15 },
  { mult: 2, chance: 4 }, { mult: 5, chance: 1 }
];

let pool = null, bot = null, botUsername = null;

async function notifyAdmin(text) {
  if (!bot || !ADMIN_ID) return;
  try { await bot.sendMessage(ADMIN_ID, text, { parse_mode: "HTML" }); } catch (e) {}
}

if (DATABASE_URL) pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
else console.error("DATABASE_URL missing");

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
    await pool.query(`CREATE TABLE IF NOT EXISTS leaderboard_state (id INTEGER PRIMARY KEY, week_start TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`INSERT INTO leaderboard_state (id, week_start) VALUES (1, NOW()) ON CONFLICT (id) DO NOTHING`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mines_games (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, bet INTEGER NOT NULL, mines_count INTEGER NOT NULL, field TEXT NOT NULL, opened_cells TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS game_history (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, game TEXT NOT NULL, bet INTEGER NOT NULL, win INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promos (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, bonus_percent INTEGER NOT NULL, period_key TEXT NOT NULL, valid_until TIMESTAMPTZ NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS deposit_promo_uses (id SERIAL PRIMARY KEY, code_id INTEGER NOT NULL REFERENCES deposit_promos(id), user_id BIGINT NOT NULL, used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(code_id, user_id))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS raffles (id SERIAL PRIMARY KEY, prize_name TEXT NOT NULL, prize_emoji TEXT NOT NULL, prize_cost INTEGER NOT NULL, ticket_price INTEGER NOT NULL, max_tickets INTEGER NOT NULL, tickets_sold INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', winner_id BIGINT, winner_name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS raffle_tickets (id SERIAL PRIMARY KEY, raffle_id INTEGER NOT NULL REFERENCES raffles(id), user_id BIGINT NOT NULL, bought_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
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

// ─── УНІВЕРСАЛЬНА ВІДПРАВКА РЕАЛЬНИХ ПОДАРУНКІВ ─────────────────────────────

const GIFT_MATCH = {
  heart:     ["💝", "💗", "❤️", "💖", "💘", "💕"],
  giftbox:   ["🎁", "🎀"],
  rose:      ["🌹", "🌷", "🥀"],
  cake:      ["🎂", "🍰", "🧁"],
  bouquet:   ["💐", "🏵️"],
  rocket:    ["🚀"],
  champagne: ["🍾", "🥂"],
  bear:      ["🧸", "🐻", "🐻‍❄️", "🎅", "🎄"],
  cup:       ["🏆", "🥇"],
  diamond:   ["💎", "💠"],
  ring:      ["💍"]
};

let giftCache = { ts: 0, gifts: [] };

async function getAvailableGiftsCached() {
  if (Date.now() - giftCache.ts < 60_000 && giftCache.gifts.length) return giftCache.gifts;
  const data = await bot._request("getAvailableGifts", {});
  giftCache = { ts: Date.now(), gifts: data.gifts || [] };
  return giftCache.gifts;
}

function findExactGift(category, price) {
  const aliases = GIFT_MATCH[category] || [];
  const gifts = giftCache.gifts.filter(g =>
    g.sticker &&
    Number(g.star_count) === Number(price) &&
    Number(g.star_count) <= 100
  );
  // 1) точна ціна + правильний емодзі
  let hit = gifts.find(g => aliases.includes(g.sticker.emoji));
  if (hit) return hit;
  // 2) якщо каталог віддає лише один подарунок за цією ціною — беремо його
  if (gifts.length === 1) return gifts[0];
  return null;
}

async function trySendRealGift(uid, category, price, caption) {
  if (!bot) return { ok: false, error: "Bot not ready" };
  try {
    await getAvailableGiftsCached();
    const gift = findExactGift(category, price);
    if (!gift) return { ok: false, error: "no_gift_" + category + "_" + price };

    const balance = await bot._request("getMyStarBalance", {});
    if (balance.amount < gift.star_count) {
      return { ok: false, error: "not_enough_bot_stars", botBalance: balance.amount };
    }

    await bot._request("sendGift", {
      user_id: uid,
      gift_id: gift.id,
      text: caption || "🎄 Твій подарунок із рулетки Rodon!"
    });

    return { ok: true, gift: { id: gift.id, emoji: gift.sticker.emoji, stars: gift.star_count } };
  } catch (e) {
    console.error("sendRealGift:", e.message);
    return { ok: false, error: e.message };
  }
}

async function checkUserEligibilityForRaffle(uid) {
  try {
    if (!bot) return { ok: false, error: "Bot not ready" };
    const member = await bot.getChatMember(CHANNEL_USERNAME, Number(uid));
    const okStatus = ["member", "administrator", "creator"].includes(member.status) || (member.status === "restricted" && member.is_member);
    if (!okStatus) return { ok: false, error: "Спочатку підпишись на канал " + CHANNEL_USERNAME, needSubscribe: true };
    const ur = await pool.query("SELECT spins FROM users WHERE user_id = $1", [Number(uid)]);
    if ((ur.rows[0]?.spins || 0) < 1) return { ok: false, error: "Зроби хоч 1 прокрут рулетки" };
    return { ok: true };
  } catch (e) { return { ok: false, error: "Не вдалося перевірити підписку" }; }
}

async function ensureActiveRaffle() {
  if (!pool) return;
  try {
    const r = await pool.query("SELECT * FROM raffles WHERE status = 'active' ORDER BY id DESC LIMIT 1");
    if (r.rows.length === 0) {
      await pool.query(
        "INSERT INTO raffles (prize_name, prize_emoji, prize_cost, ticket_price, max_tickets) VALUES ($1,$2,$3,$4,$5)",
        [RAFFLE_PRIZE_NAME, RAFFLE_PRIZE_EMOJI, RAFFLE_PRIZE_COST, RAFFLE_TICKET_PRICE, RAFFLE_MAX_TICKETS]
      );
    } else {
      const cur = r.rows[0];
      const needsReset =
        Number(cur.ticket_price) !== RAFFLE_TICKET_PRICE ||
        Number(cur.prize_cost) !== RAFFLE_PRIZE_COST ||
        cur.prize_name !== RAFFLE_PRIZE_NAME;

      if (needsReset) {
        await pool.query("DELETE FROM raffle_tickets WHERE raffle_id = $1", [cur.id]);
        await pool.query(
          "UPDATE raffles SET prize_name=$1, prize_emoji=$2, prize_cost=$3, ticket_price=$4, max_tickets=$5, tickets_sold=0 WHERE id=$6",
          [RAFFLE_PRIZE_NAME, RAFFLE_PRIZE_EMOJI, RAFFLE_PRIZE_COST, RAFFLE_TICKET_PRICE, RAFFLE_MAX_TICKETS, cur.id]
        );
      } else {
        await pool.query(
          "UPDATE raffles SET prize_name=$1, prize_emoji=$2, max_tickets=$3 WHERE id=$4",
          [RAFFLE_PRIZE_NAME, RAFFLE_PRIZE_EMOJI, RAFFLE_MAX_TICKETS, cur.id]
        );
      }
    }
  } catch (e) { console.error("ensureActiveRaffle:", e.message); }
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

    const sendRes = await trySendRealGift(winnerId, "bear", RAFFLE_PRIZE_COST, "🎉 Ви виграли " + rf.prize_name + "! Вітаємо!");
    const sent = sendRes.ok;

    await pool.query("UPDATE raffles SET status = 'finished', winner_id = $1, winner_name = $2, finished_at = NOW() WHERE id = $3", [winnerId, winnerName, raffleId]);

    const announce = `🎉 <b>Розіграш завершено!</b>\n\n🏆 Переможець: <b>${winnerName}</b>\n🎁 Приз: <b>${rf.prize_name}</b>\n\n${sent ? "✅ Подарунок уже в чаті переможця!" : "⏳ Подарунок надійде найближчим часом."}\n\n🎄 Новий розіграш уже стартував!`;
    try { await bot.sendMessage(CHANNEL_USERNAME, announce, { parse_mode: "HTML" }); } catch (e) {}
    try { await bot.sendMessage(winnerId, `🎉 Вітаємо! Ви виграли ${rf.prize_name}!\n${sent ? "Подарунок уже в твоєму чаті!" : "Очікуй — подарунок надійде скоро."}`); } catch (e) {}
    await notifyAdmin(`🎅 <b>Розіграш завершено</b>\n🏆 ${winnerName} (<code>${winnerId}</code>)\n🎁 ${rf.prize_name}\n${sent ? "✅ Відправлено" : "⚠️ Не відправлено (" + sendRes.error + "). Поповни бота!"}`);
    await ensureActiveRaffle();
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
      let sum = `🏆 <b>Тижневий лідерборд</b>\n`;
      for (let i = 0; i < top.rows.length; i++) {
        const r = top.rows[i];
        await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [rw[i], r.user_id]);
        sum += `\n${i===0?"🥇":i===1?"🥈":"🥉"} ${r.first_name || "ID "+r.user_id} — +${rw[i]}⭐️`;
        if (bot) try { await bot.sendMessage(r.user_id, `🏆 Ти зайняв ${i+1} місце! +${rw[i]} ⭐️`); } catch(e) {}
      }
      await notifyAdmin(sum);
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
      setTimeout(ensureActiveRaffle, 6000);
    } catch (e) {}
  })();

  bot.on("successful_payment", async (msg) => {
    try {
      const pl = JSON.parse(msg.successful_payment.invoice_payload);
      const uid = Number(pl.userId);
      const payer = msg.from || {};
      const pn = payer.username ? "@"+payer.username : (payer.first_name || "Гравець");

      let parts = [];

      if (pl.type === "premium") {
        const until = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1,0,0,0) ON CONFLICT (user_id) DO NOTHING", [uid]);
        await pool.query("UPDATE users SET premium_until = GREATEST(COALESCE(premium_until, NOW()), NOW()) + interval '30 days', balance = balance + $2 WHERE user_id = $1", [uid, PREMIUM_BONUS]);
        parts.push(`👑 Premium на 30 днів\n🎁 +${PREMIUM_BONUS} ⭐️\n📅 До: ${until.toLocaleDateString("uk-UA")}`);
        await notifyAdmin(`👑 <b>Premium куплено</b>\n👤 ${pn} (<code>${uid}</code>)\n💰 ${PREMIUM_PRICE} ⭐️`);
        try { await bot.sendMessage(uid, parts.join("\n\n")); } catch (e) {}
        return;
      }

      const amt = Number(pl.amount || 0);
      const bp = Number(pl.bonusPercent || 0);
      const bonus = bp > 0 ? Math.round(amt * bp / 100) : 0;
      const total = amt + bonus;
      await addStars(uid, total);
      if (pl.promoId) await pool.query("INSERT INTO deposit_promo_uses (code_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [Number(pl.promoId), uid]);

      parts.push(`✅ Оплата успішна!\n💳 Сплачено: ${amt} ⭐️`);
      if (bonus > 0) parts.push(`🎁 Бонус: +${bonus} ⭐️ (+${bp}%)`);
      parts.push(`💰 Нараховано: ${total} ⭐️`);

      try { await bot.sendMessage(uid, parts.join("\n")); } catch (e) {}

      let adminTxt = `💳 <b>Поповнення</b>\n👤 ${pn} (<code>${uid}</code>)\n💰 ${amt} ⭐️`;
      if (bonus > 0) adminTxt += `\n🎟️ +${bp}% → +${bonus} ⭐️`;
      adminTxt += `\n📊 Всього: ${total} ⭐️`;
      await notifyAdmin(adminTxt);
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
    const r = await pool.query("SELECT balance, spins, age_confirmed, premium_until, EXTRACT(EPOCH FROM (daily_claimed_at + interval '24 hours' - NOW())) AS daily_remaining FROM users WHERE user_id = $1", [uid]);
    const row = r.rows[0] || {};
    const admin = isAdmin(uid);
    const isPrem = admin || (row.premium_until && new Date(row.premium_until) > new Date());
    let premiumMs = null;
    if (isPrem && row.premium_until) premiumMs = new Date(row.premium_until).getTime() - Date.now();
    if (admin) premiumMs = 100 * 365 * 86400000;
    res.json({ ok: true, balance: admin ? ADMIN_INFINITE : (row.balance || 0), spins: row.spins || 0, ageConfirmed: !!row.age_confirmed, isPremium: isPrem, premiumMs, premiumUntil: row.premium_until || null, dailyRemaining: admin ? 0 : Math.max(0, Math.ceil(Number(row.daily_remaining || 0))), isAdmin: admin });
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
    const r = await pool.query(`UPDATE users SET balance = balance + $2, daily_claimed_at = NOW() WHERE user_id = $1 AND (daily_claimed_at IS NULL OR daily_claimed_at <= NOW() - interval '24 hours') RETURNING balance`, [uid, reward]);
    if (!r.rows.length) return res.json({ ok: false, error: "Бонус вже отримано" });
    res.json({ ok: true, reward, balance: r.rows[0].balance, isPremium: prem });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

function rollByChance(list) {
  const total = list.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * total, acc = 0;
  for (const p of list) { acc += p.chance; if (r <= acc) return p; }
  return list[0];
}

// Roulette 1 — РЕАЛЬНІ ПОДАРУНКИ (40⭐)
app.post("/spin", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1,$2,0,0,0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [uid, au.first_name || "Гравець"]);
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, SPIN_GIFT_COST); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, SPIN_GIFT_COST); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollByChance(SPIN_GIFTS);
    let resultType = "stars_fallback";
    let giftSent = false;
    let giftError = null;
    let fallbackStars = 0;

    if (prize.type === "gift") {
      const sendRes = await trySendRealGift(uid, prize.category, prize.price, `🎁 Твій ${prize.label} із рулетки!`);
      if (sendRes.ok) {
        giftSent = true;
        resultType = "gift";
      } else {
        giftError = sendRes.error;
        fallbackStars = prize.price;
        await addStars(uid, fallbackStars);
        resultType = "stars_fallback";
      }
    } else {
      await addStars(uid, prize.price);
      resultType = "stars";
    }

    await pool.query("UPDATE users SET spins = spins + 1, weekly_spins = COALESCE(weekly_spins,0) + 1 WHERE user_id = $1", [uid]);

    const refR = await pool.query("SELECT referred_by, referral_paid FROM users WHERE user_id = $1", [uid]);
    const row = refR.rows[0];
    if (row && row.referred_by && !row.referral_paid) {
      await addStars(row.referred_by, 10);
      await pool.query("UPDATE users SET referral_paid = TRUE WHERE user_id = $1", [uid]);
      try { await bot.sendMessage(row.referred_by, "🎉 Друг зробив перший прокрут! +10 ⭐️"); } catch(e){}
    }

    if (resultType === "stars_fallback" && fallbackStars < SPIN_GIFT_COST) {
      await recordLoss(uid, SPIN_GIFT_COST - fallbackStars);
    }

    const fb = await getBalance(uid);
    res.json({ ok: true, balance: fb, win: { emoji: prize.emoji, label: prize.label, price: prize.price }, type: resultType, giftSent, giftError });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// Roulette 2 — зірки (30⭐) — БЕЗ ЗМІН
app.post("/spin-stars", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    await pool.query("INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1,$2,0,0,0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)", [uid, au.first_name || "Гравець"]);
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, SPIN_STAR_COST); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, SPIN_STAR_COST); if (nb === null) return res.json({ ok: false, error: "Недостатньо ⭐️" });

    const prize = rollByChance(SPIN_STARS);
    await addStars(uid, prize.price);
    await pool.query("UPDATE users SET spins = spins + 1, weekly_spins = COALESCE(weekly_spins,0) + 1 WHERE user_id = $1", [uid]);

    if (prize.price < SPIN_STAR_COST) await recordLoss(uid, SPIN_STAR_COST - prize.price);
    const fb = await getBalance(uid);
    res.json({ ok: true, balance: fb, win: prize });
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
    res.json({ ok: true, slotIndex: slotIdx, mult, win, balance: await getBalance(uid) });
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

app.get("/raffles", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    await ensureActiveRaffle();
    const r = await pool.query("SELECT * FROM raffles WHERE status = 'active' ORDER BY id DESC LIMIT 1");
    const raffle = r.rows[0];
    if (!raffle) return res.json({ ok: true, raffle: null, lastWinners: [] });
    const userTickets = await pool.query("SELECT COUNT(*) as c FROM raffle_tickets WHERE raffle_id = $1 AND user_id = $2", [raffle.id, Number(au.id)]);
    const top = await pool.query("SELECT rt.user_id, u.first_name, COUNT(*) as c FROM raffle_tickets rt LEFT JOIN users u ON u.user_id = rt.user_id WHERE rt.raffle_id = $1 GROUP BY rt.user_id, u.first_name ORDER BY c DESC LIMIT 3", [raffle.id]);
    const lastR = await pool.query("SELECT prize_name, prize_emoji, winner_name, finished_at FROM raffles WHERE status = 'finished' ORDER BY id DESC LIMIT 5");
    res.json({
      ok: true,
      raffle: {
        id: raffle.id, prize_name: raffle.prize_name, prize_emoji: raffle.prize_emoji,
        ticket_price: raffle.ticket_price, max_tickets: raffle.max_tickets,
        tickets_sold: raffle.tickets_sold, user_tickets: Number(userTickets.rows[0].c),
        top: top.rows.map(t => ({ name: t.first_name || "User", count: Number(t.c) }))
      },
      lastWinners: lastR.rows
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/raffle-buy", async (req, res) => {
  try {
    const au = requireAuth(req, res); if (!au) return;
    const uid = Number(au.id);
    const elig = await checkUserEligibilityForRaffle(uid);
    if (!elig.ok) return res.json({ ok: false, error: elig.error, needSubscribe: !!elig.needSubscribe });
    await ensureActiveRaffle();
    const rR = await pool.query("SELECT * FROM raffles WHERE status = 'active' ORDER BY id DESC LIMIT 1");
    if (!rR.rows.length) return res.json({ ok: false, error: "Немає активного розіграшу" });
    const raffle = rR.rows[0];
    if (raffle.tickets_sold >= raffle.max_tickets) return res.json({ ok: false, error: "Усі квитки продані" });
    const age = await pool.query("SELECT age_confirmed FROM users WHERE user_id = $1", [uid]);
    if (!age.rows[0]?.age_confirmed) return res.json({ ok: false, error: "Підтверди 18+", needAge: true });
    const lim = await checkDailyLoss(uid, raffle.ticket_price); if (!lim.ok) return res.json({ ok: false, error: lim.error });
    const nb = await deductStars(uid, raffle.ticket_price);
    if (nb === null) return res.json({ ok: false, error: `Недостатньо ⭐️ (треба ${raffle.ticket_price})` });
    await pool.query("INSERT INTO raffle_tickets (raffle_id, user_id) VALUES ($1, $2)", [raffle.id, uid]);
    const upd = await pool.query("UPDATE raffles SET tickets_sold = tickets_sold + 1 WHERE id = $1 RETURNING tickets_sold, max_tickets", [raffle.id]);
    if (upd.rows[0].tickets_sold >= upd.rows[0].max_tickets) {
      await drawRaffleWinner(raffle.id);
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
    const r = await pool.query(`UPDATE users SET spins = spins - 7, balance = balance + $2, last_claim = NOW() WHERE user_id = $1 AND spins >= 7 AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours') RETURNING balance, spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`, [uid, reward]);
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
