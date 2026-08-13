/** Filesystem-backed artifact store. One JSON file per capability version. */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { CapabilityArtifact } from "./schema.js";

const ARTIFACTS_DIR = join(process.cwd(), "artifacts");

export function saveArtifact(artifact: CapabilityArtifact): string {
  CapabilityArtifact.parse(artifact); // validate before persisting
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const file = join(ARTIFACTS_DIR, `${artifact.id}.v${artifact.version}.json`);
  writeFileSync(file, JSON.stringify(artifact, null, 2));
  return file;
}

export function loadArtifact(idOrPath: string): CapabilityArtifact {
  const path = existsSync(idOrPath) ? idOrPath : latestVersionPath(idOrPath);
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return CapabilityArtifact.parse(raw); // never trust a file on disk
}

export function nextVersion(id: string): number {
  return listVersions(id).reduce((m, v) => Math.max(m, v), 0) + 1;
}

export function listArtifacts(): { id: string; version: number; file: string }[] {
  if (!existsSync(ARTIFACTS_DIR)) return [];
  return readdirSync(ARTIFACTS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const m = f.match(/^(.+)\.v(\d+)\.json$/);
      return m ? { id: m[1]!, version: Number(m[2]), file: join(ARTIFACTS_DIR, f) } : null;
    })
    .filter((x): x is { id: string; version: number; file: string } => x !== null)
    .sort((a, b) => a.id.localeCompare(b.id) || b.version - a.version);
}

function listVersions(id: string): number[] {
  return listArtifacts()
    .filter((a) => a.id === id)
    .map((a) => a.version);
}

function latestVersionPath(id: string): string {
  const versions = listVersions(id);
  if (versions.length === 0) throw new Error(`No artifact found with id "${id}"`);
  return join(ARTIFACTS_DIR, `${id}.v${Math.max(...versions)}.json`);
}
