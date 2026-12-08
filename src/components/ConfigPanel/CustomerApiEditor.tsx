import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, Select, Switch, Typography, Modal, Space, Tag } from '@douyinfe/semi-ui';
import { IconPlus, IconDelete, IconCopy } from '@douyinfe/semi-icons';
import { genId, type CustomerApiConfig } from '../../types';
import {
  validateCustomerApi,
  diagnoseLookupResponse,
  classifyLookupError,
  createCustomerApiDraft,
  tianyanchaPreset,
  anycrossTianyanchaPreset,
  anycrossDupLibraryPreset,
  isAnycrossEndpoint,
  writeAuthCredential,
  describeDupContractRisk,
  apiPurposeOf,
  DEFAULT_KEYWORD_PARAM,
  DEFAULT_TIMEOUT_MS,
  type CustomerApiLike,
  type LookupDiagnosis,
  type LookupErrorInfo,
} from '../../utils/customerLookup';
import { testCustomerApi, testCustomerDup } from '../../services/customerApi';

interface Props {
  /** 当前注册表（表单级） */
  value: CustomerApiConfig[];
  onChange: (next: CustomerApiConfig[]) => void;
}

/** 键值对行编辑（用于固定参数与请求头） */
function PairEditor({
  label,
  hint,
  pairs,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
}: {
  label: string;
  hint?: string;
  pairs: { key: string; value: string }[];
  onChange: (next: { key: string; value: string }[]) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
}) {
  const update = (i: number, patch: Partial<{ key: string; value: string }>) =>
    onChange(pairs.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  return (
    <div style={{ marginBottom: 10 }}>
      <div className="optionref-label">{label}</div>
      {hint && (
        <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 4 }}>
          {hint}
        </Typography.Text>
      )}
      {pairs.map((p, i) => (
        /* 🔴 窄面板下「参数名 / 参数值 / 删除」三件套同样会互相挤压：
           flex 项默认 min-width:auto，长占位符文本会拒绝收缩 → 参数名被压到几十像素。
           改为 flexWrap + flexBasis + minWidth:0，挤不下时删除按钮自然换行。 */
        <div key={i} style={{ display: 'flex', gap: 6, marginBottom: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <Input
            style={{ flex: '1 1 120px', minWidth: 0 }}
            size="small"
            value={p.key}
            placeholder={keyPlaceholder}
            onChange={(v: string) => update(i, { key: v })}
          />
          <Input
            style={{ flex: '2 1 160px', minWidth: 0 }}
            size="small"
            value={p.value}
            placeholder={valuePlaceholder}
            onChange={(v: string) => update(i, { value: v })}
          />
          <Button
            size="small"
            theme="borderless"
            type="danger"
            icon={<IconDelete />}
            style={{ flex: '0 0 auto' }}
            onClick={() => onChange(pairs.filter((_, idx) => idx !== i))}
          />
        </div>
      ))}
      <Button
        size="small"
        theme="borderless"
        icon={<IconPlus />}
        onClick={() => onChange([...pairs, { key: '', value: '' }])}
      >
        添加一行
      </Button>
    </div>
  );
}

/**
 * ★ 判重契约编辑器 —— **只出现在「② 客户档案库判重接口」那一块**（2026-12-08 收紧）。
 *
 * 需求背景（用户原话）：「判断客户重复的接口会返回 IsNULL 这个字段，
 *   如果返回重复，请弹出提示框『此客户已存在』，如果返回不重复则校验通过，可以写入。」
 *
 * 🔴🔴 2026-12-08 起本组件**不再出现在搜索接口上**：
 *   用户原话：「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，把该显示去除。」
 *   搜索接口只负责「把关键字变成候选公司名」，卡片上不再有任何判重字样。
 *   判重契约只长在「客户档案库判重接口」那张卡片上（由 `ApiCard` 按 `purpose === 'dup'` 渲染）。
 *
 * 🔴 为什么必须有「测试判重」按钮，而不是让用户填完就走：
 *   `IsNULL` 的**取值方向**（为真=重复？还是为假=重复？）光看文档看不出来。
 *   这两个方向判反的代价完全不对称 —— 一个会**放行全部重复**（脏数据静默入库），
 *   一个会**拦住全部新客户**（业务当天停摆）。所以不能靠猜，必须让真实响应说话：
 *   点一下「测试判重」，把原始结论值和本插件据此得出的结论**同时**展示出来，
 *   用户一眼就能确认「这个方向对不对」。方向反了就切一下开关。
 */
function DupContractEditor({
  api,
  onChange,
}: {
  api: CustomerApiConfig;
  onChange: (patch: Partial<CustomerApiConfig>) => void;
}) {
  const dc = api.dupCheck;
  const enabled = dc?.enabled === true;
  const [testValue, setTestValue] = useState('');
  const [testing, setTesting] = useState(false);
  const [out, setOut] = useState<Awaited<ReturnType<typeof testCustomerDup>> | null>(null);
  /** 原始响应是否展开（独立 state：不借 rawPayload 的值当开关，避免把数据改坏） */
  const [rawOpen, setRawOpen] = useState(false);

  /** 契约自检：残缺时如实提示（开启后提交会被拦，必须当场说清） */
  const risk = describeDupContractRisk(dc);

  const patchDup = (patch: {
    enabled?: boolean;
    resultPath?: string;
    duplicateWhen?: 'truthy' | 'falsy' | undefined;
    message?: string;
  }) => {
    onChange({
      dupCheck: {
        enabled: dc?.enabled === true,
        resultPath: dc?.resultPath ?? '',
        duplicateWhen: dc?.duplicateWhen,
        message: dc?.message ?? '',
        ...patch,
      },
    });
    setOut(null); // 配置一变，上一次测试结论就作废（避免「看着通过其实改了配置」）
  };

  const runTest = async () => {
    const v = testValue.trim();
    if (!v) return;
    setTesting(true);
    setOut(null);
    try {
      setOut(await testCustomerDup(api as CustomerApiLike, v));
    } catch (e) {
      setOut({
        verdict: 'unknown',
        message: '',
        reason: (e as Error)?.message ?? String(e),
        elapsedMs: 0,
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      style={{
        border: '1px solid #e5e6eb',
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 10,
        background: enabled ? '#f5f9ff' : '#fafbfc',
      }}
    >
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <Switch size="small" checked={enabled} onChange={(v: boolean) => patchDup({ enabled: v })} />
        <Typography.Text strong size="small">
          启用「客户是否已存在」判重
        </Typography.Text>
        <Typography.Text type="tertiary" size="small">
          （本接口不取候选，只取「重复与否」的结论）
        </Typography.Text>
      </label>

      <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 8 }}>
        本接口接收待判定的客户名，返回「重复 / 不重复」的结论。
        <br />
        <b>必须与上面的企业搜索接口分开</b>：企业搜索答的是「国家企业库里有没有这家公司」，
        本接口答的是「<b>我们自己档案库里有没有这个客户</b>」。
        拿企业搜索的结果判重，会让每个真实存在的公司都被判成「已存在」→ 拦住全部新客户。
      </Typography.Text>

      {enabled && (
        <>
          {/* 🔴 窄面板可换行：路径输入框 flexBasis 220、方向选择器 flexBasis 200，
              挤不下时自动各占一行（方向选择器的选项文案很长，不可收缩）。 */}
          <div style={{ display: 'flex', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <div className="optionref-label">判重结论字段路径</div>
              <Input
                size="small"
                value={dc?.resultPath ?? ''}
                placeholder="如 IsNULL / result.IsNULL / data.isExist"
                onChange={(v: string) => patchDup({ resultPath: v })}
              />
            </div>
            <div style={{ flex: '1 1 200px', minWidth: 0 }}>
              <div className="optionref-label">哪种取值代表「已存在」</div>
              <Select
                style={{ width: '100%' }}
                size="small"
                value={dc?.duplicateWhen}
                placeholder="请选择（必须选，否则无法判定）"
                onChange={(v) => patchDup({ duplicateWhen: v as 'truthy' | 'falsy' })}
                optionList={[
                  { value: 'truthy', label: '为「真」时已存在（true / 1 / 是）' },
                  { value: 'falsy', label: '为「假」时已存在（false / 0 / 否）' },
                ]}
              />
            </div>
          </div>

          <div style={{ marginBottom: 8 }}>
            <div className="optionref-label">重复时的提示框文案（可选）</div>
            <Input
              size="small"
              value={dc?.message ?? ''}
              placeholder="缺省「此客户已存在」"
              onChange={(v: string) => patchDup({ message: v })}
            />
          </div>

          {risk && (
            <Typography.Text
              type="warning"
              size="small"
              style={{ display: 'block', marginBottom: 8, lineHeight: 1.7 }}
            >
              ⚠️ {risk}
            </Typography.Text>
          )}

          {/* ——— 测试判重：用真实响应把取值方向钉死 ——— */}
          <div
            style={{
              borderTop: '1px dashed #e5e6eb',
              paddingTop: 8,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <Input
              size="small"
              style={{ width: 200, maxWidth: '100%' }}
              value={testValue}
              placeholder="输入一个已知存在/不存在的客户名"
              onChange={(v: string) => setTestValue(v)}
            />
            <Button
              size="small"
              theme="solid"
              loading={testing}
              disabled={!testValue.trim()}
              onClick={runTest}
            >
              {testing ? '测试中…' : '测试判重'}
            </Button>
            <Typography.Text type="tertiary" size="small" style={{ flex: '1 1 100%', minWidth: 0 }}>
              ⚠️ 判反方向会造成「放行全部重复」或「拦住全部新客户」，务必各测一个存在/不存在的名字确认。
            </Typography.Text>
          </div>

          {out && (
            <div
              style={{
                marginTop: 8,
                padding: '8px 10px',
                border: `1px solid ${out.verdict === 'dup' ? '#fca5a5' : out.verdict === 'clear' ? '#86efac' : '#fdba74'}`,
                background:
                  out.verdict === 'dup' ? '#fef2f2' : out.verdict === 'clear' ? '#f0fdf4' : '#fff7ed',
                borderRadius: 6,
                fontSize: 12,
                lineHeight: 1.8,
                color:
                  out.verdict === 'dup' ? '#991b1b' : out.verdict === 'clear' ? '#166534' : '#9a3412',
              }}
            >
              <div style={{ fontWeight: 600 }}>
                {out.verdict === 'dup'
                  ? '🔴 判定为「已存在（重复）」→ 提交时会被拦下并弹提示框'
                  : out.verdict === 'clear'
                    ? '✅ 判定为「不存在」→ 允许写入'
                    : '⚠️ 无法判定'}
              </div>
              <div style={{ marginTop: 4 }}>
                从响应里按路径取到的结论值：
                <code>{out.raw === undefined ? '(取不到)' : JSON.stringify(out.raw)}</code>
                {' '}（耗时 {out.elapsedMs} ms）
              </div>
              {out.reason && <div style={{ marginTop: 4 }}>说明：{out.reason}</div>}
              {out.rawPayload !== undefined && (
                <div style={{ marginTop: 6 }}>
                  <Button size="small" theme="borderless" onClick={() => setRawOpen((s) => !s)}>
                    {rawOpen ? '收起原始响应' : '查看原始响应'}
                  </Button>
                  {rawOpen && (
                    <pre
                      style={{
                        marginTop: 4,
                        maxHeight: 180,
                        overflow: 'auto',
                        background: '#f7f8fa',
                        padding: 8,
                        borderRadius: 4,
                        fontSize: 11,
                        color: '#333',
                      }}
                    >
                      {JSON.stringify(out.rawPayload, null, 2)}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}

          <Typography.Text
            type="tertiary"
            size="small"
            style={{ display: 'block', marginTop: 8, lineHeight: 1.7 }}
          >
            请求方式与「查询候选」同址同凭证，只把关键字换成待判定的客户名，再读回结论字段。
            判重结果不进查询缓存。
            <br />
            契约不完整（缺路径或没选方向）时，开启该能力的字段提交会被判为「无法校验」而阻止写入 ——
            宁可拦住，也不放行没人核对过的客户记录。
          </Typography.Text>
        </>
      )}
    </div>
  );
}

/**
 * 单个接口的编辑卡片（含「测试连接」）。
 *
 * ★ 按**用途**渲染（2026-12-08）：
 *   - `search`（搜索接口）：显示 结果数据路径 / 企业名称字段名 / 信用代码字段名 + 「测试连接」；
 *     🔴 **不再渲染判重契约**（用户原话：「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，
 *        把该显示去除」）。它只负责「把关键字变成候选公司名」。
 *   - `dup`（判重接口）：只显示 判重契约（结论路径 + 方向 + 提示文案）+ 「测试判重」；
 *     不显示结果路径等候选相关项（它根本不返回候选数组）。
 */
function ApiCard({
  api,
  index,
  onChange,
  onRemove,
  onDuplicate,
  purpose,
}: {
  api: CustomerApiConfig;
  index: number;
  onChange: (patch: Partial<CustomerApiConfig>) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  /** ★ 用途（由所在区块决定；`api.purpose` 的缺省推断已在上层统一处理） */
  purpose: 'search' | 'dup';
}) {
  const [testKeyword, setTestKeyword] = useState('阿里巴巴');
  const [testing, setTesting] = useState(false);
  const [diag, setDiag] = useState<LookupDiagnosis | null>(null);
  const [testErr, setTestErr] = useState<LookupErrorInfo | null>(null);
  const [rawShown, setRawShown] = useState(false);
  const [raw, setRaw] = useState<unknown>(null);

  /** 是否判重接口（决定渲染哪些字段） */
  const isDup = purpose === 'dup';

  const issues = useMemo(() => validateCustomerApi(api), [api]);
  const errors = issues.filter((i) => i.level === 'error');
  const warns = issues.filter((i) => i.level === 'warning');

  /** 关键开关变化时清掉上次的测试结论（避免"看着像通过其实改了配置"） */
  useEffect(() => {
    setDiag(null);
    setTestErr(null);
    setRaw(null);
    setRawShown(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.endpoint, api.method, api.keywordParam, api.resultPath, api.nameField, api.codeField, api.timeoutMs]);

  const runTest = async () => {
    setTesting(true);
    setDiag(null);
    setTestErr(null);
    setRawShown(false);
    try {
      const r = await testCustomerApi(api as CustomerApiLike, testKeyword);
      if (r.error) {
        setTestErr(r.error);
      } else {
        /**
         * ★ 用纯函数 `diagnoseLookupResponse` 解读响应，与请求层共用同一套路径解析。
         *   这样「测试连接」给出的建议与真正填充时走的逻辑**完全同源** ——
         *   不会出现「测试说没问题、实际填不出来」。
         */
        setDiag(
          diagnoseLookupResponse(r.rawPayload, {
            resultPath: api.resultPath,
            nameField: api.nameField,
            codeField: api.codeField,
          })
        );
        setRaw(r.rawPayload);
      }
    } catch (e) {
      setTestErr(classifyLookupError(e, null, { endpoint: api.endpoint }));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      style={{
        border: '1px solid #e5e6eb',
        borderRadius: 8,
        padding: 12,
        marginBottom: 12,
        background: '#fff',
      }}
    >
      {/* 🔴 窄面板（宿主侧边栏约 360px）必须能换行。
          多列硬排 + flex 项默认 `min-width: auto` → 不可收缩的长文本控件（如「填入天眼查预设」
          按钮、Semi Select 的长选项）会独占整行，把相邻输入框压到几十像素宽 ——
          用户反馈「单元格无法正常录入参数」就是这个现象。
          修法：容器允许 flexWrap；每列用 flexBasis 定换行断点；minWidth:0 解除 min-content 下限。
          行内按钮收进一个 flex:0 0 auto 的 Space，作为一个整体换行（而不是散落成单只按钮）。 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <Tag color="blue" type="light" style={{ flex: '0 0 auto' }}>
          接口 {index + 1}
        </Tag>
        <Input
          style={{ flex: '1 1 180px', minWidth: 0 }}
          size="small"
          value={api.name}
          placeholder="接口名称（如「天眼查 · 企业搜索」）"
          onChange={(v: string) => onChange({ name: v })}
        />
        <Space style={{ flex: '0 0 auto' }}>
          <Button size="small" theme="borderless" icon={<IconCopy />} onClick={onDuplicate} title="复制一份（便于配置相似接口）" />
          {/* ——— 搜索接口：两个搜索预设（自建代理 / Anycross） ——— */}
          {!isDup && (
            <>
              <Button
                size="small"
                theme="borderless"
                onClick={() => {
                  const p = tianyanchaPreset();
                  onChange({
                    name: api.name?.trim() ? api.name : p.name,
                    method: p.method,
                    keywordParam: p.keywordParam,
                    resultPath: p.resultPath,
                    nameField: p.nameField,
                    codeField: p.codeField,
                    purpose: p.purpose,
                  });
                }}
                title="自建代理：预置关键字 keyword / 结果路径 result.items / 字段名 name、creditCode（接口地址仍需你自己填）"
              >
                填入天眼查（自建代理）
              </Button>
              {/* 🔴 任何一侧的文案变长都不得把上面的名称输入框压扁（窄面板铁律）：
                  按钮整体收在 flex:0 0 auto 的 Space 里换行，输入框用 flexBasis 定断点。 */}
              <Button
                size="small"
                theme="borderless"
                onClick={() => {
                  const p = anycrossTianyanchaPreset();
                  onChange({
                    name: api.name?.trim() ? api.name : p.name,
                    endpoint: p.endpoint,
                    method: p.method,
                    keywordParam: p.keywordParam,
                    resultPath: p.resultPath,
                    nameField: p.nameField,
                    codeField: p.codeField,
                    // 用途：搜索（这条只出候选，不做判重）
                    purpose: p.purpose,
                    // Anycross 由集成平台托管密钥 → 清空鉴权头，免得带上一个无用甚至有害的 Authorization
                    headers: writeAuthCredential(api.headers, ''),
                    /**
                     * 🔴 搜索预设**不再写回判重契约**（2026-12-07 撤销；2026-12-08 起彻底移出搜索块）。
                     *
                     * 此前这里会写入一份 `error_code` + `falsy` 的契约，语义是
                     * 「天眼查搜不到 ⇒ 重复」—— 那是**错的**：企业库有没有这家公司，
                     * 与**我们自己档案库里有没有这个客户**是两件事。
                     * 用户原话：「天眼查搜索无法『兼做客户是否已存在判重』。」
                     *
                     * ⇒ 这里**不碰** `dupCheck`（既不写也不清）：若这个接口上本来就有
                     *   用户自己配的契约，点预设不该把它抹掉（那是静默改配置）。
                     *   判重契约请在「客户档案库判重接口」那一块里配。
                     */
                  });
                }}
                title="飞书集成平台代理：自动填入工作流回调地址 + CustomerName（只用于搜索，判重请到「判重接口」块配置，无需鉴权）"
              >
                填入天眼查（Anycross）
              </Button>
            </>
          )}
          {/* ——— 判重接口：只此一个预设（客户档案库判重） ——— */}
          {isDup && (
            <Button
              size="small"
              theme="borderless"
              onClick={() => {
                const p = anycrossDupLibraryPreset();
                onChange({
                  name: api.name?.trim() ? api.name : p.name,
                  endpoint: p.endpoint,
                  method: p.method,
                  keywordParam: p.keywordParam,
                  resultPath: p.resultPath,
                  nameField: p.nameField,
                  codeField: p.codeField,
                  // 用途：判重
                  purpose: p.purpose,
                  // Anycross 由集成平台托管密钥 → 清空鉴权头
                  headers: writeAuthCredential(api.headers, ''),
                  // 判重契约一并预置：路径 IsNull + 方向 truthy（实测依据见常量注释）
                  dupCheck: p.dupCheck,
                });
              }}
              title="客户档案库判重工作流：回调地址 + CustomerName + 判重契约（路径 IsNull、方向 truthy，无需鉴权）"
            >
              填入客户档案库判重
            </Button>
          )}
          <Button size="small" theme="borderless" type="danger" icon={<IconDelete />} onClick={onRemove} />
        </Space>
      </div>

      {/* ★ Anycross 端点：地址已由预设自动填好，且该模式下**不要**再填鉴权头 —— 当场说清 */}
      {isAnycrossEndpoint(api.endpoint) && (
        <Typography.Text
          type="tertiary"
          size="small"
          style={{ display: 'block', marginBottom: 8, lineHeight: 1.7 }}
        >
          当前是<b>飞书集成平台（Anycross）</b>代理：地址由工作流生成，<b>无需填鉴权凭证</b>。
          <br />
          ⚠️ 该地址<b>默认不返回跨域响应头</b>，浏览器会直接拦下请求。两条出路：
          <br />
          ① <b>推荐</b>：到集成平台的「<b>同步回调</b>」节点补响应头{' '}
          <code>Access-Control-Allow-Origin</code>（值填 <code>*</code> 或飞书域名），保存后<b>重新发布</b>；
          <br />
          ② <b>临时替代</b>：用自建代理<b>中转</b> —— 在 <code>proxy.config.json</code> 里填{' '}
          <code>{'{"upstream":"<本回调地址>","upstreamKeywordParam":"CustomerName","injectUpstreamAuth":false}'}</code>
          ，本字段改填代理地址（<code>http://localhost:8899/api/company</code>）。
        </Typography.Text>
      )}

      <div style={{ marginBottom: 10 }}>
        <div className="optionref-label">接口地址（自建代理或集成平台回调地址）</div>
        <Input
          value={api.endpoint}
          placeholder="https://your-proxy.example.com/api/company/search"
          onChange={(v: string) => onChange({ endpoint: v })}
        />
      </div>

      {/* 🔴 同上：窄面板下三列硬排会把「关键字参数名」压成竖排的一两个字。
          改为允许换行：请求方法 / 关键字参数名各占半行，超时独占一行（其标签「超时（毫秒）」也偏长）。 */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 160px', minWidth: 0 }}>
          <div className="optionref-label">请求方法</div>
          <Select
            style={{ width: '100%' }}
            size="small"
            value={api.method ?? 'GET'}
            onChange={(v) => onChange({ method: v as 'GET' | 'POST' })}
            optionList={[
              { value: 'GET', label: 'GET（参数拼在地址上）' },
              { value: 'POST', label: 'POST（参数放在 JSON 请求体）' },
            ]}
          />
        </div>
        <div style={{ flex: '1 1 160px', minWidth: 0 }}>
          <div className="optionref-label">关键字参数名</div>
          <Input
            size="small"
            value={api.keywordParam ?? ''}
            placeholder={DEFAULT_KEYWORD_PARAM}
            onChange={(v: string) => onChange({ keywordParam: v })}
          />
        </div>
        <div style={{ flex: '1 1 160px', minWidth: 0 }}>
          <div className="optionref-label">超时（毫秒）</div>
          <Input
            size="small"
            value={String(api.timeoutMs ?? '')}
            placeholder={String(DEFAULT_TIMEOUT_MS)}
            onChange={(v: string) => {
              const n = Number(v.replace(/[^\d]/g, ''));
              onChange({ timeoutMs: Number.isFinite(n) && n > 0 ? n : undefined });
            }}
          />
        </div>
      </div>

      <PairEditor
        label="固定参数（每次请求都会带上）"
        hint="例如 pageSize=10、scope=1。GET 会拼到地址上，POST 会放进请求体。"
        pairs={api.extraParams ?? []}
        onChange={(next) => onChange({ extraParams: next })}
        keyPlaceholder="参数名"
        valuePlaceholder="参数值"
      />

      <PairEditor
        label="请求头"
        hint="如 Authorization: Bearer <凭证>。代理自持企业库密钥时，这里填给代理签发的受限 token（更安全）。⚠️ 写在插件配置里的值，能看到配置的人都能读到。"
        pairs={api.headers ?? []}
        onChange={(next) => onChange({ headers: next })}
        keyPlaceholder="请求头名称"
        valuePlaceholder="请求头值"
      />

      {/* 🔴 三列硬排同样会在窄面板下挤压，改为可换行（每列 flexBasis 160 起，窄屏自动堆叠）。
          ★ 仅**搜索接口**需要这三项：判重接口不返回候选数组，填了也没用（它读的是判重结论字段）。 */}
      {!isDup && (
        <div style={{ display: 'flex', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 160px', minWidth: 0 }}>
            <div className="optionref-label">结果数据路径</div>
            <Input
              size="small"
              value={api.resultPath ?? ''}
              placeholder="如 result.items（留空 = 响应根就是数组）"
              onChange={(v: string) => onChange({ resultPath: v })}
            />
          </div>
          <div style={{ flex: '1 1 160px', minWidth: 0 }}>
            <div className="optionref-label">企业名称字段名</div>
            <Input
              size="small"
              value={api.nameField ?? ''}
              placeholder="缺省 name"
              onChange={(v: string) => onChange({ nameField: v })}
            />
          </div>
          <div style={{ flex: '1 1 160px', minWidth: 0 }}>
            <div className="optionref-label">信用代码字段名（可选）</div>
            <Input
              size="small"
              value={api.codeField ?? ''}
              placeholder="如 creditCode"
              onChange={(v: string) => onChange({ codeField: v })}
            />
          </div>
        </div>
      )}

      {/* ——— 判重契约：**仅判重接口**显示（2026-12-08） ———
          🔴 用户原话：「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，把该显示去除。」
             搜索接口在这一块**不再出现任何判重字样** —— 它只把关键字变成候选公司名。
             判重契约只长在「客户档案库判重接口」那张卡片上。 */}
      {isDup && <DupContractEditor api={api} onChange={onChange} />}

      {errors.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          {errors.map((i, k) => (
            <Typography.Text key={k} type="danger" size="small" style={{ display: 'block' }}>
              ✗ {i.message}
            </Typography.Text>
          ))}
        </div>
      )}
      {warns.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          {warns.map((i, k) => (
            <Typography.Text key={k} type="warning" size="small" style={{ display: 'block' }}>
              ⓘ {i.message}
            </Typography.Text>
          ))}
        </div>
      )}

      {/* ——— 测试连接（**仅搜索接口**） ———
          🔴 判重接口不走到这里：它的「测试」是「测试判重」（在 DupContractEditor 里），
             而这里的诊断逻辑是**解析候选数组**的 —— 判重响应体是 `{"IsNull":"不重复"}`、
             没有候选数组，拿它去诊断必然报「解析不出候选」，属于**误导性错误**。
             故判重接口用 `!isDup` 从源头挡住。 */}
      {!isDup && (
        <>
          <div
            style={{
              borderTop: '1px dashed #e5e6eb',
              paddingTop: 10,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <Input
              size="small"
              style={{ width: 180, maxWidth: '100%' }}
              value={testKeyword}
              placeholder="测试用的公司关键字"
              onChange={(v: string) => setTestKeyword(v)}
            />
            <Button
              size="small"
              theme="solid"
              loading={testing}
              disabled={errors.length > 0}
              onClick={runTest}
            >
              {testing ? '测试中…' : '测试连接'}
            </Button>
            {errors.length > 0 && (
              <Typography.Text type="tertiary" size="small">
                请先修正上面的错误
              </Typography.Text>
            )}
          </div>

      {/* 测试：请求层失败（网络/CORS/超时/HTTP） */}
      {testErr && (
        <div
          style={{
            marginTop: 8,
            padding: '8px 10px',
            border: '1px solid #fdba74',
            background: '#fff7ed',
            borderRadius: 6,
            fontSize: 12,
            lineHeight: 1.7,
            color: '#9a3412',
          }}
        >
          <div>⚠️ {testErr.title}</div>
          {testErr.action && <div style={{ marginTop: 2 }}>{testErr.action}</div>}
        </div>
      )}

      {/* 测试：拿到响应但业务/结构有问题 */}
      {diag && (
        <div
          style={{
            marginTop: 8,
            padding: '8px 10px',
            border: `1px solid ${diag.ok && diag.candidates.length > 0 ? '#86efac' : '#fdba74'}`,
            background: diag.ok && diag.candidates.length > 0 ? '#f0fdf4' : '#fff7ed',
            borderRadius: 6,
            fontSize: 12,
            lineHeight: 1.7,
            color: diag.ok && diag.candidates.length > 0 ? '#166534' : '#9a3412',
          }}
        >
          <div style={{ fontWeight: 600 }}>
            {diag.ok && diag.candidates.length > 0 ? '✅ ' : '⚠️ '}
            {diag.message}
          </div>
          {diag.candidates.length > 0 && (
            <div style={{ marginTop: 6 }}>
              解析出的候选（前 5 个）：
              <div style={{ marginTop: 4 }}>
                {diag.candidates.slice(0, 5).map((c) => (
                  <Tag key={c.name} type="light" style={{ marginRight: 6, marginBottom: 4 }}>
                    {c.name}
                    {c.code ? `（${c.code}）` : ''}
                  </Tag>
                ))}
              </div>
            </div>
          )}
          {diag.pathDetected && (
            <div style={{ marginTop: 6, fontWeight: 600 }}>
              建议把「结果数据路径」改为：<code>{diag.containerPath}</code>
            </div>
          )}
          {raw !== null && (
            <div style={{ marginTop: 6 }}>
              <Button size="small" theme="borderless" onClick={() => setRawShown((s) => !s)}>
                {rawShown ? '收起原始响应' : '查看原始响应'}
              </Button>
              {rawShown && (
                <pre
                  style={{
                    marginTop: 4,
                    maxHeight: 200,
                    overflow: 'auto',
                    background: '#f7f8fa',
                    padding: 8,
                    borderRadius: 4,
                    fontSize: 11,
                    color: '#333',
                  }}
                >
                  {JSON.stringify(raw, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
        </>
      )}
    </div>
  );
}

/**
 * 新建一条接口的缺省值。
 *
 * 🔴 委托给 `createCustomerApiDraft`（纯逻辑层，唯一来源）：
 *   字段配置弹窗里也能新建接口，若两处各写一份缺省值，迟早漂移 ——
 *   典型后果是「从字段弹窗新建的接口，在注册表里显示成另一副样子」。
 *
 * ★ 用途由调用方传入（2026-12-08）：搜索块的新增按钮建搜索接口、判重块建判重接口。
 */
function newApi(purpose: 'search' | 'dup'): CustomerApiConfig {
  return createCustomerApiDraft(genId(), purpose) as CustomerApiConfig;
}

/**
 * 「客户档案录入接口」注册表（**表单级**）。
 *
 * 🔴 为什么接口定义放表单级而不是字段级：
 *   一个表单里常有多个客户名称字段（主表「客户名称」、子表「最终用户」…），
 *   若每个字段各存一份 endpoint + headers，光地址就吃掉几百字节，而 customConfig
 *   只有 10240 B。故做成「一张注册表 + 字段按 id 引用」。
 *
 * ★★ 按**用途拆两块**（2026-12-08，用户明确要求）：
 *   用户原话：「开启『客户档案录入』功能后，首先配置天眼查检索，其次可以选择配置
 *   是否开启唯一性校验，还是客户档案库查重功能。」「两个接口的功能区分要清晰。」
 *   ⇒ 面板从上到下就是配置流程本身：
 *     ① 搜索接口（天眼查 · 只出候选）—— 必配，负责把关键字变成规范公司全称；
 *     ② 客户档案库判重接口（只判重复）—— 可选，负责查我们自己的档案库里有没有这个客户。
 *
 *   🔴 两块**各自独立**，不再共用一张「既当搜索又当判重」的卡片 ——
 *     那正是用户抱怨的「配置流程不清晰」的根源：一张卡片上挂着判重开关，
 *     连天眼查搜索那条都长着，用户根本不知道该配哪张、两个接口到底什么关系。
 *
 *   ⚠️ 底层的 `value` 仍是**一个数组**（数据模型不变，零破坏）：只是按
 *     `apiPurposeOf(api)` 分成两组渲染。删除/更新用**原始索引**回写，
 *     避免「在筛选后的子列表里按下标删，结果删掉了另一组的卡片」。
 *
 * 🔴 「测试连接」按钮是本地联调的关键：用户改完代理地址后，
 *   不点这个按钮就只能靠「去填一次表单」来验证，代价太高、反馈也模糊。
 *   测试走 `testCustomerApi`（**绕开缓存**，保证打到真实接口），
 *   并在失败时按 CORS / CSP / 超时 / HTTP / 业务码分类给出**互斥的排查动作**。
 */
export function CustomerApiEditor({ value, onChange }: Props) {
  const list = Array.isArray(value) ? value : [];

  const updateAt = (i: number, patch: Partial<CustomerApiConfig>) =>
    onChange(list.map((a, idx) => (idx === i ? { ...a, ...patch } : a)));

  /**
   * 按用途分组，但**保留原始索引**（`{ api, i }`）——
   * 回写（改 / 删 / 复制）一律用 `i` 操作完整的 `list`，不用子列表的下标。
   * 🔴 这是本组件最容易被写错的地方：若用 `searchList.map((api, j) => ...)` 的下标 `j`
   *   去删，删掉的其实是 `list[j]` —— 而 `list` 里搜索接口与判重接口是混排的，
   *   结果就是「点 A 卡的删除，B 卡消失了」。
   */
  const groups = useMemo(() => {
    const search: { api: CustomerApiConfig; i: number }[] = [];
    const dup: { api: CustomerApiConfig; i: number }[] = [];
    list.forEach((api, i) => {
      if (apiPurposeOf(api) === 'dup') dup.push({ api, i });
      else search.push({ api, i });
    });
    return { search, dup };
  }, [list]);

  /** 新增一条指定用途的接口（追加到末尾，索引 = 当前长度） */
  const addApi = (purpose: 'search' | 'dup') => onChange([...list, newApi(purpose)]);

  return (
    <div>
      {list.length === 0 && (
        <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 8 }}>
          尚未登记接口。此时开启了「客户档案录入」的字段会明确提示「接口不可用」，不会静默退回普通文本框。
        </Typography.Text>
      )}

      {/* ==================== ① 搜索接口（天眼查 · 只出候选） ==================== */}
      <div
        style={{
          border: '1px solid #d6e4ff',
          borderRadius: 8,
          padding: '12px 12px 4px',
          marginBottom: 14,
          background: '#f7faff',
        }}
      >
        <div style={{ marginBottom: 8 }}>
          <Typography.Text strong size="small">
            ① 企业搜索接口（把输入的关键字变成规范公司全称）
          </Typography.Text>
          <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 2, lineHeight: 1.7 }}>
            <b>必配</b>。录入时按关键字查权威企业库，返回候选公司名供选择。
            它只出候选、不判重 —— 判重在下一块。
          </Typography.Text>
        </div>
        {groups.search.length === 0 && (
          <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 8 }}>
            还没登记搜索接口。点下面的「添加搜索接口」，或用卡片里的预设一键填好。
          </Typography.Text>
        )}
        {groups.search.map(({ api, i }, n) => (
          <ApiCard
            key={api.id || `s-${i}`}
            api={api}
            index={n}
            purpose="search"
            onChange={(patch) => updateAt(i, patch)}
            onRemove={() => onChange(list.filter((_, idx) => idx !== i))}
            onDuplicate={() => {
              const copy: CustomerApiConfig = {
                ...api,
                id: genId(),
                name: api.name ? `${api.name}（副本）` : '',
              };
              onChange([...list.slice(0, i + 1), copy, ...list.slice(i + 1)]);
            }}
          />
        ))}
        <Space style={{ marginBottom: 10 }}>
          <Button size="small" theme="solid" icon={<IconPlus />} onClick={() => addApi('search')}>
            添加搜索接口
          </Button>
        </Space>
      </div>

      {/* ============ ② 客户档案库判重接口（查「我们库里有没有这个客户」） ============ */}
      <div
        style={{
          border: '1px solid #ffd8bf',
          borderRadius: 8,
          padding: '12px 12px 4px',
          marginBottom: 14,
          background: '#fff9f5',
        }}
      >
        <div style={{ marginBottom: 8 }}>
          <Typography.Text strong size="small">
            ② 客户档案库判重接口（查「我们自己的库里有没有这个客户」）
          </Typography.Text>
          <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 2, lineHeight: 1.7 }}>
            <b>可选</b>。向你自己搭建的客户档案库查「是否已存在」，返回「重复 / 不重复」。
            <br />
            <b>必须是独立接口</b>：拿上面的企业搜索接口兼任，会让每个真实存在的公司都判成「已存在」，
            拦住全部新客户。
            <br />
            配好后，还要到字段配置里开启「客户档案库判重」才生效。
          </Typography.Text>
        </div>
        {groups.dup.length === 0 && (
          <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginBottom: 8 }}>
            还没登记判重接口（不需要判重可跳过）。需要时点「添加判重接口」，用预设一键填好。
          </Typography.Text>
        )}
        {groups.dup.map(({ api, i }, n) => (
          <ApiCard
            key={api.id || `d-${i}`}
            api={api}
            index={n}
            purpose="dup"
            onChange={(patch) => updateAt(i, patch)}
            onRemove={() => onChange(list.filter((_, idx) => idx !== i))}
            onDuplicate={() => {
              const copy: CustomerApiConfig = {
                ...api,
                id: genId(),
                name: api.name ? `${api.name}（副本）` : '',
              };
              onChange([...list.slice(0, i + 1), copy, ...list.slice(i + 1)]);
            }}
          />
        ))}
        <Space style={{ marginBottom: 10 }}>
          <Button size="small" theme="solid" icon={<IconPlus />} onClick={() => addApi('dup')}>
            添加判重接口
          </Button>
        </Space>
      </div>

      <Typography.Text type="tertiary" size="small" style={{ display: 'block', marginTop: 10 }}>
        插件运行在浏览器沙箱里（纯前端），企业库需密钥且多未开放跨域，直连必然失败 ——
        因此必须由这里的代理地址转发，密钥留在代理服务端。
        <br />
        填好后点搜索卡片的「测试连接」、判重卡片的「测试判重」当场验证。
      </Typography.Text>
    </div>
  );
}
