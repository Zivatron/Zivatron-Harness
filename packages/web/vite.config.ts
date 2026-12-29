import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const serverTarget = process.env.ZIVATRON_SERVER_URL ?? "http://127.0.0.1:4310";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/acp": {
        target: serverTarget,
        ws: true,
        changeOrigin: true
      },
      "/api": {
        target: serverTarget,
        changeOrigin: true
      }
    }
  }
});
