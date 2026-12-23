export declare function authPage(mode: "login" | "signup", demoOn: boolean): void;
export declare function forgotPage(): void;
export declare function resetPage(token: string): void;
export declare function verifyPage(token: string): void;
export declare function orgsPage(): Promise<void>;
export declare function orgPage(orgId: string): Promise<void>;
export declare function membersSection(orgId: string, isOwner: boolean): Promise<HTMLElement>;
export declare function auditSection(orgId: string): Promise<HTMLElement>;
