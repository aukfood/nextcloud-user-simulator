/**
 * Test local: sélecteur du bouton d'appel (démarrer / rejoindre / quitter) sur une maquette HTML
 * qui reproduit le DOM de Talk, d'après les sources nextcloud/spreed:
 *  - Talk 25 (stable35) et 26 (main), src/components/TopBar/CallButton.vue: bouton scindé
 *    NcActions class="join-call join-call-actions--split" :inline="1", bouton principal
 *    NcActionButton class="start-call-button--split" :aria-label="startCallLabel"; flèche .action-item__menutoggle
 *  - Talk 22 à 24: bouton simple NcButton class="join-call"
 *  - Talk 15 à 21: NcButton id="call_button"
 *  - Quitter: src/components/CallView/CallEndLeaveButton.vue (Talk 25 et 26): class="leave-call" ou "leave-call-button--split"
 *  - nextcloud-vue src/components/NcActions/NcActions.vue: rendu inline = div.action-items > NcButton.action-item--single
 *  - l10n/fr.json: "Start call" = "Lancer l'appel" (Talk 18+), "Démarrer l'appel" (Talk 15 à 17)
 *   node tests/call-button.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { callButton, joinCall } from '../lib/common.js';

const url = pathToFileURL(path.resolve('tests/call-button.html')).href;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage();
let fails = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'OK   ' : 'ÉCHEC'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!cond) fails++;
};

/** Ne garde que la section demandée, pour tester chaque version de Talk isolément. */
async function only(section) {
  await page.goto(url);
  await page.evaluate((id) => {
    for (const s of document.querySelectorAll('section')) if (s.id !== id) s.remove();
    window.__clicked = null;
  }, section);
}
const clicked = () => page.evaluate(() => window.__clicked);

await only('split-fr');
await callButton(page, 'start').first().click();
check('Talk 25/26 bouton scindé FR "Lancer l\'appel": bouton principal cliqué, pas la flèche', (await clicked()) === 'split-main', await clicked());

await only('simple-join');
await callButton(page, 'start').first().click();
check('bouton simple class="join-call" "Rejoindre l\'appel"', (await clicked()) === 'simple-join', await clicked());

await only('old-start');
await callButton(page, 'start').first().click();
check('Talk 15 à 21 #call_button "Démarrer l\'appel"', (await clicked()) === 'old-start', await clicked());

await only('fallback-en');
await callButton(page, 'start').first().click();
check('repli par nom accessible EN "Start call", pas "Start call silently"', (await clicked()) === 'fallback-en', await clicked());

await only('leave-simple');
await callButton(page, 'leave').first().click();
check('quitter: bouton simple class="leave-call", pas "Quitter la conversation"', (await clicked()) === 'leave-simple', await clicked());

await only('leave-split');
await callButton(page, 'leave').first().click();
check('quitter: bouton principal du bouton scindé, pas la flèche', (await clicked()) === 'leave-split-main', await clicked());

// joinCall complet: bouton trouvé, clic, pas de bouton "Quitter" ensuite => entrée non confirmée mais pas d'exception
await only('split-fr');
const logs = [];
const r = await joinCall(page, 'user01', (m) => logs.push(m));
check('joinCall sur le bouton scindé: clic sur le bouton principal', (await clicked()) === 'split-main', await clicked());
check('joinCall: entrée non confirmée signalée (maquette sans appel)', r === false && logs.some((m) => m.includes('NON confirmée')));

// Échec clair: aucun bouton d'appel
await only('leave-simple');
let msg = '';
try { await joinCall(page, 'user02', () => {}); } catch (e) { msg = e.message; }
check('échec clair si aucun bouton d\'appel', msg.includes('bouton d\'appel introuvable') && msg.includes('Boutons visibles') && msg.includes('Quitter la conversation'), msg);

await browser.close();
console.log(fails ? `${fails} échec(s)` : 'Tous les tests passent');
process.exit(fails ? 1 : 0);
