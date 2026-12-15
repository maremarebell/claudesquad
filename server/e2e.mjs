// End-to-end check of the server against a throwaway local Postgres:
//   docker run -d --rm --name sq-pg -e POSTGRES_PASSWORD=local -p 55432:5432 postgres:16-alpine
//   node server/e2e.mjs
// Starts the server itself on a spare port. Refuses any non-local database.
import { spawn, execSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { startMockGitHub, MOCK_USER } from './mock-github.mjs';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:local@127.0.0.1:55432/postgres';
if (!/127\.0\.0\.1|localhost/.test(DATABASE_URL)) throw new Error('local databases only');
const PORT = 10123;
const API = `http://127.0.0.1:${PORT}`;
const sql = q => execSync(`docker exec -i sq-pg psql -U postgres -tA`, { input: q, encoding: 'utf8' }).trim();

sql('drop schema if exists claudesquad cascade; drop table if exists posts, sessions, bumps, checkins, members cascade;');
// Sign in with GitHub runs against server/mock-github.mjs, not GitHub
const GITHUB_PORT = 10125;
const GITHUB_URL = `http://127.0.0.1:${GITHUB_PORT}`;
const mockGitHub = await startMockGitHub(GITHUB_PORT);
const server = spawn('node', [new URL('./index.mjs', import.meta.url).pathname], {
  env: {
    ...process.env, DATABASE_URL, PORT, SITE_URL: 'https://claudesquad.org',
    // the address the server gives GitHub to send people back to (Render sets it)
    RENDER_EXTERNAL_URL: API,
    GITHUB_CLIENT_ID: 'mock-client', GITHUB_SECRET: 'mock-secret', GITHUB_URL, GITHUB_API_URL: GITHUB_URL,
    // Ana (the mock GitHub user) and Ben may give plank points; Ben only typed his login
    ADMINS: `${MOCK_USER.login}, ben-gh`,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise(r => server.stdout.once('data', r));
for (let i = 0; i < 50 && (await fetch(`${API}/api/ready`).catch(() => ({})).then(r => r.status)) !== 200; i++) {
  await new Promise(r => setTimeout(r, 200));
}

async function call(path, { token, method = 'GET', body, origin } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(origin && { Origin: origin }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
const join = async (name, github) => (await call('/api/join', { method: 'POST', body: { name, github } })).body;

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); }
};
const gym = { lat: 40.7411, lng: -73.9897 };
const nearby = { lat: 40.7414, lng: -73.9893 };
const farAway = { lat: 40.6782, lng: -73.9442 };
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

let ana, ben, cy;
await check('joining with a name and GitHub username signs you in', async () => {
  ana = await join('Ana', 'ana-gh');
  assert.ok(ana.token);
  const me = await call('/api/me', { token: ana.token });
  assert.equal(me.body.member.name, 'Ana');
  assert.equal(me.body.member.avatar_url, 'https://github.com/ana-gh.png?size=96');
  ben = await join('Ben', 'ben-gh');
  cy = await join('Cy', 'cy-gh');
});

await check('typing a username already in the squad signs in as that member', async () => {
  const r = await call('/api/join', { method: 'POST', body: { name: 'Ana again', github: 'ANA-gh' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.member.id, (await call('/api/me', { token: ana.token })).body.member.id);
  assert.equal(r.body.member.name, 'Ana', 'the name on file stays');
  assert.equal((await call('/api/me', { token: r.body.token })).body.member.login, 'ana-gh');
});

await check('bad input is refused with a message', async () => {
  assert.equal((await call('/api/join', { method: 'POST', body: { name: '', github: 'x' } })).status, 400);
  assert.equal((await call('/api/join', { method: 'POST', body: { name: 'X', github: 'not a login!' } })).status, 400);
  assert.equal((await call('/api/bump', { method: 'POST', token: ana.token, body: { lat: 'x' } })).status, 400);
});

await check('signed-out callers cannot bump or read the board', async () => {
  assert.equal((await call('/api/bump', { method: 'POST', body: gym })).status, 401);
  assert.equal((await call(`/api/board?dates=${today}`)).status, 401);
});

await check('a bump alone waits; someone far away does not match', async () => {
  assert.equal((await call('/api/bump', { method: 'POST', token: ana.token, body: gym })).body.matched, false);
  assert.equal((await call('/api/bump', { method: 'POST', token: cy.token, body: farAway })).body.matched, false);
});

await check('two people shaking together nearby both get checked in', async () => {
  const r = await call('/api/bump', { method: 'POST', token: ben.token, body: nearby });
  assert.deepEqual(r.body.members, [{ id: ana.member.id, name: 'Ana', avatar_url: 'https://github.com/ana-gh.png?size=96' }]);
  const board = await call(`/api/board?dates=${today}`, { token: cy.token });
  assert.deepEqual(board.body.map(row => row.members.name).sort(), ['Ana', 'Ben']);
  assert.ok(board.body.every(row => row.event_date === today));
});

await check('a bump over 20s old does not match; someone already in can bring a newcomer in', async () => {
  sql("update claudesquad.bumps set at = now() - interval '30 seconds';");
  assert.equal((await call('/api/bump', { method: 'POST', token: cy.token, body: gym })).body.matched, false);
  const r = await call('/api/bump', { method: 'POST', token: ana.token, body: nearby });
  assert.deepEqual(r.body.members.map(m => m.name), ['Cy']);
  assert.equal(sql(`select count(*) from claudesquad.checkins;`), '3');
});

await check('two bumps in the same instant still match', async () => {
  sql("update claudesquad.bumps set at = now() - interval '30 seconds';");
  const dee = await join('Dee', 'dee-gh');
  const eli = await join('Eli', 'eli-gh');
  const both = await Promise.all([dee, eli].map(u => call('/api/bump', { method: 'POST', token: u.token, body: gym })));
  assert.ok(both.some(r => r.body.matched), JSON.stringify(both.map(r => r.body)));
  assert.equal(sql(`select count(*) from claudesquad.checkins;`), '5');
});

await check('the site may call the API; other origins get no CORS header', async () => {
  for (const origin of ['https://claudesquad.org', 'https://claudesquad.onrender.com']) {
    const ok = await call('/api/config', { origin });
    assert.equal(ok.headers.get('access-control-allow-origin'), origin);
  }
  const no = await call('/api/config', { origin: 'https://evil.example' });
  assert.equal(no.headers.get('access-control-allow-origin'), null);
});

await check('the leaderboard is public and counts only the dates asked for', async () => {
  const r = await call(`/api/leaderboard?dates=${today}`);
  assert.equal(r.status, 200);
  const byName = Object.fromEntries(r.body.map(m => [m.name, m.meetups]));
  assert.equal(byName.Ana, 1);
  assert.equal(byName.Dee + byName.Eli, 2);
  const none = await call('/api/leaderboard?dates=2000-01-01');
  assert.ok(none.body.every(m => m.meetups === 0));
});

await check('members post what they work on; anyone reads it; only the author deletes it', async () => {
  assert.equal((await call('/api/posts', { method: 'POST', body: { body: 'x' } })).status, 401);
  const made = await call('/api/posts', { method: 'POST', token: ana.token, body: { body: 'Shader for the hero', link: 'https://github.com/x/y' } });
  assert.equal(made.status, 200);
  assert.equal((await call('/api/posts', { method: 'POST', token: ana.token, body: { body: 'again' } })).status, 429);
  assert.equal((await call('/api/posts', { method: 'POST', token: ben.token, body: { body: 'x', link: 'javascript:alert(1)' } })).status, 400);
  const feed = await call('/api/posts');
  assert.equal(feed.body[0].body, 'Shader for the hero');
  assert.equal(feed.body[0].member.name, 'Ana');
  await call('/api/posts/delete', { method: 'POST', token: ben.token, body: { id: made.body.id } });
  assert.equal((await call('/api/posts')).body.length, 1);
  await call('/api/posts/delete', { method: 'POST', token: ana.token, body: { id: made.body.id } });
  assert.equal((await call('/api/posts')).body.length, 0);
});

await check('a code from one phone signs you in on another, once', async () => {
  const made = await call('/api/auth/code', { method: 'POST', token: ana.token });
  assert.match(made.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal((await call('/api/auth/code', { method: 'POST' })).status, 401);
  // typed lower-case, without the dash, still works
  const typed = made.body.code.replace('-', '').toLowerCase();
  const got = await call('/api/auth/claim', { method: 'POST', body: { code: typed } });
  assert.equal(got.status, 200);
  assert.equal(got.body.member.name, 'Ana');
  assert.equal((await call('/api/me', { token: got.body.token })).body.member.login, 'ana-gh');
  assert.equal((await call('/api/auth/claim', { method: 'POST', body: { code: made.body.code } })).status, 404);
  assert.equal((await call('/api/auth/claim', { method: 'POST', body: { code: 'ABCD-EFGH' } })).status, 404);
});

await check('a code older than ten minutes is refused', async () => {
  const made = await call('/api/auth/code', { method: 'POST', token: ben.token });
  sql("update claudesquad.handoffs set at = now() - interval '11 minutes'");
  assert.equal((await call('/api/auth/claim', { method: 'POST', body: { code: made.body.code } })).status, 404);
});

await check('four people bumping together all get in, and each sees everyone', async () => {
  sql("delete from claudesquad.bumps; delete from claudesquad.checkins;");
  const crew = await Promise.all(['Hal', 'Ivy', 'Jo', 'Kit'].map(n => join(n, `${n.toLowerCase()}-gh`)));
  assert.ok(crew.every(m => m.token), JSON.stringify(crew));
  const answers = [];
  for (const m of crew) answers.push((await call('/api/bump', { method: 'POST', token: m.token, body: gym })).body);
  assert.equal(answers[0].matched, false, JSON.stringify(answers[0]));
  assert.deepEqual(answers[3].members.map(m => m.name), ['Hal', 'Ivy', 'Jo']);
  assert.ok(answers[3].members.every(m => m.id && m.avatar_url));
  // the first one's next re-send finds the other three
  const again = (await call('/api/bump', { method: 'POST', token: crew[0].token, body: gym })).body;
  assert.deepEqual(again.members.map(m => m.name), ['Ivy', 'Jo', 'Kit']);
  assert.equal(Number(sql(`select count(*) from claudesquad.checkins where event_date = '${today}'`)), 4);
});

await check('session history is public: who checked in on a date, grouped', async () => {
  const r = await call(`/api/sessions?dates=${today}`);
  assert.equal(r.status, 200);
  // the four-people check above is the last thing to touch checkins today
  assert.deepEqual(r.body[0].members.map(m => m.name).sort(), ['Hal', 'Ivy', 'Jo', 'Kit']);
  const none = await call('/api/sessions?dates=2000-01-01');
  assert.deepEqual(none.body, []);
});

await check('only a real Partiful link is fetched; anything else is refused', async () => {
  assert.equal((await call('/api/partiful?url=https://evil.example')).status, 400);
  assert.equal((await call('/api/partiful?url=')).status, 400);
});

await check('photos need a signed-in member, a real date and an image, and are refused without Cloudinary set up', async () => {
  assert.equal((await call('/api/photos', { method: 'POST', body: { event_date: today, image: 'data:image/png;base64,aGVsbG8=' } })).status, 401);
  const bad = await call('/api/photos', { method: 'POST', token: ana.token, body: { event_date: 'nope', image: 'x' } });
  assert.equal(bad.status, 400);
  // CLOUDINARY_* is not set for this run, so a well-formed upload still fails, cleanly
  const ok = await call('/api/photos', { method: 'POST', token: ana.token, body: { event_date: today, image: 'data:image/png;base64,aGVsbG8=' } });
  assert.equal(ok.status, 503);
  const list = await call(`/api/photos?dates=${today}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body, []);
});

await check('signing out ends the session', async () => {
  await call('/api/signout', { method: 'POST', token: cy.token });
  assert.equal((await call('/api/me', { token: cy.token })).status, 401);
});

// Sign in with GitHub, the way a browser walks it: our redirect to GitHub
// (with the state cookie), GitHub's redirect back with a code, and our
// redirect to the site with the session in the fragment.
const hop = async (url, cookie) => {
  const res = await fetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  return { status: res.status, location: res.headers.get('location'), cookie: res.headers.get('set-cookie'), body: await res.json().catch(() => null) };
};
async function signInWithGitHub(query = '') {
  const start = await hop(`${API}/api/auth/github${query}`);
  assert.equal(start.status, 302);
  assert.ok(start.location.startsWith(`${GITHUB_URL}/login/oauth/authorize?`), start.location);
  assert.match(start.cookie, /^gh_state=[a-f0-9]+(\.[A-Za-z0-9_-]+)?; Path=\/api\/auth; HttpOnly; Secure; SameSite=Lax/);
  const state = start.cookie.match(/gh_state=([^;]+)/)[1];
  assert.equal(new URL(start.location).searchParams.get('redirect_uri'), `${API}/api/auth/github/callback`);
  const github = await hop(start.location);
  assert.equal(github.status, 302);
  assert.equal(new URL(github.location).searchParams.get('state'), state);
  return { state, done: await hop(github.location, `gh_state=${state}`) };
}

await check('the config says GitHub sign-in is on', async () => {
  assert.deepEqual((await call('/api/config')).body, { github: true });
});

await check('Sign in with GitHub signs in the GitHub user and verifies the login they typed before', async () => {
  const { done } = await signInWithGitHub();
  assert.equal(done.status, 302);
  const token = done.location.match(/^https:\/\/claudesquad\.org\/here\/#token=(.+)$/)?.[1];
  assert.ok(token, done.location);
  const me = (await call('/api/me', { token })).body.member;
  assert.equal(me.login, MOCK_USER.login);
  assert.equal(me.name, 'Ana', 'the name Ana typed stays');
  assert.equal(me.verified, true);
  assert.equal(me.id, (await call('/api/me', { token: ana.token })).body.member.id, 'same member as the typed join');
});

await check('a GitHub-verified username can no longer be signed in by typing it', async () => {
  const r = await call('/api/join', { method: 'POST', body: { name: 'Not Ana', github: MOCK_USER.login } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Sign in with GitHub/);
});

await check('only a GitHub-verified admin gives plank points; they count on their own', async () => {
  const { done } = await signInWithGitHub();
  const admin = done.location.split('#token=')[1];
  const me = await call('/api/me', { token: admin });
  assert.equal(me.body.admin, true);
  assert.equal((await call('/api/me', { token: ben.token })).body.admin, false, 'a typed login is not an admin');
  const benId = (await call('/api/me', { token: ben.token })).body.member.id;

  assert.equal((await call('/api/planks', { method: 'POST', token: ben.token, body: { member: benId } })).status, 403);
  assert.equal((await call('/api/planks', { method: 'POST', body: { member: benId } })).status, 401);
  assert.equal((await call('/api/planks', { method: 'POST', token: admin, body: { member: 'nope' } })).status, 400);
  assert.equal((await call('/api/planks', { method: 'POST', token: admin, body: { member: '00000000-0000-0000-0000-000000000000' } })).status, 404);

  for (const n of [1, 2]) {
    const r = await call('/api/planks', { method: 'POST', token: admin, body: { member: benId } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { member: benId, planks: n });
  }
  const undo = await call('/api/planks/undo', { method: 'POST', token: admin, body: { member: benId } });
  assert.deepEqual(undo.body, { member: benId, planks: 1 });

  const board = (await call(`/api/leaderboard?dates=${today}`)).body.find(m => m.id === benId);
  assert.equal(board.planks, 1);
  const members = (await call('/api/members', { token: ben.token })).body.find(m => m.id === benId);
  assert.equal(members.planks, 1);
});

await check('the home-screen app collects a GitHub sign-in with its nonce, once', async () => {
  const nonce = 'app_nonce_0123456789abcdef';
  const { done } = await signInWithGitHub(`?app=${nonce}`);
  assert.equal(done.status, 302);
  const claimed = await call('/api/auth/claim', { method: 'POST', body: { code: nonce } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.body.member.login, MOCK_USER.login);
  assert.equal((await call('/api/me', { token: claimed.body.token })).status, 200);
  assert.equal((await call('/api/auth/claim', { method: 'POST', body: { code: nonce } })).status, 404);
});

await check('a callback with the wrong state, or a code GitHub rejects, is refused', async () => {
  const start = await hop(`${API}/api/auth/github`);
  const state = start.cookie.match(/gh_state=([^;]+)/)[1];
  const wrong = await hop(`${API}/api/auth/github/callback?code=mock-code&state=other`, `gh_state=${state}`);
  assert.equal(wrong.status, 400);
  const noCookie = await hop(`${API}/api/auth/github/callback?code=mock-code&state=${state}`);
  assert.equal(noCookie.status, 400);
  const bad = await hop(`${API}/api/auth/github/callback?code=bad-code&state=${state}`, `gh_state=${state}`);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /GitHub said no/);
});

await check('a renamed GitHub account is still the same member', async () => {
  sql(`update claudesquad.members set login = 'ana-old' where login = '${MOCK_USER.login}'`);
  const { done } = await signInWithGitHub();
  const token = done.location.split('#token=')[1];
  const me = (await call('/api/me', { token })).body.member;
  assert.equal(me.login, MOCK_USER.login);
  assert.equal(me.id, (await call('/api/me', { token: ana.token })).body.member.id);
  assert.equal(Number(sql(`select count(*) from claudesquad.members where github_id = ${MOCK_USER.id}`)), 1);
});

server.kill();
mockGitHub.close();
console.log(results.join('\n'));
if (results.some(r => r.startsWith('FAIL'))) process.exit(1);
