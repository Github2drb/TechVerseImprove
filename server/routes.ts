// server/routes.ts — DRB TechVerse — CLEAN VERSION
import { Router, Request, Response } from "express";
import type { Server } from "http";
import {
  getProjectData, saveProjectAssignment, updateProjectAssignment, deleteProjectAssignment,
  getProjectActivities, upsertProjectActivity, getAnalyticsSummary,
  getEngineersMasterList, getProjectMasterList, addProjectToMasterList,
  validateEngineerName, validateProjectNumber, extractProjectNumber,
  readJsonFile, writeJsonFile, updateJsonFile,
  HANDED_STATUS, handedProjectKey, getHandedKeys, readActiveAssignments,
} from "./github";
import webpush from "web-push";
import { registerSiteDaysRoutes } from "./site-days";
import { registerProjectDelayRoutes, noteProjectDates, maybeRunDelayAlerts } from "./project-delay";

// ── VAPID config (module level) ───────────────────────────────────────────────
if (process.env.VAPID_PUBLIC_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_EMAIL      || "mailto:admin@drbtechverse.in",
    process.env.VAPID_PUBLIC_KEY || "",
    process.env.VAPID_PRIVATE_KEY || ""
  );
}

// ── Email config — Resend HTTP API (module level) ─────────────────────────────
// Required Render env vars: RESEND_API_KEY, MAIL_FROM (must be an address at a
// domain you've verified in your Resend account, e.g. controls@drbtechverse.in).
// Used to email the Site Incharge / Program Manager whenever an engineer saves
// a daily commissioning log. See 09_DAILY_COMMISSIONING_LOG.md for setup steps.
//
// IMPORTANT: this deliberately sends over Resend's HTTPS REST API rather than
// raw SMTP sockets (nodemailer). Render's free web services block ALL outbound
// SMTP ports (25/465/587) — see https://render.com/docs/free — so any
// SMTP-based mailer times out ("Connection timeout") on the free plan no
// matter how correctly it's configured. HTTPS (port 443) is not blocked, so
// an HTTP email API works on Render's free tier. See BUG-14 in
// 04_BUG_PATTERNS.md for the full story.
async function sendViaResend(opts: {
  to: string[];
  subject: string;
  text: string;
  html: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!apiKey || !from) {
    return { ok: false, error: "Resend not configured on the server (RESEND_API_KEY / MAIL_FROM missing)" };
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: opts.to, subject: opts.subject, text: opts.text, html: opts.html }),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const j: any = await res.json();
        detail = j?.message || JSON.stringify(j);
      } catch {
        detail = await res.text().catch(() => "");
      }
      return { ok: false, error: `Resend API error ${res.status}: ${detail || res.statusText}` };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Network error contacting Resend" };
  }
}

// ─── Interfaces ───────────────────────────────────────────────────────────────
interface EngineerCredential {
  id: string; username: string; name: string; password: string;
  role: "admin"|"engineer"; company?: string;
  isActive: boolean; createdAt: string; lastLogin?: string;
}
interface CredFile { engineers: EngineerCredential[]; lastUpdated: string; }

interface WATask {
  id: string; taskName: string; targetDate?: string;
  completionDate?: string;
  status: "not_started"|"in_progress"|"completed"|"blocked";
  type?: "weekly"|"daily"; assignedDate?: string;
}
interface WeeklyAssignment {
  id: string; engineerName: string; weekStart: string; projectName: string;
  projectTargetDate?: string; resourceLockedFrom?: string; resourceLockedTill?: string;
  internalTarget?: string; customerTarget?: string; tasks: WATask[];
  currentStatus: string; notes?: string; constraint?: string;
}
interface WAFile { assignments: WeeklyAssignment[]; lastUpdated: string; }

interface DailyTask  { id: string; text: string; }
interface DailyEntry { engineerName: string; date: string; targetTasks: DailyTask[]; completedActivities: DailyTask[]; }
interface DailyFile  { engineerDailyData: DailyEntry[]; }

interface EngConfig    { id: string; name: string; initials: string; }
interface EngConfigFile { engineers: EngConfig[]; lastUpdated: string; }

interface BlogPost {
  id: string; title: string; author: string; date: string;
  category: string; tags: string[]; coverImage: string;
  excerpt: string; content: string;
  isPinned: boolean; isPublished: boolean; createdAt: string;
}
interface BlogFile { posts: BlogPost[]; lastUpdated: string; }

interface NotifV2 {
  id: string; title: string; message: string;
  type: string; link?: string; isTicker?: boolean;
  readBy: string[]; author: string; createdAt: string;
}
interface NotifFile2 { notifications: NotifV2[]; lastUpdated: string; }

interface NBComment  { id: string; text: string; date: string; createdAt: string; type: "note"|"update"|"blocker"; }
interface NBEngineer { comments: NBComment[]; dismissedMissed: string[]; }
interface NBFile     { data: Record<string, NBEngineer>; lastUpdated: string; }

interface DailyReportFile {
  attendance: Record<string, Record<string, Record<string, string>>>;
  lastUpdated: string;
}
interface ProjectStatusFile {
  overrides: Record<string, string[]>;
  phases: string[]; projects: Array<{ id: string; name: string; engineer: string }>;
  lastUpdated: string;
}
interface PushSub {
  endpoint: string; keys: { p256dh: string; auth: string };
  engineerName: string; subscribedAt: string;
}
interface PushFile { subscriptions: Record<string, PushSub>; }

// ─── Top-level helpers ────────────────────────────────────────────────────────
function norm(s: string): string {
  return s.trim().replace(/\s*\([^)]*\)\s*/g, "").trim().toLowerCase();
}
function fuzzyMatchEngineer(a: string, b: string): boolean {
  const na = norm(a); const nb = norm(b);
  if (na === nb) return true;
  if (nb.startsWith(na + " ") || na.startsWith(nb + " ")) return true;
  if (nb.startsWith(na) || na.startsWith(nb)) return true;
  return na.split(/\s+/)[0] === nb.split(/\s+/)[0];
}
function matchEngineer(field: string, loginName: string): boolean {
  const needle = norm(loginName).replace(/\./g, " ");
  return field.split(",").map(n => norm(n))
    .some(n => n === needle || n.includes(needle) || needle.includes(n) || fuzzyMatchEngineer(n, needle));
}
function isAdmin(req: Request): boolean {
  try {
    const h = req.headers["x-admin-auth"];
    if (!h) return false;
    const d = JSON.parse(Buffer.from(h as string, "base64").toString("utf-8"));
    return d?.role === "admin" || d?.username?.toLowerCase() === "admin";
  } catch { return false; }
}
// ── "Project handed to another" helpers ───────────────────────────────────────
// A handed-over project has the same status on EVERY record (all engineers + the
// per-engineer overlay) so the Team Project Tracker shows one consistent state.
// Setting it to handed copies it to every record; moving ANY record off handed
// moves every handed record of that project to the new status.
function applyHandedToAssignments(list: WeeklyAssignment[], projectName: string, newStatus: string): number {
  const k = handedProjectKey(projectName); let n = 0;
  for (const a of list) {
    if (handedProjectKey(a.projectName || "") !== k) continue;
    if (newStatus === HANDED_STATUS) { if (a.currentStatus !== HANDED_STATUS) { a.currentStatus = HANDED_STATUS; n++; } }
    else if (a.currentStatus === HANDED_STATUS) { a.currentStatus = newStatus; n++; }
  }
  return n;
}
function applyHandedToOverlay(f: any, projectName: string, newStatus: string): number {
  const k = handedProjectKey(projectName); let n = 0;
  for (const p of Object.values<any>(f?.projects ?? {})) {
    if (handedProjectKey(p?.projectName || "") !== k) continue;
    for (const v of Object.values<any>(p.engineers ?? {})) {
      if (newStatus === HANDED_STATUS) { if (v.currentStatus !== HANDED_STATUS) { v.currentStatus = HANDED_STATUS; n++; } }
      else if (v.currentStatus === HANDED_STATUS) { v.currentStatus = newStatus; n++; }
    }
  }
  return n;
}
async function syncAssignmentsHanded(projectName: string, newStatus: string): Promise<void> {
  await updateJsonFile<WAFile>("weekly-assignments.json", cur => {
    const f = cur ?? { assignments: [], lastUpdated: "" };
    if (applyHandedToAssignments(f.assignments, projectName, newStatus)) f.lastUpdated = new Date().toISOString();
    return f;
  }, `Project status ${newStatus}: ${projectName}`);
}
async function syncOverlayHanded(projectName: string, newStatus: string): Promise<void> {
  await updateJsonFile<any>("project-engineer-status.json", cur => {
    const f = cur ?? { projects: {}, lastUpdated: "" };
    if (applyHandedToOverlay(f, projectName, newStatus)) f.lastUpdated = new Date().toISOString();
    return f;
  }, `Project status ${newStatus}: ${projectName}`);
}
const HANDED_MSG = "This project is marked 'Project handed to another'. Change its status in the Team Project Tracker before assigning engineers to it.";
function projKey(name: string): string {
  const m = name.trim().match(/^([A-Z0-9]{1,4}-[A-Z0-9]{1,5}-\d{4,6})/i);
  return m ? m[1].toUpperCase() : name.trim().toUpperCase();
}
function assignmentKey(a: { id?: number; projectName?: string; engineerName?: string; startDate?: string; weekStart?: string }): string {
  if (typeof a.id === "number" && Number.isFinite(a.id)) return `id:${a.id}`;
  return [(a.projectName||"").trim().toLowerCase(),(a.engineerName||"").trim().toLowerCase(),a.startDate||a.weekStart||""].join("|");
}
const STATUS: Record<string,string> = {
  not_started:"Not Started", in_progress:"In Progress",
  completed:"Completed", on_hold:"On Hold", blocked:"Blocked",
};
function weekDatesRange(weekStart: string): string[] {
  const out: string[] = [];
  const d = new Date(weekStart + "T00:00:00");
  for (let i = 0; i < 6; i++) {
    const x = new Date(d); x.setDate(d.getDate() + i);
    out.push(x.toISOString().split("T")[0]);
  }
  return out;
}
function nbKey(name: string) { return name.trim().toLowerCase(); }
function pushKey(name: string) { return name.trim().toLowerCase(); }
function migrateNotif(n: any): NotifV2 {
  if (!n.readBy) { n.readBy = n.isRead ? ["__all__"] : []; delete n.isRead; }
  return n as NotifV2;
}

// ── Push helpers (top-level so they can be used anywhere in this file) ────────
async function sendPushToEngineer(
  engineerName: string,
  payload: { title: string; body: string; url?: string; tag?: string }
): Promise<boolean> {
  try {
    const f = await readJsonFile<PushFile>("push-subscriptions.json");
    const sub = f?.subscriptions?.[pushKey(engineerName)];
    if (!sub) return false;
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: sub.keys },
      JSON.stringify({ ...payload, icon: "/favicon.ico" })
    );
    return true;
  } catch (e: any) {
    if (e.statusCode === 410) {
      const f = await readJsonFile<PushFile>("push-subscriptions.json");
      if (f?.subscriptions?.[pushKey(engineerName)]) {
        delete f.subscriptions[pushKey(engineerName)];
        await writeJsonFile("push-subscriptions.json", f, `Remove stale sub: ${engineerName}`);
      }
    }
    return false;
  }
}
async function broadcastPush(payload: { title: string; body: string; url?: string; tag?: string }): Promise<void> {
  try {
    const f = await readJsonFile<PushFile>("push-subscriptions.json");
    if (!f?.subscriptions) return;
    await Promise.allSettled(
      Object.values(f.subscriptions).map(sub =>
        webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify({ ...payload, icon: "/favicon.ico" })
        ).catch(() => null)
      )
    );
  } catch {}
}

// ── Auto-sync weekly assignment → daily activities ────────────────────────────
async function syncToDailyActivities(a: WeeklyAssignment): Promise<void> {
  if (!a.engineerName || !a.projectName || !a.weekStart) return;
  try {
    const f = (await readJsonFile<DailyFile>("daily-activities.json")) ?? { engineerDailyData: [] };
    const text = `[${a.projectName}] ${a.notes || a.constraint || "Weekly project task"}`;
    const engineers = a.engineerName.split(",").map(n => n.trim()).filter(Boolean);
    let changed = false;
    for (const eng of engineers) {
      for (const date of weekDatesRange(a.weekStart)) {
        const idx = f.engineerDailyData.findIndex(e => norm(e.engineerName) === norm(eng) && e.date === date);
        if (idx > -1) {
          if (!f.engineerDailyData[idx].targetTasks.some(t => t.text.includes(a.projectName))) {
            f.engineerDailyData[idx].targetTasks.push({ id: `wa-${Date.now()}-${Math.random().toString(36).substr(2,4)}`, text });
            changed = true;
          }
        } else {
          f.engineerDailyData.push({ engineerName: eng, date,
            targetTasks: [{ id: `wa-${Date.now()}-${Math.random().toString(36).substr(2,4)}`, text }],
            completedActivities: [] });
          changed = true;
        }
      }
    }
    if (changed) await writeJsonFile("daily-activities.json", f, `Sync weekly: ${a.engineerName} – ${a.projectName}`);
  } catch (e: any) { console.error("[syncToDailyActivities]", e.message); }
}

// ─── Register routes ──────────────────────────────────────────────────────────
export function registerRoutes(httpServer: Server, app: ReturnType<typeof import("express")["default"]>) {
  const r = Router();

  // Knowledge base
  app.get("/api/knowledge/isa-101", async (_req, res) => {
    try {
      res.json({ success: true, data: {
        id: "isa-101-hmi-standards", title: "ISA-101 HMI Standards",
        category: "Controls Engineering",
        tags: ["ISA-101","HMI","SCADA","Alarm Management","Process Control"],
        description: "Complete guide to ISA-101 HMI standards.",
        publishedAt: "2025-05-16", readTimeMinutes: 15,
        sections: ["Screen Hierarchy (L1–L4)","Color Scheme","Faceplate Design (§6.4)","Alarm Lifecycle (ISA-18.2)"],
      }});
    } catch (err) { res.status(500).json({ success: false, error: String(err) }); }
  });
  app.post("/api/knowledge/isa-101/read", async (req, res) => {
    try {
      const { engineerName } = req.body as { engineerName?: string };
      if (!engineerName) return res.status(400).json({ success: false, error: "engineerName required" });
      type KF = Record<string, { readers: Array<{ name: string; readAt: string }> }>;
      const articles: KF = (await readJsonFile<KF>("knowledge-articles.json")) ?? {};
      if (!articles["isa-101-hmi-standards"]) articles["isa-101-hmi-standards"] = { readers: [] };
      if (!articles["isa-101-hmi-standards"].readers.find(r => r.name === engineerName)) {
        articles["isa-101-hmi-standards"].readers.push({ name: engineerName, readAt: new Date().toISOString() });
        await writeJsonFile("knowledge-articles.json", articles, "Knowledge article update");
      }
      res.json({ success: true, readersCount: articles["isa-101-hmi-standards"].readers.length });
    } catch (err) { res.status(500).json({ success: false, error: String(err) }); }
  });
  app.get("/api/knowledge/isa-101/readers", async (_req, res) => {
    try {
      type KF = Record<string, { readers: Array<{ name: string; readAt: string }> }>;
      const articles: KF = (await readJsonFile<KF>("knowledge-articles.json")) ?? {};
      res.json({ success: true, data: articles["isa-101-hmi-standards"]?.readers ?? [] });
    } catch (err) { res.status(500).json({ success: false, error: String(err) }); }
  });

  r.use((_q, res, next) => {
    res.setHeader("Cache-Control","no-cache, no-store, must-revalidate");
    res.setHeader("Pragma","no-cache"); res.setHeader("Expires","0"); next();
  });

  // ── AUTH ──────────────────────────────────────────────────────────────────
  r.post("/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) return res.status(400).json({ message: "Username and password required" });
      const f = await readJsonFile<CredFile>("engineers_auth.json");
      const list: EngineerCredential[] = f?.engineers ?? [];
      if (!list.find(e => e.username === "admin"))
        list.push({ id:"admin-1", username:"admin", name:"Admin", password:"admin@drb", role:"admin", isActive:true, createdAt:new Date().toISOString() });
      const found = list.find(e => e.username.toLowerCase()===username.toLowerCase() && e.password===password && e.isActive!==false);
      if (!found) return res.status(401).json({ message: "Invalid credentials" });
      found.lastLogin = new Date().toISOString();
      if (f) { f.lastUpdated=new Date().toISOString(); writeJsonFile("engineers_auth.json",f,"Update lastLogin").catch(()=>{}); }
      return res.json({ id:found.id, username:found.username, name:found.name,
        role:found.username.toLowerCase()==="admin"?"admin":found.role,
        company:found.company, email:`${found.username}@drbtechverse.com`, status:"active" });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  r.post("/auth/logout", (_q, res) => res.json({ success: true }));
  r.get("/auth/me", (_q, res) => res.status(401).json({ message: "Not authenticated" }));

  // Self-service password change — verifies currentPassword and writes the
  // new one in a single read-modify-write. Deliberately NOT implemented as
  // "call /auth/login to verify, then call reset-password" — /auth/login has
  // a fire-and-forget lastLogin write to this same file, and firing that
  // immediately before a second write to engineers_auth.json races on the
  // in-memory cached SHA in writeJsonFile(), which GitHub then rejects with
  // 422 "SHA mismatch" (surfaced as "GitHub write conflict ... please
  // retry"). One request, one write, no race.
  r.post("/auth/change-password", async (req, res) => {
    try {
      const { username, currentPassword, newPassword } = req.body as { username?: string; currentPassword?: string; newPassword?: string };
      if (!username || !currentPassword || !newPassword) return res.status(400).json({ message: "username, currentPassword and newPassword are required" });
      const f = await readJsonFile<CredFile>("engineers_auth.json");
      const list: EngineerCredential[] = f?.engineers ?? [];
      if (!list.find(e => e.username === "admin"))
        list.push({ id:"admin-1", username:"admin", name:"Admin", password:"admin@drb", role:"admin", isActive:true, createdAt:new Date().toISOString() });
      const eng = list.find(e => e.username.toLowerCase()===username.toLowerCase() && e.isActive!==false);
      if (!eng) return res.status(404).json({ message: "Account not found" });
      if (eng.password !== currentPassword) return res.status(401).json({ message: "Current password is incorrect" });
      eng.password = newPassword;
      const out: CredFile = { engineers: list, lastUpdated: new Date().toISOString() };
      await writeJsonFile("engineers_auth.json", out, `Password changed: ${username}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── ENGINEER CREDENTIALS ──────────────────────────────────────────────────
  r.get("/engineer-credentials", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<CredFile>("engineers_auth.json");
      res.json({ engineers: (f?.engineers??[]).map(({password:_p,...rest})=>rest), lastUpdated: f?.lastUpdated??"" });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineer-credentials", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = (await readJsonFile<CredFile>("engineers_auth.json"))??{engineers:[],lastUpdated:""};
      const eng: EngineerCredential = { id:req.body.id||`eng-${Date.now()}`, username:req.body.username,
        name:req.body.name, password:req.body.password||"drb@123", role:req.body.role||"engineer",
        company:req.body.company, isActive:req.body.isActive!==false, createdAt:new Date().toISOString() };
      f.engineers.push(eng); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("engineers_auth.json",f,`Add engineer: ${eng.username}`);

      // Keep engineers_master_list.json in sync — this is what the Project
      // Tracker "Edit Assignment" engineer picker, Skill Matrix, and Daily
      // Tasks actually read from. Without this, a new engineer only shows
      // up in Engineer Management, not anywhere assignments get picked.
      if (eng.role !== "admin") {
        const ml = (await readJsonFile<EngConfigFile>("engineers_master_list.json")) ?? { engineers: [], lastUpdated: "" };
        const already = ml.engineers.some(m => norm(m.name) === norm(eng.name));
        if (!already) {
          const initials = eng.name.trim().split(/\s+/).filter(Boolean).map(w => w[0].toUpperCase()).join("");
          ml.engineers.push({ id: eng.id, name: eng.name, initials });
          ml.lastUpdated = new Date().toISOString();
          await writeJsonFile("engineers_master_list.json", ml, `Add to master list: ${eng.name}`);
        }
      }

      const {password:_p,...safe}=eng; res.json({success:true,engineer:safe});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.put("/engineer-credentials/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<CredFile>("engineers_auth.json");
      if (!f) return res.status(404).json({ message: "Not found" });
      const i = f.engineers.findIndex(e=>e.id===req.params.id);
      if (i===-1) return res.status(404).json({ message: "Not found" });
      f.engineers[i]={...f.engineers[i],...req.body,id:req.params.id}; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("engineers_auth.json",f,`Update engineer ${req.params.id}`);
      const {password:_p,...safe}=f.engineers[i]; res.json({success:true,engineer:safe});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/engineer-credentials/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<CredFile>("engineers_auth.json");
      if (!f) return res.status(404).json({ message: "Not found" });
      const prev=f.engineers.length; f.engineers=f.engineers.filter(e=>e.id!==req.params.id);
      if (f.engineers.length===prev) return res.status(404).json({ message: "Not found" });
      f.lastUpdated=new Date().toISOString();
      await writeJsonFile("engineers_auth.json",f,`Delete engineer ${req.params.id}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineer-credentials/initialize", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const [ml,ex]=await Promise.all([readJsonFile<EngConfigFile>("engineers_master_list.json"),readJsonFile<CredFile>("engineers_auth.json")]);
      const f=ex??{engineers:[],lastUpdated:""}; const existing=new Set(f.engineers.map(e=>e.username.toLowerCase())); let created=0;
      for (const eng of (ml?.engineers??[])) {
        const u=norm(eng.name).replace(/\s+/g,".");
        if (!existing.has(u)) { f.engineers.push({id:eng.id,name:eng.name,username:u,password:"drb@123",role:"engineer",company:eng.name.match(/\(([^)]+)\)/)?.[1],isActive:true,createdAt:new Date().toISOString()}); created++; }
      }
      if (!existing.has("admin")) { f.engineers.push({id:"admin-1",name:"Admin",username:"admin",password:"admin@drb",role:"admin",isActive:true,createdAt:new Date().toISOString()}); created++; }
      f.lastUpdated=new Date().toISOString(); await writeJsonFile("engineers_auth.json",f,"Initialize credentials");
      res.json({success:true,created});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineer-credentials/reset-password", async (req, res) => {
    try {
      const {username,newPassword}=req.body;
      if (!username||!newPassword) return res.status(400).json({message:"Missing fields"});
      const f=await readJsonFile<CredFile>("engineers_auth.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const eng=f.engineers.find(e=>e.username.toLowerCase()===username.toLowerCase());
      if (!eng) return res.status(404).json({message:"Engineer not found"});
      eng.password=newPassword; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("engineers_auth.json",f,`Reset password: ${username}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── TEAM MEMBERS ──────────────────────────────────────────────────────────
  r.get("/team-members", async (_q, res) => {
    try {
      const f=await readJsonFile<CredFile>("engineers_auth.json");
      res.json((f?.engineers??[]).filter(e=>e.isActive&&e.role!=="admin")
        .map(e=>({id:e.id,name:e.name,role:"Engineer",email:`${e.username}@drbtechverse.in`,department:"Engineering",status:"active",avatar:null})));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── ENGINEERS MASTER LIST ─────────────────────────────────────────────────
  r.get("/engineers-master", async (_q, res) => {
    try {
      const list=await getEngineersMasterList(); const seen=new Set<string>();
      res.json(list.filter(e=>{const k=norm(e.name);return seen.has(k)?false:(seen.add(k),true);}));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.get("/engineers-master-list", async (_q, res) => {
    try { const f=await readJsonFile<EngConfigFile>("engineers_master_list.json"); res.json(f?.engineers??[]); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.put("/engineers-master-list", async (req, res) => {
    try {
      const {engineers}=req.body;
      if (!Array.isArray(engineers)) return res.status(400).json({message:"engineers must be array"});
      await writeJsonFile("engineers_master_list.json",{engineers,lastUpdated:new Date().toISOString()},"Update engineers master list");
      res.json({success:true,engineers});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineers-master-list/initialize", async (_q, res) => {
    try { const f=await readJsonFile<EngConfigFile>("engineers_master_list.json"); res.json({success:true,count:f?.engineers?.length??0}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── ENGINEER DAILY TASKS CONFIG ───────────────────────────────────────────
  r.get("/engineer-daily-tasks-config", async (_q, res) => {
    try { const f=await readJsonFile<EngConfigFile>("engineers_master_list.json"); res.json(f?.engineers??[]); }
    catch (e: any) { res.status(503).json({ error: e.message }); }
  });
  r.post("/engineer-daily-tasks-config/initialize", async (_q, res) => {
    try { const f=await readJsonFile<EngConfigFile>("engineers_master_list.json"); res.json({success:true,created:0,engineers:f?.engineers??[]}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── ENGINEER DAILY TASKS ──────────────────────────────────────────────────
  r.get("/engineer-daily-tasks", async (req, res) => {
    try {
      const date=(req.query.date as string)||new Date().toISOString().split("T")[0];
      const [daily,master]=await Promise.all([readJsonFile<DailyFile>("daily-activities.json"),readJsonFile<EngConfigFile>("engineers_master_list.json")]);
      const entries=(daily?.engineerDailyData??[]).filter(e=>e.date===date);
      const engineers=(master?.engineers??[]).filter(e=>!e.name.match(/\([^)]+\)/));
      res.json(engineers.map(eng=>{
        const e=entries.find(x=>fuzzyMatchEngineer(x.engineerName,eng.name));
        return {engineerName:eng.name,planned:e?.targetTasks?.length??0,completed:e?.completedActivities?.length??0,
          inProgress:Math.max(0,(e?.targetTasks?.length??0)-(e?.completedActivities?.length??0)),
          tasks:[],customActivities:e?.completedActivities??[],targetTasks:e?.targetTasks??[]};
      }));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── DAILY ACTIVITIES ──────────────────────────────────────────────────────
  r.get("/daily-activities", async (req, res) => {
    try {
      const date=(req.query.date as string)||new Date().toISOString().split("T")[0];
      const f=await readJsonFile<DailyFile>("daily-activities.json");
      const map=new Map<string,DailyEntry>();
      for (const entry of (f?.engineerDailyData??[]).filter(e=>e.date===date)) {
        const k=norm(entry.engineerName);
        if (!map.has(k)) map.set(k,{...entry,targetTasks:[...(entry.targetTasks??[])],completedActivities:[...(entry.completedActivities??[])]});
        else {
          const ex=map.get(k)!;
          const tIds=new Set(ex.targetTasks.map(t=>t.id)); const aIds=new Set(ex.completedActivities.map(a=>a.id));
          for (const t of (entry.targetTasks??[])) if (!tIds.has(t.id)) ex.targetTasks.push(t);
          for (const a of (entry.completedActivities??[])) if (!aIds.has(a.id)) ex.completedActivities.push(a);
        }
      }
      res.json(Array.from(map.values()));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineer-target-tasks/:engineer", async (req, res) => {
    try {
      const {engineer}=req.params; const {task,date}=req.body;
      const f=(await readJsonFile<DailyFile>("daily-activities.json"))??{engineerDailyData:[]};
      const id=`t-${Date.now()}-${Math.random().toString(36).substr(2,5)}`;
      const i=f.engineerDailyData.findIndex(e=>e.engineerName===engineer&&e.date===date);
      if (i>-1) f.engineerDailyData[i].targetTasks.push({id,text:task});
      else f.engineerDailyData.push({engineerName:engineer,date,targetTasks:[{id,text:task}],completedActivities:[]});
      await writeJsonFile("daily-activities.json",f,`Target task: ${engineer}`);
      res.json({id,success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/engineer-target-tasks/:engineer/:taskId", async (req, res) => {
    try {
      const {engineer,taskId}=req.params; const {date}=req.body;
      const f=await readJsonFile<DailyFile>("daily-activities.json");
      if (f) { const i=f.engineerDailyData.findIndex(e=>e.engineerName===engineer&&e.date===date);
        if (i>-1){f.engineerDailyData[i].targetTasks=f.engineerDailyData[i].targetTasks.filter(t=>t.id!==taskId);await writeJsonFile("daily-activities.json",f,`Delete task ${taskId}`);} }
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/engineer-daily-activities/:engineer", async (req, res) => {
    try {
      const {engineer}=req.params; const {activity,date}=req.body;
      const f=(await readJsonFile<DailyFile>("daily-activities.json"))??{engineerDailyData:[]};
      const id=`a-${Date.now()}-${Math.random().toString(36).substr(2,5)}`;
      const i=f.engineerDailyData.findIndex(e=>e.engineerName===engineer&&e.date===date);
      if (i>-1) f.engineerDailyData[i].completedActivities.push({id,text:activity});
      else f.engineerDailyData.push({engineerName:engineer,date,targetTasks:[],completedActivities:[{id,text:activity}]});
      await writeJsonFile("daily-activities.json",f,`Activity: ${engineer}`);
      res.json({id,success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/engineer-daily-activities/:engineer/:activityId", async (req, res) => {
    try {
      const {engineer,activityId}=req.params; const {date}=req.body;
      const f=await readJsonFile<DailyFile>("daily-activities.json");
      if (f) { const i=f.engineerDailyData.findIndex(e=>e.engineerName===engineer&&e.date===date);
        if (i>-1){f.engineerDailyData[i].completedActivities=f.engineerDailyData[i].completedActivities.filter(a=>a.id!==activityId);await writeJsonFile("daily-activities.json",f,`Delete activity ${activityId}`);} }
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.get("/pending-tasks/:engineer", async (req, res) => {
    try {
      const today=new Date().toISOString().split("T")[0];
      const f=await readJsonFile<DailyFile>("daily-activities.json");
      res.json((f?.engineerDailyData??[]).filter(e=>fuzzyMatchEngineer(e.engineerName,req.params.engineer)&&e.date<today)
        .flatMap(e=>(e.targetTasks??[]).map(t=>({...t,date:e.date}))));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

// ═══════════════════════════════════════════════════════════════════════════
// INSERT BLOCK — paste this into server/routes.ts
//
// WHERE: right after the last weekly-assignments route —
//   r.delete("/weekly-assignments/:id/tasks/:taskId", ...) { ... });
// — and BEFORE the comment:
//   // ── PROJECT NAMES ─────────────────────────────────────────────────────────
//
// Uses the existing top-level `isAdmin`, `norm`, `readJsonFile`, `writeJsonFile`
// helpers already defined earlier in routes.ts — no new imports needed.
// Data is stored in a NEW file: project-engineer-status.json (auto-created on
// first save, same as every other tracker file in this repo).
// ═══════════════════════════════════════════════════════════════════════════

  // ── PROJECT ENGINEER STATUS — independent per-engineer status/timeline ───
  // Overlay on top of weekly-assignments.json. An engineer's individual
  // progress on a shared project can be marked here without touching the
  // project-level currentStatus/timeline on the underlying assignment
  // record(s) — several engineers can be on very different phases of the
  // same project (e.g. one engineer's wiring is done and F.A.T continues
  // for others). Consumed by Project Tracker (engineer tab) and Skill
  // Matrix (workload + Engineers Needing Support).
  interface PEStatusEntry {
    displayName: string; currentStatus: string;
    resourceLockedFrom?: string; resourceLockedTill?: string;
    internalTarget?: string; customerTarget?: string;
    updatedAt: string; updatedBy?: string;
  }
  interface PEStatusProject { projectName: string; engineers: Record<string, PEStatusEntry>; }
  interface PEStatusFile { projects: Record<string, PEStatusProject>; lastUpdated: string; }
  function peProjKey(name: string) { return name.trim().toLowerCase(); }

  r.get("/project-engineer-status", async (_q, res) => {
    try {
      const f = await readJsonFile<PEStatusFile>("project-engineer-status.json");
      res.json(f?.projects ?? {});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  r.post("/project-engineer-status/:project/:engineer", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = (await readJsonFile<PEStatusFile>("project-engineer-status.json")) ?? { projects: {}, lastUpdated: "" };
      const pKey = peProjKey(req.params.project);
      const eKey = norm(req.params.engineer);
      if (!f.projects[pKey]) f.projects[pKey] = { projectName: req.params.project, engineers: {} };
      {
        const prevEntry = f.projects[pKey].engineers[eKey];
        await noteProjectDates(req.params.project,
          {resourceLockedFrom:req.body.resourceLockedFrom,resourceLockedTill:req.body.resourceLockedTill,internalTarget:req.body.internalTarget,customerTarget:req.body.customerTarget},
          {before:prevEntry?{resourceLockedFrom:prevEntry.resourceLockedFrom,resourceLockedTill:prevEntry.resourceLockedTill,internalTarget:prevEntry.internalTarget,customerTarget:prevEntry.customerTarget}:undefined,by:req.body.updatedBy});
      }
      const prevSt = f.projects[pKey].engineers[eKey]?.currentStatus;
      f.projects[pKey].engineers[eKey] = {
        displayName: req.params.engineer,
        currentStatus: req.body.currentStatus || "not_started",
        resourceLockedFrom: req.body.resourceLockedFrom || undefined,
        resourceLockedTill: req.body.resourceLockedTill || undefined,
        internalTarget: req.body.internalTarget || undefined,
        customerTarget: req.body.customerTarget || undefined,
        updatedAt: new Date().toISOString(),
        updatedBy: req.body.updatedBy || undefined,
      };
      f.lastUpdated = new Date().toISOString();
      const newSt = String(f.projects[pKey].engineers[eKey].currentStatus);
      const handedChange = newSt === HANDED_STATUS || (prevSt === HANDED_STATUS && newSt !== HANDED_STATUS);
      if (handedChange) applyHandedToOverlay(f, req.params.project, newSt);
      await writeJsonFile("project-engineer-status.json", f, `Engineer status: ${req.params.engineer} on ${req.params.project}`);
      if (handedChange) await syncAssignmentsHanded(req.params.project, newSt);
      res.json({ success: true, entry: f.projects[pKey].engineers[eKey] });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  r.delete("/project-engineer-status/:project/:engineer", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<PEStatusFile>("project-engineer-status.json");
      if (!f) return res.json({ success: true });
      const pKey = peProjKey(req.params.project);
      if (f.projects[pKey]) {
        delete f.projects[pKey].engineers[norm(req.params.engineer)];
        if (Object.keys(f.projects[pKey].engineers).length === 0) delete f.projects[pKey];
      }
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile("project-engineer-status.json", f, `Remove engineer status: ${req.params.engineer} on ${req.params.project}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  // ── WEEKLY ASSIGNMENTS ────────────────────────────────────────────────────
  r.get("/weekly-assignments", async (req, res) => {
    try {
      maybeSendDailyReminders().catch(() => {});
      maybeRunDelayAlerts().catch(() => {});
      // Handed-over projects are hidden everywhere except the Team Project Tracker (?includeHanded=1)
      const f=req.query.includeHanded==="1"?await readJsonFile<WAFile>("weekly-assignments.json"):await readActiveAssignments<WAFile>();
      const all=f?.assignments??[]; const ws=req.query.weekStart as string|undefined;
      res.json(ws?all.filter(a=>a.weekStart===ws):all);
    } catch (e: any) { console.error("[GET /weekly-assignments]",e.message); res.status(503).json({error:"Data source temporarily unavailable."}); }
  });
  r.get("/weekly-assignments/engineer/:name", async (req, res) => {
    try {
      const f=await readActiveAssignments<WAFile>(); const all=f?.assignments??[];
      const ws=req.query.weekStart as string|undefined;
      res.json(all.filter(a=>matchEngineer(a.engineerName,req.params.name)&&(!ws||a.weekStart===ws)));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/weekly-assignments", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const {engineerName,weekStart,projectName}=req.body;
      if (!engineerName||!weekStart||!projectName) return res.status(400).json({message:"Missing required fields"});
      const f=(await readJsonFile<WAFile>("weekly-assignments.json"))??{assignments:[],lastUpdated:""};
      if (req.body.currentStatus!==HANDED_STATUS && (await getHandedKeys()).has(handedProjectKey(projectName))) return res.status(400).json({message:HANDED_MSG});
      const a: WeeklyAssignment = {
        id:req.body.id||`wa-${Date.now()}`, engineerName, weekStart, projectName,
        projectTargetDate:req.body.projectTargetDate, resourceLockedFrom:req.body.resourceLockedFrom,
        resourceLockedTill:req.body.resourceLockedTill, internalTarget:req.body.internalTarget,
        customerTarget:req.body.customerTarget, tasks:req.body.tasks||[],
        currentStatus:req.body.currentStatus||"not_started", notes:req.body.notes, constraint:req.body.constraint,
      };
      // keep the FIRST dates ever entered for this project as its baseline (before anything is saved)
      await noteProjectDates(projectName,{resourceLockedFrom:a.resourceLockedFrom,resourceLockedTill:a.resourceLockedTill,internalTarget:a.internalTarget,customerTarget:a.customerTarget},{logChanges:false});
      f.assignments.push(a); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("weekly-assignments.json",f,`Add assignment: ${engineerName} – ${projectName}`);
      syncToDailyActivities(a).catch(err=>console.error("syncToDailyActivities:",err));
      // Push notification to each engineer
      const assigned=engineerName.split(",").map((n: string)=>n.trim()).filter(Boolean);
      for (const eng of assigned) {
        sendPushToEngineer(eng,{title:"New task assigned",body:`You have been assigned to: ${projectName}`,url:"/",tag:"task-assigned"}).catch(()=>{});
      }
      res.json(a);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/weekly-assignments/save-all", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<WAFile>("weekly-assignments.json"); const {weekStart}=req.body;
      const assignments=weekStart?(f?.assignments??[]).filter(a=>a.weekStart===weekStart):(f?.assignments??[]);
      res.json({success:true,count:assignments.length,assignments});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/weekly-assignments/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=(await readJsonFile<WAFile>("weekly-assignments.json"))??{assignments:[],lastUpdated:""};
      const reqId=req.params.id; let i=f.assignments.findIndex(a=>a.id===reqId);
      if (i===-1) { const ip=(req.body?.projectName||"").trim().toLowerCase(); if (ip) i=f.assignments.findIndex(a=>a.projectName.trim().toLowerCase()===ip); }
      if (i===-1) {
        if (req.body?.currentStatus!==HANDED_STATUS && req.body?.projectName && (await getHandedKeys()).has(handedProjectKey(req.body.projectName))) return res.status(400).json({message:HANDED_MSG});
        const newId=(reqId&&!reqId.startsWith("datajson-")&&!reqId.startsWith("bootstrap-"))?reqId:`wa-${Date.now()}`;
        const created: WeeklyAssignment = { id:newId, engineerName:req.body?.engineerName||"",
          weekStart:req.body?.weekStart||new Date().toISOString().split("T")[0], projectName:req.body?.projectName||"",
          projectTargetDate:req.body?.projectTargetDate, resourceLockedFrom:req.body?.resourceLockedFrom,
          resourceLockedTill:req.body?.resourceLockedTill, internalTarget:req.body?.internalTarget,
          customerTarget:req.body?.customerTarget, tasks:Array.isArray(req.body?.tasks)?req.body.tasks:[],
          currentStatus:req.body?.currentStatus||"not_started", notes:req.body?.notes||"", constraint:req.body?.constraint||"" };
        await noteProjectDates(created.projectName,{resourceLockedFrom:created.resourceLockedFrom,resourceLockedTill:created.resourceLockedTill,internalTarget:created.internalTarget,customerTarget:created.customerTarget},{logChanges:false});
        f.assignments.push(created); f.lastUpdated=new Date().toISOString();
        await writeJsonFile("weekly-assignments.json",f,`Create via edit: ${created.projectName}`);
        syncToDailyActivities(created).catch(err=>console.error("syncToDailyActivities:",err));
        return res.json(created);
      }
      const oldA=f.assignments[i];
      const merged={...oldA,...req.body,id:oldA.id};
      // baseline = first dates ever entered; later edits are logged, never overwrite it
      await noteProjectDates(merged.projectName||oldA.projectName,
        {resourceLockedFrom:merged.resourceLockedFrom,resourceLockedTill:merged.resourceLockedTill,internalTarget:merged.internalTarget,customerTarget:merged.customerTarget},
        {before:{resourceLockedFrom:oldA.resourceLockedFrom,resourceLockedTill:oldA.resourceLockedTill,internalTarget:oldA.internalTarget,customerTarget:oldA.customerTarget},by:"admin"});
      f.assignments[i]=merged; f.lastUpdated=new Date().toISOString();
      // handed to another team: same status on every record of the project (and back again)
      const wasHanded=oldA.currentStatus===HANDED_STATUS, nowHanded=merged.currentStatus===HANDED_STATUS;
      if (nowHanded||(wasHanded&&!nowHanded)) applyHandedToAssignments(f.assignments,merged.projectName,merged.currentStatus);
      await writeJsonFile("weekly-assignments.json",f,`Update assignment ${f.assignments[i].id}`);
      if (nowHanded||(wasHanded&&!nowHanded)) await syncOverlayHanded(merged.projectName,merged.currentStatus);
      syncToDailyActivities(f.assignments[i]).catch(err=>console.error("syncToDailyActivities:",err));
      res.json(f.assignments[i]);
    } catch (e: any) { console.error("[PATCH /weekly-assignments]",e.message); res.status(503).json({error:e.message||"Update temporarily unavailable"}); }
  });
  r.delete("/weekly-assignments/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<WAFile>("weekly-assignments.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const prev=f.assignments.length; f.assignments=f.assignments.filter(a=>a.id!==req.params.id);
      if (f.assignments.length===prev) {
        const pfs=req.params.id.replace(/^datajson-\d+-/,"").replace(/^bootstrap-\d+-/,"").trim().toLowerCase();
        if (pfs) f.assignments=f.assignments.filter(a=>a.projectName.trim().toLowerCase()!==pfs);
      }
      if (f.assignments.length===prev) return res.json({message:"Nothing to delete (synthetic row)"});
      f.lastUpdated=new Date().toISOString();
      await writeJsonFile("weekly-assignments.json",f,`Delete ${req.params.id}`);
      res.json({message:"Deleted"});
    } catch (e: any) { console.error("[DELETE /weekly-assignments]",e.message); res.status(503).json({error:e.message||"Delete temporarily unavailable"}); }
  });
  r.post("/weekly-assignments/:id/tasks", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const {taskName,targetDate,completionDate,status}=req.body;
      if (!taskName) return res.status(400).json({message:"taskName required"});
      const f=await readJsonFile<WAFile>("weekly-assignments.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const a=f.assignments.find(x=>x.id===req.params.id);
      if (!a) return res.status(404).json({message:"Assignment not found"});
      const task: WATask={id:`task-${Date.now()}`,taskName,targetDate,completionDate,status:status||"not_started"};
      a.tasks.push(task); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("weekly-assignments.json",f,`Add task to ${req.params.id}`);
      res.json(task);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/weekly-assignments/:id/tasks/:taskId", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<WAFile>("weekly-assignments.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const a=f.assignments.find(x=>x.id===req.params.id);
      if (!a) return res.status(404).json({message:"Assignment not found"});
      const ti=a.tasks.findIndex(t=>t.id===req.params.taskId);
      if (ti===-1) return res.status(404).json({message:"Task not found"});
      a.tasks[ti]={...a.tasks[ti],...req.body,id:req.params.taskId}; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("weekly-assignments.json",f,`Update task ${req.params.taskId}`);
      res.json(a.tasks[ti]);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  // Task-level status update
  r.patch("/weekly-assignments/:id/task-status", async (req, res) => {
    try {
      const {taskId,status}=req.body;
      if (!taskId||!status) return res.status(400).json({error:"taskId and status required"});
      const f=await readJsonFile<WAFile>("weekly-assignments.json");
      if (!f) return res.status(404).json({error:"Not found"});
      const a=f.assignments.find(x=>x.id===req.params.id);
      if (!a) return res.status(404).json({error:"Assignment not found"});
      const task=(a.tasks??[]).find(t=>t.id===taskId);
      if (!task) return res.status(404).json({error:"Task not found"});
      task.status=status as any;
      if (status==="completed") task.completionDate=new Date().toISOString().split("T")[0];
      await writeJsonFile("weekly-assignments.json",f,`Task update: ${task.taskName}`);
      res.json({success:true,task});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/weekly-assignments/:id/tasks/:taskId", async (req, res) => {
    try {
      const f=await readJsonFile<WAFile>("weekly-assignments.json");
      if (!f) return res.status(404).json({error:"Not found"});
      const a=f.assignments.find(x=>x.id===req.params.id);
      if (!a) return res.status(404).json({error:"Assignment not found"});
      const before=(a.tasks??[]).length;
      a.tasks=(a.tasks??[]).filter(t=>t.id!==req.params.taskId);
      if (a.tasks.length===before) return res.status(404).json({error:"Task not found"});
      await writeJsonFile("weekly-assignments.json",f,`Delete task from: ${a.projectName}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
// ═══════════════════════════════════════════════════════════════════════════
// INSERT BLOCK — paste this into server/routes.ts
//
// WHERE: right after the last weekly-assignments route —
//   r.delete("/weekly-assignments/:id/tasks/:taskId", ...) { ... });
// — and BEFORE the comment:
//   // ── PROJECT NAMES ─────────────────────────────────────────────────────────
//
// Uses the existing top-level `isAdmin`, `norm`, `readJsonFile`, `writeJsonFile`
// helpers already defined earlier in routes.ts — no new imports needed.
// Data is stored in a NEW file: project-engineer-status.json (auto-created on
// first save, same as every other tracker file in this repo).
// ═══════════════════════════════════════════════════════════════════════════

  // ── PROJECT ENGINEER STATUS — independent per-engineer status/timeline ───
  // Overlay on top of weekly-assignments.json. An engineer's individual
  // progress on a shared project can be marked here without touching the
  // project-level currentStatus/timeline on the underlying assignment
  // record(s) — several engineers can be on very different phases of the
  // same project (e.g. one engineer's wiring is done and F.A.T continues
  // for others). Consumed by Project Tracker (engineer tab) and Skill
  // Matrix (workload + Engineers Needing Support).
  interface PEStatusEntry {
    displayName: string; currentStatus: string;
    resourceLockedFrom?: string; resourceLockedTill?: string;
    internalTarget?: string; customerTarget?: string;
    updatedAt: string; updatedBy?: string;
  }
  interface PEStatusProject { projectName: string; engineers: Record<string, PEStatusEntry>; }
  interface PEStatusFile { projects: Record<string, PEStatusProject>; lastUpdated: string; }
  function peProjKey(name: string) { return name.trim().toLowerCase(); }

  r.get("/project-engineer-status", async (_q, res) => {
    try {
      const f = await readJsonFile<PEStatusFile>("project-engineer-status.json");
      res.json(f?.projects ?? {});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  r.post("/project-engineer-status/:project/:engineer", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = (await readJsonFile<PEStatusFile>("project-engineer-status.json")) ?? { projects: {}, lastUpdated: "" };
      const pKey = peProjKey(req.params.project);
      const eKey = norm(req.params.engineer);
      if (!f.projects[pKey]) f.projects[pKey] = { projectName: req.params.project, engineers: {} };
      {
        const prevEntry = f.projects[pKey].engineers[eKey];
        await noteProjectDates(req.params.project,
          {resourceLockedFrom:req.body.resourceLockedFrom,resourceLockedTill:req.body.resourceLockedTill,internalTarget:req.body.internalTarget,customerTarget:req.body.customerTarget},
          {before:prevEntry?{resourceLockedFrom:prevEntry.resourceLockedFrom,resourceLockedTill:prevEntry.resourceLockedTill,internalTarget:prevEntry.internalTarget,customerTarget:prevEntry.customerTarget}:undefined,by:req.body.updatedBy});
      }
      const prevSt = f.projects[pKey].engineers[eKey]?.currentStatus;
      f.projects[pKey].engineers[eKey] = {
        displayName: req.params.engineer,
        currentStatus: req.body.currentStatus || "not_started",
        resourceLockedFrom: req.body.resourceLockedFrom || undefined,
        resourceLockedTill: req.body.resourceLockedTill || undefined,
        internalTarget: req.body.internalTarget || undefined,
        customerTarget: req.body.customerTarget || undefined,
        updatedAt: new Date().toISOString(),
        updatedBy: req.body.updatedBy || undefined,
      };
      f.lastUpdated = new Date().toISOString();
      const newSt = String(f.projects[pKey].engineers[eKey].currentStatus);
      const handedChange = newSt === HANDED_STATUS || (prevSt === HANDED_STATUS && newSt !== HANDED_STATUS);
      if (handedChange) applyHandedToOverlay(f, req.params.project, newSt);
      await writeJsonFile("project-engineer-status.json", f, `Engineer status: ${req.params.engineer} on ${req.params.project}`);
      if (handedChange) await syncAssignmentsHanded(req.params.project, newSt);
      res.json({ success: true, entry: f.projects[pKey].engineers[eKey] });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  r.delete("/project-engineer-status/:project/:engineer", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<PEStatusFile>("project-engineer-status.json");
      if (!f) return res.json({ success: true });
      const pKey = peProjKey(req.params.project);
      if (f.projects[pKey]) {
        delete f.projects[pKey].engineers[norm(req.params.engineer)];
        if (Object.keys(f.projects[pKey].engineers).length === 0) delete f.projects[pKey];
      }
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile("project-engineer-status.json", f, `Remove engineer status: ${req.params.engineer} on ${req.params.project}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  


// ── PROJECT NAMES ─────────────────────────────────────────────────────────
  r.get("/project-names", async (_q, res) => {
    try {
      const [wf,pd0,handed]=await Promise.all([readActiveAssignments<WAFile>(),getProjectData(),getHandedKeys()]);
      const pd=pd0.filter(a=>!handed.has(handedProjectKey(a.projectName)));
      const seen=new Map<string,string>();
      const add=(name:string)=>{if(!name?.trim())return;const k=projKey(name);if(!seen.has(k)||name.trim().length>seen.get(k)!.length)seen.set(k,name.trim());};
      (wf?.assignments??[]).forEach(a=>add(a.projectName)); pd.forEach(a=>add(a.projectName));
      res.json(Array.from(seen.values()).sort());
    } catch (e: any) { res.status(503).json({ error: e.message }); }
  });

  // ── BLOG POSTS ────────────────────────────────────────────────────────────
  r.get("/blog-posts", async (req, res) => {
    try {
      const f=await readJsonFile<BlogFile>("blog-posts.json");
      let posts=(f?.posts??[]); if (!isAdmin(req)) posts=posts.filter(p=>p.isPublished);
      posts.sort((a,b)=>{if(a.isPinned!==b.isPinned)return a.isPinned?-1:1;return new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime();});
      res.json(posts);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.get("/blog-posts/:id", async (req, res) => {
    try {
      const f=await readJsonFile<BlogFile>("blog-posts.json");
      const post=(f?.posts??[]).find(p=>p.id===req.params.id);
      if (!post) return res.status(404).json({message:"Post not found"});
      if (!post.isPublished&&!isAdmin(req)) return res.status(403).json({message:"Not published"});
      res.json(post);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/blog-posts", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=(await readJsonFile<BlogFile>("blog-posts.json"))??{posts:[],lastUpdated:""};
      const post: BlogPost = { id:`post-${Date.now()}`, title:req.body.title??"Untitled", author:req.body.author??"Admin",
        date:req.body.date??new Date().toISOString().split("T")[0], category:req.body.category??"General",
        tags:req.body.tags??[], coverImage:req.body.coverImage??"", excerpt:req.body.excerpt??"",
        content:req.body.content??"", isPinned:req.body.isPinned??false, isPublished:req.body.isPublished??true,
        createdAt:new Date().toISOString() };
      f.posts.push(post); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("blog-posts.json",f,`New post: ${post.title}`);
      res.status(201).json(post);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.put("/blog-posts/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<BlogFile>("blog-posts.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const i=f.posts.findIndex(p=>p.id===req.params.id);
      if (i===-1) return res.status(404).json({message:"Post not found"});
      f.posts[i]={...f.posts[i],...req.body,id:req.params.id}; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("blog-posts.json",f,`Update post: ${f.posts[i].title}`);
      res.json(f.posts[i]);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/blog-posts/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<BlogFile>("blog-posts.json");
      if (!f) return res.status(404).json({message:"Not found"});
      const prev=f.posts.length; f.posts=f.posts.filter(p=>p.id!==req.params.id);
      if (f.posts.length===prev) return res.status(404).json({message:"Post not found"});
      f.lastUpdated=new Date().toISOString(); await writeJsonFile("blog-posts.json",f,`Delete post ${req.params.id}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── NOTIFICATIONS (V2 — readBy[] array) ──────────────────────────────────
  r.get("/notifications", async (req, res) => {
    try {
      maybeRunDelayAlerts().catch(() => {});
      const currentUser=((req.headers["x-current-user"] as string)||"guest").toLowerCase();
      const f=await readJsonFile<NotifFile2>("notifications.json");
      const notifs=(f?.notifications??[]).map(migrateNotif)
        .sort((a,b)=>new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime())
        .map(n=>({...n,isRead:n.readBy.includes(currentUser)||n.readBy.includes("__all__")}));
      res.json(notifs);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/notifications", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=(await readJsonFile<NotifFile2>("notifications.json"))??{notifications:[],lastUpdated:""};
      f.notifications=f.notifications.map(migrateNotif);
      const n: NotifV2 = { id:`notif-${Date.now()}`, title:req.body.title??"Notification",
        message:req.body.message??"", type:req.body.type??"info", link:req.body.link,
        isTicker:req.body.isTicker??false, readBy:[], author:req.body.author??"Admin",
        createdAt:new Date().toISOString() };
      f.notifications.push(n); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("notifications.json",f,`New notification: ${n.title}`);
      broadcastPush({title:n.title,body:n.message,url:"/notifications",tag:"notification"}).catch(()=>{});
      res.status(201).json(n);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/notifications/read-all", async (req, res) => {
    try {
      const currentUser=((req.headers["x-current-user"] as string)||"guest").toLowerCase();
      const f=await readJsonFile<NotifFile2>("notifications.json");
      if (!f) return res.json({success:true});
      f.notifications=f.notifications.map(migrateNotif);
      f.notifications.forEach(n=>{if(!n.readBy.includes(currentUser))n.readBy.push(currentUser);});
      f.lastUpdated=new Date().toISOString();
      await writeJsonFile("notifications.json",f,`Read all by ${currentUser}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/notifications/:id/read", async (req, res) => {
    try {
      const currentUser=((req.headers["x-current-user"] as string)||"guest").toLowerCase();
      const f=await readJsonFile<NotifFile2>("notifications.json");
      if (!f) return res.status(404).json({message:"Not found"});
      f.notifications=f.notifications.map(migrateNotif);
      const n=f.notifications.find(x=>x.id===req.params.id);
      if (!n) return res.status(404).json({message:"Not found"});
      if (!n.readBy.includes(currentUser)){n.readBy.push(currentUser);f.lastUpdated=new Date().toISOString();await writeJsonFile("notifications.json",f,`Read by ${currentUser}`);}
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/notifications/:id/ticker", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<NotifFile2>("notifications.json");
      if (!f) return res.status(404).json({message:"Not found"});
      f.notifications=f.notifications.map(migrateNotif);
      const n=f.notifications.find(x=>x.id===req.params.id);
      if (!n) return res.status(404).json({message:"Not found"});
      n.isTicker=req.body.isTicker??!n.isTicker; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("notifications.json",f,`Toggle ticker: ${n.title}`);
      res.json({success:true,isTicker:n.isTicker});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/notifications/:id", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const f=await readJsonFile<NotifFile2>("notifications.json");
      if (!f) return res.status(404).json({message:"Not found"});
      f.notifications=f.notifications.filter(n=>n.id!==req.params.id); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("notifications.json",f,`Delete notification ${req.params.id}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROJECTS ──────────────────────────────────────────────────────────────
  r.get("/projects", async (_q, res) => {
    try { const data=await getProjectData(); const seen=new Set<string>(); res.json(data.filter(d=>{const k=assignmentKey(d);return seen.has(k)?false:(seen.add(k),true);})); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.get("/projects/engineer/:name", async (req, res) => {
    try {
      const data=await getProjectData(); const needle=norm(req.params.name).replace(/\./g," "); const seen=new Set<string>();
      res.json(data.filter(d=>{const k=assignmentKey(d);if(seen.has(k))return false;seen.add(k);const names=(d.engineerName||"").split(",").map(n=>norm(n));return names.some(n=>n===needle||n.includes(needle)||needle.includes(n));}));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/projects", async (req, res) => {
    try { const result=await saveProjectAssignment(req.body); if(!result.success)return res.status(409).json({error:result.message}); res.status(201).json({message:result.message,id:result.id}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/projects/:id", async (req, res) => {
    try { const result=await updateProjectAssignment(parseInt(req.params.id,10),req.body); if(!result.success)return res.status(404).json({error:result.message}); res.json({message:result.message}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/projects/:id", async (req, res) => {
    try { const result=await deleteProjectAssignment(parseInt(req.params.id,10)); if(!result.success)return res.status(404).json({error:result.message}); res.json({message:result.message}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROJECT ACTIVITIES ────────────────────────────────────────────────────
  r.get("/project-activities", async (_q, res) => {
    try {
      const [activities,waFile]=await Promise.all([getProjectActivities(),readActiveAssignments<WAFile>()]);
      const activeAssignments=waFile?.assignments??[];
      const activeProjKeys=new Set(activeAssignments.filter(a=>a.projectName?.trim()).map(a=>projKey(a.projectName)));
      const filterByActive=activeProjKeys.size>0;
      const map=new Map<string,{projectName:string;currentStatus:string;activities:Record<string,string>}>();
      for (const e of activities) {
        const pk=projKey(e.projectName); if (filterByActive&&!activeProjKeys.has(pk)) continue;
        const k=e.projectName.trim().toLowerCase();
        if (map.has(k)) Object.assign(map.get(k)!.activities,e.activities);
        else map.set(k,{...e,activities:{...e.activities}});
      }
      const STATUS_DISPLAY: Record<string,string>={in_progress:"In Progress",not_started:"Not Started",completed:"Completed",on_hold:"On Hold",blocked:"Blocked"};
      const pKeys=new Set([...map.keys()].map(projKey));
      for (const a of activeAssignments) {
        if (!a.projectName?.trim()) continue;
        const k=a.projectName.trim().toLowerCase(); const pk=projKey(a.projectName);
        if (!map.has(k)&&!pKeys.has(pk)){map.set(k,{projectName:a.projectName.trim(),currentStatus:STATUS_DISPLAY[a.currentStatus??""]??a.currentStatus??"In Progress",activities:{}});pKeys.add(pk);}
      }
      res.json(Array.from(map.values()));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROJECT STATUS DATA ───────────────────────────────────────────────────
  r.get("/project-status-data", async (_q, res) => {
    try { const f=await readJsonFile<ProjectStatusFile>("project-status-data.json"); if(!f)return res.json({exists:false}); res.json({exists:true,...f}); }
    catch { res.json({exists:false}); }
  });
  r.post("/project-status-data", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      await writeJsonFile("project-status-data.json",{overrides:req.body.overrides??{},phases:req.body.phases??[],projects:req.body.projects??[],lastUpdated:new Date().toISOString()},"Update project status overrides");
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROJECT STATUS EXCEL ──────────────────────────────────────────────────
  r.get("/project-status-excel", async (_q, res) => {
    try {
      const token=process.env.GITHUB_TOKEN||""; const headers: Record<string,string>={"Accept":"application/vnd.github.v3+json","Cache-Control":"no-cache","User-Agent":"DRBTechVerse/1.0"};
      if (token) headers["Authorization"]=`token ${token}`;
      const apiRes=await fetch("https://api.github.com/repos/Github2drb/TechVerseImprove/contents/Project%20Status_May_Sept_2026.xlsx",{headers});
      if (!apiRes.ok){const txt=await apiRes.text();throw new Error(`GitHub API HTTP ${apiRes.status}: ${txt}`);}
      const meta: any=await apiRes.json(); res.json({content:meta.content,sha:meta.sha});
    } catch (e: any) { console.error("[project-status-excel]",e.message); res.status(500).json({error:e.message}); }
  });

  // ── PROJECT ACTIVITIES SAVE ───────────────────────────────────────────────
  r.post("/project-activities", async (req, res) => {
    try { const result=await upsertProjectActivity(req.body.projectName,req.body.date,req.body.activity); res.json(result); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/project-activities/status", async (req, res) => {
    try { const result=await upsertProjectActivity(req.body.projectName,"","",req.body.status); res.json(result); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── DAILY REPORT DATA ─────────────────────────────────────────────────────
  r.get("/daily-report-data", async (req, res) => {
    try {
      const {year,month}=req.query as {year?:string;month?:string};
      const f=await readJsonFile<DailyReportFile>("daily-report-data.json");
      if (!f) return res.json({attendance:{}});
      if (year&&month!==undefined) return res.json({attendance:f.attendance?.[year]?.[month]??{}});
      res.json(f);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/daily-report-data", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({message:"Admin only"});
      const {year,month,attendance}=req.body as {year?:string|number;month?:string|number;attendance?:Record<string,Record<string,string>>};
      if (!year||month===undefined||!attendance) return res.status(400).json({message:"year, month, attendance required"});
      const f=(await readJsonFile<DailyReportFile>("daily-report-data.json"))??{attendance:{},lastUpdated:""};
      const y=String(year); const m=String(month);
      if (!f.attendance[y]) f.attendance[y]={}; f.attendance[y][m]=attendance; f.lastUpdated=new Date().toISOString();
      await writeJsonFile("daily-report-data.json",f,`Daily report save: ${y}-${String(parseInt(m)+1).padStart(2,"0")}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROFILE SUMMARY (Profile dropdown panel) ──────────────────────────────
  // Attendance %, assigned projects, and task/project completion % for one
  // engineer — used by the "Profile" item in the header user menu. Read-only,
  // public (anyone logged in can look up their own profile by name).
  r.get("/profile-summary/:name", async (req, res) => {
    try {
      const rawName = req.params.name;
      const now = new Date();
      const year = now.getFullYear();
      const month = now.getMonth(); // 0-indexed — matches daily-report-data.json's month key
      const isCurrentMonth = true; // this route only ever reports the current month

      const [engMasterFile, dailyReportFile, waFile, peStatusFile] = await Promise.all([
        readJsonFile<EngConfigFile>("engineers_master_list.json"),
        readJsonFile<DailyReportFile>("daily-report-data.json"),
        readActiveAssignments<WAFile>(),
        readJsonFile<{ projects: Record<string, { projectName: string; engineers: Record<string, any> }> }>("project-engineer-status.json"),
      ]);

      const masterList = engMasterFile?.engineers ?? [];
      const matchedEng = masterList.find(e => fuzzyMatchEngineer(e.name, rawName)) ?? masterList.find(e => norm(e.name) === norm(rawName));

      // ── Attendance for this month ──────────────────────────────────────
      const FULL_LEAVE = new Set(["Leave", "RH", "CL", "EL", "COff"]);
      const HALF_LEAVE = new Set(["FH", "P/L", "L/P"]);
      let attendancePercent = 0, daysPresent = 0, workdaysCounted = 0;
      if (matchedEng) {
        const monthAttendance = ((dailyReportFile?.attendance as any)?.[String(year)]?.[String(month)]) ?? {};
        const engAttendance: Record<string, string> = monthAttendance[matchedEng.id] ?? {};
        const lastDay = isCurrentMonth ? now.getDate() : new Date(year, month + 1, 0).getDate();
        for (let d = 1; d <= lastDay; d++) {
          const dow = new Date(year, month, d).getDay();
          if (dow === 0 || dow === 6) continue; // weekend — never counted
          workdaysCounted++;
          const val = engAttendance[String(d)];
          if (val && FULL_LEAVE.has(val)) { /* absent — 0 */ }
          else if (val && HALF_LEAVE.has(val)) { daysPresent += 0.5; }
          else { daysPresent += 1; } // site name, WFH, WP+, or unset (defaults present, matching the Daily Report page)
        }
        attendancePercent = workdaysCounted > 0 ? Math.round((daysPresent / workdaysCounted) * 100) : 0;
      }

      // ── Projects assigned + completion (respects per-engineer status overrides) ──
      const myAssignments = (waFile?.assignments ?? []).filter(a => a.engineerName && matchEngineer(a.engineerName, rawName));
      const peProjects = peStatusFile?.projects ?? {};
      const effectiveStatus = (a: WeeklyAssignment): string => {
        if (a.currentStatus === "completed") return "completed";
        const proj = peProjects[a.projectName.trim().toLowerCase()];
        const override = proj?.engineers?.[norm(rawName)];
        return override?.currentStatus || a.currentStatus;
      };
      const seenProj = new Set<string>();
      const projects: Array<{ projectName: string; status: string }> = [];
      for (const a of myAssignments) {
        const key = a.projectName.trim().toLowerCase();
        if (seenProj.has(key)) continue;
        seenProj.add(key);
        projects.push({ projectName: a.projectName, status: effectiveStatus(a) });
      }
      const completedProjects = projects.filter(p => p.status === "completed").length;

      const allTasks = myAssignments.flatMap(a => a.tasks ?? []);
      const completedTasks = allTasks.filter(t => t.status === "completed").length;
      const taskCompletionPercent = allTasks.length > 0 ? Math.round((completedTasks / allTasks.length) * 100) : 0;

      res.json({
        name: rawName,
        trackedAsEngineer: !!matchedEng,
        month: `${year}-${String(month + 1).padStart(2, "0")}`,
        attendancePercent, daysPresent, workdaysCounted,
        projects, totalProjects: projects.length, completedProjects,
        totalTasks: allTasks.length, completedTasks, taskCompletionPercent,
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── NOTICE BOARD ──────────────────────────────────────────────────────────
  r.get("/notice-board/:engineer", async (req, res) => {
    try { const f=await readJsonFile<NBFile>("notice-board.json"); res.json(f?.data?.[nbKey(req.params.engineer)]??{comments:[],dismissedMissed:[]}); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/notice-board/:engineer/comment", async (req, res) => {
    try {
      const key=nbKey(req.params.engineer);
      const f=(await readJsonFile<NBFile>("notice-board.json"))??{data:{},lastUpdated:""};
      if (!f.data[key]) f.data[key]={comments:[],dismissedMissed:[]};
      const comment: NBComment={id:`c-${Date.now()}`,text:req.body.text??"",date:req.body.date??new Date().toISOString().split("T")[0],type:req.body.type??"note",createdAt:new Date().toISOString()};
      f.data[key].comments.push(comment);
      if (f.data[key].comments.length>50) f.data[key].comments=f.data[key].comments.slice(-50);
      f.lastUpdated=new Date().toISOString(); await writeJsonFile("notice-board.json",f,`NB comment: ${req.params.engineer}`);
      res.status(201).json(comment);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/notice-board/:engineer/comment/:id", async (req, res) => {
    try {
      const key=nbKey(req.params.engineer); const f=await readJsonFile<NBFile>("notice-board.json");
      if (!f?.data?.[key]) return res.status(404).json({message:"Not found"});
      f.data[key].comments=f.data[key].comments.filter(c=>c.id!==req.params.id); f.lastUpdated=new Date().toISOString();
      await writeJsonFile("notice-board.json",f,`NB delete comment: ${req.params.engineer}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.patch("/notice-board/:engineer/dismiss/:assignmentId", async (req, res) => {
    try {
      const key=nbKey(req.params.engineer);
      const f=(await readJsonFile<NBFile>("notice-board.json"))??{data:{},lastUpdated:""};
      if (!f.data[key]) f.data[key]={comments:[],dismissedMissed:[]};
      if (!f.data[key].dismissedMissed.includes(req.params.assignmentId)) f.data[key].dismissedMissed.push(req.params.assignmentId);
      f.lastUpdated=new Date().toISOString(); await writeJsonFile("notice-board.json",f,`NB dismiss: ${req.params.engineer}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PUSH NOTIFICATIONS ────────────────────────────────────────────────────
  r.get("/push/vapid-public-key", (_req, res) => { res.json({publicKey:process.env.VAPID_PUBLIC_KEY||""}); });
  r.get("/push/status/:engineer", async (req, res) => {
    try { const f=await readJsonFile<PushFile>("push-subscriptions.json"); const subscribed=!!f?.subscriptions?.[pushKey(req.params.engineer)]; res.json({subscribed,total:Object.keys(f?.subscriptions??{}).length}); }
    catch { res.json({subscribed:false,total:0}); }
  });
  r.post("/push/subscribe", async (req, res) => {
    try {
      const {subscription,engineerName}=req.body;
      if (!subscription?.endpoint||!engineerName) return res.status(400).json({error:"subscription and engineerName required"});
      const f=(await readJsonFile<PushFile>("push-subscriptions.json"))??{subscriptions:{}};
      f.subscriptions[pushKey(engineerName)]={endpoint:subscription.endpoint,keys:subscription.keys,engineerName:engineerName.trim(),subscribedAt:new Date().toISOString()};
      await writeJsonFile("push-subscriptions.json",f,`Push subscribe: ${engineerName}`);
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.delete("/push/unsubscribe/:engineer", async (req, res) => {
    try {
      const f=await readJsonFile<PushFile>("push-subscriptions.json");
      if (f?.subscriptions){delete f.subscriptions[pushKey(req.params.engineer)];await writeJsonFile("push-subscriptions.json",f,`Push unsubscribe: ${req.params.engineer}`);}
      res.json({success:true});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  r.post("/push/send", async (req, res) => {
    try {
      const {engineerName,title,body,url}=req.body;
      if (!title||!body) return res.status(400).json({error:"title and body required"});
      if (engineerName){const sent=await sendPushToEngineer(engineerName,{title,body,url:url||"/"});res.json({success:sent,message:sent?"Sent":"Engineer not subscribed"});}
      else{await broadcastPush({title,body,url:url||"/",tag:"broadcast"});res.json({success:true,message:"Broadcast sent"});}
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PERFORMANCE ───────────────────────────────────────────────────────────
  r.get("/performance/week", async (req, res) => {
    try {
      const weekStart=(req.query.weekStart as string)||(()=>{const d=new Date();d.setHours(0,0,0,0);const day=d.getDay();d.setDate(d.getDate()-(day===0?6:day-1));return d.toISOString().split("T")[0];})();
      const weekDates: string[]=[]; const wStart=new Date(weekStart);
      for(let i=0;i<5;i++){const d=new Date(wStart);d.setDate(wStart.getDate()+i);weekDates.push(d.toISOString().split("T")[0]);}
      const [dailyData,projectActivities,waFile,authFile]=await Promise.all([readJsonFile<any>("daily-activities.json"),readJsonFile<{projectActivities:any[]}>("project-activities.json"),readActiveAssignments<{assignments:any[]}>(),readJsonFile<{engineers:any[]}>("engineers_auth.json")]);
      const engineers: string[]=(authFile?.engineers??[]).filter((e:any)=>e.isActive!==false&&e.role!=="admin").map((e:any)=>e.name??e.username);
      const results=engineers.map(name=>{
        const nameLower=name.toLowerCase(); let daysPresent=0; const totalWorkdays=weekDates.length;
        try {
          if(dailyData?.engineers){const ee=dailyData.engineers.find((e:any)=>(e.name??e.engineerName??"").toLowerCase()===nameLower);if(ee?.activities)daysPresent=weekDates.filter(d=>ee.activities[d]&&ee.activities[d]!==""&&ee.activities[d]!=="—").length;}
          else if(dailyData?.data){daysPresent=weekDates.filter(d=>dailyData.data[d]?.[name]||dailyData.data[d]?.[nameLower]).length;}
        } catch {}
        const attendanceScore=totalWorkdays>0?Math.round((daysPresent/totalWorkdays)*100):0;
        let logEntries=0;
        try{for(const proj of (projectActivities?.projectActivities??[])){for(const [date,activity] of Object.entries(proj.activities??{})){if(!weekDates.includes(date))continue;const actStr=(activity as string).toLowerCase();if(actStr.includes("@"+nameLower.replace(/\s+/g,""))||actStr.includes(nameLower)||actStr.includes(name.toLowerCase().split(" ")[0]))logEntries++;}}}catch{}
        const logScore=Math.min(Math.round((logEntries/10)*100),100);
        const myA=(waFile?.assignments??[]).filter((a:any)=>{const an=(a.engineerName??"").toLowerCase();return an===nameLower||an.includes(nameLower.split(" ")[0]);});
        const allT=myA.flatMap((a:any)=>a.tasks??[]);
        const wt=allT.filter((t:any)=>{const td=t.assignedDate??t.targetDate??weekStart;return td>=weekStart&&td<=weekDates[4];});
        const ct=(wt.length>0?wt:allT).filter((t:any)=>t.status==="completed").length;
        const tt=wt.length>0?wt.length:allT.length;
        const taskScore=tt>0?Math.round((ct/tt)*100):0;
        const overallScore=Math.round((attendanceScore*0.40)+(taskScore*0.40)+(logScore*0.20));
        return {name,overallScore,attendanceScore,taskScore,logScore,daysPresent,totalWorkdays,logEntries,tasksCompleted:ct,totalTasks:tt,level:overallScore>=90?"Expert":overallScore>=75?"Proficient":overallScore>=50?"Developing":"Learning"};
      });
      results.sort((a,b)=>b.overallScore-a.overallScore);
      const ranked=results.map((r,i)=>({...r,rank:i+1}));
      const starPerformer=ranked[0]?.overallScore>60?ranked[0]:null;
      const teamEfficiency=ranked.length>0?Math.round(ranked.reduce((s,r)=>s+r.overallScore,0)/ranked.length):0;
      res.json({weekStart,weekDates,teamEfficiency,starPerformer,topPerformers:ranked.filter(r=>r.overallScore>=75).length,needsSupport:ranked.filter(r=>r.overallScore<50).length,engineers:ranked});
    } catch(e:any){res.status(500).json({error:e.message});}
  });

  // ── ANALYTICS ─────────────────────────────────────────────────────────────
  r.get("/analytics", async (_q, res) => { try{res.json(await getAnalyticsSummary());}catch(e:any){res.status(500).json({error:e.message});} });
  r.get("/analytics/engineer-workload", async (_q, res) => {
    try {
      const [wf,mf]=await Promise.all([readActiveAssignments<WAFile>(),readJsonFile<EngConfigFile>("engineers_master_list.json")]);
      const master=mf?.engineers??[]; const clean=(s:string)=>s.trim().replace(/\s*\([^)]*\)\s*/g,"").trim().toLowerCase();
      const resolve=(raw:string)=>master.find(e=>clean(e.name)===clean(raw))?.name??raw.trim();
      const em=new Map<string,Map<string,{projectName:string;status:string;scopeOfWork:string;coEngineers:string[]}>>();
      for (const a of (wf?.assignments??[])) {
        if((a.currentStatus??"").toLowerCase()==="completed")continue;
        const engs=a.engineerName.split(",").map(n=>resolve(n.trim())).filter(Boolean); const pk=projKey(a.projectName);
        for (const eng of engs){if(!em.has(eng))em.set(eng,new Map());const pm=em.get(eng)!;if(!pm.has(pk)||a.projectName.trim().length>(pm.get(pk)?.projectName.trim().length??0))pm.set(pk,{projectName:a.projectName.trim(),status:STATUS[a.currentStatus]||a.currentStatus,scopeOfWork:a.notes||a.constraint||"Not specified",coEngineers:engs.filter(e=>e!==eng)});}
      }
      const now=new Date();
      const engineers=Array.from(em.entries()).map(([name,pm])=>({name,projects:Array.from(pm.values()),projectCount:pm.size})).sort((a,b)=>b.projectCount-a.projectCount);
      res.json({currentMonth:now.toLocaleString("default",{month:"long",year:"numeric"}),nextMonth:new Date(now.getFullYear(),now.getMonth()+1,1).toLocaleString("default",{month:"long",year:"numeric"}),engineers,totalEngineers:engineers.length,totalAssignments:engineers.reduce((s,e)=>s+e.projectCount,0)});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── PROJECTS MASTER LIST ──────────────────────────────────────────────────
  r.get("/projects-master", async (_q, res) => {
    try{const list=await getProjectMasterList();const seen=new Set<string>();res.json(list.filter(p=>{const k=p.projectNumber.toLowerCase();return seen.has(k)?false:(seen.add(k),true);}));}catch(e:any){res.status(500).json({error:e.message});}
  });
  r.post("/projects-master", async (req, res) => {
    try{const{projectNumber,projectName}=req.body;if(!projectNumber||!projectName)return res.status(400).json({error:"projectNumber and projectName required"});const result=await addProjectToMasterList(projectNumber,projectName);if(!result.success)return res.status(409).json({error:result.message});res.json({message:result.message});}catch(e:any){res.status(500).json({error:e.message});}
  });
  r.get("/projects-overview", async (_q, res) => {
    try{const[data,ml,engs]=await Promise.all([getProjectData(),getProjectMasterList(),getEngineersMasterList()]);const masterNames=new Set(engs.map(e=>norm(e.name)));const pm=new Map<string,{projectName:string;projectNumber:string|null;engineers:string[];status:string;latestEnd:string}>();for(const a of data){const k=a.projectName.trim().toLowerCase();const pn=extractProjectNumber(a.projectName);if(!pm.has(k))pm.set(k,{projectName:a.projectName.trim(),projectNumber:pn,engineers:[],status:a.status,latestEnd:a.endDate});const e=pm.get(k)!;const eng=a.engineerName.trim();if(masterNames.has(norm(eng))&&!e.engineers.some(x=>norm(x)===norm(eng)))e.engineers.push(eng);if(a.endDate>e.latestEnd)e.latestEnd=a.endDate;if(a.status==="In Progress")e.status="In Progress";}res.json(Array.from(pm.values()).map(p=>({...p,registeredInMaster:p.projectNumber?validateProjectNumber(p.projectNumber,ml):false})));}catch(e:any){res.status(500).json({error:e.message});}
  });
  r.post("/validate", async (req, res) => {
    try{const{engineerName,projectName}=req.body;const[engs,ml]=await Promise.all([getEngineersMasterList(),getProjectMasterList()]);const errors:string[]=[];if(engineerName&&!validateEngineerName(engineerName,engs))errors.push(`Engineer "${engineerName}" not in master list`);if(projectName){const pn=extractProjectNumber(projectName);if(pn&&ml.length>0&&!validateProjectNumber(pn,ml))errors.push(`Project "${pn}" will be auto-registered`);}res.json({valid:errors.length===0,errors});}catch(e:any){res.status(500).json({error:e.message});}
  });
  r.get("/debug-users", async (_q, res) => {
    try{const f=await readJsonFile<CredFile>("engineers_auth.json");res.json({count:f?.engineers?.length??0,usernames:(f?.engineers??[]).map(e=>e.username)});}catch(e:any){res.status(500).json({error:e.message});}
  });

  // ── ADD TO server/routes.ts — paste before the HEALTH section ────────────────
// Material Procurement Tracker — BOM/PR/PO/Receipt tracking per project

interface MaterialRow {
  id: string; name: string; qty: string; unit: string;
  bomDate?: string; prCreated?: string; prApproved?: string;
  poCreated?: string; poApproved?: string;
  targetReceipt?: string; actualReceipt?: string; notes?: string;
}
interface ProjectMaterialData {
  projectName: string; bomPath: string; materials: MaterialRow[];
}
interface MaterialTrackerFile {
  projects: Record<string, ProjectMaterialData>; // key = projectName.toLowerCase().trim()
  lastUpdated: string;
}
function matKey(name: string) { return name.trim().toLowerCase(); }

// List all tracked project names
r.get("/material-tracker", async (_q, res) => {
  try {
    const f = await readJsonFile<MaterialTrackerFile>("material-tracker.json");
    res.json(Object.values(f?.projects ?? {}).map(p => p.projectName));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Get data for one project
r.get("/material-tracker/:project", async (req, res) => {
  try {
    const f = await readJsonFile<MaterialTrackerFile>("material-tracker.json");
    const data = f?.projects?.[matKey(req.params.project)];
    if (!data) return res.json({ projectName: req.params.project, bomPath: "", materials: [] });
    res.json(data);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Save data for one project
r.post("/material-tracker/:project", async (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
    const f = (await readJsonFile<MaterialTrackerFile>("material-tracker.json")) ?? { projects: {}, lastUpdated: "" };
    const key = matKey(req.params.project);
    f.projects[key] = {
      projectName: req.body.projectName || req.params.project,
      bomPath: req.body.bomPath || "",
      materials: Array.isArray(req.body.materials) ? req.body.materials : [],
    };
    f.lastUpdated = new Date().toISOString();
    await writeJsonFile("material-tracker.json", f, `Material tracker update: ${req.params.project}`);
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Delete a project's material tracking
r.delete("/material-tracker/:project", async (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
    const f = await readJsonFile<MaterialTrackerFile>("material-tracker.json");
    if (!f) return res.json({ success: true });
    delete f.projects[matKey(req.params.project)];
    f.lastUpdated = new Date().toISOString();
    await writeJsonFile("material-tracker.json", f, `Material tracker delete: ${req.params.project}`);
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

interface StationImage {
  url: string;
  caption?: string;
  uploadedAt: string;
}
 
interface StationDoc {
  id: string;
  name: string;
  status: string;
  electricalParts: string;
  process: string;
  inputs: string;
  outputs: string;
  images: StationImage[];
}
 
interface EquipmentDoc {
  projectName: string;
  synopsis: string;
  plcArchitecture: string;
  safetyLayout: string;
  hasMultipleStations: boolean;
  stations: StationDoc[];
  updatedAt: string;
  updatedBy?: string;
}
 
function blankEquipmentDoc(projectName: string): EquipmentDoc {
  return {
    projectName,
    synopsis: "",
    plcArchitecture: "",
    safetyLayout: "",
    hasMultipleStations: false,
    stations: [],
    updatedAt: new Date().toISOString(),
  };
}
 
function slugify(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
 
// ---- Image upload helper (GitHub Contents API, base64) -------------------
// Adjust DATA_REPO_OWNER / DATA_REPO_NAME / GITHUB_TOKEN to match the
// constants already used by readJsonFile/writeJsonFile in this file.
 
const DATA_REPO_OWNER = "Github2drb";
const DATA_REPO_NAME = "Controls_Team_Tracker";
 
async function uploadImageToGithub(
  path: string,          // e.g. "equipment-images/acme-line-1/station-1-1699999999-photo.jpg"
  base64Content: string, // raw base64, no "data:image/..;base64," prefix
  commitMessage: string
): Promise<string> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN not set");
 
  const url = `https://api.github.com/repos/${DATA_REPO_OWNER}/${DATA_REPO_NAME}/contents/${path}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: commitMessage,
      content: base64Content,
    }),
  });
 
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub upload failed (${res.status}): ${text}`);
  }
 
  return `https://raw.githubusercontent.com/${DATA_REPO_OWNER}/${DATA_REPO_NAME}/main/${path}`;
}
 
// ---- Routes ---------------------------------------------------------------
// Paste inside registerRoutes(r) where `r` is the existing router.
 
// GET /api/equipment-docs/:project — fetch one project's doc (public)
r.get("/equipment-docs/:project", async (req, res) => {
  try {
    const projectName = decodeURIComponent(req.params.project);
    const all = await readJsonFile<EquipmentDoc[]>("equipment-docs.json").catch(() => []);
    const doc = (all || []).find((d) => d.projectName === projectName);
    res.json(doc ?? blankEquipmentDoc(projectName));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Failed to load equipment doc" });
  }
});
 
// POST /api/equipment-docs/:project — upsert full doc (Admin)
r.post("/equipment-docs/:project", async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Admin only" });
  try {
    const projectName = decodeURIComponent(req.params.project);
    const body = req.body as Partial<EquipmentDoc>;
    const all = (await readJsonFile<EquipmentDoc[]>("equipment-docs.json").catch(() => [])) || [];
 
    const idx = all.findIndex((d) => d.projectName === projectName);
    const existing = idx >= 0 ? all[idx] : blankEquipmentDoc(projectName);
 
    const updated: EquipmentDoc = {
      ...existing,
      ...body,
      projectName,
      stations: body.stations ?? existing.stations,
      updatedAt: new Date().toISOString(),
      updatedBy: (req.headers["x-admin-auth"] ? "admin" : undefined),
    };
 
    if (idx >= 0) all[idx] = updated;
    else all.push(updated);
 
    await writeJsonFile("equipment-docs.json", all, `Update equipment doc: ${projectName}`);
    res.json(updated);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Failed to save equipment doc" });
  }
});
 
// POST /api/equipment-docs/:project/image — upload a station image (Admin)
// body: { stationId: string; filename: string; base64: string }  (base64 = raw, no data-URI prefix)
r.post("/equipment-docs/:project/image", async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Admin only" });
  try {
    const projectName = decodeURIComponent(req.params.project);
    const { stationId, filename, base64 } = req.body as {
      stationId: string;
      filename: string;
      base64: string;
    };
    if (!stationId || !filename || !base64) {
      return res.status(400).json({ error: "stationId, filename and base64 are required" });
    }
 
    const safeName = filename.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    const path = `equipment-images/${slugify(projectName)}/${stationId}-${Date.now()}-${safeName}`;
    const url = await uploadImageToGithub(path, base64, `Add station image: ${projectName} / ${stationId}`);
 
    res.json({ url, uploadedAt: new Date().toISOString() });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Failed to upload image" });
  }
});

  // ── COMMISSIONING TRACKER — station-wise project commissioning detail ────
  interface CommImageRef { name: string; url: string; uploadedBy?: string; uploadedAt?: string; }
  interface CommStationRow {
    id: string; label: string; description: string;
    electricalConstraint: string; mechanicalConstraint: string;
    trialTime: string; status: string; notes: string;
    images?: CommImageRef[];
  }
  interface CommChecklistItem { id: string; text: string; done: boolean; doneBy?: string; doneAt?: string; }
  interface CommPhase { id: string; title: string; subtitle: string; items: CommChecklistItem[]; }
  interface CommissioningProjectData {
    projectName: string;
    stations: CommStationRow[];
    commInterface: CommStationRow[];
    phases: CommPhase[];
    siteInchargeEmail?: string;
    programManagerEmail?: string;
    lastUpdated?: string;
    updatedBy?: string;
  }
  interface CommissioningFile {
    projects: Record<string, CommissioningProjectData>; // key = projectName.toLowerCase().trim()
    lastUpdated: string;
  }
  function commKey(name: string) { return name.trim().toLowerCase(); }

  // List all tracked project names
  r.get("/commissioning-tracker", async (_q, res) => {
    try {
      maybeSendDailyReminders().catch(() => {});
      const f = await readJsonFile<CommissioningFile>("commissioning-tracker.json");
      res.json(Object.values(f?.projects ?? {}).map(p => p.projectName));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Get commissioning data for one project (empty shell if not tracked yet)
  r.get("/commissioning-tracker/:project", async (req, res) => {
    try {
      const f = await readJsonFile<CommissioningFile>("commissioning-tracker.json");
      const data = f?.projects?.[commKey(req.params.project)];
      if (!data) return res.json({ projectName: req.params.project, stations: [], commInterface: [], phases: [] });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Save commissioning data for one project (open to all logged-in engineers)
  r.post("/commissioning-tracker/:project", async (req, res) => {
    try {
      const f = (await readJsonFile<CommissioningFile>("commissioning-tracker.json")) ?? { projects: {}, lastUpdated: "" };
      const key = commKey(req.params.project);
      f.projects[key] = {
        projectName: req.body.projectName || req.params.project,
        stations: Array.isArray(req.body.stations) ? req.body.stations : [],
        commInterface: Array.isArray(req.body.commInterface) ? req.body.commInterface : [],
        phases: Array.isArray(req.body.phases) ? req.body.phases : [],
        siteInchargeEmail: typeof req.body.siteInchargeEmail === "string" ? req.body.siteInchargeEmail.trim() : "",
        programManagerEmail: typeof req.body.programManagerEmail === "string" ? req.body.programManagerEmail.trim() : "",
        lastUpdated: new Date().toISOString(),
        updatedBy: typeof req.body.updatedBy === "string" ? req.body.updatedBy : "",
      };
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile("commissioning-tracker.json", f, `Commissioning update: ${req.params.project}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Remove a project from commissioning tracking (admin only)
  r.delete("/commissioning-tracker/:project", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = await readJsonFile<CommissioningFile>("commissioning-tracker.json");
      if (!f) return res.json({ success: true });
      delete f.projects[commKey(req.params.project)];
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile("commissioning-tracker.json", f, `Commissioning delete: ${req.params.project}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── DAILY SITE ACTIVITY LOG — station-wise, per engineer, per date ────────
  type DailyLogPhase = "installation_commissioning" | "sat" | "signoff";
  const DAILY_LOG_PHASE_LABEL: Record<DailyLogPhase, string> = {
    installation_commissioning: "Installation & Commissioning",
    sat: "Site Acceptance Test (SAT)",
    signoff: "Sign-off",
  };
  const DAILY_LOG_SUPPORT_TYPES = ["technical", "communication", "integration", "other"];
  const dailyLogPhase = (v: unknown): DailyLogPhase =>
    v === "sat" || v === "signoff" ? v : "installation_commissioning";
  interface DailyLogAttachment { name: string; path: string; sizeBytes: number; uploadedBy?: string; uploadedAt: string; }
  interface DailyLogEntry {
    id: string;
    date: string;                 // YYYY-MM-DD
    engineer: string;
    stationId: string;
    stationLabel: string;
    targetCount: number;
    targetDescription: string;
    completedCount: number;
    completedDescription: string;
    pendingDescription: string;
    constraints: string;
    postponedDescription: string;
    postponedReason: string;
    daysNeeded: number | null;
    // Added with the merged form — optional because older entries do not have them
    phase?: DailyLogPhase;                       // missing = installation_commissioning
    plannedDays?: number | null;                 // working days assigned from `date` (inclusive)
    supplierSupport?: { needed: boolean; type: string; detail: string };
    additionalHardware?: string;
    additionalSoftware?: string;
    attachments?: DailyLogAttachment[];
    createdAt: string;
    updatedAt: string;
  }
  interface DailyLogProjectData { projectName: string; logs: DailyLogEntry[]; }
  interface DailyLogFile {
    projects: Record<string, DailyLogProjectData>; // key = projectName.toLowerCase().trim()
    lastUpdated: string;
  }

  // Email the Site Incharge / Program Manager a summary of one saved daily log.
  // Never throws — a mail failure must not fail the (already-persisted) save.
  async function sendDailyLogEmail(
    projectName: string,
    entry: DailyLogEntry,
    contacts: { siteInchargeEmail?: string; programManagerEmail?: string },
    targets: { internalTarget?: string | null; customerTarget?: string | null },
    isComplete: boolean = false
  ): Promise<{ attempted: boolean; sent: boolean; recipients: string[]; error?: string }> {
    const recipients = [contacts.siteInchargeEmail, contacts.programManagerEmail]
      .map(e => (e ?? "").trim())
      .filter(Boolean);
    if (recipients.length === 0) return { attempted: false, sent: false, recipients: [] };

    const today = cmStartOfDay(new Date());
    const eff = entry.targetCount > 0 ? Math.round((entry.completedCount / entry.targetCount) * 100) : null;
    const lines: string[] = [];
    lines.push(`Date: ${entry.date}    Engineer: ${entry.engineer}    Station: ${entry.stationLabel}`);
    lines.push(`Phase: ${DAILY_LOG_PHASE_LABEL[dailyLogPhase(entry.phase)]}`);
    if (entry.plannedDays) lines.push(`Days assigned from this date: ${entry.plannedDays} working day(s)`);
    lines.push("");
    lines.push(`Target for today: ${entry.targetCount}${entry.targetDescription ? " — " + entry.targetDescription : ""}`);
    lines.push(entry.completedDescription || entry.completedCount
      ? `Completed today: ${entry.completedCount}${entry.completedDescription ? " — " + entry.completedDescription : ""}`
      : "Completed today: not entered yet");
    if (eff !== null) lines.push(`Efficiency: ${eff}%`);
    if (entry.pendingDescription) lines.push(`Pending: ${entry.pendingDescription}`);
    if (entry.constraints) lines.push(`Constraint faced: ${entry.constraints}`);
    if (entry.postponedDescription) {
      lines.push(`Postponed to next day: ${entry.postponedDescription}${entry.postponedReason ? ` (Reason: ${entry.postponedReason})` : ""}`);
    }
    if (typeof entry.daysNeeded === "number") lines.push(`Engineer's estimate: ${entry.daysNeeded} more working day(s) needed`);
    if (entry.supplierSupport?.needed) {
      lines.push(`SUPPLIER SUPPORT NEEDED${entry.supplierSupport.type ? ` (${entry.supplierSupport.type})` : ""}${entry.supplierSupport.detail ? `: ${entry.supplierSupport.detail}` : ""}`);
    }
    if (entry.additionalHardware) lines.push(`Additional hardware required: ${entry.additionalHardware}`);
    if (entry.additionalSoftware) lines.push(`Additional software required: ${entry.additionalSoftware}`);
    if (entry.attachments?.length) lines.push(`Backup files attached: ${entry.attachments.map(a => a.name).join(", ")}`);
    lines.push("");
    if (isComplete) {
      // Fully commissioned — date tracking has stopped, so the email should not
      // frame a finished project as overdue.
      lines.push(`Status: Installation & Commissioning COMPLETE — date tracking stopped.`);
      if (targets.internalTarget) lines.push(`Internal Target was: ${targets.internalTarget}`);
      if (targets.customerTarget) lines.push(`Customer Target was: ${targets.customerTarget}`);
    } else {
      if (targets.internalTarget) {
        const d = cmWorkingDaysBetween(today, cmStartOfDay(targets.internalTarget));
        lines.push(`Internal Target: ${targets.internalTarget} — ${d >= 0 ? `${d} working day(s) left` : `${Math.abs(d)} day(s) OVERDUE`}`);
      }
      if (targets.customerTarget) {
        const d = cmWorkingDaysBetween(today, cmStartOfDay(targets.customerTarget));
        lines.push(`Customer Target: ${targets.customerTarget} — ${d >= 0 ? `${d} working day(s) left` : `${Math.abs(d)} day(s) OVERDUE`}`);
      }
    }
    lines.push("");
    lines.push("— Sent automatically from the DRB TechVerse Controls Dashboard (Project Commissioning Tracker).");
    const text = lines.join("\n");
    const html = `<pre style="font-family:inherit;white-space:pre-wrap">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;

    const result = await sendViaResend({
      to: recipients,
      subject: `Daily Controls Log — ${projectName} — ${entry.date}`,
      text, html,
    });
    if (!result.ok) {
      console.error("[commissioning-daily-log email]", result.error);
      return { attempted: true, sent: false, recipients, error: result.error };
    }
    return { attempted: true, sent: true, recipients };
  }

  // List/recall all logs for one project (used to seed the form + history table)
  r.get("/commissioning-daily-logs/:project", async (req, res) => {
    try {
      maybeSendDailyReminders().catch(() => {});
      const f = await readJsonFile<DailyLogFile>("commissioning-daily-logs.json");
      const data = f?.projects?.[commKey(req.params.project)];
      res.json({ projectName: req.params.project, logs: data?.logs ?? [] });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Upsert one daily log entry (open to all logged-in engineers, like commissioning-tracker)
  r.post("/commissioning-daily-logs/:project", async (req, res) => {
    try {
      const body = req.body ?? {};
      const id = typeof body.id === "string" && body.id ? body.id : `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const date = typeof body.date === "string" && body.date ? body.date : cmISO(new Date());
      const engineer = typeof body.engineer === "string" ? body.engineer.trim() : "";
      if (!engineer) return res.status(400).json({ error: "engineer is required" });

      const key = commKey(req.params.project);
      const projectName: string = body.projectName || req.params.project;
      const now = new Date().toISOString();
      const text = (v: unknown, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
      const plannedDays = Math.min(366, Math.max(0, Math.floor(Number(body.plannedDays) || 0))) || null;
      const attachments: DailyLogAttachment[] | undefined = Array.isArray(body.attachments)
        ? body.attachments
            .filter((a: any) => typeof a?.path === "string" && a.path.startsWith("project-backups/") && !a.path.includes(".."))
            .slice(0, 50)
            .map((a: any) => ({
              name: text(a.name, 120), path: text(a.path, 300), sizeBytes: Number(a.sizeBytes) || 0,
              uploadedBy: text(a.uploadedBy, 120), uploadedAt: text(a.uploadedAt, 40),
            }))
        : undefined;

      const entry: DailyLogEntry = {
        id, date, engineer,
        stationId: typeof body.stationId === "string" && body.stationId ? body.stationId : "general",
        stationLabel: typeof body.stationLabel === "string" ? body.stationLabel : "General / Whole Project",
        targetCount: Number(body.targetCount) || 0,
        targetDescription: typeof body.targetDescription === "string" ? body.targetDescription : "",
        completedCount: Number(body.completedCount) || 0,
        completedDescription: typeof body.completedDescription === "string" ? body.completedDescription : "",
        pendingDescription: typeof body.pendingDescription === "string" ? body.pendingDescription : "",
        constraints: typeof body.constraints === "string" ? body.constraints : "",
        postponedDescription: typeof body.postponedDescription === "string" ? body.postponedDescription : "",
        postponedReason: typeof body.postponedReason === "string" ? body.postponedReason : "",
        daysNeeded: typeof body.daysNeeded === "number" && isFinite(body.daysNeeded) ? body.daysNeeded : null,
        phase: dailyLogPhase(body.phase),
        plannedDays,
        supplierSupport: {
          needed: !!body.supplierSupport?.needed,
          type: DAILY_LOG_SUPPORT_TYPES.includes(body.supplierSupport?.type) ? body.supplierSupport.type : "",
          detail: text(body.supplierSupport?.detail),
        },
        additionalHardware: text(body.additionalHardware),
        additionalSoftware: text(body.additionalSoftware),
        attachments: attachments ?? [],
        createdAt: now, updatedAt: now,
      };

      // Read → change → write under the file lock, so two engineers saving at the
      // same moment cannot overwrite each other's entry.
      await updateJsonFile<DailyLogFile>("commissioning-daily-logs.json", cur => {
        const f: DailyLogFile = cur ?? { projects: {}, lastUpdated: "" };
        const proj = f.projects[key] ?? { projectName, logs: [] };
        // Same id, or same engineer + date + station + phase → update, never duplicate
        let idx = proj.logs.findIndex(l => l.id === id);
        if (idx === -1) {
          idx = proj.logs.findIndex(l =>
            l.date === date && l.stationId === entry.stationId &&
            dailyLogPhase(l.phase) === entry.phase &&
            l.engineer.trim().toLowerCase() === engineer.toLowerCase());
        }
        if (idx > -1) {
          const old = proj.logs[idx];
          entry.id = old.id;
          entry.createdAt = old.createdAt || now;
          if (!attachments) entry.attachments = old.attachments ?? [];
          proj.logs[idx] = entry;
        } else {
          proj.logs.push(entry);
        }
        proj.projectName = projectName;
        f.projects[key] = proj;
        f.lastUpdated = now;
        return f;
      }, `Daily log: ${engineer} – ${req.params.project} (${date})`);

      // Log is already saved at this point — an email hiccup below must not fail the request.
      let email: { attempted: boolean; sent: boolean; recipients: string[]; error?: string } = { attempted: false, sent: false, recipients: [] };
      try {
        const [cf, waFile] = await Promise.all([
          readJsonFile<CommissioningFile>("commissioning-tracker.json"),
          readActiveAssignments<{ assignments: any[] }>(),
        ]);
        const projMeta = cf?.projects?.[key];
        const projAssignments = (waFile?.assignments ?? []).filter((a: any) => {
          const an = (a.projectName ?? "").trim().toLowerCase();
          return an === key || an.includes(key) || key.includes(an);
        });
        const internalTarget = projAssignments.map((a: any) => (a.internalTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;
        const customerTarget = projAssignments.map((a: any) => (a.customerTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;
        const emailRows = [...(projMeta?.stations ?? []), ...(projMeta?.commInterface ?? [])];
        const emailIsComplete = cmIsFullyCommissioned(emailRows.length, emailRows.filter((x: any) => x.status !== "completed").length);
        // Prefer the contact emails sent along with THIS daily-log save (whatever is
        // currently typed in the Project Contacts card on the page) over whatever is
        // already persisted in commissioning-tracker.json. This means a freshly-typed
        // address still gets emailed even if the engineer hasn't clicked the separate
        // "Save Changes" button yet. Falls back to the persisted value when the request
        // doesn't include one (e.g. an older client). See BUG-14 in 04_BUG_PATTERNS.md.
        const bodySiteInchargeEmail = typeof body.siteInchargeEmail === "string" ? body.siteInchargeEmail.trim() : "";
        const bodyProgramManagerEmail = typeof body.programManagerEmail === "string" ? body.programManagerEmail.trim() : "";
        const contactSiteInchargeEmail = bodySiteInchargeEmail || projMeta?.siteInchargeEmail;
        const contactProgramManagerEmail = bodyProgramManagerEmail || projMeta?.programManagerEmail;
        email = await sendDailyLogEmail(
          projectName,
          entry,
          { siteInchargeEmail: contactSiteInchargeEmail, programManagerEmail: contactProgramManagerEmail },
          { internalTarget, customerTarget },
          emailIsComplete
        );
      } catch (e: any) {
        console.error("[commissioning-daily-log email lookup]", e.message);
      }

      res.json({ success: true, entry, email });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Remove one daily log entry (admin only — correcting mistakes)
  r.delete("/commissioning-daily-logs/:project/:logId", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const key = commKey(req.params.project);
      await updateJsonFile<DailyLogFile>("commissioning-daily-logs.json", cur => {
        const f: DailyLogFile = cur ?? { projects: {}, lastUpdated: "" };
        const proj = f.projects[key];
        if (proj) proj.logs = proj.logs.filter(l => l.id !== req.params.logId);
        f.lastUpdated = new Date().toISOString();
        return f;
      }, `Daily log delete: ${req.params.logId}`);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── COMMISSIONING PERFORMANCE — forecast + engineer rating ───────────────
  // Mirrors client/src/lib/commissioning-calc.ts exactly. Work week = Mon–Sat.
  const CM_WEEK_UNIT = 6;        // "1 week"  = 6 working days
  const CM_MONTH_UNIT = 26;      // "1 month" = 26 working days
  const CM_HOURS_PER_DAY = 8;
  const CM_DEFAULT_DAYS = 1;     // assumed when a pending row has no estimate
  const CM_LATE_PENALTY = 5;     // points lost per working day late
  const CM_W = { internal: 0.30, customer: 0.30, stations: 0.25, checklist: 0.15 };

  function cmStartOfDay(d: Date | string): Date {
    const x = typeof d === "string" ? new Date(d + (d.length === 10 ? "T00:00:00" : "")) : new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }
  function cmIsWorkingDay(d: Date): boolean { return d.getDay() !== 0; }
  function cmAddWorkingDays(from: Date, n: number): Date {
    const d = cmStartOfDay(from);
    let remaining = Math.max(0, Math.ceil(n));
    while (remaining > 0) { d.setDate(d.getDate() + 1); if (cmIsWorkingDay(d)) remaining--; }
    return d;
  }
  function cmWorkingDaysBetween(a: Date, b: Date): number {
    const start = cmStartOfDay(a); const end = cmStartOfDay(b);
    if (start.getTime() === end.getTime()) return 0;
    const forward = end > start;
    const from = forward ? start : end; const to = forward ? end : start;
    let count = 0; const cur = new Date(from);
    while (cur < to) { cur.setDate(cur.getDate() + 1); if (cmIsWorkingDay(cur)) count++; }
    return forward ? count : -count;
  }
  function cmISO(d: Date): string {
    const x = cmStartOfDay(d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  }
  function cmParseTrialDays(raw: string | undefined | null, today: Date): number | null {
    const s = (raw ?? "").trim();
    if (!s) return null;
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) {
      const t = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      if (!isNaN(t.getTime())) return Math.max(0, cmWorkingDaysBetween(today, t));
    }
    const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (dmy) {
      let year = Number(dmy[3]); if (year < 100) year += 2000;
      const t = new Date(year, Number(dmy[2]) - 1, Number(dmy[1]));
      if (!isNaN(t.getTime())) return Math.max(0, cmWorkingDaysBetween(today, t));
    }
    const num = s.match(/(\d+(?:\.\d+)?)/);
    if (!num) return null;
    const value = parseFloat(num[1]);
    if (!isFinite(value) || value < 0) return null;
    const lower = s.toLowerCase();
    if (/\b(hour|hours|hr|hrs)\b/.test(lower) || /\d\s*h\b/.test(lower)) return Math.ceil(value / CM_HOURS_PER_DAY);
    if (/\b(month|months|mon|mo)\b/.test(lower)) return Math.ceil(value * CM_MONTH_UNIT);
    if (/\b(week|weeks|wk|wks)\b/.test(lower) || /\d\s*w\b/.test(lower)) return Math.ceil(value * CM_WEEK_UNIT);
    return Math.ceil(value);
  }
  function cmNorm(s: string): string { return s.trim().replace(/\s*\([^)]*\)\s*/g, "").trim().toLowerCase(); }
  function cmNamesMatch(a: string, b: string): boolean {
    const na = cmNorm(a); const nb = cmNorm(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (nb.startsWith(na) || na.startsWith(nb)) return true;
    return na.split(/\s+/)[0] === nb.split(/\s+/)[0];
  }
  function cmSplitEngineers(field?: string | null): string[] {
    return (field ?? "").split(",").map(n => n.trim()).filter(Boolean);
  }
  function cmScheduleScore(forecast: Date | null, target?: string | null) {
    const t = (target ?? "").trim();
    if (!t || !forecast) return { target: null as string | null, varianceDays: null as number | null, score: null as number | null };
    const td = cmStartOfDay(t);
    if (isNaN(td.getTime())) return { target: null as string | null, varianceDays: null as number | null, score: null as number | null };
    const variance = cmWorkingDaysBetween(td, forecast);
    return { target: t, varianceDays: variance, score: variance <= 0 ? 100 : Math.max(0, 100 - variance * CM_LATE_PENALTY) };
  }
  function cmLevel(score: number): string {
    return score >= 90 ? "Expert" : score >= 75 ? "Proficient" : score >= 50 ? "Developing" : "Learning";
  }
  // True once every station/comm-interface row is marked completed. Mirrors
  // client/src/lib/commissioning-calc.ts's isFullyCommissioned() so the page and
  // this endpoint (which feeds the Skill Matrix) always agree on when to stop
  // date-based tracking.
  function cmIsFullyCommissioned(totalRows: number, pendingRows: number): boolean {
    return totalRows > 0 && pendingRows === 0;
  }

  r.get("/commissioning-performance", async (_q, res) => {
    try {
      const [cf, waFile] = await Promise.all([
        readJsonFile<CommissioningFile>("commissioning-tracker.json"),
        readActiveAssignments<{ assignments: any[] }>(),
      ]);
      const today = cmStartOfDay(new Date());
      const assignments = waFile?.assignments ?? [];
      const projectsOut: any[] = [];
      const handedKeys = await getHandedKeys();

      for (const proj of Object.values(cf?.projects ?? {})) {
        if (handedKeys.has(handedProjectKey(proj.projectName))) continue;   // handed to another team — not analysed
        const rows = [...(proj.stations ?? []), ...(proj.commInterface ?? [])];
        if (rows.length === 0) continue;

        // Assignments for this project (fuzzy name match on project name)
        const pKey = commKey(proj.projectName);
        const projAssignments = assignments.filter((a: any) => {
          const an = (a.projectName ?? "").trim().toLowerCase();
          return an === pKey || an.includes(pKey) || pKey.includes(an);
        });
        const engineers = Array.from(new Set(
          projAssignments.flatMap((a: any) => cmSplitEngineers(a.engineerName))
        ));
        // Latest non-empty target dates across this project's assignments
        const internalTarget = projAssignments.map((a: any) => (a.internalTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;
        const customerTarget = projAssignments.map((a: any) => (a.customerTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;

        const completedRows = rows.filter(x => x.status === "completed").length;
        const pending = rows.filter(x => x.status !== "completed");
        let totalPendingDays = 0; let missingEstimates = 0;
        for (const x of pending) {
          const d = cmParseTrialDays(x.trialTime, today);
          if (d === null) { missingEstimates++; totalPendingDays += CM_DEFAULT_DAYS; } else { totalPendingDays += d; }
        }
        const engineerCount = Math.max(1, engineers.length);
        const effectiveDays = Math.ceil(totalPendingDays / engineerCount);
        const isComplete = cmIsFullyCommissioned(rows.length, pending.length);
        // Once every row is completed, effectiveDays is always 0, which would
        // otherwise make forecastDate silently re-anchor to "today" forever —
        // making a finished project look more and more overdue every single day.
        // Freeze it at the project's last real update instead, so tracking stops.
        const rawForecastDate = cmAddWorkingDays(today, effectiveDays);
        const frozenBase = proj.lastUpdated ? cmStartOfDay(proj.lastUpdated) : null;
        const forecastDate = (isComplete && frozenBase && !isNaN(frozenBase.getTime())) ? frozenBase : rawForecastDate;

        const phases = proj.phases ?? [];
        const checklistTotal = phases.reduce((n, p) => n + (p.items?.length ?? 0), 0);
        const checklistDone = phases.reduce((n, p) => n + (p.items ?? []).filter(i => i.done).length, 0);
        const stationProgress = rows.length > 0 ? Math.round((completedRows / rows.length) * 100) : 0;
        const checklistProgress = checklistTotal > 0 ? Math.round((checklistDone / checklistTotal) * 100) : 0;

        const internal = cmScheduleScore(forecastDate, internalTarget);
        const customer = cmScheduleScore(forecastDate, customerTarget);
        const parts: Array<{ key: string; label: string; score: number; weight: number }> = [];
        if (internal.score !== null) parts.push({ key: "internal", label: "Internal Target", score: internal.score, weight: CM_W.internal });
        if (customer.score !== null) parts.push({ key: "customer", label: "Customer Target", score: customer.score, weight: CM_W.customer });
        parts.push({ key: "stations", label: "Station Progress", score: stationProgress, weight: CM_W.stations });
        parts.push({ key: "checklist", label: "Checklist", score: checklistProgress, weight: CM_W.checklist });
        const tw = parts.reduce((n, p) => n + p.weight, 0);
        const overall = tw > 0 ? Math.round(parts.reduce((n, p) => n + p.score * p.weight, 0) / tw) : 0;

        projectsOut.push({
          projectName: proj.projectName,
          engineers,
          totalRows: rows.length,
          completedRows,
          pendingRows: pending.length,
          totalPendingDays,
          missingEstimates,
          engineerCount,
          effectiveDays,
          forecastDate: cmISO(forecastDate),
          internalTarget: internal.target,
          internalVarianceDays: internal.varianceDays,
          internalScore: internal.score,
          customerTarget: customer.target,
          customerVarianceDays: customer.varianceDays,
          customerScore: customer.score,
          stationProgress,
          checklistProgress,
          checklistDone,
          checklistTotal,
          overall,
          level: cmLevel(overall),
          components: parts,
          isComplete,
          lastUpdated: proj.lastUpdated ?? null,
          updatedBy: proj.updatedBy ?? null,
        });
      }

      // Per-engineer roll-up: average score across the commissioning projects they are on
      const engMap = new Map<string, { name: string; projects: any[] }>();
      for (const p of projectsOut) {
        for (const name of p.engineers) {
          const k = cmNorm(name);
          if (!engMap.has(k)) engMap.set(k, { name, projects: [] });
          engMap.get(k)!.projects.push({
            projectName: p.projectName, overall: p.overall, level: p.level,
            forecastDate: p.forecastDate, internalTarget: p.internalTarget, customerTarget: p.customerTarget,
            internalVarianceDays: p.internalVarianceDays, customerVarianceDays: p.customerVarianceDays,
            stationProgress: p.stationProgress, checklistProgress: p.checklistProgress,
            effectiveDays: p.effectiveDays, isComplete: p.isComplete,
          });
        }
      }
      const engineersOut = Array.from(engMap.values()).map(e => {
        const avg = e.projects.length > 0
          ? Math.round(e.projects.reduce((n, p) => n + p.overall, 0) / e.projects.length) : 0;
        // Fully commissioned projects are done — they no longer count as "at risk"
        // even if the frozen forecast shows they finished a bit late.
        const atRisk = e.projects.filter(p =>
          !p.isComplete && (
            (p.internalVarianceDays !== null && p.internalVarianceDays > 0) ||
            (p.customerVarianceDays !== null && p.customerVarianceDays > 0)
          )
        ).length;
        return {
          name: e.name, overall: avg, level: cmLevel(avg),
          projectCount: e.projects.length, atRiskCount: atRisk, projects: e.projects,
        };
      }).sort((a, b) => b.overall - a.overall);

      res.json({ generatedAt: new Date().toISOString(), today: cmISO(today), projects: projectsOut, engineers: engineersOut });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── DAILY COMMISSIONING REMINDER ──────────────────────────────────────────
  // Render's free web-service tier sleeps when idle, so a setInterval-based
  // cron cannot be relied on to fire at a fixed clock time. Instead this runs
  // opportunistically: the very first API request of the (IST) day from any
  // logged-in user triggers it, at most once per calendar day, persisted in
  // commissioning-reminders-meta.json so it survives restarts/redeploys.
  interface ReminderMetaFile { lastSentDate: string; }
  let reminderCheckInFlight = false;

  async function runCommissioningReminders(): Promise<{ sent: number; projects: number }> {
    let sent = 0, projectsNotified = 0;
    try {
      const [cf, waFile, logsFile] = await Promise.all([
        readJsonFile<CommissioningFile>("commissioning-tracker.json"),
        readActiveAssignments<{ assignments: any[] }>(),
        readJsonFile<DailyLogFile>("commissioning-daily-logs.json"),
      ]);
      const today = cmStartOfDay(new Date());
      const assignments = waFile?.assignments ?? [];

      const handedKeys = await getHandedKeys();
      for (const proj of Object.values(cf?.projects ?? {})) {
        if (handedKeys.has(handedProjectKey(proj.projectName))) continue;   // handed to another team — no reminders
        // Fully commissioned — no reminder needed, no date tracking to report on.
        const rowsForReminder = [...(proj.stations ?? []), ...(proj.commInterface ?? [])];
        if (cmIsFullyCommissioned(rowsForReminder.length, rowsForReminder.filter(x => x.status !== "completed").length)) continue;

        const pKey = commKey(proj.projectName);
        const projAssignments = assignments.filter((a: any) => {
          const an = (a.projectName ?? "").trim().toLowerCase();
          return an === pKey || an.includes(pKey) || pKey.includes(an);
        });
        const engineers = Array.from(new Set(projAssignments.flatMap((a: any) => cmSplitEngineers(a.engineerName))));
        if (engineers.length === 0) continue;

        const internalTarget = projAssignments.map((a: any) => (a.internalTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;
        const customerTarget = projAssignments.map((a: any) => (a.customerTarget ?? "").trim()).filter(Boolean).sort().pop() ?? null;
        if (!internalTarget && !customerTarget) continue;

        const parts: string[] = [];
        if (internalTarget) {
          const d = cmWorkingDaysBetween(today, cmStartOfDay(internalTarget));
          parts.push(d >= 0 ? `${d}d left to Internal Target` : `${Math.abs(d)}d OVERDUE (Internal)`);
        }
        if (customerTarget) {
          const d = cmWorkingDaysBetween(today, cmStartOfDay(customerTarget));
          parts.push(d >= 0 ? `${d}d left to Customer Target` : `${Math.abs(d)}d OVERDUE (Customer)`);
        }

        // Latest engineer "days needed" estimate logged for this project, if any
        const projectLogs = logsFile?.projects?.[pKey]?.logs ?? [];
        const withEstimate = projectLogs.filter(l => typeof l.daysNeeded === "number" && l.daysNeeded !== null);
        const latest = withEstimate.length
          ? [...withEstimate].sort((a, b) => (a.date + (a.updatedAt ?? "")).localeCompare(b.date + (b.updatedAt ?? ""))).pop()
          : undefined;
        let exceedNote = "";
        if (latest && typeof latest.daysNeeded === "number") {
          const engForecast = cmAddWorkingDays(today, latest.daysNeeded);
          if (internalTarget && cmWorkingDaysBetween(cmStartOfDay(internalTarget), engForecast) > 0) {
            exceedNote = ` ⚠ Engineer estimate (${latest.daysNeeded}d) exceeds Internal Target`;
          } else if (customerTarget && cmWorkingDaysBetween(cmStartOfDay(customerTarget), engForecast) > 0) {
            exceedNote = ` ⚠ Engineer estimate (${latest.daysNeeded}d) exceeds Customer Target`;
          }
        }

        const body = `${parts.join(" · ")}${exceedNote}`;
        projectsNotified++;
        for (const eng of engineers) {
          const ok = await sendPushToEngineer(eng, {
            title: `Commissioning reminder — ${proj.projectName}`,
            body,
            url: "/project-commissioning",
            tag: "commissioning-reminder",
          });
          if (ok) sent++;
        }
      }
    } catch (e: any) {
      console.error("[commissioning-reminders]", e.message);
    }
    return { sent, projects: projectsNotified };
  }

  async function maybeSendDailyReminders(): Promise<void> {
    if (reminderCheckInFlight) return;
    reminderCheckInFlight = true;
    try {
      const istNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      if (istNow.getHours() < 8) return; // don't fire before 8AM IST
      const istDateStr = cmISO(istNow);
      const meta = (await readJsonFile<ReminderMetaFile>("commissioning-reminders-meta.json").catch(() => null)) ?? { lastSentDate: "" };
      if (meta.lastSentDate === istDateStr) return; // already sent today
      // Claim today's slot immediately so concurrent requests don't double-send
      await writeJsonFile("commissioning-reminders-meta.json", { lastSentDate: istDateStr }, "Daily commissioning reminder sent");
      await runCommissioningReminders();
    } catch (e: any) {
      console.error("[maybeSendDailyReminders]", e.message);
    } finally {
      reminderCheckInFlight = false;
    }
  }

  // Admin: force-send today's reminder now (testing / manual nudge)
  r.post("/commissioning-reminders/run", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const result = await runCommissioningReminders();
      res.json({ success: true, ...result });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── COMMISSIONING IMAGES — stored in TechVerseImprove/blog-images ─────────
  // Images are committed to the GitHub repo via the contents API and served
  // back through this server (so the repo can stay private and no token is
  // ever exposed to the browser).
  const IMG_REPO = "Github2drb/TechVerseImprove";
  const IMG_DIR = "blog-images";
  const IMG_MAX_BYTES = 12 * 1024 * 1024; // 12 MB per image after client-side compression

  function ghImgHeaders(): Record<string, string> {
    const token = process.env.GITHUB_TOKEN || "";
    const h: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "DRBTechVerse/1.0",
      "Cache-Control": "no-cache",
    };
    if (token) h["Authorization"] = `token ${token}`;
    return h;
  }
  function imgSlug(s: string): string {
    return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "x";
  }
  // Only a flat filename is ever accepted — blocks ../ path traversal
  function isSafeImgName(n: string): boolean {
    return /^[A-Za-z0-9._-]{1,120}$/.test(n) && !n.includes("..");
  }
  const IMG_MIME: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
    webp: "image/webp", gif: "image/gif", bmp: "image/bmp",
  };
  function imgExt(name: string): string {
    const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : "jpg";
  }

  // Upload one image. Body: { projectName, rowId, fileName, dataBase64 }
  r.post("/commissioning-images", async (req, res) => {
    try {
      if (!process.env.GITHUB_TOKEN) {
        return res.status(500).json({ error: "GITHUB_TOKEN is not configured on the server — cannot upload images." });
      }
      const { projectName, rowId, fileName, dataBase64 } = req.body ?? {};
      const raw = String(dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "");
      if (!raw) return res.status(400).json({ error: "No image data received" });

      const approxBytes = Math.floor((raw.length * 3) / 4);
      if (approxBytes > IMG_MAX_BYTES) {
        return res.status(413).json({ error: `Image is ${(approxBytes / 1048576).toFixed(1)} MB — the limit is 12 MB.` });
      }

      const ext = imgExt(String(fileName ?? "photo.jpg"));
      if (!IMG_MIME[ext]) return res.status(400).json({ error: `Unsupported image type ".${ext}"` });

      const name = `comm-${imgSlug(projectName)}-${imgSlug(rowId)}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
      const url = `https://api.github.com/repos/${IMG_REPO}/contents/${IMG_DIR}/${encodeURIComponent(name)}`;
      const gh = await fetch(url, {
        method: "PUT",
        headers: { ...ghImgHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `Commissioning image: ${projectName ?? "project"} (${name})`,
          content: raw,
        }),
      });
      if (!gh.ok) {
        const txt = await gh.text();
        throw new Error(`GitHub upload HTTP ${gh.status}: ${txt.slice(0, 300)}`);
      }
      const meta: any = await gh.json();
      res.json({
        success: true,
        name,
        path: `${IMG_DIR}/${name}`,
        url: `/api/commissioning-images/file/${encodeURIComponent(name)}`,
        rawUrl: `https://raw.githubusercontent.com/${IMG_REPO}/main/${IMG_DIR}/${name}`,
        sha: meta?.content?.sha ?? null,
        sizeBytes: approxBytes,
      });
    } catch (e: any) {
      console.error("[commissioning-images upload]", e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // Serve an image back to the browser (works for private repos too)
  r.get("/commissioning-images/file/:name", async (req, res) => {
    try {
      const name = req.params.name;
      if (!isSafeImgName(name)) return res.status(400).send("Bad image name");
      const url = `https://api.github.com/repos/${IMG_REPO}/contents/${IMG_DIR}/${encodeURIComponent(name)}`;
      const gh = await fetch(url, { headers: ghImgHeaders() });
      if (!gh.ok) return res.status(404).send("Image not found");
      const meta: any = await gh.json();
      if (!meta?.content) return res.status(404).send("Image has no content");
      const buf = Buffer.from(String(meta.content).replace(/\n/g, ""), "base64");
      res.setHeader("Content-Type", IMG_MIME[imgExt(name)] ?? "application/octet-stream");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.send(buf);
    } catch (e: any) {
      console.error("[commissioning-images file]", e.message);
      res.status(500).send("Image fetch failed");
    }
  });

  // List images already in blog-images for a project (recovery / audit)
  r.get("/commissioning-images", async (req, res) => {
    try {
      const project = String(req.query.project ?? "");
      const url = `https://api.github.com/repos/${IMG_REPO}/contents/${IMG_DIR}`;
      const gh = await fetch(url, { headers: ghImgHeaders() });
      if (!gh.ok) return res.json([]);
      const list: any = await gh.json();
      if (!Array.isArray(list)) return res.json([]);
      const prefix = project ? `comm-${imgSlug(project)}-` : "comm-";
      res.json(
        list
          .filter((f: any) => f?.type === "file" && typeof f.name === "string" && f.name.startsWith(prefix))
          .map((f: any) => ({
            name: f.name,
            path: f.path,
            url: `/api/commissioning-images/file/${encodeURIComponent(f.name)}`,
            sizeBytes: f.size ?? 0,
          }))
      );
    } catch (e: any) {
      console.error("[commissioning-images list]", e.message);
      res.json([]);
    }
  });

  // Delete an image from the repo
  r.delete("/commissioning-images/:name", async (req, res) => {
    try {
      const name = req.params.name;
      if (!isSafeImgName(name)) return res.status(400).json({ error: "Bad image name" });
      if (!process.env.GITHUB_TOKEN) return res.status(500).json({ error: "GITHUB_TOKEN is not configured on the server." });
      const url = `https://api.github.com/repos/${IMG_REPO}/contents/${IMG_DIR}/${encodeURIComponent(name)}`;
      const head = await fetch(url, { headers: ghImgHeaders() });
      if (!head.ok) return res.json({ success: true }); // already gone
      const meta: any = await head.json();
      const del = await fetch(url, {
        method: "DELETE",
        headers: { ...ghImgHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ message: `Remove commissioning image ${name}`, sha: meta.sha }),
      });
      if (!del.ok) {
        const txt = await del.text();
        throw new Error(`GitHub delete HTTP ${del.status}: ${txt.slice(0, 200)}`);
      }
      res.json({ success: true });
    } catch (e: any) {
      console.error("[commissioning-images delete]", e.message);
      res.status(500).json({ error: e.message });
    }
  });
  // ── COMMISSIONING SITE ALLOCATIONS + BACKUP FILES (I&C / SAT / Sign-off) ──
  const SITE_LOG_FILE = "commissioning-site-logs.json";
  const SITE_REPO = "Github2drb/Controls_Team_Tracker";
  const SITE_BACKUP_MAX_BYTES = 12 * 1024 * 1024;
  const SITE_PHASES = ["installation_commissioning", "sat", "signoff"] as const;

  type SitePhase = (typeof SITE_PHASES)[number];
  interface SiteAttachment { name: string; path: string; sizeBytes: number; uploadedBy?: string; uploadedAt: string; }
  interface SiteEntry {
    id: string; date: string; engineer: string; phase: SitePhase;
    stationLabel: string; target: string; completed: string; challenges: string;
    supplierSupport: { needed: boolean; type: string; detail: string };
    additionalHardware: string; additionalSoftware: string;
    attachments: SiteAttachment[]; createdAt: string; updatedAt: string;
  }
  interface SitePhaseAllocation { startDate: string; allocatedDays: number; }
  interface SiteProject {
    projectName: string;
    allocations: Record<SitePhase, SitePhaseAllocation>;
    entries: SiteEntry[];
  }
  interface SiteLogFile { projects: Record<string, SiteProject>; lastUpdated: string; }

  const siteKey = (name: string) => name.trim().toLowerCase();
  const emptyAllocations = (): Record<SitePhase, SitePhaseAllocation> => ({
    installation_commissioning: { startDate: "", allocatedDays: 0 },
    sat: { startDate: "", allocatedDays: 0 },
    signoff: { startDate: "", allocatedDays: 0 },
  });
  const clampText = (v: unknown, max = 2000) => String(v ?? "").slice(0, max);
  const siteSlug = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";

  function siteGhHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "DRBTechVerse/1.0",
      "Content-Type": "application/json",
    };
    if (process.env.GITHUB_TOKEN) h.Authorization = `token ${process.env.GITHUB_TOKEN}`;
    return h;
  }

  // ── Backup file download. MUST be registered before "/site-logs/:project" ──
  r.get("/site-logs/backup", async (req, res) => {
    try {
      const p = String(req.query.path ?? "");
      if (!p.startsWith("project-backups/") || p.includes("..")) return res.status(400).send("Bad path");
      const metaRes = await fetch(
        `https://api.github.com/repos/${SITE_REPO}/contents/${p.split("/").map(encodeURIComponent).join("/")}`,
        { headers: siteGhHeaders() }
      );
      if (!metaRes.ok) return res.status(404).send("Not found");
      const meta: any = await metaRes.json();
      // download_url works for files of any size (the contents API omits content above 1 MB)
      const dl = await fetch(meta.download_url, { headers: siteGhHeaders() });
      if (!dl.ok) return res.status(502).send("Download failed");
      const buf = Buffer.from(await dl.arrayBuffer());
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${p.split("/").pop()}"`);
      res.send(buf);
    } catch (e: any) {
      console.error("[site-logs backup download]", e.message);
      res.status(500).send("Download failed");
    }
  });

  // ── Read a project's site log (empty shell if none yet) ──
  r.get("/site-logs/:project", async (req, res) => {
    try {
      const f = await readJsonFile<SiteLogFile>(SITE_LOG_FILE);
      const p = f?.projects?.[siteKey(req.params.project)];
      res.json(p ?? { projectName: req.params.project, allocations: emptyAllocations(), entries: [] });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Set allocated days + start date per phase (admin only, per project) ──
  r.post("/site-logs/:project/allocations", async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ message: "Admin only" });
      const f = (await readJsonFile<SiteLogFile>(SITE_LOG_FILE)) ?? { projects: {}, lastUpdated: "" };
      const k = siteKey(req.params.project);
      const proj: SiteProject = f.projects[k] ?? {
        projectName: req.params.project, allocations: emptyAllocations(), entries: [],
      };
      const incoming = req.body?.allocations ?? {};
      for (const ph of SITE_PHASES) {
        if (!incoming[ph]) continue; // only touch phases that were sent
        proj.allocations[ph] = {
          startDate: clampText(incoming[ph].startDate, 10),
          allocatedDays: Math.max(0, Math.floor(Number(incoming[ph].allocatedDays) || 0)),
        };
      }
      f.projects[k] = proj;
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile(SITE_LOG_FILE, f, `Site log allocations: ${req.params.project}`);
      res.json(proj);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Upload a backup file into project-backups/<project>/ in Controls_Team_Tracker ──
  r.post("/site-logs/:project/backup", async (req, res) => {
    try {
      if (!process.env.GITHUB_TOKEN) return res.status(500).json({ error: "GITHUB_TOKEN not configured" });
      const raw = String(req.body?.dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "");
      if (!raw) return res.status(400).json({ error: "No file data received" });
      const bytes = Math.floor((raw.length * 3) / 4);
      if (bytes > SITE_BACKUP_MAX_BYTES) {
        return res.status(413).json({ error: `File is ${(bytes / 1048576).toFixed(1)} MB; limit is 12 MB` });
      }
      const safeName = String(req.body?.fileName ?? "backup.bin").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
      const path = `project-backups/${siteSlug(req.params.project)}/${Date.now()}-${safeName}`;
      const gh = await fetch(
        `https://api.github.com/repos/${SITE_REPO}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
        {
          method: "PUT",
          headers: siteGhHeaders(),
          body: JSON.stringify({ message: `Site backup: ${req.params.project} (${safeName})`, content: raw }),
        }
      );
      if (!gh.ok) throw new Error(`GitHub upload HTTP ${gh.status}: ${(await gh.text()).slice(0, 200)}`);
      const attachment: SiteAttachment = {
        name: safeName, path, sizeBytes: bytes,
        uploadedBy: clampText(req.body?.uploadedBy, 120), uploadedAt: new Date().toISOString(),
      };
      res.json(attachment);
    } catch (e: any) {
      console.error("[site-logs backup upload]", e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // Entries are no longer saved here: the merged Daily Site Activity Log form
  // (/commissioning-daily-logs) is the only place engineers log site work.
  // ── END COMMISSIONING SITE LOG ──
  // ── HEALTH ────────────────────────────────────────────────────────────────
  r.get("/health", async (_q, res) => {
    const token=!!process.env.GITHUB_TOKEN; const data=await readJsonFile("data.json").catch(()=>null);
    res.json({ok:true,githubToken:token,dataReadable:data!==null,ts:new Date().toISOString()});
  });
  r.get("/debug/status", async (_req, res) => {
    try{const[wa,da,creds,master]=await Promise.all([readJsonFile<any>("weekly-assignments.json"),readJsonFile<any>("daily-activities.json"),readJsonFile<any>("engineers_auth.json"),readJsonFile<any>("engineers_master_list.json")]);const dataJson=await readJsonFile<any>("data.json");res.json({ok:true,"weekly-assignments":wa?`${(wa.assignments??[]).length} records`:"FILE MISSING","daily-activities":da?`${(da.engineerDailyData??[]).length} records`:"FILE MISSING","engineers_auth":creds?`${(creds.engineers??[]).length} engineers`:"FILE MISSING","engineers_master_list":master?`${(master.engineers??[]).length} engineers`:"FILE MISSING","data.json":dataJson?`${(dataJson.data??dataJson.assignments??[]).length} assignments`:"FILE MISSING",GITHUB_TOKEN:process.env.GITHUB_TOKEN?"SET":"NOT SET — all reads will fail!"});}catch(e:any){res.status(500).json({ok:false,error:e.message});}
  });

  registerSiteDaysRoutes(r);
  registerProjectDelayRoutes(r);

  app.use("/api", r);
  return httpServer;
}
