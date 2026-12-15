// The server's rules with no database or network in them, so Node can test
// them (test/server-rules.test.mjs). index.mjs wires them to the routes.
import { createHash } from 'node:crypto';

export const LIVE_SITE = 'https://claudesquad.org';
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
// what the home-screen app sends to collect a GitHub sign-in
export const NONCE = /^[A-Za-z0-9_-]{20,64}$/;
// no 0/O or 1/I/L, so a code read off one phone types cleanly into another
export const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class Oops extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const hash = token => createHash('sha256').update(token).digest('hex');

// SITE_URL may carry a path or trailing slash; the live site is always
// allowed, at its own domain and at Render's.
export const allowedOrigins = siteUrl => new Set([
  new URL(siteUrl).origin, LIVE_SITE, 'https://www.claudesquad.org', 'https://claudesquad.onrender.com',
  'http://localhost:8080', 'http://127.0.0.1:8080',
]);

// Neon's pooled host ("-pooler") rejects the search_path startup option, so
// connect to the direct host instead. Local and single-word hosts (Docker)
// skip SSL.
export function connectionFor(databaseUrl) {
  const local = /localhost|127\.0\.0\.1/.test(databaseUrl || '') || !/\./.test(new URL(databaseUrl || 'postgres://x').hostname);
  return {
    connectionString: databaseUrl?.replace('-pooler.', '.'),
    ssl: local ? false : { rejectUnauthorized: false },
  };
}

export async function readJSON(req, limit = 10_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new Oops(413, 'too much');
  }
  try { return JSON.parse(raw || '{}'); } catch { throw new Oops(400, 'bad JSON'); }
}

export const bearer = header => (header || '').replace(/^Bearer /, '');

// The OAuth state set as a cookie before the GitHub round trip: random hex,
// plus `.nonce` when the home-screen app is waiting to claim the session.
export const githubState = (hex, app) => hex + (NONCE.test(app || '') ? `.${app}` : '');
export const appFromState = state => state.split('.')[1];
export const stateFromCookie = cookie => (cookie || '').match(/gh_state=([a-f0-9]+(?:\.[A-Za-z0-9_-]+)?)/)?.[1];

// A sign-in code from random bytes, shown as XXXX-XXXX.
export function codeFrom(bytes) {
  const code = [...bytes].map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

// What /api/auth/claim looks up: an app nonce as sent, or a typed code with
// case, dashes and spaces dropped.
export const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const claimKey = code => {
  const raw = String(code || '');
  return NONCE.test(raw) ? raw : cleanCode(raw);
};

export const avatarFor = login => `https://github.com/${login}.png?size=96`;

// ?dates=2026-10-15,... : well-formed dates only, at most 400 of them.
export const parseDates = param => (param || '').split(',').filter(d => DATE.test(d)).slice(0, 400);

export function cleanJoin({ name, github: login }) {
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) throw new Oops(400, 'Add your name.');
  if (!LOGIN.test(login || '')) throw new Oops(400, "That doesn't look like a GitHub username.");
  return { name: clean, login };
}

// A login GitHub has vouched for is only signed in through GitHub again.
export const takenMessage = () => 'That GitHub username signed in with GitHub. Use Sign in with GitHub.';

export function cleanPost({ body, link }) {
  const text = String(body || '').trim().slice(0, 280);
  if (!text) throw new Oops(400, 'Say what you\'re working on.');
  const url = String(link || '').trim();
  if (url && !/^https?:\/\/\S+$/.test(url)) throw new Oops(400, 'Links start with https://');
  return { body: text, link: url || null };
}

// Only a real Partiful event link is fetched, so this never becomes an
// open proxy for arbitrary URLs.
export const PARTIFUL = /^https:\/\/(www\.)?partiful\.com\//;
export function cleanPartifulUrl(url) {
  if (!PARTIFUL.test(url || '')) throw new Oops(400, 'That is not a Partiful link.');
  return url;
}

// One meta tag's content, however its attributes are ordered. `name` is
// matched against either `property` or `name`, e.g. "og:title" or
// "description".
function metaTag(html, name) {
  const order1 = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i'));
  const order2 = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${name}["']`, 'i'));
  const raw = order1?.[1] ?? order2?.[1];
  return raw ? raw.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&') : null;
}

// Partiful's og: tags carry no start time or location, but a Next.js page
// embeds its own server-rendered props as JSON in __NEXT_DATA__, and that
// has both — undocumented and not guaranteed to stick around, so any shape
// mismatch here just means these come back null, same as a missing og: tag.
// Partiful itself only ever hands anyone who hasn't RSVP'd an approximate
// place (a city/neighbourhood, never a street address), so that's all this
// reads too.
function partifulEvent(html) {
  try {
    return JSON.parse(html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/)[1]).props.pageProps.event;
  } catch {
    return null;
  }
}

function partifulPlace(event) {
  const maps = event?.locationInfo?.mapsInfo;
  if (!maps?.approximateLocation) return null;
  return [event.locationInfo.neighborhood, maps.approximateLocation].filter(Boolean).join(', ');
}

// The title, description and cover image a Partiful page publishes for link
// previews (the same ones iMessage/Slack show), read straight off its HTML.
// Partiful pages don't all set og:description, so that falls back to the
// plain description meta tag. Every Partiful og:title ends in " | Partiful",
// redundant next to our own "View on Partiful" link, so that's trimmed off.
export const partifulInfo = html => {
  const event = partifulEvent(html);
  return {
    title: metaTag(html, 'og:title')?.replace(/ \| Partiful$/, '') ?? null,
    description: metaTag(html, 'og:description') ?? metaTag(html, 'description'),
    image: metaTag(html, 'og:image'),
    start: event?.startDate ?? null,
    timezone: event?.timezone ?? null,
    place: partifulPlace(event),
  };
};

export const IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/;
export function cleanPhoto({ event_date, image }) {
  if (!DATE.test(event_date || '')) throw new Oops(400, 'A real event date is needed.');
  if (!IMAGE.test(image || '')) throw new Oops(400, "That doesn't look like an image.");
  return { event_date, image };
}

export function cleanBump({ lat, lng }) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new Oops(400, 'A location is needed to bump.');
  }
  return { lat, lng };
}

// names and faces of whoever matched, for the collision on the phone
export const bumpResult = rows => rows.length
  ? { matched: true, members: rows.map(r => ({ id: r.member_id, name: r.name, avatar_url: r.avatar_url })).sort((a, b) => a.name.localeCompare(b.name)) }
  : { matched: false };

export const GITHUB = 'https://github.com';
export const GITHUB_API = 'https://api.github.com';
export const githubAuthorizeUrl = ({ clientId, state, apiUrl, githubUrl = GITHUB }) =>
  `${githubUrl}/login/oauth/authorize?client_id=${clientId}&state=${state}&scope=read:user&redirect_uri=${encodeURIComponent(`${apiUrl}/api/auth/github/callback`)}`;

// What a thrown error becomes on the wire: its own status and message, or a
// plain 500 that doesn't leak internals.
export const errorReply = e => {
  const status = e.status || 500;
  return { status, body: { error: status === 500 ? 'Something broke on the server.' : e.message } };
};

// Who may give plank points: these GitHub logins (the ADMINS env var, comma
// separated; the repo owner by default), and only once GitHub has verified
// the login, since a typed username proves nothing.
export const adminsFrom = list => new Set(String(list || 'maremarebell').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
export const isAdmin = (member, admins) => Boolean(member?.verified && member.login && admins.has(member.login.toLowerCase()));

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function cleanMemberId({ member } = {}) {
  if (!UUID.test(String(member || ''))) throw new Oops(400, 'Pick someone to give it to.');
  return String(member).toLowerCase();
}
