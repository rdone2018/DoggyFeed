import http from 'node:http';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { closeDatabase, initializeDatabase, readDatabaseDiagnostics, readPicture, readRevision, readState, writeState } from './database.js';
import { readErrors, readSaves, recordError, recordSave } from './errorlog.js';
import * as housesModule from './modules/houses.js';
import * as mealsModule from './modules/meals.js';
import * as formGuard from './modules/form-guard.js';
import * as globalFoods from './modules/global-foods.js';
import * as languagesModule from './modules/languages.js';
import * as countriesModule from './modules/countries.js';
import * as webFoodSearch from './modules/web-food-search.js';
import * as backupModule from './modules/backup.js';
import * as vetModule from './modules/vet.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const maxBodyBytes = 20 * 1024 * 1024;

// Identifies this running server on the diagnostics page, to tell apart two copies of DoggyFeed.
const serverInfo = {
  startedAt: new Date().toISOString(),
  processId: process.pid,
  folder: root,
  database: `${process.env.DB_NAME || 'doggyfeed'} on ${process.env.DB_HOST || 'localhost'}:${Number(process.env.DB_PORT) || 3306}`
};

// The page is read from disk on every request, but the server code only loads at startup. After a git pull
// without a restart, new pages talk to old server code and their saves can fail. A fingerprint of the server
// files taken at startup lets the page warn when the files on disk have changed since.
async function serverCodeFingerprint() {
  const modules = (await readdir(path.join(root, 'modules')).catch(() => []))
    .filter(name => name.endsWith('.js')).map(name => `modules/${name}`);
  const hash = createHash('sha256');
  for (const file of ['server.js', 'database.js', 'errorlog.js', ...modules].sort()) {
    hash.update(file);
    hash.update(await readFile(path.join(root, file)).catch(() => Buffer.from('missing')));
  }
  return hash.digest('hex').slice(0, 16);
}
let startupFingerprint = '';
const GUEST_REFUSED = 'Guests can only look at this dog house, not change it.';
// The Welcome page's introduction animation in English, Czech and Polish.
const INTRODUCTION_GIFS = new Set(['/doggyfeed-introduction.gif', '/doggyfeed-predstaveni.gif', '/doggyfeed-prezentacja.gif']);
// The logo and the browser tab icons, kept beside index.html.
const ICON_TYPES = new Map([['/doggyfeed-logo.svg', 'image/svg+xml'], ['/favicon.ico', 'image/x-icon'], ['/apple-touch-icon.png', 'image/png']]);

// Returns the number of bytes sent. Larger answers (the app data carries the pictures) are gzip-compressed
// when the browser accepts it.
function sendJson(response, statusCode, value) {
  const json = Buffer.from(JSON.stringify(value) ?? 'null');
  const gzip = json.length > 1024 && /\bgzip\b/.test(response.req?.headers['accept-encoding'] || '');
  const body = gzip ? gzipSync(json) : json;
  // Proxies and CDNs in front of DoggyFeed must never serve stored API answers, or reloads show old data.
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Vary': 'Accept-Encoding',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
    'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
    'CDN-Cache-Control': 'no-store',
    'Surrogate-Control': 'no-store',
    'Pragma': 'no-cache',
    'Expires': '0',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(body);
  return body.length;
}

function isLoopbackRequest(request) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
}

function readRequestJson(request, maxBytes = maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    request.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', () => {
      request.bodyBytes = size;
      if (tooLarge) {
        const error = new Error('Request body is too large.');
        error.statusCode = 413;
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('Request body must be valid JSON.');
        error.statusCode = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

// Sign-in. The session cookie is HttpOnly (page scripts cannot read it) and SameSite=Lax (other sites cannot send
// it along with their requests); it is marked Secure when DoggyFeed is reached over https.
const SESSION_COOKIE = 'doggyfeed_session';

// Kept after signing out: it only tells the sign-in limits that this browser signed in as this username before.
const BROWSER_COOKIE = 'doggyfeed_browser';
const BROWSER_COOKIE_DAYS = 365;

function readCookie(request, cookieName) {
  for (const part of String(request.headers.cookie || '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name !== cookieName) continue;
    try {
      return decodeURIComponent(value.join('='));
    } catch {
      return '';
    }
  }
  return '';
}

const sessionToken = request => readCookie(request, SESSION_COOKIE);

function cookie(request, name, value, maxAgeSeconds) {
  const secure = request.socket.encrypted || String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

const sessionCookie = (request, token, maxAgeSeconds) => cookie(request, SESSION_COOKIE, token, maxAgeSeconds);

// The signed-in user and their dog house, or null after answering 401 (the page then shows the sign-in screen).
async function requireSession(request, response) {
  const session = await housesModule.readSession(sessionToken(request));
  if (!session) sendJson(response, 401, { error: 'Sign in to DoggyFeed.', signedIn: false });
  return session;
}

// The browser's network address, for sign-in and sign-up limits. Behind a reverse proxy every request comes from the
// proxy, so DOGGYFEED_TRUST_PROXY gives the number of proxies in front of DoggyFeed, each of which must add the address
// it was reached from to X-Forwarded-For. The address is counted from the end of that list: whatever a browser puts in
// the header itself ends up further to the front and is never used.
const trustedProxies = Math.max(0, Math.floor(Number(process.env.DOGGYFEED_TRUST_PROXY)) || 0);
function clientAddress(request) {
  if (trustedProxies) {
    const forwarded = String(request.headers['x-forwarded-for'] || '').split(',').map(address => address.trim());
    const address = forwarded.at(-trustedProxies);
    if (address && isIP(address)) return address;
  }
  return request.socket.remoteAddress || 'unknown';
}

const waitText = seconds => seconds >= 5400 ? `${Math.ceil(seconds / 3600)} hours` : seconds >= 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;

const pause = () => new Promise(resolve => setTimeout(resolve, 400 + Math.random() * 800));

// Answers for a form token that was refused (see modules/form-guard.js). The page then fetches a new token.
const formTokenAnswer = problem => problem === 'too-fast'
  ? { error: 'Please take a moment to fill in the form, then send it again.', formRefresh: true }
  : { error: 'This form has expired, so it was refreshed. Please send it again.', formRefresh: true };

function sendRouteError(request, response, error, message) {
  const statusCode = error.statusCode || 500;
  recordError(message, error, {
    request: `${request.method} ${new URL(request.url, 'http://localhost').pathname}`,
    bodyBytes: request.bodyBytes ?? null
  });
  if (response.headersSent) return;
  // Include the database error code (for example ER_BAD_FIELD_ERROR) so failures can be diagnosed from the browser.
  const detail = statusCode === 500 && error.code ? ` (${error.code})` : '';
  sendJson(response, statusCode, {
    error: statusCode === 500 ? `${message}${detail}.` : error.message,
    ...(error.currentRevision !== undefined ? { conflict: true, currentRevision: error.currentRevision } : {})
  });
}

function isValidState(state) {
  return state &&
    Array.isArray(state.dogs) &&
    Array.isArray(state.foods) &&
    state.meals && typeof state.meals === 'object' && !Array.isArray(state.meals) &&
    Array.isArray(state.savedPlans);
}

// Diagnostics show the data of every dog house, so they need a signed-in administrator. The network address cannot decide
// this: behind a proxy on the same computer every request comes from the local address. For a computer without such a
// proxy, DOGGYFEED_LOCAL_DIAGNOSTICS=1 also opens them there without signing in, for example while MariaDB is down.
async function mayReadDiagnostics(request) {
  if (process.env.DOGGYFEED_LOCAL_DIAGNOSTICS === '1' && isLoopbackRequest(request) && !request.headers['x-forwarded-for']) return true;
  return Boolean((await housesModule.readSession(sessionToken(request)))?.user.isAdmin);
}

// An error nothing else caught answers this one request; without this it would stop the whole server.
const server = http.createServer((request, response) => {
  handleRequest(request, response).catch(error => {
    if (error instanceof URIError) error.statusCode = 400;
    if (response.headersSent) response.destroy();
    else sendJson(response, error.statusCode || 500, { error: error.statusCode === 400 ? 'This address is not valid.' : 'The request failed.' });
    if (error.statusCode !== 400) console.error('Request failed:', error);
  });
});

async function handleRequest(request, response) {
  let pathname;
  try {
    pathname = new URL(request.url, 'http://localhost').pathname;
  } catch {
    sendJson(response, 400, { error: 'This address is not valid.' });
    return;
  }
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');

  if (pathname === '/diagnostics' || pathname === '/api/diagnostics' || pathname === '/api/diagnostics/errors') {
    let allowed;
    try {
      allowed = await mayReadDiagnostics(request);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to check the sign-in');
      return;
    }
    if (!allowed) {
      sendJson(response, 403, { error: 'Sign in as an administrator to see the database diagnostics.' });
      return;
    }
  }

  if (pathname === '/api/diagnostics/errors' && request.method === 'GET') {
    try {
      const [errors, saves] = await Promise.all([readErrors(), readSaves()]);
      sendJson(response, 200, { errors, saves, server: serverInfo });
    } catch (error) {
      console.error('Unable to read the database error log:', error);
      sendJson(response, 500, { error: 'Unable to read the database error log.' });
    }
    return;
  }

  if (pathname === '/api/diagnostics' && request.method === 'GET') {
    try {
      sendJson(response, 200, await readDatabaseDiagnostics());
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read database diagnostics');
    }
    return;
  }

  if (pathname === '/diagnostics' && request.method === 'GET') {
    try {
      const html = await readFile(path.join(root, 'diagnostics.html'));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'Pragma': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(html);
    } catch (error) {
      console.error('Unable to serve database diagnostics:', error);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Unable to serve database diagnostics.');
    }
    return;
  }

  // Save failures the browser saw but this server never received, such as a proxy rejecting a large request.
  if (pathname === '/api/client-errors' && request.method === 'POST') {
    try {
      const report = await readRequestJson(request, 16 * 1024);
      const error = new Error(String(report?.message || 'Unknown browser error'));
      error.statusCode = Number(report?.status) || null;
      const kind = { startup: ['Page start failed', 'Page load'], load: ['Slow or failed data load', 'Load from /api/state'] }[report?.kind] || ['Browser save failed', 'Save to /api/state'];
      await recordError(kind[0], error, {
        request: `${kind[1]} (reported by the browser)`,
        bodyBytes: Number(report?.bodyBytes) || null
      });
      sendJson(response, 200, { recorded: true });
    } catch {
      sendJson(response, 400, { error: 'Invalid error report.' });
    }
    return;
  }

  if (pathname === '/api/server-status' && request.method === 'GET') {
    try {
      const current = await serverCodeFingerprint();
      sendJson(response, 200, { startedAt: serverInfo.startedAt, restartNeeded: Boolean(startupFingerprint) && current !== startupFingerprint });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to check the server code');
    }
    return;
  }

  // The introduction animations shown on the Welcome page, one per language, kept beside index.html. A missing
  // file answers 404 and the page shows the English one instead, or leaves the animation out.
  if (INTRODUCTION_GIFS.has(pathname) && request.method === 'GET') {
    try {
      const gif = await readFile(path.join(root, pathname.slice(1)));
      response.writeHead(200, {
        'Content-Type': 'image/gif',
        'Content-Length': gif.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(gif);
    } catch (error) {
      if (error.code === 'ENOENT') sendJson(response, 404, { error: 'Not found.' });
      else sendRouteError(request, response, error, 'Unable to read the introduction animation');
    }
    return;
  }

  // The logo and icons, also shown before signing in.
  if (ICON_TYPES.has(pathname) && request.method === 'GET') {
    try {
      const icon = await readFile(path.join(root, pathname.slice(1)));
      response.writeHead(200, {
        'Content-Type': ICON_TYPES.get(pathname),
        'Content-Length': icon.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(icon);
    } catch (error) {
      if (error.code === 'ENOENT') sendJson(response, 404, { error: 'Not found.' });
      else sendRouteError(request, response, error, 'Unable to read the icon');
    }
    return;
  }

  // The countries a dog house can be in, also for the New dog house form before signing in.
  if (pathname === '/api/countries' && request.method === 'GET') {
    try {
      sendJson(response, 200, { countries: await countriesModule.listCountries() });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the countries');
    }
    return;
  }

  // The languages of the page texts and each language's texts, also before signing in (the sign-in screen).
  if (pathname === '/api/languages' && request.method === 'GET') {
    try {
      sendJson(response, 200, { languages: await languagesModule.listLanguages() });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the languages');
    }
    return;
  }

  const translationsMatch = pathname.match(/^\/api\/translations\/([a-z]{2,3}(?:-[A-Za-z]{2,4})?)$/);
  if (translationsMatch && request.method === 'GET') {
    try {
      sendJson(response, 200, { code: translationsMatch[1], texts: await languagesModule.readTexts(translationsMatch[1]) });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the page texts');
    }
    return;
  }

  // Who is signed in. Without a session it says whether DoggyFeed still needs its first user (setupNeeded).
  if (pathname === '/api/session' && request.method === 'GET') {
    try {
      const session = await housesModule.readSession(sessionToken(request));
      if (session) {
        sendJson(response, 200, { signedIn: true, ...session });
      } else {
        const setupNeeded = await housesModule.userCount() === 0;
        sendJson(response, 200, { signedIn: false, setupNeeded, setupHouseName: setupNeeded ? await housesModule.setupDogHouseName() : '' });
      }
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to check the sign-in');
    }
    return;
  }

  // A form token for the Sign in and New dog house forms; see modules/form-guard.js.
  if ((pathname === '/api/form-token' || pathname === '/api/dog-houses/form-token') && request.method === 'GET') {
    sendJson(response, 200, { token: formGuard.formToken() });
    return;
  }

  // Sign in, set up the first user, or create a new dog house with its first user. Each starts a session.
  if (['/api/session', '/api/setup', '/api/dog-houses'].includes(pathname) && request.method === 'POST') {
    const address = clientAddress(request);
    // New dog houses: hard limits on attempts per address and on dog houses created per day.
    if (pathname === '/api/dog-houses') {
      const wait = formGuard.signupWaitSeconds(address);
      if (wait) {
        response.setHeader('Retry-After', String(wait));
        sendJson(response, 429, { error: `Too many attempts to create a dog house. Try again in ${waitText(wait)}.` });
        return;
      }
      formGuard.noteSignupAttempt(address);
    }
    try {
      const body = await readRequestJson(request, 16 * 1024);
      let userId;
      if (pathname === '/api/session') {
        // Sign-in: hard limits on failed sign-ins, a honeypot and a timing check. A wrong username and a wrong
        // password get the same answer after the same password hashing, so no answer shows which usernames exist.
        const username = housesModule.normalUsername(body?.username);
        const browser = formGuard.knownBrowser(readCookie(request, BROWSER_COOKIE), username);
        const wait = formGuard.signInWaitSeconds(address, username, browser);
        if (wait) {
          response.setHeader('Retry-After', String(wait));
          sendJson(response, 429, { error: `Too many failed sign-ins. Try again in ${waitText(wait)}.` });
          return;
        }
        // Honeypot filled in: answer like a wrong password, so the bot learns nothing.
        if (formGuard.honeypotFilled(body)) {
          console.log(`Sign-in refused: the hidden honeypot field was filled in (from ${address}).`);
          formGuard.noteFailedSignIn(address, username, browser);
          await pause();
          sendJson(response, 401, { error: 'The username or password is wrong.', formRefresh: true });
          return;
        }
        const problem = formGuard.formTokenProblem(body?.formToken, Date.now(), formGuard.SIGN_IN_MIN_SECONDS);
        if (problem) {
          sendJson(response, 400, formTokenAnswer(problem));
          return;
        }
        formGuard.useFormToken(body.formToken);
        const takeBack = formGuard.noteFailedSignIn(address, username, browser);
        try {
          userId = await housesModule.checkSignIn(body?.username, body?.password);
        } catch (error) {
          takeBack();
          throw error;
        }
        if (!userId) {
          sendJson(response, 401, { error: 'The username or password is wrong.', formRefresh: true });
          return;
        }
        takeBack();
        formGuard.noteSignedIn(address, username, browser);
      } else if (pathname === '/api/setup') {
        userId = await housesModule.setUpFirstUser(body || {});
      } else {
        // Honeypot filled in: answer as if it worked (after a short pause), so the bot learns nothing, but create
        // nothing and start no session.
        if (formGuard.honeypotFilled(body)) {
          console.log(`New dog house refused: the hidden honeypot field was filled in (from ${address}).`);
          await pause();
          sendJson(response, 200, { signedIn: true });
          return;
        }
        const problem = formGuard.formTokenProblem(body?.formToken);
        if (problem) {
          sendJson(response, 400, formTokenAnswer(problem));
          return;
        }
        formGuard.useFormToken(body.formToken);
        userId = await housesModule.createDogHouseWithUser(body || {});
        formGuard.noteDogHouseCreated(address);
        console.log(`New dog house ${String(body.houseName || '').slice(0, 120)} created (from ${address}).`);
      }
      const token = await housesModule.startSession(userId);
      const session = await housesModule.readSession(token);
      response.setHeader('Set-Cookie', [
        sessionCookie(request, token, housesModule.SESSION_DAYS * 86400),
        cookie(request, BROWSER_COOKIE, formGuard.browserCookieValue(session.user.username), BROWSER_COOKIE_DAYS * 86400)
      ]);
      sendJson(response, 200, { signedIn: true, ...session });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to sign in');
    }
    return;
  }

  if (pathname === '/api/session/sign-out' && request.method === 'POST') {
    try {
      await housesModule.endSession(sessionToken(request));
      response.setHeader('Set-Cookie', sessionCookie(request, '', 0));
      sendJson(response, 200, { signedIn: false });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to sign out');
    }
    return;
  }

  // The signed-in user's dog house profile and its users. Changes use POST, as some proxies block PUT and DELETE.
  if (pathname === '/api/dog-house' || pathname.startsWith('/api/dog-house/')) {
    const session = await requireSession(request, response).catch(error => {
      sendRouteError(request, response, error, 'Unable to check the sign-in');
      return null;
    });
    if (!session) return;
    const houseId = session.house.id;
    const userMatch = /^\/api\/dog-house\/users\/([^/]+)\/(password|delete|guest)$/.exec(pathname);
    // A guest only looks at the dog house; the one change allowed is a new password for themselves.
    if (session.user.isGuest && request.method !== 'GET' && !(userMatch?.[2] === 'password' && decodeURIComponent(userMatch[1]) === session.user.id)) {
      sendJson(response, 403, { error: GUEST_REFUSED });
      return;
    }
    try {
      if (pathname === '/api/dog-house' && request.method === 'GET') {
        sendJson(response, 200, await housesModule.readDogHouse(houseId));
      } else if (pathname === '/api/dog-house' && request.method === 'POST') {
        // Room for the dog house photo, which the page shrinks before sending.
        await housesModule.updateDogHouse(houseId, await readRequestJson(request, housesModule.MAX_HOUSE_PHOTO_BYTES + 64 * 1024) || {});
        sendJson(response, 200, await housesModule.readDogHouse(houseId));
      } else if (pathname === '/api/dog-house/users' && request.method === 'POST') {
        const body = await readRequestJson(request, 16 * 1024);
        await housesModule.addUser(houseId, body?.username, body?.password, body?.isGuest === true);
        sendJson(response, 200, await housesModule.readDogHouse(houseId));
      } else if (userMatch && request.method === 'POST') {
        const userId = decodeURIComponent(userMatch[1]);
        if (userMatch[2] === 'password') {
          const body = await readRequestJson(request, 16 * 1024);
          await housesModule.setPassword(houseId, userId, body?.password, userId === session.user.id ? sessionToken(request) : '');
        } else if (userMatch[2] === 'guest') {
          const body = await readRequestJson(request, 16 * 1024);
          await housesModule.setGuest(houseId, userId, body?.isGuest === true, session.user.id);
        } else {
          await housesModule.removeUser(houseId, userId, session.user.id);
        }
        sendJson(response, 200, await housesModule.readDogHouse(houseId));
      } else {
        sendJson(response, 404, { error: 'Not found.' });
      }
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to change the dog house');
    }
    return;
  }

  // Admin console: all dog houses and users. Only for signed-in administrators. Changes use POST.
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    const session = await requireSession(request, response).catch(error => {
      sendRouteError(request, response, error, 'Unable to check the sign-in');
      return null;
    });
    if (!session) return;
    if (!session.user.isAdmin) {
      sendJson(response, 403, { error: 'Only administrators can use the admin console.' });
      return;
    }
    const decode = value => decodeURIComponent(value);
    const houseMatch = /^\/api\/admin\/dog-houses\/([^/]+)(?:\/(delete))?$/.exec(pathname);
    const userMatch = /^\/api\/admin\/users\/([^/]+)\/(password|admin|guest|move|delete)$/.exec(pathname);
    try {
      if (request.method === 'GET' && pathname === '/api/admin') {
        sendJson(response, 200, await housesModule.adminOverview());
        return;
      }
      // Countries: list with how many dog houses are in each, add or change, and delete.
      if (pathname === '/api/admin/countries' || pathname.startsWith('/api/admin/countries/')) {
        const action = pathname.slice('/api/admin/countries/'.length);
        if (request.method === 'POST' && ['save', 'delete'].includes(action)) {
          const body = await readRequestJson(request, 16 * 1024) || {};
          if (action === 'save') await countriesModule.saveCountry(body);
          else await countriesModule.deleteCountry(body.code);
        } else if (request.method !== 'GET' || pathname !== '/api/admin/countries') {
          sendJson(response, 404, { error: 'Not found.' });
          return;
        }
        sendJson(response, 200, { countries: await countriesModule.adminCountries() });
        return;
      }
      // Global food library: list, add or change (with a picture), delete selected foods, import CSV rows,
      // and store pictures matched to foods by file name.
      if (pathname === '/api/admin/global-foods' || pathname.startsWith('/api/admin/global-foods/')) {
        if (request.method === 'GET' && pathname === '/api/admin/global-foods') {
          sendJson(response, 200, { foods: await globalFoods.listGlobalFoods() });
          return;
        }
        const action = pathname.slice('/api/admin/global-foods/'.length);
        if (request.method !== 'POST' || !['save', 'delete', 'import', 'pictures'].includes(action)) {
          sendJson(response, 404, { error: 'Not found.' });
          return;
        }
        const body = await readRequestJson(request, 8 * 1024 * 1024) || {};
        let result = {};
        if (action === 'save') result = { id: await globalFoods.saveGlobalFood(body) };
        if (action === 'delete') result = { deleted: await globalFoods.deleteGlobalFoods(body.ids) };
        if (action === 'pictures') result = { pictures: await globalFoods.setGlobalPictures(body.pictures) };
        if (action === 'import') {
          result = await globalFoods.importGlobalFoods(body.foods);
          console.log(`Global food library import by ${session.user.username}: ${result.added} added, ${result.updated} updated.`);
        }
        sendJson(response, 200, { ...result, foods: await globalFoods.listGlobalFoods() });
        return;
      }
      if (request.method !== 'POST') {
        sendJson(response, 404, { error: 'Not found.' });
        return;
      }
      const body = await readRequestJson(request, 16 * 1024) || {};
      if (pathname === '/api/admin/dog-houses') {
        await housesModule.adminCreateDogHouse(body);
      } else if (houseMatch && houseMatch[2] === 'delete') {
        const name = await housesModule.adminDeleteDogHouse(decode(houseMatch[1]), body.confirmName, session.house.id);
        console.log(`Dog house ${name} and all its data were deleted by ${session.user.username}.`);
      } else if (houseMatch) {
        await housesModule.adminUpdateDogHouse(decode(houseMatch[1]), body);
      } else if (pathname === '/api/admin/users') {
        await housesModule.adminAddUser(body);
      } else if (userMatch) {
        const userId = decode(userMatch[1]);
        if (userMatch[2] === 'password') await housesModule.adminSetPassword(userId, body.password, userId === session.user.id ? sessionToken(request) : '');
        if (userMatch[2] === 'admin') await housesModule.adminSetAdmin(userId, body.isAdmin === true, session.user.id);
        if (userMatch[2] === 'guest') await housesModule.adminSetGuest(userId, body.isGuest === true, session.user.id);
        if (userMatch[2] === 'move') await housesModule.adminMoveUser(userId, String(body.houseId || ''), session.user.id);
        if (userMatch[2] === 'delete') await housesModule.adminDeleteUser(userId, session.user.id);
      } else {
        sendJson(response, 404, { error: 'Not found.' });
        return;
      }
      sendJson(response, 200, await housesModule.adminOverview());
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to change the administration data');
    }
    return;
  }

  // Everything below reads or changes a dog house's data, so it needs a signed-in user. It only ever reaches the
  // data of that user's dog house.
  const needsSession = pathname === '/api/state' || pathname === '/api/state/revision' ||
    pathname.startsWith('/api/pictures/') || pathname === '/api/global-foods' || pathname === '/api/global-foods/export' || pathname === '/api/web-foods' || pathname === '/api/web-foods/picture' || pathname === '/api/served-meals' || pathname.startsWith('/api/served-meals/') || pathname === '/api/backup' || pathname === '/api/vet-attachments' || pathname.startsWith('/api/vet-attachments/');
  const isConnectionTest = pathname === '/api/state' && request.method === 'POST' &&
    new URL(request.url, 'http://localhost').searchParams.get('connectionTest') === '1';
  let session = null;
  if (needsSession && !isConnectionTest) {
    try {
      session = await requireSession(request, response);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to check the sign-in');
      return;
    }
    if (!session) return;
  }
  const dogHouseId = session?.house.id;
  if (session?.user.isGuest && request.method !== 'GET') {
    sendJson(response, 403, { error: GUEST_REFUSED });
    return;
  }

  if (pathname === '/api/state' && request.method === 'GET') {
    // Loads taking over 5 seconds are logged, split into the MariaDB read and sending the answer, to tell a slow
    // database from a slow connection to the browser.
    const started = Date.now();
    try {
      // A dog house without saved data answers { empty: true }; the page then starts it with sample data.
      const state = await readState(dogHouseId);
      const readMs = Date.now() - started;
      const house = { ...session.house, photo: await housesModule.readHousePhotoLink(dogHouseId) };
      const bytes = sendJson(response, 200, { ...(state || { empty: true, revision: 0 }), session: { ...session, house } });
      response.once('close', () => {
        const totalMs = Date.now() - started;
        if (totalMs <= 5000) return;
        const error = new Error(`Loading the data took ${(totalMs / 1000).toFixed(1)} s: reading MariaDB ${(readMs / 1000).toFixed(1)} s, sending ${Math.round(bytes / 1024)} KB ${((totalMs - readMs) / 1000).toFixed(1)} s${response.writableFinished ? '' : ' (not finished, the browser closed the connection)'}`);
        error.statusCode = 200;
        recordError('Slow data load', error, { request: 'GET /api/state', bodyBytes: bytes }).catch(() => {});
      });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read application data');
    }
    return;
  }

  // Backup my data: a ZIP with all data of the user's dog house in one Excel file and its pictures in folders.
  if (pathname === '/api/backup' && request.method === 'GET') {
    try {
      const createdAt = new Date();
      const zip = backupModule.buildBackupZip(await backupModule.readBackupData(dogHouseId), createdAt);
      const fileName = backupModule.backupFileName(session.house.name, createdAt);
      response.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zip.length,
        'Content-Disposition': `attachment; filename="${fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(zip);
      console.log(`Backup of ${session.house.name} downloaded by ${session.user.username} (${Math.round(zip.length / 1024)} KB)`);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to create the backup');
    }
    return;
  }

  // Files attached to vet records: upload (the record must be saved first), open and delete. Guests may only open them.
  if (pathname === '/api/vet-attachments' && request.method === 'POST') {
    try {
      const body = await readRequestJson(request, Math.ceil(vetModule.MAX_ATTACHMENT_BYTES * 4 / 3) + 64 * 1024);
      const file = await vetModule.addAttachment(dogHouseId, body || {});
      console.log(`Vet file ${file.name} (${Math.round(file.size / 1024)} KB) added by ${session.user.username}.`);
      sendJson(response, 201, { saved: true, file });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to add the file');
    }
    return;
  }
  const vetFileMatch = /^\/api\/vet-attachments\/([^/]+)(\/delete)?$/.exec(pathname);
  if (vetFileMatch && request.method === 'GET' && !vetFileMatch[2]) {
    try {
      const file = await vetModule.readAttachment(dogHouseId, decodeURIComponent(vetFileMatch[1]));
      if (!file) {
        sendJson(response, 404, { error: 'This file was not found.' });
        return;
      }
      // Pictures open with no permission to run anything; PDF files and downloads are left to the browser.
      if (file.type.startsWith('image/')) response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      response.writeHead(200, {
        'Content-Type': file.type,
        'Content-Length': file.data.length,
        'Content-Disposition': `${file.inline ? 'inline' : 'attachment'}; filename="${file.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(file.data);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the file');
    }
    return;
  }
  if (vetFileMatch && request.method === 'POST' && vetFileMatch[2]) {
    try {
      const deleted = await vetModule.deleteAttachment(dogHouseId, decodeURIComponent(vetFileMatch[1]));
      sendJson(response, deleted ? 200 : 404, deleted ? { deleted: true } : { error: 'This file was not found.' });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to delete the file');
    }
    return;
  }

  // The global food library for every signed-in user, to import foods from it into the dog house's food library.
  if (pathname === '/api/global-foods' && request.method === 'GET') {
    try {
      sendJson(response, 200, { foods: await globalFoods.listGlobalFoods() });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the global food library');
    }
    return;
  }

  // Copies one of the dog house's foods into the global food library. Only administrators may replace a global food
  // with the same name and country.
  if (pathname === '/api/global-foods/export' && request.method === 'POST') {
    try {
      const body = await readRequestJson(request, 16 * 1024) || {};
      const result = await globalFoods.exportFoodToGlobal(dogHouseId, body.foodId, body.country,
        { replace: body.replace === true && session.user.isAdmin });
      if (result.status !== 'exists') console.log(`Food ${result.name} ${result.status} in the global food library by ${session.user.username}.`);
      sendJson(response, 200, { ...result, canReplace: session.user.isAdmin });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to export the food to the global food library');
    }
    return;
  }

  // Web search for the Add food form: foods found on the web (TinyFish) or in Open Pet Food Facts, and their pictures.
  if (pathname === '/api/web-foods' && request.method === 'GET') {
    try {
      const params = new URL(request.url, 'http://localhost').searchParams;
      sendJson(response, 200, await webFoodSearch.searchWebFoods(params.get('q'),
        { country: session.house.country, language: params.get('language') }));
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to search the web for foods');
    }
    return;
  }
  if (pathname === '/api/web-foods/picture' && request.method === 'GET') {
    try {
      const picture = await webFoodSearch.readWebFoodPicture(new URL(request.url, 'http://localhost').searchParams.get('url'));
      response.writeHead(200, { 'Content-Type': picture.type, 'Content-Length': picture.bytes.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      response.end(picture.bytes);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to load the food picture');
    }
    return;
  }

  // Dog photos and food pictures, linked from the app data. Each link carries the picture's version, so the
  // browser may keep it for good and fetches a changed picture under its new link.
  const pictureMatch = /^\/api\/pictures\/(dog|food|house|global)\/([^/]+)$/.exec(pathname);
  if (pictureMatch && request.method === 'GET') {
    try {
      const picture = await readPicture(dogHouseId, pictureMatch[1], decodeURIComponent(pictureMatch[2]));
      if (!picture) {
        sendJson(response, 404, { error: 'Picture not found.' });
        return;
      }
      response.writeHead(200, {
        'Content-Type': picture.type,
        'Content-Length': picture.data.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(picture.data);
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the picture');
    }
    return;
  }

  if (pathname === '/api/state/revision' && request.method === 'GET') {
    try {
      sendJson(response, 200, { revision: await readRevision(dogHouseId), startedAt: serverInfo.startedAt });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the save number');
    }
    return;
  }

  // Connection test: the page sends requests of different sizes, content and addresses. They are only read
  // and answered, never saved, to find what a proxy or firewall between the browser and DoggyFeed holds back.
  if ((pathname === '/api/connection-test' && request.method === 'POST') || isConnectionTest) {
    const started = Date.now();
    try {
      await readRequestJson(request);
      console.log(`Connection test reached the server: ${pathname}, ${request.bodyBytes} bytes, ${Date.now() - started} ms`);
      sendJson(response, 200, { ok: true, bytes: request.bodyBytes, path: pathname });
    } catch (error) {
      sendRouteError(request, response, error, 'Connection test failed');
    }
    return;
  }

  // The page saves with POST, because some proxies and hosting firewalls block PUT. PUT stays for older pages.
  if (pathname === '/api/state' && (request.method === 'POST' || request.method === 'PUT')) {
    // Each step is logged and a save still running after 20 seconds is recorded, so a save that never
    // finishes shows where it stopped instead of failing silently.
    const started = Date.now();
    let stage = 'receiving the data from the browser';
    console.log(`Save received from ${request.headers['x-forwarded-for'] || request.socket.remoteAddress}`);
    const watchdog = setTimeout(() => {
      const error = new Error(`The save has been running for 20 seconds and is still ${stage}.`);
      error.code = 'SAVE_TOO_SLOW';
      recordError('Save is taking too long', error, { request: `${request.method} /api/state`, bodyBytes: request.bodyBytes ?? null });
    }, 20000);
    try {
      const state = await readRequestJson(request);
      console.log(`Save data received: ${request.bodyBytes} bytes after ${Date.now() - started} ms`);
      if (!isValidState(state)) {
        sendJson(response, 400, { error: 'Application data has an invalid format.' });
        return;
      }
      stage = 'writing to the database';
      const result = await writeState(dogHouseId, state, Number.isInteger(state.baseRevision) ? state.baseRevision : null);
      console.log(`Save #${result.revision} of ${session.house.name} written after ${Date.now() - started} ms`);
      stage = 'recording the save';
      await recordSave({
        ...result,
        dogHouse: session.house.name,
        user: session.user.username,
        bodyBytes: request.bodyBytes ?? null,
        host: request.headers.host || null,
        forwardedFor: request.headers['x-forwarded-for'] || null,
        forwardedHost: request.headers['x-forwarded-host'] || null,
        client: request.socket.remoteAddress || null
      });
      sendJson(response, 200, { saved: true, ...result });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to save application data');
    } finally {
      clearTimeout(watchdog);
    }
    return;
  }

  if (pathname === '/api/served-meals' && request.method === 'GET') {
    try {
      const query = new URL(request.url, 'http://localhost').searchParams;
      const from = new Date(query.get('from'));
      const to = new Date(query.get('to'));
      if (!query.get('dogId') || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
        sendJson(response, 400, { error: 'Served bowls need a dog and a valid date range.' });
        return;
      }
      sendJson(response, 200, { meals: await mealsModule.getServedMeals(dogHouseId, query.get('dogId'), from, to) });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read served bowls');
    }
    return;
  }

  if (pathname === '/api/served-meals/last' && request.method === 'GET') {
    try {
      sendJson(response, 200, { last: await mealsModule.getLastServedMeals(dogHouseId) });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to read the last served bowls');
    }
    return;
  }

  if (pathname === '/api/served-meals' && request.method === 'POST') {
    try {
      const meal = await readRequestJson(request, 512 * 1024);
      if (!meal || typeof meal.dogId !== 'string' || !meal.dogId || !Array.isArray(meal.items)) {
        sendJson(response, 400, { error: 'A served bowl needs a dog and its foods.' });
        return;
      }
      const result = await mealsModule.recordServedMeal(dogHouseId, meal);
      sendJson(response, 201, { saved: true, ...result });
    } catch (error) {
      sendRouteError(request, response, error, 'Unable to record the served bowl');
    }
    return;
  }

  // Changing the date of a served bowl, or deleting it. Both use POST, as some proxies in front of DoggyFeed
  // block PUT and DELETE requests.
  const servedMatch = /^\/api\/served-meals\/([^/]+)\/(date|delete)$/.exec(pathname);
  if (servedMatch && request.method === 'POST') {
    const id = decodeURIComponent(servedMatch[1]);
    try {
      let found;
      if (servedMatch[2] === 'date') {
        const body = await readRequestJson(request, 4 * 1024);
        const servedAt = new Date(body?.servedAt);
        if (Number.isNaN(servedAt.getTime())) {
          sendJson(response, 400, { error: 'Choose a valid date and time.' });
          return;
        }
        found = await mealsModule.updateServedMealTime(dogHouseId, id, servedAt);
      } else {
        found = await mealsModule.deleteServedMeal(dogHouseId, id);
      }
      sendJson(response, found ? 200 : 404, found ? { saved: true } : { error: 'This served bowl was not found.' });
    } catch (error) {
      sendRouteError(request, response, error, servedMatch[2] === 'date' ? 'Unable to change the served bowl' : 'Unable to delete the served bowl');
    }
    return;
  }

  if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      // Compressed when the browser accepts it: the page is about a quarter of the size, so a slow or
      // unsteady connection (such as a phone's first one) is less likely to stall before the app script.
      const html = await readFile(path.join(root, 'index.html'));
      const gzip = /\bgzip\b/.test(request.headers['accept-encoding'] || '');
      const body = gzip ? gzipSync(html) : html;
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        // Never kept by the browser or a proxy, so a reload after an update always gets the new page.
        'Cache-Control': 'no-store, max-age=0',
        'Pragma': 'no-cache',
        'Vary': 'Accept-Encoding',
        'X-Content-Type-Options': 'nosniff',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {})
      });
      response.end(body);
    } catch (error) {
      console.error('Unable to serve the application:', error);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Unable to serve the application.');
    }
    return;
  }

  sendJson(response, 404, { error: 'Not found.' });
}

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '127.0.0.1';

async function startServer() {
  try {
    startupFingerprint = await serverCodeFingerprint();
    await initializeDatabase();
    formGuard.setBrowserSecret(await housesModule.readBrowserSecret());
    await countriesModule.seedCountries().catch(async error => {
      console.error('Unable to fill the countries table:', error.message);
      await recordError('Unable to fill the countries table', error);
    });
    await languagesModule.seedTexts().catch(async error => {
      console.error('Unable to write the page texts to the database:', error.message);
      await recordError('Unable to write the page texts', error);
    });
    server.listen(port, host, () => {
      console.log(`DoggyFeed is running at http://${host}:${port}`);
    });
  } catch (error) {
    console.error('Unable to start DoggyFeed. Check the MariaDB service and database settings.');
    await recordError('Unable to start DoggyFeed', error);
    await closeDatabase().catch(() => {});
    process.exitCode = 1;
  }
}

startServer();

