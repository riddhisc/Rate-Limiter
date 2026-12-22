// The page root and the small amount of state the screens share.

export interface User {
  id: string;
  email: string;
  emailVerified: boolean;
  /** Present only for a demo (guest) session. */
  guest?: { expiresAt: number };
}

export interface Org {
  id: string;
  name: string;
  slug: string;
}

export interface Project {
  id: string;
  orgId: string;
  orgName: string;
  name: string;
}

/** The body of GET /api/me. */
export interface Me {
  user: User;
  orgs: Org[];
  mfaEnabled?: boolean;
}

interface State {
  user: User | null;
  orgs: Org[];
  projects: Project[];
  roles: Map<string, string>;
  mfaEnabled: boolean;
  guestEnded: boolean;
}

function pageRoot(): HTMLElement {
  const el = document.getElementById("app");
  if (el === null) throw new Error("the page has no #app element");
  return el;
}

export const root = pageRoot();

export const state: State = {
  user: null,
  orgs: [],
  projects: [],
  roles: new Map(),
  mfaEnabled: false,
  guestEnded: false,
};

/** Small bits of mutable state shared between screens (a module cannot reassign another module's variable). */
export const ui: {
  moveFocus: boolean;
  guestTimer: number | null;
  lastEmail: string;
} = {
  moveFocus: false, // after moving to another screen, keyboard and screen-reader focus goes to the page body
  guestTimer: null,
  lastEmail: "",
};

/** For screens the router only opens once a session is known to exist. */
export function signedIn(): User {
  if (state.user === null) throw new Error("no session");
  return state.user;
}
