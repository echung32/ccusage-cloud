import { copyFileSync } from "node:fs";
import { defineConfig } from "astro/config";
import react from "@astrojs/react";

// The dashboard ships code ported from T3 Code (MIT): serve the notices as a static asset, linked
// from the footer.
const thirdPartyNotices = {
  name: "third-party-notices",
  hooks: {
    "astro:build:done": ({ dir }) => {
      copyFileSync(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), new URL("THIRD_PARTY_NOTICES.txt", dir));
    },
  },
};

export default defineConfig({
  output: "static",
  integrations: [react(), thirdPartyNotices],
});
