// client/src/components/site-activity-log.tsx
// Daily Site Activity Log + Installation & Commissioning tracker (monthly calendar,
// allocations per project, supplier requests, hardware/software needs, backups).
// Pass `fixedPhase` to get the Installation & Commissioning view (calendar + allocations).
// Omit it for the all-phase Daily Site Log.

import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Paperclip, Save, Trash2, Loader2, ChevronLeft, ChevronRight } from "lucide-react";

// ── Types ───────────────────────────────────────────────────────────────────
export type SitePhase = "installation_commissioning" | "sat" | "signoff";
export const PHASE_LABEL: Record<SitePhase, string> = {
  installation_commissioning: "Installation & Commissioning",
  sat: "Site Acceptance Test (SAT)",
  signoff: "Sign-off",
};
const PHASES: SitePhase[] = ["installation_commissioning", "sat", "signoff"];
const SUPPORT_TYPES = ["technical", "communication", "integration", "other"] as const;

interface SiteAttachment { name: string; path: string; sizeBytes: number; uploadedBy?: string; uploadedAt: string; }
interface SiteEntry {
  id: string; date: string; engineer: string; phase: SitePhase;
  stationLabel: string; target: string; completed: string; challenges: string;
  supplierSupport: { needed: boolean; type: string; detail: string };
  additionalHardware: string; additionalSoftware: string;
  attachments: SiteAttachment[];
}
interface SitePhaseAllocation { startDate: string; allocatedDays: number; }
interface SiteProject {
  projectName: string;
  allocations: Record<SitePhase, SitePhaseAllocation>;
  entries: SiteEntry[];
}
type DayState = "neutral" | "spent" | "overrun" | "missing";

// ── Date helpers (date-only strings, UTC math so the server and browser agree) ──
const localToday = () => {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
};
const parseD = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const fmtD = (d: Date) => d.toISOString().slice(0, 10);
const addDaysIso = (s: string, n: number) => { const d = parseD(s); d.setUTCDate(d.getUTCDate() + n); return fmtD(d); };
const isWorkDay = (s: string) => parseD(s).getUTCDay() !== 0; // Mon–Sat work week
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const fmtShort = (s?: string) => (s ? parseD(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—");

// Working days from `start` (1-based) to `d` inclusive. 0 before start.
function workIndex(start: string, d: string): number {
  if (!start || d < start) return 0;
  let n = 0; let cur = start;
  while (cur <= d) { if (isWorkDay(cur)) n++; cur = addDaysIso(cur, 1); }
  return n;
}

function emptyProject(name: string): SiteProject {
  const blank = { startDate: "", allocatedDays: 0 };
  return { projectName: name, allocations: { installation_commissioning: blank, sat: blank, signoff: blank }, entries: [] };
}

// Working days in [start, today) where an engineer logged nothing
function missingPairs(alloc: SitePhaseAllocation, entries: SiteEntry[], engineers: string[], today: string) {
  const out: { date: string; engineer: string }[] = [];
  if (!alloc.startDate || engineers.length === 0) return out;
  let d = alloc.startDate;
  while (d < today) {
    if (isWorkDay(d)) {
      for (const eng of engineers) {
        if (!entries.some(e => e.date === d && sameName(e.engineer, eng))) out.push({ date: d, engineer: eng });
      }
    }
    d = addDaysIso(d, 1);
  }
  return out;
}

function phaseSummary(alloc: SitePhaseAllocation, entries: SiteEntry[], today: string) {
  const elapsed = alloc.startDate && alloc.startDate <= today ? workIndex(alloc.startDate, today) : 0;
  const loggedDays = new Set(entries.map(e => e.date).filter(d => d <= today)).size;
  const allocated = alloc.allocatedDays;
  return {
    allocated,
    spent: elapsed,              // working days elapsed since start = time spent on site
    loggedDays,                  // distinct days with an update
    remaining: Math.max(0, allocated - elapsed),
    overrun: Math.max(0, elapsed - allocated),
  };
}

// Colours: green = spent (logged), red = over allocation, amber = update missing
const DAY_CLASS: Record<DayState, string> = {
  neutral: "bg-muted/30 text-muted-foreground",
  spent: "bg-green-500/25 text-green-900 dark:text-green-100 border-green-500/40",
  overrun: "bg-red-500/30 text-red-900 dark:text-red-100 border-red-500/50",
  missing: "bg-amber-400/30 text-amber-900 dark:text-amber-100 border-amber-500/50",
};

// ── Small top-level pieces ──────────────────────────────────────────────────
function Stat({ label, value, tone }: { label: string; value: string | number; tone?: "green" | "red" | "amber" }) {
  const toneCls = tone === "red" ? "text-red-600" : tone === "green" ? "text-green-600" : tone === "amber" ? "text-amber-600" : "";
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`text-xl font-bold ${toneCls}`}>{value}</p>
    </div>
  );
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] ?? "");
    fr.onerror = () => reject(new Error("Could not read file"));
    fr.readAsDataURL(file);
  });
}

// ── Allocation editor (admin, per project, per phase) ───────────────────────
function AllocationEditor({ projectName, phase, current, onSaved }: {
  projectName: string; phase: SitePhase; current: SitePhaseAllocation; onSaved: () => void;
}) {
  const { toast } = useToast();
  const [startDate, setStartDate] = useState(current.startDate);
  const [days, setDays] = useState(String(current.allocatedDays || ""));
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await apiRequest("POST", `/api/site-logs/${encodeURIComponent(projectName)}/allocations`, {
        allocations: { [phase]: { startDate, allocatedDays: Number(days) || 0 } },
      }, true);
      toast({ title: `${PHASE_LABEL[phase]} allocation saved` });
      onSaved();
    } catch (e: any) {
      toast({ title: "Save failed", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setSaving(false); }
  };

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed p-3">
      <div className="grid gap-1">
        <label className="text-xs text-muted-foreground">Start date</label>
        <Input type="date" className="h-8 w-40 text-xs" value={startDate} onChange={e => setStartDate(e.target.value)} />
      </div>
      <div className="grid gap-1">
        <label className="text-xs text-muted-foreground">Allocated working days</label>
        <Input type="number" min={0} className="h-8 w-32 text-xs" value={days} onChange={e => setDays(e.target.value)} />
      </div>
      <Button size="sm" className="h-8" onClick={save} disabled={saving || !startDate}>
        {saving ? "Saving…" : "Save allocation"}
      </Button>
    </div>
  );
}

// ── Entry form (any engineer can log; phase fixed or selectable) ─────────────
function SiteEntryForm({ projectName, fixedPhase, engineers, onSaved }: {
  projectName: string; fixedPhase?: SitePhase; engineers: string[]; onSaved: () => void;
}) {
  const { toast } = useToast();
  const today = localToday();
  const [date, setDate] = useState(today);
  const [engineer, setEngineer] = useState(engineers[0] ?? "");
  const [phase, setPhase] = useState<SitePhase>(fixedPhase ?? "installation_commissioning");
  const [stationLabel, setStationLabel] = useState("");
  const [target, setTarget] = useState("");
  const [completed, setCompleted] = useState("");
  const [challenges, setChallenges] = useState("");
  const [supportNeeded, setSupportNeeded] = useState(false);
  const [supportType, setSupportType] = useState<string>("");
  const [supportDetail, setSupportDetail] = useState("");
  const [hardware, setHardware] = useState("");
  const [software, setSoftware] = useState("");
  const [attachments, setAttachments] = useState<SiteAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    for (const file of Array.from(files)) {
      if (file.size > 12 * 1024 * 1024) {
        toast({ title: `${file.name} is over 12 MB`, variant: "destructive" });
        continue;
      }
      try {
        const dataBase64 = await fileToBase64(file);
        const res = await apiRequest("POST", `/api/site-logs/${encodeURIComponent(projectName)}/backup`, {
          fileName: file.name, dataBase64, uploadedBy: engineer,
        });
        const att: SiteAttachment = await res.json();
        setAttachments(prev => [...prev, att]);
      } catch (e: any) {
        toast({ title: `Upload failed: ${file.name}`, description: String(e?.message ?? e), variant: "destructive" });
      }
    }
    setUploading(false);
  };

  const save = async () => {
    if (!engineer || !stationLabel.trim() || !completed.trim()) {
      toast({ title: "Engineer, station and 'task carried out' are required", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      await apiRequest("POST", `/api/site-logs/${encodeURIComponent(projectName)}/entry`, {
        date, engineer, phase, stationLabel: stationLabel.trim(), target, completed, challenges,
        supplierSupport: { needed: supportNeeded, type: supportNeeded ? supportType : "", detail: supportNeeded ? supportDetail : "" },
        additionalHardware: hardware, additionalSoftware: software, attachments,
      });
      toast({ title: "Log saved" });
      setCompleted(""); setChallenges(""); setSupportDetail(""); setSupportNeeded(false);
      setHardware(""); setSoftware(""); setAttachments([]);
      onSaved();
    } catch (e: any) {
      toast({ title: "Save failed", description: String(e?.message ?? e), variant: "destructive" });
    } finally { setSaving(false); }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Log site activity</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Date</label>
            <Input type="date" className="h-8 text-xs" value={date} onChange={e => setDate(e.target.value)} />
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Engineer</label>
            <select className="h-8 rounded-md border bg-background px-2 text-xs" value={engineer} onChange={e => setEngineer(e.target.value)}>
              {engineers.length === 0 && <option value="">No engineers assigned</option>}
              {engineers.map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Phase</label>
            {fixedPhase ? (
              <div className="h-8 rounded-md border bg-muted/40 px-2 text-xs leading-8">{PHASE_LABEL[fixedPhase]}</div>
            ) : (
              <select className="h-8 rounded-md border bg-background px-2 text-xs" value={phase} onChange={e => setPhase(e.target.value as SitePhase)}>
                {PHASES.map(p => <option key={p} value={p}>{PHASE_LABEL[p]}</option>)}
              </select>
            )}
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Station / equipment</label>
            <Input className="h-8 text-xs" value={stationLabel} onChange={e => setStationLabel(e.target.value)} placeholder="e.g. Station 4 – Rotor press" />
          </div>
        </div>

        <div className="grid gap-2 md:grid-cols-2">
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Task set for the day</label>
            <Textarea rows={2} className="text-xs" value={target} onChange={e => setTarget(e.target.value)} />
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Task carried out *</label>
            <Textarea rows={2} className="text-xs" value={completed} onChange={e => setCompleted(e.target.value)} />
          </div>
          <div className="grid gap-1 md:col-span-2">
            <label className="text-xs text-muted-foreground">Challenges faced</label>
            <Textarea rows={2} className="text-xs" value={challenges} onChange={e => setChallenges(e.target.value)} />
          </div>
        </div>

        <div className="rounded-lg border p-3 grid gap-2">
          <label className="flex items-center gap-2 text-xs font-medium">
            <input type="checkbox" checked={supportNeeded} onChange={e => setSupportNeeded(e.target.checked)} />
            Supplier support needed
          </label>
          {supportNeeded && (
            <div className="grid gap-2 md:grid-cols-3">
              <select className="h-8 rounded-md border bg-background px-2 text-xs" value={supportType} onChange={e => setSupportType(e.target.value)}>
                <option value="">Type of support…</option>
                {SUPPORT_TYPES.map(t => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
              </select>
              <Input className="h-8 text-xs md:col-span-2" value={supportDetail} onChange={e => setSupportDetail(e.target.value)} placeholder="Technical clarification, communication, or integration issue…" />
            </div>
          )}
        </div>

        <div className="grid gap-2 md:grid-cols-2">
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Additional hardware required</label>
            <Input className="h-8 text-xs" value={hardware} onChange={e => setHardware(e.target.value)} />
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Additional software required</label>
            <Input className="h-8 text-xs" value={software} onChange={e => setSoftware(e.target.value)} />
          </div>
        </div>

        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted">
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
              Attach backup files
              <input type="file" multiple className="hidden" disabled={uploading}
                onChange={e => { uploadFiles(e.target.files); e.target.value = ""; }} />
            </label>
            <span className="text-[11px] text-muted-foreground">Max 12 MB each · saved to the project backup folder</span>
          </div>
          {attachments.length > 0 && (
            <ul className="text-xs">
              {attachments.map(a => <li key={a.path}>📎 {a.name} ({Math.round(a.sizeBytes / 1024)} KB)</li>)}
            </ul>
          )}
        </div>

        <div className="flex justify-end">
          <Button size="sm" onClick={save} disabled={saving || uploading}>
            <Save className="mr-1 h-4 w-4" /> {saving ? "Saving…" : "Save log"}
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Saving again for the same date, engineer and station updates that entry instead of adding a new one.
        </p>
      </CardContent>
    </Card>
  );
}

// ── Monthly calendar (Installation & Commissioning only) ─────────────────────
function MonthlyCalendar({ alloc, entries, engineers, today, month, onMonth }: {
  alloc: SitePhaseAllocation; entries: SiteEntry[]; engineers: string[];
  today: string; month: string; onMonth: (m: string) => void;
}) {
  const [y, m] = month.split("-").map(Number);
  const firstIso = `${month}-01`;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const leading = parseD(firstIso).getUTCDay();

  const missingByDate = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const p of missingPairs(alloc, entries, engineers, today)) {
      if (!map.has(p.date)) map.set(p.date, new Set());
      map.get(p.date)!.add(p.engineer);
    }
    return map;
  }, [alloc, entries, engineers, today]);

  const dayState = (d: string): DayState => {
    if (!alloc.startDate || d < alloc.startDate || d > today || !isWorkDay(d)) return "neutral";
    const idx = workIndex(alloc.startDate, d);
    if (alloc.allocatedDays > 0 && idx > alloc.allocatedDays) return "overrun";
    if (missingByDate.get(d)?.size) return "missing";
    if (entries.some(e => e.date === d)) return "spent";
    return "neutral";
  };

  const cells: (string | null)[] = [
    ...Array(leading).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`),
  ];

  const shift = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    onMonth(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">
            {new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" })}
          </CardTitle>
          <div className="flex gap-1">
            <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => shift(-1)}><ChevronLeft className="h-4 w-4" /></Button>
            <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => shift(1)}><ChevronRight className="h-4 w-4" /></Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
          <span><span className="mr-1 inline-block h-3 w-3 rounded bg-green-500/50" />Days spent (updated)</span>
          <span><span className="mr-1 inline-block h-3 w-3 rounded bg-red-500/60" />Beyond allocation</span>
          <span><span className="mr-1 inline-block h-3 w-3 rounded bg-amber-400/60" />Update missing</span>
          <span>Sundays and days outside the window are not counted</span>
        </div>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-muted-foreground">
          {["S
