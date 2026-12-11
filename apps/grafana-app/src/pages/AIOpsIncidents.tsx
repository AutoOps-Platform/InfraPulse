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
  detailSection: css`
    margin-bottom: ${t.spacing(2)};
    h4 {
      font-size: 13px;
      color: ${t.colors.text.secondary};
      margin: 0 0 ${t.spacing(0.75)} 0;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    p {
      margin: 0;
      white-space: pre-wrap;
      line-height: 1.5;
    }
    ul {
      margin: 0;
      padding-left: ${t.spacing(2.5)};
      line-height: 1.5;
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
  if (s === 'succeeded') return <Badge text="Đã thực thi" color="green" />;
  if (s === 'dispatched') return <Badge text="Đang chạy lệnh" color="blue" />;
  if (s === 'failed') return <Badge text="Thực thi lỗi" color="red" />;
  if (s === 'skipped') return <Badge text="Xử lý thủ công" color="orange" />;
  return <Badge text={status ?? ''} color="blue" />;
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
  return (
    <Modal title={`${incident.alertName} — ${incident.targetId}`} isOpen onDismiss={onClose}>
      <div className={ui.detailMeta}>
        <div>
          <div className={ui.subText}>Máy chủ / Đối tượng</div>
          <div className={ui.primaryText}>
            {incident.serverId} • {incident.domain.toUpperCase()}
          </div>
        </div>
        <div>
          <div className={ui.subText}>Mức độ / Trạng thái</div>
          <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
            <SeverityBadge severity={incident.severity} />
            <ApprovalBadge status={incident.approvalStatus} />
            <Badge
              text={incident.alertStatus === 'resolved' ? 'Đã khắc phục' : 'Đang xảy ra'}
              color={incident.alertStatus === 'resolved' ? 'green' : 'red'}
            />
          </div>
        </div>
        <div>
          <div className={ui.subText}>Độ tin cậy phân tích</div>
          <div className={ui.primaryText}>
            {Math.round(incident.confidence * 100)}%
          </div>
        </div>
        <div>
          <div className={ui.subText}>Mã phê duyệt / Hành động đề xuất</div>
          <div className={ui.monoSub}>
            {incident.approvalId ?? '—'} • {incident.recommendedActionId ?? 'manual-review'}
          </div>
        </div>
        <div>
          <div className={ui.subText}>Phát hiện lúc</div>
          <div className={ui.primaryText}>{formatDateTime(incident.createdAt)}</div>
        </div>
        <div>
          <div className={ui.subText}>Phê duyệt / Hồi phục</div>
          <div className={ui.primaryText}>
            {incident.decidedBy
              ? `${incident.decidedBy} (${formatDateTime(incident.decidedAt)})`
              : incident.resolvedAt
                ? `Đã khắc phục ${formatDateTime(incident.resolvedAt)}`
                : 'Chưa có'}
          </div>
        </div>
      </div>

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

      {(incident.remediationStatus || incident.remediationOutput) && (
        <div className={ui.detailSection}>
          <h4>Kết quả thực thi tự động</h4>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
            <RemediationBadge status={incident.remediationStatus} />
            {incident.remediationCommandId && (
              <span className={ui.monoSub}>Mã lệnh: {incident.remediationCommandId}</span>
            )}
            {incident.remediationAt && (
              <span className={ui.subText}>({formatDateTime(incident.remediationAt)})</span>
            )}
          </div>
          {incident.remediationOutput && <p>{incident.remediationOutput}</p>}
        </div>
      )}

      {admin && incident.approvalStatus === 'pending' && (
        <Alert severity="info" title="Lưu ý khi phê duyệt">
          Bấm Phê duyệt sẽ đồng bộ trạng thái với Telegram và tự động thực thi hành động an toàn trong allowlist (dọn thư mục tạm, xoay log, khởi động lại container/dịch vụ cho phép hoặc kiểm tra lại SSL).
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
      const remNote =
        decision === 'approved' && updated.remediationOutput
          ? ` — ${updated.remediationOutput}`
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
              <col style={{ width: '28%' }} />
              <col style={{ width: '88px' }} />
              <col style={{ width: '98px' }} />
              <col style={{ width: '146px' }} />
              <col />
              <col style={{ width: '124px' }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Sự cố / Đối tượng</th>
                <th scope="col">Phạm vi</th>
                <th scope="col">Mức độ</th>
                <th scope="col">Phê duyệt</th>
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
                    <div className={ui.subText}>
                      {item.alertStatus === 'resolved'
                        ? '🟢 Đã khắc phục'
                        : item.decidedBy
                          ? item.decidedBy
                          : '🔴 Đang xảy ra'}
                    </div>
                  </td>
                  <td>
                    <div className={ui.primaryText} title={item.summary}>
                      {item.summary}
                    </div>
                    <div className={ui.subText} title={item.createdAt}>
                      {formatRelative(item.createdAt)}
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
