import type { OrgProject } from "./app/api.js";
import type { Org } from "./app/state.js";

export declare function authPage(mode: "login" | "signup", demoOn: boolean): void;
export declare function forgotPage(): void;
export declare function resetPage(token: string): void;
export declare function verifyPage(token: string): void;
export declare function orgsPage(): Promise<void>;
export declare function orgPage(orgId: string): Promise<void>;
export declare function orgSectionPage(orgId: string, which: "members" | "audit"): Promise<void>;
export declare function overviewPage(
  orgId: string,
  org: Org,
  project: OrgProject,
  role: string,
  base: string,
): Promise<void>;
export declare function settingsSection(
  orgId: string,
  project: OrgProject,
  role: string,
  base: string,
): HTMLElement;
export declare function keysSection(base: string, canWrite: boolean): Promise<HTMLElement>;
export declare function rulesSection(base: string, canWrite: boolean): Promise<HTMLElement>;
export declare function listsSection(base: string, canWrite: boolean): Promise<HTMLElement>;
export declare function securityPage(): Promise<void>;
