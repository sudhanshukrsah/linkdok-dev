import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const LOCAL_API_ROUTES = {
  '/api/models': './api/models.js',
  '/api/models/refresh': './api/models/refresh.js',
  '/api/chat': './api/chat.js',
  '/api/nvidia': './api/nvidia.js',
  '/api/media/start': './api/media/start.js',
  '/api/media/status': './api/media/status.js',
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return resolve({});
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function localApiPlugin(env) {
  return {
    name: 'linkdok-local-api',
    configureServer(server) {
      for (const [k, v] of Object.entries(env)) {
        if (process.env[k] === undefined) process.env[k] = v;
      }

      server.middlewares.use(async (req, res, next) => {
        const urlObj = new URL(req.url || '/', 'http://localhost');
        const modulePath = LOCAL_API_ROUTES[urlObj.pathname];
        if (!modulePath) return next();

        try {
          req.query = Object.fromEntries(urlObj.searchParams.entries());
          req.body = await readJsonBody(req);

          res.status = (code) => {
            res.statusCode = code;
            return res;
          };
          res.json = (data) => {
            if (!res.headersSent) {
              res.setHeader('Content-Type', 'application/json');
            }
            res.end(JSON.stringify(data));
            return res;
          };
          res.flushHeaders = res.flushHeaders || (() => {});

          const mod = await server.ssrLoadModule(modulePath);
          await mod.default(req, res);
        } catch (err) {
          console.error('[LocalAPI]', urlObj.pathname, err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        }
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [react(), localApiPlugin(env)],
    build: {
      chunkSizeWarningLimit: 1500, // pdfjs-dist worker is ~1MB — expected
      ...(mode === 'production' && {
        // Strip all console.* and debugger statements from production bundle
        minify: 'esbuild',
      }),
    },
    esbuild: {
      // In production: drop console logs and debugger statements entirely
      // In development: keep everything so you can see all logs in VS Code / browser devtools
      drop: mode === 'production' ? ['console', 'debugger'] : [],
    },
    server: {
      proxy: {
        // Local dev proxy: Vite injects the NVIDIA API key server-side (no CORS, key never reaches browser)
        '/nvidia-local': {
          target: 'https://integrate.api.nvidia.com',
          changeOrigin: true,
          rewrite: () => '/v1/chat/completions',
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('Authorization', `Bearer ${env.VITE_NVIDIA_API_KEY}`);
              proxyReq.setHeader('Accept', 'text/event-stream');
            });
          }
        },
        // Local Tavily proxy: lets `npm run dev` use web search without
        // exposing the key to the browser. Production uses /api/search.
        '/tavily-local': {
          target: 'https://api.tavily.com',
          changeOrigin: true,
          rewrite: () => '/search',
          headers: {
            Authorization: `Bearer ${env.TAVILY_API_KEY || env.VITE_TVLY_API_KEY}`,
          },
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('Authorization', `Bearer ${env.TAVILY_API_KEY || env.VITE_TVLY_API_KEY}`);
              proxyReq.setHeader('Accept', 'application/json');
            });
          }
        }
      }
    }
  }
})
