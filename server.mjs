// server.mjs — Lightweight HTTP Server Entry Point for OpenCode Manager
import http from 'node:http';
import { handleHttpRequest } from './src/api/router.mjs';
import { maybeRunStartupCalibration } from './src/services/calibration-service.mjs';

export const PORT = Number(process.env.OPENCODE_MGR_PORT || 5210);

const server = http.createServer(async (req, res) => {
  try {
    await handleHttpRequest(req, res);
  } catch (err) {
    console.error('[OpenCode Manager] Unhandled HTTP error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }));
    }
  }
});

export function startServer(port = PORT) {
  return new Promise((resolve, reject) => {
    // A detached restart successor starts before the old process exits. Retry
    // only for that successor so a brief EADDRINUSE does not kill the new server.
    const maxRetries = process.env.OPENCODE_MGR_RESTART === '1' ? 40 : 0;
    let retries = 0;

    const onListening = () => {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      console.log(`[OpenCode Manager] Server active on http://127.0.0.1:${port}`);
      // First-launch-per-version upgrade calibration (non-blocking, never
      // throws): audits nodes and migrates dead settings. Safe to be slow.
      maybeRunStartupCalibration().catch(() => {});
      resolve(server);
    };

    const onError = (err) => {
      server.removeListener('listening', onListening);
      if (err.code === 'EADDRINUSE' && retries < maxRetries) {
        retries += 1;
        setTimeout(listen, 250);
        return;
      }
      reject(err);
    };

    const listen = () => {
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    };

    listen();
  });
}

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  startServer();
}
