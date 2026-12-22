// Picks the storage provider. STORAGE_PROVIDER=r2|cloudinary|rustfs|local (default r2).
// A provider with missing settings is "unavailable": callers fall back to local files and warn once.
const { createLocal } = require('./local');
const { createR2, r2Configured } = require('./r2');
const { createCloudinary, cloudinaryConfigured } = require('./cloudinary');
const { createRustfs, rustfsConfigured } = require('./rustfs');

const NAMES = ['r2', 'cloudinary', 'rustfs', 'local'];

// overrides: { r2, cloudinary, local } ready-made provider objects (used by tests)
function createStorage({ dataDir, env = process.env, overrides = {} }) {
  const cache = {};
  const configured = (name) => {
    if (overrides[name]) return true;
    if (name === 'r2') return r2Configured(env);
    if (name === 'cloudinary') return cloudinaryConfigured(env);
    if (name === 'rustfs') return rustfsConfigured(env);
    return name === 'local';
  };
  const get = (name) => {
    if (!NAMES.includes(name) || !configured(name)) return null;
    if (!cache[name]) cache[name] = overrides[name] || (name === 'r2' ? createR2({ env }) : name === 'cloudinary' ? createCloudinary({ env }) : name === 'rustfs' ? createRustfs({ env }) : createLocal({ dataDir }));
    return cache[name];
  };
  const want = String(env.STORAGE_PROVIDER || 'r2').toLowerCase();
  const selectedName = NAMES.includes(want) ? want : 'r2';
  return { get, selectedName, selected: () => get(selectedName), local: () => get('local') };
}

module.exports = { createStorage, NAMES };
