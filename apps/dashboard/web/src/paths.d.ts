// Types for public/paths.js (still JavaScript).
export function routeKind(pathname: string): "public" | "app" | null;
export function projectPath(orgId: string, projectId: string, section?: string): string;
export function safeReturnTo(value: unknown): string | null;
export function signInPath(path: string): string;
export function legacyHashToPath(hash: string): string | null;
export function tokenFromHash(hash: string): string;
