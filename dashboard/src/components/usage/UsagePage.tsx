import { AppShell } from "../AppShell";
import { AuthGuard } from "../AuthGuard";

/** Placeholder until Task 11 builds the Usage page; keep the AuthGuard when replacing it. */
export function UsagePage() {
  return (
    <AppShell active="/">
      <AuthGuard>
        <h1>Usage</h1>
      </AuthGuard>
    </AppShell>
  );
}
