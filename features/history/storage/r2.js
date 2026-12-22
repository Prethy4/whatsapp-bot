// Cloudflare R2 (S3-compatible). The bucket stays private; downloads use 10-minute signed links.
const SIGNED_SECONDS = 600;

function r2Configured(env = process.env) {
  return !!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET);
}

// Generic S3-compatible provider (used for R2 and RustFS). `client` lets tests inject a fake S3 client.
function createS3({ name, bucket, endpoint, region, accessKeyId, secretAccessKey, forcePathStyle, isConfigured, client }) {
  const s3 = require('@aws-sdk/client-s3');
  const c = client || new s3.S3Client({ region, endpoint, forcePathStyle: !!forcePathStyle, credentials: { accessKeyId, secretAccessKey } });
  const asciiName = (n) => String(n || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return {
    name,
    isConfigured,
    async upload(buffer, { key, mime }) {
      await c.send(new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: mime || 'application/octet-stream' }));
      return { objectKey: key };
    },
    async getDownloadUrl(objectKey, { fileName } = {}) {
      const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
      const disposition = fileName ? `inline; filename="${asciiName(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}` : undefined;
      return getSignedUrl(c, new s3.GetObjectCommand({ Bucket: bucket, Key: objectKey, ResponseContentDisposition: disposition }), { expiresIn: SIGNED_SECONDS });
    },
    async get(objectKey) {
      const r = await c.send(new s3.GetObjectCommand({ Bucket: bucket, Key: objectKey }));
      const chunks = [];
      for await (const part of r.Body) chunks.push(Buffer.from(part));
      return Buffer.concat(chunks);
    },
    async remove(objectKey) { await c.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key: objectKey })); },
  };
}

function createR2({ env = process.env, client } = {}) {
  return createS3({ name: 'r2', bucket: env.R2_BUCKET, endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, region: 'auto',
    accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, isConfigured: () => r2Configured(env), client });
}

module.exports = { createR2, createS3, r2Configured, SIGNED_SECONDS };
