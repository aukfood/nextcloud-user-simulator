/**
 * Test local : faux serveur OCS qui simule password_policy et le statuscode 107.
 *   node tests/password-policy.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createUsers, relaxPasswordPolicy, restorePasswordPolicy } from '../lib/provision.js';

const POLICY_FILE = 'logs/password-policy.json';
const USER_PASSWORD = 'test'; // court et courant, refusé tant que la politique n'est pas assouplie

function ocs(res, { httpStatus = 200, statuscode = 200, message = 'OK', data = {} }) {
  res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ocs: {
      meta: {
        status: statuscode === 100 || statuscode === 200 ? 'ok' : 'failure',
        statuscode,
        message,
      },
      data,
    },
  }));
}

function parseForm(req, buf) {
  const type = req.headers['content-type'] || '';
  const text = buf.toString();
  if (type.includes('application/x-www-form-urlencoded') || text.includes('=')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try { return JSON.parse(text); } catch { return {}; }
}

function isFalsey(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off';
}

function policyHint(state) {
  if (!state.appEnabled) return null;
  const min = parseInt(String(state.keys.minLength ?? '10'), 10);
  const common = !isFalsey(state.keys.enforceNonCommonPassword ?? '1');
  const hibp = !isFalsey(state.keys.enforceHaveIBeenPwned ?? '1');
  if (USER_PASSWORD.length < min || common || hibp) {
    return 'Le mot de passe se trouve parmi les 1 000 000 de mots de passe les plus courants. Il doit comporter au moins 10 caractères et ne pas figurer dans la liste des mots de passe compromis';
  }
  return null;
}

function makeState(overrides = {}) {
  return {
    appInstalled: true,
    appEnabled: true,
    rejectSet: false,
    rejectDisable: false,
    keys: {
      minLength: '10',
      enforceNonCommonPassword: '1',
      enforceHaveIBeenPwned: '1',
    },
    users: [],
    ...overrides,
  };
}

function startServer(state) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const body = parseForm(req, Buffer.concat(chunks));
      const configRoot = '/ocs/v2.php/apps/provisioning_api/api/v1/config/apps/password_policy';

      if (pathname === '/ocs/v1.php/cloud/apps/password_policy' && req.method === 'GET') {
        if (!state.appInstalled) return ocs(res, { httpStatus: 404, statuscode: 998, message: 'The request app was not found', data: { message: 'The request app was not found' } });
        return ocs(res, { statuscode: 100, data: { id: 'password_policy', active: state.appEnabled } });
      }
      if (pathname === '/ocs/v1.php/cloud/apps/password_policy' && req.method === 'DELETE') {
        if (!state.appInstalled) return ocs(res, { httpStatus: 404, statuscode: 998, message: 'The request app was not found' });
        if (state.rejectDisable) {
          return ocs(res, { httpStatus: 403, statuscode: 403, message: 'Password confirmation is required' });
        }
        state.appEnabled = false;
        return ocs(res, { statuscode: 100, data: [] });
      }
      if (pathname === '/ocs/v1.php/cloud/apps/password_policy' && req.method === 'POST') {
        if (!state.appInstalled) return ocs(res, { httpStatus: 404, statuscode: 998, message: 'The request app was not found' });
        state.appEnabled = true;
        return ocs(res, { statuscode: 100, data: [] });
      }

      if (pathname === configRoot && req.method === 'GET') {
        if (!state.appInstalled) return ocs(res, { httpStatus: 404, statuscode: 404, message: 'Not found' });
        return ocs(res, { data: { data: Object.keys(state.keys) } });
      }
      if (pathname.startsWith(configRoot + '/') ) {
        const key = decodeURIComponent(pathname.slice(configRoot.length + 1));
        if (!state.appInstalled) return ocs(res, { httpStatus: 404, statuscode: 404, message: 'Not found' });
        if (req.method === 'GET') {
          const value = Object.hasOwn(state.keys, key) ? state.keys[key] : '';
          return ocs(res, { data: { data: value } });
        }
        if (req.method === 'POST') {
          if (state.rejectSet) {
            return ocs(res, { httpStatus: 403, statuscode: 403, message: 'Password confirmation is required' });
          }
          state.keys[key] = String(body.value ?? '');
          return ocs(res, { data: [] });
        }
        if (req.method === 'DELETE') {
          delete state.keys[key];
          return ocs(res, { data: [] });
        }
      }

      if (pathname === '/ocs/v1.php/cloud/users' && req.method === 'POST') {
        const hint = policyHint(state);
        if (hint) return ocs(res, { statuscode: 107, message: hint, data: { message: hint } });
        const id = body.userid;
        if (state.users.includes(id)) return ocs(res, { statuscode: 102, message: 'User already exists' });
        state.users.push(id);
        return ocs(res, { statuscode: 100, data: { id } });
      }

      ocs(res, { httpStatus: 404, statuscode: 404, message: `unexpected ${req.method} ${pathname}` });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

function logger(lines) {
  return (m) => lines.push(m);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function withCwd(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try { return await fn(); } finally { process.chdir(prev); }
}

async function run() {
  process.env.NC_ADMIN_USER = 'admin';
  process.env.NC_ADMIN_PASSWORD = 'admin-secret';
  process.env.NC_PASSWORD = USER_PASSWORD;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nus-policy-'));
  let failed = 0;
  const results = [];

  async function test(name, fn) {
    const dir = fs.mkdtempSync(path.join(tmp, 't-'));
    try {
      await withCwd(dir, fn);
      results.push(`OK  ${name}`);
    } catch (e) {
      failed++;
      results.push(`KO  ${name}: ${e.message}`);
    }
  }

  await test('lit, assouplit, crée le compte, puis rétablit', async () => {
    const state = makeState();
    const { server, url } = await startServer(state);
    const lines = [];
    const log = logger(lines);
    const cfg = { baseUrl: url, totalUsers: 1, setup: {} };
    try {
      await relaxPasswordPolicy(cfg, log);
      assert(state.keys.minLength === '1', `minLength devrait valoir 1, pas ${state.keys.minLength}`);
      assert(state.keys.enforceNonCommonPassword === '0', 'enforceNonCommonPassword devrait valoir 0');
      assert(state.keys.enforceHaveIBeenPwned === '0', 'enforceHaveIBeenPwned devrait valoir 0');
      assert(fs.existsSync(POLICY_FILE), 'snapshot manquant');
      const snap = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
      assert(snap.keys.minLength.existed === true && snap.keys.minLength.value === '10', 'origine de minLength incorrecte');
      assert(snap.keys.enforceNonCommonPassword.value === '1', 'origine de enforceNonCommonPassword incorrecte');
      assert(!snap.keys.enforceUpperLowerCase, 'ne pas enregistrer une clé déjà relâchée par défaut');
      await createUsers(cfg, log);
      assert(state.users.includes('user01'), 'user01 devrait être créé après assouplissement');
      await restorePasswordPolicy(cfg, log);
      assert(state.keys.minLength === '10', `minLength rétablie à 10, pas ${state.keys.minLength}`);
      assert(state.keys.enforceNonCommonPassword === '1', 'enforceNonCommonPassword non rétablie');
      assert(state.keys.enforceHaveIBeenPwned === '1', 'enforceHaveIBeenPwned non rétablie');
      assert(!fs.existsSync(POLICY_FILE), 'snapshot encore présent après rétablissement');
    } finally {
      server.close();
    }
  });

  await test('code 107 clair si relaxPasswordPolicy vaut false', async () => {
    const state = makeState();
    const { server, url } = await startServer(state);
    const lines = [];
    const log = logger(lines);
    const cfg = { baseUrl: url, totalUsers: 1, setup: { relaxPasswordPolicy: false } };
    try {
      await relaxPasswordPolicy(cfg, log);
      assert(state.keys.minLength === '10', 'politique ne devrait pas être modifiée');
      let err;
      try { await createUsers(cfg, log); } catch (e) { err = e; }
      assert(err, 'createUsers devrait échouer');
      assert(/HTTP 200 107/.test(err.message), `message inattendu: ${err.message}`);
      assert(/1 000 000/.test(err.message), `le texte de l'API devrait figurer: ${err.message}`);
      assert(/password_policy/.test(err.message), `le message devrait citer password_policy: ${err.message}`);
      assert(state.users.length === 0, 'aucun compte ne devrait être créé');
    } finally {
      server.close();
    }
  });

  await test('repli : désactive l\'app si la modification de config est refusée, puis la réactive', async () => {
    const state = makeState({ rejectSet: true });
    const { server, url } = await startServer(state);
    const lines = [];
    const log = logger(lines);
    const cfg = { baseUrl: url, totalUsers: 1, setup: {} };
    try {
      await relaxPasswordPolicy(cfg, log);
      assert(state.appEnabled === false, 'app devrait être désactivée en repli');
      assert(fs.existsSync(POLICY_FILE), 'snapshot manquant après repli');
      const snap = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
      assert(snap.disabledApp === true || snap.mode === 'disabled', 'snapshot devrait noter la désactivation');
      await createUsers(cfg, log);
      assert(state.users.includes('user01'), 'user01 devrait être créé une fois l\'app désactivée');
      await restorePasswordPolicy(cfg, log);
      assert(state.appEnabled === true, 'app devrait être réactivée');
      assert(!fs.existsSync(POLICY_FILE), 'snapshot encore présent');
    } finally {
      server.close();
    }
  });

  await test('app absente (404) : continuer sans erreur', async () => {
    const state = makeState({ appInstalled: false });
    const { server, url } = await startServer(state);
    const lines = [];
    const log = logger(lines);
    const cfg = { baseUrl: url, totalUsers: 1, setup: {} };
    try {
      await relaxPasswordPolicy(cfg, log);
      assert(lines.some((l) => /absente/.test(l)), `journal attendu "absente", obtenu: ${lines.join(' | ')}`);
      assert(!fs.existsSync(POLICY_FILE), 'pas de snapshot si l\'app est absente');
      await restorePasswordPolicy(cfg, log);
    } finally {
      server.close();
    }
  });

  await test('rétablissement après interruption : le snapshot déjà écrit suffit', async () => {
    const state = makeState({
      keys: { minLength: '1', enforceNonCommonPassword: '0', enforceHaveIBeenPwned: '0' },
    });
    const { server, url } = await startServer(state);
    const lines = [];
    const log = logger(lines);
    const cfg = { baseUrl: url, totalUsers: 1, setup: {} };
    try {
      fs.mkdirSync('logs', { recursive: true });
      fs.writeFileSync(POLICY_FILE, JSON.stringify({
        app: 'password_policy',
        mode: 'config',
        keys: {
          minLength: { existed: true, value: '10' },
          enforceNonCommonPassword: { existed: true, value: '1' },
          enforceHaveIBeenPwned: { existed: false, value: '' },
        },
      }, null, 2));
      await restorePasswordPolicy(cfg, log);
      assert(state.keys.minLength === '10', 'minLength non rétablie depuis le snapshot');
      assert(state.keys.enforceNonCommonPassword === '1', 'enforceNonCommonPassword non rétablie');
      assert(!Object.hasOwn(state.keys, 'enforceHaveIBeenPwned'), 'clé absente à l\'origine devrait être supprimée');
      assert(!fs.existsSync(POLICY_FILE), 'snapshot encore présent');
    } finally {
      server.close();
    }
  });

  for (const line of results) console.log(line);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) {
    console.error(`${failed} test(s) en échec`);
    process.exit(1);
  }
  console.log(`${results.length} tests OK`);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
