// ─── Project date baselines + delay loss + automatic ticker alerts ─────────────
//
// Problem this solves: Resource Locked Till / Internal Target / Customer Target get edited as a
// project slips, so the alarm ("late") disappears and nobody can see how far it really moved.
//
// 1. BASELINE  — the first value ever entered for each of the four dates is kept forever in
//    project-baselines.json (never overwritten by later edits). Every later change is logged.
//    Captured automatically when dates are added/edited (hooks in routes.ts), and as a safety net
//    for any project that has no baseline yet (first time the job sees it).
// 2. DELAY LOSS — engineer-days spent on a project AFTER its baseline Resource-Locked-Till or
//    baseline Customer Target (whichever is earlier), × cost per day. One engineer-day is split
//    across projects if the engineer was assigned to several that day, and counted once.
// 3. ALERT — one notification per delayed project, ticker switched on automatically, refreshed in
//    place as the loss grows (no manual entry, no duplicates).

import type { Router, Request, Response } from "express";
import { readJsonFile, writeJsonFile, updateJsonFile, NO_CHANGE, handedKeysFrom, handedProjectKey } from "./github";
import { computeSiteAnalysis, projectKey, makeCanon, COUNT_FROM } from "./site-days";

const BASELINE_FILE = "project-baselines.json";
const MARKS_FILE = "site-attendance.json";
const DEFAULT_RATE = 10000;

export const DATE_FIELDS = ["resourceLockedFrom", "resourceLockedTill", "internalTarget", "customerTarget"] as const;
export type DateField = typeof DATE_FIELDS[number];
export type Dates = Partial<Record<DateField, string>>;

interface Change { at: string; field: DateField; from: string; to: string; by?: string; }
interface BaselineEntry {
  projectName: string;
  firstSeenAt: string;
  source: "history" | "first-entry" | "first-seen";
  baseline: Dates;
  baselineAt?: Partial<Record<DateField, string>>;
  changes: Change[];
}
interface AlertState { notifId: string; lastLossDays: number; lastNotifiedLossDays: number; updatedAt: string; }
interface BaselineFile {
  projects: Record<string, BaselineEntry>;
  alerts: Record<string, AlertState>;
  lastUpdated: string;
}

// ─── helpers ─────────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}$/;
function clean(v: unknown): string { const s = typeof v === "string" ? v.trim().slice(0, 10) : ""; return ISO.test(s) ? s : ""; }
function todayIST(): string { return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); }
function dayNum(d: string): number { const [y, m, dd] = d.split("-").map(Number); return Math.floor(Date.UTC(y, m - 1, dd) / 86400000); }
function fromNum(n: number): string { return new Date(n * 86400000).toISOString().slice(0, 10); }
function isWeekdayStr(d: string): boolean { const w = new Date(dayNum(d) * 86400000).getUTCDay(); return w !== 0 && w !== 6; }
function shortName(name: string): string {
  const m = (name || "").match(/[A-Z0-9]{1,4}-[A-Z0-9]{1,5}-\d{4,6}/i);
  const rest = (name || "").replace(/^\[?[A-Z0-9]{1,4}-[A-Z0-9]{1,5}-\d{4,6}\]?[\s_\-&]*/i, "").trim();
  return m ? `${m[0].toUpperCase()} ${rest}`.trim().slice(0, 60) : (name || "").slice(0, 60);
}
function fmt(d?: string): string {
  if (!d) return "—";
  return new Date(dayNum(d) * 86400000).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit", timeZone: "UTC" });
}
function pickMax(values: Array<string | undefined>): string {
  let best = "";
  for (const v of values) { const c = clean(v); if (c && c > best) best = c; }
  return best;
}
function isAdminReq(req: Request): { ok: boolean; user: string } {
  try {
    const h = req.headers["x-admin-auth"];
    if (!h) return { ok: false, user: "" };
    const d = JSON.parse(Buffer.from(h as string, "base64").toString("utf-8"));
    const ok = d?.role === "admin" || String(d?.username ?? "").toLowerCase() === "admin";
    return { ok, user: String(d?.username ?? "") };
  } catch { return { ok: false, user: "" }; }
}

// Writes to project-baselines.json are queued so two edits at once cannot clash on the file's SHA.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}
async function loadBaselines(): Promise<BaselineFile> {
  const f = await readJsonFile<BaselineFile>(BASELINE_FILE);
  return { projects: f?.projects ?? {}, alerts: f?.alerts ?? {}, lastUpdated: f?.lastUpdated ?? "" };
}
async function saveBaselines(f: BaselineFile, msg: string) {
  f.lastUpdated = new Date().toISOString();
  await writeJsonFile(BASELINE_FILE, f, msg);
}

/** Project-level dates as the app shows them: latest value across assignment rows and per-engineer overlays. */
function currentDatesFor(key: string, assignments: any[], overlay: any): Dates {
  const out: Dates = {};
  const rows: any[] = assignments.filter(a => projectKey(a.projectName ?? "") === key);
  const ov: any[] = [];
  for (const p of Object.values<any>(overlay?.projects ?? {})) {
    if (projectKey(p.projectName ?? "") !== key) continue;
    for (const e of Object.values<any>(p.engineers ?? {})) ov.push(e);
  }
  for (const f of DATE_FIELDS) {
    const v = pickMax([...rows.map(r => r[f]), ...ov.map(e => e[f])]);
    if (v) out[f] = v;
  }
  return out;
}

// ─── 1. baseline capture ─────────────────────────────────────────────────────
/**
 * Call BEFORE a project's dates are saved. `before` = what is stored now for this edit (omit to read
 * the project's current dates), `after` = what is about to be stored.
 * Never throws — a baseline problem must not block the save.
 */
export async function noteProjectDates(
  projectName: string, after: Dates, opts: { before?: Dates | null; by?: string; logChanges?: boolean } = {},
): Promise<void> {
  try {
    const name = (projectName ?? "").trim();
    if (!name) return;
    const key = projectKey(name);
    await locked(async () => {
      const f = await loadBaselines();
      const now = new Date().toISOString();
      let e = f.projects[key];
      let dirty = false;
      let before: Dates | null = opts.before ?? null;
      if (!e) {
        if (!before) {
          const [wa, ov] = await Promise.all([readJsonFile<any>("weekly-assignments.json"), readJsonFile<any>("project-engineer-status.json")]);
          const cur = currentDatesFor(key, wa?.assignments ?? [], ov);
          before = Object.keys(cur).length ? cur : null;
        }
        e = { projectName: name, firstSeenAt: now, source: before ? "first-seen" : "first-entry", baseline: {}, baselineAt: {}, changes: [] };
        f.projects[key] = e;
        dirty = true;
      }
      e.baselineAt = e.baselineAt ?? {};
      for (const fld of DATE_FIELDS) {
        const b = clean(before?.[fld]);
        const a = clean(after[fld]);
        if (!e.baseline[fld]) {
          const v = b || a;
          if (v) { e.baseline[fld] = v; e.baselineAt[fld] = now; dirty = true; }
        }
        if (opts.logChanges !== false && b && a && b !== a) {
          e.changes.push({ at: now, field: fld, from: b, to: a, by: opts.by });
          if (e.changes.length > 200) e.changes.splice(0, e.changes.length - 200);
          dirty = true;
        }
      }
      if (dirty) await saveBaselines(f, `Project date baseline: ${name}`);
    });
  } catch (err: any) {
    console.error("[noteProjectDates]", err?.message ?? err);
  }
}

/** Safety net: any project without a baseline gets one from its current dates (first time the system sees it). */
async function ensureBaselines(assignments: any[], overlay: any): Promise<BaselineFile> {
  return locked(async () => {
    const f = await loadBaselines();
    const now = new Date().toISOString();
    let dirty = false;
    const names = new Map<string, string>();
    for (const a of assignments) { const n = String(a.projectName ?? "").trim(); if (n) names.set(projectKey(n), n); }
    for (const [key, name] of names) {
      const cur = currentDatesFor(key, assignments, overlay);
      let e = f.projects[key];
      if (!e) {
        if (!Object.keys(cur).length) continue;
        e = { projectName: name, firstSeenAt: now, source: "first-seen", baseline: {}, baselineAt: {}, changes: [] };
        f.projects[key] = e; dirty = true;
      }
      e.baselineAt = e.baselineAt ?? {};
      for (const fld of DATE_FIELDS) {
        if (!e.baseline[fld] && cur[fld]) { e.baseline[fld] = cur[fld]; e.baselineAt[fld] = now; dirty = true; }
      }
    }
    if (dirty) await saveBaselines(f, "Project date baselines: capture new projects");
    return f;
  });
}

// ─── 2. delay loss ───────────────────────────────────────────────────────────
export interface ProjectDelay {
  key: string;
  projectName: string;
  completed: boolean;
  baseline: Dates;
  baselineSource: string;
  baselineCapturedAt: string;
  current: Dates;
  slipDays: Partial<Record<DateField, number>>;     // calendar days current date moved after baseline
  changeCount: number;
  lastChangeAt: string | null;
  overrunAfterLocked: number;                         // engineer-days beyond baseline Resource Locked Till
  overrunAfterCustomer: number;                       // engineer-days beyond baseline Customer Target
  lossDays: number;                                   // engineer-days beyond the earlier of the two
  lossCost: number;
  lossFrom: string | null;                            // the baseline date the loss is counted from
  engineers: Array<{ name: string; days: number }>;
}

export async function computeProjectDelays() {
  const today = todayIST();
  const [wa0, overlay0, master, marks, site] = await Promise.all([
    readJsonFile<any>("weekly-assignments.json"),
    readJsonFile<any>("project-engineer-status.json"),
    readJsonFile<any>("engineers_master_list.json"),
    readJsonFile<any>(MARKS_FILE),
    computeSiteAnalysis(),
  ]);
  // projects handed to another team are not analysed at all
  const handed = handedKeysFrom(wa0, overlay0);
  const wa = wa0 ? { ...wa0, assignments: (wa0.assignments ?? []).filter((a: any) => !handed.has(handedProjectKey(a?.projectName ?? ""))) } : wa0;
  const overlay = overlay0 ? { ...overlay0, projects: Object.fromEntries(Object.entries<any>(overlay0.projects ?? {}).filter(([, p]) => !handed.has(handedProjectKey(p?.projectName ?? "")))) } : overlay0;
  const assignments: any[] = wa?.assignments ?? [];
  const rate = marks?.ratePerDay > 0 ? Number(marks.ratePerDay) : DEFAULT_RATE;
  const bf = await ensureBaselines(assignments, overlay);
  const canon = makeCanon((master?.engineers ?? []).map((e: any) => String(e.name).trim()));

  // evidence of "engineer on project on date": marked At Site first, else the weeks they are assigned
  const siteMark = new Map<string, string>();                    // engineer|date → project key
  for (const s of site._siteDayList) if (s.pk && s.pk !== "__unassigned__") siteMark.set(`${s.engineer}|${s.date}`, s.pk);
  const onLeave = new Set<string>(site._leaveDays);
  const weekProjects = new Map<string, Map<string, { done: boolean; lastDone: string }>>();  // engineer|weekStart → pk → state
  for (const a of assignments) {
    const pk = projectKey(a.projectName ?? "");
    const ws = clean(a.weekStart);
    if (!pk || !ws) continue;
    const done = ["completed", "installation_completed"].includes(String(a.currentStatus ?? ""));
    if (["not_started", "on_hold"].includes(String(a.currentStatus ?? ""))) continue;
    const lastDone = pickMax((a.tasks ?? []).map((t: any) => t.completionDate));
    for (const raw of String(a.engineerName ?? "").split(",")) {
      const en = canon(raw.trim());
      if (!en) continue;
      const k = `${en}|${ws}`;
      if (!weekProjects.has(k)) weekProjects.set(k, new Map());
      const m = weekProjects.get(k)!;
      const prev = m.get(pk);
      m.set(pk, { done: prev ? prev.done && done : done, lastDone: pickMax([prev?.lastDone, lastDone]) });
    }
  }
  // engineer-day credits per project: pk → date → engineer → share
  const credit = new Map<string, Map<string, Map<string, number>>>();
  const add = (pk: string, d: string, en: string, share: number) => {
    if (!credit.has(pk)) credit.set(pk, new Map());
    const byDate = credit.get(pk)!;
    if (!byDate.has(d)) byDate.set(d, new Map());
    const m = byDate.get(d)!;
    m.set(en, (m.get(en) ?? 0) + share);
  };
  for (const [k, projs] of weekProjects) {
    const [en, ws] = k.split("|");
    for (let i = 0; i < 5; i++) {
      const d = fromNum(dayNum(ws) + i);
      if (d > today || d < COUNT_FROM) continue;
      if (onLeave.has(`${en}|${d}`)) continue;
      const marked = siteMark.get(`${en}|${d}`);
      if (marked) { add(marked, d, en, 1); continue; }
      const live = Array.from(projs.entries()).filter(([, st]) => !st.done || (st.lastDone && d <= st.lastDone));
      if (!live.length) continue;
      for (const [pk] of live) add(pk, d, en, 1 / live.length);
    }
  }
  // site marks outside an assigned week still count for that project
  for (const s of site._siteDayList) {
    if (s.pk === "__unassigned__" || !isWeekdayStr(s.date)) continue;
    const have = credit.get(s.pk)?.get(s.date)?.get(s.engineer);
    if (have === undefined) add(s.pk, s.date, s.engineer, 1);
  }

  const names = new Map<string, string>();
  for (const a of assignments) { const n = String(a.projectName ?? "").trim(); if (n) names.set(projectKey(n), n); }
  const statusByProject = new Map<string, string[]>();
  for (const a of assignments) {
    const pk = projectKey(a.projectName ?? "");
    if (!statusByProject.has(pk)) statusByProject.set(pk, []);
    statusByProject.get(pk)!.push(String(a.currentStatus ?? ""));
  }

  const projects: ProjectDelay[] = [];
  for (const [key, e] of Object.entries(bf.projects)) {
    const current = currentDatesFor(key, assignments, overlay);
    const statuses = statusByProject.get(key) ?? [];
    const completed = statuses.length > 0 && statuses.every(s => ["completed", "installation_completed"].includes(s));
    const slip: Partial<Record<DateField, number>> = {};
    for (const f of DATE_FIELDS) {
      if (e.baseline[f] && current[f]) slip[f] = dayNum(current[f]!) - dayNum(e.baseline[f]!);
    }
    const lockedBase = e.baseline.resourceLockedTill ?? "";
    const custBase = e.baseline.customerTarget ?? "";
    const lossFrom = [lockedBase, custBase].filter(Boolean).sort()[0] ?? "";
    const byDate = credit.get(key) ?? new Map<string, Map<string, number>>();
    let afterLocked = 0, afterCust = 0, loss = 0;
    const perEng = new Map<string, number>();
    for (const [d, m] of byDate) {
      const day = Array.from(m.values()).reduce((x, y) => x + y, 0);
      if (lockedBase && d > lockedBase) afterLocked += day;
      if (custBase && d > custBase) afterCust += day;
      if (lossFrom && d > lossFrom) {
        loss += day;
        for (const [en, v] of m) perEng.set(en, (perEng.get(en) ?? 0) + v);
      }
    }
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const lastChange = e.changes.length ? e.changes[e.changes.length - 1].at : null;
    projects.push({
      key, projectName: names.get(key) ?? e.projectName, completed,
      baseline: e.baseline, baselineSource: e.source, baselineCapturedAt: e.firstSeenAt,
      current, slipDays: slip, changeCount: e.changes.length, lastChangeAt: lastChange,
      overrunAfterLocked: r1(afterLocked), overrunAfterCustomer: r1(afterCust),
      lossDays: r1(loss), lossCost: Math.round(loss * rate), lossFrom: lossFrom || null,
      engineers: Array.from(perEng.entries()).filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]).map(([name, v]) => ({ name, days: r1(v) })),
    });
  }
  projects.sort((a, b) => b.lossCost - a.lossCost);
  const delayed = projects.filter(p => p.lossDays >= 1);
  return {
    generatedAt: new Date().toISOString(), today, ratePerDay: rate, countFrom: COUNT_FROM,
    totals: {
      delayedProjects: delayed.length,
      lossDays: Math.round(delayed.reduce((s, p) => s + p.lossDays, 0) * 10) / 10,
      lossCost: delayed.reduce((s, p) => s + p.lossCost, 0),
    },
    projects,
  };
}

// ─── 3. automatic notifications (ticker on) ──────────────────────────────────
interface NotifV2 {
  id: string; title: string; message: string; type: string; link?: string; isTicker?: boolean;
  readBy: string[]; author: string; createdAt: string;
}
const inr = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");

function alertText(p: ProjectDelay): { title: string; message: string } {
  const b = p.baseline;
  const bits: string[] = [];
  if (b.resourceLockedTill) bits.push(`resource locked till ${fmt(b.resourceLockedTill)}${p.slipDays.resourceLockedTill ? ` (now ${fmt(p.current.resourceLockedTill)}, +${p.slipDays.resourceLockedTill}d)` : ""}`);
  if (b.customerTarget) bits.push(`customer target ${fmt(b.customerTarget)}${p.slipDays.customerTarget ? ` (now ${fmt(p.current.customerTarget)}, +${p.slipDays.customerTarget}d)` : ""}`);
  return {
    title: `Delay loss ${inr(p.lossCost)} — ${shortName(p.projectName)}`,
    message: `${shortName(p.projectName)}: ${p.lossDays} engineer-days spent beyond the original plan (${bits.join("; ")}). ` +
      `Loss ≈ ${inr(p.lossCost)}.${p.engineers.length ? ` Mostly ${p.engineers.slice(0, 3).map(e => `${e.name} ${e.days}d`).join(", ")}.` : ""}`,
  };
}

export async function runDelayAlerts(): Promise<{ created: number; updated: number; checked: number }> {
  const [res, wa, pe] = await Promise.all([
    computeProjectDelays(),
    readJsonFile<any>("weekly-assignments.json"),
    readJsonFile<any>("project-engineer-status.json"),
  ]);
  const handed = handedKeysFrom(wa, pe);
  const bf = await loadBaselines();
  let created = 0, updated = 0, alertsDirty = false;
  const now = new Date().toISOString();

  // Under the file lock; re-run from a fresh read if GitHub reports a conflict, so counters reset each pass.
  await updateJsonFile<{ notifications: NotifV2[]; lastUpdated: string }>("notifications.json", cur => {
    created = 0; updated = 0; alertsDirty = false;
    const nf = cur ?? { notifications: [], lastUpdated: "" };
    let notifs: NotifV2[] = (nf.notifications ?? []).map(n => ({ ...n, readBy: Array.isArray(n.readBy) ? n.readBy : [] }));
    let notifDirty = false;

    // a project handed to another team: its delay alert is no longer relevant — remove it
    const before = notifs.length;
    notifs = notifs.filter(n => !(typeof n.id === "string" && n.id.startsWith("delay-") && handed.has(n.id.slice(6).toUpperCase())) &&
                                !(typeof n.id === "string" && n.id.startsWith("delay-") && handed.has(n.id.slice(6))));
    if (notifs.length !== before) notifDirty = true;

    for (const p of res.projects) {
      const id = `delay-${p.key}`.slice(0, 80);
      const existing = notifs.find(n => n.id === id);
      const st = bf.alerts[p.key];
      if (p.completed) {                                   // finished: stop the ticker, keep the record
        if (existing?.isTicker) { existing.isTicker = false; notifDirty = true; }
        continue;
      }
      if (p.lossDays < 1) continue;
      const text = alertText(p);
      if (!existing) {
        notifs.push({ id, title: text.title, message: text.message, type: "warning", link: "/project-tracker", isTicker: true, readBy: [], author: "Delay monitor", createdAt: now });
        bf.alerts[p.key] = { notifId: id, lastLossDays: p.lossDays, lastNotifiedLossDays: p.lossDays, updatedAt: now };
        created++; notifDirty = true; alertsDirty = true;
      } else if (existing.message !== text.message) {
        existing.title = text.title; existing.message = text.message;
        if (st && p.lossDays - st.lastNotifiedLossDays >= 5) { existing.readBy = []; st.lastNotifiedLossDays = p.lossDays; }   // unread again after 5 more engineer-days
        bf.alerts[p.key] = { notifId: id, lastLossDays: p.lossDays, lastNotifiedLossDays: st?.lastNotifiedLossDays ?? p.lossDays, updatedAt: now };
        updated++; notifDirty = true; alertsDirty = true;
      }
    }
    if (!notifDirty) return NO_CHANGE;
    return { ...nf, notifications: notifs, lastUpdated: now };
  }, "Delay alerts");

  if (alertsDirty) await locked(async () => {
    const f = await loadBaselines();
    f.alerts = { ...f.alerts, ...bf.alerts };
    await saveBaselines(f, "Delay alert state");
  });
  return { created, updated, checked: res.projects.length };
}

// Render sleeps when idle, so there is no reliable clock: this runs (fire-and-forget) from busy GET routes.
let lastRun = 0, running = false;
export async function maybeRunDelayAlerts(force = false): Promise<void> {
  if (running) return;
  if (!force && Date.now() - lastRun < 30 * 60 * 1000) return;
  running = true; lastRun = Date.now();
  try { await runDelayAlerts(); }
  catch (e: any) { console.error("[maybeRunDelayAlerts]", e?.message ?? e); lastRun = Date.now() - 25 * 60 * 1000; }   // retry in ~5 min
  finally { running = false; }
}

// ─── routes ──────────────────────────────────────────────────────────────────
export function registerProjectDelayRoutes(r: Router) {
  r.get("/project-delays", async (_req: Request, res: Response) => {
    try { res.json(await computeProjectDelays()); }
    catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not read data files" }); }
  });
  // Admin: run the check now (also creates/refreshes the ticker alerts)
  r.post("/project-delays/run", async (req: Request, res: Response) => {
    if (!isAdminReq(req).ok) return res.status(403).json({ message: "Admin only" });
    try { lastRun = Date.now(); res.json({ success: true, ...(await runDelayAlerts()) }); }
    catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not run" }); }
  });
}
