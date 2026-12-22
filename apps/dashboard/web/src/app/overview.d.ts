// Types for public/app/overview.js (still JavaScript): only what the TypeScript modules use.
export function projectPage(orgId: string, projectId: string, section?: string): Promise<void>;
export function orgSectionPage(orgId: string, which: "members" | "audit"): Promise<void>;
