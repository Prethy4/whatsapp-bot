// Local provider: files on disk under <dataDir>/history-media/
const fs = require('fs');
const path = require('path');

function createLocal({ dataDir }) {
  const root = path.join(dataDir, 'history-media');
  const abs = (key) => {
    const p = path.resolve(root, key);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error('bad key'); // never leave the folder
    return p;
  };
  return {
    name: 'local',
    isConfigured: () => true,
    async upload(buffer, { key }) {
      const p = abs(key);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, buffer);
      return { objectKey: key };
    },
    async getDownloadUrl() { return null; }, // the route streams the file
    async get(objectKey) { return fs.readFileSync(abs(objectKey)); },
    filePath: (objectKey) => abs(objectKey),
    async remove(objectKey) { try { fs.rmSync(abs(objectKey), { force: true }); } catch (_) { /* gone already */ } },
  };
}

module.exports = { createLocal };
