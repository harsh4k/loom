// Public Overpass mirrors run the same query when an instance is unavailable.
import { RetryableError } from '../errors.mjs';

export const OVERPASS_SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const AMENITIES = 'cafe|restaurant|fast_food|bar|pub|ice_cream|clinic|dentist|doctors|veterinary|school|kindergarten|driving_school|college|language_school|music_school|childcare|gym|spa';
const EMAIL_KEYS = ['email', 'contact:email'];
const PHONE_KEYS = ['phone', 'contact:phone', 'contact:mobile', 'mobile'];
const emailTags = '[~"^(email|contact:email)$"~"."]';
const contactTags = '[~"^(email|contact:email|phone|contact:phone|contact:mobile|mobile)$"~"."]';
const cap = (limit) => Number.isInteger(limit) ? Math.max(1, Math.min(limit, 2000)) : 400;

export function leadQuery(area, limit = 400) {
  const place = JSON.stringify(String(area));
  const areas = [
    `area["name"=${place}]["boundary"="administrative"];`,
    `area["name:en"=${place}]["boundary"="administrative"];`,
    `area["name"=${place}]["admin_level"];`,
    `area["name:en"=${place}]["admin_level"];`,
  ].join('');
  const selectors = ['["shop"]', `["amenity"~"^(${AMENITIES})$"]`, '["office"]', '["craft"]',
    '["leisure"~"^(fitness_centre|sports_centre|dance)$"]'];
  const businesses = selectors.map((filter) => `nw(area.a)["name"]${filter}[!"website"][!"contact:website"][!"url"]${contactTags};`).join('');
  return `[out:json][timeout:45];(${areas})->.a;`
    + `(${businesses})->.businesses;nw.businesses${emailTags}->.email;`
    + `.email out tags ${cap(limit)};(.businesses; - .email;);out tags ${cap(limit)};`;
}

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const values = (tags, keys) => keys.map((key) => text(tags[key])).filter(Boolean);

export function toLead(element) {
  const tags = element?.tags ?? {};
  const name = text(tags.name);
  const email = values(tags, EMAIL_KEYS).flatMap((value) => value.split(/[;,\s]+/)).find((item) => EMAIL.test(item)) ?? '';
  const phone = values(tags, PHONE_KEYS).flatMap((value) => value.split(/[;,]/)).map(text)
    .find((value) => /^[+\d(][\d\s().-]+$/.test(value) && value.replace(/\D/g, '').length >= 7) ?? '';
  if (!name || (!email && !phone) || !/^(node|way|relation)$/.test(element.type) || !Number.isSafeInteger(element.id)) return null;
  // Embassies, consulates and government offices are not businesses.
  if (/^(diplomatic|government|political_party|politician|religion|ngo)$/.test(text(tags.office)) || tags.diplomatic) return null;
  const kind = tags.shop ? `${text(tags.shop)} shop` : values(tags, ['amenity', 'office', 'craft', 'leisure'])[0] ?? 'business';
  const address = [tags['addr:housename'], tags['addr:street'], tags['addr:suburb'] ?? tags['addr:district']].filter(Boolean).join(', ');
  return {
    id: `osm:${element.type}/${element.id}`,
    name: name.slice(0, 120),
    kind: kind.replace(/_/g, ' ').slice(0, 60),
    email: email.toLowerCase(),
    phone: phone.slice(0, 40),
    address: address.slice(0, 160),
    instagram: (values(tags, ['contact:instagram', 'instagram'])[0] ?? '').slice(0, 120),
  };
}

export async function findLeads({ area, limit = 400, fetch: fetchImpl = fetch, servers = OVERPASS_SERVERS, signal }) {
  const body = new URLSearchParams({ data: leadQuery(area, limit) });
  const failures = [];
  for (const server of servers) {
    signal?.throwIfAborted();
    const host = new URL(server).host;
    try {
      const timeout = AbortSignal.timeout(55_000);
      const response = await fetchImpl(server, {
        method: 'POST', body,
        headers: { 'User-Agent': 'Loom lead finder (low volume)', 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) { failures.push(`${host}: HTTP ${response.status}`); continue; }
      const json = await response.json();
      if (json.remark || !Array.isArray(json.elements)) {
        failures.push(`${host}: incomplete response`);
        continue;
      }
      const leads = json.elements.map(toLead).filter(Boolean);
      const withEmail = leads.filter((lead) => lead.email).slice(0, cap(limit));
      const phoneOnly = leads.filter((lead) => !lead.email).slice(0, cap(limit));
      return [...withEmail, ...phoneOnly];
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push(`${host}: ${error?.name === 'TimeoutError' ? 'timed out' : 'request failed'}`);
    }
  }
  throw new RetryableError(`No OpenStreetMap server answered (${failures.join('; ') || 'no servers configured'}).`);
}
