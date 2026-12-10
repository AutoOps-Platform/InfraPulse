import React, { createContext, useContext } from 'react';
import { Alert, Button, Field, Combobox, Spinner, useStyles2 } from '@grafana/ui';
import type { Principal } from '../api/types';
import { getStyles } from '../styles';

export const PrincipalContext = createContext<Principal | undefined>(undefined);
export const useAdmin = () => useContext(PrincipalContext)?.role === 'Admin';
export const time = (value: string | null | undefined) => (value ? new Date(value).toLocaleString('vi-VN') : 'Chưa ghi nhận');
export function Choice({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={label}>
      <Combobox
        aria-label={label}
        value={value}
        options={options}
        onChange={(v) => onChange(v.value ?? '')}
        disabled={disabled}
        width={30}
      />
    </Field>
  );
}
export const osOptions = [
  { label: 'Tất cả hệ điều hành', value: '' },
  { label: 'Linux', value: 'linux' },
  { label: 'Windows', value: 'windows' },
];
export function LoadState({
  loading,
  error,
  retry,
  empty,
  children,
}: React.PropsWithChildren<{ loading: boolean; error?: string; retry: () => void; empty?: boolean }>) {
  if (loading) {
    return (
      <div role="status">
        <Spinner /> Đang tải dữ liệu…
      </div>
    );
  }
  if (error) {
    return (
      <Alert severity="error" title="Không thể tải dữ liệu">
        <p>{error}</p>
        <Button variant="secondary" onClick={retry}>
          Thử lại
        </Button>
      </Alert>
    );
  }
  if (empty) {
    return (
      <Alert severity="info" title="Chưa có dữ liệu phù hợp">
        Hãy thử thay đổi bộ lọc hoặc thêm mới nếu tài khoản của bạn có quyền quản trị.
      </Alert>
    );
  }
  return <>{children}</>;
}
export function ActionState({ error, notice }: { error?: string; notice?: string }) {
  return (
    <>
      {error && (
        <Alert severity="error" title="Thao tác chưa hoàn tất">
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity="success" title="Đã lưu thay đổi">
          {notice}
        </Alert>
      )}
    </>
  );
}
export function Pager({
  page,
  loading,
  nextCursor,
  previous,
  next,
}: {
  page: number;
  loading: boolean;
  nextCursor?: string | null;
  previous: () => void;
  next: () => void;
}) {
  const s = useStyles2(getStyles);
  return (
    <div className={s.row} aria-label="Phân trang">
      <Button variant="secondary" disabled={loading || page <= 1} onClick={previous}>
        Trước
      </Button>
      <span>Trang {page}</span>
      <Button variant="secondary" disabled={loading || !nextCursor} onClick={next}>
        Tiếp
      </Button>
    </div>
  );
}
export function Table({
  caption,
  headings,
  children,
}: React.PropsWithChildren<{ caption: string; headings: string[] }>) {
  const s = useStyles2(getStyles);
  return (
    <div className={s.table}>
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {headings.map((heading) => (
              <th scope="col" key={heading}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
