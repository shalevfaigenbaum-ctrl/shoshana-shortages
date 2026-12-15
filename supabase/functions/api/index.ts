import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function setting(k: string) {
  const { data } = await db.from("settings").select("value").eq("key", k).maybeSingle();
  return data?.value ?? "";
}
async function setSetting(k: string, v: string) {
  await db.from("settings").upsert({ key: k, value: v });
}
const str = (v: unknown, n = 300) => (typeof v === "string" ? v.trim().slice(0, n) : "");

function fmtTime(iso: string) {
  return new Date(iso).toLocaleString("he-IL", { timeZone: "Asia/Bangkok", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildMessage(r: any) {
  const out = r.lines.filter((l: any) => l.status === "out");
  const low = r.lines.filter((l: any) => l.status === "low");
  const nm = (l: any) => esc(l.he || l.en || l.th) + (l.qty ? ` (${esc(l.qty)})` : "");
  const parts = [`🧾 <b>דיווח חדש מ${esc(r.staff_name || "עובד")}</b> · ${fmtTime(r.created_at)}`];
  if (out.length) parts.push(`\n🔴 <b>נגמר:</b>\n` + out.map((l: any) => "• " + nm(l)).join("\n"));
  if (low.length) parts.push(`\n🟡 <b>עומד להיגמר:</b>\n` + low.map((l: any) => "• " + nm(l)).join("\n"));
  if (r.tomorrow.length) parts.push(`\n☀️ <b>מחר בבוקר:</b>\n` + r.tomorrow.map((t: string) => "• " + esc(t)).join("\n"));
  if (r.note) parts.push(`\n📝 <b>הערה:</b> ${esc(r.note)}`);
  return parts.join("\n");
}

async function notify(r: any) {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const chat = await setting("telegram_chat_id");
  if (!token || !chat) return "not_configured";
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: buildMessage(r), parse_mode: "HTML" }),
  });
  return res.ok ? "telegram" : "telegram_error_" + res.status;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const action = str(b.action, 30);

  // ---------- staff ----------
  if (["check_pin", "catalog", "submit", "recipes"].includes(action)) {
    if (str(b.pin, 20) !== (await setting("staff_pin"))) return json({ error: "pin" }, 401);
    if (action === "check_pin") return json({ ok: true });
    if (action === "catalog") {
      const { data } = await db.from("items").select("id,kind,cat,name_en,name_th,name_he,supplier_id").eq("active", true).order("kind").order("sort").order("id");
      const { data: sup } = await db.from("suppliers").select("id,name_en,name_th,name_he").eq("active", true).order("sort").order("id");
      return json({ items: data ?? [], suppliers: sup ?? [] });
    }
    if (action === "recipes") {
      const { data } = await db.from("recipes").select("id,title_en,title_th,title_he,ingredients,steps").eq("active", true).order("sort").order("id");
      return json({ recipes: data ?? [] });
    }
    // submit
    const ids = Array.isArray(b.lines) ? b.lines.slice(0, 200) : [];
    const { data: items } = await db.from("items").select("id,name_en,name_th,name_he,kind");
    const byId = new Map((items ?? []).map((i: any) => [i.id, i]));
    const lines = ids
      .map((l: any) => {
        const it: any = byId.get(Number(l.id));
        const status = l.status === "low" ? "low" : "out";
        if (it) return { id: it.id, kind: it.kind, en: it.name_en, th: it.name_th, he: it.name_he, status, qty: str(l.qty, 40) };
        const free = str(l.text, 80);
        return free ? { id: null, kind: l.kind === "prep" ? "prep" : "product", en: free, th: free, he: free, status, qty: str(l.qty, 40) } : null;
      })
      .filter(Boolean);
    const tomorrow = (Array.isArray(b.tomorrow) ? b.tomorrow : []).map((t: unknown) => str(t, 200)).filter(Boolean).slice(0, 50);
    const note = str(b.note, 1000);
    if (!lines.length && !tomorrow.length && !note) return json({ error: "empty" }, 400);
    const { data: r, error } = await db.from("reports")
      .insert({ staff_name: str(b.name, 60), lang: str(b.lang, 5), lines, tomorrow, note })
      .select().single();
    if (error) return json({ error: "db" }, 500);
    let sent = "not_configured";
    try { sent = await notify(r); } catch { sent = "telegram_error"; }
    await db.from("reports").update({ notified: sent }).eq("id", r.id);
    return json({ ok: true, id: r.id });
  }

  // ---------- owner ----------
  if (str(b.key, 64) !== (await setting("owner_key"))) return json({ error: "key" }, 401);
  switch (action) {
    case "reports": {
      const { data } = await db.from("reports").select("*").order("created_at", { ascending: false }).limit(100);
      return json({ reports: data ?? [] });
    }
    case "handled": {
      await db.from("reports").update({ handled: !!b.value }).eq("id", Number(b.id));
      return json({ ok: true });
    }
    case "items": {
      const { data } = await db.from("items").select("*").eq("active", true).order("kind").order("sort").order("id");
      const { data: sup } = await db.from("suppliers").select("*").eq("active", true).order("sort").order("id");
      return json({ items: data ?? [], suppliers: sup ?? [] });
    }
    case "save_item": {
      const row = { kind: b.kind === "prep" ? "prep" : "product", cat: b.kind === "prep" ? "" : (["veg","kitchen","pack","drinks"].includes(b.cat) ? b.cat : "kitchen"), supplier_id: b.kind === "prep" ? null : (Number(b.supplier_id) || null), name_en: str(b.name_en, 80), name_th: str(b.name_th, 80), name_he: str(b.name_he, 80), sort: Number(b.sort) || 999 };
      if (!row.name_en && !row.name_he && !row.name_th) return json({ error: "empty" }, 400);
      if (!row.name_en) row.name_en = row.name_he || row.name_th;
      if (b.id) { const { sort: _s, ...upd } = row; await db.from("items").update(upd).eq("id", Number(b.id)); }
      else await db.from("items").insert(row);
      return json({ ok: true });
    }
    case "delete_item": {
      await db.from("items").update({ active: false }).eq("id", Number(b.id));
      return json({ ok: true });
    }
    case "settings": {
      return json({ staff_pin: await setting("staff_pin"), telegram: !!Deno.env.get("TELEGRAM_BOT_TOKEN"), telegram_linked: !!(await setting("telegram_chat_id")) });
    }
    case "set_pin": {
      const p = str(b.pin, 8);
      if (!/^\d{4,8}$/.test(p)) return json({ error: "pin_format" }, 400);
      await setSetting("staff_pin", p);
      return json({ ok: true });
    }
    case "tg_link": {
      const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
      if (!token) return json({ error: "no_token" }, 400);
      const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
      const d = await res.json();
      if (!d.ok) return json({ error: "telegram", detail: d.description ?? "" }, 400);
      const msgs = (d.result ?? []).map((u: any) => u.message).filter((m: any) => m && m.chat && m.chat.type === "private");
      const m = msgs[msgs.length - 1];
      if (!m) {
        const me = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json();
        const wh = await (await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`)).json();
        return json({ error: "no_start", bot: me?.result?.username ?? "", updates: (d.result ?? []).length, webhook: wh?.result?.url ? "set" : "none" }, 400);
      }
      await setSetting("telegram_chat_id", String(m.chat.id));
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: m.chat.id, text: "✅ מחובר. מעכשיו כל דיווח של העובדים יגיע לכאן." }),
      });
      return json({ ok: true, name: m.chat.first_name ?? "" });
    }
    case "tg_test": {
      const r = { staff_name: "בדיקה", created_at: new Date().toISOString(), lines: [{ he: "פיתות", status: "out" }, { he: "טחינה", status: "low" }], tomorrow: ["להכין חומוס"], note: "" };
      return json({ result: await notify(r) });
    }
  }
  return json({ error: "action" }, 400);
});
