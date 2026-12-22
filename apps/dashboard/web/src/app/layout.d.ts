// Types for public/app/layout.js (still JavaScript): only what the TypeScript modules use.
export interface Location {
  org: string;
  project: string;
  section: string;
}
export function where(pathname?: string): Location;
export function loadProjects(): Promise<void>;
export function currentProject(): { orgId: string; id: string } | undefined;
export function mount(...nodes: Node[]): void;
