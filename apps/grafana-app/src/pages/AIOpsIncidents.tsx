import React, { useMemo, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { config } from '@grafana/runtime';
import {
  Alert,
  Badge,
  Button,
  IconButton,
  Input,
  LinkButton,
  Modal,
  useStyles2,
} from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import type { AiopsIncident } from '../api/types';
import { LoadState, useAdmin } from '../components/Common';
import { useResource } from '../hooks/useApi';

type FilterMode = 'all' | 'pending' | 'approved' | 'rejected' | 'firing' | 'resolved';

interface ActionMeta {
  label: string;
  description: string;
}

const ACTION_CATALOG: Record<string, ActionMeta> = {
  'collect-container-diagnostics': {
    label: 'Thu thập chẩn đoán container',
    description: 'Chỉ đọc trạng thái container và 20 dòng nhật ký gần nhất từ máy chủ (không khởi động lại container).',
  },
  'restart-approved-container': {
    label: 'Khởi động lại container',
    description: 'Thực thi khởi động lại container gặp sự cố nằm trong danh sách cho phép.',
  },
  'restart-approved-service': {
    label: 'Khởi động lại dịch vụ hệ thống',
    description: 'Khởi động lại dịch vụ nằm trong danh sách cho phép trên máy chủ.',
  },
  'cleanup-temp-directory': {
    label: 'Dọn dẹp thư mục tạm',
    description: 'Xóa các tệp tạm cũ để giải phóng dung lượng ổ đĩa.',
  },
  'rotate-noncritical-logs': {
    label: 'Xoay vòng nhật ký cũ',
    description: 'Nén hoặc cắt giảm các tệp nhật ký không quan trọng có dung lượng lớn.',
  },
  'reprobe-ssl-target': {
    label: 'Kiểm tra lại chứng chỉ SSL',
    description: 'Kết nối TLS trực tiếp tới đích để xác minh lại tình trạng chứng chỉ.',
  },
  'refresh-metrics-collector-cache': {
    label: 'Làm mới bộ đệm giám sát',
    description: 'Cập nhật lại bộ đệm thu thập dữ liệu trên máy chủ.',
  },
  'manual-review': {
    label: 'Kiểm tra thủ công',
    description: 'Sự cố cần quản trị viên kiểm tra trực tiếp, không tự động thực thi lệnh.',
  },
};

function describeAction(actionId?: string | null): ActionMeta & { slug: string } {
  const slug = (actionId ?? '').trim() || 'manual-review';
  const meta = ACTION_CATALOG[slug] ?? {
    label: slug,
    description: 'Hành động xử lý được đề xuất từ phân tích sự cố.',
  };
  return { ...meta, slug };
}

function formatActor(decidedBy: string | null): string {
  if (!decidedBy) return 'Chưa có';
  if (decidedBy.startsWith('telegram:')) return 'Quản trị viên (Telegram)';
  if (decidedBy.startsWith('grafana:') || decidedBy.startsWith('web:')) return 'Quản trị viên (Grafana)';
  return decidedBy;
}

interface ParsedContainerDiag {
  status: string;
  restarts: string;
  oom: string;
  exitCode: string;
  logs: string[];
}

function parseContainerDiagnostics(raw: string): ParsedContainerDiag | null {
  const match = raw.match(
    /^status=(\S+)\s+restarts=(\S+)\s+oom=(\S+)\s+exit=(\S+)(?:\s*\|\s*recent_logs:\s*([\s\S]*))?$/i,
  );
  if (!match) return null;
  const [, status, restarts, oom, exitCode, rawLogs = ''] = match;
  const normalized = rawLogs
    .trim()
    .replace(/\s+(?=\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2})/g, '\n')
    .replace(/\s+(?=\/docker-entrypoint(?:\.sh|\.d\/))/g, '\n');
  const logs = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { status, restarts, oom, exitCode, logs };
}

const getIncidentStyles = (t: GrafanaTheme2) => ({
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
  wrapPrimary: css`
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    overflow-wrap: anywhere;
    line-height: 1.4;
  `,
  subText: css`
    font-size: ${t.typography.bodySmall.fontSize};
    color: ${t.colors.text.secondary};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 2px;
  `,
  wrapSub: css`
    font-size: ${t.typography.bodySmall.fontSize};
    color: ${t.colors.text.secondary};
    line-height: 1.45;
    overflow-wrap: anywhere;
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
  monoChip: css`
    display: inline-block;
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    padding: 2px 8px;
    border-radius: ${t.shape.radius.default};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.primary};
    overflow-wrap: anywhere;
  `,
  domainTag: css`
    display: inline-block;
    padding: 2px 8px;
    border-radius: ${t.shape.radius.default};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    font-size: 12px;
    color: ${t.colors.text.secondary};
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
  detailModal: css`
    width: 760px;
    max-width: 94vw;
  `,
  detailMeta: css`
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${t.spacing(1.5, 2)};
    margin-bottom: ${t.spacing(2)};
    padding: ${t.spacing(2)};
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    @media (max-width: 640px) {
      grid-template-columns: 1fr;
    }
  `,
  execCard: css`
    margin-bottom: ${t.spacing(2.5)};
    padding: ${t.spacing(2)};
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.medium};
    border-left: 3px solid ${t.colors.success.main};
    border-radius: ${t.shape.radius.default};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1.25)};
  `,
  execCardFailed: css`
    border-left-color: ${t.colors.error.main};
  `,
  execCardWarn: css`
    border-left-color: ${t.colors.warning.main};
  `,
  execHeader: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1)};
  `,
  execTitle: css`
    font-size: 13px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin: 0;
  `,
  execMetaRow: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(1)};
    font-size: 12px;
    color: ${t.colors.text.secondary};
  `,
  statChips: css`
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${t.spacing(1)};
    @media (max-width: 600px) {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  `,
  statChip: css`
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1, 1.25)};
    display: flex;
    flex-direction: column;
    gap: 2px;
  `,
  logBox: css`
    margin: 0;
    padding: ${t.spacing(1.5)};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    line-height: 1.55;
    color: ${t.colors.text.primary};
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 240px;
    overflow-y: auto;
  `,
  detailSection: css`
    margin-bottom: ${t.spacing(2)};
    padding-bottom: ${t.spacing(1.5)};
    border-bottom: 1px solid ${t.colors.border.weak};
    &:last-of-type {
      border-bottom: none;
    }
    h4 {
      font-size: 12px;
      color: ${t.colors.text.secondary};
      margin: 0 0 ${t.spacing(0.75)} 0;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    p {
      margin: 0;
      white-space: pre-wrap;
      line-height: 1.55;
    }
    ul {
      margin: 0;
      padding-left: ${t.spacing(2.5)};
      line-height: 1.55;
    }
  `,
  toolList: css`
    display: flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.75)};
  `,
});

function formatRelative(iso: string | null): string {
  if (!iso) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return 'Vừa xong';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
  return `${Math.floor(diffSec / 86400)} ngày trước`;
}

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
  });
}

function SeverityBadge({ severity }: { severity: string }) {
  const s = severity.toLowerCase();
  if (s === 'critical') return <Badge text="Critical" color="red" />;
  if (s === 'medium') return <Badge text="Medium" color="orange" />;
  return <Badge text="Low" color="blue" />;
}

function ApprovalBadge({ status }: { status: string }) {
  const s = status.toLowerCase();
  if (s === 'pending') return <Badge text="Chờ duyệt" color="orange" />;
  if (s === 'approved') return <Badge text="Đã duyệt" color="green" />;
  if (s === 'rejected') return <Badge text="Từ chối" color="red" />;
  if (s === 'expired') return <Badge text="Hết hạn" color="purple" />;
  return <Badge text="Không cần" color="blue" />;
}

function RemediationBadge({ status }: { status?: string | null }) {
  const s = (status ?? '').toLowerCase();
  if (!s) return null;
  if (s === 'succeeded') return <Badge text="Đã chạy thành công" color="green" />;
  if (s === 'dispatched') return <Badge text="Đang chạy lệnh" color="blue" />;
  if (s === 'failed') return <Badge text="Thực thi lỗi" color="red" />;
  if (s === 'skipped') return <Badge text="Xử lý thủ công" color="orange" />;
  return <Badge text={status ?? ''} color="blue" />;
}

function ExecutionResultCard({ incident }: { incident: AiopsIncident }) {
  const ui = useStyles2(getIncidentStyles);
  const action = describeAction(incident.recommendedActionId);
  const status = (incident.remediationStatus ?? '').toLowerCase();
  const parsedDiag = incident.remediationOutput ? parseContainerDiagnostics(incident.remediationOutput) : null;

  const cardClass = [
    ui.execCard,
    status === 'failed' ? ui.execCardFailed : '',
    status === 'skipped' || status === 'dispatched' ? ui.execCardWarn : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={cardClass}>
      <div className={ui.execHeader}>
        <h4 className={ui.execTitle}>Kết quả phê duyệt &amp; thực thi tự động</h4>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <ApprovalBadge status={incident.approvalStatus} />
          <RemediationBadge status={incident.remediationStatus} />
        </div>
      </div>

      <div>
        <div className={ui.wrapPrimary}>
          Hành động đã chạy: {action.label}{' '}
          <span className={ui.monoChip}>{action.slug}</span>
        </div>
        <div className={ui.wrapSub} style={{ marginTop: '4px' }}>
          {action.description}
        </div>
      </div>

      <div className={ui.execMetaRow}>
        {incident.decidedBy && (
          <span title={incident.decidedBy}>
            Người duyệt: <strong>{formatActor(incident.decidedBy)}</strong> ({formatDateTime(incident.decidedAt)})
          </span>
        )}
        {incident.remediationCommandId && (
          <span>
            Mã lệnh từ xa: <span className={ui.monoChip}>{incident.remediationCommandId}</span>
          </span>
        )}
        {incident.remediationAt && <span>Thực thi lúc: {formatDateTime(incident.remediationAt)}</span>}
      </div>

      {parsedDiag ? (
        <>
          <div className={ui.statChips}>
            <div className={ui.statChip}>
              <span className={ui.wrapSub}>Trạng thái container</span>
              <span className={ui.wrapPrimary}>{parsedDiag.status}</span>
            </div>
            <div className={ui.statChip}>
              <span className={ui.wrapSub}>Số lần khởi động lại</span>
              <span className={ui.wrapPrimary}>{parsedDiag.restarts}</span>
            </div>
            <div className={ui.statChip}>
              <span className={ui.wrapSub}>Bị OOMKilled</span>
              <span className={ui.wrapPrimary}>{parsedDiag.oom === 'true' ? 'Có' : 'Không'}</span>
            </div>
            <div className={ui.statChip}>
              <span className={ui.wrapSub}>Mã thoát (Exit code)</span>
              <span className={ui.wrapPrimary}>{parsedDiag.exitCode}</span>
            </div>
          </div>
          {parsedDiag.logs.length > 0 && (
            <div>
              <div className={ui.wrapSub} style={{ marginBottom: '6px' }}>
                Nhật ký gần nhất thu thập từ container ({parsedDiag.logs.length} dòng):
              </div>
              <pre className={ui.logBox}>{parsedDiag.logs.join('\n')}</pre>
            </div>
          )}
        </>
      ) : (
        incident.remediationOutput && (
          <div>
            <div className={ui.wrapSub} style={{ marginBottom: '6px' }}>
              Phản hồi từ hệ thống thực thi:
            </div>
            <pre className={ui.logBox}>{incident.remediationOutput}</pre>
          </div>
        )
      )}
    </div>
  );
}

function IncidentDetailModal({
  incident,
  admin,
  busy,
  onDecide,
  onClose,
}: {
  incident: AiopsIncident;
  admin: boolean;
  busy: boolean;
  onDecide: (incident: AiopsIncident, decision: 'approved' | 'rejected') => void;
  onClose: () => void;
}) {
  const ui = useStyles2(getIncidentStyles);
  const action = describeAction(incident.recommendedActionId);
  const hasExecution = Boolean(incident.remediationStatus || incident.remediationOutput);

  return (
    <Modal
      className={ui.detailModal}
      title={`Chi tiết sự cố — ${incident.alertName}`}
      isOpen
      onDismiss={onClose}
    >
      <div className={ui.detailMeta}>
        <div>
          <div className={ui.wrapSub}>Đối tượng sự cố</div>
          <div className={ui.wrapPrimary} style={{ marginTop: '2px' }}>
            <span className={ui.monoChip}>{incident.targetId}</span>
          </div>
        </div>
        <div>
          <div className={ui.wrapSub}>Mức độ / Trạng thái</div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
            <SeverityBadge severity={incident.severity} />
            <ApprovalBadge status={incident.approvalStatus} />
            <Badge
              text={incident.alertStatus === 'resolved' ? 'Đã khắc phục' : 'Đang xảy ra'}
              color={incident.alertStatus === 'resolved' ? 'green' : 'red'}
            />
          </div>
        </div>
        <div>
          <div className={ui.wrapSub}>Máy chủ / Phạm vi</div>
          <div className={ui.wrapPrimary} style={{ marginTop: '2px' }}>
            {incident.serverId} · <span className={ui.domainTag}>{incident.domain}</span>
          </div>
        </div>
        <div>
          <div className={ui.wrapSub}>Hành động đề xuất</div>
          <div className={ui.wrapPrimary} style={{ marginTop: '2px' }}>
            {action.label} <span className={ui.monoChip}>{action.slug}</span>
          </div>
        </div>
        <div>
          <div className={ui.wrapSub}>Phát hiện lúc / Độ tin cậy AI</div>
          <div className={ui.wrapPrimary} style={{ marginTop: '2px' }}>
            {formatDateTime(incident.createdAt)} · {Math.round(incident.confidence * 100)}%
          </div>
        </div>
        <div>
          <div className={ui.wrapSub}>Phê duyệt / Mã phê duyệt</div>
          <div className={ui.wrapPrimary} style={{ marginTop: '2px' }} title={incident.decidedBy ?? undefined}>
            {incident.decidedBy
              ? `${formatActor(incident.decidedBy)} (${formatDateTime(incident.decidedAt)})`
              : incident.approvalId
                ? `Mã: ${incident.approvalId}`
                : 'Chưa có'}
          </div>
        </div>
      </div>

      {hasExecution && <ExecutionResultCard incident={incident} />}

      <div className={ui.detailSection}>
        <h4>Tóm tắt sự cố</h4>
        <p>{incident.summary}</p>
      </div>

      {incident.understanding && (
        <div className={ui.detailSection}>
          <h4>Phân tích chi tiết</h4>
          <p>{incident.understanding}</p>
        </div>
      )}

      {incident.possibleCauses.length > 0 && (
        <div className={ui.detailSection}>
          <h4>Nguyên nhân khả dĩ</h4>
          <ul>
            {incident.possibleCauses.map((c, idx) => (
              <li key={idx}>{c}</li>
            ))}
          </ul>
        </div>
      )}

      {incident.proposedResolution && (
        <div className={ui.detailSection}>
          <h4>Đề xuất xử lý</h4>
          <p>{incident.proposedResolution}</p>
        </div>
      )}

      {incident.expectedImpact && (
        <div className={ui.detailSection}>
          <h4>Ảnh hưởng dự kiến</h4>
          <p>{incident.expectedImpact}</p>
        </div>
      )}

      {incident.evidence.length > 0 && (
        <div className={ui.detailSection}>
          <h4>Dữ liệu đối chiếu</h4>
          <ul>
            {incident.evidence.map((e, idx) => (
              <li key={idx}>{e}</li>
            ))}
          </ul>
        </div>
      )}

      {incident.mcpTools.length > 0 && (
        <div className={ui.detailSection}>
          <h4>Bước kiểm tra tự động</h4>
          <div className={ui.toolList}>
            {incident.mcpTools.map((tool, idx) => (
              <span key={idx} className={ui.domainTag}>
                {tool}
              </span>
            ))}
          </div>
        </div>
      )}

      {admin && incident.approvalStatus === 'pending' && (
        <Alert severity="info" title={`Sẽ thực thi khi phê duyệt: ${action.label}`}>
          {action.description} Trạng thái phê duyệt sẽ đồng bộ tự động với Telegram.
        </Alert>
      )}

      <Modal.ButtonRow>
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          Đóng
        </Button>
        {admin && incident.approvalStatus === 'pending' && (
          <>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => onDecide(incident, 'rejected')}
            >
              Từ chối
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => onDecide(incident, 'approved')}
            >
              Phê duyệt
            </Button>
          </>
        )}
      </Modal.ButtonRow>
    </Modal>
  );
}

export default function AIOpsIncidents() {
  const list = useResource('aiops-incidents', (signal) => api.aiopsIncidents({ limit: 150 }, signal));
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [selected, setSelected] = useState<AiopsIncident>();
  const [busyId, setBusyId] = useState<string>();
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string }>();
  const admin = useAdmin();
  const ui = useStyles2(getIncidentStyles);

  const items = list.data?.items ?? [];
  const summary = list.data?.summary ?? {
    total: items.length,
    pending: 0,
    approved: 0,
    rejected: 0,
    firing: 0,
    resolved: 0,
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filterMode === 'pending' && item.approvalStatus !== 'pending') return false;
      if (filterMode === 'approved' && item.approvalStatus !== 'approved') return false;
      if (filterMode === 'rejected' && item.approvalStatus !== 'rejected') return false;
      if (filterMode === 'firing' && item.alertStatus !== 'firing') return false;
      if (filterMode === 'resolved' && item.alertStatus !== 'resolved') return false;
      if (!q) return true;
      return (
        item.alertName.toLowerCase().includes(q) ||
        item.targetId.toLowerCase().includes(q) ||
        item.serverId.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        (item.approvalId ?? '').toLowerCase().includes(q)
      );
    });
  }, [items, search, filterMode]);

  const handleDecide = async (incident: AiopsIncident, decision: 'approved' | 'rejected') => {
    setBusyId(incident.id);
    setNotice(undefined);
    try {
      const updated = await api.decideAiopsIncident(incident.id, decision);
      const action = describeAction(updated.recommendedActionId);
      const remNote =
        decision === 'approved' && updated.remediationStatus
          ? ` — ${action.label}: ${updated.remediationStatus === 'succeeded' ? 'Thành công' : updated.remediationStatus === 'failed' ? 'Thất bại' : updated.remediationStatus}`
          : '';
      setNotice({
        severity: updated.remediationStatus === 'failed' ? 'error' : 'success',
        text:
          decision === 'approved'
            ? `Đã phê duyệt sự cố ${updated.alertName}${remNote}`
            : `Đã lưu từ chối cho sự cố ${updated.alertName}.`,
      });
      if (selected?.id === updated.id) {
        setSelected(updated);
      }
      list.retry();
    } catch (err) {
      setNotice({ severity: 'error', text: errorMessage(err) });
    } finally {
      setBusyId(undefined);
    }
  };

  const alertingHref = `${config.appSubUrl}/alerting/list`;
  const assistantHref = `${config.appSubUrl}/a/infrapulse-infrapulse-app/assistant`;

  return (
    <>
      <div className={ui.header}>
        <p className={ui.subtitle}>
          Lịch sử sự cố được trợ lý AI tự động phân tích nguyên nhân và đồng bộ trạng thái phê duyệt với Telegram.
        </p>
        <div className={ui.actions}>
          <LinkButton variant="primary" href={assistantHref}>
            💬 Mở Trợ lý SaSa AI
          </LinkButton>
          <LinkButton variant="secondary" icon="bell" href={alertingHref}>
            Quy tắc cảnh báo
          </LinkButton>
          <Button variant="secondary" icon="sync" onClick={list.retry} disabled={list.loading}>
            Làm mới
          </Button>
        </div>
      </div>

      <div className={ui.kpiGrid}>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Tổng sự cố</span>
          <span className={ui.kpiValue} style={{ color: '#5794F2' }}>
            {summary.total}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Chờ phê duyệt</span>
          <span className={ui.kpiValue} style={{ color: summary.pending > 0 ? '#FF9830' : '#73BF69' }}>
            {summary.pending}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Đang xảy ra</span>
          <span className={ui.kpiValue} style={{ color: summary.firing > 0 ? '#F2495C' : '#73BF69' }}>
            {summary.firing}
          </span>
        </div>
        <div className={ui.kpiCard}>
          <span className={ui.kpiLabel}>Đã duyệt / Đã xử lý</span>
          <span className={ui.kpiValue} style={{ color: '#73BF69' }}>
            {summary.approved} / {summary.resolved}
          </span>
        </div>
      </div>

      {notice && (
        <Alert
          severity={notice.severity}
          title={notice.severity === 'success' ? 'Đã cập nhật' : 'Lỗi thao tác'}
          onRemove={() => setNotice(undefined)}
        >
          {notice.text}
        </Alert>
      )}

      <div className={ui.toolbar}>
        <div className={ui.searchWrap}>
          <Input
            aria-label="Tìm kiếm sự cố"
            placeholder="Tìm theo tên cảnh báo, đối tượng, máy chủ hoặc mã phê duyệt…"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
        </div>
        <div className={ui.pills}>
          {(
            [
              ['all', `Tất cả (${summary.total})`],
              ['pending', `Chờ duyệt (${summary.pending})`],
              ['approved', `Đã duyệt (${summary.approved})`],
              ['rejected', `Từ chối (${summary.rejected})`],
              ['firing', `Đang xảy ra (${summary.firing})`],
              ['resolved', `Đã khắc phục (${summary.resolved})`],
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
              <col style={{ width: '26%' }} />
              <col style={{ width: '88px' }} />
              <col style={{ width: '92px' }} />
              <col style={{ width: '176px' }} />
              <col />
              <col style={{ width: '116px' }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Sự cố / Đối tượng</th>
                <th scope="col">Phạm vi</th>
                <th scope="col">Mức độ</th>
                <th scope="col">Phê duyệt &amp; Thực thi</th>
                <th scope="col">Phân tích AI</th>
                <th scope="col" className={ui.rightCol}>
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div className={ui.primaryText} title={item.alertName}>
                      {item.alertName}
                    </div>
                    <div className={ui.monoSub} title={`${item.targetId} (${item.serverId})`}>
                      {item.targetId}
                    </div>
                  </td>
                  <td>
                    <span className={ui.domainTag}>{item.domain}</span>
                  </td>
                  <td className={ui.badgeCell}>
                    <SeverityBadge severity={item.severity} />
                  </td>
                  <td className={ui.badgeCell}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                      <ApprovalBadge status={item.approvalStatus} />
                      <RemediationBadge status={item.remediationStatus} />
                    </div>
                    <div className={ui.subText} title={item.decidedBy ?? undefined}>
                      {item.alertStatus === 'resolved'
                        ? '🟢 Đã khắc phục'
                        : item.decidedBy
                          ? formatActor(item.decidedBy)
                          : '🔴 Đang xảy ra'}
                    </div>
                  </td>
                  <td>
                    <div className={ui.primaryText} title={item.summary}>
                      {item.summary}
                    </div>
                    <div className={ui.subText} title={item.createdAt}>
                      {formatRelative(item.createdAt)} · {describeAction(item.recommendedActionId).label}
                    </div>
                  </td>
                  <td className={ui.rightCol}>
                    <div className={ui.rowActions}>
                      <IconButton
                        name="eye"
                        aria-label={`Xem chi tiết ${item.alertName}`}
                        tooltip="Xem chi tiết phân tích"
                        onClick={() => setSelected(item)}
                      />
                      {admin && item.approvalStatus === 'pending' && (
                        <>
                          <IconButton
                            name="check"
                            aria-label={`Duyệt ${item.alertName}`}
                            tooltip="Phê duyệt"
                            disabled={busyId === item.id}
                            onClick={() => void handleDecide(item, 'approved')}
                          />
                          <IconButton
                            name="times"
                            variant="destructive"
                            aria-label={`Từ chối ${item.alertName}`}
                            tooltip="Từ chối"
                            disabled={busyId === item.id}
                            onClick={() => void handleDecide(item, 'rejected')}
                          />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </LoadState>

      {selected && (
        <IncidentDetailModal
          incident={selected}
          admin={admin}
          busy={busyId === selected.id}
          onDecide={(inc, dec) => void handleDecide(inc, dec)}
          onClose={() => setSelected(undefined)}
        />
      )}
    </>
  );
}
