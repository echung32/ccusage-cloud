import { useEffect, useState, type ReactNode } from "react";
import { getMe } from "@/lib/api";
import { ErrorState } from "./ui";

export type AuthStatus = "checking" | "ok" | "denied" | "error";

/** True when the gateway has already sent the viewer back (`?returned=1`, set by lib/api). */
function returnedFromGateway(): boolean {
  return new URL(window.location.href).searchParams.get("returned") === "1";
}

/**
 * Checks the session with `/api/me`. A first 401 redirects to the gateway (lib/api) and stays
 * `checking` while the page navigates away. A 401 after the gateway sent the viewer back is
 * `denied`, because lib/api skips the redirect to avoid a loop. Any other failure is `error`.
 */
export function useAuth(): { status: AuthStatus; retry: () => void } {
  const [status, setStatus] = useState<AuthStatus>("checking");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setStatus("checking");
    getMe()
      .then(() => {
        if (current) setStatus("ok");
      })
      .catch((error: Error) => {
        if (!current) return;
        if (error.message !== "unauthenticated") setStatus("error");
        else if (returnedFromGateway()) setStatus("denied");
      });
    return () => {
      current = false;
    };
  }, [attempt]);
  return { status, retry: () => setAttempt((n) => n + 1) };
}

export function NotAuthorized() {
  return (
    <>
      <h2>Not authorized</h2>
      <p>
        Your account isn't permitted to access this app. Contact the owner if
        you think this is a mistake.
      </p>
    </>
  );
}

/** Renders `children` unless the session check is denied or failed. */
export function AuthGuard({ children }: { children: ReactNode }) {
  const { status, retry } = useAuth();
  if (status === "denied")
    return (
      <div className="alert" role="alert">
        <NotAuthorized />
      </div>
    );
  if (status === "error")
    return (
      <ErrorState
        message="We couldn't check your account. Please try again."
        retry={retry}
      />
    );
  return <>{children}</>;
}
