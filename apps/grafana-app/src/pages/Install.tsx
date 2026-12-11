import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, LinkButton, useStyles2 } from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import { buildDashboardUrl, buildRuleUrl } from '../api/dashboard';
import { downloadBootstrap } from '../api/download';
import type { AwsServer, BootstrapIntent, BootstrapLink, OnboardingProgress, RetryIntent } from '../api/types';
import { time, useAdmin } from '../components/Common';
import { OnboardingStatus, useOnboardingProgress } from '../components/OnboardingStatus';
import { getStyles } from '../styles';

type Operation = 'bootstrap-link' | 'download' | RetryIntent['mode'] | 'decommission';
function receiptKey(p: OnboardingProgress) {
  return JSON.stringify([
    p.serverId,
    p.attemptId,
    p.enrollmentId,
    p.generation,
    p.state,
    p.stage,
    p.bindingState,
    p.agent.nodeId,
    p.availability.available,
    p.availability.configurationVersion,
    p.alertSync.generation,
    p.alertSync.state,
    p.alertSync.desiredHash,
    p.alertSync.syncedAt,
  ]);
}

export function VmOnboarding({ server, refreshInventory }: { server?: AwsServer; refreshInventory: () => void }) {
  const admin = useAdmin();
  const s = useStyles2(getStyles);
  const status = useOnboardingProgress(server?.id);
  const p = status.progress;
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [bootstrapLink, setBootstrapLink] = useState<BootstrapLink>();
  const [copied, setCopied] = useState(false);
  const [confirmDecommission, setConfirmDecommission] = useState(false);
  const lock = useRef<{ kind: Operation; intent: BootstrapIntent } | undefined>(undefined);
  const downloadedGenerations = useRef(new Set<number>());
  const controller = useRef<AbortController | undefined>(undefined);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timeout.current !== undefined) {
        clearTimeout(timeout.current);
      }
      controller.current?.abort();
    };
  }, []);

  const visibleLink =
    bootstrapLink &&
    server &&
    bootstrapLink.serverId === server.id &&
    (!p || ['AwaitingBootstrap', 'AwaitingRegistration'].includes(p.stage))
      ? bootstrapLink
      : undefined;
  const latest = p && !status.error ? receiptKey(p) : undefined;
  const coherent = Boolean(latest && server && latest === receiptKey(server.onboarding));
  const mismatch = server && !coherent ? latest : undefined;
  const refreshedMismatch = useRef<string | undefined>(undefined);
  const inspecting = useRef(false);

  useEffect(() => {
    if (coherent) refreshedMismatch.current = undefined;
    if (!mismatch || inspecting.current || refreshedMismatch.current === mismatch) return;
    refreshedMismatch.current = mismatch;
    refreshInventory();
  }, [coherent, mismatch, refreshInventory]);

  const blocked =
    !coherent ||
    !admin ||
    Boolean(server?.archived_at) ||
    !p ||
    pending ||
    status.reading ||
    Boolean(status.error) ||
    Boolean(failure);
  const canDownload =
    p?.availability.available &&
    p.state === 'Pending' &&
    p.stage === 'AwaitingBootstrap' &&
    p.bindingState === null &&
    !downloadedGenerations.current.has(p.generation);
  const canRegenerate = Boolean(
    p?.availability.available &&
      p.attemptId &&
      p.bindingState === null &&
      ['Pending', 'Failed', 'Expired'].includes(p.state) &&
      ['AwaitingRegistration', 'ReconcilingActivation', 'Failed', 'Expired', 'CleanupRequired'].includes(p.stage),
  );
  const canRetryConfig =
    p?.availability.available &&
    p.bindingState === 'Active' &&
    ['Success', 'Failed'].includes(p.state) &&
    !['Decommissioning', 'CleanupRequired', 'Retired'].includes(p.stage);
  const canDecommission = Boolean(p?.attemptId && !['Decommissioning', 'Retired'].includes(p.stage));

  const copyCommand = async () => {
    if (!visibleLink) return;
    try {
      await navigator.clipboard.writeText(visibleLink.command);
      if (mounted.current) setCopied(true);
    } catch {
      if (mounted.current) setCopied(false);
    }
  };

  const execute = async (kind: Operation) => {
    if (
      !server ||
      blocked ||
      lock.current ||
      !p ||
      (kind !== 'decommission' && !p.availability.available) ||
      ((kind === 'download' || kind === 'bootstrap-link') && !canDownload) ||
      (kind === 'regenerate-unused' && !canRegenerate) ||
      (kind === 'retry-config' && !canRetryConfig) ||
      (kind === 'decommission' && (!canDecommission || !confirmDecommission))
    ) {
      return;
    }
    const intent = { requestId: crypto.randomUUID() };
    lock.current = { kind, intent };
    const abort = new AbortController();
    controller.current = abort;
    setPending(true);
    setFailure(undefined);
    setNotice(undefined);
    setCopied(false);
    timeout.current = setTimeout(() => abort.abort(), 30000);
    if (kind === 'download' || kind === 'bootstrap-link') downloadedGenerations.current.add(p.generation);
    try {
      if (kind === 'bootstrap-link') {
        const link = await api.createBootstrapLink(server.id, intent, abort.signal);
        if (!mounted.current) return;
        setBootstrapLink(link);
        setNotice(
          'Đã tạo lệnh cài đặt dùng một lần (hiệu lực 30 phút). Hãy chạy trên máy chủ đích; liên kết chỉ dùng được một lần.',
        );
        await status.refresh();
      } else if (kind === 'download') {
        await downloadBootstrap(server.id, intent, abort.signal);
        if (!mounted.current) return;
        setNotice('Đã tải xuống tệp cài đặt dùng một lần. Hãy sao chép và chạy trực tiếp trên máy chủ đích.');
        await status.refresh();
      } else {
        const result =
          kind === 'decommission'
            ? await api.decommission(server.id, intent, abort.signal)
            : await api.retryOnboarding(server.id, { ...intent, mode: kind }, abort.signal);
        if (!mounted.current) return;
        status.accept(result);
        setBootstrapLink(undefined);
        setNotice(
          kind === 'regenerate-unused'
            ? 'Đã ghi nhận yêu cầu tạo lại mã kích hoạt. Khi trạng thái chuyển sang Chờ cài đặt, bạn có thể tạo lại lệnh hoặc tải tệp mới.'
            : kind === 'decommission'
              ? 'Đã tiếp nhận yêu cầu gỡ cài đặt. Vui lòng theo dõi tiến độ bên trên cho tới khi hoàn tất.'
              : 'Đã gửi yêu cầu chạy lại cấu hình giám sát cho máy chủ đang kết nối.',
        );
      }
      if (mounted.current) {
        lock.current = undefined;
        setConfirmDecommission(false);
      }
    } catch (error: unknown) {
      if (mounted.current) {
        setFailure(
          `Chưa xác định được kết quả thao tác. ${errorMessage(error)} Hãy bấm Làm mới tiến độ trước khi thực hiện lại.`,
        );
      }
    } finally {
      if (timeout.current !== undefined) clearTimeout(timeout.current);
      if (mounted.current) setPending(false);
    }
  };

  const inspect = async () => {
    if (inspecting.current) return;
    inspecting.current = true;
    try {
      const result = await status.refresh();
      if (mounted.current && result && !pending) {
        lock.current = undefined;
        setFailure(undefined);
        refreshedMismatch.current = receiptKey(result);
        refreshInventory();
      }
    } finally {
      inspecting.current = false;
    }
  };

  if (!server) return null;
  const metrics = coherent ? buildDashboardUrl(server) : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className={s.sectionBar}>
        <div>
          <h2>Cài đặt &amp; Kết nối giám sát</h2>
          <p className={s.mutedText}>
            {status.reading ? 'Đang tải trạng thái cài đặt…' : status.pollState}
          </p>
        </div>
        <div className={s.actionGroup}>
          {metrics && (
            <LinkButton href={metrics} icon="chart-line" variant="primary">
              Mở biểu đồ giám sát
            </LinkButton>
          )}
          <Button
            variant="secondary"
            icon="sync"
            disabled={pending || status.reading}
            onClick={() => {
              void inspect();
            }}
          >
            Làm mới tiến độ
          </Button>
        </div>
      </div>

      {!admin && (
        <Alert severity="info" title="Chế độ chỉ xem">
          Chỉ Quản trị viên mới có thể tạo lệnh cài đặt hoặc khôi phục kết nối.
        </Alert>
      )}
      {status.error && (
        <Alert severity="error" title="Không thể tải tiến độ — dữ liệu chưa xác định">
          {status.error}
        </Alert>
      )}
      {failure && (
        <Alert severity="warning" title="Chưa xác nhận được kết quả — vui lòng kiểm tra lại">
          {failure}
        </Alert>
      )}
      {notice && (
        <Alert severity="info" title="Thông báo thao tác" onRemove={() => setNotice(undefined)}>
          {notice}
        </Alert>
      )}

      {p && (
        <OnboardingStatus
          progress={p}
          configuration={coherent ? server.configuration : undefined}
          unavailable={Boolean(status.error)}
        />
      )}

      {p && !status.error && !coherent && (
        <p className={s.mutedText}>Liên kết biểu đồ giám sát sẽ hiển thị sau khi thông tin máy chủ được đồng bộ.</p>
      )}

      {visibleLink && (
        <Alert severity="info" title={`Lệnh cài đặt dùng một lần (hết hạn lúc ${time(visibleLink.expiresAt)})`}>
          <p style={{ marginBottom: '8px' }}>
            Sao chép và chạy lệnh sau trên máy chủ {visibleLink.platform} mục tiêu. Liên kết tạm thời sẽ tự động hết hạn sau 30 phút.
          </p>
          <pre className={s.code}>{visibleLink.command}</pre>
          <div className={s.actionGroup} style={{ marginTop: '8px' }}>
            <Button
              size="sm"
              onClick={() => {
                void copyCommand();
              }}
            >
              {copied ? 'Đã sao chép!' : 'Sao chép lệnh'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setBootstrapLink(undefined);
                setCopied(false);
              }}
            >
              Ẩn lệnh
            </Button>
          </div>
        </Alert>
      )}

      {admin && !server.archived_at && (
        <div className={s.panelCard}>
          <h3 className={s.panelTitle}>Cài đặt tác nhân giám sát</h3>
          {p?.stage === 'AwaitingBootstrap' && p.attemptId && (
            <p className={s.mutedText} style={{ marginBottom: '10px' }}>
              Đã chuẩn bị xong phiên bản cài đặt mới. Bạn có thể tạo lệnh hoặc tải tệp cài đặt bên dưới.
            </p>
          )}
          <div className={s.actionGroup} style={{ marginBottom: '10px' }}>
            <Button
              disabled={blocked || !canDownload}
              onClick={() => {
                void execute('bootstrap-link');
              }}
            >
              {pending ? 'Đang xử lý…' : 'Tạo lệnh cài đặt 1 dòng (30 phút)'}
            </Button>
            <Button
              variant="secondary"
              disabled={blocked || !canDownload}
              onClick={() => {
                void execute('download');
              }}
            >
              {pending ? 'Đang xử lý…' : 'Tải tệp cài đặt dùng một lần'}
            </Button>
          </div>
          <p className={s.mutedText}>
            {canDownload
              ? `Giữ kín lệnh và tệp cài đặt. Chỉ chạy tệp đã lưu trên đúng máy chủ ${server.os} này với quyền ${server.os === 'linux' ? 'root (hoặc sudo)' : 'Administrator trong PowerShell'}. Không chia sẻ mã kích hoạt và hãy xóa tệp sau khi cài đặt xong.`
              : `Máy chủ đã được khởi tạo hoặc đang kết nối. Giữ kín lệnh và tệp cài đặt — chỉ chạy tệp đã lưu trên đúng máy chủ ${server.os} này khi tạo phiên bản cài đặt mới.`}
          </p>
        </div>
      )}

      {coherent && server.alertRuleUids.length > 0 && (
        <details className={s.accordion}>
          <summary>Quy tắc cảnh báo đang áp dụng ({server.alertRuleUids.length})</summary>
          <div className={s.actionGroup}>
            {server.alertRuleUids.map((uid) => (
              <LinkButton key={uid} size="sm" variant="secondary" href={buildRuleUrl(uid)}>
                {uid}
              </LinkButton>
            ))}
          </div>
        </details>
      )}

      {admin && !server.archived_at && (
        <details className={s.accordion}>
          <summary>Khôi phục &amp; Gỡ cài đặt nâng cao</summary>
          <p className={s.mutedText} style={{ marginBottom: '12px' }}>
            Không thể tái sử dụng mã kích hoạt đã đăng ký. Bạn có thể chạy lại cấu hình cho máy chủ đang kết nối hoặc yêu cầu gỡ cài đặt.
          </p>
          <div className={s.actionGroup} style={{ marginBottom: '14px' }}>
            <Button
              variant="secondary"
              size="sm"
              disabled={blocked || !canRegenerate}
              onClick={() => {
                void execute('regenerate-unused');
              }}
            >
              Tạo lại mã kích hoạt chưa dùng
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={blocked || !canRetryConfig}
              onClick={() => {
                void execute('retry-config');
              }}
            >
              Chạy lại cấu hình giám sát
            </Button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '10px', borderTop: '1px solid rgba(204,204,220,0.12)' }}>
            <Checkbox
              label="Tôi xác nhận muốn ngắt kết nối và gỡ cài đặt tác nhân giám sát trên máy chủ này"
              checked={confirmDecommission}
              disabled={blocked || !canDecommission}
              onChange={(event) => setConfirmDecommission(event.currentTarget.checked)}
            />
            <div>
              <Button
                variant="destructive"
                size="sm"
                disabled={blocked || !canDecommission || !confirmDecommission}
                onClick={() => {
                  void execute('decommission');
                }}
              >
                Yêu cầu gỡ cài đặt
              </Button>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
