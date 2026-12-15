// nw-mcp — "Northern Wolves App" connector for Claude (MCP, Streamable HTTP, JSON responses).
//
// Auth: Supabase OAuth 2.1 server (Authentication → OAuth Server, consent page /oauth-consent.html).
// Every call carries the user's own Supabase access token; every query runs through a client built
// with that token, so the database's row-level security decides what the user can see and change.
// Office roles only (admin, manager, PM roles, APM, estimator) — techs are refused.
//
// Rules from Ruslan (12/11/2026):
//   * Claude creates and edits DRAFTS only; sending to a GC is done by a person in the app.
//   * Deleting is allowed only for COs, submittals, RFIs and close-out documents.
//   * No access to billing, pay applications or invoices (no tool touches those tables,
//     and money fields such as contract values are left out of project data).
//
// Deploy with "Verify JWT" OFF (the function checks the token itself and must answer the
// OAuth discovery requests that come without one).

import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_ANON = Deno.env.get("SUPABASE_ANON_KEY") || (() => {
  try { return String(Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"))[0] || ""); } catch (_e) { return ""; }
})();
const PUBLIC_URL = "https://vrscvnebznmomkdlhooi.supabase.co"; // SUPABASE_URL inside functions can be an internal host
const FN_URL = PUBLIC_URL + "/functions/v1/nw-mcp";
const META_URL = FN_URL + "/.well-known/oauth-protected-resource";
const ISSUER = PUBLIC_URL + "/auth/v1";
const CLAUDE_CLIENT = "2cc80c09-705b-4824-86d5-7302258d361e"; // Supabase → Authentication → OAuth Apps → "Claude" (public client)
const OFFICE = ["admin", "manager", "lead_pm", "project_manager", "apm", "pm_limited", "estimator"];
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, x-client-info, apikey",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", ...extra } });
}
function unauthorized(msg: string) {
  return json({ error: "unauthorized", error_description: msg }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${META_URL}"`,
  });
}

const INSTRUCTIONS = [
  "Northern Wolves AC field & project app (HVAC contractor, NY/NJ). You act as the signed-in office user, with their permissions.",
  "Start with whoami and find_projects. Change orders (COs), RFIs and submittals are created and edited as DRAFTS only; tell the user to open the returned app link to review and send.",
  "Never claim something was sent to a GC. Deleting works only for COs, submittals, RFIs and close-out documents, and only when the user clearly asked; confirm first.",
  "There is no access to billing, pay applications, invoices or contract values — say so if asked.",
  "Dates are MM/DD/YYYY for people.",
].join("\n");

async function userCtx(req: Request): Promise<Ctx | Response> {
  const auth = req.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return unauthorized("Sign in required");
  const db: SupabaseClient = createClient(SB_URL, SB_ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data: u, error } = await db.auth.getUser(token);
  if (error || !u?.user) return unauthorized("Token expired or invalid");
  // OAuth tokens carry client_id: only the "Claude" app registered in Supabase may use this connector
  try {
    const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (claims.client_id && claims.client_id !== CLAUDE_CLIENT) return json({ error: "forbidden", error_description: "Unknown OAuth client" }, 403);
  } catch (_e) { return unauthorized("Malformed token"); }
  const { data: prof } = await db.from("profiles").select("id, full_name, email, role, is_active").eq("id", u.user.id).maybeSingle();
  if (!prof || prof.is_active === false || !OFFICE.includes(String(prof.role))) {
    return json({ error: "forbidden", error_description: "The Claude connector is for office users only." }, 403);
  }
  return { db, token, user: u.user, profile: prof };
}

async function handleRpc(msg: any, ctx: Ctx) {
  const id = msg?.id;
  const isNote = id === undefined || id === null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: isNote ? null : id, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return isNote ? null : fail(-32600, "Invalid request");
  switch (msg.method) {
    case "initialize": {
      const want = String(msg.params?.protocolVersion || "");
      return ok({
        protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "northern-wolves-app", title: "Northern Wolves App", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) });
    case "tools/call": {
      const name = String(msg.params?.name || "");
      const args = msg.params?.arguments || {};
      try {
        const out: any = await callTool(name, args, ctx);
        if (out && Array.isArray(out.__content)) return ok({ content: out.__content, isError: false });
        const text = typeof out === "string" ? out : JSON.stringify(out, null, 1);
        return ok({ content: [{ type: "text", text }], isError: false });
      } catch (e) {
        return ok({ content: [{ type: "text", text: "Error: " + ((e as Error)?.message || String(e)) }], isError: true });
      }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default:
      if (msg.method.startsWith("notifications/")) return null;
      return isNote ? null : fail(-32601, "Method not found: " + msg.method);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const path = new URL(req.url).pathname;
  if (/oauth-protected-resource/.test(path)) {
    return json({
      resource: FN_URL,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: ["openid", "email", "profile", "offline_access"],
      resource_name: "Northern Wolves App",
    });
  }
  if (/oauth-authorization-server|openid-configuration/.test(path)) {
    const r = await fetch(PUBLIC_URL + "/.well-known/oauth-authorization-server/auth/v1");
    return new Response(await r.text(), { status: r.status, headers: { ...CORS, "Content-Type": "application/json" } });
  }
  if (req.method === "GET") {
    // No server-initiated stream; JSON responses only.
    const c = await userCtx(req);
    if (c instanceof Response) return c;
    return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST" } });
  }
  if (req.method === "DELETE") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: CORS });

  let body: any;
  try { body = await req.json(); } catch (_e) { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  const ctx = await userCtx(req);
  if (ctx instanceof Response) return ctx;

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m, ctx)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, ctx);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
});

// ════════════════════════════════════════════════════════════════════════════════════════════
// Tools
// ════════════════════════════════════════════════════════════════════════════════════════════

type Ctx = { db: SupabaseClient; token: string; user: any; profile: any };
type ToolDef = { name: string; title: string; description: string; inputSchema: any; annotations?: any; run: (a: any, c: Ctx) => Promise<unknown> };

const APP = "https://app.northernwolvesac.com/";
const NW_DRIVE_URL = "https://script.google.com/macros/s/AKfycbxPvr8QooEcdcxt937V49-Y_o9lz5-qQUQqjnaGr5mcabxOr9iZbkP3yxN9O2T09NoW/exec";
// project_files categories that hold money (contracts, POs) — never listed, read or written here
// 'other' is where the invoicing pages and the Drive browser put pay apps, invoices and lien waivers (49 of 139 on 12/14/2026)
const BLOCKED_CATS = ["contracts", "purchase-orders", "other"];
const FILE_CATS = ["drawings", "quotes", "rfi", "specs", "permits", "submittals", "leveling_sheet", "close_out", "photos", "manuals", "warranties", "reports", "change-orders"];
// files Claude may delete: CO / submittal / RFI documents and close-out documents (Ruslan 12/11/2026)
const DELETABLE_CATS = ["change-orders", "submittals", "rfi", "close_out", "manuals", "warranties"];
const BILLING_PATH = /invoice|pay\s*app|payapp|\bapp\s*#|applications?\s+for\s+payment|payment|billing|requisition|\baia\b|g70[23]|contract(?!\s*draw)|purchase\s*order|\bpos?\b|\bpo\s*#|retainage|lien|waiver|schedule\s+of\s+values|\bsov\b|payroll|certified\s+payroll|letter\s+of\s+intent|\bloi\b/i;
const billingFile = (f: any) => BILLING_PATH.test(String(f.filename || "") + " " + String(f.notes || ""));

const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const num = (description: string) => ({ type: "number", description });
const RO = { readOnlyHint: true, openWorldHint: false };
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DEL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); // YYYY-MM-DD
}
function isoDate(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  throw new Error(`Date "${s}" not understood — use MM/DD/YYYY`);
}
function us(d: unknown): string {
  const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : String(d || "");
}
function rnd4() { const c = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; for (let i = 0; i < 4; i++) s += c[Math.floor(Math.random() * c.length)]; return s; }
function money(n: number) { const a = Math.abs(n); return (n < 0 ? "-$" : "$") + a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function n0(v: unknown) { const x = parseFloat(String(v ?? "").replace(/[$,\s]/g, "")); return isFinite(x) ? x : 0; }
function must<T>(r: { data: T; error: any }, what: string): T {
  if (r.error) throw new Error(`${what}: ${r.error.message}${/permission|policy|row-level/i.test(r.error.message) ? " (your app role does not allow this)" : ""}`);
  return r.data;
}
function words(q: unknown) { return String(q || "").trim().replace(/[,()%*\\]/g, " ").split(/\s+/).filter(Boolean).slice(0, 6); }
function stripMoney(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (/contract|value|amount|cost|price|budget|billing|billed|retain|invoice|revenue|profit|margin|labor_base|man_hours|rate/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

async function getProject(c: Ctx, id: string) {
  if (!id) throw new Error("project_id is required (use find_projects)");
  const p = must(await c.db.from("projects").select("*").eq("id", id).maybeSingle(), "Project") as Record<string, any> | null;
  if (!p) throw new Error("Project not found or not visible to you");
  return p;
}
function customerOf(p: Record<string, any>) {
  if (p.gc_name) return String(p.gc_name);
  const m = String(p.notes || "").match(/Customer:\s*(.+)/i);
  return m ? m[1].trim() : "";
}
function projectAddress(p: Record<string, any>) {
  return [p.address, [p.city, p.state].filter(Boolean).join(", "), p.zip].filter(Boolean).join(", ");
}

async function drive(c: Ctx, body: Record<string, unknown>) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 110000);
  try {
    const r = await fetch(NW_DRIVE_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ ...body, token: c.token }), signal: ctrl.signal, redirect: "follow" });
    const txt = await r.text();
    let j: any; try { j = JSON.parse(txt); } catch (_e) { throw new Error("Drive proxy answered with a non-JSON page (" + r.status + ")"); }
    if (j && j.success === false) throw new Error(j.error || "Drive error");
    if (j && j.ok === false) throw new Error("Drive proxy error: " + (j.error || j.skipped || "unknown"));
    return j;
  } finally { clearTimeout(t); }
}

// ── change orders (reports, report_type 'change-order') ─────────────────────────────────────
const coLineProps = {
  parts: { type: "array", description: "Material lines (replace all material lines)", items: S({ desc: str("Description"), qty: num("Quantity (default 1)"), cost: num("Unit cost $") }, ["desc"]) },
  labor: { type: "array", description: "Field labor lines", items: S({ tech: str("Trade / tech, e.g. 'Mechanic'"), hrs: num("Hours"), rate: num("Rate $/hr") }, ["hrs"]) },
  pm: { type: "array", description: "Project management hours", items: S({ tech: str("Who / role"), hrs: num("Hours"), rate: num("Rate $/hr") }, ["hrs"]) },
  subs: { type: "array", description: "Subcontractor lines", items: S({ name: str("Sub name"), trade: str("Trade"), cost: num("Cost $"), desc: str("Scope") }, ["cost"]) },
  custom: { type: "array", description: "Custom free-scope lines", items: S({ desc: str("Description"), cost: num("Amount $"), notes: str("Notes") }, ["desc"]) },
};
const coFieldProps = {
  description: str("Description of the change (scope)"),
  reason: str("Reason for the change"),
  impact: str("Impact on the work"),
  co_number: str("CO number shown on the document (leave empty; the PM sets it in the app)"),
  date: str("CO date MM/DD/YYYY (default today)"),
  original_ref: str("Original contract / PO reference"),
  co_type: str("'charge' (default) or 'credit' — for a credit give positive amounts", { enum: ["charge", "credit"] }),
  cost_mode: str("'itemized' (default) or 'lump'", { enum: ["itemized", "lump"] }),
  lump_sum: num("Lump-sum amount $ when cost_mode is 'lump'"),
  add_days: num("Estimated additional days"),
  new_target: str("New target completion MM/DD/YYYY"),
  schedule_notes: str("Schedule notes"),
  priority: str("Critical / High / Standard / Low", { enum: ["Critical", "High", "Standard", "Low"] }),
  contact: str("Customer contact name"),
  phone: str("Customer contact phone"),
  client_email: str("Customer contact e-mail"),
  ...coLineProps,
};
function coApply(fd: Record<string, any>, a: Record<string, any>) {
  const map: Record<string, string> = { description: "changeDesc", reason: "changeReason", impact: "impactDesc", co_number: "coNumber", original_ref: "originalRef",
    co_type: "coType", cost_mode: "costMode", schedule_notes: "scheduleNotes", priority: "priority", contact: "contact", phone: "phone", client_email: "clientEmail" };
  for (const [k, f] of Object.entries(map)) if (a[k] !== undefined) fd[f] = String(a[k] ?? "");
  if (a.date !== undefined) fd.coDate = isoDate(a.date) || nyToday();
  if (a.new_target !== undefined) fd.newTarget = isoDate(a.new_target);
  if (a.add_days !== undefined) fd.addDays = a.add_days === null ? "" : String(a.add_days);
  if (a.lump_sum !== undefined) fd.lumpSumAmount = a.lump_sum === null ? "" : String(a.lump_sum);
  const s = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  if (a.parts) fd._parts = a.parts.map((x: any) => ({ desc: s(x.desc), qty: s(x.qty ?? 1), cost: s(x.cost) }));
  if (a.labor) fd._labor = a.labor.map((x: any) => ({ tech: s(x.tech), hrs: s(x.hrs), rate: s(x.rate) }));
  if (a.pm) fd._pm = a.pm.map((x: any) => ({ tech: s(x.tech), hrs: s(x.hrs), rate: s(x.rate) }));
  if (a.subs) fd._subs = a.subs.map((x: any) => ({ name: s(x.name), trade: s(x.trade), cost: s(x.cost), desc: s(x.desc) }));
  if (a.custom) fd._custom = a.custom.map((x: any) => ({ desc: s(x.desc), cost: s(x.cost), notes: s(x.notes) }));
  // same arithmetic as change-order.html calcCosts (OH 13% + profit 10% on materials only when ohpMode 'show')
  const parts = (fd._parts || []).reduce((t: number, x: any) => t + (n0(x.qty) || 1) * n0(x.cost), 0);
  const labor = (fd._labor || []).reduce((t: number, x: any) => t + n0(x.hrs) * n0(x.rate), 0);
  const pm = (fd._pm || []).reduce((t: number, x: any) => t + n0(x.hrs) * n0(x.rate), 0);
  const subs = (fd._subs || []).reduce((t: number, x: any) => t + n0(x.cost), 0);
  const custom = (fd._custom || []).reduce((t: number, x: any) => t + n0(x.cost), 0);
  const ohp = fd.ohpMode === "show" ? parts * 0.13 + parts * 1.13 * 0.10 : 0;
  let total = fd.costMode === "lump" ? n0(fd.lumpSumAmount) : parts + labor + pm + subs + custom + ohp;
  if (fd.coType === "credit") total = -Math.abs(total);
  fd.costTotal = money(total);
  return fd;
}
function coBrief(r: any) {
  const fd = r.form_data || {};
  return { id: r.id, report_number: r.report_number, co_number: fd.coNumber || "", date: us(fd.coDate || r.report_date), status: fd._coStatus || r.status,
    revision: fd._revisionNumber || 1, type: fd.coType || "charge", total: fd.costTotal || "", description: String(fd.changeDesc || "").slice(0, 160),
    author: r.tech_name || "", app_link: APP + "change-order.html?edit=" + r.id };
}
async function getReport(c: Ctx, id: string, type: string) {
  const row = must(await c.db.from("reports").select("*").eq("id", id).eq("report_type", type).maybeSingle(), "Read") as Record<string, any> | null;
  if (!row) throw new Error("Not found or not visible to you");
  return row;
}
function cleanForm(fd: Record<string, any>) {
  const out = { ...fd };
  if (out._photos) out._photos = Object.fromEntries(Object.entries(out._photos).map(([k, v]: any) => [k, (v || []).map((p: any) => ({ name: p.name, url: p.driveUrl || p.downloadUrl || "" }))]));
  delete out.aiSummary;
  return out;
}

// ── RFIs (reports, report_type 'rfi') ───────────────────────────────────────────────────────
const rfiFieldProps = {
  subject: str("RFI subject"),
  question: str("The question"),
  suggestion: str("Suggested solution"),
  rfi_number: str("RFI number shown on the document"),
  date: str("RFI date MM/DD/YYYY (default today)"),
  to_company: str("To company (GC / engineer)"),
  to_name: str("To person"),
  to_email: str("To e-mail"),
  spec_section: str("Spec section"),
  drawing_ref: str("Drawing reference"),
  priority: str("Normal / Urgent / Critical", { enum: ["Normal", "Urgent", "Critical"] }),
  response_date: str("Response needed by MM/DD/YYYY"),
};
function rfiApply(fd: Record<string, any>, a: Record<string, any>) {
  const map: Record<string, string> = { subject: "rfiSubject", question: "question", suggestion: "suggestion", rfi_number: "rfiNumber", to_company: "toCompany",
    to_name: "toName", to_email: "toEmail", spec_section: "specSection", drawing_ref: "drawingRef", priority: "rfiPriority" };
  for (const [k, f] of Object.entries(map)) if (a[k] !== undefined) fd[f] = String(a[k] ?? "");
  if (a.date !== undefined) fd.rfiDate = isoDate(a.date) || nyToday();
  if (a.response_date !== undefined) fd.responseDate = isoDate(a.response_date);
  return fd;
}
function rfiBrief(r: any) {
  const fd = r.form_data || {};
  return { id: r.id, report_number: r.report_number, rfi_number: fd.rfiNumber || "", date: us(fd.rfiDate || r.report_date), status: fd._rfiStatus || r.status,
    subject: fd.rfiSubject || "", to: fd.toCompany || "", response_needed: us(fd.responseDate), revision_of: fd._revisionOf || null,
    author: r.tech_name || "", app_link: APP + "rfi.html?edit=" + r.id };
}

// ── submittals / IOM / warranty (submittals table) ─────────────────────────────────────────
const KIND_PREFIX: Record<string, string> = { submittal: "SUB", iom: "IOM", warranty: "W" };
function subBrief(s: any) {
  const p = KIND_PREFIX[s.kind] || "SUB";
  const page = s.kind === "warranty" ? "warranty.html?" : s.kind === "iom" ? "submittal.html?kind=iom&" : "submittal.html?";
  return { id: s.id, kind: s.kind, label: `${p}-${String(s.number).padStart(3, "0")}${s.revision ? " R" + s.revision : ""}`, number: s.number, revision: s.revision,
    title: s.title, status: s.status, spec_section: s.spec_section || "", type: s.submittal_type || "", to: s.to_company || "", due: us(s.due_date),
    sent: s.sent_at ? us(String(s.sent_at).slice(0, 10)) : "", file: s.drive_url || "",
    app_link: APP + page + "project=" + s.project_id + "&id=" + s.id + (s.status === "draft" ? "&edit=1" : "") };
}
const subFieldProps = {
  title: str("Title, e.g. 'AC Units RTU-1 to RTU-3'"),
  spec_section: str("Spec section"),
  submittal_type: str("Product Data / Shop Drawings / Samples / IOM / O&M Manual / Warranty / Test / TAB Report / Certificates / Other"),
  action_requested: str("Action requested, e.g. 'Approval'"),
  manufacturer: str("Manufacturer"),
  model: str("Model"),
  description: str("Description"),
  notes: str("Notes"),
  to_company: str("To company"),
  to_attention: str("Attention"),
  to_email: str("To e-mail"),
  to_address: str("To address"),
  due_date: str("Due date MM/DD/YYYY"),
};
function subApply(row: Record<string, any>, a: Record<string, any>) {
  for (const k of ["title", "spec_section", "submittal_type", "action_requested", "manufacturer", "model", "description", "notes", "to_company", "to_attention", "to_email", "to_address"]) {
    if (a[k] !== undefined) row[k] = a[k] === null ? null : String(a[k]);
  }
  if (a.due_date !== undefined) row.due_date = isoDate(a.due_date) || null;
  return row;
}
async function getSubmittal(c: Ctx, id: string) {
  const s = must(await c.db.from("submittals").select("*").eq("id", id).maybeSingle(), "Submittal") as any;
  if (!s) throw new Error("Not found or not visible to you");
  return s;
}

function fileBrief(f: any) {
  return { id: f.id, name: f.filename, category: f.category, size_kb: f.size_bytes ? Math.round(f.size_bytes / 1024) : null, type: f.content_type || "",
    uploaded: us(String(f.created_at || "").slice(0, 10)), notes: f.notes || "", link: f.drive_url || (f.drive_id ? `https://drive.google.com/file/d/${f.drive_id}/view` : "") };
}
async function getFileRow(c: Ctx, id: string) {
  const f = must(await c.db.from("project_files").select("*").eq("id", id).maybeSingle(), "File") as any;
  if (!f || !f.project_id) throw new Error("File not found or not a project file");
  if (BLOCKED_CATS.includes(f.category) || billingFile(f)) throw new Error("Billing, contract and purchase-order files are not available through Claude");
  return f as Record<string, any>;
}

const TOOLS: ToolDef[] = [
  {
    name: "whoami", title: "Who am I", annotations: RO,
    description: "The signed-in app user (name, e-mail, role) and what this connector may do.",
    inputSchema: S({}),
    run: async (_a, c) => ({ name: c.profile.full_name, email: c.profile.email, role: c.profile.role,
      rules: "Drafts only (a person sends from the app). Deletes: COs, submittals, RFIs, close-out docs. No billing / pay apps / invoices / contract values." }),
  },
  {
    name: "find_projects", title: "Find projects", annotations: RO,
    description: "Search projects by name, short code, address, city, PM or customer. Returns project ids for the other tools.",
    inputSchema: S({ query: str("Words to match (empty = all)"), status: str("active / on-hold / completed / cancelled (default any)"), limit: num("Max rows (default 25)") }),
    run: async (a, c) => {
      let q = c.db.from("projects").select("*").order("project_name").limit(Math.min(Number(a.limit) || 25, 200));
      if (a.status) q = q.eq("status", a.status);
      for (const w of words(a.query)) q = q.or(`project_name.ilike.%${w}%,short_code.ilike.%${w}%,address.ilike.%${w}%,city.ilike.%${w}%,pm_name.ilike.%${w}%,notes.ilike.%${w}%`);
      const rows = must(await q, "Projects") as any[];
      return rows.map((p) => ({ id: p.id, name: p.project_name, code: p.short_code || "", status: p.status, pm: p.pm_name || "", customer: customerOf(p), address: projectAddress(p) }));
    },
  },
  {
    name: "get_project", title: "Project details", annotations: RO,
    description: "One project (no money fields) with counts of COs, RFIs, submittals and files by category.",
    inputSchema: S({ project_id: str("Project id") }, ["project_id"]),
    run: async (a, c) => {
      const p = await getProject(c, a.project_id);
      const [cos, rfis, subs, files] = await Promise.all([
        c.db.from("reports").select("id", { count: "exact", head: true }).eq("report_type", "change-order").eq("form_data->>_projectId", a.project_id),
        c.db.from("reports").select("id", { count: "exact", head: true }).eq("report_type", "rfi").eq("form_data->>_projectId", a.project_id),
        c.db.from("submittals").select("kind").eq("project_id", a.project_id),
        c.db.from("project_files").select("category, filename, notes").eq("project_id", a.project_id),
      ]);
      const byCat: Record<string, number> = {};
      for (const f of (files.data || []) as any[]) if (!BLOCKED_CATS.includes(f.category) && !billingFile(f)) byCat[f.category] = (byCat[f.category] || 0) + 1;
      const byKind: Record<string, number> = {};
      for (const s of (subs.data || []) as any[]) byKind[s.kind] = (byKind[s.kind] || 0) + 1;
      return { project: stripMoney(p), customer: customerOf(p), change_orders: cos.count ?? 0, rfis: rfis.count ?? 0, submittals: byKind, files: byCat,
        app_link: APP + "projects.html?id=" + p.id };
    },
  },

  // change orders
  {
    name: "list_change_orders", title: "List change orders", annotations: RO,
    description: "Change orders of a project (newest first) with status, total and app link.",
    inputSchema: S({ project_id: str("Project id") }, ["project_id"]),
    run: async (a, c) => {
      const rows = must(await c.db.from("reports").select("id, report_number, report_date, status, tech_name, form_data, created_at").eq("report_type", "change-order")
        .eq("form_data->>_projectId", a.project_id).order("created_at", { ascending: false }), "COs") as any[];
      return rows.map(coBrief);
    },
  },
  {
    name: "get_change_order", title: "Read a change order", annotations: RO,
    description: "Full content of one change order (scope, lines, totals, status, revision).",
    inputSchema: S({ id: str("CO id (from list_change_orders)") }, ["id"]),
    run: async (a, c) => { const r = await getReport(c, a.id, "change-order"); return { ...coBrief(r), form: cleanForm(r.form_data || {}) }; },
  },
  {
    name: "create_change_order_draft", title: "Create CO draft", annotations: WR,
    description: "Create a DRAFT change order on a project. Nothing is sent: the PM opens the returned app link, reviews, and saves/sends from the app.",
    inputSchema: S({ project_id: str("Project id"), ...coFieldProps }, ["project_id", "description"]),
    run: async (a, c) => {
      const p = await getProject(c, a.project_id);
      const today = nyToday();
      const reportNo = "CO-" + today.replace(/-/g, "") + "-" + rnd4();
      const fd = coApply({
        reportId: reportNo, coDate: today, coNumber: "", projectName: p.project_name, originalRef: "", custName: customerOf(p), address: projectAddress(p),
        contact: "", phone: "", clientEmail: "", changeReason: "", changeDesc: "", impactDesc: "", addDays: "", newTarget: "", scheduleNotes: "",
        priority: "Standard", coStatus: "Proposed", requestedBy: c.profile.full_name || "", approvedBy: "", custPrintName: "",
        costMode: "itemized", coType: "charge", lumpSumAmount: "", ohpMode: "hide",
        _projectId: p.id, _cloudId: null, _revisionNumber: 1, _coStatus: "draft", _parts: [], _labor: [], _subs: [], _custom: [], _pm: [], _photos: {},
        _createdVia: "claude",
      }, a);
      const row = must(await c.db.from("reports").insert({ report_number: reportNo, report_type: "change-order", report_date: fd.coDate, customer_name: fd.custName,
        tech_name: fd.requestedBy, tech_id: c.user.id, form_data: fd, status: "draft" }).select("id").single(), "Create CO draft") as any;
      await c.db.from("reports").update({ form_data: { ...fd, _cloudId: row.id } }).eq("id", row.id).eq("status", "draft");
      return { created: "draft", id: row.id, report_number: reportNo, total: fd.costTotal, app_link: APP + "change-order.html?edit=" + row.id,
        next: "Open the app link to review, add photos/backup and Save/Send. Nothing was sent." };
    },
  },
  {
    name: "update_change_order_draft", title: "Edit CO draft", annotations: WR,
    description: "Change fields or lines of a DRAFT change order. A line array replaces the existing lines of that kind. Submitted COs are revised in the app, not here.",
    inputSchema: S({ id: str("CO id"), ...coFieldProps }, ["id"]),
    run: async (a, c) => {
      const r = await getReport(c, a.id, "change-order");
      if (r.status !== "draft") throw new Error(`This CO is '${r.status}', not a draft — revise it in the app: ${APP}change-order.html?edit=${r.id}`);
      const fd = coApply({ ...(r.form_data || {}) }, a);
      const up = must(await c.db.from("reports").update({ form_data: fd, report_date: fd.coDate || r.report_date }).eq("id", r.id).eq("status", "draft").select("id"), "Update CO draft") as any[];
      if (!up.length) throw new Error("Not updated (the draft is not yours, or it is no longer a draft)");
      return { updated: "draft", id: r.id, total: fd.costTotal, app_link: APP + "change-order.html?edit=" + r.id };
    },
  },
  {
    name: "delete_change_order_draft", title: "Delete CO draft", annotations: DEL,
    description: "Delete a DRAFT change order (same as Delete draft in the app). Submitted COs are voided in the app instead. Ask the user to confirm first.",
    inputSchema: S({ id: str("CO id") }, ["id"]),
    run: async (a, c) => {
      const r = await getReport(c, a.id, "change-order");
      if (r.status !== "draft") throw new Error(`This CO is '${r.status}' — only drafts can be deleted here; void it in the app instead.`);
      const d = must(await c.db.from("reports").delete().eq("id", r.id).eq("status", "draft").select("id"), "Delete CO draft") as any[];
      if (!d.length) throw new Error("Not deleted — your app role cannot delete COs (ask an admin)");
      // the app's Delete draft also removes the draft line the CO put on the prime contract
      if (r.report_number) await c.db.from("aia_change_orders").delete().eq("source_report_number", r.report_number).eq("status", "draft");
      return { deleted: r.report_number };
    },
  },

  // RFIs
  {
    name: "list_rfis", title: "List RFIs", annotations: RO,
    description: "RFIs of a project (newest first) with status and app link.",
    inputSchema: S({ project_id: str("Project id") }, ["project_id"]),
    run: async (a, c) => {
      const rows = must(await c.db.from("reports").select("id, report_number, report_date, status, tech_name, form_data, created_at").eq("report_type", "rfi")
        .eq("form_data->>_projectId", a.project_id).order("created_at", { ascending: false }), "RFIs") as any[];
      return rows.map(rfiBrief);
    },
  },
  {
    name: "get_rfi", title: "Read an RFI", annotations: RO,
    description: "Full content of one RFI including any response.",
    inputSchema: S({ id: str("RFI id") }, ["id"]),
    run: async (a, c) => { const r = await getReport(c, a.id, "rfi"); return { ...rfiBrief(r), form: cleanForm(r.form_data || {}) }; },
  },
  {
    name: "create_rfi_draft", title: "Create RFI draft", annotations: WR,
    description: "Create a DRAFT RFI on a project. Nothing is sent: the user opens the app link, reviews and sends from the app.",
    inputSchema: S({ project_id: str("Project id"), ...rfiFieldProps }, ["project_id", "subject", "question"]),
    run: async (a, c) => {
      const p = await getProject(c, a.project_id);
      const today = nyToday();
      const reportNo = "RFI-" + today.replace(/-/g, "") + "-" + rnd4();
      const fd = rfiApply({
        reportId: reportNo, rfiDate: today, rfiNumber: "", projectName: p.project_name, rfiSubject: "", fromCompany: "Northern Wolves Air Conditioning",
        fromName: c.profile.full_name || "", fromEmail: c.profile.email || "", fromPhone: "", toCompany: customerOf(p), toName: "", toEmail: "",
        rfiPriority: "Normal", responseDate: "", specSection: "", drawingRef: "", question: "", suggestion: "", responseText: "", responseReceivedDate: "",
        respondedBy: "", rfiStatus: "Open", submitterName: c.profile.full_name || "", _projectId: p.id, _rfiStatus: "draft", _createdVia: "claude",
      }, a);
      const row = must(await c.db.from("reports").insert({ report_number: reportNo, report_type: "rfi", report_date: fd.rfiDate, customer_name: fd.toCompany,
        tech_name: fd.submitterName, tech_id: c.user.id, form_data: fd, status: "draft" }).select("id").single(), "Create RFI draft") as any;
      return { created: "draft", id: row.id, report_number: reportNo, app_link: APP + "rfi.html?edit=" + row.id, next: "Open the app link to review, attach backup and send. Nothing was sent." };
    },
  },
  {
    name: "update_rfi_draft", title: "Edit RFI draft", annotations: WR,
    description: "Change fields of a DRAFT RFI.",
    inputSchema: S({ id: str("RFI id"), ...rfiFieldProps }, ["id"]),
    run: async (a, c) => {
      const r = await getReport(c, a.id, "rfi");
      if (r.status !== "draft") throw new Error(`This RFI is '${r.status}', not a draft — change it in the app: ${APP}rfi.html?edit=${r.id}`);
      const fd = rfiApply({ ...(r.form_data || {}) }, a);
      const up = must(await c.db.from("reports").update({ form_data: fd, report_date: fd.rfiDate || r.report_date, customer_name: fd.toCompany || r.customer_name })
        .eq("id", r.id).eq("status", "draft").select("id"), "Update RFI draft") as any[];
      if (!up.length) throw new Error("Not updated (not yours, or no longer a draft)");
      return { updated: "draft", id: r.id, app_link: APP + "rfi.html?edit=" + r.id };
    },
  },
  {
    name: "delete_rfi", title: "Delete RFI", annotations: DEL,
    description: "Delete an RFI. Ask the user to confirm first (cannot be undone).",
    inputSchema: S({ id: str("RFI id") }, ["id"]),
    run: async (a, c) => {
      const r = await getReport(c, a.id, "rfi");
      const d = must(await c.db.from("reports").delete().eq("id", r.id).eq("report_type", "rfi").select("id"), "Delete RFI") as any[];
      if (!d.length) throw new Error("Not deleted — your app role cannot delete RFIs (ask an admin)");
      return { deleted: r.report_number, rfi_number: (r.form_data || {}).rfiNumber || "" };
    },
  },

  // submittals, IOM, warranty
  {
    name: "list_submittals", title: "List submittals", annotations: RO,
    description: "Submittals (kind 'submittal'), O&M / IOM manuals ('iom') and warranty letters ('warranty') of a project, with revisions and status.",
    inputSchema: S({ project_id: str("Project id"), kind: str("submittal / iom / warranty (default all)", { enum: ["submittal", "iom", "warranty"] }) }, ["project_id"]),
    run: async (a, c) => {
      let q = c.db.from("submittals").select("*").eq("project_id", a.project_id).order("kind").order("number").order("revision");
      if (a.kind) q = q.eq("kind", a.kind);
      return (must(await q, "Submittals") as any[]).map(subBrief);
    },
  },
  {
    name: "get_submittal", title: "Read a submittal", annotations: RO,
    description: "Full record of one submittal / IOM / warranty.",
    inputSchema: S({ id: str("Submittal id") }, ["id"]),
    run: async (a, c) => {
      const s = await getSubmittal(c, a.id);
      const data = { ...(s.data || {}) }; if (data.proc) data.proc = stripMoney(data.proc);
      return { ...subBrief(s), record: { ...s, data } };
    },
  },
  {
    name: "create_submittal_draft", title: "Create submittal draft", annotations: WR,
    description: "Create a DRAFT submittal (or O&M/IOM manual) with the next number on the project. The user opens the app link, adds the vendor PDFs, builds the package and sends it from the app.",
    inputSchema: S({ project_id: str("Project id"), kind: str("submittal (default) or iom", { enum: ["submittal", "iom"] }), ...subFieldProps }, ["project_id", "title"]),
    run: async (a, c) => {
      const p = await getProject(c, a.project_id);
      const kind = a.kind === "iom" ? "iom" : "submittal";
      const last = must(await c.db.from("submittals").select("number").eq("project_id", p.id).eq("kind", kind).order("number", { ascending: false }).limit(1), "Numbers") as any[];
      const number = (last[0]?.number || 0) + 1;
      const row = subApply({ project_id: p.id, kind, number, revision: 0, status: "draft", to_company: customerOf(p), created_by: c.user.id,
        created_by_name: c.profile.full_name || "", data: { created_via: "claude" } }, a);
      const ins = must(await c.db.from("submittals").insert(row).select("*").single(), "Create submittal draft") as any;
      return { created: "draft", ...subBrief(ins), next: "Open the app link, add the vendor PDFs and build/send the package. Nothing was sent." };
    },
  },
  {
    name: "update_submittal_draft", title: "Edit submittal draft", annotations: WR,
    description: "Change fields of a DRAFT submittal / IOM.",
    inputSchema: S({ id: str("Submittal id"), ...subFieldProps }, ["id"]),
    run: async (a, c) => {
      const s = await getSubmittal(c, a.id);
      if (s.status !== "draft") throw new Error(`This one is '${s.status}', not a draft — change it in the app, or use create_submittal_revision for a resubmission.`);
      const up = must(await c.db.from("submittals").update({ ...subApply({}, a), updated_at: new Date().toISOString() }).eq("id", s.id).eq("status", "draft").select("*"), "Update") as any[];
      if (!up.length) throw new Error("Not updated (your role cannot change submittals)");
      return { updated: "draft", ...subBrief(up[0]) };
    },
  },
  {
    name: "create_submittal_revision", title: "Start a resubmission", annotations: WR,
    description: "Start the next revision (R+1) of a submittal / IOM as a DRAFT, copying its fields (for 'revise & resubmit'). Optional field changes apply to the new revision.",
    inputSchema: S({ id: str("Submittal id to revise"), ...subFieldProps }, ["id"]),
    run: async (a, c) => {
      const s = await getSubmittal(c, a.id);
      if (s.kind === "warranty") throw new Error("Warranty letters are revised in the app (warranty.html).");
      const top = must(await c.db.from("submittals").select("revision").eq("project_id", s.project_id).eq("kind", s.kind).eq("number", s.number).order("revision", { ascending: false }).limit(1), "Revisions") as any[];
      const row: Record<string, any> = {};
      for (const k of ["project_id", "kind", "number", "title", "spec_section", "submittal_type", "action_requested", "manufacturer", "model", "description", "notes",
        "to_company", "to_attention", "to_email", "to_address", "due_date"]) row[k] = s[k];
      Object.assign(row, { revision: (top[0]?.revision ?? s.revision) + 1, status: "draft", created_by: c.user.id, created_by_name: c.profile.full_name || "",
        data: { created_via: "claude", from_id: s.id } });
      subApply(row, a);
      const ins = must(await c.db.from("submittals").insert(row).select("*").single(), "Create revision") as any;
      return { created: "draft revision", ...subBrief(ins), revises: subBrief(s).label };
    },
  },
  {
    name: "delete_submittal", title: "Delete submittal / IOM / warranty", annotations: DEL,
    description: "Delete a submittal, O&M/IOM manual or warranty letter and its PDF (moved to Drive trash), same as Delete in the app. Ask the user to confirm first.",
    inputSchema: S({ id: str("Submittal id") }, ["id"]),
    run: async (a, c) => {
      const s = await getSubmittal(c, a.id);
      const d = must(await c.db.from("submittals").delete().eq("id", s.id).select("id"), "Delete") as any[];
      if (!d.length) throw new Error("Not deleted — your app role cannot delete submittals");
      if (s.drive_id) {
        try { await drive(c, { action: "delete_file", fileId: s.drive_id }); } catch (_e) { /* file may be gone already */ }
        await c.db.from("project_files").delete().eq("drive_id", s.drive_id);
      }
      return { deleted: subBrief(s).label, title: s.title };
    },
  },

  // files
  {
    name: "list_files", title: "List project files", annotations: RO,
    description: "Files saved on a project in the app (drawings, specs, RFIs, submittals, close-out, photos, reports, quotes...). Billing, contract and purchase-order files are not shown.",
    inputSchema: S({ project_id: str("Project id"), category: str("Only this category", { enum: FILE_CATS }), search: str("Words in the file name"), limit: num("Max rows (default 100)") }, ["project_id"]),
    run: async (a, c) => {
      let q = c.db.from("project_files").select("*").eq("project_id", a.project_id).not("category", "in", `(${BLOCKED_CATS.join(",")})`)
        .order("created_at", { ascending: false }).limit(Math.min(Number(a.limit) || 100, 500));
      if (a.category) q = q.eq("category", a.category);
      for (const w of words(a.search)) q = q.ilike("filename", `%${w}%`);
      return (must(await q, "Files") as any[]).filter((f) => !billingFile(f)).map(fileBrief);
    },
  },
  {
    name: "list_closeout_docs", title: "List close-out documents", annotations: RO,
    description: "Close-out package of a project: close-out files, O&M/IOM manuals and warranties (files and the IOM / warranty letters).",
    inputSchema: S({ project_id: str("Project id") }, ["project_id"]),
    run: async (a, c) => {
      const [f, s] = await Promise.all([
        c.db.from("project_files").select("*").eq("project_id", a.project_id).in("category", ["close_out", "manuals", "warranties"]).order("created_at", { ascending: false }),
        c.db.from("submittals").select("*").eq("project_id", a.project_id).in("kind", ["iom", "warranty"]).order("kind").order("number").order("revision"),
      ]);
      return { files: (must(f, "Files") as any[]).filter((x) => !billingFile(x)).map(fileBrief), letters: (must(s, "IOM / warranty") as any[]).map(subBrief) };
    },
  },
  {
    name: "get_file", title: "Get a file", annotations: RO,
    description: "Link to a project file. With include_content=true (files up to 8 MB) the file itself is returned so you can read it (PDF, image, text).",
    inputSchema: S({ file_id: str("File id (from list_files)"), include_content: { type: "boolean", description: "Return the file content too" } }, ["file_id"]),
    run: async (a, c) => {
      const f = await getFileRow(c, a.file_id);
      const brief = fileBrief(f);
      if (!a.include_content) return brief;
      if (!f.drive_id) return { ...brief, note: "Content is only available for Drive files; use the link." };
      if (f.size_bytes && f.size_bytes > 8 * 1024 * 1024) return { ...brief, note: "Larger than 8 MB — use the link." };
      const j = await drive(c, { action: "file_data", fileId: f.drive_id });
      const b64 = j.data || j.fileData || j.base64 || "";
      const mime = j.mimeType || f.content_type || "application/octet-stream";
      if (!b64) return { ...brief, note: "The Drive proxy returned no content; use the link." };
      const content: any[] = [{ type: "text", text: JSON.stringify(brief) }];
      if (/^image\//.test(mime)) content.push({ type: "image", data: b64, mimeType: mime });
      else if (/^text\/|json|csv|xml/.test(mime)) content.push({ type: "text", text: new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))) });
      else content.push({ type: "resource", resource: { uri: brief.link || `nw-file:${f.id}`, mimeType: mime, blob: b64 } });
      return { __content: content };
    },
  },
  {
    name: "upload_file", title: "Upload a file to a project", annotations: WR,
    description: "Save a file into the project's Google Drive folder (by category) and list it on the project in the app. Give text content, or base64 for binary files (max 25 MB).",
    inputSchema: S({
      project_id: str("Project id"),
      category: str("Folder / category", { enum: FILE_CATS }),
      file_name: str("File name with extension, e.g. 'RFI-12 sketch.pdf'"),
      text: str("Text content (for .txt/.csv/.md/.html files)"),
      content_base64: str("Base64 file content (for PDFs, images, Office files)"),
      mime_type: str("MIME type, e.g. application/pdf (guessed from the name when empty)"),
      subfolder: str("Optional sub-folder inside the category folder"),
      notes: str("Optional note shown with the file"),
    }, ["project_id", "category", "file_name"]),
    run: async (a, c) => {
      if (!FILE_CATS.includes(a.category)) throw new Error("Category not allowed");
      if (BILLING_PATH.test(String(a.file_name))) throw new Error("Billing / contract / PO files are not handled through Claude — upload them in the app");
      const p = await getProject(c, a.project_id);
      let b64 = String(a.content_base64 || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
      if (!b64 && typeof a.text === "string") { const bytes = new TextEncoder().encode(a.text); let bin = ""; for (const x of bytes) bin += String.fromCharCode(x); b64 = btoa(bin); }
      if (!b64) throw new Error("Give text or content_base64");
      const size = Math.floor(b64.length * 3 / 4);
      if (size > 25 * 1024 * 1024) throw new Error("File too large for the connector (25 MB) — upload it in the app");
      const ext = String(a.file_name).split(".").pop()!.toLowerCase();
      const guess: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", csv: "text/csv", md: "text/markdown",
        html: "text/html", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
      const mime = a.mime_type || guess[ext] || "application/octet-stream";
      const j = await drive(c, { action: "upload_file", projectName: p.project_name, projectId: p.id, fileName: a.file_name, fileData: b64, mimeType: mime, category: a.category, subfolder: a.subfolder || "" });
      const df = j.file || {};
      const ins = must(await c.db.from("project_files").insert({ project_id: p.id, filename: a.file_name, storage_path: null, category: a.category, size_bytes: size,
        content_type: mime, notes: a.notes || null, uploaded_by: c.user.id, drive_id: df.id, drive_url: df.viewUrl || df.url }).select("*").single(), "Save file row") as any;
      return { uploaded: fileBrief(ins), folder: df.folderName || "" };
    },
  },
  {
    name: "delete_file", title: "Delete a CO / RFI / submittal / close-out file", annotations: DEL,
    description: "Delete a project file in the categories change-orders, rfi, submittals, close_out, manuals or warranties (moved to Drive trash). Other files cannot be deleted here. Ask the user to confirm first.",
    inputSchema: S({ file_id: str("File id") }, ["file_id"]),
    run: async (a, c) => {
      const f = await getFileRow(c, a.file_id);
      if (!DELETABLE_CATS.includes(f.category)) throw new Error(`Files in '${f.category}' cannot be deleted through Claude — only CO, RFI, submittal and close-out documents.`);
      const d = must(await c.db.from("project_files").delete().eq("id", f.id).select("id"), "Delete") as any[];
      if (!d.length) throw new Error("Not deleted — only the uploader or the office can delete this file");
      if (f.drive_id) { try { await drive(c, { action: "delete_file", fileId: f.drive_id }); } catch (_e) { /* already gone */ } }
      return { deleted: f.filename, category: f.category };
    },
  },
  {
    name: "browse_drive", title: "Browse the project's Drive folder", annotations: RO,
    description: "Folder tree of the project's Google Drive folder (billing, contract and PO folders are hidden).",
    inputSchema: S({ project_id: str("Project id"), max_depth: num("Levels to read (default 3)") }, ["project_id"]),
    run: async (a, c) => {
      const p = await getProject(c, a.project_id);
      const j = await drive(c, { action: "list_tree", projectName: p.project_name, projectId: p.id, maxDepth: Math.min(Number(a.max_depth) || 3, 6) });
      const items = (j.items || []) as any[];
      const byId: Record<string, any> = {}; for (const it of items) byId[it.id] = it;
      const path = (it: any): string => { const parts: string[] = []; let x = it, n = 0; while (x && n++ < 12) { parts.unshift(x.name); x = byId[x.parent]; } return parts.join("/"); };
      const out = items.map((it) => ({ path: path(it), folder: !!it.folder, size_kb: it.size ? Math.round(it.size / 1024) : undefined, modified: us(String(it.modifiedTime || "").slice(0, 10)), url: it.url }))
        .filter((it) => !BILLING_PATH.test(it.path)).sort((x, y) => x.path.localeCompare(y.path));
      return { folder: j.folderUrl, items: out };
    },
  },

  // revisions
  {
    name: "list_revisions", title: "Revision history", annotations: RO,
    description: "Revision history on a project: submittals (R0, R1...), change orders (Rev n), RFIs (-R revisions) or drawings (drawing files by name and date).",
    inputSchema: S({ project_id: str("Project id"), type: str("What to list", { enum: ["submittals", "change_orders", "rfis", "drawings"] }) }, ["project_id", "type"]),
    run: async (a, c) => {
      if (a.type === "submittals") {
        const rows = must(await c.db.from("submittals").select("*").eq("project_id", a.project_id).order("kind").order("number").order("revision"), "Submittals") as any[];
        const g: Record<string, any[]> = {};
        for (const s of rows) {
          const k = `${KIND_PREFIX[s.kind] || "SUB"}-${String(s.number).padStart(3, "0")} ${s.title || ""}`.trim();
          (g[k] = g[k] || []).push({ rev: s.revision, status: s.status, sent: s.sent_at ? us(String(s.sent_at).slice(0, 10)) : "", id: s.id, file: s.drive_url || "" });
        }
        return g;
      }
      if (a.type === "change_orders" || a.type === "rfis") {
        const t = a.type === "rfis" ? "rfi" : "change-order";
        const rows = must(await c.db.from("reports").select("id, report_number, report_date, status, tech_name, form_data, created_at").eq("report_type", t)
          .eq("form_data->>_projectId", a.project_id).order("created_at"), "History") as any[];
        return rows.map((r) => { const fd = r.form_data || {}; return t === "rfi" ? rfiBrief(r) : { ...coBrief(r), drive_revision: fd._driveRev || null, pdf: fd._driveUrl || "" }; });
      }
      const files = must(await c.db.from("project_files").select("*").eq("project_id", a.project_id).eq("category", "drawings").order("filename").order("created_at"), "Drawings") as any[];
      return files.filter((f) => !billingFile(f)).map(fileBrief);
    },
  },
];

async function callTool(name: string, args: any, ctx: Ctx) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error("Unknown tool: " + name);
  return await t.run(args || {}, ctx);
}
