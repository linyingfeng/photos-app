'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const MIME = {
  '.json': 'application/json', '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm', '.js': 'application/javascript',
  '.mjs': 'application/javascript', '.onnx': 'application/octet-stream',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png'
};

/**
 * Tiny read-only static server on 127.0.0.1 for AI models & vendor scripts.
 * Routes:
 *   /models/*  -> models directory (face weights + scene onnx)
 *   /vendor/*  -> renderer/vendor (face-api.js + onnxruntime)
 * Serving over HTTP is required because TF.js/ORT fetch weights & wasm via fetch(),
 * which is unreliable on file:// origins.
 */
class AIServer {
  constructor(routes) {
    this.routes = routes; // { '/models': absPath, '/vendor': absPath }
    this.server = null;
    this.port = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        let urlPath;
        try { urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
        catch (e) { res.writeHead(400).end(); return; }

        // find matching route prefix
        let base = null, rel = null;
        for (const [prefix, dir] of Object.entries(this.routes)) {
          if (urlPath === prefix || urlPath.startsWith(prefix + '/')) {
            base = dir;
            rel = urlPath.slice(prefix.length).replace(/^\/+/, '');
            break;
          }
        }
        if (!base) { res.writeHead(404).end('not found'); return; }

        const realBase = path.resolve(base);
        const target = path.resolve(realBase, rel || '.');
        const normBase = realBase.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const normTarget = target.replace(/\\/g, '/').toLowerCase();
        if (normTarget !== normBase && !normTarget.startsWith(normBase + '/')) { res.writeHead(403).end(); return; }
        fs.realpath(target, (rErr, realTarget) => {
          if (rErr || !realTarget) { res.writeHead(404).end('not found'); return; }
          const normReal = realTarget.replace(/\\/g, '/').toLowerCase();
          if (normReal !== normBase && !normReal.startsWith(normBase + '/')) { res.writeHead(403).end(); return; }
          fs.stat(realTarget, (err, st) => {
            if (err || !st.isFile()) { res.writeHead(404).end('not found'); return; }
            res.writeHead(200, {
              'Content-Type': MIME[path.extname(realTarget).toLowerCase()] || 'application/octet-stream',
              'Content-Length': st.size,
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp'
            });
            fs.createReadStream(realTarget).pipe(res);
          });
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        resolve(this.port);
      });
    });
  }

  close() { if (this.server) this.server.close(); }
  get base() { return `http://127.0.0.1:${this.port}`; }
}

module.exports = AIServer;
