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
      output: {
        format: "es",
        entryFileNames: "preact.js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
