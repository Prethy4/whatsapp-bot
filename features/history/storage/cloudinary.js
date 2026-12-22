// Cloudinary. Everything is uploaded as type 'authenticated' (never public).
//   images -> 'image'; video AND voice -> 'video'; documents and everything else -> 'raw'
// object key stored in the media table: "<resource_type>|<format>|<public_id>"
const SIGNED_SECONDS = 600;

function cloudinaryConfigured(env = process.env) {
  return !!(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
}

const resourceTypeOf = (kind) => (kind === 'image' ? 'image' : kind === 'video' || kind === 'voice' ? 'video' : 'raw');

class SizeRejected extends Error {}

// `cloudinary` lets tests inject a fake (uploader.upload_stream, utils.private_download_url, uploader.destroy)
function createCloudinary({ env = process.env, cloudinary } = {}) {
  let cl = cloudinary;
  if (!cl) {
    cl = require('cloudinary').v2;
    cl.config({ cloud_name: env.CLOUDINARY_CLOUD_NAME, api_key: env.CLOUDINARY_API_KEY, api_secret: env.CLOUDINARY_API_SECRET, secure: true });
  }
  const parse = (objectKey) => {
    const i = objectKey.indexOf('|'), j = objectKey.indexOf('|', i + 1);
    return { resourceType: objectKey.slice(0, i), format: objectKey.slice(i + 1, j), publicId: objectKey.slice(j + 1) };
  };
  return {
    name: 'cloudinary',
    isConfigured: () => cloudinaryConfigured(env),
    async upload(buffer, { key, fileName, kind }) {
      const resourceType = resourceTypeOf(kind);
      const dot = key.lastIndexOf('.');
      const ext = dot > key.lastIndexOf('/') ? key.slice(dot + 1) : '';
      const publicId = resourceType === 'raw' ? key : (ext ? key.slice(0, dot) : key);
      const safe = String(fileName || '').replace(/[=|]/g, '_');
      const opts = { resource_type: resourceType, type: 'authenticated', public_id: publicId, overwrite: true, context: safe ? `filename=${safe}` : undefined };
      const res = await new Promise((resolve, reject) => {
        const s = cl.uploader.upload_stream(opts, (err, r) => (err ? reject(err) : resolve(r)));
        s.end(buffer);
      }).catch((e) => {
        const m = String((e && (e.message || (e.error && e.error.message))) || e);
        if (/too large|file size|exceeds|maximum/i.test(m)) throw new SizeRejected(m);
        throw e;
      });
      const format = resourceType === 'raw' ? '' : (res && res.format) || ext || '';
      return { objectKey: `${resourceType}|${format}|${(res && res.public_id) || publicId}` };
    },
    async getDownloadUrl(objectKey) {
      const { resourceType, format, publicId } = parse(objectKey);
      return cl.utils.private_download_url(publicId, format, {
        resource_type: resourceType, type: 'authenticated', attachment: false,
        expires_at: Math.floor(Date.now() / 1000) + SIGNED_SECONDS,
      });
    },
    async get(objectKey) {
      const r = await fetch(await this.getDownloadUrl(objectKey));
      if (!r.ok) throw new Error(`download ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    },
    async remove(objectKey) {
      const { resourceType, publicId } = parse(objectKey);
      await cl.uploader.destroy(publicId, { resource_type: resourceType, type: 'authenticated', invalidate: true });
    },
  };
}

module.exports = { createCloudinary, cloudinaryConfigured, resourceTypeOf, SizeRejected };
