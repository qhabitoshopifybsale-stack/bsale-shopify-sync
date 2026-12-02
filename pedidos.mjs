// Descuenta en Bsale los pedidos pagados de Shopify (una "consumo" de stock por pedido).
// Uso:
//   node pedidos.mjs              -> registra consumos en Bsale
//   node pedidos.mjs --dry-run    -> solo muestra qué descontaría
// Primera corrida (sin estado previo): empieza desde ahora, NO retrocede. Así no se descuentan pedidos viejos.
// Requiere Node.js 18+ (sin dependencias).

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, '.env'));

const BSALE_TOKEN = required('BSALE_ACCESS_TOKEN');
const SHOP_DOMAIN = required('SHOPIFY_STORE_DOMAIN');
const SHOP_STATIC_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN || null;
const SHOP_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || null;
const SHOP_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || null;
if (!SHOP_STATIC_TOKEN && !(SHOP_CLIENT_ID && SHOP_CLIENT_SECRET)) {
  throw new Error('Configura SHOPIFY_ACCESS_TOKEN o SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET en .env');
}
const SHOP_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-07';
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';
// Registros detallados (nombres de pedido y SKU). Solo activar con el repositorio privado.
const VERBOSE = process.env.LOG_DETALLE === 'true';

// Oficina de Bsale desde la que salen las ventas web (primera del mapa)
const LOCATION_MAP = JSON.parse(readFileSync(path.join(ROOT, 'config', 'location-map.json'), 'utf8'));
const OFFICE_ID = Object.keys(LOCATION_MAP).filter((k) => !k.startsWith('_'))[0];

const BSALE_BASE = 'https://api.bsale.io/v1';
const STATE_DIR = path.join(ROOT, 'estado');
const STATE_FILE = path.join(STATE_DIR, 'pedidos.json');
const MAX_PROCESSED = 5000; // límite de IDs guardados

// ---------- Principal ----------
async function main() {
  log('INFO', `Inicio pedidos. dry-run=${DRY_RUN}. Oficina Bsale: ${OFFICE_ID}`);

  const state = loadState();
  const isFirstRun = !state.lastCheck;
  const since = state.lastCheck || new Date().toISOString();
  const processed = new Set(state.processed);

  const runStart = new Date().toISOString(); // pedidos creados después de esta hora se revisan en la próxima corrida
  const orders = await fetchPaidOrdersSince(since);
  const pending = orders.filter((o) => !processed.has(o.id));
  log('INFO', `Pedidos pagados desde ${since}: ${orders.length}. Pendientes: ${pending.length}.`);

  if (isFirstRun) {
    log('INFO', 'Primera corrida: se fija el punto de partida y no se descuenta nada.');
    if (!DRY_RUN) saveState({ lastCheck: new Date().toISOString(), processed: [...processed] });
    return;
  }

  let done = 0;
  for (const order of pending) {
    const details = order.lines.map((l) => ({ quantity: l.quantity, code: l.sku }));
    if (details.length === 0) {
      log('WARN', 'Un pedido no tiene líneas con SKU; se omite');
      processed.add(order.id);
      if (!DRY_RUN) saveState({ lastCheck: state.lastCheck, processed: [...processed].slice(-MAX_PROCESSED) });
      continue;
    }
    if (DRY_RUN) {
      log('DRY', `Pedido ${order.name}: descontaría ${details.map((d) => `${d.quantity}x ${d.code}`).join(', ')}`);
      continue;
    }
    await postConsumption(order, details);
    if (VERBOSE) log('INFO', `Pedido ${order.name} descontado: ${details.map((d) => `${d.quantity}x ${d.code}`).join(', ')}`);
    processed.add(order.id);
    done++;
    // Se guarda después de cada pedido: si la corrida falla más adelante, no se vuelve a descontar
    saveState({ lastCheck: state.lastCheck, processed: [...processed].slice(-MAX_PROCESSED) });
  }

  if (!DRY_RUN) {
    saveState({ lastCheck: runStart, processed: [...processed].slice(-MAX_PROCESSED) });
  }
  log('INFO', `Listo. Descontados: ${done}${DRY_RUN ? ' (dry-run, nada escrito)' : ''}.`);
}

// ---------- Bsale ----------
async function postConsumption(order, details) {
  const res = await withRetry(async () => {
    const r = await fetch(`${BSALE_BASE}/stocks/consumptions.json`, {
      method: 'POST',
      headers: {
        access_token: BSALE_TOKEN,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        officeId: Number(OFFICE_ID),
        note: `Venta web Shopify ${order.name}`,
        details,
      }),
    });
    if (r.status === 429) throw new RetryableError('Bsale 429 consumptions');
    if (!r.ok) throw new Error(`Bsale ${r.status} al registrar un pedido: ${await r.text()}`);
    return r;
  });
  return res.json();
}

// ---------- Shopify ----------
let cachedShopToken = null;
let cachedShopTokenExpiresAt = 0;

async function getShopifyToken() {
  if (SHOP_STATIC_TOKEN) return SHOP_STATIC_TOKEN;
  if (cachedShopToken && Date.now() < cachedShopTokenExpiresAt - 60_000) return cachedShopToken;
  const res = await fetch(`https://${SHOP_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: SHOP_CLIENT_ID,
      client_secret: SHOP_CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) throw new Error(`Shopify token ${res.status}: ${await res.text()}`);
  const json = await res.json();
  cachedShopToken = json.access_token;
  cachedShopTokenExpiresAt = Date.now() + (json.expires_in ?? 86399) * 1000;
  return cachedShopToken;
}

async function shopifyGraphQL(query, variables) {
  return withRetry(async () => {
    const res = await fetch(`https://${SHOP_DOMAIN}/admin/api/${SHOP_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: {
        'X-Shopify-Access-Token': await getShopifyToken(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 429) throw new RetryableError('Shopify 429');
    const json = await res.json();
    if (!res.ok || json.errors) {
      throw new Error(`Shopify error: ${JSON.stringify(json.errors || res.status)}`);
    }
    return json.data;
  });
}

// Pedidos pagados creados desde una fecha. Solo se toman los que no están cancelados.
async function fetchPaidOrdersSince(sinceIso) {
  const out = [];
  let after = null;
  const q = `financial_status:paid created_at:>=${sinceIso}`;
  while (true) {
    const data = await shopifyGraphQL(
      `query($q: String, $after: String) {
         orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT) {
           pageInfo { hasNextPage endCursor }
           nodes {
             id name cancelledAt
             lineItems(first: 100) { nodes { quantity sku } }
           }
         }
       }`,
      { q, after }
    );
    for (const o of data.orders.nodes) {
      if (o.cancelledAt) continue;
      out.push({
        id: o.id,
        name: o.name,
        lines: o.lineItems.nodes
          .filter((l) => l.sku)
          .map((l) => ({ sku: l.sku, quantity: l.quantity })),
      });
    }
    if (!data.orders.pageInfo.hasNextPage) break;
    after = data.orders.pageInfo.endCursor;
  }
  return out;
}

// ---------- Estado ----------
function loadState() {
  if (!existsSync(STATE_FILE)) return { lastCheck: null, processed: [] };
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ---------- Utilidades ----------
class RetryableError extends Error {}

async function withRetry(fn, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof RetryableError) || i >= attempts) throw err;
      const wait = 1000 * 2 ** i;
      log('WARN', `${err.message}. Reintento en ${wait} ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable ${name} en .env`);
  return v;
}

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

function log(level, msg) {
  console.log(`${new Date().toISOString()} [${level}] ${msg}`);
}

// Se ejecuta al final, cuando todas las variables ya están inicializadas
main().catch((err) => {
  log('ERROR', err.message);
  process.exit(1);
});
