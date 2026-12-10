import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import type { ConfigurationObservation, OnboardingErrorCode, OnboardingProgress } from '../api/types';
import { time } from './Common';

const POLL_MS = 10000;
const VIEW_LIMIT_MS = 60 * 60 * 1000;
const terminal = (p: OnboardingProgress) => ['Success', 'Failed', 'Expired'].includes(p.state) || ['CleanupRequired', 'Retired'].includes(p.stage);
const reasons: Record<OnboardingErrorCode, string> = {
  activation_ambiguous: 'Kết quả kích hoạt chưa rõ ràng; vui lòng kiểm tra lại tiến độ trước khi tạo lại mã kích hoạt.',
  activation_expired: 'Mã kích hoạt đã hết hạn. Bạn có thể tạo lại mã kích hoạt mới nếu mã cũ chưa được sử dụng.',
  activation_unavailable: 'Tạm thời không thể tạo hoặc đối chiếu mã kích hoạt. Vui lòng thử lại sau.',
  registration_conflict: 'Phát hiện xung đột định danh đăng ký. Cần quản trị viên kiểm tra trực tiếp.',
  platform_mismatch: 'Hệ điều hành đăng ký không khớp với khai báo ban đầu. Cần quản trị viên kiểm tra.',
  configuration_failed: 'Cấu hình giám sát từ xa thất bại. Nếu máy chủ đã kết nối, hãy thử chạy lại cấu hình.',
  configuration_timeout: 'Quá trình cấu hình vượt quá thời gian chờ; hãy kiểm tra máy chủ trước khi thử lại.',
  verification_timeout: 'Quá trình xác minh dữ liệu giám sát vượt quá thời gian chờ.',
  metrics_unavailable: 'Chưa đọc được dữ liệu giám sát. Điều này không đồng nghĩa máy chủ đã tắt.',
  permission_denied: 'Hệ thống thiếu quyền thực hiện thao tác. Quản trị viên cần kiểm tra phân quyền.',
  contract_unqualified: 'Gói cài đặt chưa sẵn sàng cho hệ điều hành này.',
  cleanup_required: 'Quá trình gỡ cài đặt chưa hoàn tất. Quản trị viên cần kiểm tra và xử lý thủ công.',
  dependency_unavailable: 'Dịch vụ phụ thuộc tạm thời không khả dụng. Vui lòng thử lại sau.',
  superseded: 'Lần cài đặt này đã được thay thế bởi phiên bản mới hơn.',
};
const stateLabels: Record<string, string> = {
  Pending: 'Đang chờ',
  Success: 'Hoàn tất',
  Failed: 'Thất bại',
  Expired: 'Hết hạn',
};
const stageLabels: Record<string, string> = {
  AwaitingBootstrap: 'Chờ cài đặt',
  AwaitingRegistration: 'Chờ kết nối',
  ReconcilingActivation: 'Đang đối chiếu',
  Configuring: 'Đang cấu hình',
  VerifyingMetrics: 'Đang kiểm tra dữ liệu',
  Complete: 'Sẵn sàng',
  Failed: 'Lỗi',
  Expired: 'Hết hạn',
  Decommissioning: 'Đang gỡ cài đặt',
  CleanupRequired: 'Cần dọn dẹp',
  Retired: 'Đã gỡ',
};
const healthLabels: Record<string, string> = {
  Fresh: 'Ổn định',
  Stale: 'Dữ liệu cũ',
  Offline: 'Mất kết nối',
  Unknown: 'Chưa rõ',
};
export function alertSyncCurrent(p: OnboardingProgress): boolean {
  return p.bindingState === 'Active' && p.alertSync.state === 'Synced' && p.alertSync.generation === p.generation && p.alertSync.desiredHash !== null && p.alertSync.syncedAt !== null;
}
const observed = (value: string | null) => value ?? 'Chưa xác minh';
const observedTime = (value: string | null) => value === null ? 'Chưa xác minh' : time(value);
export function OnboardingStatus({ progress: p, configuration, unavailable = false, compact = false }: { progress: OnboardingProgress; configuration?: ConfigurationObservation; unavailable?: boolean; compact?: boolean }) {
  const health = unavailable ? 'Unknown' : p.monitoring.health;
  const synced = !unavailable && alertSyncCurrent(p);
  const stateLabel = stateLabels[p.state] ?? p.state;
  const stageLabel = stageLabels[p.stage] ?? p.stage;
  const healthLabel = healthLabels[health] ?? health;
  if (compact) return <span>{stateLabel} / {stageLabel} · Dữ liệu: {healthLabel} · {synced ? 'Cảnh báo đã đồng bộ' : 'Cần đồng bộ cảnh báo'}</span>;
  return (
    <section aria-label="Trạng thái cài đặt máy chủ">
      <h2>Trạng thái cài đặt: {stateLabel}</h2>
      <p>Giai đoạn: {stageLabel} · Phiên bản cài đặt: {p.generation} · Liên kết: {p.bindingState ?? 'Chưa có'}</p>
      <p>Hạn kích hoạt: {observedTime(p.expiresAt)} · Lần xử lý tiếp theo: {observedTime(p.nextRunAt)}</p>
      <p>Gói cài đặt: {p.availability.available ? 'Sẵn sàng cho hệ điều hành này' : 'Chưa có gói cài đặt phù hợp'}</p>
      <dl>
        <dt>Tên máy / Địa chỉ IP</dt><dd>{observed(p.agent.hostname)} / {observed(p.agent.ipAddress)}</dd>
        <dt>Phiên bản HĐH / Mã tác nhân</dt><dd>{observed(p.agent.osVersion)} / {observed(p.agent.nodeId)}</dd>
        <dt>Trạng thái kết nối / Phiên bản / Lần phản hồi cuối</dt><dd>{observed(p.agent.ssmStatus)} / {observed(p.agent.ssmAgentVersion)} / {observedTime(p.agent.ssmLastPingAt)}</dd>
        <dt>Bộ thu thập dữ liệu / Dịch vụ</dt><dd>{observed(p.agent.cloudWatchVersion)} / {observed(p.agent.cloudWatchServiceState)}</dd>
        <dt>Thời điểm ghi nhận thông tin</dt><dd>{observedTime(p.agent.observedAt)}</dd>
        <dt>Phiên bản cấu hình</dt><dd>{observed(configuration?.version ?? null)}</dd>
        <dt>Trạng thái cấu hình từ xa</dt><dd>{observed(configuration?.status ?? null)}</dd>
        <dt>Thời gian yêu cầu / Bắt đầu / Hoàn tất</dt><dd>{observedTime(configuration?.requestedAt ?? null)} / {observedTime(configuration?.startedAt ?? null)} / {observedTime(configuration?.finishedAt ?? null)}</dd>
      </dl>
      {p.errorCode && <Alert severity="warning" title={`Mã lỗi: ${p.errorCode}`}>{reasons[p.errorCode]}</Alert>}
      {(p.stage === 'CleanupRequired' || p.bindingState === 'CleanupRequired') && <Alert severity="warning" title="Cần kiểm tra dọn dẹp">Hệ thống chưa xác nhận việc gỡ cài đặt đã hoàn tất. Quản trị viên cần kiểm tra trực tiếp trạng thái máy chủ.</Alert>}
      <h3>Trạng thái thu thập dữ liệu: {healthLabel}</h3>
      <p>Mẫu dữ liệu gần nhất: {observedTime(p.monitoring.lastObservedSampleAt)} · Lần kiểm tra gần nhất: {observedTime(p.monitoring.lastSuccessfulQueryAt)}</p>
      <p>Trạng thái cài đặt và sức khỏe thu thập dữ liệu được theo dõi độc lập. Trạng thái "Chưa rõ" không đồng nghĩa máy chủ đã tắt.</p>
      <h3>{synced ? 'Cảnh báo đã đồng bộ' : 'Cần đồng bộ cảnh báo'}</h3>
      <p>Đồng bộ cảnh báo: {p.alertSync.state} · Phiên bản: {p.alertSync.generation} · Đồng bộ lúc: {observedTime(p.alertSync.syncedAt)}</p>
      {!synced && <p>Quản trị viên cần đồng bộ quy tắc cảnh báo cho phiên bản kết nối hiện tại của máy chủ này.</p>}
    </section>
  );
}

// Per mounted selected-server view: persisted GETs only, visible 10s cadence,
// finite 60m deadline, no overlapping reads, and no mutation/replay machinery.
export function useOnboardingProgress(serverId: string | undefined) {
  const [progress, setProgress] = useState<OnboardingProgress>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const [pollState, setPollState] = useState('Đang khởi tạo');
  const readRef = useRef<(manual: boolean) => Promise<OnboardingProgress | undefined>>(async () => undefined);
  const acceptRef = useRef<(p: OnboardingProgress) => void>(() => undefined);
  useEffect(() => {
    if (serverId === undefined) return;
    let mounted = true;
    const deadline = performance.now() + VIEW_LIMIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let readTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let inFlight: Promise<OnboardingProgress | undefined> | undefined;
    let current: OnboardingProgress | undefined;
    let revision = 0;
    const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const schedule = () => {
      clear();
      if (!mounted) return;
      if (performance.now() >= deadline) { setPollState('Đã hết giới hạn tự cập nhật 60 phút; hãy bấm Làm mới thủ công'); return; }
      if (current && terminal(current)) { setPollState('Đã ổn định; bấm Làm mới khi cần kiểm tra lại'); return; }
      if (document.visibilityState !== 'visible') { setPollState('Tạm dừng cập nhật khi ẩn tab'); return; }
      setPollState('Tự động cập nhật tiến độ mỗi 10 giây');
      timer = setTimeout(() => { void read(false); }, Math.min(POLL_MS, deadline - performance.now()));
    };
    const read = (manual: boolean): Promise<OnboardingProgress | undefined> => {
      clear();
      if (!mounted) return Promise.resolve(undefined);
      if (inFlight) return manual ? inFlight.then(() => read(true)) : inFlight;
      if (!manual && (document.visibilityState !== 'visible' || performance.now() >= deadline || (current && terminal(current)))) { schedule(); return Promise.resolve(undefined); }
      const requestRevision = revision;
      controller = new AbortController();
      const readController = controller;
      const signal = readController.signal;
      const readTimeout = setTimeout(() => readController.abort(), manual ? 30000 : Math.min(30000, Math.max(1, deadline - performance.now())));
      readTimer = readTimeout;
      setReading(true);
      inFlight = (async () => {
        try {
          const result = await api.onboarding(serverId, signal);
          if (!mounted || signal.aborted || requestRevision !== revision) return undefined;
          current = result;
          setProgress(result);
          setError(undefined);
          return result;
        } catch (failure: unknown) {
          if (mounted && requestRevision === revision) setError(errorMessage(failure));
          return undefined;
        } finally {
          clearTimeout(readTimeout);
          readTimer = undefined;
          inFlight = undefined;
          if (mounted) { setReading(false); schedule(); }
        }
      })();
      return inFlight;
    };
    readRef.current = read;
    acceptRef.current = (result) => {
      if (!mounted || result.serverId !== serverId) return;
      revision++;
      current = result;
      setProgress(result);
      setError(undefined);
      schedule();
    };
    const visible = () => { schedule(); };
    document.addEventListener('visibilitychange', visible);
    setProgress(undefined);
    setError(undefined);
    setReading(false);
    void read(false);
    return () => {
      mounted = false;
      clear();
      if (readTimer !== undefined) clearTimeout(readTimer);
      controller?.abort();
      readRef.current = async () => undefined;
      acceptRef.current = () => undefined;
      document.removeEventListener('visibilitychange', visible);
    };
  }, [serverId]);
  const refresh = useCallback(() => readRef.current(true), []);
  const accept = useCallback((p: OnboardingProgress) => acceptRef.current(p), []);
  return { progress, error, reading, pollState, refresh, accept };
}
