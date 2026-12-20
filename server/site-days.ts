// ─── Site Days, Shopfloor Days, Cost & Engineer Rating ───────────────────────
// Feeds the "Site Days, Cost & Engineer Ratings" section of /skill-matrix.
//
// Data in  : weekly-assignments.json, daily-activities.json, project-engineer-status.json,
//            commissioning-tracker.json, engineers_master_list.json  (all read-only)
// Data out : site-attendance.json  (NEW — created on first tick; holds the yes/no
//            "At site" marks and the cost-per-day rate)
//
// Counting window: 1 Jan 2026 → today (IST).  One count per engineer per calendar date, whatever
// the number of projects/sites that engineer touched that day (5 engineers on one date = 5 engineer-days).
//
// How a day is classed for an engineer (REAL EVIDENCE ONLY — no task-date guessing, no prefilled defaults):
//   • Daily Report cell  "At Site" + Project  → site day on that project.
//   • Shopfloor day = a date with a daily-activity log that is not a site day and not leave.
//     (The Daily Report pre-fills "3D CAD U1" for every weekday of every engineer, so that default
//     is NOT evidence of work and is not counted. A manual "No" tick does count as shopfloor.)
//   • Leave / RH / CL / EL / COff / FH / P/L / L/P / WP+ / WFH → neither.
//   • Older Daily Report cells that name a customer site (Daikin, TKM …) → site day,
//     project not chosen (shown separately so it can be fixed).
//   • Manual tick on the Skill Matrix sheet overrides the Daily Report for that date:
//       Yes (+ project) → site day,  No → shopfloor day.
//   • Cost = site days × rate per day (default Rs 10,000).
// Only dates up to today (IST) are counted; each engineer-day is counted once.

import type { Router, Request, Response } from "express";
import { readJsonFile, writeJsonFile } from "./github";

const DEFAULT_RATE = 10000;
const MARKS_FILE = "site-attendance.json";
const REPORT_FILE = "daily-report-data.json";
export const COUNT_FROM = "2026-01-01";

// ─── Daily Report cell encoding (must match client/src/pages/daily-report.tsx) ─
const SITE_PREFIX = "SITE|";                       // "SITE|<project name>" = at site on that project
const SHOP_VALUES = new Set(["3d cad u1", "not applicable to site"]);
const OTHER_VALUES = new Set(["leave", "rh", "cl", "el", "coff", "fh", "p/l", "l/p", "wp+", "wfh"]);
const UNASSIGNED = "__unassigned__";

type DayKind = "site" | "shop" | "other";
interface DayState { kind: DayKind; project: string; src: "report" | "tick"; }
function classifyCell(v: unknown): { kind: DayKind; project: string } | null {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) return null;
  if (s.startsWith(SITE_PREFIX)) return { kind: "site", project: s.slice(SITE_PREFIX.length).trim() };
  const k = s.toLowerCase();
  if (OTHER_VALUES.has(k)) return { kind: "other", project: "" };
  if (SHOP_VALUES.has(k) || k.startsWith("not applicable")) return { kind: "shop", project: "" };
  return { kind: "site", project: "" };            // older cells named a customer site
}
interface ReportFile { attendance?: Record<string, Record<string, Record<string, Record<string, string>>>>; }

interface MarkEntry { onSite: boolean; project?: string; updatedBy?: string; updatedAt?: string; }
interface MarksFile {
  ratePerDay: number;
  benchmarkDays?: number;   // admin override: site engineer-days a typical project needs (unset = automatic)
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
export function projectKey(name: string): string {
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

export function makeCanon(masterNames: string[]) {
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
  const [wa, da, pe, ct, master, mf, report] = await Promise.all([
    readJsonFile<any>("weekly-assignments.json"),
    readJsonFile<any>("daily-activities.json"),
    readJsonFile<any>("project-engineer-status.json"),
    readJsonFile<any>("commissioning-tracker.json"),
    readJsonFile<any>("engineers_master_list.json"),
    readJsonFile<MarksFile>(MARKS_FILE),
    readJsonFile<ReportFile>(REPORT_FILE),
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

  // 1 ── project display names (from assignments) and each engineer's day-by-day selection
  const projNames = new Map<string, string>();            // pkey → display name
  for (const a of assignments) {
    const pk = projectKey(a.projectName ?? "");
    if (!projNames.has(pk) && a.projectName) projNames.set(pk, String(a.projectName).trim());
  }
  const idToName = new Map<string, string>();
  for (const e of master?.engineers ?? []) if (e?.id) idToName.set(String(e.id), canon(String(e.name ?? "")));

  // engineer → date → state.  Daily Report cells first, then manual ticks override them.
  const dayState = new Map<string, Map<string, DayState>>();
  const setDay = (en: string, d: string, st: DayState) => {
    if (!dayState.has(en)) dayState.set(en, new Map());
    dayState.get(en)!.set(d, st);
  };
  let since = "";
  for (const [y, months] of Object.entries(report?.attendance ?? {})) {
    for (const [m, byEng] of Object.entries(months ?? {})) {
      for (const [id, byDay] of Object.entries(byEng ?? {})) {
        const en = idToName.get(id);
        if (!en) continue;
        for (const [dayStr, val] of Object.entries(byDay ?? {})) {
          const c = classifyCell(val);
          if (!c) continue;
          const d = fromNum(Math.floor(Date.UTC(Number(y), Number(m), Number(dayStr)) / 86400000));
          if (d > today || d < COUNT_FROM) continue;
          if (!since || d < since) since = d;
          setDay(en, d, { ...c, src: "report" });
        }
      }
    }
  }
  for (const [name, byDate] of Object.entries(marks)) {
    const en = canon(name);
    for (const [d, mk] of Object.entries(byDate)) {
      if (d > today || d < COUNT_FROM) continue;
      if (!since || d < since) since = d;
      const prev = dayState.get(en)?.get(d);
      if (mk.onSite) {
        const project = (mk.project ?? "").trim() || (prev?.kind === "site" ? prev.project : "");
        setDay(en, d, { kind: "site", project, src: "tick" });
      } else {
        setDay(en, d, { kind: "shop", project: "", src: "tick" });
      }
    }
  }

  // 2 ── logged days (daily-activities) per engineer
  const logged = new Map<string, Set<string>>();
  for (const d of daily) {
    const dd = parseD(d.date);
    if (!dd || dd > today || dd < COUNT_FROM || isSunday(dd)) continue;
    const n = (d.targetTasks?.length ?? 0) + (d.completedActivities?.length ?? 0);
    if (!n) continue;
    const en = canon(d.engineerName ?? "");
    if (!en) continue;
    if (!logged.has(en)) logged.set(en, new Set());
    logged.get(en)!.add(dd);
  }

  // 3 ── final site / shopfloor day sets, one count per engineer-day
  const siteDays = new Map<string, Map<string, Set<string>>>(); // engineer → pkey → days
  const shopDays = new Map<string, Set<string>>();               // engineer → days
  const crewByProject = new Map<string, Set<string>>();          // pkey → engineers marked at site in the last 14 days
  const crewFrom = fromNum(dayNum(today) - 14);
  let fromReport = 0, fromTicks = 0;
  for (const [en, days] of dayState) {
    for (const [d, st] of days) {
      if (st.kind === "shop") {
        // only an explicit manual "No" tick counts here; Daily Report "shopfloor" is the pre-filled default
        if (st.src === "tick") {
          if (!shopDays.has(en)) shopDays.set(en, new Set());
          shopDays.get(en)!.add(d);
        }
      } else if (st.kind === "site") {
        const pk = st.project ? projectKey(st.project) : UNASSIGNED;
        if (st.project && !projNames.has(pk)) projNames.set(pk, st.project);
        if (!siteDays.has(en)) siteDays.set(en, new Map());
        const pm = siteDays.get(en)!;
        if (!pm.has(pk)) pm.set(pk, new Set());
        pm.get(pk)!.add(d);
        if (st.src === "tick") fromTicks++; else fromReport++;
        if (pk !== UNASSIGNED && d >= crewFrom) {
          if (!crewByProject.has(pk)) crewByProject.set(pk, new Set());
          crewByProject.get(pk)!.add(en);
        }
      }
    }
  }
  // shopfloor = every logged date that is not a site day and not leave (each date once per engineer)
  for (const [en, dates] of logged) {
    for (const d of dates) {
      const st = dayState.get(en)?.get(d);
      if (st && (st.kind === "site" || st.kind === "other")) continue;
      if (!shopDays.has(en)) shopDays.set(en, new Set());
      shopDays.get(en)!.add(d);
    }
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
  const allEngineers = new Set<string>([
    ...dayState.keys(), ...logged.keys(),
    ...Array.from(taskWeek.keys()).map(k => k.split("|")[0]),
  ]);
  const engineerRows = Array.from(allEngineers).sort().map(en => {
    const site = siteSetOf(en);
    const lg = logged.get(en) ?? new Set<string>();
    const shop = shopDays.get(en)?.size ?? 0;
    const all = rate8(en); const rec = rate8(en, recentCut);
    const enough = !!all && all.assigned >= 10;
    return {
      name: en,
      siteDays: site.size,
      shopfloorDays: shop,
      totalDays: site.size + shop,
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
  const autoBenchmark = completedTotals.length >= 3 ? Math.round(median(completedTotals)) : 34;
  const benchmarkSet = !!(mf?.benchmarkDays && mf.benchmarkDays > 0);
  const benchmark = benchmarkSet ? Number(mf!.benchmarkDays) : autoBenchmark;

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
    const statusCrew = Math.max(1, open.filter(e => e.upd >= cutoff).length);
    const selectedCrew = crewByProject.get(pr.pk)?.size ?? 0;      // engineers marked At Site on it in the last 14 days
    const crew = selectedCrew || statusCrew;
    const spentDays = Array.from(projDays.get(pr.pk)?.values() ?? []).reduce((x, y) => x + y, 0);
    const days = Math.round(benchmark * frac * 10) / 10;
    remaining.push({
      projectName: pr.name,
      stage: STAGE_LABEL[latest.status] ?? latest.status,
      stageKey: latest.status,
      remainingShare: Math.round(frac * 100),
      crew,
      crewBasis: selectedCrew ? "engineers marked At Site on this project in the last 14 days" : "engineers active on the project",
      spentDays,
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
      projectName: pk === UNASSIGNED ? "At site — project not chosen yet" : (projNames.get(pk) ?? pk),
      siteDays: total,
      cost: total * rate,
      engineers: Array.from(m.entries()).sort((a, b) => b[1] - a[1]).map(([n, d]) => ({ name: n, days: d })),
    };
  }).sort((a, b) => b.siteDays - a.siteDays);

  const totalSite = engineerRows.reduce((s, r) => s + r.siteDays, 0);
  const totalShop = engineerRows.reduce((s, r) => s + r.shopfloorDays, 0);
  // distinct calendar dates behind those engineer-days, so "engineer-days" can be read as "people per day"
  const shopDates = new Set<string>(), siteDates = new Set<string>(), allDates = new Set<string>();
  for (const [, ds] of shopDays) for (const d of ds) { shopDates.add(d); allDates.add(d); }
  for (const [, pm] of siteDays) for (const ds of pm.values()) for (const d of ds) { siteDates.add(d); allDates.add(d); }
  const siteDayList: Array<{ pk: string; engineer: string; date: string }> = [];
  for (const [en, pm] of siteDays) for (const [pk, ds] of pm) for (const d of ds) siteDayList.push({ pk, engineer: en, date: d });
  const leaveDays: string[] = [];
  for (const [en, days] of dayState) for (const [d, st] of days) if (st.kind === "other") leaveDays.push(`${en}|${d}`);
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const remDays = remaining.reduce((s, r) => s + r.remainingDays, 0);

  return {
    generatedAt: new Date().toISOString(),
    today,
    ratePerDay: rate,
    benchmarkDays: benchmark,
    benchmarkIsManual: benchmarkSet,
    autoBenchmarkDays: autoBenchmark,
    benchmarkProjects: completedTotals.length,
    since: COUNT_FROM,
    firstMarked: since || null,
    workingDates: allDates.size,
    avgOnShopfloor: shopDates.size ? r1(totalShop / shopDates.size) : 0,
    avgOnSite: siteDates.size ? r1(totalSite / siteDates.size) : 0,
    siteDates: siteDates.size,
    shopDates: shopDates.size,
    _siteDayList: siteDayList,
    _leaveDays: leaveDays,
    _projNames: Array.from(projNames.entries()),
    totals: {
      siteDays: totalSite,
      shopfloorDays: totalShop,
      siteCost: totalSite * rate,
      remainingDays: Math.round(remDays * 10) / 10,
      remainingCost: Math.round(remDays * rate),
      overallDays: Math.round((totalSite + remDays) * 10) / 10,
      overallCost: Math.round((totalSite + remDays) * rate),
      fromReport,
      fromTicks,
      unassignedSiteDays: Array.from(projDays.get(UNASSIGNED)?.values() ?? []).reduce((x, y) => x + y, 0),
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
    try {
      const { _siteDayList, _leaveDays, _projNames, ...pub } = await computeSiteAnalysis();
      res.json(pub);
    }
    catch (e: any) { res.status(503).json({ message: e?.message ?? "Could not read data files" }); }
  });

  // One day's tick-sheet: every engineer, with the manual mark and what the Daily Report says for that date
  r.get("/site-attendance/:date", async (req: Request, res: Response) => {
    try {
      const date = parseD(req.params.date);
      if (!date) return res.status(400).json({ message: "date must be YYYY-MM-DD" });
      const [mf, wa, da, master, report] = await Promise.all([
        readJsonFile<MarksFile>(MARKS_FILE),
        readJsonFile<any>("weekly-assignments.json"),
        readJsonFile<any>("daily-activities.json"),
        readJsonFile<any>("engineers_master_list.json"),
        readJsonFile<ReportFile>(REPORT_FILE),
      ]);
      const masterNames: string[] = (master?.engineers ?? []).map((e: any) => String(e.name).trim());
      const canon = makeCanon(masterNames);
      const [yy, mm, dd] = date.split("-").map(Number);
      const reportCell = (name: string): { kind: DayKind; project: string } | null => {
        const eng = (master?.engineers ?? []).find((e: any) => canon(String(e.name ?? "")) === name);
        const v = eng ? report?.attendance?.[String(yy)]?.[String(mm - 1)]?.[String(eng.id)]?.[String(dd)] : undefined;
        return classifyCell(v);
      };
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
        const rc = reportCell(name);
        return {
          name, projects, hasLog, onSite: mk ? mk.onSite : null, project: mk?.project ?? "",
          report: rc ? rc.kind : null, reportProject: rc?.project ?? "",
        };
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

  // Typical site engineer-days per project (admin). Send {benchmarkDays: null} to go back to automatic.
  r.post("/site-days/benchmark", async (req: Request, res: Response) => {
    if (!isAdminReq(req).ok) return res.status(403).json({ message: "Admin only" });
    try {
      const raw = (req.body as any)?.benchmarkDays;
      const f: MarksFile = (await readJsonFile<MarksFile>(MARKS_FILE)) ?? { ratePerDay: DEFAULT_RATE, marks: {}, lastUpdated: "" };
      if (raw === null || raw === undefined || raw === "") {
        delete f.benchmarkDays;
      } else {
        const v = Number(raw);
        if (!Number.isFinite(v) || v <= 0 || v > 1000) return res.status(400).json({ message: "benchmarkDays must be between 1 and 1000" });
        f.benchmarkDays = Math.round(v * 10) / 10;
      }
      f.lastUpdated = new Date().toISOString();
      await writeJsonFile(MARKS_FILE, f, `Site benchmark days ${f.benchmarkDays ?? "set to automatic"}`);
      res.json({ success: true, benchmarkDays: f.benchmarkDays ?? null });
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
