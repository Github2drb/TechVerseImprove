// server/plc-library.ts
// Shared, collaborative PLC function-block library.
//
// PLC *program files* are committed to PLC_Library/ in the Controls_Team_Tracker
// data repo (the same repo the app already uses for all other data, so the
// existing GITHUB_TOKEN already has write access). The version metadata and
// approvals that tie those files together are stored in plc-library.json in that
// same repo, read/written through the existing JSON helpers in ./github.
//
// This module is fully self-contained for the binary GitHub I/O so it does not
// disturb the heavily-relied-upon helpers in ./github.ts.

import { Router } from "express";
import type { Express } from "express";
import { readJsonFile, writeJsonFile, getEngineersMasterList } from "./github";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_OWNER = "Github2drb";
const DATA_REPO    = "Controls_Team_Tracker"; // data repo — holds PLC_Library/ + metadata
const BRANCH       = "main";

const PLC_LIBRARY_FILE = "plc-library.json";

// ─── Types ──────────────────────────────────────────────────────────────────
interface PlcVersion {
  version: number;
  filename: string;        // original file name as uploaded
  path: string;            // path inside the Controls_Team_Tracker repo
  downloadUrl: string;     // public raw download URL
  size: number;            // bytes
  uploadedBy: string;
  uploadedAt: string;
  notes?: string;
  approvals: string[];     // engineer names who approved this version
}
interface PlcLibrary {
  id: string;
  name: string;
  category: string;        // Solenoid Actuation / Servo Communication / ...
  description?: string;
  versions: PlcVersion[];
  createdBy: string;
  createdAt: string;
  lastUpdated: string;
}
interface PlcLibraryFile { libraries: PlcLibrary[]; lastUpdated: string; }

// ─── Helpers ──────────────────────────────────────────────────────────────────
function ghHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "DRBTechVerse/1.0",
  };
  if (GITHUB_TOKEN) h.Authorization = `token ${GITHUB_TOKEN}`;
  return h;
}
function encodePath(path: string): string {
  // Keep the slashes between folders, encode each segment.
  return path.split("/").map(encodeURIComponent).join("/");
}
function siteFileUrl(path: string): string {
  return `https://api.github.com/repos/${GITHUB_OWNER}/${DATA_REPO}/contents/${encodePath(path)}`;
}
function plcRawUrl(path: string): string {
  return `https://raw.githubusercontent.com/${GITHUB_OWNER}/${DATA_REPO}/${BRANCH}/${encodePath(path)}`;
}
function norm(s: string): string {
  return (s || "").trim().replace(/\s*\([^)]*\)\s*/g, "").trim().toLowerCase();
}
function plcSlug(s: string): string {
  return (s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "library";
}

/** Commit a base64-encoded PLC file into PLC_Library/ in the website repo. */
async function uploadPlcFile(
  path: string, base64Content: string, message: string
): Promise<{ downloadUrl: string }> {
  if (!GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is required to upload PLC library files");

  // Look up an existing SHA so re-committing the same path updates instead of failing.
  let sha: string | undefined;
  try {
    const shaRes = await fetch(siteFileUrl(path), { headers: ghHeaders() });
    if (shaRes.ok) { const m: any = await shaRes.json(); sha = m.sha; }
  } catch { /* new file */ }

  const body: any = { message, content: base64Content, branch: BRANCH };
  if (sha) body.sha = sha;

  const res = await fetch(siteFileUrl(path), {
    method: "PUT", headers: ghHeaders(), body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text();
    console.error(`[uploadPlcFile] ${path} HTTP ${res.status}:`, txt);
    if (res.status === 401 || res.status === 403)
      throw new Error("GitHub token invalid or lacks write access to Controls_Team_Tracker");
    throw new Error(`GitHub PLC upload failed: ${res.status}`);
  }
  const resp: any = await res.json();
  return { downloadUrl: resp.content?.download_url ?? plcRawUrl(path) };
}

/** Fetch a committed PLC file's raw bytes (works for private repos too). */
async function getPlcFile(path: string): Promise<Buffer | null> {
  try {
    const res = await fetch(siteFileUrl(path), { headers: ghHeaders() });
    if (res.status === 404) return null;
    if (res.ok) {
      const meta: any = await res.json();
      if (meta.content) return Buffer.from(meta.content, "base64");
    }
  } catch (err: any) { console.error(`[getPlcFile] API error for ${path}: ${err.message}`); }

  try {
    const res = await fetch(plcRawUrl(path));
    if (res.status === 404) return null;
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  } catch (err: any) { console.error(`[getPlcFile] raw error for ${path}: ${err.message}`); }
  return null;
}

// ─── Route registration ─────────────────────────────────────────────────────
export function registerPlcRoutes(app: Express): void {
  const r = Router();

  // List all libraries (with computed approval state).
  r.get("/plc-libraries", async (_req, res) => {
    try {
      const [file, engineers] = await Promise.all([
        readJsonFile<PlcLibraryFile>(PLC_LIBRARY_FILE),
        getEngineersMasterList().catch(() => []),
      ]);
      const totalEngineers = engineers.length;
      const libraries = (file?.libraries ?? []).map(lib => {
        const versions = [...lib.versions].sort((a, b) => b.version - a.version);
        const latest = versions[0];
        const approvedByAll = !!latest && totalEngineers > 0 &&
          latest.approvals.length >= totalEngineers;
        return {
          ...lib, versions,
          latestVersion: latest?.version ?? 0,
          approvalCount: latest?.approvals.length ?? 0,
          totalEngineers, approvedByAll,
        };
      });
      res.json({ libraries, totalEngineers });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Upload a PLC program (new library, or a new version of an existing one).
  // Body: { name, category, description?, notes?, uploadedBy, filename, contentBase64 }
  r.post("/plc-libraries", async (req, res) => {
    try {
      const { name, category, description, notes, uploadedBy, filename, contentBase64 } =
        req.body as Record<string, string>;

      if (!name || !category || !uploadedBy || !filename || !contentBase64)
        return res.status(400).json({ message: "name, category, uploadedBy, filename and contentBase64 are required" });

      // Strip any data-URL prefix the browser may have added.
      const base64 = contentBase64.includes(",")
        ? contentBase64.slice(contentBase64.indexOf(",") + 1)
        : contentBase64;
      const size = Buffer.from(base64, "base64").length;
      if (size === 0) return res.status(400).json({ message: "Uploaded file is empty" });
      if (size > 18 * 1024 * 1024) return res.status(413).json({ message: "File too large (max 18 MB)" });

      const file = (await readJsonFile<PlcLibraryFile>(PLC_LIBRARY_FILE))
        ?? { libraries: [], lastUpdated: "" };

      // Match existing library by name within the same category (case-insensitive).
      let lib = file.libraries.find(
        l => norm(l.name) === norm(name) && norm(l.category) === norm(category)
      );
      const now = new Date().toISOString();
      const nextVersion = lib ? Math.max(0, ...lib.versions.map(v => v.version)) + 1 : 1;

      // Stable, readable path: PLC_Library/<Category>/<slug>/v<n>__<filename>
      const safeName = filename.replace(/[^A-Za-z0-9._-]+/g, "_");
      const path = `PLC_Library/${category}/${plcSlug(name)}/v${nextVersion}__${safeName}`;

      const { downloadUrl } = await uploadPlcFile(
        path, base64, `PLC library: ${name} v${nextVersion} (${category}) by ${uploadedBy}`
      );

      const versionEntry: PlcVersion = {
        version: nextVersion, filename, path, downloadUrl, size,
        uploadedBy, uploadedAt: now, notes: notes || undefined, approvals: [],
      };

      if (lib) {
        lib.versions.push(versionEntry);
        lib.lastUpdated = now;
        if (description) lib.description = description;
      } else {
        lib = {
          id: `plc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: name.trim(), category: category.trim(),
          description: description || undefined,
          versions: [versionEntry],
          createdBy: uploadedBy, createdAt: now, lastUpdated: now,
        };
        file.libraries.push(lib);
      }
      file.lastUpdated = now;
      await writeJsonFile(PLC_LIBRARY_FILE, file, `PLC library upload: ${name} v${nextVersion}`);

      res.status(201).json({ success: true, libraryId: lib.id, version: nextVersion, downloadUrl });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Approve (or withdraw approval for) a specific version. Body: { engineerName }
  r.post("/plc-libraries/:id/versions/:version/approve", async (req, res) => {
    try {
      const { engineerName } = req.body as { engineerName?: string };
      if (!engineerName) return res.status(400).json({ message: "engineerName required" });
      const version = parseInt(req.params.version, 10);

      const file = await readJsonFile<PlcLibraryFile>(PLC_LIBRARY_FILE);
      const lib = file?.libraries.find(l => l.id === req.params.id);
      if (!file || !lib) return res.status(404).json({ message: "Library not found" });
      const v = lib.versions.find(x => x.version === version);
      if (!v) return res.status(404).json({ message: "Version not found" });

      const already = v.approvals.some(a => norm(a) === norm(engineerName));
      if (already) v.approvals = v.approvals.filter(a => norm(a) !== norm(engineerName));
      else v.approvals.push(engineerName.trim());

      lib.lastUpdated = new Date().toISOString();
      file.lastUpdated = lib.lastUpdated;
      await writeJsonFile(PLC_LIBRARY_FILE, file, `PLC approval: ${lib.name} v${version}`);
      res.json({ success: true, approved: !already, approvals: v.approvals });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Download a specific version's file (streams from GitHub with attachment headers).
  r.get("/plc-libraries/:id/versions/:version/download", async (req, res) => {
    try {
      const version = parseInt(req.params.version, 10);
      const file = await readJsonFile<PlcLibraryFile>(PLC_LIBRARY_FILE);
      const lib = file?.libraries.find(l => l.id === req.params.id);
      const v = lib?.versions.find(x => x.version === version);
      if (!v) return res.status(404).json({ message: "File not found" });

      const buf = await getPlcFile(v.path);
      if (!buf) return res.redirect(v.downloadUrl || plcRawUrl(v.path));

      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${v.filename.replace(/"/g, "")}"`);
      res.setHeader("Content-Length", String(buf.length));
      res.send(buf);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.use("/api", r);
}
