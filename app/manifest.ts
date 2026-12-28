import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "CountaDocs",
    short_name: "CountaDocs",
    description: "A simpler way to collect and organize accounting documents.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#168447",
    icons: [
      {
        src: "/countadocs-pwa-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/countadocs-pwa-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
