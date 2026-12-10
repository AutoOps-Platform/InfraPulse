import React, { useState } from 'react';
import { Alert, Button, Field, Input, Modal, TextArea, useStyles2 } from '@grafana/ui';
import { api } from '../api/client';
import type { Os, Server, ServerInput } from '../api/types';
import { useAction } from '../hooks/useApi';
import { ActionState, Choice } from './Common';
import { getStyles } from '../styles';

const controls = /[\u0000-\u001f\u007f]/u;
const reserved = new Set(['password', 'secret', 'token', 'api_key', 'authorization']);
export function parseMetadata(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Thông tin bổ sung phải là một đối tượng JSON hợp lệ.');
  }
  const visit = (item: unknown, depth: number): boolean => {
    if (depth > 4) {
      return false;
    }
    if (item === null || typeof item === 'boolean') {
      return true;
    }
    if (typeof item === 'number') {
      return Number.isFinite(item);
    }
    if (typeof item === 'string') {
      return item.length <= 512 && !controls.test(item);
    }
    if (Array.isArray(item)) {
      return item.every((child) => visit(child, depth + 1));
    }
    if (typeof item !== 'object') {
      return false;
    }
    return Object.entries(item).every(
      ([key, child]) =>
        key.length > 0 &&
        key.length <= 64 &&
        !controls.test(key) &&
        !reserved.has(key.toLowerCase()) &&
        visit(child, depth + 1)
    );
  };
  if (new TextEncoder().encode(JSON.stringify(value)).length > 4096 || !visit(value, 1)) {
    throw new Error(
      'Thông tin bổ sung không được chứa bí mật, dung lượng ≤ 4 KiB, tối đa 4 cấp lồng nhau, chuỗi ≤ 512 ký tự và khóa ≤ 64 ký tự.'
    );
  }
  return value as Record<string, unknown>;
}
export function ServerForm({
  server,
  onClose,
  onSaved,
}: {
  server?: Server;
  onClose: () => void;
  onSaved: (server: Server) => void;
}) {
  const [name, setName] = useState(server?.name ?? '');
  const [environment, setEnvironment] = useState(server?.environment ?? '');
  const [os, setOs] = useState<Os>(server?.os ?? 'linux');
  const [metadata, setMetadata] = useState(JSON.stringify(server?.metadata ?? {}, null, 2));
  const [validation, setValidation] = useState<string>();
  const action = useAction();
  const s = useStyles2(getStyles);
  const submit = (event: React.SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (action.pending || action.error) {
      return;
    }
    setValidation(undefined);
    let input: ServerInput;
    try {
      if (
        !name.length ||
        name.length > 128 ||
        controls.test(name) ||
        !environment.length ||
        environment.length > 64 ||
        controls.test(environment)
      ) {
        throw new Error('Tên máy chủ dài 1–128 ký tự và môi trường dài 1–64 ký tự, không chứa ký tự điều khiển.');
      }
      input = { name, os, environment, metadata: parseMetadata(metadata) };
    } catch (failure: unknown) {
      setValidation(
        failure instanceof SyntaxError
          ? 'Thông tin bổ sung phải đúng định dạng JSON.'
          : failure instanceof Error
            ? failure.message
            : 'Thông tin nhập chưa hợp lệ.'
      );
      return;
    }
    void action.run(
      () => (server ? api.updateServer(server.id, input) : api.createServer(input)),
      (saved) => {
        onSaved(saved);
        onClose();
      }
    );
  };
  return (
    <Modal
      title={server ? 'Chỉnh sửa máy chủ' : 'Thêm máy chủ mới'}
      isOpen
      onDismiss={() => {
        if (!action.pending) {
          onClose();
        }
      }}
    >
      <form className={s.form} onSubmit={submit}>
        <Field label="Tên máy chủ" required>
          <Input
            aria-label="Tên máy chủ"
            placeholder="vd: web-prod-01"
            value={name}
            required
            maxLength={128}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </Field>
        <Field label="Môi trường" required>
          <Input
            aria-label="Môi trường"
            placeholder="vd: production, staging, lab"
            value={environment}
            required
            maxLength={64}
            onChange={(e) => setEnvironment(e.currentTarget.value)}
          />
        </Field>
        <Choice
          label="Hệ điều hành"
          value={os}
          options={[
            { label: 'Linux', value: 'linux' },
            { label: 'Windows', value: 'windows' },
          ]}
          onChange={(value) => setOs(value as Os)}
        />
        <Field label="Thông tin bổ sung (JSON)" description="Đối tượng JSON ≤ 4 KiB; tuyệt đối không nhập mật khẩu, token hoặc khóa bí mật.">
          <TextArea
            aria-label="Thông tin bổ sung JSON"
            value={metadata}
            rows={8}
            onChange={(e) => setMetadata(e.currentTarget.value)}
          />
        </Field>
        {server && (
          <Alert severity="info" title="Lưu ý khi đổi hệ điều hành">
            Cần ngắt kết nối và gỡ cài đặt tác nhân giám sát hiện tại trước khi đổi hệ điều hành. Hãy làm mới trang nếu xảy ra xung đột.
          </Alert>
        )}
        {validation && (
          <Alert severity="error" title="Kiểm tra lại biểu mẫu">
            {validation}
          </Alert>
        )}
        <ActionState {...action} />
        <Modal.ButtonRow>
          <Button type="button" variant="secondary" disabled={action.pending} onClick={onClose}>
            Hủy
          </Button>
          <Button type="submit" disabled={action.pending || Boolean(action.error)}>
            {action.pending ? 'Đang lưu…' : 'Lưu máy chủ'}
          </Button>
        </Modal.ButtonRow>
        {action.error && (
          <p>Vui lòng kiểm tra lại danh sách máy chủ trước khi mở lại biểu mẫu này.</p>
        )}
      </form>
    </Modal>
  );
}
