// Node.js < 22.15 has no zstd bindings, which makes undici 8 crash while
// loading its decompress interceptor. Stub the missing pieces so the HTTP
// integration tests can run; responses are never zstd-encoded in tests.
const zlib = require('node:zlib');

if (typeof zlib.createZstdDecompress !== 'function') {
  const unsupported = () => {
    throw new Error('zstd is not supported by this Node.js version');
  };

  zlib.createZstdDecompress = unsupported;
  zlib.createZstdCompress = unsupported;
  zlib.zstdCompressSync = unsupported;
  zlib.zstdDecompressSync = unsupported;
  zlib.constants.ZSTD_d_windowLogMax = 23;
}

// add think as global variable
globalThis.think = {
  config: (name) => {
    if (name === 'domPurify') return {};
  },
};
