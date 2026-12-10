import React, { useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Field,
  Input,
  LoadingPlaceholder,
  Modal,
  Switch,
  useStyles2,
} from '@grafana/ui';
import { api, errorMessage } from '../api/client';
import type {
  AiopsBotLanguage,
  AiopsProvider,
  AiopsRuntimeSettings,
  TelegramTestResponse,
} from '../api/types';
import { Choice } from './Common';
import { getStyles } from '../styles';

type SettingsTab = 'telegram' | 'aiops';

const CHAT_ID_RE = /^-?\d+$/;
const MODEL_SLUG_RE = /^[A-Za-z0-9._:/-]{2,64}$/;

const LANGUAGE_OPTIONS = [
  { label: 'Tiếng Việt (vi)', value: 'vi' },
  { label: 'English (en)', value: 'en' },
];

const PROVIDER_OPTIONS = [
  { label: 'DeepSeek (Primary)', value: 'deepseek' },
  { label: 'Google Gemini (Primary)', value: 'gemini' },
];

const DEEPSEEK_MODEL_OPTIONS = [
  { label: 'deepseek-chat (Nhanh, Tool-Calling)', value: 'deepseek-chat' },
  { label: 'deepseek-reasoner (Suy luận sâu CoT)', value: 'deepseek-reasoner' },
];

const TTL_PRESETS = [
  { label: '1 giờ', seconds: 3600 },
  { label: '12 giờ', seconds: 43200 },
  { label: '24 giờ', seconds: 86400 },
  { label: '7 ngày', seconds: 604800 },
];

export function AiopsSettingsModal({ onClose }: { onClose: () => void }) {
  const s = useStyles2(getStyles);
  const [tab, setTab] = useState<SettingsTab>('telegram');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [loadError, setLoadError] = useState<string>();
  const [validationError, setValidationError] = useState<string>();
  const [saveSuccess, setSaveSuccess] = useState<string>();
  const [testResult, setTestResult] = useState<TelegramTestResponse>();
  const [testError, setTestError] = useState<string>();

  const [meta, setMeta] = useState<AiopsRuntimeSettings>();

  // Tab 1: Telegram & Bot Language
  const [telegramAdminChatId, setTelegramAdminChatId] = useState('');
  const [botLanguage, setBotLanguage] = useState<AiopsBotLanguage>('vi');
  const [telegramNotificationsEnabled, setTelegramNotificationsEnabled] = useState(true);
  const [telegramApprovalTtlSeconds, setTelegramApprovalTtlSeconds] = useState('86400');

  // Tab 2: AIOps & Alert Storm Shield
  const [defaultProvider, setDefaultProvider] = useState<AiopsProvider>('deepseek');
  const [enableProviderFallback, setEnableProviderFallback] = useState(true);
  const [deepseekModel, setDeepseekModel] = useState('deepseek-chat');
  const [deepseekReasoningModel, setDeepseekReasoningModel] = useState('deepseek-reasoner');
  const [geminiModel, setGeminiModel] = useState('gemini-2.5-flash');
  const [dedupCooldownSeconds, setDedupCooldownSeconds] = useState('300');
  const [cacheTtlSeconds, setCacheTtlSeconds] = useState('600');

  const hydrate = (data: AiopsRuntimeSettings) => {
    setMeta(data);
    setTelegramAdminChatId(data.telegramAdminChatId ?? '');
    setBotLanguage(data.botLanguage === 'en' ? 'en' : 'vi');
    setTelegramNotificationsEnabled(Boolean(data.telegramNotificationsEnabled));
    setTelegramApprovalTtlSeconds(String(data.telegramApprovalTtlSeconds ?? 86400));
    setDefaultProvider(data.defaultProvider === 'gemini' ? 'gemini' : 'deepseek');
    setEnableProviderFallback(Boolean(data.enableProviderFallback));
    setDeepseekModel(data.deepseekModel || 'deepseek-chat');
    setDeepseekReasoningModel(data.deepseekReasoningModel || 'deepseek-reasoner');
    setGeminiModel(data.geminiModel || 'gemini-2.5-flash');
    setDedupCooldownSeconds(String(data.dedupCooldownSeconds ?? 300));
    setCacheTtlSeconds(String(data.cacheTtlSeconds ?? 600));
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(undefined);
    api
      .aiopsSettings(controller.signal)
      .then((data) => {
        hydrate(data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setLoadError(errorMessage(err));
        setLoading(false);
      });
    return () => controller.abort();
  }, []);

  const validateAndBuildPayload = () => {
    const cleanChatId = telegramAdminChatId.trim();
    let normalizedChatId = '';
    if (cleanChatId) {
      const ids = cleanChatId
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (ids.length === 0 || ids.length > 5 || ids.some((id) => !CHAT_ID_RE.test(id))) {
        throw new Error(
          'Telegram Admin Chat ID phải gồm 1–5 ID số nguyên cách nhau bởi dấu phẩy (VD: 6401531618 hoặc -1001234567890).'
        );
      }
      normalizedChatId = [...new Set(ids)].join(',');
    }

    const ttl = Number(telegramApprovalTtlSeconds);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 604800) {
      throw new Error('Thời hạn duyệt HITL phải là số nguyên từ 60 đến 604800 giây (7 ngày).');
    }

    const dedup = Number(dedupCooldownSeconds);
    if (!Number.isInteger(dedup) || dedup < 0 || dedup > 86400) {
      throw new Error('Alert Dedup Cooldown phải là số nguyên từ 0 đến 86400 giây.');
    }

    const cacheTtl = Number(cacheTtlSeconds);
    if (!Number.isInteger(cacheTtl) || cacheTtl < 0 || cacheTtl > 86400) {
      throw new Error('RCA Cache TTL phải là số nguyên từ 0 đến 86400 giây.');
    }

    const dsModel = deepseekModel.trim();
    const dsReasoner = deepseekReasoningModel.trim();
    const gmModel = geminiModel.trim();
    if (!MODEL_SLUG_RE.test(dsModel) || !MODEL_SLUG_RE.test(dsReasoner) || !MODEL_SLUG_RE.test(gmModel)) {
      throw new Error('Tên model AI chỉ được chứa chữ cái, số và ký tự . _ : / - (2–64 ký tự).');
    }

    return {
      telegramAdminChatId: normalizedChatId,
      botLanguage,
      telegramNotificationsEnabled,
      telegramApprovalTtlSeconds: ttl,
      defaultProvider,
      enableProviderFallback,
      deepseekModel: dsModel,
      deepseekReasoningModel: dsReasoner,
      geminiModel: gmModel,
      dedupCooldownSeconds: dedup,
      cacheTtlSeconds: cacheTtl,
    };
  };

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setValidationError(undefined);
    setSaveSuccess(undefined);
    setTestResult(undefined);
    setTestError(undefined);

    let payload;
    try {
      payload = validateAndBuildPayload();
    } catch (err: unknown) {
      setValidationError(err instanceof Error ? err.message : 'Dữ liệu cấu hình không hợp lệ.');
      return;
    }

    setSaving(true);
    try {
      const updated = await api.updateAiopsSettings(payload);
      hydrate(updated);
      setSaveSuccess(
        updated.ssmPersisted
          ? 'Đã lưu bền vững lên AWS SSM Parameter Store và hot-reload trực tiếp vào SaSa AI (không cần restart ECS).'
          : 'Đã hot-reload cấu hình mới vào SaSa AI (môi trường hiện tại không gắn SSM Parameter Store).'
      );
    } catch (err: unknown) {
      setValidationError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTestTelegram = async () => {
    if (testing || saving) return;
    setTestResult(undefined);
    setTestError(undefined);
    setTesting(true);
    try {
      const result = await api.testAiopsTelegram('Kiểm tra cấu hình từ InfraPulse Settings UI');
      setTestResult(result);
    } catch (err: unknown) {
      setTestError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal
      title="InfraPulse Settings (AWS SSM & SaSa AI)"
      isOpen
      onDismiss={() => {
        if (!saving && !testing) {
          onClose();
        }
      }}
    >
      {loading ? (
        <LoadingPlaceholder text="Đang tải cấu hình từ AWS SSM Parameter Store & SaSa AI..." />
      ) : loadError ? (
        <div>
          <Alert severity="error" title="Không thể tải cài đặt">
            {loadError}
          </Alert>
          <Modal.ButtonRow>
            <Button variant="secondary" onClick={onClose}>
              Đóng
            </Button>
          </Modal.ButtonRow>
        </div>
      ) : (
        <form className={s.form} onSubmit={handleSave}>
          {/* Storage & Status Badges */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <Badge
              text={meta?.ssmBacked ? 'AWS SSM Parameter Store: Connected' : 'Runtime Memory Only'}
              color={meta?.ssmBacked ? 'green' : 'orange'}
            />
            <Badge
              text={meta?.botTokenConfigured ? 'Telegram Bot Token: Configured' : 'Telegram Bot Token: Missing'}
              color={meta?.botTokenConfigured ? 'blue' : 'red'}
            />
            <Badge
              text={meta?.deepseekKeyConfigured ? 'DeepSeek Key: Ready' : 'DeepSeek Key: Missing'}
              color={meta?.deepseekKeyConfigured ? 'purple' : 'orange'}
            />
            {meta?.geminiKeyConfigured && <Badge text="Gemini Fallback: Ready" color="green" />}
          </div>

          {/* Tab Switcher */}
          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', borderBottom: '1px solid rgba(204,204,220,0.16)', paddingBottom: '10px' }}>
            <Button
              type="button"
              size="sm"
              variant={tab === 'telegram' ? 'primary' : 'secondary'}
              onClick={() => setTab('telegram')}
            >
              1. Telegram &amp; Ngôn ngữ Bot
            </Button>
            <Button
              type="button"
              size="sm"
              variant={tab === 'aiops' ? 'primary' : 'secondary'}
              onClick={() => setTab('aiops')}
            >
              2. AIOps &amp; Chống Alert Storm
            </Button>
          </div>

          {validationError && (
            <Alert severity="error" title="Lỗi cấu hình">
              {validationError}
            </Alert>
          )}
          {saveSuccess && (
            <Alert severity="success" title="Đã cập nhật cài đặt">
              {saveSuccess}
            </Alert>
          )}

          {tab === 'telegram' ? (
            <>
              <Field
                label="Telegram Admin Chat ID"
                description={
                  meta?.ssmParameters.telegramChatIdParam
                    ? `Lưu trực tiếp tại AWS SSM: ${meta.ssmParameters.telegramChatIdParam} (hỗ trợ tối đa 5 ID, phân cách bằng dấu phẩy)`
                    : 'Nhập 1 hoặc nhiều Chat ID số nguyên cách nhau bằng dấu phẩy (VD: 6401531618 hoặc ID nhóm âm -100...)'
                }
              >
                <Input
                  aria-label="Telegram Admin Chat ID"
                  value={telegramAdminChatId}
                  maxLength={128}
                  placeholder="6401531618"
                  onChange={(e) => setTelegramAdminChatId(e.currentTarget.value)}
                />
              </Field>

              <Choice
                label="Ngôn ngữ Bot Telegram & Báo cáo RCA"
                value={botLanguage}
                options={LANGUAGE_OPTIONS}
                onChange={(v) => setBotLanguage(v === 'en' ? 'en' : 'vi')}
              />

              <Field
                label="Bật gửi thông báo Telegram tự động"
                description="Tắt tạm thời khi bảo trì hoặc diễn tập để tránh spam Telegram (nút Test bên dưới vẫn hoạt động)."
              >
                <Switch
                  aria-label="Enable Telegram notifications"
                  value={telegramNotificationsEnabled}
                  onChange={(e) => setTelegramNotificationsEnabled(e.currentTarget.checked)}
                />
              </Field>

              <Field
                label="Thời hạn phê duyệt HITL (giây)"
                description="Thời gian tối đa để Admin bấm Duyệt / Từ chối trên Telegram (60 – 604800 giây)."
              >
                <div>
                  <Input
                    aria-label="HITL approval TTL seconds"
                    type="number"
                    min={60}
                    max={604800}
                    value={telegramApprovalTtlSeconds}
                    onChange={(e) => setTelegramApprovalTtlSeconds(e.currentTarget.value)}
                  />
                  <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                    {TTL_PRESETS.map((preset) => (
                      <Button
                        key={preset.seconds}
                        type="button"
                        size="sm"
                        variant={Number(telegramApprovalTtlSeconds) === preset.seconds ? 'primary' : 'secondary'}
                        onClick={() => setTelegramApprovalTtlSeconds(String(preset.seconds))}
                      >
                        {preset.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </Field>

              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '6px',
                  border: '1px solid rgba(204,204,220,0.16)',
                  marginTop: '4px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '12.5px', opacity: 0.85 }}>
                    Kiểm tra gửi tin nhắn trực tiếp tới Chat ID đã lưu (hãy bấm <strong>Lưu</strong> trước nếu vừa đổi ID).
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    icon="message"
                    disabled={testing || saving || !meta?.botTokenConfigured}
                    onClick={() => void handleTestTelegram()}
                  >
                    {testing ? 'Đang gửi...' : 'Gửi tin nhắn test Telegram'}
                  </Button>
                </div>
                {testResult && (
                  <div style={{ marginTop: '8px' }}>
                    <Alert
                      severity={testResult.sent_live ? 'success' : 'warning'}
                      title={testResult.sent_live ? 'Gửi tin nhắn test thành công' : 'Không gửi được tin nhắn test'}
                    >
                      {testResult.detail} ({testResult.language.toUpperCase()} · Chat IDs:{' '}
                      {testResult.chat_ids.join(', ') || 'none'})
                    </Alert>
                  </div>
                )}
                {testError && (
                  <div style={{ marginTop: '8px' }}>
                    <Alert severity="error" title="Lỗi kiểm tra Telegram">
                      {testError}
                    </Alert>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <Choice
                label="AI Provider mặc định"
                value={defaultProvider}
                options={PROVIDER_OPTIONS}
                onChange={(v) => setDefaultProvider(v === 'gemini' ? 'gemini' : 'deepseek')}
              />

              <Field
                label="Tự động chuyển dự phòng (Auto-Fallback)"
                description="Tự động chuyển giữa DeepSeek ↔ Gemini nếu provider chính gặp lỗi/timeout."
              >
                <Switch
                  aria-label="Enable provider fallback"
                  value={enableProviderFallback}
                  onChange={(e) => setEnableProviderFallback(e.currentTarget.checked)}
                />
              </Field>

              <Choice
                label="Model DeepSeek mặc định"
                value={
                  DEEPSEEK_MODEL_OPTIONS.some((o) => o.value === deepseekModel)
                    ? deepseekModel
                    : 'deepseek-chat'
                }
                options={DEEPSEEK_MODEL_OPTIONS}
                onChange={setDeepseekModel}
              />

              <Field
                label="Model suy luận sâu (DeepSeek Reasoning)"
                description="Dùng khi bật chế độ Suy luận sâu (CoT) hoặc sự cố CRITICAL."
              >
                <Input
                  aria-label="DeepSeek reasoning model"
                  value={deepseekReasoningModel}
                  maxLength={64}
                  onChange={(e) => setDeepseekReasoningModel(e.currentTarget.value)}
                />
              </Field>

              <Field
                label="Model Google Gemini (Fallback / Primary)"
                description="Mặc định: gemini-2.5-flash."
              >
                <Input
                  aria-label="Gemini model"
                  value={geminiModel}
                  maxLength={64}
                  onChange={(e) => setGeminiModel(e.currentTarget.value)}
                />
              </Field>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <Field
                  label="Alert Dedup Cooldown (giây)"
                  description="Chặn lặp sự cố cùng fingerprint (0–86400s, mặc định 300s)."
                >
                  <Input
                    aria-label="Alert dedup cooldown seconds"
                    type="number"
                    min={0}
                    max={86400}
                    value={dedupCooldownSeconds}
                    onChange={(e) => setDedupCooldownSeconds(e.currentTarget.value)}
                  />
                </Field>
                <Field
                  label="RCA Cache TTL (giây)"
                  description="Tái sử dụng kết quả RCA trong khoảng TTL (0–86400s, mặc định 600s)."
                >
                  <Input
                    aria-label="RCA cache TTL seconds"
                    type="number"
                    min={0}
                    max={86400}
                    value={cacheTtlSeconds}
                    onChange={(e) => setCacheTtlSeconds(e.currentTarget.value)}
                  />
                </Field>
              </div>

              {meta?.ssmParameters.runtimeSettingsParam && (
                <p style={{ fontSize: '11.5px', opacity: 0.72, margin: '2px 0 0' }}>
                  AWS SSM JSON Parameter: <code>{meta.ssmParameters.runtimeSettingsParam}</code>
                </p>
              )}
            </>
          )}

          <Modal.ButtonRow>
            <Button type="button" variant="secondary" disabled={saving || testing} onClick={onClose}>
              Đóng
            </Button>
            <Button type="submit" icon="save" disabled={saving || testing}>
              {saving ? 'Đang lưu & Hot-reload...' : 'Lưu lên AWS SSM & Áp dụng ngay'}
            </Button>
          </Modal.ButtonRow>
        </form>
      )}
    </Modal>
  );
}
