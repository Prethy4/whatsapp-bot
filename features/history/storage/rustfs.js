// RustFS (self-hosted, S3-compatible, e.g. a Docker container). Path-style addressing, private bucket, 10-minute signed links.
const { createS3 } = require('./r2');

function rustfsConfigured(env = process.env) {
  return !!(env.RUSTFS_ENDPOINT && env.RUSTFS_ACCESS_KEY && env.RUSTFS_SECRET_KEY && env.RUSTFS_BUCKET);
}

function createRustfs({ env = process.env, client } = {}) {
  return createS3({ name: 'rustfs', bucket: env.RUSTFS_BUCKET, endpoint: env.RUSTFS_ENDPOINT, region: env.RUSTFS_REGION || 'us-east-1', forcePathStyle: true,
    accessKeyId: env.RUSTFS_ACCESS_KEY, secretAccessKey: env.RUSTFS_SECRET_KEY, isConfigured: () => rustfsConfigured(env), client });
}

module.exports = { createRustfs, rustfsConfigured };
