/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        // Ensure /sw.js is served with correct content type and never redirected
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
      {
        // Protect /sw.js from middleware redirects
        source: '/sw.js',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ];
  },
  
  // Ensure middleware ignores /sw.js
  webpack: (config, { isServer }) => {
    if (isServer) {
      // Don't process sw.js through webpack loader rules
      config.externals = config.externals || [];
      config.externals.push('sw.js');
    }
    return config;
  },
  
  // Redirect configurations that explicitly exclude /sw.js
  async redirects() {
    return [
      // Home page redirect - but NOT /sw.js
      {
        source: '/((?!sw\\.js).)*',
        destination: '/',
        permanent: false,
      },
      // Auth redirects - explicitly exclude sw.js
      {
        source: '/((?!sw\\.js).*)',
        destination: '/dashboard',
        permanent: false,
      },
    ];
  },
  
  // Headers to ensure static file serving for sw.js
  async rewrites() {
    return [
      // Ensure sw.js is always served from public
      {
        source: '/sw.js',
        destination: '/sw.js', // Serve from public directory
      },
    ];
  },
};

export default nextConfig;