import React, { useEffect, useMemo, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2, SelectableValue } from '@grafana/data';
import {
  Alert,
  Badge,
  Button,
  Field,
  IconButton,
  Input,
  LinkButton,
  Modal,
  Select,
  Switch,
  TextArea,
  useStyles2,
} from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import type {
  AwsServer,
  CreateLoadTestInput,
  LoadTestEngine,
  LoadTestRun,
  LoadTestStatus,
} from '../api/types';
import { vmMetricsHref } from '../api/vm-routes';
import { LoadState, useAdmin } from '../components/Common';
import { useResource } from '../hooks/useApi';

type FilterMode = 'all' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'k6' | 'locust';

const DEFAULT_SCRIPTS: Record<LoadTestEngine, string> = {
  k6: `import http from 'k6/http';
import { check, sleep } from 'k6';

export default function () {
  const res = http.get(__ENV.TARGET_URL, { timeout: '15s' });
  check(res, {
    'status is 2xx or 3xx': (r) => r.status >= 200 && r.status < 400,
  });
  sleep(0.2);
}
`,
  locust: `import os
from locust import HttpUser, task, between


class InfraPulseUser(HttpUser):
    wait_time = between(0.1, 0.4)

    @task
    def get_target(self):
        path = os.environ.get("TARGET_PATH", "/")
        with self.client.get(path, catch_response=True, timeout=15) as resp:
            if 200 <= resp.status_code < 400:
                resp.success()
            else:
                resp.failure(f"HTTP {resp.status_code}")
`,
};

const getStyles = (t: GrafanaTheme2) => ({
  header: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(2)};
    margin-bottom: ${t.spacing(2.5)};
  `,
  subtitle: css`
    color: ${t.colors.text.secondary};
    font-size: ${t.typography.bodySmall.fontSize};
    margin: 0;
  `,
  actions: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(1)};
  `,
  kpiGrid: css`
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${t.spacing(2)};
    margin-bottom: ${t.spacing(2.5)};
    @media (max-width: 900px) {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  `,
  kpiCard: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.5, 2)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(0.5)};
  `,
  kpiLabel: css`
    font-size: ${t.typography.bodySmall.fontSize};
    color: ${t.colors.text.secondary};
  `,
  kpiValue: css`
    font-size: 24px;
    font-weight: ${t.typography.fontWeightMedium};
    line-height: 1.2;
  `,
  toolbar: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
    margin-bottom: ${t.spacing(2)};
  `,
  searchWrap: css`
    width: 320px;
    max-width: 100%;
  `,
  pills: css`
    display: flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.75)};
  `,
  pill: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.secondary};
    border-radius: 999px;
    padding: 4px 12px;
    font-size: ${t.typography.bodySmall.fontSize};
    cursor: pointer;
    transition: all 0.15s ease;
    &:hover {
      border-color: ${t.colors.border.strong};
      color: ${t.colors.text.primary};
    }
  `,
  pillActive: css`
    background: ${t.colors.primary.transparent};
    border-color: ${t.colors.primary.border};
    color: ${t.colors.primary.text};
    font-weight: ${t.typography.fontWeightMedium};
  `,
  tableCard: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    overflow: hidden;
  `,
  table: css`
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    th,
    td {
      padding: ${t.spacing(1.5, 1.5)};
      border-bottom: 1px solid ${t.colors.border.weak};
      vertical-align: middle;
      text-align: left;
    }
    th {
      font-size: ${t.typography.bodySmall.fontSize};
      font-weight: ${t.typography.fontWeightMedium};
      color: ${t.colors.text.secondary};
      background: ${t.colors.background.primary};
      white-space: nowrap;
    }
    tbody tr:last-child td {
      border-bottom: none;
    }
    tbody tr:hover {
      background: ${t.colors.action.hover};
    }
  `,
  primaryText: css`
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  `,
  subText: css`
    font-size: ${t.typography.bodySmall.fontSize};
    color: ${t.colors.text.secondary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 2px;
  `,
  monoSub: css`
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    color: ${t.colors.text.secondary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 2px;
  `,
  engineTag: css`
    display: inline-block;
    padding: 2px 8px;
    border-radius: ${t.shape.radius.default};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    font-size: 12px;
    font-family: ${t.typography.fontFamilyMonospace};
    color: ${t.colors.text.primary};
    text-transform: uppercase;
  `,
  badgeCell: css`
    white-space: nowrap;
  `,
  rowActions: css`
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: ${t.spacing(0.75)};
    white-space: nowrap;
  `,
  rightCol: css`
    text-align: right !important;
  `,
  formGrid: css`
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${t.spacing(1.5)};
    @media (max-width: 720px) {
      grid-template-columns: 1fr;
    }
  `,
  formGrid4: css`
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${t.spacing(1.5)};
    @media (max-width: 720px) {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  `,
  codeArea: css`
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    line-height: 1.45;
  `,
  detailMeta: css`
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${t.spacing(1.5)};
    margin-bottom: ${t.spacing(2)};
    padding: ${t.spacing(1.5)};
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
  `,
  metricGrid: css`
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: ${t.spacing(1.25)};
    margin-bottom: ${t.spacing(2)};
    @media (max-width: 720px) {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  `,
  metricBox: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1, 1.5)};
  `,
  metricVal: css`
    font-size: 18px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    margin-top: 2px;
  `,
  detailSection: css`
    margin-bottom: ${t.spacing(2)};
    h4 {
      font-size: 13px;
      color: ${t.colors.text.secondary};
      margin: 0 0 ${t.spacing(0.75)} 0;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
  `,
  workerTable: css`
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    th,
    td {
      padding: 6px 8px;
      border-bottom: 1px solid ${t.colors.border.weak};
      text-align: left;
    }
    th {
      color: ${t.colors.text.secondary};
      background: ${t.colors.background.primary};
    }
  `,
});

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatNum(value: number | null | undefined, suffix = '', digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const formatted = digits === 0 ? Math.round(value).toLocaleString('en-US') : value.toFixed(digits);
  return `${formatted}${suffix}`;
}

function formatPct(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(2)}%`;
}

function StatusBadge({ status }: { status: LoadTestStatus }) {
  if (status === 'RUNNING') return <Badge text="Đang chạy" color="blue" icon="sync" />;
  if (status === 'COMPLETED') return <Badge text="Hoàn tất" color="green" />;
  if (status === 'CANCELLED') return <Badge text="Đã hủy" color="orange" />;
  if (status === 'TIMED_OUT') return <Badge text="Quá giờ" color="purple" />;
  return <Badge text="Thất bại" color="red" />;
}

function buildVmWindowUrl(run: LoadTestRun, servers: AwsServer[]): string | undefined {
  if (!run.targetServerId) return undefined;
  const server = servers.find((s) => s.id === run.targetServerId);
  const base = vmMetricsHref(run.targetServerId, server?.os ?? 'linux');
  if (!base) return undefined;
  const startMs = Date.parse(run.startedAt);
  const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return base;
  const from = Math.max(0, startMs - 30_000);
  const to = endMs + 30_000;
  return `${base}&from=${from}&to=${to}`;
}

function CreateLoadTestModal({
  servers,
  busy,
  onSubmit,
  onClose,
}: {
  servers: AwsServer[];
  busy: boolean;
  onSubmit: (input: CreateLoadTestInput) => Promise<void>;
  onClose: () => void;
}) {
  const ui = useStyles2(getStyles);
  const [name, setName] = useState('Smoke Load Test');
  const [engine, setEngine] = useState<LoadTestEngine>('k6');
  const [targetUrl, setTargetUrl] = useState('https://');
  const [targetServerId, setTargetServerId] = useState<string>('');
  const [concurrency, setConcurrency] = useState('20');
  const [durationSeconds, setDurationSeconds] = useState('30');
  const [rampUpSeconds, setRampUpSeconds] = useState('5');
  const [workerCount, setWorkerCount] = useState('1');
  const [useCustomScript, setUseCustomScript] = useState(false);
  const [script, setScript] = useState(DEFAULT_SCRIPTS.k6);
  const [formError, setFormError] = useState<string>();

  const engineOptions: Array<SelectableValue<LoadTestEngine>> = [
    { label: 'k6 (Go — hiệu năng cao, JS script)', value: 'k6' },
    { label: 'Locust (Python — linh hoạt, kịch bản phức tạp)', value: 'locust' },
  ];

  const serverOptions: Array<SelectableValue<string>> = [
    { label: 'Không gắn VM (chỉ test URL ngoài)', value: '' },
    ...servers
      .filter((s) => s.archived_at === null)
      .map((s) => ({
        label: `${s.name} (${s.os} • ${s.environment})`,
        value: s.id,
      })),
  ];

  const handleEngineChange = (next: LoadTestEngine) => {
    setEngine(next);
    if (!useCustomScript || script === DEFAULT_SCRIPTS[engine]) {
      setScript(DEFAULT_SCRIPTS[next]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(undefined);
    const trimmedName = name.trim();
    const trimmedUrl = targetUrl.trim();
    const vu = Number(concurrency);
    const dur = Number(durationSeconds);
    const ramp = Number(rampUpSeconds);
    const workers = Number(workerCount);

    if (!trimmedName) {
      setFormError('Vui lòng nhập tên bài test.');
      return;
    }
    if (!/^https?:\/\/.+/.test(trimmedUrl)) {
      setFormError('Target URL phải bắt đầu bằng http:// hoặc https:// (không chấp nhận localhost/private IP).');
      return;
    }
    if (!Number.isInteger(vu) || vu < 1 || vu > 500) {
      setFormError('Concurrency (VUs) phải là số nguyên từ 1 đến 500.');
      return;
    }
    if (!Number.isInteger(dur) || dur < 5 || dur > 780) {
      setFormError('Duration phải từ 5 đến 780 giây (giới hạn AWS Lambda 15 phút).');
      return;
    }
    if (!Number.isInteger(ramp) || ramp < 0 || ramp > 120) {
      setFormError('Ramp-up phải từ 0 đến 120 giây.');
      return;
    }
    if (!Number.isInteger(workers) || workers < 1 || workers > 10) {
      setFormError('Số Lambda workers phải từ 1 đến 10.');
      return;
    }

    await onSubmit({
      name: trimmedName,
      engine,
      targetUrl: trimmedUrl,
      targetServerId: targetServerId || null,
      concurrency: vu,
      durationSeconds: dur,
      rampUpSeconds: ramp,
      workerCount: workers,
      ...(useCustomScript && script.trim() ? { script } : {}),
    });
  };

  return (
    <Modal title="Chạy Cloud Load Test (AWS Container Lambda)" isOpen onDismiss={onClose}>
      <form onSubmit={(e) => void handleSubmit(e)}>
        {formError && (
          <Alert severity="error" title="Dữ liệu chưa hợp lệ">
            {formError}
          </Alert>
        )}

        <div className={ui.formGrid}>
          <Field label="Tên bài test" required>
            <Input
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
              placeholder="VD: Stress test API production"
              maxLength={128}
            />
          </Field>
          <Field label="Engine" required>
            <Select
              options={engineOptions}
              value={engine}
              onChange={(v) => v.value && handleEngineChange(v.value)}
            />
          </Field>
        </div>

        <Field
          label="Target URL"
          description="Endpoint public HTTP/HTTPS cần tải (Lambda chạy serverless ngoài VPC, chặn localhost/private IP)."
          required
        >
          <Input
            value={targetUrl}
            onChange={(e) => setTargetUrl(e.currentTarget.value)}
            placeholder="https://api.example.com/health"
          />
        </Field>

        <Field
          label="Gắn với VM đang giám sát (tùy chọn)"
          description="Gắn VM để mở nhanh dashboard CPU/RAM đúng khung giờ chạy test và báo cho SaSa AIOps tránh cảnh báo nhầm."
        >
          <Select
            options={serverOptions}
            value={targetServerId}
            onChange={(v) => setTargetServerId(v.value ?? '')}
          />
        </Field>

        <div className={ui.formGrid4}>
          <Field label="VUs (1–500)" required>
            <Input
              type="number"
              min={1}
              max={500}
              value={concurrency}
              onChange={(e) => setConcurrency(e.currentTarget.value)}
            />
          </Field>
          <Field label="Thời lượng (s)" required>
            <Input
              type="number"
              min={5}
              max={780}
              value={durationSeconds}
              onChange={(e) => setDurationSeconds(e.currentTarget.value)}
            />
          </Field>
          <Field label="Ramp-up (s)">
            <Input
              type="number"
              min={0}
              max={120}
              value={rampUpSeconds}
              onChange={(e) => setRampUpSeconds(e.currentTarget.value)}
            />
          </Field>
          <Field label="Workers (1–10)">
            <Input
              type="number"
              min={1}
              max={10}
              value={workerCount}
              onChange={(e) => setWorkerCount(e.currentTarget.value)}
            />
          </Field>
        </div>

        <Field
          label="Dùng kịch bản tùy chỉnh (Custom Script)"
          description={
            engine === 'k6'
              ? 'Biến môi trường __ENV.TARGET_URL được truyền sẵn vào script k6.'
              : 'Biến môi trường TARGET_PATH và --host được truyền sẵn vào Locust.'
          }
        >
          <Switch value={useCustomScript} onChange={(e) => setUseCustomScript(e.currentTarget.checked)} />
        </Field>

        {useCustomScript && (
          <Field label={`Nội dung script (${engine === 'k6' ? 'script.js' : 'locustfile.py'})`}>
            <TextArea
              className={ui.codeArea}
              rows={10}
              value={script}
              onChange={(e) => setScript(e.currentTarget.value)}
            />
          </Field>
        )}

        <Modal.ButtonRow>
          <Button variant="secondary" type="button" onClick={onClose} disabled={busy}>
            Hủy
          </Button>
          <Button variant="primary" type="submit" icon="play" disabled={busy}>
            {busy ? 'Đang kích hoạt Lambda…' : 'Bắt đầu Load Test'}
          </Button>
        </Modal.ButtonRow>
      </form>
    </Modal>
  );
}

function RunDetailModal({
  run,
  servers,
  admin,
  busy,
  onCancel,
  onClose,
}: {
  run: LoadTestRun;
  servers: AwsServer[];
  admin: boolean;
  busy: boolean;
  onCancel: (run: LoadTestRun) => void;
  onClose: () => void;
}) {
  const ui = useStyles2(getStyles);
  const summary = run.resultSummary;
  const vmDashboardUrl = buildVmWindowUrl(run, servers);

  return (
    <Modal title={`${run.name} (${run.engine.toUpperCase()})`} isOpen onDismiss={onClose}>
      <div className={ui.detailMeta}>
        <div>
          <div className={ui.subText}>Target URL</div>
          <div className={ui.monoSub} title={run.targetUrl}>
            {run.targetUrl}
          </div>
        </div>
        <div>
          <div className={ui.subText}>Trạng thái / Workers</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' }}>
            <StatusBadge status={run.status} />
            <span className={ui.subText}>
              {summary ? `${summary.workersReported}/${run.workerCount} workers` : `${run.workerCount} worker(s)`}
            </span>
          </div>
        </div>
        <div>
          <div className={ui.subText}>Cấu hình tải</div>
          <div className={ui.primaryText}>
            {run.concurrency} VUs • {run.durationSeconds}s (ramp {run.rampUpSeconds}s)
          </div>
        </div>
        <div>
          <div className={ui.subText}>VM liên kết</div>
          <div className={ui.primaryText}>{run.targetServerName ?? 'Không gắn VM'}</div>
        </div>
        <div>
          <div className={ui.subText}>Bắt đầu lúc</div>
          <div className={ui.primaryText}>{formatDateTime(run.startedAt)}</div>
        </div>
        <div>
          <div className={ui.subText}>Kết thúc lúc</div>
          <div className={ui.primaryText}>{formatDateTime(run.finishedAt)}</div>
        </div>
      </div>

      {run.errorMessage && (
        <Alert severity="error" title="Thông báo lỗi từ worker">
          {run.errorMessage}
        </Alert>
      )}

      {run.status === 'RUNNING' && (
        <Alert severity="info" title="Lambda workers đang thực thi">
          Kết quả sẽ tự động đồng bộ từ S3 ngay khi toàn bộ {run.workerCount} worker hoàn tất.
        </Alert>
      )}

      {summary && (
        <>
          <div className={ui.detailSection}>
            <h4>Tổng hợp hiệu năng ({summary.completeness === 'complete' ? 'Đầy đủ' : 'Một phần'})</h4>
            <div className={ui.metricGrid}>
              <div className={ui.metricBox}>
                <div className={ui.subText}>Tổng Requests</div>
                <div className={ui.metricVal}>{formatNum(summary.requestCount, '', 0)}</div>
              </div>
              <div className={ui.metricBox}>
                <div className={ui.subText}>Throughput (RPS)</div>
                <div className={ui.metricVal} style={{ color: '#5794F2' }}>
                  {formatNum(summary.throughputRps, ' req/s', 1)}
                </div>
              </div>
              <div className={ui.metricBox}>
                <div className={ui.subText}>Tỷ lệ lỗi (Error %)</div>
                <div
                  className={ui.metricVal}
                  style={{
                    color: (summary.errorRate ?? 0) > 0.05 ? '#F2495C' : '#73BF69',
                  }}
                >
                  {formatPct(summary.errorRate)}
                </div>
              </div>
              <div className={ui.metricBox}>
                <div className={ui.subText}>Latency p50 / Avg</div>
                <div className={ui.metricVal}>
                  {formatNum(summary.latency.p50Ms, 'ms', 1)} / {formatNum(summary.latency.averageMs, 'ms', 1)}
                </div>
              </div>
              <div className={ui.metricBox}>
                <div className={ui.subText}>Latency p95 / p99</div>
                <div className={ui.metricVal} style={{ color: '#FF9830' }}>
                  {formatNum(summary.latency.p95Ms, 'ms', 1)} / {formatNum(summary.latency.p99Ms, 'ms', 1)}
                </div>
              </div>
              <div className={ui.metricBox}>
                <div className={ui.subText}>HTTP 2xx / 4xx / 5xx</div>
                <div className={ui.metricVal}>
                  {formatNum(summary.http.http2xx, '', 0)} / {formatNum(summary.http.http4xx, '', 0)} /{' '}
                  {formatNum(summary.http.http5xx, '', 0)}
                </div>
              </div>
            </div>
          </div>

          {run.workerResults.length > 0 && (
            <div className={ui.detailSection}>
              <h4>Chi tiết từng Lambda Worker</h4>
              <table className={ui.workerTable}>
                <thead>
                  <tr>
                    <th>Worker</th>
                    <th>Trạng thái</th>
                    <th>Requests</th>
                    <th>RPS</th>
                    <th>p95 (ms)</th>
                    <th>Error %</th>
                  </tr>
                </thead>
                <tbody>
                  {run.workerResults.map((w) => (
                    <tr key={w.workerIndex}>
                      <td>#{w.workerIndex + 1}</td>
                      <td>{w.status}</td>
                      <td>{formatNum(w.traffic.requestCount, '', 0)}</td>
                      <td>{formatNum(w.traffic.throughputRps, '', 1)}</td>
                      <td>{formatNum(w.latency.p95Ms, '', 1)}</td>
                      <td>{formatPct(w.successFailure.errorRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      <Modal.ButtonRow>
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          Đóng
        </Button>
        {vmDashboardUrl && (
          <LinkButton variant="secondary" icon="graph-bar" href={vmDashboardUrl}>
            Mở Metrics VM (khung giờ test)
          </LinkButton>
        )}
        {admin && run.status === 'RUNNING' && (
          <Button variant="destructive" icon="square-shape" disabled={busy} onClick={() => onCancel(run)}>
            Dừng test (Cancel)
          </Button>
        )}
      </Modal.ButtonRow>
    </Modal>
  );
}

export default function LoadTests() {
  const list = useResource('load-tests', (signal) => api.loadTestRuns({ limit: 100 }, signal));
  const serversRes = useResource('load-tests-servers', (signal) => api.servers({ limit: 100 }, signal));
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<LoadTestRun>();
  const [busyId, setBusyId] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string }>();
  const admin = useAdmin();
  const ui = useStyles2(getStyles);

  const items = list.data?.items ?? [];
  const servers = serversRes.data?.items ?? [];
  const executorConfigured = list.data?.executorConfigured ?? true;
  const summary = list.data?.summary ?? {
    total: items.length,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };

  const hasRunning = summary.running > 0;

  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      list.retry();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasRunning, list.retry]);

  useEffect(() => {
    if (!selected) return;
    const fresh = items.find((item) => item.id === selected.id);
    if (fresh && fresh.updatedAt !== selected.updatedAt) {
      setSelected(fresh);
    }
  }, [items, selected]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filterMode === 'RUNNING' && item.status !== 'RUNNING') return false;
      if (filterMode === 'COMPLETED' && item.status !== 'COMPLETED') return false;
      if (filterMode === 'FAILED' && item.status !== 'FAILED' && item.status !== 'TIMED_OUT') return false;
      if (filterMode === 'CANCELLED' && item.status !== 'CANCELLED') return false;
      if (filterMode === 'k6' && item.engine !== 'k6') return false;
      if (filterMode === 'locust' && item.engine !== 'locust') return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.targetUrl.toLowerCase().includes(q) ||
        (item.targetServerName ?? '').toLowerCase().includes(q) ||
        item.engine.toLowerCase().includes(q)
      );
    });
  }, [items, search, filterMode]);

  const handleCreate = async (input: CreateLoadTestInput) => {
    setSubmitting(true);
    setNotice(undefined);
    try {
      const created = await api.createLoadTestRun(input);
      setCreating(false);
      setSelected(created);
      setNotice({
        severity: 'success',
        text: `Đã kích hoạt ${created.workerCount} AWS Lambda worker (${created.engine}) cho "${created.name}".`,
      });
      list.retry();
    } catch (err) {
      setNotice({ severity: 'error', text: errorMessage(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (run: LoadTestRun) => {
    setBusyId(run.id);
    setNotice(undefined);
    try {
      const updated = await api.cancelLoadTestRun(run.id);
      if (selected?.id === updated.id) setSelected(updated);
      setNotice({
        severity: 'success',
        text: `Đã gửi tín hiệu dừng (S3 cancel marker) tới Lambda workers của "${run.name}".`,
      });
      list.retry();
    } catch (err) {
      setNotice({ severity: 'error', text: errorMessage(err) });
    } finally {
      setBusyId(undefined);
    }
  };

  const handleDelete = async (run: LoadTestRun) => {
    setBusyId(run.id);
    setNotice(undefined);
    try {
      await api.deleteLoadTestRun(run.id);
      if (selected?.id === run.id) setSelected(undefined);
      setNotice({
        severity: 'success',
        text: `Đã xóa lịch sử bài test "${run.name}".`,
      });
      list.retry();
    } catch (err) {
      setNotice({ severity: 'error', text: errorMessage(err) });
    } finally {
      setBusyId(undefined);
    }
  };

  return (
    <>
      <div className={ui.header}>
        <p className={ui.subtitle}>
          Kiểm thử chịu tải Serverless (k6 &amp; Locust trên AWS Container Lambda) — đối chiếu trực tiếp với CPU/RAM/Container metrics của VM.
        </p>
        <div className={ui.actions}>
          {admin && (
            <Button
              variant="primary"
              icon="play"
              disabled={!executorConfigured}
              onClick={() => setCreating(true)}
            >
              Chạy Load Test
            </Button>
          )}
          <Button variant="secondary" icon="sync" onClick={list.retry} disabled={list.loading}>
            Làm mới
          </Button>
        </div>
      </div>

      {!list.loading && !executorConfigured && (
        <Alert severity="warning" title="AWS Container Lambda Load Tester chưa được cấu hình">
          Biến môi trường <code>INFRAPULSE_LOAD_TESTER_FUNCTION_NAME</code> và{' '}
          <code>INFRAPULSE_LOAD_TESTER_BUCKET</code> chưa được bật trên Management Backend. Hãy bật{' '}
          <code>load_tester.enabled = true</code> trong Terraform và deploy image <code>services/load-tester</code> lên ECR Private.
        </Alert>
      )}

      <div className={ui.kpiGrid}>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Tổng bài test</span>
          <span className={ui.kpiValue} style={{ color: '#5794F2' }}>
            {summary.total}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Đang chạy (Lambda)</span>
          <span className={ui.kpiValue} style={{ color: summary.running > 0 ? '#5794F2' : '#73BF69' }}>
            {summary.running}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Hoàn tất</span>
          <span className={ui.kpiValue} style={{ color: '#73BF69' }}>
            {summary.completed}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Lỗi / Đã hủy</span>
          <span className={ui.kpiValue} style={{ color: summary.failed > 0 ? '#F2495C' : '#FF9830' }}>
            {summary.failed} / {summary.cancelled}
          </span>
        </div>
      </div>

      {notice && (
        <Alert
          severity={notice.severity}
          title={notice.severity === 'success' ? 'Thành công' : 'Lỗi thao tác'}
          onRemove={() => setNotice(undefined)}
        >
          {notice.text}
        </Alert>
      )}

      <div className={ui.toolbar}>
        <div className={ui.searchWrap}>
          <Input
            aria-label="Tìm kiếm bài load test"
            placeholder="Tìm theo tên bài test, target URL, VM hoặc engine…"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
        </div>
        <div className={ui.pills}>
          {(
            [
              ['all', `Tất cả (${summary.total})`],
              ['RUNNING', `Đang chạy (${summary.running})`],
              ['COMPLETED', `Hoàn tất (${summary.completed})`],
              ['FAILED', `Lỗi (${summary.failed})`],
              ['CANCELLED', `Đã hủy (${summary.cancelled})`],
              ['k6', 'k6'],
              ['locust', 'Locust'],
            ] as Array<[FilterMode, string]>
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`${ui.pill} ${filterMode === mode ? ui.pillActive : ''}`}
              onClick={() => setFilterMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <LoadState {...list} empty={filtered.length === 0}>
        <div className={ui.tableCard}>
          <table className={ui.table}>
            <colgroup>
              <col style={{ width: '30%' }} />
              <col style={{ width: '82px' }} />
              <col style={{ width: '132px' }} />
              <col style={{ width: '116px' }} />
              <col />
              <col style={{ width: '124px' }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Bài test / Target</th>
                <th scope="col">Engine</th>
                <th scope="col">Cấu hình</th>
                <th scope="col">Trạng thái</th>
                <th scope="col">Kết quả (RPS • p95 • Err%)</th>
                <th scope="col" className={ui.rightCol}>
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((run) => {
                const s = run.resultSummary;
                const vmHref = buildVmWindowUrl(run, servers);
                return (
                  <tr key={run.id}>
                    <td>
                      <div className={ui.primaryText} title={run.name}>
                        {run.name}
                      </div>
                      <div className={ui.monoSub} title={run.targetUrl}>
                        {run.targetUrl}
                      </div>
                      {run.targetServerName && (
                        <div className={ui.subText}>VM: {run.targetServerName}</div>
                      )}
                    </td>
                    <td>
                      <span className={ui.engineTag}>{run.engine}</span>
                    </td>
                    <td>
                      <div className={ui.primaryText}>
                        {run.concurrency} VUs • {run.durationSeconds}s
                      </div>
                      <div className={ui.subText}>
                        {run.workerCount} worker{run.workerCount > 1 ? 's' : ''}
                        {run.customScript ? ' • custom' : ''}
                      </div>
                    </td>
                    <td className={ui.badgeCell}>
                      <StatusBadge status={run.status} />
                      <div className={ui.subText}>{formatDateTime(run.startedAt)}</div>
                    </td>
                    <td>
                      {s ? (
                        <>
                          <div className={ui.primaryText}>
                            {formatNum(s.throughputRps, ' req/s', 1)} • p95 {formatNum(s.latency.p95Ms, 'ms', 1)} •{' '}
                            {formatPct(s.errorRate)}
                          </div>
                          <div className={ui.subText}>
                            {formatNum(s.requestCount, ' req', 0)} • 2xx:{formatNum(s.http.http2xx, '', 0)} / 4xx:
                            {formatNum(s.http.http4xx, '', 0)} / 5xx:{formatNum(s.http.http5xx, '', 0)}
                          </div>
                        </>
                      ) : (
                        <div className={ui.subText}>
                          {run.status === 'RUNNING' ? 'Đang chờ Lambda báo cáo…' : run.errorMessage ?? 'Không có số liệu'}
                        </div>
                      )}
                    </td>
                    <td className={ui.rightCol}>
                      <div className={ui.rowActions}>
                        <IconButton
                          name="eye"
                          aria-label={`Xem kết quả ${run.name}`}
                          tooltip="Xem chi tiết kết quả"
                          onClick={() => setSelected(run)}
                        />
                        {vmHref && (
                          <a
                            href={vmHref}
                            title="Mở Metrics VM đúng khung giờ test"
                            style={{ display: 'inline-flex', alignItems: 'center' }}
                          >
                            <IconButton
                              name="graph-bar"
                              aria-label={`Mở metrics VM ${run.targetServerName ?? ''}`}
                              tooltip="Mở Metrics VM (khung giờ test)"
                            />
                          </a>
                        )}
                        {admin && run.status === 'RUNNING' && (
                          <IconButton
                            name="square-shape"
                            variant="destructive"
                            aria-label={`Dừng ${run.name}`}
                            tooltip="Dừng test (Cancel)"
                            disabled={busyId === run.id}
                            onClick={() => void handleCancel(run)}
                          />
                        )}
                        {admin && run.status !== 'RUNNING' && (
                          <IconButton
                            name="trash-alt"
                            variant="destructive"
                            aria-label={`Xóa ${run.name}`}
                            tooltip="Xóa lịch sử"
                            disabled={busyId === run.id}
                            onClick={() => void handleDelete(run)}
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </LoadState>

      {creating && (
        <CreateLoadTestModal
          servers={servers}
          busy={submitting}
          onSubmit={handleCreate}
          onClose={() => setCreating(false)}
        />
      )}

      {selected && (
        <RunDetailModal
          run={selected}
          servers={servers}
          admin={admin}
          busy={busyId === selected.id}
          onCancel={(r) => void handleCancel(r)}
          onClose={() => setSelected(undefined)}
        />
      )}
    </>
  );
}
