import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const sourceRoot = new URL('../src/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('plugin.json', sourceRoot), 'utf8'));
const routesUrl = new URL('api/vm-routes.ts', sourceRoot).href;
let routesPromise;
function routes() {
  if (!routesPromise) {
    const hook = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === routesUrl && specifier === '@grafana/runtime') {
          return next('data:text/javascript,export const config = {appSubUrl:%22/grafana%22};', context);
        }
        return next(specifier, context);
      },
    });
    routesPromise = import(routesUrl).finally(() => hook.deregister());
  }
  return routesPromise;
}
const id = '11111111-1111-4111-8111-111111111111';
const vmRoot = '/grafana/a/infrapulse-infrapulse-app/vms';

test('plugin offers default VM menu, SSL Certificates, AIOps Incidents, and SaSa AI Assistant to Viewers', () => {
  const pages = manifest.includes.filter(({ addToNav, type }) => type === 'page' && addToNav);
  assert.deepEqual(pages.map(({ name, path, defaultNav, role }) => [name, path, defaultNav, role]), [
    ['VMs', '/a/infrapulse-infrapulse-app/vms', true, 'Viewer'],
    ['SSL Certificates', '/a/infrapulse-infrapulse-app/ssl', false, 'Viewer'],
    ['AIOps Incidents', '/a/infrapulse-infrapulse-app/incidents', false, 'Viewer'],
    ['SaSa AI Assistant', '/a/infrapulse-infrapulse-app/assistant', false, 'Viewer'],
  ]);
});

test('legacy inventory and setup links route to the selected VM only', async () => {
  const { legacyVmsHref } = await routes();
  assert.equal(legacyVmsHref(`?server=${id}&binding=forged`), `${vmRoot}?server=${id}`);
  assert.equal(legacyVmsHref('?server=bad'), vmRoot);
  assert.equal(legacyVmsHref(`?server=${id}&server=${id}`), vmRoot);
  assert.equal(legacyVmsHref(''), vmRoot);
});

test('fleet and detail link destinations use the deployed subpath and never inherit binding params', async () => {
  const { fleetHref, vmMetricsHref } = await routes();
  assert.equal(fleetHref(), '/grafana/d/infrapulse-fleet');
  const detail = vmMetricsHref(id);
  assert.equal(detail, `/grafana/d/infrapulse-linux-host?var-server_id=${id}`);
  assert.equal(vmMetricsHref(id, 'windows'), `/grafana/d/infrapulse-windows-host?var-server_id=${id}`);
  assert.equal(vmMetricsHref(`//foreign/?server=${id}`), undefined);
});

test('Grafana Go proxy allowlists SaSa AI assistant, predictive scan, and runbooks routes with tests', () => {
  const routesGo = readFileSync(new URL('../pkg/plugin/routes.go', import.meta.url), 'utf8');
  const appTestGo = readFileSync(new URL('../pkg/plugin/app_test.go', import.meta.url), 'utf8');

  assert.match(routesGo, /route\("POST",\s*`\/api\/v1\/aiops\/chat`\)/);
  assert.match(routesGo, /route\("POST",\s*`\/api\/v1\/aiops\/predictive\/scan`\)/);
  assert.match(routesGo, /route\("GET",\s*`\/api\/v1\/aiops\/runbooks`\)/);

  assert.match(appTestGo, /managementTarget\("POST",\s*"api\/v1\/aiops\/chat"/);
  assert.match(appTestGo, /managementTarget\("POST",\s*"api\/v1\/aiops\/predictive\/scan"/);
  assert.match(appTestGo, /managementTarget\("GET",\s*"api\/v1\/aiops\/runbooks"/);
  assert.match(appTestGo, /\{"GET",\s*"api\/v1\/aiops\/chat",\s*"api\/v1\/aiops\/chat"\}/);
  assert.match(appTestGo, /\{"POST",\s*"api\/v1\/aiops\/runbooks",\s*"api\/v1\/aiops\/runbooks"\}/);
});

test('SaSa AI Assistant client types, UI panel, dedicated page, and AIOpsIncidents link are wired together', () => {
  const typesTs = readFileSync(new URL('api/types.ts', sourceRoot), 'utf8');
  const clientTs = readFileSync(new URL('api/client.ts', sourceRoot), 'utf8');
  const appTsx = readFileSync(new URL('App.tsx', sourceRoot), 'utf8');
  const assistantPageTsx = readFileSync(new URL('pages/SaSaAssistant.tsx', sourceRoot), 'utf8');
  const panelTsx = readFileSync(new URL('components/SaSaAssistantPanel.tsx', sourceRoot), 'utf8');
  const incidentsTsx = readFileSync(new URL('pages/AIOpsIncidents.tsx', sourceRoot), 'utf8');

  for (const iface of [
    'AIOpsChatRequest',
    'AIOpsChatResponse',
    'PredictiveWarning',
    'PredictiveScanResponse',
    'RunbookCatalogItem',
    'RunbookCatalogResponse',
  ]) {
    assert.match(typesTs, new RegExp(`export interface ${iface}\\b`), `Missing interface ${iface}`);
  }

  assert.match(clientTs, /aiopsChat:\s*\([^)]*\)\s*=>\s*\r?\n?\s*request<AIOpsChatResponse>\('api\/v1\/aiops\/chat',\s*'POST'/);
  assert.match(clientTs, /aiopsPredictiveScan:\s*\([^)]*\)\s*=>\s*\r?\n?\s*request<PredictiveScanResponse>\('api\/v1\/aiops\/predictive\/scan',\s*'POST'/);
  assert.match(clientTs, /aiopsRunbooks:\s*\([^)]*\)\s*=>\s*\r?\n?\s*request<RunbookCatalogResponse>\('api\/v1\/aiops\/runbooks',\s*'GET'/);

  assert.match(panelTsx, /SaSa AI Assistant/);
  assert.match(panelTsx, /Dự báo \(Predictive\)/);
  assert.match(panelTsx, /Runbooks/);
  assert.match(panelTsx, /VM nào đang tốn RAM nhất 24h qua\?/);
  assert.match(panelTsx, /Container nào restart nhiều nhất tuần này\?/);
  assert.match(panelTsx, /Chứng chỉ SSL nào sắp hết hạn\?/);
  assert.match(panelTsx, /Hướng dẫn xử lý Container OOMKilled\?/);
  assert.match(panelTsx, /Quét dự báo 24h \(Predictive Scan\)/);
  assert.match(panelTsx, /api\.aiopsChat/);
  assert.match(panelTsx, /api\.aiopsPredictiveScan/);
  assert.match(panelTsx, /api\.aiopsRunbooks/);
  assert.match(panelTsx, /promql_executed/);
  assert.match(panelTsx, /data_points/);
  assert.match(panelTsx, /runbook_citations/);
  assert.match(panelTsx, /suggested_followups/);

  assert.match(appTsx, /<Route\s+path="assistant"\s+element=\{<SaSaAssistant\s*\/>\}\s*\/>/);
  assert.match(assistantPageTsx, /<SaSaAssistantPanel\s+fullPage\s*\/>/);
  assert.match(incidentsTsx, /\/a\/infrapulse-infrapulse-app\/assistant/);
  assert.match(incidentsTsx, /Phê duyệt \(Approve\)/);
  assert.match(incidentsTsx, /Từ chối \(Reject\)/);
});
