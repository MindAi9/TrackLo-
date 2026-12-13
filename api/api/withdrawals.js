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
    return { error: { status: 401, message: "Invalid or expired session" } };
  }

  const authUser = parseJsonSafe(await userRes.text());
  if (!authUser?.id) {
    return { error: { status: 401, message: "Authenticated user not found" } };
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
    if (p.startsWith("method:")) {
      payment_method = decodeURIComponent(p.slice(7));
    } else if (p.startsWith("details:")) {
      payment_details = decodeURIComponent(p.slice(8));
    }
  }
  return { status, payment_method, payment_details };
}

module.exports = async (req, res) => {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return res.status(500).json({
        success: false,
        error: "Server Supabase configuration missing"
      });
    }

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };

    const auth = await getAuthenticatedProfile(req, headers);
    if (auth.error) {
      return res.status(auth.error.status).json({
        success: false,
        error: auth.error.message
      });
    }

    const actor = auth.profile;
    const role = String(actor.role || "").toLowerCase();

    if (req.method === "GET") {
      const listRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=*&reason=like.withdrawal:*&order=created_at.desc`,
        { headers }
      );
      const allRows = parseJsonSafe(await listRes.text());

      if (!listRes.ok) {
        return res.status(502).json({
          success: false,
          error: allRows?.message || "Failed to load withdrawals"
        });
      }

      const rows = Array.isArray(allRows) ? allRows : [];
      let teamCodes = null;
      if (role === "publisher") {
        const teamRes = await fetch(
          `${SUPABASE_URL}/rest/v1/profiles?select=partner_code&owner_code=eq.${encodeURIComponent(String(actor.partner_code || "").trim())}`,
          { headers }
        );
        const teamRows = parseJsonSafe(await teamRes.text());
        teamCodes = new Set((Array.isArray(teamRows) ? teamRows : []).map((t) => String(t.partner_code || "").trim()));
      }

      const filtered = rows.filter((r) => {
        if (role === "admin") return true;
        if (role === "publisher") {
          return teamCodes && teamCodes.has(String(r.user_code || "").trim());
        }
        return String(r.user_id || "") === String(actor.id);
      });

      const formatted = filtered.map((r) => {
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

      return res.status(200).json({ success: true, withdrawals: formatted });
    }

    if (req.method === "POST") {
      if (role !== "creator") {
        return res.status(403).json({
          success: false,
          error: "Only creators can submit withdrawal requests"
        });
      }

      const body = typeof req.body === "string" ? parseJsonSafe(req.body) : req.body || {};
      const amount = Number(body?.amount);

      if (!Number.isFinite(amount) || amount < MIN_WITHDRAWAL) {
        return res.status(400).json({
          success: false,
          error: `Minimum withdrawal amount is ₹${MIN_WITHDRAWAL}`
        });
      }

      const convRes = await fetch(
        `${SUPABASE_URL}/rest/v1/conversions?select=payout,status&creator_id=eq.${encodeURIComponent(actor.id)}&status=eq.approved`,
        { headers }
      );
      const convs = parseJsonSafe(await convRes.text());
      const totalApproved = Array.isArray(convs)
        ? convs.reduce((sum, item) => sum + Number(item.payout || 0), 0)
        : 0;

      const prevRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=delta_amount,reason&user_id=eq.${encodeURIComponent(actor.id)}&reason=like.withdrawal:*`,
        { headers }
      );
      const prevRows = parseJsonSafe(await prevRes.text());
      const totalLocked = (Array.isArray(prevRows) ? prevRows : [])
        .filter((r) => decodeReason(r.reason).status !== "rejected")
        .reduce((sum, r) => sum + Math.abs(Number(r.delta_amount || 0)), 0);

      const availableBalance = Number((totalApproved - totalLocked).toFixed(2));
      if (amount > availableBalance) {
        return res.status(400).json({
          success: false,
          error: "Insufficient available balance"
        });
      }

      const numericId = Number(String(Date.now()).slice(-9) + Math.floor(Math.random() * 90 + 10));
      const createRes = await fetch(`${SUPABASE_URL}/rest/v1/balance_adjustments`, {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          id: numericId,
          user_id: String(actor.id),
          user_code: String(actor.partner_code || "").trim(),
          username: String(actor.email || "").trim(),
          delta_amount: -Math.abs(amount),
          previous_balance: availableBalance,
          new_balance: Number((availableBalance - amount).toFixed(2)),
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
          error: created?.message || "Failed to save withdrawal request"
        });
      }

      return res.status(201).json({ success: true, withdrawal: created });
    }

    if (req.method === "PATCH") {
      if (role !== "admin") {
        return res.status(403).json({
          success: false,
          error: "Only admin can update withdrawal status"
        });
      }

      const body = typeof req.body === "string" ? parseJsonSafe(req.body) : req.body || {};
      const id = String(body?.id || "").trim();
      const nextStatus = String(body?.status || "").trim().toLowerCase();

      if (!id || !["pending", "approved", "paid", "rejected"].includes(nextStatus)) {
        return res.status(400).json({
          success: false,
          error: "Valid id and status are required"
        });
      }

      const curRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?select=id,reason&id=eq.${encodeURIComponent(id)}&limit=1`,
        { headers }
      );
      const curRows = parseJsonSafe(await curRes.text());
      const curRow = Array.isArray(curRows) ? curRows[0] : null;
      if (!curRow) {
        return res.status(404).json({ success: false, error: "Request not found" });
      }

      const meta = decodeReason(curRow.reason);
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/balance_adjustments?id=eq.${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: {
            ...headers,
            Prefer: "return=representation"
          },
          body: JSON.stringify({
            reason: encodeReason(nextStatus, meta.payment_method, meta.payment_details)
          })
        }
      );

      const updated = parseJsonSafe(await patchRes.text());
      if (!patchRes.ok) {
        return res.status(500).json({
          success: false,
          error: updated?.message || "Failed to update request"
        });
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
      
