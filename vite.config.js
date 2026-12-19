import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: "web",
  test: {
    environment: "jsdom",
    globals: true,
    css: false,
    setupFiles: ["./src/test/setup.js"],
    include: ["src/**/*.test.{js,jsx}"],
    restoreMocks: true,
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: [".monkeycode-ai.live"],
    proxy: {
      // AI Platform (FastAPI) is a separate service. Route the more specific
      // prefix first so it wins over the catch-all "/api" rule below.
      "/api/v1/ai": {
        target: process.env.AI_API_PROXY_TARGET || "http://127.0.0.1:8000",
        changeOrigin: true,
      },
      "/api": {
        target: process.env.API_PROXY_TARGET || "http://127.0.0.1:3001",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Split the framework (rarely changing) from application code so
        // returning users keep the vendor chunk cached across deploys.
        manualChunks(id) {
          if (id.includes("node_modules")) {
            // the 3D factory (D8) and what it needs are their own chunk, loaded only on /factory (before the "react" rule, which would catch @react-three)
            if (/node_modules[\\/](three|@react-three|postprocessing|n8ao|three-stdlib|three-mesh-bvh|troika-[a-z-]+|maath|meshline|camera-controls|stats-gl|suspend-react|its-fine|react-use-measure|detect-gpu|hls\.js|@mediapipe|@monogrid|tunnel-rat|utility-types|webgl-sdf-generator|bidi-js|zustand)[\\/]/.test(id)) return "vendor-three";
            if (id.includes("react-router")) return "vendor-router";
            if (id.includes("react")) return "vendor-react";
            return "vendor";
          }
          return undefined;
        },
      },
    },
  },
});
