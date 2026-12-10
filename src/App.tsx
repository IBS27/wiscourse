import { ClerkProvider } from "@clerk/clerk-react";
import { AuthProvider } from "@/components/app/auth-provider";
import { RouteError } from "@/components/app/route-error";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

const convexUrl = import.meta.env.VITE_CONVEX_URL as string | undefined;
const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as
  | string
  | undefined;

const router = createRouter({
  routeTree,
  defaultErrorComponent: RouteError,
  defaultPreload: "intent",
  defaultPreloadDelay: 50,
});

// Preload the current route's JS chunk immediately in parallel with Clerk &
// Convex auth handshaking instead of waiting for AuthBoundary to open.
if (typeof window !== "undefined") {
  void router.preloadRoute({ to: window.location.pathname as never }).catch(() => {});
}

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}


function MissingEnv({ names }: { names: string[] }) {
  return (
    <div className="flex min-h-screen items-center justify-center p-8">
      <div className="max-w-md space-y-3 rounded-lg border p-6">
        <h1 className="text-lg font-semibold">Setup needed</h1>
        <p className="text-sm text-muted-foreground">
          Add the missing environment variables to <code>.env.local</code>,
          then restart the dev server:
        </p>
        <ul className="list-inside list-disc font-mono text-sm">
          {names.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">
          See the README for where each value comes from.
        </p>
      </div>
    </div>
  );
}

export default function App() {
  if (!convexUrl || !clerkPublishableKey) {
    return (
      <MissingEnv
        names={[
          ...(convexUrl ? [] : ["VITE_CONVEX_URL"]),
          ...(clerkPublishableKey ? [] : ["VITE_CLERK_PUBLISHABLE_KEY"]),
        ]}
      />
    );
  }
  return (
    <ClerkProvider publishableKey={clerkPublishableKey}>
      <AuthProvider url={convexUrl}>
        <RouterProvider router={router} />
      </AuthProvider>
    </ClerkProvider>
  );
}
