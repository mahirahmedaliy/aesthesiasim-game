// AesthesiaSim — create Whop affiliates and read their earnings, from the admin tab.
// Secrets: WHOP_API_KEY. SUPABASE_URL and the service role key are provided automatically.
import { createClient } from "jsr:@supabase/supabase-js@2";

const KEY = Deno.env.get("WHOP_API_KEY") ?? "";
const BASE = "https://api.whop.com/api/v1";
const ACCOUNT = "biz_mEKO35ihauwxuV";
const PLANS = ["plan_lvmRqqocbE1Co", "plan_h9OEo63QFsu0d"]; // monthly, lifetime
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE" + "_KEY")!;
const URL_ = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(URL_, SR, { auth: { persistSession: false } });

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "content-type": "application/json" } });

async function whop(path: string, method = "GET", body?: unknown) {
  const r = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let d: any = null;
  try { d = JSON.parse(await r.text()); } catch { /* ignore */ }
  if (!r.ok) throw new Error(d?.error?.message ?? `Whop ${r.status}`);
  return d;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!KEY) return json({ error: "WHOP_API_KEY is not set" }, 500);

  // who is calling?
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
  const { data: au } = await admin.auth.getUser(jwt);
  const me = au?.user;
  if (!me) return json({ error: "Sign in first" }, 401);
  const { data: myProfile } = await admin.from("profiles").select("is_admin").eq("id", me.id).maybeSingle();
  const isAdmin = !!myProfile?.is_admin;

  let body: any = {};
  try { body = await req.json(); } catch { /* ignore */ }
  const action = String(body.action ?? "");

  try {
    // ---- an affiliate looking at their own earnings ----
    if (action === "stats") {
      const { data: p } = await admin.from("profiles").select("whop_aff_id,whop_aff_code").eq("id", me.id).maybeSingle();
      if (!p?.whop_aff_id) return json({ ok: true, affiliate: false });
      const a = await whop(`/affiliates/${p.whop_aff_id}`);
      // the username only exists once they have a Whop account; store it the moment it shows up
      const uname = a?.user?.username ?? null;
      if (uname && uname !== p.whop_aff_code) {
        await admin.from("profiles").update({ whop_aff_code: uname }).eq("id", me.id);
        p.whop_aff_code = uname;
      }
      return json({
        ok: true, affiliate: true, code: p.whop_aff_code,
        email: me.email ?? null,
        earned_usd: a.total_referral_earnings_usd ?? "0",
        revenue_usd: a.total_revenue_usd ?? "0",
        referrals: a.total_referrals_count ?? 0,
        active_members: a.active_members_count ?? 0,
        status: a.status ?? null,
      });
    }

    if (!isAdmin) return json({ error: "Admins only" }, 403);
    const targetId = String(body.user_id ?? "");
    if (!targetId) return json({ error: "user_id is required" }, 400);
    const { data: t } = await admin.from("profiles").select("id,email,display_name,whop_aff_id").eq("id", targetId).maybeSingle();
    if (!t) return json({ error: "No such player" }, 404);

    // ---- make someone a Whop affiliate ----
    if (action === "create") {
      const rate = Number(body.rate ?? 40);
      if (!(rate >= 0 && rate <= 90)) return json({ error: "Rate must be 0-90" }, 400);
      if (!t.email) return json({ error: "That player has no email on file" }, 400);

      // Whop returns the existing record if there already is one
      const aff = await whop("/affiliates", "POST", { account_id: ACCOUNT, user_identifier: t.email });
      const affId = aff?.id;
      if (!affId) return json({ error: "Whop did not return an affiliate id" }, 502);

      const notes: string[] = [];
      for (const plan_id of PLANS) {
        try {
          await whop(`/affiliates/${affId}/overrides`, "POST", {
            id: affId, override_type: "standard", plan_id,
            commission_type: "percentage", commission_value: rate,
            applies_to_payments: "all_payments",
          });
        } catch (e) { notes.push(`${plan_id}: ${String(e).slice(0, 90)}`); }
      }

      const code = aff?.user?.username ?? null;
      await admin.from("profiles").update({ whop_aff_id: affId, whop_aff_code: code }).eq("id", targetId);
      return json({ ok: true, affiliate_id: affId, code, rate, notes });
    }

    // ---- stop someone being a Whop affiliate ----
    if (action === "archive") {
      if (!t.whop_aff_id) return json({ error: "Not a Whop affiliate" }, 400);
      await whop(`/affiliates/${t.whop_aff_id}/archive`, "POST", {});
      await admin.from("profiles").update({ whop_aff_id: null, whop_aff_code: null }).eq("id", targetId);
      return json({ ok: true });
    }

    // ---- admin: list the Whop affiliates with their earnings ----
    if (action === "list") {
      const { data: rows } = await admin.from("profiles")
        .select("id,display_name,email,whop_aff_id,whop_aff_code").not("whop_aff_id", "is", null);
      const out: unknown[] = [];
      for (const r of rows ?? []) {
        try {
          const a = await whop(`/affiliates/${r.whop_aff_id}`);
          out.push({ ...r, earned_usd: a.total_referral_earnings_usd ?? "0",
            revenue_usd: a.total_revenue_usd ?? "0", referrals: a.total_referrals_count ?? 0,
            active_members: a.active_members_count ?? 0 });
        } catch (e) { out.push({ ...r, error: String(e).slice(0, 80) }); }
      }
      return json({ ok: true, affiliates: out });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String(e).replace(/^Error:\s*/, "").slice(0, 200) }, 502);
  }
});
