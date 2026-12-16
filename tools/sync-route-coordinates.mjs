/**
 * sync-route-coordinates.mjs — переносит координаты остановок из WikiRoutes
 * в data/routes/*.json. По умолчанию только показывает план; запись — --write.
 *
 * Сопоставление консервативное: нормализация названий, нечёткое сравнение
 * и выравнивание последовательностей. Совпавшие координаты помечаются
 * wikiroutes_unverified и не выдаются за полевую проверку.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const ROUTES = [
  { id: '212', url: 'https://ru.wikiroutes.info/almaty?routes=57691' },
  { id: '230', url: 'https://ru.wikiroutes.info/almaty?routes=90125' },
  { id: '244', url: 'https://ru.wikiroutes.info/almaty?routes=161490' },
];
const WRITE = process.argv.includes('--write');
const FORCE = process.argv.includes('--force');
const THRESHOLD = 0.5;
const GAP = -0.1;
const TODAY = new Date().toISOString().slice(0, 10);

function decodeEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function fold(text) {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[ә]/g, 'а')
    .replace(/[ғ]/g, 'г')
    .replace(/[қ]/g, 'к')
    .replace(/[ң]/g, 'н')
    .replace(/[ө]/g, 'о')
    .replace(/[ұү]/g, 'у')
    .replace(/[һ]/g, 'х')
    .replace(/[і]/g, 'и');
}

const ALIASES = {
  ул: 'улица',
  мкр: 'микрорайон',
  п: 'поселок',
  пос: 'поселок',
  рын: 'рынок',
  көшесі: 'улица',
  ықшам: 'микрорайон',
  ауданы: '',
  г: '',
  им: '',
  с: 'село',
};

function tokenize(name) {
  const cleaned = fold(decodeEntities(name)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return cleaned
    .split(/\s+/)
    .map((token) => ALIASES[token] ?? token)
    .filter((token) => token.length > 0);
}

function tokenMatches(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return false;
}

function jaccard(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  const used = new Set();
  let intersection = 0;
  for (const token of a) {
    for (let i = 0; i < b.length; i++) {
      if (!used.has(i) && tokenMatches(token, b[i])) {
        used.add(i);
        intersection++;
        break;
      }
    }
  }
  return intersection / (a.length + b.length - intersection);
}

function trigrams(name) {
  const s = ` ${fold(decodeEntities(name)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const set = new Set();
  for (let i = 0; i < s.length - 2; i++) set.add(s.slice(i, i + 3));
  return set;
}

function dice(a, b) {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection++;
  return (2 * intersection) / (a.size + b.size);
}

function similarity(a, b) {
  return Math.max(jaccard(tokenize(a), tokenize(b)), dice(trigrams(a), trigrams(b)) * 0.95);
}

function parseWikiRoutes(html) {
  const directions = [];
  for (const dirMatch of html.matchAll(/<article class="route-direction">([\s\S]*?)<\/article>/g)) {
    const block = dirMatch[1];
    const stops = [];
    for (const trMatch of block.matchAll(/<tr class="stop-tr">([\s\S]*?)<\/tr>/g)) {
      const row = trMatch[1];
      const nameMatch = row.match(/<h3>\s*<a href="\/stops\/\d+">\s*<span>([\s\S]*?)<\/span>/);
      const coordMatch = row.match(/maps\/dir\/\/(-?\d+\.\d+),(-?\d+\.\d+)/);
      if (!nameMatch) continue;
      const name = decodeEntities(nameMatch[1].replace(/<[^>]+>/g, '')).trim();
      stops.push({
        name,
        lat: coordMatch ? Number(coordMatch[1]) : null,
        lon: coordMatch ? Number(coordMatch[2]) : null,
      });
    }
    directions.push(stops);
  }
  return directions;
}

/** Выравнивание двух списков остановок; возвращает пары [jsonIndex, wikiIndex, score]. */
function align(jsonStops, wikiStops) {
  const n = jsonStops.length;
  const m = wikiStops.length;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(-Infinity));
  const back = Array.from({ length: n + 1 }, () => new Int8Array(m + 1));
  dp[0][0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i < n && j < m) {
        const s = similarity(jsonStops[i].name_ru, wikiStops[j].name);
        if (s >= THRESHOLD && dp[i][j] + s > dp[i + 1][j + 1]) {
          dp[i + 1][j + 1] = dp[i][j] + s;
          back[i + 1][j + 1] = 1;
        }
      }
      if (i < n && dp[i][j] + GAP > dp[i + 1][j]) {
        dp[i + 1][j] = dp[i][j] + GAP;
        back[i + 1][j] = 2;
      }
      if (j < m && dp[i][j] + GAP > dp[i][j + 1]) {
        dp[i][j + 1] = dp[i][j] + GAP;
        back[i][j + 1] = 3;
      }
    }
  }
  const pairs = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const dir = back[i][j];
    if (dir === 1) {
      pairs.push([i - 1, j - 1, similarity(jsonStops[i - 1].name_ru, wikiStops[j - 1].name)]);
      i--; j--;
    } else if (dir === 2) i--;
    else j--;
  }
  return pairs.reverse();
}

function distanceM(a, b) {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const lat = (a.lat + b.lat) / 2 * Math.PI / 180;
  const x = dLon * Math.cos(lat);
  return Math.sqrt(dLat * dLat + x * x) * R;
}

let totalMatched = 0;
let totalStops = 0;

for (const routeInfo of ROUTES) {
  const response = await fetch(routeInfo.url, { headers: { 'user-agent': 'bus_almaty_212-coordinate-sync/1.0' } });
  if (!response.ok) throw new Error(`${routeInfo.id}: HTTP ${response.status}`);
  const wikiDirections = parseWikiRoutes(await response.text());
  const path = `data/routes/${routeInfo.id}.json`;
  const route = JSON.parse(readFileSync(path, 'utf8'));

  // Пары направлений: выбираем вариант с максимальной суммарной похожестью.
  const candidates = [
    [[0, 0], [1, 1]],
    [[0, 1], [1, 0]],
  ];
  let best = null;
  for (const pairing of candidates) {
    let score = 0;
    for (const [jsonDir, wikiDir] of pairing) {
      if (!route.directions[jsonDir] || !wikiDirections[wikiDir]) continue;
      for (const [, , s] of align(route.directions[jsonDir].stops, wikiDirections[wikiDir])) score += s;
    }
    if (!best || score > best.score) best = { pairing, score };
  }

  let matched = 0;
  let withCoordinates = 0;
  const distances = [];
  const far = [];
  for (const [jsonDir, wikiDir] of best.pairing) {
    const direction = route.directions[jsonDir];
    const wikiStops = wikiDirections[wikiDir];
    if (!direction || !wikiStops) continue;
    const pairs = align(direction.stops, wikiStops);
    for (const [j, w, score] of pairs) {
      const stop = direction.stops[j];
      const wiki = wikiStops[w];
      if (stop.lat !== null && stop.lon !== null) {
        const d = distanceM(stop, wiki);
        distances.push(d);
        far.push({ d, name: stop.name_ru });
        continue;
      }
      if (wiki.lat === null || wiki.lon === null) continue;
      console.log(`  ${routeInfo.id} ${direction.id} #${stop.sequence} ${stop.name_ru} <- ${wiki.name} (${score.toFixed(2)}) ${wiki.lat},${wiki.lon}`);
      stop.lat = wiki.lat;
      stop.lon = wiki.lon;
      stop.coordinate_status = 'wikiroutes_unverified';
      stop.coordinate_source = routeInfo.url;
      matched++;
    }
    for (const stop of direction.stops) if (stop.lat !== null && stop.lon !== null) withCoordinates++;
    totalStops += direction.stops.length;
  }

  distances.sort((a, b) => a - b);
  const median = distances.length ? distances[Math.floor(distances.length / 2)] : null;
  const trusted = median === null || median < 500;
  far.sort((a, b) => b.d - a.d);
  console.log(`${routeInfo.id}: matched ${matched}, with coordinates ${withCoordinates}/${route.directions.reduce((n, d) => n + d.stops.length, 0)}, median OSM-vs-Wiki ${median === null ? 'n/a' : median.toFixed(0) + ' м'}${trusted ? '' : ' (НЕ ДОВЕРЯТЬ)'}`);
  if (far.length) console.log(`  худшие расхождения: ${far.slice(0, 2).map((f) => `${f.name} ${Math.round(f.d)} м`).join('; ')}`);
  totalMatched += matched;

  route.data_quality.coordinates = 'partial_wikiroutes_unverified';
  route.data_quality.coordinate_sync = {
    source: 'WikiRoutes stop map links',
    checked_on: TODAY,
    matched_now: matched,
    stops_with_coordinates: withCoordinates,
    total_stops: route.directions.reduce((n, d) => n + d.stops.length, 0),
    median_distance_to_osm_m: median === null ? null : Math.round(median),
  };
  route.data_quality.coordinate_note =
    `Координаты частично взяты из ссылок WikiRoutes (${TODAY}) и не сверены на местности. ` +
    'Несопоставленные остановки оставлены null; osm_exact_name_unique не перезаписывались.';

  if (WRITE && (trusted || FORCE)) writeFileSync(path, `${JSON.stringify(route, null, 2)}\n`);
  else if (WRITE) console.log(`${routeInfo.id}: запись пропущена (координаты расходятся, нужен --force)`);
}

console.log(`${WRITE ? 'Записано' : 'Dry-run'}: ${totalMatched} координат, ${totalStops} остановок. Для записи: --write`);
