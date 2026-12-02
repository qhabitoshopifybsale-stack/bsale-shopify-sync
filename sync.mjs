// Sincroniza el stock disponible de Bsale (fuente de verdad) hacia Shopify.
// Uso:
//   node sync.mjs              -> aplica los cambios
//   node sync.mjs --dry-run    -> solo muestra lo que cambiaría
// Requiere Node.js 18+ (usa fetch nativo, sin dependencias).

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// ---------- Configuración ----------
loadEnv(path.join(ROOT, '.env'));

const BSALE_TOKEN = required('BSALE_ACCESS_TOKEN');
const SHOP_DOMAIN = required('SHOPIFY_STORE_DOMAIN'); // ej. mitienda.myshopify.com
// Opción A: token fijo (shpat_...). Opción B: ID y secreto de cliente (se pide un token nuevo cada 24 h).
const SHOP_STATIC_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN || null;
const SHOP_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || null;
const SHOP_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || null;
if (!SHOP_STATIC_TOKEN && !(SHOP_CLIENT_ID && SHOP_CLIENT_SECRET)) {
  throw new Error('Configura SHOPIFY_ACCESS_TOKEN o SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET en .env');
}
const SHOP_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-07';
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';
// Registros detallados (SKU y cantidades). Solo activar con el repositorio privado.
const VERBOSE = process.env.LOG_DETALLE === 'true';

// Mapeo: id de oficina en Bsale -> id de ubicación en Shopify
const LOCATION_MAP = JSON.parse(
  readFileSync(path.join(ROOT, 'config', 'location-map.json'), 'utf8')
);
const OFFICE_IDS = Object.keys(LOCATION_MAP).filter((k) => !k.startsWith('_'));

const BSALE_BASE = 'https://api.bsale.io/v1';
const PAGE_SIZE = 50; // máximo permitido por Bsale
const SHOPIFY_BATCH = 100; // cantidades por mutación

// Normaliza SKU para comparar: sin espacios y en mayúsculas (Bsale y Shopify los escriben distinto a veces)
const normSku = (s) => String(s).replace(/\s+/g, '').toUpperCase();

// ---------- Principal ----------
async function main() {
  log('INFO', `Inicio. dry-run=${DRY_RUN}. Oficinas: ${OFFICE_IDS.join(', ')}`);

  const changes = []; // { inventoryItemId, locationId, quantity, sku }
  let skipped = 0;

  const shopifyItemBySku = await loadShopifyInventoryItems();
  log('INFO', `Variantes en Shopify con SKU: ${shopifyItemBySku.size}`);
  let notInShopify = 0;
  let unchanged = 0; // SKU que ya tienen la cantidad correcta en Shopify
  const seenSkus = new Set(); // SKU que sí tienen registro de stock en Bsale

  for (const officeId of OFFICE_IDS) {
    const locationId = LOCATION_MAP[officeId];
    const stocks = await fetchStocksForOffice(officeId);
    log('INFO', `Oficina Bsale ${officeId}: ${stocks.length} registros de stock`);

    for (const stock of stocks) {
      // El código viene en la misma consulta (expand=[variant]), sin llamadas extra
      const sku = stock.variant?.code ? normSku(stock.variant.code) : null;
      if (!sku) {
        skipped++;
        continue;
      }
      seenSkus.add(sku);
      const item = shopifyItemBySku.get(sku);
      if (!item) {
        notInShopify++; // producto de Bsale que no está publicado en Shopify
        continue;
      }
      const quantity = Math.max(0, Math.floor(Number(stock.quantityAvailable) || 0));
      if (item.levels.get(locationId) === quantity) {
        unchanged++; // ya tiene esa cantidad en Shopify: no se escribe
        continue;
      }
      changes.push({ sku, inventoryItemId: item.inventoryItemId, locationId, quantity, actual: item.levels.get(locationId) ?? null });
    }
  }

  // Productos publicados en Shopify sin registro de stock en Bsale: se dejan en 0
  // (Shopify tiene una sola ubicación con stock en esta tienda; se usa la primera del mapa)
  const defaultLocationId = LOCATION_MAP[OFFICE_IDS[0]];
  let zeroed = 0;
  for (const [sku, item] of shopifyItemBySku) {
    if (!seenSkus.has(sku)) {
      if (item.levels.get(defaultLocationId) === 0) {
        unchanged++; // ya está en 0
        continue;
      }
      changes.push({ sku, inventoryItemId: item.inventoryItemId, locationId: defaultLocationId, quantity: 0, actual: item.levels.get(defaultLocationId) ?? null });
      zeroed++;
    }
  }

  log(
    'INFO',
    `Cambios a aplicar: ${changes.length} (de ellos ${zeroed} en 0 por no tener stock en Bsale). Sin cambio (ya iguales): ${unchanged}. No publicados en Shopify: ${notInShopify}. Sin SKU: ${skipped}.`
  );

  if (DRY_RUN) {
    // Archivo para revisar: un renglón por cambio previsto
    const csvPath = path.join(ROOT, 'estado', 'cambios_previstos.csv');
    mkdirSync(path.dirname(csvPath), { recursive: true });
    const rows = ['SKU;Actual en Shopify;Nuevo;Ubicacion', ...changes.map((c) => `${c.sku};${c.actual ?? 'sin nivel'};${c.quantity};${c.locationId}`)];
    writeFileSync(csvPath, '﻿' + rows.join('\n'), 'utf8');
    log('DRY', `Detalle completo en ${csvPath}`);
    for (const c of changes.slice(0, 20)) {
      log('DRY', `SKU ${c.sku} -> ${c.quantity} en ${c.locationId}`);
    }
    if (changes.length > 20) log('DRY', `... y ${changes.length - 20} más`);
    return;
  }

  // Respaldo antes de escribir: valor de Shopify antes y después, por SKU y ubicación
  const backup = saveBackup(changes, shopifyItemBySku);
  log('INFO', `Respaldo guardado en ${backup.file}`);

  // Detalle en el registro antes de escribir: antes y después de cada SKU
  if (VERBOSE) {
    for (const [sku, antes, despues, loc] of backup.rows.slice(1)) {
      const estado = antes === despues ? 'sin cambio' : 'CAMBIA';
      log('INFO', `SKU ${sku} | antes ${antes} | después ${despues} | ${loc} | ${estado}`);
    }
  }

  let applied = 0;
  for (let i = 0; i < changes.length; i += SHOPIFY_BATCH) {
    const batch = changes.slice(i, i + SHOPIFY_BATCH);
    const errors = await setInventoryQuantities(batch);
    applied += batch.length - errors;
    if (errors) log('WARN', `Lote ${i / SHOPIFY_BATCH + 1}: ${errors} errores de Shopify`);
  }
  log('INFO', `Listo. Aplicados: ${applied} de ${changes.length}.`);
}

// ---------- Bsale ----------
async function bsaleGet(pathAndQuery) {
  return withRetry(async () => {
    const res = await fetch(`${BSALE_BASE}${pathAndQuery}`, {
      headers: { access_token: BSALE_TOKEN, Accept: 'application/json' },
    });
    if (res.status === 429) throw new RetryableError(`Bsale 429 ${pathAndQuery}`);
    if (!res.ok) throw new Error(`Bsale ${res.status} en ${pathAndQuery}: ${await res.text()}`);
    return res.json();
  });
}

async function fetchStocksForOffice(officeId) {
  const all = [];
  let offset = 0;
  while (true) {
    const page = await bsaleGet(
      `/stocks.json?officeid=${officeId}&limit=${PAGE_SIZE}&offset=${offset}&expand=[variant]`
    );
    all.push(...(page.items || []));
    offset += PAGE_SIZE;
    if (!page.items?.length || offset >= page.count) break;
  }
  return all;
}

// ---------- Shopify ----------
let cachedShopToken = null;
let cachedShopTokenExpiresAt = 0;

// Devuelve el token de Shopify: el fijo si existe, o uno nuevo por client credentials (cacheado).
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
  log('INFO', 'Token de Shopify obtenido con client credentials');
  return cachedShopToken;
}

async function shopifyGraphQL(query, variables) {
  return withRetry(async () => {
    const res = await fetch(
      `https://${SHOP_DOMAIN}/admin/api/${SHOP_API_VERSION}/graphql.json`,
      {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': await getShopifyToken(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, variables }),
      }
    );
    if (res.status === 429) throw new RetryableError('Shopify 429');
    const json = await res.json();
    if (!res.ok || json.errors) {
      throw new Error(`Shopify error: ${JSON.stringify(json.errors || res.status)}`);
    }
    return json.data;
  });
}

// Lee todas las variantes de Shopify una sola vez y arma un mapa SKU -> inventoryItemId
async function loadShopifyInventoryItems() {
  const map = new Map();
  let after = null;
  while (true) {
    const data = await shopifyGraphQL(
      `query($after: String) {
         productVariants(first: 250, after: $after) {
           pageInfo { hasNextPage endCursor }
           nodes {
             sku
             inventoryItem {
               id
               inventoryLevels(first: 20) {
                 nodes { location { id } quantities(names: ["available"]) { name quantity } }
               }
             }
           }
         }
       }`,
      { after }
    );
    for (const n of data.productVariants.nodes) {
      if (!n.sku || !n.inventoryItem?.id) continue;
      // Cantidad disponible actual por ubicación, para no escribir valores que ya son iguales
      const levels = new Map();
      for (const lv of n.inventoryItem.inventoryLevels?.nodes || []) {
        const avail = lv.quantities?.find((q) => q.name === 'available');
        if (avail) levels.set(lv.location.id, avail.quantity);
      }
      map.set(normSku(n.sku), { inventoryItemId: n.inventoryItem.id, levels });
    }
    if (!data.productVariants.pageInfo.hasNextPage) break;
    after = data.productVariants.pageInfo.endCursor;
  }
  return map;
}

async function setInventoryQuantities(batch) {
  const data = await shopifyGraphQL(
    `mutation($input: InventorySetQuantitiesInput!) {
       inventorySetQuantities(input: $input) @idempotent(key: "${randomUUID()}") {
         userErrors { field message code }
       }
     }`,
    {
      input: {
        name: 'available',
        reason: 'correction',
        // Si el valor cambió en Shopify desde que se leyó, Shopify rechaza ese SKU y no lo sobrescribe
        quantities: batch.map((c) => ({
          inventoryItemId: c.inventoryItemId,
          locationId: c.locationId,
          quantity: c.quantity,
          changeFromQuantity: c.actual ?? null,
        })),
      },
    }
  );
  const errors = data.inventorySetQuantities.userErrors || [];
  for (const e of errors.slice(0, 5)) log('WARN', `Shopify userError: ${e.message} (${e.code})`);
  return errors.length;
}

// ---------- Respaldo ----------
// Escribe historial/AAAA-MM-DDTHH-MM-SS.csv con el valor de Shopify antes y después de la corrida
function saveBackup(changes, itemBySku) {
  const after = new Map(changes.map((c) => [`${c.sku}|${c.locationId}`, c.quantity]));
  const rows = [['SKU', 'Antes', 'Despues']];
  const seen = new Set();
  for (const [sku, item] of itemBySku) {
    for (const [loc, qty] of item.levels) {
      const key = `${sku}|${loc}`;
      seen.add(key);
      const despues = after.has(key) ? after.get(key) : qty;
      if (despues !== qty) rows.push([sku, qty, despues]); // solo SKU que cambian
    }
  }
  for (const c of changes) {
    const key = `${c.sku}|${c.locationId}`;
    if (!seen.has(key)) rows.push([c.sku, 'sin nivel', c.quantity]);
  }
  // Fecha y hora en Lima, por ejemplo respaldo_2026-12-02_09-43.txt
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).replace(' ', '_').replace(':', '-');
  const dir = path.join(ROOT, 'historial');
  mkdirSync(dir, { recursive: true });
  // Texto plano, legible en cualquier editor (columnas separadas por tabulador)
  const file = path.join(dir, `respaldo_${stamp}.txt`);
  writeFileSync(file, '﻿' + rows.map((r) => r.join('\t')).join('\n'), 'utf8');
  return { file, rows };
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
      await sleep(wait);
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
