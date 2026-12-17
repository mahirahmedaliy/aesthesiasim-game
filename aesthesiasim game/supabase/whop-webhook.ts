// AesthesiaSim — Whop webhook → unlock Pro in Supabase
// Deploy as a Supabase Edge Function named "whop-webhook" with JWT verification OFF.
// Secrets needed (Edge Functions → Secrets):
//   WHOP_WEBHOOK_SECRET   = the ws_... signing secret from your Whop webhook
//   WHOP_LIFETIME_PLAN_ID = (optional) the plan_... id of your lifetime plan
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
import { createClient } from "jsr:@supabase/supabase-js@2";

const SECRET = Deno.env.get("WHOP_WEBHOOK_SECRET") ?? "";
const LIFETIME_PLAN = Deno.env.get("WHOP_LIFETIME_PLAN_ID") ?? "";
const LIFETIME_ID = LIFETIME_PLAN || "plan_h9OEo63QFsu0d";
const MONTHLY_ID = "plan_lvmRqqocbE1Co";
const PRODUCT_ID = "prod_OqfsSXhHdSsQZ"; // AesthesiaSim Pro — other Whop products must not touch Pro
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE" + "_KEY")!, {
  auth: { persistSession: false },
});

// ---------- Standard Webhooks signature check ----------
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
async function hmacB64(keyBytes: Uint8Array, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToB64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function verify(req: Request, body: string): Promise<boolean> {
  const id = req.headers.get("webhook-id");
  const ts = req.headers.get("webhook-timestamp");
  const sigHeader = req.headers.get("webhook-signature");
  if (!id || !ts || !sigHeader || !SECRET) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 600) return false; // 10 min tolerance
  const signed = `${id}.${ts}.${body}`;
  // Whop's ws_ secret is used as the literal key; also accept whsec_ (base64) style secrets.
  const keys: Uint8Array[] = [new TextEncoder().encode(SECRET)];
  if (SECRET.startsWith("whsec_")) keys.push(b64ToBytes(SECRET.slice(6)));
  const expected = await Promise.all(keys.map((k) => hmacB64(k, signed)));
  return sigHeader.split(" ").some((part) => {
    const [ver, sig] = part.split(",");
    return ver === "v1" && sig && expected.some((e) => safeEqual(e, sig));
  });
}

// ---------- helpers to read the payload (tolerant of shape differences) ----------
function pick(obj: any, paths: string[]): any {
  for (const p of paths) {
    const v = p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const body = await req.text();
  if (!(await verify(req, body))) return new Response("invalid signature", { status: 401 });

  let evt: any;
  try { evt = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
  const type: string = evt.type ?? evt.action ?? "";
  const d = evt.data ?? {};

  const email: string | undefined = pick(d, ["customer_email", "user.email", "member.email", "email", "user_email", "customer.email", "membership.customer_email", "metadata.email"])?.toLowerCase?.();
  const supaUserId: string | undefined = pick(d, ["metadata.supabase_user_id", "metadata.user_id"]);
  const membershipId: string | undefined = pick(d, ["membership_id", "membership.id", "id"]);
  const whopUserId: string | undefined = pick(d, ["user_id", "user.id", "member.user_id"]);
  const planId: string | undefined = pick(d, ["variant_id", "plan_id", "plan.id", "membership.variant_id"]);
  const periodEnd: string | undefined = pick(d, ["current_period_end", "renewal_period_end", "expires_at", "membership.current_period_end"]);
  const status: string | undefined = pick(d, ["status", "membership.status"]);

  // find the player
  let userId: string | null = null;
  if (supaUserId) userId = supaUserId;
  if (!userId && membershipId) {
    const { data } = await db.from("profiles").select("id").eq("whop_membership_id", membershipId).maybeSingle();
    if (data) userId = data.id;
  }
  if (!userId && whopUserId) {
    const { data } = await db.from("profiles").select("id").eq("whop_user_id", whopUserId).maybeSingle();
    if (data) userId = data.id;
  }
  if (!userId && email) {
    const { data } = await db.from("profiles").select("id").ilike("email", email).maybeSingle();
    if (data) userId = data.id;
  }

  // events for other products on the same Whop account (ECG lab, pharmacy sim, courses…) never touch AesthesiaSim Pro
  const productId: string | undefined = pick(d, ["product_id", "product.id", "membership.product_id"]);
  const otherProduct = !!productId && productId !== PRODUCT_ID;
  const grant = !otherProduct && (["membership.activated", "payment.succeeded", "membership.went_valid"].includes(type) ||
    (type === "membership.updated" && ["active", "trialing"].includes(status ?? "")));
  const revoke = !otherProduct && (["membership.deactivated", "membership.went_invalid", "refund.created"].includes(type) ||
    (type === "membership.updated" && ["canceled", "expired", "completed"].includes(status ?? "")));

  let note = otherProduct ? `other product (${productId}) — Pro untouched` : "ignored";
  if (userId && grant) {
    // go by what was actually bought; a missing renewal date is NOT proof of lifetime
    const reason = pick(d, ["billing_reason"]);
    const lifetime = planId === LIFETIME_ID || (planId !== MONTHLY_ID && !planId && reason === "one_time");
    const until = lifetime ? null : (periodEnd ? new Date(periodEnd).toISOString() : new Date(Date.now() + 35 * 864e5).toISOString());
    const upd: Record<string, unknown> = { plan: lifetime ? "lifetime" : "pro", pro_until: until };
    if (membershipId?.startsWith?.("mem_")) upd.whop_membership_id = membershipId;
    if (whopUserId) upd.whop_user_id = whopUserId;
    // never downgrade an existing lifetime member to monthly
    const { data: cur } = await db.from("profiles").select("plan").eq("id", userId).maybeSingle();
    if (cur?.plan === "lifetime") { delete upd.plan; delete upd.pro_until; }
    await db.from("profiles").update(upd).eq("id", userId);
    note = `granted ${upd.plan ?? "lifetime (kept)"}`;
  } else if (userId && revoke) {
    const { data: cur } = await db.from("profiles").select("plan,whop_membership_id").eq("id", userId).maybeSingle();
    if (cur?.plan === "pro") { await db.from("profiles").update({ plan: "free", pro_until: null }).eq("id", userId); note = "revoked"; }
    else note = "revoke skipped (" + (cur?.plan ?? "?") + ")";
  } else if (!userId && (grant || revoke)) {
    note = "NO MATCHING PLAYER — grant manually in the admin dashboard";
  }

  // ---- affiliate commission (never let this break the Pro grant) ----
  try {
    const paymentId: string | undefined = pick(d, ["id", "payment_id"]);
    if (userId && type === "payment.succeeded" && paymentId && !otherProduct) {
      const sub = pick(d, ["subtotal.amount"]);
      const subCur = (pick(d, ["subtotal.currency"]) ?? "usd").toLowerCase();
      const usdTotal = pick(d, ["usd_total.amount"]);
      const tax = pick(d, ["tax_amount.amount"]);
      let cents = 0;
      if (sub != null && subCur === "usd") cents = Math.round(parseFloat(String(sub)) * 100);
      else if (usdTotal != null) cents = Math.round((parseFloat(String(usdTotal)) - parseFloat(String(tax ?? 0))) * 100);
      const reason = pick(d, ["billing_reason"]);
      const planName = planId === LIFETIME_ID || (!planId && reason === "one_time") ? "lifetime" : "monthly";
      if (cents > 0) {
        const { data: r } = await db.rpc("record_referral_sale", {
          p_buyer: userId, p_payment: paymentId, p_plan: planName, p_amount_cents: cents });
        if (r?.ok) note += ` · affiliate +${(r.commission_cents / 100).toFixed(2)}`;
      }
    }
    if (type === "refund.created") {
      const pid: string | undefined = pick(d, ["payment_id", "payment.id", "id"]);
      if (pid) await db.rpc("void_referral_sale", { p_payment: pid });
    }
  } catch (e) { note += " · affiliate error: " + String(e).slice(0, 80); }

  await db.from("whop_events").insert({ event_type: type, email: email ?? null, membership_id: membershipId ?? null, matched_user: userId, note, payload: evt });
  return new Response(JSON.stringify({ ok: true, note }), { headers: { "content-type": "application/json" } });
});