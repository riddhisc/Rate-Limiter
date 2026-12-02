/** Demo credential check. A real app would verify a password hash. */
export function checkCredentials(email: string, password: string): boolean {
  return email === "demo@example.com" && password === "correct-horse";
}
