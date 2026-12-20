import { useState, useEffect, useRef } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Header } from "@/components/header";
import { useAuth } from "@/components/auth-provider";
import { ArrowLeft, Lock, Unlock, Save, Download } from "lucide-react";

// ── Data Sources ───────────────────────────────────────────────────────────────
// Engineers list loads through the backend API (uses the server's GitHub token).
// NEVER fetch raw.githubusercontent.com directly from the browser — it is
// rate-limited per IP (429 Too Many Requests) and the browser can cache the 429.
const ENGINEERS_API  = "/api/engineers-master-list";
// Project names for the "At Site" picker (weekly assignments + project data).
const PROJECTS_API   = "/api/project-names";

// ── Cell values ────────────────────────────────────────────────────────────────
//   "3D CAD U1" / "Not Applicable to Site" → Shopfloor day
//   "SITE|<project name>"                  → At Site on that project (counted as a site day)
//   leave codes (Leave, CL, EL …)          → neither
// server/site-days.ts reads these same values to work out site days, cost and what is still to go.
const DEFAULT_SITE = "3D CAD U1";
const SHOP_OPTIONS = [DEFAULT_SITE, "Not Applicable to Site"];
const SITE_PREFIX  = "SITE|";

// ── Leave / Absence Codes ──────────────────────────────────────────────────────
const LEAVE_CODES = [
  { code:"Leave", label:"Leave",               color:"bg-red-100 text-red-700 border-red-300 dark:bg-red-950 dark:text-red-300 dark:border-red-800" },
  { code:"RH",    label:"RH – Restricted Holiday", color:"bg-amber-100 text-amber-700 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800" },
  { code:"CL",    label:"CL – Casual Leave",   color:"bg-orange-100 text-orange-700 border-orange-300 dark:bg-orange-950 dark:text-orange-300 dark:border-orange-800" },
  { code:"EL",    label:"EL – Earned Leave",   color:"bg-purple-100 text-purple-700 border-purple-300 dark:bg-purple-950 dark:text-purple-300 dark:border-purple-800" },
  { code:"COff",  label:"COff – Comp Off",     color:"bg-green-100 text-green-700 border-green-300 dark:bg-green-950 dark:text-green-300 dark:border-green-800" },
  { code:"FH",    label:"FH – First Half",     color:"bg-sky-100 text-sky-700 border-sky-300 dark:bg-sky-950 dark:text-sky-300 dark:border-sky-800" },
  { code:"P/L",   label:"P/L – Present FN / Leave AN", color:"bg-rose-100 text-rose-700 border-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:border-rose-800" },
  { code:"L/P",   label:"L/P – Leave FN / Present AN", color:"bg-fuchsia-100 text-fuchsia-700 border-fuchsia-300 dark:bg-fuchsia-950 dark:text-fuchsia-300 dark:border-fuchsia-800" },
  { code:"WP+",   label:"WP+ – Work Plus",     color:"bg-teal-100 text-teal-700 border-teal-300 dark:bg-teal-950 dark:text-teal-300 dark:border-teal-800" },
  { code:"WFH",   label:"WFH – Work From Home",  color:"bg-lime-100 text-lime-700 border-lime-300 dark:bg-lime-950 dark:text-lime-300 dark:border-lime-800" },
];

// ── Helpers ────────────────────────────────────────────────────────────────────
function getDaysInMonth(year: number, month: number) { return new Date(year, month+1, 0).getDate(); }
function getDayLabel(year: number, month: number, d: number) { return ["Su","Mo","Tu","We","Th","Fr","Sa"][new Date(year,month,d).getDay()]; }
function isWeekend(year: number, month: number, d: number) { const day=new Date(year,month,d).getDay(); return day===0||day===6; }
function getMonthName(month: number) { return new Date(2000,month).toLocaleString("default",{month:"long"}); }
function leaveInfo(code: string) { return LEAVE_CODES.find(l=>l.code===code)||null; }
function isSiteVal(v: string) { return v.startsWith(SITE_PREFIX); }
function siteProject(v: string) { return v.slice(SITE_PREFIX.length).trim(); }
// Short label for a project: its code (e.g. 3A-GB1-26007) when it has one, else the first few letters
function shortProject(name: string) {
  const m = name.match(/[A-Z0-9]{1,4}-[A-Z0-9]{1,5}-\d{4,6}/i);
  return m ? m[0].toUpperCase() : (name.length>12 ? name.slice(0,11)+"…" : name);
}
// shop = shopfloor day, site = at-site day, leave/none = not counted.
// Older cells that named a customer site (Daikin, TKM …) count as site days with no project yet.
function kindOf(v: string): "shop"|"site"|"leave"|"none" {
  if (!v) return "none";
  if (isSiteVal(v)) return "site";
  if (leaveInfo(v)) return "leave";
  if (SHOP_OPTIONS.includes(v)) return "shop";
  return "site";
}
function cellLabel(v: string) { return isSiteVal(v) ? "🏗 "+shortProject(siteProject(v)) : v; }
function cellExport(v: string) { return isSiteVal(v) ? "At Site: "+siteProject(v) : v; }

// Build x-admin-auth header value
function makeAuthHeader(username: string, role: string): string {
  return btoa(JSON.stringify({ username, role }));
}

interface Engineer  { id:string; name:string; initials:string; }

// ── Component ──────────────────────────────────────────────────────────────────
export default function DailyReport() {
  const now       = new Date();
  const year      = now.getFullYear();
  const month     = now.getMonth();
  const todayDay  = now.getDate();
  const totalDays = getDaysInMonth(year, month);
  const days      = Array.from({length:totalDays},(_,i)=>i+1);

  const [engineers, setEngineers] = useState<Engineer[]>([]);
  const [projects,  setProjects]  = useState<string[]>([]);
  const [loading,   setLoading]   = useState(true);
  const [error,     setError]     = useState<string|null>(null);

  // attendance[engId][day] = site name or leave code
  const [attendance, setAttendance] = useState<Record<string,Record<number,string>>>({});

  // Admin
  const { user, isAdmin, login, logoutAdmin } = useAuth();
  const adminMode = isAdmin;
  const adminName = user?.name || user?.username || "";
  const adminUser = user?.username || "admin";
  const adminRole = user?.role || "admin";

  const [showPassDlg,  setShowPassDlg]  = useState(false);
  const [inputUser,    setInputUser]    = useState("");
  const [inputPass,    setInputPass]    = useState("");
  const [passError,    setPassError]    = useState(false);

  // Save status
  const [saveStatus, setSaveStatus] = useState<"idle"|"saving"|"saved"|"error">("idle");

  // Unsaved edits
  const [dirty, setDirty] = useState(false);

  // Popup for cell assignment
  const [popup, setPopup] = useState<{engId:string;day:number;top:number;left:number;maxH:number}|null>(null);
  const [projFilter, setProjFilter] = useState("");
  const [repeatDays, setRepeatDays] = useState(0);
  const popupRef = useRef<HTMLDivElement>(null);

  // Table scroll ref — used to auto-scroll to today on load
  const tableRef = useRef<HTMLDivElement>(null);
  // Ref to today's actual column header cell — used to measure its real
  // rendered position instead of guessing pixel widths (which drifts).
  const todayCellRef = useRef<HTMLTableCellElement | null>(null);

  // ── Fetch engineers, sites, and saved attendance ─────────────────────────────
  useEffect(()=>{
    (async()=>{
      try {
        // Engineers via backend API (server-side GitHub token — no rate limits)
        const engRes = await fetch(ENGINEERS_API, { cache:"no-store" });
        if (!engRes.ok) throw new Error("Could not load engineers list (server error "+engRes.status+"). Try reloading; if it persists check /api/debug/status.");
        const engJson = await engRes.json();
        const engs: Engineer[] = Array.isArray(engJson) ? engJson : (engJson.engineers||[]);
        if (!engs.length) throw new Error("Engineers list is empty — check engineers_master_list.json in the data repo.");

        // Projects for the At Site picker — best-effort, never blocks the page
        try {
          const pr = await fetch(PROJECTS_API, { cache:"no-store" });
          if (pr.ok) { const list = await pr.json(); if (Array.isArray(list)) setProjects(list.filter((x:any)=>typeof x==="string"&&x.trim())); }
        } catch { /* picker falls back to typing a project name */ }

        setEngineers(engs);

        // Build default attendance (weekdays = DEFAULT_SITE, weekends = "")
        const init: Record<string,Record<number,string>> = {};
        engs.forEach(eng=>{
          init[eng.id]={};
          for (let d=1;d<=totalDays;d++) {
            init[eng.id][d] = isWeekend(year,month,d) ? "" : DEFAULT_SITE;
          }
        });

        // Load saved attendance from GitHub via backend API
        try {
          const saved = await fetch(`/api/daily-report-data?year=${year}&month=${month}`, { cache:"no-store" });
          if (saved.ok) {
            const json = await saved.json();
            const savedAttendance: Record<string,Record<string,string>> = json.attendance||{};
            // Merge saved data over defaults (saved overrides default)
            Object.keys(savedAttendance).forEach(id=>{
              if (init[id]) {
                Object.keys(savedAttendance[id]).forEach(day=>{
                  init[id][parseInt(day)] = savedAttendance[id][day];
                });
              }
            });
          }
        } catch { /* use defaults if API unreachable */ }

        setAttendance(init);
        setLoading(false);
      } catch(e:any) { setError(e.message); setLoading(false); }
    })();
  },[]);

  // Scroll table so today's column lands just past the sticky "Engineer"
  // column. Measures today's cell's ACTUAL rendered position (not an assumed
  // pixel width) so it lands correctly regardless of container width, zoom,
  // or border-collapse rounding — the previous hardcoded-math version drifted
  // and could even get clamped to the wrong end of the table on wide screens.
  const scrollToToday = () => {
    const container = tableRef.current;
    const cell = todayCellRef.current;
    if (!container || !cell) return;
    const STICKY_COL_W = 160; // matches the sticky Engineer column's min-w
    const MARGIN = 12;
    const containerRect = container.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    // How far the cell's left edge is from where it *should* be (just right
    // of the sticky column), relative to the container's current scroll.
    const delta = (cellRect.left - containerRect.left) - STICKY_COL_W - MARGIN;
    container.scrollTo({ left: container.scrollLeft + delta, behavior: "smooth" });
  };

  // Auto-scroll on load
  useEffect(()=>{
    if (!loading) setTimeout(scrollToToday, 80);
  },[loading]);

  // Close popup on outside click
  useEffect(()=>{
    const handler=(e:MouseEvent)=>{
      if (popupRef.current&&!popupRef.current.contains(e.target as Node)) setPopup(null);
    };
    document.addEventListener("mousedown",handler);
    return ()=>document.removeEventListener("mousedown",handler);
  },[]);

  // ── Open login dialog (auth handled by useAuth().login — no GitHub fetch) ────
  const openLoginDialog = ()=>{
    setShowPassDlg(true);
    setInputUser(""); setInputPass(""); setPassError(false);
  };

  // ── Save to GitHub via backend API ───────────────────────────────────────────
  const saveToGitHub = async()=>{
    if (!adminMode) return;
    setSaveStatus("saving");
    try {
      // Convert number keys to string for JSON
      const serialised: Record<string,Record<string,string>> = {};
      Object.keys(attendance).forEach(id=>{
        serialised[id]={};
        Object.keys(attendance[id]).forEach(day=>{
          serialised[id][day] = attendance[id][parseInt(day)];
        });
      });

      const res = await fetch("/api/daily-report-data",{
        method:"POST",
        headers:{
          "Content-Type":"application/json",
          "x-admin-auth": makeAuthHeader(adminUser, adminRole),
        },
        body: JSON.stringify({ year, month, attendance: serialised }),
      });

      if (!res.ok) { const j=await res.json(); throw new Error(j.message||"Save failed"); }
      setSaveStatus("saved");
      setDirty(false);
      setTimeout(()=>setSaveStatus("idle"),2500);
    } catch(e:any) {
      setSaveStatus("error");
      setTimeout(()=>setSaveStatus("idle"),3000);
      alert("Save failed: "+e.message);
    }
  };

  // ── Export CSV to local file ─────────────────────────────────────────────────
  const exportCSV=()=>{
    const header=["Engineer",...days.map(d=>`${d}-${getMonthName(month).slice(0,3)}-${year}`)];
    const rows=engineers.map(eng=>[eng.name,...days.map(d=>cellExport(cellVal(eng.id,d)||""))]);
    const csv=[header,...rows].map(r=>r.map(v=>`"${v}"`).join(",")).join("\n");
    const blob=new Blob([csv],{type:"text/csv"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");
    a.href=url; a.download=`attendance_${getMonthName(month)}_${year}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  // ── Login ────────────────────────────────────────────────────────────────────
  const tryLogin = async () => {
   try {
      await login(inputUser.trim(), inputPass);
      setShowPassDlg(false);
      setInputUser(""); setInputPass(""); setPassError(false);
    } catch {
      setPassError(true); setInputPass("");
    }
  };

  // ── Cell popup ───────────────────────────────────────────────────────────────
  const openPopup=(engId:string,day:number,e:React.MouseEvent<HTMLTableCellElement>)=>{
    if (!adminMode) return;
    const rect=e.currentTarget.getBoundingClientRect();
    const PREFERRED_H=460, POPUP_W=256, PAD=8, GAP=6;
    const spaceAbove=rect.top-GAP-PAD;
    const spaceBelow=window.innerHeight-rect.bottom-GAP-PAD;

    // Pick whichever side has more room, then clamp height to what's actually
    // available so the list is never cut off — it'll scroll internally instead.
    let top:number, maxH:number;
    if (spaceAbove>=PREFERRED_H || spaceAbove>=spaceBelow) {
      maxH=Math.min(PREFERRED_H, Math.max(spaceAbove,120));
      top=Math.max(PAD, rect.top-GAP-maxH);
    } else {
      maxH=Math.min(PREFERRED_H, Math.max(spaceBelow,120));
      top=rect.bottom+GAP;
    }
    // Final safety clamp in case of very short viewports
    if (top+maxH>window.innerHeight-PAD) top=Math.max(PAD, window.innerHeight-maxH-PAD);

    let left=rect.left; if(left+POPUP_W>window.innerWidth-PAD) left=window.innerWidth-POPUP_W-PAD; if(left<PAD) left=PAD;
    setProjFilter(""); setRepeatDays(0);
    setPopup({engId,day,top,left,maxH});
  };

  // Sets one cell, and optionally the next N working days (Mon–Fri) of the month with the same value
  const assignSite=(engId:string,day:number,value:string)=>{
    const extra=Math.max(0,Math.min(31,Math.floor(repeatDays)||0));
    setAttendance(prev=>{
      const row={...prev[engId],[day]:value};
      let d=day, left=extra;
      while (left>0 && d<totalDays) { d++; if (isWeekend(year,month,d)) continue; row[d]=value; left--; }
      return {...prev,[engId]:row};
    });
    setDirty(true); setPopup(null); setProjFilter(""); setRepeatDays(0);
  };

  const cellVal=(engId:string,day:number)=>attendance[engId]?.[day]??"";
  const SITE_COLORS: Record<string,string> = {
    "3D CAD U1": "bg-stone-100 text-stone-700 border border-stone-300 dark:bg-stone-800 dark:text-stone-300 dark:border-stone-600",
    "Not Applicable to Site": "bg-gray-100 text-gray-500 border border-gray-300 dark:bg-gray-800 dark:text-gray-400 dark:border-gray-600",
  };
  const SITE_COLOR = "bg-indigo-100 text-indigo-700 border border-indigo-300 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-700";
  const chipClass=(val:string)=>{
    const lv=leaveInfo(val);
    if(lv) return `${lv.color} border text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap`;
    if(val) return `${SITE_COLORS[val]??SITE_COLOR} text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap`;
    return "";
  };

  // ── Month totals (up to today) — what the Skill Matrix "Site Days & Cost" panel will count once saved ──
  const lastCounted = Math.min(totalDays, todayDay);
  const countsFor = (engId:string) => {
    let shop=0, site=0;
    for (let d=1; d<=lastCounted; d++) { const k=kindOf(cellVal(engId,d)); if (k==="shop") shop++; else if (k==="site") site++; }
    return {shop,site};
  };
  const monthSummary = (()=>{
    let shop=0, site=0, unassigned=0;
    const byProject: Record<string,number> = {};
    engineers.forEach(eng=>{
      for (let d=1; d<=lastCounted; d++) {
        const v=cellVal(eng.id,d); const k=kindOf(v);
        if (k==="shop") shop++;
        else if (k==="site") {
          site++;
          if (isSiteVal(v)) byProject[siteProject(v)]=(byProject[siteProject(v)]||0)+1; else unassigned++;
        }
      }
    });
    return {shop,site,unassigned,byProject};
  })();

  const q = projFilter.trim().toLowerCase();
  const filteredProjects = projects.filter(p=>!q||p.toLowerCase().includes(q));

  const saveBtnLabel = saveStatus==="saving"?"Saving…":saveStatus==="saved"?"Saved ✓":saveStatus==="error"?"Error!":"Save";

  // ── Render ────────────────────────────────────────────────────────────────────
  return (
    <>
      <Header searchQuery="" onSearchChange={()=>{}} />
      <main className="mx-auto max-w-[98vw] xl:max-w-7xl space-y-6 px-4 py-8 md:px-6 md:py-10">

        {/* Page header */}
        <div className="flex items-start justify-between flex-wrap gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight mb-1">Daily Report</h1>
            <p className="text-muted-foreground">
              Engineer site &amp; attendance tracker — {getMonthName(month)} {year}
            </p>
          </div>
          <div className="flex gap-2 items-center flex-wrap">
            {adminMode && (
              <Button size="sm" onClick={saveToGitHub} disabled={saveStatus==="saving"}
                className={`gap-2 ${saveStatus==="error"?"bg-red-600 hover:bg-red-700":saveStatus==="saved"?"bg-green-600 hover:bg-green-700":""}`}>
                <Save className="h-4 w-4"/>{saveBtnLabel}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={exportCSV} className="gap-2">
              <Download className="h-4 w-4"/>Export CSV
            </Button>
            {adminMode ? (
              <Button variant="destructive" size="sm" className="gap-2"
                onClick={logoutAdmin}>
                <Unlock className="h-4 w-4"/>Exit Admin ({adminName})
              </Button>
            ) : (
              <Button variant="outline" size="sm" className="gap-2" onClick={openLoginDialog}>
                <Lock className="h-4 w-4"/>Admin Mode
              </Button>
            )}
            <Link href="/"><Button variant="outline" size="sm" className="gap-2"><ArrowLeft className="h-4 w-4"/>Back</Button></Link>
          </div>
        </div>

        {/* Admin login dialog */}
        {showPassDlg && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
            <div className="bg-background border rounded-xl shadow-2xl p-6 w-80 space-y-4">
              <h2 className="text-lg font-semibold flex items-center gap-2"><Lock className="h-4 w-4"/>Admin Login</h2>
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground">Username</label>
                <input type="text" placeholder="e.g. admin" value={inputUser} autoComplete="username"
                  onChange={e=>{setInputUser(e.target.value);setPassError(false);}}
                  onKeyDown={e=>e.key==="Enter"&&tryLogin()}
                  className="w-full border rounded-lg px-3 py-2 text-sm bg-background outline-none focus:ring-2 focus:ring-primary border-input" autoFocus/>
              </div>
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground">Password</label>
                <input type="password" placeholder="Enter password" value={inputPass} autoComplete="current-password"
                  onChange={e=>{setInputPass(e.target.value);setPassError(false);}}
                  onKeyDown={e=>e.key==="Enter"&&tryLogin()}
                  className={`w-full border rounded-lg px-3 py-2 text-sm bg-background outline-none focus:ring-2 focus:ring-primary ${passError?"border-red-500":"border-input"}`}/>
              </div>
              {passError&&<p className="text-xs text-red-500">Incorrect username or password. Try again.</p>}
              <div className="flex gap-2 pt-1">
                <Button size="sm" onClick={tryLogin} className="flex-1">Login</Button>
                <Button size="sm" variant="outline" onClick={()=>{setShowPassDlg(false);setInputUser("");setInputPass("");setPassError(false);}} className="flex-1">Cancel</Button>
              </div>
            </div>
          </div>
        )}

        {/* Admin hint */}
        {adminMode && (
          <div className="border rounded-xl p-4 bg-muted/30 space-y-1">
            <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">How to mark a day</p>
            <p className="text-xs text-muted-foreground">
              Click a cell → choose <b>Shopfloor</b>, or pick the <b>Project</b> under “At site”, or a leave type.
              Use “Also apply to next N working days” to fill a whole site visit in one go. Click <b>Save</b> to store the month —
              the Skill Matrix Site Days &amp; Cost panel counts only saved At Site days.
            </p>
          </div>
        )}

        {/* Month totals */}
        {!loading&&!error&&(
          <div className="border rounded-xl p-4 space-y-2">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
              <span className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">{getMonthName(month)} so far</span>
              <span><b>{monthSummary.shop}</b> <span className="text-muted-foreground">shopfloor days</span></span>
              <span><b>{monthSummary.site}</b> <span className="text-muted-foreground">at-site days</span></span>
              {dirty&&<span className="text-xs font-medium text-amber-600 dark:text-amber-400">● Unsaved changes — click Save</span>}
            </div>
            {monthSummary.site>0&&(
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(monthSummary.byProject).sort((a,b)=>b[1]-a[1]).map(([name,n])=>(
                  <span key={name} title={name} className="inline-flex items-center gap-1 bg-indigo-100 text-indigo-700 border border-indigo-300 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-700 text-[11px] font-medium px-2 py-0.5 rounded-full">
                    {shortProject(name)} · {n}
                  </span>
                ))}
                {monthSummary.unassigned>0&&(
                  <span className="inline-flex items-center gap-1 bg-red-100 text-red-700 border border-red-300 dark:bg-red-950 dark:text-red-300 dark:border-red-800 text-[11px] font-medium px-2 py-0.5 rounded-full">
                    project not chosen · {monthSummary.unassigned}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* Legend */}
        <div className="flex flex-wrap gap-2 items-center">
          <span className="text-xs text-muted-foreground font-medium mr-1">Legend:</span>
          <span className="inline-flex items-center gap-1 bg-indigo-100 text-indigo-700 border border-indigo-300 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-700 text-xs font-medium px-2 py-0.5 rounded">🏗 At Site · project</span>
          <span className="inline-flex items-center gap-1 bg-stone-100 text-stone-700 border border-stone-300 dark:bg-stone-800 dark:text-stone-300 dark:border-stone-600 text-xs font-medium px-2 py-0.5 rounded">Shopfloor (3D CAD U1)</span>
          {LEAVE_CODES.map(lv=><span key={lv.code} className={`${lv.color} border text-xs font-medium px-2 py-0.5 rounded`}>{lv.code}</span>)}
          <button onClick={scrollToToday} className="inline-flex items-center gap-1 bg-red-100 text-red-600 border border-red-300 dark:bg-red-950 dark:text-red-300 dark:border-red-800 text-xs font-medium px-2 py-0.5 rounded hover:bg-red-200 transition-colors cursor-pointer">📅 Today</button>
        </div>

        {loading&&<div className="flex items-center justify-center py-20"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"/><span className="ml-3 text-muted-foreground text-sm">Loading team data…</span></div>}
        {error&&<div className="border border-red-300 bg-red-50 dark:bg-red-950 text-red-600 dark:text-red-300 rounded-xl p-4 text-sm">⚠ {error}</div>}

        {/* Table — ref used for scroll-to-today */}
        {!loading&&!error&&(
          <div ref={tableRef} className="rounded-xl border overflow-x-auto shadow-sm">
            <table className="w-full border-collapse text-sm" style={{minWidth:`${160+totalDays*62}px`}}>
              <thead>
                <tr className="border-b">
                  <th className="sticky left-0 z-20 bg-muted border-r px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap min-w-[160px]">Engineer</th>
                  {days.map(d=>(
                    <th key={d} className={`border-r px-1 pt-2 pb-0.5 text-center text-[10px] font-semibold uppercase tracking-wide min-w-[58px]
                      ${d===todayDay?"bg-red-500 text-white":isWeekend(year,month,d)?"bg-muted/60 text-muted-foreground/40":"bg-muted text-muted-foreground"}`}>
                      {getDayLabel(year,month,d)}
                    </th>
                  ))}
                </tr>
                <tr className="border-b">
                  <th className="sticky left-0 z-20 bg-muted border-r px-3 py-1.5"/>
                  {days.map(d=>(
                    <th key={d} ref={d===todayDay?todayCellRef:undefined} className={`border-r px-1 pb-2 pt-0.5 text-center text-xs font-bold min-w-[58px]
                      ${d===todayDay?"bg-red-600 text-white":isWeekend(year,month,d)?"bg-muted/60 text-muted-foreground/30":"bg-muted text-muted-foreground"}`}>
                      {d}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {engineers.map((eng,ei)=>(
                  <tr key={eng.id} className={`border-b hover:bg-muted/40 transition-colors ${ei%2===0?"":"bg-muted/20"}`}>
                    <td className="sticky left-0 z-10 bg-background border-r px-3 py-2 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center justify-center h-7 w-7 rounded-full bg-primary/10 text-primary text-[9px] font-bold border border-primary/20 flex-shrink-0">{eng.initials}</span>
                        <div className="flex flex-col leading-tight">
                          <span className="font-medium text-xs text-foreground">{eng.name}</span>
                          <span className="text-[9px] text-muted-foreground">Shop {countsFor(eng.id).shop} · Site {countsFor(eng.id).site}</span>
                        </div>
                      </div>
                    </td>
                    {days.map(d=>{
                      const val=cellVal(eng.id,d);
                      const isToday=d===todayDay;
                      const weekend=isWeekend(year,month,d);
                      return (
                        <td key={d} onClick={e=>openPopup(eng.id,d,e)}
                          className={`border-r text-center align-middle transition-colors relative
                            ${isToday?"bg-red-50 dark:bg-red-950/30":weekend?"bg-muted/30":""}
                            ${adminMode?"cursor-pointer hover:bg-primary/5":"cursor-default"}`}
                          style={{padding:"5px 3px"}}
                          title={adminMode?`${eng.name} · ${d} ${getMonthName(month)}${val?` · ${isSiteVal(val)?"At site: "+siteProject(val):val}`:""}`:(val?(isSiteVal(val)?"At site: "+siteProject(val):val):undefined)}>
                          {isToday&&<span className="absolute inset-0 border-x-2 border-red-400/50 pointer-events-none"/>}
                          {val
                            ? <span className={chipClass(val)} style={{fontSize:cellLabel(val).length>8?9:10}}>{cellLabel(val)}</span>
                            : <span className="text-muted-foreground/30 text-xs">{weekend?"—":""}</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!loading&&!error&&(
          <p className="text-xs text-muted-foreground text-center pb-4">
            {adminMode
              ? `Admin mode (${adminName}) — click a cell: Shopfloor, At Site + project, or leave · Save stores to GitHub · Export CSV downloads file`
              : "View only — enable Admin Mode to make changes · Export CSV available to all"}
          </p>
        )}
      </main>

      {/* Cell assignment popup */}
      {popup&&(
        <div ref={popupRef} className="fixed z-50 bg-background border rounded-xl shadow-2xl w-64 py-2 overflow-y-auto"
          style={{top:popup.top,left:popup.left,maxHeight:popup.maxH}}>
          <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground px-3 pb-1">
            Assign · {engineers.find(e=>e.id===popup.engId)?.name ?? ""} · Day {popup.day}
          </p>
          <div className="px-3 pb-1.5 flex items-center gap-2 text-[11px] text-muted-foreground">
            <span>Also apply to next</span>
            <input type="number" min={0} max={31} value={repeatDays}
              onChange={e=>setRepeatDays(parseInt(e.target.value)||0)}
              className="w-12 border rounded px-1 py-0.5 text-xs bg-background border-input outline-none focus:ring-1 focus:ring-primary"/>
            <span>working days</span>
          </div>
          <div className="border-t my-1"/>
          <p className="text-[10px] text-muted-foreground/60 px-3 pt-1">Shopfloor</p>
          {SHOP_OPTIONS.map(opt=>{
            const active=cellVal(popup.engId,popup.day)===opt;
            return <button key={opt} onClick={()=>assignSite(popup.engId,popup.day,opt)}
              className={`w-full text-left text-xs px-3 py-1.5 hover:bg-muted transition-colors ${active?"bg-primary/10 font-semibold":""}`}>
              <span className={`${SITE_COLORS[opt]??SITE_COLOR} text-[10px] font-semibold px-1.5 py-0.5 rounded`}>{opt}</span>
            </button>;
          })}
          <div className="border-t my-1.5"/>
          <p className="text-[10px] text-muted-foreground/60 px-3 pb-1">At site — pick the project</p>
          <div className="px-3 pb-1">
            <input placeholder="Search or type a project…" value={projFilter} onChange={e=>setProjFilter(e.target.value)}
              className="w-full border rounded-md px-2 py-1 text-xs bg-background border-input outline-none focus:ring-1 focus:ring-primary"/>
          </div>
          {filteredProjects.map(pn=>{
            const active=cellVal(popup.engId,popup.day)===SITE_PREFIX+pn;
            return <button key={pn} onClick={()=>assignSite(popup.engId,popup.day,SITE_PREFIX+pn)} title={pn}
              className={`w-full text-left text-xs px-3 py-1.5 flex items-center gap-2 hover:bg-muted transition-colors ${active?"bg-primary/10 text-primary font-semibold":"text-foreground"}`}>
              <span className="shrink-0">🏗</span><span className="truncate">{pn}</span>
            </button>;
          })}
          {q&&!projects.some(pn=>pn.toLowerCase()===q)&&(
            <button onClick={()=>assignSite(popup.engId,popup.day,SITE_PREFIX+projFilter.trim())}
              className="w-full text-left text-xs px-3 py-1.5 text-primary hover:bg-muted transition-colors">
              ＋ Use “{projFilter.trim()}” as project
            </button>
          )}
          {!projects.length&&!q&&<p className="text-[11px] text-muted-foreground px-3 py-1">No project list available — type the project name above.</p>}
          <div className="border-t my-1.5"/>
          <p className="text-[10px] text-muted-foreground/60 px-3 pb-1">Leave / Absence</p>
          {LEAVE_CODES.map(lv=>{
            const active=cellVal(popup.engId,popup.day)===lv.code;
            return <button key={lv.code} onClick={()=>assignSite(popup.engId,popup.day,lv.code)}
              className={`w-full text-left text-xs px-3 py-1.5 hover:bg-muted transition-colors ${active?"bg-primary/10 font-semibold":""}`}>
              <span className={`${lv.color} border text-[10px] font-semibold px-1.5 py-0.5 rounded`}>{lv.label}</span>
            </button>;
          })}
          <div className="border-t my-1.5"/>
          <button onClick={()=>assignSite(popup.engId,popup.day,isWeekend(year,month,popup.day)?"":DEFAULT_SITE)}
            className="w-full text-left text-xs px-3 py-1.5 text-muted-foreground hover:bg-muted transition-colors">
            ↩ {isWeekend(year,month,popup.day)?"Clear":`Reset to ${DEFAULT_SITE}`}
          </button>
        </div>
      )}
    </>
  );
}
