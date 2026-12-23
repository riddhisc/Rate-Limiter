import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [preact()],
  publicDir: false,
  build: {
    outDir: "dist/web/preact",
    emptyOutDir: true,
    manifest: false,
    rollupOptions: {
      input: "web/preact/src/main.tsx",
      preserveEntrySignatures: "exports-only",
      // Match only the dashboard's served module paths (/paths.js and /app/<name>.js), never
      // filesystem paths under /app/ (such as Docker's WORKDIR /app/node_modules/...).
      external: (id) => id === "/paths.js" || /^\/app\/[a-z][a-z-]*\.js$/.test(id),
      output: {
        format: "es",
        entryFileNames: "preact.js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
