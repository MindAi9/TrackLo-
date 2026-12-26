const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "")
  .trim()
  .replace(/\/+$/, "");

const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const MIN_WITHDRAWAL = 1000;

function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function apiHeaders() {
  return {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
}

async function db(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...apiHeaders(),
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  const data = json(text);

  if (!response.ok) {
    throw new Error(
      data?.message || data?.hint || `Database error ${response.status}`
    );
  }

  return data;
}

function clean(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function safeUrl(value) {
  const url = clean(value, 1000);
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function makeId() {
  return Number(`${Date.now()}${crypto.randomInt(1000, 9999)}`.slice(-15));
}

function formatWithdrawal(r) {
  return {
    id: r.id,
    creator_id: r.user_id,
    partner_code: r.user_code || "",
    username: r.username || "",
    amount: Number(r.amount || 0),
    payment_method: r.method || "UPI",
    payment_details: r.payment_details || "",
    upi_id: r.upi_id || "",
    qr_url: r.qr_url || "",
    status: r.status || "pending",
    note: r.note || "",
    created_at: r.created_at,
    updated_at: r.updated_at
  };
}

async function authenticate(req) {
  const auth = String(req.headers.authorization || "");
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();

  if (!token) {
    return { error: [401, "Missing bearer token"] };
  }

  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  if (!userResponse.ok) {
    return { error: [401, "Invalid session"] };
  }

  const user = json(await userResponse.text());
  if (!user?.id) {
    return { error: [401, "User not found"] };
  }

  const profiles = await db(
    `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,email,partner_code,role,owner_code,status,is_suspended&limit=1`
  );

  if (!Array.isArray(profiles) || !profiles[0]) {
    return { error: [404, "Profile not found"] };
  }

  return { profile: profiles[0] };
}

module.exports = async (req, res) => {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return res.status(500).json({
        success: false,
        error: "Missing Supabase environment variables"
      });
    }

    if (!["GET", "POST", "PATCH"].includes(req.method)) {
      return res.status(405).json({
        success: false,
        error: "Method not allowed"
      });
    }

    const auth = await authenticate(req);
    if (auth.error) {
      return res.status(auth.error[0]).json({
        success: false,
        error: auth.error[1]
      });
    }

    const actor = auth.profile;
    const role = clean(actor.role).toLowerCase();

    if (actor.is_suspended || clean(actor.status).toLowerCase() === "suspended") {
      return res.status(403).json({
        success: false,
        error: "Account is suspended"
      });
    }

    const base = `${SUPABASE_URL}/rest/v1/withdrawals`;

    if (req.method === "GET") {
      let rows;

      if (role === "admin") {
        rows = await db(`${base}?select=*&order=created_at.desc`);
      } else if (role === "publisher") {
        const team = await db(
          `${SUPABASE_URL}/rest/v1/profiles?select=partner_code&id=neq.${encodeURIComponent(actor.id)}&owner_code=eq.${encodeURIComponent(clean(actor.partner_code))}`
        );

        const codes = [
          clean(actor.partner_code),
          ...(Array.isArray(team) ? team.map(x => clean(x.partner_code)) : [])
        ].filter(Boolean);

        if (!codes.length) {
          return res.status(200).json({ success: true, withdrawals: [] });
        }

        const inClause = codes.map(c => `"${c.replace(/"/g, "")}"`).join(",");
        rows = await db(
          `${base}?select=*&user_code=in.(${encodeURIComponent(inClause)})&order=created_at.desc`
        );
      } else {
        rows = await db(
          `${base}?select=*&user_id=eq.${encodeURIComponent(actor.id)}&order=created_at.desc`
        );
      }

      const withdrawals = (Array.isArray(rows) ? rows : []).map(formatWithdrawal);
      return res.status(200).json({ success: true, withdrawals });
    }

    const body = typeof req.body === "string" ? json(req.body) || {} : req.body || {};

    if (req.method === "POST") {
      if (!["creator", "publisher"].includes(role)) {
        return res.status(403).json({
          success: false,
          error: "Only creators and publishers can request withdrawals"
        });
      }

      const amount = Math.round(Number(body.amount) * 100) / 100;

      if (!Number.isFinite(amount) || amount < MIN_WITHDRAWAL) {
        return res.status(400).json({
          success: false,
          error: `Minimum withdrawal is ₹${MIN_WITHDRAWAL}`
        });
      }

      if (amount > 10000000) {
        return res.status(400).json({
          success: false,
          error: "Invalid withdrawal amount"
        });
      }

      const method = clean(body.payment_method || body.method || "UPI", 40);
      const upiId = clean(body.upi_id, 150);
      const qrUrl = safeUrl(body.qr_url);
      const paymentDetails = clean(
        body.payment_details || body.account_details || upiId || qrUrl,
        1000
      );

      if (!paymentDetails) {
        return res.status(400).json({
          success: false,
          error: "Payment details are required"
        });
      }

      const existing = await db(
        `${base}?select=id&user_id=eq.${encodeURIComponent(actor.id)}&status=eq.pending&limit=1`
      );

      if (Array.isArray(existing) && existing.length > 0) {
        return res.status(409).json({
          success: false,
          error: "You already have a pending withdrawal"
        });
      }

      const payload = {
        id: makeId(),
        user_id: String(actor.id),
        user_code: clean(actor.partner_code, 100),
        username: clean(actor.email, 200),
        amount,
        method,
        upi_id: upiId || null,
        qr_url: qrUrl || null,
        payment_details: paymentDetails,
        status: "pending",
        note: clean(body.note, 500)
      };

      const created = await db(base, {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(payload)
      });

      const row = Array.isArray(created) ? created[0] : created;
      return res.status(201).json({
        success: true,
        withdrawal: row ? formatWithdrawal(row) : null
      });
    }

    if (req.method === "PATCH") {
      if (role !== "admin") {
        return res.status(403).json({
          success: false,
          error: "Only admin can update withdrawals"
        });
      }

      const id = clean(body.id);
      const status = clean(body.status).toLowerCase();

      if (!id || !["pending", "approved", "paid", "rejected"].includes(status)) {
        return res.status(400).json({
          success: false,
          error: "Invalid withdrawal ID or status"
        });
      }

      const updatePayload = {
        status,
        updated_at: new Date().toISOString()
      };

      if (body.note !== undefined) {
        updatePayload.note = clean(body.note, 500);
      }

      const updated = await db(`${base}?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(updatePayload)
      });

      if (!Array.isArray(updated) || !updated.length) {
        return res.status(404).json({
          success: false,
          error: "Withdrawal not found"
        });
      }

      return res.status(200).json({
        success: true,
        withdrawal: formatWithdrawal(updated[0])
      });
    }
  } catch (error) {
    console.error("Withdrawal API:", error);
    return res.status(500).json({
      success: false,
      error: "Withdrawal operation failed",
      details: error.message
    });
  }
};
