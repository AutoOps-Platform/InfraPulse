import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';

export const getStyles = (t: GrafanaTheme2) => ({
  root: css`
    padding-bottom: ${t.spacing(4)};
    min-width: 0;
  `,
  fullViewport: css`
    height: calc(100dvh - 56px);
    max-height: 100%;
    padding: ${t.spacing(1.5, 2)};
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
  `,
  row: css`
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: ${t.spacing(1.5)};
    margin: ${t.spacing(2)} 0;
    > * {
      min-width: 0;
    }
  `,
  card: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(2.5)};
    min-width: 0;
    overflow-wrap: anywhere;
  `,
  detailShell: css`
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(2.5)};
    max-width: 1240px;
    min-width: 0;
  `,
  topBar: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
  `,
  actionGroup: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(1)};
  `,
  heroHeader: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
    margin-bottom: ${t.spacing(2)};
    padding-bottom: ${t.spacing(2)};
    border-bottom: 1px solid ${t.colors.border.weak};
  `,
  heroTitleWrap: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(1.25)};
    h1 {
      margin: 0;
      font-size: 24px;
      line-height: 1.25;
      font-weight: ${t.typography.fontWeightMedium};
    }
  `,
  metaStrip: css`
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${t.spacing(2)};
    @media (max-width: 960px) {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    @media (max-width: 560px) {
      grid-template-columns: 1fr;
    }
  `,
  metaCell: css`
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  `,
  metaLabel: css`
    font-size: 12px;
    color: ${t.colors.text.secondary};
  `,
  metaValue: css`
    font-size: 14px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    overflow-wrap: anywhere;
  `,
  statusStrip: css`
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: ${t.spacing(2)};
    @media (max-width: 960px) {
      grid-template-columns: 1fr;
    }
  `,
  statusCard: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(2)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1)};
    min-width: 0;
  `,
  statusCardHead: css`
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1)};
    font-size: 13px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.secondary};
  `,
  statusCardMain: css`
    font-size: 15px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
  `,
  statusCardSub: css`
    font-size: 12px;
    color: ${t.colors.text.secondary};
    line-height: 1.5;
  `,
  twoColGrid: css`
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${t.spacing(2)};
    @media (max-width: 960px) {
      grid-template-columns: 1fr;
    }
  `,
  panelCard: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(2, 2.5)};
    min-width: 0;
    overflow-wrap: anywhere;
  `,
  panelTitle: css`
    font-size: 14px;
    font-weight: ${t.typography.fontWeightMedium};
    color: ${t.colors.text.primary};
    margin: 0 0 ${t.spacing(1.5)} 0;
    padding-bottom: ${t.spacing(1)};
    border-bottom: 1px solid ${t.colors.border.weak};
  `,
  sectionBar: css`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${t.spacing(1.5)};
    h2 {
      margin: 0;
      font-size: 18px;
      font-weight: ${t.typography.fontWeightMedium};
    }
  `,
  mutedText: css`
    font-size: 12px;
    color: ${t.colors.text.secondary};
    margin: 0;
    line-height: 1.5;
  `,
  kvList: css`
    display: flex;
    flex-direction: column;
    margin: 0;
  `,
  kvRow: css`
    display: grid;
    grid-template-columns: minmax(145px, 180px) minmax(0, 1fr);
    gap: ${t.spacing(1.5)};
    align-items: baseline;
    padding: ${t.spacing(1, 0)};
    border-bottom: 1px solid ${t.colors.border.weak};
    font-size: 13px;
    &:last-child {
      border-bottom: none;
      padding-bottom: 0;
    }
    &:first-child {
      padding-top: 0;
    }
    @media (max-width: 560px) {
      grid-template-columns: 1fr;
      gap: 2px;
    }
  `,
  kvKey: css`
    color: ${t.colors.text.secondary};
  `,
  kvVal: css`
    color: ${t.colors.text.primary};
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${t.spacing(0.75)};
    min-width: 0;
    overflow-wrap: anywhere;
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
    max-width: 100%;
    overflow-wrap: anywhere;
  `,
  accordion: css`
    background: ${t.colors.background.secondary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: ${t.spacing(1.5, 2)};
    summary {
      cursor: pointer;
      font-size: 14px;
      font-weight: ${t.typography.fontWeightMedium};
      color: ${t.colors.text.primary};
      user-select: none;
    }
    &[open] summary {
      margin-bottom: ${t.spacing(1.5)};
      padding-bottom: ${t.spacing(1)};
      border-bottom: 1px solid ${t.colors.border.weak};
    }
  `,
  table: css`
    overflow-x: auto;
    margin: ${t.spacing(2)} 0;
    table {
      border-collapse: collapse;
      width: 100%;
    }
    th,
    td {
      text-align: left;
      vertical-align: middle;
      padding: ${t.spacing(1.5)};
      border-bottom: 1px solid ${t.colors.border.weak};
    }
    th {
      color: ${t.colors.text.secondary};
    }
    caption {
      text-align: left;
      padding: ${t.spacing(1)} 0;
    }
  `,
  code: css`
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    padding: ${t.spacing(1.5, 2)};
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    max-height: 400px;
    overflow: auto;
    margin: ${t.spacing(1)} 0;
  `,
  form: css`
    max-width: 760px;
    display: grid;
    gap: ${t.spacing(1)};
  `,
});
