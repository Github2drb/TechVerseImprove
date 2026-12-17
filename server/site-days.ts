// ─── Site Days, Shopfloor Days, Cost & Engineer Rating ───────────────────────
// Feeds the "Site Days, Cost & Engineer Ratings" section of /skill-matrix.
//
// Data in  : weekly-assignments.json, daily-activities.json, project-engineer-status.json,
//            commissioning-tracker.json, engineers_master_list.json  (all read-only)
// Data out : site-attendance.json  (NEW — created on first tick; holds the yes/no
//            "At site" marks and the cost-per-day rate)
//
// How a day is classed for an engineer:
//   • Site day      = a Mon–Sat day covered by a site-type task (IO check, power-up,
//                     trials, installation, handover, FAT/SAT, sign-off …) — the
//                     "estimate" — then corrected by the manual tick:
//                       tick Yes → always a site day,  tick No → never a site day.
//   • Shopfloor day = a Mon–Sat day with a daily-activity log entry that is NOT a site day.
//   • Cost          = site days × rate per day (default Rs 10,000).

import type { Router, Request, Response } from "express";
import { readJsonFile, writeJsonFile } from "./github";

const DEFAULT_RATE = 10000;
const MARKS_FILE = "site-attendance.json";

interface MarkEntry { onSite: boolean; project?: string; updatedBy?: string; updatedAt?: string; }
interface MarksFile {
  ratePerDay: number;
  marks: Record<string, Record<string, MarkEntry>>; // engineer → date → mark
  lastUpdated: string;
}

// ─── small helpers ───────────────────────────────────────────────────────────
function todayIST(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}
function parseD(s: string | undefined | null): string | null {
  if (!s || typeof s !== "string") return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function dayNum(d: string): number {
  const [y, m, dd] = d.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, dd) / 86400000);
}
function fromNum(n: number): string {
  return new Date(n * 86400000).toISOString().slice(0, 10);
}
function isSunday(d: string): boolean {
  return new Date(dayNum(d) * 86400000).getUTCDay() === 0;
}
function weekStartOf(d: string): string {
  const dow = new Date(dayNum(d) * 86400000).getUTCDay(); // 0 = Sun
  return fromNum(dayNum(d) - ((dow + 6) % 7));
}
function workingDays(a: string, b: string): string[] {
  const out: string[] = [];
  for (let n = dayNum(a); n <= dayNum(b); n++) {
    const d = fromNum(n);
    if (!isSunday(d)) out.push(d);
  }
  return out;
}
function normName(s: string): string {
  return s.trim().replace(/\s*\([^)]*\)\s*/g, "").trim().toLowerCase();
}
function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function projectKey(name: string): string {
  const m = (name || "").match(/[A-Z0-9]{1,4}-[A-Z0-9]{1,5}-\d{4,6}/i);
  return m ? m[0].toUpperCase() : (name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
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

// Spelling variants seen in the data files that must collapse to one person.
const ALIASES: Record<string, string> = {
  "santosh n": "Santhosh N", "susanth k m k m": "Susanth K M", "harsha (ampere)": "Harsha K",
  "harsha": "Harsha K", "veeresh": "Veeresh M", "dhanesh": "Dhanesh M",
};

function makeCanon(masterNames: string[]) {
  return (raw: string): string => {
    const t = (raw ?? "").trim();
    if (!t) return "";
    const al = ALIASES[normName(t)];
    if (al) return al;
    const n = normName(t);
    const hit = masterNames.find(m => normName(m) === n) ??
      masterNames.find(m => normName(m).startsWith(n + " ") || n.startsWith(normName(m) + " "));
    return hit ?? t;
  };
}

// ─── site-type task detection ────────────────────────────────────────────────
const SITE_RE = /io check|io checking|i\/o check|power ?up|trial|installation|commission|handover|hand over|\bFAT\b|\bSAT\b|customer place|customer site|at site|plc training|sign ?off|pilot|manual testing|auto cycle|cycle test|auto test|production run|go.?live|loop check|station wise io|debug/i;
const NOT_SITE_RE = /customer query|drawing|bom|offline|schedule|quotation|meeting/i;
function isSiteTask(name: string): boolean {
  return SITE_RE.test(name) && !NOT_SITE_RE.test(name);
}

// ─── stage → share of site work still to do (same table as the Excel report) ─
const STAGE_REMAINING: Record<string, number> = {
  design_stage: 1, electrical_design: 1, procurement_stage: 1, waiting_for_materials: 1,
  mechanical_assembly: 1, electrical_assembly: 1, dispatch_stage: 1, ready_to_dispatch: 1,
  equipment_dispatched: 1, installation_pending: 1, in_progress: 1,
  installation_in_progress: 0.7, plc_power_up: 0.6, io_check: 0.5, trials_stage: 0.35,
  fat: 0.3, sat: 0.1, documentation: 0.1, equipment_handover: 0.05,
};
const SKIP_STAGES = new Set(["completed", "installation_completed", "not_started", "on_hold", "blocked", ""]);
const STAGE_LABEL: Record<string, string> = {
  design_stage: "Design", electrical_design: "Electrical design", procurement_stage: "Procurement",
  waiting_for_materials: "Waiting for materials", mechanical_assembly: "Mechanical assembly",
  electrical_assembly: "Electrical assembly", dispatch_stage: "Dispatch stage", ready_to_dispatch: "Ready to dispatch",
  equipment_dispatched: "Equipment dispatched", installation_pending: "Installation pending",
  installation_in_progress: "Installation in progress", plc_power_up: "PLC power-up", io_check: "IO check",
  trials_stage: "Trials", fat: "F.A.T", sat: "S.A.T", documentation: "Documentation",
  equipment_handover: "Equipment handover", in_progress: "In progress",
};

function levelOf(score: number): string {
  return score >= 85 ? "Excellent" : score >= 75 ? "Good" : score >= 60 ? "Needs attention" : "At risk";
}

// ─── the analysis ────────────────────────────────────────────────────────────
export async function computeSiteAnalysis() {
  const [wa, da, pe, ct, master, mf] = await Promise.all([
    readJsonFile<any>("weekly-assignments.json"),
    readJsonFile<any>("daily-activities.json"),
    readJsonFile<any>("project-engineer-status.json"),
    readJsonFile<any>("commissioning-tracker.json"),
    readJsonFile<any>("engineers_master_list.json"),
    readJsonFile<MarksFile>(MARKS_FILE),
  ]);
  const today = todayIST();
  const rate = mf?.ratePerDay && mf.ratePerDay > 0 ? mf.ratePerDay : DEFAULT_RATE;
  const marks = mf?.marks ?? {};
  const assignments: any[] = wa?.assignments ?? [];
  const daily: any[] = da?.engineerDailyData ?? [];
  const masterNames: string[] = (master?.engineers ?? []).map((e: any) => String(e.name).trim());

  const canon = makeCanon(masterNames);
  const splitEng = (s: string): string[] =>
    Array.from(new Set((s ?? "").split(",").map(canon).filter(Boolean)));

  // 1 ── estimated site days per (engineer, project)
  const projNames = new Map<string, string>();            // pkey → display name
  const estSite = new Map<string, Map<string, Set<string>>>(); // engineer → pkey → days
  for (const a of assignments) {
    const pk = projectKey(a.projectName ?? "");
    if (!projNames.has(pk) && a.projectName) projNames.set(pk, String(a.projectName).trim());
    const engs = splitEng(a.engineerName ?? "");
    for (const t of a.tasks ?? []) {
      if (!isSiteTask(String(t.taskName ?? ""))) continue;
      const s = parseD(t.assignedDate) ?? parseD(a.weekStart);
      if (!s) continue;
      const st = String(t.status ?? "").toLowerCase();
      let e: string | null;
      if (st === "completed" && parseD(t.completionDate)) e = parseD(t.completionDate);
      else if (st === "in_progress") e = today;
      else e = parseD(t.targetDate) ?? s;
      if (!e) continue;
      if (e < s) e = s;
      if (e > today) e = today;
      if (s > today) continue;
      for (const en of engs) {
        if (!estSite.has(en)) estSite.set(en, new Map());
        const pm = estSite.get(en)!;
        if (!pm.has(pk)) pm.set(pk, new Set());
        for (const d of workingDays(s, e)) pm.get(pk)!.add(d);
      }
    }
  }

  // 2 ── logged days (daily-activities) per engineer
  const logged = new Map<string, Set<string>>();
  for (const d of daily) {
    const dd = parseD(d.date);
    if (!dd || dd > today || isSunday(dd)) continue;
    const n = (d.targetTasks?.length ?? 0) + (d.completedActivities?.length ?? 0);
    if (!n) continue;
    const en = canon(d.engineerName ?? "");
    if (!en) continue;
    if (!logged.has(en)) logged.set(en, new Set());
    logged.get(en)!.add(dd);
  }

  // 3 ── apply manual ticks, build final site sets
  const marksByEng = new Map<string, Record<string, MarkEntry>>();
  for (const [name, byDate] of Object.entries(marks)) {
    const en = canon(name);
    marksByEng.set(en, { ...(marksByEng.get(en) ?? {}), ...byDate });
  }
  const siteDays = new Map<string, Map<string, Set<string>>>(); // engineer → pkey → days
  const allEngineers = new Set<string>([...estSite.keys(), ...logged.keys(), ...marksByEng.keys()]);
  const tickedYes = new Map<string, number>(), tickedNo = new Map<string, number>();
  for (const en of allEngineers) {
    const pm = new Map<string, Set<string>>();
    for (const [pk, ds] of estSite.get(en) ?? []) pm.set(pk, new Set(ds));
    const em = marksByEng.get(en) ?? {};
    for (const [d, mk] of Object.entries(em)) {
      if (d > today) continue;
      if (mk.onSite) {
        tickedYes.set(en, (tickedYes.get(en) ?? 0) + 1);
        const pk = mk.project ? projectKey(mk.project) : "";
        // keep the day under whatever project already owns it, else the ticked project
        let owned = false;
        for (const ds of pm.values()) if (ds.has(d)) { owned = true; break; }
        if (!owned) {
          const key = pk || "__unassigned__";
          if (!pm.has(key)) pm.set(key, new Set());
          pm.get(key)!.add(d);
        } else if (pk) {
          for (const [k, ds] of pm) if (ds.has(d) && k !== pk) ds.delete(d);
          if (!pm.has(pk)) pm.set(pk, new Set());
          pm.get(pk)!.add(d);
        }
      } else {
        tickedNo.set(en, (tickedNo.get(en) ?? 0) + 1);
        for (const ds of pm.values()) ds.delete(d);
      }
    }
    siteDays.set(en, pm);
  }
  const siteSetOf = (en: string): Set<string> => {
    const s = new Set<string>();
    for (const ds of siteDays.get(en)?.values() ?? []) for (const d of ds) s.add(d);
    return s;
  };

  // 4 ── ratings (task completion + reporting discipline), same weights as the
  //      Engineer Performance Matrix (40:20) with attendance left out
  const taskWeek = new Map<string, { a: number; c: number }>(); // "eng|week"
  for (const a of assignments) {
    const engs = splitEng(a.engineerName ?? "");
    for (const t of a.tasks ?? []) {
      const ad = parseD(t.assignedDate) ?? parseD(a.weekStart);
      if (!ad || ad > today) continue;
      const done = String(t.status ?? "").toLowerCase() === "completed";
      for (const en of engs) {
        const k = `${en}|${weekStartOf(ad)}`;
        const r = taskWeek.get(k) ?? { a: 0, c: 0 };
        r.a++; if (done) r.c++;
        taskWeek.set(k, r);
      }
    }
  }
  const logWeek = new Map<string, number>();
  for (const d of daily) {
    const dd = parseD(d.date);
    if (!dd || dd > today) continue;
    const n = (d.targetTasks?.length ?? 0) + (d.completedActivities?.length ?? 0);
    if (!n) continue;
    const k = `${canon(d.engineerName ?? "")}|${weekStartOf(dd)}`;
    logWeek.set(k, (logWeek.get(k) ?? 0) + n);
  }
  const closedLogDays = new Map<string, Set<string>>();
  for (const d of daily) {
    const dd = parseD(d.date);
    if (!dd || dd > today || !(d.completedActivities?.length > 0)) continue;
    const en = canon(d.engineerName ?? "");
    if (!closedLogDays.has(en)) closedLogDays.set(en, new Set());
    closedLogDays.get(en)!.add(dd);
  }
  const recentCut = fromNum(dayNum(weekStartOf(today)) - 56);
  const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  function rate8(en: string, since?: string) {
    const weeks = Array.from(new Set(
      Array.from(taskWeek.keys()).filter(k => k.startsWith(en + "|")).map(k => k.split("|")[1])
    )).filter(w => !since || w >= since).sort();
    if (!weeks.length) return null;
    let A = 0, C = 0;
    for (const w of weeks) { const r = taskWeek.get(`${en}|${w}`)!; A += r.a; C += r.c; }
    const log = avg(weeks.map(w => Math.min((logWeek.get(`${en}|${w}`) ?? 0) / 10, 1) * 100));
    const comp = A ? (C / A) * 100 : 0;
    return { weeks: weeks.length, assigned: A, completed: C, completion: comp, reporting: log, overall: (2 * comp + log) / 3 };
  }

  // 5 ── per-engineer rows
  const engineerRows = Array.from(allEngineers).sort().map(en => {
    const site = siteSetOf(en);
    const lg = logged.get(en) ?? new Set<string>();
    const work = new Set<string>([...lg, ...site]);
    let shop = 0; for (const d of work) if (!site.has(d)) shop++;
    const all = rate8(en); const rec = rate8(en, recentCut);
    const estOnly = new Set<string>();
    for (const ds of estSite.get(en)?.values() ?? []) for (const d of ds) estOnly.add(d);
    const enough = !!all && all.assigned >= 10;
    return {
      name: en,
      siteDays: site.size,
      shopfloorDays: shop,
      totalDays: work.size,
      estimatedSiteDays: estOnly.size,
      tickedYes: tickedYes.get(en) ?? 0,
      tickedNo: tickedNo.get(en) ?? 0,
      siteCost: site.size * rate,
      weeks: all?.weeks ?? 0,
      tasksAssigned: all?.assigned ?? 0,
      tasksCompleted: all?.completed ?? 0,
      completionPct: all ? Math.round(all.completion * 10) / 10 : null,
      reportingPct: all ? Math.round(all.reporting * 10) / 10 : null,
      overall: all ? Math.round(all.overall * 10) / 10 : null,
      rating: !all ? "No tasks" : enough ? levelOf(all.overall) : "Insufficient data",
      recentOverall: rec ? Math.round(rec.overall * 10) / 10 : null,
      logDays: lg.size,
      closedLogDays: closedLogDays.get(en)?.size ?? 0,
    };
  }).filter(r => r.siteDays || r.tasksAssigned || r.logDays >= 5)
    .sort((a, b) => (b.overall ?? -1) - (a.overall ?? -1));

  // 6 ── per-project site days
  const projDays = new Map<string, Map<string, number>>(); // pkey → engineer → days
  for (const [en, pm] of siteDays) {
    for (const [pk, ds] of pm) {
      if (!ds.size) continue;
      if (!projDays.has(pk)) projDays.set(pk, new Map());
      projDays.get(pk)!.set(en, ds.size);
    }
  }

  // 7 ── current stage per project (project-engineer-status.json)
  interface Ent { eng: string; status: string; upd: string; }
  const peProjects: Record<string, { pk: string; name: string; ents: Ent[] }> = {};
  for (const p of Object.values<any>(pe?.projects ?? {})) {
    const pk = projectKey(p.projectName ?? "");
    const ents: Ent[] = [];
    for (const v of Object.values<any>(p.engineers ?? {})) {
      const nm = String(v.displayName ?? "");
      if (nm.includes(",")) continue;                      // combined records are stale roll-ups
      ents.push({ eng: canon(nm), status: String(v.currentStatus ?? ""), upd: String(v.updatedAt ?? "").slice(0, 10) });
    }
    peProjects[pk] = { pk, name: projNames.get(pk) ?? p.projectName, ents };
  }

  // commissioning-tracker progress (stations + comm interfaces completed)
  const progress = new Map<string, number>();
  for (const p of Object.values<any>(ct?.projects ?? {})) {
    const rows = [...(p.stations ?? []), ...(p.commInterface ?? [])];
    if (!rows.length) continue;
    progress.set(projectKey(p.projectName ?? ""), rows.filter((r: any) => r.status === "completed").length / rows.length);
  }

  // benchmark = median site engineer-days of fully completed projects that logged site days
  const completedTotals: number[] = [];
  for (const pr of Object.values(peProjects)) {
    if (!pr.ents.length) continue;
    if (!pr.ents.every(e => e.status === "completed" || e.status === "installation_completed")) continue;
    const tot = Array.from(projDays.get(pr.pk)?.values() ?? []).reduce((x, y) => x + y, 0);
    if (tot > 0) completedTotals.push(tot);
  }
  const benchmark = completedTotals.length >= 3 ? Math.round(median(completedTotals)) : 34;

  const remaining: any[] = [];
  for (const pr of Object.values(peProjects)) {
    const staleCut = fromNum(dayNum(today) - 90);
    const open = pr.ents.filter(e => !SKIP_STAGES.has(e.status) && e.upd >= staleCut);
    if (!open.length) continue;
    const latest = open.reduce((b, e) => (e.upd > b.upd ? e : b), open[0]);
    const frac0 = STAGE_REMAINING[latest.status];
    if (frac0 === undefined) continue;
    const prog = progress.get(pr.pk);
    const frac = prog !== undefined ? Math.max(1 - prog, 0.1) : frac0;
    const cutoff = fromNum(dayNum(latest.upd || today) - 45);
    const crew = Math.max(1, open.filter(e => e.upd >= cutoff).length);
    const days = Math.round(benchmark * frac * 10) / 10;
    remaining.push({
      projectName: pr.name,
      stage: STAGE_LABEL[latest.status] ?? latest.status,
      stageKey: latest.status,
      remainingShare: Math.round(frac * 100),
      crew,
      remainingDays: days,
      calendarDays: Math.max(1, Math.ceil(days / crew)),
      cost: Math.round(days * rate),
      basis: prog !== undefined ? "commissioning tracker progress" : "project stage",
    });
  }
  remaining.sort((a, b) => b.remainingDays - a.remainingDays);

  const projectRows = Array.from(projDays.entries()).map(([pk, m]) => {
    const total = Array.from(m.values()).reduce((x, y) => x + y, 0);
    return {
      projectName: pk === "__unassigned__" ? "Ticked at site (no project chosen)" : (projNames.get(pk) ?? pk),
      siteDays: total,
      cost: total * rate,
      engineers: Array.from(m.entries()).sort((a, b) => b[1] - a[1]).map(([n, d]) => ({ name: n, days: d })),
    };
  }).sort((a, b) => b.siteDays - a.siteDays);

  const totalSite = engineerRows.reduce((s, r) => s + r.siteDays, 0);
  const totalShop = engineerRows.reduce((s, r) => s + r.shopfloorDays, 0);
  const remDays = remaining.reduce((s, r) => s + r.remainingDays, 0);

  return {
    generatedAt: new Date().toISOString(),
    today,
    ratePerDay: rate,
    benchmarkDays: benchmark,
    benchmarkProjects: completedTotals.length,
    totals: {
      siteDays: totalSite,
      shopfloorDays: totalShop,
      siteCost: totalSite * rate,
      remainingDays: Math.round(remDays * 10) / 10,
      remainingCost: Math.round(remDays * rate),
      overallDays: Math.round((totalSite + remDays) * 10) / 10,
      overallCost: Math.round((totalSite + remDays) * rate),
      tickedYes: Array.from(tickedYes.values()).reduce((x, y) => x + y, 0),
      tickedNo: Array.from(tickedNo.values()).reduce((x, y) => x + y, 0),
    },
    engineers: engineerRows,
    projects: projectRows,
    remaining,
  };
}

// ─── routes ──────────────────────────────────────────────────────────────────
export function registerSiteDaysRoutes(r: Router) {
  // Full analysis
  r.get("/site-days", async (_req: Request, res: Response) => {
    try { res.json(await computeSiteAnalysis()); }
    catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not read data files" }); }
  });

  // One day's tick-sheet: every engineer, with the auto-estimate and the manual mark
  r.get("/site-attendance/:date", async (req: Request, res: Response) => {
    try {
      const date = parseD(req.params.date);
      if (!date) return res.status(400).json({ message: "date must be YYYY-MM-DD" });
      const [mf, wa, da, master] = await Promise.all([
        readJsonFile<MarksFile>(MARKS_FILE),
        readJsonFile<any>("weekly-assignments.json"),
        readJsonFile<any>("daily-activities.json"),
        readJsonFile<any>("engineers_master_list.json"),
      ]);
      const masterNames: string[] = (master?.engineers ?? []).map((e: any) => String(e.name).trim());
      const canon = makeCanon(masterNames);
      const names = Array.from(new Set(masterNames.map(canon).filter(Boolean)));
      const marksFor = (name: string): Record<string, MarkEntry> => {
        const out: Record<string, MarkEntry> = {};
        for (const [k, v] of Object.entries(mf?.marks ?? {})) if (canon(k) === name) Object.assign(out, v);
        return out;
      };
      const out = names.map(name => {
        const projects = Array.from(new Set(
          (wa?.assignments ?? [])
            .filter((a: any) => String(a.engineerName ?? "").split(",").some((x: string) => canon(x) === name))
            .filter((a: any) => a.currentStatus !== "completed")
            .map((a: any) => String(a.projectName ?? "").trim())
            .filter(Boolean)
        )).sort();
        const mk = marksFor(name)[date];
        const hasLog = (da?.engineerDailyData ?? []).some((d: any) =>
          parseD(d.date) === date && canon(String(d.engineerName ?? "")) === name &&
          ((d.targetTasks?.length ?? 0) + (d.completedActivities?.length ?? 0)) > 0);
        return { name, projects, hasLog, onSite: mk ? mk.onSite : null, project: mk?.project ?? "" };
      });
      res.json({ date, engineers: out });
    } catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not read data files" }); }
  });

  // Tick / untick (admin).  onSite: true = Yes, false = No, null = clear the mark
  r.post("/site-attendance", async (req: Request, res: Response) => {
    const auth = isAdminReq(req);
    if (!auth.ok) return res.status(403).json({ message: "Admin only" });
    try {
      const { engineer, date, onSite, project } = req.body as { engineer?: string; date?: string; onSite?: boolean | null; project?: string };
      const d = parseD(date);
      if (!engineer || !d) return res.status(400).json({ message: "engineer and date (YYYY-MM-DD) required" });
      if (d > todayIST()) return res.status(400).json({ message: "Cannot mark a future date" });
      const f: MarksFile = (await readJsonFile<MarksFile>(MARKS_FILE)) ?? { ratePerDay: DEFAULT_RATE, marks: {}, lastUpdated: "" };
      f.marks = f.marks ?? {};
      const masterNames: string[] = ((await readJsonFile<any>("engineers_master_list.json"))?.engineers ?? []).map((e: any) => String(e.name).trim());
      const canon = makeCanon(masterNames);
      const key = Object.keys(f.marks).find(k => canon(k) === canon(engineer)) ?? canon(engineer);
      if (onSite === null || onSite === undefined) {
        if (f.marks[key]) { delete f.marks[key][d]; if (!Object.keys(f.marks[key]).length) delete f.marks[key]; }
      } else {
        if (!f.marks[key]) f.marks[key] = {};
        f.marks[key][d] = {
          onSite: !!onSite,
          ...(onSite && project ? { project: String(project).trim() } : {}),
          updatedBy: auth.user, updatedAt: new Date().toISOString(),
        };
      }
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile(MARKS_FILE, f, `Site attendance: ${key} ${d} ${onSite === null || onSite === undefined ? "cleared" : onSite ? "at site" : "shopfloor"}`);
      res.json({ success: true });
    } catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not save" }); }
  });

  // Cost per day (admin)
  r.post("/site-days/rate", async (req: Request, res: Response) => {
    if (!isAdminReq(req).ok) return res.status(403).json({ message: "Admin only" });
    try {
      const v = Number((req.body as any)?.ratePerDay);
      if (!Number.isFinite(v) || v <= 0 || v > 10000000) return res.status(400).json({ message: "ratePerDay must be a positive number" });
      const f: MarksFile = (await readJsonFile<MarksFile>(MARKS_FILE)) ?? { ratePerDay: DEFAULT_RATE, marks: {}, lastUpdated: "" };
      f.ratePerDay = Math.round(v);
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile(MARKS_FILE, f, `Site cost rate set to ${f.ratePerDay}/day`);
      res.json({ success: true, ratePerDay: f.ratePerDay });
    } catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not save" }); }
  });
}
