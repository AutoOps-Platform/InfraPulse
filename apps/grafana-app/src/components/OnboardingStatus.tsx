import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, useStyles2 } from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import type { ConfigurationObservation, OnboardingErrorCode, OnboardingProgress } from '../api/types';
import { getStyles } from '../styles';
import { time } from './Common';

const POLL_MS = 10000;
const VIEW_LIMIT_MS = 60 * 60 * 1000;
const terminal = (p: OnboardingProgress) =>
  ['Success', 'Failed', 'Expired'].includes(p.state) || ['CleanupRequired', 'Retired'].includes(p.stage);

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
  Configuring: 'Đang cấu hình',
  Verifying: 'Đang xác minh',
  Success: 'Hoàn tất',
  Failed: 'Thất bại',
  Expired: 'Hết hạn',
  Decommissioning: 'Đang gỡ cài đặt',
  Retired: 'Đã gỡ',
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

const bindingLabels: Record<string, string> = {
  Active: 'Đang liên kết',
  Pending: 'Chờ liên kết',
  Decommissioning: 'Đang ngắt kết nối',
  CleanupRequired: 'Cần dọn dẹp',
  Retired: 'Đã ngắt',
};

const alertSyncLabels: Record<string, string> = {
  Synced: 'Đã đồng bộ',
  Pending: 'Chờ đồng bộ',
  Failed: 'Đồng bộ lỗi',
  Skipped: 'Bỏ qua',
};

const configStatusLabels: Record<string, string> = {
  Success: 'Thành công',
  Pending: 'Đang chờ',
  InProgress: 'Đang chạy',
  Failed: 'Thất bại',
  TimedOut: 'Quá thời gian',
};

export function alertSyncCurrent(p: OnboardingProgress): boolean {
  return (
    p.bindingState === 'Active' &&
    p.alertSync.state === 'Synced' &&
    p.alertSync.generation === p.generation &&
    p.alertSync.desiredHash !== null &&
    p.alertSync.syncedAt !== null
  );
}

const observed = (value: string | null) => value ?? 'Chưa xác minh';
const observedTime = (value: string | null) => (value === null ? '—' : time(value));
const shortHash = (value: string | null) =>
  value && value.length > 14 ? `${value.slice(0, 12)}…` : observed(value);

function stateColor(state: string): 'green' | 'orange' | 'red' | 'blue' {
  if (state === 'Success') return 'green';
  if (state === 'Failed' || state === 'Expired') return 'red';
  if (state === 'Pending' || state === 'Configuring' || state === 'Verifying') return 'orange';
  return 'blue';
}

function healthColor(health: string): 'green' | 'orange' | 'red' | 'blue' {
  if (health === 'Fresh') return 'green';
  if (health === 'Stale') return 'orange';
  if (health === 'Offline') return 'red';
  return 'blue';
}

function connColor(status: string | null): 'green' | 'red' | 'orange' | 'blue' {
  const s = (status ?? '').toLowerCase();
  if (s === 'online' || s === 'running' || s === 'active' || s === 'success') return 'green';
  if (s === 'failed' || s === 'stopped' || s === 'connectionlost' || s === 'inactive') return 'red';
  if (s === 'pending' || s === 'inprogress') return 'orange';
  return 'blue';
}

export function OnboardingStatus({
  progress: p,
  configuration,
  unavailable = false,
  compact = false,
}: {
  progress: OnboardingProgress;
  configuration?: ConfigurationObservation;
  unavailable?: boolean;
  compact?: boolean;
}) {
  const s = useStyles2(getStyles);
  const health = unavailable ? 'Unknown' : p.monitoring.health;
  const synced = !unavailable && alertSyncCurrent(p);
  const stateLabel = stateLabels[p.state] ?? p.state;
  const stageLabel = stageLabels[p.stage] ?? p.stage;
  const healthLabel = healthLabels[health] ?? health;
  const bindingLabel = p.bindingState ? (bindingLabels[p.bindingState] ?? p.bindingState) : 'Chưa liên kết';
  const alertSyncLabel = alertSyncLabels[p.alertSync.state] ?? p.alertSync.state;
  const configStatusLabel = configuration?.status
    ? (configStatusLabels[configuration.status] ?? configuration.status)
    : 'Chưa xác minh';

  if (compact) {
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
        <Badge text={`${stateLabel} · ${stageLabel}`} color={stateColor(p.state)} />
        <Badge text={`Dữ liệu: ${healthLabel}`} color={healthColor(health)} />
        <Badge text={synced ? 'Cảnh báo: OK' : 'Cần đồng bộ'} color={synced ? 'green' : 'orange'} />
      </div>
    );
  }

  return (
    <section aria-label="Trạng thái cài đặt máy chủ" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 3-card status overview strip */}
      <div className={s.statusStrip}>
        <div className={s.statusCard}>
          <div className={s.statusCardHead}>
            <span>Tiến trình cài đặt</span>
            <Badge text={stateLabel} color={stateColor(p.state)} />
          </div>
          <div className={s.statusCardMain}>{stageLabel}</div>
          <div className={s.statusCardSub}>
            Phiên bản #{p.generation} · Liên kết: <strong>{bindingLabel}</strong>
          </div>
        </div>

        <div className={s.statusCard}>
          <div className={s.statusCardHead}>
            <span>Thu thập dữ liệu</span>
            <Badge text={healthLabel} color={healthColor(health)} />
          </div>
          <div className={s.statusCardMain}>
            {p.monitoring.lastObservedSampleAt ? `Mẫu lúc ${time(p.monitoring.lastObservedSampleAt)}` : 'Chưa có mẫu dữ liệu'}
          </div>
          <div className={s.statusCardSub}>
            Kiểm tra gần nhất: {observedTime(p.monitoring.lastSuccessfulQueryAt)}
          </div>
        </div>

        <div className={s.statusCard}>
          <div className={s.statusCardHead}>
            <span>Đồng bộ cảnh báo</span>
            <Badge text={synced ? 'Đã đồng bộ' : alertSyncLabel} color={synced ? 'green' : 'orange'} />
          </div>
          <div className={s.statusCardMain}>{synced ? 'Quy tắc cảnh báo đang hoạt động' : 'Cần đồng bộ cảnh báo'}</div>
          <div className={s.statusCardSub}>
            Phiên bản #{p.alertSync.generation} · Đồng bộ lúc: {observedTime(p.alertSync.syncedAt)}
          </div>
        </div>
      </div>

      {p.errorCode && (
        <Alert severity="warning" title={`Mã lỗi: ${p.errorCode}`}>
          {reasons[p.errorCode]}
        </Alert>
      )}
      {(p.stage === 'CleanupRequired' || p.bindingState === 'CleanupRequired') && (
        <Alert severity="warning" title="Cần kiểm tra dọn dẹp">
          Hệ thống chưa xác nhận việc gỡ cài đặt đã hoàn tất. Quản trị viên cần kiểm tra trực tiếp trạng thái máy chủ.
        </Alert>
      )}

      {/* 2-column detail cards */}
      <div className={s.twoColGrid}>
        <div className={s.panelCard}>
          <h3 className={s.panelTitle}>Máy chủ &amp; Tác nhân giám sát</h3>
          <div className={s.kvList}>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Tên máy / IP</span>
              <span className={s.kvVal}>
                <span>{observed(p.agent.hostname)}</span>
                {p.agent.ipAddress && <span className={s.monoChip}>{p.agent.ipAddress}</span>}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Phiên bản HĐH</span>
              <span className={s.kvVal}>{observed(p.agent.osVersion)}</span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Mã tác nhân</span>
              <span className={s.kvVal}>
                {p.agent.nodeId ? <span className={s.monoChip}>{p.agent.nodeId}</span> : 'Chưa xác minh'}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Kết nối từ xa</span>
              <span className={s.kvVal}>
                {p.agent.ssmStatus ? (
                  <Badge text={p.agent.ssmStatus} color={connColor(p.agent.ssmStatus)} />
                ) : (
                  <span>Chưa xác minh</span>
                )}
                {p.agent.ssmAgentVersion && <span className={s.mutedText}>v{p.agent.ssmAgentVersion}</span>}
                {p.agent.ssmLastPingAt && (
                  <span className={s.mutedText}>· phản hồi {time(p.agent.ssmLastPingAt)}</span>
                )}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Bộ thu thập dữ liệu</span>
              <span className={s.kvVal}>
                {p.agent.cloudWatchServiceState ? (
                  <Badge text={p.agent.cloudWatchServiceState} color={connColor(p.agent.cloudWatchServiceState)} />
                ) : (
                  <span>Chưa xác minh</span>
                )}
                {p.agent.cloudWatchVersion && <span className={s.mutedText}>v{p.agent.cloudWatchVersion}</span>}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Ghi nhận gần nhất</span>
              <span className={s.kvVal}>{observedTime(p.agent.observedAt)}</span>
            </div>
          </div>
        </div>

        <div className={s.panelCard}>
          <h3 className={s.panelTitle}>Cấu hình &amp; Tiến độ kích hoạt</h3>
          <div className={s.kvList}>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Gói cài đặt</span>
              <span className={s.kvVal}>
                <Badge
                  text={p.availability.available ? 'Sẵn sàng' : 'Chưa hỗ trợ'}
                  color={p.availability.available ? 'green' : 'red'}
                />
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Cấu hình từ xa</span>
              <span className={s.kvVal}>
                {configuration?.status ? (
                  <Badge text={configStatusLabel} color={connColor(configuration.status)} />
                ) : (
                  <span>Chưa chạy</span>
                )}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Phiên bản cấu hình</span>
              <span className={s.kvVal}>
                {configuration?.version ? (
                  <span className={s.monoChip} title={configuration.version}>
                    {shortHash(configuration.version)}
                  </span>
                ) : (
                  '—'
                )}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Thời gian cấu hình</span>
              <span className={s.kvVal}>
                {configuration?.requestedAt ? (
                  <span className={s.mutedText}>
                    Yêu cầu: {observedTime(configuration.requestedAt)} · Hoàn tất: {observedTime(configuration.finishedAt)}
                  </span>
                ) : (
                  '—'
                )}
              </span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Hạn kích hoạt</span>
              <span className={s.kvVal}>{observedTime(p.expiresAt)}</span>
            </div>
            <div className={s.kvRow}>
              <span className={s.kvKey}>Lần kiểm tra tiếp theo</span>
              <span className={s.kvVal}>{observedTime(p.nextRunAt)}</span>
            </div>
          </div>
        </div>
      </div>

      {!synced && (
        <p className={s.mutedText}>
          Trạng thái cài đặt và sức khỏe thu thập dữ liệu được theo dõi độc lập. Quản trị viên có thể đồng bộ quy tắc cảnh báo cho phiên bản kết nối hiện tại khi cần.
        </p>
      )}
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
    const clear = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      clear();
      if (!mounted) return;
      if (performance.now() >= deadline) {
        setPollState('Đã hết giới hạn tự cập nhật 60 phút; bấm Làm mới khi cần');
        return;
      }
      if (current && terminal(current)) {
        setPollState('Đã ổn định; bấm Làm mới khi cần kiểm tra lại');
        return;
      }
      if (document.visibilityState !== 'visible') {
        setPollState('Tạm dừng cập nhật khi ẩn tab');
        return;
      }
      setPollState('Tự động cập nhật mỗi 10 giây');
      timer = setTimeout(() => {
        void read(false);
      }, Math.min(POLL_MS, deadline - performance.now()));
    };
    const read = (manual: boolean): Promise<OnboardingProgress | undefined> => {
      clear();
      if (!mounted) return Promise.resolve(undefined);
      if (inFlight) return manual ? inFlight.then(() => read(true)) : inFlight;
      if (!manual && (document.visibilityState !== 'visible' || performance.now() >= deadline || (current && terminal(current)))) {
        schedule();
        return Promise.resolve(undefined);
      }
      const requestRevision = revision;
      controller = new AbortController();
      const readController = controller;
      const signal = readController.signal;
      const readTimeout = setTimeout(
        () => readController.abort(),
        manual ? 30000 : Math.min(30000, Math.max(1, deadline - performance.now())),
      );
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
          if (mounted) {
            setReading(false);
            schedule();
          }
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
    const visible = () => {
      schedule();
    };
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
