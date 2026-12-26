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
const PROMO_REWARD = 15;
const PROMO_MAX_ACTIVATIONS = 3;
const PROMO_HOUR_KYIV = 12;
const SPIN_COST = 40;

let pool = null;
let bot = null;
let botUsername = null;

if (DATABASE_URL) {
  pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
} else {
  console.error("DATABASE_URL is missing");
}

// --- ПЕРЕВІРКА INITDATA ВІД TELEGRAM ---
function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    if (!hash) return null;
    urlParams.delete("hash");
    const dataCheckString = Array.from(urlParams.entries())
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    if (calculatedHash !== hash) return null;
    const authDate = Number(urlParams.get("auth_date") || 0);
    if (Date.now() / 1000 - authDate > 86400) return null;
    const user = JSON.parse(urlParams.get("user") || "{}");
    if (!user.id) return null;
    return user;
  } catch (e) {
    return null;
  }
}

function getAuthUser(req) {
  const raw = (req.body && req.body.initData) || req.query.initData || "";
  return verifyInitData(raw);
}

function requireAuth(req, res) {
  const user = getAuthUser(req);
  if (!user) {
    res.status(401).json({ ok: false, error: "Відкрийте через Telegram (невалідний initData)" });
    return null;
  }
  return user;
}

function getKyivParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  });
  const parts = {};
  fmt.formatToParts(d).forEach(p => { if (p.type !== "literal") parts[p.type] = p.value; });
  return parts;
}

function getKyivDateString(d = new Date()) {
  const p = getKyivParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        user_id BIGINT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0,
        spins INTEGER NOT NULL DEFAULT 0,
        last_claim TIMESTAMPTZ
      )
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spins INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_claim TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by BIGINT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_paid BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_spins INTEGER DEFAULT 0`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS leaderboard_state (
        id INTEGER PRIMARY KEY,
        week_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`INSERT INTO leaderboard_state (id, week_start) VALUES (1, NOW()) ON CONFLICT (id) DO NOTHING`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS promo_codes (
        id SERIAL PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        reward INTEGER NOT NULL DEFAULT 15,
        max_activations INTEGER NOT NULL DEFAULT 3,
        used_count INTEGER NOT NULL DEFAULT 0,
        valid_date TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS promo_activations (
        id SERIAL PRIMARY KEY,
        code_id INTEGER NOT NULL REFERENCES promo_codes(id),
        user_id BIGINT NOT NULL,
        activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(code_id, user_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prizes_won (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        emoji TEXT NOT NULL,
        label TEXT NOT NULL,
        price INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log("DB ready");
  } catch (e) {
    console.error("DB init error:", e.message);
  }
}
initDb();

async function getBalance(userId) {
  if (!pool) return 0;
  const res = await pool.query("SELECT balance FROM users WHERE user_id = $1", [Number(userId)]);
  return res.rows[0] ? res.rows[0].balance : 0;
}

async function checkWeeklyReset() {
  if (!pool) return;
  try {
    const state = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    if (state.rows.length === 0) return;
    const weekStart = new Date(state.rows[0].week_start);
    const now = new Date();
    if (now.getTime() - weekStart.getTime() < WEEK_MS) return;

    const cntRes = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE COALESCE(weekly_spins, 0) > 0");
    const count = Number(cntRes.rows[0].cnt);

    if (count >= MIN_PARTICIPANTS) {
      const top = await pool.query(
        "SELECT user_id, weekly_spins FROM users WHERE COALESCE(weekly_spins, 0) > 0 ORDER BY weekly_spins DESC LIMIT 3"
      );
      const rewards = [30, 20, 15];
      for (let i = 0; i < top.rows.length; i++) {
        await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [rewards[i], top.rows[i].user_id]);
        if (bot) {
          try {
            await bot.sendMessage(
              top.rows[i].user_id,
              `🏆 Ти зайняв ${i + 1} місце в тижневому лідерборді Rodon!\nНагорода: +${rewards[i]} ⭐️`
            );
          } catch (e) {}
        }
      }
    }
    await pool.query("UPDATE users SET weekly_spins = 0");
    await pool.query("UPDATE leaderboard_state SET week_start = NOW() WHERE id = 1");
  } catch (e) {
    console.error("Weekly reset error:", e.message);
  }
}
setInterval(checkWeeklyReset, 60 * 60 * 1000);

// --- ЩОДЕННИЙ ПРОМОКОД ---
function generatePromoCode(dateStr) {
  const d = dateStr.slice(8, 10) + dateStr.slice(5, 7);
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = chars[Math.floor(Math.random() * chars.length)] + chars[Math.floor(Math.random() * chars.length)];
  return `RODON${d}${rnd}`;
}

async function generateTodayPromo(forcePost) {
  if (!pool) return { ok: false, error: "DB missing" };
  try {
    const now = new Date();
    const parts = getKyivParts(now);
    const hour = Number(parts.hour);
    if (!forcePost && hour < PROMO_HOUR_KYIV) return { ok: false, skipped: true, error: "Ще не 12:00 за Києвом" };

    const dateStr = getKyivDateString(now);
    if (forcePost) {
      await pool.query("DELETE FROM promo_activations WHERE code_id IN (SELECT id FROM promo_codes WHERE valid_date = $1)", [dateStr]);
      await pool.query("DELETE FROM promo_codes WHERE valid_date = $1", [dateStr]);
    } else {
      const existing = await pool.query("SELECT * FROM promo_codes WHERE valid_date = $1", [dateStr]);
      if (existing.rows.length > 0) return { ok: true, already: true, code: existing.rows[0].code };
    }

    const code = generatePromoCode(dateStr);
    await pool.query(
      `INSERT INTO promo_codes (code, reward, max_activations, valid_date, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + interval '24 hours')`,
      [code, PROMO_REWARD, PROMO_MAX_ACTIVATIONS, dateStr]
    );

    if (bot) {
      const text =
        `🎟️ Промокод дня: \`${code}\`\n` +
        `🎁 Нагорода: ${PROMO_REWARD} ⭐️\n` +
        `⚡️ Тільки перші ${PROMO_MAX_ACTIVATIONS} активації!\n` +
        `👉 Активувати в боті: @${botUsername || "random_start_bot"}`;
      const opts = { parse_mode: "Markdown" };
      if (botUsername) {
        opts.reply_markup = {
          inline_keyboard: [[{ text: "🎰 Відкрити гру", url: `https://t.me/${botUsername}?start=promo` }]]
        };
      }
      await bot.sendMessage(CHANNEL_USERNAME, text, opts);
      console.log("Promo posted:", code, "to", CHANNEL_USERNAME);
      return { ok: true, code };
    }
    return { ok: false, error: "bot not initialized" };
  } catch (e) {
    console.error("Promo generate error:", e.message);
    return { ok: false, error: e.message };
  }
}
setInterval(() => generateTodayPromo(false), 60 * 1000);

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling error:", err.message));

  (async () => {
    try {
      const me = await bot.getMe();
      botUsername = me.username;
      console.log("Bot username:", botUsername);
      setTimeout(() => generateTodayPromo(false), 5000);
    } catch (e) {
      console.error("getMe error:", e.message);
    }
  })();

  bot.on("successful_payment", async (msg) => {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      const uid = Number(payload.userId);
      const amt = Number(payload.amount);
      await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
      await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [amt, uid]);
      console.log("Payment success:", uid, amt);
    } catch (e) {
      console.error("Payment error:", e.message);
    }
  });

  bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const userId = msg.from.id;
    const firstName = msg.from.first_name || "Гравець";
    const payload = (match && match[1] ? match[1] : "").trim();
    try {
      const existing = await pool.query("SELECT user_id, referred_by, spins FROM users WHERE user_id = $1", [userId]);
      if (existing.rows.length === 0) {
        let referredBy = null;
        if (payload.startsWith("ref_")) {
          const refId = Number(payload.replace("ref_", ""));
          if (refId && refId !== userId) referredBy = refId;
        }
        await pool.query(
          "INSERT INTO users (user_id, first_name, balance, spins, weekly_spins, referred_by) VALUES ($1, $2, 0, 0, 0, $3)",
          [userId, firstName, referredBy]
        );
      } else {
        const row = existing.rows[0];
        if (!row.referred_by && (row.spins || 0) === 0 && payload.startsWith("ref_")) {
          const refId = Number(payload.replace("ref_", ""));
          if (refId && refId !== userId) {
            await pool.query("UPDATE users SET referred_by = $1 WHERE user_id = $2", [refId, userId]);
          }
        }
        await pool.query("UPDATE users SET first_name = $1 WHERE user_id = $2", [firstName, userId]);
      }
    } catch (e) {
      console.error("Start register error:", e.message);
    }

    if (msg.from.id === ADMIN_ID) {
      try {
        const result = await bot._request("getMyStarBalance", {});
        bot.sendMessage(msg.chat.id, `👋 Привіт, адмін! Баланс бота: ⭐️ ${result.amount} Stars`);
      } catch (err) {
        bot.sendMessage(msg.chat.id, "Не вдалося отримати баланс: " + err.message);
      }
    } else {
      bot.sendMessage(msg.chat.id, "👋 Привіт! Натисни кнопку «Open» знизу, щоб відкрити гру 🎰");
    }
  });

  bot.onText(/\/stars/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    try {
      const result = await bot._request("getMyStarBalance", {});
      bot.sendMessage(msg.chat.id, "⭐️ Баланс бота: " + result.amount + " Stars");
    } catch (err) {
      bot.sendMessage(msg.chat.id, "Помилка: " + err.message);
    }
  });

  bot.onText(/\/newpromo/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    const res = await generateTodayPromo(true);
    if (res.ok) {
      bot.sendMessage(msg.chat.id, `✅ Промокод опубліковано в @rodon_official:\n\`${res.code}\``, { parse_mode: "Markdown" });
    } else {
      bot.sendMessage(msg.chat.id, `❌ Не вдалося опублікувати промокод: ${res.error || "невідомо"}`);
    }
  });
}

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));

app.get("/available-gifts", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const data = await bot._request("getAvailableGifts", {});
    res.json({ ok: true, data });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- СЕРВЕРНА РУЛЕТКА ---
const SPIN_PRIZES = [
  { emoji: "💗", label: "Серце", chance: 50, price: 15, color: "#ff66b3" },
  { emoji: "🌹", label: "Роза", chance: 40, price: 25, color: "#ff4d4d" },
  { emoji: "🎂", label: "Торт", chance: 3, price: 50, color: "#ffcc00" },
  { emoji: "💐", label: "Букет", chance: 2, price: 50, color: "#ff9966" },
  { emoji: "🚀", label: "Ракета", chance: 2, price: 50, color: "#4da6ff" },
  { emoji: "🏆", label: "Кубок", chance: 1, price: 100, color: "#ffd700" },
  { emoji: "💎", label: "Алмаз", chance: 1, price: 100, color: "#66ffff" },
  { emoji: "💍", label: "Кільце", chance: 1, price: 100, color: "#ff66ff" }
];

function rollServerPrize() {
  const total = SPIN_PRIZES.reduce((s, p) => s + p.chance, 0);
  let r = Math.random() * total;
  let acc = 0;
  for (const p of SPIN_PRIZES) {
    acc += p.chance;
    if (r <= acc) return p;
  }
  return SPIN_PRIZES[0];
}

app.post("/spin", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    const firstName = authUser.first_name || "Гравець";

    await pool.query(
      "INSERT INTO users (user_id, first_name, balance, spins, weekly_spins) VALUES ($1, $2, 0, 0, 0) ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)",
      [uid, firstName]
    );

    const upd = await pool.query(
      `UPDATE users
       SET balance = balance - $2,
           spins = spins + 1,
           weekly_spins = COALESCE(weekly_spins, 0) + 1
       WHERE user_id = $1 AND balance >= $2
       RETURNING balance, spins, weekly_spins, referred_by, referral_paid`,
      [uid, SPIN_COST]
    );

    if (upd.rows.length === 0) {
      return res.json({ ok: false, error: "Недостатньо зірок на балансі" });
    }

    const row = upd.rows[0];

    // Реферальний бонус за перший прокрут
    if (row.referred_by && !row.referral_paid) {
      await pool.query("UPDATE users SET balance = balance + 10 WHERE user_id = $1", [row.referred_by]);
      await pool.query("UPDATE users SET referral_paid = TRUE WHERE user_id = $1", [uid]);
      if (bot) {
        try { await bot.sendMessage(row.referred_by, "🎉 Твій друг зробив перший прокрут! Ти отримав +10 ⭐️"); } catch (e) {}
      }
    }

    const prize = rollServerPrize();
    const ins = await pool.query(
      "INSERT INTO prizes_won (user_id, emoji, label, price) VALUES ($1, $2, $3, $4) RETURNING id",
      [uid, prize.emoji, prize.label, prize.price]
    );

    res.json({
      ok: true,
      balance: row.balance,
      win: {
        id: ins.rows[0].id,
        emoji: prize.emoji,
        label: prize.label,
        price: prize.price,
        color: prize.color
      }
    });
  } catch (err) {
    console.error("spin error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

app.post("/send-gift", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const uid = Number(authUser.id);
    const { winId, text } = req.body;
    if (!winId) return res.json({ ok: false, error: "Missing winId" });

    const winRes = await pool.query(
      "SELECT * FROM prizes_won WHERE id = $1 AND user_id = $2 AND status = 'pending'",
      [Number(winId), uid]
    );
    if (winRes.rows.length === 0) {
      return res.json({ ok: false, error: "Виграш не знайдено або вже виведено" });
    }
    const prize = winRes.rows[0];

    const giftsData = await bot._request("getAvailableGifts", {});
    const gifts = (giftsData && giftsData.gifts) ? giftsData.gifts : [];
    let g = gifts.find(x => x.sticker && x.sticker.emoji === prize.emoji);
    if (!g && prize.label === "Серце") {
      g = gifts.find(x => x.sticker && (x.sticker.emoji === "💝" || x.sticker.emoji === "💗"));
    }
    if (!g) g = gifts.find(x => x.star_count === prize.price);
    if (!g) return res.json({ ok: false, error: "Не знайдено відповідний подарунок у Telegram" });

    const result = await bot._request("sendGift", {
      user_id: uid,
      gift_id: g.id,
      text: text || "Твій виграш із Rodon! 🎉"
    });

    await pool.query("UPDATE prizes_won SET status = 'withdrawn' WHERE id = $1", [prize.id]);
    res.json({ ok: true, result });
  } catch (err) {
    console.error("sendGift error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

app.post("/create-invoice", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { amount } = req.body;
    const amt = Number(amount);
    if (!amt || amt < 1) return res.json({ ok: false, error: "Invalid params" });
    const link = await bot.createInvoiceLink(
      "Поповнення зірок", "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId: Number(authUser.id), amount: amt }), "", "XTR",
      [{ label: "Зірки", amount: amt }]
    );
    res.json({ ok: true, link });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/balance/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const bal = await getBalance(uid);
    res.json({ ok: true, balance: bal });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/user-info", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const firstName = req.body.firstName || authUser.first_name || null;
    await pool.query(
      `INSERT INTO users (user_id, first_name, balance, spins, weekly_spins)
       VALUES ($1, $2, 0, 0, 0)
       ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)`,
      [Number(authUser.id), firstName]
    );
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// Забороняємо прямий баланс-хак
app.post("/update-balance", (req, res) => {
  res.status(403).json({ ok: false, error: "Заборонено. Використовуйте /spin" });
});

app.get("/referral/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    if (!botUsername && bot) {
      try {
        const me = await bot.getMe();
        botUsername = me.username;
      } catch (e) {}
    }
    const link = botUsername ? `https://t.me/${botUsername}?start=ref_${uid}` : null;
    const paid = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE referred_by = $1 AND referral_paid = TRUE", [uid]);
    const pending = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE referred_by = $1 AND referral_paid = FALSE", [uid]);
    const paidCnt = Number(paid.rows[0].cnt);
    res.json({ ok: true, link, paidReferrals: paidCnt, pendingReferrals: Number(pending.rows[0].cnt), totalEarned: paidCnt * 10 });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/leaderboard", async (req, res) => {
  try {
    await checkWeeklyReset();
    const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE COALESCE(weekly_spins, 0) > 0 ORDER BY weekly_spins DESC LIMIT 10");
    const state = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    const weekStart = state.rows[0] ? new Date(state.rows[0].week_start) : new Date();
    const nextReset = new Date(weekStart.getTime() + WEEK_MS);
    const remaining = Math.max(0, Math.floor((nextReset - new Date()) / 1000));
    const participants = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE COALESCE(weekly_spins, 0) > 0");
    res.json({
      ok: true,
      leaderboard: top.rows.map((r, i) => ({
        rank: i + 1,
        userId: r.user_id,
        name: r.first_name || ("User_" + String(r.user_id).slice(-4)),
        spins: r.weekly_spins || 0
      })),
      remaining,
      minParticipants: MIN_PARTICIPANTS,
      participants: Number(participants.rows[0].cnt)
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/tasks/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    const r = await pool.query(
      `SELECT spins, last_claim, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1`,
      [uid]
    );
    const row = r.rows[0];
    const spins = row ? row.spins : 0;
    let remaining = row && row.remaining ? Math.ceil(Number(row.remaining)) : 0;
    if (remaining < 0) remaining = 0;
    const canClaim = spins >= 7 && remaining === 0;
    res.json({ ok: true, spins, remaining, canClaim });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/claim-task", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    const reward = Math.floor(Math.random() * 6) + 5;
    const r = await pool.query(
      `UPDATE users
       SET spins = spins - 7, balance = balance + $2, last_claim = NOW()
       WHERE user_id = $1
         AND spins >= 7
         AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours')
       RETURNING balance, spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`,
      [uid, reward]
    );
    if (r.rows.length === 0) {
      const info = await pool.query(
        `SELECT spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1`,
        [uid]
      );
      const row = info.rows[0] || { spins: 0, remaining: 0 };
      let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
      if (remaining < 0) remaining = 0;
      return res.json({ ok: false, error: row.spins < 7 ? "Потрібно 7 прокрутів" : "Нагорода ще не готова", spins: row.spins || 0, remaining });
    }
    const row = r.rows[0];
    let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
    if (remaining < 0) remaining = 0;
    res.json({ ok: true, reward, balance: row.balance, spins: row.spins, remaining });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// --- ПРОМОКОДИ ---
app.get("/promo-stats/:userId", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    const dateStr = getKyivDateString();
    const codeRes = await pool.query(
      "SELECT * FROM promo_codes WHERE valid_date = $1 AND is_active = TRUE AND expires_at > NOW() ORDER BY id DESC LIMIT 1",
      [dateStr]
    );
    let codeRow = codeRes.rows[0] || null;
    let usedCount = 0, maxActivations = PROMO_MAX_ACTIVATIONS, remaining = 0, hasActivatedToday = false;
    if (codeRow) {
      usedCount = codeRow.used_count;
      maxActivations = codeRow.max_activations;
      remaining = Math.max(0, maxActivations - usedCount);
      const act = await pool.query("SELECT 1 FROM promo_activations WHERE code_id = $1 AND user_id = $2", [codeRow.id, uid]);
      hasActivatedToday = act.rows.length > 0;
    }
    res.json({
      ok: true,
      hasPromoToday: !!codeRow,
      reward: PROMO_REWARD,
      maxActivations,
      usedCount,
      remaining,
      hasActivatedToday,
      channelUrl: "https://t.me/" + CHANNEL_USERNAME.replace("@", "")
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/activate-promo", async (req, res) => {
  try {
    const authUser = requireAuth(req, res);
    if (!authUser) return;
    const uid = Number(authUser.id);
    const code = req.body.code;
    if (!code) return res.json({ ok: false, error: "Введи код" });
    const cleanCode = String(code).trim().toUpperCase();
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });

    try {
      const member = await bot.getChatMember(CHANNEL_USERNAME, uid);
      const okStatus = ["member", "administrator", "creator"].includes(member.status) || (member.status === "restricted" && member.is_member);
      if (!okStatus) {
        return res.json({
          ok: false, needSubscribe: true,
          channelUrl: "https://t.me/" + CHANNEL_USERNAME.replace("@", ""),
          error: "Спочатку підпишись на канал " + CHANNEL_USERNAME
        });
      }
    } catch (e) {
      return res.json({
        ok: false, needSubscribe: true,
        channelUrl: "https://t.me/" + CHANNEL_USERNAME.replace("@", ""),
        error: "Не вдалося перевірити підписку на канал. Переконайся, що бот адмін @rodon_official."
      });
    }

    const codeRes = await pool.query("SELECT * FROM promo_codes WHERE code = $1 AND is_active = TRUE AND expires_at > NOW()", [cleanCode]);
    if (codeRes.rows.length === 0) return res.json({ ok: false, error: "Невірний або прострочений код" });
    const promo = codeRes.rows[0];

    if (promo.used_count >= promo.max_activations) return res.json({ ok: false, error: "Ліміт активацій вичерпано (3/3)" });

    const already = await pool.query(
      `SELECT 1 FROM promo_activations pa
       JOIN promo_codes pc ON pc.id = pa.code_id
       WHERE pa.user_id = $1 AND pc.valid_date = $2`,
      [uid, promo.valid_date]
    );
    if (already.rows.length > 0) return res.json({ ok: false, error: "Ти вже активував промокод сьогодні" });

    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const upd = await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2 RETURNING balance", [promo.reward, uid]);
    await pool.query("UPDATE promo_codes SET used_count = used_count + 1 WHERE id = $1", [promo.id]);
    await pool.query("INSERT INTO promo_activations (code_id, user_id) VALUES ($1, $2)", [promo.id, uid]);

    res.json({
      ok: true,
      reward: promo.reward,
      balance: upd.rows[0].balance,
      remaining: Math.max(0, promo.max_activations - (promo.used_count + 1))
    });
  } catch (err) {
    console.error("activate-promo error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
