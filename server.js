const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");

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
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PARTICIPANTS = 3;

let pool = null;
let bot = null;
let botUsername = null;

if (DATABASE_URL) {
  pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
} else {
  console.error("DATABASE_URL is missing");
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

async function changeBalance(userId, delta) {
  if (!pool) return 0;
  const res = await pool.query(
    `INSERT INTO users (user_id, balance, spins)
     VALUES ($1, GREATEST(0, $2), CASE WHEN $2 < 0 THEN 1 ELSE 0 END)
     ON CONFLICT (user_id) DO UPDATE
     SET balance = GREATEST(0, users.balance + $2),
         spins = CASE WHEN $2 < 0 THEN users.spins + 1 ELSE users.spins END
     RETURNING balance, spins`,
    [Number(userId), Number(delta)]
  );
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

    const cntRes = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE weekly_spins > 0");
    const count = Number(cntRes.rows[0].cnt);

    if (count >= MIN_PARTICIPANTS) {
      const top = await pool.query(
        "SELECT user_id, weekly_spins FROM users WHERE weekly_spins > 0 ORDER BY weekly_spins DESC LIMIT 3"
      );
      const rewards = [30, 20, 15];
      for (let i = 0; i < top.rows.length; i++) {
        await pool.query("UPDATE users SET balance = balance + $1 WHERE user_id = $2", [rewards[i], top.rows[i].user_id]);
        if (bot) {
          try {
            await bot.sendMessage(
              top.rows[i].user_id,
              `🏆 Ти зайняв ${i + 1} місце в тижневому лідерборді Random Gift!\nНагорода: +${rewards[i]} ⭐️`
            );
          } catch (e) {}
        }
      }
      console.log("Weekly payout done:", top.rows.map((r, i) => `${r.user_id}:+${rewards[i]}`).join(", "));
    } else {
      console.log("Weekly reset skipped: participants =", count);
    }

    await pool.query("UPDATE users SET weekly_spins = 0");
    await pool.query("UPDATE leaderboard_state SET week_start = NOW() WHERE id = 1");
  } catch (e) {
    console.error("Weekly reset error:", e.message);
  }
}
setInterval(checkWeeklyReset, 60 * 60 * 1000);

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling error:", err.message));

  (async () => {
    try {
      const me = await bot.getMe();
      botUsername = me.username;
      console.log("Bot username:", botUsername);
    } catch (e) {
      console.error("getMe error:", e.message);
    }
  })();

  bot.on("successful_payment", async (msg) => {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      const newBal = await changeBalance(payload.userId, Number(payload.amount));
      console.log("Payment success:", payload.userId, payload.amount, "new balance:", newBal);
    } catch (e) {
      console.error("Payment error:", e.message);
    }
  });

  bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const userId = msg.from.id;
    const firstName = msg.from.first_name || "Гравець";
    const payload = (match[1] || "").trim();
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
        bot.sendMessage(msg.chat.id, "Не вдалося отримати баланс бота: " + err.message);
      }
    } else {
      bot.sendMessage(msg.chat.id, "👋 Привіт! Натисни кнопку «Open» знизу, щоб відкрити гру 🎰\n\n👥 Запрошуй друзів — і отримуй +10 ⭐️ за кожного, хто зробить перший прокрут!");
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
}

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));
app.get("/bot-info", (req, res) => res.json({ ok: true, username: botUsername }));

app.get("/available-gifts", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const data = await bot._request("getAvailableGifts", {});
    res.json({ ok: true, data });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/send-gift", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, giftId, text } = req.body;
    if (!userId || !giftId) return res.json({ ok: false, error: "Missing params" });
    const result = await bot._request("sendGift", {
      user_id: Number(userId), gift_id: giftId, text: text || "Твій виграш із Random Gift! 🎉"
    });
    res.json({ ok: true, result });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/create-invoice", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, amount } = req.body;
    const amt = Number(amount);
    if (!userId || !amt || amt < 1) return res.json({ ok: false, error: "Invalid params" });
    const link = await bot.createInvoiceLink(
      "Поповнення зірок", "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId: Number(userId), amount: amt }), "", "XTR",
      [{ label: "Зірки", amount: amt }]
    );
    res.json({ ok: true, link });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/balance/:userId", async (req, res) => {
  try {
    const uid = Number(req.params.userId);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);
    const bal = await getBalance(uid);
    res.json({ ok: true, balance: bal });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/user-info", async (req, res) => {
  try {
    const { userId, firstName } = req.body;
    if (!userId) return res.json({ ok: false, error: "Missing userId" });
    await pool.query(
      `INSERT INTO users (user_id, first_name, balance, spins, weekly_spins)
       VALUES ($1, $2, 0, 0, 0)
       ON CONFLICT (user_id) DO UPDATE SET first_name = COALESCE($2, users.first_name)`,
      [Number(userId), firstName || null]
    );
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post("/update-balance", async (req, res) => {
  try {
    const { userId, delta } = req.body;
    if (!userId || typeof delta !== "number") return res.json({ ok: false, error: "Invalid params" });
    const uid = Number(userId);
    await pool.query("INSERT INTO users (user_id, balance, spins, weekly_spins) VALUES ($1, 0, 0, 0) ON CONFLICT (user_id) DO NOTHING", [uid]);

    if (delta < 0) {
      const r = await pool.query(
        `UPDATE users
         SET balance = GREATEST(0, balance + $2),
             spins = spins + 1,
             weekly_spins = COALESCE(weekly_spins, 0) + 1
         WHERE user_id = $1
         RETURNING balance, referred_by, referral_paid`,
        [uid, delta]
      );
      const row = r.rows[0];
      if (row && row.referred_by && !row.referral_paid) {
        await pool.query("UPDATE users SET balance = balance + 10 WHERE user_id = $1", [row.referred_by]);
        await pool.query("UPDATE users SET referral_paid = TRUE WHERE user_id = $1", [uid]);
        if (bot) {
          try { await bot.sendMessage(row.referred_by, "🎉 Твій друг зробив перший прокрут! Ти отримав +10 ⭐️"); } catch (e) {}
        }
        console.log(`Referral paid: ${uid} -> ${row.referred_by} +10`);
      }
      res.json({ ok: true, balance: row.balance });
    } else {
      const bal = await changeBalance(uid, delta);
      res.json({ ok: true, balance: bal });
    }
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/referral/:userId", async (req, res) => {
  try {
    const uid = Number(req.params.userId);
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
    const top = await pool.query("SELECT user_id, first_name, weekly_spins FROM users WHERE weekly_spins > 0 ORDER BY weekly_spins DESC LIMIT 10");
    const state = await pool.query("SELECT week_start FROM leaderboard_state WHERE id = 1");
    const weekStart = state.rows[0] ? new Date(state.rows[0].week_start) : new Date();
    const nextReset = new Date(weekStart.getTime() + WEEK_MS);
    const remaining = Math.max(0, Math.floor((nextReset - new Date()) / 1000));
    const participants = await pool.query("SELECT COUNT(*) as cnt FROM users WHERE weekly_spins > 0");
    res.json({
      ok: true,
      leaderboard: top.rows.map((r, i) => ({
        rank: i + 1,
        userId: r.user_id,
        name: r.first_name || ("User_" + String(r.user_id).slice(-4)),
        spins: r.weekly_spins
      })),
      remaining,
      minParticipants: MIN_PARTICIPANTS,
      participants: Number(participants.rows[0].cnt)
    });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

app.get("/tasks/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const r = await pool.query(
      `SELECT spins, last_claim, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1`,
      [userId]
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
    const { userId } = req.body;
    if (!userId) return res.json({ ok: false, error: "Missing userId" });
    const reward = Math.floor(Math.random() * 6) + 5;
    const r = await pool.query(
      `UPDATE users
       SET spins = spins - 7, balance = balance + $2, last_claim = NOW()
       WHERE user_id = $1
         AND spins >= 7
         AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours')
       RETURNING balance, spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`,
      [Number(userId), reward]
    );
    if (r.rows.length === 0) {
      const info = await pool.query(
        `SELECT spins, EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining FROM users WHERE user_id = $1`,
        [Number(userId)]
      );
      const row = info.rows[0] || { spins: 0, remaining: 0 };
      let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
      if (remaining < 0) remaining = 0;
      return res.json({
        ok: false,
        error: row.spins < 7 ? "Потрібно 7 прокрутів" : "Нагорода ще не готова",
        spins: row.spins || 0, remaining
      });
    }
    const row = r.rows[0];
    let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
    if (remaining < 0) remaining = 0;
    res.json({ ok: true, reward, balance: row.balance, spins: row.spins, remaining });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
