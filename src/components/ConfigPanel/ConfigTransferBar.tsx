import React, { useMemo, useRef, useState } from 'react';
import { Button, Modal, Typography, Progress } from '@douyinfe/semi-ui';
import { IconDownload, IconUpload, IconCaretdown, IconCaretup } from '@douyinfe/semi-icons';
import { CONFIG_VERSION, CustomerApiConfig, FormPluginConfig, PluginData } from '../../types';
import {
  measureConfigSize,
  analyzeConfigSize,
  serializeConfig,
  ADDON_CONFIG_LIMIT,
} from '../../services/configSize';
import {
  buildExportPayload,
  buildExportFileName,
  parseImportPayload,
  summarizeImport,
} from '../../utils/configTransfer';
import { toast } from '../../utils/toast';

interface Props {
  /**
   * 当前正在编辑的那份表单（草稿，可能尚未保存）。
   * 🔴 允许为空：dashboard 首次 Create 态下还没有任何已保存表单，
   *   此时 ConfigTransferBar 仍要展示（体积为 0、导入按钮可用）。
   */
  draftForm: FormPluginConfig | null | undefined;
  /** 页面上的全部表单（用于按「整份配置」估算体积） */
  allForms: FormPluginConfig[];
  /**
   * ★ 表单级「客户档案录入接口」注册表（2026-12-07 补入）。
   *
   * 🔴 为什么必须传：本组件负责「整份配置」的体积估算与导出，而保存是**全量覆盖**，
   *   `customerApis` 是这份 payload 的顶层成员之一（接口地址/请求头/判重契约可能上千字节）。
   *   不纳入 → 体积条**低估**（用户看到 8KB 却保存报超限）、导出文件**缺接口**
   *   （拿到别的部署里导入后所有 customerLookup 字段报「接口不可用」）。
   *   本项目铁律：展示口径必须与判定链路同源。
   */
  customerApis?: CustomerApiConfig[] | null;
  defaultFormId?: string;
  /** 应用模式数据源标记（补入体积估算与导出对象） */
  baseToken?: string;
  /**
   * 导入落地回调：把解析好的配置交给父级保存。
   * 复用父级既有的保存通路（含体积拦截 + 写入回读自校验），本组件不新建保存路径。
   */
  onImport: (data: PluginData) => Promise<void>;
}

/** 把字节数格式化成「x,xxx B（xx%）」 */
function fmtBytes(n: number): string {
  return `${n.toLocaleString('en-US')} B`;
}

/** 进度条配色：<80% 绿、80~95% 黄、>95% 红 */
function barColor(percent: number): 'success' | 'warning' | 'danger' {
  if (percent >= 95) return 'danger';
  if (percent >= 80) return 'warning';
  return 'success';
}

/**
 * 配置区顶部工具条：**体积实时可视** + **配置导出 / 导入**。
 *
 * 🔴 体积必须与保存判定**同源**（都走 serializeConfig → estimateConfigBytes →
 *   judgeConfigSize），否则会出现「界面显示 8KB、点保存却报超限」这类自相矛盾，
 *   用户会立刻不再相信这个数字。因此这里不自行序列化，而是调用
 *   configSize.measureConfigSize（它内部就是保存用的那条链路）。
 *
 * 🔴 估算的是**整份配置**而不是当前这份表单：保存是「全量覆盖」，
 *   一份 3KB 的表单如果旁边还堆着 3 份，整份早就超限了 —— 只看当前这份会严重低估。
 *   所以这里把「当前草稿」替换进 allForms 再算。
 */
export function ConfigTransferBar({
  draftForm,
  allForms,
  customerApis,
  defaultFormId,
  baseToken,
  onImport,
}: Props) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [importing, setImporting] = useState(false);
  /** 构成分析面板是否展开（默认收起，避免占用配置区纵向空间） */
  const [showBreakdown, setShowBreakdown] = useState(false);

  /**
   * 用于估算与导出的「整份配置」：
   * 把当前正在编辑的草稿合并进去（按 id 替换 / 追加），这样体积随编辑实时变化，
   * 且与「点保存后真正写进去的那份」一致。
   * draftForm 为 null（首次 Create）时只算已保存的表单，不崩溃。
   */
  const wholeConfig: PluginData = useMemo(() => {
    const base = allForms ?? [];
    /**
     * 🔴 `customerApis` 必须并入「整份配置」：测算与导出都按**全量覆盖**的形态来，
     *   漏掉它会让体积低估 + 导出的文件缺接口（详见 Props 上的注释）。
     */
    const apis = customerApis ?? [];
    const withApis = (p: PluginData): PluginData =>
      apis.length > 0 ? { ...p, customerApis: apis } : p;
    if (!draftForm) {
      return withApis({ forms: base, defaultFormId: defaultFormId ?? base[0]?.id });
    }
    const exists = base.some((f) => f.id === draftForm.id);
    const forms = exists
      ? base.map((f) => (f.id === draftForm.id ? draftForm : f))
      : [...base, draftForm];
    return withApis({
      forms,
      defaultFormId: defaultFormId ?? forms[0]?.id,
    });
  }, [allForms, draftForm, defaultFormId, customerApis]);

  const verdict = useMemo(
    () => measureConfigSize(wholeConfig, { baseToken }),
    [wholeConfig, baseToken]
  );

  /**
   * 体积构成分析：超限时告诉用户「该动哪一类」，而不是只报一个总数。
   * 只在面板展开时才计算（对大数据集有多次序列化开销，收起时零成本）。
   * 与 measureConfigSize 同源（都走 serializeConfig → estimateConfigBytes）。
   */
  const breakdown = useMemo(
    () => (showBreakdown ? analyzeConfigSize(wholeConfig, { baseToken }) : null),
    [showBreakdown, wholeConfig, baseToken]
  );

  /** 导出：下载一份与写入宿主形态一致的瘦身配置 */
  const doExport = () => {
    try {
      const thin = serializeConfig(wholeConfig);
      const payload = buildExportPayload(thin, {
        configVersion: CONFIG_VERSION,
        baseToken,
      });
      const text = JSON.stringify(payload, null, 2);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildExportFileName();
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // 交给下一帧再释放，避免部分宿主（iframe 内）下载还没开始就把 URL 撤了
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`已导出配置（${wholeConfig.forms.length} 份表单）`, 'success');
    } catch (e) {
      console.error('[configTransfer] 导出失败:', e);
      toast(`导出失败：${(e as Error)?.message ?? String(e)}`, 'error');
    }
  };

  const doExportClipboard = () => {
    void (async () => {
      try {
        const thin = serializeConfig(wholeConfig);
        const text = JSON.stringify(
          buildExportPayload(thin, { configVersion: CONFIG_VERSION, baseToken })
        );
        if (!navigator.clipboard?.writeText) {
          toast('当前环境不支持复制到剪贴板，请改用「导出文件」', 'warning');
          return;
        }
        await navigator.clipboard.writeText(text);
        toast('配置 JSON 已复制到剪贴板', 'success');
      } catch (e) {
        console.error('[configTransfer] 复制失败:', e);
        toast(`复制失败：${(e as Error)?.message ?? String(e)}`, 'error');
      }
    })();
  };

  const onPickFile = () => fileRef.current?.click();

  const onFileChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 同一文件连续选择两次也要能触发 change
    e.target.value = '';
    if (!file) return;
    void (async () => {
      setImporting(true);
      try {
        const text = await file.text();
        const result = parseImportPayload(text, { tableIdsInBase: null });
        if (result.error || !result.config) {
          Modal.error({
            title: '导入失败',
            content: result.error ?? '文件内容无法解析。',
          });
          return;
        }
        const imported = result.config;
        const summary = summarizeImport(imported, { forms: allForms }, result.meta);
        const lines: React.ReactNode[] = [
          `将导入 ${summary.formCount} 份表单、${summary.fieldCount} 个字段` +
            (summary.subTableCount ? `、${summary.subTableCount} 个子表` : ''),
          <span key="overwrite">
            当前页面已有 {summary.replacedFormCount} 份表单，导入后将
            <b>整份覆盖</b>（已有表单会被替换）。
          </span>,
        ];
        if (summary.exportedAt) {
          lines.push(`文件导出于：${new Date(summary.exportedAt).toLocaleString()}`);
        }
        if (result.warnings.length) {
          lines.push('', '注意：', ...result.warnings.map((w) => `· ${w}`));
        }
        Modal.confirm({
          title: '确认导入配置？',
          content: (
            <div style={{ lineHeight: 1.8, fontSize: 13 }}>
              {lines.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          ),
          okText: '确认导入',
          cancelText: '取消',
          onOk: async () => {
            try {
              await onImport(imported);
              toast('配置已导入并保存', 'success');
            } catch (err) {
              // 父级保存通路已带完整错误信息（含体积超限 / 写入未生效），这里如实转述
              toast(`导入后保存失败：${(err as Error)?.message ?? String(err)}`, 'error');
              throw err; // 让 Modal 保持打开，用户能看到提示
            }
          },
        });
      } catch (err) {
        console.error('[configTransfer] 导入读取失败:', err);
        Modal.error({
          title: '导入失败',
          content: `读取文件失败：${(err as Error)?.message ?? String(err)}`,
        });
      } finally {
        setImporting(false);
      }
    })();
  };

  const percent = verdict.percent;
  const color = barColor(percent);

  return (
    <div className={`cfg-xbar ${verdict.over ? 'is-over' : verdict.near ? 'is-near' : ''}`}>
      <div className="cfg-xbar-size">
        <span className="cfg-xbar-label">配置体积</span>
        <span className={`cfg-xbar-num c-${color}`}>
          {fmtBytes(verdict.bytes)} / {fmtBytes(ADDON_CONFIG_LIMIT)}
        </span>
        <span className={`cfg-xbar-pct c-${color}`}>{percent}%</span>
      </div>
      <Progress
        percent={Math.min(100, percent)}
        stroke={color === 'danger' ? '#f5222d' : color === 'warning' ? '#faad14' : '#00b42a'}
        showText={false}
        size="small"
        style={{ margin: '4px 0 6px' }}
      />
      <div className="cfg-xbar-actions">
        <Button size="small" theme="borderless" icon={<IconDownload />} onClick={doExport}>
          导出文件
        </Button>
        <Button size="small" theme="borderless" onClick={doExportClipboard}>
          复制 JSON
        </Button>
        <Button
          size="small"
          theme="borderless"
          icon={<IconUpload />}
          loading={importing}
          onClick={onPickFile}
        >
          导入配置
        </Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        style={{ display: 'none' }}
        onChange={onFileChosen}
      />
      {verdict.over ? (
        <div className="cfg-xbar-hint c-danger">
          已超过飞书 10 KB 硬上限，<b>保存会被宿主拒绝</b>。请减少表单份数 / 子表 / 条件规则，或精简手填文案。
        </div>
      ) : verdict.near ? (
        <div className="cfg-xbar-hint c-warning">
          已接近上限，再增加子表或规则很可能超限。
        </div>
      ) : (
        <div className="cfg-xbar-hint c-tertiary">
          这是<b>整份配置</b>（共 {wholeConfig.forms.length} 份表单）写入飞书后的实际占用。
        </div>
      )}
      <div className="cfg-xbar-breakdown-toggle">
        <Button
          size="small"
          theme="borderless"
          icon={showBreakdown ? <IconCaretup /> : <IconCaretdown />}
          onClick={() => setShowBreakdown((v) => !v)}
        >
          {showBreakdown ? '收起构成分析' : '构成分析'}
        </Button>
      </div>
      {showBreakdown && breakdown ? (
        <div className="cfg-xbar-breakdown">
          {breakdown.items.length === 0 ? (
            <div className="cfg-xbar-bd-row c-tertiary">还没有可分析的配置内容。</div>
          ) : (
            breakdown.items.map((it) => (
              <div key={it.key} className="cfg-xbar-bd-row">
                <span className="cfg-xbar-bd-name">
                  {it.label}
                  {it.count > 0 ? `（${it.count} ${it.unit}）` : ''}
                </span>
                <span className="cfg-xbar-bd-bar">
                  <span
                    className={`cfg-xbar-bd-fill ${it.textLike ? 'is-text' : ''}`}
                    style={{ width: `${Math.min(100, Math.round((it.bytes / Math.max(1, breakdown.total)) * 100))}%` }}
                  />
                </span>
                <span className="cfg-xbar-bd-bytes">{it.bytes.toLocaleString('en-US')} B</span>
              </div>
            ))
          )}
          <Typography.Text
            type="tertiary"
            size="small"
            style={{ display: 'block', marginTop: 6, fontSize: 11, lineHeight: 1.6 }}
          >
            按「最值得先动」排序。各项之和可能大于总量（同一段字节会被多处归因），
            看<b>相对大小</b>即可：占比最高的一项就是减重的首选。
            手填文案（区块名 / 占位提示 / 只读提示）可直接精简，不动结构。
          </Typography.Text>
        </div>
      ) : null}
      <Typography.Text
        type="tertiary"
        size="small"
        style={{ display: 'block', marginTop: 4, fontSize: 11, lineHeight: 1.6 }}
      >
        导出的是「瘦身形态」（不含可从表格重取的字段名/选项），导入时自动补齐。
      </Typography.Text>
    </div>
  );
}
