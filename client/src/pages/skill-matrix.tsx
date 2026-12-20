import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { ThemeToggle } from "@/components/theme-toggle";
import { StarPerformerBanner } from "@/components/StarPerformerBanner";
import {
  ArrowLeft, Award, Star, TrendingUp, Users,
  CheckCircle2, Clock, AlertTriangle, Target,
  ChevronDown, ChevronUp, Copy, Check, FolderOpen, ClipboardList, Activity,
  CalendarClock, Wrench,
} from "lucide-react";

// ─── Commissioning delivery performance (from /api/commissioning-performance) ───
interface CommProjectRating {
  projectName: string;
  overall: number;
  level: string;
  forecastDate: string;
  internalTarget: string | null;
  customerTarget: string | null;
  internalVarianceDays: number | null;
  customerVarianceDays: number | null;
  stationProgress: number;
  checklistProgress: number;
  effectiveDays: number;
}
interface CommEngineerRating {
  name: string;
  overall: number;
  level: string;
  projectCount: number;
  atRiskCount: number;
  projects: CommProjectRating[];
}
interface CommPerformance {
  generatedAt: string;
  today: string;
  projects: any[];
  engineers: CommEngineerRating[];
}

const COMM_LEVEL_CLS: Record<string, string> = {
  Expert:     "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300",
  Proficient: "bg-blue-500/20 text-blue-700 dark:text-blue-300",
  Developing: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
  Learning:   "bg-gray-500/20 text-gray-700 dark:text-gray-300",
};

function fmtDate(d: string | null | undefined): string {
  if (!d) return "—";
  const x = new Date(d.length === 10 ? d + "T00:00:00" : d);
  if (isNaN(x.getTime())) return "—";
  return x.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function varianceText(v: number | null): { text: string; cls: string } {
  if (v === null) return { text: "no target set", cls: "text-muted-foreground" };
  if (v > 0) return { text: `${v} day${v === 1 ? "" : "s"} late`, cls: "text-red-600 dark:text-red-400" };
  if (v === 0) return { text: "on target", cls: "text-green-600 dark:text-green-400" };
  return { text: `${Math.abs(v)} day${Math.abs(v) === 1 ? "" : "s"} early`, cls: "text-green-600 dark:text-green-400" };
}

// ─── Commissioning section (top-level component) ───
function CommissioningPerformanceSection() {
  const [openName, setOpenName] = useState<string | null>(null);
  const { data, isLoading } = useQuery<CommPerformance>({
    queryKey: ["/api/commissioning-performance"],
  });

  if (isLoading) return <Skeleton className="h-40 w-full" />;

  const engineers = data?.engineers ?? [];

  return (
    <Card data-testid="card-commissioning-performance">
      <CardHeader>
        <div className="flex gap-3">
          <div className="w-1 rounded-full bg-indigo-500 shrink-0" />
          <div>
            <CardTitle className="flex items-center gap-2">
              <Wrench className="h-5 w-5" />Commissioning Delivery Performance
            </CardTitle>
            <CardDescription>
              Scored from the Project Commissioning tracker: forecast completion date vs the Internal and
              Customer target dates set in Project Tracker → Edit Assignment, plus station and checklist
              progress. Internal 30% · Customer 30% · Stations 25% · Checklist 15%.
              This is separate from the weekly attendance/task score above.
            </CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {engineers.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted-foreground">
            <CalendarClock className="mx-auto mb-2 h-8 w-8 opacity-40" />
            <p>No commissioning data yet.</p>
            <p className="mt-1">
              Track a project on the{" "}
              <Link href="/project-commissioning" className="text-primary underline">
                Project Commissioning
              </Link>{" "}
              page and make sure engineers are assigned to it in the Project Tracker.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {engineers.map(e => {
              const isOpen = openName === e.name;
              return (
                <div key={e.name} className="overflow-hidden rounded-lg bg-muted/40">
                  <button
                    type="button"
                    onClick={() => setOpenName(isOpen ? null : e.name)}
                    className="flex w-full items-center justify-between p-3 text-left transition-colors hover:bg-muted/70"
                    data-testid={`button-comm-expand-${e.name}`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-500/20 text-xs font-medium">
                        {e.name.split(/\s+/).map(p => p[0]).join("").slice(0, 2).toUpperCase()}
                      </div>
                      <span className="font-medium">{e.name}</span>
                      <Badge variant="outline" className="text-xs font-normal">
                        {e.projectCount} project{e.projectCount === 1 ? "" : "s"}
                      </Badge>
                      {e.atRiskCount > 0 && (
                        <Badge className="bg-red-500/20 text-xs text-red-700 dark:text-red-300">
                          <AlertTriangle className="mr-1 h-3 w-3" />{e.atRiskCount} at risk
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge className={COMM_LEVEL_CLS[e.level] ?? COMM_LEVEL_CLS.Learning}>
                        {e.overall}% · {e.level}
                      </Badge>
                      {isOpen
                        ? <ChevronUp className="h-4 w-4 text-muted-foreground" />
                        : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
                    </div>
                  </button>

                  {isOpen && (
                    <div className="space-y-3 border-t px-4 pb-4 pt-4">
                      {e.projects.map(p => {
                        const iv = varianceText(p.internalVarianceDays);
                        const cv = varianceText(p.customerVarianceDays);
                        return (
                          <div key={p.projectName} className="rounded-md bg-background/60 p-3">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                              <p className="text-sm font-semibold">{p.projectName}</p>
                              <Badge className={COMM_LEVEL_CLS[p.level] ?? COMM_LEVEL_CLS.Learning}>
                                {p.overall}%
                              </Badge>
                            </div>
                            <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                              <div>
                                <p className="text-muted-foreground">Forecast</p>
                                <p className="font-medium">{fmtDate(p.forecastDate)}</p>
                                <p className="text-muted-foreground">{p.effectiveDays} working days</p>
                              </div>
                              <div>
                                <p className="text-muted-foreground">Internal Target</p>
                                <p className="font-medium">{fmtDate(p.internalTarget)}</p>
                                <p className={iv.cls}>{iv.text}</p>
                              </div>
                              <div>
                                <p className="text-muted-foreground">Customer Target</p>
                                <p className="font-medium">{fmtDate(p.customerTarget)}</p>
                                <p className={cv.cls}>{cv.text}</p>
                              </div>
                              <div>
                                <p className="text-muted-foreground">Progress</p>
                                <p className="font-medium">{p.stationProgress}% stations</p>
                                <p className="text-muted-foreground">{p.checklistProgress}% checklist</p>
                              </div>
                            </div>
                            <Progress value={p.overall} className="mt-2 h-1.5" />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Site Days, Shopfloor Days, Cost & Engineer Ratings ───────────────────────
// Data from /api/site-days (analysis) and /api/site-attendance/:date (tick sheet).
// Site days come only from real selections: the Daily Report's "At Site + Project" cells and the Yes/No ticks below.
// Ticks are admin-only (apiRequest(..., true)); everyone else sees read-only values.
interface SiteEngineerRow {
  name: string; siteDays: number; shopfloorDays: number; totalDays: number;
  siteCost: number;
  weeks: number; tasksAssigned: number; tasksCompleted: number;
  completionPct: number | null; reportingPct: number | null; overall: number | null;
  rating: string; recentOverall: number | null; logDays: number; closedLogDays: number;
}
interface SiteProjectRow { projectName: string; siteDays: number; cost: number; engineers: Array<{ name: string; days: number }>; }
interface SiteRemainingRow {
  projectName: string; stage: string; remainingShare: number; crew: number; crewBasis: string; spentDays: number;
  remainingDays: number; calendarDays: number; cost: number; basis: string;
}
interface SiteAnalysis {
  today: string; ratePerDay: number; benchmarkDays: number; benchmarkIsManual: boolean; autoBenchmarkDays: number; benchmarkProjects: number; since: string | null;
  workingDates: number; avgOnShopfloor: number; avgOnSite: number; siteDates: number; shopDates: number;
  totals: {
    siteDays: number; shopfloorDays: number; siteCost: number; remainingDays: number;
    remainingCost: number; overallDays: number; overallCost: number;
    fromReport: number; fromTicks: number; unassignedSiteDays: number;
  };
  engineers: SiteEngineerRow[]; projects: SiteProjectRow[]; remaining: SiteRemainingRow[];
}
interface TickRow {
  name: string; projects: string[]; hasLog: boolean; onSite: boolean | null; project: string;
  report: "site" | "shop" | "other" | null; reportProject: string;
}
interface TickSheet { date: string; engineers: TickRow[]; }

const SITE_RATING_CLS: Record<string, string> = {
  "Excellent":         "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300",
  "Good":              "bg-blue-500/20 text-blue-700 dark:text-blue-300",
  "Needs attention":   "bg-amber-500/20 text-amber-700 dark:text-amber-300",
  "At risk":           "bg-red-500/20 text-red-700 dark:text-red-300",
  "Insufficient data": "bg-gray-500/20 text-gray-700 dark:text-gray-300",
  "No tasks":          "bg-gray-500/20 text-gray-700 dark:text-gray-300",
};

function inr(n: number): string {
  return "₹" + Math.round(n).toLocaleString("en-IN");
}
function todayISO(): string {
  // IST calendar date, independent of the device's own time zone
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}
function currentUserIsAdmin(): boolean {
  try {
    const u = JSON.parse(localStorage.getItem("currentEngineer") ?? "null");
    return !!u && (u.role === "admin" || String(u.username ?? "").toLowerCase() === "admin");
  } catch { return false; }
}

function SiteStatTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg bg-muted/40 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-semibold">{value}</p>
      {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
    </div>
  );
}

// Daily Yes/No tick sheet — top-level component so inputs keep focus.
function SiteTickSheet({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const [date, setDate] = useState<string>(todayISO());
  const [busy, setBusy] = useState<string | null>(null);
  const url = `/api/site-attendance/${date}`;
  const { data, isLoading } = useQuery<TickSheet>({ queryKey: [url] });

  async function save(engineer: string, onSite: boolean | null, project?: string) {
    setBusy(engineer);
    try {
      await apiRequest("POST", "/api/site-attendance", { engineer, date, onSite, project: project ?? "" }, true);
      await queryClient.invalidateQueries({ queryKey: [url] });
      await queryClient.invalidateQueries({ queryKey: ["/api/site-days"] });
    } catch (e: any) {
      toast({ title: "Could not save", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setBusy(null); }
  }

  const rows = data?.engineers ?? [];
  return (
    <div className="space-y-3" data-testid="site-tick-sheet">
      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm font-medium" htmlFor="site-tick-date">Date</label>
        <input
          id="site-tick-date" type="date" value={date} max={todayISO()}
          onChange={e => e.target.value && setDate(e.target.value)}
          className="h-9 rounded-md border bg-background px-2 text-sm"
          data-testid="input-site-date"
        />
        {!canEdit && <span className="text-xs text-muted-foreground">View only — admin login needed to tick.</span>}
      </div>
      {isLoading ? <Skeleton className="h-32 w-full" /> : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Engineer</TableHead>
                <TableHead>At site?</TableHead>
                <TableHead>Project (if at site)</TableHead>
                <TableHead>Activity logged</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(r => (
                <TableRow key={r.name}>
                  <TableCell className="font-medium whitespace-nowrap">{r.name}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button" size="sm" disabled={!canEdit || busy === r.name}
                        variant={r.onSite === true ? "default" : "outline"}
                        onClick={() => save(r.name, r.onSite === true ? null : true, r.project)}
                        data-testid={`button-site-yes-${r.name}`}
                      >
                        <Check className="mr-1 h-3 w-3" />Yes
                      </Button>
                      <Button
                        type="button" size="sm" disabled={!canEdit || busy === r.name}
                        variant={r.onSite === false ? "secondary" : "outline"}
                        onClick={() => save(r.name, r.onSite === false ? null : false)}
                        data-testid={`button-site-no-${r.name}`}
                      >
                        No
                      </Button>
                      {r.onSite === null && (
                        <span className="ml-1 text-xs text-muted-foreground">
                          {r.report === "site" ? `Daily Report: at site${r.reportProject ? " · " + r.reportProject : " (no project)"}`
                            : r.report === "shop" ? "Daily Report: shopfloor"
                            : r.report === "other" ? "Daily Report: leave / other"
                            : "not marked"}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <select
                      value={r.project}
                      disabled={!canEdit || r.onSite !== true || busy === r.name}
                      onChange={e => save(r.name, true, e.target.value)}
                      className="h-8 max-w-[260px] rounded-md border bg-background px-2 text-xs disabled:opacity-50"
                      data-testid={`select-site-project-${r.name}`}
                    >
                      <option value="">— choose project —</option>
                      {r.project && !r.projects.includes(r.project) && <option value={r.project}>{r.project}</option>}
                      {r.projects.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </TableCell>
                  <TableCell>
                    {r.hasLog
                      ? <Badge className="bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">Logged</Badge>
                      : <span className="text-xs text-muted-foreground">—</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        <b>Yes</b> + project = counted as a site day on that project. <b>No</b> = counted as a shopfloor day.
        Click the active button again to clear the mark. Unmarked days follow what the Daily Report page says for that date.
      </p>
    </div>
  );
}

function SiteDaysCostSection() {
  const { toast } = useToast();
  const canEdit = currentUserIsAdmin();
  const { data, isLoading, isError } = useQuery<SiteAnalysis>({ queryKey: ["/api/site-days"] });
  const [rateDraft, setRateDraft] = useState<string>("");
  const [benchDraft, setBenchDraft] = useState<string>("");
  const [showTick, setShowTick] = useState(true);

  if (isLoading) return <Skeleton className="h-64 w-full" />;
  if (isError || !data) {
    return (
      <Card data-testid="card-site-days">
        <CardHeader><CardTitle>Site Days, Cost &amp; Engineer Ratings</CardTitle></CardHeader>
        <CardContent><p className="text-sm text-muted-foreground">Could not load site-day data. Try again in a moment.</p></CardContent>
      </Card>
    );
  }

  const t = data.totals;
  const share = (n: number) => (t.siteDays + t.shopfloorDays > 0 ? Math.round((n / (t.siteDays + t.shopfloorDays)) * 100) : 0);

  async function saveRate() {
    const v = Number(rateDraft);
    if (!Number.isFinite(v) || v <= 0) { toast({ title: "Enter a rate above 0", variant: "destructive" }); return; }
    try {
      await apiRequest("POST", "/api/site-days/rate", { ratePerDay: v }, true);
      setRateDraft("");
      await queryClient.invalidateQueries({ queryKey: ["/api/site-days"] });
      toast({ title: "Saved", description: `Cost per site day is now ${inr(v)}.` });
    } catch (e: any) {
      toast({ title: "Could not save rate", description: String(e?.message ?? e), variant: "destructive" });
    }
  }

  async function saveBenchmark(value: number | null) {
    if (value !== null && (!Number.isFinite(value) || value <= 0)) { toast({ title: "Enter days above 0", variant: "destructive" }); return; }
    try {
      await apiRequest("POST", "/api/site-days/benchmark", { benchmarkDays: value }, true);
      setBenchDraft("");
      await queryClient.invalidateQueries({ queryKey: ["/api/site-days"] });
      toast({ title: "Saved", description: value === null ? "Benchmark is automatic again." : `Benchmark is now ${value} site days per project.` });
    } catch (e: any) {
      toast({ title: "Could not save benchmark", description: String(e?.message ?? e), variant: "destructive" });
    }
  }

  return (
    <Card data-testid="card-site-days">
      <CardHeader>
        <div className="flex gap-3">
          <div className="w-1 shrink-0 rounded-full bg-orange-500" />
          <div>
            <CardTitle className="flex items-center gap-2">
              <CalendarClock className="h-5 w-5" />Site Days, Cost &amp; Engineer Ratings
            </CardTitle>
            <CardDescription>
              Counted from {data.since}. Each figure is engineer-days: one engineer on one calendar date counts once, however many
              projects or sites they touched (5 engineers on the same date = 5). Shopfloor days = dates with a daily activity log that
              were not at site or on leave. Site days = dates marked At Site with a project (Daily Report, or the Yes/No ticks below,
              which win for that date). Cost = site days × {inr(data.ratePerDay)} per day. Still to go = benchmark days × work left at each project's stage, with the crew
              taken from who is marked At Site on it. Rating = task completion (⅔) + reporting discipline (⅓).
            </CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Totals */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <SiteStatTile label="Days at shopfloor" value={String(t.shopfloorDays)} sub={`engineer-days · ≈ ${data.avgOnShopfloor} engineers per day over ${data.shopDates} dates`} />
          <SiteStatTile label="Days at site" value={String(t.siteDays)} sub={`engineer-days · ${share(t.siteDays)}% of counted · ${t.fromReport} Daily Report, ${t.fromTicks} ticks`} />
          <SiteStatTile label="Site cost so far" value={inr(t.siteCost)} sub={`${t.siteDays} days × ${inr(data.ratePerDay)}`} />
          <SiteStatTile label="Still to go at site" value={`${t.remainingDays} eng-days`} sub={`≈ ${inr(t.remainingCost)}`} />
        </div>
        <div className="rounded-lg border bg-muted/30 p-3 text-sm">
          <b>Overall cost to finish all active projects: {inr(t.overallCost)}</b>{" "}
          <span className="text-muted-foreground">({t.overallDays} site engineer-days: {t.siteDays} spent + {t.remainingDays} remaining)</span>
        </div>
        {t.unassignedSiteDays > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            {t.unassignedSiteDays} at-site day{t.unassignedSiteDays === 1 ? "" : "s"} have no project chosen (older Daily Report entries).
            They are counted in the cost, but open the Daily Report and pick the project so they show under it.
          </div>
        )}

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-sm font-medium" htmlFor="site-rate">Cost per site day (₹)</label>
            <input
              id="site-rate" type="number" min={1} placeholder={String(data.ratePerDay)}
              value={rateDraft} onChange={e => setRateDraft(e.target.value)}
              className="h-9 w-32 rounded-md border bg-background px-2 text-sm"
              data-testid="input-site-rate"
            />
            <Button type="button" size="sm" onClick={saveRate} data-testid="button-save-site-rate">Save rate</Button>
            <span className="mx-2 hidden h-6 w-px bg-border md:inline-block" />
            <label className="text-sm font-medium" htmlFor="site-bench">Site days per project</label>
            <input
              id="site-bench" type="number" min={1} step="0.5" placeholder={String(data.benchmarkDays)}
              value={benchDraft} onChange={e => setBenchDraft(e.target.value)}
              className="h-9 w-24 rounded-md border bg-background px-2 text-sm"
              data-testid="input-site-benchmark"
            />
            <Button type="button" size="sm" onClick={() => saveBenchmark(Number(benchDraft))} data-testid="button-save-site-benchmark">Save</Button>
            {data.benchmarkIsManual && (
              <Button type="button" size="sm" variant="outline" onClick={() => saveBenchmark(null)} data-testid="button-auto-site-benchmark">
                Use automatic ({data.autoBenchmarkDays})
              </Button>
            )}
          </div>
        )}

        {/* Tick sheet */}
        <div>
          <button
            type="button" onClick={() => setShowTick(s => !s)}
            className="mb-3 flex items-center gap-2 text-sm font-semibold"
            data-testid="button-toggle-tick-sheet"
          >
            {showTick ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            Mark who is at site (Yes / No)
          </button>
          {showTick && <SiteTickSheet canEdit={canEdit} />}
        </div>

        {/* Engineers */}
        <div>
          <p className="mb-2 text-sm font-semibold">Engineers — shopfloor vs site days, cost and rating</p>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Engineer</TableHead>
                  <TableHead className="text-right">Shopfloor days</TableHead>
                  <TableHead className="text-right">Site days</TableHead>
                  <TableHead className="text-right">Site cost</TableHead>
                  <TableHead className="text-right">Tasks done</TableHead>
                  <TableHead className="text-right">Reporting</TableHead>
                  <TableHead className="text-right">Score</TableHead>
                  <TableHead>Rating</TableHead>
                  <TableHead className="text-right">Last 8 wks</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.engineers.map(e => (
                  <TableRow key={e.name}>
                    <TableCell className="font-medium whitespace-nowrap">{e.name}</TableCell>
                    <TableCell className="text-right">{e.shopfloorDays}</TableCell>
                    <TableCell className="text-right">{e.siteDays}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">{inr(e.siteCost)}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {e.tasksAssigned ? `${e.tasksCompleted}/${e.tasksAssigned} (${e.completionPct}%)` : "—"}
                    </TableCell>
                    <TableCell className="text-right">{e.reportingPct !== null ? `${e.reportingPct}%` : "—"}</TableCell>
                    <TableCell className="text-right font-medium">{e.overall !== null ? e.overall : "—"}</TableCell>
                    <TableCell><Badge className={SITE_RATING_CLS[e.rating] ?? SITE_RATING_CLS["No tasks"]}>{e.rating}</Badge></TableCell>
                    <TableCell className="text-right">{e.recentOverall !== null ? e.recentOverall : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Excellent 85+ · Good 75–84 · Needs attention 60–74 · At risk below 60. Engineers with fewer than 10 tasks show
            "Insufficient data". Daily logs record planned work far more than finished work
            ({data.engineers.reduce((s, e) => s + e.closedLogDays, 0)} days with completed work logged against{" "}
            {data.engineers.reduce((s, e) => s + e.logDays, 0)} days with any log), so task completion comes from the weekly task status.
          </p>
        </div>

        {/* Projects: spent */}
        <div>
          <p className="mb-2 text-sm font-semibold">Site days spent by project</p>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Project</TableHead>
                  <TableHead className="text-right">Engineer-days</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead>By engineer</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.projects.map(p => (
                  <TableRow key={p.projectName}>
                    <TableCell className="font-medium">{p.projectName}</TableCell>
                    <TableCell className="text-right">{p.siteDays}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">{inr(p.cost)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{p.engineers.map(x => `${x.name} ${x.days}`).join(" · ")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>

        {/* Projects: remaining */}
        <div>
          <p className="mb-2 text-sm font-semibold">Site days still required by project</p>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Project</TableHead>
                  <TableHead>Stage</TableHead>
                  <TableHead className="text-right">Spent</TableHead>
                  <TableHead className="text-right">Work left</TableHead>
                  <TableHead className="text-right">Engineer-days</TableHead>
                  <TableHead className="text-right">Calendar days</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.remaining.length === 0 ? (
                  <TableRow><TableCell colSpan={7} className="text-center text-sm text-muted-foreground">No active projects waiting for site work.</TableCell></TableRow>
                ) : data.remaining.map(p => (
                  <TableRow key={p.projectName}>
                    <TableCell className="font-medium">{p.projectName}</TableCell>
                    <TableCell className="whitespace-nowrap">{p.stage}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">{p.spentDays} d</TableCell>
                    <TableCell className="text-right">{p.remainingShare}%</TableCell>
                    <TableCell className="text-right">{p.remainingDays}</TableCell>
                    <TableCell className="text-right whitespace-nowrap" title={`Crew = ${p.crewBasis}`}>{p.calendarDays} (crew {p.crew})</TableCell>
                    <TableCell className="text-right whitespace-nowrap">{inr(p.cost)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Estimate = {data.benchmarkDays} engineer-days ({data.benchmarkIsManual ? "set manually" : `automatic: median of ${data.benchmarkProjects} completed projects, 34 if fewer than 3`}) × share of site work still left at the project's
            current stage. Where the commissioning tracker has the project, its station progress is used instead of the stage.
            Projects not yet started are not included. Spent = At Site days already marked on the project. Crew = engineers marked At Site
            on it in the last 14 days (otherwise the engineers active on it).
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

interface EngineerSkill { id: string; name: string; initials: string; }
interface EngineerTask {
  engineerName: string; planned: number; completed: number; inProgress: number;
  targetTasks?: Array<{ id: string; text: string; status?: string }>;
  customActivities?: Array<{ id: string; text: string }>;
}
interface WeeklyAssignment {
  id: string; engineerName: string; projectName: string; currentStatus: string;
  resourceLockedFrom?: string; resourceLockedTill?: string;
}

// ─── Per-engineer status overrides (Project Tracker → engineer tab) ───
// Lets one engineer's own progress on a shared project be marked
// independently of the project-level currentStatus above. Fetched from
// /api/project-engineer-status. Purely additive — projects/engineers with
// no override behave exactly as before.
interface EngineerStatusEntry { displayName: string; currentStatus: string; }
interface EngineerStatusProject { projectName: string; engineers: Record<string, EngineerStatusEntry>; }
type EngineerStatusMap = Record<string, EngineerStatusProject>;

// ─── Name matching (handles "Santosh N, Harsha" combined records and "(Company)" suffixes) ───
function norm(s: string): string {
  return s.trim().replace(/\s*\([^)]*\)\s*/g, "").trim().toLowerCase();
}
function namesMatch(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (nb.startsWith(na) || na.startsWith(nb)) return true;
  return na.split(/\s+/)[0] === nb.split(/\s+/)[0];
}
function assignmentIncludesEngineer(assignmentEngineerField: string, engineerName: string): boolean {
  return assignmentEngineerField
    .split(",")
    .map(n => n.trim())
    .filter(Boolean)
    .some(n => namesMatch(n, engineerName));
}
// Look up this engineer's individual override for a given project, if any —
// tries an exact normalized-name key first, falls back to fuzzy matching.
function findEngineerOverride(map: EngineerStatusMap, projectName: string, engineerName: string): EngineerStatusEntry | undefined {
  const proj = map[projectName.trim().toLowerCase()];
  if (!proj) return undefined;
  const direct = proj.engineers[norm(engineerName)];
  if (direct) return direct;
  return Object.values(proj.engineers).find(e => namesMatch(e.displayName, engineerName));
}

// ─── Phase order + wind-down phases ───────────────────────────────────────
// Mirrors the STATUS_GROUPS taxonomy on the Project Tracker page. Used to
// find how far along a project an engineer has reached, so late-stage
// phases (S.A.T, Dispatch, Documentation, Equipment Handover — where the
// bulk of the engineering work is already done and remaining effort is
// light) don't get counted as full concurrent workload the same way an
// early/mid-stage phase does. Without this, an engineer wrapping up two
// projects in Handover looks identical to one actively juggling two
// projects still in Assembly or F.A.T.
const STATUS_ORDER = [
  "not_started", "on_hold", "blocked", "in_progress",
  "design_stage", "electrical_design", "procurement_stage", "waiting_for_materials",
  "mechanical_assembly", "electrical_assembly",
  "plc_power_up", "io_check", "trials_stage", "fat",
  "installation_pending", "installation_in_progress", "installation_completed", "sat",
  "dispatch_stage", "documentation", "equipment_handover", "completed",
];
const WIND_DOWN_STATUSES = new Set(["sat", "dispatch_stage", "documentation", "equipment_handover"]);
function statusRank(s: string): number {
  const i = STATUS_ORDER.indexOf(s);
  return i === -1 ? 0 : i;
}
function mostAdvancedStatus(statuses: string[]): string {
  return statuses.reduce((best, s) => (statusRank(s) > statusRank(best) ? s : best), statuses[0] ?? "not_started");
}

// ─── Performance level ───
function getPerformanceLevel(efficiency: number): { label: string; color: string; icon: typeof Star } {
  if (efficiency >= 90) return { label: "Expert",      color: "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300", icon: Award       };
  if (efficiency >= 75) return { label: "Proficient",  color: "bg-blue-500/20 text-blue-700 dark:text-blue-300",         icon: Star        };
  if (efficiency >= 50) return { label: "Developing",  color: "bg-amber-500/20 text-amber-700 dark:text-amber-300",      icon: TrendingUp  };
  return                       { label: "Learning",    color: "bg-gray-500/20 text-gray-700 dark:text-gray-300",         icon: Clock       };
}

function calculateEfficiency(completed: number, total: number): number {
  if (total === 0) return 0;
  return Math.round((completed / total) * 100);
}

// ─── Stats shape used by diagnosis + justification ───
interface EngineerStats {
  id: string;
  name: string;
  initials: string;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  targetTasksCount: number;
  activitiesCount: number;
  totalProjects: number;
  completedProjects: number;
  activeProjectNames: string[];
  heavyLoadProjectNames: string[];
  windDownProjectNames: string[];
  taskEfficiency: number;
  projectEfficiency: number;
  overallEfficiency: number;
  performance: { label: string; color: string; icon: typeof Star };
}

interface Diagnosis {
  label: string;
  color: string;
  detail: string;
  recommendation: string;
}

// ─── Automatic diagnosis: WHY is this engineer below threshold? ───
function getDiagnosis(e: EngineerStats): Diagnosis {
  // Only projects still in early/mid-stage phases count toward "over-allocated" —
  // projects an engineer has already reached S.A.T/Dispatch/Documentation/Handover
  // on are wrapping up and shouldn't inflate the concurrent-load signal.
  const heavyLoadProjects = e.heavyLoadProjectNames.length;

  // Present and producing activity, but assigned across multiple genuinely
  // active (non-wind-down) projects → capacity problem
  if (heavyLoadProjects >= 2 && e.taskEfficiency < 50) {
    return {
      label: "Over-allocated",
      color: "bg-red-500/20 text-red-700 dark:text-red-300",
      detail: `Assigned to ${heavyLoadProjects} concurrent active projects still in early/mid-stage phases${e.windDownProjectNames.length > 0 ? ` (plus ${e.windDownProjectNames.length} more that are wrapping up in S.A.T/Dispatch/Documentation/Handover and counted as light load)` : ""}. Task completion has collapsed because the assigned load exceeds one engineer's completable capacity — not because of absence or inactivity.`,
      recommendation: "Add capacity: recruit or engage an outsourced engineer to absorb part of the concurrent project scope, or rebalance assignments across the team.",
    };
  }

  // Zero completions AND zero logged activity → cannot verify any output
  if (e.completedTasks === 0 && e.activitiesCount === 0) {
    return {
      label: "No logged output",
      color: "bg-gray-500/20 text-gray-700 dark:text-gray-300",
      detail: "No completed tasks and no activity log entries recorded. Either work is not happening, or it is happening but not being logged — this must be verified before drawing conclusions.",
      recommendation: "Verify daily logging discipline first. If work is genuinely stalled, arrange a skills review or pair with a senior engineer.",
    };
  }

  // Logging activity daily but tasks are not reaching "completed" → blockers
  if (e.activitiesCount > 0 && e.taskEfficiency < 50) {
    return {
      label: "Tasks not closing",
      color: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
      detail: `${e.activitiesCount} activity log entries show daily work is happening, but assigned tasks are not reaching completion — likely blockers (materials, site access, dependencies) or task scope too large.`,
      recommendation: "Review the engineer's notice-board blockers. If the blockage is scope-related, consider short-term outsourced support for the blocked portion.",
    };
  }

  return {
    label: "Below target",
    color: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
    detail: "Overall completion rate is below the 50% support threshold without a single dominant cause.",
    recommendation: "Monitor for another week and coach on task completion. Escalate to a capacity request only if the pattern persists.",
  };
}

// ─── HR-ready justification text (copied to clipboard) ───
function buildJustification(e: EngineerStats, diagnosis: Diagnosis): string {
  const projectList = e.activeProjectNames.length > 0
    ? e.activeProjectNames.join("; ")
    : "no active projects";
  const today = new Date().toISOString().split("T")[0];
  return (
    `SUPPORT JUSTIFICATION — ${e.name} (as of ${today})\n` +
    `Overall completion rate: ${e.overallEfficiency}% (below the 50% support threshold).\n` +
    `Daily tasks: ${e.completedTasks} of ${e.totalTasks} completed (${e.taskEfficiency}%), ${e.inProgressTasks} in progress, ${e.targetTasksCount} target tasks set today.\n` +
    `Projects: ${e.completedProjects} of ${e.totalProjects} assignments completed; currently active on ${e.activeProjectNames.length} project(s): ${projectList} — of which ${e.heavyLoadProjectNames.length} are still early/mid-stage and ${e.windDownProjectNames.length} are wrapping up (S.A.T/Dispatch/Documentation/Handover).\n` +
    `Activity log entries: ${e.activitiesCount}.\n` +
    `Diagnosis: ${diagnosis.label} — ${diagnosis.detail}\n` +
    `Recommendation: ${diagnosis.recommendation}`
  );
}

export default function SkillMatrix() {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const { data: engineerConfig = [], isLoading: configLoading } = useQuery<EngineerSkill[]>({
    queryKey: ["/api/engineer-daily-tasks-config"],
  });
  const { data: engineerTasks = [], isLoading: tasksLoading } = useQuery<EngineerTask[]>({
    queryKey: ["/api/engineer-daily-tasks"],
  });
  const { data: assignments = [], isLoading: assignmentsLoading } = useQuery<WeeklyAssignment[]>({
    queryKey: ["/api/weekly-assignments"],
  });
  const { data: engineerStatusMap = {} } = useQuery<EngineerStatusMap>({
    queryKey: ["/api/project-engineer-status"],
  });

  const isLoading = configLoading || tasksLoading || assignmentsLoading;

  const engineerStats: EngineerStats[] = engineerConfig.map(engineer => {
    const tasks = engineerTasks.find(t => namesMatch(t.engineerName, engineer.name));
    // Comma-split + fuzzy match so combined records like "Santosh N, Harsha" count for each engineer
    const engineerAssignments = assignments.filter(a =>
      assignmentIncludesEngineer(a.engineerName, engineer.name)
    );
    const totalTasks       = tasks?.planned || 0;
    const completedTasks   = tasks?.completed || 0;
    const inProgressTasks  = tasks?.inProgress || 0;
    const targetTasksCount = tasks?.targetTasks?.length || 0;
    const activitiesCount  = tasks?.customActivities?.length || 0;

    // Projects this engineer has individually marked "completed" on their own
    // tab in Project Tracker — independent of the shared project-level
    // currentStatus on the assignment record(s) themselves.
    const individuallyCompletedProjects = new Set(
      engineerAssignments
        .map(a => a.projectName.trim())
        .filter(name => findEngineerOverride(engineerStatusMap, name, engineer.name)?.currentStatus === "completed")
        .map(name => norm(name))
    );

    const completedAssignments = engineerAssignments.filter(a =>
      a.currentStatus === "completed" || individuallyCompletedProjects.has(norm(a.projectName))
    ).length;
    const totalAssignments     = engineerAssignments.length;

    // Active (non-completed) project names — deduplicated — the core of the HR capacity argument.
    // A project the engineer has individually marked complete no longer counts as active load
    // for them, even if the shared project-level status is still open for the rest of the team.
    const activeProjectNames = Array.from(new Set(
      engineerAssignments
        .filter(a => a.currentStatus !== "completed" && !individuallyCompletedProjects.has(norm(a.projectName)))
        .map(a => a.projectName.trim())
        .filter(Boolean)
    ));

    // For each active project, find the furthest phase this engineer has
    // reached on it (across all their weekly assignment records), then split
    // into "heavy load" (still early/mid-stage — real concurrent work) vs
    // "wind-down" (S.A.T/Dispatch/Documentation/Handover — largely done,
    // light remaining effort). This is what keeps the over-allocation
    // diagnosis from firing just because an engineer is listed on several
    // projects that are actually close to finished.
    const statusesByProject = new Map<string, string[]>();
    engineerAssignments.forEach(a => {
      const key = a.projectName.trim();
      if (!statusesByProject.has(key)) statusesByProject.set(key, []);
      // Use this engineer's own override before selecting the furthest phase
      // across weekly snapshots, preventing a stale shared phase from inflating load.
      const effectiveStatus = findEngineerOverride(engineerStatusMap, key, engineer.name)?.currentStatus || a.currentStatus;
      statusesByProject.get(key)!.push(effectiveStatus);
    });
    const heavyLoadProjectNames = activeProjectNames.filter(name =>
      !WIND_DOWN_STATUSES.has(mostAdvancedStatus(statusesByProject.get(name) ?? []))
    );
    const windDownProjectNames = activeProjectNames.filter(name =>
      WIND_DOWN_STATUSES.has(mostAdvancedStatus(statusesByProject.get(name) ?? []))
    );

    const taskEfficiency    = calculateEfficiency(completedTasks, totalTasks);
    const projectEfficiency = calculateEfficiency(completedAssignments, totalAssignments);
    const overallEfficiency = totalTasks + totalAssignments > 0
      ? Math.round(((completedTasks + completedAssignments) / (totalTasks + totalAssignments)) * 100)
      : 0;

    return {
      id: engineer.id,
      name: engineer.name,
      initials: engineer.initials,
      totalTasks, completedTasks, inProgressTasks, targetTasksCount, activitiesCount,
      totalProjects: totalAssignments, completedProjects: completedAssignments,
      activeProjectNames, heavyLoadProjectNames, windDownProjectNames,
      taskEfficiency, projectEfficiency, overallEfficiency,
      performance: getPerformanceLevel(overallEfficiency),
    };
  });

  const needsAttention = engineerStats.filter(e =>
    e.overallEfficiency < 50 && (e.totalTasks > 0 || e.totalProjects > 0)
  );

  const handleCopyJustification = async (engineer: EngineerStats, diagnosis: Diagnosis) => {
    const text = buildJustification(engineer, diagnosis);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(engineer.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // Clipboard API can fail on http or older mobile browsers — fallback
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setCopiedId(engineer.id);
      setTimeout(() => setCopiedId(null), 2000);
    }
  };

  return (
    <div className="min-h-screen bg-background" data-testid="page-skill-matrix">
      <header className="sticky top-0 z-50 h-16 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-4 px-4 md:px-6">
          <div className="flex items-center gap-4">
            <Link href="/">
              <Button variant="ghost" size="icon"><ArrowLeft className="h-5 w-5"/></Button>
            </Link>
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <Award className="h-5 w-5"/>
              </div>
              <span className="hidden font-semibold text-lg sm:inline-block">Skill Matrix & Performance</span>
            </div>
          </div>
          <ThemeToggle/>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-8 px-4 py-8 md:px-6">
        <div className="space-y-2">
          <h1 className="text-3xl font-bold tracking-tight">Team Skill Matrix</h1>
          <p className="text-muted-foreground">
            Real-time performance based on attendance, task completion, project activity logs
            and commissioning delivery against target dates.
          </p>
        </div>

        {/* ── STAR PERFORMER BANNER — replaces old 4 summary cards ── */}
        <StarPerformerBanner />

        {/* ── Performance legend ── */}
        {!isLoading && (
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg flex items-center gap-2">
                <Target className="h-5 w-5"/>Understanding Performance Levels
              </CardTitle>
              <CardDescription>
                Task Rate on this page = (completed tasks + completed projects) ÷ (assigned tasks + projects).
                Projects an engineer has individually marked complete on their own tab in Project Tracker count
                as completed here even if the shared project-level status is still open for the rest of the team.
                Active projects in S.A.T, Dispatch, Documentation or Equipment Handover are treated as
                "wrapping up" rather than full concurrent load when diagnosing over-allocation.
                The weekly weighted score (Attendance 40% + Task Completion 40% + Activity Log 20%) is shown in the Star Performer banner above.
                Commissioning Delivery (below) is scored separately against Internal and Customer target dates.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex flex-wrap gap-4">
                <div className="flex items-center gap-2">
                  <Badge className="bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                    <Award className="h-3 w-3 mr-1"/>Expert (90%+)
                  </Badge>
                  <span className="text-sm text-muted-foreground">Consistently exceeds expectations</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge className="bg-blue-500/20 text-blue-700 dark:text-blue-300">
                    <Star className="h-3 w-3 mr-1"/>Proficient (75-89%)
                  </Badge>
                  <span className="text-sm text-muted-foreground">Reliably meets targets</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge className="bg-amber-500/20 text-amber-700 dark:text-amber-300">
                    <TrendingUp className="h-3 w-3 mr-1"/>Developing (50-74%)
                  </Badge>
                  <span className="text-sm text-muted-foreground">Growing skills</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge className="bg-gray-500/20 text-gray-700 dark:text-gray-300">
                    <Clock className="h-3 w-3 mr-1"/>Learning (&lt;50%)
                  </Badge>
                  <span className="text-sm text-muted-foreground">New or needs support</span>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── COMMISSIONING DELIVERY PERFORMANCE ── */}
        <CommissioningPerformanceSection />

        {/* ── SITE DAYS, SHOPFLOOR DAYS, COST & ENGINEER RATINGS ── */}
        <SiteDaysCostSection />

        {/* ── Engineer task matrix table ── */}
        {isLoading ? (
          <div className="space-y-4">
            {Array.from({length:4}).map((_,i)=><Skeleton key={i} className="h-24 w-full"/>)}
          </div>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Users className="h-5 w-5"/>Engineer Daily Task Matrix
                </CardTitle>
                <CardDescription>
                  Based on daily task tracking — completed tasks vs planned
                </CardDescription>
              </CardHeader>
              <CardContent>
                {engineerStats.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-8">
                    No engineer task data available. Configure engineers in daily tasks first.
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-[180px]">Engineer</TableHead>
                        <TableHead className="text-center">Today's Tasks</TableHead>
                        <TableHead className="text-center">Completed</TableHead>
                        <TableHead className="text-center">Activities</TableHead>
                        <TableHead className="text-center">Projects</TableHead>
                        <TableHead className="text-center">Task Rate</TableHead>
                        <TableHead className="text-center">Level</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {engineerStats.map(engineer => {
                        const Icon = engineer.performance.icon;
                        return (
                          <TableRow key={engineer.id}>
                            <TableCell>
                              <div className="flex items-center gap-3">
                                <div className="h-10 w-10 rounded-full bg-primary/20 flex items-center justify-center text-sm font-medium">
                                  {engineer.initials}
                                </div>
                                <div>
                                  <p className="font-medium">{engineer.name}</p>
                                  <p className="text-xs text-muted-foreground">Controls Engineer</p>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="text-center">
                              <Badge variant="outline">{engineer.targetTasksCount}</Badge>
                            </TableCell>
                            <TableCell className="text-center">
                              <div className="flex items-center justify-center gap-1">
                                <CheckCircle2 className="h-4 w-4 text-emerald-500"/>
                                <span>{engineer.completedTasks}</span>
                              </div>
                            </TableCell>
                            <TableCell className="text-center">
                              <Badge variant="secondary">{engineer.activitiesCount}</Badge>
                            </TableCell>
                            <TableCell className="text-center">
                              <div className="flex items-center justify-center gap-1">
                                <span className="text-emerald-600 dark:text-emerald-400">{engineer.completedProjects}</span>
                                <span className="text-muted-foreground">/</span>
                                <span>{engineer.totalProjects}</span>
                              </div>
                            </TableCell>
                            <TableCell className="text-center">
                              <div className="flex flex-col items-center gap-1">
                                <span className="font-semibold">{engineer.overallEfficiency}%</span>
                                <Progress value={engineer.overallEfficiency} className="h-1.5 w-16"/>
                              </div>
                            </TableCell>
                            <TableCell className="text-center">
                              <Badge className={engineer.performance.color}>
                                <Icon className="h-3 w-3 mr-1"/>{engineer.performance.label}
                              </Badge>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>

            {/* ── Needs support section — with expandable justification ── */}
            {needsAttention.length > 0 && (
              <Card>
                <CardHeader>
                  <div className="flex gap-3">
                    <div className="w-1 rounded-full bg-amber-500 shrink-0"/>
                    <div>
                      <CardTitle className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
                        <AlertTriangle className="h-5 w-5"/>Engineers Needing Support
                      </CardTitle>
                      <CardDescription>
                        Tap an engineer to see the full justification — diagnosis, workload evidence and recommended action
                      </CardDescription>
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {needsAttention.map(engineer => {
                      const diagnosis = getDiagnosis(engineer);
                      const isExpanded = expandedId === engineer.id;
                      const isCopied = copiedId === engineer.id;
                      return (
                        <div key={engineer.id}
                          className="rounded-lg bg-amber-500/10 dark:bg-amber-500/20 overflow-hidden">
                          {/* Header row — click to expand */}
                          <button
                            type="button"
                            onClick={() => setExpandedId(isExpanded ? null : engineer.id)}
                            className="w-full flex items-center justify-between p-3 text-left hover:bg-amber-500/10 transition-colors"
                            data-testid={`button-expand-${engineer.id}`}
                          >
                            <div className="flex items-center gap-3">
                              <div className="h-8 w-8 rounded-full bg-amber-500/20 flex items-center justify-center text-sm font-medium">
                                {engineer.initials}
                              </div>
                              <span className="font-medium">{engineer.name}</span>
                              <Badge className={diagnosis.color}>{diagnosis.label}</Badge>
                            </div>
                            <div className="flex items-center gap-2">
                              <Badge className="bg-amber-500/20 text-amber-700 dark:text-amber-300">
                                {engineer.overallEfficiency}% task rate
                              </Badge>
                              {isExpanded
                                ? <ChevronUp className="h-4 w-4 text-muted-foreground"/>
                                : <ChevronDown className="h-4 w-4 text-muted-foreground"/>}
                            </div>
                          </button>

                          {/* Expanded justification panel */}
                          {isExpanded && (
                            <div className="px-4 pb-4 space-y-4 border-t border-amber-500/20 pt-4">
                              {/* Component breakdown */}
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div className="rounded-md bg-background/60 p-3">
                                  <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
                                    <ClipboardList className="h-3.5 w-3.5"/>Daily Tasks
                                  </div>
                                  <p className="text-lg font-semibold">
                                    {engineer.completedTasks} / {engineer.totalTasks}
                                    <span className="text-sm font-normal text-muted-foreground ml-1">
                                      ({engineer.taskEfficiency}%)
                                    </span>
                                  </p>
                                  <p className="text-xs text-muted-foreground">
                                    {engineer.inProgressTasks} in progress · {engineer.targetTasksCount} targets today
                                  </p>
                                </div>
                                <div className="rounded-md bg-background/60 p-3">
                                  <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
                                    <FolderOpen className="h-3.5 w-3.5"/>Project Load
                                  </div>
                                  <p className="text-lg font-semibold">
                                    {engineer.heavyLoadProjectNames.length} active
                                    <span className="text-sm font-normal text-muted-foreground ml-1">
                                      ({engineer.completedProjects}/{engineer.totalProjects} done)
                                    </span>
                                  </p>
                                  <p className="text-xs text-muted-foreground">
                                    {engineer.windDownProjectNames.length > 0
                                      ? `+${engineer.windDownProjectNames.length} wrapping up · `
                                      : ""}
                                    Project completion {engineer.projectEfficiency}%
                                  </p>
                                </div>
                                <div className="rounded-md bg-background/60 p-3">
                                  <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
                                    <Activity className="h-3.5 w-3.5"/>Activity Log
                                  </div>
                                  <p className="text-lg font-semibold">{engineer.activitiesCount} entries</p>
                                  <p className="text-xs text-muted-foreground">
                                    {engineer.activitiesCount === 0 ? "Nothing logged — verify" : "Work evidence on record"}
                                  </p>
                                </div>
                              </div>

                              {/* Active project names — split by real load vs wrapping up */}
                              {engineer.activeProjectNames.length > 0 && (
                                <div className="space-y-2">
                                  {engineer.heavyLoadProjectNames.length > 0 && (
                                    <div>
                                      <p className="text-xs font-medium text-muted-foreground mb-1.5">
                                        ACTIVE PROJECTS ({engineer.heavyLoadProjectNames.length})
                                      </p>
                                      <div className="flex flex-wrap gap-1.5">
                                        {engineer.heavyLoadProjectNames.map(name => (
                                          <Badge key={name} variant="outline" className="text-xs font-normal">
                                            {name}
                                          </Badge>
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                  {engineer.windDownProjectNames.length > 0 && (
                                    <div>
                                      <p className="text-xs font-medium text-muted-foreground mb-1.5">
                                        WRAPPING UP — S.A.T / Dispatch / Documentation / Handover ({engineer.windDownProjectNames.length})
                                      </p>
                                      <div className="flex flex-wrap gap-1.5">
                                        {engineer.windDownProjectNames.map(name => (
                                          <Badge key={name} variant="outline" className="text-xs font-normal text-muted-foreground border-dashed">
                                            {name}
                                          </Badge>
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}

                              {/* Diagnosis + recommendation */}
                              <div className="rounded-md bg-background/60 p-3 space-y-2">
                                <p className="text-sm">
                                  <span className="font-semibold">Diagnosis: </span>{diagnosis.detail}
                                </p>
                                <p className="text-sm">
                                  <span className="font-semibold">Recommendation: </span>{diagnosis.recommendation}
                                </p>
                              </div>

                              {/* Copy button */}
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handleCopyJustification(engineer, diagnosis)}
                                data-testid={`button-copy-justification-${engineer.id}`}
                              >
                                {isCopied
                                  ? <><Check className="h-4 w-4 mr-2 text-emerald-500"/>Copied to clipboard</>
                                  : <><Copy className="h-4 w-4 mr-2"/>Copy Justification for HR</>}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </CardContent>
              </Card>
            )}
          </>
        )}
      </main>
    </div>
  );
}
