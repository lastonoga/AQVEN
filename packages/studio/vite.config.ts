import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: {
		conditions: [
			"@aqven/source",
			"module",
			"browser",
			"development|production",
		],
		alias: {
			"@": path.resolve(__dirname, "./src"),
		},
	},
	server: {
		port: 5173,
		proxy: {
			// Phase B: runtime JSON API (packages/runtime/src/api, port 4174).
			// studio dev runs on :5199 (vite --port 5199); the proxy makes
			// /api same-origin so no CORS is needed in the browser.
			"/api": {
				target: "http://localhost:4174",
				changeOrigin: true,
			},
		},
	},
	preview: {
		proxy: {
			"/api": {
				target: "http://localhost:4174",
				changeOrigin: true,
			},
		},
	},
});
