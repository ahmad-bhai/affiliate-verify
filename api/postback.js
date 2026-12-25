export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-postback-secret");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") return res.status(200).end();

  const DB_BASE = (
    process.env.FIREBASE_DB_URL ||
    "https://trader-id-d0734-default-rtdb.firebaseio.com"
  ).replace(/\/+$/, "");
  const USERS_URL = `${DB_BASE}/users`;
  const EVENTS_URL = `${DB_BASE}/postback_events`;

  const expectedSecret = process.env.POSTBACK_SECRET;
  if (expectedSecret) {
    const provided =
      req.headers["x-postback-secret"] || req.query?.secret || req.query?.key;
    if (provided !== expectedSecret) {
      return res.status(401).json({ success: false, error: "Unauthorized postback" });
    }
  }

  const sanitizeKey = (v) => String(v || "").replace(/[.#$[\]/]/g, "_").slice(0, 120);

  const decodeVal = (v) => {
    if (v === undefined || v === null) return "";
    let s = String(v).trim();
    if (!s || /^\{.*\}$/.test(s) || /^%7B.*%7D$/i.test(s)) return "";
    try {
      s = decodeURIComponent(s);
    } catch (_) {}
    return s.trim();
  };

  const toBool = (v) => {
    const s = decodeVal(v).toLowerCase();
    return s === "true" || s === "1" || s === "yes";
  };

  const toNum = (v) => {
    const s = decodeVal(v).replace(/,/g, "");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };

  const fbFetch = async (url, options = {}) => {
    const sep = url.includes("?") ? "&" : "?";
    const method = (options.method || "GET").toUpperCase();
    const finalUrl = method === "GET" ? `${url}${sep}_t=${Date.now()}` : url;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      return await fetch(finalUrl, {
        ...options,
        method,
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...(options.headers || {}),
        },
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    if (req.method === "GET") {
      const q = req.query || {};
      const rawUid = decodeVal(q.uid) || decodeVal(q.trader_id);
      const uid = sanitizeKey(rawUid);
      if (!uid) {
        return res.status(400).send("Error: Missing Trader ID (uid / trader_id)");
      }

      const status = (decodeVal(q.status) || "registered").toLowerCase();
      const eventId = decodeVal(q.eid) || decodeVal(q.event_id) || "";
      const clickId = decodeVal(q.cid) || decodeVal(q.click_id) || "";
      const siteId = decodeVal(q.sid) || decodeVal(q.site_id) || "";
      const linkId = decodeVal(q.lid) || "";
      const country = decodeVal(q.country) || "";
      const userAgent = decodeVal(q.useragent) || "";

      const sumDepRaw = toNum(q.sumdep);
      const sumWithdrawRaw = toNum(q.sumwithdraw);

      const isReg = toBool(q.reg) || status === "reg" || status === "registered";
      const isConf = toBool(q.conf) || status === "conf" || status === "confirmed";
      const isFtd = toBool(q.ftd) || status === "ftd";
      const isDep = toBool(q.dep) || status === "dep" || status === "deposit";
      const isWithdraw =
        toBool(q.withdrawal) || status === "withdrawal" || status === "withdraw";

      let isDuplicateEvent = false;
      if (eventId) {
        const safeEid = sanitizeKey(eventId);
        const evCheck = await fbFetch(`${EVENTS_URL}/${encodeURIComponent(safeEid)}.json`);
        if (evCheck.ok) {
          const evExisting = await evCheck.json().catch(() => null);
          if (evExisting) {
            isDuplicateEvent = true;
          } else {
            await fbFetch(`${EVENTS_URL}/${encodeURIComponent(safeEid)}.json`, {
              method: "PUT",
              body: JSON.stringify({
                uid,
                status,
                event_id: eventId,
                received_at: new Date().toISOString(),
              }),
            });
          }
        }
      }

      let existing = {};
      const userRes = await fbFetch(`${USERS_URL}/${encodeURIComponent(uid)}.json`);
      if (userRes.ok) {
        existing = (await userRes.json().catch(() => null)) || {};
      }

      const prevDepositTotal = Number(existing.total_deposit || 0);
      const prevWithdrawTotal = Number(existing.total_withdrawal || 0);
      const prevDepositCount = Number(existing.deposit_count || 0);
      const prevWithdrawCount = Number(existing.withdrawal_count || 0);

      let nextDepositTotal = prevDepositTotal;
      let nextWithdrawTotal = prevWithdrawTotal;
      let nextDepositCount = prevDepositCount;
      let nextWithdrawCount = prevWithdrawCount;

      if (!isDuplicateEvent) {
        if (sumDepRaw !== null) nextDepositTotal = Math.max(prevDepositTotal, sumDepRaw);
        if (sumWithdrawRaw !== null) {
          nextWithdrawTotal = Math.max(prevWithdrawTotal, sumWithdrawRaw);
        }

        const depositDelta = Math.max(0, nextDepositTotal - prevDepositTotal);
        const withdrawDelta = Math.max(0, nextWithdrawTotal - prevWithdrawTotal);

        if (isFtd || isDep || depositDelta > 0) nextDepositCount = prevDepositCount + 1;
        if (isWithdraw || withdrawDelta > 0) nextWithdrawCount = prevWithdrawCount + 1;
      }

      const hasFtd = Boolean(existing.is_ftd || isFtd || nextDepositTotal > 0);
      const hasDep = Boolean(
        existing.has_deposited || isDep || isFtd || nextDepositTotal > 0
      );
      const hasWithdraw = Boolean(
        existing.has_withdrawn || isWithdraw || nextWithdrawTotal > 0
      );
      const liveBalance = Number((nextDepositTotal - nextWithdrawTotal).toFixed(2));

      const nowIso = new Date().toISOString();
      const recentHistory = Array.isArray(existing.recent_events)
        ? existing.recent_events.slice(0, 19)
        : [];
      if (!isDuplicateEvent) {
        recentHistory.unshift({
          status,
          event_id: eventId || "N/A",
          sumdep: sumDepRaw,
          sumwithdraw: sumWithdrawRaw,
          at: nowIso,
        });
      }

      const updatedUser = {
        uid,
        status,
        country: country || existing.country || "Unknown",
        user_agent: userAgent || existing.user_agent || "N/A",
        is_registered: Boolean(existing.is_registered || isReg || true),
        is_email_confirmed: Boolean(existing.is_email_confirmed || isConf),
        is_ftd: hasFtd,
        has_deposited: hasDep,
        has_withdrawn: hasWithdraw,
        total_deposit: Number(nextDepositTotal.toFixed(2)),
        total_withdrawal: Number(nextWithdrawTotal.toFixed(2)),
        deposit_count: nextDepositCount,
        withdrawal_count: nextWithdrawCount,
        net_balance: liveBalance,
        last_event_id: eventId || existing.last_event_id || "N/A",
        click_id: clickId || existing.click_id || "N/A",
        site_id: siteId || existing.site_id || "N/A",
        link_id: linkId || existing.link_id || "N/A",
        duplicate_skipped: isDuplicateEvent,
        recent_events: recentHistory,
        created_at: existing.created_at || nowIso,
        last_updated: nowIso,
      };

      const saveRes = await fbFetch(`${USERS_URL}/${encodeURIComponent(uid)}.json`, {
        method: "PATCH",
        body: JSON.stringify(updatedUser),
      });

      if (!saveRes.ok) {
        return res.status(502).json({ success: false, error: "Firebase write failed" });
      }

      return res.status(200).json({
        ok: true,
        duplicate_skipped: isDuplicateEvent,
        uid,
        status,
        stats: {
          net_balance: updatedUser.net_balance,
          total_deposit: updatedUser.total_deposit,
          deposit_count: updatedUser.deposit_count,
          total_withdrawal: updatedUser.total_withdrawal,
          withdrawal_count: updatedUser.withdrawal_count,
          is_ftd: updatedUser.is_ftd,
          last_updated: updatedUser.last_updated,
        },
      });
    }

    if (req.method === "POST") {
      let body = req.body || {};
      if (typeof body === "string") {
        try {
          body = JSON.parse(body || "{}");
        } catch (_) {
          return res.status(400).json({ success: false, message: "Invalid JSON body" });
        }
      }

      const checkId = sanitizeKey(decodeVal(body.checkId || body.uid || body.trader_id));
      if (!checkId) {
        return res.status(400).json({ success: false, message: "checkId is required" });
      }

      const fetchRes = await fbFetch(`${USERS_URL}/${encodeURIComponent(checkId)}.json`);
      if (!fetchRes.ok) {
        return res.status(502).json({ success: false, message: "Database fetch failed" });
      }

      const trader = await fetchRes.json().catch(() => null);
      if (!trader) {
        return res.status(404).json({
          success: false,
          message: "Trader ID not found under affiliate link",
        });
      }

      const totalDeposit = Number(trader.total_deposit || 0);
      const totalWithdrawal = Number(trader.total_withdrawal || 0);

      return res.status(200).json({
        success: true,
        message: "Live Trader ID stats fetched",
        trader: {
          uid: trader.uid || checkId,
          status: trader.status || "registered",
          country: trader.country || "Unknown",
          is_registered: Boolean(trader.is_registered),
          is_email_confirmed: Boolean(trader.is_email_confirmed),
          is_ftd: Boolean(trader.is_ftd),
          has_deposited: Boolean(trader.has_deposited),
          has_withdrawn: Boolean(trader.has_withdrawn),
          total_deposit: totalDeposit,
          deposit_count: Number(trader.deposit_count || 0),
          total_withdrawal: totalWithdrawal,
          withdrawal_count: Number(trader.withdrawal_count || 0),
          net_balance: Number((totalDeposit - totalWithdrawal).toFixed(2)),
          click_id: trader.click_id || "N/A",
          site_id: trader.site_id || "N/A",
          link_id: trader.link_id || "N/A",
          last_event_id: trader.last_event_id || "N/A",
          last_updated: trader.last_updated || null,
          refreshed_at: new Date().toISOString(),
        },
      });
    }

    return res.status(405).json({ success: false, error: "Method Not Allowed" });
  } catch (error) {
    console.error("Postback handler error:", error);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        error: error?.name === "AbortError" ? "Upstream timeout" : "Internal Server Error",
      });
    }
  }
}
