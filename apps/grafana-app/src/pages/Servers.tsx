import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Badge, Button, Field, Input, LinkButton, useStyles2 } from '@grafana/ui';
import { api } from '../api/client';
import type { Server } from '../api/types';
import { fleetHref, selectedVm, vmsHref } from '../api/vm-routes';
import { VmOnboarding } from './Install';
import { useCursor, useResource } from '../hooks/useApi';
import { Choice, LoadState, osOptions, Pager, Table, time, useAdmin } from '../components/Common';
import { ServerForm } from '../components/ServerForm';
import { AiopsSettingsModal } from '../components/AiopsSettingsModal';
import { Confirm } from '../components/Confirm';
import { OnboardingStatus } from '../components/OnboardingStatus';
import { getStyles } from '../styles';

export function ServerDetail({
  id,
  onChanged,
  onDeleted,
}: {
  id: string;
  onChanged?: () => void;
  onDeleted?: () => void;
}) {
  const detail = useResource(`inventory-server:${id}`, (signal) => api.inventoryServer(id, signal));
  const [edit, setEdit] = useState(false);
  const [archive, setArchive] = useState(false);
  const [remove, setRemove] = useState(false);
  const admin = useAdmin();
  const s = useStyles2(getStyles);
  const refresh = () => {
    detail.retry();
    onChanged?.();
  };

  return (
    <div className={s.detailShell}>
      <div className={s.topBar}>
        <LinkButton href={vmsHref()} variant="secondary" icon="arrow-left">
          Quay lại danh sách
        </LinkButton>
        {detail.data && admin && (
          <div className={s.actionGroup}>
            {!detail.data.archived_at && (
              <Button variant="secondary" icon="edit" onClick={() => setEdit(true)}>
                Chỉnh sửa
              </Button>
            )}
            <Button variant="destructive" icon="trash-alt" onClick={() => setRemove(true)}>
              Xóa máy chủ
            </Button>
          </div>
        )}
      </div>

      <LoadState {...detail}>
        {detail.data && (
          <section className={s.card}>
            <div className={s.heroHeader}>
              <div className={s.heroTitleWrap}>
                <h1>{detail.data.name}</h1>
                <Badge text={detail.data.os.toUpperCase()} color="blue" />
                <Badge text={detail.data.environment} color="purple" />
                <Badge
                  text={detail.data.archived_at ? 'Đã lưu trữ' : 'Đang hoạt động'}
                  color={detail.data.archived_at ? 'orange' : 'green'}
                />
              </div>
            </div>
            <div className={s.metaStrip}>
              <div className={s.metaCell}>
                <span className={s.metaLabel}>Mã máy chủ</span>
                <span className={s.monoChip}>{detail.data.id}</span>
              </div>
              <div className={s.metaCell}>
                <span className={s.metaLabel}>Hệ điều hành / Môi trường</span>
                <span className={s.metaValue}>
                  {detail.data.os} / {detail.data.environment}
                </span>
              </div>
              <div className={s.metaCell}>
                <span className={s.metaLabel}>Trạng thái lưu trữ</span>
                <span className={s.metaValue}>
                  {detail.data.archived_at ? time(detail.data.archived_at) : 'Không lưu trữ'}
                </span>
              </div>
              <div className={s.metaCell}>
                <span className={s.metaLabel}>Cập nhật gần nhất</span>
                <span className={s.metaValue}>{time(detail.data.updated_at)}</span>
              </div>
            </div>
          </section>
        )}
      </LoadState>

      <VmOnboarding server={detail.data} refreshInventory={detail.retry} />

      {detail.data && (
        <div className={s.twoColGrid}>
          <details className={s.accordion}>
            <summary>Thông tin bổ sung (Metadata)</summary>
            <pre className={s.code}>{JSON.stringify(detail.data.metadata, null, 2)}</pre>
          </details>
          {admin && !detail.data.archived_at && (
            <details className={s.accordion}>
              <summary>Lưu trữ máy chủ</summary>
              <p className={s.mutedText} style={{ marginBottom: '12px' }}>
                Ẩn máy chủ khỏi danh sách hoạt động sau khi đã ngắt kết nối. Lịch sử và nhật ký vẫn được giữ lại.
              </p>
              <Button variant="destructive" size="sm" onClick={() => setArchive(true)}>
                Lưu trữ máy chủ
              </Button>
            </details>
          )}
        </div>
      )}

      {detail.data && edit && admin && (
        <ServerForm server={detail.data} onClose={() => setEdit(false)} onSaved={refresh} />
      )}
      {detail.data && archive && admin && (
        <Confirm
          title="Lưu trữ máy chủ này?"
          warning="Thao tác này sẽ ẩn máy chủ khỏi danh sách hoạt động sau khi đã ngắt kết nối. Lịch sử và nhật ký vẫn được giữ lại; không thể khôi phục trực tiếp từ giao diện."
          operation={() => api.archiveServer(id)}
          onDone={refresh}
          onClose={() => setArchive(false)}
        />
      )}
      {detail.data && remove && admin && (
        <Confirm
          title={`Xóa vĩnh viễn máy chủ "${detail.data.name}"?`}
          warning="Thao tác này sẽ xóa vĩnh viễn máy chủ khỏi danh sách quản lý và lịch sử cài đặt, đồng thời ngắt kết nối tác nhân từ xa nếu còn hoạt động. Nhật ký kiểm tra vẫn được giữ lại. Không thể hoàn tác."
          operation={() => api.deleteServer(id)}
          onDone={() => {
            onDeleted?.();
          }}
          onClose={() => setRemove(false)}
        />
      )}
    </div>
  );
}

export default function Servers() {
  const [params, setParams] = useSearchParams();
  const selected = selectedVm(params.toString());
  const [name, setName] = useState('');
  const [os, setOs] = useState('');
  const [environment, setEnvironment] = useState('');
  const [archive, setArchive] = useState('false');
  const [create, setCreate] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Server>();
  const admin = useAdmin();
  const s = useStyles2(getStyles);
  const list = useCursor({ name, os, environment, archive }, api.servers, !selected);
  const select = (server: Server) => setParams({ server: server.id });
  const fleet = fleetHref();
  if (selected) {
    return (
      <ServerDetail
        key={selected}
        id={selected}
        onChanged={list.retry}
        onDeleted={() => {
          setParams({});
          list.retry();
        }}
      />
    );
  }
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <h1>Máy chủ</h1>
          <p>Quản lý danh sách máy chủ và trạng thái kết nối giám sát. Chọn một máy chủ để xem chi tiết hoặc cài đặt tác nhân.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          {fleet && <LinkButton variant="secondary" href={fleet}>Bảng điều khiển tổng quan</LinkButton>}
          {admin && (
            <Button variant="secondary" icon="cog" onClick={() => setSettingsOpen(true)}>
              Cài đặt
            </Button>
          )}
        </div>
      </div>
      {params.has('server') && (
        <Alert severity="error" title="Chọn máy chủ chưa hợp lệ">
          Vui lòng chọn một máy chủ từ danh sách.
        </Alert>
      )}
      <div className={s.row}>
        <Field label="Tên máy chủ">
          <Input
            aria-label="Tên máy chủ"
            placeholder="Tìm theo tiền tố tên…"
            value={name}
            maxLength={128}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </Field>
        <Choice label="Hệ điều hành" value={os} options={osOptions} onChange={setOs} />
        <Field label="Môi trường">
          <Input
            aria-label="Môi trường"
            placeholder="vd: production, lab"
            value={environment}
            maxLength={64}
            onChange={(e) => setEnvironment(e.currentTarget.value)}
          />
        </Field>
        <Choice
          label="Trạng thái lưu trữ"
          value={archive}
          options={[
            { label: 'Đang hoạt động', value: 'false' },
            { label: 'Đã lưu trữ', value: 'true' },
            { label: 'Tất cả', value: '' },
          ]}
          onChange={setArchive}
        />
        <Button variant="secondary" onClick={list.retry} disabled={list.loading}>
          Làm mới
        </Button>
        {admin && <Button onClick={() => setCreate(true)}>Thêm máy chủ</Button>}
      </div>
      <LoadState {...list} empty={list.data?.items.length === 0}>
        <Table
          caption="Danh sách máy chủ được giám sát — trạng thái kết nối, sức khỏe và đồng bộ cảnh báo"
          headings={['Tên máy chủ', 'Mã máy chủ', 'HĐH / Môi trường', 'Cài đặt / Sức khỏe / Cảnh báo', 'Lưu trữ', 'Thao tác']}
        >
          {list.data?.items.map((server) => (
            <tr key={server.id}>
              <td>
                <strong>{server.name}</strong>
              </td>
              <td>
                <span className={s.monoChip}>{server.id}</span>
              </td>
              <td>
                {server.os} / {server.environment}
              </td>
              <td>
                <OnboardingStatus progress={server.onboarding} compact />
              </td>
              <td>{server.archived_at ? 'Có' : 'Không'}</td>
              <td>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <Button variant="secondary" size="sm" onClick={() => select(server)}>
                    Xem chi tiết
                  </Button>
                  {admin && (
                    <Button variant="destructive" size="sm" onClick={() => setDeleteTarget(server)}>
                      Xóa
                    </Button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </Table>
      </LoadState>
      <Pager {...list} nextCursor={list.data?.next_cursor} />
      {create && admin && (
        <ServerForm
          onClose={() => setCreate(false)}
          onSaved={(server) => {
            list.retry();
            select(server);
          }}
        />
      )}
      {settingsOpen && admin && <AiopsSettingsModal onClose={() => setSettingsOpen(false)} />}
      {deleteTarget && admin && (
        <Confirm
          title={`Xóa vĩnh viễn máy chủ "${deleteTarget.name}"?`}
          warning="Thao tác này sẽ xóa vĩnh viễn máy chủ khỏi danh sách quản lý và lịch sử cài đặt, đồng thời ngắt kết nối tác nhân từ xa nếu còn hoạt động. Nhật ký kiểm tra vẫn được giữ lại. Không thể hoàn tác."
          operation={() => api.deleteServer(deleteTarget.id)}
          onDone={list.retry}
          onClose={() => setDeleteTarget(undefined)}
        />
      )}
    </>
  );
}
