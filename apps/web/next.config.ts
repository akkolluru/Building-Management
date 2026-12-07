import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@repo/shared'],
  poweredByHeader: false,
  allowedDevOrigins: ['127.0.0.1'],
};

export default nextConfig;
