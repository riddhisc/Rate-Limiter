// The page root and the small amount of state the screens share.

export const root = document.getElementById("app");

export const state = {
  user: null,
  orgs: [],
  projects: [],
  roles: new Map(),
  mfaEnabled: false,
  guestEnded: false,
};

/** Small bits of mutable state shared between screens (a module cannot reassign another module's variable). */
export const ui = {
  moveFocus: false, // after moving to another screen, keyboard and screen-reader focus goes to the page body
  guestTimer: null,
  lastEmail: "",
};
