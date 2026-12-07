/**
 * Supprime les salons et les utilisateurs de test.
 * Rétablit aussi la politique de mots de passe et les aperçus Euro-Office/OnlyOffice modifiés par la préparation.
 * Par défaut, tous les salons "loadtest-*" et tous les comptes "userNN". Vérifier qu'aucun vrai compte userNN n'existe sur l'instance.
 *   node cleanup.js scenario.json                 supprime TOUS les salons "loadtest-*" et TOUS les "userNN"
 *   node cleanup.js scenario.json --rooms-only    seulement les salons (garde les utilisateurs)
 *   node cleanup.js scenario.json --users-only    seulement les utilisateurs (garde les salons)
 *   node cleanup.js scenario.json --current-only  seulement ce qui est dans logs/rooms.json et user01..totalUsers
 */
import fs from 'node:fs';
import { makeLogger, applyCredentials, applyTlsSetting } from './lib/common.js';
import { cleanup } from './lib/provision.js';

const scenarioFile = process.argv[2] || 'scenario.json';
if (!fs.existsSync(scenarioFile)) {
  console.error(`${scenarioFile} introuvable : copier scenario.example.json en scenario.json puis le renseigner.`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
applyCredentials(cfg);
const log = makeLogger('cleanup');
applyTlsSetting(cfg, log);
cleanup(cfg, {
  deleteUsers: !process.argv.includes('--rooms-only'),
  deleteRooms: !process.argv.includes('--users-only'),
  all: !process.argv.includes('--current-only'),
}, log)
  .then(() => process.exit(0))
  .catch((e) => { log(`ERREUR: ${e.message}`); process.exit(1); });
