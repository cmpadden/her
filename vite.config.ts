import { eveVite } from "eve/vite";
import { defineConfig } from "vite";

// Social previews need absolute URLs. Vercel provides the production domain.
const domain = process.env.VERCEL_PROJECT_PRODUCTION_URL;

export default defineConfig({
  plugins: [
    eveVite(),
    {
      name: "absolute-og-image",
      transformIndexHtml: (html) =>
        domain ? html.replaceAll('content="/her-og.jpg"', `content="https://${domain}/her-og.jpg"`) : html,
    },
    {
      name: "voice-websocket",
      configResolved(config) {
        // eveVite sets the dynamic HTTP target; also forward the upgrade
        // and keep the browser's Host for the channel's Origin check.
        for (const server of [config.server, config.preview]) {
          const proxy = server.proxy?.["/eve/v1"];
          if (proxy && typeof proxy !== "string") {
            proxy.ws = true;
            proxy.changeOrigin = false;
          }
        }
      },
    },
  ],
});
