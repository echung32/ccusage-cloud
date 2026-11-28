import { useEffect, useState, type ReactNode } from "react";
import { getMe } from "@/lib/api";
import type { Me } from "@/lib/types";
import { ErrorState } from "./ui";

export type AuthStatus = "checking" | "ok" | "denied" | "error";

/** True when the gateway has already sent the viewer back (`?returned=1`, set by lib/api). */
export function returnedFromGateway(): boolean {
  return new URL(window.location.href).searchParams.get("returned") === "1";
}

/**
 * Checks the session with `/api/me`. A first 401 redirects to the gateway (lib/api) and stays
 * `checking` while the page navigates away. A 401 after the gateway sent the viewer back is
 * `denied`, because lib/api skips the redirect to avoid a loop. Any other failure is `error`.
 * `me` is the `/api/me` body once the status is `ok`.
 */
export function useAuth(): { status: AuthStatus; me: Me | null; retry: () => void } {
  const [status, setStatus] = useState<AuthStatus>("checking");
  const [me, setMe] = useState<Me | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setStatus("checking");
    getMe()
      .then((body) => {
        if (!current) return;
        setMe(body);
        setStatus("ok");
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
  return { status, me, retry: () => setAttempt((n) => n + 1) };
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

/** The denied state: the gateway sent the viewer back still unauthenticated. */
export function DeniedState() {
  return (
    <div className="alert" role="alert">
      <NotAuthorized />
    </div>
  );
}

/**
 * Renders `children` unless the session check is denied or failed. Children render while the
 * check is still running; a function child receives the `/api/me` body (null until it arrives).
 */
export function AuthGuard({
  children,
}: {
  children: ReactNode | ((me: Me | null) => ReactNode);
}) {
  const { status, me, retry } = useAuth();
  if (status === "denied") return <DeniedState />;
  if (status === "error")
    return (
      <ErrorState
        message="We couldn't check your account. Please try again."
        retry={retry}
      />
    );
  return <>{typeof children === "function" ? children(me) : children}</>;
}
