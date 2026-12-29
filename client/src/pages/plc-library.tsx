// client/src/pages/plc-library.tsx
// Shared, collaborative PLC function-block library.
// Everyone can upload new versions and download programs; libraries that every
// engineer has approved are surfaced in the right-hand sidebar. Files are stored
// in the Controls_Team_Tracker/PLC_Library folder via the backend.
import { useEffect, useState } from "react";
import { Header } from "@/components/header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/components/auth-provider";
import {
  Cpu, Upload, Download, CheckCircle2, Clock, History, ShieldCheck, FileCode2,
} from "lucide-react";

const CATEGORIES = [
  "Solenoid Actuation",
  "Servo Communication and Actuation",
  "Servo Movement",
  "Servo Press",
];

interface PlcVersion {
  version: number;
  filename: string;
  path: string;
  downloadUrl: string;
  size: number;
  uploadedBy: string;
  uploadedAt: string;
  notes?: string;
  approvals: string[];
}
interface PlcLibrary {
  id: string;
  name: string;
  category: string;
  description?: string;
  versions: PlcVersion[];
  latestVersion: number;
  approvalCount: number;
  totalEngineers: number;
  approvedByAll: boolean;
  createdBy: string;
  createdAt: string;
  lastUpdated: string;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export default function PlcLibraryPage() {
  const { user } = useAuth();
  const engineerName = user?.name || user?.username || "Anonymous";

  const [libraries, setLibraries] = useState<PlcLibrary[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");

  // Upload form state
  const [name, setName] = useState("");
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [description, setDescription] = useState("");
  const [notes, setNotes] = useState("");
  const [fileObj, setFileObj] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const load = async () => {
    try {
      const res = await fetch("/api/plc-libraries");
      if (res.ok) {
        const data = await res.json();
        setLibraries(data.libraries ?? []);
      }
    } catch { /* keep previous */ }
    finally { setLoading(false); }
  };

  useEffect(() => { load(); }, []);

  const readFileAsBase64 = (f: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(f);
    });

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (!name.trim() || !category.trim() || !fileObj) {
      setMsg({ kind: "err", text: "Library name, category and a file are required." });
      return;
    }
    setUploading(true);
    try {
      const contentBase64 = await readFileAsBase64(fileObj);
      const res = await fetch("/api/plc-libraries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name, category, description, notes,
          uploadedBy: engineerName,
          filename: fileObj.name,
          contentBase64,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Upload failed");
      setMsg({ kind: "ok", text: `Uploaded "${name}" as version ${data.version}.` });
      setName(""); setDescription(""); setNotes(""); setFileObj(null);
      const fileInput = document.getElementById("plc-file-input") as HTMLInputElement | null;
      if (fileInput) fileInput.value = "";
      await load();
    } catch (err: any) {
      setMsg({ kind: "err", text: err.message || "Upload failed" });
    } finally {
      setUploading(false);
    }
  };

  const approve = async (lib: PlcLibrary, version: number) => {
    try {
      const res = await fetch(`/api/plc-libraries/${lib.id}/versions/${version}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engineerName }),
      });
      if (res.ok) await load();
    } catch { /* ignore */ }
  };

  const downloadHref = (lib: PlcLibrary, version: number) =>
    `/api/plc-libraries/${lib.id}/versions/${version}/download`;

  const filtered = libraries.filter(l => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return l.name.toLowerCase().includes(q) || l.category.toLowerCase().includes(q);
  });
  const approvedLibs = libraries.filter(l => l.approvedByAll);

  return (
    <div className="min-h-screen bg-background">
      <Header searchQuery="" onSearchChange={() => {}} />

      <main className="mx-auto max-w-7xl px-4 md:px-6 py-6">
        {/* Title */}
        <div className="flex items-center gap-3 mb-6">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Cpu className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold">PLC Function Block Library</h1>
            <p className="text-sm text-muted-foreground">
              Shared, version-controlled library of PLC function blocks. Open to every engineer.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-6">
          {/* ── Main column ── */}
          <div className="space-y-6">
            {/* Upload card */}
            <form onSubmit={handleUpload} className="rounded-xl border bg-card p-5 shadow-sm">
              <h2 className="flex items-center gap-2 text-lg font-semibold mb-4">
                <Upload className="h-5 w-5 text-primary" /> Upload a PLC Program
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-medium text-muted-foreground">Library name *</label>
                  <Input
                    list="plc-lib-names"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="e.g. Solenoid Actuation Block"
                  />
                  <datalist id="plc-lib-names">
                    {libraries.map(l => <option key={l.id} value={l.name} />)}
                  </datalist>
                </div>
                <div>
                  <label className="text-xs font-medium text-muted-foreground">Category *</label>
                  <Input
                    list="plc-categories"
                    value={category}
                    onChange={e => setCategory(e.target.value)}
                    placeholder="Choose or type a category"
                  />
                  <datalist id="plc-categories">
                    {CATEGORIES.map(c => <option key={c} value={c} />)}
                  </datalist>
                </div>
                <div className="sm:col-span-2">
                  <label className="text-xs font-medium text-muted-foreground">Description</label>
                  <Input
                    value={description}
                    onChange={e => setDescription(e.target.value)}
                    placeholder="What this library does"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-xs font-medium text-muted-foreground">Version notes</label>
                  <Input
                    value={notes}
                    onChange={e => setNotes(e.target.value)}
                    placeholder="What changed in this upload (optional)"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-xs font-medium text-muted-foreground">PLC program file *</label>
                  <input
                    id="plc-file-input"
                    type="file"
                    onChange={e => setFileObj(e.target.files?.[0] ?? null)}
                    className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0
                      file:bg-primary file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-primary-foreground
                      hover:file:bg-primary/90 mt-1"
                  />
                </div>
              </div>

              <div className="mt-4 flex items-center gap-3">
                <Button type="submit" disabled={uploading}>
                  {uploading ? "Uploading…" : "Upload"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  Uploading as <span className="font-medium text-foreground">{engineerName}</span>.
                  A new version number is assigned automatically.
                </span>
              </div>
              {msg && (
                <p className={`mt-3 text-sm ${msg.kind === "ok" ? "text-green-600" : "text-red-600"}`}>
                  {msg.text}
                </p>
              )}
            </form>

            {/* Search */}
            <Input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search libraries by name or category…"
            />

            {/* Library list */}
            {loading ? (
              <p className="text-sm text-muted-foreground py-8 text-center">Loading libraries…</p>
            ) : filtered.length === 0 ? (
              <div className="rounded-xl border border-dashed p-10 text-center">
                <FileCode2 className="mx-auto h-8 w-8 text-muted-foreground mb-2" />
                <p className="text-sm text-muted-foreground">No libraries yet. Be the first to upload one.</p>
              </div>
            ) : (
              <div className="space-y-4">
                {filtered.map(lib => {
                  const latest = lib.versions.find(v => v.version === lib.latestVersion) ?? lib.versions[0];
                  const isOpen = expanded[lib.id];
                  const hasApproved = latest?.approvals.some(
                    a => a.trim().toLowerCase() === engineerName.trim().toLowerCase()
                  );
                  return (
                    <div key={lib.id} className="rounded-xl border bg-card p-5 shadow-sm">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="font-semibold text-base">{lib.name}</h3>
                            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                              {lib.category}
                            </span>
                            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                              v{lib.latestVersion}
                            </span>
                            {lib.approvedByAll && (
                              <span className="flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300">
                                <ShieldCheck className="h-3 w-3" /> Approved by all
                              </span>
                            )}
                          </div>
                          {lib.description && (
                            <p className="text-sm text-muted-foreground mt-1">{lib.description}</p>
                          )}
                          <p className="text-xs text-muted-foreground mt-1.5 flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            Latest by {latest?.uploadedBy} · {fmtDate(latest?.uploadedAt ?? lib.lastUpdated)}
                            {latest && ` · ${fmtSize(latest.size)}`}
                          </p>
                          {latest?.notes && (
                            <p className="text-xs text-muted-foreground mt-1 italic">“{latest.notes}”</p>
                          )}
                        </div>
                        <div className="flex flex-col items-end gap-2">
                          <a href={downloadHref(lib, lib.latestVersion)}>
                            <Button size="sm" variant="default">
                              <Download className="h-4 w-4 mr-1.5" /> Download v{lib.latestVersion}
                            </Button>
                          </a>
                          <Button
                            size="sm"
                            variant={hasApproved ? "secondary" : "outline"}
                            onClick={() => approve(lib, lib.latestVersion)}
                          >
                            <CheckCircle2 className="h-4 w-4 mr-1.5" />
                            {hasApproved ? "Approved" : "Approve"}
                            <span className="ml-1.5 text-xs opacity-70">
                              {lib.approvalCount}/{lib.totalEngineers || "?"}
                            </span>
                          </Button>
                        </div>
                      </div>

                      {/* Version history */}
                      <button
                        onClick={() => setExpanded(s => ({ ...s, [lib.id]: !s[lib.id] }))}
                        className="mt-3 flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                      >
                        <History className="h-3.5 w-3.5" />
                        {isOpen ? "Hide" : "Show"} version history ({lib.versions.length})
                      </button>
                      {isOpen && (
                        <div className="mt-3 border-t pt-3 space-y-2">
                          {lib.versions.map(v => (
                            <div key={v.version} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-primary">v{v.version}</span>
                                <span className="text-muted-foreground">
                                  {v.filename} · {fmtSize(v.size)} · {v.uploadedBy} · {fmtDate(v.uploadedAt)}
                                </span>
                                <span className="text-[11px] text-muted-foreground">
                                  ({v.approvals.length} approval{v.approvals.length === 1 ? "" : "s"})
                                </span>
                              </div>
                              <a href={downloadHref(lib, v.version)}>
                                <Button size="sm" variant="ghost">
                                  <Download className="h-3.5 w-3.5 mr-1" /> Download
                                </Button>
                              </a>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ── Right sidebar: approved by all ── */}
          <aside className="lg:sticky lg:top-20 h-fit">
            <div className="rounded-xl border bg-card p-5 shadow-sm">
              <h2 className="flex items-center gap-2 text-base font-semibold mb-1">
                <ShieldCheck className="h-5 w-5 text-green-600" /> Approved by All
              </h2>
              <p className="text-xs text-muted-foreground mb-4">
                Libraries every engineer has signed off on. Download with confidence.
              </p>
              {approvedLibs.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">
                  No fully-approved libraries yet.
                </p>
              ) : (
                <div className="space-y-3">
                  {approvedLibs.map(lib => (
                    <div key={lib.id} className="rounded-lg border bg-green-50/50 dark:bg-green-950/20 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium text-sm truncate">{lib.name}</p>
                          <p className="text-[11px] text-muted-foreground">{lib.category} · v{lib.latestVersion}</p>
                        </div>
                        <a href={downloadHref(lib, lib.latestVersion)}>
                          <Button size="sm" variant="outline">
                            <Download className="h-4 w-4" />
                          </Button>
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
}
