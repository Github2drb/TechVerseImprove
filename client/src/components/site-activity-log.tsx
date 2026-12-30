// client/src/components/site-activity-log.tsx
// Site phases, allocated days and the monthly calendar for the Project
// Commissioning Tracker.
//
// Engineers log their work in ONE place: the "Daily Site Activity Log" form in
// project-commissioning.tsx. This file only shows what was logged there.
//
// Calendar rules
//   Green           = someone entered the task done for that date
//   Blinking orange = days were assigned, the date has arrived, no task entered
//   Steady orange   = assigned date still to come (starts blinking on the day)
//   Green + blinking dot = work logged, but another engineer's update is pending
//   Red border      = work logged after the allocated days were used up
// Working week is Mon–Sat. Assigned days skip Sundays.

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";

// ── Types ───────────────────────────────────────────────────────────────────
export type SitePhase = "installation_commissioning" | "sat" | "signoff";

export const PHASES: SitePhase[] = ["installation_commissioning", "sat", "signoff"];

export const PHASE_LABEL: Record<SitePhase, string> = {
  installation_commissioning: "Installation & Commissioning",
  sat: "Site Acceptance Test (SAT)",
  signoff: "Sign-off",
};

export const PHASE_SHORT: Record<SitePhase, string> = {
  installation_commissioning: "I&C",
  sat: "SAT",
  signoff: "Sign-off",
};

export const SUPPORT_TYPES = ["technical", "communication", "integration", "other"];

export interface SiteAttachment {
  name: string;
  path: string;
  sizeBytes: number;
  uploadedBy?: string;
  uploadedAt: string;
}

/** The part of a daily log entry that the calendar needs. */
export interface SiteLogLike {
  date: string;
  engineer: string;
  stationLabel: string;
  targetCount: number;
  targetDescription: string;
  completedDescription: string;
  phase?: SitePhase;
  plannedDays?: number | null;
}

export interface SitePhaseAllocation {
  startDate: string;
  allocatedDays: number;
}

export type SiteAllocations = Record<SitePhase, SitePhaseAllocation>;

interface SiteAllocationResponse {
  projectName: string;
  allocations: SiteAllocations;
}

export type DayState = "neutral" | "done" | "partial" | "pending" | "planned";

export interface DayInfo {
  state: DayState;
  phases: SitePhase[];    // phases logged on this date
  doneBy: string[];       // engineers who entered their task
  waitingFor: string[];   // who still has to enter it
  extra: boolean;         // logged after the allocated days were used up
}

// ── Date helpers (date-only strings, UTC arithmetic) ────────────────────────
const WEEK_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ANY_ENGINEER = "any assigned engineer";

const pad = (n: number) => String(n).padStart(2, "0");

const localToday = () => {
  const n = new Date();
  return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`;
};

const parseD = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

const isDate = (s: string | undefined | null): s is string =>
  !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(parseD(s).getTime());

const addDays = (s: string, n: number) => {
  const d = parseD(s);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const isWorkDay = (s: string) => parseD(s).getUTCDay() !== 0;

export const fmtSiteDate = (s: string) =>
  parseD(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

/** The working dates (Mon–Sat) covered by `days` starting at `start`. */
export function assignedDates(start: string, days: number): string[] {
  const out: string[] = [];
  if (!isDate(start) || !(days > 0)) return out;
  const wanted = Math.min(Math.floor(days), 366);
  for (let cur = start; out.length < wanted; cur = addDays(cur, 1)) {
    if (isWorkDay(cur)) out.push(cur);
  }
  return out;
}

// ── Log helpers ─────────────────────────────────────────────────────────────
/** Entries saved before the phase field existed belong to I&C. */
export const phaseOf = (l: { phase?: SitePhase }): SitePhase => l.phase ?? "installation_commissioning";

export const isTaskDone = (l: { completedDescription?: string }) => !!(l.completedDescription ?? "").trim();

/** "Santosh" = "Santosh N", but "Santosh N" is not "Santosh K". */
export function sameEngineer(a: string, b: string): boolean {
  const x = a.trim().toLowerCase().replace(/\s+/g, " ");
  const y = b.trim().toLowerCase().replace(/\s+/g, " ");
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

export function emptyAllocations(): SiteAllocations {
  return {
    installation_commissioning: { startDate: "", allocatedDays: 0 },
    sat: { startDate: "", allocatedDays: 0 },
    signoff: { startDate: "", allocatedDays: 0 },
  };
}

/** Status of every date that has work logged or days assigned. */
export function computeSiteCalendar(
  logs: SiteLogLike[],
  allocations: SiteAllocations,
  view: SitePhase | "all",
  today: string
): Map<string, DayInfo> {
  const phases = view === "all" ? PHASES : [view];
  const mine = logs.filter(l => isDate(l.date) && phases.includes(phaseOf(l)));

  const done = new Map<string, SiteLogLike[]>();
  for (const l of mine) {
    if (isTaskDone(l)) done.set(l.date, [...(done.get(l.date) ?? []), l]);
  }

  // Who owes an update on which date
  const owed = new Map<string, string[]>();
  const owe = (date: string, who: string) => {
    const list = owed.get(date) ?? [];
    if (!list.some(n => n === who || sameEngineer(n, who))) owed.set(date, [...list, who]);
  };
  for (const l of mine) {
    const planned = l.plannedDays ?? 0;
    if (planned > 0) assignedDates(l.date, planned).forEach(d => owe(d, l.engineer));
    // A target or a plan was saved for the date, so its result is expected
    if (planned > 0 || l.targetCount > 0 || l.targetDescription.trim()) owe(l.date, l.engineer);
  }
  for (const p of phases) {
    assignedDates(allocations[p].startDate, allocations[p].allocatedDays).forEach(d => owe(d, ANY_ENGINEER));
  }

  // Dates logged after a phase used up its allocated days
  const extra = new Set<string>();
  for (const p of phases) {
    const allowed = allocations[p].allocatedDays;
    if (allowed > 0) loggedDates(logs, p).slice(allowed).forEach(d => extra.add(d));
  }

  const out = new Map<string, DayInfo>();
  for (const date of Array.from(new Set([...Array.from(done.keys()), ...Array.from(owed.keys())]))) {
    const doneLogs = done.get(date) ?? [];
    const waitingFor = (owed.get(date) ?? []).filter(who =>
      who === ANY_ENGINEER ? doneLogs.length === 0 : !doneLogs.some(l => sameEngineer(l.engineer, who))
    );
    const named = waitingFor.filter(w => w !== ANY_ENGINEER);
    let state: DayState = "neutral";
    if (doneLogs.length > 0) state = waitingFor.length > 0 && date <= today ? "partial" : "done";
    else if (waitingFor.length > 0) state = date <= today ? "pending" : "planned";
    out.set(date, {
      state,
      phases: PHASES.filter(p => doneLogs.some(l => phaseOf(l) === p)),
      doneBy: Array.from(new Set(doneLogs.map(l => l.engineer))),
      waitingFor: named.length > 0 ? named : waitingFor,
      extra: extra.has(date),
    });
  }
  return out;
}

function loggedDates(logs: SiteLogLike[], phase: SitePhase): string[] {
  return Array.from(
    new Set(logs.filter(l => phaseOf(l) === phase && isTaskDone(l) && isDate(l.date)).map(l => l.date))
  ).sort();
}

export function sitePhaseStats(
  logs: SiteLogLike[],
  allocations: SiteAllocations,
  phase: SitePhase,
  today: string
) {
  const allocated = allocations[phase].allocatedDays || 0;
  const spent = loggedDates(logs, phase).length;
  const waiting = Array.from(computeSiteCalendar(logs, allocations, phase, today).values())
    .filter(d => d.state === "pending" || d.state === "partial").length;
  return {
    allocated,
    spent,
    remaining: Math.max(0, allocated - spent),
    over: allocated > 0 ? Math.max(0, spent - allocated) : 0,
    waiting,
  };
}

/** The phase an engineer is most likely logging on `date`. */
export function suggestPhase(
  logs: SiteLogLike[],
  allocations: SiteAllocations,
  engineer: string,
  date: string
): SitePhase {
  const own = logs.filter(l => sameEngineer(l.engineer, engineer));
  const plan = own.find(l => assignedDates(l.date, l.plannedDays ?? 0).includes(date));
  if (plan) return phaseOf(plan);
  const allocated = PHASES.find(p =>
    assignedDates(allocations[p].startDate, allocations[p].allocatedDays).includes(date)
  );
  if (allocated) return allocated;
  const last = own.filter(l => l.date <= date).sort((a, b) => a.date.localeCompare(b.date)).pop();
  return last ? phaseOf(last) : "installation_commissioning";
}

// ── Allocations (set by admin, stored per project) ──────────────────────────
export function useSiteAllocations(projectName: string) {
  return useQuery<SiteAllocationResponse>({
    queryKey: ["/api/site-logs", projectName],
    queryFn: async () => {
      const res = await fetch(`/api/site-logs/${encodeURIComponent(projectName)}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Load failed (${res.status})`);
      return res.json();
    },
    enabled: !!projectName,
  });
}

// ── Styles ──────────────────────────────────────────────────────────────────
const BLINK_CSS = `
@keyframes site-day-blink {
  0%, 49%   { background-color: rgb(249 115 22); color: #fff; border-color: rgb(194 65 12); }
  50%, 100% { background-color: rgb(249 115 22 / 0.2); color: inherit; border-color: rgb(249 115 22); }
}
@keyframes site-dot-blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0.15; } }
.site-day-blink { background-color: rgb(249 115 22); color: #fff; border-color: rgb(194 65 12); animation: site-day-blink 1.2s infinite; }
.site-dot-blink { animation: site-dot-blink 1.2s infinite; }
@media (prefers-reduced-motion: reduce) { .site-day-blink, .site-dot-blink { animation: none; } }
`;

const DAY_CLASS: Record<DayState, string> = {
  neutral: "bg-muted/30 text-muted-foreground border-border",
  done: "bg-green-500/40 text-green-950 dark:text-green-100 border-green-600/60",
  partial: "bg-green-500/40 text-green-950 dark:text-green-100 border-green-600/60",
  pending: "site-day-blink",
  planned: "bg-orange-400/20 text-orange-900 dark:text-orange-200 border-orange-400/60",
};

// ── Small pieces (all top-level) ────────────────────────────────────────────
function Stat({ label, value, tone }: { label: string; value: number; tone?: "green" | "red" | "orange" }) {
  const toneCls =
    tone === "red" ? "text-red-600" : tone === "green" ? "text-green-600" : tone === "orange" ? "text-orange-600" : "";
  return (
    <div>
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className={`text-lg font-bold leading-tight ${toneCls}`}>{value}</p>
    </div>
  );
}

function LegendItem({ className, label }: { className: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`inline-block h-3 w-3 rounded border ${className}`} />
      {label}
    </span>
  );
}

// ── Allocation editor (admin only) ──────────────────────────────────────────
function AllocationEditor({
  projectName,
  phase,
  current,
  onSaved,
}: {
  projectName: string;
  phase: SitePhase;
  current: SitePhaseAllocation;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [startDate, setStartDate] = useState(current.startDate);
  const [days, setDays] = useState(current.allocatedDays ? String(current.allocatedDays) : "");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await apiRequest(
        "POST",
        `/api/site-logs/${encodeURIComponent(projectName)}/allocations`,
        { allocations: { [phase]: { startDate, allocatedDays: Number(days) || 0 } } },
        true
      );
      await queryClient.invalidateQueries({ queryKey: ["/api/site-logs", projectName] });
      toast({ title: `${PHASE_LABEL[phase]} allocation saved` });
      onSaved();
    } catch (e: any) {
      toast({ title: "Save failed", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed p-3">
      <div className="grid gap-1">
        <label className="text-xs text-muted-foreground">Start date</label>
        <Input type="date" className="h-8 w-40 text-xs" value={startDate} onChange={e => setStartDate(e.target.value)} />
      </div>
      <div className="grid gap-1">
        <label className="text-xs text-muted-foreground">Working days</label>
        <Input type="number" min={0} className="h-8 w-24 text-xs" value={days} onChange={e => setDays(e.target.value)} />
      </div>
      <Button size="sm" className="h-8" onClick={save} disabled={saving || !startDate}>
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

// ── Phase summary: allocated / spent / remaining / over ─────────────────────
function PhaseSummary({
  projectName,
  phase,
  logs,
  allocations,
  today,
  isAdmin,
}: {
  projectName: string;
  phase: SitePhase;
  logs: SiteLogLike[];
  allocations: SiteAllocations;
  today: string;
  isAdmin: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const alloc = allocations[phase];
  const s = sitePhaseStats(logs, allocations, phase, today);
  const dates = assignedDates(alloc.startDate, alloc.allocatedDays);

  return (
    <div className="grid content-start gap-2 rounded-lg border p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">{PHASE_LABEL[phase]}</p>
          <p className="text-[11px] text-muted-foreground">
            {dates.length > 0
              ? `${fmtSiteDate(dates[0])} to ${fmtSiteDate(dates[dates.length - 1])}`
              : alloc.startDate
              ? `Starts ${fmtSiteDate(alloc.startDate)}, no days allocated`
              : "No days allocated"}
          </p>
        </div>
        {isAdmin && (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setEditing(v => !v)}>
            {editing ? "Close" : "Set days"}
          </Button>
        )}
      </div>
      <div className="grid grid-cols-4 gap-2">
        <Stat label="Allocated" value={s.allocated} />
        <Stat label="Spent" value={s.spent} tone={s.spent > 0 ? "green" : undefined} />
        <Stat label="Remaining" value={s.remaining} />
        <Stat label="Over" value={s.over} tone={s.over > 0 ? "red" : undefined} />
      </div>
      {s.waiting > 0 && (
        <p className="text-xs font-medium text-orange-600 dark:text-orange-400">
          {s.waiting} day{s.waiting === 1 ? "" : "s"} waiting for an update
        </p>
      )}
      {editing && (
        <AllocationEditor projectName={projectName} phase={phase} current={alloc} onSaved={() => setEditing(false)} />
      )}
    </div>
  );
}

// ── Month grid ──────────────────────────────────────────────────────────────
function MonthGrid({
  month,
  days,
  today,
  onPickDate,
}: {
  month: string;
  days: Map<string, DayInfo>;
  today: string;
  onPickDate: (date: string) => void;
}) {
  const [y, m] = month.split("-").map(Number);
  const cells: (string | null)[] = [
    ...Array<null>(parseD(`${month}-01`).getUTCDay()).fill(null),
    ...Array.from({ length: new Date(Date.UTC(y, m, 0)).getUTCDate() }, (_, i) => `${month}-${pad(i + 1)}`),
  ];

  return (
    <div>
      <div className="grid grid-cols-7 gap-1 pb-1 text-center text-[11px] font-medium text-muted-foreground">
        {WEEK_LABELS.map(w => (
          <div key={w}>{w}</div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((d, i) => {
          if (!d) return <div key={`blank-${i}`} />;
          const info = days.get(d);
          const state: DayState = info?.state ?? "neutral";
          const waiting = info?.waitingFor.join(", ") ?? "";
          const title = [
            fmtSiteDate(d),
            info && info.doneBy.length > 0 ? `Task entered by ${info.doneBy.join(", ")}` : "",
            state === "pending" || state === "partial" ? `Task not entered yet by ${waiting}` : "",
            state === "planned" ? `Assigned to ${waiting}` : "",
            info?.extra ? "Beyond the allocated days" : "",
          ]
            .filter(Boolean)
            .join("\n");
          const caption =
            state === "pending"
              ? "Pending"
              : state === "planned"
              ? "Assigned"
              : (info?.phases ?? []).map(p => PHASE_SHORT[p]).join(", ");
          return (
            <button
              key={d}
              type="button"
              title={title}
              aria-label={title.replace(/\n/g, ". ")}
              data-state={state}
              data-date={d}
              onClick={() => onPickDate(d)}
              className={`relative flex h-14 min-w-0 flex-col items-center justify-center rounded-md border text-xs hover:ring-2 hover:ring-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${DAY_CLASS[state]} ${
                info?.extra ? "border-2 !border-red-500" : ""
              }`}
            >
              <span className={`font-semibold ${d === today ? "underline underline-offset-2" : ""}`}>
                {Number(d.slice(8))}
              </span>
              {caption && <span className="w-full px-0.5 text-center text-[9px] leading-tight sm:text-[10px]">{caption}</span>}
              {state === "partial" && (
                <span className="site-dot-blink absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-orange-500" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT: allocated days + monthly calendar
// ═══════════════════════════════════════════════════════════════════════════
export function SiteCalendarCard({
  projectName,
  logs,
  allocations,
  isAdmin,
  onPickDate,
}: {
  projectName: string;
  logs: SiteLogLike[];
  allocations: SiteAllocations;
  isAdmin: boolean;
  onPickDate: (date: string) => void;
}) {
  const today = localToday();
  const [view, setView] = useState<SitePhase | "all">("all");
  const [month, setMonth] = useState(today.slice(0, 7));

  const days = useMemo(
    () => computeSiteCalendar(logs, allocations, view, today),
    [logs, allocations, view, today]
  );

  const pendingDates = Array.from(days.entries())
    .filter(([, i]) => i.state === "pending" || i.state === "partial")
    .map(([d]) => d)
    .sort();
  const pendingElsewhere = pendingDates.filter(d => !d.startsWith(month));

  const [y, m] = month.split("-").map(Number);
  const shift = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    setMonth(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
  };

  return (
    <Card>
      <style>{BLINK_CSS}</style>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarDays className="h-5 w-5 text-primary" />
          Site Calendar
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Filled from the Daily Site Activity Log below. Click a date to log or update it.
        </p>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="grid gap-3 md:grid-cols-3">
          {PHASES.map(p => (
            <PhaseSummary
              key={p}
              projectName={projectName}
              phase={p}
              logs={logs}
              allocations={allocations}
              today={today}
              isAdmin={isAdmin}
            />
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Button variant="outline" size="icon" className="h-8 w-8" aria-label="Previous month" onClick={() => shift(-1)}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <p className="min-w-[130px] text-center text-sm font-semibold">
              {new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", {
                month: "long",
                year: "numeric",
                timeZone: "UTC",
              })}
            </p>
            <Button variant="outline" size="icon" className="h-8 w-8" aria-label="Next month" onClick={() => shift(1)}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
          <select
            aria-label="Phase shown in the calendar"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={view}
            onChange={e => setView(e.target.value as SitePhase | "all")}
          >
            <option value="all">All phases</option>
            {PHASES.map(p => (
              <option key={p} value={p}>
                {PHASE_LABEL[p]}
              </option>
            ))}
          </select>
        </div>

        {pendingElsewhere.length > 0 && (
          <button
            type="button"
            onClick={() => setMonth(pendingElsewhere[pendingElsewhere.length - 1].slice(0, 7))}
            className="justify-self-start text-left text-xs font-medium text-orange-600 underline underline-offset-2 dark:text-orange-400"
          >
            {pendingElsewhere.length} date{pendingElsewhere.length === 1 ? "" : "s"} in other months{" "}
            {pendingElsewhere.length === 1 ? "still needs" : "still need"} an update. Show
          </button>
        )}

        <MonthGrid month={month} days={days} today={today} onPickDate={onPickDate} />

        <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground">
          <LegendItem className={DAY_CLASS.done} label="Task entered" />
          <LegendItem className={DAY_CLASS.pending} label="Assigned, task not entered" />
          <LegendItem className={DAY_CLASS.planned} label="Assigned, still to come" />
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-orange-500" />
            Another engineer's update is pending
          </span>
          <LegendItem className="border-2 border-red-500 bg-green-500/40" label="Beyond allocated days" />
        </div>
      </CardContent>
    </Card>
  );
}
