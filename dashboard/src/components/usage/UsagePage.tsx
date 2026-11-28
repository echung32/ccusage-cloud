import { useEffect } from "react";
import { getMe } from "@/lib/api";
import { AppShell } from "../AppShell";

/** Placeholder until Task 11 builds the Usage page. */
export function UsagePage() {
  useEffect(() => {
    // An unauthenticated viewer gets a 401, which redirects to the gateway (lib/api).
    getMe().catch(() => {});
  }, []);
  return (
    <AppShell active="/">
      <h1>Usage</h1>
    </AppShell>
  );
}
