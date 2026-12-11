// client/src/components/site-activity-log.tsx
// Exports:
//   DailySiteLog                  – all phases, phase allocation cards, phase filter
//   InstallationCommissioningLog  – I&C only: allocation, monthly calendar, I&C logs
// Both read/write /api/site-logs/:project (see the server routes block).
// Working week is Mon–Sat. Sundays are never counted as spent or missing.

import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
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
const SUPPORT_TYPES = ["technical", "communication", "integration", "other"];
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const WEEK_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

interface SiteAttachment {
  name: string;
  path: string;
  sizeBytes: number;
  uploadedBy?: string;
  uploadedAt: string;
}

interface SiteEntry {
  id: string;
  date: string;
  engineer: string;
  phase: SitePhase;
  stationLabel: string;
  target: string;
  completed: string;
  challenges: string;
  supplierSupport: { needed: boolean; type: string; detail: string };
  additionalHardware: string;
  additionalSoftware: string;
  attachments: SiteAttachment[];
}

interface SitePhaseAllocation {
  startDate: string;
  allocatedDays: number;
}

interface SiteProject {
  projectName: string;
  allocations: Record<SitePhase, SitePhaseAllocation>;
  entries: SiteEntry[];
}

type DayState = "neutral" | "spent" | "overrun" | "missing";

interface SiteLogProps {
  projectName: string;
  engineers: string[];
  isAdmin: boolean;
}

// ── Date helpers (date-only strings, UTC arithmetic) ────────────────────────
const pad = (n: number) => String(n).padStart(2, "0");

const localToday = () => {
  const n = new Date();
  return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`;
};

const parseD = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

const fmtD = (d: Date) => d.toISOString().slice(0, 10);

const addDays = (s: string, n: number) => {
  const d = parseD(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fmtD(d);
};

const isWorkDay = (s: string) => parseD(s).getUTCDay() !== 0;

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const fmtDate = (s: string) =>
  parseD(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// Working days from start (1-based) to d inclusive. 0 if d is before start.
function workIndex(start: string, d: string): number {
  if (!start || d < start) return 0;
  let n = 0;
  let cur = start;
  while (cur <= d) {
    if (isWorkDay(cur)) n++;
    cur = addDays(cur, 1);
  }
  return n;
}

// Engineer-days with no log, for working days before today.
function missingPairs(
  alloc: SitePhaseAllocation,
  entries: SiteEntry[],
  engineers: string[],
  today: string
): { date: string; engineer: string }[] {
  const out: { date: string; engineer: string }[] = [];
  if (!alloc.startDate || engineers.length === 0) return out;
  let d = alloc.startDate;
  while (d < today) {
    if (isWorkDay(d)) {
      for (const eng of engineers) {
        if (!entries.some(e => e.date === d && sameName(e.engineer, eng))) {
          out.push({ date: d, engineer: eng });
        }
      }
    }
    d = addDays(d, 1);
  }
  return out;
}

function phaseStats(
  alloc: SitePhaseAllocation,
  entries: SiteEntry[],
  engineers: string[],
  today: string
) {
  const started = !!alloc.startDate && alloc.startDate <= today;
  const spent = started ? workIndex(alloc.startDate, today) : 0;
  const allocated = alloc.allocatedDays || 0;
  const missing = missingPairs(alloc, entries, engineers, today).length;
  const loggedDays = new Set(entries.filter(e => e.date <= today).map(e => e.date)).size;
  return {
    started,
    allocated,
    spent,
    remaining: Math.max(0, allocated - spent),
    overrun: Math.max(0, spent - allocated),
    missing,
    loggedDays,
  };
}

// Green = spent and fully logged · Red = beyond allocation · Amber = update missing
const DAY_CLASS: Record<DayState, string> = {
  neutral: "bg-muted/30 text-muted-foreground border-border",
  spent: "bg-green-500/25 text-green-900 dark:text-green-100 border-green-500/40",
  overrun: "bg-red-500/30 text-red-900 dark:text-red-100 border-red-500/50",
  missing: "bg-amber-400/30 text-amber-900 dark:text-amber-100 border-amber-500/50",
};

// ── Shared data hook and helpers ────────────────────────────────────────────
function useSiteLog(projectName: string) {
  return useQuery<SiteProject>({
    queryKey: ["/api/site-logs", projectName],
    queryFn: async () => {
      const res = await fetch(`/api/site-logs/${encodeURIComponent(projectName)}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(`Load failed (${res.status})`);
      return res.json();
    },
    enabled: !!projectName,
  });
}

const refreshSiteLog = (projectName: string) =>
  queryClient.invalidateQueries({ queryKey: ["/api/site-logs", projectName] });

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] ?? "");
    fr.onerror = () => reject(new Error("Could not read file"));
    fr.readAsDataURL(file);
  });
}

// ── Small pieces (all top-level) ────────────────────────────────────────────
function Stat({ label, value, tone }: { label: string; value: string | number; tone?: "green" | "red" }) {
  const toneCls = tone === "red" ? "text-red-600" : tone === "green" ? "text-green-600" : "";
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`text-xl font-bold ${toneCls}`}>{value}</p>
    </div>
  );
}

function Field({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <p>
      <span className="text-muted-foreground">{label}: </span>
      {value}
    </p>
  );
}

function LoadingBox() {
  return (
    <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" /> Loading site log…
    </div>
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
        <label className="text-xs text-muted-foreground">Allocated working days</label>
        <Input
          type="number"
          min={0}
          className="h-8 w-32 text-xs"
          value={days}
          onChange={e => setDays(e.target.value)}
        />
      </div>
      <Button size="sm" className="h-8" onClick={save} disabled={saving || !startDate}>
        {saving ? "Saving…" : "Save allocation"}
      </Button>
    </div>
  );
}

// ── Phase card: allocated / spent / remaining per phase ─────────────────────
function PhaseCard({
  projectName,
  phase,
  alloc,
  entries,
  engineers,
  today,
  isAdmin,
  onSaved,
}: {
  projectName: string;
  phase: SitePhase;
  alloc: SitePhaseAllocation;
  entries: SiteEntry[];
  engineers: string[];
  today: string;
  isAdmin: boolean;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const s = phaseStats(alloc, entries, engineers, today);
  const over = s.overrun > 0;

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-sm">{PHASE_LABEL[phase]}</CardTitle>
          {isAdmin && (
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setEditing(v => !v)}>
              {editing ? "Close" : "Set allocation"}
            </Button>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {alloc.startDate ? `Started ${fmtDate(alloc.startDate)}` : "No start date set"}
        </p>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Allocated days" value={s.allocated} />
          <Stat label="Days spent" value={s.spent} tone={over ? "red" : s.started ? "green" : undefined} />
          <Stat label="Days remaining" value={s.remaining} />
          <Stat label="Days over" value={s.overrun} tone={over ? "red" : undefined} />
        </div>
        <p className="text-[11px] text-muted-foreground">
          Logged days: {s.loggedDays} · Missing engineer updates: {s.missing}
        </p>
        {editing && (
          <AllocationEditor
            projectName={projectName}
            phase={phase}
            current={alloc}
            onSaved={() => {
              setEditing(false);
              onSaved();
            }}
          />
        )}
      </CardContent>
    </Card>
  );
}

// ── Entry form (engineers log their day) ────────────────────────────────────
function SiteEntryForm({
  projectName,
  engineers,
  fixedPhase,
  onSaved,
}: {
  projectName: string;
  engineers: string[];
  fixedPhase?: SitePhase;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [date, setDate] = useState(localToday());
  const [engineer, setEngineer] = useState(engineers[0] ?? "");
  const [phase, setPhase] = useState<SitePhase>(fixedPhase ?? "installation_commissioning");
  const [stationLabel, setStationLabel] = useState("");
  const [target, setTarget] = useState("");
  const [completed, setCompleted] = useState("");
  const [challenges, setChallenges] = useState("");
  const [supportNeeded, setSupportNeeded] = useState(false);
  const [supportType, setSupportType] = useState("");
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
      if (file.size > MAX_UPLOAD_BYTES) {
        toast({ title: `${file.name} is over 12 MB`, variant: "destructive" });
        continue;
      }
      try {
        const dataBase64 = await fileToBase64(file);
        const res: any = await apiRequest(
          "POST",
          `/api/site-logs/${encodeURIComponent(projectName)}/backup`,
          { fileName: file.name, dataBase64, uploadedBy: engineer }
        );
        const att: SiteAttachment = typeof res?.json === "function" ? await res.json() : res;
        setAttachments(prev => [...prev, att]);
      } catch (e: any) {
        toast({
          title: `Upload failed: ${file.name}`,
          description: String(e?.message ?? e),
          variant: "destructive",
        });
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
        date,
        engineer,
        phase: fixedPhase ?? phase,
        stationLabel: stationLabel.trim(),
        target,
        completed,
        challenges,
        supplierSupport: {
          needed: supportNeeded,
          type: supportNeeded ? supportType : "",
          detail: supportNeeded ? supportDetail : "",
        },
        additionalHardware: hardware,
        additionalSoftware: software,
        attachments,
      });
      toast({ title: "Log saved" });
      setCompleted("");
      setChallenges("");
      setSupportNeeded(false);
      setSupportType("");
      setSupportDetail("");
      setHardware("");
      setSoftware("");
      setAttachments([]);
      onSaved();
    } catch (e: any) {
      toast({ title: "Save failed", description: String(e?.message ?? e), variant: "destructive" });
    } finally {
      setSaving(false);
    }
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
            <select
              className="h-8 rounded-md border bg-background px-2 text-xs"
              value={engineer}
              onChange={e => setEngineer(e.target.value)}
            >
              {engineers.length === 0 && <option value="">No engineers assigned</option>}
              {engineers.map(n => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Phase</label>
            {fixedPhase ? (
              <div className="h-8 rounded-md border bg-muted/40 px-2 text-xs leading-8">{PHASE_LABEL[fixedPhase]}</div>
            ) : (
              <select
                className="h-8 rounded-md border bg-background px-2 text-xs"
                value={phase}
                onChange={e => setPhase(e.target.value as SitePhase)}
              >
                {PHASES.map(p => (
                  <option key={p} value={p}>
                    {PHASE_LABEL[p]}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="grid gap-1">
            <label className="text-xs text-muted-foreground">Station / equipment *</label>
            <Input
              className="h-8 text-xs"
              value={stationLabel}
              onChange={e => setStationLabel(e.target.value)}
              placeholder="e.g. Station 4 – Rotor press"
            />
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

        <div className="grid gap-2 rounded-lg border p-3">
          <label className="flex items-center gap-2 text-xs font-medium">
            <input type="checkbox" checked={supportNeeded} onChange={e => setSupportNeeded(e.target.checked)} />
            Supplier support needed
          </label>
          {supportNeeded && (
            <div className="grid gap-2 md:grid-cols-3">
              <select
                className="h-8 rounded-md border bg-background px-2 text-xs"
                value={supportType}
                onChange={e => setSupportType(e.target.value)}
              >
                <option value="">Type of support…</option>
                {SUPPORT_TYPES.map(t => (
                  <option key={t} value={t}>
                    {t[0].toUpperCase() + t.slice(1)}
                  </option>
                ))}
              </select>
              <Input
                className="h-8 text-xs md:col-span-2"
                value={supportDetail}
                onChange={e => setSupportDetail(e.target.value)}
                placeholder="Technical clarification, communication or integration issue…"
              />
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
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted">
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
              Attach backup files
              <input
                type="file"
                multiple
                className="hidden"
                disabled={uploading}
                onChange={e => {
                  uploadFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <span className="text-[11px] text-muted-foreground">
              Max 12 MB each · saved to this project's backup folder
            </span>
          </div>
          {attachments.length > 0 && (
            <ul className="text-xs">
              {attachments.map(a => (
                <li key={a.path}>
                  📎 {a.name} ({Math.round(a.sizeBytes / 1024)} KB)
                </li>
              ))}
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

// ── Entry list, grouped by date ─────────────────────────────────────────────
function EntryList({
  entries,
  showPhase,
  isAdmin,
  projectName,
}: {
  entries: SiteEntry[];
  showPhase: boolean;
  isAdmin: boolean;
  projectName: string;
}) {
  const { toast } = useToast();

  const grouped = useMemo(() => {
    const m = new Map<string, SiteEntry[]>();
    [...entries]
      .sort((a, b) => b.date.localeCompare(a.date))
      .forEach(e => {
        if (!m.has(e.date)) m.set(e.date, []);
        m.get(e.date)!.push(e);
      });
    return Array.from(m.entries());
  }, [entries]);

  const remove = async (id: string) => {
    if (!window.confirm("Delete this log entry?")) return;
    try {
      await apiRequest(
        "DELETE",
        `/api/site-logs/${encodeURIComponent(projectName)}/entry/${encodeURIComponent(id)}`,
        undefined,
        true
      );
      refreshSiteLog(projectName);
    } catch (e: any) {
      toast({ title: "Delete failed", description: String(e?.message ?? e), variant: "destructive" });
    }
  };

  if (grouped.length === 0) {
    return <p className="text-sm text-muted-foreground">No logs yet.</p>;
  }

  return (
    <div className="grid gap-4">
      {grouped.map(([date, list]) => (
        <div key={date} className="grid gap-2">
          <p className="text-xs font-semibold">
            {fmtDate(date)}
            {!isWorkDay(date) && <span className="ml-2 font-normal text-muted-foreground">Sunday</span>}
          </p>
          {list.map(e => (
            <div key={e.id} className="grid gap-1 rounded-lg border p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{e.engineer}</span>
                <Badge variant="outline">{e.stationLabel}</Badge>
                {showPhase && <Badge variant="secondary">{PHASE_LABEL[e.phase]}</Badge>}
                {e.supplierSupport?.needed && (
                  <Badge className="bg-amber-500 text-white hover:bg-amber-500">
                    Supplier: {e.supplierSupport.type || "needed"}
                  </Badge>
                )}
                {isAdmin && (
                  <Button variant="ghost" size="icon" className="ml-auto h-6 w-6" onClick={() => remove(e.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
              <Field label="Set for the day" value={e.target} />
              <Field label="Carried out" value={e.completed} />
              <Field label="Challenges" value={e.challenges} />
              <Field label="Supplier support" value={e.supplierSupport?.detail} />
              <Field label="Hardware needed" value={e.additionalHardware} />
              <Field label="Software needed" value={e.additionalSoftware} />
              {e.attachments?.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {e.attachments.map(a => (
                    <a
                      key={a.path}
                      href={`/api/site-logs/backup?path=${encodeURIComponent(a.path)}`}
                      className="underline"
                    >
                      📎 {a.name}
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ── Monthly calendar (I&C only) ─────────────────────────────────────────────
function MonthlyCalendar({
  alloc,
  entries,
  engineers,
  today,
  month,
  onMonth,
}: {
  alloc: SitePhaseAllocation;
  entries: SiteEntry[];
  engineers: string[];
  today: string;
  month: string;
  onMonth: (m: string) => void;
}) {
  const [y, m] = month.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const leading = parseD(`${month}-01`).getUTCDay();

  const { missingMap, loggedSet } = useMemo(() => {
    const mm = new Map<string, string[]>();
    for (const p of missingPairs(alloc, entries, engineers, today)) {
      mm.set(p.date, [...(mm.get(p.date) ?? []), p.engineer]);
    }
    return { missingMap: mm, loggedSet: new Set(entries.map(e => e.date)) };
  }, [alloc, entries, engineers, today]);

  const dayState = (d: string): DayState => {
    if (!alloc.startDate || d < alloc.startDate || d > today || !isWorkDay(d)) return "neutral";
    if (d === today && !loggedSet.has(d)) return "neutral"; // today isn't over yet
    const idx = workIndex(alloc.startDate, d);
    if (alloc.allocatedDays > 0 && idx > alloc.allocatedDays) return "overrun";
    if (missingMap.has(d)) return "missing";
    return loggedSet.has(d) ? "spent" : "neutral";
  };

  const cells: (string | null)[] = [
    ...Array(leading).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => `${month}-${pad(i + 1)}`),
  ];

  const counts = cells.reduce(
    (acc, d) => {
      if (!d) return acc;
      const st = dayState(d);
      if (st !== "neutral") acc[st]++;
      return acc;
    },
    { spent: 0, overrun: 0, missing: 0 } as Record<"spent" | "overrun" | "missing", number>
  );

  const shift = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    onMonth(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">
            {new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-IN", {
              month: "long",
              year: "numeric",
              timeZone: "UTC",
            })}
          </CardTitle>
          <div className="flex gap-1">
            <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => shift(-1)}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => shift(1)}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
          <span>
            <span className="mr-1 inline-block h-3 w-3 rounded bg-green-500/50" />
            Spent, all engineers updated
          </span>
          <span>
            <span className="mr-1 inline-block h-3 w-3 rounded bg-red-500/60" />
            Beyond allocation
          </span>
          <span>
            <span className="mr-1 inline-block h-3 w-3 rounded bg-amber-400/60" />
            Update missing
          </span>
          <span>Sundays and days outside the window are not counted</span>
        </div>
        <p className="text-[11px] text-muted-foreground">
          This month: {counts.spent} green · {counts.missing} amber · {counts.overrun} red
        </p>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-7 gap-1 pb-1 text-center text-[11px] font-medium text-muted-foreground">
          {WEEK_LABELS.map(w => (
            <div key={w}>{w}</div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((d, i) => {
            if (!d) return <div key={`b${i}`} />;
            const st = dayState(d);
            const pending = missingMap.get(d);
            const title = pending
              ? `Missing: ${pending.join(", ")}`
              : loggedSet.has(d)
              ? "Logged"
              : "";
            return (
              <div
                key={d}
                title={title}
                className={`flex h-12 flex-col items-center justify-center rounded-md border text-xs ${DAY_CLASS[st]}`}
              >
                <span className="font-semibold">{Number(d.slice(8))}</span>
                {st === "missing" && pending && (
                  <span className="text-[9px]">{pending.length} pending</span>
                )}
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT 1: Daily Site Log (all phases)
// ═══════════════════════════════════════════════════════════════════════════
export function DailySiteLog({ projectName, engineers, isAdmin }: SiteLogProps) {
  const { data, isLoading, error } = useSiteLog(projectName);
  const [phaseFilter, setPhaseFilter] = useState<SitePhase | "all">("all");
  const today = localToday();

  if (isLoading) return <LoadingBox />;
  if (error || !data) return <p className="text-sm text-red-600">Could not load the site log.</p>;

  const shown =
    phaseFilter === "all" ? data.entries : data.entries.filter(e => e.phase === phaseFilter);

  return (
    <div className="grid gap-4">
      <div className="grid gap-3 md:grid-cols-3">
        {PHASES.map(p => (
          <PhaseCard
            key={p}
            projectName={projectName}
            phase={p}
            alloc={data.allocations[p]}
            entries={data.entries.filter(e => e.phase === p)}
            engineers={engineers}
            today={today}
            isAdmin={isAdmin}
            onSaved={() => refreshSiteLog(projectName)}
          />
        ))}
      </div>

      <SiteEntryForm
        projectName={projectName}
        engineers={engineers}
        onSaved={() => refreshSiteLog(projectName)}
      />

      <div className="flex items-center gap-2 text-xs">
        <span className="text-muted-foreground">Show:</span>
        <select
          className="h-8 rounded-md border bg-background px-2"
          value={phaseFilter}
          onChange={e => setPhaseFilter(e.target.value as SitePhase | "all")}
        >
          <option value="all">All phases</option>
          {PHASES.map(p => (
            <option key={p} value={p}>
              {PHASE_LABEL[p]}
            </option>
          ))}
        </select>
      </div>

      <EntryList entries={shown} showPhase isAdmin={isAdmin} projectName={projectName} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT 2: Installation & Commissioning only (monthly calendar)
// ═══════════════════════════════════════════════════════════════════════════
export function InstallationCommissioningLog({ projectName, engineers, isAdmin }: SiteLogProps) {
  const { data, isLoading, error } = useSiteLog(projectName);
  const today = localToday();
  const [month, setMonth] = useState(today.slice(0, 7));

  if (isLoading) return <LoadingBox />;
  if (error || !data) return <p className="text-sm text-red-600">Could not load the site log.</p>;

  const alloc = data.allocations.installation_commissioning;
  const icEntries = data.entries.filter(e => e.phase === "installation_commissioning");

  return (
    <div className="grid gap-4">
      <PhaseCard
        projectName={projectName}
        phase="installation_commissioning"
        alloc={alloc}
        entries={icEntries}
        engineers={engineers}
        today={today}
        isAdmin={isAdmin}
        onSaved={() => refreshSiteLog(projectName)}
      />

      <MonthlyCalendar
        alloc={alloc}
        entries={icEntries}
        engineers={engineers}
        today={today}
        month={month}
        onMonth={setMonth}
      />

      <SiteEntryForm
        projectName={projectName}
        engineers={engineers}
        fixedPhase="installation_commissioning"
        onSaved={() => refreshSiteLog(projectName)}
      />

      <EntryList entries={icEntries} showPhase={false} isAdmin={isAdmin} projectName={projectName} />
    </div>
  );
}
