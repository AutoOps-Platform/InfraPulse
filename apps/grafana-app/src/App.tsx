import React from 'react';
import { PageLayoutType } from '@grafana/data';
import { PluginPage } from '@grafana/runtime';
import { useStyles2 } from '@grafana/ui';
import { Route, Routes, useLocation } from 'react-router-dom';
import { api } from './api/client';
import { buildDashboardUrl } from './api/dashboard';
import { fleetHref, legacyVmsHref, selectedVm, vmsHref } from './api/vm-routes';
import { useResource } from './hooks/useApi';
import { LoadState, PrincipalContext } from './components/Common';
import AIOpsIncidents from './pages/AIOpsIncidents';
import SaSaAssistant from './pages/SaSaAssistant';
import Servers from './pages/Servers';
import SslTargets from './pages/SslTargets';
import { getStyles } from './styles';

function LegacyVms() {
  return <ExternalDestination href={legacyVmsHref(useLocation().search)} />;
}

function LegacyMonitoring() {
  const id = selectedVm(useLocation().search);
  const current = useResource(`legacy-monitoring:${id ?? ''}`, (signal) => api.inventoryServer(id!, signal), Boolean(id));
  if (!current.loading) {
    const dashboard = current.data && buildDashboardUrl(current.data);
    if (dashboard) return <ExternalDestination href={dashboard} />;
    return <ExternalDestination href={vmsHref(id)} />;
  }
  return <LoadState {...current} />;
}

function ExternalDestination({ href }: { href: string }) {
  React.useEffect(() => { window.location.replace(href); }, [href]);
  return <a href={href}>Tiếp tục tới bảng điều khiển</a>;
}

export default function App() {
  const principal = useResource('principal', api.me);
  const s = useStyles2(getStyles);
  const location = useLocation();
  const isAssistantPage = /\/assistant\/?$/.test(location.pathname);
  const fleet = fleetHref();
  return <PluginPage layout={isAssistantPage ? PageLayoutType.Custom : PageLayoutType.Standard}><div className={isAssistantPage ? s.fullViewport : s.root}>
    <LoadState {...principal}>
      {principal.data && <PrincipalContext.Provider value={principal.data}>
        <Routes>
          <Route path="vms" element={<Servers />} />
          <Route path="ssl" element={<SslTargets />} />
          <Route path="incidents" element={<AIOpsIncidents />} />
          <Route path="assistant" element={<SaSaAssistant />} />
          <Route path="servers" element={<LegacyVms />} />
          <Route path="install" element={<LegacyVms />} />
          <Route path="overview" element={fleet ? <ExternalDestination href={fleet} /> : <ExternalDestination href={vmsHref()} />} />
          <Route path="monitoring" element={<LegacyMonitoring />} />
          <Route path="*" element={<ExternalDestination href={vmsHref()} />} />
        </Routes>
      </PrincipalContext.Provider>}
    </LoadState>
  </div></PluginPage>;
}
