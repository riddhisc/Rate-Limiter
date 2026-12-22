// Types for public/app/settings.js (still JavaScript): only what the TypeScript modules use.
import type { OrgProject } from "./orgs.js";

export function keysSection(base: string, canWrite: boolean): Promise<HTMLElement>;
export function settingsSection(
  orgId: string,
  project: OrgProject,
  role: string,
  base: string,
): HTMLElement;
