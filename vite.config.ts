import path from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";

/** Injects <link rel="preconnect"> for Convex and Clerk origins from env at build time. */
function originPreconnects(env: Record<string, string>): Plugin {
  const origins: string[] = [];
  if (env.VITE_CONVEX_URL) {
    try {
      origins.push(new URL(env.VITE_CONVEX_URL).origin);
    } catch {
      /* ignore malformed env */
    }
  }
  const pk = env.VITE_CLERK_PUBLISHABLE_KEY;
  if (pk) {
    const encoded = pk.replace(/^pk_(?:test|live)_/, "");
    try {
      const host = Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "");
      if (host.includes(".")) origins.push(`https://${host}`);
    } catch {
      /* ignore malformed key */
    }
  }
  return {
    name: "wiscourse-preconnects",
    transformIndexHtml() {
      return origins.map((href) => ({
        tag: "link",
        attrs: { rel: "preconnect", href, crossorigin: "" },
        injectTo: "head-prepend" as const,
      }));
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  return {
    plugins: [
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
      originPreconnects(env),
    ],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
  };
});
