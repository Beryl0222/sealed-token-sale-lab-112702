import http from 'node:http';
import { SaleSystem } from './sale-system.mjs';
import { SaleError, json } from './errors.mjs';

function sendJson(res, status, body) {
  const payload = JSON.stringify(json(body), null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new SaleError('BODY_TOO_LARGE', 'JSON body is limited to 2 MB');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new SaleError('INVALID_JSON', error.message);
  }
}

function statusForError(error) {
  if (!(error instanceof SaleError)) return 500;
  if (error.code.endsWith('_NOT_FOUND') || error.code === 'IDENTIFIER_NOT_FOUND') return 404;
  if (error.code === 'UNAUTHORIZED_CLAIM') return 403;
  if (error.code.startsWith('ACTION_PAUSED') || error.code.includes('EXCEEDS') || error.code.includes('NOT_') || error.code.includes('MISMATCH')) return 409;
  return 400;
}

/**
 * Minimal zero-dependency HTTP API. It is a local operator/participant facade;
 * all token movement is confined to the in-memory simulated token ledger.
 */
export function createSaleServer(options = {}) {
  let system = options.system ?? new SaleSystem(options.systemOptions ?? {});

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, service: 'sealed-token-sale', rounds: [...system.rounds.keys()] });
      }

      if (req.method === 'GET' && path === '/') {
        return sendJson(res, 200, {
          service: 'sealed-token-sale',
          endpoints: [
            'GET /health',
            'GET /api/rounds',
            'POST /api/rounds',
            'GET /api/rounds/:id',
            'GET /api/rounds/:id/report',
            'GET /api/project/:id/report',
            'GET /api/commits/:id',
            'GET /api/beneficiaries/:id?round=:round',
            'GET /api/payers/:id?round=:round',
            'GET /api/query/:id?round=:round',
            'POST /api/events',
            'POST /api/revise-event',
            'POST /api/session',
          ],
        });
      }

      if (req.method === 'POST' && path === '/api/session') {
        const body = await readBody(req);
        system = new SaleSystem(options.systemOptions ?? {}).loadSession(body.session ?? body);
        return sendJson(res, 200, { ok: true, defaultRoundId: system.defaultRoundId, round: system.getRound() });
      }

      if (req.method === 'POST' && path === '/api/events') {
        const body = await readBody(req);
        const event = body.event ?? body;
        return sendJson(res, 200, system.ingest(event));
      }

      if (req.method === 'POST' && path === '/api/revise-event') {
        const body = await readBody(req);
        return sendJson(res, 200, system.reviseEvent(body.eventId, body.event));
      }

      if (req.method === 'POST' && path === '/api/rounds') {
        const body = await readBody(req);
        return sendJson(res, 201, system.createRound(body));
      }

      const roundMatch = path.match(/^\/api\/rounds\/([^/]+)(?:\/(report|bidders))?$/);
      if (roundMatch) {
        const roundId = decodeURIComponent(roundMatch[1]);
        const sub = roundMatch[2];
        if (req.method === 'POST' && sub === 'bidders') {
          return sendJson(res, 201, system.registerBidder(roundId, await readBody(req)));
        }
        if (req.method === 'GET' && sub === 'report') return sendJson(res, 200, system.getProjectReport(roundId));
        if (req.method === 'GET' && !sub) return sendJson(res, 200, system.getRound(roundId));
      }

      if (req.method === 'GET' && path === '/api/rounds') {
        return sendJson(res, 200, { rounds: [...system.rounds.keys()].map((id) => system.getRound(id)) });
      }

      const projectMatch = path.match(/^\/api\/projects?\/([^/]+)\/report$/);
      if (projectMatch && req.method === 'GET') {
        return sendJson(res, 200, system.getProjectReport(decodeURIComponent(projectMatch[1])));
      }

      const commitMatch = path.match(/^\/api\/commits\/([^/]+)$/);
      if (commitMatch && req.method === 'GET') {
        return sendJson(res, 200, system.getCommit(decodeURIComponent(commitMatch[1])));
      }

      const beneficiaryMatch = path.match(/^\/api\/beneficiaries\/([^/]+)$/);
      if (beneficiaryMatch && req.method === 'GET') {
        return sendJson(res, 200, system.getBeneficiaryPosition(decodeURIComponent(beneficiaryMatch[1]), url.searchParams.get('round') ?? system.defaultRoundId));
      }

      const payerMatch = path.match(/^\/api\/payers\/([^/]+)$/);
      if (payerMatch && req.method === 'GET') {
        return sendJson(res, 200, system.getPayerPosition(decodeURIComponent(payerMatch[1]), url.searchParams.get('round') ?? system.defaultRoundId));
      }

      const queryMatch = path.match(/^\/api\/query\/([^/]+)$/);
      if (queryMatch && req.method === 'GET') {
        return sendJson(res, 200, system.query(decodeURIComponent(queryMatch[1]), url.searchParams.get('round') ?? system.defaultRoundId));
      }

      return sendJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', path });
    } catch (error) {
      const status = statusForError(error);
      if (error instanceof SaleError) return sendJson(res, status, error.toJSON());
      console.error(error);
      return sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: String(error?.message ?? error) });
    }
  };

  const server = http.createServer(handler);
  server.saleSystem = system;
  server.replaceSystem = (next) => {
    system = next;
    server.saleSystem = next;
  };
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? process.argv.find((a) => a.startsWith('--port='))?.split('=')[1] ?? 3210);
  const fixture = process.env.FIXTURE ?? 'fixtures/session.json';
  const options = {};
  if (fixture && fixture !== 'none') {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const file = path.resolve(process.cwd(), fixture);
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    options.system = new SaleSystem().loadSession(data);
  }
  const server = createSaleServer(options);
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    console.log(JSON.stringify({ service: 'sealed-token-sale', address, fixture: fixture === 'none' ? null : fixture }));
  });
}
