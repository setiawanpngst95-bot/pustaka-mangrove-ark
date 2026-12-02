// Literatur berbahasa Indonesia dan karya peneliti Indonesia tentang topik pesisir, dari OpenAlex.
// Node 20+, tanpa paket tambahan. Env: OPENALEX_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY
// Opsional: DRY_RUN=1, MAX_PAGES (default 5), SINCE (YYYY-MM-DD; kosong = 30 hari terakhir)
const { OPENALEX_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
const DRY = process.env.DRY_RUN === '1';
const MAX_PAGES = Number(process.env.MAX_PAGES || 5);
const SINCE = process.env.SINCE || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
for (const k of DRY ? ['OPENALEX_API_KEY'] : ['OPENALEX_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY']) {
  if (!process.env[k]) { console.error(`Env ${k} belum diisi`); process.exit(1); }
}

const PESISIR = '(mangrove OR bakau OR coral OR karang OR seagrass OR lamun OR coastal OR pesisir OR marine OR fisheries OR perikanan OR beach OR pantai OR tourism OR wisata OR estuary OR "blue carbon" OR biodiversity OR bird OR turtle OR coast)';
const TOPIK_ID = '(mangrove OR bakau OR "terumbu karang" OR lamun OR pesisir OR "wilayah pesisir" OR perikanan OR "wisata bahari" OR "karbon biru" OR keanekaragaman OR konservasi OR abrasi OR "padang lamun" OR "ekosistem pesisir")';
const TOPIK_EN = '(mangrove OR "coral reef" OR seagrass OR "blue carbon" OR "coastal ecosystem" OR "coastal community" OR "marine tourism" OR "coastal erosion")';
// [tag, istilah, filter tambahan]
const QUERIES = [
  ['indonesia-bahasa', TOPIK_ID, 'language:id'],
  ['indonesia-peneliti', TOPIK_EN, 'authorships.countries:ID'],
  ['indonesia-peneliti-id', TOPIK_ID, 'authorships.countries:ID'],
];
const FIELDS = 'id,doi,title,publication_year,language,type,primary_location,open_access,topics,abstract_inverted_index,authorships';

const sb = (path, init = {}) => fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
  ...init,
  headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
});

function rebuildAbstract(inv) {
  if (!inv) return null;
  const words = [];
  for (const [w, pos] of Object.entries(inv)) for (const p of pos) words[p] = w;
  return words.filter(Boolean).join(' ');
}

function toRow(w, tag) {
  const loc = w.primary_location || {};
  const lic = loc.license || null;
  const openLicense = typeof lic === 'string' && lic.toLowerCase().startsWith('cc'); // abstrak hanya bila lisensi terbuka
  const countries = new Set();
  for (const a of w.authorships || []) for (const c of a.countries || []) countries.add(c);
  return {
    openalex_id: w.id, doi: w.doi || null, title: w.title || '(tanpa judul)',
    abstract: openLicense ? rebuildAbstract(w.abstract_inverted_index) : null,
    year: w.publication_year || null, language: w.language || null, work_type: w.type || null,
    venue: loc.source?.display_name || null, oa_status: w.open_access?.oa_status || null, oa_url: w.open_access?.oa_url || null,
    landing_url: loc.landing_page_url || w.doi || null, license: lic,
    topics: (w.topics || []).map((t) => t.display_name).slice(0, 3), country_codes: [...countries], query_tag: tag,
  };
}

async function getPage(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${OPENALEX_API_KEY}` }, signal: AbortSignal.timeout(40000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return await res.json();
    } catch (e) { err = e; if (/HTTP 4(?!29)/.test(e.message)) break; await new Promise((r) => setTimeout(r, 2500 * (i + 1))); }
  }
  throw err;
}

async function main() {
  console.log(`Indonesia: ${QUERIES.length} kueri; sejak ${SINCE}; maks ${MAX_PAGES} halaman; ${DRY ? 'UJI (tidak menyimpan)' : 'SIMPAN'}`);
  const seen = new Set();
  let total = 0, stored = 0, gagal = 0;
  for (const [tag, term, extra] of QUERIES) {
    const rows = [];
    try {
      let cursor = '*';
      for (let p = 0; p < MAX_PAGES && cursor; p++) {
        const url = new URL('https://api.openalex.org/works');
        url.searchParams.set('search.title_and_abstract', term);
        url.searchParams.set('filter', `from_publication_date:${SINCE},${extra},type:article|review|book|book-chapter|report|dissertation`);
        url.searchParams.set('select', FIELDS); url.searchParams.set('per_page', '100'); url.searchParams.set('cursor', cursor);
        const data = await getPage(url);
        for (const w of data.results || []) { if (!seen.has(w.id)) { seen.add(w.id); rows.push(toRow(w, tag)); } }
        cursor = (data.results || []).length ? data.meta?.next_cursor || null : null;
      }
    } catch (e) { gagal++; console.warn(`[${tag}] gagal: ${e.message}`); }
    total += rows.length;
    console.log(`[${tag}] ${rows.length} karya`);
    if (DRY) { if (rows[0]) console.log('  contoh:', rows[0].year, rows[0].title.slice(0, 110)); continue; }
    for (let i = 0; i < rows.length; i += 100) {
      const up = await sb('works?on_conflict=openalex_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + 100)) });
      if (!up.ok) { gagal++; console.error('Supabase', up.status, (await up.text()).slice(0, 300)); break; }
      stored += Math.min(100, rows.length - i);
    }
  }
  console.log(`Selesai. ${total} karya ditemukan, ${stored} disimpan, ${gagal} kegagalan.`);
  if (!DRY && gagal && !stored) process.exit(1);
}
main();
