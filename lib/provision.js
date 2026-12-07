/**
 * lib/provision.js - préparation (et nettoyage) de l'instance de test par l'API Nextcloud / Talk.
 *
 *  - utilisateurs : API de provisioning   POST/DELETE /ocs/v1.php/cloud/users
 *  - salons Talk  : API Talk (spreed v4)  POST/DELETE /ocs/v2.php/apps/spreed/api/v4/room
 *
 * Identifiants: bloc "credentials" de scenario.json (voir applyCredentials dans common.js),
 * surchargeables par NC_ADMIN_USER / NC_ADMIN_PASSWORD / NC_PASSWORD.
 *
 * Config (scenario.json), bloc optionnel "setup":
 *   "setup": { "roomAccess": "public" | "invite", "concurrency": 5, "autoCleanup": false | "ifSuccess" | true,
 *              "autoCleanupUsers": true, "disableFirstRunWizard": true, "relaxPasswordPolicy": true,
 *              "disableOfficePreviews": false }
 *   - public : salon ouvert, tout utilisateur connecté qui connaît le lien peut le rejoindre
 *   - invite : salon privé, les utilisateurs sont ajoutés comme participants
 *   - relaxPasswordPolicy : avant de créer les comptes, assouplit la politique de mots de passe
 *     (app password_policy) et la rétablit au nettoyage. false pour désactiver (activé par défaut).
 *   - disableOfficePreviews : avant le test, désactive la génération d'aperçus (vignettes) du connecteur
 *     Euro-Office/OnlyOffice et la rétablit au nettoyage. true pour activer (désactivé par défaut).
 */
import fs from 'node:fs';
import { userName, callUsers as C_callUsers, sleep, tlsHint } from './common.js';
import { officePlan, totalAccounts, makeDocument, DOC_MIME } from './office.js';

const userPassword = () => {
  const p = process.env.NC_PASSWORD;
  if (!p) throw new Error('mot de passe des comptes de test manquant: renseigner credentials.userPassword dans scenario.json');
  return p;
};

function adminAuth() {
  const user = process.env.NC_ADMIN_USER || 'admin';
  const pass = process.env.NC_ADMIN_PASSWORD;
  if (!pass) throw new Error('mot de passe admin manquant: renseigner credentials.adminPassword dans scenario.json');
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

/** Appel OCS. body: objet JSON (Talk) ou { form: {...} } (provisioning). */
async function ocs(cfg, method, apiPath, body) {
  const headers = {
    Authorization: adminAuth(), 'OCS-APIRequest': 'true', Accept: 'application/json',
  };
  let payload;
  if (body?.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(body.form).toString();
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const sep = apiPath.includes('?') ? '&' : '?';
  const res = await ncFetch(`${cfg.baseUrl}${apiPath}${sep}format=json`, { method, headers, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* corps vide */ }
  return { http: res.status, meta: json?.ocs?.meta, data: json?.ocs?.data };
}

/** Exécute fn sur chaque élément avec au plus `limit` appels simultanés. */
async function pool(items, limit, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/** fetch avec un message clair si le certificat du serveur est refusé (voir insecureTls dans common.js). */
async function ncFetch(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (e) {
    const hint = tlsHint(e);
    if (hint) throw new Error(`${hint} (${e.cause?.code || e.message})`);
    throw e;
  }
}

export async function createUsers(cfg, log) {
  const conc = cfg.setup?.concurrency ?? 5;
  const ids = Array.from({ length: totalAccounts(cfg) }, (_, k) => userName(k + 1)); // participants + éditeurs dédiés
  let created = 0, existing = 0;
  await pool(ids, conc, async (id) => {
    const r = await ocs(cfg, 'POST', '/ocs/v1.php/cloud/users', {
      form: { userid: id, password: userPassword(), displayName: `Load ${id}` },
    });
    if (r.meta?.statuscode === 100) created++;
    else if (r.meta?.statuscode === 102) existing++; // déjà là: on le réutilise
    else {
      const code = r.meta?.statuscode;
      const hint = code === 107
        ? 'politique de mot de passe Nextcloud (app password_policy)'
        : 'politique de mot de passe ?';
      throw new Error(`création ${id} refusée: HTTP ${r.http} ${code} ${r.meta?.message || ''} (${hint})`);
    }
  });
  log(`Utilisateurs: ${created} créés, ${existing} déjà existants`);
  return ids;
}

export async function createRooms(cfg, prefix, userIds, log) {
  const access = cfg.setup?.roomAccess ?? 'public';
  const rooms = [];
  for (let r = 1; r <= cfg.rooms; r++) {
    // roomType 3 = conversation publique, 2 = groupe (privée)
    const res = await ocs(cfg, 'POST', '/ocs/v2.php/apps/spreed/api/v4/room', {
      roomType: access === 'public' ? 3 : 2, roomName: `${prefix}-${r}`,
    });
    const token = res.data?.token;
    if (!token) throw new Error(`création salon ${r} refusée: HTTP ${res.http} ${res.meta?.message || ''}`);
    if (access === 'invite') {
      const members = userIds.filter((_, k) => k % cfg.rooms === r - 1);
      await pool(members, cfg.setup?.concurrency ?? 5, (id) =>
        ocs(cfg, 'POST', `/ocs/v2.php/apps/spreed/api/v4/room/${token}/participants`,
          { newParticipant: id, source: 'users' }));
    }
    rooms.push({ token, name: `${prefix}-${r}`, url: `${cfg.baseUrl}/call/${token}` });
    log(`Salon ${prefix}-${r} créé (${access}): ${cfg.baseUrl}/call/${token}`);
  }
  return rooms;
}

/**
 * Désactive l'assistant de première connexion (firstrunwizard) qui masque l'interface des comptes neufs.
 * Désactivable avec "setup": {"disableFirstRunWizard": false}.
 */
export async function disableFirstRunWizard(cfg, log) {
  if (cfg.setup?.disableFirstRunWizard === false) return;
  try {
    const res = await ncFetch(`${cfg.baseUrl}/ocs/v1.php/cloud/apps/firstrunwizard?format=json`, {
      method: 'DELETE',
      headers: { Authorization: adminAuth(), 'OCS-APIRequest': 'true', Accept: 'application/json' },
    });
    const json = await res.json().catch(() => null);
    const code = json?.ocs?.meta?.statuscode;
    if (code === 100 || res.ok) log('Assistant de première connexion (firstrunwizard) désactivé');
    else log(`ATTENTION: désactivation de firstrunwizard refusée (HTTP ${res.status}, code ${code}). Utiliser: sudo -u www-data php occ app:disable firstrunwizard`);
  } catch (e) {
    log(`ATTENTION: désactivation de firstrunwizard impossible (${e.message}). Utiliser occ app:disable firstrunwizard`);
  }
}

const POLICY_APP = 'password_policy';
const POLICY_FILE = 'logs/password-policy.json';
// Clés lues dans PasswordPolicyConfig.php (nextcloud/password_policy). Contexte compte = sans suffixe.
const POLICY_KEYS = [
  'minLength',
  'enforceNonCommonPassword',
  'enforceHaveIBeenPwned',
  'enforceUpperLowerCase',
  'enforceNumericCharacters',
  'enforceSpecialCharacters',
];
// Défauts de l'app si la clé n'est pas encore écrite (mêmes valeurs que PasswordPolicyConfig.php).
const POLICY_DEFAULTS = {
  minLength: '10',
  enforceNonCommonPassword: '1',
  enforceHaveIBeenPwned: '1',
  enforceUpperLowerCase: '0',
  enforceNumericCharacters: '0',
  enforceSpecialCharacters: '0',
};
// Valeurs d'épreuve, assez basses pour des mots de passe de test courts et simples.
const POLICY_RELAXED = {
  minLength: '1',
  enforceNonCommonPassword: '0',
  enforceHaveIBeenPwned: '0',
  enforceUpperLowerCase: '0',
  enforceNumericCharacters: '0',
  enforceSpecialCharacters: '0',
};

const policyConfigPath = (key) =>
  `/ocs/v2.php/apps/provisioning_api/api/v1/config/apps/${POLICY_APP}` + (key ? `/${encodeURIComponent(key)}` : '');

/** Succès OCS : HTTP 200 et statuscode 100 (v1) ou 200 (v2). */
function ocsSuccess(r) {
  const c = r.meta?.statuscode;
  return (r.http === 200 || r.http === 201) && (c === undefined || c === 100 || c === 200);
}

/** App ou route absente : HTTP 404, ou codes OCS 404 / 998 (RESPOND_NOT_FOUND). */
function ocsMissing(r) {
  const c = r.meta?.statuscode;
  return r.http === 404 || c === 404 || c === 998;
}

function ocsNeedsConfirm(r) {
  const msg = String(r.meta?.message || r.data?.message || r.data?.data?.message || '');
  return r.http === 403 || r.meta?.statuscode === 403
    || /password confirmation is required/i.test(msg)
    || /confirmation du mot de passe/i.test(msg);
}

/**
 * L'API de config renvoie DataResponse(['data' => $value]), donc ocs.data vaut
 * { data: valeur } (tests de AppConfigController). On accepte aussi une valeur directe.
 */
function ocsValue(data) {
  if (data == null) return data;
  if (typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'data')) {
    const inner = data.data;
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
  }
  return data;
}

function ocsMessage(r) {
  return r.meta?.message || r.data?.message || r.data?.data?.message || '';
}

function isFalseyConfig(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off';
}

function isAlreadyRelaxed(key, raw) {
  if (key === 'minLength') return (parseInt(String(raw), 10) || 0) <= 1;
  return isFalseyConfig(raw);
}

function effectivePolicyValue(key, existed, raw) {
  if (!existed || raw === undefined || raw === null || raw === '') return POLICY_DEFAULTS[key];
  return String(raw);
}

function readPolicySnapshot() {
  if (!fs.existsSync(POLICY_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
  } catch (e) {
    return { _invalid: true, error: e.message };
  }
}

function writePolicySnapshot(snapshot) {
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync(POLICY_FILE, JSON.stringify(snapshot, null, 2));
}

function removePolicySnapshot() {
  if (fs.existsSync(POLICY_FILE)) fs.unlinkSync(POLICY_FILE);
}

async function readPolicyKeys(cfg) {
  const r = await ocs(cfg, 'GET', policyConfigPath());
  const value = ocsValue(r.data);
  const keys = Array.isArray(value) ? value.map(String)
    : Array.isArray(r.data) ? r.data.map(String)
    : [];
  return { r, keys };
}

async function readPolicyValue(cfg, key) {
  const r = await ocs(cfg, 'GET', policyConfigPath(key));
  const raw = ocsValue(r.data);
  const value = raw == null ? '' : String(raw);
  return { r, value };
}

async function setPolicyValue(cfg, key, value) {
  return ocs(cfg, 'POST', policyConfigPath(key), { form: { value: String(value) } });
}

async function deletePolicyValue(cfg, key) {
  return ocs(cfg, 'DELETE', policyConfigPath(key));
}

async function getPasswordPolicyApp(cfg) {
  return ocs(cfg, 'GET', `/ocs/v1.php/cloud/apps/${POLICY_APP}`);
}

function isAppActive(r) {
  const d = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
  if (d.active === true || d.active === 'true' || d.active === 1 || d.active === '1') return true;
  if (d.active === false || d.active === 'false' || d.active === 0 || d.active === '0') return false;
  const enabled = d.enabled ?? d.active;
  if (enabled === true || enabled === 'yes' || enabled === 'true' || enabled === 'enabled') return true;
  if (enabled === false || enabled === 'no' || enabled === 'false' || enabled === 'disabled') return false;
  return ocsSuccess(r);
}

/**
 * Assouplit la politique de mots de passe avant la création des comptes de test.
 * Option A : lit puis modifie les clés d'appconfig de password_policy
 *   GET/POST /ocs/v2.php/apps/provisioning_api/api/v1/config/apps/password_policy/<clé>
 * Option B (repli) : désactive l'app, puis la réactive au nettoyage.
 * Les valeurs d'origine vont dans logs/password-policy.json, y compris si le test est interrompu.
 * Désactivable avec "setup": {"relaxPasswordPolicy": false}. Activé par défaut.
 * Si l'app n'est pas installée ou si l'API répond 404, on continue sans erreur.
 */
export async function relaxPasswordPolicy(cfg, log) {
  if (cfg.setup?.relaxPasswordPolicy === false) return;
  try {
    const app = await getPasswordPolicyApp(cfg);
    if (ocsMissing(app)) {
      log('App password_policy absente: politique de mots de passe inchangée');
      return;
    }
    if (ocsSuccess(app) && !isAppActive(app)) {
      log('App password_policy déjà désactivée: politique de mots de passe inchangée');
      return;
    }

    const listed = await readPolicyKeys(cfg);
    if (ocsMissing(listed.r)) {
      log('API de configuration de password_policy introuvable (HTTP 404): politique inchangée');
      return;
    }
    if (!ocsSuccess(listed.r) && listed.r.http !== 200) {
      log(`ATTENTION: lecture de la politique de mots de passe refusée (HTTP ${listed.r.http} ${listed.r.meta?.statuscode} ${ocsMessage(listed.r)}). La création des comptes peut être refusée (code 107)`);
      return;
    }

    let snapshot = readPolicySnapshot();
    if (snapshot?._invalid) {
      log(`ATTENTION: logs/password-policy.json illisible (${snapshot.error}). Politique non modifiée, pour ne pas perdre les valeurs d'origine. Corriger ou supprimer ce fichier, ou lancer le nettoyage`);
      return;
    }
    if (!snapshot) snapshot = { app: POLICY_APP, mode: 'config', keys: {} };

    const existing = new Set(listed.keys);
    const changed = [];
    let writeFailed = null;
    for (const key of POLICY_KEYS) {
      const got = await readPolicyValue(cfg, key);
      if (ocsMissing(got.r)) {
        log('API de configuration de password_policy introuvable (HTTP 404): politique inchangée');
        return;
      }
      if (!ocsSuccess(got.r) && got.r.http !== 200) {
        writeFailed = got.r;
        break;
      }
      const existed = existing.has(key);
      const effective = effectivePolicyValue(key, existed, got.value);
      if (isAlreadyRelaxed(key, effective)) continue;
      const set = await setPolicyValue(cfg, key, POLICY_RELAXED[key]);
      if (!ocsSuccess(set)) {
        writeFailed = set;
        break;
      }
      // N'enregistrer que les clés effectivement modifiées, pour ne rétablir qu'elles.
      if (!snapshot.keys[key]) {
        snapshot.keys[key] = { existed, value: existed ? got.value : '' };
      }
      changed.push(key);
    }

    if (!writeFailed) {
      if (changed.length) {
        snapshot.mode = snapshot.mode || 'config';
        writePolicySnapshot(snapshot);
        log(`Politique de mots de passe assouplie (${changed.join(', ')}). Valeurs d'origine dans ${POLICY_FILE}, rétablies au nettoyage`);
      } else {
        log('Politique de mots de passe déjà compatible avec des mots de passe de test courts');
      }
      return;
    }

    if (changed.length) writePolicySnapshot(snapshot);
    const why = `HTTP ${writeFailed.http} ${writeFailed.meta?.statuscode} ${ocsMessage(writeFailed)}`;
    if (ocsNeedsConfirm(writeFailed)) {
      log(`Modification de la politique refusée (${why}, confirmation du mot de passe admin). Tentative de désactivation de l'app password_policy`);
    } else {
      log(`Modification de la politique refusée (${why}). Tentative de désactivation de l'app password_policy`);
    }
    await disablePasswordPolicyApp(cfg, log, snapshot);
  } catch (e) {
    log(`ATTENTION: assouplissement de la politique de mots de passe impossible (${e.message}). La création des comptes peut être refusée (code 107)`);
  }
}

async function disablePasswordPolicyApp(cfg, log, snapshot) {
  const r = await ocs(cfg, 'DELETE', `/ocs/v1.php/cloud/apps/${POLICY_APP}`);
  if (ocsMissing(r)) {
    log('App password_policy absente: politique de mots de passe inchangée');
    return;
  }
  if (!ocsSuccess(r)) {
    const why = `HTTP ${r.http} ${r.meta?.statuscode} ${ocsMessage(r)}`;
    const confirm = ocsNeedsConfirm(r)
      ? ' L\'API exige une confirmation du mot de passe admin, que l\'authentification basique ne suffit pas toujours à fournir'
      : '';
    log(`ATTENTION: impossible d'assouplir la politique de mots de passe (${why}).${confirm}. La création des comptes peut être refusée (code 107)`);
    return;
  }
  snapshot = snapshot && !snapshot._invalid ? snapshot : { app: POLICY_APP, keys: {} };
  snapshot.mode = 'disabled';
  snapshot.disabledApp = true;
  writePolicySnapshot(snapshot);
  log(`App password_policy désactivée (repli). Elle sera réactivée au nettoyage. État d'origine dans ${POLICY_FILE}`);
}

/**
 * Rétablit la politique enregistrée dans logs/password-policy.json.
 * Ne rétablit que ce qui a été modifié. Sans fichier, ou si l'API répond 404, ne fait rien.
 */
export async function restorePasswordPolicy(cfg, log) {
  if (cfg.setup?.relaxPasswordPolicy === false && !fs.existsSync(POLICY_FILE)) return;
  const snapshot = readPolicySnapshot();
  if (!snapshot) return;
  if (snapshot._invalid) {
    log(`ATTENTION: rétablissement de la politique impossible, ${POLICY_FILE} illisible (${snapshot.error})`);
    return;
  }
  try {
    let failed = false;
    if (snapshot.disabledApp || snapshot.mode === 'disabled') {
      const r = await ocs(cfg, 'POST', `/ocs/v1.php/cloud/apps/${POLICY_APP}`);
      if (ocsMissing(r)) {
        log('App password_policy absente au rétablissement: rien à réactiver');
      } else if (!ocsSuccess(r)) {
        failed = true;
        log(`ATTENTION: réactivation de password_policy refusée (HTTP ${r.http} ${r.meta?.statuscode} ${ocsMessage(r)}). Relancer: node cleanup.js scenario.json`);
      } else {
        log('App password_policy réactivée');
      }
    }
    const keys = snapshot.keys && typeof snapshot.keys === 'object' ? snapshot.keys : {};
    for (const [key, info] of Object.entries(keys)) {
      const existed = info && typeof info === 'object' ? info.existed !== false : true;
      const value = info && typeof info === 'object' ? info.value : info;
      let r;
      if (existed) r = await setPolicyValue(cfg, key, value ?? '');
      else r = await deletePolicyValue(cfg, key);
      if (ocsMissing(r)) {
        log('API de configuration de password_policy introuvable au rétablissement (HTTP 404)');
        break;
      }
      if (!ocsSuccess(r)) {
        failed = true;
        log(`ATTENTION: rétablissement de ${key} refusé (HTTP ${r.http} ${r.meta?.statuscode} ${ocsMessage(r)}). Relancer: node cleanup.js scenario.json`);
      }
    }
    if (!failed) {
      removePolicySnapshot();
      if (Object.keys(keys).length || snapshot.disabledApp) log('Politique de mots de passe rétablie');
    }
  } catch (e) {
    log(`ATTENTION: rétablissement de la politique de mots de passe impossible (${e.message}). Relancer: node cleanup.js scenario.json`);
  }
}

// --- Aperçus (vignettes) du connecteur Euro-Office/OnlyOffice ---
// Option "setup": {"disableOfficePreviews": true}, désactivée par défaut.
// Le connecteur convertit chaque document en image (getConvertedUri ... to jpg) pour ses vignettes: sous charge,
// ces conversions saturent le serveur d'édition et Nextcloud. Le réglage "Generate preview" du connecteur
// est la clé d'appconfig "preview" ("true" par défaut quand elle est absente, lue dans lib/AppConfig.php des connecteurs).
const PREVIEW_APPS = ['onlyoffice', 'eurooffice']; // identifiants d'app: ONLYOFFICE, et le connecteur Euro-Office (fork)
const PREVIEW_KEY = 'preview';
const PREVIEW_FILE = 'logs/office-previews.json';

const previewConfigPath = (app, key) =>
  `/ocs/v2.php/apps/provisioning_api/api/v1/config/apps/${app}` + (key ? `/${encodeURIComponent(key)}` : '');

function readPreviewSnapshot() {
  if (!fs.existsSync(PREVIEW_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(PREVIEW_FILE, 'utf8'));
  } catch (e) {
    return { _invalid: true, error: e.message };
  }
}

function writePreviewSnapshot(snapshot) {
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync(PREVIEW_FILE, JSON.stringify(snapshot, null, 2));
}

function removePreviewSnapshot() {
  if (fs.existsSync(PREVIEW_FILE)) fs.unlinkSync(PREVIEW_FILE);
}

/**
 * Désactive les aperçus du connecteur Euro-Office/OnlyOffice (clé "preview" à "false"),
 *   GET/POST /ocs/v2.php/apps/provisioning_api/api/v1/config/apps/<app>/preview
 * pour chaque connecteur actif (onlyoffice, eurooffice). La valeur d'origine va dans logs/office-previews.json
 * (écrit AVANT la modification, donc aussi utile si le test est interrompu), et est rétablie au nettoyage.
 * Désactivé par défaut: activer avec "setup": {"disableOfficePreviews": true}.
 * Sans connecteur actif, ou si l'API refuse, on continue sans erreur: le test se lance avec les aperçus en place.
 */
export async function disableOfficePreviews(cfg, log) {
  if (cfg.setup?.disableOfficePreviews !== true) return;
  try {
    const list = await ocs(cfg, 'GET', '/ocs/v1.php/cloud/apps?filter=enabled');
    if (!ocsSuccess(list)) {
      log(`ATTENTION: liste des apps Nextcloud illisible (HTTP ${list.http} ${list.meta?.statuscode} ${ocsMessage(list)}): aperçus Euro-Office/OnlyOffice inchangés`);
      return;
    }
    const enabled = Array.isArray(list.data?.apps) ? list.data.apps.map(String) : [];
    const apps = PREVIEW_APPS.filter((a) => enabled.includes(a));
    if (!apps.length) {
      log(`Aucun connecteur Euro-Office/OnlyOffice actif (${PREVIEW_APPS.join(', ')}): aperçus inchangés`);
      return;
    }

    let snapshot = readPreviewSnapshot();
    if (snapshot?._invalid) {
      log(`ATTENTION: ${PREVIEW_FILE} illisible (${snapshot.error}). Aperçus non modifiés, pour ne pas perdre les valeurs d'origine. Corriger ou supprimer ce fichier, ou lancer le nettoyage`);
      return;
    }
    if (!snapshot) snapshot = { key: PREVIEW_KEY, apps: {} };

    for (const app of apps) {
      const keys = await ocs(cfg, 'GET', previewConfigPath(app));
      if (!ocsSuccess(keys)) {
        log(`ATTENTION: lecture de la config de ${app} refusée (HTTP ${keys.http} ${keys.meta?.statuscode} ${ocsMessage(keys)}): aperçus de ${app} inchangés`);
        continue;
      }
      const value = ocsValue(keys.data);
      const existed = Array.isArray(value) && value.map(String).includes(PREVIEW_KEY);
      let before = '';
      if (existed) {
        const got = await ocs(cfg, 'GET', previewConfigPath(app, PREVIEW_KEY));
        if (!ocsSuccess(got)) {
          log(`ATTENTION: lecture des aperçus de ${app} refusée (HTTP ${got.http} ${got.meta?.statuscode} ${ocsMessage(got)}): aperçus de ${app} inchangés`);
          continue;
        }
        const raw = ocsValue(got.data);
        before = raw == null ? '' : String(raw);
      }
      // Le connecteur n'active les aperçus que si la valeur vaut exactement "true" (ou si la clé est absente).
      if (existed && before !== 'true') {
        log(`Aperçus de ${app} déjà désactivés: inchangés`);
        continue;
      }
      // Valeur d'origine enregistrée avant la modification (sauf si un test précédent l'a déjà fait).
      const hadEntry = Boolean(snapshot.apps[app]);
      if (!hadEntry) {
        snapshot.apps[app] = { existed, value: before };
        writePreviewSnapshot(snapshot);
      }
      const set = await ocs(cfg, 'POST', previewConfigPath(app, PREVIEW_KEY), { form: { value: 'false' } });
      if (!ocsSuccess(set)) {
        if (!hadEntry) {
          delete snapshot.apps[app];
          if (Object.keys(snapshot.apps).length) writePreviewSnapshot(snapshot); else removePreviewSnapshot();
        }
        const why = `HTTP ${set.http} ${set.meta?.statuscode} ${ocsMessage(set)}`;
        const confirm = ocsNeedsConfirm(set)
          ? ' L\'API exige une confirmation du mot de passe admin (mot de passe réel du compte, pas un mot de passe d\'application)'
          : '';
        log(`ATTENTION: désactivation des aperçus de ${app} refusée (${why}).${confirm} Le test continue avec les aperçus en place`);
        continue;
      }
      log(`Aperçus de ${app} désactivés. Valeur d'origine dans ${PREVIEW_FILE}, rétablie au nettoyage`);
    }
  } catch (e) {
    log(`ATTENTION: désactivation des aperçus Euro-Office/OnlyOffice impossible (${e.message}). Le test continue avec les aperçus en place`);
  }
}

/**
 * Rétablit les aperçus enregistrés dans logs/office-previews.json: remet la valeur d'origine,
 * ou supprime la clé si elle n'existait pas. Sans fichier, ou si l'app a disparu (404), ne fait rien.
 * En cas d'échec, le fichier garde les apps non rétablies pour pouvoir relancer le nettoyage.
 */
export async function restoreOfficePreviews(cfg, log) {
  const snapshot = readPreviewSnapshot();
  if (!snapshot) return;
  if (snapshot._invalid) {
    log(`ATTENTION: rétablissement des aperçus impossible, ${PREVIEW_FILE} illisible (${snapshot.error})`);
    return;
  }
  try {
    const apps = snapshot.apps && typeof snapshot.apps === 'object' ? snapshot.apps : {};
    const remaining = {};
    for (const [app, info] of Object.entries(apps)) {
      const existed = info && typeof info === 'object' ? info.existed !== false : true;
      const value = info && typeof info === 'object' ? info.value : info;
      let r;
      if (existed) r = await ocs(cfg, 'POST', previewConfigPath(app, PREVIEW_KEY), { form: { value: String(value ?? 'true') } });
      else r = await ocs(cfg, 'DELETE', previewConfigPath(app, PREVIEW_KEY));
      if (ocsMissing(r)) {
        log(`App ${app} absente au rétablissement: rien à rétablir`);
      } else if (!ocsSuccess(r)) {
        remaining[app] = info;
        log(`ATTENTION: rétablissement des aperçus de ${app} refusé (HTTP ${r.http} ${r.meta?.statuscode} ${ocsMessage(r)}). Relancer: node cleanup.js scenario.json`);
      } else {
        log(`Aperçus de ${app} rétablis`);
      }
    }
    if (Object.keys(remaining).length) writePreviewSnapshot({ ...snapshot, apps: remaining });
    else removePreviewSnapshot();
  } catch (e) {
    log(`ATTENTION: rétablissement des aperçus Euro-Office/OnlyOffice impossible (${e.message}). Relancer: node cleanup.js scenario.json`);
  }
}

const adminName = () => process.env.NC_ADMIN_USER || 'admin';
const davUrl = (cfg, p) => `${cfg.baseUrl}/remote.php/dav/files/${encodeURIComponent(adminName())}/${p}`;

/** Crée les documents .odt ou .docx (office.format) de l'admin (WebDAV) et les partage en édition avec leurs éditeurs (API de partage). */
export async function createDocuments(cfg, log) {
  const plan = officePlan(cfg);
  if (!plan.enabled) return;
  const auth = { Authorization: adminAuth() };
  const mk = await ncFetch(davUrl(cfg, plan.folder), { method: 'MKCOL', headers: auth });
  if (![201, 405].includes(mk.status)) throw new Error(`création du dossier ${plan.folder} refusée (HTTP ${mk.status})`);
  const ids = {}; // nom du document => identifiant Nextcloud (pour l'ouvrir directement)
  for (let d = 1; d <= plan.documents; d++) {
    const name = plan.fileName(d);
    const put = await ncFetch(davUrl(cfg, `${plan.folder}/${name}`), {
      method: 'PUT', headers: { ...auth, 'Content-Type': DOC_MIME[plan.format] },
      body: makeDocument(plan.format, plan.per, `Document de charge ${d}`),
    });
    if (![201, 204].includes(put.status)) throw new Error(`création du document ${name} refusée (HTTP ${put.status})`);
    ids[name] = put.headers.get('oc-fileid') ? parseInt(put.headers.get('oc-fileid'), 10) : null;
    const editors = plan.editors.filter((e) => e.doc === d);
    await pool(editors, cfg.setup?.concurrency ?? 5, async (e) => {
      const r = await ocs(cfg, 'POST', '/ocs/v2.php/apps/files_sharing/api/v1/shares', {
        form: { path: `/${plan.folder}/${name}`, shareType: '0', shareWith: e.user, permissions: '3' }, // 3 = lecture + modification
      });
      if (r.http !== 200) log(`ATTENTION: partage de ${name} avec ${e.user} refusé (HTTP ${r.http} ${r.meta?.message || ''})`);
    });
    log(`Document ${name} créé (id ${ids[name] ?? '?'}) et partagé avec ${editors.map((e) => e.user).join(', ')}`);
  }
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/docs.json', JSON.stringify(ids, null, 2)); // lu par le runner (et à copier sur les PC followers)
}

/**
 * Supprime le dossier des documents de charge (et donc leurs partages).
 * HTTP 423 (verrouillé): l'éditeur (Euro-Office/OnlyOffice surtout) enregistre et ferme encore les documents après la fermeture des navigateurs.
 * On réessaie alors toutes les 5 s pendant 60 s.
 */
async function deleteDocuments(cfg, log) {
  // Dossier des documents: office.folder, défaut 'loadtest-docs'.
  const folder = cfg.office?.folder || 'loadtest-docs';
  const start = Date.now();
  let r, waited = false;
  for (;;) {
    r = await ncFetch(davUrl(cfg, folder), { method: 'DELETE', headers: { Authorization: adminAuth() } });
    await r.text().catch(() => '');
    if (r.status !== 423 || Date.now() - start >= 60000) break;
    if (!waited) log(`Dossier de documents ${folder} encore verrouillé par l'éditeur (HTTP 423), nouvel essai toutes les 5 s pendant 60 s`);
    waited = true;
    await sleep(5000);
  }
  const after = waited ? ` après ${Math.round((Date.now() - start) / 1000)} s d'attente` : '';
  if (r.status === 204 || r.status === 200) log(`Dossier de documents ${folder} supprimé${after}`);
  else if (r.status === 423) {
    log(`ATTENTION: dossier ${folder} toujours verrouillé après 60 s (HTTP 423), NON supprimé. À supprimer à la main dans quelques minutes, `
      + `quand l'éditeur l'aura libéré : node cleanup.js scenario.json --rooms-only (supprime aussi les salons loadtest-*, garde les comptes), `
      + `ou Fichiers du compte admin, ou curl -k -u <admin> -X DELETE "${davUrl(cfg, folder)}"`);
  } else if (r.status !== 404) log(`ATTENTION: suppression du dossier ${folder} refusée (HTTP ${r.status})${after}`);
}

/** Crée utilisateurs + salons et écrit logs/rooms.json (lu par le follower). */
export async function provision(cfg, log) {
  adminAuth(); // échoue tout de suite, avec un message clair, si le mot de passe admin est vide
  await disableFirstRunWizard(cfg, log);
  await relaxPasswordPolicy(cfg, log);
  await disableOfficePreviews(cfg, log);
  try {
    // Préfixe des salons de test: 'loadtest-'. Le nettoyage supprime tous les salons ainsi nommés.
    const prefix = `loadtest-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const users = await createUsers(cfg, log);
    const rooms = C_callUsers(cfg) > 0 ? await createRooms(cfg, prefix, users.slice(0, cfg.totalUsers), log) : []; // office seul: pas de salon
    await createDocuments(cfg, log);
    fs.mkdirSync('logs', { recursive: true });
    fs.writeFileSync('logs/rooms.json', JSON.stringify({
      prefix, rooms: rooms.map((r) => r.url), tokens: rooms.map((r) => r.token),
      totalUsers: cfg.totalUsers,
    }, null, 2));
    log('logs/rooms.json écrit. Le copier sur chaque PC follower (ou définir ROOMS_URLS) avant son lancement.');
    return rooms.map((r) => r.url);
  } catch (e) {
    // Si la préparation échoue après l'assouplissement, rétablir tout de suite
    // (conductor.sh ne nettoie pas quand le leader sort en code 1).
    await restorePasswordPolicy(cfg, log);
    await restoreOfficePreviews(cfg, log);
    throw e;
  }
}

/**
 * Nettoyage.
 *  - par défaut (all = true): supprime TOUS les salons dont le nom commence par "loadtest-" (visibles du compte admin)
 *    et TOUS les utilisateurs "userNN" existants, quel que soit le test qui les a créés.
 *  - all = false: supprime seulement les salons de logs/rooms.json et user01..totalUsers (ancien comportement).
 * deleteUsers = false: ne touche pas aux utilisateurs. deleteRooms = false: ne touche pas aux salons.
 */
export async function cleanup(cfg, { deleteUsers = true, deleteRooms = true, all = true } = {}, log) {
  adminAuth();
  const conc = cfg.setup?.concurrency ?? 5;
  // Toujours rétablir la politique, même si on ne supprime que les salons ou que les comptes,
  // et même après une interruption (logs/password-policy.json).
  await restorePasswordPolicy(cfg, log);
  // Idem pour les aperçus Euro-Office/OnlyOffice (logs/office-previews.json).
  await restoreOfficePreviews(cfg, log);
  if (all && deleteUsers) log('ATTENTION: suppression de TOUS les comptes "user" + chiffres (user01, user02...), même ceux non créés par ces tests');

  // --- Salons ---
  if (deleteRooms) {
  let tokens = [];
  if (fs.existsSync('logs/rooms.json')) tokens = JSON.parse(fs.readFileSync('logs/rooms.json', 'utf8')).tokens || [];
  if (all) {
    const r = await ocs(cfg, 'GET', '/ocs/v2.php/apps/spreed/api/v4/room');
    const list = Array.isArray(r.data) ? r.data : [];
    // Nettoyage: tous les salons dont le nom commence par 'loadtest-'.
    const found = list.filter((x) => String(x.name || x.displayName || '').startsWith('loadtest-')).map((x) => x.token);
    if (r.http !== 200) log(`ATTENTION: liste des salons impossible (HTTP ${r.http}), seuls ceux de rooms.json seront supprimés`);
    tokens = [...new Set([...tokens, ...found])];
  }
  if (tokens.length) {
    await pool(tokens, conc, async (t) => {
      const r = await ocs(cfg, 'DELETE', `/ocs/v2.php/apps/spreed/api/v4/room/${t}`);
      log(`Salon ${t} supprimé (HTTP ${r.http})`);
    });
  } else log('Aucun salon à supprimer');
  if (fs.existsSync('logs/rooms.json')) fs.unlinkSync('logs/rooms.json');
  await deleteDocuments(cfg, log);
  if (fs.existsSync('logs/docs.json')) fs.unlinkSync('logs/docs.json');
  }

  // --- Utilisateurs ---
  if (deleteUsers) {
    let ids;
    if (all) {
      // Liste paginée (limit raisonnable, certains Nextcloud refusent les grandes valeurs)
      ids = [];
      for (let offset = 0; offset < 100000; offset += 100) {
        const r = await ocs(cfg, 'GET', `/ocs/v1.php/cloud/users?search=user&limit=100&offset=${offset}`);
        if (r.http !== 200 && r.meta?.statuscode !== 100) {
          log(`ATTENTION: liste des utilisateurs impossible (HTTP ${r.http}, code ${r.meta?.statuscode} ${r.meta?.message || ''})`);
          break;
        }
        const page = r.data?.users || [];
        ids.push(...page.filter((u) => /^user\d+$/.test(u)));
        if (page.length < 100) break;
      }
      if (!ids.length) {
        // Repli: les comptes user01..totalUsers du scenario courant
        ids = Array.from({ length: totalAccounts(cfg) }, (_, k) => userName(k + 1));
        log('Repli: suppression de user01..user' + String(ids.length).padStart(2, '0'));
      }
    } else {
      ids = Array.from({ length: totalAccounts(cfg) }, (_, k) => userName(k + 1));
    }
    await pool(ids, conc, (id) => ocs(cfg, 'DELETE', `/ocs/v1.php/cloud/users/${id}`));
    log(`${ids.length} utilisateurs supprimés${ids.length ? ` (${ids[0]}...${ids[ids.length - 1]})` : ''}`);
  }
}
