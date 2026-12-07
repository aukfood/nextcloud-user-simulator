/**
 * Prépare l'instance de test SANS lancer d'appel:
 *  - désactive l'assistant de première connexion (firstrunwizard), qui masque l'interface
 *    des comptes neufs (désactivable avec "setup": {"disableFirstRunWizard": false})
 *  - assouplit la politique de mots de passe (password_policy) pour les comptes de test,
 *    puis la rétablit au nettoyage (désactivable avec "setup": {"relaxPasswordPolicy": false})
 *  - désactive les aperçus (vignettes) du connecteur Euro-Office/OnlyOffice, puis les rétablit au nettoyage
 *    (désactivé par défaut: activer avec "setup": {"disableOfficePreviews": true})
 *  - crée les utilisateurs et les salons Talk par l'API.
 * (leader.js fait la même préparation tout seul: setup.js sert à préparer sans lancer de test.)
 *   node setup.js scenario.json
 */
import fs from 'node:fs';
import { makeLogger, applyCredentials, applyTlsSetting } from './lib/common.js';
import { provision } from './lib/provision.js';

const scenarioFile = process.argv[2] || 'scenario.json';
if (!fs.existsSync(scenarioFile)) {
  console.error(`${scenarioFile} introuvable : copier scenario.example.json en scenario.json puis le renseigner.`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
applyCredentials(cfg);
const log = makeLogger('setup');
applyTlsSetting(cfg, log);

// L'URL Nextcloud, les identifiants et le HPB viennent de scenario.json: rien n'est écrit en dur ici.
provision(cfg, log)
  .then(() => process.exit(0))
  .catch((e) => { log(`ERREUR: ${e.message}`); process.exit(1); });
