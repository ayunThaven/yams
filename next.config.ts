import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Empêche Next de remonter vers un package-lock parent hors du projet.
  outputFileTracingRoot: process.cwd(),

  // Mode standalone pour Docker (optimise la taille de l'image)
  output: 'standalone',

  serverExternalPackages: ['mjml'],

  async headers() {
    return [{
      source: '/images/medals/:digest([a-f0-9]{20}).webp',
      headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    }]
  },

  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'api.dicebear.com',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
