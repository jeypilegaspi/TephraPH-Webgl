import { defineConfig, Plugin } from 'vite';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import ffmpegStatic from 'ffmpeg-static';

interface FfmpegSession {
  proc: ChildProcessWithoutNullStreams;
  outPath: string;
  stderr: string;
  exitPromise: Promise<number>;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function writeFrameWithBackpressure(
  stream: NodeJS.WritableStream,
  buf: Buffer
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      stream.off('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      stream.off('error', onError);
      resolve();
    };
    stream.once('error', onError);
    if (stream.write(buf)) {
      stream.off('error', onError);
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function createFfmpegMiddleware() {
  const ffmpegPath = typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)
    ? ffmpegStatic
    : null;
  const sessions = new Map<string, FfmpegSession>();

  const cleanupSession = (id: string, killProc = false) => {
    const sess = sessions.get(id);
    if (!sess) return;
    sessions.delete(id);
    if (killProc && !sess.proc.killed) {
      sess.proc.kill('SIGKILL');
    }
    fs.promises.unlink(sess.outPath).catch(() => {});
  };

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ): Promise<void> => {
    const urlStr = req.url ?? '';
    if (!urlStr.startsWith('/api/ffmpeg/')) {
      next();
      return;
    }

    const parsed = new URL(urlStr, 'http://localhost');
    const route = parsed.pathname;

    try {
      if (route === '/api/ffmpeg/status' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            available: Boolean(ffmpegPath),
            encoder: ffmpegPath ? 'ffmpeg-static (H.264 MP4)' : null,
          })
        );
        return;
      }

      if (!ffmpegPath) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'FFmpeg binary not available on server.' }));
        return;
      }

      if (route === '/api/ffmpeg/start' && req.method === 'POST') {
        const raw = await readRequestBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          fps?: number;
          crf?: number;
        };
        const fps = Math.max(15, Math.min(60, Number(body.fps) || 30));
        const crf = Math.max(12, Math.min(28, Number(body.crf) || 17));

        const sessionId = crypto.randomUUID();
        const outPath = path.join(os.tmpdir(), `tephraph_${sessionId}.mp4`);

        const args = [
          '-y',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          '-framerate',
          String(fps),
          '-i',
          'pipe:0',
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          String(crf),
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          outPath,
        ];

        const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', (d: Buffer) => {
          stderr = (stderr + d.toString('utf8')).slice(-4000);
        });

        const exitPromise = new Promise<number>((resolve, reject) => {
          proc.on('error', reject);
          proc.on('close', (code) => resolve(code ?? 1));
        });

        sessions.set(sessionId, { proc, outPath, stderr, exitPromise });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ sessionId }));
        return;
      }

      if (route === '/api/ffmpeg/frame' && req.method === 'POST') {
        const id = parsed.searchParams.get('id') ?? '';
        const sess = sessions.get(id);
        if (!sess) {
          res.statusCode = 404;
          res.end('Unknown FFmpeg session');
          return;
        }
        const frameBuf = await readRequestBody(req);
        if (frameBuf.length > 0 && !sess.proc.stdin.destroyed) {
          await writeFrameWithBackpressure(sess.proc.stdin, frameBuf);
        }
        res.statusCode = 204;
        res.end();
        return;
      }

      if (route === '/api/ffmpeg/finish' && req.method === 'POST') {
        const id = parsed.searchParams.get('id') ?? '';
        const sess = sessions.get(id);
        if (!sess) {
          res.statusCode = 404;
          res.end('Unknown FFmpeg session');
          return;
        }

        if (!sess.proc.stdin.destroyed) {
          sess.proc.stdin.end();
        }
        const exitCode = await sess.exitPromise;
        if (exitCode !== 0 || !fs.existsSync(sess.outPath)) {
          const errLog = sess.stderr;
          cleanupSession(id, false);
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: `FFmpeg failed (code ${exitCode}): ${errLog}` }));
          return;
        }

        const mp4 = await fs.promises.readFile(sess.outPath);
        cleanupSession(id, false);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', String(mp4.length));
        res.end(mp4);
        return;
      }

      if (route === '/api/ffmpeg/abort' && req.method === 'POST') {
        const id = parsed.searchParams.get('id') ?? '';
        cleanupSession(id, true);
        res.statusCode = 204;
        res.end();
        return;
      }

      res.statusCode = 404;
      res.end('Not found');
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'FFmpeg server error' }));
    }
  };
}

function ffmpegVideoPlugin(): Plugin {
  const middleware = createFfmpegMiddleware();
  return {
    name: 'tephraph-ffmpeg-encoder',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [ffmpegVideoPlugin()],
  server: {
    port: 5173,
    open: false,
  },
});
