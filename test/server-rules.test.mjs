import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Oops, hash, allowedOrigins, connectionFor, readJSON, bearer, stateFromCookie, avatarFor, parseDates,
  cleanJoin, takenMessage, cleanPost, cleanBump, bumpResult, githubAuthorizeUrl, errorReply,
  githubState, appFromState, codeFrom, cleanCode, claimKey, CODE_CHARS,
  cleanPartifulUrl, partifulInfo, cleanPhoto, adminsFrom, isAdmin, cleanMemberId,
} from '../server/rules.mjs';

const oops = (status, message) => err => err instanceof Oops && err.status === status && (!message || err.message === message);

test('session tokens are stored as a stable sha256', () => {
  assert.equal(hash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.notEqual(hash('abc'), hash('abd'));
});

test('the live site and local dev are always allowed origins, whatever SITE_URL looks like', () => {
  const origins = allowedOrigins('https://preview.example.com/some/path/');
  assert.ok(origins.has('https://preview.example.com'));
  assert.ok(origins.has('https://claudesquad.org'));
  assert.ok(origins.has('https://www.claudesquad.org'));
  assert.ok(origins.has('https://claudesquad.onrender.com'));
  assert.ok(origins.has('http://localhost:8080'));
  assert.ok(origins.has('http://127.0.0.1:8080'));
  assert.ok(!origins.has('https://evil.example.com'));
});

test('Neon connects to the direct host with SSL; local and Docker databases skip SSL', () => {
  const neon = connectionFor('postgres://u:p@ep-cool-123-pooler.us-west-2.aws.neon.tech/db');
  assert.equal(neon.connectionString, 'postgres://u:p@ep-cool-123.us-west-2.aws.neon.tech/db');
  assert.deepEqual(neon.ssl, { rejectUnauthorized: false });
  assert.equal(connectionFor('postgres://postgres:local@127.0.0.1:55432/postgres').ssl, false);
  assert.equal(connectionFor('postgres://postgres:local@localhost/postgres').ssl, false);
  assert.equal(connectionFor('postgres://postgres:local@db:5432/postgres').ssl, false);
  assert.equal(connectionFor(undefined).ssl, false);
});

test('request bodies parse as JSON, empty is {}, junk and floods are refused', async () => {
  assert.deepEqual(await readJSON(['{"a":', '1}']), { a: 1 });
  assert.deepEqual(await readJSON([]), {});
  await assert.rejects(readJSON(['{nope']), oops(400, 'bad JSON'));
  await assert.rejects(readJSON(['x'.repeat(6000), 'x'.repeat(6000)]), oops(413));
  assert.deepEqual(await readJSON(['{"a":"xx"}'], 10), { a: 'xx' });
  await assert.rejects(readJSON(['{"a":"xxx"}'], 10), oops(413));
});

test('bearer tokens come out of the header, a missing header is empty', () => {
  assert.equal(bearer('Bearer abc.def'), 'abc.def');
  assert.equal(bearer(undefined), '');
  assert.equal(bearer('abc'), 'abc');
});

test('the OAuth state is read from among other cookies, with its app nonce', () => {
  assert.equal(stateFromCookie('a=1; gh_state=deadbeef; b=2'), 'deadbeef');
  assert.equal(stateFromCookie('gh_state=beef.abc_DEF-123; b=2'), 'beef.abc_DEF-123');
  assert.equal(stateFromCookie('gh_state=NOTHEX'), undefined);
  assert.equal(stateFromCookie(undefined), undefined);
});

const NONCE = 'n'.repeat(24);

test('the home-screen app\'s nonce rides along in the state, if it looks like one', () => {
  assert.equal(githubState('beef', NONCE), `beef.${NONCE}`);
  assert.equal(appFromState(`beef.${NONCE}`), NONCE);
  assert.equal(githubState('beef', 'short'), 'beef');
  assert.equal(githubState('beef', 'x'.repeat(20) + '.evil'), 'beef');
  assert.equal(githubState('beef', null), 'beef');
  assert.equal(appFromState('beef'), undefined);
});

test('sign-in codes are XXXX-XXXX from easy-to-read characters', () => {
  assert.equal(codeFrom([0, 1, 2, 3, 4, 5, 6, 7]), 'ABCD-EFGH');
  assert.equal(codeFrom([CODE_CHARS.length, 255, 255, 255, 255, 255, 255, 255]).length, 9);
  for (let i = 0; i < 50; i++) {
    const code = codeFrom(Array.from({ length: 8 }, () => Math.floor(Math.random() * 256)));
    assert.match(code, /^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);
  }
});

test('typed codes forgive case, dashes and spaces; app nonces are taken as sent', () => {
  assert.equal(cleanCode(' abcd-efgh '), 'ABCDEFGH');
  assert.equal(cleanCode(undefined), '');
  assert.equal(claimKey('abcd efgh'), 'ABCDEFGH');
  assert.equal(claimKey(NONCE), NONCE);
  assert.equal(claimKey('Ab_cd-ef' + 'g'.repeat(20)), 'Ab_cd-ef' + 'g'.repeat(20));
});

test('avatars come from GitHub at 96px', () => {
  assert.equal(avatarFor('octocat'), 'https://github.com/octocat.png?size=96');
});

test('only well-formed dates are queried, at most 400', () => {
  assert.deepEqual(parseDates('2026-10-15,nope,2026-11-01,; drop table'), ['2026-10-15', '2026-11-01']);
  assert.deepEqual(parseDates(null), []);
  assert.equal(parseDates(Array(500).fill('2026-01-01').join(',')).length, 400);
});

test('joining needs a name (trimmed to 40) and a real-looking GitHub username', () => {
  assert.deepEqual(cleanJoin({ name: '  Mare  ', github: 'mare-bell' }), { name: 'Mare', login: 'mare-bell' });
  assert.equal(cleanJoin({ name: 'x'.repeat(60), github: 'a' }).name.length, 40);
  assert.throws(() => cleanJoin({ name: '   ', github: 'mare' }), oops(400, 'Add your name.'));
  for (const github of ['', '-mare', 'has space', 'a'.repeat(40), '@mare', undefined]) {
    assert.throws(() => cleanJoin({ name: 'Mare', github }), oops(400), String(github));
  }
  assert.doesNotThrow(() => cleanJoin({ name: 'Mare', github: 'a'.repeat(39) }));
});

test('a GitHub-verified username points to GitHub sign-in', () => {
  assert.match(takenMessage(), /Sign in with GitHub/);
});

test('posts need text (trimmed to 280) and only http(s) links', () => {
  assert.deepEqual(cleanPost({ body: ' a thing ', link: '' }), { body: 'a thing', link: null });
  assert.deepEqual(cleanPost({ body: 'x', link: ' https://github.com/a/b ' }), { body: 'x', link: 'https://github.com/a/b' });
  assert.equal(cleanPost({ body: 'y'.repeat(400) }).body.length, 280);
  assert.throws(() => cleanPost({ body: '  ' }), oops(400));
  for (const link of ['javascript:alert(1)', 'github.com/a', 'https://a b', 'ftp://x']) {
    assert.throws(() => cleanPost({ body: 'x', link }), oops(400, 'Links start with https://'), link);
  }
});

test('a bump needs a numeric location on the globe', () => {
  assert.deepEqual(cleanBump({ lat: 40.7, lng: -74 }), { lat: 40.7, lng: -74 });
  assert.deepEqual(cleanBump({ lat: -90, lng: 180 }), { lat: -90, lng: 180 });
  for (const at of [{}, { lat: '40', lng: -74 }, { lat: 91, lng: 0 }, { lat: 0, lng: -181 }, { lat: 0 }]) {
    assert.throws(() => cleanBump(at), oops(400), JSON.stringify(at));
  }
});

test('a match returns everyone matched, sorted by name; no match says so', () => {
  assert.deepEqual(bumpResult([]), { matched: false });
  assert.deepEqual(bumpResult([
    { member_id: 2, name: 'Zed', avatar_url: 'z' },
    { member_id: 1, name: 'Ann', avatar_url: 'a' },
  ]), { matched: true, members: [{ id: 1, name: 'Ann', avatar_url: 'a' }, { id: 2, name: 'Zed', avatar_url: 'z' }] });
});

test('GitHub sign-in sends the state and the callback on this server', () => {
  const url = new URL(githubAuthorizeUrl({ clientId: 'cid', state: 'abc', apiUrl: 'https://api.example.com' }));
  assert.ok(githubAuthorizeUrl({ clientId: 'cid', state: 'abc', apiUrl: 'https://api.example.com', githubUrl: 'http://127.0.0.1:10125' })
    .startsWith('http://127.0.0.1:10125/login/oauth/authorize?'), 'a local stand-in for GitHub can be named');
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'cid');
  assert.equal(url.searchParams.get('state'), 'abc');
  assert.equal(url.searchParams.get('scope'), 'read:user');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://api.example.com/api/auth/github/callback');
});

test('only a real Partiful link is let through, so the server never proxies anywhere else', () => {
  assert.equal(cleanPartifulUrl('https://partiful.com/e/abc'), 'https://partiful.com/e/abc');
  assert.equal(cleanPartifulUrl('https://www.partiful.com/e/abc'), 'https://www.partiful.com/e/abc');
  for (const url of ['https://evil.example/e/abc', 'http://partiful.com/e/abc', 'https://partiful.com.evil.example', undefined]) {
    assert.throws(() => cleanPartifulUrl(url), oops(400, 'That is not a Partiful link.'), String(url));
  }
});

test("a Partiful page's og: tags come out however their attributes are ordered, entities decoded, and the title's trailing \" | Partiful\" is trimmed", () => {
  const html = `<meta property="og:title" content="Claude Squad 12 | Partiful"><meta content="Lift &amp; prompt. We&#x27;re back." property="og:description"><meta property="og:image" content="https://img.partiful.com/x.jpg">`;
  assert.deepEqual(partifulInfo(html), { title: 'Claude Squad 12', description: "Lift & prompt. We're back.", image: 'https://img.partiful.com/x.jpg', start: null, timezone: null, place: null });
  assert.deepEqual(partifulInfo('<html>nothing here</html>'), { title: null, description: null, image: null, start: null, timezone: null, place: null });
});

test('a Partiful page with no og:description falls back to the plain description meta tag', () => {
  const html = `<meta property="og:title" content="Claude Squad 14"><meta name="description" content="Back indoors this week."><meta property="og:image" content="https://img.partiful.com/x.jpg">`;
  assert.deepEqual(partifulInfo(html), { title: 'Claude Squad 14', description: 'Back indoors this week.', image: 'https://img.partiful.com/x.jpg', start: null, timezone: null, place: null });
});

test("a Partiful page's __NEXT_DATA__ blob gives the start time and an approximate place (never a street address, which Partiful hides until someone RSVPs)", () => {
  const nextData = JSON.stringify({ props: { pageProps: { event: {
    startDate: '2026-11-13T00:00:00.000Z', timezone: 'America/New_York',
    locationInfo: { mapsInfo: { approximateLocation: 'Brooklyn, NY' }, neighborhood: 'Williamsburg' },
  } } } });
  const html = `<meta property="og:title" content="Claude Squad 14"><script id="__NEXT_DATA__">${nextData}</script>`;
  const info = partifulInfo(html);
  assert.equal(info.start, '2026-11-13T00:00:00.000Z');
  assert.equal(info.timezone, 'America/New_York');
  assert.equal(info.place, 'Williamsburg, Brooklyn, NY');
});

test('a missing or malformed __NEXT_DATA__ blob just means no start time or place, not a crash', () => {
  assert.deepEqual(partifulInfo('<meta property="og:title" content="Claude Squad 14"><script id="__NEXT_DATA__">not json</script>'),
    { title: 'Claude Squad 14', description: null, image: null, start: null, timezone: null, place: null });
});

test('a photo needs a real date and a data URL that looks like an image', () => {
  const image = 'data:image/png;base64,aGVsbG8=';
  assert.deepEqual(cleanPhoto({ event_date: '2026-10-15', image }), { event_date: '2026-10-15', image });
  assert.throws(() => cleanPhoto({ event_date: 'nope', image }), oops(400, 'A real event date is needed.'));
  for (const bad of ['not a data url', 'data:text/plain;base64,aGVsbG8=', 'data:image/png,aGVsbG8=', undefined]) {
    assert.throws(() => cleanPhoto({ event_date: '2026-10-15', image: bad }), oops(400, "That doesn't look like an image."), String(bad));
  }
});

test('errors keep their status and message; anything unexpected is a quiet 500', () => {
  assert.deepEqual(errorReply(new Oops(409, 'taken')), { status: 409, body: { error: 'taken' } });
  assert.deepEqual(errorReply(new Error('password=hunter2')), { status: 500, body: { error: 'Something broke on the server.' } });
});

test('plank points: admins are GitHub-verified logins from the list, the owner by default', () => {
  assert.deepEqual([...adminsFrom(undefined)], ['maremarebell']);
  const admins = adminsFrom(' MareMareBell , isotauon,');
  assert.deepEqual([...admins], ['maremarebell', 'isotauon']);
  assert.equal(isAdmin({ login: 'IsoTauon', verified: true }, admins), true);
  assert.equal(isAdmin({ login: 'isotauon', verified: false }, admins), false, 'a typed login proves nothing');
  assert.equal(isAdmin({ login: 'someone', verified: true }, admins), false);
  assert.equal(isAdmin(null, admins), false);
});

test('plank points go to a member id, nothing else', () => {
  const id = '5F0C6A3E-1B2C-4D5E-8F90-123456789ABC';
  assert.equal(cleanMemberId({ member: id }), id.toLowerCase());
  for (const member of [undefined, '', 'ben-gh', `${id}x`, 42]) assert.throws(() => cleanMemberId({ member }), /Pick someone/);
  assert.throws(() => cleanMemberId(), /Pick someone/);
});
