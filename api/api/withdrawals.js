const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const MIN_WITHDRAWAL = 1000;

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

async function getAuthenticatedProfile(req, headers) {
  const authHeader = String(req.headers?.authorization || "").trim();
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!token) {
    return { error: { status: 401, message: "Missing bearer token" } };
  }

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  if (!userRes.ok) {
    return { error: { status: 401, message: "Invalid session" } };
  }

  const authUser = parseJsonSafe(await userRes.text());
  if (!authUser?.id) {
    return { error: { status: 401, message: "User not found" } };
  }

  const profileRes = await fetch(
    `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(authUser.id)}&select=id,email,partner_code,role,owner_code,status,is_suspended&limit=1`,
    { headers }
  );
  const profiles = parseJsonSafe(await profileRes.text());
  const profile = Array.isArray(profiles) ? profiles[0] : null;

  if (!profile) {
    return { error: { status: 404, message: "Profile not found" } };
  }

  return { profile };
}

function encodeReason(status, method, details) {
  return `withdrawal:${status}|method:${encodeURIComponent(method || "UPI")}|details:${encodeURIComponent(details || "")}`;
}

function decodeReason(reason) {
  const raw = String(reason || "");
  if (!raw.startsWith("withdrawal:")) {
    return { status: "pending", payment_method: "UPI", payment_details: raw };
  }
  const parts = raw.split("|");
  const status = (parts[0] || "").replace("withdrawal:", "").trim() || "pending";
  let payment_method = "UPI";
  let payment_details = "";
  for (const p of parts.slice(1)) {
    if (p.startsWith("method:")) payment_method = decodeURIComponent(p.slice(7));
    else if (p.startsWith("details:")) payment_details = decodeURIComponent(p.slice(8));
  }
  return { status, payment_method, payment_details };
}

module.exports = async (req, res) => {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return res.status(500).json({ success: false, error: "Missing env config" });
    }

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };

    const auth = await getAuthenticatedProfile(req, headers);
    if (auth.error) {
      return res.status(auth.error.status).json({ success: false, error: auth.error.message });
    }

    const actor = auth.profile;
    const role = String(actor.role || "").toLowerCase();

    if (actor.is_suspended || String(actor.status || "").toLowerCase() === "suspended") {
      return res.status(403).json({ success: false, error: "Account is suspended" });
    }

    if (req.method === "GET") {
      const listRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=*&reason=like.withdrawal:*&order=created_at.desc`,
        { headers }
      );
      const allRows = parseJsonSafe(await listRes.text());

      if (!listRes.ok) {
        return res.status(502).json({ success: false, error: allRows?.message || "Load failed" });
      }

      const rows = Array.isArray(allRows) ? allRows : [];
      let teamCodes = null;
      if (role === "publisher") {
        const teamRes = await fetch(
          `${SUPABASE_URL}/rest/v1/profiles?select=partner_code&owner_code=eq.${encodeURIComponent(String(actor.partner_code || "").trim())}`,
          { headers }
        );
        const teamRows = parseJsonSafe(await teamRes.text());
        teamCodes = new Set(
          (Array.isArray(teamRows) ? teamRows : []).map((t) => String(t.partner_code || "").trim())
        );
      }

      const filtered = rows.filter((r) => {
        if (role === "admin") return true;
        if (role === "publisher") {
          const isOwn = String(r.user_id || "") === String(actor.id);
          const isTeam = teamCodes && teamCodes.has(String(r.user_code || "").trim());
          return isOwn || isTeam;
        }
        return String(r.user_id || "") === String(actor.id);
      });

      const withdrawals = filtered.map((r) => {
        const meta = decodeReason(r.reason);
        return {
          id: r.id,
          creator_id: r.user_id,
          partner_code: r.user_code,
          owner_code: actor.owner_code || null,
          amount: Math.abs(Number(r.delta_amount || 0)),
          payment_method: meta.payment_method,
          payment_details: meta.payment_details,
          status: meta.status,
          created_at: r.created_at
        };
      });

      return res.status(200).json({ success: true, withdrawals });
    }

    if (req.method === "POST") {
      if (!["creator", "publisher"].includes(role)) {
        return res.status(403).json({ success: false, error: "Only creators or publishers can request withdrawal" });
      }

      const body = typeof req.body === "string" ? parseJsonSafe(req.body) : req.body || {};
      const amount = Number(body?.amount);
      if (!Number.isFinite(amount) || amount < MIN_WITHDRAWAL) {
        return res.status(400).json({
          success: false,
          error: `Minimum withdrawal is ₹${MIN_WITHDRAWAL}`
        });
      }

      // Block duplicate pending requests for the same user
      const existingRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=id,reason&user_id=eq.${encodeURIComponent(String(actor.id))}&reason=like.withdrawal:pending*&limit=1`,
        { headers }
      );
      const existingRows = parseJsonSafe(await existingRes.text());
      if (Array.isArray(existingRows) && existingRows.length > 0) {
        return res.status(409).json({
          success: false,
          error: "You already have a pending withdrawal request"
        });
      }

      const randomTail = crypto.randomInt(1000, 9999);
      const safeId = Number(`${Date.now()}${randomTail}`.slice(-15));

      const createRes = await fetch(`${SUPABASE_URL}/rest/v1/balance_adjustments`, {
        method: "POST",
        headers: { ...headers, Prefer: "return=representation" },
        body: JSON.stringify({
          id: safeId,
          user_id: String(actor.id),
          user_code: String(actor.partner_code || "").trim(),
          username: String(actor.email || "").trim(),
          delta_amount: -Math.abs(amount),
          reason: encodeReason(
            "pending",
            String(body?.payment_method || "UPI").trim(),
            String(body?.payment_details || "").trim()
          ),
          adjusted_by: crypto.randomUUID()
        })
      });

      const created = parseJsonSafe(await createRes.text());
      if (!createRes.ok) {
        return res.status(500).json({
          success: false,
          error: created?.message || "Failed to save withdrawal"
        });
      }

      return res.status(201).json({ success: true, withdrawal: created });
    }

    if (req.method === "PATCH") {
      if (role !== "admin") {
        return res.status(403).json({ success: false, error: "Only admin can update status" });
      }

      const body = typeof req.body === "string" ? parseJsonSafe(req.body) : req.body || {};
      const id = String(body?.id || "").trim();
      const nextStatus = String(body?.status || "").trim().toLowerCase();

      if (!id || !["pending", "approved", "paid", "rejected"].includes(nextStatus)) {
        return res.status(400).json({ success: false, error: "Invalid id or status" });
      }

      const curRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=id,reason&id=eq.${encodeURIComponent(id)}&limit=1`,
        { headers }
      );
      const curRows = parseJsonSafe(await curRes.text());
      const curRow = Array.isArray(curRows) ? curRows[0] : null;
      if (!curRow) {
        return res.status(404).json({ success: false, error: "Withdrawal not found" });
      }

      const meta = decodeReason(curRow.reason);
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?id=eq.${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=representation" },
          body: JSON.stringify({
            reason: encodeReason(nextStatus, meta.payment_method, meta.payment_details)
          })
        }
      );

      const updated = parseJsonSafe(await patchRes.text());
      if (!patchRes.ok) {
        return res.status(500).json({ success: false, error: updated?.message || "Update failed" });
      }

      return res.status(200).json({ success: true, withdrawal: updated });
    }

    return res.status(405).json({ success: false, error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Withdrawals error",
      details: err && err.message ? err.message : String(err)
    });
  }
};
