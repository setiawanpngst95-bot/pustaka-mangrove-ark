// Menambah literatur dari sumber terbuka selain OpenAlex: Crossref, Europe PMC, DOAJ.
// Duplikat dibuang lewat DOI (fungsi tambah_karya_luar di Supabase). Node 20+, tanpa paket tambahan.
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY. Opsional: DRY_RUN=1, MAX_PAGES (default 3), SINCE (YYYY-MM-DD), SUMBER (daftar, pisah koma)
const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
const DRY = process.env.DRY_RUN === '1';
const MAX_PAGES = Number(process.env.MAX_PAGES || 3);
const SINCE = process.env.SINCE || new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10);
const AKTIF = (process.env.SUMBER || 'crossref,europepmc,doaj').split(',').map((s) => s.trim());
const MAILTO = process.env.KONTAK_EMAIL || '';
if (!DRY && (!SUPABASE_URL || !SUPABASE_SERVICE_KEY)) { console.error('Env Supabase belum diisi'); process.exit(1); }

const TERMS = [
  ['mangrove', 'mangrove'],
  ['terumbu-karang', 'coral reef'],
  ['lamun', 'seagrass'],
  ['karbon-biru', 'blue carbon'],
  ['wisata-pesisir', 'coastal tourism'],
];
const RELEVAN = /mangrove|coral|reef|seagrass|blue carbon|coastal|lamun|terumbu|bakau|pesisir|estuar/i;
const strip = (s) => (s || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const normDoi = (d) => { if (!d) return null; const m = String(d).toLowerCase().match(/10\.\d{4,9}\/\S+/); return m ? 'https://doi.org/' + m[0] : null; };
const isCC = (s) => typeof s === 'string' && /creativecommons|^cc[\s-]/i.test(s.trim());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': MAILTO ? `PustakaMangroveARK/1.0 (mailto:${MAILTO})` : 'PustakaMangroveARK/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(40000) });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { err = e; if (/HTTP 4(?!29)/.test(e.message)) break; await sleep(2500 * (i + 1)); }
  }
  throw err;
}

function row(sumber, id, tag, o) {
  return {
    openalex_id: `${sumber}:${id}`,
    doi: normDoi(o.doi),
    title: strip(o.title).slice(0, 600),
    abstract: o.abstract ? strip(o.abstract).slice(0, 4000) : null,
    year: o.year || null,
    language: o.language || null,
    work_type: o.type || 'article',
    venue: o.venue || null,
    oa_status: o.oa_status || null,
    oa_url: o.oa_url || null,
    landing_url: o.landing || normDoi(o.doi) || null,
    license: o.license || null,
    topics: [],
    query_tag: tag,
  };
}

async function crossref(tag, term) {
  const out = [];
  let cursor = '*';
  for (let p = 0; p < MAX_PAGES && cursor; p++) {
    const u = new URL('https://api.crossref.org/works');
    u.searchParams.set('query.bibliographic', term);
    u.searchParams.set('filter', `from-index-date:${SINCE},type:journal-article`);
    u.searchParams.set('rows', '100'); u.searchParams.set('cursor', cursor); if (MAILTO) u.searchParams.set('mailto', MAILTO);
    u.searchParams.set('select', 'DOI,title,abstract,issued,container-title,language,license,URL,type');
    const j = (await getJson(u)).message || {};
    for (const w of j.items || []) {
      const lic = (w.license || []).map((l) => l.URL).find(isCC) || null;
      out.push(row('crossref', (w.DOI || '').toLowerCase(), tag, {
        doi: w.DOI, title: (w.title || [])[0], abstract: lic ? w.abstract : null,
        year: w.issued?.['date-parts']?.[0]?.[0], language: w.language, venue: (w['container-title'] || [])[0],
        license: lic, landing: w.URL,
      }));
    }
    cursor = (j.items || []).length ? j['next-cursor'] : null;
    await sleep(500);
  }
  return out;
}

async function europepmc(tag, term) {
  const out = [];
  let cursor = '*';
  for (let p = 0; p < MAX_PAGES && cursor; p++) {
    const u = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
    u.searchParams.set('query', `"${term}" AND FIRST_PDATE:[${SINCE} TO 3000-12-31]`);
    u.searchParams.set('format', 'json'); u.searchParams.set('resultType', 'core'); u.searchParams.set('pageSize', '100'); u.searchParams.set('cursorMark', cursor);
    const j = await getJson(u);
    for (const w of j.resultList?.result || []) {
      const lic = isCC(w.license) ? w.license : null;
      const oaUrl = (w.fullTextUrlList?.fullTextUrl || []).find((x) => x.availabilityCode === 'OA' && x.documentStyle !== 'doi')?.url || null;
      out.push(row('epmc', w.id || w.pmid || w.doi, tag, {
        doi: w.doi, title: w.title, abstract: lic ? w.abstractText : null, year: Number(w.pubYear) || null,
        language: w.language === 'eng' ? 'en' : w.language, venue: w.journalTitle || w.journalInfo?.journal?.title,
        oa_status: w.isOpenAccess === 'Y' ? 'gold' : null, oa_url: oaUrl, license: lic,
        landing: w.doi ? null : `https://europepmc.org/article/${w.source}/${w.id}`,
      }));
    }
    const next = j.nextCursorMark;
    cursor = next && next !== cursor && (j.resultList?.result || []).length ? next : null;
    await sleep(400);
  }
  return out;
}

async function doaj(tag, term) {
  const out = [];
  for (let p = 1; p <= MAX_PAGES; p++) {
    const q = encodeURIComponent(`"${term}" AND bibjson.year:>=${SINCE.slice(0, 4)}`);
    const j = await getJson(`https://doaj.org/api/search/articles/${q}?page=${p}&pageSize=100`);
    const res = j.results || [];
    for (const w of res) {
      const b = w.bibjson || {};
      const lic = (b.journal?.license || []).map((l) => l.type).find(isCC) || null;
      const doi = (b.identifier || []).find((i) => i.type === 'doi')?.id;
      const url = (b.link || []).find((l) => l.type === 'fulltext')?.url || null;
      out.push(row('doaj', w.id, tag, {
        doi, title: b.title, abstract: lic ? b.abstract : null, year: Number(b.year) || null,
        language: (b.journal?.language || [])[0]?.toLowerCase().slice(0, 2), venue: b.journal?.title,
        oa_status: 'gold', oa_url: url, license: lic, landing: url,
      }));
    }
    if (res.length < 100) break;
    await sleep(600);
  }
  return out;
}

const SUMBER = { crossref, europepmc, doaj };

async function simpan(rows) {
  let baru = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/tambah_karya_luar`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: rows.slice(i, i + 100) }),
    });
    if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
    baru += Number(await r.json()) || 0;
  }
  return baru;
}

async function main() {
  console.log(`Sumber: ${AKTIF.join(', ')}; sejak ${SINCE}; maks ${MAX_PAGES} halaman per kata; ${DRY ? 'UJI (tidak menyimpan)' : 'SIMPAN'}`);
  const seen = new Set();
  let total = 0, baru = 0, gagal = 0;
  for (const nama of AKTIF) {
    const fn = SUMBER[nama];
    if (!fn) { console.warn(`Sumber tidak dikenal: ${nama}`); continue; }
    const rows = [];
    for (const [tag, term] of TERMS) {
      try {
        const got = await fn(tag, term);
        let pakai = 0;
        for (const r of got) {
          const kunci = r.doi || r.openalex_id;
          if (seen.has(kunci)) continue;
          if (!RELEVAN.test(`${r.title} ${r.abstract || ''}`)) continue;
          seen.add(kunci); rows.push(r); pakai++;
        }
        console.log(`[${nama}] "${term}": ${got.length} diambil, ${pakai} relevan dan unik`);
      } catch (e) { gagal++; console.warn(`[${nama}] "${term}" gagal: ${e.message}`); }
    }
    total += rows.length;
    if (DRY) { if (rows[0]) console.log('Contoh:', JSON.stringify(rows[0]).slice(0, 500)); continue; }
    try { const n = await simpan(rows); baru += n; console.log(`[${nama}] ${rows.length} kandidat, ${n} benar-benar baru (sisanya sudah ada)`); }
    catch (e) { gagal++; console.error(`[${nama}] gagal menyimpan: ${e.message}`); }
  }
  console.log(`Selesai. ${total} kandidat, ${baru} baru disimpan, ${gagal} kegagalan.`);
  if (!DRY && gagal && !baru) process.exit(1);
}
main();
