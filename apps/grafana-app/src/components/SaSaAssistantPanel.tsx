import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, Badge, Button, IconButton, Input, Spinner, useStyles2 } from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import { MarkdownMessage } from './MarkdownMessage';
import type {
  AIOpsChatResponse,
  AIOpsChatTurn,
  AIOpsReasoningStep,
  PredictiveScanResponse,
  PredictiveWarning,
  RunbookCatalogItem,
} from '../api/types';

type AssistantTab = 'chat' | 'predictive' | 'runbooks';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  response?: AIOpsChatResponse;
}

const QUICK_PROMPTS: readonly string[] = [
  'Liệt kê các VM đang online',
  'VM nào đang tốn RAM nhất 24h qua?',
  'Container nào restart nhiều nhất tuần này?',
  'Chứng chỉ SSL nào sắp hết hạn?',
  'Hướng dẫn xử lý Container OOMKilled?',
];

const MAX_HISTORY_TURNS = 10;

const getAssistantStyles = (t: GrafanaTheme2) => ({
  panel: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.medium};
    border-radius: ${t.shape.radius.default};
    margin-bottom: ${t.spacing(2.5)};
    overflow: hidden;
    box-shadow: ${t.shadows.z2};
  `,
  panelFullPage: css`
    flex: 1 1 0;
    min-height: 0;
    margin-bottom: 0;
    display: flex;
    flex-direction: column;
  `,
  header: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
    padding: ${t.spacing(1.25, 2)};
    background: ${t.colors.background.primary};
    border-bottom: 1px solid ${t.colors.border.weak};
    flex-shrink: 0;
  `,
  brandWrap: css`
    display: flex;
    align-items: center;
    gap: ${t.spacing(1.25)};
  `,
  brandTitle: css`
    margin: 0;
    font-size: 16px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
  `,
  brandSub: css`
    font-size: ${t.typography.bodySmall.fontSize};
    color: ${t.colors.text.secondary};
  `,
  headerRight: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(1)};
  `,
  tabs: css`
    display: inline-flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.75)};
  `,
  tab: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.secondary};
    border-radius: 999px;
    padding: 5px 14px;
    font-size: ${t.typography.bodySmall.fontSize};
    cursor: pointer;
    transition: all 0.15s ease;
    &:hover {
      border-color: ${t.colors.border.strong};
      color: ${t.colors.text.primary};
    }
  `,
  tabActive: css`
    background: ${t.colors.primary.transparent};
    border-color: ${t.colors.primary.border};
    color: ${t.colors.primary.text};
    font-weight: ${t.typography.fontWeightMedium};
  `,
  body: css`
    padding: ${t.spacing(2)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1.5)};
  `,
  bodyFullPage: css`
    flex: 1 1 0;
    min-height: 0;
    padding: ${t.spacing(1.5, 2)};
    gap: ${t.spacing(1.25)};
    overflow: hidden;
  `,
  bodyScrollable: css`
    flex: 1 1 0;
    min-height: 0;
    overflow-y: auto;
  `,
  suggestionsWrap: css`
    display: flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.75)};
  `,
  suggestionsRowSingle: css`
    flex-wrap: nowrap;
    overflow-x: auto;
    padding-bottom: 2px;
    scrollbar-width: thin;
  `,
  suggestionChip: css`
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.primary};
    border-radius: 999px;
    padding: 5px 12px;
    font-size: ${t.typography.bodySmall.fontSize};
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: all 0.15s ease;
    &:hover:not(:disabled) {
      border-color: ${t.colors.primary.border};
      color: ${t.colors.primary.text};
      background: ${t.colors.primary.transparent};
    }
    &:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  `,
  messagesBox: css`
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1.5)};
    max-height: 460px;
    overflow-y: auto;
    padding: ${t.spacing(1.5)};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
  `,
  messagesBoxFullPage: css`
    flex: 1 1 0;
    min-height: 0;
    max-height: none;
  `,
  emptyState: css`
    text-align: center;
    padding: ${t.spacing(3, 2)};
    color: ${t.colors.text.secondary};
    font-size: ${t.typography.bodySmall.fontSize};
  `,
  msgRowUser: css`
    display: flex;
    justify-content: flex-end;
  `,
  msgRowAssistant: css`
    display: flex;
    justify-content: flex-start;
  `,
  bubbleUser: css`
    max-width: 80%;
    background: ${t.colors.primary.transparent};
    border: 1px solid ${t.colors.primary.border};
    color: ${t.colors.text.primary};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.25, 1.5)};
    white-space: pre-wrap;
    line-height: 1.5;
  `,
  bubbleAssistant: css`
    width: 100%;
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.primary};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.5)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1.25)};
  `,
  answerText: css`
    margin: 0;
    white-space: pre-wrap;
    line-height: 1.55;
  `,
  metaRow: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(0.75)};
    font-size: 12px;
    color: ${t.colors.text.secondary};
  `,
  sectionLabel: css`
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: ${t.colors.text.secondary};
    margin-bottom: ${t.spacing(0.5)};
    font-weight: ${t.typography.fontWeightMedium};
  `,
  promqlToggle: css`
    background: transparent;
    border: none;
    padding: 0;
    color: ${t.colors.primary.text};
    font-size: 12px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    &:hover {
      text-decoration: underline;
    }
  `,
  promqlList: css`
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(0.5)};
    margin-top: ${t.spacing(0.75)};
  `,
  promqlBadge: css`
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(0.75, 1)};
    color: ${t.colors.text.primary};
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-all;
  `,
  reasoningBox: css`
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(0.75, 1.25)};
  `,
  reasoningList: css`
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(0.75)};
    margin-top: ${t.spacing(0.75)};
  `,
  reasoningStep: css`
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: ${t.spacing(0.75, 1)};
    border-radius: ${t.shape.radius.default};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    font-size: 12px;
  `,
  reasoningStepHead: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(0.75)};
  `,
  reasoningThought: css`
    margin: 0;
    white-space: pre-wrap;
    color: ${t.colors.text.secondary};
    font-size: 12px;
    line-height: 1.5;
  `,
  reasoningToggleBtn: css`
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    color: ${t.colors.text.secondary};
    border-radius: ${t.shape.radius.default};
    padding: 6px 10px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
    &:hover:not(:disabled) {
      border-color: ${t.colors.border.strong};
      color: ${t.colors.text.primary};
    }
    &:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  `,
  reasoningToggleActive: css`
    background: ${t.colors.primary.transparent};
    border-color: ${t.colors.primary.border};
    color: ${t.colors.primary.text};
    font-weight: ${t.typography.fontWeightMedium};
  `,
  miniTable: css`
    width: 100%;
    border-collapse: collapse;
    font-size: ${t.typography.bodySmall.fontSize};
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    overflow: hidden;
    th,
    td {
      padding: ${t.spacing(0.75, 1.25)};
      border-bottom: 1px solid ${t.colors.border.weak};
      text-align: left;
    }
    th {
      color: ${t.colors.text.secondary};
      font-weight: ${t.typography.fontWeightMedium};
      background: ${t.colors.background.canvas};
    }
    tbody tr:last-child td {
      border-bottom: none;
    }
  `,
  monoVal: css`
    font-family: ${t.typography.fontFamilyMonospace};
  `,
  citationGrid: css`
    display: flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.75)};
  `,
  citationCard: css`
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(0.75, 1.25)};
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  `,
  composer: css`
    display: flex;
    gap: ${t.spacing(1)};
    align-items: center;
    flex-shrink: 0;
  `,
  composerInput: css`
    flex: 1;
  `,
  toolbar: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
  `,
  cardsGrid: css`
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: ${t.spacing(1.5)};
  `,
  card: css`
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.5)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1)};
  `,
  cardHeader: css`
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${t.spacing(1)};
  `,
  cardTitle: css`
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    margin: 0;
    font-size: 14px;
  `,
  badgeRow: css`
    display: flex;
    flex-wrap: wrap;
    gap: ${t.spacing(0.5)};
    align-items: center;
  `,
  tag: css`
    display: inline-block;
    padding: 2px 8px;
    border-radius: ${t.shape.radius.default};
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    font-size: 12px;
    color: ${t.colors.text.secondary};
  `,
  runbookList: css`
    margin: 0;
    padding-left: ${t.spacing(2.25)};
    font-size: ${t.typography.bodySmall.fontSize};
    line-height: 1.5;
    color: ${t.colors.text.primary};
  `,
  summaryBanner: css`
    background: ${t.colors.background.canvas};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.25, 1.5)};
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1)};
    font-size: ${t.typography.bodySmall.fontSize};
  `,
});

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return date.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function WarningSeverityBadge({ severity }: { severity: string }) {
  const s = severity.toLowerCase();
  if (s === 'critical') return <Badge text="Critical" color="red" />;
  if (s === 'medium') return <Badge text="Medium" color="orange" />;
  return <Badge text="Low" color="blue" />;
}

function PredictiveWarningCard({ warning }: { warning: PredictiveWarning }) {
  const ui = useStyles2(getAssistantStyles);
  const isExhaustion = warning.forecast_type === 'exhaustion';

  return (
    <div className={ui.card}>
      <div className={ui.cardHeader}>
        <div>
          <h4 className={ui.cardTitle}>
            {warning.server_id} • {warning.metric}
          </h4>
          <div className={ui.brandSub}>Domain: {warning.domain.toUpperCase()}</div>
        </div>
        <WarningSeverityBadge severity={warning.severity} />
      </div>

      <div className={ui.badgeRow}>
        <Badge
          text={isExhaustion ? 'Dự báo cạn tài nguyên' : 'Biến động bất thường'}
          color={isExhaustion ? 'orange' : 'purple'}
        />
        {warning.eta_hours !== undefined && warning.eta_hours !== null && (
          <Badge text={`Dự kiến đầy ~${warning.eta_hours.toFixed(1)}h`} color="red" />
        )}
        {warning.z_score !== undefined && warning.z_score !== null && (
          <Badge text={`Độ lệch ${warning.z_score.toFixed(2)}σ`} color="purple" />
        )}
        <span className={ui.tag}>
          Hiện tại: <strong>{warning.current_value.toFixed(1)}</strong> / Ngưỡng {warning.threshold.toFixed(1)}
        </span>
        {warning.slope_per_hour !== undefined && warning.slope_per_hour !== null && (
          <span className={ui.tag}>+{warning.slope_per_hour.toFixed(2)}/giờ</span>
        )}
        {warning.baseline_mean !== undefined && warning.baseline_mean !== null && (
          <span className={ui.tag}>Trung bình: {warning.baseline_mean.toFixed(1)}</span>
        )}
      </div>

      <p className={ui.answerText}>{warning.message}</p>

      {warning.recommended_action_id && (
        <div className={ui.badgeRow}>
          <span className={ui.sectionLabel} style={{ marginBottom: 0 }}>
            Đề xuất xử lý:
          </span>
          <span className={`${ui.tag} ${ui.monoVal}`}>{warning.recommended_action_id}</span>
        </div>
      )}
    </div>
  );
}

function AgentReasoningCollapsible({
  steps,
  reasoningSummary,
}: {
  steps: AIOpsReasoningStep[];
  reasoningSummary?: string | null;
}) {
  const ui = useStyles2(getAssistantStyles);
  const [expanded, setExpanded] = useState(false);

  if (steps.length === 0 && !reasoningSummary) {
    return null;
  }

  const toolSteps = steps.filter((s) => s.kind === 'tool_call');
  const label =
    toolSteps.length > 0
      ? `Quá trình suy luận & công cụ đã dùng (${toolSteps.length} tool • ${steps.length} bước)`
      : `Quá trình suy luận (${steps.length || 1} bước)`;

  return (
    <div className={ui.reasoningBox}>
      <button type="button" className={ui.promqlToggle} onClick={() => setExpanded((prev) => !prev)}>
        <span>{expanded ? '▾' : '▸'}</span>
        <span>{label}</span>
      </button>
      {expanded && (
        <div className={ui.reasoningList}>
          {steps.map((s) => {
            const argEntries = Object.entries(s.arguments ?? {}).filter(
              ([, v]) => v !== undefined && v !== null && v !== '',
            );
            const statusColor = s.status === 'error' ? 'red' : s.status === 'degraded' ? 'orange' : 'green';
            return (
              <div key={`${s.step}-${s.kind}-${s.tool_name ?? 'thought'}`} className={ui.reasoningStep}>
                <div className={ui.reasoningStepHead}>
                  <div className={ui.badgeRow}>
                    <span className={ui.tag}>Bước {s.step}</span>
                    {s.kind === 'tool_call' ? (
                      <Badge text={`Kiểm tra: ${s.tool_name ?? 'unknown'}`} color="blue" />
                    ) : (
                      <Badge text="Suy luận" color="purple" />
                    )}
                    <Badge text={s.status} color={statusColor} />
                  </div>
                  <span className={ui.brandSub}>{Math.round(s.duration_ms)}ms</span>
                </div>
                {argEntries.length > 0 && (
                  <div className={ui.brandSub}>
                    Tham số:{' '}
                    <span className={ui.monoVal}>
                      {argEntries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}
                    </span>
                  </div>
                )}
                {s.summary && <p className={ui.reasoningThought}>{s.summary}</p>}
              </div>
            );
          })}
          {steps.every((s) => s.kind !== 'thought') && reasoningSummary && (
            <div className={ui.reasoningStep}>
              <div className={ui.badgeRow}>
                <Badge text="Tóm tắt suy luận" color="purple" />
              </div>
              <p className={ui.reasoningThought}>{reasoningSummary}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PromqlCollapsible({ queries }: { queries: string[] }) {
  const ui = useStyles2(getAssistantStyles);
  const [expanded, setExpanded] = useState(false);

  if (queries.length === 0) return null;

  return (
    <div>
      <button type="button" className={ui.promqlToggle} onClick={() => setExpanded((prev) => !prev)}>
        <span>{expanded ? '▾' : '▸'}</span>
        <span>Chi tiết truy vấn kỹ thuật ({queries.length})</span>
      </button>
      {expanded && (
        <div className={ui.promqlList}>
          {queries.map((q, idx) => (
            <div key={idx} className={ui.promqlBadge}>
              {q}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface SaSaAssistantPanelProps {
  onClose?: () => void;
  fullPage?: boolean;
}

export function SaSaAssistantPanel({ onClose, fullPage = false }: SaSaAssistantPanelProps) {
  const ui = useStyles2(getAssistantStyles);
  const [activeTab, setActiveTab] = useState<AssistantTab>('chat');

  // Chat state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [reasoningMode, setReasoningMode] = useState(false);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState<string>();
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);

  // Predictive scan state
  const [scanResult, setScanResult] = useState<PredictiveScanResponse>();
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState<string>();
  const scanAbortRef = useRef<AbortController | null>(null);

  // Runbooks state
  const [runbooks, setRunbooks] = useState<RunbookCatalogItem[]>([]);
  const [runbooksTotal, setRunbooksTotal] = useState<number>(0);
  const [runbooksLoaded, setRunbooksLoaded] = useState(false);
  const [runbooksLoading, setRunbooksLoading] = useState(false);
  const [runbooksError, setRunbooksError] = useState<string>();
  const [runbookSearch, setRunbookSearch] = useState('');
  const runbooksAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      chatAbortRef.current?.abort();
      scanAbortRef.current?.abort();
      runbooksAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const box = messagesBoxRef.current;
    if (!box || (messages.length === 0 && !chatLoading)) {
      return;
    }
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  }, [messages, chatLoading]);

  const sendChatMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || chatLoading) return;

      const history: AIOpsChatTurn[] = messages
        .slice(-MAX_HISTORY_TURNS)
        .map((m) => ({ role: m.role, content: m.content }));

      const userMessage: ChatMessage = {
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
      };

      setMessages((prev) => [...prev, userMessage]);
      setDraft('');
      setChatError(undefined);
      setChatLoading(true);

      chatAbortRef.current?.abort();
      const controller = new AbortController();
      chatAbortRef.current = controller;

      try {
        const res = await api.aiopsChat(
          {
            message: text,
            history,
            language: 'auto',
            reasoning_mode: reasoningMode,
          },
          controller.signal,
        );
        const assistantMessage: ChatMessage = {
          id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'assistant',
          content: res.answer,
          createdAt: new Date().toISOString(),
          response: res,
        };
        setMessages((prev) => [...prev, assistantMessage]);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setChatError(errorMessage(err));
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
          setChatLoading(false);
        }
      }
    },
    [chatLoading, messages, reasoningMode],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendChatMessage(draft);
    }
  };

  const runPredictiveScan = useCallback(async () => {
    if (scanLoading) return;
    setScanLoading(true);
    setScanError(undefined);

    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;

    try {
      const report = await api.aiopsPredictiveScan({ lookback_hours: 24 }, controller.signal);
      setScanResult(report);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setScanError(errorMessage(err));
    } finally {
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null;
        setScanLoading(false);
      }
    }
  }, [scanLoading]);

  const loadRunbooks = useCallback(async () => {
    setRunbooksLoading(true);
    setRunbooksError(undefined);

    runbooksAbortRef.current?.abort();
    const controller = new AbortController();
    runbooksAbortRef.current = controller;

    try {
      const data = await api.aiopsRunbooks(controller.signal);
      setRunbooks(data.runbooks ?? []);
      setRunbooksTotal(data.total ?? data.runbooks?.length ?? 0);
      setRunbooksLoaded(true);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setRunbooksError(errorMessage(err));
    } finally {
      if (runbooksAbortRef.current === controller) {
        runbooksAbortRef.current = null;
        setRunbooksLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'runbooks' && !runbooksLoaded && !runbooksLoading) {
      void loadRunbooks();
    }
  }, [activeTab, runbooksLoaded, runbooksLoading, loadRunbooks]);

  const filteredRunbooks = useMemo(() => {
    const q = runbookSearch.trim().toLowerCase();
    if (!q) return runbooks;
    return runbooks.filter(
      (rb) =>
        rb.title.toLowerCase().includes(q) ||
        rb.domain.toLowerCase().includes(q) ||
        rb.os_type.toLowerCase().includes(q) ||
        rb.source.toLowerCase().includes(q) ||
        rb.summary.toLowerCase().includes(q) ||
        (rb.action_id ?? '').toLowerCase().includes(q),
    );
  }, [runbooks, runbookSearch]);

  return (
    <section className={`${ui.panel} ${fullPage ? ui.panelFullPage : ''}`} aria-label="Trợ lý SaSa AI">
      <div className={ui.header}>
        <div className={ui.brandWrap}>
          <div>
            <h3 className={ui.brandTitle}>Trợ lý SaSa AI</h3>
            <span className={ui.brandSub}>
              Hỏi đáp tình trạng hệ thống bằng tiếng Việt/Anh, dự báo sớm nguy cơ quá tải &amp; tra cứu hướng dẫn xử lý sự cố.
            </span>
          </div>
        </div>

        <div className={ui.headerRight}>
          <div className={ui.tabs} role="tablist" aria-label="Chức năng Trợ lý SaSa AI">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'chat'}
              className={`${ui.tab} ${activeTab === 'chat' ? ui.tabActive : ''}`}
              onClick={() => setActiveTab('chat')}
            >
              Trò chuyện
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'predictive'}
              className={`${ui.tab} ${activeTab === 'predictive' ? ui.tabActive : ''}`}
              onClick={() => setActiveTab('predictive')}
            >
              Dự báo
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'runbooks'}
              className={`${ui.tab} ${activeTab === 'runbooks' ? ui.tabActive : ''}`}
              onClick={() => setActiveTab('runbooks')}
            >
              Sổ tay xử lý
            </button>
          </div>
          {onClose && (
            <IconButton name="times" aria-label="Đóng Trợ lý SaSa AI" tooltip="Đóng" onClick={onClose} />
          )}
        </div>
      </div>

      {activeTab === 'chat' && (
        <div className={`${ui.body} ${fullPage ? ui.bodyFullPage : ''}`}>
          <div style={{ flexShrink: 0 }}>
            <div className={ui.sectionLabel}>Gợi ý nhanh</div>
            <div className={`${ui.suggestionsWrap} ${fullPage ? ui.suggestionsRowSingle : ''}`}>
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className={ui.suggestionChip}
                  disabled={chatLoading}
                  onClick={() => void sendChatMessage(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>

          {chatError && (
            <Alert severity="error" title="Không thể kết nối SaSa AI" onRemove={() => setChatError(undefined)}>
              {chatError}
            </Alert>
          )}

          <div
            ref={messagesBoxRef}
            className={`${ui.messagesBox} ${fullPage ? ui.messagesBoxFullPage : ''}`}
            aria-live="polite"
          >
            {messages.length === 0 ? (
              <div className={ui.emptyState}>
                Chọn một câu hỏi gợi ý ở trên hoặc nhập câu hỏi về CPU, RAM, Disk, Container, SSL hay Runbook xử lý sự cố.
              </div>
            ) : (
              messages.map((msg) =>
                msg.role === 'user' ? (
                  <div key={msg.id} className={ui.msgRowUser}>
                    <div className={ui.bubbleUser}>{msg.content}</div>
                  </div>
                ) : (
                  <div key={msg.id} className={ui.msgRowAssistant}>
                    <div className={ui.bubbleAssistant}>
                      {msg.response && (
                        <AgentReasoningCollapsible
                          steps={msg.response.reasoning_steps ?? []}
                          reasoningSummary={msg.response.reasoning_summary}
                        />
                      )}
                      <MarkdownMessage content={msg.content} />

                      {msg.response && (
                        <>
                          <div className={ui.metaRow}>
                            <Badge text={msg.response.detected_intent} color="blue" />
                            {msg.response.window && <span className={ui.tag}>Khung thời gian: {msg.response.window}</span>}
                            <span className={ui.tag}>
                              Phản hồi: {msg.response.latency_ms}ms
                            </span>
                            {msg.response.degraded && <Badge text="Dữ liệu một phần" color="orange" />}
                          </div>

                          <PromqlCollapsible queries={msg.response.promql_executed ?? []} />

                          {(msg.response.data_points?.length ?? 0) > 0 && (
                            <div>
                              <div className={ui.sectionLabel}>Số liệu hệ thống</div>
                              <table className={ui.miniTable}>
                                <thead>
                                  <tr>
                                    <th scope="col">Đối tượng / Nhãn</th>
                                    <th scope="col">Giá trị</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {msg.response.data_points.map((dp, idx) => (
                                    <tr key={idx}>
                                      <td>{dp.label}</td>
                                      <td className={ui.monoVal}>
                                        {dp.value}
                                        {dp.unit ? ` ${dp.unit}` : ''}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}

                          {(msg.response.runbook_citations?.length ?? 0) > 0 && (
                            <div>
                              <div className={ui.sectionLabel}>Hướng dẫn tham khảo</div>
                              <div className={ui.citationGrid}>
                                {msg.response.runbook_citations.map((cite) => (
                                  <div key={cite.chunk_id} className={ui.citationCard}>
                                    <strong>{cite.title}</strong>
                                    <span className={ui.brandSub}>
                                      {cite.source} • <span className={ui.monoVal}>{cite.chunk_id}</span>
                                    </span>
                                    {cite.action_id && (
                                      <span className={`${ui.tag} ${ui.monoVal}`}>{cite.action_id}</span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {(msg.response.predictive_warnings?.length ?? 0) > 0 && (
                            <div>
                              <div className={ui.sectionLabel}>Cảnh báo dự báo liên quan</div>
                              <div className={ui.cardsGrid}>
                                {msg.response.predictive_warnings.map((w, idx) => (
                                  <PredictiveWarningCard key={`${w.server_id}-${w.metric}-${idx}`} warning={w} />
                                ))}
                              </div>
                            </div>
                          )}

                          {(msg.response.suggested_followups?.length ?? 0) > 0 && (
                            <div>
                              <div className={ui.sectionLabel}>Câu hỏi tiếp theo</div>
                              <div className={ui.suggestionsWrap}>
                                {msg.response.suggested_followups.map((followup, idx) => (
                                  <button
                                    key={idx}
                                    type="button"
                                    className={ui.suggestionChip}
                                    disabled={chatLoading}
                                    onClick={() => void sendChatMessage(followup)}
                                  >
                                    {followup}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                ),
              )
            )}

            {chatLoading && (
              <div className={ui.metaRow} role="status">
                <Spinner />{' '}
                {reasoningMode
                  ? 'Trợ lý AI đang phân tích chuyên sâu và kiểm tra dữ liệu…'
                  : 'Trợ lý AI đang kiểm tra dữ liệu hệ thống…'}
              </div>
            )}
          </div>

          <div className={ui.composer}>
            <div className={ui.composerInput}>
              <Input
                aria-label="Nhập câu hỏi cho SaSa AI"
                placeholder="Hỏi tự do về VM online/offline, CPU/RAM/Disk, Container, SSL, Sự cố, Runbook…"
                value={draft}
                disabled={chatLoading}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={handleKeyDown}
              />
            </div>
            <button
              type="button"
              className={`${ui.reasoningToggleBtn} ${reasoningMode ? ui.reasoningToggleActive : ''}`}
              aria-pressed={reasoningMode}
              disabled={chatLoading}
              title="Bật chế độ suy luận sâu để phân tích kỹ hơn các sự cố phức tạp (thời gian phản hồi có thể lâu hơn một chút)."
              onClick={() => setReasoningMode((prev) => !prev)}
            >
              {reasoningMode ? 'Suy luận sâu: BẬT' : 'Suy luận sâu'}
            </button>
            <Button
              variant="primary"
              disabled={chatLoading || draft.trim().length === 0}
              onClick={() => void sendChatMessage(draft)}
            >
              Gửi
            </Button>
            {messages.length > 0 && (
              <Button
                variant="secondary"
                disabled={chatLoading}
                onClick={() => {
                  setMessages([]);
                  setChatError(undefined);
                }}
              >
                Xóa
              </Button>
            )}
          </div>
        </div>
      )}

      {activeTab === 'predictive' && (
        <div className={`${ui.body} ${fullPage ? ui.bodyScrollable : ''}`}>
          <div className={ui.toolbar}>
            <div className={ui.brandSub}>
              Phát hiện sớm nguy cơ đầy RAM/ổ đĩa và biến động bất thường về CPU/mạng trên toàn bộ máy chủ trong 24 giờ gần nhất.
            </div>
            <Button variant="primary" icon="sync" disabled={scanLoading} onClick={() => void runPredictiveScan()}>
              Quét dự báo 24 giờ
            </Button>
          </div>

          {scanError && (
            <Alert severity="error" title="Lỗi quét dự báo" onRemove={() => setScanError(undefined)}>
              {scanError}
            </Alert>
          )}

          {scanLoading && (
            <div className={ui.metaRow} role="status">
              <Spinner /> Đang phân tích xu hướng tài nguyên 24 giờ gần nhất…
            </div>
          )}

          {scanResult && !scanLoading && (
            <>
              <div className={ui.summaryBanner}>
                <div>
                  <strong>{scanResult.summary}</strong>
                </div>
                <div className={ui.badgeRow}>
                  <span className={ui.tag}>Máy chủ: {scanResult.scanned_hosts}</span>
                  <span className={ui.tag}>Khung thời gian: {scanResult.lookback_hours} giờ</span>
                  <span className={ui.tag}>Cảnh báo: {scanResult.warnings.length}</span>
                  <span className={ui.tag}>Lúc: {formatTimestamp(scanResult.scanned_at)}</span>
                  {scanResult.degraded && <Badge text="Dữ liệu một phần" color="orange" />}
                </div>
              </div>

              {scanResult.warnings.length === 0 ? (
                <Alert severity="success" title="Không phát hiện rủi ro cạn kiệt tài nguyên">
                  Hệ thống ổn định trong cửa sổ {scanResult.lookback_hours} giờ qua.
                </Alert>
              ) : (
                <div className={ui.cardsGrid}>
                  {scanResult.warnings.map((warning, idx) => (
                    <PredictiveWarningCard key={`${warning.server_id}-${warning.metric}-${idx}`} warning={warning} />
                  ))}
                </div>
              )}
            </>
          )}

          {!scanResult && !scanLoading && !scanError && (
            <div className={ui.emptyState}>
              Bấm <strong>Quét dự báo 24 giờ</strong> để kiểm tra cảnh báo sớm trước khi sự cố xảy ra.
            </div>
          )}
        </div>
      )}

      {activeTab === 'runbooks' && (
        <div className={`${ui.body} ${fullPage ? ui.bodyScrollable : ''}`}>
          <div className={ui.toolbar}>
            <div style={{ width: '340px', maxWidth: '100%' }}>
              <Input
                aria-label="Tìm kiếm sổ tay xử lý"
                placeholder="Tìm theo tiêu đề, phạm vi, hệ điều hành…"
                value={runbookSearch}
                onChange={(e) => setRunbookSearch(e.currentTarget.value)}
              />
            </div>
            <div className={ui.badgeRow}>
              <span className={ui.tag}>
                Hiển thị {filteredRunbooks.length} / {runbooksTotal} hướng dẫn
              </span>
              <Button variant="secondary" icon="sync" disabled={runbooksLoading} onClick={() => void loadRunbooks()}>
                Tải lại
              </Button>
            </div>
          </div>

          {runbooksError && (
            <Alert severity="error" title="Không thể tải sổ tay xử lý" onRemove={() => setRunbooksError(undefined)}>
              {runbooksError}
            </Alert>
          )}

          {runbooksLoading && (
            <div className={ui.metaRow} role="status">
              <Spinner /> Đang tải sổ tay xử lý…
            </div>
          )}

          {!runbooksLoading && !runbooksError && filteredRunbooks.length === 0 && (
            <div className={ui.emptyState}>Không tìm thấy hướng dẫn nào khớp với từ khóa.</div>
          )}

          {!runbooksLoading && filteredRunbooks.length > 0 && (
            <div className={ui.cardsGrid}>
              {filteredRunbooks.map((rb) => (
                <div key={rb.chunk_id} className={ui.card}>
                  <div className={ui.cardHeader}>
                    <div>
                      <h4 className={ui.cardTitle}>{rb.title}</h4>
                      <div className={ui.brandSub}>{rb.source}</div>
                    </div>
                  </div>

                  <div className={ui.badgeRow}>
                    <Badge text={rb.domain.toUpperCase()} color="blue" />
                    <span className={ui.tag}>HĐH: {rb.os_type}</span>
                    {rb.action_id && <span className={`${ui.tag} ${ui.monoVal}`}>{rb.action_id}</span>}
                  </div>

                  <p className={ui.answerText}>{rb.summary}</p>

                  {rb.prechecks.length > 0 && (
                    <div>
                      <div className={ui.sectionLabel}>Kiểm tra trước khi xử lý</div>
                      <ul className={ui.runbookList}>
                        {rb.prechecks.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {rb.postchecks.length > 0 && (
                    <div>
                      <div className={ui.sectionLabel}>Kiểm tra sau khi xử lý</div>
                      <ul className={ui.runbookList}>
                        {rb.postchecks.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {rb.rollback && (
                    <div>
                      <div className={ui.sectionLabel}>Hướng dẫn hoàn tác</div>
                      <p className={ui.answerText}>{rb.rollback}</p>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
