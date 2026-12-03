/**
 * Google Ads-konverteringssporing (public/app.js, blokken mellom
 * ADS-SPORING:START og ADS-SPORING:SLUTT).
 *
 * Kontrakt:
 * - Konfigurasjonen er aktivert med AW-ID/etikett fra Ads-kontoen.
 * - Uten konfigurasjon (tom AW-ID/etikett) er sporingen helt av:
 *   ingen lasting fra Google, ingen dataLayer, ingen feil.
 * - Med konfigurasjon fyrer en vellykket innsending av tilbuds-
 *   forespørsel nøyaktig én «conversion»-hendelse — fra begge
 *   suksessgrenene (hovedflyten og det manuelle skjemaet).
 *
 * Atferden testes ved å kjøre den avgrensede blokken i en VM med en
 * falsk nettleser, slik at testen ikke avhenger av resten av app.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const js = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const html = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');

function sporingsblokk() {
  const startMerke = js.indexOf('ADS-SPORING:START');
  const sluttMerke = js.indexOf('ADS-SPORING:SLUTT');
  assert.ok(startMerke >= 0 && sluttMerke > startMerke, 'sporingsblokken finnes i app.js');
  const fra = js.lastIndexOf('\n', startMerke) + 1;
  const til = js.indexOf('\n', sluttMerke);
  return js.slice(fra, til);
}

function lagKontekst() {
  const lagtTil = [];
  const ctx = {
    document: {
      createElement: (tag) => ({ tagName: tag }),
      head: { appendChild: (el) => lagtTil.push(el) }
    }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(sporingsblokk(), ctx);
  return { ctx, lagtTil };
}

function dataLayer(ctx) {
  // JSON-rundtur: VM-riket har egne prototyper, så rå arrayer feiler
  // deepStrictEqual selv når innholdet er likt.
  const json = vm.runInContext(
    'JSON.stringify(window.dataLayer ? window.dataLayer.map(function (a) { return [a[0], a[1], a[2] || null]; }) : [])',
    ctx
  );
  return JSON.parse(json);
}

test('konfigurasjonen er aktivert med AW-ID og etikett fra Ads-kontoen', () => {
  const blokk = sporingsblokk();
  assert.match(blokk, /id:\s*'AW-18566738749'/, 'ADS_KONVERTERING.id skal være AW-ID-en fra Ads-kontoen');
  assert.match(blokk, /etikett:\s*'UKdpCJ-h3cQdEL3mp5VF'/, 'ADS_KONVERTERING.etikett skal være konverteringsetiketten fra Ads-kontoen');
});

test('index.html laster ingenting fra Google — lasteren bor kun i den gatede blokken', () => {
  assert.doesNotMatch(html, /googletagmanager\.com|gtag\(/);
  assert.equal(js.split('googletagmanager.com/gtag/js').length - 1, 1, 'gtag-adressen finnes nøyaktig ett sted i app.js');
});

test('konverteringen kalles fra begge suksessgrenene for /api/inquiry', () => {
  assert.equal(js.split('function sporAdsKonvertering()').length - 1, 1, 'én definisjon');
  assert.equal(js.split('sporAdsKonvertering();').length - 1, 2, 'to kall: hovedflyt og manuelt skjema');
});

test('ukonfigurert: ingen lasting, ingen dataLayer, ingen feil', () => {
  const { ctx, lagtTil } = lagKontekst();
  vm.runInContext("ADS_KONVERTERING.id = ''; ADS_KONVERTERING.etikett = '';", ctx);
  vm.runInContext('sporAdsKonvertering(); sporAdsKonvertering();', ctx);
  assert.equal(lagtTil.length, 0, 'ingen <script> legges til');
  assert.deepEqual(dataLayer(ctx), [], 'ingen hendelser registreres');
});

test('konfigurert: laster én gang og fyrer nøyaktig én konvertering', () => {
  const { ctx, lagtTil } = lagKontekst();
  vm.runInContext("ADS_KONVERTERING.id = 'AW-TEST123'; ADS_KONVERTERING.etikett = 'etikett-test';", ctx);
  vm.runInContext('sporAdsKonvertering(); sporAdsKonvertering();', ctx);
  assert.equal(lagtTil.length, 1, 'gtag.js lastes nøyaktig én gang');
  assert.match(lagtTil[0].src, /googletagmanager\.com\/gtag\/js\?id=AW-TEST123/);
  const hendelser = dataLayer(ctx);
  const konverteringer = hendelser.filter((h) => h[0] === 'event' && h[1] === 'conversion');
  assert.equal(konverteringer.length, 1, 'nøyaktig én konverteringshendelse selv ved dobbeltkall');
  assert.equal(konverteringer[0][2].send_to, 'AW-TEST123/etikett-test');
});
