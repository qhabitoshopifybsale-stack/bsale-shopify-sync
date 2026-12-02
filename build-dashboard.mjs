// Genera dashboard/index.html comparando Bsale (oficina 1) contra Shopify.
// Uso: node build-dashboard.mjs
// Solo lectura: no escribe nada en Shopify ni en Bsale.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, '.env'));

const BSALE_TOKEN = required('BSALE_ACCESS_TOKEN');
const SHOP_DOMAIN = required('SHOPIFY_STORE_DOMAIN');
const SHOP_CLIENT_ID = required('SHOPIFY_CLIENT_ID');
const SHOP_CLIENT_SECRET = required('SHOPIFY_CLIENT_SECRET');
const SHOP_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';
const LOCATION_MAP = JSON.parse(readFileSync(path.join(ROOT, 'config', 'location-map.json'), 'utf8'));
const OFFICE_IDS = Object.keys(LOCATION_MAP).filter((k) => !k.startsWith('_'));
const PRIMARY_LOCATION = LOCATION_MAP[OFFICE_IDS[0]];

const normSku = (s) => String(s ?? '').replace(/\s+/g, '').toUpperCase();

async function main() {
  console.log('Leyendo Shopify...');
  const shopify = await fetchShopifyVariants();
  console.log(`  ${shopify.length} variantes`);
  const publications = null; // columna de publicación desactivada (la app no tiene el permiso)

  console.log('Leyendo Bsale...');
  const bsale = await fetchBsaleStocks();
  console.log(`  ${bsale.length} registros de stock`);

  const rows = buildRows(shopify, bsale, publications);
  const kpis = computeKpis(rows, shopify, bsale);
  const payload = {
    generado: new Date().toISOString(),
    tienda: SHOP_DOMAIN,
    ubicacionShopify: PRIMARY_LOCATION,
    oficinaBsale: OFFICE_IDS[0],
    kpis,
    rows,
  };

  const templatePath = path.join(ROOT, 'dashboard', 'template.html');
  const template = readFileSync(templatePath, 'utf8');
  const html = template.replace('/*__DATA__*/null', JSON.stringify(payload));
  // Por defecto se publica dentro de la app de ventas, para abrirla desde su menú
  const out = process.env.DASHBOARD_OUT || 'C:\\CLAUDE\\VENTAS\\comparacion\\index.html';
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, html, 'utf8');
  console.log(`Listo: ${out}`);
  console.log('KPIs:', JSON.stringify(kpis));
}

// ---------- Shopify ----------
let shopToken = null;
async function getShopToken() {
  if (shopToken) return shopToken;
  const res = await fetch(`https://${SHOP_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: SHOP_CLIENT_ID,
      client_secret: SHOP_CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) throw new Error(`Token Shopify ${res.status}: ${await res.text()}`);
  shopToken = (await res.json()).access_token;
  return shopToken;
}

async function shopifyGraphQL(query, variables) {
  const res = await fetch(`https://${SHOP_DOMAIN}/admin/api/${SHOP_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': await getShopToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`Shopify: ${JSON.stringify(json.errors || res.status)}`);
  return json.data;
}

async function fetchShopifyVariants() {
  const out = [];
  let after = null;
  while (true) {
    const data = await shopifyGraphQL(
      `query($after: String) {
         productVariants(first: 100, after: $after) {
           pageInfo { hasNextPage endCursor }
           nodes {
             id sku title price
             product { title status handle vendor }
             inventoryItem {
               id tracked
               inventoryLevels(first: 10) {
                 nodes {
                   location { id name }
                   quantities(names: ["available"]) { name quantity }
                 }
               }
             }
           }
         }
       }`,
      { after }
    );
    for (const n of data.productVariants.nodes) {
      const levels = n.inventoryItem?.inventoryLevels?.nodes || [];
      const level = levels.find((l) => l.location?.id === PRIMARY_LOCATION);
      const available = level?.quantities?.find((q) => q.name === 'available')?.quantity ?? null;
      out.push({
        id: n.id,
        sku: n.sku || '',
        variante: n.title,
        price: n.price,
        productoId: n.product?.id,
        producto: n.product?.title,
        estadoProducto: n.product?.status,
        handle: n.product?.handle,
        proveedor: n.product?.vendor,
        tracked: n.inventoryItem?.tracked ?? null,
        cantidadShopify: available,
        ubicaciones: levels.map((l) => ({ nombre: l.location?.name, cantidad: l.quantities?.find((q) => q.name === 'available')?.quantity ?? null })),
      });
    }
    if (!data.productVariants.pageInfo.hasNextPage) break;
    after = data.productVariants.pageInfo.endCursor;
  }
  return out;
}

// Canales donde cada producto está publicado. Requiere permiso de publicaciones en la app.
// Si el permiso falta, devuelve null (la página lo muestra como "Sin permiso").
async function fetchPublications() {
  const map = new Map();
  let after = null;
  try {
    while (true) {
      const data = await shopifyGraphQL(
        `query($after: String) {
           products(first: 100, after: $after) {
             pageInfo { hasNextPage endCursor }
             nodes {
               id
               resourcePublicationsV2(first: 20) {
                 nodes { isPublished publication { name } }
               }
             }
           }
         }`,
        { after }
      );
      for (const p of data.products.nodes) {
        const names = (p.resourcePublicationsV2?.nodes || [])
          .filter((n) => n.isPublished)
          .map((n) => n.publication?.name)
          .filter(Boolean);
        map.set(p.id, names);
      }
      if (!data.products.pageInfo.hasNextPage) break;
      after = data.products.pageInfo.endCursor;
    }
    return map;
  } catch (err) {
    console.warn('Aviso: no se pudieron leer las publicaciones (falta permiso):', err.message.slice(0, 160));
    return null;
  }
}

// ---------- Bsale ----------
async function fetchBsaleStocks() {
  const out = [];
  for (const officeId of OFFICE_IDS) {
    let offset = 0;
    while (true) {
      const res = await fetch(
        `https://api.bsale.io/v1/stocks.json?officeid=${officeId}&limit=50&offset=${offset}&expand=[variant]`,
        { headers: { access_token: BSALE_TOKEN, Accept: 'application/json' } }
      );
      if (!res.ok) throw new Error(`Bsale ${res.status}: ${await res.text()}`);
      const page = await res.json();
      for (const it of page.items || []) {
        out.push({
          oficina: officeId,
          stockId: it.id,
          sku: it.variant?.code || '',
          barcode: it.variant?.barCode || '',
          talla: it.variant?.description || '',
          variantId: it.variant?.id,
          productoId: it.variant?.product?.id,
          cantidad: Number(it.quantity ?? 0),
          reservado: Number(it.quantityReserved ?? 0),
          disponible: Number(it.quantityAvailable ?? 0),
        });
      }
      offset += 50;
      if (!page.items?.length || offset >= page.count) break;
    }
  }
  return out;
}

// ---------- Comparación ----------
function buildRows(shopify, bsale, publications) {
  // Publicación en canales de venta, para la columna "Publicado en"
  const publicadoEnDe = (s) => {
    if (publications === null) return 'Sin permiso';
    const canales = publications.get(s.productoId) || [];
    return canales.length ? canales.join(', ') : 'No publicado';
  };
  // Bsale: sumar disponible por SKU normalizado (una oficina en la práctica)
  const bsaleBySku = new Map();
  for (const b of bsale) {
    const k = normSku(b.sku);
    if (!k) continue;
    const prev = bsaleBySku.get(k);
    if (prev) {
      prev.disponible += b.disponible;
      prev.cantidad += b.cantidad;
      prev.reservado += b.reservado;
    } else {
      bsaleBySku.set(k, { ...b });
    }
  }

  // Índice por "raíz" del SKU (todo menos el último número): PIERI-FALDA-10763 -> PIERI-FALDA
  const stemIndex = new Map();
  for (const [k, b] of bsaleBySku) {
    const stem = stemOf(k);
    if (!stemIndex.has(stem)) stemIndex.set(stem, []);
    stemIndex.get(stem).push(b.sku);
  }

  const rows = [];
  const seen = new Set();

  for (const s of shopify) {
    const k = normSku(s.sku);
    if (!k) {
      rows.push(makeRow({ estado: 'Sin SKU en Shopify', accion: 'Asignar SKU igual al código de Bsale', nota: 'La variante no tiene SKU en Shopify', publicadoEn: publicadoEnDe(s), sku: '', s, b: null }));
      continue;
    }
    seen.add(k);
    const b = bsaleBySku.get(k) || null;
    const bQty = b ? b.disponible : null;
    const sQty = s.cantidadShopify;
    let estado;
    let accion;
    let nota = '';
    if (!b) {
      estado = 'Solo en Shopify';
      accion = sQty > 0 ? 'Poner en 0 (sin stock en Bsale)' : 'OK';
      const posibles = (stemIndex.get(stemOf(k)) || []).slice(0, 5);
      nota = posibles.length
        ? `No existe en Bsale. Códigos parecidos en Bsale: ${posibles.join(', ')}`
        : 'No existe en Bsale y no hay códigos parecidos';
    } else {
      if (s.sku !== b.sku) nota = `Mismo producto con otro texto: Shopify "${s.sku}" · Bsale "${b.sku}"`;
      if (sQty === bQty) {
        estado = 'Sincronizado';
        accion = 'OK';
      } else {
        estado = 'Diferente';
        accion = `Cambiar Shopify de ${sQty ?? '—'} a ${bQty}`;
      }
    }
    rows.push(makeRow({ estado, accion, nota, publicadoEn: publicadoEnDe(s), sku: s.sku, s, b }));
  }

  for (const [k, b] of bsaleBySku) {
    if (seen.has(k)) continue;
    if (b.disponible <= 0) continue; // sin stock y sin publicar: no interesa
    rows.push(makeRow({ estado: 'Solo en Bsale', accion: 'Publicar en Shopify o revisar por qué no está', nota: '', sku: b.sku, s: null, b }));
  }

  return rows;
}

const stemOf = (k) => (k.includes('-') ? k.slice(0, k.lastIndexOf('-')) : k);

function makeRow({ estado, accion, nota = '', publicadoEn = '', sku, s, b }) {
  return {
    estado,
    accion,
    nota,
    publicadoEn,
    sku: sku || (b?.sku ?? ''),
    producto: s?.producto || '',
    // Shopify pone "Default Title" en productos sin variantes: en ese caso mostramos la talla de Bsale
    variante: s?.variante && s.variante !== 'Default Title' ? s.variante : (b?.talla || ''),
    talla: b?.talla || '',
    barcode: b?.barcode || '',
    precio: s?.price ?? null,
    estadoProducto: s?.estadoProducto || '',
    handle: s?.handle || '',
    proveedor: s?.proveedor || '',
    tracked: s?.tracked ?? null,
    shopifyId: s?.id || null,
    shopifyCantidad: s?.cantidadShopify ?? null,
    shopifyUbicaciones: s?.ubicaciones || [],
    bsaleDisponible: b ? b.disponible : null,
    bsaleCantidad: b ? b.cantidad : null,
    bsaleReservado: b ? b.reservado : null,
    bsaleVarianteId: b?.variantId ?? null,
    bsaleProductoId: b?.productoId ?? null,
  };
}

function computeKpis(rows, shopify, bsale) {
  const count = (e) => rows.filter((r) => r.estado === e).length;
  return {
    variantesShopify: shopify.length,
    registrosBsale: bsale.length,
    sincronizados: count('Sincronizado'),
    diferentes: count('Diferente'),
    soloShopify: count('Solo en Shopify'),
    soloBsale: count('Solo en Bsale'),
    sinSku: count('Sin SKU en Shopify'),
  };
}

// ---------- Utilidades ----------
function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Falta ${name} en .env`);
  return v;
}

// Al final, para que todas las variables de módulo ya estén inicializadas
main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
