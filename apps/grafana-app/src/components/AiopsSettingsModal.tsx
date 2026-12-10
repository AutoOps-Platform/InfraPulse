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
  { label: 'Tiếng Việt', value: 'vi' },
  { label: 'English', value: 'en' },
];

const PROVIDER_OPTIONS = [
  { label: 'DeepSeek', value: 'deepseek' },
  { label: 'Google Gemini', value: 'gemini' },
];

const ANALYSIS_MODE_OPTIONS = [
  { label: 'Nhanh — Phản hồi tức thì (khuyên dùng)', value: 'deepseek-chat' },
  { label: 'Chuyên sâu — Phân tích kỹ hơn', value: 'deepseek-reasoner' },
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

  // Tab 1: Telegram notifications & language
  const [telegramAdminChatId, setTelegramAdminChatId] = useState('');
  const [botLanguage, setBotLanguage] = useState<AiopsBotLanguage>('vi');
  const [telegramNotificationsEnabled, setTelegramNotificationsEnabled] = useState(true);
  const [telegramApprovalTtlSeconds, setTelegramApprovalTtlSeconds] = useState('86400');

  // Tab 2: AI assistant & alert noise filtering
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
          'ID người nhận Telegram phải gồm 1–5 dãy số nguyên cách nhau bằng dấu phẩy (VD: 6401531618 hoặc -1001234567890).'
        );
      }
      normalizedChatId = [...new Set(ids)].join(',');
    }

    const ttl = Number(telegramApprovalTtlSeconds);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 604800) {
      throw new Error('Thời hạn chờ xác nhận phải là số nguyên từ 60 đến 604800 giây (tối đa 7 ngày).');
    }

    const dedup = Number(dedupCooldownSeconds);
    if (!Number.isInteger(dedup) || dedup < 0 || dedup > 86400) {
      throw new Error('Thời gian chống lặp cảnh báo phải là số nguyên từ 0 đến 86400 giây.');
    }

    const cacheTtl = Number(cacheTtlSeconds);
    if (!Number.isInteger(cacheTtl) || cacheTtl < 0 || cacheTtl > 86400) {
      throw new Error('Thời gian giữ kết quả phân tích phải là số nguyên từ 0 đến 86400 giây.');
    }

    const dsModel = deepseekModel.trim();
    const dsReasoner = deepseekReasoningModel.trim();
    const gmModel = geminiModel.trim();
    if (!MODEL_SLUG_RE.test(dsModel) || !MODEL_SLUG_RE.test(dsReasoner) || !MODEL_SLUG_RE.test(gmModel)) {
      throw new Error('Tên phiên bản mô hình AI chỉ được chứa chữ cái, số và ký tự . _ : / - (2–64 ký tự).');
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
      setValidationError(err instanceof Error ? err.message : 'Thông tin cài đặt chưa hợp lệ.');
      return;
    }

    setSaving(true);
    try {
      const updated = await api.updateAiopsSettings(payload);
      hydrate(updated);
      setSaveSuccess(
        updated.ssmPersisted
          ? 'Đã lưu và áp dụng cài đặt mới thành công.'
          : 'Đã áp dụng cài đặt mới thành công (lưu tạm cho phiên chạy hiện tại).'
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
      const result = await api.testAiopsTelegram('Tin nhắn kiểm tra từ trang Cài đặt hệ thống InfraPulse');
      setTestResult(result);
    } catch (err: unknown) {
      setTestError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const aiReady = Boolean(meta?.deepseekKeyConfigured || meta?.geminiKeyConfigured);
  const aiBackupReady = Boolean(meta?.deepseekKeyConfigured && meta?.geminiKeyConfigured);

  return (
    <Modal
      title="Cài đặt hệ thống"
      isOpen
      onDismiss={() => {
        if (!saving && !testing) {
          onClose();
        }
      }}
    >
      {loading ? (
        <LoadingPlaceholder text="Đang tải cài đặt hiện tại..." />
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
          {/* Status Summary Badges */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <Badge
              text={meta?.ssmBacked ? 'Lưu trữ cài đặt: Đã đồng bộ' : 'Lưu trữ cài đặt: Tạm thời'}
              color={meta?.ssmBacked ? 'green' : 'orange'}
            />
            <Badge
              text={meta?.botTokenConfigured ? 'Thông báo Telegram: Sẵn sàng' : 'Thông báo Telegram: Chưa thiết lập'}
              color={meta?.botTokenConfigured ? 'blue' : 'red'}
            />
            <Badge
              text={aiReady ? 'Trợ lý AI: Sẵn sàng' : 'Trợ lý AI: Chưa kích hoạt'}
              color={aiReady ? 'purple' : 'orange'}
            />
            {aiBackupReady && <Badge text="AI dự phòng: Sẵn sàng" color="green" />}
          </div>

          {/* Tab Switcher */}
          <div
            style={{
              display: 'flex',
              gap: '8px',
              marginBottom: '16px',
              borderBottom: '1px solid rgba(204,204,220,0.16)',
              paddingBottom: '10px',
            }}
          >
            <Button
              type="button"
              size="sm"
              variant={tab === 'telegram' ? 'primary' : 'secondary'}
              onClick={() => setTab('telegram')}
            >
              Thông báo Telegram
            </Button>
            <Button
              type="button"
              size="sm"
              variant={tab === 'aiops' ? 'primary' : 'secondary'}
              onClick={() => setTab('aiops')}
            >
              Trợ lý AI &amp; Lọc cảnh báo
            </Button>
          </div>

          {validationError && (
            <Alert severity="error" title="Kiểm tra lại thông tin">
              {validationError}
            </Alert>
          )}
          {saveSuccess && (
            <Alert severity="success" title="Đã lưu cài đặt">
              {saveSuccess}
            </Alert>
          )}

          {tab === 'telegram' ? (
            <>
              <Field
                label="ID người nhận thông báo (Telegram)"
                description="Nhập ID tài khoản hoặc nhóm Telegram nhận cảnh báo (tối đa 5 ID, cách nhau bằng dấu phẩy)."
              >
                <Input
                  aria-label="ID người nhận thông báo Telegram"
                  value={telegramAdminChatId}
                  maxLength={128}
                  placeholder="VD: 6401531618 hoặc -1001234567890"
                  onChange={(e) => setTelegramAdminChatId(e.currentTarget.value)}
                />
              </Field>

              <Choice
                label="Ngôn ngữ thông báo & phân tích sự cố"
                value={botLanguage}
                options={LANGUAGE_OPTIONS}
                onChange={(v) => setBotLanguage(v === 'en' ? 'en' : 'vi')}
              />

              <Field
                label="Gửi thông báo cảnh báo tự động"
                description="Tắt tạm thời khi bảo trì hệ thống để tránh nhận nhiều tin nhắn (nút gửi thử bên dưới vẫn hoạt động)."
              >
                <Switch
                  aria-label="Gửi thông báo cảnh báo tự động"
                  value={telegramNotificationsEnabled}
                  onChange={(e) => setTelegramNotificationsEnabled(e.currentTarget.checked)}
                />
              </Field>

              <Field
                label="Thời hạn chờ xác nhận sự cố (giây)"
                description="Thời gian tối đa để quản trị viên bấm Duyệt hoặc Từ chối yêu cầu xử lý trên Telegram (từ 60 giây đến 7 ngày)."
              >
                <div>
                  <Input
                    aria-label="Thời hạn chờ xác nhận sự cố"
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
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: '12.5px', opacity: 0.85 }}>
                    Gửi tin nhắn thử tới danh sách người nhận đã lưu (hãy bấm <strong>Lưu cài đặt</strong> trước nếu vừa đổi ID).
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    icon="message"
                    disabled={testing || saving || !meta?.botTokenConfigured}
                    onClick={() => void handleTestTelegram()}
                  >
                    {testing ? 'Đang gửi...' : 'Gửi tin nhắn thử'}
                  </Button>
                </div>
                {testResult && (
                  <div style={{ marginTop: '8px' }}>
                    <Alert
                      severity={testResult.sent_live ? 'success' : 'warning'}
                      title={testResult.sent_live ? 'Gửi tin nhắn thử thành công' : 'Chưa gửi được tin nhắn thử'}
                    >
                      {testResult.sent_live
                        ? `Đã gửi thành công tới ${testResult.chat_ids.length} người nhận (${testResult.language === 'vi' ? 'Tiếng Việt' : 'English'}).`
                        : testResult.detail}
                    </Alert>
                  </div>
                )}
                {testError && (
                  <div style={{ marginTop: '8px' }}>
                    <Alert severity="error" title="Không thể gửi tin nhắn thử">
                      {testError}
                    </Alert>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <Choice
                label="Bộ xử lý AI chính"
                value={defaultProvider}
                options={PROVIDER_OPTIONS}
                onChange={(v) => setDefaultProvider(v === 'gemini' ? 'gemini' : 'deepseek')}
              />

              <Field
                label="Tự động chuyển sang AI dự phòng"
                description="Khi bộ xử lý AI chính gặp gián đoạn hoặc quá tải, hệ thống sẽ tự động chuyển sang AI dự phòng để không bỏ sót cảnh báo."
              >
                <Switch
                  aria-label="Tự động chuyển sang AI dự phòng"
                  value={enableProviderFallback}
                  onChange={(e) => setEnableProviderFallback(e.currentTarget.checked)}
                />
              </Field>

              <Choice
                label="Chế độ phân tích mặc định"
                value={
                  ANALYSIS_MODE_OPTIONS.some((o) => o.value === deepseekModel)
                    ? deepseekModel
                    : 'deepseek-chat'
                }
                options={ANALYSIS_MODE_OPTIONS}
                onChange={setDeepseekModel}
              />

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <Field
                  label="Chống lặp cảnh báo (giây)"
                  description="Bỏ qua cảnh báo trùng lặp trong khoảng thời gian này để tránh spam thông báo (mặc định 300 giây)."
                >
                  <Input
                    aria-label="Thời gian chống lặp cảnh báo"
                    type="number"
                    min={0}
                    max={86400}
                    value={dedupCooldownSeconds}
                    onChange={(e) => setDedupCooldownSeconds(e.currentTarget.value)}
                  />
                </Field>
                <Field
                  label="Thời gian giữ kết quả phân tích (giây)"
                  description="Dùng lại kết quả phân tích gần nhất cho sự cố tương tự để phản hồi nhanh hơn (mặc định 600 giây)."
                >
                  <Input
                    aria-label="Thời gian giữ kết quả phân tích"
                    type="number"
                    min={0}
                    max={86400}
                    value={cacheTtlSeconds}
                    onChange={(e) => setCacheTtlSeconds(e.currentTarget.value)}
                  />
                </Field>
              </div>

              <details
                style={{
                  padding: '8px 12px',
                  borderRadius: '6px',
                  border: '1px solid rgba(204,204,220,0.16)',
                  marginTop: '4px',
                }}
              >
                <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 500 }}>
                  Tùy chọn nâng cao (Phiên bản mô hình AI)
                </summary>
                <div style={{ display: 'grid', gap: '10px', marginTop: '12px' }}>
                  <Field
                    label="Phiên bản phân tích chuyên sâu"
                    description="Dùng khi bật chế độ suy luận sâu hoặc gặp sự cố mức nghiêm trọng."
                  >
                    <Input
                      aria-label="Phiên bản phân tích chuyên sâu"
                      value={deepseekReasoningModel}
                      maxLength={64}
                      onChange={(e) => setDeepseekReasoningModel(e.currentTarget.value)}
                    />
                  </Field>

                  <Field
                    label="Phiên bản AI dự phòng"
                    description="Mặc định: gemini-2.5-flash."
                  >
                    <Input
                      aria-label="Phiên bản AI dự phòng"
                      value={geminiModel}
                      maxLength={64}
                      onChange={(e) => setGeminiModel(e.currentTarget.value)}
                    />
                  </Field>
                </div>
              </details>
            </>
          )}

          <Modal.ButtonRow>
            <Button type="button" variant="secondary" disabled={saving || testing} onClick={onClose}>
              Đóng
            </Button>
            <Button type="submit" icon="save" disabled={saving || testing}>
              {saving ? 'Đang lưu cài đặt...' : 'Lưu cài đặt'}
            </Button>
          </Modal.ButtonRow>
        </form>
      )}
    </Modal>
  );
}
