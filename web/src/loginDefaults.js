// Optional, development-only sign-in prefill.
//
// The customer-facing login form starts empty. A developer can opt in to a
// prefilled username (and password) for local work by setting
// VITE_DEV_LOGIN_USERNAME / VITE_DEV_LOGIN_PASSWORD in an untracked
// `web/.env.local`. Both lookups sit inside the `import.meta.env.DEV` branch
// and are written out in full so Vite statically replaces them: in a
// production build the branch is dead code and neither the variable names nor
// their values reach the bundle. Do not refactor this to read `import.meta.env`
// as a whole object, which would inline every VITE_ variable into the build.
export function devLoginDefaults() {
  if (import.meta.env.DEV) {
    return {
      username: import.meta.env.VITE_DEV_LOGIN_USERNAME || "",
      password: import.meta.env.VITE_DEV_LOGIN_PASSWORD || "",
    };
  }
  return { username: "", password: "" };
}
