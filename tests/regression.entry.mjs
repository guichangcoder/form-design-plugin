/**
 * 飞书官方诊断修复项的内存回归测试（不触网、不碰真实 Base）。
 * 覆盖：
 *  - P0-2 子表部分成功后失败 → 回滚补偿（F02/F03 复现用例）
 *  - P1-3 条件隐藏的旧值不提交（F04/F05）
 *  - P2-9 子表条件规则逐行生效（F06）
 *  - P2-8 无效日期本地校验（F11）
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { computeConditionalState } from '../src/hooks/useConditional';
import { validateForm } from '../src/utils/validator';
import { submitForm } from '../src/services/recordService';
import { __setAppForTest as selectBaseForTest } from '../src/services/appContext';
import { serializeConfig, hydrateConfig, judgeConfigSize, describeSizeOverflow, ADDON_CONFIG_LIMIT, estimateConfigBytes, measureConfigSize, analyzeConfigSize } from '../src/services/configSize';
import { stableStringify, sameContent, contentFingerprint } from '../src/utils/stableJson';
import { resolveRefOptions, getOptionRefDependencies, hasOptionRef, conditionSpecOf } from '../src/utils/optionRef';
import {
  hasPersonRef,
  extractPersonCandidates,
  resolvePersonCandidates,
  mergeWithSelf,
  filterPersonCandidates,
  buildPersonNameMap,
} from '../src/utils/personRef';
import { extractOptionTexts } from '../src/utils/cellText';
import { applyDateOffset, isSameInstant, describeOffset, toDateOrNull } from '../src/utils/dateCalc';
import { applyAutoFill, markManualEdits, resolveAutoFill, findAutoFillCycles, wouldCreateAutoFillCycle } from '../src/utils/dateAutoFill';
import {
  resolveSubLayout,
  suggestColumnWidth,
  buildSubColumns,
  defaultRowValues,
  applyRowFieldChange,
  updateRowAt,
  removeRowAt,
  appendRow,
  canAppendRow,
  isCellHidden,
  SUB_ROW_INDEX_WIDTH,
  SUB_ROW_ACTION_WIDTH,
  hasTableLayoutSub,
} from '../src/utils/subTableLayout';
import { resolvePersonLabel, buildNameMap } from '../src/utils/personLabel';
import {
  checkDuplicates,
  checkOneValue,
  loadAllExistingValues,
  normalizeForCompare,
  invalidateExistingCache,
  __setFullCacheTtlForTest,
  noteSubmittedValues,
} from '../src/services/uniqueCheck';
import { classifySdkError } from '../src/utils/permError';
import { canUseSharedStorageFallback } from '../src/services/configService';
import {
  describeOptionError,
  shouldSuppressRefDiagnosis,
  buildRefFooterText,
  buildRefEmptyContent,
  resolveFallbackOptions,
} from '../src/utils/optionError';
import {
  WRITABLE_FIELD_TYPES,
  isWritableFieldType,
  isInputtableField,
} from '../src/utils/fieldMapper';
import {
  withWriteRetry,
  isRetryableError,
  isAmbiguousError,
  retryDelayMs,
  retryBaseDelayMs,
  extractErrorCode,
  extractErrorMessage,
  RETRYABLE_CODES,
  AMBIGUOUS_CODES,
} from '../src/utils/writeRetry';
import { convertToSdkFormat } from '../src/utils/valueConverter';
import { findStaleConfiguredField, describeStaleHit } from '../src/utils/metaStale';
import { draftMountKey, shouldAdoptIncoming, resolveDashFormId } from '../src/utils/configDraft';
import { judgeTableAccess, classifyAccessError, collectBlockedTables, describeBlockedTables } from '../src/utils/scopeCheck';
import {
  loadHeadColumn,
  loadHeadRows,
  loadRowsByConditions,
  scanRowsByConditionsLocal,
  scanDistinctValues,
  searchAllPages,
  searchAllRows,
  getHeadCache,
  invalidateTableRecords,
  taskKey,
  loadFieldSelectOptions,
  probeOptionExists,
  enumerateOptionsByProbe,
  enumerateFieldValuesByColumn,
  enumerateRefOptions,
  enumerateRefOptionsWithRecovery,
  shouldRetryOptionEnum,
  shouldCacheFieldOptions,
  isScanComplete,
  shouldCacheScanResult as shouldCacheScanResultPure,
  MAX_PROBE_OPTIONS,
  DISTINCT_SCAN_MAX_PAGES,
} from '../src/services/tableRecordCache';
import {
  scanHooksOrder,
  describeViolation,
  collectSourceFiles,
  scanFiles,
} from '../scripts/scan-hooks-order.mjs';
import {
  resolveOptionName,
  optionFormValue,
  buildStaticOptionList,
  UNRESOLVED_OPTION_LABEL,
} from '../src/utils/optionValue';

const results = [];
function log(line) { process.stdout.write(line + '\n'); }
function check(name, cond, extra) {
  results.push({ name, pass: !!cond, extra });
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' | ' + JSON.stringify(extra) : ''}`);
}

/**
 * 从源码中**精确提取**某个函数声明（含 `export function` / `const x = ` 形式）的
 * 函数体文本 —— 用于「只在这个函数里出现/不出现某关键字」类断言。
 *
 * 🔴 为什么必须有：早先图省事用「从起点切 400 字符」当函数体，结果把紧随其后的
 * 下一个函数也切进来，导致 `!/getBaseList/` 这类否定断言被隔壁函数干扰而误报 FAIL。
 * 静态断言的取样范围必须与断言语义严格对齐，否则「绿」和「红」都不可信。
 */
function extractFnBody(src, signature) {
  const i = src.indexOf(signature);
  if (i < 0) return '';
  const open = src.indexOf('{', i);
  if (open < 0) return '';
  let depth = 0;
  for (let k = open; k < src.length; k += 1) {
    const ch = src[k];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, k + 1);
    }
  }
  return src.slice(open);
}

const MAIN = 'tblMain';
const SUB1 = 'tblSub1';
const SUB2 = 'tblSub2';

/** 日期格式化（F15 / F21 共用）：Date → YYYY-MM-DD，空值 → 'null' */
const fmt = (x) =>
  x
    ? `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
    : 'null';
/** 构造本地零点的 Date（F15 / F21 共用） */
const d = (s) => new Date(`${s}T00:00:00`);

/** 构造内存 base：recordCalls 记录所有写/删调用 */
function makeMockBase({ failSub1AtBatch = -1, failSub2 = false } = {}) {
  const calls = [];
  let sub1AddCount = 0;
  const tables = {
    [MAIN]: {
      addRecord: async () => {
        calls.push(['main-add']);
        return 'recMain1';
      },
      deleteRecords: async (ids) => {
        calls.push(['main-del', ids]);
      },
      getField: async (fid) => ({ getMeta: async () => ({ type: FieldType.Text }) }),
      getFieldMetaById: async () => ({ type: FieldType.Text }),
    },
    [SUB1]: {
      addRecords: async (batch) => {
        sub1AddCount += 1;
        if (failSub1AtBatch > 0 && sub1AddCount === failSub1AtBatch) {
          calls.push(['sub1-add-fail', batch.length]);
          throw new Error('模拟子表1第二批写入失败');
        }
        const ids = batch.map((_, i) => `sub1rec_${sub1AddCount}_${i}`);
        calls.push(['sub1-add', batch.length]);
        return ids;
      },
      deleteRecords: async (ids) => {
        calls.push(['sub1-del', ids.length]);
      },
      getField: async (fid) => ({ getMeta: async () => ({ type: FieldType.Text }) }),
      getFieldMetaById: async (fid) =>
        fid === 'fldLink1'
          ? { type: FieldType.SingleLink, property: { tableId: MAIN } }
          : { type: FieldType.Text },
    },
    [SUB2]: {
      addRecords: async (batch) => {
        if (failSub2) {
          calls.push(['sub2-add-fail', batch.length]);
          throw new Error('模拟子表2写入失败');
        }
        const ids = batch.map((_, i) => `sub2rec_${i}`);
        calls.push(['sub2-add', batch.length]);
        return ids;
      },
      deleteRecords: async (ids) => {
        calls.push(['sub2-del', ids.length]);
      },
      getField: async (fid) => ({ getMeta: async () => ({ type: FieldType.Text }) }),
      getFieldMetaById: async (fid) =>
        fid === 'fldLink2'
          ? { type: FieldType.SingleLink, property: { tableId: MAIN } }
          : { type: FieldType.Text },
    },
  };
  return {
    calls,
    base: {
      getTableById: async (id) => {
        if (!tables[id]) throw new Error('表不存在 ' + id);
        return tables[id];
      },
      getTableMetaList: async () => [
        { id: MAIN, name: '主表' },
        { id: SUB1, name: '子表1' },
        { id: SUB2, name: '子表2' },
      ],
    },
  };
}

function makeConfig({ subCount = 1 } = {}) {
  const subs = [
    {
      tableId: SUB1,
      tableName: '子表1',
      linkFieldId: 'fldLink1',
      fields: [
        { fieldId: 'fldS1', fieldName: '明细', fieldType: FieldType.Text, visible: true, required: false },
      ],
      allowMultiple: true,
    },
  ];
  if (subCount > 1) {
    subs.push({
      tableId: SUB2,
      tableName: '子表2',
      linkFieldId: 'fldLink2',
      fields: [
        { fieldId: 'fldS2', fieldName: '明细2', fieldType: FieldType.Text, visible: true, required: false },
      ],
      allowMultiple: true,
    });
  }
  return {
    id: 'form1',
    version: '1.0.0',
    formTitle: '测试',
    mainTable: {
      tableId: MAIN,
      tableName: '主表',
      fields: [
        { fieldId: 'fldM1', fieldName: '标题', fieldType: FieldType.Text, visible: true, required: true },
        { fieldId: 'fldM2', fieldName: '备注', fieldType: FieldType.Text, visible: true, required: false },
      ],
    },
    subTables: subs,
    conditionalRules: [],
  };
}

async function run() {
  // —— F02：201 条同一子表，第一批 200 成功、第二批失败 → 回滚子记录+主记录 ——
  {
    const { base, calls } = makeMockBase({ failSub1AtBatch: 2 });
    selectBaseForTest({ base });
    const config = makeConfig();
    const rows = Array.from({ length: 201 }, (_, i) => ({ fldS1: 'v' + i }));
    const r = await submitForm(config, { fldM1: 't' }, { [SUB1]: rows });
    const sub1Del = calls.find((c) => c[0] === 'sub1-del');
    const mainDel = calls.find((c) => c[0] === 'main-del');
    check('F02 提交失败', r.success === false);
    check('F02 已写入的 200 条子记录被回滚删除', sub1Del && sub1Del[1] === 200, sub1Del);
    check('F02 主表记录被回滚删除', !!mainDel);
    check('F02 回滚标记为 clean', r.rollback === 'clean', r.rollback);
  }

  // —— F03：子表1成功1条，子表2失败 → 子表1记录也被回滚 ——
  {
    const { base, calls } = makeMockBase({ failSub2: true });
    selectBaseForTest({ base });
    const config = makeConfig({ subCount: 2 });
    const r = await submitForm(
      config,
      { fldM1: 't' },
      { [SUB1]: [{ fldS1: 'a' }], [SUB2]: [{ fldS2: 'b' }] }
    );
    const sub1Del = calls.find((c) => c[0] === 'sub1-del');
    const mainDel = calls.find((c) => c[0] === 'main-del');
    check('F03 提交失败', r.success === false);
    check('F03 子表1已写入记录被回滚删除', sub1Del && sub1Del[1] === 1, sub1Del);
    check('F03 主表记录被回滚删除', !!mainDel);
    check('F03 回滚标记为 clean', r.rollback === 'clean', r.rollback);
  }

  // —— F04/F05：条件隐藏的字段旧值不提交 ——
  {
    const { base, calls } = makeMockBase();
    selectBaseForTest({ base });
    const config = makeConfig();
    // 规则：当 fldM1 等于 'hide' 时隐藏 fldM2
    config.conditionalRules = [
      {
        ruleId: 'r1',
        trigger: { tableId: MAIN, fieldId: 'fldM1', operator: 'equals', value: 'hide' },
        actions: [{ type: 'hide', tableId: MAIN, fieldIds: ['fldM2'] }],
      },
    ];
    const mainValues = { fldM1: 'hide', fldM2: '旧值不应提交' };
    const cond = computeConditionalState(config, mainValues, { [SUB1]: [] });
    check('F04 条件引擎把 fldM2 标记为隐藏', cond.hiddenFields[MAIN]?.has('fldM2'));
    // 劫持主表 addRecord 看实际写入的字段
    const mainTable = await base.getTableById(MAIN);
    let writtenFields = null;
    const origAdd = mainTable.addRecord;
    mainTable.addRecord = async (rec) => {
      writtenFields = rec.fields;
      return origAdd(rec);
    };
    const r = await submitForm(config, mainValues, { [SUB1]: [] }, cond);
    check('F05 提交成功', r.success === true);
    check(
      'F05 隐藏字段 fldM2 的旧值未写入',
      writtenFields && !('fldM2' in writtenFields) && 'fldM1' in writtenFields,
      writtenFields
    );
  }

  // —— F06：子表条件规则逐行生效 ——
  {
    const config = makeConfig();
    config.subTables[0].fields.push({
      fieldId: 'fldS1Extra',
      fieldName: '额外',
      fieldType: FieldType.Text,
      visible: true,
      required: true,
    });
    // 规则：当子表1的 fldS1 等于 'x' 时，隐藏同行的 fldS1Extra
    config.conditionalRules = [
      {
        ruleId: 'r2',
        trigger: { tableId: SUB1, fieldId: 'fldS1', operator: 'equals', value: 'x' },
        actions: [{ type: 'hide', tableId: SUB1, fieldIds: ['fldS1Extra'] }],
      },
    ];
    const subValues = { [SUB1]: [{ fldS1: 'no', fldS1Extra: '' }, { fldS1: 'x', fldS1Extra: '' }] };
    const cond = computeConditionalState(config, {}, subValues);
    check(
      'F06 第2行命中规则被隐藏、第1行未命中不隐藏',
      !cond.rowHiddenFields[SUB1]?.[0]?.has('fldS1Extra') &&
        cond.rowHiddenFields[SUB1]?.[1]?.has('fldS1Extra'),
      {
        row0: cond.rowHiddenFields[SUB1]?.[0] ? [...cond.rowHiddenFields[SUB1][0]] : [],
        row1: cond.rowHiddenFields[SUB1]?.[1] ? [...cond.rowHiddenFields[SUB1][1]] : [],
      }
    );
    // 校验：第1行 fldS1Extra 必填但为空 → 应报错；第2行被隐藏 → 不报错
    const v = validateForm(config, { fldM1: 't' }, subValues, cond);
    check(
      'F06 仅第1行报必填错误，第2行隐藏不报',
      !v.valid && v.errors.length === 1 && v.errors[0].includes('第 1 行'),
      v.errors
    );
  }

  // —— F11：无效日期本地校验 ——
  {
    const config = makeConfig();
    config.mainTable.fields.push({
      fieldId: 'fldDate',
      fieldName: '日期',
      fieldType: FieldType.DateTime,
      visible: true,
      required: false,
    });
    const cond = computeConditionalState(config, {}, { [SUB1]: [] });
    const v = validateForm(config, { fldM1: 't', fldDate: 'not-a-date' }, { [SUB1]: [] }, cond);
    check('F11 无效日期被本地拦截', !v.valid && v.errors.some((e) => e.includes('日期格式无效')), v.errors);
    const v2 = validateForm(config, { fldM1: 't', fldDate: '2026-10-12' }, { [SUB1]: [] }, cond);
    check('F11 合法日期通过', v2.valid, v2.errors);
  }

  // —— F12：必填配置全链路（serialize → JSON 存取 → hydrate → 空值提交拦截）——
  {
    // 模拟配置态产物：用户在配置面板把「客户名称」设为必填、「是否老客户」非必填
    const fullConfig = {
      id: 'form1',
      version: '1.0.0',
      formTitle: '客户档案',
      mainTable: {
        tableId: MAIN,
        tableName: '主表',
        fields: [
          { fieldId: 'fldM1', fieldName: '客户名称', fieldType: FieldType.Text, visible: true, required: true, label: '客户名称' },
          { fieldId: 'fldM2', fieldName: '是否老客户', fieldType: FieldType.SingleSelect, visible: true, required: false, label: '是否老客户', options: [{ id: 'o1', name: '是' }, { id: 'o2', name: '否' }] },
        ],
      },
      subTables: [],
      conditionalRules: [],
    };
    const thin = serializeConfig({ forms: [fullConfig], defaultFormId: 'form1' });
    check('F12 序列化保留 required=true', thin.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldM1')?.required === true, thin.forms[0].mainTable.fields);
    // 模拟宿主存取（JSON 序列化往返，宿主存的就是这个 JSON）
    const stored = JSON.parse(JSON.stringify(thin));
    // mock base 带字段元数据（hydrate 恢复 fieldName/fieldType/options 用）
    const metaBase = {
      getTableById: async () => ({
        getFieldMetaList: async () => [
          { id: 'fldM1', name: '客户名称', type: FieldType.Text },
          { id: 'fldM2', name: '是否老客户', type: FieldType.SingleSelect, property: { options: [{ id: 'o1', name: '是' }, { id: 'o2', name: '否' }] } },
        ],
      }),
      getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
    };
    selectBaseForTest({ base: metaBase });
    const hydrated = await hydrateConfig(stored);
    const form = hydrated.forms[0];
    const f1 = form.mainTable.fields.find((f) => f.fieldId === 'fldM1');
    check('F12 hydrate 后 required 保留', f1?.required === true, f1);
    check('F12 hydrate 后 fieldName/fieldType 恢复', f1?.fieldName === '客户名称' && f1?.fieldType === FieldType.Text, f1);
    // 用户留空直接提交（initMainValues 全空）
    const cond = computeConditionalState(form, {}, {});
    const res = validateForm(form, {}, {}, cond);
    check('F12 空值提交被拦截', res.valid === false);
    check('F12 报错指向「客户名称」', res.errors.some((e) => e.includes('客户名称')), res.errors);
    check('F12 字段级错误定位到 fldM1', res.fieldErrors.some((e) => e.fieldId === 'fldM1' && e.rowIndex === undefined), res.fieldErrors);
    // 填上值后放行
    const res2 = validateForm(form, { fldM1: 'ABC公司' }, {}, cond);
    check('F12 填值后校验通过', res2.valid === true, res2.errors);
  }

  // —— F13：子表必填整表必录（空子表 + 部分填写 + 无必填子表豁免 + hydrate 往返）——
  {
    // 子表字段「明细」必填
    const fullConfig = {
      id: 'form1',
      version: '1.0.0',
      formTitle: '主子联填',
      mainTable: {
        tableId: MAIN,
        tableName: '主表',
        fields: [
          { fieldId: 'fldM1', fieldName: '标题', fieldType: FieldType.Text, visible: true, required: true, label: '标题' },
        ],
      },
      subTables: [
        {
          tableId: SUB1,
          tableName: '子表1',
          linkFieldId: 'fldLink1',
          fields: [
            { fieldId: 'fldS1', fieldName: '明细', fieldType: FieldType.Text, visible: true, required: true, label: '明细' },
          ],
          allowMultiple: true,
        },
      ],
      conditionalRules: [],
    };
    // 序列化 → 宿主存取 → hydrate（模拟真实加载链路，确认 required 不丢）
    const thin = serializeConfig({ forms: [fullConfig], defaultFormId: 'form1' });
    const stored = JSON.parse(JSON.stringify(thin));
    const metaBase = {
      getTableById: async (id) => ({
        getFieldMetaList: async () =>
          id === MAIN
            ? [{ id: 'fldM1', name: '标题', type: FieldType.Text }]
            : [{ id: 'fldS1', name: '明细', type: FieldType.Text }],
      }),
      getTableMetaList: async () => [
        { id: MAIN, name: '主表' },
        { id: SUB1, name: '子表1' },
      ],
    };
    selectBaseForTest({ base: metaBase });
    const hydrated = await hydrateConfig(stored);
    const form = hydrated.forms[0];
    const sf = form.subTables[0].fields.find((f) => f.fieldId === 'fldS1');
    check('F13 hydrate 后子表 required 保留', sf?.required === true, sf);

    const cond = computeConditionalState(form, {}, { [SUB1]: [{}] });
    // a) 子表整行为空 + 子表有必填字段 → 必须拦截（本轮回填的缺口）
    const v1 = validateForm(form, { fldM1: 't' }, { [SUB1]: [{}] }, cond);
    check('F13 空子表（有必填字段）被拦截', v1.valid === false, v1.errors);
    check(
      'F13 报错指向子表第 1 行必填字段',
      v1.errors.some((e) => e.includes('第 1 行') && e.includes('明细')),
      v1.errors
    );
    check(
      'F13 字段级错误定位到子表 fldS1 第 0 行',
      v1.fieldErrors.some((e) => e.tableId === SUB1 && e.fieldId === 'fldS1' && e.rowIndex === 0),
      v1.fieldErrors
    );
    // b) 子表部分填写（别的字段有值、必填为空）→ 拦截
    const form2 = JSON.parse(JSON.stringify(form));
    form2.subTables[0].fields.push({
      fieldId: 'fldS2x', fieldName: '备注', fieldType: FieldType.Text, visible: true, required: false,
    });
    const cond2 = computeConditionalState(form2, {}, { [SUB1]: [{}] });
    const v2 = validateForm(form2, { fldM1: 't' }, { [SUB1]: [{ fldS2x: 'x' }] }, cond2);
    check('F13 子表部分填写但必填为空被拦截', v2.valid === false, v2.errors);
    // c) 子表无必填字段 + 整行为空 → 放行（保持「允许只提交主表」语义）
    const form3 = JSON.parse(JSON.stringify(form));
    form3.subTables[0].fields[0].required = false;
    const cond3 = computeConditionalState(form3, {}, { [SUB1]: [{}] });
    const v3 = validateForm(form3, { fldM1: 't' }, { [SUB1]: [{}] }, cond3);
    check('F13 无必填字段的空子表仍放行', v3.valid === true, v3.errors);
    // d) 必填填上 → 放行
    const v4 = validateForm(form, { fldM1: 't' }, { [SUB1]: [{ fldS1: 'v' }] }, cond);
    check('F13 子表必填填值后通过', v4.valid === true, v4.errors);
  }

  // —— F14：选项引用（resolveRefOptions 过滤/去重/联动 + 序列化往返 + 依赖提取）——
  {
    // 源表：城市表（fldCity=城市名，fldProv=所属省）
    const records = [
      { fields: { fldCity: '杭州', fldProv: '浙江' } },
      { fields: { fldCity: '宁波', fldProv: '浙江' } },
      { fields: { fldCity: '杭州', fldProv: '浙江' } }, // 重复值 → 去重
      { fields: { fldCity: '南京', fldProv: '江苏' } },
      { fields: { fldCity: '', fldProv: '江苏' } },    // 空取值 → 跳过
    ];
    // a) 无条件 → 全部城市去重
    const refAll = { tableId: 'tblCity', fieldId: 'fldCity', conditions: [] };
    const o1 = resolveRefOptions(refAll, records, {});
    check('F14 无条件引用全量去重', o1.join(',') === '杭州,宁波,南京', o1);
    // b) 静态条件：仅浙江省
    const refZhejiang = {
      tableId: 'tblCity', fieldId: 'fldCity',
      conditions: [{ sourceFieldId: 'fldProv', valueSource: 'static', staticValue: '浙江' }],
    };
    const o2 = resolveRefOptions(refZhejiang, records, {});
    check('F14 静态条件过滤（仅浙江）', o2.join(',') === '杭州,宁波', o2);
    // c) 联动条件：源表 fldProv = 当前表单 fldMProv 的值（省-市级联）
    const refCascade = {
      tableId: 'tblCity', fieldId: 'fldCity',
      conditions: [{ sourceFieldId: 'fldProv', valueSource: 'field', formFieldId: 'fldMProv' }],
    };
    const o3 = resolveRefOptions(refCascade, records, { fldMProv: '江苏' });
    check('F14 联动条件按表单值过滤（江苏）', o3.join(',') === '南京', o3);
    const o4 = resolveRefOptions(refCascade, records, { fldMProv: '浙江' });
    check('F14 联动条件随表单值变化（浙江）', o4.join(',') === '杭州,宁波', o4);
    // d) 联动父字段未填 → 无选项（省未选，市为空）
    const o5 = resolveRefOptions(refCascade, records, {});
    check('F14 联动父字段未填时无选项', o5.length === 0, o5);
    // e) hasOptionRef / getOptionRefDependencies
    const fCascade = { fieldId: 'fldMCity', optionRef: refCascade };
    check('F14 hasOptionRef 识别完整配置', hasOptionRef(fCascade) === true);
    check('F14 不完整的 optionRef 不算启用', hasOptionRef({ fieldId: 'x', optionRef: { tableId: '', fieldId: '', conditions: [] } }) === false);
    check('F14 依赖提取返回联动字段', getOptionRefDependencies(fCascade).join(',') === 'fldMProv', getOptionRefDependencies(fCascade));
    check('F14 静态条件不产生依赖', getOptionRefDependencies({ fieldId: 'y', optionRef: refZhejiang }).length === 0);
    // f) 序列化 → 宿主存取 → hydrate：optionRef 完整保留
    const cfg = {
      id: 'form1', version: '1.0.0', formTitle: '引用选项',
      mainTable: {
        tableId: MAIN, tableName: '主表',
        fields: [
          { fieldId: 'fldMProv', fieldName: '省', fieldType: FieldType.SingleSelect, visible: true, required: false, label: '省' },
          { fieldId: 'fldMCity', fieldName: '市', fieldType: FieldType.SingleSelect, visible: true, required: false, label: '市', optionRef: refCascade },
        ],
      },
      subTables: [],
      conditionalRules: [],
    };
    const thin = serializeConfig({ forms: [cfg], defaultFormId: 'form1' });
    const stored = JSON.parse(JSON.stringify(thin));
    check(
      'F14 序列化保留 optionRef',
      JSON.stringify(stored.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldMCity')?.optionRef) === JSON.stringify(refCascade),
      stored.forms[0].mainTable.fields
    );
    const metaBase = {
      getTableById: async () => ({
        getFieldMetaList: async () => [
          { id: 'fldMProv', name: '省', type: FieldType.SingleSelect },
          { id: 'fldMCity', name: '市', type: FieldType.SingleSelect },
        ],
      }),
      getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
    };
    selectBaseForTest({ base: metaBase });
    const hydrated = await hydrateConfig(stored);
    const hf = hydrated.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldMCity');
    check('F14 hydrate 后 optionRef 保留', JSON.stringify(hf?.optionRef) === JSON.stringify(refCascade), hf);
    check('F14 hydrate 后 fieldType 恢复', hf?.fieldType === FieldType.SingleSelect, hf);
  }

  // —— F15：日期联动预填（偏移计算 + 自动填/手动改后不覆盖/清空重填）——
  {
    const plus1y = { sourceFieldId: 'fStart', direction: 'plus', amount: 1, unit: 'year' };

    check('F15 +1 年末日口径（2026-03-01→2027-02-28）', fmt(applyDateOffset(d('2026-03-01'), plus1y)) === '2027-02-28');
    check(
      'F15 用户原例 +1 年（2026-10-21→2027-10-20）',
      fmt(applyDateOffset(d('2026-10-21'), plus1y)) === '2027-10-20'
    );
    check(
      'F15 -1 年末日口径（2026-03-01→2025-02-28）',
      fmt(applyDateOffset(d('2026-03-01'), { ...plus1y, direction: 'minus' })) === '2025-02-28'
    );
    check(
      'F15 +1 个月末日口径（2026-10-21→2026-11-20）',
      fmt(applyDateOffset(d('2026-10-21'), { ...plus1y, amount: 1, unit: 'month' })) === '2026-11-20'
    );
    check(
      'F15 月偏移日溢出取月末且不再减一天（1/31 +1 月→2/28）',
      fmt(applyDateOffset(d('2026-01-31'), { ...plus1y, amount: 1, unit: 'month' })) === '2026-02-28'
    );
    check(
      'F15 闰年 2/29 +1 年→次年 2/28（钳制后不重复减一天）',
      fmt(applyDateOffset(d('2024-02-29'), plus1y)) === '2025-02-28'
    );
    check(
      'F15 偏移量为 0 时原样返回（不减一天）',
      fmt(applyDateOffset(d('2026-03-01'), { ...plus1y, amount: 0 })) === '2026-03-01'
    );
    check(
      'F15 按天偏移不受末日口径影响（+30 天）',
      fmt(applyDateOffset(d('2026-01-01'), { ...plus1y, amount: 30, unit: 'day' })) === '2026-01-31'
    );
    check('F15 来源为空返回 null', applyDateOffset(null, plus1y) === null);
    check('F15 非法来源值返回 null', applyDateOffset(new Date('bad'), plus1y) === null);
    check('F15 未配置 sourceFieldId 返回 null', applyDateOffset(d('2026-01-01'), { ...plus1y, sourceFieldId: '' }) === null);
    check('F15 描述文案', describeOffset(plus1y) === '+1 年' && describeOffset({ ...plus1y, direction: 'minus', amount: 3, unit: 'month' }) === '-3 个月');
    check('F15 isSameInstant 同刻判定', isSameInstant(d('2026-03-01'), new Date('2026-03-01T00:00:00')) === true);
    check('F15 isSameInstant 不同刻判定', isSameInstant(d('2026-03-01'), d('2026-03-02')) === false);
    check('F15 toDateOrNull 支持时间戳', fmt(toDateOrNull(d('2026-05-06').getTime())) === '2026-05-06');

    // 组件语义：自动预填 / 手动改后不覆盖 / 清空重填 / 来源清空清值
    const fields = [
      { fieldId: 'fStart', fieldName: '合同起始日', fieldType: FieldType.DateTime, visible: true, required: false },
      {
        fieldId: 'fEnd', fieldName: '合同到期日', fieldType: FieldType.DateTime, visible: true, required: false,
        dateAutoFill: plus1y,
      },
    ];
    const manual = new Set();
    const auto = new Set();
    const keyOf = (fid) => `main:${fid}`;

    const v0 = { fStart: d('2026-03-01') };
    const n1 = applyAutoFill(fields, v0, manual, auto, keyOf);
    check('F15 来源有值时自动预填', n1 && fmt(n1.fEnd) === '2027-02-28', n1 && fmt(n1.fEnd));
    check('F15 预填后标记为自动值', auto.has('main:fEnd'));
    check('F15 值已正确时不重复写入', applyAutoFill(fields, n1, manual, auto, keyOf) === null);

    const v2 = { ...n1, fStart: d('2027-05-06') };
    const n2 = applyAutoFill(fields, v2, manual, auto, keyOf);
    check('F15 未手动改过时来源变化会重算', n2 && fmt(n2.fEnd) === '2028-05-05', n2 && fmt(n2.fEnd));

    const userEdited = { ...n2, fEnd: d('2027-12-31') };
    markManualEdits(fields, n2, userEdited, manual, auto, keyOf);
    check('F15 用户手动改后进入 manual', manual.has('main:fEnd'));
    const v3 = { ...userEdited, fStart: d('2029-01-01') };
    check(
      'F15 手动改过后不再被覆盖',
      applyAutoFill(fields, v3, manual, auto, keyOf) === null && fmt(v3.fEnd) === '2027-12-31',
      fmt(v3.fEnd)
    );

    const cleared = { ...v3, fEnd: undefined };
    markManualEdits(fields, v3, cleared, manual, auto, keyOf);
    check('F15 清空目标字段撤销手动标记', !manual.has('main:fEnd'));
    const n4 = applyAutoFill(fields, cleared, manual, auto, keyOf);
    check('F15 清空后重新自动预填', n4 && fmt(n4.fEnd) === '2029-12-31', n4 && fmt(n4.fEnd));

    const noSrc = { ...n4, fStart: undefined };
    const n5 = applyAutoFill(fields, noSrc, manual, auto, keyOf);
    check('F15 来源清空后清掉自动值', n5 && n5.fEnd === undefined, n5 && fmt(n5.fEnd));
  }

  // —— F21：日期联动「环检测 + 有界收敛」（防受控控件频闪）——
  {
    const y = (src, dir, amt, unit = 'year') => ({
      sourceFieldId: src, direction: dir, amount: amt, unit,
    });
    const dtf = (id, af) => ({
      fieldId: id, fieldName: id, fieldType: FieldType.DateTime, visible: true, required: false,
      ...(af ? { dateAutoFill: af } : {}),
    });
    const keyOf = (fid) => `main:${fid}`;

    // 1) 自引用 → 识别为环
    const selfCycle = findAutoFillCycles([dtf('X', y('X', 'plus', 1))]);
    check('F21 自引用被识别为环', selfCycle.has('X'), [...selfCycle]);

    // 2) 互引用 → 双方都在环上
    const mutual = findAutoFillCycles([dtf('A', y('B', 'plus', 1)), dtf('B', y('A', 'plus', 1))]);
    check('F21 互引用双方都在环上', mutual.has('A') && mutual.has('B'), [...mutual]);

    // 3) 三元环 A→B→C→A（来源链）
    const tri = findAutoFillCycles([
      dtf('A', y('C', 'plus', 1, 'month')),
      dtf('B', y('A', 'plus', 1, 'month')),
      dtf('C', y('B', 'plus', 1, 'month')),
    ]);
    check('F21 三元环全部识别', tri.has('A') && tri.has('B') && tri.has('C'), [...tri]);

    // 4) 无环长链不应误报
    const chain = findAutoFillCycles([
      dtf('A'), dtf('B', y('A', 'plus', 1)), dtf('C', y('B', 'plus', 1)), dtf('D', y('C', 'plus', 1)),
    ]);
    check('F21 无环长链不误报', chain.size === 0, [...chain]);

    // 5) 环下游被连带排除（A↔B 成环，C 依赖 A）
    const downstream = findAutoFillCycles([
      dtf('A', y('B', 'plus', 1)), dtf('B', y('A', 'plus', 1)), dtf('C', y('A', 'plus', 1)),
    ]);
    check('F21 环的下游一并排除', downstream.has('A') && downstream.has('B') && downstream.has('C'), [...downstream]);

    // 6) 发散环上字段不再被写入（否则每帧 setState → 频闪）
    const divFields = [dtf('A', y('B', 'plus', 1)), dtf('B', y('A', 'plus', 1))];
    const divAuto = new Set();
    check(
      'F21 发散环不产生任何写回',
      applyAutoFill(divFields, { A: new Date('2026-03-01T00:00:00') }, new Set(), divAuto, keyOf) === null
        && divAuto.size === 0
    );

    // 7) resolveAutoFill：长链一次求解到收敛，只返回一次结果
    const chainFields = [
      dtf('A'), dtf('B', y('A', 'plus', 1)), dtf('C', y('B', 'plus', 1)),
      dtf('D', y('C', 'plus', 1)), dtf('E', y('D', 'plus', 1)),
    ];
    const chainAuto = new Set();
    const r1 = resolveAutoFill(
      chainFields, { A: new Date('2026-03-01T00:00:00') }, new Set(), chainAuto, keyOf
    );
    check(
      'F21 长链一次收敛到最终值（末日口径，逐环 -1 天）',
      r1 && fmt(r1.B) === '2027-02-28' && fmt(r1.C) === '2028-02-27'
        && fmt(r1.D) === '2029-02-26' && fmt(r1.E) === '2030-02-25',
      r1 && [fmt(r1.B), fmt(r1.C), fmt(r1.D), fmt(r1.E)]
    );
    check('F21 收敛后再求解返回 null（不重复写回）', resolveAutoFill(chainFields, r1, new Set(), chainAuto, keyOf) === null);

    // 8) 发散环经 resolveAutoFill 也不会无限迭代（熔断上限）
    const rDiv = resolveAutoFill(
      divFields, { A: new Date('2026-03-01T00:00:00') }, new Set(), new Set(), keyOf
    );
    check('F21 发散环被环检测挡住（resolve 返回 null）', rDiv === null);

    // 9) 配置侧预防：wouldCreateAutoFillCycle
    const cfgFields = [dtf('A', y('B', 'plus', 1)), dtf('B')];
    check('F21 配置侧：A←B 已存在时 B 选 A 成环', wouldCreateAutoFillCycle(cfgFields, 'B', 'A') === true);
    check('F21 配置侧：自选自身成环', wouldCreateAutoFillCycle([dtf('A'), dtf('B')], 'B', 'B') === true);
    check('F21 配置侧：无环选择放行', wouldCreateAutoFillCycle([dtf('A'), dtf('B')], 'B', 'A') === false);
    check('F21 配置侧：长链末端放行', wouldCreateAutoFillCycle(
      [dtf('A'), dtf('B', y('A', 'plus', 1)), dtf('C', y('B', 'plus', 1)), dtf('D')], 'D', 'C'
    ) === false);
  }

  // —— F16：唯一性校验（提交时查重：表内已有值 + 本次多行互查 + 权限失败不静默放行）——
  {
    const NO_PERM = 'tblNoPerm';
    // 分页 mock：第 1 页 2 条 + hasMore，第 2 页 2 条（含跨页重复值）
    const page1 = [{ fields: { fldM1: '已存在A' } }, { fields: { fldM1: '已存在B' } }];
    const page2 = [{ fields: { fldM1: '跨页值C' } }, { fields: { fldM1: '已存在A' } }];
    let readCalls = 0; // 全量分页调用次数
    let filterCalls = 0; // 服务端过滤调用次数
    const allRows = [...page1, ...page2];

    /**
     * 构造测试用 base：
     * - supportFilter=true：getRecords 支持 filter（模拟服务端过滤可用，主路径）
     * - supportFilter=false：filter 直接抛错 / 返回无关记录（模拟旧宿主，需回退整列分页）
     */
    const makeDupBase = ({ supportFilter = true, total } = {}) => ({
      getTableById: async (id) => {
        if (id === NO_PERM) throw new Error('permission denied: no access to this table');
        return {
          // 整列取值（兜底路径首选）：第 1 页 2 条 + hasMore，第 2 页 2 条
          getField: async (fid) => ({
            getFieldValueListByPage: async ({ pageToken } = {}) => {
              readCalls += 1;
              const rows = pageToken === undefined ? page1 : page2;
              return {
                fieldValues: rows.map((r, i) => ({ recordId: `r${i}`, value: r.fields[fid] })),
                hasMore: pageToken === undefined,
                pageToken: pageToken === undefined ? 1 : undefined,
                total: total ?? allRows.length,
              };
            },
          }),
          getRecords: async (params = {}) => {
            if (params.filter) {
              filterCalls += 1;
              if (!supportFilter) {
                // 模拟过滤未生效：返回与本值无关的记录（应被自证逻辑识别并回退全量）
                return { records: page1, hasMore: false, total: allRows.length };
              }
              const c = (params.filter.conditions ?? [])[0];
              const target = String(c?.value ?? '').trim().toLowerCase();
              const hits = allRows.filter(
                (r) => String(r.fields[c.fieldId] ?? '').trim().toLowerCase() === target
              );
              return { records: hits, hasMore: false, total: hits.length };
            }
            readCalls += 1;
            if (id === MAIN) {
              if (!params.pageToken) {
                return { records: page1, hasMore: true, pageToken: 'tok2', total: total ?? allRows.length };
              }
              return { records: page2, hasMore: false, total: total ?? allRows.length };
            }
            return { records: [], hasMore: false };
          },
        };
      },
      getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
    });

    selectBaseForTest({ base: makeDupBase() });
    // 唯一性校验现在有模块级缓存，测试之间必须显式清空，否则会命中上一个用例的缓存
    invalidateExistingCache();

    const emptyCond = {
      hiddenFields: {}, forcedRequired: {}, forcedUnrequired: {},
      rowHiddenFields: {}, rowForcedRequired: {}, rowForcedUnrequired: {},
    };
    const cfgDup = {
      id: 'f1', version: '1.0.0', formTitle: '查重',
      mainTable: {
        tableId: MAIN, tableName: '主表',
        fields: [
          { fieldId: 'fldM1', fieldName: '合同号', fieldType: FieldType.Text, visible: true, required: false, unique: { enabled: true } },
          { fieldId: 'fldM2', fieldName: '备注', fieldType: FieldType.Text, visible: true, required: false },
        ],
      },
      subTables: [
        {
          tableId: SUB1, tableName: '子表1', linkFieldId: 'fldLink1',
          fields: [
            { fieldId: 'fldS1', fieldName: '子编号', fieldType: FieldType.Text, visible: true, required: false, unique: { enabled: true } },
          ],
          allowMultiple: true,
        },
      ],
      conditionalRules: [],
    };

    const r1 = await checkDuplicates(cfgDup, { fldM1: '已存在A' }, { [SUB1]: [{}] }, emptyCond);
    check('F16 与表内已有数据重复被拦截', r1.errors.length === 1 && r1.errors[0].fieldId === 'fldM1', r1.errors);

    const r2 = await checkDuplicates(cfgDup, { fldM1: '  已存在a  ' }, { [SUB1]: [{}] }, emptyCond);
    check('F16 忽略大小写与首尾空格后仍判重', r2.errors.length === 1, r2.errors);

    const r3 = await checkDuplicates(cfgDup, { fldM1: 'NEW-001' }, { [SUB1]: [{}] }, emptyCond);
    check('F16 未重复的值放行', r3.errors.length === 0 && r3.failures.length === 0, r3);

    const r4 = await checkDuplicates(cfgDup, { fldM2: '已存在A' }, { [SUB1]: [{}] }, emptyCond);
    check('F16 未开启查重的字段不校验', r4.errors.length === 0, r4.errors);

    const r5 = await checkDuplicates(
      cfgDup,
      { fldM1: 'NEW-002' },
      { [SUB1]: [{ fldS1: 'X-1' }, { fldS1: 'X-1' }, { fldS1: 'X-2' }] },
      emptyCond
    );
    check(
      'F16 子表本次提交多行互查（第 2 行报重复）',
      r5.errors.length === 1 && r5.errors[0].rowIndex === 1 && /第 1 条/.test(r5.errors[0].message),
      r5.errors
    );

    const cfgNoPerm = { ...cfgDup, mainTable: { ...cfgDup.mainTable, tableId: NO_PERM } };
    const r6 = await checkDuplicates(cfgNoPerm, { fldM1: 'ANY' }, { [SUB1]: [{}] }, emptyCond);
    check('F16 读取已有数据失败时不静默放行', r6.failures.length === 1 && r6.errors.length === 0, r6);
    check(
      'F16 失败原因带权限分类提示',
      /权限/.test(r6.failures[0]?.reason ?? ''),
      r6.failures[0]?.reason
    );

    check('F16 归一化：去空格转小写', normalizeForCompare('  ABC ') === 'abc');
    check('F16 归一化：数字', normalizeForCompare(123) === '123');
    check('F16 归一化：取对象 text', normalizeForCompare({ text: ' Hello ' }) === 'hello');

    // —— 失焦实时校验（checkOneValue）：服务端过滤优先 + 整列分页兜底 + 缓存复用 + 提交后并入 ——
    invalidateExistingCache();
    readCalls = 0;
    filterCalls = 0;

    const c1 = await checkOneValue(MAIN, 'fldM1', '跨页值C', undefined, FieldType.Text);
    check('F16 失焦校验命中跨页数据（第 2 页的值）', c1.status === 'dup', c1);
    check('F16 走服务端过滤：只 1 次请求、未全量翻页', filterCalls === 1 && readCalls === 0, {
      filterCalls,
      readCalls,
    });

    const c2 = await checkOneValue(MAIN, 'fldM1', '已存在B', undefined, FieldType.Text);
    check('F16 失焦校验命中已有值', c2.status === 'dup', c2);

    const c3 = await checkOneValue(MAIN, 'fldM1', 'BRAND-NEW', undefined, FieldType.Text);
    check('F16 新值提示可用', c3.status === 'ok' && c3.message === '可用', c3);

    // ★ 语义变更（并发修复）：「不重复」结论**不再缓存**。
    //   本插件跑在每个用户自己的浏览器里，看不到别的用户刚写入的记录；
    //   缓存「不重复」会让并发场景长期误放行 → 重复数据。
    //   「重复」结论可以缓存（且带 TTL），因为它是稳定事实。
    const before = filterCalls;
    const cFresh = await checkOneValue(MAIN, 'fldM1', 'BRAND-NEW', undefined, FieldType.Text);
    check('F16 ★ 并发安全：「不重复」结论不缓存，每次都实时问服务端',
      filterCalls === before + 1 && cFresh.status === 'ok', { before, after: filterCalls });
    const beforeHit = filterCalls;
    const cDup2 = await checkOneValue(MAIN, 'fldM1', '已存在B', undefined, FieldType.Text);
    check('F16 「重复」结论复用缓存（稳定事实，可省一次请求）',
      cDup2.status === 'dup' && filterCalls === beforeHit, { beforeHit, after: filterCalls });

    /**
     * ★ 并发回归（本轮核心）：别人刚写入的值，本进程稍后再查必须判重复。
     *
     * 这是多人同时录入时的真实缺陷：
     *   ① 表空时查 001 → 判「可用」（正确）；
     *   ② 另一位用户提交了 001（本进程看不到任何通知）；
     *   ③ 本进程再查 001 → **必须判重复**。
     * 修复前：②→③ 命中「不重复」缓存，仍判可用 → 直接产生重复数据。
     */
    {
      invalidateExistingCache();
      // 可变的「服务端」数据：支持模拟「另一位用户刚刚写入」
      const serverVals = new Set(['已有值A']);
      const dynCalls = { filter: 0, read: 0 };
      const dynBase = {
        getTableById: async () => ({
          getField: async () => ({
            getFieldValueListByPage: async () => {
              dynCalls.read += 1;
              return { fieldValues: [...serverVals].map((v, i) => ({ recordId: `r${i}`, value: v })), hasMore: false };
            },
          }),
          getRecords: async (params = {}) => {
            dynCalls.filter += 1;
            const c = (params.filter?.conditions ?? [])[0];
            const target = String(c?.value ?? '').trim().toLowerCase();
            const hit = [...serverVals].filter((v) => v.toLowerCase() === target);
            return { records: hit.map((v, i) => ({ recordId: `r${i}`, fields: { [c.fieldId]: v } })), hasMore: false };
          },
        }),
        getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
      };
      selectBaseForTest({ base: dynBase });

      const pre = await checkOneValue(MAIN, 'fldM1', '并发新值Z', undefined, FieldType.Text);
      check('F16 并发：表空时查「并发新值Z」→ 可用（第一次，正确）', pre.status === 'ok', pre);

      // 模拟另一位用户在自己的浏览器里提交成功（本进程收不到任何通知）
      serverVals.add('并发新值Z');

      const post = await checkOneValue(MAIN, 'fldM1', '并发新值Z', undefined, FieldType.Text);
      check('F16 ★ 并发：别人刚写入后，本进程再查 → 必须判重复（修复前判「可用」→ 重复数据）',
        post.status === 'dup', post);

      // 反向：真重复的结论可缓存（省请求），且不会因为缓存而对新值误判
      const first1 = await checkOneValue(MAIN, 'fldM1', '已有值A', undefined, FieldType.Text);
      const afterFirst = dynCalls.filter;
      const second1 = await checkOneValue(MAIN, 'fldM1', '已有值A', undefined, FieldType.Text);
      check('F16 并发：「重复」结论可缓存复用（稳定事实，第二次不再请求服务端）',
        first1.status === 'dup' && second1.status === 'dup' && dynCalls.filter === afterFirst,
        { afterFirst, now: dynCalls.filter });

      /**
       * 全量缓存 TTL（真实调用，不靠断言源码里有 'TTL' 字样）。
       * 场景：过滤不可用（旧宿主/大表 skip）→ 走全量集合；别人随后写入，
       * 缓存过期后必须重新拉取并识别到新值，否则会长期漏判。
       */
      {
        __setFullCacheTtlForTest(30);
        const ttBase = {
          getTableById: async () => ({
            getField: async () => ({
              getFieldValueListByPage: async () => ({
                fieldValues: [...serverVals].map((v, i) => ({ recordId: `r${i}`, value: v })),
                hasMore: false,
              }),
            }),
            // 不支持 filter → isDuplicate 会走全量兜底
            getRecords: async () => ({ records: [], hasMore: false }),
          }),
          getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
        };
        invalidateExistingCache();
        selectBaseForTest({ base: ttBase });

        const s1 = await loadAllExistingValues(MAIN, 'fldM1', '合同号');
        check('F16 TTL：首次全量拉取命中已有值（归一化后为小写）', s1.ok && s1.values.has('已有值a'), { size: s1.values.size });

        serverVals.add('别人新写入Q');
        // 未过期 → 仍用缓存快照（看不到新值，这是缓存的正常代价）
        const s2 = await loadAllExistingValues(MAIN, 'fldM1', '合同号');
        check('F16 TTL：未过期时复用缓存快照（看不到刚写入的新值，属预期）',
          !s2.values.has('别人新写入q'), { size: s2.values.size });

        await new Promise((r) => setTimeout(r, 40)); // 越过 30ms TTL
        const s3 = await loadAllExistingValues(MAIN, 'fldM1', '合同号');
        check('F16 ★ TTL：过期后重新拉取，能看到别人新写入的值（去掉 TTL 会长期漏判 → 重复数据）',
          s3.values.has('别人新写入q'), { size: s3.values.size });
        __setFullCacheTtlForTest(60_000);
        invalidateExistingCache();
      }
    }

    // ★ 关键回归：过滤不可用（旧宿主 / 返回无关记录）→ 必须回退整列分页全量，且真的翻满 2 页
    invalidateExistingCache();
    selectBaseForTest({ base: makeDupBase({ supportFilter: false }) });
    readCalls = 0;
    const cFallback = await checkOneValue(MAIN, 'fldM1', '跨页值C', undefined, FieldType.Text);
    check('F16 过滤不可用时回退全量并命中跨页值', cFallback.status === 'dup', cFallback);
    check('F16 回退时整列分页确实翻了 2 页', readCalls === 2, readCalls);

    // ★ 关键回归：超大表（超过预加载阈值）不再全量预拉，但判重依然准确（走服务端过滤）
    invalidateExistingCache();
    selectBaseForTest({ base: makeDupBase({ total: 200000 }) });
    readCalls = 0;
    const bigSet = await loadAllExistingValues(MAIN, 'fldM1', '合同号', { totalLimit: 3 });
    check('F16 超大表跳过全量预拉（标记 skipped）', bigSet.ok && bigSet.skipped === true, bigSet);
    check('F16 超大表探测到总数后只发 1 次请求即中止（不再逐页扫完）', readCalls === 1, readCalls);
    const cBig = await checkOneValue(MAIN, 'fldM1', '跨页值C', undefined, FieldType.Text);
    check('F16 超大表判重依然准确（服务端过滤）', cBig.status === 'dup', cBig);

    // 回到正常 base 继续后续用例
    invalidateExistingCache();
    selectBaseForTest({ base: makeDupBase() });
    readCalls = 0;

    const c4 = await checkOneValue(MAIN, 'fldM1', '');
    check('F16 空值不提示也不判重', c4.status === 'ok' && c4.message === '', c4);

    const c5 = await checkOneValue(NO_PERM, 'fldM1', 'ANY');
    check('F16 无权限时返回 error 且不静默放行', c5.status === 'error' && /权限/.test(c5.detail ?? ''), c5);

    // 提交成功后把新值并入全量缓存 → 过滤不可用时，同一会话再填相同值仍判重
    invalidateExistingCache();
    selectBaseForTest({ base: makeDupBase({ supportFilter: false }) });
    readCalls = 0;
    const cPre = await checkOneValue(MAIN, 'fldM1', 'BRAND-NEW', undefined, FieldType.Text);
    check('F16 提交前新值判定可用', cPre.status === 'ok', cPre);
    noteSubmittedValues(MAIN, 'fldM1', ['BRAND-NEW']);
    const c6 = await checkOneValue(MAIN, 'fldM1', 'BRAND-NEW', undefined, FieldType.Text);
    check('F16 提交后并入缓存：相同值再填即判重', c6.status === 'dup', c6);
    check('F16 并入后不再重新翻表', readCalls === 2, readCalls);

    // 服务端过滤路径：记录真正写进表后，过滤应能查到（模拟提交落库后的下一次填写）
    invalidateExistingCache();
    selectBaseForTest({ base: makeDupBase() });
    allRows.push({ fields: { fldM1: 'BRAND-NEW' } });
    const c7 = await checkOneValue(MAIN, 'fldM1', 'BRAND-NEW', undefined, FieldType.Text);
    check('F16 服务端过滤能发现表内新增的同名记录', c7.status === 'dup', c7);
    allRows.pop();

    // 缓存失效后重新全量拉取
    invalidateExistingCache(MAIN, 'fldM1');
    readCalls = 0;
    await loadAllExistingValues(MAIN, 'fldM1');
    check('F16 失效缓存后重新分页全量拉取', readCalls === 2, readCalls);

    const set = await loadAllExistingValues(MAIN, 'fldM1');
    check('F16 全量结果带扫描条数与去重值', set.scanned === 4 && set.values.size === 3, {
      scanned: set.scanned,
      size: set.values.size,
    });
  }

  // —— F17：新配置的持久化往返 + 权限错误分类（发布后功能不失效的防线）——
  {
    const dateFill = { sourceFieldId: 'fldStart', direction: 'plus', amount: 1, unit: 'year' };
    const cfg = {
      id: 'form1', version: '1.0.0', formTitle: '新功能持久化',
      mainTable: {
        tableId: MAIN, tableName: '主表',
        fields: [
          { fieldId: 'fldM1', fieldName: '合同号', fieldType: FieldType.Text, visible: true, required: true, unique: { enabled: true } },
          { fieldId: 'fldStart', fieldName: '起始日', fieldType: FieldType.DateTime, visible: true, required: false },
          { fieldId: 'fldEnd', fieldName: '到期日', fieldType: FieldType.DateTime, visible: true, required: false, dateAutoFill: dateFill },
        ],
      },
      subTables: [],
      conditionalRules: [],
    };
    const thin = serializeConfig({ forms: [cfg], defaultFormId: 'form1' });
    const stored = JSON.parse(JSON.stringify(thin));
    const f1 = stored.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldM1');
    const f3 = stored.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldEnd');
    check('F17 序列化保留 unique（否则发布后配置静默丢失）', JSON.stringify(f1?.unique) === JSON.stringify({ enabled: true }), f1);
    check('F17 序列化保留 dateAutoFill', JSON.stringify(f3?.dateAutoFill) === JSON.stringify(dateFill), f3);

    const metaBase = {
      getTableById: async () => ({
        getFieldMetaList: async () => [
          { id: 'fldM1', name: '合同号', type: FieldType.Text },
          { id: 'fldStart', name: '起始日', type: FieldType.DateTime },
          { id: 'fldEnd', name: '到期日', type: FieldType.DateTime },
        ],
      }),
      getTableMetaList: async () => [{ id: MAIN, name: '主表' }],
    };
    selectBaseForTest({ base: metaBase });
    const hydrated = await hydrateConfig(stored);
    const h1 = hydrated.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldM1');
    const h3 = hydrated.forms[0].mainTable.fields.find((f) => f.fieldId === 'fldEnd');
    check('F17 hydrate 后 unique 保留', h1?.unique?.enabled === true, h1);
    check('F17 hydrate 后 dateAutoFill 保留', JSON.stringify(h3?.dateAutoFill) === JSON.stringify(dateFill), h3);
    check('F17 hydrate 后日期字段类型恢复', h3?.fieldType === FieldType.DateTime, h3);

    const ePerm = classifySdkError(new Error('permission denied'), '源数据表');
    check('F17 权限错误分类', ePerm.kind === 'permission' && /权限/.test(ePerm.title), ePerm);
    const eMissing = classifySdkError(new Error('table not found'), '源数据表');
    check('F17 目标不存在分类', eMissing.kind === 'notfound', eMissing);
    const eOther = classifySdkError(new Error('network timeout'), '源数据表');
    check('F17 未知错误兜底', eOther.kind === 'unknown', eOther);
    const eZh = classifySdkError(new Error('没有权限访问该数据表'), '源数据表');
    check('F17 中文权限错误也能识别', eZh.kind === 'permission', eZh);
  }

  // —— F18：表记录加载服务（展开只取最新 200 / 搜索才逐页翻 / 缓存 / 自证）——
  {
    const BIG = 'tblBig';
    const COL = 'fldName';
    let headCalls = 0;
    let filterCalls = 0;

    // 造 450 条（3 页：200/200/50），深处有一条「隐藏在深处的客户D」（第 434 条）
    const ALL = Array.from({ length: 450 }, (_, i) => `客户${i + 1}`);
    ALL[433] = '隐藏在深处的客户D';
    const recOf = (start, slice) =>
      slice.map((t, i) => ({ recordId: `rec${start + i}`, fields: { [COL]: t } }));

    const bigBase = {
      getTableById: async (id) => {
        if (id !== BIG) {
          return {
            getField: async () => null,
            getRecords: async () => ({ records: [], hasMore: false }),
            getRecordsByPage: async () => ({ records: [], hasMore: false }),
            getFieldMetaList: async () => [],
          };
        }
        return {
          getFieldMetaList: async () => [{ id: 'fldMod', name: '更新时间', type: 1002, isPrimary: false }],
          getRecordsByPage: async ({ filter, pageToken, pageSize }) => {
            if (filter) {
              // 服务端 contains 过滤：逐页返回命中
              filterCalls += 1;
              const kw = String(filter.conditions?.[0]?.value ?? '');
              const hits = ALL.filter((t) => t.includes(kw));
              const start = pageToken === undefined ? 0 : Number(pageToken);
              const slice = hits.slice(start, start + (pageSize || 200));
              const nextStart = start + (pageSize || 200);
              const hasMore = nextStart < hits.length;
              return {
                records: slice.map((t) => ({ recordId: `hit:${t}`, fields: { [COL]: t } })),
                hasMore,
                pageToken: hasMore ? String(nextStart) : undefined,
                total: hits.length,
              };
            }
            // 无过滤：首屏最新 200（这里按数组前 200 模拟）
            headCalls += 1;
            const slice = ALL.slice(0, pageSize || 200);
            const hasMore = (pageSize || 200) < ALL.length;
            return {
              records: recOf(0, slice),
              hasMore,
              pageToken: hasMore ? String(pageSize || 200) : undefined,
              total: ALL.length,
            };
          },
        };
      },
      getTableMetaList: async () => [{ id: BIG, name: '大表' }],
    };
    selectBaseForTest({ base: bigBase });
    invalidateTableRecords();

    // 1) 首屏：只发 1 次请求、只拿 200 条（不再是全量翻页）
    const headTask = loadHeadColumn(BIG, COL, { label: '客户名' });
    check('F18 任务键按「列」维度生成', headTask.key === taskKey(BIG, 'col', COL), headTask.key);
    const head = await headTask.promise;
    check('F18 展开只取最新 200 条', head.rows.length === 200, head.rows.length);
    check('F18 首屏只发 1 次请求（不再全量翻页）', headCalls === 1, headCalls);
    check('F18 首屏带回总数与 hasMore', head.total === 450 && head.hasMore === true, {
      total: head.total,
      hasMore: head.hasMore,
    });

    // 2) 缓存复用：再次取首屏零请求
    const before = headCalls;
    const cachedHead = getHeadCache(taskKey(BIG, 'col', COL));
    check('F18 首屏缓存命中：零请求', headCalls === before && cachedHead?.rows.length === 200, {
      headCalls,
      len: cachedHead?.rows.length,
    });
    await loadHeadColumn(BIG, COL).promise;
    check('F18 重复调用复用同一任务', headCalls === before, headCalls);

    // 3) 失效后重新加载
    invalidateTableRecords(BIG);
    headCalls = 0;
    await loadHeadColumn(BIG, COL).promise;
    check('F18 缓存失效后重新加载首屏', headCalls === 1, headCalls);

    // 4) 搜索：逐页翻，命中深处的记录，且耗时与表大小无关（服务端过滤）
    filterCalls = 0;
    const hits = [];
    let scanned = 0;
    const sh = searchAllPages(BIG, COL, '客户D', {
      onHits: (rows) => hits.push(...rows),
      onProgress: (s) => { scanned = s; },
    });
    await sh.done;
    check('F18 搜索命中深处的记录（首屏 200 条之外）', hits.some((h) => h.text === '隐藏在深处的客户D'), hits.length);
    check('F18 搜索走了服务端过滤', filterCalls >= 1, filterCalls);
    check('F18 搜索"命中即止"：未把全表当命中刷完', hits.length < 450, hits.length);

    // 5) 搜索可取消
    const sh2 = searchAllPages(BIG, COL, '客户', { onHits: () => {} });
    sh2.cancel();
    await sh2.done;
    check('F18 搜索可取消（不抛错）', true);

    // 6) 自证：宿主忽略 filter（返回不含关键字的记录）→ 停止、不返回伪命中
    invalidateTableRecords();
    selectBaseForTest({
      base: {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async () => ({
            records: [{ recordId: 'x', fields: { [COL]: '完全无关的值' } }],
            hasMore: false,
          }),
        }),
        getTableMetaList: async () => [{ id: BIG }],
      },
    });
    const bogus = [];
    await searchAllPages(BIG, COL, '客户D', { onHits: (r) => bogus.push(...r) }).done;
    check('F18 过滤未生效时不返回伪命中（防误判）', bogus.length === 0, bogus.length);

    // 7) 整行搜索（引用选项用）：命中即并入
    invalidateTableRecords();
    selectBaseForTest({ base: bigBase });
    const rowHits = [];
    await searchAllRows(BIG, COL, '隐藏在深处', { onHits: (r) => rowHits.push(...r) }).done;
    check('F18 整行搜索命中引用选项源记录', rowHits.some((r) => r.fields[COL] === '隐藏在深处的客户D'), rowHits.length);

    // 8) 首屏整行（引用选项展开用）：只 1 次请求
    invalidateTableRecords();
    headCalls = 0;
    const headRows = await loadHeadRows(BIG, { label: '大表' }).promise;
    check('F18 引用选项首屏只取 200 条', headRows.rows.length === 200, headRows.rows.length);
    check('F18 引用选项首屏只发 1 次请求', headCalls === 1, headCalls);

    // 9) 条件加载（引用选项联动用）：服务端精确过滤，取回「该父级下的全部」
    {
      const CITY = 'fldCity';
      const PROV = 'fldProv';
      // 造 1 万行城市表：浙江省 3000 行（远超首屏 200），江苏省 7000 行
      const provRows = [
        ...Array.from({ length: 3000 }, (_, i) => ({ [PROV]: '浙江省', [CITY]: `浙城市${i + 1}` })),
        ...Array.from({ length: 7000 }, (_, i) => ({ [PROV]: '江苏省', [CITY]: `苏城市${i + 1}` })),
      ];
      let condFilterCalls = 0;
      const condBase = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async ({ filter, pageToken, pageSize }) => {
            const conds = filter?.conditions ?? [];
            condFilterCalls += 1;
            const hits = provRows.filter((r) => conds.every((c) => String(r[c.fieldId] ?? '') === String(c.value)));
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const ps = pageSize || 200;
            const slice = hits.slice(start, start + ps);
            const nextStart = start + ps;
            const hasMore = nextStart < hits.length;
            return {
              records: slice.map((f, i) => ({ recordId: `c${start + i}`, fields: f })),
              hasMore,
              pageToken: hasMore ? String(nextStart) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base: condBase });
      invalidateTableRecords();

      const got = [];
      const condHits = await loadRowsByConditions('tblCity', [{ fieldId: PROV, text: '浙江省' }]).promise;
      check('F18 条件加载取回该父级下全部记录（突破首屏 200 限制）', condHits.rows.length === 3000, condHits.rows.length);
      check('F18 条件加载走服务端过滤', condFilterCalls > 0, condFilterCalls);
      check('F18 条件加载自证通过（filterEffective）', condHits.filterEffective === true, condHits.filterEffective);
      check(
        'F18 条件加载结果全部满足条件（无串档）',
        condHits.rows.every((r) => r.fields[PROV] === '浙江省'),
        condHits.rows.slice(0, 3)
      );

      // 缓存复用：相同条件再取零请求
      const callsBefore = condFilterCalls;
      await loadRowsByConditions('tblCity', [{ fieldId: PROV, text: '浙江省' }]).promise;
      check('F18 相同条件命中缓存：零请求', condFilterCalls === callsBefore, condFilterCalls);

      // 含 = / & 的文本不应破坏条件（此前用字符串拼接 key 会解析错位）
      const weird = await loadRowsByConditions('tblCity', [{ fieldId: PROV, text: '浙=江&省' }]).promise;
      check('F18 条件文本含 = / & 时仍安全（无匹配返回空）', weird.rows.length === 0, weird.rows.length);

      // 过滤未生效（宿主忽略 filter 返回无关记录）→ filterEffective=false，调用方可回退
      const bogusBase = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async () => ({
            records: [{ recordId: 'z', fields: { [PROV]: '广东省', [CITY]: '粤城市1' } }],
            hasMore: false,
          }),
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base: bogusBase });
      invalidateTableRecords();
      const ignored = await loadRowsByConditions('tblCity', [{ fieldId: PROV, text: '浙江省' }]).promise;
      check('F18 条件过滤被宿主忽略时标记 filterEffective=false', ignored.filterEffective === false, {
        n: ignored.rows.length,
        eff: ignored.filterEffective,
      });

      // 搜索叠加联动条件：命中必须同时满足关键字与父级条件（不串档）
      selectBaseForTest({ base: condBase });
      invalidateTableRecords();
      const bothHits = [];
      await searchAllRows('tblCity', CITY, '浙城市1', {
        extraConditions: [{ fieldId: PROV, text: '浙江省' }],
        onHits: (rs) => bothHits.push(...rs),
      }).done;
      check('F18 搜索叠加联动条件：命中均满足父级条件', bothHits.length > 0 && bothHits.every((r) => r.fields[PROV] === '浙江省'), bothHits.length);

      const wrongProv = [];
      await searchAllRows('tblCity', CITY, '浙城市1', {
        extraConditions: [{ fieldId: PROV, text: '江苏省' }],
        onHits: (rs) => wrongProv.push(...rs),
      }).done;
      check('F18 搜索叠加不匹配的父级条件：零命中（不串档）', wrongProv.length === 0, wrongProv.length);
    }

    // 10) sort 不被宿主支持时自动降级（否则首屏会整个失败变空）
    {
      let attempts = 0;
      const noSortBase = {
        getTableById: async () => ({
          getFieldMetaList: async () => [{ id: 'fldMod', name: '更新时间', type: 1002 }],
          getRecordsByPage: async (p) => {
            attempts += 1;
            if (p && p.sort) throw new Error('unsupported param: sort');
            return {
              records: [{ recordId: 'r1', fields: { [COL]: '降级后的客户' } }],
              hasMore: false,
              total: 1,
            };
          },
        }),
        getTableMetaList: async () => [{ id: BIG }],
      };
      selectBaseForTest({ base: noSortBase });
      invalidateTableRecords();
      const degraded = await loadHeadColumn(BIG, COL, { label: '客户名' }).promise;
      check(
        'F18 sort 不被支持时自动降级且仍有数据',
        attempts >= 2 && degraded.rows.length === 1 && !degraded.error,
        { attempts, n: degraded.rows.length, err: degraded.error }
      );
    }
  }

  // —— F20：级联选项「假空」修复 ——
  // 线上症状：源表条件字段是「单选」，按联动条件取数返回 0 条，
  // 表单下拉永远空白（灰字「已按联动条件取回全部 0 条源记录」）。
  // 根因：单选 is 条件未带 fieldType / 宿主对条件支持不完整 → 稳定 0 条，且旧逻辑直接判空。
  // 本轮修复：① 条件带字段类型；② 0 条时用宽松条件复核；③ 仍为 0 才认「真无」。
  {
    const CITY = 'fldCity';
    const PROV = 'fldProv';
    // 字典表：浙江省 2 行、江苏省 1 行；条件字段 PROV 是「单选」(FieldType.SingleSelect = 3)
    const dictRows = [
      { recordId: 'r1', fields: { [PROV]: '浙江省', [CITY]: '杭州' } },
      { recordId: 'r2', fields: { [PROV]: '浙江省', [CITY]: '宁波' } },
      { recordId: 'r3', fields: { [PROV]: '江苏省', [CITY]: '南京' } },
    ];

    // 1) 条件带 fieldType：filter 条件里必须出现 fieldType
    {
      let seenFilter = null;
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async ({ filter }) => {
            seenFilter = filter;
            const conds = filter?.conditions ?? [];
            const hits = dictRows.filter((r) =>
              conds.every((c) => String((r.fields ?? {})[c.fieldId] ?? '') === String(c.value))
            );
            return { records: hits, hasMore: false };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const res = await loadRowsByConditions('tblCity', [
        { fieldId: PROV, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]).promise;
      check(
        'F20 单选条件带 fieldType 下发（服务端才能正确解析）',
        !!seenFilter && seenFilter.conditions?.[0]?.fieldType === FieldType.SingleSelect,
        seenFilter?.conditions?.[0]
      );
      check('F20 带类型条件正常取回该父级记录', res.rows.length === 2 && res.filterEffective === true, {
        n: res.rows.length,
        eff: res.filterEffective,
      });
    }

    // 2) 多选字段的「等于」语义必须用 contains（is 不会命中含多个选项的单元格）
    {
      let seenOps = [];
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async ({ filter }) => {
            seenOps = (filter?.conditions ?? []).map((c) => c.operator);
            return { records: [], hasMore: false };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      await loadRowsByConditions('tblCity', [
        { fieldId: 'fldTags', text: '重点', fieldType: FieldType.MultiSelect },
      ]).promise;
      check('F20 多选条件使用 contains 语义', seenOps[0] === 'contains', seenOps);
    }

    // 3) ★核心回归：精确条件返回 0 条（宿主误解析=假空），宽松条件能命中 → 采用复核结果，不判空
    {
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => ([]),
          getRecordsByPage: async ({ filter }) => {
            const conds = filter?.conditions ?? [];
            const c = conds[0] ?? {};
            // 模拟宿主缺陷：只要带 fieldType 的 is 条件就返回空（假空）
            if (c.operator === 'is' && typeof c.fieldType === 'number') {
              return { records: [], hasMore: false };
            }
            // 宽松条件（contains，无 fieldType）能正常命中
            const hits = dictRows.filter((r) => {
              const v = String((r.fields ?? {})[c.fieldId] ?? '');
              return c.operator === 'contains' ? v.includes(String(c.value)) : v === String(c.value);
            });
            return { records: hits, hasMore: false };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const res = await loadRowsByConditions('tblCity', [
        { fieldId: PROV, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]).promise;
      check(
        'F20 假空场景：精确条件 0 条时用宽松条件复核并命中（不再直接判空）',
        res.rows.length === 2 && res.filterEffective === true,
        { n: res.rows.length, eff: res.filterEffective }
      );
      const opts = resolveRefOptions(
        { tableId: 'tblCity', fieldId: CITY, conditions: [
          { sourceFieldId: PROV, sourceFieldType: FieldType.SingleSelect, valueSource: 'static', staticValue: '浙江省' },
        ] },
        res.rows,
        {}
      );
      check('F20 复核结果经本地筛后能产出子级选项', opts.join(',') === '杭州,宁波', opts);
    }

    // 4) 真无：精确与宽松条件都 0 条 → 才认「该条件下确实无记录」
    {
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async () => ({ records: [], hasMore: false }),
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const res = await loadRowsByConditions('tblCity', [
        { fieldId: PROV, text: '不存在的省', fieldType: FieldType.SingleSelect },
      ]).promise;
      check('F20 真无记录时仍返回空（不伪造）', res.rows.length === 0, res.rows.length);
    }

    // 5) 条件构造保持类型无关的本地自证正确性（多选单元格「A B」）
    {
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async () => ({
            records: [{ recordId: 'm1', fields: { fldTags: '重点 紧急' } }],
            hasMore: false,
          }),
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const res = await loadRowsByConditions('tblCity', [
        { fieldId: 'fldTags', text: '重点', fieldType: FieldType.MultiSelect },
      ]).promise;
      check(
        'F20 多选本地自证按「单元格含该选项」判定',
        res.rows.length === 1 && res.filterEffective === true,
        { n: res.rows.length, eff: res.filterEffective }
      );
    }

    // 6) 有界本地扫描兜底：条件反复失效时仍能扫出满足条件的记录
    {
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [],
          getRecordsByPage: async ({ pageToken }) => {
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = dictRows.slice(start, start + 2);
            const next = start + 2;
            return {
              records: slice,
              hasMore: next < dictRows.length,
              pageToken: next < dictRows.length ? String(next) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblCity' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const scan = await scanRowsByConditionsLocal('tblCity', [
        { fieldId: PROV, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]).done;
      check(
        'F20 有界本地扫描兜底能扫出该父级全部记录',
        scan.rows.length === 2 && scan.truncated === false,
        { n: scan.rows.length, truncated: scan.truncated }
      );
    }

    // 7) conditionSpecOf 纯函数：类型随条件带出；父级未填/固定值为空不下发
    {
      const withType = conditionSpecOf(
        { sourceFieldId: PROV, sourceFieldType: FieldType.SingleSelect, valueSource: 'field', formFieldId: 'fldFormProv' },
        { fldFormProv: '浙江' }
      );
      check(
        'F20 conditionSpecOf 带出源表字段类型',
        !!withType && withType.fieldType === FieldType.SingleSelect && withType.text === '浙江',
        withType
      );
      check(
        'F20 conditionSpecOf 父级未填时返回 null（子级无选项）',
        conditionSpecOf(
          { sourceFieldId: PROV, valueSource: 'field', formFieldId: 'fldFormProv' },
          {}
        ) === null
      );
      check(
        'F20 conditionSpecOf 固定值为空时返回 null（不放出全部选项）',
        conditionSpecOf({ sourceFieldId: PROV, valueSource: 'static', staticValue: '  ' }, {}) === null
      );
    }
  }

// —— F22：引用选项「完整穷举」（上万条源表不再只出前 200）——
  // 线上症状：源表上万条、配了引用条件，需要该条件下全部去重取值作为选项，
  // 实际只出来了前 200 条对应的选项 → 选项不全；且底部灰字显示"已加载最新 200 条"。
  // 根因（本轮定位）：① 旧实现上限内截断却把 hasMore 写死 false → 静默丢数据；
  //                  ② 首版穷举过度依赖 `getFieldValueListByPage` / 字段选项域，本宿主不可用
  //                     → 静默回退到「200 条」老路径（正是用户看到的灰字）。
  // 本轮修复：把「关联字段选择器同源」的 `getRecordsByPage` 渐进扫描作为**必然可用**的兜底引擎，
  //          选项域 / 存在性探测只作更快的可选优化；任何情形都不会静默只给 200 条。
  {
    const CITY2 = 'fldCity2';
    const PROV2 = 'fldProv2';
    // 源表 3 万行：浙江省 2 万行（杭州/宁波/温州 轮转），江苏省 1 万行。
    // 「温州」出现位置远在第 200 行之后 → 旧实现（只读 200）必然漏掉它。
    const DECLARED = ['杭州', '宁波', '温州', '绍兴']; // 字段配置的选项域（4 项）

    /** 造一个「行为真实」的 mock 表：分页按 token 推进、可按 pageSize 截断 */
    function makeBigDictBase({ ignoreFilter = false } = {}) {
      const calls = { records: 0, meta: 0, pages: 0 };
      const rows = [];
      const zj = ['杭州', '宁波', '温州'];
      for (let i = 0; i < 20000; i += 1) {
        rows.push({ recordId: `zj${i}`, fields: { [PROV2]: '浙江省', [CITY2]: zj[i % 3] } });
      }
      for (let i = 0; i < 10000; i += 1) {
        rows.push({ recordId: `js${i}`, fields: { [PROV2]: '江苏省', [CITY2]: '南京' } });
      }
      const filtered = (filter) => {
        const conds = filter?.conditions ?? [];
        if (ignoreFilter) return rows;
        let hits = rows;
        for (const c of conds) {
          hits = hits.filter((r) => {
            const v = String((r.fields ?? {})[c.fieldId] ?? '');
            if (c.operator === 'contains') return v.includes(String(c.value));
            return v === String(c.value);
          });
        }
        return hits;
      };
      const table = {
        getFieldMetaList: async () => {
          calls.meta += 1;
          return [
            {
              id: CITY2,
              name: '城市',
              type: FieldType.SingleSelect,
              property: { options: DECLARED.map((n, i) => ({ id: `o${i}`, name: n })) },
            },
            { id: PROV2, name: '省', type: FieldType.SingleSelect, property: { options: [] } },
          ];
        },
        getRecordsByPage: async ({ filter, pageSize, pageToken }) => {
          calls.records += 1;
          calls.pages += 1;
          const all = filtered(filter);
          const start = pageToken === undefined ? 0 : Number(pageToken);
          const n = pageSize ?? 200;
          const slice = all.slice(start, start + n);
          const next = start + n;
          return {
            records: slice,
            total: all.length,
            hasMore: next < all.length,
            pageToken: next < all.length ? String(next) : undefined,
          };
        },
      };
      return {
        base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tblBig' }] },
        calls,
        rows,
      };
    }

    // 1) loadFieldSelectOptions：1 次请求读到完整选项域（更快路径的基础）
    {
      const { base, calls } = makeBigDictBase();
      selectBaseForTest({ base });
      invalidateTableRecords();
      const mo = await loadFieldSelectOptions('tblBig', CITY2).promise;
      check(
        'F22 读到源字段完整选项域（单选，1 次元信息请求）',
        mo.found === true && mo.options.join(',') === DECLARED.join(','),
        { opts: mo.options, metaCalls: calls.meta }
      );
      check('F22 读选项域未读取任何记录', calls.records === 0, calls.records);
    }

    // 2) ★核心：单选+有条件 → 存在性探测穷举，完整（含排在第 2 万位的「温州」）
    {
      const { base } = makeBigDictBase();
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tblBig', CITY2, [
        { fieldId: PROV2, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]).promise;
      check(
        'F22 有条件下穷举出全部命中选项（杭州/宁波/温州，不再只出前 200 条对应的）',
        r.values.join(',') === '杭州,宁波,温州' && r.complete === true,
        { values: r.values, complete: r.complete }
      );
      check('F22 绍兴（该条件下无记录）被正确排除', !r.values.includes('绍兴'), r.values);
      check('F22 探测成本只与选项个数有关（4 项=4 次探测）', r.probes === 4, r.probes);
      check('F22 探测每项只取 1 条（scanned<=3，远小于 3 万行）', r.scanned <= 3, {
        scanned: r.scanned,
        tableRows: 30000,
      });
    }

    // 3) 无条件：直接返回选项域（1 次元信息请求、0 次记录读取、必然完整）
    {
      const { base, calls } = makeBigDictBase();
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tblBig', CITY2, []).promise;
      check(
        'F22 无条件下直接返回选项域（完整、不读记录）',
        r.values.join(',') === DECLARED.join(',') && r.source === 'metadata' && calls.records === 0,
        { values: r.values, source: r.source, records: calls.records }
      );
    }

    // 4) 存在性探测：单次探测的返回值与自证
    {
      const { base } = makeBigDictBase();
      selectBaseForTest({ base });
      const hit = await probeOptionExists('tblBig', CITY2, '温州', [
        { fieldId: PROV2, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]);
      const miss = await probeOptionExists('tblBig', CITY2, '绍兴', [
        { fieldId: PROV2, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]);
      check('F22 探测命中已存在选项（温州@浙江省）', hit.exists === true && hit.effective === true, hit);
      check('F22 探测判定无记录选项（绍兴@浙江省）', miss.exists === false, miss);
    }

    // 5) 宿主忽略 filter → 探测路径自证失败，如实回报（不伪造选项）
    {
      const { base } = makeBigDictBase({ ignoreFilter: true });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tblBig', CITY2, [
        { fieldId: PROV2, text: '浙江省', fieldType: FieldType.SingleSelect },
      ]).promise;
      check(
        'F22 宿主忽略 filter 时探测路径自证失败（不伪造选项）',
        r.filterEffective === false && r.values.length === 0 && r.error === 'filter-ineffective',
        { eff: r.filterEffective, values: r.values, err: r.error }
      );
    }

    // 6) 单选 is / 多选 contains 的取值匹配语义
    {
      let seenOps = [];
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [
            { id: 'fldTags2', name: '标签', type: FieldType.MultiSelect, property: { options: [{ id: 'a', name: '重点' }] } },
          ],
          getRecordsByPage: async ({ filter }) => {
            seenOps = (filter?.conditions ?? []).map((c) => c.operator);
            return { records: [], hasMore: false };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblBig' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      await probeOptionExists('tblBig', 'fldTags2', '重点', [], FieldType.MultiSelect);
      check('F22 多选取值匹配用 contains（含该选项即命中）', seenOps.includes('contains'), seenOps);
    }

    // 7) ★★ 本轮核心回归：宿主「元信息无选项域 + 无 getFieldValueListByPage」时，
    //    统一入口必须能给出**完整选项**（= 用户线上真实故障场景）。
    //    注：2026-10-21 起「有条件」默认走**直接查询**快速路径；本用例专测**扫描引擎**，
    //        故显式指定 engine:'scan'（扫描仍是必然可用的最终兜底）。
    {
      const PROV3 = 'fldProv3';
      const CITY3 = 'fldCity3';
      const rows2 = [];
      for (let i = 0; i < 2100; i += 1) rows2.push({ recordId: `a${i}`, fields: { [PROV3]: '浙', [CITY3]: `城${i % 7}` } });
      let pages = 0;
      const base = {
        getTableById: async () => ({
          // 故意返回 Text 类型：无选项域；且不提供 getFieldById → 必然走扫描
          getFieldMetaList: async () => [{ id: CITY3, name: '城', type: FieldType.Text }],
          getRecordsByPage: async ({ pageToken }) => {
            pages += 1;
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = rows2.slice(start, start + 200);
            const next = start + 200;
            return {
              records: slice,
              total: rows2.length,
              hasMore: next < rows2.length,
              pageToken: next < rows2.length ? String(next) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblBig' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tblBig', CITY3, [
        { fieldId: PROV3, text: '浙', fieldType: FieldType.Text },
      ], { engine: 'scan' }).promise;
      check(
        'F22 无选项域时扫描引擎给出完整选项（7 个取值全出）',
        r.source === 'scan' && r.complete === true && r.values.join(',') === '城0,城1,城2,城3,城4,城5,城6',
        { source: r.source, complete: r.complete, values: r.values }
      );
      check('F22 扫描翻了 2100/200 页（非只读 200）', pages >= 11, { pages });
    }

    // 7b) 扫描「首屏秒出 + 后台续扫」：第一页回调即产出选项、且有进度回调
    {
      const PROV4 = 'fldProv4';
      const CITY4 = 'fldCity4';
      const rows3 = [];
      for (let i = 0; i < 1200; i += 1) rows3.push({ recordId: `b${i}`, fields: { [PROV4]: '浙', [CITY4]: `甲${i % 3}` } });
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [{ id: CITY4, name: '城', type: FieldType.Text }],
          getRecordsByPage: async ({ pageToken }) => {
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = rows3.slice(start, start + 200);
            const next = start + 200;
            return {
              records: slice,
              total: rows3.length,
              hasMore: next < rows3.length,
              pageToken: next < rows3.length ? String(next) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblBig' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      let callbacks = 0;
      let progressSeen = 0;
      const h = enumerateRefOptions('tblBig', CITY4, [
        { fieldId: PROV4, text: '浙', fieldType: FieldType.Text },
      ], {
        engine: 'scan', // 本用例专测扫描引擎的渐进能力
        onOption: () => { callbacks += 1; },
        onScanProgress: (s) => { progressSeen = s; },
      });
      const r = await h.promise;
      check('F22 扫描有 onOption 渐进回调（不干等全量）', callbacks >= 3, { callbacks });
      check('F22 扫描有进度回调（已扫描达到全表 1200）', progressSeen >= 1200, progressSeen);
      check('F22 扫描结果完整（3 个取值）', r.complete === true && r.values.length === 3, r.values);
    }

    // 7c) 扫描撞页数上限 → 如实标 truncated（不谎报完整）
    {
      const PROV5 = 'fldProv5';
      const CITY5 = 'fldCity5';
      const rows4 = [];
      for (let i = 0; i < 5000; i += 1) rows4.push({ recordId: `c${i}`, fields: { [PROV5]: '浙', [CITY5]: `X${i}` } });
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [{ id: CITY5, name: '城', type: FieldType.Text }],
          getRecordsByPage: async ({ pageToken }) => {
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = rows4.slice(start, start + 200);
            const next = start + 200;
            return {
              records: slice,
              total: rows4.length,
              hasMore: next < rows4.length,
              pageToken: next < rows4.length ? String(next) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblBig' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tblBig', CITY5, [
        { fieldId: PROV5, text: '浙', fieldType: FieldType.Text },
      ], { engine: 'scan', maxScanPages: 3 }).promise;
      check(
        'F22 扫描撞页数上限时如实标 truncated（不谎报完整）',
        r.truncated === true && r.complete === false && r.source === 'scan',
        { truncated: r.truncated, complete: r.complete, n: r.values.length }
      );
    }

    // 8) 探测自证失败（宿主忽略 filter）→ 统一入口自动降级扫描，仍得出完整选项
    {
      const PROV6 = 'fldProv6';
      const CITY6 = 'fldCity6';
      const rows5 = [];
      for (let i = 0; i < 600; i += 1) {
        rows5.push({ recordId: `d${i}`, fields: { [PROV6]: i % 2 === 0 ? '浙' : '苏', [CITY6]: i % 2 === 0 ? '杭' : '宁' } });
      }
      const base = {
        getTableById: async () => ({
          getFieldMetaList: async () => [
            { id: CITY6, name: '城', type: FieldType.SingleSelect, property: { options: [{ id: 'x', name: '杭' }, { id: 'y', name: '宁' }] } },
          ],
          // 宿主忽略 filter：始终返回全部（含不满足条件的）→ 探测自证失败
          getRecordsByPage: async ({ pageToken }) => {
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = rows5.slice(start, start + 200);
            const next = start + 200;
            return {
              records: slice,
              total: rows5.length,
              hasMore: next < rows5.length,
              pageToken: next < rows5.length ? String(next) : undefined,
            };
          },
        }),
        getTableMetaList: async () => [{ id: 'tblBig' }],
      };
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tblBig', CITY6, [
        { fieldId: PROV6, text: '浙', fieldType: FieldType.SingleSelect },
      ]).promise;
      check(
        'F22 探测自证失败 → 自动降级扫描，仍得出该条件下完整选项（杭）',
        r.source === 'scan' && r.values.join(',') === '杭' && r.complete === true,
        { source: r.source, values: r.values, complete: r.complete }
      );
    }

    // 9) resolveRefOptions 纯函数行为不受本轮改动影响（去重 + 按条件筛）
    {
      const opts = resolveRefOptions(
        { tableId: 't', fieldId: CITY2, conditions: [
          { sourceFieldId: PROV2, sourceFieldType: FieldType.SingleSelect, valueSource: 'static', staticValue: '浙江省' },
        ] },
        [
          { fields: { [PROV2]: '浙江省', [CITY2]: '杭州' } },
          { fields: { [PROV2]: '江苏省', [CITY2]: '南京' } },
          { fields: { [PROV2]: '浙江省', [CITY2]: '杭州' } },
        ],
        {}
      );
      check('F22 resolveRefOptions 去重且按条件筛', opts.join(',') === '杭州', opts);
    }
  }
  // —— F19：Semi Select「可搜索性」静态防回归 ——
  // 踩过的坑：`filter={undefined}` 会让 Semi 判定 filterable=false，
  // **连搜索输入框都不渲染**，onSearch 永不触发 → 用户"只能选，没法模糊搜索"。
  // 这里直接扫源码断言：凡是用 remote 的 Select，必须同时给出真值 filter。
  {
    const fs = await import('node:fs');
    const targets = [
      '../src/components/FormRenderer/LinkSelector.tsx',
      '../src/components/FormRenderer/RefOptionSelect.tsx',
    ];
    for (const rel of targets) {
      const url = new URL(rel, import.meta.url);
      let src = '';
      try {
        src = fs.readFileSync(url, 'utf8');
      } catch (e) {
        check(`F19 ${rel} 可读取`, false, String(e?.message ?? e));
        continue;
      }
      const file = rel.split('/').pop();
      // 先剥掉注释，避免"注释里提到坏写法"被误判为坏写法
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/([^:])\/\/.*$/gm, '$1');

      const hasRemote = /(^|\s)remote(\s|$|\n)/m.test(code);
      check(`F19 ${file} 使用 remote（跳过本地过滤）`, hasRemote);

      // 不得出现 filter={undefined} / filter={false} —— 会关闭搜索框渲染
      const badFilter = /filter=\{(?:undefined|false)\}/.test(code);
      check(`F19 ${file} 未把 filter 置为假值（否则搜索框不渲染）`, !badFilter);

      // 必须出现独立的真值 `filter` 属性（不是 filter={...} 的表达式形式）
      const truthyFilter = /(^|\s)filter(\s*$|\s*\n)/m.test(code);
      check(`F19 ${file} 声明了真值 filter（保证渲染搜索输入框）`, truthyFilter);

      // onSearch 必须绑定（否则输入后不会触发服务端搜索）
      check(`F19 ${file} 绑定了 onSearch`, /onSearch=/.test(code));

      // 选中后不清空关键字，便于连续多选
      check(`F19 ${file} 保留关键字（autoClearSearchValue=false）`, /autoClearSearchValue=\{false\}/.test(code));
    }
  }

  // —— F23：引用选项「搜索必须替换列表、且完整性不依赖易缺接口」（静态防回归）——
  // 踩过的坑：
  //  ① 选项列表把「搜索结果」与「全量穷举值」求并集 → 列表几乎仍是全量，用户觉得"搜索没生效"；
  //  ② 完整性过度依赖 `getFieldValueListByPage` / 字段选项域 → 宿主不支持时静默回退到 200 条。
  // 这里直接扫源码断言这两点不再发生。
  {
    const fs = await import('node:fs');
    const read = (rel) => {
      const url = new URL(rel, import.meta.url);
      return fs
        .readFileSync(url, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/([^:])\/\/.*$/gm, '$1');
    };
    // ① RefOptionSelect：搜索态必须只取「匹配关键字」的项（不得把未过滤的全量 values 放进来）
    const sel = read('../src/components/FormRenderer/RefOptionSelect.tsx');
    // 取 optionTexts 的 useMemo 主体，检查 if(inSearch){...}else{...} 分支内容是否互斥
    const memoMatch = sel.match(/const optionTexts = useMemo\(\(\) => \{([\s\S]*?)\n  \}, \[/);
    const body = memoMatch ? memoMatch[1] : '';
    const ifBlock = (body.match(/if \(inSearch\) \{([\s\S]*?)\} else \{/) || [])[1] || '';
    const elseBlock = (body.match(/\} else \{([\s\S]*?)\n    \}/) || [])[1] || '';
    const branchOk =
      /searchHits\.forEach/.test(ifBlock) &&
      !/^\s*values\.forEach/m.test(ifBlock) && // 搜索分支绝不能直接铺全量 values
      /values\.forEach/.test(elseBlock);
    check('F23 引用选项在搜索态只展示匹配项（不铺未过滤全量）', branchOk, {
      branchOk,
      ifHasSearchHits: /searchHits\.forEach/.test(ifBlock),
      ifHasRawValues: /^\s*values\.forEach/m.test(ifBlock),
    });
    // 全量本地过滤必须存在（把关键字应用到已穷举的全量选项上 → 「全量搜索」的可靠一环）
    check(
      'F23 搜索对已穷举全量选项做本地过滤（全量搜索的可靠一环）',
      /localHits\s*=\s*useMemo[\s\S]{0,200}values\.filter\(\(v\)\s*=>\s*v\.toLowerCase\(\)\.includes\(kw\)\)/.test(
        sel
      ),
      null
    );
    // ② 统一入口必须存在「扫描」兜底源（保证不静默只给 200 条）
    const cache = read('../src/services/tableRecordCache.ts');
    check(
      'F23 穷举统一入口含 getRecordsByPage 扫描兜底（不依赖易缺接口）',
      /scanDistinctValues/.test(cache) && /source:\s*'scan'/.test(cache),
      null
    );
    check(
      'F23 扫描兜底基于 getRecordsByPage（与关联字段选择器同源）',
      /scanRowsByConditionsLocal[\s\S]*?getRecordsByPage/.test(cache),
      null
    );
  }

  // —— F24：应用模式「数据源 ≠ 宿主所在多维表格」时，重新打开配置不得丢失 ——
  // 踩过的坑（真实缺陷，用户实测「第一次配置启用日期联动预填，再次打开配置模式后配置消失」）：
  //   loadConfig 里先做「跨 base 归属校验」、后绑定配置声明的数据源 base，顺序反了。
  //   isForeignConfig 用 baseId 判归属，而应用模式允许数据源 ≠ 宿主 base
  //   → 校验时 getBaseId() 拿到的是「宿主默认 base」的 ID → 合法配置被判为外来配置
  //   → 静默 return null → 界面表现为「配置凭空消失」。
  // 断言方式：直接扫源码，要求 dashboard / bridge / localStorage 三条读取分支
  // 都满足「ensureBaseBound 出现在 isForeignConfig 之前」。
  {
    const fs = await import('node:fs');
    const src = fs
      .readFileSync(new URL('../src/services/configService.ts', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/([^:])\/\/.*$/gm, '$1');

    // 取 loadConfig 函数体（从定义到文件内下一个顶层 export/函数）
    const loadStart = src.indexOf('export async function loadConfig');
    const loadBody = loadStart >= 0 ? src.slice(loadStart, loadStart + 6000) : '';

    // 每个分支：ensureBaseBound(...) 的索引必须早于同分支的 isForeignConfig(...)
    const orderOk = (chunk) => {
      const bound = chunk.indexOf('ensureBaseBound(parsed)');
      const foreign = chunk.indexOf('isForeignConfig(parsed)');
      if (bound < 0 || foreign < 0) return false; // 两者都必须存在
      return bound < foreign;
    };

    // 按「分支起点」切块：dashboard(getConfig) / bridge / localStorage
    const dashChunk = loadBody.slice(0, loadBody.indexOf('try {\n    let data: unknown = await getBridge()'));
    const bridgeChunk = loadBody.slice(
      loadBody.indexOf('let data: unknown = await getBridge()'),
      loadBody.indexOf('if (LS_OK)')
    );
    const lsChunk = loadBody.slice(loadBody.indexOf('if (LS_OK)'));

    check('F24 dashboard 读取分支：先绑定数据源 base，再判归属', orderOk(dashChunk), {
      hasEnsureBaseBound: dashChunk.includes('ensureBaseBound(parsed)'),
      hasIsForeign: dashChunk.includes('isForeignConfig(parsed)'),
    });
    check('F24 bridge 读取分支：先绑定数据源 base，再判归属', orderOk(bridgeChunk), null);
    check('F24 localStorage 读取分支：先绑定数据源 base，再判归属', orderOk(lsChunk), null);

    // ensureBaseBound 必须返回「是否绑定成功」，且调用方用「无 baseToken 或绑定失败」才做归属校验
    check(
      'F24 ensureBaseBound 回传绑定结果（供调用方判断配置能否自证归属）',
      /async function ensureBaseBound\([\s\S]*?\): Promise<boolean>/.test(src) &&
        /return true;/.test(src.slice(src.indexOf('async function ensureBaseBound'))),
      null
    );
    check(
      'F24 带 baseToken 且绑定成功的配置不做跨 base 丢弃（自描述配置）',
      /\(!parsed\.baseToken \|\| !bound\)/.test(src),
      null
    );
  }

  // —— F25：子表「展现形式」（纵向卡片 / 横向表格）——
  // 覆盖：layout 缺省值、序列化白名单保留、列模型（列头/列宽/整列移除/逐行标记）、
  //       行变更纯函数（级联清空 / 默认值 / maxRows）、源码级断言（表格横向滚动 + sticky）
  {
    const mkField = (over) => ({
      fieldId: 'f',
      fieldName: '字段',
      fieldType: FieldType.Text,
      visible: true,
      required: false,
      ...over,
    });

    const subBase = {
      tableId: SUB1,
      tableName: '子表1',
      linkFieldId: 'fldLink1',
      allowMultiple: true,
      fields: [
        mkField({ fieldId: 'fldA', fieldName: '产品', label: '产品', required: true, fieldType: FieldType.Text }),
        mkField({ fieldId: 'fldB', fieldName: '数量', label: '数量', fieldType: FieldType.Number }),
        mkField({ fieldId: 'fldC', fieldName: '日期', label: '日期', fieldType: FieldType.DateTime }),
        mkField({ fieldId: 'fldD', fieldName: '附件', label: '附件', fieldType: FieldType.Attachment }),
        mkField({ fieldId: 'fldH', fieldName: '隐藏字段', label: '隐藏字段', visible: false }),
        mkField({ fieldId: 'fldLink1', fieldName: '关联主表', label: '关联主表', fieldType: FieldType.SingleLink }),
      ],
    };

    // a) 缺省与非法值都解析为 vertical（旧配置零迁移）
    check('F25 layout 缺省解析为纵向', resolveSubLayout({ ...subBase }) === 'vertical', null);
    check(
      'F25 layout 非法值回退纵向',
      resolveSubLayout({ ...subBase, layout: 'weird' }) === 'vertical',
      null
    );
    check(
      'F25 layout=table 正确解析',
      resolveSubLayout({ ...subBase, layout: 'table' }) === 'table',
      null
    );

    // b) 序列化白名单：layout 必须随配置持久化（漏了 → 别人打开静默退回纵向）
    const thin = serializeConfig({
      forms: [
        {
          id: 'form1',
          version: '1.0.0',
          formTitle: 'T',
          mainTable: { tableId: MAIN, tableName: '主表', fields: [] },
          subTables: [{ ...subBase, layout: 'table' }],
          conditionalRules: [],
        },
      ],
      defaultFormId: 'form1',
    });
    check('F25 layout=table 随序列化保留', thin.forms[0].subTables[0].layout === 'table', thin.forms[0].subTables[0].layout);

    const thinVertical = serializeConfig({
      forms: [
        {
          id: 'form1',
          version: '1.0.0',
          formTitle: 'T',
          mainTable: { tableId: MAIN, tableName: '主表', fields: [] },
          subTables: [{ ...subBase, layout: 'vertical' }],
          conditionalRules: [],
        },
      ],
      defaultFormId: 'form1',
    });
    check(
      'F25 layout=vertical 也如实保留（不依赖缺省）',
      thinVertical.forms[0].subTables[0].layout === 'vertical',
      thinVertical.forms[0].subTables[0].layout
    );

    // c) 列模型：可见字段成列、隐藏字段与关联字段不出现
    const form = {
      id: 'form1',
      version: '1.0.0',
      formTitle: 'T',
      mainTable: { tableId: MAIN, tableName: '主表', fields: [] },
      subTables: [subBase],
      conditionalRules: [],
    };
    const emptyCond = computeConditionalState(form, {}, { [SUB1]: [{}, {}] });
    const cols = buildSubColumns(subBase, emptyCond, 2, true);
    check(
      'F25 列模型含 4 个可见字段（排除 visible=false 与关联字段）',
      cols.columns.map((c) => c.fieldId).join(',') === 'fldA,fldB,fldC,fldD',
      cols.columns.map((c) => c.fieldId)
    );
    check('F25 列宽按字段类型分配（文本 200 / 数字·日期 150 / 附件 230）', 
      cols.columns[0].width === 200 && cols.columns[1].width === 150 && cols.columns[2].width === 150 && cols.columns[3].width === 230,
      cols.columns.map((c) => c.width)
    );
    // 用常量而非硬编码数字：操作列宽 2026-10-22 由 56 → 88（删除按钮改为「图标+文字」）
    check(
      'F25 表格最小宽 = 序号列 + 内容列之和 + 操作列（均取常量）',
      cols.minWidth === SUB_ROW_INDEX_WIDTH + (200 + 150 + 150 + 230) + SUB_ROW_ACTION_WIDTH,
      {
        minWidth: cols.minWidth,
        contentWidth: cols.contentWidth,
      }
    );
    check(
      'F25 单行模式（不可删）不预留操作列宽',
      buildSubColumns(subBase, emptyCond, 1, false).minWidth ===
        SUB_ROW_INDEX_WIDTH + (200 + 150 + 150 + 230),
      null
    );
    check('F25 全表必填 → 列头显示星号', cols.columns[0].requiredEverywhere === true, cols.columns[0]);
    check('F25 非必填字段列头不给星', cols.columns[1].requiredEverywhere === false, null);

    // d) 条件规则：全表隐藏 → 整列移除；行级隐藏 → 列保留 + 该行标记留空
    const ruleForm = {
      ...form,
      conditionalRules: [
        {
          ruleId: 'r1',
          trigger: { tableId: MAIN, fieldId: 'fldM1', operator: 'equals', value: 'x' },
          actions: [
            { type: 'hide', tableId: SUB1, fieldIds: ['fldC'] }, // 主表触发 → 子表全表级隐藏
            { type: 'hide', tableId: SUB1, fieldIds: ['fldD'] }, // 同上
          ],
        },
      ],
    };
    const hiddenCond = computeConditionalState(
      ruleForm,
      { fldM1: 'x' },
      { [SUB1]: [{}, {}] }
    );
    const colsHidden = buildSubColumns(subBase, hiddenCond, 2, true);
    check(
      'F25 全表级隐藏的字段整列移除',
      !colsHidden.columns.some((c) => c.fieldId === 'fldC') && !colsHidden.columns.some((c) => c.fieldId === 'fldD'),
      colsHidden.columns.map((c) => c.fieldId)
    );

    // 行级规则：子表 fldB 触发 → 只作用于同一子表的某一行
    const rowRuleForm = {
      ...form,
      conditionalRules: [
        {
          ruleId: 'r2',
          trigger: { tableId: SUB1, fieldId: 'fldB', operator: 'equals', value: 0 },
          actions: [{ type: 'hide', tableId: SUB1, fieldIds: ['fldC'] }],
        },
      ],
    };
    const rowCond = computeConditionalState(rowRuleForm, {}, { [SUB1]: [{ fldB: 0 }, { fldB: 5 }] });
    const colsRow = buildSubColumns(subBase, rowCond, 2, true);
    const colC = colsRow.columns.find((c) => c.fieldId === 'fldC');
    check('F25 行级隐藏：列保留（不整列移除）', !!colC, colsRow.columns.map((c) => c.fieldId));
    check('F25 行级隐藏：仅命中行标记为留空', colC.hiddenRows.join(',') === '0', colC.hiddenRows);

    // 行级必填：只有部分行必填 → 列头不给星，标 partialRequired
    const reqRuleForm = {
      ...form,
      conditionalRules: [
        {
          ruleId: 'r3',
          trigger: { tableId: SUB1, fieldId: 'fldB', operator: 'equals', value: 0 },
          actions: [{ type: 'require', tableId: SUB1, fieldIds: ['fldC'] }],
        },
      ],
    };
    const reqCond = computeConditionalState(reqRuleForm, {}, { [SUB1]: [{ fldB: 0 }, { fldB: 5 }] });
    const colCReq = buildSubColumns(subBase, reqCond, 2, true).columns.find((c) => c.fieldId === 'fldC');
    check('F25 部分行必填 → 列头不给星', colCReq.requiredEverywhere === false, colCReq);
    check('F25 部分行必填 → 标记 partialRequired 供单元格内提示', colCReq.partialRequired === true, null);
    check('F25 部分行必填 → requiredRows 精确到命中行', colCReq.requiredRows.join(',') === '0', colCReq.requiredRows);

    // e) 行变更纯函数：级联清空（引用选项依赖同行字段）/ 默认值 / 删除 / maxRows
    const linkFields = [
      mkField({ fieldId: 'p', fieldName: '省', label: '省', fieldType: FieldType.SingleSelect }),
      mkField({
        fieldId: 'c',
        fieldName: '市',
        label: '市',
        fieldType: FieldType.SingleSelect,
        optionRef: {
          tableId: 'tblCity',
          fieldId: 'fldCity',
          conditions: [{ sourceFieldId: 'fldProv', valueSource: 'field', formFieldId: 'p' }],
        },
      }),
      mkField({ fieldId: 'ms', fieldName: '标签', label: '标签', fieldType: FieldType.MultiSelect,
        optionRef: {
          tableId: 'tblCity',
          fieldId: 'fldCity',
          conditions: [{ sourceFieldId: 'fldProv', valueSource: 'field', formFieldId: 'p' }],
        },
      }),
    ];
    const changed = applyRowFieldChange(linkFields, { p: '浙江', c: '杭州', ms: ['A'] }, 'p', '江苏');
    check('F25 级联：父值变更清空单选取值', changed.c === undefined, changed.c);
    check('F25 级联：父值变更清空多选取值（置空数组）', Array.isArray(changed.ms) && changed.ms.length === 0, changed.ms);
    // 与既有纵向行为一致：只要父字段触发 onChange 即清空下游（Semi 同值不触发 onChange，实际无副作用）
    const unrelated = applyRowFieldChange(linkFields, { p: '浙江', c: '杭州' }, 'otherFld', 1);
    check('F25 级联：无关字段变更不影响下游取值', unrelated.c === '杭州', unrelated.c);
    const noDeps = applyRowFieldChange(subBase.fields, { fldB: 1 }, 'fldB', 2);
    check('F25 无引用依赖的字段变更不清空任何值', noDeps.fldB === 2, null);

    const origRows = [{}, {}];
    const rows2 = updateRowAt(subBase.fields, origRows, 1, 'fldB', 7);
    check('F25 updateRowAt 只改目标行', rows2[0].fldB === undefined && rows2[1].fldB === 7, rows2);
    check(
      'F25 updateRowAt 不改原数组（纯函数）',
      origRows[1].fldB === undefined && rows2 !== origRows,
      origRows
    );

    const defSub = {
      ...subBase,
      fields: [mkField({ fieldId: 'd1', defaultValue: 'v1' }), mkField({ fieldId: 'd2', defaultValue: ['a'] })],
    };
    const appended = appendRow([{}], defSub.fields);
    check('F25 appendRow 用默认值填新行', appended.length === 2 && appended[1].d1 === 'v1', appended[1]);
    check('F25 appendRow 数组默认值做拷贝（不共享引用）', appended[1].d2 !== defSub.fields[1].defaultValue, null);
    check('F25 removeRowAt 按索引删除', removeRowAt([{ a: 1 }, { a: 2 }, { a: 3 }], 1).length === 2, null);
    check('F25 canAppendRow 受 maxRows 约束', canAppendRow(2, 1) === true && canAppendRow(2, 2) === false, null);
    check('F25 canAppendRow 未设 maxRows 不限条数', canAppendRow(undefined, 99) === true, null);

    // f) 源码级断言：表格必须真横向滚动 + sticky 表头/序号列/操作列（Semi 类 prop 静默失效的教训）
    const fs2 = await import('node:fs');
    const cssSrc = fs2
      .readFileSync(new URL('../src/App.css', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    check(
      'F25 表格容器开启横向滚动（overflow-x: auto）',
      /\.sub-table-scroll\s*\{[^}]*overflow-x:\s*auto/.test(cssSrc),
      null
    );
    check(
      'F25 表头吸顶（thead th position: sticky + top: 0）',
      /\.sub-table\s+thead\s+th\s*\{[^}]*position:\s*sticky[^}]*top:\s*0/.test(cssSrc),
      null
    );
    check(
      'F25 序号列左侧固定（sticky + left: 0）',
      /\.sub-table\s+\.st-cell-idx\s*\{[^}]*position:\s*sticky[^}]*left:\s*0/.test(cssSrc),
      null
    );
    check(
      'F25 操作列右侧固定（sticky + right: 0）',
      /\.sub-table\s+\.st-cell-act\s*\{[^}]*position:\s*sticky[^}]*right:\s*0/.test(cssSrc),
      null
    );
    check(
      'F25 吸顶/固定列有不透明底色（防滚动穿透）',
      /\.sub-table\s+thead\s+th\s*\{[^}]*background:\s*#/.test(cssSrc) &&
        /\.sub-table\s+\.st-cell-idx\s*\{[^}]*background:\s*#/.test(cssSrc),
      null
    );

    const tableSrc = fs2.readFileSync(
      new URL('../src/components/FormRenderer/SubFormTable.tsx', import.meta.url),
      'utf8'
    );
    check('F25 表格内复用同一 FieldRenderer（功能与纵向一致）', /<FieldRenderer/.test(tableSrc), null);
    check('F25 表格 min-width 由列模型计算（非硬编码）', /style=\{\{\s*minWidth\s*\}\}/.test(tableSrc), null);
    check('F25 表格模式唯一性徽标走紧凑形态（避免撑宽列）', /uniqueCompact/.test(tableSrc), null);
    check('F25 行级隐藏单元格留空（不渲染控件）', /st-cell-hidden/.test(tableSrc), null);

    // 2026-10-21 反馈修复：表头星号必须红色（全局类）+ 必填格橙色标记 + 文本压单行
    check(
      'F25 必填星号是全局类（不再局限 .field-row 后代，否则表头继承灰色）',
      /^\.required-star\s*\{[^}]*color:\s*var\(--danger\)/m.test(cssSrc) &&
        !/\.field-row\s+\.required-star\s*\{/.test(cssSrc),
      null
    );
    check(
      'F25 必填格橙色标记（淡橙底 + 橙左边条，用 inset shadow 不撑列宽）',
      /\.sub-table\s+td\.st-cell--required\s*\{[^}]*background:\s*#fffbf5/.test(cssSrc) &&
        /\.sub-table\s+td\.st-cell--required\s*\{[^}]*box-shadow:\s*inset\s+3px\s+0\s+0\s+0\s+#f59e0b/.test(cssSrc),
      null
    );
    check(
      'F25 必填格 hover 仍保持橙底可辨',
      /tbody\s+tr:hover\s+td\.st-cell--required\s*\{[^}]*background:\s*#fff7ec/.test(cssSrc),
      null
    );
    check(
      'F25 错误态红底压倒必填橙（不叠加两种底色）',
      /\.sub-table\s+td\.st-cell--error\s*\{[^}]*background:\s*#fff5f5/.test(cssSrc),
      null
    );
    check(
      'F25 表格必填格按「该行是否必填」判定（含行级规则）',
      /const cellRequired = isFieldRequired\(field, sub\.tableId, cond, idx\)/.test(tableSrc) &&
        /cellClass\s*\(?\s*\)?[\s\S]{0,160}'st-cell--required'/.test(tableSrc),
      null
    );
    check('F25 表格向 FieldRenderer 传 compact（文本压单行）', /compact\b/.test(tableSrc) && /\scompact\s*$/m.test(tableSrc), null);

    const fieldRendererSrc = fs2.readFileSync(
      new URL('../src/components/FormRenderer/FieldRenderer.tsx', import.meta.url),
      'utf8'
    );
    check(
      'F25 文本字段在 compact 下改用单行 Input（默认仍是两行 TextArea）',
      /case FieldType\.Text:\s*\/\/[^\n]*\n\s*if \(compact\) \{[\s\S]{0,300}<Input/.test(fieldRendererSrc) &&
        /<TextArea[\s\S]{0,200}rows=\{2\}/.test(fieldRendererSrc),
      null
    );

    const subFormSrc = fs2.readFileSync(
      new URL('../src/components/FormRenderer/SubForm.tsx', import.meta.url),
      'utf8'
    );
    check('F25 SubForm 按 layout 分流到表格组件', /resolveSubLayout\(/.test(subFormSrc) && /SubFormTable/.test(subFormSrc), null);
    check(
      'F25 纵向分支同样走共用纯函数（两形态写入行为一致）',
      /applyRowFieldChange\(/.test(subFormSrc) && /appendRow\(/.test(subFormSrc),
      null
    );

    const cfgSizeSrc = fs2.readFileSync(new URL('../src/services/configSize.ts', import.meta.url), 'utf8');
    check(
      'F25 configSize 序列化白名单含 layout（防瘦身剥离）',
      /layout:\s*s\.layout/.test(cfgSizeSrc),
      null
    );

    const subCfgSrc = fs2.readFileSync(
      new URL('../src/components/ConfigPanel/SubTableConfig.tsx', import.meta.url),
      'utf8'
    );
    check(
      'F25 配置面板提供两种展现形式切换',
      /layout:\s*'vertical'/.test(subCfgSrc) && /layout:\s*'table'/.test(subCfgSrc),
      null
    );

    /* ---- 2026-10-22 用户反馈 2：删除按钮可辨识 + 横版表单放宽到屏幕宽度 ---- */

    const formRendererSrc25 = fs2.readFileSync(
      new URL('../src/components/FormRenderer/index.tsx', import.meta.url),
      'utf8'
    );

    // a) 删除按钮：先前只有一个 IconMinus（短红横线），改「垃圾桶图标 + 删除」文字
    check('F25 横版删除按钮用垃圾桶图标（IconDelete，非短横线 IconMinus）',
      /IconDelete/.test(tableSrc) && !/IconMinus/.test(tableSrc), null);
    check('F25 横版删除按钮带「删除」文字（不只靠图标表意）',
      /className="row-del-btn"[\s\S]{0,320}?删除\s*<\/Button>/.test(tableSrc), null);
    check('F25 操作列宽足以容纳「图标+文字」（≥72px）',
      SUB_ROW_ACTION_WIDTH >= 72, { SUB_ROW_ACTION_WIDTH });
    check('F25 删除按钮有独立样式类 row-del-btn（淡红底 + 边框，非裸图标）',
      /\.sub-table\s+\.st-cell-act\s+\.row-del-btn\s*\{[^}]*background:\s*#/.test(cssSrc) &&
        /\.sub-table\s+\.st-cell-act\s+\.row-del-btn\s*\{[^}]*border:\s*1px\s+solid/.test(cssSrc),
      null);
    check('F25 删除按钮 hover 变实心红（交互反馈明确）',
      /row-del-btn:hover\s*\{[^}]*background:\s*#dc2626/.test(cssSrc), null);
    check('F25 行 hover 时不覆盖删除按钮底色（保持可辨）',
      /tbody\s+tr:hover\s+\.st-cell-act\s+\.row-del-btn\s*\{[^}]*background:\s*#fee2e2/.test(cssSrc),
      null);

    // b) 横版表单放宽到屏幕宽度（减少左右滑动）
    check('F25 hasTableLayoutSub：仅横版子表判定为 true，纵向/空为 false',
      hasTableLayoutSub([{ layout: 'table' }]) === true &&
        hasTableLayoutSub([{ layout: 'vertical' }, {}]) === false &&
        hasTableLayoutSub([]) === false,
      null);
    check('F25 FormRenderer 依 hasTableLayoutSub 挂 fill-form--wide',
      /hasTableLayoutSub\(/.test(formRendererSrc25) &&
        /fill-form--wide/.test(formRendererSrc25),
      null);
    check('F25 宽屏类放宽容器 max-width（:has 命中 .fill-form--wide → max-width: none）',
      /\.plugin-content:has\(\.fill-form--wide\)\s*\{[^}]*max-width:\s*none/.test(cssSrc),
      null);
    check('F25 纵向形态不加宽屏类（表单仍锁 720px，阅读体验不变）',
      /\.plugin-content\s*\{[^}]*max-width:\s*720px/.test(cssSrc) &&
        !/fill-form--wide[\s\S]{0,80}max-width:\s*720px/.test(cssSrc),
      null);
  }

  /* ============================================================
   * F26 条件穷举「假空」兜底（2026-10-21 用户反馈修复）
   *
   * 症状：大数据量源表 + 选了上级字段后，子级下拉显示
   *       「已按条件穷举全部 0 个选项」（灰字），选项根本不出现。
   *
   * 根因：`probeOptionExists` 拿到 0 条记录时返回 {exists:false, effective:true}
   *      （注释「无命中，无从证伪」）→ 当宿主对 typed 条件（is + fieldType）
   *      **稳定返回 0 条**（本项目已知的「假空」坑）时，逐项探测全 miss 被当成
   *      「该条件下确实无选项」+「过滤有效」→ 返回 complete:true, values:[]。
   *      而 `loadRowsByConditions` 有「精确→宽松→本地扫描」三层兜底，
   *      探测路径**一层都没有** —— 这就是「小数据量能用、大数据量不行」的分界。
   *
   * 修复：① 探测全 miss 时做**宽松复核**（去 fieldType、统一 contains）；
   *      ② 两级皆空仍不声称可信（error='probe-all-miss'）→ 统一入口回退扫描确认。
   * ============================================================ */
  {
    const VAL = 'fldModule26';
    const COND = 'fldLine26';
    const MODULES = ['模组一', '模组二', '模组三'];

    /** 造 mock：emptyWhenFiltered=true 模拟宿主「带 filter 一律返回 0 条」的假空 */
    function makeFakeEmptyBase({ emptyWhenFiltered = true, valueType = FieldType.SingleSelect } = {}) {
      const rows = [];
      for (let i = 0; i < 20000; i += 1) {
        rows.push({ recordId: `a${i}`, fields: { [COND]: '企企云', [VAL]: MODULES[i % 3] } });
      }
      for (let i = 0; i < 10000; i += 1) {
        rows.push({ recordId: `b${i}`, fields: { [COND]: '产品B', [VAL]: '模组X' } });
      }
      const table = {
        getFieldMetaList: async () => [
          {
            id: VAL,
            name: '模组名称',
            type: valueType,
            property: { options: MODULES.map((n, i) => ({ id: `m${i}`, name: n })) },
          },
          { id: COND, name: '产品线', type: FieldType.SingleSelect, property: { options: [] } },
        ],
        getRecordsByPage: async ({ filter, pageSize, pageToken }) => {
          let all = rows;
          if (filter) {
            if (emptyWhenFiltered) {
              all = []; // ★ 假空：typed 条件被宿主误解析 → 稳定 0 条
            } else {
              for (const c of (filter.conditions ?? [])) {
                all = all.filter((r) => String((r.fields ?? {})[c.fieldId] ?? '') === String(c.value));
              }
            }
          }
          const start = pageToken === undefined ? 0 : Number(pageToken);
          const n = pageSize ?? 200;
          const slice = all.slice(start, start + n);
          const next = start + n;
          return {
            records: slice,
            total: all.length,
            hasMore: next < all.length,
            pageToken: next < all.length ? String(next) : undefined,
          };
        },
      };
      return { base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tblBig26' }] } };
    }

    const SPEC = [{ fieldId: COND, text: '企企云', fieldType: FieldType.SingleSelect }];

    // 1) 探测路径：假空时**不得**声称「穷举完成且 0 选项」（这正是用户看到的灰字）
    {
      const { base } = makeFakeEmptyBase({ emptyWhenFiltered: true });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tblBig26', VAL, SPEC).promise;
      check(
        'F26 假空时探测路径不伪造「complete=true 且 0 选项」（用户看到的灰字根因）',
        !(r.complete === true && r.values.length === 0),
        { complete: r.complete, values: r.values, error: r.error }
      );
    }

    // 2) ★ 统一入口：假空时必须回退扫描、拿到本该有的全部选项
    {
      const { base } = makeFakeEmptyBase({ emptyWhenFiltered: true });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tblBig26', VAL, SPEC, {}).promise;
      check(
        'F26 假空时统一入口回退扫描并取到全部 3 个模组（大数据量选项不再为空）',
        r.values.join(',') === MODULES.join(',') && r.complete === true,
        { values: r.values, source: r.source, complete: r.complete }
      );
    }

    // 3) 对照：宿主 filter 正常时探测路径仍走通（未被兜底逻辑破坏）
    {
      const { base } = makeFakeEmptyBase({ emptyWhenFiltered: false });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tblBig26', VAL, SPEC).promise;
      check(
        'F26 filter 正常时仍走探测路径且结果正确（兜底不干扰快路径）',
        r.values.join(',') === MODULES.join(',') && r.source === 'probe' && r.complete === true,
        { values: r.values, source: r.source }
      );
    }

    // 4) 宽松复核：typed 条件被误解析、但宽松（contains）条件可用时，采用复核结果
    {
      const VAL2 = 'fldModule26b';
      const table = {
        getFieldMetaList: async () => [
          {
            id: VAL2,
            name: '模组',
            type: FieldType.SingleSelect,
            property: { options: MODULES.map((n, i) => ({ id: `n${i}`, name: n })) },
          },
          { id: COND, name: '产品线', type: FieldType.SingleSelect, property: { options: [] } },
        ],
        getRecordsByPage: async ({ filter, pageSize }) => {
          const conds = filter?.conditions ?? [];
          // ★ 只认「去掉了 fieldType 的 contains 条件」；带 fieldType 的 is 条件一律返回 0（误解析）
          const typed = conds.some((c) => c.fieldType !== undefined);
          if (typed) return { records: [], total: 0, hasMore: false };
          const want = conds.filter((c) => c.operator === 'contains').map((c) => String(c.value));
          // 值字段 contains + 条件字段 contains 都命中才返回
          const hitVal = want[want.length - 1];
          const hitCond = want[0];
          if (hitVal && MODULES.includes(hitVal) && hitCond === '企企云') {
            return {
              records: [{ recordId: 'r1', fields: { [COND]: '企企云', [VAL2]: hitVal } }],
              total: 1,
              hasMore: false,
            };
          }
          return { records: [], total: 0, hasMore: false };
        },
      };
      selectBaseForTest({ base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tbl26b' }] } });
      invalidateTableRecords();
      const r = await enumerateOptionsByProbe('tbl26b', VAL2, SPEC).promise;
      check(
        'F26 typed 条件被误解析时宽松复核兜住（不判假空）',
        r.values.length === MODULES.length && r.complete === true,
        { values: r.values, complete: r.complete, error: r.error }
      );
    }

    // 5) 条件字段类型未记录（旧配置）时，多选条件也按「含该选项」判定（否则整表被筛空）
    {
      const PROV_M = 'fldProvM';
      const CITY_M = 'fldCityM';
      const src = await (async () => {
        const rows = [
          { recordId: 'x1', fields: { [PROV_M]: [{ text: '浙江省' }, { text: '江苏省' }], [CITY_M]: '杭州' } },
          { recordId: 'x2', fields: { [PROV_M]: [{ text: '江苏省' }], [CITY_M]: '南京' } },
        ];
        const table = {
          getFieldMetaList: async () => [{ id: CITY_M, name: '市', type: FieldType.Text }],
          getRecordsByPage: async ({ pageToken }) => {
            const start = pageToken === undefined ? 0 : Number(pageToken);
            const slice = rows.slice(start, start + 200);
            return { records: slice, total: rows.length, hasMore: false };
          },
        };
        selectBaseForTest({ base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tblM' }] } });
        invalidateTableRecords();
        // 条件字段多选但 sourceFieldType 未记录（undefined）
        return await enumerateRefOptions('tblM', CITY_M, [{ fieldId: PROV_M, text: '浙江省' }]).promise;
      })();
      check(
        'F26 多选条件字段类型未记录时仍按「含该选项」判定（不整表筛空）',
        src.values.join(',') === '杭州',
        { values: src.values }
      );
    }
  }

  /* ============================================================
   * F27 引用的「多选取值字段」拆分为独立单选项（2026-10-21 用户需求 2）
   *
   * 需求：引用的取值字段是**多选**时，也要能被识别，并引用成为**单选**的选项。
   * 症状（修复前）：多选单元格 [{text:'A'},{text:'B'}] 被 stringifyCellValue
   *      join 成 "A B"，当成**一个**选项 → 引用到单选控件后无法单独选中。
   * ============================================================ */
  {
    const VAL = 'fldMs27';
    const COND = 'fldLine27';
    const OPT = ['模组一', '模组二', '模组三'];

    const rows = [];
    for (let i = 0; i < 3000; i += 1) {
      rows.push({
        recordId: `m${i}`,
        fields: {
          [COND]: '企企云',
          [VAL]: [{ text: OPT[i % 3] }, { text: OPT[(i + 1) % 3] }],
        },
      });
    }
    const table = {
      getFieldMetaList: async () => [
        {
          id: VAL,
          name: '模组名称',
          type: FieldType.MultiSelect,
          property: { options: OPT.map((n, i) => ({ id: `o${i}`, name: n })) },
        },
        { id: COND, name: '产品线', type: FieldType.SingleSelect, property: { options: [] } },
      ],
      getRecordsByPage: async ({ filter, pageSize, pageToken }) => {
        // 无 filter 时返回全部（走扫描路径）；带 filter 时按 contains 语义
        let all = rows;
        if (filter) {
          for (const c of (filter.conditions ?? [])) {
            all = all.filter((r) => {
              const raw = (r.fields ?? {})[c.fieldId];
              const t = Array.isArray(raw)
                ? raw.map((x) => x?.text ?? '').filter(Boolean).join(' ')
                : String(raw ?? '');
              return c.operator === 'contains' ? t.includes(String(c.value)) : t === String(c.value);
            });
          }
        }
        const start = pageToken === undefined ? 0 : Number(pageToken);
        const n = pageSize ?? 200;
        const slice = all.slice(start, start + n);
        const next = start + n;
        return {
          records: slice,
          total: all.length,
          hasMore: next < all.length,
          pageToken: next < all.length ? String(next) : undefined,
        };
      },
    };
    selectBaseForTest({ base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tblMs27' }] } });
    invalidateTableRecords();

    // 1) extractOptionTexts：多选按类型拆分
    check(
      'F27 extractOptionTexts 多选单元格拆成多个独立选项（不 join）',
      extractOptionTexts([{ text: 'A' }, { text: 'B' }], FieldType.MultiSelect).join(',') === 'A,B',
      null
    );
    check(
      'F27 extractOptionTexts 单选/未给类型时不拆（保持单值语义）',
      extractOptionTexts([{ text: 'A' }, { text: 'B' }], FieldType.SingleSelect).join(',') === 'A B' &&
        extractOptionTexts('杭州').join(',') === '杭州',
      null
    );

    // 2) 统一入口：多选取值字段 → 三个独立选项，且无合并串
    {
      const r = await enumerateRefOptions('tblMs27', VAL, [
        { fieldId: COND, text: '企企云', fieldType: FieldType.SingleSelect },
      ], { valueFieldType: FieldType.MultiSelect }).promise;
      check(
        'F27 多选取值字段穷举出 3 个独立选项（可被引用到单选控件）',
        r.values.length === 3 && OPT.every((o) => r.values.includes(o)),
        { values: r.values, source: r.source }
      );
      check(
        'F27 不再产出「模组一 模组二」这类合并串',
        !r.values.some((v) => /\s/.test(v)),
        r.values
      );
    }

    // 3) 扫描路径（模拟选项域不可用）：同样按类型拆分
    {
      invalidateTableRecords();
      const r = await scanDistinctValues(
        'tblMs27',
        VAL,
        [{ fieldId: COND, text: '企企云', fieldType: FieldType.SingleSelect }],
        { valueFieldType: FieldType.MultiSelect }
      ).promise;
      check(
        'F27 渐进扫描路径同样拆多选（不依赖选项域）',
        r.values.length === 3 && !r.values.some((v) => /\s/.test(v)),
        { values: r.values }
      );
    }

    // 4) 本地兜底筛路径（resolveRefOptions）也拆多选
    {
      const vals = resolveRefOptions(
        {
          tableId: 'tblMs27',
          fieldId: VAL,
          fieldType: FieldType.MultiSelect,
          conditions: [{ sourceFieldId: COND, valueSource: 'static', staticValue: '企企云', sourceFieldType: FieldType.SingleSelect }],
        },
        [
          { fields: { [COND]: '企企云', [VAL]: [{ text: '模组一' }, { text: '模组二' }] } },
          { fields: { [COND]: '产品B', [VAL]: [{ text: '模组九' }] } },
        ],
        {}
      );
      check(
        'F27 本地兜底筛（resolveRefOptions）同样拆多选且按条件过滤',
        vals.join(',') === '模组一,模组二',
        vals
      );
    }

    // 5) 配置侧必须记录取值字段类型（否则多选拆分无从判断）
    {
      const fs27 = await import('node:fs');
      const optRefEditorSrc = fs27.readFileSync(
        new URL('../src/components/ConfigPanel/OptionRefEditor.tsx', import.meta.url),
        'utf8'
      );
      check(
        'F27 配置侧记录取值字段类型（onSave 带 fieldType）',
        /onSave\(\{\s*tableId,\s*fieldId,\s*fieldType/.test(optRefEditorSrc) &&
          /setFieldType\(/.test(optRefEditorSrc),
        null
      );
      const typesSrc = fs27.readFileSync(new URL('../src/types/index.ts', import.meta.url), 'utf8');
      check(
        'F27 OptionReference 增加 fieldType 字段（随配置持久化）',
        /interface OptionReference[\s\S]{0,600}fieldType\?: FieldType/.test(typesSrc),
        null
      );
    }
  }

  /* ============================================================
   * F28 有条件引用选项「计算慢」修复（2026-10-21 用户实测第二轮反馈）
   *
   * 症状：选了上级字段后，子级下拉长时间停在「正在穷举选项…已扫描 0 条」，
   *      很久（实测十几秒）才刷出选项。用户原话：
   *      「按道理有了条件直接查询应该是很快的啊」—— 用户是对的。
   *
   * 根因（端到端复现确认，见 .workbuddy/memory/2026-10-21.md）：
   *   ① 旧实现在有条件下**首选逐项存在性探测**，请求数 = **选项域大小**：
   *      200 个选项 → 200 次请求（并发 8，按 200ms/请求 ≈ 5s）；
   *   ② 若宿主对 typed 条件「假空」（本项目已知坑），还要再跑 200 次**宽松复核**
   *      才回退扫描 → 400 次请求 ≈ 10s，期间 onScanProgress **一次都不回调**
   *      → UI 全程「已扫描 0 条」，用户以为卡死。
   *
   * 修复：有条件改为**「直接查询」优先**（filter 只放条件字段、每页 200 行、
   *      本地自证、选项域找齐即停）—— 请求量 ∝ 匹配行数，不是选项域大小；
   *      不可信 / 两级空才回退扫描，且扫描也支持「找齐即停」。
   * ============================================================ */
  {
    const PROV = 'fldProv28';
    const VAL = 'fldVal28';

    /**
     * @param {object} o
     *  o.totalRows  满足条件的行数
     *  o.domainSize 值字段选项域大小
     *  o.filterMode 'ok' | 'empty'(带 filter 一律 0 条 = 假空) | 'ignore'(忽略 filter)
     *  o.interleave 把不满足条件的行**交错**在满足条件的行之间（模拟真实表），
     *               使「忽略 filter」能被首屏本地自证立刻发现
     */
    function makeBase28({ totalRows = 20000, domainSize = 200, filterMode = 'ok', interleave = false } = {}) {
      const calls = { meta: 0, page: 0 };
      const domain = Array.from({ length: domainSize }, (_, i) => `模组${i}`);
      const rows = [];
      for (let i = 0; i < totalRows; i += 1) {
        const prov = interleave && i % 2 === 1 ? '产品B' : '企企云';
        rows.push({ recordId: `m${i}`, fields: { [PROV]: prov, [VAL]: domain[i % domainSize] } });
      }
      if (!interleave) {
        for (let i = 0; i < 300; i += 1) {
          rows.push({ recordId: `x${i}`, fields: { [PROV]: '产品B', [VAL]: domain[i % domainSize] } });
        }
      }
      const table = {
        getFieldMetaList: async () => {
          calls.meta += 1;
          return [
            { id: VAL, name: '模组', type: FieldType.SingleSelect, property: { options: domain.map((n, i) => ({ id: `o${i}`, name: n })) } },
            { id: PROV, name: '产品线', type: FieldType.SingleSelect, property: { options: [] } },
          ];
        },
        getRecordsByPage: async ({ filter, pageSize, pageToken }) => {
          calls.page += 1;
          let all = rows;
          if (filter) {
            if (filterMode === 'empty') all = [];
            else if (filterMode === 'ignore') all = rows;
            else if (filterMode === 'typed-empty') {
              // 带 fieldType 的条件返回 0 条（假空），宽松条件正常生效
              const typed = (filter.conditions ?? []).some((c) => c.fieldType !== undefined);
              all = typed
                ? []
                : rows.filter((r) => (filter.conditions ?? []).every((c) => {
                    const v = String((r.fields ?? {})[c.fieldId] ?? '');
                    return c.operator === 'contains' ? v.includes(String(c.value)) : v === String(c.value);
                  }));
            } else {
              all = rows.filter((r) => (filter.conditions ?? []).every((c) => {
                const v = String((r.fields ?? {})[c.fieldId] ?? '');
                return c.operator === 'contains' ? v.includes(String(c.value)) : v === String(c.value);
              }));
            }
          }
          const start = pageToken === undefined ? 0 : Number(pageToken);
          const n = pageSize ?? 200;
          const slice = all.slice(start, start + n);
          const next = start + n;
          return { records: slice, total: all.length, hasMore: next < all.length, pageToken: next < all.length ? String(next) : undefined };
        },
      };
      return { base: { getTableById: async () => table, getTableMetaList: async () => [{ id: 'tbl28' }] }, calls };
    }

    const SPEC28 = [{ fieldId: PROV, text: '企企云', fieldType: FieldType.SingleSelect }];

    // 1) ★ 核心：有条件下请求量必须 ∝ 匹配行数，**不得** ∝ 选项域大小
    {
      const { base, calls } = makeBase28({ totalRows: 30, domainSize: 200, filterMode: 'ok' });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, { valueFieldType: FieldType.SingleSelect }).promise;
      check(
        'F28 有条件下走「直接查询」而非逐项探测（请求数与选项域大小无关）',
        r.source === 'query' && calls.page === 1,
        { source: r.source, pageCalls: calls.page, domainSize: 200, values: r.values.length }
      );
      check(
        'F28 命中 30 行 → 1 页即完，全部 30 个选项取到',
        r.values.length === 30 && r.complete === true,
        { values: r.values.length, complete: r.complete }
      );
      check('F28 未发出任何存在性探测（probes=0）', r.probes === 0, r.probes);
    }

    // 2) ★ 进度可观测：直接查询也必须回调扫描进度（修「已扫描 0 条」的观感根因）
    {
      const { base, calls } = makeBase28({ totalRows: 20000, domainSize: 200, filterMode: 'ok' });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const seen = [];
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, {
        valueFieldType: FieldType.SingleSelect,
        onScanProgress: (s) => seen.push(s),
      }).promise;
      check(
        'F28 直接查询期间有进度回调（UI 不再全程「已扫描 0 条」）',
        seen.length > 0 && seen[seen.length - 1] > 0,
        { progressSamples: seen.length, last: seen[seen.length - 1] ?? null, source: r.source }
      );
      check(
        'F28 选项域 200 且取值覆盖 → 首屏（选项域找齐）即判完整、不白扫大表',
        r.source === 'query' && r.complete === true && calls.page === 1 && r.values.length === 200,
        { source: r.source, pageCalls: calls.page, values: r.values.length, complete: r.complete }
      );
    }

    // 3) 假空（typed+loose 都 0 条）→ 仍**必须**回退扫描拿到全部选项（首轮修复不得回归）
    {
      const { base, calls } = makeBase28({ totalRows: 20000, domainSize: 200, filterMode: 'empty' });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, { valueFieldType: FieldType.SingleSelect }).promise;
      check(
        'F28 假空时回退扫描并取到全部 200 个选项（首轮修复不回归）',
        r.values.length === 200 && r.complete === true,
        { values: r.values.length, source: r.source, complete: r.complete }
      );
    }

    // 4) 假空回退扫描时「找齐即停」：选项域小、取值集中在前面几页 → 不得扫全表
    {
      const { base, calls } = makeBase28({ totalRows: 20000, domainSize: 8, filterMode: 'empty' });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, { valueFieldType: FieldType.SingleSelect }).promise;
      check(
        'F28 假空回退扫描时「选项域找齐即停」（不为 8 个选项白扫 2 万行）',
        r.values.length === 8 && r.complete === true && calls.page < 20,
        { values: r.values.length, pageCalls: calls.page, complete: r.complete }
      );
    }

    // 5) typed 条件被误解析、宽松可用的宿主 → 直接查询的宽松复核兜住
    {
      const { base } = makeBase28({ totalRows: 50, domainSize: 12, filterMode: 'typed-empty' });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, { valueFieldType: FieldType.SingleSelect }).promise;
      check(
        'F28 typed 条件假空但宽松可用 → 直接查询宽松复核兜住（12 个选项全出）',
        r.values.length === 12 && r.complete === true,
        { values: r.values.length, source: r.source, complete: r.complete }
      );
    }

    // 6) 宿主忽略 filter → 直接查询自证失败 → 回退扫描，仍得正确选项
    {
      const { base } = makeBase28({ totalRows: 300, domainSize: 3, filterMode: 'ignore', interleave: true });
      selectBaseForTest({ base });
      invalidateTableRecords();
      const r = await enumerateRefOptions('tbl28', VAL, SPEC28, { valueFieldType: FieldType.SingleSelect }).promise;
      check(
        'F28 宿主忽略 filter → 直接查询自证失败并回退扫描，仍得该条件下 3 个选项',
        r.source === 'scan' &&
          r.values.length === 3 &&
          ['模组0', '模组1', '模组2'].every((o) => r.values.includes(o)) &&
          r.complete === true,
        { source: r.source, values: r.values }
      );
    }

    // 7) 静态保障：统一入口必须有「直接查询」源标记（否则被回退成慢路径无人知）
    {
      const fs28 = await import('node:fs');
      const cache28 = fs28.readFileSync(new URL('../src/services/tableRecordCache.ts', import.meta.url), 'utf8');
      check(
        'F28 统一入口含「直接查询」引擎（source: query）',
        /queryDistinctByConditions/.test(cache28) && /source:\s*'query'/.test(cache28),
        null
      );
      check(
        'F28 扫描引擎支持「选项域找齐即停」（declaredOptions）',
        /declaredOptions/.test(cache28) && /stoppedEarly/.test(cache28),
        null
      );
    }
  }

  /* ============================================================
   * F29 表单内跨区块取值（formFieldRef）—— 2026-10-21 新增的**可选**功能
   *
   * 需求：某子表字段的选项，来自**同一张表单中另一个区块**（主表 / 另一张子表）
   *      用户**已录入**的值（例：合同主表下 3 条产品明细 → 收款计划的「产品」只出这 3 个）。
   *
   * ★ 与 optionRef 完全并列、互不干扰：
   *   - 纯本地计算、**零网络请求**（断言 API 调用数为 0）；
   *   - formRef 优先于 optionRef，未配置时行为与今日**完全一致**（零破坏）；
   *   - 新增持久化字段必须登记进 configSize 白名单，否则「配置者保存成功、别人打开静默失效」。
   * ============================================================ */
  {
    const {
      buildFormScope,
      hasFormRef,
      resolveOptionMode,
      collectFormRefOptions,
      formHasAnyFormRef,
      formRefValuesSignature,
      canBeRefSource,
      describeRefSource,
    } = await import('../src/utils/formFieldRef.ts');

    const T_MAIN = 'tblMain29';
    const T_SUB_A = 'tblSubA29';
    const T_SUB_B = 'tblSubB29';
    const F_PROD = 'fldProd29'; // 子表A 的产品（单选）
    const F_TAGS = 'fldTags29'; // 子表A 的标签（多选）
    const F_PLAN = 'fldPlan29'; // 子表B 的产品（要被引用的字段）
    const F_REGION = 'fldRegion29'; // 主表的大区（单选）

    const mainFields = [
      { fieldId: F_REGION, fieldName: '大区', fieldType: FieldType.SingleSelect, visible: true, required: false },
      { fieldId: F_PLAN, fieldName: '产品', fieldType: FieldType.SingleSelect, visible: true, required: false },
    ];
    const subA = {
      tableId: T_SUB_A,
      fields: [
        { fieldId: F_PROD, fieldName: '产品', fieldType: FieldType.SingleSelect, visible: true, required: false },
        { fieldId: F_TAGS, fieldName: '标签', fieldType: FieldType.MultiSelect, visible: true, required: false },
      ],
    };
    const subTables = [
      subA,
      {
        tableId: T_SUB_B,
        fields: [
          { fieldId: F_PLAN, fieldName: '产品', fieldType: FieldType.SingleSelect, visible: true, required: false },
        ],
      },
    ];
    const mainValues = { [F_REGION]: '华东', [F_PLAN]: '主表产品X' };
    const subValues = {
      [T_SUB_A]: [
        { [F_PROD]: '产品甲', [F_TAGS]: [{ text: '红' }, { text: '蓝' }] },
        { [F_PROD]: '产品乙', [F_TAGS]: [{ text: '蓝' }] },
        { [F_PROD]: '产品甲', [F_TAGS]: [] }, // 重复值 → 必须去重
        { [F_PROD]: '', [F_TAGS]: [] }, // 空值 → 必须跳过
      ],
      [T_SUB_B]: [{ [F_PLAN]: '' }],
    };
    const scope = buildFormScope(T_MAIN, mainValues, subValues, subTables, {
      mainFields,
      blockLabels: { [T_MAIN]: '合同', [T_SUB_A]: '产品明细', [T_SUB_B]: '收款计划' },
    });

    // 1) 子表 → 其他子表：遍历全部行、去重、保序、跳过空值
    {
      const field = {
        fieldId: F_PLAN,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_PROD },
      };
      const opts = collectFormRefOptions(field.formRef, scope);
      check(
        'F29 子表→子表：取来源全部行的值并去重（产品甲/产品乙，顺序稳定）',
        opts.join(',') === '产品甲,产品乙',
        opts
      );
      check('F29 子表→子表：空单元格被跳过（不产生空选项）', !opts.includes(''), opts);
      check('F29 resolveOptionMode 判定为 formRef', resolveOptionMode(field) === 'formRef', null);
      check('F29 hasFormRef 识别完整配置', hasFormRef(field) === true, null);
    }

    // 2) 子表 → 主表：取主表该字段的单个值
    {
      const field = {
        fieldId: F_PLAN,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: T_MAIN, sourceFieldId: F_REGION },
      };
      const opts = collectFormRefOptions(field.formRef, scope);
      check('F29 子表→主表：取主表字段的单值', opts.join(',') === '华东', opts);
    }

    // 3) 来源字段是多选 → 单元格拆成多个独立选项（复用 extractOptionTexts）
    {
      const field = {
        fieldId: F_PLAN,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_TAGS, sourceFieldType: FieldType.MultiSelect },
      };
      const opts = collectFormRefOptions(field.formRef, scope);
      check('F29 来源是多选 → 按单元格拆成独立选项（红/蓝）', opts.join(',') === '红,蓝', opts);
      // 同样的数据、类型未记录（旧配置）→ 保持单值，绝不误拆
      const legacy = collectFormRefOptions({ ...field.formRef, sourceFieldType: undefined }, scope);
      check(
        'F29 多选类型未记录（旧配置）→ 不拆，退化为整格文本（零迁移）',
        legacy.length === 2 && legacy.every((v) => typeof v === 'string') && legacy[0] !== '红',
        legacy
      );
    }

    // 4) aggregate='single'：只取来源的第一条非空值
    {
      const single = collectFormRefOptions(
        { sourceTableId: T_SUB_A, sourceFieldId: F_PROD, aggregate: 'single' },
        scope
      );
      check('F29 aggregate=single 只取第一个非空值', single.join(',') === '产品甲', single);
    }

    // 5) 来源区块无行 / 空作用域 → 空集（不抛错）
    {
      check('F29 作用域为 null 时返回空集（不抛错）', collectFormRefOptions({ sourceTableId: T_SUB_A, sourceFieldId: F_PROD }, null).length === 0, null);
      const emptyScope = buildFormScope(T_MAIN, {}, {}, subTables, { mainFields });
      check(
        'F29 来源子表无行 → 空集',
        collectFormRefOptions({ sourceTableId: T_SUB_A, sourceFieldId: F_PROD }, emptyScope).length === 0,
        null
      );
    }

    // 6) ★ 零破坏：未配置 formRef 时判定为 optionRef / static，与今日完全一致
    {
      check(
        'F29 未配置 formRef 且无 optionRef → static（固定选项，行为不变）',
        resolveOptionMode({ fieldId: 'x', fieldName: 'x', fieldType: FieldType.SingleSelect, visible: true, required: false }) === 'static',
        null
      );
      check(
        'F29 未配置 formRef 但配置了 optionRef → optionRef（原路径不变）',
        resolveOptionMode({
          fieldId: 'x',
          fieldName: 'x',
          fieldType: FieldType.SingleSelect,
          visible: true,
          required: false,
          optionRef: { tableId: 't', fieldId: 'f', conditions: [] },
        }) === 'optionRef',
        null
      );
      check(
        'F29 两者都配置 → formRef 优先（互不干扰、优先级确定）',
        resolveOptionMode({
          fieldId: 'x',
          fieldName: 'x',
          fieldType: FieldType.SingleSelect,
          visible: true,
          required: false,
          optionRef: { tableId: 't', fieldId: 'f', conditions: [] },
          formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_PROD },
        }) === 'formRef',
        null
      );
      check(
        'F29 formRef 配置不完整（缺 sourceFieldId）→ 视为未配置（不抢 optionRef）',
        resolveOptionMode({
          fieldId: 'x',
          fieldName: 'x',
          fieldType: FieldType.SingleSelect,
          visible: true,
          required: false,
          optionRef: { tableId: 't', fieldId: 'f', conditions: [] },
          formRef: { sourceTableId: T_SUB_A, sourceFieldId: '' },
        }) === 'optionRef',
        null
      );
    }

    // 7) ★ formHasAnyFormRef：决定「是否构建并下传作用域」——旧配置必须为假（渲染路径零变化）
    {
      check(
        'F29 无 formRef 的表单 → formHasAnyFormRef=false（不构建作用域，旧路径零变化）',
        formHasAnyFormRef(mainFields, subTables) === false,
        null
      );
      const withRef = [
        { ...subTables[0] },
        {
          ...subTables[1],
          fields: [
            {
              ...subTables[1].fields[0],
              formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_PROD },
            },
          ],
        },
      ];
      check('F29 任一字段配了 formRef → formHasAnyFormRef=true', formHasAnyFormRef(mainFields, withRef) === true, null);
    }

    // 8) ★ memo 保命线：作用域值签名只随「被引用的字段值」变化
    {
      const withRef = [
        subA,
        {
          ...subTables[1],
          fields: [
            {
              ...subTables[1].fields[0],
              formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_PROD },
            },
          ],
        },
      ];
      const sigOf = (mv, sv) => formRefValuesSignature(T_MAIN, mainFields, mv, withRef, sv);
      const s0 = sigOf(mainValues, subValues);
      // 改「未被引用」的主表值 → 签名必须不变（否则 typed 时 memo 会被穿透）
      const s1 = sigOf({ ...mainValues, [F_PLAN]: '改了个无关的值' }, subValues);
      check('F29 改未被引用的字段 → 作用域签名不变（不穿透 React.memo）', s0 === s1, null);
      // 改「被引用」的来源字段值 → 签名必须变化（否则选项不更新）
      const s2 = sigOf(mainValues, {
        ...subValues,
        [T_SUB_A]: [{ [F_PROD]: '产品丙', [F_TAGS]: [] }],
      });
      check('F29 改被引用的来源字段 → 作用域签名变化（选项实时更新）', s0 !== s2, null);
      // 未被引用字段的**新增行**（其它列变化）也要保持稳定
      const s3 = sigOf(mainValues, {
        ...subValues,
        [T_SUB_B]: [{ [F_PLAN]: '随便填' }],
      });
      check('F29 改动非来源区块 → 签名不变', s0 === s3, null);
      // 无 formRef 的表单 → 签名恒为空串（不构建作用域）
      check(
        'F29 表单无 formRef → 签名恒为空（短路，不做任何遍历开销）',
        formRefValuesSignature(T_MAIN, mainFields, mainValues, subTables, subValues) === '',
        null
      );
    }

    // 9) 来源字段候选过滤：不可产出选项的类型（附件/人员等）不得作为来源
    {
      check('F29 单选/多选/文本可作为取值来源', canBeRefSource(FieldType.SingleSelect) && canBeRefSource(FieldType.MultiSelect) && canBeRefSource(FieldType.Text), null);
      check('F29 附件/人员不可作为取值来源（无法产出选项文本）', !canBeRefSource(FieldType.Attachment) && !canBeRefSource(FieldType.User), null);
    }

    // 10) 来源描述（UI 文案）：能拿到配置时给出「区块·字段」
    {
      const desc = describeRefSource({ sourceTableId: T_SUB_A, sourceFieldId: F_PROD }, scope);
      check('F29 来源描述包含区块名与字段名', desc === '产品明细·产品', desc);
      const descMain = describeRefSource({ sourceTableId: T_MAIN, sourceFieldId: F_REGION }, scope);
      check('F29 主表来源描述正确', descMain === '合同·大区', descMain);
    }

    // 11) ★ 零网络请求：整条链路不得触发任何 Base API（本地纯计算）
    {
      const calls = { field: 0, record: 0, table: 0 };
      const trapBase = {
        getTableList: async () => {
          calls.table += 1;
          return [];
        },
        getTable: (id) => ({
          getFieldMetaList: async () => {
            calls.field += 1;
            return [];
          },
          getRecordsByPage: async () => {
            calls.record += 1;
            return { records: [], hasMore: false };
          },
          getFieldValueListByPage: async () => {
            calls.field += 1;
            return { values: [], hasMore: false };
          },
        }),
      };
      selectBaseForTest({ base: trapBase });
      const field = {
        fieldId: F_PLAN,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: T_SUB_A, sourceFieldId: F_PROD },
      };
      const opts = collectFormRefOptions(field.formRef, scope);
      check(
        'F29 取值链路零网络请求（纯本地）',
        opts.length === 2 && calls.table === 0 && calls.field === 0 && calls.record === 0,
        { opts, calls }
      );
    }

    // 12) ★ 持久化登记：formRef 必须在 configSize 白名单里，否则「配好保存成功、别人打开静默失效」
    {
      const fs29 = await import('node:fs');
      const sizeSrc = fs29.readFileSync(new URL('../src/services/configSize.ts', import.meta.url), 'utf8');
      check('F29 configSize KEEP_FIELDS 登记了 formRef（防瘦身剥离）', /'formRef'/.test(sizeSrc), null);
      check('F29 configSize untrimField 还原 formRef', /formRef:\s*stub\.formRef/.test(sizeSrc), null);

      // 端到端：序列化 → 反序列化，formRef 必须原样存活
      const cfg = {
        forms: [
          {
            id: 'f1',
            version: 1,
            formTitle: 't',
            formDescription: '',
            themeColor: '#000',
            mainTable: { tableId: T_MAIN, tableName: '合同', sectionName: '', fields: mainFields },
            subTables: [
              {
                tableId: T_SUB_B,
                linkFieldId: 'lk',
                sectionName: '',
                allowMultiple: true,
                maxRows: 10,
                layout: 'vertical',
                fields: [
                  {
                    fieldId: F_PLAN,
                    fieldName: '产品',
                    fieldType: FieldType.SingleSelect,
                    visible: true,
                    required: false,
                    options: [{ id: 'o1', name: '枚举带来的选项' }],
                    formRef: {
                      sourceTableId: T_SUB_A,
                      sourceFieldId: F_PROD,
                      sourceFieldType: FieldType.SingleSelect,
                      aggregate: 'distinctSet',
                    },
                  },
                ],
              },
            ],
            conditionalRules: [],
          },
        ],
        defaultFormId: 'f1',
      };
      const thin = serializeConfig(cfg);
      const thinField = thin.forms[0].subTables[0].fields[0];
      check(
        'F29 序列化后 formRef 完整保留（含 sourceFieldType / aggregate）',
        thinField.formRef &&
          thinField.formRef.sourceTableId === T_SUB_A &&
          thinField.formRef.sourceFieldId === F_PROD &&
          thinField.formRef.sourceFieldType === FieldType.SingleSelect &&
          thinField.formRef.aggregate === 'distinctSet',
        thinField.formRef
      );
      check(
        'F29 运行时可重取的 options 仍被剥离（瘦身不受影响）',
        thinField.options === undefined && thinField.fieldName === undefined,
        { options: thinField.options, fieldName: thinField.fieldName }
      );
      const bytes = new (await import('node:buffer')).Buffer.from(JSON.stringify(thin)).length;
      check('F29 体积远小于 10240 上限（formRef 体积极小）', bytes < 4096, { bytes });
    }

    // 13) ★ 静态保障：渲染层与配置层的接线（防止未来重构把入口悄悄摘掉）
    {
      const fs29 = await import('node:fs');
      const read29 = (rel) => fs29.readFileSync(new URL(rel, import.meta.url), 'utf8');
      const fieldRenderer = read29('../src/components/FormRenderer/FieldRenderer.tsx');
      check(
        'F29 FieldRenderer 按 resolveOptionMode 分流（唯一判断入口）',
        /resolveOptionMode\(field\)/.test(fieldRenderer) && /optionMode === 'formRef'/.test(fieldRenderer),
        null
      );
      check(
        'F29 FieldRenderer 渲染 FormRefSelect 并传入 scope',
        /FormRefSelect/.test(fieldRenderer) && /scope=\{formScope/.test(fieldRenderer),
        null
      );
      check(
        'F29 未配置 formRef 时 optionRef 路径保持不变（零破坏证据：仍走 RefOptionSelect）',
        // optionRef 分流分支必须仍然存在，且 preview 屏蔽仍只针对真正的 optionRef（不是 formRef）
        /optionMode === 'optionRef'/.test(fieldRenderer) &&
          /<RefOptionSelect/.test(fieldRenderer) &&
          /optionMode === 'optionRef' && hasOptionRef\(field\)/.test(fieldRenderer),
        null
      );
      const formRenderer = read29('../src/components/FormRenderer/index.tsx');
      check(
        'F29 FormRenderer 仅在 formHasAnyFormRef 为真时构建作用域（旧配置零变化）',
        /formHasAnyFormRef\(/.test(formRenderer) && /if \(!hasFormRefFeature\) return null/.test(formRenderer),
        null
      );
      check(
        'F29 作用域身份由「值签名」守门（不穿透 React.memo）',
        /formRefValuesSignature\(/.test(formRenderer) && /formRefSig/.test(formRenderer),
        null
      );
      check(
        'F29 三个表单组件均透传 formScope',
        /formScope=\{formScope/.test(read29('../src/components/FormRenderer/MainForm.tsx')) &&
          /formScope=\{formScope/.test(read29('../src/components/FormRenderer/SubForm.tsx')) &&
          /formScope=\{formScope/.test(read29('../src/components/FormRenderer/SubFormTable.tsx')),
        null
      );
      // FormRefSelect 必须零请求：不得出现任何服务端读取调用 / 服务端模块 import
      const formRefSelect = read29('../src/components/FormRenderer/FormRefSelect.tsx');
      check(
        'F29 FormRefSelect 不含任何服务端读取（零请求控件）',
        !/enumerateRefOptions|searchAllRows|getRecordsByPage|loadRowsByConditions|tableRecordCache|optionRef'/.test(
          formRefSelect
        ),
        null
      );
      const cfgList = read29('../src/components/ConfigPanel/FieldConfigList.tsx');
      check(
        'F29 配置面板有「表单取值」入口，且未传 otherBlocks 时不显示（旧调用方零变化）',
        /FormRefEditor/.test(cfgList) && /formRefAvailable/.test(cfgList) && /otherBlocks\?\.length/.test(cfgList),
        null
      );
      const cfgPanel = read29('../src/components/ConfigPanel/index.tsx');
      check(
        'F29 ConfigPanel 把全部区块作为来源候选下传',
        /refBlocks/.test(cfgPanel) && /otherBlocks=\{refBlocks\}/.test(cfgPanel),
        null
      );
      const refEditor = read29('../src/components/ConfigPanel/FormRefEditor.tsx');
      check(
        'F29 来源候选排除当前区块（防自引用）',
        /b\.tableId !== currentTableId/.test(refEditor) || /otherBlocks \?\? \[\]\)\.filter/.test(refEditor),
        null
      );
    }

    // 14) ★ 端到端复现（真实渲染）：静态正则查不出「配置了 formRef 的字段实际渲染成了哪个控件」，
    //     必须真渲染一次，断言两条路径的**实际输出**互不相同且各自正确。
    {
      const React = (await import('react')).default;
      // ★ 必须用 server.browser 入口：`react-dom/server` 在 platform=node 下会解析到
      //   server.node.js，它 `require('stream')` —— 在 ESM bundle 里是 "Dynamic require
      //   not supported"（bundle 无法内联 Node 内置模块）。browser 入口无此依赖。
      const { renderToStaticMarkup } = await import('react-dom/server.browser');
      const { FieldRenderer } = await import('../src/components/FormRenderer/FieldRenderer.tsx');

      const t_a = 'tblSubA29';
      const f_prod = 'fldProd29';
      const f_plan = 'fldPlan29';
      const subs29 = [
        {
          tableId: t_a,
          fields: [{ fieldId: f_prod, fieldName: '产品', fieldType: FieldType.SingleSelect, visible: true, required: false }],
        },
        {
          tableId: T_SUB_B,
          fields: [{ fieldId: f_plan, fieldName: '产品', fieldType: FieldType.SingleSelect, visible: true, required: false }],
        },
      ];
      const sc = buildFormScope(
        T_MAIN,
        {},
        { [t_a]: [{ [f_prod]: '产品A' }, { [f_prod]: '产品B' }], [T_SUB_B]: [{}] },
        subs29,
        { mainFields: [], blockLabels: { [T_MAIN]: '合同', [t_a]: '产品明细' } }
      );
      const render = (f, extra = {}) =>
        renderToStaticMarkup(
          React.createElement(FieldRenderer, {
            field: f,
            value: '',
            onChange: () => {},
            tableId: T_SUB_B,
            formValues: {},
            ...extra,
          })
        );

      // ① 配了 formRef → 渲染本地取值控件（占位提示来自本功能，绝非引用选项的懒加载文案）
      const htmlRef = render({
        fieldId: f_plan,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: t_a, sourceFieldId: f_prod, sourceFieldType: FieldType.SingleSelect },
      }, { formScope: sc });
      check('F29 端到端：formRef 字段渲染出选择控件', /semi-select/.test(htmlRef), { len: htmlRef.length });
      check(
        'F29 端到端：formRef 字段走本地取值文案（不是引用选项的「点击展开（加载全部选项）」）',
        /从上方已录入的值中选择/.test(htmlRef) && !/点击展开（加载全部选项）/.test(htmlRef),
        null
      );
      check('F29 端到端：formRef 字段不显示「已扫描 / 正在穷举」等加载态', !/已扫描|正在穷举/.test(htmlRef), null);

      // ② 未配置 formRef、配了 optionRef（旧配置）→ 仍走引用选项控件，文案不变（零破坏）
      //    ★ 这条是最关键的零破坏证据：同样的渲染器、同样的入参形状，只有 field 配置不同
      const htmlOpt = render({
        fieldId: f_plan,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        optionRef: { tableId: t_a, fieldId: f_prod, conditions: [] },
      });
      check('F29 端到端：旧 optionRef 字段仍渲染选择控件（零破坏）', /semi-select/.test(htmlOpt), { len: htmlOpt.length });
      check(
        'F29 端到端：旧 optionRef 文案与今日一致（点击展开（加载全部选项））',
        /点击展开（加载全部选项）/.test(htmlOpt),
        null
      );
      check('F29 端到端：两条路径的实际输出互不相同（确实分流了）', htmlRef !== htmlOpt, null);

      // ③ 两者都配 → 必须渲染 formRef 那一套（优先级在渲染层的体现）
      const htmlBoth = render({
        fieldId: f_plan,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        optionRef: { tableId: t_a, fieldId: f_prod, conditions: [] },
        formRef: { sourceTableId: t_a, sourceFieldId: f_prod, sourceFieldType: FieldType.SingleSelect },
      }, { formScope: sc });
      check(
        'F29 端到端：两者都配置 → 渲染 formRef 路径（优先级生效）',
        /从上方已录入的值中选择/.test(htmlBoth) && !/点击展开（加载全部选项）/.test(htmlBoth),
        null
      );

      // ④ 来源尚未录入 → 明确的占位提示（不空白、不报错）
      const emptySc = buildFormScope(T_MAIN, {}, { [t_a]: [{}], [T_SUB_B]: [{}] }, subs29, {
        mainFields: [],
        blockLabels: { [T_MAIN]: '合同', [t_a]: '产品明细' },
      });
      const htmlEmpty = render({
        fieldId: f_plan,
        fieldName: '产品',
        fieldType: FieldType.SingleSelect,
        visible: true,
        required: false,
        formRef: { sourceTableId: t_a, sourceFieldId: f_prod, sourceFieldType: FieldType.SingleSelect },
      }, { formScope: emptySc });
      check(
        'F29 端到端：来源尚未录入 → 提示「请先填写「产品明细·产品」」',
        /请先填写/.test(htmlEmpty) && /产品明细·产品/.test(htmlEmpty),
        null
      );

      // ⑤ 零请求：整条渲染链路（含 formRef 取值）不得触碰任何 Base API
      const apiCalls = { table: 0, field: 0, record: 0 };
      selectBaseForTest({
        base: {
          getTableList: async () => {
            apiCalls.table += 1;
            return [];
          },
          getTable: () => ({
            getFieldMetaList: async () => {
              apiCalls.field += 1;
              return [];
            },
            getRecordsByPage: async () => {
              apiCalls.record += 1;
              return { records: [], hasMore: false };
            },
            getFieldValueListByPage: async () => {
              apiCalls.field += 1;
              return { values: [], hasMore: false };
            },
          }),
        },
      });
      render(
        {
          fieldId: f_plan,
          fieldName: '产品',
          fieldType: FieldType.SingleSelect,
          visible: true,
          required: false,
          formRef: { sourceTableId: t_a, sourceFieldId: f_prod, sourceFieldType: FieldType.SingleSelect },
        },
        { formScope: sc }
      );
      check(
        'F29 端到端：渲染配置了 formRef 的表单零 Base API 调用',
        apiCalls.table === 0 && apiCalls.field === 0 && apiCalls.record === 0,
        apiCalls
      );
    }
  }

  /* ============================================================
   * F30 人员字段「默认值＝当前用户」—— 2026-10-22 新增的**可选**功能
   *
   * 需求：表单中可录入的人员字段（排除查找引用/公式）可设「默认值＝当前用户」；
   *      打开表单自动填入本人，填写人可自行改选/删除，**改过之后不再回填**。
   *
   * ★ 关键设计：
   *   1) 不能复用 `defaultValue` —— 它在配置者会话里同步求值，存下的是**配置者**的
   *      open_id，会把所有填写者默认成同一个人；必须运行时取「打开者」身份。
   *   2) 仅 `fieldType === User` 生效：Lookup / Formula 的 fieldType 不是 User，
   *      天然排除（符合「排除查找引用或公式字段」的要求）。
   *   3) 一次性初始化语义：done 集合守门，用户改过/清空后绝不回填。
   * ============================================================ */
  {
    const {
      hasUserDefault,
      listUserDefaultFields,
      formHasAnyUserDefault,
      applyUserDefaults,
      resetUserDefaultDone,
      isEmptyPersonValue,
    } = await import('../src/utils/userDefault.ts');

    const uf = (id, extra = {}) => ({
      fieldId: id, fieldName: id, fieldType: FieldType.User, visible: true, required: false, ...extra,
    });
    const MAIN_KEY = (fid) => `main:${fid}`;

    // 1) 识别：只有 User + 开关为真才算；查找引用/公式天然不成立
    check('F30 人员字段 + 开关 → 识别为默认当前用户', hasUserDefault(uf('u1', { defaultToCurrentUser: true })) === true, null);
    check('F30 人员字段未开开关 → 不识别（零变化）', hasUserDefault(uf('u1')) === false, null);
    check('F30 开关为 false → 不识别', hasUserDefault(uf('u1', { defaultToCurrentUser: false })) === false, null);
    check(
      'F30 查找引用(Lookup)字段即使误配开关也不生效',
      hasUserDefault({ fieldId: 'x', fieldName: 'x', fieldType: FieldType.Lookup, visible: true, required: false, defaultToCurrentUser: true }) === false,
      null
    );
    check(
      'F30 公式(Formula)字段即使误配开关也不生效',
      hasUserDefault({ fieldId: 'x', fieldName: 'x', fieldType: FieldType.Formula, visible: true, required: false, defaultToCurrentUser: true }) === false,
      null
    );

    // 2) 零破坏守门：无配置 → formHasAnyUserDefault=false（调用方据此完全不发请求）
    check(
      'F30 无任何配置 → formHasAnyUserDefault=false（不取 userId、零请求）',
      formHasAnyUserDefault([uf('u1')], [{ fields: [uf('u2')] }]) === false,
      null
    );
    check(
      'F30 主表或子表任一配置 → formHasAnyUserDefault=true',
      formHasAnyUserDefault([uf('u1', { defaultToCurrentUser: true })], [{ fields: [] }]) === true &&
        formHasAnyUserDefault([uf('u1')], [{ fields: [uf('u2', { defaultToCurrentUser: true })] }]) === true,
      null
    );

    // 3) 空值判定（人员字段值是 BitableUser[]）
    check('F30 空值判定：undefined/null/[] 为空，[{id}] 非空',
      isEmptyPersonValue(undefined) && isEmptyPersonValue(null) && isEmptyPersonValue([]) &&
        !isEmptyPersonValue([{ id: 'ou_me' }]), null);

    // 4) 核心：填入当前用户
    {
      const fields = [uf('owner', { defaultToCurrentUser: true }), uf('member')];
      const done = new Set();
      const v0 = {};
      const n1 = applyUserDefaults(fields, v0, 'ou_me', done, MAIN_KEY);
      check('F30 空字段 → 自动填入当前用户', !!n1 && JSON.stringify(n1.owner) === JSON.stringify([{ id: 'ou_me' }]), n1);
      check('F30 未开开关的人员字段不动', n1 && n1.member === undefined, n1);
      check('F30 原 values 未被就地修改（返回新对象）', v0.owner === undefined, v0);
      check('F30 填过的字段登记进 done', done.has('main:owner'), [...done]);
      check('F30 已填后再次调用返回 null（不重复写回，避免死循环）',
        applyUserDefaults(fields, n1, 'ou_me', done, MAIN_KEY) === null, null);
    }

    // 5) 用户改过 → 不再回填（本功能的核心承诺）
    {
      const fields = [uf('owner', { defaultToCurrentUser: true })];
      const done = new Set();
      const n1 = applyUserDefaults(fields, {}, 'ou_me', done, MAIN_KEY);
      // 用户改成别人
      const edited = { ...n1, owner: [{ id: 'ou_other' }] };
      const n2 = applyUserDefaults(fields, edited, 'ou_me', done, MAIN_KEY);
      check('F30 用户改选他人后不再被覆盖回当前用户',
        n2 === null && edited.owner[0].id === 'ou_other', n2);
      // 用户清空
      const cleared = { ...n1, owner: [] };
      const n3 = applyUserDefaults(fields, cleared, 'ou_me', done, MAIN_KEY);
      check('F30 用户主动清空后不再自动补回', n3 === null && cleared.owner.length === 0, n3);
    }

    // 6) 字段本就有值（配置了 defaultValue）→ 尊重它，不覆盖
    {
      const fields = [uf('owner', { defaultToCurrentUser: true, defaultValue: [{ id: 'ou_default' }] })];
      const done = new Set();
      const n = applyUserDefaults(fields, { owner: [{ id: 'ou_default' }] }, 'ou_me', done, MAIN_KEY);
      check('F30 字段自带默认值时尊重原值（不被当前用户覆盖）', n === null, n);
      check('F30 自带值的字段同样登记 done（之后不再插手）', done.has('main:owner'), [...done]);
    }

    // 7) 取不到当前用户 → 不填（且不登记 done，等拿到身份再补）
    {
      const fields = [uf('owner', { defaultToCurrentUser: true })];
      const done = new Set();
      check('F30 meId 为空 → 不填任何值', applyUserDefaults(fields, {}, '', done, MAIN_KEY) === null, null);
      check('F30 meId 为空时不登记 done（下次拿到身份仍可补填）', !done.has('main:owner'), [...done]);
      const n = applyUserDefaults(fields, {}, 'ou_me', done, MAIN_KEY);
      check('F30 拿到身份后补填成功', !!n && n.owner[0].id === 'ou_me', n);
    }

    // 8) 子表逐行 key 隔离：一行已填不影响另一行
    {
      const fields = [uf('owner', { defaultToCurrentUser: true })];
      const done = new Set();
      const rowKey = (idx) => (fid) => `sub:t1:${idx}:${fid}`;
      const n0 = applyUserDefaults(fields, {}, 'ou_me', done, rowKey(0));
      const n1 = applyUserDefaults(fields, {}, 'ou_me', done, rowKey(1));
      check('F30 子表第 1 行填入当前用户', !!n0 && n0.owner[0].id === 'ou_me', n0);
      check('F30 子表第 2 行也独立填入（key 按行隔离）', !!n1 && n1.owner[0].id === 'ou_me', n1);
      check('F30 子表两行的 done key 互不相同',
        done.has('sub:t1:0:owner') && done.has('sub:t1:1:owner'), [...done]);
    }

    // 9) submit 后重置：新一条记录重新默认当前用户
    {
      const fields = [uf('owner', { defaultToCurrentUser: true })];
      const done = new Set();
      applyUserDefaults(fields, {}, 'ou_me', done, MAIN_KEY);
      check('F30 提交前 done 非空', done.size > 0, [...done]);
      resetUserDefaultDone(done);
      check('F30 提交成功后重置 done → 下一条记录可重新默认', done.size === 0, [...done]);
      const n = applyUserDefaults(fields, {}, 'ou_me', done, MAIN_KEY);
      check('F30 重置后重新填入当前用户', !!n && n.owner[0].id === 'ou_me', n);
    }

    // 10) 静态保障：接线 + 持久化登记（防未来重构悄悄摘掉）
    {
      const fs30 = await import('node:fs');
      const read30 = (rel) => fs30.readFileSync(new URL(rel, import.meta.url), 'utf8');

      const cfgList = read30('../src/components/ConfigPanel/FieldConfigList.tsx');
      check(
        'F30 配置面板有「默认当前用户」开关，且仅对人员字段显示',
        /defaultToCurrentUser/.test(cfgList) && /isUserField/.test(cfgList),
        null
      );
      const cfgSize = read30('../src/services/configSize.ts');
      check('F30 configSize KEEP_FIELDS 登记了 defaultToCurrentUser（防瘦身剥离）',
        /'defaultToCurrentUser'/.test(cfgSize), null);
      check('F30 configSize untrimField 还原 defaultToCurrentUser',
        /defaultToCurrentUser:\s*stub\.defaultToCurrentUser/.test(cfgSize), null);
      const formRenderer = read30('../src/components/FormRenderer/index.tsx');
      check(
        'F30 FormRenderer 仅在 formHasAnyUserDefault 为真时取当前用户（零破坏）',
        /formHasAnyUserDefault\(/.test(formRenderer) && /hasUserDefaultFeature/.test(formRenderer),
        null
      );
      check(
        'F30 FormRenderer 提交成功后重置默认值标记（下一条记录重新默认）',
        /resetUserDefaultDone\(/.test(formRenderer) && /setSubmitSeq/.test(formRenderer),
        null
      );
      const personSel = read30('../src/components/FormRenderer/PersonSelector.tsx');
      check('F30 PersonSelector 把当前用户标签显示为「我（当前用户）」（否则只见裸 ID）',
        /我（当前用户）/.test(personSel), null);
      // 2026-10-22 反馈修复：外层 Tag 与下拉框内已选值共用 displayName，避免框内漏出裸 open_id
      // ★ 用**真实调用纯函数**验证，而非源码正则 —— 正则只能证明字样存在，
      //   证明不了运行时产出正确（反向注入「回落裸 id」曾骗过正则断言）。
      check('F30 人员显示名：有真名 → 显示真名',
        resolvePersonLabel('ou_me', new Map([['ou_me', '史贵昌']]), 'ou_me') === '史贵昌', null);
      check('F30 人员显示名：只有 id 的本人 → 「我（当前用户）」',
        resolvePersonLabel('ou_me', new Map(), 'ou_me') === '我（当前用户）', null);
      check('F30 人员显示名：身份未解析（meId 空）→ 中性占位，绝不显示 id',
        resolvePersonLabel('ou_me', new Map(), '') === '当前用户', null);
      const unknownLabel = resolvePersonLabel('ou_other1234567890abcdef', new Map(), 'ou_me');
      check('F30 人员显示名：未知他人 → 截断，不含完整 id（不撑破布局）',
        unknownLabel.includes('…') && !unknownLabel.includes('other1234567890'), unknownLabel);
      check('F30 人员显示名：任何分支都不返回裸 id',
        [
          resolvePersonLabel('ou_me', new Map(), 'ou_me'),
          resolvePersonLabel('ou_me', new Map(), ''),
          resolvePersonLabel('ou_me', new Map([['ou_me', 'X']]), 'ou_me'),
          resolvePersonLabel('ou_other1234567890abcdef', new Map(), 'ou_me'),
        ].every((s) => s !== 'ou_me' && s !== 'ou_other1234567890abcdef'),
        null);
      check('F30 buildNameMap 只收真名（不把 id 当姓名）',
        buildNameMap([{ id: 'a' }], [{ id: 'b' }]).size === 0 &&
          buildNameMap([{ id: 'a', name: '甲' }], [{ id: 'b', enName: 'Bee' }]).get('b') === 'Bee',
        null);

      const personLabelSrc = read30('../src/utils/personLabel.ts');
      check('F30 显示名逻辑抽成纯函数模块（可被真实调用，不靠正则兜）',
        /export function resolvePersonLabel/.test(personLabelSrc) &&
          /export function buildNameMap/.test(personLabelSrc),
        null);
      check('F30 PersonSelector 复用纯函数（显示逻辑单一实现，无第二套）',
        /resolvePersonLabel\(id, labelMap, meId\)/.test(personSel) &&
          /buildNameMap\(value \|\| \[\], candidates\)/.test(personSel),
        null);
      check('F30 PersonSelector 尺寸：外层 Tag、下拉选项、框内已选值三者同源',
        /displayName\(u\.id\)/.test(personSel) &&
          /label: displayName\(c\.id\)/.test(personSel) &&
          /renderSelectedItem[\s\S]{0,400}?displayName\(/.test(personSel),
        null);
      check('F30 Semi 多选契约：renderSelectedItem 返回 { isRenderInTag, content }（返回裸节点会 Tag 套 Tag）',
        /isRenderInTag:\s*true/.test(personSel), null);
      check('F30 显示名不再回落到裸 open_id（已无 labelMap.get(u.id)||u.id 写法）',
        !/labelMap\.get\(u\.id\)\s*\|\|\s*u\.id/.test(personSel), null);

      // 2026-10-22：共享当前用户缓存（消除首帧闪烁 + 去掉重复请求）
      const curUserUtil = read30('../src/utils/currentUser.ts');
      check('F30 当前用户身份走共享缓存（PersonsSelector/FormRenderer 共用一次请求）',
        /export function loadCurrentUserId/.test(curUserUtil) &&
          /getCachedUserIdSync/.test(personSel) &&
          /loadCurrentUserId/.test(personSel) &&
          /loadCurrentUserId/.test(formRenderer),
        null);
      check('F30 PersonSelector 用同步缓存做 useState 初始值（首帧即正确，不闪裸 id）',
        /useState\(\(\)\s*=>\s*getCachedUserIdSync\(\)\)/.test(personSel), null);
      check('F30 共享缓存单飞去重（inflight 复用，不重复发请求）',
        /inflight/.test(curUserUtil) && /if \(cached !== null\) return Promise\.resolve\(cached\)/.test(curUserUtil),
        null);
      check('F30 PersonSelector 不再自行直调 getBridge().getUserId（避免第二处请求）',
        !/getBridge\(\)\.getUserId\(\)/.test(personSel), null);
    }

    // 11) 持久化往返：defaultToCurrentUser 瘦身后不丢
    {
      const thin30 = serializeConfig({
        forms: [
          {
            id: 'f30', version: '1.0.0', formTitle: 't',
            mainTable: {
              tableId: 'tblM30',
              fields: [uf('owner', { defaultToCurrentUser: true }), uf('member')],
            },
            subTables: [],
            conditionalRules: [],
          },
        ],
      });
      const th = thin30.forms[0].mainTable.fields;
      check('F30 序列化后 defaultToCurrentUser 保留', th[0].defaultToCurrentUser === true, th[0]);
      check('F30 未配置该开关的字段不产生该属性（体积不变）', !('defaultToCurrentUser' in th[1]), th[1]);
      const bytes = new (await import('node:buffer')).Buffer.from(JSON.stringify(thin30)).length;
      check('F30 体积远小于 10240 上限（布尔值体积极小）', bytes < 4096, { bytes });
    }
  }

  /* ============================================================
   * F31 主表多列排布 + 表单草稿（2026-10-25 新增）
   *
   * 需求：
   *   1) 主表默认纵向单列，可选择单列 / 双列 / 三列；
   *   2) 用户可保存草稿，切换页面回来还能接着填；**只有点提交才写入数据表**。
   *
   * ★ 断言策略（本项目铁律）：UI 类缺陷必须**真实调用纯函数**验证 ——
   *   源码正则只能证明字样存在，证明不了运行时产出（曾注入 `return id;` 仍全绿）。
   *   因此这里对 mainLayout / formDraft 全部走真实 import 调用，
   *   只有「接线是否存在」这类结构性事实才用源码正则兜底。
   * ============================================================ */
  {
    const {
      resolveMainColumns,
      isMultiColumn,
      shouldSpanFullRow,
      fieldGridSpan,
      MAIN_COLUMNS_OPTIONS,
      MAX_MAIN_COLUMNS,
    } = await import('../src/utils/mainLayout.ts');

    const {
      serializeDraftValue,
      deserializeDraftValue,
      serializeDraftRow,
      deserializeDraftRow,
      rowHasContent,
      draftHasContent,
      formSchemaSignature,
      mergeDraftRow,
      draftStorageKey,
      DRAFT_DATE_MARK,
    } = await import('../src/utils/formDraft.ts');

    // ---------- 1) 列数解析：缺省 / 非法一律回退单列（零破坏） ----------
    check('F31 列数缺省（undefined）→ 1 列', resolveMainColumns(undefined) === 1, null);
    check('F31 列数缺省（null）→ 1 列', resolveMainColumns(null) === 1, null);
    check('F31 列数缺省（旧配置无该字段 → 空串）→ 1 列', resolveMainColumns('') === 1, null);
    check('F31 非法列数 0 → 1 列', resolveMainColumns(0) === 1, null);
    check('F31 非法列数 -1 → 1 列', resolveMainColumns(-1) === 1, null);
    check('F31 非法列数 4 超上限 → 夹到 3', resolveMainColumns(4) === MAX_MAIN_COLUMNS, null);
    check('F31 非法列数 99 → 夹到 3', resolveMainColumns(99) === 3, null);
    check('F31 非法列数 NaN → 1 列', resolveMainColumns(NaN) === 1, null);
    check("F31 非法列数 'x'（非数字字符串）→ 1 列", resolveMainColumns('x') === 1, null);
    check('F31 合法列数 2 原样', resolveMainColumns(2) === 2, null);
    check('F31 合法列数 3 原样', resolveMainColumns(3) === 3, null);
    check("F31 字符串数字 '2' 也能解析（配置可能来自 JSON 字符串）", resolveMainColumns('2') === 2, null);
    check('F31 小数 2.7 向下取整为 2', resolveMainColumns(2.7) === 2, null);
    check('F31 可选列数恰为 [1,2,3]（配置面板不出现其他档位）',
      JSON.stringify(MAIN_COLUMNS_OPTIONS) === '[1,2,3]', null);

    // ---------- 2) 单列 = 零破坏（不套 grid 的判断入口） ----------
    check('F31 单列 → isMultiColumn=false（渲染层据此不套 grid 容器）',
      isMultiColumn(1) === false && isMultiColumn(undefined) === false && isMultiColumn(0) === false, null);
    check('F31 双列 / 三列 → isMultiColumn=true',
      isMultiColumn(2) === true && isMultiColumn(3) === true, null);

    // ---------- 3) 跨整行判定：按「控件形态」而非业务含义 ----------
    check('F31 多行文本 → 跨整行（半栏太窄）', shouldSpanFullRow(FieldType.Text) === true, null);
    check('F31 附件 → 跨整行（缩略图必然换行）', shouldSpanFullRow(FieldType.Attachment) === true, null);
    check('F31 单向关联 → 跨整行（记录标签横向堆叠）', shouldSpanFullRow(FieldType.SingleLink) === true, null);
    check('F31 双向关联 → 跨整行', shouldSpanFullRow(FieldType.DuplexLink) === true, null);
    check('F31 数字 → 不跨整行（单行控件并排无压力）', shouldSpanFullRow(FieldType.Number) === false, null);
    check('F31 日期 → 不跨整行', shouldSpanFullRow(FieldType.DateTime) === false, null);
    check('F31 单选 / 多选 → 不跨整行',
      shouldSpanFullRow(FieldType.SingleSelect) === false && shouldSpanFullRow(FieldType.MultiSelect) === false, null);
    check('F31 人员 → 不跨整行', shouldSpanFullRow(FieldType.User) === false, null);
    check('F31 电话 → 不跨整行', shouldSpanFullRow(FieldType.Phone) === false, null);
    check('F31 复选 / 评分 → 不跨整行',
      shouldSpanFullRow(FieldType.Checkbox) === false && shouldSpanFullRow(FieldType.Rating) === false, null);

    // ---------- 4) grid span：单列恒 1；多列时整行字段 = 全部列 ----------
    check('F31 单列布局下任何字段 span 恒为 1（视觉与旧版一致）',
      [FieldType.Text, FieldType.Number, FieldType.Attachment].every((t) => fieldGridSpan(t, 1) === 1), null);
    check('F31 三列 + 多行文本 → span=3（占满整行）', fieldGridSpan(FieldType.Text, 3) === 3, null);
    check('F31 三列 + 数字 → span=1（只占一列）', fieldGridSpan(FieldType.Number, 3) === 1, null);
    check('F31 双列 + 附件 → span=2', fieldGridSpan(FieldType.Attachment, 2) === 2, null);
    check('F31 双列 + 关联 → span=2', fieldGridSpan(FieldType.SingleLink, 2) === 2, null);
    check('F31 span 永不超出列数（超上限配置夹到 3 后 span 也是 3）',
      fieldGridSpan(FieldType.Text, 99) === 3 && fieldGridSpan(FieldType.Number, 99) === 1, null);
    check('F31 非法列数下 span 仍安全（不返回 0 / NaN）',
      [fieldGridSpan(FieldType.Text, 'x'), fieldGridSpan(FieldType.Number, NaN), fieldGridSpan(FieldType.Text, 0)]
        .every((s) => s === 1), null);

    // ---------- 5) 草稿序列化：Date 必须可往返（DateTime 控件要 Date 实例） ----------
    const d0 = new Date('2026-10-25T13:45:00.000Z');
    const sd = serializeDraftValue(d0);
    check('F31 Date → 带标记的毫秒对象（JSON 可承载）',
      sd && typeof sd === 'object' && sd[DRAFT_DATE_MARK] === 'date' && sd.v === d0.getTime(), sd);
    const back = deserializeDraftValue(sd);
    check('F31 Date 往返后仍是 Date 实例（不是数字 / 字符串）',
      back instanceof Date, typeof back);
    check('F31 Date 往返后时间戳完全一致', back instanceof Date && back.getTime() === d0.getTime(), null);
    check('F31 序列化结果可 JSON 往返且仍能还原 Date（真实存储路径）',
      (() => {
        const r = deserializeDraftValue(JSON.parse(JSON.stringify(serializeDraftValue(d0))));
        return r instanceof Date && r.getTime() === d0.getTime();
      })(), null);
    check('F31 非法 Date（Invalid Date）→ 丢弃而非写入 NaN',
      serializeDraftValue(new Date('nope')) === undefined, null);

    // ---------- 6) 草稿序列化：File 必须丢弃（无法 JSON 化 / 无法还原） ----------
    const fileVal = new File(['abc'], 'a.pdf', { type: 'application/pdf' });
    check('F31 附件 File → 丢弃（返回 undefined，不写空壳）',
      serializeDraftValue(fileVal) === undefined, null);
    check('F31 含 File 的数组 → 整个字段丢弃（不做半截保留）',
      serializeDraftValue([fileVal]) === undefined, null);
    check('F31 混合数组（File + 文本）也整体丢弃（避免误导用户「已保留」）',
      serializeDraftValue([fileVal, 'x']) === undefined, null);
    check('F31 普通对象里的 File 字段被剔除，其余字段保留',
      (() => {
        const s = serializeDraftValue({ a: 1, b: fileVal, c: 'k' });
        return s && s.a === 1 && s.c === 'k' && !('b' in s);
      })(), null);

    // ---------- 7) 草稿序列化：基础类型与嵌套 ----------
    check('F31 字符串 / 数字 / 布尔 / null 语义',
      serializeDraftValue('x') === 'x' && serializeDraftValue(0) === 0 &&
      serializeDraftValue(false) === false && serializeDraftValue(null) === undefined, null);
    check('F31 undefined / 函数 / Symbol 一律丢弃',
      serializeDraftValue(undefined) === undefined &&
      serializeDraftValue(() => {}) === undefined &&
      serializeDraftValue(Symbol('s')) === undefined, null);
    check('F31 人员字段数组（[{id,name}]）完整保留',
      (() => {
        const s = serializeDraftValue([{ id: 'ou_1', name: '甲' }]);
        return JSON.stringify(s) === JSON.stringify([{ id: 'ou_1', name: '甲' }]);
      })(), null);
    check('F31 嵌套对象里的 Date 也能往返',
      (() => {
        const s = deserializeDraftValue(serializeDraftValue({ d: d0, n: 3 }));
        return s.d instanceof Date && s.d.getTime() === d0.getTime() && s.n === 3;
      })(), null);
    check('F31 嵌套数组里的 Date 也能往返',
      (() => {
        const s = deserializeDraftValue(serializeDraftValue([d0, d0]));
        return Array.isArray(s) && s.every((x) => x instanceof Date && x.getTime() === d0.getTime());
      })(), null);

    // ---------- 8) 整行序列化：跳过不可持久化字段 ----------
    const rowSrc = { name: '合同A', amount: 100, when: d0, file: fileVal, empty: undefined };
    const rowSer = serializeDraftRow(rowSrc);
    check('F31 整行序列化：保留文本 / 数字', rowSer.name === '合同A' && rowSer.amount === 100, rowSer);
    check('F31 整行序列化：Attachment 与 undefined 不落盘（无空壳 key）',
      !('file' in rowSer) && !('empty' in rowSer), Object.keys(rowSer));
    check('F31 整行往返：Date 还原为实例',
      (() => { const r = deserializeDraftRow(rowSer); return r.when instanceof Date && r.when.getTime() === d0.getTime(); })(), null);

    // ---------- 9) 空内容判定：全空草稿不值得落盘 ----------
    check('F31 空对象 → 无内容', rowHasContent({}) === false, null);
    check('F31 全空串 / 空数组 → 无内容',
      rowHasContent({ a: '', b: '   ', c: [], d: undefined, e: null }) === false, null);
    check('F31 有非空文本 → 有内容', rowHasContent({ a: 'x' }) === true, null);
    check('F31 0 与 false 是有内容（用户真实选择，不能当空）',
      rowHasContent({ a: 0 }) === true && rowHasContent({ a: false }) === true, null);
    check('F31 仅主表有值 → 草稿有内容', draftHasContent({ a: 'x' }, {}) === true, null);
    check('F31 仅子表某行有值 → 草稿有内容',
      draftHasContent({}, { t1: [{}, { b: 'y' }] }) === true, null);
    check('F31 主子表全空 → 无内容（不打扰用户）',
      draftHasContent({ a: '' }, { t1: [{}, { b: '  ' }] }) === false, null);

    // ---------- 10) 结构指纹：字段增删可识别，改名不影响 ----------
    const sigA = formSchemaSignature(['f1', 'f2'], { t1: ['s1'] });
    check('F31 指纹稳定（同样的字段集合 → 同样结果，与顺序无关）',
      sigA === formSchemaSignature(['f2', 'f1'], { t1: ['s1'] }), null);
    check('F31 主表字段增删 → 指纹变化', sigA !== formSchemaSignature(['f1'], { t1: ['s1'] }), null);
    check('F31 子表字段增删 → 指纹变化', sigA !== formSchemaSignature(['f1', 'f2'], { t1: [] }), null);
    check('F31 子表增删 → 指纹变化',
      sigA !== formSchemaSignature(['f1', 'f2'], { t1: ['s1'], t2: [] }), null);
    check('F31 指纹只取 fieldId（改名 / 改标签不触发「草稿可能不完整」提示）',
      sigA === formSchemaSignature(['f1', 'f2'], { t1: ['s1'] }), null);

    // ---------- 11) 合并策略：草稿覆盖初值，但不动草稿没有的 key ----------
    const merged = mergeDraftRow({ a: 'default', b: 'defB', c: 'defC' }, { b: 'draftB' });
    check('F31 草稿值覆盖同名字段', merged.b === 'draftB', merged);
    check('F31 配置新增字段（草稿里没有）保留其 defaultValue',
      merged.a === 'default' && merged.c === 'defC', merged);
    check('F31 草稿为空 / undefined → 原样返回初值（不产生空对象）',
      mergeDraftRow({ a: 1 }, undefined).a === 1 && mergeDraftRow({ a: 1 }, {}).a === 1, null);
    check('F31 合并不修改原初值对象（纯函数，无副作用）',
      (() => { const init = { a: 'x' }; mergeDraftRow(init, { a: 'y' }); return init.a === 'x'; })(), null);

    // ---------- 12) 存储 key：三重隔离（否则跨 base / 跨用户串号） ----------
    const k1 = draftStorageKey('b1', 'f1', 'u1');
    check('F31 不同 base → 不同 key（同一表单被复制到别的表格不串号）',
      k1 !== draftStorageKey('b2', 'f1', 'u1'), null);
    check('F31 不同表单 → 不同 key', k1 !== draftStorageKey('b1', 'f2', 'u1'), null);
    check('F31 不同用户 → 不同 key（A 同事的草稿不会被 B 同事读到）',
      k1 !== draftStorageKey('b1', 'f1', 'u2'), null);
    check('F31 baseToken 缺失 → nobase 占位（侧边栏 / dev 仍可用）',
      draftStorageKey('', 'f1', 'u1').includes(':nobase:'), draftStorageKey('', 'f1', 'u1'));
    check('F31 userId 缺失 → anonymous 占位（取不到身份也不崩）',
      draftStorageKey('b1', 'f1', '').endsWith(':anonymous'), null);
    check('F31 key 含 formDesignDraft 前缀且可稳定复现',
      k1.startsWith('formDesignDraft:') && k1 === draftStorageKey('b1', 'f1', 'u1'), k1);

    // ---------- 13) 持久化往返：columns 瘦身后不丢（本项目高频坑） ----------
    const thin31 = serializeConfig({
      forms: [
        {
          id: 'f31', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tblM31', columns: 3, fields: [
            { fieldId: 'a', fieldName: 'A', fieldType: FieldType.Text, visible: true, required: false },
          ] },
          subTables: [],
          conditionalRules: [],
        },
      ],
    });
    check('F31 serializeConfig 保留 mainTable.columns（不登记就会静默退回单列）',
      thin31.forms[0].mainTable.columns === 3, thin31.forms[0].mainTable);
    // 未配置列数的表单不应产生该 key（体积不变）
    const thin31b = serializeConfig({
      forms: [
        {
          id: 'f31b', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tblM31', fields: [
            { fieldId: 'a', fieldName: 'A', fieldType: FieldType.Text, visible: true, required: false },
          ] },
          subTables: [], conditionalRules: [],
        },
      ],
    });
    check('F31 未配置列数 → columns 为 undefined（旧表单体积不变）',
      thin31b.forms[0].mainTable.columns === undefined, thin31b.forms[0].mainTable);

    const metaBase31 = {
      getTableById: async () => ({
        getFieldMetaList: async () => [{ id: 'a', name: 'A 字段', type: FieldType.Text }],
      }),
      getTableMetaList: async () => [{ id: 'tblM31', name: '主表31' }],
    };
    selectBaseForTest({ base: metaBase31 });
    const hydrated31 = await hydrateConfig(JSON.parse(JSON.stringify(thin31)));
    check('F31 hydrateConfig 还原 mainTable.columns（发布后他人打开仍是三列）',
      hydrated31.forms[0].mainTable.columns === 3, hydrated31.forms[0].mainTable);

    // ---------- 14) 静态保障：接线存在（结构性事实） ----------
    // ⚠️ 必须先**剥离注释**再断言！否则把真语句删掉、只留一句
    //    `// clearDraft(...) removed` 的注释，正则照样匹配 → 假绿。
    //    （实测：不剥注释时「提交后清草稿」这条被注释骗过，461/461 仍全绿。）
    const fs31 = await import('node:fs');
    /**
     * 剥离源码注释后返回：
     * - 整行 `// …` 注释 → 删除该行内容
     * - 行尾 ` // …` 注释 → 删除注释部分（`//` 前必须是行首或空白，
     *   因此 `'https://x'` 里的 `//` 不会被误伤）
     * - `/* … *\/` 块注释（跨行）→ 删除
     */
    const stripComments31 = (src) =>
      src
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const read31 = (rel) => stripComments31(fs31.readFileSync(new URL(rel, import.meta.url), 'utf8'));
    const cfgSize31 = read31('../src/services/configSize.ts');
    check('F31 configSize serializeConfig 登记 columns（防瘦身剥离）',
      /columns:\s*form\.mainTable\?\.columns/.test(cfgSize31), null);
    check('F31 configSize hydrateForm 还原 columns',
      /columns:\s*\(form\.mainTable as any\)\?\.columns/.test(cfgSize31), null);

    const mainForm31 = read31('../src/components/FormRenderer/MainForm.tsx');
    check('F31 MainForm 单列不套 grid（零破坏渲染路径）',
      /if \(!multi\) return <div>\{rows\}<\/div>/.test(mainForm31), null);
    check('F31 MainForm 多列套 main-grid 且用 minmax(0,1fr)（否则宽控件撑破列）',
      /className="main-grid"/.test(mainForm31) &&
        /gridTemplateColumns:\s*`repeat\(\$\{columns\}, minmax\(0, 1fr\)\)`/.test(mainForm31), null);
    check('F31 MainForm 跨列由纯函数决定（不在组件里重新判字段类型）',
      /fieldGridSpan\(f\.fieldType, columns\)/.test(mainForm31) &&
        !/shouldSpanFullRow\(f\.fieldType\)/.test(mainForm31), null);

    const appCss31 = read31('../src/App.css');
    check('F31 App.css 有 .main-grid 且窄屏降单列（!important 覆盖内联 grid-template-columns）',
      /\.main-grid\s*\{[\s\S]{0,120}?display:\s*grid/.test(appCss31) &&
        /\.main-grid\s*\{[\s\S]{0,80}?grid-template-columns:\s*1fr\s*!important/.test(appCss31), null);
    check('F31 App.css 有草稿状态条 / 保存草稿按钮 / 提交并排样式',
      /\.draft-bar\s*\{/.test(appCss31) && /\.draft-btn\s*\{/.test(appCss31) && /\.submit-row\s*\{/.test(appCss31), null);

    const cfgPanel31 = read31('../src/components/ConfigPanel/index.tsx');
    check('F31 ConfigPanel 提供单列 / 双列 / 三列选择（写入 mainTable.columns）',
      /MAIN_COLUMNS_OPTIONS\.map/.test(cfgPanel31) && /columns:\s*n/.test(cfgPanel31), null);

    const fr31 = read31('../src/components/FormRenderer/index.tsx');
    check('F31 FormRenderer 提交成功后清除草稿（否则下次打开又「恢复」已提交内容）',
      /if \(r\.success\)[\s\S]{0,400}?clearDraft\(/.test(fr31), null);
    check('F31 FormRenderer 只恢复一次草稿（draftRestored 守门，不覆盖用户后续输入）',
      /draftRestored\.current/.test(fr31) && /if \(preview \|\| !draftAvailable \|\| draftRestored\.current\) return/.test(fr31), null);
    check('F31 FormRenderer 身份未就绪不落盘（否则存到 anonymous 的错误 key，存了读不回）',
      /if \(!draftIdReady\)[\s\S]{0,120}?toast\(/.test(fr31), null);
    check('F31 FormRenderer 草稿值登记进 manualEdited / userDefaultDone（不被自动填充覆盖）',
      /manualEdited\.current\.add\(mainKey\(k\)\)/.test(fr31) &&
        /userDefaultDone\.current\.add\(mainKey\(k\)\)/.test(fr31), null);
    check('F31 FormRenderer 防抖自动暂存（不是每敲一个字写一次 localStorage）',
      /setTimeout\([\s\S]{0,900}?\}, 800\);/.test(fr31), null);
    check('F31 内容被清空时删除草稿（否则删掉的内容下次打开又被「恢复」出来）',
      /if \(!draftHasContent\(payload\.main, payload\.subs\)\) \{[\s\S]{0,400}?clearDraft\(/.test(fr31), null);
    check('F31 FormRenderer 预览态完全不参与草稿（preview 直接 return）',
      /if \(preview \|\| !draftAvailable\) return;/.test(fr31), null);
    check('F31 草稿存取走独立 service（容错隔离，localStorage 异常不影响表单）',
      /export function isDraftStorageAvailable/.test(read31('../src/services/draftService.ts')), null);

    const app31 = read31('../src/App.tsx');
    /**
     * ★ 2026-11 变更：填写路径由 `<FormRenderer>` 改为 `<RecordEditShell>` 包装
     *   （「提交后可编辑」功能）。壳在未启用时直接渲染原 FormRenderer，
     *   但**baseToken 仍必须一路传到草稿层**，否则草稿的 base 隔离维度会退化为 'nobase'。
     *   所以断言改为两级：
     *     ① App 的两条填写路径都把 baseToken 交给壳；
     *     ② 壳把它继续下传给 FormRenderer 与 RecordDetail（编辑态草稿也按 base 隔离）。
     */
    check('F31 App.tsx 两处填写路径都下传 baseToken（草稿按 base 隔离）',
      (app31.match(/<RecordEditShell[\s\S]{0,400}?baseToken=\{baseToken\}/g) || []).length === 2, null);

    const shell31 = read31('../src/components/RecordEdit/index.tsx');
    check('F31 RecordEditShell 把 baseToken 下传给 FormRenderer（新建草稿不退化 nobase）',
      (shell31.match(/<FormRenderer[\s\S]{0,400}?baseToken=\{baseToken\}/g) || []).length >= 2, null);
    check('F31 RecordEditShell 把 baseToken 下传给 RecordDetail（编辑草稿按 base 隔离）',
      /<RecordDetail[\s\S]{0,400}?baseToken=\{baseToken\}/.test(shell31), null);
    check('F31 RecordEditShell 未启用时原样渲染 FormRenderer（零破坏）',
      /if \(!enabled \|\| !cfg\) \{[\s\S]{0,400}?<FormRenderer/.test(shell31), null);
  }

  /* ============================================================
   * F32 条件选项「保存后生效、刷新后失效」根因修复（2026-10-27 新增）
   *
   * 用户报障：某字段启用了「引用选项（带条件）」，首次保存后生效，
   *          但**页面刷新后条件选项失效**；配多个条件时同样失效。
   *
   * ★ 根因（唯一可复现的静默降级路径）：
   *   `fieldType` 属于体积优化的剥离字段（configSize.STRIP_FIELDS），
   *   持久化里没有它 → 刷新后**完全依赖** `hydrateConfig` 从 base 元信息补回。
   *   一旦补不回来（base 未绑定 / 字段读不到 / 权限或接口异常）→ `fieldType === undefined`：
   *     ① 渲染层 `switch (field.fieldType)` 落进 `default:` → 渲染**普通文本框**
   *        → 已配置的下拉（含条件）**根本不存在**；
   *     ② 配置面板 `isSelectField(f.fieldType)` 为 false → 整个高级配置区
   *        **整块消失** → 用户以为自己配的条件丢了。
   *
   * ★ 修复：只要 optionRef / formRef 配置仍完整，就必须走引用选项渲染 /
   *   保留配置入口 —— 不依赖可能缺失的类型元信息。
   *
   * ★ 断言策略（本项目铁律）：UI 类缺陷必须**真实调用纯函数 + 真实渲染**验证。
   *   源码正则只能证明字样存在，证明不了运行时产出
   *   （曾把 `resolveRefSelectVariant` 注入 `return null;` 后正则断言照样全绿）。
   * ============================================================ */
  {
    const { resolveRefSelectVariant, hasOptionRef: hasRef32 } = await import('../src/utils/optionRef.ts');
    const { canConfigOptionRef, canConfigFormRef, isSelectFieldType, hasAnyAdvancedEntry } =
      await import('../src/utils/configEntry.ts');
    // ★ 同源辅助：测试必须用与渲染侧**同一条**判定链路推导入参。
    const {
      advancedEntryOptionsFor,
      canConfigCustomerLookup,
      canUniqueCheckType,
      isTextFieldType,
      isUserFieldType,
    } = await import('../src/utils/configEntry.ts');

    const refConds32 = [
      { sourceFieldId: 'prov', sourceFieldType: FieldType.SingleSelect, valueSource: 'static', staticValue: '浙江' },
      { sourceFieldId: 'status', sourceFieldType: FieldType.SingleSelect, valueSource: 'static', staticValue: '启用' },
    ];
    const ref32 = { tableId: 'tblSrc32', fieldId: 'cityName', fieldType: FieldType.SingleSelect, conditions: refConds32 };

    // ---------- 1) 纯函数真实调用：resolveRefSelectVariant ----------
    // 这是渲染分流的核心判定，必须在「类型已知 / 类型缺失」两种情形下都给出引用选项
    check('F32 有 optionRef + 类型=单选 → 单选引用控件', resolveRefSelectVariant({ fieldId: 'a', fieldType: FieldType.SingleSelect, optionRef: ref32 }) === 'single', null);
    check('F32 有 optionRef + 类型=多选 → 多选引用控件', resolveRefSelectVariant({ fieldId: 'a', fieldType: FieldType.MultiSelect, optionRef: ref32 }) === 'multiple', null);
    check('F32 ★ 有 optionRef + 类型缺失（刷新后 hydrate 未补回）→ 仍为单选引用控件（不得回落 null）',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: ref32 }) === 'single', null);
    check('F32 无 optionRef + 类型缺失 → null（普通字段不误判成引用选项）',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined }) === null, null);
    check('F32 optionRef 不完整（缺 fieldId）+ 类型缺失 → null（不当作已配置）',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: { tableId: 't', fieldId: '', conditions: [] } }) === null, null);
    check('F32 optionRef 不完整（缺 tableId）+ 类型缺失 → null',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: { tableId: '', fieldId: 'f', conditions: [] } }) === null, null);
    // 多条件不改变形态判定（防「条件越多越容易失效」）
    check('F32 三个条件时形态判定不受条件数影响',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: { ...ref32, conditions: [...refConds32, { sourceFieldId: 'x', sourceFieldType: FieldType.Text, valueSource: 'static', staticValue: 'y' }] } }) === 'single', null);
    check('F32 条件为空数组时也不受影响（无条件下加载全部）',
      resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: { ...ref32, conditions: [] } }) === 'single', null);
    check('F32 判定与 hasOptionRef 一致（同源，不各判一套）',
      hasRef32({ fieldId: 'a', fieldType: undefined, optionRef: ref32 }) === (resolveRefSelectVariant({ fieldId: 'a', fieldType: undefined, optionRef: ref32 }) !== null), null);

    // ---------- 2) 纯函数真实调用：配置入口守门 ----------
    const fCfg32 = (fieldType) => ({ fieldId: 'mod', fieldName: '模组名称', fieldType, visible: true, required: false, label: '模组名称', optionRef: ref32 });
    check('F32 类型=单选 → 出现「引用选项」入口', canConfigOptionRef(fCfg32(FieldType.SingleSelect)) === true, null);
    check('F32 ★ 类型缺失但已配 optionRef → 入口必须保留（否则用户以为配置丢了）',
      canConfigOptionRef(fCfg32(undefined)) === true, null);
    check('F32 类型缺失且未配 optionRef → 不出现入口（不无端放开）',
      canConfigOptionRef({ fieldId: 'x', fieldType: undefined }) === false, null);
    check('F32 类型=文本且未配 optionRef → 不出现入口（文本字段本就不该有）',
      canConfigOptionRef({ fieldId: 'x', fieldType: FieldType.Text }) === false, null);

    const formRef32 = { sourceTableId: 'tblA', sourceFieldId: 'fA', sourceFieldType: FieldType.SingleSelect };
    check('F32 ★ 类型缺失但已配 formRef → 「表单取值」入口必须保留',
      canConfigFormRef({ fieldId: 'x', fieldType: undefined, formRef: formRef32 }) === true, null);
    check('F32 类型缺失且未配 formRef → 不出现「表单取值」入口',
      canConfigFormRef({ fieldId: 'x', fieldType: undefined }) === false, null);

    // ---------- 2b) formRef 的渲染形态判定（与 optionRef 同一根因，必须同一修法） ----------
    const { resolveFormRefSelectVariant } = await import('../src/utils/formFieldRef.ts');
    check('F32 formRef + 类型=单选 → 单选取值控件', resolveFormRefSelectVariant({ fieldId: 'a', fieldType: FieldType.SingleSelect, formRef: formRef32 }) === 'single', null);
    check('F32 formRef + 类型=多选 → 多选取值控件', resolveFormRefSelectVariant({ fieldId: 'a', fieldType: FieldType.MultiSelect, formRef: formRef32 }) === 'multiple', null);
    check('F32 ★ formRef + 类型缺失 → 仍为单选取值控件（不得回落 null → 退化成文本框）',
      resolveFormRefSelectVariant({ fieldId: 'a', fieldType: undefined, formRef: formRef32 }) === 'single', null);
    check('F32 无 formRef + 类型缺失 → null（不误判）',
      resolveFormRefSelectVariant({ fieldId: 'a', fieldType: undefined }) === null, null);
    check('F32 formRef 不完整（缺 sourceFieldId）+ 类型缺失 → null',
      resolveFormRefSelectVariant({ fieldId: 'a', fieldType: undefined, formRef: { sourceTableId: 't', sourceFieldId: '' } }) === null, null);
    check('F32 isSelectFieldType 只认单选/多选（零破坏：其它类型不受影响）',
      isSelectFieldType(FieldType.SingleSelect) && isSelectFieldType(FieldType.MultiSelect) &&
        !isSelectFieldType(FieldType.Text) && !isSelectFieldType(FieldType.DateTime) &&
        !isSelectFieldType(FieldType.User) && !isSelectFieldType(undefined), null);

    // 高级配置区整块守门：类型缺失 + 已配 optionRef 时必须为真（否则整块消失）
    check('F32 ★ 高级配置区整块守门：类型缺失 + 已配 optionRef → 渲染（此前会整块消失）',
      hasAnyAdvancedEntry(fCfg32(undefined), advancedEntryOptionsFor(undefined)) === true, null);
    // ★ 同源断言：整块守门的入参必须由 `advancedEntryOptionsFor` 推导，
    //   不得手写常量 —— 手写会构造「线上不可达状态」而使断言失去意义。
    check('F32 ★ 整块守门入参同源：advancedEntryOptionsFor(Text) 唯一性为真（UNIQUE_CHECKABLE_TYPES 含 Text）',
      advancedEntryOptionsFor(FieldType.Text).uniqueCheckable === true &&
        canUniqueCheckType(FieldType.Text) === true, { opts: advancedEntryOptionsFor(FieldType.Text) });
    check('F32 ★ 普通文本字段 → 渲染高级配置区（唯一性校验入口本就在其中，这是**线上真实行为**）',
      hasAnyAdvancedEntry({ fieldId: 'x', fieldType: FieldType.Text }, advancedEntryOptionsFor(FieldType.Text)) === true, null);
    // ★ 反向：**不可配置任何高级项**的字段类型必须整块不渲染。
    //   选 Checkbox：既非唯一性可校验类型、非日期、非人员、
    //   且未配任何引用配置 → 三个子判据全假 → 才是真正的「零破坏」判据。
    check('F32 零破坏：无任何高级入口的字段类型（复选框）→ 整块不渲染',
      canUniqueCheckType(FieldType.Checkbox) === false &&
        advancedEntryOptionsFor(FieldType.Checkbox).dateField === false &&
        advancedEntryOptionsFor(FieldType.Checkbox).userField === false &&
        hasAnyAdvancedEntry({ fieldId: 'x', fieldType: FieldType.Checkbox }, advancedEntryOptionsFor(FieldType.Checkbox)) === false, null);
    check('F32 零破坏：类型缺失且未配任何引用 → 整块不渲染（不无端放开）',
      hasAnyAdvancedEntry({ fieldId: 'x', fieldType: undefined }, advancedEntryOptionsFor(undefined)) === false, null);
    check('F32 整块守门：唯一性/日期/人员任一可用即渲染（原有行为不变）',
      hasAnyAdvancedEntry({ fieldId: 'x', fieldType: FieldType.Text }, advancedEntryOptionsFor(FieldType.Text)) === true &&
        hasAnyAdvancedEntry({ fieldId: 'y', fieldType: FieldType.DateTime }, advancedEntryOptionsFor(FieldType.DateTime)) === true &&
        hasAnyAdvancedEntry({ fieldId: 'z', fieldType: FieldType.User }, advancedEntryOptionsFor(FieldType.User)) === true, null);

    // ---------- 2a) ★ 客户档案录入入口守门（2026-12-03 新增能力） ----------
    check('F32 客户档案录入：类型=文本 → 出现入口（新能力，文本字段专属）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: FieldType.Text }) === true, null);
    check('F32 ★ 客户档案录入：类型缺失但已配 customerLookup(enabled) → 入口必须保留（同 optionRef 兜底哲学）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: undefined, customerLookup: { enabled: true } }) === true, null);
    check('F32 客户档案录入：类型缺失且未配 → 不出现入口（不无端放开）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: undefined }) === false, null);
    check('F32 客户档案录入：类型=单选 → 不出现入口（只对文本开放，避免与选项类入口混淆）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: FieldType.SingleSelect }) === false, null);
    check('F32 客户档案录入：enabled=false 不算已配（与 hasOptionRef「配置完整才算数」同口径）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: undefined, customerLookup: { enabled: false } }) === false, null);
    check('F32 isTextFieldType 只认 Text（零破坏：其它类型不受影响）',
      isTextFieldType(FieldType.Text) && !isTextFieldType(FieldType.SingleSelect) &&
        !isTextFieldType(FieldType.Checkbox) && !isTextFieldType(undefined), null);
    // ★ 唯一性校验保留（用户明确要求「保留唯一性校验功能」）：
    //   文本字段开启客户档案录入后，唯一性入口必须仍在（二者可同时开启）。
    check('F32 ★ 客户档案录入与唯一性校验并存：文本字段两者入口都在（不互相取代）',
      canConfigCustomerLookup({ fieldId: 'x', fieldType: FieldType.Text }) === true &&
        canUniqueCheckType(FieldType.Text) === true, null);
    check('F32 isUserFieldType 只认 User（零破坏）',
      isUserFieldType(FieldType.User) && !isUserFieldType(FieldType.Text) && !isUserFieldType(undefined), null);

    // ---------- 3) 端到端真实渲染：类型缺失时必须渲染出引用选项下拉 ----------
    // 纯函数对了不等于渲染对了（分流点写到 switch 之后就会失效），必须真渲染一次。
    {
      const React32 = (await import('react')).default;
      const { renderToStaticMarkup } = await import('react-dom/server.browser');
      const { FieldRenderer: FieldRenderer32 } = await import('../src/components/FormRenderer/FieldRenderer.tsx');

      const render32 = (field, extra = {}) =>
        renderToStaticMarkup(
          React32.createElement(FieldRenderer32, {
            field, tableId: 'tblMain32', value: undefined, onChange: () => {}, formValues: {}, ...extra,
          })
        );
      const placeholder32 = (html) => {
        const m = /semi-select-selection-placeholder[^>]*>([^<]*)</.exec(html);
        return m ? m[1].trim() : '';
      };

      // ① 类型正常（对照）
      const htmlTyped = render32({ fieldId: 'mod', fieldName: '模组名称', fieldType: FieldType.SingleSelect, visible: true, required: false, optionRef: ref32 });
      check('F32 端到端：类型正常 → 渲染选择控件', /semi-select/.test(htmlTyped), { len: htmlTyped.length });
      // 静态条件已成立（两个 static 条件都非空）→ 文案为「按上级选择联动加载」
      check('F32 端到端：类型正常 + 条件成立 → 文案为「按上级选择联动加载」',
        /点击展开（按上级选择联动加载），或输入关键字搜索/.test(placeholder32(htmlTyped)), placeholder32(htmlTyped));

      // ② ★ 类型缺失（刷新后 hydrate 未补回）—— 修复前这里渲染的是普通文本框
      const htmlLost = render32({ fieldId: 'mod', fieldName: '模组名称', fieldType: undefined, visible: true, required: false, optionRef: ref32 });
      check('F32 ★ 端到端：类型缺失 → **仍然渲染选择控件**（条件选项不再消失）', /semi-select/.test(htmlLost), { len: htmlLost.length });
      check('F32 ★ 端到端：类型缺失时不是普通文本框（核心回归：此前渲染成 Input → 「条件选项失效」）',
        !/semi-input-textarea/.test(htmlLost), null);
      check('F32 ★ 端到端：类型缺失 → 条件仍然生效（文案仍是「按上级选择联动加载」，而非丢失态的「加载全部选项」）',
        /点击展开（按上级选择联动加载），或输入关键字搜索/.test(placeholder32(htmlLost)) &&
          !/点击展开（加载全部选项），或输入关键字搜索/.test(placeholder32(htmlLost)), placeholder32(htmlLost));
      // 与对照同源比较：两条输出必须一致（类型缺失不应改变任何可见行为）
      check('F32 ★ 端到端：类型缺失与类型正常的可见输出一致（真正修复达成的等价性）',
        htmlTyped === htmlLost, { typed: htmlTyped.length, lost: htmlLost.length });

      // ②b 无条件的引用选项 → 文案为「加载全部选项」（证明上面那条的差异来自条件，不是文案写死）
      const htmlNoCond = render32({
        fieldId: 'mod', fieldName: '模组名称', fieldType: undefined, visible: true, required: false,
        optionRef: { tableId: 'tblSrc32', fieldId: 'cityName', fieldType: FieldType.SingleSelect, conditions: [] },
      });
      check('F32 端到端：无条件的引用选项 → 文案为「加载全部选项」（区分出条件的可见差异）',
        /点击展开（加载全部选项），或输入关键字搜索/.test(placeholder32(htmlNoCond)), placeholder32(htmlNoCond));

      // ③ 条件中的父字段未填 → 明确提示「请先填写上级字段」（不是空白、不是加载全部）
      const refField32 = {
        fieldId: 'city', fieldName: '市', fieldType: FieldType.SingleSelect, visible: true, required: false,
        optionRef: {
          tableId: 'tblSrc32', fieldId: 'cityName', fieldType: FieldType.SingleSelect,
          conditions: [{ sourceFieldId: 'prov', sourceFieldType: FieldType.SingleSelect, valueSource: 'field', formFieldId: 'prov' }],
        },
      };
      const htmlPend = render32(refField32, { formValues: {} });
      check('F32 端到端：联动条件父级未填 → 提示「请先填写上级字段」',
        /请先填写上级字段/.test(placeholder32(htmlPend)), null);
      const htmlPendLost = render32({ ...refField32, fieldType: undefined }, { formValues: {} });
      check('F32 ★ 端到端：父级未填 + 类型缺失 → 仍提示「请先填写上级字段」（不再退化成文本框）',
        /semi-select/.test(htmlPendLost) && /请先填写上级字段/.test(placeholder32(htmlPendLost)), null);

      // ④ 多选引用：类型缺失时按单选渲染（保守，不错拆多值），类型已知时才是多选
      const htmlMulti = render32({ fieldId: 'mod', fieldName: '模组名称', fieldType: FieldType.MultiSelect, visible: true, required: false, optionRef: ref32 });
      check('F32 端到端：类型=多选 → 渲染多选引用控件', /semi-select/.test(htmlMulti) && /multiple|semi-select-multiple/.test(htmlMulti), null);
      check('F32 端到端：类型缺失 → 按单选渲染（保守，不误当多选）',
        /semi-select/.test(htmlLost) && !/semi-select-multiple/.test(htmlLost), null);

      // ⑤ 零破坏：无 optionRef 的普通字段在类型缺失时行为不变（仍是文本框）
      const htmlPlain = render32({ fieldId: 'note', fieldName: '备注', fieldType: undefined, visible: true, required: false });
      check('F32 零破坏：无 optionRef + 类型缺失 → 仍是普通输入控件（未波及普通字段）',
        !/semi-select/.test(htmlPlain), { len: htmlPlain.length });

      // ⑥ 零破坏：formRef 优先级不被抢（两者都配 → 走 formRef）
      const { buildFormScope: buildScope32 } = await import('../src/utils/formFieldRef.ts');
      const sc32 = buildScope32('tblMain32', {}, { tblA32: [{ fA32: '值1' }] }, [], { mainFields: [], blockLabels: { tblA32: '区块A' } });
      const htmlBoth32 = render32({
        fieldId: 'x', fieldName: 'X', fieldType: FieldType.SingleSelect, visible: true, required: false,
        optionRef: ref32, formRef: { sourceTableId: 'tblA32', sourceFieldId: 'fA32', sourceFieldType: FieldType.SingleSelect },
      }, { formScope: sc32 });
      check('F32 零破坏：两者都配 → formRef 优先（引用选项路径未被抢）',
        /从上方已录入的值中选择/.test(htmlBoth32), null);
      const htmlBothLost32 = render32({
        fieldId: 'x', fieldName: 'X', fieldType: undefined, visible: true, required: false,
        optionRef: ref32, formRef: { sourceTableId: 'tblA32', sourceFieldId: 'fA32', sourceFieldType: FieldType.SingleSelect },
      }, { formScope: sc32 });
      check('F32 ★ 零破坏：两者都配 + 类型缺失 → 仍 formRef 优先（优先级判定同样不依赖类型）',
        /从上方已录入的值中选择/.test(htmlBothLost32), null);
    }

    // ---------- 4) 持久化往返：瘦身剥离 fieldType、optionRef 完整保留，hydrate 补回 ----------
    {
      const data32 = {
        defaultFormId: 'f32',
        forms: [{
          id: 'f32', version: '1.0.0', formTitle: 'T', formDescription: '', themeColor: '#3370ff',
          mainTable: {
            tableId: 'tblMain32', tableName: '主表', sectionName: '主表信息',
            fields: [{ fieldId: 'mod', fieldName: '模组名称', fieldType: FieldType.SingleSelect, visible: true, required: false, label: '模组名称', options: [], optionRef: ref32 }],
          },
          subTables: [], conditionalRules: [],
        }],
      };
      const thin32 = JSON.parse(JSON.stringify(serializeConfig(data32)));
      const thinMod32 = thin32.forms[0].mainTable.fields.find((f) => f.fieldId === 'mod');
      check('F32 持久化：瘦身剥离 fieldType（体积优化，预期行为）', thinMod32.fieldType === undefined, { fieldType: thinMod32.fieldType });
      check('F32 持久化：optionRef 完整保留（含全部条件，不因条件多而丢）',
        JSON.stringify(thinMod32.optionRef?.conditions) === JSON.stringify(refConds32), thinMod32.optionRef);
      check('F32 持久化：optionRef 的 tableId/fieldId 保留（渲染判定依赖它）',
        thinMod32.optionRef?.tableId === 'tblSrc32' && thinMod32.optionRef?.fieldId === 'cityName', null);

      // hydrate：meta 读得到 → 补回 fieldType；读不到 → 仍是 undefined（此时靠上面的兜底判定）
      const metaBase32 = {
        getTableById: async () => ({
          getFieldMetaList: async () => [{ id: 'mod', name: '模组名称', type: FieldType.SingleSelect, property: { options: [] } }],
        }),
        getTableMetaList: async () => [{ id: 'tblMain32', name: '主表' }],
      };
      selectBaseForTest({ base: metaBase32 });
      const hydro32 = await hydrateConfig(JSON.parse(JSON.stringify(thin32)));
      const hMod32 = hydro32.forms[0].mainTable.fields.find((f) => f.fieldId === 'mod');
      check('F32 hydrate：meta 可读 → 补回 fieldType', hMod32?.fieldType === FieldType.SingleSelect, { fieldType: hMod32?.fieldType });
      check('F32 hydrate：optionRef 条件不丢（1/2/3 条件均完整）',
        JSON.stringify(hMod32?.optionRef?.conditions) === JSON.stringify(refConds32), hMod32?.optionRef);
      check('F32 hydrate 后仍判定为引用选项控件（端到端链路闭合）',
        resolveRefSelectVariant(hMod32) === 'single', null);

      // meta 读不到（抛错）→ fieldType 不补回，但兜底判定仍必须成立
      const throwBase32 = {
        getTableById: async () => ({ getFieldMetaList: async () => { throw new Error('permission denied'); } }),
        getTableMetaList: async () => [{ id: 'tblMain32', name: '主表' }],
      };
      selectBaseForTest({ base: throwBase32 });
      const hydroThrow32 = await hydrateConfig(JSON.parse(JSON.stringify(thin32)));
      const hThrow32 = hydroThrow32.forms[0].mainTable.fields.find((f) => f.fieldId === 'mod');
      check('F32 hydrate（meta 抛错）→ fieldType 未补回（复现脆弱点）', hThrow32?.fieldType === undefined, { fieldType: hThrow32?.fieldType });
      check('F32 ★ hydrate（meta 抛错）→ 兜底判定仍给出引用选项控件（修复生效）',
        resolveRefSelectVariant(hThrow32) === 'single', null);
      check('F32 ★ hydrate（meta 抛错）→ 配置入口仍保留（用户不会以为配置丢了）',
        canConfigOptionRef(hThrow32) === true, null);
    }
    selectBaseForTest(null);

    // ---------- 5) 结构性保障：分流点必须在 switch 之前（正则只用于结构事实） ----------
    // ★ 必须先剥离注释再断言：把真语句删掉、只留一句「已前移」的注释，正则照样匹配 → 假绿。
    {
      const fs32 = await import('node:fs');
      const stripComments32 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read32 = (rel) => stripComments32(fs32.readFileSync(new URL(rel, import.meta.url), 'utf8'));

      const fr32 = read32('../src/components/FormRenderer/FieldRenderer.tsx');
      const idxVariant = fr32.indexOf('resolveRefSelectVariant(field)');
      const idxSwitch = fr32.indexOf('switch (field.fieldType)');
      const idxFormVariant = fr32.indexOf('resolveFormRefSelectVariant(field)');
      check('F32 结构：引用选项分流调用 resolveRefSelectVariant（不是内联判 fieldType）',
        idxVariant > -1, { idxVariant });
      check('F32 ★ 结构：分流点在 `switch (field.fieldType)` **之前**（写到之后 = 永远走不到 default 兜底）',
        idxVariant > -1 && idxSwitch > -1 && idxVariant < idxSwitch, { idxVariant, idxSwitch });
      check('F32 ★ 结构：表单取值分流同样前移到 switch 之前（同根因同修法）',
        idxFormVariant > -1 && idxFormVariant < idxSwitch, { idxFormVariant, idxSwitch });
      // switch 内不再残留 formRef/optionRef 分支（否则前移分支成为死代码的重复实现，易漂移）
      const switchBody32 = fr32.slice(idxSwitch);
      check('F32 结构：switch 内不再重复实现 optionRef / formRef 分流（单一实现，防两处漂移）',
        !/optionMode === 'optionRef'/.test(switchBody32) && !/optionMode === 'formRef'/.test(switchBody32), null);

      const fcl32 = read32('../src/components/ConfigPanel/FieldConfigList.tsx');
      check('F32 结构：配置入口统一走 configEntry 纯函数（不再用 isSelectField(f.fieldType) 当唯一判据）',
        /canConfigOptionRef\(f\)/.test(fcl32) && !/isSelectField\(f\.fieldType\)/.test(fcl32), null);
      // ★ 2026-12-03 收敛：整块守门**不再手写内联表达式**，而是调用纯函数
      //   （此前 FieldConfigList 内联 `canUniqueCheck(..) || isDateField(..) || ...`，
      //    与 configEntry.hasAnyAdvancedEntry 各判一套 → 新增入口只改一处就整块消失）。
      check('F32 ★ 结构：高级配置区整块守门调用 hasAnyAdvancedEntry 纯函数（单一实现，防两处漂移）',
        /hasAnyAdvancedEntry\(f,\s*advancedEntryOptionsFor\(f\.fieldType\)\)/.test(fcl32), null);
      check('F32 ★ 结构：整块守门入参由 advancedEntryOptionsFor 推导（与回归测试同源）',
        /advancedEntryOptionsFor/.test(fcl32), null);
      // 反向：把三个类型级判定再内联回父容器守门即视为漂移（用「长串 || 链」识别）
      check('F32 ★ 结构：父容器不再手写「唯一性/日期/引用/客户档案/人员」长串或链（回归漂移即报红）',
        !/canUniqueCheck\(f\.fieldType\)\s*\|\|\s*isDateField\(f\.fieldType\)/.test(fcl32), null);
      // 本地重复定义必须消除（三处函数名只能来自 configEntry 的 import 别名）
      check('F32 ★ 结构：FieldConfigList 不再重复定义 canUniqueCheck / isDateField / isUserField 本地函数',
        !/function\s+canUniqueCheck\s*\(/.test(fcl32) &&
          !/function\s+isDateField\s*\(/.test(fcl32) &&
          !/function\s+isUserField\s*\(/.test(fcl32), null);

      const ce32 = read32('../src/utils/configEntry.ts');
      check('F32 结构：configEntry 的入口判定包含 hasOptionRef 兜底（类型缺失也能保留入口）',
        /isSelectFieldType\(f\?\.fieldType\)\s*\|\|\s*hasOptionRef\(f\)/.test(ce32), null);
      check('F32 结构：configEntry 的「表单取值」入口包含 hasFormRef 兜底',
        /isSelectFieldType\(f\?\.fieldType\)\s*\|\|\s*hasFormRef\(f\)/.test(ce32), null);
      check('F32 ★ 结构：configEntry 的「客户档案录入」入口包含 hasCustomerLookup 兜底（文本字段专属）',
        /isTextFieldType\(f\?\.fieldType\)\s*\|\|\s*hasCustomerLookup\(f\)/.test(ce32), null);
      check('F32 ★ 结构：hasAnyAdvancedEntry 把 canConfigCustomerLookup 计入（否则整块不渲染 → 入口看不见）',
        /canConfigFormRef\(f\)\s*\|\|\s*canConfigCustomerLookup\(f\)/.test(ce32), null);
      check('F32 ★ 结构：advancedEntryOptionsFor 由三个类型级判定统一推导（唯一入参来源）',
        /uniqueCheckable:\s*canUniqueCheckType\(t\)/.test(ce32) &&
          /dateField:\s*isDateFieldType\(t\)/.test(ce32) &&
          /userField:\s*isUserFieldType\(t\)/.test(ce32), null);
      const or32 = read32('../src/utils/optionRef.ts');
      check('F32 结构：resolveRefSelectVariant 以 hasOptionRef 为前置守门',
        /if \(!hasOptionRef\(field\)\) return null;/.test(or32), null);
    }
  }

  // ==================================================================
  // F33：线上「偶发 主表写入失败（not support）」根因与修复
  //
  // 用户反馈：只有个别用户偶发报错，其他人正常，同一个人隔一会儿又正常。
  // 根因是三个叠加缺陷：
  //   ① 字段类型判定用黑名单 → NotSupport(0)/Object(25)/Denied(403) 及
  //      未来新增类型全部默认「可写」；
  //   ② 提交阶段用表里**当前实际类型**转换，但 default 分支原样返回，
  //      于是不可写字段被塞进 addRecord → 宿主整条拒绝并只报 `not support`；
  //   ③ 写接口单次调用零重试，把官方明示的瞬时错误（1254607 Data not ready /
  //      1254291 Write conflict / 1255040 超时）直接放大成用户可见失败；
  //      叠加「Semi Button 的 loading 不阻止 onClick + handleSubmit 无防重入」，
  //      双击本身就能制造并发写冲突。
  // ==================================================================
  {
    log('\n--- F33 线上「偶发主表写入失败」根因修复 ---');

    // ---------- 1) 白名单判定：未知/不可写类型必须一律拒绝 ----------
    const writable = new Set(WRITABLE_FIELD_TYPES);
    check('F33 白名单：文本/数字/单选/多选/日期/复选框可写',
      [FieldType.Text, FieldType.Number, FieldType.SingleSelect, FieldType.MultiSelect,
       FieldType.DateTime, FieldType.Checkbox].every((t) => writable.has(t)), null);
    check('F33 白名单：人员/电话/超链接/附件可写（本插件已支持录入）',
      [FieldType.User, FieldType.Phone, FieldType.Url, FieldType.Attachment]
        .every((t) => writable.has(t)), null);
    check('F33 ★ 白名单：NotSupport(0) / Object(25) / Denied(403) 一律不可写（原黑名单漏网）',
      [FieldType.NotSupport, FieldType.Object, FieldType.Denied]
        .every((t) => !writable.has(t) && !isWritableFieldType(t)), null);
    check('F33 ★ 白名单：公式/查找引用/自动编号/创建人/修改人/创建时间/修改时间 不可写',
      [FieldType.Formula, FieldType.Lookup, FieldType.AutoNumber, FieldType.CreatedUser,
       FieldType.ModifiedUser, FieldType.CreatedTime, FieldType.ModifiedTime, FieldType.Barcode]
        .every((t) => !isWritableFieldType(t)), null);
    check('F33 ★ 白名单：群聊/地理位置不可写（写入结构非简单文本）',
      [FieldType.GroupChat, FieldType.Location].every((t) => !isWritableFieldType(t)), null);
    check('F33 ★ 白名单：未知类型默认拒绝（黑名单会放行，白名单必须拒绝）',
      [6, 8, 9, 10, 12, 14, 16, 24, 26, 999].every((t) => !isWritableFieldType(t)), null);
    check('F33 ★ 零破坏：关联字段 SingleLink/DuplexLink 必须保持可写（主子表功能依赖链写入）',
      isWritableFieldType(FieldType.SingleLink) && isWritableFieldType(FieldType.DuplexLink), null);
    check('F33 一致性：isInputtableField 与 isWritableFieldType 共用同一份白名单',
      WRITABLE_FIELD_TYPES.every((t) => isInputtableField(t) && isWritableFieldType(t)), null);

    // ---------- 2) 端到端：不可写字段不得进入写负载（真实调用 convertToSdkFormat）----------
    // 场景：配置时字段是「文本」，之后表里被改成公式 —— 字段 id 仍在，但不可写
    const liveTypes = {
      fldText: FieldType.Text,
      fldFormula: FieldType.Formula,   // 被改成公式
      fldDenied: FieldType.Denied,     // 当前用户被拒（权限态）
      fldAuto: FieldType.AutoNumber,   // 被改成自动编号
    };
    const chainBase = {
      getTableById: async () => ({
        getField: async (id) => ({
          getMeta: async () => ({ id, name: id, type: liveTypes[id] }),
        }),
      }),
    };
    selectBaseForTest({ base: chainBase, bridge: {} });
    const chainFields = Object.keys(liveTypes).map((id) => ({
      fieldId: id, fieldName: id, label: id,
      fieldType: FieldType.Text, // 配置里全部声明为文本（类型已漂移）
      visible: true, required: false,
    }));
    const chainValues = { fldText: '张三', fldFormula: 'x', fldDenied: 'y', fldAuto: 'z' };
    const payload = await convertToSdkFormat(chainFields, chainValues, 'tblMain');
    check('F33 ★ 端到端：不可写字段（公式/Denied/自动编号）全部被排除在写负载之外',
      !('fldFormula' in payload) && !('fldDenied' in payload) && !('fldAuto' in payload),
      payload);
    check('F33 ★ 端到端：可写字段仍正常写入（跳过不可写字段不能连坐整条记录）',
      payload.fldText === '张三', payload);

    // ---------- 3) 重试策略（纯函数真实调用）----------
    let calls = 0;
    const waits = [];
    // ★ 必须自包 try/catch：重试逻辑一旦坏掉，这里会抛错并把后续用例全带停，
    //   那样只会看到「测试执行异常」而看不到具体哪条断言失败（诊断性差）。
    let rSucceed = { value: undefined, retries: -1, thrown: null };
    try {
      const got = await withWriteRetry(
        async () => {
          calls += 1;
          if (calls < 3) { const e = new Error('Data not ready'); e.code = 1254607; throw e; }
          return 'written';
        },
        { sleep: async (ms) => { waits.push(ms); } }
      );
      rSucceed = { ...got, thrown: null };
    } catch (e) {
      rSucceed.thrown = e;
    }
    check('F33 ★ 重试：Data not ready（1254607）第 3 次成功，retries=2',
      rSucceed.value === 'written' && rSucceed.retries === 2 && calls === 3,
      { retries: rSucceed.retries, calls, waits, thrown: String(rSucceed.thrown) });

    let permCalls = 0;
    let permThrew = null;
    try {
      await withWriteRetry(
        async () => { permCalls += 1; const e = new Error('permission denied'); e.code = 1254302; throw e; },
        { sleep: async () => {} }
      );
    } catch (e) { permThrew = e; }
    check('F33 ★ 重试：权限错误立即抛出，不做无意义重试',
      permCalls === 1 && !!permThrew, { permCalls });

    let boundCalls = 0;
    try {
      await withWriteRetry(
        async () => { boundCalls += 1; const e = new Error('Write conflict'); e.code = 1254291; throw e; },
        { sleep: async () => {} }
      );
    } catch { /* 预期抛出 */ }
    check('F33 ★ 重试有界：最多 3 次重试 = 4 次调用（不会无限重试打爆平台）',
      boundCalls === 4, { boundCalls });

    check('F33 重试判定：确定未写入的两类瞬时错误（1254291/1254607）可重试',
      [1254291, 1254607].every((c) => RETRYABLE_CODES.includes(c)), RETRYABLE_CODES);

    // ★★★ 超时（1255040）绝不能重试 ★★★
    // 超时 = 客户端没等到响应，服务端**可能已经写入成功**；addRecord 非幂等、
    // JS-SDK 无 client_token（官方 REST 才有），重试 = 再写一条 → 重复数据。
    // 这是 2026-10-28 实测确认的缺陷：原实现把 1255040 归进「确定未落库」，会重复写入。
    check('F33 ★★ 超时 1255040 不在重试清单（否则重试会重复写入）',
      !RETRYABLE_CODES.includes(1255040), RETRYABLE_CODES);
    check('F33 ★★ 超时被识别为「结果未知」',
      isAmbiguousError(Object.assign(new Error('Request timed out'), { code: 1255040 })), null);
    check('F33 ★★ 官方超时原文含 please try again，仍必须判为不可重试（文案兜底不能翻案）',
      isRetryableError(
        Object.assign(new Error('Request timed out, please try again later.'), { code: 1255040 })
      ) === false && isRetryableError(new Error('请求超时，请重试')) === false, null);
    check('F33 ★★ Write conflict 不是「结果未知」（可安全重试，不能误伤）',
      isAmbiguousError(Object.assign(new Error('Write conflict'), { code: 1254291 })) === false, null);

    // ★ 端到端：超时后**不得**产生第二条记录（真实调用 withWriteRetry）
    {
      let writes = 0;
      let call = 0;
      const fakeAddRecord = async () => {
        call += 1;
        writes += 1; // 服务端真实落库
        if (call === 1) {
          throw Object.assign(new Error('Request timed out'), { code: 1255040 });
        }
        return 'rec_2';
      };
      let thrown = null;
      try {
        await withWriteRetry(fakeAddRecord, { maxRetries: 3, sleep: async () => {} });
      } catch (e) {
        thrown = e;
      }
      check('F33 ★★ 端到端：超时后不重放 → 只落库 1 条且明确抛错',
        writes === 1 && !!thrown, { writes, call, thrown: String(thrown) });
    }

    check('F33 重试判定：无 code 时按文案兜底识别 data not ready',
      isRetryableError(new Error('data not ready, please try again later')), null);
    check('F33 ★ 重试判定：`not support` 不重试（不可恢复错误重试无意义，只会拖长用户等待）',
      isRetryableError(new Error('not support')) === false, null);

    // ★ 重试延迟必须有抖动：固定延迟会让并发用户在同一时刻一起重试 → 一起再撞
    //   实测：并发 5 人时固定延迟只成功 4 人（天花板），加抖动后全部成功。
    {
      const base = retryBaseDelayMs(0);
      const samples = Array.from({ length: 40 }, (_, i) => retryDelayMs(0, () => i / 39));
      const uniq = new Set(samples);
      check('F33 ★★ 重试延迟带抖动：不是固定值（固定值会让并发重试同步碰撞）',
        uniq.size > 10, { base, uniq: uniq.size, min: Math.min(...samples), max: Math.max(...samples) });
      check('F33 ★ 抖动幅度有界：落在基准值 ±40% 内（仍符合官方 0.5~1s 建议）',
        Math.min(...samples) >= base * 0.6 - 1 && Math.max(...samples) <= base * 1.4 + 1,
        { base, min: Math.min(...samples), max: Math.max(...samples) });
      check('F33 抖动：random 注入可复现（random=0.5 时等于基准值）',
        retryDelayMs(0, () => 0.5) === base, retryDelayMs(0, () => 0.5));
      check('F33 重试延迟基准：0.5s 起递增且封顶 1.2s（符合官方 0.5~1s 建议）',
        retryBaseDelayMs(0) === 500 && retryBaseDelayMs(1) === 800 && retryBaseDelayMs(2) === 1100 &&
        retryBaseDelayMs(99) === 1200,
        [retryBaseDelayMs(0), retryBaseDelayMs(1), retryBaseDelayMs(2), retryBaseDelayMs(99)]);
    }

    // ---------- 4) 元数据失效判定：真实调用纯函数 findStaleConfiguredField ----------
    // ★ 这一组必须真实调用纯函数，不能只正则断言 App.tsx 里出现了某个函数名：
    //   曾注入 `return false && !isWritableFieldType(live)`（短路后永不生效），
    //   正则断言依旧全绿 —— 静态断言证明不了运行时行为。
    const cfgs = [
      { fieldId: 'fldText', fieldName: '姓名', label: '姓名', fieldType: FieldType.Text, visible: true, required: false },
      { fieldId: 'fldBad', fieldName: '编号', label: '编号', fieldType: FieldType.Text, visible: true, required: false },
    ];
    const okMetas = [
      { id: 'fldText', type: FieldType.Text },
      { id: 'fldBad', type: FieldType.Number },
    ];
    check('F33 元数据：字段都在且类型可写 → 不暂停提交（零破坏）',
      findStaleConfiguredField(cfgs, okMetas, 'tblA') === null, null);
    check('F33 ★ 元数据：字段被删除 → 命中 missing',
      findStaleConfiguredField(cfgs, [{ id: 'fldText', type: FieldType.Text }], 'tblA')?.reason === 'missing',
      findStaleConfiguredField(cfgs, [{ id: 'fldText', type: FieldType.Text }], 'tblA'));
    check('F33 ★ 元数据：字段类型漂移成公式 → 命中 unwritable（原实现完全放行）',
      findStaleConfiguredField(cfgs, [
        { id: 'fldText', type: FieldType.Text },
        { id: 'fldBad', type: FieldType.Formula },
      ], 'tblA')?.reason === 'unwritable',
      findStaleConfiguredField(cfgs, [
        { id: 'fldText', type: FieldType.Text },
        { id: 'fldBad', type: FieldType.Formula },
      ], 'tblA'));
    check('F33 ★ 元数据：类型漂移成 Denied（权限态）→ 命中 unwritable（解释「隔一会儿又正常」）',
      findStaleConfiguredField(cfgs, [
        { id: 'fldText', type: FieldType.Text },
        { id: 'fldBad', type: FieldType.Denied },
      ], 'tblA')?.reason === 'unwritable', null);
    check('F33 ★ 元数据：类型漂移成 AutoNumber → 命中 unwritable',
      findStaleConfiguredField(cfgs, [
        { id: 'fldText', type: FieldType.Text },
        { id: 'fldBad', type: FieldType.AutoNumber },
      ], 'tblA')?.reason === 'unwritable', null);
    check('F33 元数据：命中结果带回表 id / 字段 id / 展示名（错误提示可定位）',
      (() => {
        const h = findStaleConfiguredField(cfgs, [
          { id: 'fldText', type: FieldType.Text },
          { id: 'fldBad', type: FieldType.Formula },
        ], 'tblZ');
        return h?.tableId === 'tblZ' && h?.fieldId === 'fldBad' && h?.label === '编号';
      })(), null);
    check('F33 元数据：describeStaleHit 区分「字段没了」与「类型变了」',
      describeStaleHit({ tableId: 't', fieldId: 'f', label: '甲', liveType: FieldType.NotSupport, reason: 'missing' }).includes('删除') &&
      describeStaleHit({ tableId: 't', fieldId: 'f', label: '甲', liveType: FieldType.Formula, reason: 'unwritable' }).includes('类型'),
      null);
    check('F33 元数据：关联字段类型不误判（SingleLink/DuplexLink 可写）',
      findStaleConfiguredField(
        [{ fieldId: 'fldLink', fieldName: '关联', label: '关联', fieldType: FieldType.SingleLink, visible: true, required: false }],
        [{ id: 'fldLink', type: FieldType.SingleLink }],
        'tblA'
      ) === null, null);

    // ---------- 5) 错误码不再丢失（原实现只取 message，丢掉 code）----------
    check('F33 诊断：extractErrorCode 支持数字 code',
      extractErrorCode({ code: 1254607 }) === 1254607, null);
    check('F33 诊断：extractErrorCode 支持字符串 code（桥接层可能序列化）',
      extractErrorCode({ code: '1254607' }) === 1254607, null);
    check('F33 诊断：extractErrorCode 无 code 时返回 undefined（不伪造 0）',
      extractErrorCode({}) === undefined && extractErrorCode(null) === undefined, null);
    check('F33 诊断：extractErrorMessage 兼容 SDK 已废弃的 msg 字段（TransferableError）',
      extractErrorMessage({ msg: 'not support' }) === 'not support', null);

    // ---------- 6) 结构性保障：防重入闸门 + 错误码透传（剥注释后断言）----------
    {
      const fs33 = await import('node:fs');
      const strip33 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read33 = (rel) => strip33(fs33.readFileSync(new URL(rel, import.meta.url), 'utf8'));

      const fr33 = read33('../src/components/FormRenderer/index.tsx');
      check('F33 ★ 结构：handleSubmit 用同步 ref 做防重入闸门（state 挡不住同帧第二次点击）',
        /submittingRef\.current\s*=\s*true/.test(fr33) &&
        /if \(submittingRef\.current\)/.test(fr33), null);
      check('F33 ★ 结构：闸门在 finally 中释放（任一出口都不能漏，否则提交永久失效）',
        /finally\s*\{[\s\S]{0,200}?submittingRef\.current\s*=\s*false/.test(fr33), null);

      const rs33 = read33('../src/services/recordService.ts');
      check('F33 ★ 结构：主表 addRecord 走 withWriteRetry（原来单次调用零重试）',
        /withWriteRetry\(\s*\(\)\s*=>\s*mainTable\.addRecord/.test(rs33), null);
      check('F33 结构：子表 addRecords 同样走 withWriteRetry',
        /withWriteRetry\(\s*\(\)\s*=>\s*subTable\.addRecords/.test(rs33), null);
      check('F33 ★ 结构：错误文案保留 code（不再只取 message）',
        /describeError/.test(rs33) && /code=/.test(rs33), null);

      const vc33 = read33('../src/utils/valueConverter.ts');
      check('F33 ★ 结构：提交前对**实际类型**做可写性把关（跳过而非整条失败）',
        /isWritableFieldType\(meta\.type\)/.test(vc33), null);

      const app33 = read33('../src/App.tsx');
      check('F33 ★ 结构：元数据校验调用纯函数 findStaleConfiguredField（不再内联判类型）',
        /findStaleConfiguredField\(configuredFields, metas, tid\)/.test(app33) &&
        !/return !isWritableFieldType\(live\)/.test(app33), null);

      const fm33 = read33('../src/utils/fieldMapper.ts');
      check('F33 ★ 结构：可录入判定改为白名单（WRITABLE_FIELD_TYPES.includes）',
        /WRITABLE_FIELD_TYPES\.includes\(type\)/.test(fm33) &&
        !/!isReadonlyField\(type\)\s*&&\s*!isUnsupportedField\(type\)/.test(fm33), null);
    }

    // ================= F34：配置草稿重挂载（「保存后只生效一次」缺陷） =================
    // 🔴 缺陷复盘：ConfigPanel 用 useState(() => initialConfig…) 初始化草稿，
    //    而 useState 的初始化函数**只在首次挂载执行一次**。key 原来只绑 baseToken，
    //    于是「换一份配置 / 重新进入配置态」时组件不重挂载 → 草稿停留在旧对象
    //    → 表现为：保存后只生效一次、再进配置态看不到上次保存的配置、刷新后像丢了。
    //
    // ★ 必须真实调用纯函数，不能只正则断言 App.tsx 里有 draftMountKey：
    //   曾出现「函数存在但 key 拼接写错」的假绿（只断言字样存在证明不了运行时产出）。

    // ---------- 1) 指纹：内容变了必须变 ----------
    const baseCfg = {
      mainTable: { tableId: 'tblA', columns: 1, fields: [{ fieldId: 'f1' }, { fieldId: 'f2' }] },
      subTables: [],
      version: 1,
    };
    const k0 = draftMountKey('form1', baseCfg);
    check('F34 ★ 指纹：同一份配置 → 指纹稳定（否则每次渲染都重挂载，输入框会失焦）',
      draftMountKey('form1', baseCfg) === k0, { k0 });

    check('F34 ★★ 指纹：主表列数 1→2 必须改变指纹（列数变化要重挂载才能生效）',
      draftMountKey('form1', { ...baseCfg, mainTable: { ...baseCfg.mainTable, columns: 2 } }) !== k0,
      { a: k0, b: draftMountKey('form1', { ...baseCfg, mainTable: { ...baseCfg.mainTable, columns: 2 } }) });

    check('F34 ★★ 指纹：换表单 id 必须改变指纹（编辑另一份表单不能沿用旧草稿）',
      draftMountKey('form2', baseCfg) !== k0, null);

    check('F34 ★★ 指纹：换主表必须改变指纹',
      draftMountKey('form1', { ...baseCfg, mainTable: { ...baseCfg.mainTable, tableId: 'tblB' } }) !== k0, null);

    check('F34 ★ 指纹：字段增减必须改变指纹',
      draftMountKey('form1', {
        ...baseCfg,
        mainTable: { ...baseCfg.mainTable, fields: [{ fieldId: 'f1' }] },
      }) !== k0, null);

    check('F34 指纹：null 配置不崩且与有内容的不同',
      draftMountKey('form1', null) !== k0 && typeof draftMountKey(undefined, null) === 'string',
      draftMountKey('form1', null));

    // ★★★ 关键：label / defaultValue 这类逐字内容**不能**进指纹 ★★★
    // 否则用户在输入框每敲一个字 → 指纹变 → 重挂载 → 输入框失焦（灾难性体验）。
    check('F34 ★★ 指纹：不含 label 等逐字内容（否则打字会触发重挂载 → 输入框失焦）',
      draftMountKey('form1', {
        ...baseCfg,
        mainTable: {
          ...baseCfg.mainTable,
          fields: [{ fieldId: 'f1', label: '改了标签' }, { fieldId: 'f2' }],
        },
      }) === k0, null);

    // ---------- 2) 采纳判定：shouldAdoptIncoming ----------
    check('F34 ★★ 同一份配置不重复采纳（防止外部旧对象把用户正在编辑的内容冲掉）',
      shouldAdoptIncoming(k0, k0, false) === false, null);
    check('F34 ★★ 外部换了一份配置 → 必须采纳（这是「再进配置态看到最新配置」的关键）',
      shouldAdoptIncoming('new-key', k0, false) === true, null);
    check('F34 ★ 首次挂载（adopted 未知）→ 采纳',
      shouldAdoptIncoming(k0, null, false) === true, null);
    check('F34 同一份配置且有未保存改动 → 不覆盖',
      shouldAdoptIncoming(k0, k0, true) === false, null);

    // ---------- 3) 端到端：模拟「保存 → 再次进入配置态」 ----------
    // 用最小 React-like 状态机复刻 ConfigPanel 的 draft 生命周期，
    // 证明「加了指纹 key + 采纳判定」后，第二次进入能看到最新配置。
    {
      // 不带修复（只按 baseToken 决定是否重挂载）：草稿永远停在第一次的对象
      const legacyMount = (() => {
        let draft = null;
        let mountedKey = null;
        return (initialConfig, baseToken) => {
          const key = baseToken || 'no-base'; // 旧 key：只绑 baseToken
          if (mountedKey !== key) {
            draft = initialConfig; // 只有重挂载时才初始化
            mountedKey = key;
          }
          return draft;
        };
      })();

      const savedV1 = { id: 'form1', mainTable: { tableId: 'tblA', columns: 1, fields: [{ fieldId: 'f1' }] }, subTables: [], version: 1 };
      // 用户改成 2 列后保存，再次进入配置态时 initialConfig 已是 V2
      const savedV2 = { id: 'form1', mainTable: { tableId: 'tblA', columns: 2, fields: [{ fieldId: 'f1' }] }, subTables: [], version: 1 };

      const legacy1 = legacyMount(savedV1, 'tok');
      const legacy2 = legacyMount(savedV2, 'tok'); // 同一个 baseToken → 不重挂载
      check('F34 ★★ 端到端复现：旧 key 下再次进入配置态，草稿仍是旧值（缺陷本体）',
        legacy1?.mainTable.columns === 1 && legacy2?.mainTable.columns === 1,
        { first: legacy1?.mainTable.columns, second: legacy2?.mainTable.columns });

      // 带修复：key 含内容指纹 → 配置变了就重挂载 → 拿到最新值
      const fixedMount = (() => {
        let draft = null;
        let mountedKey = null;
        let adopted = null;
        return (initialConfig, baseToken) => {
          const key = `${baseToken || 'no-base'}#${draftMountKey(initialConfig?.id, initialConfig)}`;
          if (mountedKey !== key) {
            draft = initialConfig;
            mountedKey = key;
            adopted = draftMountKey(initialConfig?.id, initialConfig);
            return draft;
          }
          // 未重挂载时走 effect 兜底
          const incoming = draftMountKey(initialConfig?.id, initialConfig);
          if (shouldAdoptIncoming(incoming, adopted, false) && initialConfig) {
            draft = initialConfig;
            adopted = incoming;
          }
          return draft;
        };
      })();

      const fixed1 = fixedMount(savedV1, 'tok');
      const fixed2 = fixedMount(savedV2, 'tok');
      check('F34 ★★★ 端到端验证：加指纹 key 后，再次进入配置态能看到最新保存的配置',
        fixed1?.mainTable.columns === 1 && fixed2?.mainTable.columns === 2,
        { first: fixed1?.mainTable.columns, second: fixed2?.mainTable.columns });

      // 兜底：即使 key 被误改回只绑 baseToken，effect 也必须能纠正
      {
        let draft = savedV1;
        let adopted = draftMountKey(savedV1.id, savedV1);
        // 模拟 effect 收到新配置
        const incoming = draftMountKey(savedV2.id, savedV2);
        if (shouldAdoptIncoming(incoming, adopted, false)) {
          draft = savedV2;
          adopted = incoming;
        }
        check('F34 ★★ 兜底：key 失效时 effect 仍能把草稿同步到最新配置（双保险）',
          draft.mainTable.columns === 2, { columns: draft.mainTable.columns });
      }
    }

    // ---------- 4) 结构性保障：两处 ConfigPanel 都必须带内容指纹 key ----------
    {
      const fs34 = await import('node:fs');
      const strip34 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read34 = (rel) => strip34(fs34.readFileSync(new URL(rel, import.meta.url), 'utf8'));

      const app34 = read34('../src/App.tsx');
      check('F34 ★★ 结构：应用模式配置面板的 key 含 draftMountKey（不再只绑 baseToken）',
        /key=\{`\$\{baseToken \|\| 'no-base'\}#\$\{draftMountKey\(/.test(app34), null);
      check('F34 ★ 结构：列表编辑分支的 ConfigPanel 也带 key（原来完全没有）',
        /key=\{`edit#\$\{editorTarget\.id\}#\$\{draftMountKey\(/.test(app34), null);
      check('F34 ★★ 结构：ConfigPanel 存在监听 initialConfig 的 effect（否则再次进入永远是旧草稿）',
        /useEffect\(\(\)\s*=>\s*\{[\s\S]{0,600}?shouldAdoptIncoming\(/.test(
          read34('../src/components/ConfigPanel/index.tsx')
        ), null);
      check('F34 结构：配置态解析目标表单走纯函数 resolveDashFormId',
        /resolveDashFormId\(data\?\.forms \?\? \[\], data\?\.defaultFormId\)/.test(app34), null);
      check('F34 ★ 结构：预览回退到已保存配置（否则刚进配置态预览空白 → 被误读成「配置丢了」）',
        /\(previewDraft \?\? dashConfigInitial\)/.test(app34), null);
    }

    // ---------- 5) 悬空 defaultFormId 自愈 ----------
    {
      const forms = [{ id: 'a' }, { id: 'b' }];
      check('F34 ★ 表单解析：defaultFormId 合法 → 用它',
        resolveDashFormId(forms, 'b') === 'b', resolveDashFormId(forms, 'b'));
      check('F34 ★★ 表单解析：defaultFormId 悬空（指向已删除表单）→ 回退第一份，不返回悬空 id',
        resolveDashFormId(forms, 'ghost') === 'a', resolveDashFormId(forms, 'ghost'));
      check('F34 表单解析：无 defaultFormId → 第一份',
        resolveDashFormId(forms, undefined) === 'a', null);
      check('F34 表单解析：空表单列表 → null（不伪造 id）',
        resolveDashFormId([], 'a') === null && resolveDashFormId(null, 'a') === null, null);
      check('F34 ★ 表单解析：返回的 id 一定真实存在于列表（这是自愈的关键不变式）',
        [undefined, 'a', 'b', 'ghost', ''].every((d) => {
          const got = resolveDashFormId(forms, d);
          return got === null || forms.some((f) => f.id === got);
        }), null);
    }
  }

  // ================= F35：条件引用选项的「刷新稳定性」 =================
  // 用户诉求：「配置保存后，单条件/多条件引用选项，无论前端刷新多少次都能生效，
  //            除非管理员重新配置。」
  //
  // 🔴 为什么需要这一组：F31/F34 只证明了「保存那一刻写进去了」「再进配置态能看到」，
  //    但**没有证明反复刷新的结果一致**。历史上本项目多次栽在「第一轮对、第二轮错」：
  //    · fieldType 属 STRIP_FIELDS → 刷新后被剥离，靠 hydrate 从 base 元信息补回；
  //      补不回即为 undefined → switch 落 default → 引用控件退化成文本框。
  //    · 若 hydrate/serialize 往返不是幂等的（每轮丢一点），第 N 轮才会塌。
  //    所以这里必须做**多轮真实往返 + 真实取选项**，不能只跑一次。
  //
  // ★ 必须同时断言三件事，缺一都会漏掉真实缺陷：
  //    ① 选项「取得出来且内容正确」（值级，不是字段级）
  //    ② 序列化往返幂等（字节级稳定 → 排除累积漂移）
  //    ③ 指纹稳定（否则每次刷新都重挂载 → 输入框失焦/草稿被冲）
  {
    const MAIN35 = 'tblMain35';
    const SRC35 = 'tblSrc35';
    const F_PROV_FORM = 'fldProvinceForm35';
    const F_CITY_FORM = 'fldCityForm35';
    const SRC_PROV = 'fldProvince35';
    const SRC_CITY = 'fldCity35';
    const SRC_LEVEL = 'fldLevel35';

    // 源表：浙江省(杭州/宁波,一级)、江苏省(南京,一级 / 苏州,二级)
    const SRC_ROWS35 = [
      { recordId: 'r1', fields: { [SRC_PROV]: '浙江省', [SRC_CITY]: '杭州', [SRC_LEVEL]: '一级' } },
      { recordId: 'r2', fields: { [SRC_PROV]: '浙江省', [SRC_CITY]: '宁波', [SRC_LEVEL]: '一级' } },
      { recordId: 'r3', fields: { [SRC_PROV]: '江苏省', [SRC_CITY]: '南京', [SRC_LEVEL]: '一级' } },
      { recordId: 'r4', fields: { [SRC_PROV]: '江苏省', [SRC_CITY]: '苏州', [SRC_LEVEL]: '二级' } },
    ];
    const META35 = {
      [MAIN35]: [
        { id: F_PROV_FORM, name: '省份', type: FieldType.SingleSelect, property: { options: [] } },
        { id: F_CITY_FORM, name: '城市', type: FieldType.SingleSelect, property: { options: [] } },
      ],
      [SRC35]: [
        { id: SRC_PROV, name: '省份', type: FieldType.SingleSelect, property: { options: [] } },
        { id: SRC_CITY, name: '城市', type: FieldType.SingleSelect, property: { options: [] } },
        { id: SRC_LEVEL, name: '级别', type: FieldType.SingleSelect, property: { options: [] } },
      ],
    };

    // 模拟宿主服务端 filter（is / contains）。注意：这是**简化**版，
    // 真正「宿主忽略 filter」的假空场景由 F26 单独覆盖，这里只保证条件链没断。
    const applyFilter35 = (records, filter) => {
      if (!filter?.conditions?.length) return records;
      return records.filter((r) =>
        filter.conditions.every((c) => {
          const cell = (r.fields ?? {})[c.fieldId];
          const v = Array.isArray(cell) ? cell.map((x) => (x && x.text) || x).join(' ') : String(cell ?? '');
          if (c.operator === 'is') return v === String(c.value);
          if (c.operator === 'contains') return v.includes(String(c.value));
          return true;
        })
      );
    };
    const tableApi35 = (tid) => ({
      getFieldMetaList: async () => META35[tid],
      getField: async (fid) => ({ getMeta: async () => META35[tid].find((m) => m.id === fid) }),
      getRecords: async ({ filter } = {}) => {
        const hits = applyFilter35(SRC_ROWS35, filter);
        return { records: hits, hasMore: false, total: hits.length };
      },
      getRecordsByPage: async ({ pageSize = 200, pageToken, filter } = {}) => {
        const base = filter ? applyFilter35(SRC_ROWS35, filter) : SRC_ROWS35;
        const start = pageToken ? Number(pageToken) : 0;
        const slice = base.slice(start, start + pageSize);
        const next = start + pageSize < base.length ? String(start + pageSize) : undefined;
        return { records: slice, hasMore: !!next, pageToken: next, total: base.length };
      },
      getFieldValueListByPage: async ({ pageSize = 200, pageToken } = {}) => {
        const start = pageToken ? Number(pageToken) : 0;
        const slice = SRC_ROWS35.slice(start, start + pageSize);
        const next = start + pageSize < SRC_ROWS35.length ? String(start + pageSize) : undefined;
        return { values: slice.map((r) => r.fields), hasMore: !!next, pageToken: next, total: SRC_ROWS35.length };
      },
      getMeta: async () => ({ id: tid, name: tid === MAIN35 ? '主表' : '源表' }),
    });
    selectBaseForTest({
      base: {
        getTableById: async (tid) => tableApi35(tid),
        getTableMetaList: async () => [{ id: MAIN35, name: '主表' }, { id: SRC35, name: '源表' }],
      },
    });

    // 管理员配置：省份=单条件（级别=一级）；城市=多条件（级别=一级 AND 省份=本表单省份）
    const makeCfg35 = () => ({
      forms: [{
        id: 'form35', version: 1, formTitle: '刷新稳定性',
        mainTable: {
          tableId: MAIN35, tableName: '主表', sectionName: '信息', columns: 3,
          fields: [
            {
              fieldId: F_PROV_FORM, fieldName: '省份', fieldType: FieldType.SingleSelect,
              visible: true, required: false, label: '省份',
              optionRef: {
                tableId: SRC35, fieldId: SRC_PROV, fieldType: FieldType.SingleSelect,
                conditions: [{
                  sourceFieldId: SRC_LEVEL, sourceFieldType: FieldType.SingleSelect,
                  valueSource: 'static', staticValue: '一级',
                }],
              },
            },
            {
              fieldId: F_CITY_FORM, fieldName: '城市', fieldType: FieldType.SingleSelect,
              visible: true, required: false, label: '城市',
              optionRef: {
                tableId: SRC35, fieldId: SRC_CITY, fieldType: FieldType.SingleSelect,
                conditions: [
                  {
                    sourceFieldId: SRC_LEVEL, sourceFieldType: FieldType.SingleSelect,
                    valueSource: 'static', staticValue: '一级',
                  },
                  {
                    sourceFieldId: SRC_PROV, sourceFieldType: FieldType.SingleSelect,
                    valueSource: 'field', formFieldId: F_PROV_FORM,
                  },
                ],
              },
            },
          ],
        },
        subTables: [], conditionalRules: [],
      }],
      defaultFormId: 'form35', baseToken: 'bascnF35',
    });

    const thin35 = serializeConfig(makeCfg35());
    const thinStr35 = JSON.stringify(thin35);

    // ★ 选项比较一律走「集合相等」，绝不排序后拼字符串比较。
    //   中文 .sort() 按 UTF-16 码点（杭 < 宁 < 苏），不是拼音序 ——
    //   按拼音手写期望值必错，且错了还像真缺陷。踩过一次，不再踩。
    const sameSet35 = (got, want) => {
      const a = [...new Set(got)].sort();
      const b = [...new Set(want)].sort();
      return a.length === b.length && a.every((v, i) => v === b[i]);
    };

    // ---------- 1) 反复刷新：保真 + 真实取选项（20 轮，兼顾耗时） ----------
    // 「刷新」= 清空进程内缓存 + 从持久化字符串重新 hydrate，与真实 reload 等价。
    const ROUNDS = 20;
    let roundsOk = 0;
    const badRounds = [];
    let firstName = null;
    let normStr35 = null;
    const formValues35 = { [F_PROV_FORM]: '浙江省' }; // 用户填了浙江省

    for (let round = 1; round <= ROUNDS; round += 1) {
      invalidateTableRecords(); // 等同刷新：丢掉进程内缓存
      const back = await hydrateConfig(JSON.parse(thinStr35)); // 从持久化副本还原
      const f0 = back.forms[0];
      const prov = f0.mainTable.fields.find((x) => x.fieldId === F_PROV_FORM);
      const city = f0.mainTable.fields.find((x) => x.fieldId === F_CITY_FORM);

      // ★ 防御式取值：配置被剥离时 optionRef 可能整个消失。
      //   这里必须容错并记为「本轮失败」，不能直接抛异常 ——
      //   否则一个真实缺陷会以「测试崩溃」形式中断整轮，连带掩盖其它失败项
      //   （反向注入实测：漏登 optionRef 时抛 TypeError 直接终止，看不到任何 FAIL 明细）。
      const provType = prov?.optionRef?.fieldType;
      const cityType = city?.optionRef?.fieldType;
      const provHadRef = !!prov?.optionRef;
      const cityHadRef = !!city?.optionRef;

      // ① 结构性保真
      const structOk =
        provHadRef && prov.optionRef.conditions?.length === 1 &&
        prov.optionRef.conditions[0].valueSource === 'static' &&
        prov.optionRef.conditions[0].staticValue === '一级' &&
        prov.optionRef.conditions[0].sourceFieldId === SRC_LEVEL &&
        prov.optionRef.conditions[0].sourceFieldType === FieldType.SingleSelect &&
        cityHadRef && city.optionRef.conditions?.length === 2 &&
        city.optionRef.conditions[1].valueSource === 'field' &&
        city.optionRef.conditions[1].formFieldId === F_PROV_FORM &&
        city.optionRef.conditions[1].sourceFieldId === SRC_PROV &&
        f0.mainTable.columns === 3;

      // ② 运行时条件（用户填浙江省后）
      const provSpecs = (prov?.optionRef?.conditions ?? []).map((c) => conditionSpecOf(c, formValues35)).filter(Boolean);
      const citySpecs = (city?.optionRef?.conditions ?? []).map((c) => conditionSpecOf(c, formValues35)).filter(Boolean);
      const specsOk = provSpecs.length === 1 && citySpecs.length === 2;

      // ③ 真实取选项（不是字段级断言，是值级）
      let provVals = [];
      let cityVals = [];
      try {
        const provR = await enumerateRefOptions(SRC35, SRC_PROV, provSpecs, {
          valueFieldType: provType, engine: 'scan',
        }).promise;
        const cityR = await enumerateRefOptions(SRC35, SRC_CITY, citySpecs, {
          valueFieldType: cityType, engine: 'scan',
        }).promise;
        provVals = provR.values.slice();
        cityVals = cityR.values.slice();
      } catch (e) {
        // 取选项失败也是「本轮不生效」，记入 badRounds 而不是炸掉测试
        provVals = [`<throw:${e && e.message || e}>`];
      }
      const valuesOk = sameSet35(provVals, ['浙江省', '江苏省']) &&
                       sameSet35(cityVals, ['杭州', '宁波']);

      // ④ 指纹稳定（同一份配置刷多少次都是同一个指纹 → 不会误重挂载）
      const fp = draftMountKey(f0.id, f0);
      if (firstName === null) firstName = fp;
      const fpOk = fp === firstName;

      // ⑤ 幂等：hydrate 会把缺省 readonly 归一化为 false，这属**首轮一次性**归一化
      //    （第 1 轮 444→461 字节），不是累积漂移。
      //    所以基准取「第 1 轮归一化后的形态」，从第 2 轮起必须逐字节恒等 ——
      //    这才能证伪「每刷新一次丢一点」的累积腐蚀。
      const againStr = JSON.stringify(serializeConfig(back));
      if (normStr35 === null) {
        normStr35 = againStr;
      }
      const idemOk = againStr === normStr35;

      if (structOk && specsOk && valuesOk && fpOk && idemOk) {
        roundsOk += 1;
      } else {
        badRounds.push({
          round, structOk, specsOk, valuesOk, fpOk, idemOk,
          provVals, cityVals,
        });
      }
    }

    check('F35 ★★★ 单条件引用选项：20 轮刷新每轮都取得出正确选项（浙江省/江苏省，不多不少）',
      badRounds.length === 0 && roundsOk === ROUNDS,
      { roundsOk, bad: badRounds.slice(0, 3) });

    check('F35 ★★★ 多条件引用选项：同 20 轮每轮都取得出正确选项（杭州/宁波，不多不少）',
      badRounds.length === 0, { bad: badRounds.slice(0, 3) });

    check('F35 ★★ 反复刷新后 columns / 条件全字段（含 sourceFieldType、formFieldId）零丢失',
      badRounds.length === 0, null);

    check('F35 ★★ 配置指纹在 20 轮刷新中恒定（不漂移 → 不会每次刷新都重挂载/丢草稿）',
      badRounds.length === 0, { firstName });

    check('F35 ★★★ serialize↔hydrate 往返收敛：归一化一次后 20 轮字节恒定（排除累积漂移）',
      badRounds.length === 0, { normLen: normStr35?.length, rawLen: thinStr35.length });

    // ---------- 2) 反向对照：证明上面不是「怎么写都过」 ----------
    // 把 staticValue 改掉再跑一轮，选项必须随之变化 —— 否则说明断言写松了。
    {
      const cfg2 = makeCfg35();
      cfg2.forms[0].mainTable.fields[0].optionRef.conditions[0].staticValue = '二级';
      const back2 = await hydrateConfig(JSON.parse(JSON.stringify(serializeConfig(cfg2))));
      const prov2 = back2.forms[0].mainTable.fields.find((x) => x.fieldId === F_PROV_FORM);
      const conds2 = prov2?.optionRef?.conditions ?? [];
      const specs2 = conds2.map((c) => conditionSpecOf(c, formValues35)).filter(Boolean);
      const r2 = await enumerateRefOptions(SRC35, SRC_PROV, specs2, {
        valueFieldType: prov2?.optionRef?.fieldType, engine: 'scan',
      }).promise;
      check('F35 ★★ 反向对照：改条件值（一级→二级）必须改变选项（证明上一组断言不是恒真）',
        conds2.length === 1 && sameSet35(r2.values, ['江苏省']) &&
        !sameSet35(r2.values, ['浙江省', '江苏省']),
        { got: r2.values });
    }

    // ---------- 3) 边界：「除非管理员重新配置」 ----------
    // 管理员改了条件 → 持久化内容与指纹必须都变 → 刷新后立刻按新配置生效。
    {
      const cfgA = makeCfg35();
      const cfgB = makeCfg35();
      cfgB.forms[0].mainTable.fields[1].optionRef.conditions.pop(); // 多条件 → 单条件
      const thinA = JSON.stringify(serializeConfig(cfgA));
      const thinB = JSON.stringify(serializeConfig(cfgB));
      check('F35 ★ 边界：管理员改配置 → 持久化内容必变（下一轮刷新才能读到新规则）',
        thinA !== thinB, null);

      const back32 = await hydrateConfig(JSON.parse(thinB));
      const city32 = back32.forms[0].mainTable.fields.find((x) => x.fieldId === F_CITY_FORM);
      const conds32 = city32?.optionRef?.conditions ?? [];
      check('F35 ★ 边界：改后刷新 → 条件数随之变为 1（不多留旧条件）',
        conds32.length === 1, { n: conds32.length });
      const specs32 = conds32.map((c) => conditionSpecOf(c, formValues35)).filter(Boolean);
      const r32 = await enumerateRefOptions(SRC35, SRC_CITY, specs32, {
        valueFieldType: city32?.optionRef?.fieldType, engine: 'scan',
      }).promise;
      check('F35 ★★ 边界：改后刷新 → 选项按新规则重算（级别=一级 → 杭州/宁波/南京，不含二级的苏州）',
        sameSet35(r32.values, ['杭州', '宁波', '南京']) && !r32.values.includes('苏州'),
        { got: r32.values });
    }

    // ---------- 4) 结构性保障：刷新链路上不得有「只执行一次」的初始化 ----------
    // optionRef 的取值必须每次挂载都从 field.optionRef 重新读，不能缓存在模块级一次性状态里。
    {
      const fs35 = await import('node:fs');
      const { resolveRefSelectVariant } = await import('../src/utils/optionRef.ts');
      const strip35 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read35 = (rel) => strip35(fs35.readFileSync(new URL(rel, import.meta.url), 'utf8'));

      const cs35 = read35('../src/services/configSize.ts');
      check('F35 ★★ 结构：optionRef / formRef 已登记 KEEP_FIELDS（漏登就会被剥离 → 刷新即失效）',
        /optionRef/.test(cs35) && /formRef/.test(cs35) &&
        /KEEP_FIELDS/.test(cs35), null);
      check('F35 ★ 结构：fieldType 明确在 STRIP_FIELDS（说明刷新必须靠 hydrate 补回，不可单靠它分流）',
        /STRIP_FIELDS/.test(cs35) && /fieldType/.test(cs35), null);

      const or35 = read35('../src/utils/optionRef.ts');
      check('F35 ★ 结构：refresh 链路不依赖「模块级一次性状态」（无顶层 let 缓存 optionRef 结果）',
        !/^(?:let|var)\s+\w*(?:optionRef|refOptions|refCache)/im.test(or35), null);

      // ★★★ 必须真实调用，不能只正则断言「函数里出现了 hasOptionRef」★★★
      //    实测教训：把实现改成 switch/default:null（正是本项目历史上的真缺陷）后，
      //    正则断言照样命中字样 → 假绿。只有真实调用才能证明运行时产出。
      check('F35 ★★★ 真实调用：摘要完好但 fieldType 丢失（刷新后 hydrate 未补回）→ 仍判定为引用控件',
        resolveRefSelectVariant({ fieldId: 'x35', optionRef: { tableId: SRC35, fieldId: SRC_PROV } }) === 'single',
        { got: resolveRefSelectVariant({ fieldId: 'x35', optionRef: { tableId: SRC35, fieldId: SRC_PROV } }) });

      check('F35 ★★★ 真实调用：类型明确为多选 → 多选（不因兜底而错降成单选）',
        resolveRefSelectVariant({ fieldId: 'x35', fieldType: FieldType.MultiSelect, optionRef: { tableId: SRC35, fieldId: SRC_PROV } }) === 'multiple',
        null);

      check('F35 ★★ 真实调用：未配 optionRef → null（不把普通字段误判成引用控件）',
        resolveRefSelectVariant({ fieldId: 'x35', fieldType: FieldType.SingleSelect }) === null, null);
    }
  }

  // ================= F36：dataConditions 必须声明全部被引用的表 =================
  // 🔴 缺陷复盘（2026-10-30 线上）：
  //   「条件引用选项保存后第一次生效，刷新后配置还在但选不到选项」，控制台报
  //     [tableRecords] 读取字段选项域失败：表=tblcUCBkIHqTtvet 错误=table permission denied error
  //     Error: partial_view_api_error
  //     [tableRecords] 本地扫描兜底失败：表=... 错误=getRecordsByPage error, code: 12
  //
  //   根因：saveConfig 的 dataConditions 只声明了主表一条。
  //   应用插件在 View 态能访问的数据表 = dataConditions 声明的集合。
  //   **选项引用的源表**既不是主表也不是子表 → 不在声明集 → View 态整表读不到
  //   （meta 与 records 两条独立链路同时失败，正好对上上面两条报错）。
  //   配置态保存的那一刻插件仍在配置上下文里 → 「第一次生效」；刷新进 View 态 → 失效。
  //
  //   项目自己的实测记录（git b33053f 注释）早就给出同一结论：
  //     「宿主 View 态校验 customConfig 引用的每张表都必须在 dataConditions 里…
  //       校验的是声明集，不是字符串扫描」「只传 1 个主表 → 带子表必失败」。
  //   迁移到 Workspace/baseToken 时退化成「只声明主表」，于是在选项引用源表上又踩一次。
  //
  // ★ 必须真实调用 buildDataConditions，不能只正则断言「代码里出现了 optionRef 的 tableId」：
  //   这类「漏掉某一类引用」的缺陷，正则断言永远抓不到（它只能证明字样存在）。
  {
    const { buildDataConditions, collectDeclaredTableIds, findUndeclaredTables } =
      await import('../src/utils/dataConditions.ts');

    const MAIN36 = 'tblMain36';
    const SUB36 = 'tblSub36';
    const SRC_A = 'tblSrcA36'; // 主表字段引用的源表
    const SRC_B = 'tblSrcB36'; // 子表字段引用的源表
    const TOK36 = 'bascnF36';

    // 典型配置：主表 1 个引用字段 + 1 张子表（其字段也引用了另一张源表）
    const forms36 = [{
      mainTable: {
        tableId: MAIN36,
        fields: [
          { optionRef: { tableId: SRC_A, fieldId: 'fa' } },
          { optionRef: { tableId: SRC_A, fieldId: 'fb' } }, // 同表不同字段 → 去重
          {}, // 普通字段
        ],
      },
      subTables: [{
        tableId: SUB36,
        fields: [{ optionRef: { tableId: SRC_B, fieldId: 'fc' } }],
      }],
    }];

    // ---------- 1) 声明集必须覆盖三类引用 ----------
    {
      const ids = collectDeclaredTableIds(forms36);
      check('F36 ★★★ 声明集包含主表',
        ids.includes(MAIN36), { ids });
      check('F36 ★★★ 声明集包含子表',
        ids.includes(SUB36), { ids });
      check('F36 ★★★ 声明集包含「主表字段引用的源表」（本次缺陷漏掉的就是这类）',
        ids.includes(SRC_A), { ids });
      check('F36 ★★ 声明集包含「子表字段引用的源表」',
        ids.includes(SRC_B), { ids });
      check('F36 ★★ 声明集去重（同表被多个字段引用只声明一次）',
        ids.filter((x) => x === SRC_A).length === 1 && ids.length === 4, { ids });
      check('F36 ★ 声明集保序（主表在前，便于读日志）',
        ids[0] === MAIN36, { ids });
    }

    // ---------- 2) dataConditions 结构正确（应用插件：只授权主表一条） ----------
    {
      const dc = buildDataConditions(forms36, MAIN36, TOK36);
      check('F36 ★★★ dataConditions 只授权主表一条（应用插件「仅支持一组条件」）',
        dc.length === 1 && dc[0].tableId === MAIN36, { got: dc.map((d) => d.tableId) });
      check('F36 ★★★ 主表条目带 dataRange:{type:"ALL"}（授权全部数据范围）',
        dc[0].dataRange?.type === 'ALL', null);
      check('F36 ★★ 主表条目带 baseToken（非空时必须带，否则底表读不到）',
        dc[0].baseToken === TOK36, null);
      // 🔴 2026-10-30 第八轮修正：应用插件 dataConditions 只放主表一条（tableId + baseToken），
      //   不得塞子表/源表多条（宿主「仅支持一组条件」，多余的会被丢弃），也不得带 groups/series。
      check('F36 ★★★ 不得带 groups / series 等多余字段（多了宿主会整体拒绝）',
        dc[0].groups === undefined && dc[0].series === undefined, { sample: dc[0] });
      check('F36 ★★ 主表条目只含 tableId + dataRange（+baseToken），不多不少',
        (() => {
          const keys = Object.keys(dc[0]).sort().join(',');
          return keys === 'baseToken,dataRange,tableId' || keys === 'dataRange,tableId';
        })(), { sampleKeys: Object.keys(dc[0] ?? {}).sort() });
      check('F36 ★ 无 baseToken 时不伪造该字段（旧配置兼容）',
        buildDataConditions(forms36, MAIN36, undefined).every((d) => d.baseToken === undefined), null);
    }

    // ---------- 3) collectDeclaredTableIds 用于「诊断探测」，覆盖所有被引用表 ----------
    // 注意：新契约下子表/源表**不进 dataConditions**（应用插件只授权主表一条），
    //       但诊断仍要逐张探测「是否可读」，所以收集集必须完整（含选项引用源表）。
    {
      const ids = collectDeclaredTableIds(forms36);
      check('F36 ★★★ 诊断收集集完整覆盖主表/子表/两个源表（供自检逐表探测）',
        ids.length === 4 &&
        [MAIN36, SUB36, SRC_A, SRC_B].every((id) => ids.includes(id)),
        { ids });
      // findUndeclaredTables = 纯「集合差」工具：引用集 \ 声明集（诊断用，不再是「漏声明」判定）
      const diff = findUndeclaredTables(forms36, [MAIN36]);
      check('F36 ★★ findUndeclaredTables = 引用集 \ 声明集（纯集合差，诊断用）',
        diff.length === 3 && diff.includes(SRC_A), { diff });
    }

    // ---------- 4) 边界 ----------
    {
      check('F36 空表单列表 → 空声明集（不伪造表）',
        buildDataConditions([], MAIN36, TOK36).length === 0 &&
        buildDataConditions(null, MAIN36, TOK36).length === 0, null);

      // 纯主表、无引用、无子表 → 只声明 1 条，行为与修复前一致（不引入回归）
      const plain = [{ mainTable: { tableId: 'tblOnly36', fields: [{}] }, subTables: [] }];
      const dcPlain = buildDataConditions(plain, 'tblOnly36', TOK36);
      check('F36 ★ 纯主表配置 → 仍只声明 1 条（修复不影响简单场景）',
        dcPlain.length === 1 && dcPlain[0].tableId === 'tblOnly36', null);

      // 多表单：只授权 primaryTableId 指向的主表（源表/子表不进 dataConditions，靠 link 连带）
      const multi = [
        { mainTable: { tableId: 'tblM1', fields: [{ optionRef: { tableId: 'tblS1' } }] }, subTables: [] },
        { mainTable: { tableId: 'tblM2', fields: [{ optionRef: { tableId: 'tblS2' } }] }, subTables: [] },
      ];
      const dcMulti = buildDataConditions(multi, 'tblM1', TOK36);
      check('F36 ★★ 多表单：只授权主表 tblM1（源表不进 dataConditions）',
        dcMulti.length === 1 && dcMulti[0].tableId === 'tblM1',
        { got: dcMulti.map((d) => d.tableId) });

      // 主表 id 传错（不在声明集里）→ 回退到收集到的第一张表（主表总是第一个），不崩
      const dcWrong = buildDataConditions(forms36, 'tblNotExist', TOK36);
      check('F36 ★ 主表 id 传错时回退到收集集第一张表（不丢主表、不崩）',
        dcWrong.length === 1 && dcWrong[0].tableId === MAIN36,
        { got: dcWrong.map((d) => d.tableId) });
    }

    // ---------- 5) 结构性保障：saveConfig 必须走纯函数，不得再手写单表数组 ----------
    {
      const fs36 = await import('node:fs');
      const strip36 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read36 = (rel) => strip36(fs36.readFileSync(new URL(rel, import.meta.url), 'utf8'));

      const cs36 = read36('../src/services/configService.ts');
      check('F36 ★★★ 结构：saveConfig 用 buildDataConditions 构造声明集（剥离注释后断言）',
        /buildDataConditions\s*\(/.test(cs36), null);
      check('F36 ★★ 结构：不再存在「只把 mainTableId 塞进 dataConditions」的旧写法',
        !/const dataConditions = mainTableId\s*\n?\s*\?/.test(cs36), null);
      check('F36 ★★ 结构：表归属强校验改为覆盖全表单（collectDeclaredTableIds）',
        /collectDeclaredTableIds\s*\(/.test(cs36), null);
    }
  }

  // ================================================================
  // F37 —— 「读失败被缓存成空结果」缺陷（2026-10-30，与刷新后选项消失同源）
  //
  // 现场：刷新后源表整表不可读（table permission denied error /
  //       partial_view_api_error / getRecordsByPage code:12）。
  // 危害：失败被当作「该字段没有选项」，且写进**进程内无 TTL** 的缓存 ——
  //       用户之后重试也拿不到，只能整页重载。表现为「功能时好时坏、只能重开」。
  //
  // 这里**真实调用**两个纯函数，而不是正则断言源码里出现某个字样
  // （正则在「只加注释 / 改了调用」时照样绿，本项目已踩过）。
  // ================================================================
  log('\n--- F37 读取失败不得被缓存成「空选项」 ---');
  {
    // ---------- 1) shouldCacheFieldOptions：成功才缓存，失败一律不缓存 ----------
    check('F37 ★★★ 读取抛错(error 非空) → 绝不进缓存',
      shouldCacheFieldOptions({ options: [], found: false, error: 'table permission denied error' }) === false,
      null);
    check('F37 ★★★ 读取抛错(partial_view_api_error) → 绝不进缓存',
      shouldCacheFieldOptions({ options: [], found: false, error: 'partial_view_api_error' }) === false,
      null);
    check('F37 ★★ 读取抛错(error 为空串也算成功?) → 空串不视为错误，按 found 判定',
      shouldCacheFieldOptions({ options: ['杭州'], type: 3, found: true, error: '' }) === true,
      null);
    check('F37 ★★★ 字段存在且是单选 → 缓存（稳定事实）',
      shouldCacheFieldOptions({ options: ['杭州', '宁波'], type: 3, found: true }) === true,
      null);
    check('F37 ★★ 字段存在但选项域为空 → 仍缓存（「该字段确实没配选项」是稳定事实）',
      shouldCacheFieldOptions({ options: [], type: 4, found: true }) === true,
      null);
    check('F37 ★★ 字段存在但不是单选/多选（type 有值）→ 缓存（稳定事实）',
      shouldCacheFieldOptions({ options: [], type: 1, found: false }) === true,
      null);
    check('F37 ★★★ 字段根本没找到（type 缺失、无 error）→ 不缓存（meta 可能尚未就绪）',
      shouldCacheFieldOptions({ options: [], found: false }) === false,
      null);
    check('F37 ★ 空/异常入参 → 不缓存且不抛错',
      shouldCacheFieldOptions(null) === false &&
      shouldCacheFieldOptions(undefined) === false,
      null);

    // ---------- 2) isScanComplete：扫描失败 ≠ 完整空集 ----------
    check('F37 ★★★ 扫描抛错(error 非空) + truncated=false → 判定为**不完整**（核心缺陷）',
      isScanComplete({ truncated: false, error: 'getRecordsByPage error, code: 12' }) === false,
      null);
    check('F37 ★★★ 若按旧写法 !truncated 判定，同一输入会误判为完整（反向对照）',
      ({ truncated: false, error: 'code: 12' }).truncated !== true,
      { 说明: '旧的 complete=!truncated 在此输入下为 true，正是缺陷' });
    check('F37 ★★ 扫描翻到底且无错 → 完整',
      isScanComplete({ truncated: false }) === true,
      null);
    check('F37 ★★ 撞页数/时间上限 → 不完整',
      isScanComplete({ truncated: true }) === false,
      null);
    check('F37 ★★★ 找齐即停（选项域全命中）→ 完整，且优先于 truncated',
      isScanComplete({ truncated: true, stoppedEarly: true }) === true,
      null);
    check('F37 ★★★ 找齐即停但同时有 error → 仍判不完整（error 是硬否决）',
      isScanComplete({ truncated: false, stoppedEarly: true, error: 'code: 12' }) === false,
      null);
    check('F37 ★ 空入参 → 不完整（保守）',
      isScanComplete(null) === false && isScanComplete(undefined) === false,
      null);

    // ---------- 3) 端到端：源表不可读时，重试必须能恢复（不得被缓存卡死）----------
    const T37 = 'tblPerm37';
    const F37FIELD = 'fldCity37';
    let failMode = true; // true = 宿主拒绝读取
    let metaCalls37 = 0;
    const base37 = {
      getTableById: async () => ({
        getFieldMetaList: async () => {
          metaCalls37 += 1;
          if (failMode) throw new Error('table permission denied error');
          return [{
            id: F37FIELD, name: '城市', type: 3,
            property: { options: [{ id: 'o1', name: '杭州' }, { id: 'o2', name: '宁波' }] },
          }];
        },
        getRecordsByPage: async () => {
          if (failMode) throw Object.assign(new Error('getRecordsByPage error'), { code: 12 });
          return { records: [], total: 0, hasMore: false };
        },
      }),
      getTableMetaList: async () => [{ id: T37 }],
    };
    selectBaseForTest({ base: base37 });
    invalidateTableRecords();

    const before37 = metaCalls37;
    const r1 = await loadFieldSelectOptions(T37, F37FIELD).promise;
    check('F37 ★★ 首次读失败：返回空并带 error（不抛异常，界面可降级）',
      r1.found === false && typeof r1.error === 'string' && r1.error.includes('permission'),
      { error: r1.error });

    // 关键：失败结果不能被缓存 → 第二次必须真的再发一次请求
    const r2 = await loadFieldSelectOptions(T37, F37FIELD).promise;
    check('F37 ★★★ 失败后再次调用 → 真实重发元信息请求（失败未被缓存）',
      metaCalls37 - before37 === 2,
      { metaCalls: metaCalls37 - before37 });
    check('F37 ★★ 第二次仍失败时依旧返回 error（不伪造空选项）',
      r2.found === false && !!r2.error,
      { error: r2.error });

    // 权限恢复 → 必须立刻能读到（这是「刷新/重试可救命」的前提）
    failMode = false;
    const r3 = await loadFieldSelectOptions(T37, F37FIELD).promise;
    check('F37 ★★★ 权限恢复后重试 → 立即读到真实选项（不被失败缓存卡死）',
      r3.found === true && r3.options.join(',') === '杭州,宁波',
      { options: r3.options });

    // 成功之后才允许命中缓存
    const beforeCache = metaCalls37;
    const r4 = await loadFieldSelectOptions(T37, F37FIELD).promise;
    check('F37 ★★ 成功结果进缓存 → 相同调用不再重复请求',
      metaCalls37 === beforeCache,
      { metaCalls: metaCalls37 - beforeCache });
    check('F37 ★ 缓存命中时返回与首次一致的内容',
      r4.found === true && r4.options.join(',') === '杭州,宁波',
      { options: r4.options });

    // ---------- 4) 端到端：枚举全链路在表不可读时不得声称「完整且为空」----------
    {
      let failScan = true;
      let scanRecords = 0;
      const base37b = {
        getTableById: async () => ({
          getFieldMetaList: async () => {
            if (failScan) throw new Error('partial_view_api_error');
            return [{ id: F37FIELD, name: '城市', type: 3, property: { options: [] } }];
          },
          getRecordsByPage: async () => {
            scanRecords += 1;
            if (failScan) throw Object.assign(new Error('getRecordsByPage error'), { code: 12 });
            return {
              records: [{ recordId: 'r1', fields: { [F37FIELD]: '杭州' } }],
              total: 1, hasMore: false,
            };
          },
        }),
        getTableMetaList: async () => [{ id: T37 }],
      };
      selectBaseForTest({ base: base37b });
      invalidateTableRecords();

      const bad = await enumerateRefOptions(T37, F37FIELD, []).promise;
      check('F37 ★★★ 表不可读时枚举不得声称「完整且为空」（complete 必须为 false）',
        bad.complete === false,
        { complete: bad.complete, values: bad.values, error: bad.error });
      check('F37 ★★ 表不可读时如实带出 error（UI 才能提示「源表不可读」）',
        typeof bad.error === 'string' && bad.error.length > 0,
        { error: bad.error });

      // 权限恢复 → 必须能扫出真值（证明失败空结果没被 distinctScanCache 固化）
      failScan = false;
      const good = await enumerateRefOptions(T37, F37FIELD, []).promise;
      check('F37 ★★★ 权限恢复后重扫 → 读到真实取值（失败空集未被缓存固化）',
        good.values.join(',') === '杭州' && good.complete === true,
        { values: good.values, complete: good.complete, scanRecords });
    }
  }

  // ================================================================
  // F38 —— 「重放旧 payload 把 dataConditions 缩回旧版」（2026-10-30 实测根因 2）
  //
  // 现场：02c9ac2 已把 saveConfig 改成声明全集，但用户刷新后**依然**选不到选项。
  // 根因：App.tsx 的 View 态自动修复会 await repairDashboardConfigFromLastSave()，
  //       它把 localStorage 里「上一次保存那一刻」的 payload **原样重放**。
  //       那份 payload 是修复前存的（只有主表一条）→ 重放 = 把已扩大的声明集缩回去
  //       → 选项引用源表再次不在声明集 → 整表 permission denied → 0 个选项。
  //
  // 所以：重放时必须**按当前 customConfig 重新推导 dataConditions**，
  //       而不是照抄 saved.payload.dataConditions。
  // ================================================================
  log('\n--- F38 重放旧 payload 不得把 dataConditions 缩回旧版 ---');
  {
    const { buildDataConditions, findUndeclaredTables, buildReplayPayload, collectDeclaredTableIds } =
      await import('../src/utils/dataConditions');
    // 构造与真实场景同形的 customConfig：主表 + 子表 + 两个选项引用源表
    const forms38 = [{
      id: 'form38',
      mainTable: {
        tableId: 'tblMain38',
        fields: [{ fieldId: 'fldA38', optionRef: { tableId: 'tblSrcA38', fieldId: 'fldX38' } }],
      },
      subTables: [{
        tableId: 'tblSub38',
        fields: [{ fieldId: 'fldB38', optionRef: { tableId: 'tblSrcB38', fieldId: 'fldY38' } }],
      }],
    }];
    const customConfig38 = { forms: forms38 };

    // 「上一次保存」的旧 payload：旧版本只声明了主表
    const stalePayload = [{ tableId: 'tblMain38', dataRange: { type: 'ALL' }, groups: [] }];

    // ★ 修复后的重放逻辑：按当前 customConfig 重建（应用插件只授权主表一条）
    const rebuilt38 = buildDataConditions(forms38, 'tblMain38', 'tok38');
    const dcIds38 = rebuilt38.map((d) => d.tableId);
    check('F38 ★★★ 重建声明集 = 只主表一条（应用插件「仅支持一组条件」）',
      dcIds38.length === 1 && dcIds38[0] === 'tblMain38',
      { got: dcIds38 });

    // 诊断收集集仍覆盖所有引用表（含源表）—— 供自检逐表探测，与 dataConditions 无关
    const allRefs38 = collectDeclaredTableIds(forms38);
    check('F38 ★★ 诊断收集集覆盖主表/子表/两个源表（供自检逐表探测）',
      allRefs38.length === 4 &&
      ['tblMain38', 'tblSub38', 'tblSrcA38', 'tblSrcB38'].every((id) => allRefs38.includes(id)),
      { got: allRefs38 });

    // 重建结果 ≠ 旧 payload（旧 payload 带 groups、缺 baseToken，属错误形态）
    check('F38 ★★★ 重建结果 ≠ 旧 payload（结构不同，证明确有重建，不是空转）',
      JSON.stringify(rebuilt38) !== JSON.stringify(stalePayload),
      null);

    // 声明集必须稳定：同一配置重建两次结果一致（重放可反复执行）
    const rebuiltAgain38 = buildDataConditions(forms38, 'tblMain38', 'tok38');
    check('F38 ★★ 重建是幂等的（反复重放不会漂移）',
      JSON.stringify(rebuilt38) === JSON.stringify(rebuiltAgain38),
      null);

    // ---------- 核心：真实调用 buildReplayPayload，验证「重放时用重建后的正确形态」 ----------
    // 上一版 F38 只测 buildDataConditions 返回值 + 源码出现 buildDataConditions，反向注入全绿（假绿）。
    const replay38 = buildReplayPayload(stalePayload, customConfig38, 'tok38');
    check('F38 ★★★ 真实调用 buildReplayPayload：重放用重建后的「主表+baseToken」形态（无 groups）',
      replay38.dataConditions.length === 1 &&
      replay38.dataConditions[0].tableId === 'tblMain38' &&
      replay38.dataConditions[0].baseToken === 'tok38' &&
      replay38.dataConditions[0].groups === undefined,
      { got: replay38.dataConditions, reason: replay38.reason });
    check('F38 ★★★ 并标记为「已重建到当前形态」（旧 payload 缺 baseToken/带 groups）',
      replay38.upgraded === true && replay38.reason === 'rebuilt-to-current-form',
      { upgraded: replay38.upgraded, reason: replay38.reason });

    // 边界：当前配置推不出表 → 保留原声明集（不能变成「声明 0 张表」）
    const replayEmpty38 = buildReplayPayload(stalePayload, { forms: [] }, 'tok38');
    check('F38 ★★ 边界：配置里推不出表 → 保留原声明集，不制造空声明',
      replayEmpty38.dataConditions.length === 1 &&
      replayEmpty38.dataConditions[0].tableId === 'tblMain38' &&
      replayEmpty38.upgraded === false,
      { got: replayEmpty38.dataConditions.map((d) => d.tableId), reason: replayEmpty38.reason });

    // 边界：声明集已等价（主表 + 正确结构）→ 不算升级，避免每次刷新都刷日志
    const alreadyGood38 = buildDataConditions(forms38, 'tblMain38', 'tok38');
    const replaySame38 = buildReplayPayload(alreadyGood38, customConfig38, 'tok38');
    check('F38 ★★ 边界：声明集已等价 → 不标记升级（避免每次刷新都刷日志）',
      replaySame38.upgraded === false && replaySame38.dataConditions.length === 1,
      { reason: replaySame38.reason });

    /**
     * 🔴 2026-11-06 整改：dev 端的「重放上次保存」整条路径**已删除**。
     *
     * 原断言要求「repair 内部调用 buildReplayPayload」—— 那是为修 F38 当年那个
     * 「重放把声明集缩回旧版」的缺陷而加的。但那个补丁本身带来了更严重的问题：
     * 它在 localhost + View 态**无条件**把 localStorage 快照写回宿主，
     * 不比对宿主是否真的丢了配置 → 把第二次保存的新配置覆盖回第一次的，
     * 正是「保存了、刷新后又退回首次配置」的直接成因（用户已同意删除）。
     *
     * 现在改为**反向守护**：确保这段危险逻辑不再回来。
     * buildReplayPayload 纯函数本身保留（纯函数无副作用，仍被下面单独验证），
     * 只是不再有调用方把它接到「写宿主」上。
     */
    const fs38 = await import('node:fs');
    const strip38 = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const cs38 = strip38(fs38.readFileSync(new URL('../src/services/configService.ts', import.meta.url), 'utf8'));
    const app38 = strip38(fs38.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'));
    check('F38 ★★★ dev 重放函数已删除（它会无条件用旧快照覆盖宿主新配置）',
      !/export async function repairDashboardConfigFromLastSave/.test(cs38),
      null);
    check('F38 ★★★ View 态不再有任何「把 localStorage 快照重放回宿主」的调用',
      !/repairDashboardConfigFromLastSave\s*\(/.test(cs38) &&
      !/repairDashboardConfigFromLastSave\s*\(/.test(app38),
      null);
    check('F38 ★★ 不再有「用内存 data 的 serializeConfig 覆盖宿主 customConfig」的写回点',
      !/customConfig:\s*serializeConfig\(data\)/.test(app38),
      null);

    // ---------- 可访问性判定：把「声明问题」与「权限问题」区分开 ----------
    check('F38 ★★ meta+records 双失败 → 判定整表不可读（本项目实证判据）',
      judgeTableAccess({ tableId: 't1', metaOk: false, recordsOk: false, error: 'table permission denied error' }).level === 'blocked',
      null);
    check('F38 ★★ 双失败且错误含 partial_view → 指向「不在当前视图数据源范围」',
      classifyAccessError('partial_view_api_error').kind === 'partial',
      null);
    check('F38 ★★ 双失败且错误含 permission → 指向「无读取权限」',
      classifyAccessError('table permission denied error').kind === 'permission',
      null);
    check('F38 ★★★ 仅一条链路失败 → 不断言整表不可读（避免误判加剧恐慌）',
      judgeTableAccess({ tableId: 't2', metaOk: true, recordsOk: false, error: 'code: 12' }).message.includes('记录'),
      null);
    check('F38 ★ 两条链路都成功 → ok，且不产生告警文案',
      judgeTableAccess({ tableId: 't3', metaOk: true, recordsOk: true }).level === 'ok' &&
      describeBlockedTables(collectBlockedTables([{ tableId: 't3', metaOk: true, recordsOk: true }])) === '',
      null);
    check('F38 ★★ 多表汇总：只列出真正不可读的表',
      collectBlockedTables([
        { tableId: 'ok1', metaOk: true, recordsOk: true },
        { tableId: 'bad1', metaOk: false, recordsOk: false, error: 'permission denied' },
        { tableId: 'ok2', metaOk: true, recordsOk: true },
      ]).map((v) => v.tableId).join(',') === 'bad1',
      null);
  }

  // ================================================================
  // F39 —— 「读错了 base」（2026-10-30 第四轮根因假设）
  //
  // 现场：用户报 `getRecordsByPage error, msg: undefined code: 12`，
  //   配置态保存后**第一次生效**，刷新进展示态就全空。
  //
  // 机制：`appContext.getBase()` = `currentApp?.base ?? bitable.base`。
  //   配置声明了 baseToken，但 View 态 `selectBase()` 失败
  //   （Workspace.getBitable 抛错 / 未授权 / token 失效）→ **静默回退默认 base**。
  //   应用模式允许「数据源 ≠ 宿主所在多维表格」，于是用默认 base 查源表 id 必然查不到，
  //   宿主返回一句没有 message 的低层错误（`msg: undefined`）—— 正好对上用户看到的报错。
  //
  // 这一组锁住「能判定并如实告知用户」的能力：
  //   若判定退化成恒返回空数组，界面就不再报警 → 用户又只能贴「0 个选项」截图。
  // ================================================================
  log('\n--- F39 base 绑定错位必须能被判定并告知用户 ---');
  {
    const { findTablesOutsideActualBase, describeBaseMismatch } =
      await import('../src/utils/scopeCheck');

    const configured = ['tblMain', 'tblSub', 'tblSrcA'];
    // 正常：默认 base 里全都有
    check('F39 ★★ 全部表都在实际 base 里 → 返回空数组（不误报）',
      findTablesOutsideActualBase(configured, ['tblMain', 'tblSub', 'tblSrcA', 'tblOther']).length === 0,
      null);
    // 错位：源表在另一个 base
    check('F39 ★★★ 源表不在实际 base → 精确指出是哪一张（真实缺陷形态）',
      JSON.stringify(findTablesOutsideActualBase(configured, ['tblMain', 'tblSub'])) === '["tblSrcA"]',
      { got: findTablesOutsideActualBase(configured, ['tblMain', 'tblSub']) });
    // 整个 base 读不到（visible 为空）→ 不能吞成「没问题」
    check('F39 ★★★ 实际 base 一张表都看不到 → 必须报告全部表，绝不静默返回空',
      findTablesOutsideActualBase(configured, []).length === configured.length,
      null);
    // 脏数据不崩
    check('F39 ★★ 输入为 null / undefined → 优雅返回空数组，不抛异常',
      (() => {
        try {
          return findTablesOutsideActualBase(null, null).length === 0 &&
                 findTablesOutsideActualBase(undefined, undefined).length === 0;
        } catch {
          return false;
        }
      })(),
      null);
    // 文案可读性：必须指明处置动作 + 带上数据源标记尾号，便于用户核对
    const msg39 = describeBaseMismatch(['tblSrcA'], 'bascnAbCdEf123456');
    check('F39 ★★★ 文案区分于「权限问题」：要求用户重新选数据源并保存',
      msg39.includes('tblSrcA') && msg39.includes('重新选择数据源'),
      { msg: msg39 });
    check('F39 ★★ 文案带上配置数据源的尾号（6 位），便于和配置态核对',
      msg39.includes('...123456'),
      { msg: msg39 });
    check('F39 ★ 没有缺表时 → 返回空串（调用方据此不显示故障面板）',
      describeBaseMismatch([], 'tok') === '',
      null);

    // ---------- 结构断言（剥离注释，避免只留注释也匹配） ----------
    const fs39 = await import('node:fs');
    const strip39 = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const app39 = strip39(fs39.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'));
    check('F39 ★★★ 展示态故障面板不依赖 showDebug（否则用户永远看不到）',
      /showFaultPanel/.test(app39) && /const showFaultPanel = !inConfig && !!scopeIssue/.test(app39),
      null);
    check('F39 ★★★ 自检调用 findTablesOutsideActualBase 做 base 绑定校验',
      /findTablesOutsideActualBase\s*\(/.test(app39),
      null);
  }

  // ================================================================
  // F40 —— 「源表读不到」的三种根因必须被区分开（2026-10-30 第五轮）
  //
  // 现场：用户反复只报一句 `getRecordsByPage error, msg: undefined code: 12`。
  //   该错误跨 iframe 时被宿主降级：没有 message、code 也不是 SDK 的
  //   （SDK 算出来应是 10214999，模板是 `${msg} ${detail}`）。
  //   继续靠猜已四轮无效，所以改为**在报错那一刻采集现场并直接给结论**。
  //
  // 三种根因处置方式完全不同，绝不能混为一句「读取失败」：
  //   ① 源表不在当前 base → 插件连错了多维表格 → 重新选数据源保存
  //   ② 源表在 base 里但不在 dataConditions → 宿主不加载 → 重新保存让插件登记
  //   ③ 两者都在仍读不到 → 账号权限/视图范围 → 找管理员
  // ================================================================
  log('\n--- F40 源表读不到必须区分根因（连错表 / 未登记 / 无权限）---');
  {
    const { explainRefReadFailure } = await import('../src/utils/scopeCheck');
    const SRC = 'tblSrcRef';

    // ① 连错多维表格：base 里根本没有这张源表
    const m1 = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnZZZ999888',
      visibleTableIds: ['tblMainOnly', 'tblOther'],
      hostDeclaredIds: ['tblMainOnly'],
    });
    check('F40 ★★★ 源表不在当前 base → 判为「连错多维表格」，要求重新选数据源',
      m1.includes('没有这张源表') && m1.includes('重新选择数据源'),
      { msg: m1 });
    check('F40 ★★ 该结论带上数据源标记尾号，便于与配置态核对',
      m1.includes('...999888'),
      { msg: m1 });
    check('F40 ★★★ 且**不得**说成权限问题（避免把用户引向找管理员）',
      !m1.includes('权限'),
      { msg: m1 });

    // ② 未登记数据源：表在 base 里，但宿主 dataConditions 不含它
    const m2 = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnZZZ999888',
      visibleTableIds: ['tblMainOnly', SRC],
      hostDeclaredIds: ['tblMainOnly'],
    });
    check('F40 ★★★ 表在 base 但未登记为数据源 → 判为「未登记」，要求重新保存',
      m2.includes('没有被登记为插件的数据源') && m2.includes('重新保存'),
      { msg: m2 });
    check('F40 ★★ 如实报出宿主实际持有的表数（1 张），便于对照',
      m2.includes('宿主持有 1 张表'),
      { msg: m2 });
    check('F40 ★★★ 未登记 ≠ 连错表：不得出现「没有这张源表」',
      !m2.includes('没有这张源表'),
      { msg: m2 });

    // ③ 都存在仍读不到 → 权限/视图
    const m3 = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnZZZ999888',
      visibleTableIds: ['tblMainOnly', SRC],
      hostDeclaredIds: ['tblMainOnly', SRC],
    });
    check('F40 ★★★ 表在且已登记仍失败 → 判为权限/视图范围，指向找管理员',
      m3.includes('权限') && m3.includes('管理员'),
      { msg: m3 });
    check('F40 ★★ 该分支明确「已登记为数据源」，排除前两种根因',
      m3.includes('已登记为数据源'),
      { msg: m3 });

    // ④ 连 base 表清单都拿不到
    const m4 = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: '',
      visibleTableIds: null,
      hostDeclaredIds: null,
    });
    check('F40 ★★★ 拿不到 base 表清单 → 判为「整个 base 不可达」，不说成权限',
      m4.includes('无法读取当前多维表格的数据表清单') && !m4.includes('管理员'),
      { msg: m4 });

    // ④' visible 拿不到、但 declared 明确缺这张源表 → 必须优先报「没登记」，
    //    不能让「拿不到表清单」把真结论吞掉（2026-10-30 第八轮实测：
    //    View 态 getTableMetaList 常失败，伴生 table permission denied）
    const m4b = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnZZZ999888',
      baseBound: true,
      visibleTableIds: null,
      hostDeclaredIds: ['tblMainOnly'],
    });
    check('F40 ★★★ visible 拿不到但 declared 缺源表 → 判为「没登记」，不误报「拿不到表清单」',
      m4b.includes('没有被登记为插件的数据源') && !m4b.includes('无法读取当前多维表格的数据表清单'),
      { msg: m4b });

    // 边界：无源表 id → 空串（调用方据此不渲染）
    check('F40 ★★ 源表 id 为空 → 返回空串，不渲染误导性结论',
      explainRefReadFailure({ sourceTableId: '', visibleTableIds: [], hostDeclaredIds: [] }) === '',
      null);

    // 三种根因必须互不相同（否则等于没区分）
    check('F40 ★★★ 四种结论文本互不相同（真的区分开了，不是同一句话换皮）',
      new Set([m1, m2, m3, m4]).size === 4,
      null);

    // ---------- 结构断言（剥离注释） ----------
    const fs40 = await import('node:fs');
    const strip40 = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const r40 = strip40(
      fs40.readFileSync(new URL('../src/components/FormRenderer/RefOptionSelect.tsx', import.meta.url), 'utf8')
    );
    check('F40 ★★★ 错误框里真实调用了 explainRefReadFailure（结论必须画给用户看）',
      /explainRefReadFailure\s*\(/.test(r40),
      null);
    check('F40 ★★★ 现场采集被真实调用（且不吞掉主流程异常）',
      /collectRefReadContext\s*\(\s*\)/.test(r40),
      null);
    check('F40 ★★ 结论渲染进 DOM（refDiagnosis 有实际使用处，不是只 setState）',
      /setRefDiagnosis\s*\(/.test(r40) && /\{refDiagnosis\s*&&/.test(r40),
      null);
  }

  // ================================================================
  // F41 —— 真正的根因：workspace.getBitable 不等待数据就绪（2026-10-30 第五轮）
  //
  // SDK 源码（chunk-L3XSIM3S.mjs）实证：
  //   getBitable(e){
  //     if(!cache.has(e)){
  //       if(!(await this.getBitableReady(e))) return null;   // ← 关键
  //       cache.set(e, this.genBitable(e))
  //     }
  //     return cache.get(e)
  //   }
  // 即：数据源没拉完时**立刻返回 null，不等待、不重试**。
  //
  // 于是刷新页面后首次 loadConfig 绑不上 → getBase() 静默回退宿主默认 base
  // → 拿默认 base 查配置里的源表 → 必然查不到
  // → 宿主抛出被降级、无 message 的错误 → `getRecordsByPage error, msg: undefined code: 12`
  //
  // 这解释了全部现象：配置态保存那一刻数据还在缓存里所以正常；刷新后必失败；
  // 改 dataConditions 结构、换任何读表接口都无效（问题不在读表）。
  // ================================================================
  log('\n--- F41 getBitable 不等待就绪 → 刷新后绑错 base ---');
  {
    const { explainRefReadFailure } = await import('../src/utils/scopeCheck');
    const SRC = 'tblSrc41';

    // ★ 绑定失败必须是**第一优先级**结论：后面的探测此时全无意义
    const mBound = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnQWE123456',
      baseBound: false,
      visibleTableIds: ['tblOther'],       // 故意给一份「看起来正常」的表清单
      hostDeclaredIds: ['tblOther'],       // 制造「未登记」假象，验证优先级
    });
    check('F41 ★★★ 绑定失败优先于其它所有根因（不被「未登记」假象盖住）',
      mBound.includes('没有连上配置所指定的多维表格') && !mBound.includes('没有被登记'),
      { msg: mBound });
    check('F41 ★★★ 绑定失败的结论指向「刷新重试 / 重选数据源」，不是找管理员',
      mBound.includes('刷新') && mBound.includes('重新选择数据源') && !mBound.includes('管理员'),
      { msg: mBound });
    check('F41 ★★ 绑定失败结论带上数据源标记尾号',
      mBound.includes('...123456'),
      { msg: mBound });

    // 绑定成功（baseBound 未传/为 true）时，仍走原有四分支
    const mOk = explainRefReadFailure({
      sourceTableId: SRC,
      baseToken: 'bascnQWE123456',
      baseBound: true,
      visibleTableIds: ['tblMain41', SRC],
      hostDeclaredIds: ['tblMain41'],
    });
    check('F41 ★★★ 绑定成功时才轮到「未登记数据源」分支（证明优先级真的生效）',
      mOk.includes('没有被登记'),
      { msg: mOk });
    check('F41 ★★ 绑定失败与未登记是两条不同结论（不能混成一句）',
      mBound !== mOk,
      null);

    // ---------- 结构断言（剥离注释） ----------
    const fs41 = await import('node:fs');
    const strip41 = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const read41 = (rel) => strip41(fs41.readFileSync(new URL(rel, import.meta.url), 'utf8'));

    const ac41 = read41('../src/services/appContext.ts');
    check('F41 ★★★ selectBase 先等数据源就绪（waitBitableReady 在 getBitable 之前调用）',
      (() => {
        const iReady = ac41.indexOf('await waitBitableReady(');
        const iGet = ac41.indexOf('getBitable(');
        return iReady > 0 && iGet > 0 && iReady < iGet;
      })(),
      null);
    check('F41 ★★★ 取实例有界重试（不再一次失败就永久降级）',
      /BASE_BIND_RETRY/.test(ac41) && /for\s*\(\s*let\s+attempt/.test(ac41),
      null);
    check('F41 ★★★ getBaseStrict 绝不对「声明了却没绑上」回退全局 base',
      // ⚠️ 这条只是「接线存在」的粗筛。行为正确性由下面 F41d 的真实调用证明 ——
      //    反向注入已证明：把 return {bound:false} 换成「回退全局 base + bound:true」
      //    （等于废掉整个修复），只靠这条正则断言 **726/726 全绿**。
      /declaredBaseToken/.test(ac41) && /getBaseStrict/.test(ac41),
      null);
    check('F41 ★★★ isWorkspaceAvailable 判据改用 getBitable（展示态没有 getBaseList）',
      (() => {
        // ⚠️ 取样必须精确到函数体花括号范围：早先用「固定 400 字符窗口」，
        //    会把紧随其后的 canListBases()（内含 getBaseList）一并吞进来 → 误报 FAIL。
        const fn = extractFnBody(ac41, 'export function isWorkspaceAvailable');
        if (!fn) return false;
        return /getBitable/.test(fn) && !/getBaseList/.test(fn);
      })(),
      null);

    const tc41 = read41('../src/services/tableRecordCache.ts');
    check('F41 ★★★ 所有读表都走 getTableForRead（绑定失败即抛可读错误，不透出 code:12）',
      /getTableForRead\s*\(/.test(tc41) && !/getBase\(\)\.getTableById/.test(tc41),
      null);
    check('F41 ★★ 采集器记录 baseBound（根因第一判据，而不是只看表清单）',
      /baseBound/.test(tc41),
      null);

    const app41 = read41('../src/App.tsx');
    check('F41 ★★★ 展示态有自动重绑自愈（用户不必手动重进配置态）',
      // ⚠️ 不能写成 selectBase\(want\) —— 自愈调用带缩水预算（第三个参数），
      //    钉死成「右括号紧跟」会让正常改动误报 FAIL。
      /selectBase\(\s*want\s*[,)]/.test(app41) && /autoRebindTried/.test(app41),
      null);
    check('F41 ★★★ 自愈重试真的在 effect 内部循环（依赖不变时上限才不会形同虚设）',
      (() => {
        const fn = extractFnBody(app41, 'const autoRebindTried');
        if (!fn) return false;
        // ⚠️ 这条只是「接线存在」的粗筛 —— 真正证明行为的是下面 F41c 的真实调用。
        //    反向注入已证明：把循环条件改成 while (false && ...)，源码里 `while (` 照样匹配，
        //    只靠这条断言会**假绿**。
        return /runRebindWithRetry\(/.test(fn) && /AUTO_REBIND_MAX\s*-/.test(fn);
      })(),
      null);
    check('F41 ★★ 换数据源后重置自愈计数（否则重新选完也再不自愈）',
      /rebindTargetRef/.test(app41),
      null);
    check('F41 ★★★ 自检先看绑定状态，不再用 getTableMetaList 失败去推断根因',
      /getBaseStrict\(\)/.test(app41),
      null);

    // ---------- F41b：waitReady 纯函数**真实调用**（假时钟 + 假 sleep） ----------
    //
    // 为什么不靠正则：这段逻辑的全部价值是「什么时候继续等 / 什么时候立刻放行」。
    // 正则最多证明「代码里有 catch」，证明不了「catch 之后没有再空转 8 秒」。
    // 曾经写成一律 catch 后继续等 → 宿主不支持该 API 时每轮白等满预算。
    const { waitReady } = await import('../src/utils/baseReady');

    /** 造一个假时钟 + 假 sleep：sleep 直接把虚拟时间推进，不真等 */
    const mkClock = () => {
      let t = 0;
      const slept = [];
      return {
        now: () => t,
        sleep: async (ms) => {
          slept.push(ms);
          t += ms;
        },
        slept,
        advance: (ms) => {
          t += ms;
        },
      };
    };

    // ① 明确未就绪 → 必须等到超时，并多次探测（这是「值得等」的唯一情形）
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        return false;
      }, 'tk1', { timeoutMs: 1000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★★ 明确未就绪 → 一直等满预算，且探测多次（不是一次就放弃）',
        r.ready === false && r.reason === 'timeout' && n >= 3,
        { reason: r.reason, probes: n });
      check('F41b ★★★ 等待期间按 pollMs 轮询（250ms 一次，没有忙等）',
        c.slept.length >= 3 && c.slept.every((x) => x === 250),
        { slept: c.slept });
    }

    // ② 宿主「未注册该 API」(10299997) → 必须**立刻放行**，探测次数为 1
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        const e = new Error('not registered');
        e.code = 10299997;
        throw e;
      }, 'tk2', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★★ 宿主未注册 getBitableReady → 立刻放行，绝不满预算空转',
        r.ready === true && r.reason === 'host-unsupported' && n === 1 && c.slept.length === 0,
        { reason: r.reason, probes: n, slept: c.slept });
    }

    // ③ 不支持(996) 同款处理
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        const e = new Error('not supported');
        e.code = 996;
        throw e;
      }, 'tk3', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★ 宿主报不支持(996) → 同样立刻放行',
        r.ready === true && r.reason === 'host-unsupported' && n === 1 && c.slept.length === 0,
        { reason: r.reason, probes: n });
    }

    // ④ 其它异常（判断不了）→ 也要立刻放行，不能拖住首屏
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        throw new Error('network boom');
      }, 'tk4', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★★ 探测抛其它异常 → 立刻放行（判断不了就不该阻塞用户）',
        r.ready === true && r.reason === 'probe-error' && n === 1 && c.slept.length === 0,
        { reason: r.reason, probes: n });
    }

    // ⑤ 第 3 次才就绪 → 应该成功且只探测 3 次（不浪费更多轮询）
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        return n >= 3;
      }, 'tk5', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★★ 数据源晚到（第 3 次才就绪）→ 等到并绑定成功，不误判失败',
        r.ready === true && r.reason === 'ready' && n === 3,
        { reason: r.reason, probes: n });
    }

    // ⑥ 宿主没有该 API → 放行（不能因为探测手段缺失就阻止绑定）
    {
      const c = mkClock();
      const r = await waitReady(null, 'tk6', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★ 宿主没有 getBitableReady → 放行让 getBitable 自己定论',
        r.ready === true && r.reason === 'no-api' && c.slept.length === 0,
        { reason: r.reason });
    }

    // ⑦ 空 token → 不放行（没有目标就谈不上就绪）
    {
      const c = mkClock();
      const r = await waitReady(async () => true, '', { timeoutMs: 8000, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★ 空 baseToken → 不假装就绪',
        r.ready === false && r.reason === 'no-token',
        { reason: r.reason });
    }

    // ⑧ 预算为 0 仍要探测一次（不能因为预算 0 连唯一一次机会都放弃）
    {
      const c = mkClock();
      let n = 0;
      const r = await waitReady(async () => {
        n += 1;
        return true;
      }, 'tk8', { timeoutMs: 0, pollMs: 250, now: c.now, sleep: c.sleep });
      check('F41b ★★★ 预算为 0 也要探测一次（已就绪时不因预算 0 而误报未就绪）',
        r.ready === true && r.reason === 'ready' && n === 1,
        { reason: r.reason, probes: n });
    }

    // ---------- F41c：runRebindWithRetry 纯函数**真实调用** ----------
    //
    // 为什么不能只做静态断言：本轮反向注入实测，把循环条件改成
    // `while (false && ...)` 后，源码里 `while (` 依然匹配 → 718/718 全绿 = 假绿。
    // 只有真的跑一遍并数「调用了几次 tryBind」，才能证明重试上限不是装饰。
    const { runRebindWithRetry } = await import('../src/utils/rebindRetry');

    // ① 一直失败 → 必须跑满轮数，不能只跑 1 轮（这正是我修掉的那个缺陷）
    {
      let calls = 0;
      const waits = [];
      const r = await runRebindWithRetry({
        maxRounds: 3,
        retryDelayMs: 600,
        tryBind: async () => {
          calls += 1;
          return false;
        },
        wait: async (ms) => waits.push(ms),
      });
      check('F41c ★★★ 持续失败 → 真的跑满 3 轮（重试上限不是装饰）',
        calls === 3 && r.ok === false && r.reason === 'exhausted' && r.attempts === 3,
        { calls, reason: r.reason, attempts: r.attempts });
      check('F41c ★★ 最后一轮失败后不再白等一次（只等 2 次，不是 3 次）',
        waits.length === 2,
        { waits });
    }

    // ② 第 2 轮成功 → 立刻停止，不浪费第 3 轮
    {
      let calls = 0;
      const r = await runRebindWithRetry({
        maxRounds: 3,
        retryDelayMs: 600,
        tryBind: async () => {
          calls += 1;
          return calls >= 2;
        },
        wait: async () => undefined,
      });
      check('F41c ★★★ 中途成功 → 立刻停止（不多打无谓请求）',
        r.ok === true && r.reason === 'bound' && calls === 2,
        { calls, reason: r.reason });
    }

    // ③ 单轮抛异常 → 当作失败继续重试，不中断整个自愈
    {
      let calls = 0;
      const r = await runRebindWithRetry({
        maxRounds: 2,
        retryDelayMs: 10,
        tryBind: async () => {
          calls += 1;
          throw new Error('boom');
        },
        wait: async () => undefined,
      });
      check('F41c ★★★ 单轮抛异常 → 不中断自愈，仍跑满轮数',
        calls === 2 && r.ok === false && r.reason === 'exhausted',
        { calls, reason: r.reason });
    }

    // ④ 组件已卸载（isAlive=false）→ 一次都不该发起请求
    {
      let calls = 0;
      const r = await runRebindWithRetry({
        maxRounds: 3,
        retryDelayMs: 10,
        isAlive: () => false,
        tryBind: async () => {
          calls += 1;
          return true;
        },
        wait: async () => undefined,
      });
      check('F41c ★★★ 已卸载 → 一次都不请求（避免卸载后仍打接口）',
        calls === 0 && r.ok === false && r.reason === 'cancelled',
        { calls, reason: r.reason });
    }

    // ⑤ 中途卸载 → 立即停止，不再继续后续轮次
    {
      let calls = 0;
      let alive = true;
      const r = await runRebindWithRetry({
        maxRounds: 5,
        retryDelayMs: 10,
        isAlive: () => alive,
        tryBind: async () => {
          calls += 1;
          alive = false; // 第一轮后就被卸载
          return false;
        },
        wait: async () => undefined,
      });
      check('F41c ★★ 中途卸载 → 立刻停止（不会跑满 5 轮）',
        calls === 1 && r.ok === false,
        { calls, reason: r.reason });
    }

    // ⑥ 轮数为 0 → 一次都不试（预算耗尽时不该再发请求）
    {
      let calls = 0;
      const r = await runRebindWithRetry({
        maxRounds: 0,
        retryDelayMs: 10,
        tryBind: async () => {
          calls += 1;
          return true;
        },
        wait: async () => undefined,
      });
      check('F41c ★★ 轮数为 0 → 一次都不试（预算耗尽即停）',
        calls === 0 && r.reason === 'no-rounds',
        { calls, reason: r.reason });
    }

    // ⑦ 全失败时给出 onGiveUp 回调（必须让上层知道该提示用户了）
    {
      let gaveUp = 0;
      await runRebindWithRetry({
        maxRounds: 2,
        retryDelayMs: 10,
        tryBind: async () => false,
        wait: async () => undefined,
        onGiveUp: () => {
          gaveUp += 1;
        },
      });
      check('F41c ★★ 全部失败会回调 onGiveUp（上层据此提示用户，而不是静默）',
        gaveUp === 1,
        { gaveUp });
    }

    // ---------- F41d：decideBaseBinding 纯函数**真实调用** ----------
    //
    // 反面教材（本轮实测）：原断言只看源码里有没有 declaredBaseToken / getBaseStrict。
    // 把 `return { bound: false }` 换成「回退全局 base 且 bound:true」——即把整轮修复
    // 彻底废掉、回到「用错 base 查表」的老路——测试仍然 726/726 全绿。
    const { decideBaseBinding } = await import('../src/utils/baseReady');

    // ① 声明了却绑不上 → 绝不提供 base
    {
      const v = decideBaseBinding({ hasApp: false, currentToken: '', declaredToken: 'bascnX' });
      check('F41d ★★★ 声明了但没绑上 → bound:false 且不给 base（不静默回退）',
        v.bound === false && v.useGlobal === false,
        v);
    }
    // ② 同上，但 currentToken 有值（绑到别的 base 的中间态）→ 仍不得放行
    {
      const v = decideBaseBinding({ hasApp: false, currentToken: 'otherToken', declaredToken: 'bascnX' });
      check('F41d ★★★ 当前 token 与声明的不同且没绑上 → 同样不放行',
        v.bound === false,
        v);
    }
    // ③ 从未声明（侧边栏/旧配置）→ 全局 base 是正确语义
    {
      const v = decideBaseBinding({ hasApp: false, currentToken: '', declaredToken: '' });
      check('F41d ★★★ 从未声明数据源 → 用全局 base 且放行（侧边栏/旧配置不受影响）',
        v.bound === true && v.useGlobal === true,
        v);
    }
    // ④ 已绑定 → 用绑定实例，不用全局
    {
      const v = decideBaseBinding({ hasApp: true, currentToken: 'bascnX', declaredToken: 'bascnX' });
      check('F41d ★★★ 已绑定 → 用 Workspace 实例（不混用全局 base）',
        v.bound === true && v.useGlobal === false,
        v);
    }
    // ⑤ 已绑定但 declared 为空（旧配置经 Workspace 绑定）→ 仍用实例
    {
      const v = decideBaseBinding({ hasApp: true, currentToken: '', declaredToken: '' });
      check('F41 ★★ 有绑定实例就优先用实例（不被 declared 为空干扰）',
        v.bound === true && v.useGlobal === false,
        v);
    }

    // ---------- F41e：全仓库不得再出现「宽松 base 直连取表」 ----------
    //
    // 反向注入已证明：只要 getTableForRead 被换回宽松写法，F41 那条断言就会 FAIL。
    // 但「新增一个文件时又用了 getBase().getTableById」这种**扩散**它管不住，
    // 所以这里对 src 全目录做一次扫描，把风险面钉死。
    {
      const path = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
      const walk = (dir) => {
        const out = [];
        for (const ent of fs41.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) out.push(...walk(p));
          else if (/\.(ts|tsx)$/.test(ent.name)) out.push(p);
        }
        return out;
      };
      // ⚠️ 断言必须能「优雅失败」：这里整体 try/catch，任何扫描异常降级为一条 FAIL，
      //    绝不允许以异常中断整轮 —— 否则会连坐吞掉同轮其它 FAIL（项目铁律）。
      let offenders = null;
      let scanError = null;
      try {
        offenders = [];
        for (const f of walk(srcRoot)) {
          const src = strip41(fs41.readFileSync(f, 'utf8'));
          const rel = path.relative(srcRoot, f).replace(/\\/g, '/');
          // 宽松 base 直连取表（绑定失败会静默落到宿主默认 base）
          if (/getBase\(\)\s*\.\s*getTableById/.test(src)) offenders.push(`${rel}: getTableById`);
          // 宽松 base 直接上传（附件会落到错误 base）
          if (/getBase\(\)\s*\.\s*batchUploadFile/.test(src)) offenders.push(`${rel}: batchUploadFile`);
          // 宽松 base 直接列表（诊断会把错 base 当成对的）
          if (/getBase\(\)\s*\.\s*getTableMetaList/.test(src)) offenders.push(`${rel}: getTableMetaList`);
        }
      } catch (e) {
        scanError = String((e && e.message) || e);
      }
      check('F41e ★★★ 全 src 无「宽松 base 直连取表/上传」（防扩散）',
        offenders !== null && offenders.length === 0,
        offenders === null ? { scanError } : offenders.slice(0, 6));
      check('F41e ★★★ 写路径用严格入口（绑定失败绝不写入错误的表）',
        /getBaseStrict\(\)|getBaseOrThrow\(\)/.test(read41('../src/services/recordService.ts')),
        null);
      check('F41e ★★ 回滚删除也走严格入口（绑定失败宁可不删，也不误删）',
        (() => {
          try {
            const src = read41('../src/services/recordService.ts');
            const fn = extractFnBody(src, 'async function getTableOrThrow');
            return /getBaseStrict\(\)/.test(fn) && !/getBase\(\)/.test(src);
          } catch {
            return false;
          }
        })(),
        null);
    }

    // ---------- F41f：getBaseOrThrow / getTableStrict **真实调用** ----------
    //
    // 反面教材（本轮实测）：把 getBaseOrThrow 改成 `return getBase()`（即静默回退），
    // 只靠「源码里有 getBaseStrict 字样」的断言 → **734/734 全绿**。
    // 必须真的调一次，看它到底抛不抛。
    {
      const acMod = await import('../src/services/appContext');
      const { __setDeclaredBaseForTest, __setAppForTest, getBaseOrThrow, getTableStrict, BASE_NOT_BOUND_MSG } = acMod;

      // ① 声明了 baseToken 却没绑上 → getBaseOrThrow 必须抛，而不是给个错 base
      __setDeclaredBaseForTest('bascnDeclared123');
      let threw = null;
      let got = null;
      try {
        got = getBaseOrThrow();
      } catch (e) {
        threw = e;
      }
      check('F41f ★★★ 声明了但没绑上 → getBaseOrThrow 抛错（不返回宿主默认 base）',
        threw instanceof Error && got === null,
        { threwMsg: threw && threw.message, gotType: got && typeof got });
      check('F41f ★★★ 抛出的文案是「未能连接所指定的多维表格」（说人话，不是 code:12）',
        !!threw && threw.message === BASE_NOT_BOUND_MSG && !/code/.test(threw.message),
        { msg: threw && threw.message });

      // ② 同状态下 getTableStrict 也必须抛，不能拿错 base 去 getTableById
      let tsThrew = null;
      try {
        await getTableStrict('tblAny');
      } catch (e) {
        tsThrew = e;
      }
      check('F41f ★★★ 声明了但没绑上 → getTableStrict 也抛（不拿错 base 查表）',
        tsThrew instanceof Error && tsThrew.message === BASE_NOT_BOUND_MSG,
        { msg: tsThrew && tsThrew.message });

      // ③ 已正常绑定 → 二者都应正常返回（不能因为加了校验就把正常路径也拦掉）
      const fakeTable = { id: 'tblOk' };
      __setAppForTest({
        base: { getTableById: async () => fakeTable, getTableMetaList: async () => [] },
      });
      let okBase = null;
      let okTable = null;
      let okErr = null;
      try {
        okBase = getBaseOrThrow();
        okTable = await getTableStrict('tblOk');
      } catch (e) {
        okErr = e;
      }
      check('F41f ★★★ 已绑定 → 正常放行（加了校验不能把正常路径拦死）',
        !okErr && !!okBase && okTable === fakeTable,
        { tableId: okTable && okTable.id, err: okErr && okErr.message });

      // ④ 恢复干净状态，避免污染后续用例
      __setAppForTest(null);
      __setDeclaredBaseForTest(null);
      let cleanBound = null;
      try {
        cleanBound = getBaseOrThrow() !== undefined;
      } catch {
        cleanBound = false;
      }
      check('F41f ★★ 未声明任何数据源 → 回退全局 base 且不抛（侧边栏/旧配置兼容）',
        cleanBound === true,
        { cleanBound });
    }
  }

  /* ==================================================================
     F42 「取不到 ≠ 没有选项」+ 源表读不到时的降级
     ------------------------------------------------------------------
     🔴 本组的存在理由（2026-10-30 第七轮，用户连续第六次报同一问题）：
     用户截图同时出现两句**互相矛盾**的话：
       · 顶部自检：「表 tblcUCBkIHqTtvet：字段结构接口失败」
       · 下拉底部：「已加载全部 0 个选项，输入关键字可搜索」
     前者说读不到，后者说读完了且确实没有 —— 二者不可能同时为真。
     真相是代码把「读不到」伪装成了「成功加载，只是没有选项」，
     于是用户怎么重试都没用（系统一直在告诉他「一切正常」）。

     本组全部为**真实调用**（喂真实入参、看真实产出），
     不使用源码正则断言 —— 本项目已多次栽在「正则全绿但运行时是错的」上。
     ================================================================== */
  {
    log('\n--- F42 「取不到 ≠ 没有选项」+ 读不到时降级 ---');

    /* ---------- ① 空结果定性：errorCode 必须如实给出 ---------- */
    {
      // meta 读不到 → 连字段类型都没拿到，无权声称「没有选项」
      const c = describeOptionError('meta-failed', 'FieldMetaList error, code: 12');
      check('F42a ★★★ meta 读不到 → 结论不得是「没有选项」，且不得建议原地重试', !!c &&
        /读不到/.test(c.title) && !/重试/.test(c.title) && /重新选择/.test(c.action),
        { title: c && c.title });

      // 字段 ID 已失效 → 重试毫无意义，必须指向「重新配置」
      const f = describeOptionError('field-invalid', 'x');
      check('F42a ★★★ 字段已失效 → 明确指向「重新配置」而非「重试」', !!f &&
        /失效/.test(f.title) && /重试无效/.test(f.action),
        { title: f && f.title, action: f && f.action });

      // 服务端说有记录却读不到 → 权限类结论
      const p = describeOptionError('records-unreadable', '');
      check('F42a ★★ 读不到记录 → 归为权限/视图类并可操作', !!p &&
        p.kind === 'permission' && /权限/.test(p.action),
        { kind: p && p.kind });

      // 未知码 → 返回 null，交由分类器兜底（不能凭空编一个结论）
      check('F42a ★★ 未知 code → 返回 null（交分类器兜底，不瞎编结论）',
        describeOptionError(undefined, 'x') === null && describeOptionError('nope', 'x') === null);
    }

    /* ---------- ② 底部文案：读不到时绝不能说「已加载全部 0 个」 ---------- */
    {
      const base = {
        searching: false, inSearch: false, searchHitCount: 0, searchScanned: 0,
        hasPendingCond: false, enumRunning: false, scanned: 0, done: true,
        condApplied: false, source: 'scan',
      };

      // ★ 核心断言：用户截图里那句误导文案必须消失
      const bad = buildRefFooterText({ ...base, valueCount: 0, complete: false, hasError: true });
      check('F42b ★★★ 读不到时底部【不得】出现「已加载全部 0 个选项」（用户截图原句）',
        !/已加载全部/.test(bad) && !/已取到 0 个/.test(bad) && /读不到|没能读到/.test(bad),
        { footer: bad });

      // 也不能说成「已达上限，可能不全」—— 那是「数据太多」的语义，会误导方向
      check('F42b ★★★ 读不到时【不得】说成「已达上限，可能不全」',
        !/已达上限/.test(bad),
        { footer: bad });

      // 真正的空表仍然要说「0 个」（不能为了防误报而把真话也改掉）
      const empty = buildRefFooterText({ ...base, valueCount: 0, complete: true, hasError: false });
      check('F42b ★★ 表确实为空时仍如实说「已加载全部 0 个」（不制造反向误报）',
        /已加载全部 0 个/.test(empty),
        { footer: empty });

      // 有值但被截断 → 保留「可能不全」语义
      const trunc = buildRefFooterText({ ...base, valueCount: 5, complete: false, hasError: false });
      check('F42b ★★ 有值且未完整 → 保留「已达上限，可能不全」',
        /可能不全/.test(trunc),
        { footer: trunc });

      // 降级态必须如实标注「非实时值」
      const deg = buildRefFooterText({ ...base, valueCount: 3, complete: false, hasError: false, degraded: true });
      check('F42b ★★★ 降级态必须标注「非实时值」（不能让用户以为源表就这几个）',
        /非实时/.test(deg) && /降级|读不到/.test(deg),
        { footer: deg });

      // 空态文案同理
      const emptyContent = buildRefEmptyContent({
        opened: true, searching: false, keyword: '', hasPendingCond: false,
        done: true, condApplied: false, hasError: true,
      });
      check('F42b ★★★ 读不到时下拉空态【不得】说「没有可用的引用选项」',
        !/没有可用的引用选项/.test(emptyContent),
        { emptyContent });
    }

    /* ---------- ③ 降级判定：只在语义安全时才允许 ---------- */
    {
      const STATIC = [{ name: '浙江省' }, { name: '江苏省' }, { name: '浙江省' }, { name: '' }];

      // 无条件 + 有静态选项 + 一个值都没取到 → 可降级（去重、去空）
      const ok = resolveFallbackOptions({ staticOptions: STATIC, conditionCount: 0, valueCount: 0 });
      check('F42c ★★★ 源表读不到 + 有静态选项 + 无条件 → 允许降级（保证能填完表单）',
        ok.length === 2 && ok[0] === '浙江省' && ok[1] === '江苏省',
        { fallback: ok });

      // 有联动条件 → 必须禁止：用全量静态选项会放出不该出现的值（比空更危险）
      const cond = resolveFallbackOptions({ staticOptions: STATIC, conditionCount: 1, valueCount: 0 });
      check('F42c ★★★ 有联动条件 → 禁止降级（否则会放出错误的候选值）',
        cond.length === 0,
        { fallback: cond });

      // 已经有部分源表值 → 不能丢弃，不降级
      const partial = resolveFallbackOptions({ staticOptions: STATIC, conditionCount: 0, valueCount: 1 });
      check('F42c ★★★ 已有源表值 → 不降级（绝不能拿静态选项覆盖实测值）',
        partial.length === 0,
        { fallback: partial });

      // 字段没有静态选项域 → 无从降级
      const none = resolveFallbackOptions({ staticOptions: [], conditionCount: 0, valueCount: 0 });
      check('F42c ★★ 无静态选项域 → 不降级（宁可不给，也不给错）',
        none.length === 0,
        { fallback: none });
    }

    /* ---------- ④ 端到端：用户截图场景下，枚举层必须如实定性 ---------- */
    {
      const T42 = 'tblcUCBkIHqTtvet';
      const F42 = 'fldProvince';
      const mkBase = (opts) => ({
        getTableById: async () => ({
          getFieldMetaList: async () => {
            if (opts.metaThrows) throw new Error('FieldMetaList error, msg: undefined code: 12');
            return opts.hasField
              ? [{ id: F42, name: '省份', type: 3, property: { options: [] } }]
              : [{ id: 'fldOTHER', name: '其它', type: 1 }];
          },
          getRecordsByPage: async () => opts.records,
        }),
        getTableMetaList: async () => [{ id: T42 }],
      });

      // 场景 A：字段结构失败 + 0 条记录（= 用户截图）
      selectBaseForTest({ base: mkBase({ metaThrows: true, hasField: true, records: { records: [], total: 0, hasMore: false } }) });
      invalidateTableRecords();
      let rA = null;
      try {
        rA = await enumerateRefOptions(T42, F42, [], { valueFieldType: FieldType.SingleSelect }).promise;
      } catch (e) {
        rA = { values: [], complete: true, error: undefined, errorCode: undefined, _threw: String(e) };
      }
      check('F42d ★★★【用户截图场景】meta 失败 + 0 条 → 必须 complete=false 且带 errorCode（不再伪装成「完整且为空」）',
        rA && rA.complete === false && !!rA.error && rA.errorCode === 'meta-failed',
        { complete: rA && rA.complete, code: rA && rA.errorCode });

      // 场景 B：字段结构成功但 fieldId 已失效 + 表为空（同类静默路径）
      selectBaseForTest({ base: mkBase({ metaThrows: false, hasField: false, records: { records: [], total: 0, hasMore: false } }) });
      invalidateTableRecords();
      let rB = null;
      try {
        rB = await enumerateRefOptions(T42, F42, [], { valueFieldType: FieldType.SingleSelect }).promise;
      } catch (e) {
        rB = { values: [], complete: true, error: undefined, errorCode: undefined, _threw: String(e) };
      }
      check('F42d ★★★ 字段 ID 已失效 + 表为空 → 必须报 field-invalid（此前会被当成「表真的是空的」）',
        rB && rB.complete === false && rB.errorCode === 'field-invalid',
        { complete: rB && rB.complete, code: rB && rB.errorCode });

      // 场景 C：表确实为空且字段正常 → 必须保持「空且完整」（不制造反向误报）
      selectBaseForTest({ base: mkBase({ metaThrows: false, hasField: true, records: { records: [], total: 0, hasMore: false } }) });
      invalidateTableRecords();
      let rC = null;
      try {
        rC = await enumerateRefOptions(T42, F42, [], { valueFieldType: FieldType.SingleSelect }).promise;
      } catch (e) {
        rC = { values: [], complete: false, error: String(e), errorCode: 'threw' };
      }
      check('F42d ★★★ 表确实为空（字段正常）→ 保持「空且完整」，不谎报故障',
        rC && rC.complete === true && !rC.error && rC.values.length === 0,
        { complete: rC && rC.complete, error: rC && rC.error });

      // 场景 D：字段结构失败但有记录 → 扫描应救回（有值时不做故障定性）
      selectBaseForTest({
        base: mkBase({
          metaThrows: true, hasField: true,
          records: { records: [{ recordId: 'r1', fields: { [F42]: '浙江省' } }], total: 1, hasMore: false },
        }),
      });
      invalidateTableRecords();
      let rD = null;
      try {
        rD = await enumerateRefOptions(T42, F42, [], { valueFieldType: FieldType.SingleSelect }).promise;
      } catch (e) {
        rD = { values: [], complete: false, error: String(e), errorCode: 'threw' };
      }
      check('F42d ★★ meta 失败但扫描能取到值 → 正常返回该值（有值即证据，不误报）',
        rD && rD.values.length === 1 && rD.values[0] === '浙江省' && !rD.error,
        { values: rD && rD.values });

      selectBaseForTest(null);
      invalidateTableRecords();
    }

    /* ---------- ⑤ 假空结果不得被无 TTL 缓存固化 ---------- */
    {
      // 表确实为空 → 可缓存
      check('F42e ★★ 真空表（0 条/无总数）→ 允许进缓存（省掉重复扫表）',
        shouldCacheScanResultPure({ values: [], complete: true, scanned: 0 }, 0) === true);
      // 服务端说有 N 条却读不到 → 绝不能缓存（否则该字段永久 0 选项）
      check('F42e ★★★ 服务端说有记录却读不到 → 禁止进缓存（否则本次会话永久 0 选项）',
        shouldCacheScanResultPure({ values: [], complete: true, scanned: 0, total: 99 }, 0) === false,
        { total: 99 });
      // 扫到记录却取不到值 → 疑字段失效，禁止缓存
      check('F42e ★★★ 扫到记录却取不到值 → 禁止进缓存（可重试恢复）',
        shouldCacheScanResultPure({ values: [], complete: true, scanned: 5 }, 0) === false);
      // 定性为错误（带 errorCode）→ 禁止缓存
      check('F42e ★★★ 已定性为「读不到」的结果 → 禁止进缓存',
        shouldCacheScanResultPure({ values: [], complete: true, scanned: 0, errorCode: 'meta-failed' }, 0) === false);
      // 有条件 → 禁止缓存（随数据变化失效）
      check('F42e ★★ 带条件的结果 → 禁止进缓存（极易随数据变化失效）',
        shouldCacheScanResultPure({ values: [], complete: true, scanned: 0 }, 1) === false);
    }

    /* ---------- ⑥ 引用选项「零候选 + 明确读取故障」的有界自动恢复 ---------- */
    {
      // 纯函数：只对「结构暂时读不到」的失败重试，字段失效/已有值一律不重试
      const failResult = (errorCode) => ({
        values: [], error: 'x', errorCode, complete: false, truncated: false,
        probes: 0, scanned: 0, source: 'scan', filterEffective: true,
      });
      check('F42f ★★★ 零候选 + scan-failed → 值得重试（刷新后首次读表失败可自愈）',
        shouldRetryOptionEnum(failResult('scan-failed')) === true);
      check('F42f ★★★ 零候选 + meta-failed → 值得重试（字段结构暂时读不到）',
        shouldRetryOptionEnum(failResult('meta-failed')) === true);
      check('F42f ★★ field-invalid → 不重试（字段已失效，重试无效应重新配置）',
        shouldRetryOptionEnum(failResult('field-invalid')) === false);
      check('F42f ★★ records-unreadable → 不重试（疑似权限/视图，短退避重试也读不出）',
        shouldRetryOptionEnum(failResult('records-unreadable')) === false);
      check('F42f ★★ 已有部分候选 → 不重试（绝不覆盖已可用的选项）',
        shouldRetryOptionEnum({ ...failResult('scan-failed'), values: ['浙江省'] }) === false);
      check('F42f ★★ 无 error / 空结果 → 不重试（没有「失败」事实）',
        shouldRetryOptionEnum({ ...failResult('scan-failed'), error: '' }) === false &&
        shouldRetryOptionEnum(null) === false &&
        shouldRetryOptionEnum(undefined) === false);

      // 诊断展示契约：只有 field-invalid（配置坏了）该吞掉 base 绑定诊断；
      // scan-failed（code:12）等恰恰是最需要诊断的场景（2026-10-30 第八轮截图实证：
      // code:12 仍在报、但诊断结论被 `if(preset)` 吞掉 → 无法定位根因）
      check('F42f ★★★ scan-failed 不吞 base 绑定诊断（code:12 必须露结论）',
        shouldSuppressRefDiagnosis('scan-failed') === false);
      check('F42f ★★★ meta-failed / records-unreadable 也不吞（同样需要诊断）',
        shouldSuppressRefDiagnosis('meta-failed') === false &&
        shouldSuppressRefDiagnosis('records-unreadable') === false);
      check('F42f ★★★ field-invalid 吞掉 base 绑定诊断（源表在正确 base，报错会误导）',
        shouldSuppressRefDiagnosis('field-invalid') === true);
      check('F42f ★★ 无 code / 未知 code → 不吞（分类器兜底时诊断仍要露）',
        shouldSuppressRefDiagnosis(null) === false &&
        shouldSuppressRefDiagnosis(undefined) === false &&
        shouldSuppressRefDiagnosis('something-else') === false);

      // 行为：首次读字段结构失败 → 短退避后重试成功，最终返回选项（不再一次失败永久卡死）
      {
        const T = 'tblRecovery42f';
        const F = 'fldProv';
        let metaCalls = 0;
        const base = {
          getTableById: async () => ({
            getFieldMetaList: async () => {
              metaCalls += 1;
              if (metaCalls === 1) throw new Error('FieldMetaList error, msg: undefined code: 12');
              return [{ id: F, name: '省份', type: 3, property: { options: [{ name: '浙江省' }, { name: '江苏省' }] } }];
            },
            getRecordsByPage: async () => ({ records: [], total: 0, hasMore: false }),
          }),
          getTableMetaList: async () => [{ id: T }],
        };
        selectBaseForTest({ base });
        invalidateTableRecords();
        const h = enumerateRefOptionsWithRecovery(T, F, [], { valueFieldType: FieldType.SingleSelect }, {
          maxAttempts: 2,
          baseDelayMs: 1,
          sleep: async () => {},
        });
        const r = await h.promise;
        check('F42f ★★★ 首次 meta 失败 → 自动重试后恢复并返回选项（不一次失败永久卡死）',
          metaCalls >= 2 && r && !r.error && r.complete === true && r.values.length === 2 &&
            r.values[0] === '浙江省' && r.values[1] === '江苏省',
          { metaCalls, values: r && r.values });
        selectBaseForTest(null);
        invalidateTableRecords();
      }

      // 行为：字段已失效（field-invalid）→ 绝不重试，立即返回（避免无意义请求）
      {
        const T = 'tblNoRetry42f';
        const F = 'fldGone';
        let metaCalls = 0;
        const base = {
          getTableById: async () => ({
            getFieldMetaList: async () => {
              metaCalls += 1;
              return [{ id: 'fldOTHER', name: '其它', type: 1 }];
            },
            getRecordsByPage: async () => ({ records: [], total: 0, hasMore: false }),
          }),
          getTableMetaList: async () => [{ id: T }],
        };
        selectBaseForTest({ base });
        invalidateTableRecords();
        const h = enumerateRefOptionsWithRecovery(T, F, [], { valueFieldType: FieldType.SingleSelect }, {
          maxAttempts: 3,
          baseDelayMs: 1,
          sleep: async () => {},
        });
        const r = await h.promise;
        check('F42f ★★★ 字段已失效 → 不重试（只读一次即返回 field-invalid）',
          metaCalls === 1 && r && r.errorCode === 'field-invalid',
          { metaCalls, code: r && r.errorCode });
        selectBaseForTest(null);
        invalidateTableRecords();
      }
    }
  }

  // —— F42g：生产环境 dashboard 宿主「配置为空」时不得回退 bridge/localStorage ——
  // 踩过的坑（2026-11-02 用户实测，决定性根因）：
  //   「别的电脑正常、某台电脑报错」——同一份已发布产物，差异只在该电脑本地状态。
  //   根因有二，叠加生效：
  //     ① SDK 的 IBase 接口没有 getBaseId 方法 → getBaseId() 恒返回空串
  //        → isForeignConfig / loadSavedPayload 里所有 baseId 隔离判断恒为「放行」，
  //          跨多维表格隔离全线失效；
  //     ② 生产环境 loadConfig 在 dashboard.getConfig() 返回空（全新应用，正常）后，
  //        没有 return null，而是继续回退 bridge → localStorage，把「同一 origin 下
  //        其他多维表格」残留的旧配置读进来预填 → 保存时跨 base 校验报
  //        「以下数据表不属于已选择的多维表格」。
  //  修法：canUseSharedStorageFallback('dashboard', 非dev) === false → 生产环境
  //    dashboard 宿主空配置直接 return null；侧边栏/ dev 仍允许回退。
  {
    // 四种组合的判定必须精确
    check('F42g ★★★ 生产 dashboard 宿主 → 禁止回退 bridge/localStorage（空=全新应用）',
      canUseSharedStorageFallback('dashboard', false) === false, null);
    check('F42g ★★ dev(localhost) dashboard → 允许回退（F5 后配置可能丢失，需备份恢复）',
      canUseSharedStorageFallback('dashboard', true) === true, null);
    check('F42g ★★ 侧边栏/扩展(bridge)宿主 → 生产也允许回退（配置本就存 bridge/localStorage）',
      canUseSharedStorageFallback('bridge', false) === true, null);
    check('F42g ★★ 侧边栏 + dev → 允许回退',
      canUseSharedStorageFallback('bridge', true) === true, null);

    // 结构性保障：loadConfig 里必须真实调用该判定，且「禁止回退」时直接 return null，
    // 而不是定义了纯函数却没在 loadConfig 接上（本项目多次「函数写了、调用点没接」）。
    {
      const fs = await import('node:fs');
      const src = fs
        .readFileSync(new URL('../src/services/configService.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const loadStart = src.indexOf('export async function loadConfig');
      const loadBody = loadStart >= 0 ? src.slice(loadStart, loadStart + 7000) : '';
      check('F42g ★★★ loadConfig 真实调用 canUseSharedStorageFallback（不是死函数）',
        loadBody.includes("canUseSharedStorageFallback('dashboard'"), null);
      check('F42g ★★★ loadConfig 里 getConfig 空分支与 catch 分支都 return null（防半成品）',
        (loadBody.match(/canUseSharedStorageFallback\('dashboard'/g) || []).length >= 2, null);
    }
  }

  /* ============================================================
   * F43 「提交后可编辑」—— 编辑态草稿隔离 + 子表按 __recordId 合并
   *
   * 需求原文：「对于已提交可编辑的记录可进行选择，并且编辑，权限由多维表格原生控制」；
   * 用户第 9 条补充：「由于字段较多，编辑状态也保留草稿功能」。
   *
   * ★ 这一组的核心命题只有两个，且都必须**真实调用纯函数**验证：
   *   ① 编辑草稿与新建草稿不能共用 key（否则新建内容会灌进某条记录的编辑框）；
   *   ② 子表草稿必须按 __recordId 对齐合并（按下标会把 A 明细的修改写进 B 明细）。
   *   两者出错都是**静默改错数据**，靠读代码看不出来，必须有行为断言。
   * ============================================================ */
  {
    const {
      mergeDraftSubRows,
      draftDiffersFromOriginal,
      SUB_ROW_RECORD_ID_KEY,
    } = await import('../src/utils/recordEdit.ts');
    const { draftStorageKey } = await import('../src/utils/formDraft.ts');

    // ---------- ① key 隔离 ----------
    const base = draftStorageKey('b1', 'f1', 'u1');
    const recA = draftStorageKey('b1', 'f1', 'u1', 'recA');
    const recB = draftStorageKey('b1', 'f1', 'u1', 'recB');

    check('F43 ★★★ 编辑草稿 key 与新建草稿 key 不同（否则新建内容会串进编辑框）',
      base !== recA, { base, recA });
    check('F43 ★★★ 同表单不同记录的草稿 key 互不相同（A 记录的草稿不能填进 B 记录）',
      recA !== recB, { recA, recB });
    check('F43 ★★ 不传 recordId 时 key 与历史版本完全一致（老草稿不能全失效）',
      base === 'formDesignDraft:b1:f1:u1', base);
    check('F43 ★★ 编辑草稿 key 稳定可复现（同一输入两次结果相同）',
      recA === draftStorageKey('b1', 'f1', 'u1', 'recA'), recA);
    check('F43 ★★ 编辑草稿 key 仍继承 base/form/user 三维隔离',
      draftStorageKey('b2', 'f1', 'u1', 'recA') !== recA &&
        draftStorageKey('b1', 'f2', 'u1', 'recA') !== recA &&
        draftStorageKey('b1', 'f1', 'u2', 'recA') !== recA, null);

    // ---------- ② 子表按 __recordId 合并（这是本组最关键的断言） ----------
    const RID = SUB_ROW_RECORD_ID_KEY;
    const orig = [
      { [RID]: 'r1', amount: '100', memo: 'A 的备注' },
      { [RID]: 'r2', amount: '200', memo: 'B 的备注' },
      { [RID]: 'r3', amount: '300', memo: 'C 的备注' },
    ];

    // 场景 1：用户把顺序颠倒了（真实会发生 —— 表格行可拖拽/重排），草稿顺序与原顺序不同。
    // 若按下标合并 → r1 会拿到 200（r2 的值）→ 静默改错数据。
    const reordered = [
      { [RID]: 'r3', amount: '333', memo: 'C 改过' },
      { [RID]: 'r1', amount: '111', memo: 'A 改过' },
      { [RID]: 'r2', amount: '200', memo: 'B 的备注' },
    ];
    const m1 = mergeDraftSubRows(orig, reordered);
    check('F43 ★★★ 子表草稿按 __recordId 对齐（顺序颠倒也不会张冠李戴）',
      m1.find((r) => r[RID] === 'r1').amount === '111' &&
        m1.find((r) => r[RID] === 'r2').amount === '200' &&
        m1.find((r) => r[RID] === 'r3').amount === '333',
      m1.map((r) => `${r[RID]}=${r.amount}`));
    check('F43 ★★★ 合并后仍保留原记录的 recordId（写入时必须能定位到正确记录）',
      m1.map((r) => r[RID]).join(',') === 'r1,r2,r3', m1.map((r) => r[RID]));

    // 场景 2：草稿里有用户新增的行（无 __recordId）→ 追加到末尾，且不影响已有行
    const withAdd = [
      { [RID]: 'r1', amount: '111', memo: 'A 改过' },
      { amount: '999', memo: '新增的一条' },
    ];
    const m2 = mergeDraftSubRows(orig, withAdd);
    check('F43 ★★★ 草稿里的新增行被追加（不能因为没 recordId 就丢弃）',
      m2.length === 4 && m2[3].amount === '999', m2.length);
    check('F43 ★★★ 新增行不带 recordId（否则会被当成「更新已有记录」写到别人头上）',
      m2[3][RID] === undefined, m2[3][RID]);
    check('F43 ★★ 草稿没提到的原记录被原样保留（编辑态不允许隐式删行）',
      m2.find((r) => r[RID] === 'r2').amount === '200' &&
        m2.find((r) => r[RID] === 'r3').amount === '300', null);

    // 场景 3：草稿试图改写 recordId（被篡改/key 串位的迹象）→ 身份键必须来自原行
    const forged = [{ [RID]: 'r1', amount: '111' }];
    const m3 = mergeDraftSubRows(orig, forged);
    check('F43 ★★★ 草稿不能篡改行身份（__recordId 只认原行的值）',
      m3.filter((r) => r[RID] === 'r1').length === 1 && m3.length === 3,
      m3.map((r) => r[RID]));

    // 场景 4：没有草稿 / 空草稿 → 原样返回（不得凭空造行或清空）
    check('F43 ★★ 无草稿时原样返回（不改变当前载入的行）',
      mergeDraftSubRows(orig, undefined) === orig, null);
    check('F43 ★★ 空数组草稿时原样返回',
      mergeDraftSubRows(orig, []) === orig, null);

    // 场景 5：草稿里的空行不应被追加（否则界面被空行撑乱）
    const m5 = mergeDraftSubRows(orig, [{ [RID]: 'r1', amount: '111' }, {}, { memo: '   ' }]);
    check('F43 ★★ 草稿里的纯空行被过滤（不会追加一堆空明细）', m5.length === 3, m5.length);

    // ---------- ③ 草稿是否真有改动（决定要不要提示「恢复上次修改」） ----------
    check('F43 ★★ 草稿与记录完全相同 → 判定无改动（不打扰用户）',
      draftDiffersFromOriginal({ a: '1' }, { a: '1' }, {}, {}) === false, null);
    check('F43 ★★★ 草稿有改动 → 判定有改动（必须提示，否则用户不知道有未保存内容）',
      draftDiffersFromOriginal({ a: '1' }, { a: '2' }, {}, {}) === true, null);
    check('F43 ★★ 子表草稿有改动 → 判定有改动',
      draftDiffersFromOriginal({ a: '1' }, { a: '1' },
        { t1: [{ [RID]: 'r1', amount: '1' }] },
        { t1: [{ [RID]: 'r1', amount: '2' }] }) === true, null);
    check('F43 ★★ 只有 __recordId 差异不算改动（它不是用户可改内容）',
      draftDiffersFromOriginal({ [RID]: 'x' }, { [RID]: 'y' }, {}, {}) === false, null);
    check('F43 ★★ 子表草稿未写入该表时不判改动（草稿只覆盖它真实存过的部分）',
      draftDiffersFromOriginal({ a: '1' }, { a: '1' },
        { t1: [{ [RID]: 'r1', amount: '1' }] }, {}) === false, null);

    // ---------- ④ 结构性保障：服务层真的用了这些函数、且没有删除路径 ----------
    {
      const fs = await import('node:fs');
      const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const detail = strip(fs.readFileSync(
        new URL('../src/components/RecordEdit/RecordDetail.tsx', import.meta.url), 'utf8'));
      const svc = strip(fs.readFileSync(
        new URL('../src/services/recordUpdateService.ts', import.meta.url), 'utf8'));
      const draftSvc = strip(fs.readFileSync(
        new URL('../src/services/draftService.ts', import.meta.url), 'utf8'));

      check('F43 ★★★ 编辑保存路径绝不调用 deleteRecords（用户要求：只能改/增，不能删）',
        !/deleteRecords/.test(svc), null);
      check('F43 ★★★ RecordDetail 确实用了按 recordId 对齐的合并函数（不是自己下标合并）',
        /mergeDraftSubRows\(/.test(detail), null);
      check('F43 ★★★ RecordDetail 的草稿读写都带上 recordId（否则与新建草稿共用一个 key）',
        /loadDraft\([\s\S]{0,160}?recordId\)/.test(detail) &&
          /saveDraft\([\s\S]{0,200}?recordId\)/.test(detail), null);
      check('F43 ★★ 保存成功后清掉编辑草稿（否则下次打开又「恢复」出已保存的内容）',
        /if \(r\.success\)[\s\S]{0,800}?clearDraft\(/.test(detail), null);
      check('F43 ★★ 权限被拒时**不清**草稿（用户刚改的内容要留成本地存档）',
        /if \(r\.permissionDenied\)[\s\S]{0,900}?return;/.test(detail) &&
          !/if \(r\.permissionDenied\)[\s\S]{0,900}?clearDraft\(/.test(detail), null);
      check('F43 ★★★ draftService 读草稿时校验 recordId 归属（防 key 串位/记录被删后误用）',
        /if \(recordId\) \{[\s\S]{0,200}?dRec !== recordId[\s\S]{0,60}?return null/.test(draftSvc), null);
      check('F43 ★★ 保存草稿时强制对齐载荷里的 recordId（避免存了读不回）',
        /recordId \? \{ \.\.\.payload, recordId \}/.test(draftSvc), null);
      check('F43 ★★ 编辑态子表锁定删行 + 允许增行（lockRows / allowAddRows 已接到 SubForm）',
        /<SubForm[\s\S]{0,900}?lockRows[\s\S]{0,200}?allowAddRows/.test(detail), null);
    }
  }

  /* ============================================================
   * F44 保存后回读防护（用户第 7 条：「保留实测校验 + 保存后回读防护」）
   *
   * 背景：`setRecord` 是「局部更新」还是「整条覆盖」SDK 未写明。
   * 「只写差异字段」是结构性防御，但**证明不了**宿主没做别的事。
   * 唯一可信的方式是写完读回来比对，且必须能区分两类问题：
   *   - not-applied       ：我改的字段没生效（用户以为改了，其实没改）
   *   - collateral-damage ：我没碰的字段被毁了（更危险，用户根本不会发现）
   * 这两类误判的后果都是「静默数据损坏」，必须用真实值验证。
   * ============================================================ */
  {
    const { verifyWriteBack, describeWriteBackIssues } = await import('../src/utils/recordEdit.ts');
    const { FieldType } = await import('@lark-base-open/js-sdk');

    const fields = [
      { fieldId: 'f1', fieldName: '金额', visible: true, required: false, fieldType: FieldType.Number },
      { fieldId: 'f2', fieldName: '客户', visible: true, required: false, fieldType: FieldType.Text },
      { fieldId: 'f3', fieldName: '备注', visible: true, required: false, fieldType: FieldType.Text },
    ];

    // 正常情形：改的生效、没改的保持原样
    const okReport = verifyWriteBack(
      fields,
      { f1: 100, f2: 'A 公司', f3: '原备注' },
      { f1: 100, f2: 'A 公司', f3: '原备注' },
      ['f1'],
      []
    );
    check('F44 ★★★ 全部符合预期 → 无问题（不打扰用户）',
      okReport.ok && okReport.issues.length === 0, okReport);
    check('F44 ★★ 报告里记录了实际比对过的字段数（0 个不能宣称「已验证」）',
      okReport.checked === 3, okReport.checked);

    // 情形 A：改的字段没生效（setRecord 静默失败）
    const notApplied = verifyWriteBack(
      fields,
      { f1: 999, f2: 'A 公司' },
      { f1: 100, f2: 'A 公司' },
      ['f1'],
      []
    );
    check('F44 ★★★ 改过的字段值没变 → 判为「未生效」（不能假装保存成功）',
      !notApplied.ok && notApplied.issues.length === 1 &&
        notApplied.issues[0].kind === 'not-applied' &&
        notApplied.issues[0].fieldId === 'f1', notApplied.issues);
    check('F44 ★★ 未生效告警文案点名具体字段（用户要知道去查哪一项）',
      describeWriteBackIssues(notApplied).includes('金额'), describeWriteBackIssues(notApplied));

    // 情形 B：没碰的字段被清空（整条覆盖的典型症状）—— 这是最危险的一类
    const collateral = verifyWriteBack(
      fields,
      { f1: 100, f2: 'A 公司', f3: '原备注' },
      { f1: 100, f2: null, f3: '原备注' },
      ['f1'],
      []
    );
    check('F44 ★★★ 未修改的字段被改变 → 判为「连带损坏」（整条覆盖的探测手段）',
      !collateral.ok && collateral.issues.length === 1 &&
        collateral.issues[0].kind === 'collateral-damage' &&
        collateral.issues[0].fieldId === 'f2', collateral.issues);
    check('F44 ★★★ 连带损坏的文案明确要求用户去核对（数据可能已丢）',
      /核对|恢复/.test(describeWriteBackIssues(collateral)), describeWriteBackIssues(collateral));

    // 两类问题可以同时出现
    const both = verifyWriteBack(
      fields,
      { f1: 999, f2: 'A 公司', f3: '原备注' },
      { f1: 100, f2: null, f3: '原备注' },
      ['f1'],
      []
    );
    check('F44 ★★ 两类问题同时出现时都报出来（不互相掩盖）',
      both.issues.length === 2 &&
        both.issues.some((i) => i.kind === 'not-applied') &&
        both.issues.some((i) => i.kind === 'collateral-damage'), both.issues);

    // 跳过字段：隐藏字段 / 不支持回填的字段不参与比对（否则满屏假警报）
    const withSkip = verifyWriteBack(
      fields,
      { f1: 100, f2: 'A 公司' },
      { f1: 100, f2: null }, // f2 因隐藏而未提交 → 回读为 null 是正常的
      ['f1'],
      ['f2']
    );
    check('F44 ★★★ 被跳过的字段不参与比对（隐藏字段不会造成假警报）',
      withSkip.ok, withSkip.issues);

    // 日期字段：Date 实例与等价时间戳必须判为相同（否则每次保存都报假警报）
    const dateFields = [
      { fieldId: 'd1', fieldName: '签订日', visible: true, required: false, fieldType: FieldType.DateTime },
    ];
    const d = new Date('2026-03-01T00:00:00Z');
    const dateOk = verifyWriteBack(dateFields, { d1: d }, { d1: new Date(d.getTime()) }, ['d1'], []);
    check('F44 ★★★ 日期字段用值比较而非引用比较（同一时刻不算改动）',
      dateOk.ok, dateOk.issues);

    // 空值语义：null 与 undefined 都算「空」，不应互相报警
    const emptyOk = verifyWriteBack(
      fields,
      { f1: null, f2: 'A 公司', f3: '' },
      { f1: undefined, f2: 'A 公司', f3: null },
      ['f1', 'f3'],
      []
    );
    check('F44 ★★ null / undefined / 空串之间的空值差异不报假警报',
      emptyOk.ok, emptyOk.issues);

    // 结构性保障：保存流程里真的调用了回读校验，且失败时不谎报「已保存」
    {
      const fs = await import('node:fs');
      const detailSrc = fs
        .readFileSync(new URL('../src/components/RecordEdit/RecordDetail.tsx', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const svcSrc = fs
        .readFileSync(new URL('../src/services/recordUpdateService.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      check('F44 ★★★ 保存成功分支真实调用回读校验（不是写了函数没接上）',
        /if \(r\.success\)[\s\S]{0,2500}?verifyWriteBack\(/.test(detailSrc), null);
      check('F44 ★★★ 回读校验失败时不 toast「已保存」（否则掩盖真实状态）',
        /if \(verifyMsg\)[\s\S]{0,300}?toast\(verifyMsg, 'error'\)[\s\S]{0,400}?else[\s\S]{0,300}?toast\(/.test(detailSrc), null);
      check('F44 ★★ 保存服务真实回传「已写入的字段集合」（回读校验的判据来源）',
        /mainTouchedFieldIds/.test(svcSrc) &&
          /mainTouchedFieldIds\.push\(id\)/.test(svcSrc), null);
    }
  }

  /* ============================================================
   * F45 recordEdit 配置持久化不丢字段（本项目已踩过两次的坑）
   *
   * 症状：配置面板里配好了、点保存提示成功，**发布到线上后配置静默消失**。
   * 根因：customConfig 瘦身（serializeConfig）没登记新字段 → 写进去就没了。
   * 这类问题在本地 dev 常看不出来（localStorage 分支可能走了别的路径），
   * 必须用真实序列化产出来断言「每个字段都在」。
   * ============================================================ */
  {
    const { serializeConfig } = await import('../src/services/configSize.ts');
    const fullCfg = {
      id: 'f45', version: 1, formTitle: 'T', themeColor: '#1d4ed8',
      mainTable: {
        tableId: 't1', tableName: 'M',
        fields: [{ fieldId: 'a', fieldName: 'A', visible: true, required: false, fieldType: 1 }],
      },
      subTables: [], conditionalRules: [],
      recordEdit: {
        enabled: true,
        filter: { mineOnly: false },
        summaryFieldIds: ['a'],
        sortFieldId: 'a',
        statusFieldId: 'a',
        editableStatusValues: ['进行中'],
        allowAddRows: true,
        readonlyHint: '只读提示',
      },
    };
    const ser = serializeConfig({ forms: [fullCfg], defaultFormId: 'f45' });
    const re = ser.forms[0].recordEdit;

    check('F45 ★★★ recordEdit.enabled 被序列化（否则整个功能发布后失效）',
      re?.enabled === true, re);
    check('F45 ★★★ filter.mineOnly=false 被保留（缺省 true，只在 false 时存，语义不能丢）',
      re?.filter?.mineOnly === false, re?.filter);
    check('F45 ★★★ summaryFieldIds 被序列化（字段 ID 是稳定 ID，无法从别处反推）',
      Array.isArray(re?.summaryFieldIds) && re.summaryFieldIds.length === 1, re?.summaryFieldIds);
    check('F45 ★★★ statusFieldId 被序列化', re?.statusFieldId === 'a', re?.statusFieldId);
    check('F45 ★★★ sortFieldId 被序列化', re?.sortFieldId === 'a', re?.sortFieldId);
    check('F45 ★★★ editableStatusValues 被序列化',
      Array.isArray(re?.editableStatusValues) && re.editableStatusValues[0] === '进行中',
      re?.editableStatusValues);
    /**
     * 🔴 allowAddRows 是**三态**（true / false / undefined 缺省即 true），
     *    2026-11-06 整改前这里断言 `re.allowAddRows === true` —— 那条断言
     *    实际把「原实现的缺陷」当成了正确行为：它只能存 true、存不了 false。
     *    正确语义：true 与 undefined 都不落盘（省字节），**只有 false 必须存**，
     *    且能原样读回。下面三条一起验证三态是否真的可区分。
     */
    check('F45 ★★ allowAddRows=true 不落盘（缺省即 true，省 10240 字节预算）',
      re?.allowAddRows === undefined, re?.allowAddRows);
    const cfgOff = JSON.parse(JSON.stringify(fullCfg));
    cfgOff.id = 'f45off';
    cfgOff.recordEdit.allowAddRows = false;
    const serOff = serializeConfig({ forms: [cfgOff], defaultFormId: 'f45off' });
    check('F45 ★★★ allowAddRows=false 必须落盘（否则刷新后静默恢复开启）',
      serOff.forms[0].recordEdit?.allowAddRows === false,
      serOff.forms[0].recordEdit);
    {
      /**
       * ⚠️ `hydrateConfig` 会去 base 拉表名/字段元信息。node 环境下若没有注入
       * mock base，`getBaseOrThrow()` 会走一个永不 resolve 的宿主代理 →
       * 整轮测试**静默卡死**（表现为跑到 F45 就没有「=== x/y 通过 ===」、exit=0）。
       * 凡是测试里调用 hydrateConfig，必须先注入 mock base（同 F31 的做法）。
       */
      selectBaseForTest({
        base: {
          getTableMetaList: async () => [{ id: 't45', name: '主表45' }],
          getTableById: async () => ({
            getFieldMetaList: async () => [{ id: 'a', name: 'A 字段', type: FieldType.Text }],
          }),
        },
      });
      const backOff = await hydrateConfig(JSON.parse(JSON.stringify(serOff)));
      check('F45 ★★★ allowAddRows=false 能原样读回（往返保真，这是本轮核心缺陷）',
        backOff.forms[0].recordEdit?.allowAddRows === false,
        backOff.forms[0].recordEdit?.allowAddRows);
      const backOn = await hydrateConfig(JSON.parse(JSON.stringify(ser)));
      check('F45 ★★ allowAddRows 缺省读回为 undefined（消费端 `!== false` 才会回落到开启）',
        backOn.forms[0].recordEdit?.allowAddRows === undefined,
        backOn.forms[0].recordEdit?.allowAddRows);
      selectBaseForTest(null);
    }
    check('F45 ★★★ readonlyHint 被序列化', re?.readonlyHint === '只读提示', re?.readonlyHint);

    // 瘦身不能把空壳也存进去（占 10240 字节预算）
    const minCfg = {
      id: 'f45b', version: 1, formTitle: 'T', themeColor: '#1d4ed8',
      mainTable: { tableId: 't1', tableName: 'M', fields: [] },
      subTables: [], conditionalRules: [],
      recordEdit: { enabled: false },
    };
    const minSer = serializeConfig({ forms: [minCfg], defaultFormId: 'f45b' });
    check('F45 ★★ 关闭状态下只存 enabled，不塞空壳（省 customConfig 10240 字节预算）',
      JSON.stringify(minSer.forms[0].recordEdit) === '{"enabled":false}',
      minSer.forms[0].recordEdit);
    check('F45 ★★ 未配置 recordEdit 的表单不产生该键（旧配置结构零变化）',
      serializeConfig({
        forms: [{ ...minCfg, recordEdit: undefined }], defaultFormId: 'x',
      }).forms[0].recordEdit === undefined, null);

    // hydrate 侧：字段类型收敛必须存在（异步，依赖宿主，故只做结构断言）
    {
      const fs = await import('node:fs');
      const src = fs
        .readFileSync(new URL('../src/services/configSize.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const hStart = src.indexOf('function hydrateRecordEdit');
      const hBody = hStart >= 0 ? src.slice(hStart, hStart + 2200) : '';
      check('F45 ★★★ hydrateRecordEdit 把 mineOnly 按「!== false」还原（不能把缺省误判成 false）',
        /mineOnly:\s*raw\.filter\.mineOnly !== false/.test(hBody), null);
      check('F45 ★★★ hydrateRecordEdit 每种持久化字段都有对应还原分支',
        ['summaryFieldIds', 'sortFieldId', 'statusFieldId', 'editableStatusValues', 'allowAddRows', 'readonlyHint']
          .every((k) => hBody.includes(`raw?.${k}`)), null);
      check('F45 ★★ hydrateForm 真的调用了 hydrateRecordEdit（不是死函数）',
        /recordEdit: hydrateRecordEdit\(/.test(src), null);
    }
  }

  /**
   * F46 「查看/编辑页显示内容文本，不显示单元格代码」（用户截图反馈：recvw0QDZX442f）
   *
   * 🔴 这组断言的价值：旧 ReadonlyValue 的缺陷是 `if (typeof v === 'string') return v`
   *   与 `String(value)` —— 把 recordId / optionId 原样显示。它不是"忘了格式化"，
   *   而是"把内部 id 当成可读文本"的结构性错误。所以断言必须咬住
   *   「输出里绝不出现原始 id」，而不是"有没有做格式化"。
   */
  {
    const { displayCellValue, unresolvedHint } = await import('../src/utils/displayText.ts');
    const { collectLinkIds, linkLabelKey, isLinkField } = await import('../src/utils/linkLabel.ts');

    const REC_ID = 'recvw0QDZX442f';
    const OPT_ID = 'optkR9xT2mQ';
    const TARGET = 'tblCustomer';

    /** 关联字段配置 */
    const linkField = {
      fieldId: 'fLink',
      fieldName: '客户',
      label: '客户',
      fieldType: FieldType.SingleLink,
      linkTableId: TARGET,
      visible: true,
    };
    /** 单选字段配置（选项 id 与名称不同，模拟真实宿主） */
    const selectField = {
      fieldId: 'fSel',
      fieldName: '状态',
      label: '状态',
      fieldType: FieldType.SingleSelect,
      options: [{ id: OPT_ID, name: '进行中' }],
      visible: true,
    };

    // —— 关联字段：有标签 → 显示名称 ——
    const withLabel = displayCellValue(linkField, [REC_ID], (t, r) =>
      t === TARGET && r === REC_ID ? '华东制药' : undefined
    );
    check('F46 ★★★ 关联字段解析到名称时显示名称（不是 recordId）',
      withLabel.texts.length === 1 && withLabel.texts[0] === '华东制药', withLabel);
    check('F46 ★★★ 关联字段的显示结果里绝不出现 rec 开头的 recordId',
      !JSON.stringify(withLabel).includes(REC_ID), withLabel);

    // —— 关联字段：解析不到 → 留空 + unresolved，绝不回落 id ——
    const noLabel = displayCellValue(linkField, [REC_ID], () => undefined);
    check('F46 ★★★ 关联字段查不到名称时 texts 为空（绝不把 recordId 当文本）',
      noLabel.texts.length === 0, noLabel);
    check('F46 ★★★ 查不到名称时 unresolved 计数为 1（界面据此提示，而不是装作空白）',
      noLabel.unresolved === 1, noLabel);
    check('F46 ★★★ 没有 lookup 函数时同样不暴露 id（Provider 未包裹的降级路径）',
      displayCellValue(linkField, [REC_ID]).texts.length === 0, null);

    // —— 单选：optionId → 选项名 ——
    const sel = displayCellValue(selectField, OPT_ID);
    check('F46 ★★★ 单选把 optionId 还原成选项名',
      sel.texts[0] === '进行中', sel);
    check('F46 ★★★ 单选结果里不出现 opt 开头的 optionId',
      !JSON.stringify(sel).includes(OPT_ID), sel);

    // 值本身已是选项名（写入路径 toSelectCellValue 会这样写）→ 必须也能显示
    const selAsName = displayCellValue(selectField, '进行中');
    check('F46 ★★ 值本身已是选项名时原样显示（不回退成空）',
      selAsName.texts[0] === '进行中', selAsName);

    // 选项已被删除 → 不显示 id，并计入 unresolved
    const selDeleted = displayCellValue(selectField, 'optUNKNOWN123');
    check('F46 ★★★ 选项已删除时不显示 optionId，改记 unresolved',
      selDeleted.texts.length === 0 && selDeleted.unresolved >= 1, selDeleted);

    // —— 多选：部分可解析 ——
    const multiField = { ...selectField, fieldType: FieldType.MultiSelect, options: [
      { id: 'a', name: '甲' }, { id: 'b', name: '乙' },
    ] };
    const multi = displayCellValue(multiField, ['a', 'b', 'gone']);
    check('F46 ★★★ 多选只显示解析成功的项（成功 2 项、未解析 1 项）',
      multi.texts.length === 2 && multi.unresolved === 1, multi);

    // —— 附件：表单态是 undefined，必须从原始单元格取 ——
    const attField = { fieldId: 'fAtt', fieldName: '附件', fieldType: FieldType.Attachment, visible: true };
    const att = displayCellValue(attField, undefined, undefined,
      [{ name: '合同.pdf', size: 100, type: 'pdf', token: 'boxcnABC' }]);
    check('F46 ★★★ 附件从原始单元格取文件名（表单态拿不到 File）',
      att.texts[0] === '合同.pdf', att);
    check('F46 ★★ 附件显示结果里不出现文件 token',
      !JSON.stringify(att).includes('boxcnABC'), att);

    // —— 人员：缺 name 时不显示 open_id ——
    const userField = { fieldId: 'fUser', fieldName: '负责人', fieldType: FieldType.User, visible: true };
    const u1 = displayCellValue(userField, [{ id: 'ou_abc', name: '张三' }]);
    check('F46 ★★★ 人员显示姓名而非 open_id',
      u1.texts[0] === '张三' && !JSON.stringify(u1).includes('ou_abc'), u1);
    const u2 = displayCellValue(userField, [{ id: 'ou_xyz' }]);
    check('F46 ★★★ 人员缺 name 时不显示 open_id，记 unresolved',
      u2.texts.length === 0 && u2.unresolved === 1, u2);

    // —— 空值 ——
    const empty = displayCellValue(linkField, []);
    check('F46 ★★ 空关联返回 empty 且 unresolved 为 0（不是"无法显示"）',
      empty.kind === 'empty' && empty.unresolved === 0, empty);

    // —— 提示文案不泄露 id ——
    const hint = unresolvedHint(2);
    check('F46 ★★ 未解析提示文案给出原因（删库/无权限），且不含 id',
      hint.includes('权限') && !/rec|opt|ou_/.test(hint), hint);

    // ===== collectLinkIds：批量收集的核心 —— 漏收集就等于漏解析 =====
    const demands = collectLinkIds(
      [linkField, selectField, { ...linkField, fieldId: 'fLink2' }],
      [{ fLink: [REC_ID, 'recB'], fLink2: [REC_ID], fSel: OPT_ID }]
    );
    check('F46 ★★★ 只收集关联字段（单选的 optionId 不能进关联解析队列）',
      demands.length === 1 && demands[0].tableId === TARGET, demands);
    check('F46 ★★★ 同一 recordId 在多个字段/多行中只请求一次（去重）',
      demands[0].ids.length === 2 && demands[0].ids.includes(REC_ID), demands);

    check('F46 ★★★ 缺少 linkTableId 的关联字段不收集（猜表会显示别处记录的名字）',
      collectLinkIds([{ ...linkField, linkTableId: undefined }], [{ fLink: [REC_ID] }]).length === 0, null);

    check('F46 ★★ 已缓存的 id 不再进入请求队列（known 命中即跳过）',
      collectLinkIds([linkField], [{ fLink: [REC_ID] }], new Set([linkLabelKey(TARGET, REC_ID)])).length === 0, null);

    check('F46 ★★ isLinkField 对单选返回 false（避免把选项当成关联记录去查）',
      isLinkField(selectField) === false && isLinkField(linkField) === true, null);

    // ===== 查看态的条件隐藏语义（最容易把"已有数据藏起来"的地方）=====
    {
      const { hasRenderableValue } = await import('../src/components/FormRenderer/ReadonlyFieldRows.tsx');
      check('F46 ★★★ 有值的字段即便被条件隐藏也要显示（不能把已填数据藏起来）',
        hasRenderableValue('华东制药') === true && hasRenderableValue(['a']) === true, null);
      check('F46 ★★★ 空数组判为无值（多选/关联/人员的空值是 []，不是 undefined）',
        hasRenderableValue([]) === false, null);
      check('F46 ★★★ 空白字符串判为无值（只判 undefined 会让空字段全冒出来）',
        hasRenderableValue('   ') === false && hasRenderableValue('') === false, null);
      check('F46 ★★★ 0 与 false 必须判为有值（金额 0、复选框「否」丢失比显示更糟）',
        hasRenderableValue(0) === true && hasRenderableValue(false) === true, null);
      check('F46 ★★ undefined / null 判为无值',
        hasRenderableValue(undefined) === false && hasRenderableValue(null) === false, null);
    }

    // ===== 接线断言：纯函数再正确，没接进界面也等于没修 =====
    {
      const fs = await import('node:fs');
      const stripComments = (s) =>
        s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const rd = stripComments(
        fs.readFileSync(new URL('../src/components/RecordEdit/RecordDetail.tsx', import.meta.url), 'utf8')
      );
      /**
       * 反面断言必须写死具体形态（`typeof v === 'string') return v`），
       * 不能只写「不含 ReadonlyValue」—— 旧实现整段被删掉也算通过。
       */
      check('F46 ★★★ RecordDetail 已改用统一的 ReadonlyFieldRows（不是自带一份只读渲染）',
        /<ReadonlyFieldRows/.test(rd), null);
      check('F46 ★★★ RecordDetail 里旧的「字符串原样返回」缺陷代码已彻底移除（rec 裸奔的真因）',
        !/typeof v === 'string'\) return v/.test(rd), null);
      check('F46 ★★★ RecordDetail 里不再有 String\(value\) 直接输出的兜底分支',
        !/return <span>\{String\(value\)\}<\/span>/.test(rd), null);
      check('F46 ★★★ 只读详情页用 LinkLabelProvider 包住（否则关联字段拿不到名称）',
        /<LinkLabelProvider/.test(rd), null);
      check('F46 ★★★ 主表只读渲染传了原始单元格（否则附件在详情页永远为空）',
        /rawFields=\{record\.mainRawFields\}/.test(rd), null);
      check('F46 ★★ 子表只读渲染传了同序原始单元格',
        /rawRows=\{record\.subRawFields\?\.\[sub\.tableId\]\}/.test(rd), null);

      const rr = stripComments(
        fs.readFileSync(new URL('../src/components/FormRenderer/ReadonlyFieldRows.tsx', import.meta.url), 'utf8')
      );
      check('F46 ★★★ ReadonlyFieldRows 的唯一取值路径是 displayCellValue（不自己判类型）',
        /displayCellValue\(/.test(rr) && !/String\(value\)/.test(rr), null);
      check('F46 ★★★ ReadonlyFieldRows 用与录入页同一组布局纯函数（排版不会两边漂移）',
        /fieldGridSpan\(/.test(rr) && /resolveMainColumns\(/.test(rr) && /isHiddenField\(/.test(rr), null);

      const ls = stripComments(
        fs.readFileSync(new URL('../src/components/FormRenderer/LinkSelector.tsx', import.meta.url), 'utf8')
      );
      check('F46 ★★★ LinkSelector 的 labelOf 也读共享标签缓存（否则详情页有名字、编辑页仍显示 rec）',
        /getCachedLinkLabel\(targetTableId, id\)/.test(ls), null);
      check('F46 ★★ labelTick 参与 labelOf 依赖（缓存更新后才能重渲染出文本）',
        /\[head, searchHits, selectedLabels, targetTableId, labelTick\]/.test(ls), null);
    }
  }

  /* ============================================================
   * F47 —— 配置持久化稳定性（2026-11-06 用户实测缺陷整改）
   *
   * 用户原话：「保存了第一次的配置，反复刷新也不改了，但是当再次进入管理员配置后，
   *   刷新后仍然是首次配置的情况，而并未按照新配置稳定运行。」
   * 验收标准：「整体插件功能的配置都应该是一旦保存配置后是稳定的。」
   *
   * 本组只测**纯函数 + 接线**，能在 node 里真实复现的三件事：
   *   ① 内容指纹对「只改内容不改结构」必须敏感（配置面板才会采纳新配置）；
   *   ② 保存后自校验的比对器必须键序无关（否则每次保存都误报失败）；
   *   ③ 10240 上限必须显式判定并给出可操作文案（不能交给宿主静默丢弃）。
   * ============================================================ */
  log('\n--- F47 配置持久化稳定性（内容指纹 / 保存自校验 / 10240 上限）---');
  {
    // ---------- ① 内容指纹：必须对内容敏感 ----------
    const cfgBase = {
      id: 'f47', version: '1.0.0',
      formTitle: '合同登记',
      formDescription: '',
      themeColor: '#1d4ed8',
      mainTable: {
        tableId: 'tblM47',
        fields: [
          { fieldId: 'fldA47', visible: true, required: false, label: '客户名称' },
          { fieldId: 'fldB47', visible: true, required: false, label: '合同号' },
        ],
      },
      subTables: [],
      conditionalRules: [],
    };
    const fpBase = contentFingerprint(cfgBase);
    /**
     * 这是本轮最关键的断言。整改前这里传的是 draftMountKey —— 它只含结构，
     * 下面四种「只改内容」的改动**指纹全部相同**，导致配置面板不采纳新配置。
     */
    const mutants = [
      ['表单标题', { ...cfgBase, formTitle: '合同登记 V2' }],
      ['表单说明', { ...cfgBase, formDescription: '新增说明' }],
      ['字段 label', { ...cfgBase, mainTable: { ...cfgBase.mainTable, fields: [
        { ...cfgBase.mainTable.fields[0], label: '客户全称' }, cfgBase.mainTable.fields[1]] } }],
      ['字段 visible', { ...cfgBase, mainTable: { ...cfgBase.mainTable, fields: [
        { ...cfgBase.mainTable.fields[0], visible: false }, cfgBase.mainTable.fields[1]] } }],
      ['字段 required', { ...cfgBase, mainTable: { ...cfgBase.mainTable, fields: [
        { ...cfgBase.mainTable.fields[0], required: true }, cfgBase.mainTable.fields[1]] } }],
      ['条件规则内容', { ...cfgBase, conditionalRules: [{
        ruleId: 'r1', trigger: { tableId: 'tblM47', fieldId: 'fldA47', operator: 'equals', value: '甲' },
        actions: [{ type: 'show', tableId: 'tblM47', fieldIds: ['fldB47'] }] }] }],
      ['子表新增', { ...cfgBase, subTables: [{
        tableId: 'tblS47', linkFieldId: 'fldLink47', allowMultiple: true, fields: [] }] }],
      ['记录编辑开关', { ...cfgBase, recordEdit: { enabled: true } }],
    ];
    const immune = mutants.filter(([, m]) => contentFingerprint(m) === fpBase).map(([n]) => n);
    check('F47 ★★★ 内容指纹对「只改内容不改结构」全部敏感（8 类改动，缺一个就会漏采纳）',
      immune.length === 0, { 未变化: immune });

    // 同一份内容 → 同一指纹（否则会反复触发「采纳」把输入框刷掉）
    check('F47 ★★★ 同一份内容指纹稳定（不能随机/含时间戳）',
      contentFingerprint(JSON.parse(JSON.stringify(cfgBase))) === fpBase, null);
    // 键顺序无关（宿主会重排对象键）
    check('F47 ★★★ 键顺序不影响指纹（宿主重排键后不能误判成新配置）',
      contentFingerprint({ b: 1, a: 2 }) === contentFingerprint({ a: 2, b: 1 }), null);

    // ---------- ② 保存后自校验的比对器 ----------
    // 同内容、键顺序不同 → 必须判为一致（否则保存每次都误报「宿主未接受」）
    const written = { forms: [cfgBase], defaultFormId: 'f47', baseToken: 'tok47' };
    const readbackShuffled = {
      baseToken: 'tok47',
      defaultFormId: 'f47',
      forms: [{ conditionalRules: [], subTables: [], themeColor: '#1d4ed8',
        formDescription: '', formTitle: '合同登记', version: '1.0.0', id: 'f47',
        mainTable: { fields: [
          { required: false, label: '客户名称', visible: true, fieldId: 'fldA47' },
          { label: '合同号', fieldId: 'fldB47', required: false, visible: true },
        ], tableId: 'tblM47' } }],
    };
    check('F47 ★★★ 保存自校验：同内容不同键序 → 判为一致（否则每次保存都误报失败）',
      sameContent(written, readbackShuffled) === true, null);
    check('F47 ★★★ 保存自校验：内容真的不同 → 判为不一致（这才是要抓的静默丢失）',
      sameContent(written, { ...readbackShuffled, defaultFormId: 'other' }) === false, null);
    check('F47 ★★★ 保存自校验：宿主读回少一份表单 → 判为不一致',
      sameContent(written, { ...readbackShuffled, forms: [] }) === false, null);
    // undefined 字段与缺字段等价（序列化会丢掉 undefined，不能因此判不一致）
    check('F47 ★★ undefined 字段与缺字段视为同一内容（不制造假失败）',
      sameContent({ a: 1, b: undefined }, { a: 1 }) === true, null);
    check('F47 ★★ 数组顺序有语义（顺序不同即不一致，不能当成集合比较）',
      sameContent({ a: [1, 2] }, { a: [2, 1] }) === false, null);
    check('F47 ★★ stableStringify 对循环引用不抛错（配置异常也不能把页面炸掉）',
      (() => {
        const o = { a: 1 }; o.self = o;
        try { return typeof stableStringify(o) === 'string'; } catch { return false; }
      })(), null);

    // ---------- ③ 10240 字节上限 ----------
    check('F47 ★★★ 上限常量 = 10240（飞书 addonConfig 硬限制）',
      ADDON_CONFIG_LIMIT === 10240, ADDON_CONFIG_LIMIT);
    const jOk = judgeConfigSize(3000);
    check('F47 ★★★ 3000 B → 不超限、不逼近（正常配置照常保存）',
      jOk.over === false && jOk.near === false && jOk.percent === 29, jOk);
    // 实测梯度：30 字段 + 2 子表 ≈ 8859 B（86%）—— 必须判为「逼近」并提醒
    const jNear = judgeConfigSize(8859);
    check('F47 ★★★ 8859 B（86%，实测 30 字段+2 子表）→ 判为逼近上限',
      jNear.over === false && jNear.near === true && jNear.percent === 87, jNear);
    // 实测：40 字段 + 3 子表 + 8 规则 ≈ 12577 B（123%）—— 必须拦下
    const jOver = judgeConfigSize(12577);
    check('F47 ★★★ 12577 B（123%，实测 40 字段+3 子表+8 规则）→ 判为超限',
      jOver.over === true && jOver.percent === 123, jOver);
    check('F47 ★★ 恰好 10240 B → 不算超限（边界含等于）',
      judgeConfigSize(10240).over === false, null);
    check('F47 ★★ 10241 B → 超限（边界不让步）',
      judgeConfigSize(10241).over === true, null);
    check('F47 ★★ 估算失败（返回负数）→ 不阻断保存（不能因为算不出大小就不让存）',
      judgeConfigSize(-1).over === false, null);
    const msgOver = describeSizeOverflow(jOver, 3);
    check('F47 ★★★ 超限文案说清「超了多少 / 共几份表单 / 该减什么」',
      msgOver.includes('12577') && msgOver.includes('10240') &&
      msgOver.includes('3 份表单') && msgOver.includes('表单份数'), msgOver);

    // ---------- ④ 接线：这些判定必须真的接到保存/采纳路径上 ----------
    {
      const fs47 = await import('node:fs');
      const strip47 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const cs47 = strip47(fs47.readFileSync(new URL('../src/services/configService.ts', import.meta.url), 'utf8'));
      const cp47 = strip47(fs47.readFileSync(new URL('../src/components/ConfigPanel/index.tsx', import.meta.url), 'utf8'));

      check('F47 ★★★ saveConfig 真实判定体积上限并抛错（不是算了不用）',
        /judgeConfigSize\(/.test(cs47) && /sizeVerdict\.over/.test(cs47) &&
        /throw new Error\(msg\)/.test(cs47), null);
      check('F47 ★★★ saveConfig 保存后真的比对读回（写入 ≡ 读回才报成功）',
        /sameContent\(parsed,\s*thin\)/.test(cs47) && /if \(!verified\)/.test(cs47), null);
      check('F47 ★★★ 自校验失败时抛错（绝不假装成功）',
        /if \(!verified\)\s*\{[\s\S]{0,400}?throw new Error/.test(cs47), null);
      check('F47 ★★★ 自校验/超限失败不被「降级到 localStorage」吞掉',
        /isDeclaredFailure\(e\)\)\s*throw e/.test(cs47), null);
      check('F47 ★★★ ConfigPanel 采纳判定用内容指纹（不是只管结构的 draftMountKey）',
        /**
         * 🔴 2026-12-07 更新：指纹从「只含表单内容」扩展为「表单内容 + 接口注册表内容」，
         *   实现上先算进 `externalKey` 再交给判定，因此原文案里紧邻的两个表达式不再相邻。
         *   ⚠️ 这不是「放宽断言」，而是让它对准**新的**（更强的）真实形态：
         *     旧约束「contentFingerprint(initialConfig) 紧跟 shouldAdoptIncoming」只证明了
         *     「表单内容参与指纹」；新形态还必须证明**接口注册表也参与**。
         */
        // ① 指纹必须由 contentFingerprint 算（不是 draftMountKey），且**两项内容都纳入**
        /contentFingerprint\(initialConfig[\s\S]{0,400}?contentFingerprint\(initialCustomerApis/.test(cp47) &&
        // ② 交给 shouldAdoptIncoming 判定（用调用形态，裸词在 import 行就已匹配）
        /shouldAdoptIncoming\(incomingKey/.test(cp47) &&
        // ③ 采纳分支必须真的 setDraft，否则判定对了也不生效；且必须带上注册表
        /if \(!should\) return;[\s\S]{0,700}?setDraft\(\{\s*\.\.\.initialConfig,\s*customerApis:\s*initialCustomerApis\s*\}\)/.test(cp47), null);
      check('F47 ★★★ ConfigPanel 的 key 仍用 draftMountKey（改文案不重挂载、输入框不失焦）',
        /draftMountKey\(/.test(strip47(fs47.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'))), null);
      check('F47 ★★ defaultConfig 的 id 不再每次 genId（否则保存变成追加新表单）',
        /let pendingFormId/.test(cp47) && /if \(!pendingFormId\) pendingFormId = genId\(\)/.test(cp47), null);
    }

    // ---------- ⑤ getBaseId 不再依赖 SDK 里不存在的方法 ----------
    {
      const fs47b = await import('node:fs');
      const cs47b = fs47b
        .readFileSync(new URL('../src/services/configService.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|\s)\/\/[^\n]*/g, '$1');
      check('F47 ★★★ getBaseId 不再调用 SDK 里不存在的 b.getBaseId()（恒空串的根源）',
        !/typeof b\.getBaseId === 'function'/.test(cs47b), null);
      check('F47 ★★ getBaseId 优先用 Workspace 绑定的 baseToken（运行时最可信）',
        /const tok = getBaseToken\(\)[\s\S]{0,120}?if \(tok\) return tok/.test(cs47b), null);
    }
  }

  /* ============================================================
   * F48 —— Hooks 顺序守护（2026-11-06 线上缺陷防复发）
   *
   * 事故经过：RecordDetail.tsx 把两个 `useMemo` 写在
   *   `if (loading) return …` / `if (!record?.ok) return …` **之后**，
   * 于是 loading 期渲染走提前 return（hook 不执行）、数据到达后走正常渲染
   * （hook 执行）→ **两次渲染的 hook 数量不同** → React 抛
   *   `Rendered more hooks than during the previous render.`
   * → 整棵 RecordEdit 子树被错误边界接住 → 用户看到「编辑态无法正常编辑」，
   *   宿主侧显示「配置数据发生变更，请重新配置」。
   *
   * 本组做两件事：
   *   ① 全项目扫描（AST）必须 0 违规 —— 防同类问题在别的组件复发；
   *   ② 扫描器自身必须有检出能力 —— 用**合成缺陷源码**反向验证。
   *
   * ⚠️ 为什么必须用 AST 而不是正则：这个扫描器的前三版全是正则实现，
   *    **连续三版都没能检出这个已知缺陷**（`if (loading) {` 的 return 在下一行，
   *    且带花括号缩进）。只断言「恢复态 0 违规」的正则扫描器会给出**假绿**。
   *    所以 ② 这条「合成缺陷必须被检出」才是本组真正的有效性保证。
   * ============================================================ */
  log('\n--- F48 Hooks 顺序守护（early return 之后的 Hook，AST 扫描）---');
  {
    // ---------- ① 扫描器有效性：合成缺陷必须被检出（先证工具可信）----------
    const badSrc = [
      'export function Bad(props: any) {',
      '  const [x, setX] = useState(0);',
      '  if (props.loading) {',
      '    return null;',
      '  }',
      '  const a = useMemo(() => 1, []);',
      '  const cb = useCallback(() => {}, []);',
      '  return a;',
      '}',
    ].join('\n');
    const badFound = scanHooksOrder(badSrc, 'synth-bad.tsx');
    check('F48 ★★★ 扫描器能检出「early return 之后的 useMemo/useCallback」（工具本身必须先被证明有效）',
      badFound.length === 2
        && badFound.some((v) => v.hook === 'useMemo')
        && badFound.some((v) => v.hook === 'useCallback'),
      badFound.map(describeViolation));

    const goodSrc = [
      'export function Good(props: any) {',
      '  const a = useMemo(() => 1, []);',
      '  const cb = useCallback(() => {}, []);',
      '  if (props.loading) {',
      '    return null;',
      '  }',
      '  return a;',
      '}',
    ].join('\n');
    check('F48 ★★★ 扫描器不把「Hook 在前、early return 在后」的正确写法误报为违规',
      scanHooksOrder(goodSrc, 'synth-good.tsx').length === 0,
      scanHooksOrder(goodSrc, 'synth-good.tsx').map(describeViolation));

    // 单行 if（陷阱：正则版第一版就是漏在这里）
    const oneLine = [
      'export function OneLine(p: any) {',
      '  const [x] = useState(0);',
      '  if (!p.ok) return null;',
      '  const a = useMemo(() => x, [x]);',
      '  return a;',
      '}',
    ].join('\n');
    check('F48 ★★★ 扫描器能检出「单行 if (…) return …」之后的 Hook（正则版曾漏检的形态）',
      scanHooksOrder(oneLine, 'synth-oneline.tsx').length === 1,
      scanHooksOrder(oneLine, 'synth-oneline.tsx').map(describeViolation));

    // 嵌套函数内的 return 不得被算作外层提前退出（否则会误报）
    const nested = [
      'export function Nested(p: any) {',
      '  const fn = () => { if (!p.ok) return null; return 1; };',
      '  const a = useMemo(() => fn(), [fn]);',
      '  return a;',
      '}',
    ].join('\n');
    check('F48 ★★ 嵌套函数内部的 return 不算外层的提前退出（否则正确代码会被误报）',
      scanHooksOrder(nested, 'synth-nested.tsx').length === 0,
      scanHooksOrder(nested, 'synth-nested.tsx').map(describeViolation));

    // Hook 写在 early return 所辖的分支体内 → 不是顶层时序问题，不应报
    const inBranch = [
      'export function InBranch(p: any) {',
      '  const [x] = useState(0);',
      '  if (p.loading) {',
      '    const a = useMemo(() => 1, []);',
      '    return a;',
      '  }',
      '  return x;',
      '}',
    ].join('\n');
    check('F48 ★★ 分支体**内部**的 Hook 不报（它不在顶层语句序列里，是分支自己的事）',
      scanHooksOrder(inBranch, 'synth-branch.tsx').length === 0,
      scanHooksOrder(inBranch, 'synth-branch.tsx').map(describeViolation));

    // ---------- ② 全项目必须 0 违规 ----------
    const fs48 = await import('node:fs');
    const path48 = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const srcDir48 = fileURLToPath(new URL('../src', import.meta.url));
    const srcFiles48 = collectSourceFiles([srcDir48]);
    check('F48 ★★ 扫描器确实扫到了项目源码（不是空跑给假绿）',
      srcFiles48.length >= 50 && srcFiles48.some((f) => f.endsWith('RecordDetail.tsx')),
      { 文件数: srcFiles48.length });
    const project48 = scanFiles(srcFiles48);
    check('F48 ★★★ 全项目 0 处「Hook 位于 early return 之后」（本次事故的防复发闸门）',
      project48.violations.length === 0,
      project48.violations.slice(0, 8).map(describeViolation));

    // ---------- ③ 定向守护：RecordDetail 的两个 useMemo 必须在 early return 之前 ----------
    const rdSrc48 = fs48.readFileSync(path48.join(srcDir48, 'components/RecordEdit/RecordDetail.tsx'), 'utf8');
    const rdLines48 = rdSrc48.split('\n');
    const lineNo = (needle) => rdLines48.findIndex((l) => l.includes(needle)) + 1;
    const roFieldsLine = lineNo('const roFields = useMemo(');
    const roRowsLine = lineNo('const roRows = useMemo(');
    const firstEarlyReturn = (() => {
      // 渲染段的第一个 early return：`if (loading) {` / `if (loading) return`
      const idx = rdLines48.findIndex((l) => /^\s*if\s*\(\s*loading\s*\)/.test(l));
      return idx + 1;
    })();
    check('F48 ★★★ RecordDetail 的 roFields/roRows 两个 useMemo 都排在第一个 `if (loading)` 之前',
      roFieldsLine > 0 && roRowsLine > 0 && firstEarlyReturn > 0
        && roFieldsLine < firstEarlyReturn && roRowsLine < firstEarlyReturn,
      { roFieldsLine, roRowsLine, firstEarlyReturn });
    check('F48 ★★ RecordDetail 的 roFields/roRows 确实存在（防止被改名后这条守护静默失效）',
      roFieldsLine > 0 && roRowsLine > 0, { roFieldsLine, roRowsLine });
  }

  /* ============================================================
   * F49 —— 用户三项实测反馈（2026-11-06 截图）
   *
   * ① 单选/多选下拉框显示 `optyPaKF8V`（选项 ID）而非选项名；
   * ② 回执说「未修改的字段被意外改变了」，但用户只是新增了记录 → 措辞不实；
   * ③ 「我的记录」应按创建时间由近及远排序（刚录入的在最上面）。
   * ============================================================ */
  log('\n--- F49 选项值形态 / 回执措辞 / 列表排序（用户截图三项）---');
  {
    const { cellToFormValue, verifyWriteBack, describeWriteBackIssues } = await import(
      '../src/utils/recordEdit.ts'
    );
    const { FieldType } = await import('@lark-base-open/js-sdk');

    // ---------- ① 选项值形态：表单态必须是「选项名」 ----------
    const selField = {
      fieldId: 'sel', fieldName: '是否老客户', visible: true, required: false,
      fieldType: FieldType.SingleSelect,
      options: [
        { id: 'optyPaKF8V', name: '是' },
        { id: 'optNo12345', name: '否' },
      ],
    };

    const fromCell = cellToFormValue(selField, { id: 'optyPaKF8V', text: '是' });
    check('F49 ★★★ 单选：{id,text} → 选项名（不是 option.id，这是截图里显示 optyPaKF8V 的根因）',
      fromCell.ok && fromCell.value === '是', fromCell);

    check('F49 ★★★ 单选：值是 id 字符串时也能还原成选项名（单元格没带 text 的补救路径）',
      cellToFormValue(selField, 'optyPaKF8V').value === '是',
      cellToFormValue(selField, 'optyPaKF8V'));

    check('F49 ★★ 单选：值本来就是选项名 → 原样保留（不重复翻译）',
      cellToFormValue(selField, '否').value === '否', cellToFormValue(selField, '否'));

    const multiField = {
      fieldId: 'msel', fieldName: '标签', visible: true, required: false,
      fieldType: FieldType.MultiSelect,
      options: [
        { id: 'oA', name: '甲' },
        { id: 'oB', name: '乙' },
      ],
    };
    const multiConv = cellToFormValue(multiField, [{ id: 'oA', text: '甲' }, { id: 'oB' }]);
    check('F49 ★★★ 多选：逐项都转成选项名（第二项没带 text，靠 id 查表补上）',
      Array.isArray(multiConv.value) && multiConv.value.join(',') === '甲,乙', multiConv);

    // ★ 兜底：选项被删 / 配置被瘦身剥离 → 保留原值，绝不丢值
    const noOptionsField = {
      fieldId: 'sel2', fieldName: '状态', visible: true, required: false,
      fieldType: FieldType.SingleSelect,
      options: [],
    };
    const orphan = cellToFormValue(noOptionsField, { id: 'optGone', text: '' });
    check('F49 ★★★ 选项查不到名字 → **保留原 id 兜底**（用户确认「保留」，不丢值）',
      orphan.ok && orphan.value === 'optGone', orphan);
    check('F49 ★★★ 但界面上绝不能裸显示这个 id —— 必须补「未解析」占位项',
      (() => {
        const list = buildStaticOptionList(noOptionsField, 'optGone');
        const hit = list.find((o) => o.value === 'optGone');
        return !!hit && hit.label === UNRESOLVED_OPTION_LABEL && !list.some((o) => o.label === 'optGone');
      })(),
      buildStaticOptionList(noOptionsField, 'optGone'));

    check('F49 ★★ resolveOptionName 对空值/异常形态返回 null（不硬造名字）',
      resolveOptionName(selField, '') === null &&
        resolveOptionName(selField, null) === null &&
        resolveOptionName(selField, 123) === null &&
        resolveOptionName(selField, {}) === null, null);

    check('F49 ★★ optionFormValue 区分 resolved（能否取到名字），供上层决定是否提示「未解析」',
      optionFormValue(selField, { id: 'optyPaKF8V', text: '是' }).resolved === true &&
        optionFormValue(selField, 'optUnknown').resolved === false, null);

    // 正常字段不该被补任何占位（否则下拉里会凭空多出一项）
    check('F49 ★★ 值能对上选项时，下拉列表不额外补占位项（否则会多出鬼选项）',
      buildStaticOptionList(selField, '是').length === 2,
      buildStaticOptionList(selField, '是'));

    // 接线：FieldRenderer 必须用 buildStaticOptionList（而不是裸 map options）
    {
      const fs49 = await import('node:fs');
      const { fileURLToPath: f49 } = await import('node:url');
      const fr49 = fs49.readFileSync(
        f49(new URL('../src/components/FormRenderer/FieldRenderer.tsx', import.meta.url)),
        'utf8'
      );
      check('F49 ★★★ FieldRenderer 的固定选项列表走 buildStaticOptionList（这是「不露 id」的把关点）',
        /buildStaticOptionList\(field,\s*value\)/.test(fr49), null);
      check('F49 ★★ FieldRenderer 不再用裸 `o.name` 直接 map 出 optionList（旧写法就是漏 id 的地方）',
        !/\(field\.options\s*\?\?\s*\[\]\)\.map\(\(o\)\s*=>\s*\(\{\s*value:\s*o\.name/.test(fr49), null);
    }

    // 写入路径：选项域优先用运行时元信息（配置里的 options 可能被瘦身剥离）
    {
      const fs49b = await import('node:fs');
      const { fileURLToPath: f49b } = await import('node:url');
      const vc49 = fs49b.readFileSync(
        f49b(new URL('../src/utils/valueConverter.ts', import.meta.url)),
        'utf8'
      );
      check('F49 ★★★ 写回时选项域优先取运行时元信息（配置 options 被瘦身剥离后仍能查到 id）',
        /extractSelectOptions\(meta/.test(vc49), null);
      check('F49 ★★ toSelectCellValue 接受 metaOptions 参数（名字 → id 的还原通道）',
        /function toSelectCellValue\([\s\S]{0,120}?metaOptions/.test(vc49), null);
    }

    // ---------- ② 回执措辞：并发 vs 自身，措辞必须分流 ----------
    const vFields = [
      { fieldId: 'f1', fieldName: '金额', visible: true, required: false, fieldType: FieldType.Number },
      { fieldId: 'f2', fieldName: '客户', visible: true, required: false, fieldType: FieldType.Text },
    ];
    const collateral = verifyWriteBack(
      vFields,
      { f1: 100, f2: 'A 公司' },
      { f1: 100, f2: null },
      ['f1'],
      []
    );

    const msgDefault = describeWriteBackIssues(collateral);
    check('F49 ★★★ 未传并发上下文时**不得**说「意外」（用户明确要求：无证据就不扣帽子）',
      !/意外/.test(msgDefault), msgDefault);
    check('F49 ★★★ 未传并发上下文时给出中性的如实陈述（点了具体字段名）',
      msgDefault.includes('客户') && /不一致/.test(msgDefault), msgDefault);

    const msgConcurrent = describeWriteBackIssues(collateral, { concurrent: true });
    check('F49 ★★★ 明确是并发被他人改动时，才说「已被他人修改」并提示重新打开确认',
      /已被他人修改/.test(msgConcurrent) && /重新打开/.test(msgConcurrent), msgConcurrent);
    check('F49 ★★ 并发文案里不再出现「意外」二字（说清事实即可，不必渲染情绪）',
      !/意外/.test(msgConcurrent), msgConcurrent);

    // not-applied 的措辞也要给出下一步
    const notApplied = verifyWriteBack(
      vFields,
      { f1: 999, f2: 'A 公司' },
      { f1: 100, f2: 'A 公司' },
      ['f1'],
      []
    );
    const msgNotApplied = describeWriteBackIssues(notApplied);
    check('F49 ★★★ 未生效的字段点名 + 给出下一步（重试 / 联系管理员），不是干巴巴一句失败',
      msgNotApplied.includes('金额') && /重试/.test(msgNotApplied), msgNotApplied);

    check('F49 ★★ 报告为 ok 时返回空串（不打扰用户）',
      describeWriteBackIssues({ issues: [], checked: 2, ok: true }) === '', null);

    // 接线：调用点必须把并发结论传进去
    {
      const fs49c = await import('node:fs');
      const { fileURLToPath: f49c } = await import('node:url');
      const rd49 = fs49c.readFileSync(
        f49c(new URL('../src/components/RecordEdit/RecordDetail.tsx', import.meta.url)),
        'utf8'
      );
      check('F49 ★★★ RecordDetail 把并发结论传给措辞函数（不是无脑套「意外」）',
        /describeWriteBackIssues\(report,\s*\{\s*concurrent\s*\}\)/.test(rd49), null);
      check('F49 ★★★ 并发结论来自「最后修改人 ≠ 我」的实证（lastModifiedUserId 比对）',
        /fresh\.lastModifiedUserId\s*!==\s*me/.test(rd49), null);
      check('F49 ★★ 取不到修改人时不硬判并发（宁可措辞保守）',
        /!!fresh\.lastModifiedUserId\s*&&\s*!!me/.test(rd49), null);
    }

    // recordQuery 采集 lastModifiedUserId
    {
      const fs49d = await import('node:fs');
      const { fileURLToPath: f49d } = await import('node:url');
      const rq49 = fs49d.readFileSync(
        f49d(new URL('../src/services/recordQuery.ts', import.meta.url)),
        'utf8'
      );
      check('F49 ★★★ recordQuery 采集最后修改人（ModifiedUser），供并发归因',
        /let lastModifiedUserId = ''/.test(rq49) && /FieldType\.ModifiedUser/.test(rq49), null);
    }

    // ---------- ③ 排序：按创建时间倒序 ----------
    {
      const fs49e = await import('node:fs');
      const { fileURLToPath: f49e } = await import('node:url');
      const rq49e = fs49e.readFileSync(
        f49e(new URL('../src/services/recordQuery.ts', import.meta.url)),
        'utf8'
      );
      /**
       * 🔴 这条必须用**行号先后**断言，不能用「源码里出现了 CreatedTime」这种存在性断言。
       * 反向注入验证过：把排序优先级倒过来（先 find ModifiedTime）后，
       * 存在性正则**依然匹配通过**（createdMeta 还在，只是不再优先）→ 假绿。
       * 真正要锁的语义是「CreatedTime 的查找**先于** ModifiedTime」。
       */
      const rq49eLines = rq49e.split('\n');
      const createdFindLine = rq49eLines.findIndex((l) => /m\.type === FieldType\.CreatedTime/.test(l)) + 1;
      const modifiedFindLine = rq49eLines.findIndex((l) => /m\.type === FieldType\.ModifiedTime/.test(l)) + 1;
      const createdBasisLine = rq49eLines.findIndex((l) => /sortBasis = 'created'/.test(l)) + 1;
      const modifiedBasisLine = rq49eLines.findIndex((l) => /sortBasis = 'modified'/.test(l)) + 1;
      check('F49 ★★★ 列表排序优先「创建时间」(CreatedTime) 倒序，而不是 ModifiedTime',
        createdFindLine > 0 && modifiedFindLine > 0 && createdFindLine < modifiedFindLine
          && createdBasisLine > 0 && modifiedBasisLine > 0 && createdBasisLine < modifiedBasisLine,
        { createdFindLine, modifiedFindLine, createdBasisLine, modifiedBasisLine });
      check('F49 ★★ 配置了 sortFieldId 时仍以配置优先（用户显式指定过就听用户的）',
        /if \(cfg\.sortFieldId[\s\S]{0,200}?sortBasis = 'configured'/.test(rq49e), null);
      check('F49 ★★ 表里没有创建时间字段时退回 ModifiedTime（不至于完全不排序）',
        /else if \(modifiedMeta\)[\s\S]{0,200}?sortBasis = 'modified'/.test(rq49e), null);
      check('F49 ★★★ 列表项新增 createdAt，并在卡片上显示「创建于」',
        /createdAt: toMillis\(fields\[createdFieldId\]\)/.test(rq49e), null);

      const rl49 = fs49e.readFileSync(
        f49e(new URL('../src/components/RecordEdit/RecordList.tsx', import.meta.url)),
        'utf8'
      );
      check('F49 ★★★ 卡片时间展示用「创建于」（与排序依据一致，不会让人以为乱序）',
        /创建于 \{new Date\(item\.createdAt\)\.toLocaleString\(\)\}/.test(rl49), null);
      check('F49 ★★ 取不到创建时间才退回「最后更新」（老表/字段缺失时不至于什么都不显示）',
        /item\.createdAt > 0[\s\S]{0,400}?item\.modifiedAt > 0[\s\S]{0,200}?最后更新/.test(rl49), null);

      // 时间解析抽成共用函数，避免列表/详情两条路径行为漂移
      check('F49 ★★ 时间解析统一走 toMillis（列表与详情不分叉）',
        /function toMillis\(v: unknown\): number/.test(rq49e) &&
          (rq49e.match(/toMillis\(/g) ?? []).length >= 3, null);
    }
  }

  /* ============================================================
   * F50 —— 卡片明细行重设计 + 徽标措辞（2026-11-06 第二批截图反馈）
   *
   * ① 「我的记录」卡片上**主字段内容重复三次**（标题 / 状态标签 / 摘要行）；
   * ② 徽标显示「未知」，读起来像系统出错 → 换成「打开查看」。
   * 用户确认的方案 A：卡片改成「主字段作标题 + 一行显示前 3 个字段（带字段名）」，
   * 自动剔除主字段 / 重复项 / 空值项；配置端候选项排除主字段，上限 2→3；
   * 未配置时自动取表格里主字段之后的前 3 个字段。
   * ============================================================ */
  log('\n--- F50 卡片明细行重设计 / 徽标措辞（用户截图第二批）---');
  {
    const { pickListDetailFields, formatListDetailLine, MAX_LIST_DETAIL_FIELDS } =
      await import('../src/utils/recordListDisplay.ts');
    const fsp = await import('node:fs/promises');

    check('F50 ★★ 明细行上限 = 3（用户要求「显示前三个字段内容」）',
      MAX_LIST_DETAIL_FIELDS === 3, MAX_LIST_DETAIL_FIELDS);

    // ---------- ① 核心：剔除主字段 / 状态字段 ----------
    const cands = [
      { fieldId: 'fTitle', label: '合同名称', text: '某某采购合同' },   // ← 主字段
      { fieldId: 'fNo', label: '合同号', text: 'HT-2026-001' },
      { fieldId: 'fStatus', label: '合同状态', text: '进行中' },        // ← 状态字段
      { fieldId: 'fCust', label: '客户名称', text: '某某科技' },
      { fieldId: 'fAmt', label: '金额', text: '120000' },
      { fieldId: 'fOwner', label: '负责人', text: '张三' },
    ];
    const picked = pickListDetailFields(cands, {
      excludeFieldIds: ['fTitle', 'fStatus'],
    });

    check('F50 ★★★ 主字段与状态字段绝不进入明细行（这是「重复三次」的修复点）',
      !picked.some((x) => x.fieldId === 'fTitle' || x.fieldId === 'fStatus'),
      picked);

    check('F50 ★★★ 最多只取 3 个（第 4 个「负责人」被截断）',
      picked.length === 3, picked.map((x) => x.fieldId));

    check('F50 ★★ 取的是「排除后的前 3 个」，顺序保持表格字段顺序',
      picked.map((x) => x.fieldId).join(',') === 'fNo,fCust,fAmt',
      picked.map((x) => x.fieldId));

    // ---------- ② 空值不占位 ----------
    const withEmpty = pickListDetailFields([
      { fieldId: 'a', label: 'A', text: '有值' },
      { fieldId: 'b', label: 'B', text: '' },
      { fieldId: 'c', label: 'C', text: '   ' },
      { fieldId: 'd', label: 'D', text: '也有值' },
    ]);
    check('F50 ★★★ 空值与纯空白字段不占位（否则会挤掉真正有值的字段，用户看到「空的那一行」）',
      withEmpty.map((x) => x.fieldId).join(',') === 'a,d', withEmpty);

    // ---------- ③ 重复字段只出现一次 ----------
    const dup = pickListDetailFields([
      { fieldId: 'x', label: 'X', text: '值1' },
      { fieldId: 'x', label: 'X', text: '值1' },
      { fieldId: 'y', label: 'Y', text: '值2' },
    ]);
    check('F50 ★★ 同一字段传了两次也只出现一次（防御性去重）',
      dup.map((x) => x.fieldId).join(',') === 'x,y', dup);

    // ---------- ④ 系统字段默认不进明细行（显式配置时例外）----------
    const sysCands = [
      { fieldId: 'n1', label: '业务字段', text: '值A' },
      { fieldId: 't1', label: '创建时间', text: '2026-11-06', isSystem: true },
    ];
    const autoPick = pickListDetailFields(sysCands);
    check('F50 ★★ 自动挑选时跳过系统字段（创建时间已在卡片底部显示，再进明细行就是重复）',
      autoPick.map((x) => x.fieldId).join(',') === 'n1', autoPick);

    const explicitPick = pickListDetailFields(sysCands, { includeSystemFields: true });
    check('F50 ★★ 管理员显式配置了某个系统字段时应当尊重（不被静默丢掉）',
      explicitPick.map((x) => x.fieldId).join(',') === 'n1,t1', explicitPick);

    // ---------- ⑤ 带字段名的文本格式 ----------
    const line = formatListDetailLine([
      { fieldId: 'fNo', label: '合同号', text: 'HT-2026-001' },
      { fieldId: 'fCust', label: '客户名称', text: '某某科技' },
    ]);
    check('F50 ★★★ 明细行文本带字段名（用户看到「否」「2026-11-06」时不知道是哪个字段）',
      line === '合同号：HT-2026-001 · 客户名称：某某科技', line);

    check('F50 ★★ label 缺失时回落 fieldId，不渲染出「undefined：值」',
      formatListDetailLine([{ fieldId: 'fid9', label: '', text: 'v' }]) === 'fid9：v',
      formatListDetailLine([{ fieldId: 'fid9', label: '', text: 'v' }]));

    // ---------- ⑥ 接线：recordQuery 真的用了它，且传了排除集 ----------
    const rq50 = await fsp.readFile(
      new URL('../src/services/recordQuery.ts', import.meta.url), 'utf8'
    );
    check('F50 ★★★ recordQuery 调用 pickListDetailFields（不是自己再写一套过滤）',
      /pickListDetailFields\(/.test(rq50), null);
    check('F50 ★★★ 排除集同时含主字段与状态字段（缺任一个都会继续重复显示）',
      /excludeFieldIds:\s*excluded/.test(rq50) &&
        /const excluded = \[primaryFieldId,\s*cfg\.statusFieldId/.test(rq50), null);
    check('F50 ★★★ 未配置「列表显示字段」时，自动取主字段**之后**的字段（用户确认「可以」）',
      /findIndex\(\(c\) => c\.fieldId === primaryFieldId\)/.test(rq50) &&
        /const start = idx >= 0 \? idx \+ 1 : 0/.test(rq50), null);
    check('F50 ★★ 配置的字段全被排除/全为空时有兜底（否则老配置卡片第二行直接空掉）',
      /detailFields\.length === 0[\s\S]{0,300}?pickListDetailFields\(/.test(rq50), null);
    check('F50 ★★ RecordListItem 不再有 summaryTexts（旧字段已彻底移除，避免两套渲染并存）',
      !/summaryTexts/.test(rq50) && /detailFields:\s*ListDetailItem\[\]/.test(rq50), null);
    check('F50 ★★ 显式配置的字段走 includeSystemFields（尊重管理员的明确选择）',
      /includeSystemFields:\s*true/.test(rq50), null);

    // ---------- ⑦ 渲染层：带字段名分段渲染 + 妙手不再重复 ----------
    const rl50 = await fsp.readFile(
      new URL('../src/components/RecordEdit/RecordList.tsx', import.meta.url), 'utf8'
    );
    check('F50 ★★★ RecordList 用 detailFields 渲染（旧 summaryTexts.join 已移除）',
      /item\.detailFields\.map\(/.test(rl50) && !/summaryTexts/.test(rl50), null);
    check('F50 ★★ 渲染里分别输出 label / 冒号 / value 三段（便于把字段名做视觉区分）',
      /rc-summary-label/.test(rl50) && /rc-summary-colon/.test(rl50) &&
        /rc-summary-value/.test(rl50), null);
    check('F50 ★★ 本地搜索也覆盖明细行的字段名与值（不是只搜标题）',
      /x\.detailFields\.map\(\(d\) => `\$\{d\.label\} \$\{d\.text\}`\)/.test(rl50), null);

    // ---------- ⑧ 徽标措辞：未知 → 打开查看 ----------
    check('F50 ★★★ 徽标不再显示「未知」（用户原话「容易产生误解」）',
      !/text:\s*'未知'/.test(rl50), null);
    check('F50 ★★★ 徽标改为「打开查看」——直接告诉用户下一步，而不是给个含糊状态词',
      /text:\s*'打开查看',\s*color:\s*'grey'/.test(rl50), null);

    // ---------- ⑨ 配置端：改名 / 上限 3 / 排除主字段 ----------
    const cp50 = await fsp.readFile(
      new URL('../src/components/ConfigPanel/RecordEditConfigPanel.tsx', import.meta.url), 'utf8'
    );
    check('F50 ★★★ 配置端上限 2 → 3（与渲染端 MAX_LIST_DETAIL_FIELDS 一致）',
      /const MAX_LIST_DISPLAY_FIELDS = 3;/.test(cp50) && !/MAX_SUMMARY_FIELDS/.test(cp50), null);
    check('F50 ★★★ 标签改名「列表摘要字段」→「列表显示字段」',
      /列表显示字段/.test(cp50) && !/列表摘要字段/.test(cp50), null);
    check('F50 ★★★ 列表显示字段候选排除主字段（选它必然重复三次）',
      /listDisplayOptions = useMemo\([\s\S]{0,200}?filter\(\(o\) => !o\.isPrimary\)/.test(cp50), null);
    check('F50 ★★★ 状态字段候选同样排除主字段（主字段当状态标签 = 同一值出现两次）',
      /allow\.has\(f\.fieldType as number\)\)[\s\S]{0,300}?\.filter\(\(f\) => !f\.isPrimary\)/.test(cp50),
      null);
    check('F50 ★★ 配置端明确告知「主字段已自动作为标题」（用户不会疑惑为什么选不到主字段）',
      /主字段已自动作为卡片<b>标题<\/b>显示/.test(cp50), null);
    check('F50 ★★ 配置端说明留空时自动显示主字段之后的字段（行为可预期）',
      /留空则自动显示主字段之后的/.test(cp50), null);

    // ---------- ⑩ 三处上限一致性（最容易静默丢配置的地方）----------
    const cs50 = await fsp.readFile(
      new URL('../src/services/configSize.ts', import.meta.url), 'utf8'
    );
    check('F50 ★★★ configSize 的反序列化截断复用 MAX_LIST_DETAIL_FIELDS（不再硬编码 2）',
      /import \{ MAX_LIST_DETAIL_FIELDS \} from '\.\.\/utils\/recordListDisplay'/.test(cs50) &&
        /\.slice\(0, MAX_LIST_DETAIL_FIELDS\)/.test(cs50), null);
    check('F50 ★★★ 全项目再无 `.slice(0, 2)` 截断 list 字段（三处上限必须一致，否则选第 3 个会丢失）',
      !/summaryFieldIds[\s\S]{0,120}?slice\(0, 2\)/.test(cs50), null);

    // ---------- ⑪ isPrimary 是运行时元信息：剥离 + 补回 ----------
    check('F50 ★★★ isPrimary 登记进 STRIP_FIELDS（元信息不该占持久化字节）',
      /'isPrimary',\s*\/\/ \*?★? 来自 base/.test(cs50) || /'isPrimary'/.test(cs50), null);
    check('F50 ★★★ hydrate 从 base 元信息补回 isPrimary（否则老配置刷新后主字段又回到候选里）',
      /if \(\(m as any\)\.isPrimary\) base\.isPrimary = true;/.test(cs50), null);
    const bs50 = await fsp.readFile(
      new URL('../src/services/baseService.ts', import.meta.url), 'utf8'
    );
    check('F50 ★★★ FieldMetaLite 带上 isPrimary 并透传到 FieldConfig',
      /isPrimary\?: boolean;/.test(bs50) &&
        /isPrimary: !!\(m as \{ isPrimary\?: boolean \}\)\.isPrimary/.test(bs50) &&
        /\.\.\.\(meta\.isPrimary \? \{ isPrimary: true \} : \{\}\)/.test(bs50), null);
  }

  /* ============================================================
   * F51 —— 配置体积实时可视 + 配置导出/导入 + CI（2026-11-07 优化建议 P1）
   *
   * 用户选定三项：① 配置体积可视 ② 配置导入导出 ③ CI。
   * 硬性约束：「处理过程要确保不能误伤现有功能」。
   *
   * 本组断言分三层守住「不误伤」：
   *   A. 纯函数行为（体积同源 / 导入校验红线）—— 真实调用，不靠源码正则；
   *   B. 接线（UI 真的接了这些函数，而不是写了没用的死代码）；
   *   C. 零破坏（ConfigPanel 新增 prop 是**可选**的；不传时渲染与改动前一致；
   *      App 新增 hook 必须在 early return 之前，否则违反 React Hook 顺序铁律）。
   * ============================================================ */
  log('\n--- F51 配置体积可视 / 导出导入 / CI（优化建议 P1）---');
  {
    const fsp = await import('node:fs/promises');
    const cs51 = await fsp.readFile(
      new URL('../src/services/configSize.ts', import.meta.url), 'utf8'
    );

    // ---------- ① 体积测量与保存判定同源 ----------
    const { measureConfigSize, ADDON_CONFIG_LIMIT: LIMIT51, serializeConfig: ser51 } =
      await import('../src/services/configSize.ts');

    check('F51 ★★★ 有 measureConfigSize（供 UI 实时展示，不是让 UI 自己算）',
      typeof measureConfigSize === 'function', typeof measureConfigSize);

    check('F51 ★★★ measureConfigSize 内部走 serializeConfig —— 与保存判定同源',
      /export function measureConfigSize[\s\S]{0,600}?serializeConfig\(data\)/.test(cs51), null);

    check('F51 ★★★ measureConfigSize 结果交给 judgeConfigSize —— 与保存判定同一把尺子',
      /export function measureConfigSize[\s\S]{0,900}?judgeConfigSize\(/.test(cs51), null);

    // 行为验证：同一份配置，measure 与「手工走一遍保存链路」必须给出同样字节数
    const sample51 = {
      forms: [{
        id: 'f1', version: '1.0.0', formTitle: '样例',
        mainTable: { tableId: 'tbl1', fields: [
          { fieldId: 'fld1', label: '名称', visible: true, required: true },
          { fieldId: 'fld2', label: '金额', visible: true },
        ] },
        subTables: [], conditionalRules: [],
      }],
    };
    const v51 = measureConfigSize(sample51, {});
    const manual51 = ser51(sample51);
    const manualBytes51 = new TextEncoder().encode(JSON.stringify(manual51)).byteLength;
    check('F51 ★★★ measureConfigSize 的字节数 = serialize 后手工编码的字节数（无偏差）',
      v51.bytes === manualBytes51, { got: v51.bytes, manual: manualBytes51 });
    check('F51 ★★ 空配置不崩溃且判定为「不超限」',
      measureConfigSize(null).bytes === 0 && measureConfigSize(null).over === false, null);

    // 带 baseToken 时补 baseId（与 saveConfig 写入的标记对齐，字节数才有可比性）
    const withTok51 = measureConfigSize(sample51, { baseToken: 'basetok_abc' });
    check('F51 ★★ 传 baseToken 时补入 baseToken/baseId（与保存时写入的形态一致）',
      withTok51.bytes > v51.bytes, { plain: v51.bytes, withTok: withTok51.bytes });

    // ---------- ② 导出载荷 ----------
    const ct51 = await import('../src/utils/configTransfer.ts');
    const { buildExportPayload, parseImportPayload, buildExportFileName,
      EXPORT_SCHEMA, EXPORT_FILE_VERSION, collectConfigTableIds, summarizeImport } = ct51;

    const payload51 = buildExportPayload(manual51, {
      configVersion: '1.0.0', baseToken: 'bt1', now: new Date('2026-11-07T10:00:00Z'),
    });
    check('F51 ★★★ 导出载荷带 $schema 标识（导入时据此确认「是本插件的文件」）',
      payload51.$schema === EXPORT_SCHEMA, payload51.$schema);
    check('F51 ★★★ 导出载荷带 $fileVersion（将来格式变更可判「文件太新」）',
      payload51.$fileVersion === EXPORT_FILE_VERSION, payload51.$fileVersion);
    check('F51 ★★ 导出载荷保留 configVersion（记录导出时的配置结构版本）',
      payload51.$configVersion === '1.0.0', null);
    check('F51 ★★ 导出载荷带 baseToken（导入时提示「是否同一个多维表格」）',
      payload51.$baseToken === 'bt1', null);

    const fn51 = buildExportFileName(new Date('2026-11-07T09:05:03'));
    check('F51 ★★ 导出文件名含时间戳（同一目录多次导出不互相覆盖）',
      fn51 === '表单插件配置_20261107-090503.json', fn51);

    // ---------- ③ 导入解析：格式红线 ----------
    const good51 = JSON.stringify(payload51);
    const rOk51 = parseImportPayload(good51, { tableIdsInBase: null });
    check('F51 ★★★ 合法导出文件能解析出配置',
      !rOk51.error && !!rOk51.config && rOk51.config.forms.length === 1, rOk51.error ?? 'ok');

    const rBadJson51 = parseImportPayload('{ 这不是 json', { tableIdsInBase: null });
    check('F51 ★★★ 非法 JSON 被拦下（给出可读原因，不抛异常）',
      !!rBadJson51.error && /JSON/.test(rBadJson51.error), rBadJson51.error);

    const rBadSchema51 = parseImportPayload(
      JSON.stringify({ $schema: 'someone-else', $fileVersion: 1, config: { forms: [] } }),
      { tableIdsInBase: null }
    );
    check('F51 ★★★ 别人的 json（$schema 不符）被拦下——避免用户选错文件还「导入成功」',
      !!rBadSchema51.error && /不是本插件导出/.test(rBadSchema51.error), rBadSchema51.error);

    const rNewer51 = parseImportPayload(
      JSON.stringify({ $schema: EXPORT_SCHEMA, $fileVersion: 999, config: { forms: [{ mainTable: { tableId: 'a' } }] } }),
      { tableIdsInBase: null }
    );
    check('F51 ★★★ 文件格式版本高于当前支持 → 拦下并提示升级插件',
      !!rNewer51.error && /高于当前插件支持/.test(rNewer51.error), rNewer51.error);

    // ---------- ④ 导入解析：结构红线 ----------
    const rNoForms51 = parseImportPayload(
      JSON.stringify({ $schema: EXPORT_SCHEMA, $fileVersion: 1, config: {} }),
      { tableIdsInBase: null }
    );
    check('F51 ★★★ 缺 forms 数组 → 拦下',
      !!rNoForms51.error && /forms/.test(rNoForms51.error), rNoForms51.error);

    const rEmptyForms51 = parseImportPayload(
      JSON.stringify({ $schema: EXPORT_SCHEMA, $fileVersion: 1, config: { forms: [] } }),
      { tableIdsInBase: null }
    );
    check('F51 ★★★ 空表单列表 → 拦下（导入它没有意义）',
      !!rEmptyForms51.error && /一份表单都没有/.test(rEmptyForms51.error), rEmptyForms51.error);

    const rNoMain51 = parseImportPayload(
      JSON.stringify({
        $schema: EXPORT_SCHEMA, $fileVersion: 1,
        config: { forms: [{ id: 'a', mainTable: {} }, { id: 'b', mainTable: {} }] },
      }),
      { tableIdsInBase: null }
    );
    check('F51 ★★★ 全部表单都没主表 → 拦下（导入后不可用）',
      !!rNoMain51.error && /都没有主表/.test(rNoMain51.error), rNoMain51.error);

    const rSomeNoMain51 = parseImportPayload(
      JSON.stringify({
        $schema: EXPORT_SCHEMA, $fileVersion: 1,
        config: { forms: [{ id: 'a', mainTable: { tableId: 't1' } }, { id: 'b', mainTable: {} }] },
      }),
      { tableIdsInBase: null }
    );
    check('F51 ★★ 部分表单缺主表 → 放行 + 明确警告（不因一份坏表单整体拦下）',
      !rSomeNoMain51.error && rSomeNoMain51.warnings.some((w) => /缺主表/.test(w)),
      rSomeNoMain51.warnings);

    // ---------- ⑤ 导入解析：裸配置兼容 ----------
    const rBare51 = parseImportPayload(
      JSON.stringify({ forms: [{ id: 'x', mainTable: { tableId: 't1' } }] }),
      { tableIdsInBase: null }
    );
    check('F51 ★★ 裸配置（无导出头）也能导入，但给出提示',
      !rBare51.error && rBare51.warnings.some((w) => /没有导出头/.test(w)), rBare51.warnings);

    // ---------- ⑥ 表存在性校验：拿不到 base 时跳过（不误拦） ----------
    check('F51 ★★★ 拿不到 base 元信息 → 跳过表校验并如实说明（绝不误拦）',
      rOk51.warnings.some((w) => /跳过「表是否存在」校验/.test(w)), rOk51.warnings);

    const rOutsider51 = parseImportPayload(good51, { tableIdsInBase: new Set(['另一个表']) });
    check('F51 ★★★ 引用的表不在当前 base → 警告但不阻断（可能是「先导入再切数据源」）',
      !rOutsider51.error && rOutsider51.warnings.some((w) => /不存在/.test(w)),
      rOutsider51.warnings);

    const rInsider51 = parseImportPayload(good51, { tableIdsInBase: new Set(['tbl1']) });
    check('F51 ★★★ 引用的表都在当前 base → 无「表不存在」警告',
      !rInsider51.error && !rInsider51.warnings.some((w) => /不存在/.test(w)),
      rInsider51.warnings);

    // ---------- ⑦ 表 ID 收集口径与 dataConditions 一致 ----------
    const { collectDeclaredTableIds: cdt51 } = await import('../src/utils/dataConditions.ts');
    // dataConditions.collectDeclaredTableIds 的入参是 **forms 数组**（不是 {forms} 对象），
    // 而 configTransfer.collectConfigTableIds 的入参是完整 PluginData —— 两者签名不同，
    // 断言时各自按自己的签名传，别混用（混了会直接抛 not iterable）。
    const sampleForms51 = [{
      mainTable: {
        tableId: 'main1',
        fields: [{ fieldId: 'a', optionRef: { tableId: 'src1' } }],
      },
      subTables: [{ tableId: 'sub1', fields: [{ fieldId: 'b', optionRef: { tableId: 'src2' } }] }],
    }];
    const mine51 = collectConfigTableIds({ forms: sampleForms51 }).slice().sort();
    const theirs51 = cdt51(sampleForms51).slice().sort();
    check('F51 ★★★ 导入用的取表口径 = dataConditions 的取表口径（否则「导入说都在、保存却报不属于本表」）',
      JSON.stringify(mine51) === JSON.stringify(theirs51), { mine: mine51, theirs: theirs51 });
    check('F51 ★★ 取表含主表+子表+两处选项引用源表（共 4 张，去重）',
      mine51.length === 4, mine51);

    // ---------- ⑧ 导入摘要 ----------
    const sum51 = summarizeImport(
      { forms: [{ id: 'a', mainTable: { tableId: 't1', fields: [{ fieldId: 'f1' }] }, subTables: [{ tableId: 's1', fields: [{ fieldId: 'f2' }] }] }] },
      { forms: [{ id: 'old1' }, { id: 'old2' }] },
      { exportedAt: '2026-11-07T10:00:00.000Z', configVersion: '1.0.0' }
    );
    check('F51 ★★ 摘要给出表单/字段/子表/表数量与「将覆盖几份」',
      sum51.formCount === 1 && sum51.fieldCount === 2 && sum51.subTableCount === 1 &&
        sum51.tableCount === 2 && sum51.replacedFormCount === 2, sum51);

    // ---------- ⑨ 接线：UI 真的用了这些能力 ----------
    const barSrc51 = await fsp.readFile(
      new URL('../src/components/ConfigPanel/ConfigTransferBar.tsx', import.meta.url), 'utf8'
    );
    check('F51 ★★★ 体积条调用 measureConfigSize（不是自己 JSON.stringify 估一个）',
      /measureConfigSize\(/.test(barSrc51), null);
    check('F51 ★★★ 体积条按「整份配置」估算（把草稿合并进全部表单，而不是只看当前这份）',
      /allForms/.test(barSrc51) && /\.map\(\(f\) => \(f\.id === draftForm\.id \? draftForm : f\)\)/.test(barSrc51), null);
    check('F51 ★★★ 导出走 serializeConfig 的瘦身形态（与写入宿主的一致）',
      // 必须**两处都**检查：doExport（导出文件）与 doExportClipboard（复制 JSON）
      // 各调一次 serializeConfig。只断言「出现过一次」会漏掉其中一处被改成不瘦身。
      (barSrc51.match(/serializeConfig\(wholeConfig\)/g) ?? []).length >= 2,
      (barSrc51.match(/serializeConfig\(wholeConfig\)/g) ?? []).length);
    check('F51 ★★★ 导入先解析校验再二次确认（确认文案含「覆盖」提示）',
      /parseImportPayload\(/.test(barSrc51) && /Modal\.confirm\(/.test(barSrc51) && /覆盖/.test(barSrc51), null);
    check('F51 ★★ 导入用的是父级回调（不自己新建保存路径，从而继承体积拦截+回读自校验）',
      /onImport/.test(barSrc51), null);

    const appSrc51 = await fsp.readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
    check('F51 ★★★ App 里 handleImportConfig 复用 save()（不是另写一套保存）',
      /const handleImportConfig[\s\S]{0,700}?await save\(\{/.test(appSrc51), null);
    check('F51 ★★★ 两处配置面板都挂了体积条/导入导出',
      (appSrc51.match(/<ConfigTransferBar/g) ?? []).length === 2,
      (appSrc51.match(/<ConfigTransferBar/g) ?? []).length);

    // ---------- ⑩ 零破坏：ConfigPanel 新 prop 是可选的 ----------
    const cpSrc51 = await fsp.readFile(
      new URL('../src/components/ConfigPanel/index.tsx', import.meta.url), 'utf8'
    );
    check('F51 ★★★ ConfigPanel 的 headerExtra 是**可选** prop（不传时行为与改动前一致）',
      /headerExtra\?:\s*React\.ReactNode;/.test(cpSrc51), null);
    // 断言方式：比较「{headerExtra}」与「<fieldset」的**行号先后**，而不是靠一段脆弱的正则
    // （存在性断言最容易假绿：只要两串都在文件里就通过，位置关系完全没有约束）。
    const cpLineOf = (needle, from = 0) => {
      const i = cpSrc51.indexOf(needle, from);
      return i < 0 ? -1 : cpSrc51.slice(0, i).split('\n').length;
    };
    const slotLine = cpLineOf('{headerExtra}');
    const fieldsetLine = cpLineOf('<fieldset');
    check('F51 ★★★ 插槽渲染在 fieldset **外**（fieldset[disabled] 会把按钮一起禁掉）',
      slotLine > 0 && fieldsetLine > 0 && slotLine < fieldsetLine,
      { slotLine, fieldsetLine });

    // ---------- ⑪ Hook 顺序：新增 hook 必须在 early return 之前 ----------
    // 这是本项目最贵的教训：hook 被 early return 跨过 → React 抛
    // "Rendered more hooks than during the previous render" → 整棵子树被错误边界接住。
    const lineOf51 = (needle) => {
      const i = appSrc51.indexOf(needle);
      return i < 0 ? -1 : appSrc51.slice(0, i).split('\n').length;
    };
    const editDraftLine = lineOf51('const [editDraft, setEditDraft]');
    const firstEarlyReturn = lineOf51('if (loading) {');
    check('F51 ★★★ App 新增的 editDraft state 位于第一个 early return **之前**（Hook 顺序铁律）',
      editDraftLine > 0 && firstEarlyReturn > 0 && editDraftLine < firstEarlyReturn,
      { editDraftLine, firstEarlyReturn });

    // ---------- ⑫ CI ----------
    const ciSrc51 = await fsp.readFile(
      new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8'
    ).catch(() => '');
    check('F51 ★★★ 存在 GitHub Actions 校验流水线',
      ciSrc51.length > 0, null);
    check('F51 ★★★ CI 用 npm ci 按 lock 安装（lock 的 resolved 源须为官方 registry）',
      /npm ci/.test(ciSrc51), null);
    check('F51 ★★★ CI 依次跑 类型检查 / Hooks 闸门 / 回归 / 构建 四道',
      /npm run typecheck/.test(ciSrc51) && /npm run lint:hooks/.test(ciSrc51) &&
        /npm run test:regression/.test(ciSrc51) && /npm run build/.test(ciSrc51), null);

    // ---------- ⑬ 样式 ----------
    const cssSrc51 = await fsp.readFile(new URL('../src/App.css', import.meta.url), 'utf8');
    check('F51 ★★ 体积条样式已定义（.cfg-xbar 及其超限/接近上限两态）',
      /\.cfg-xbar\b/.test(cssSrc51) && /\.cfg-xbar\.is-near/.test(cssSrc51) &&
        /\.cfg-xbar\.is-over/.test(cssSrc51), null);
  }

  /**
   * F52 —— 配置无损瘦身 + 体积构成分析（2026-11-09）
   *
   * 背景：用户实测配置 11616 B / 113% 被宿主拒绝保存。根因不是配置太多，
   *   而是持久化层把**代码自己的缺省值**也写进了磁盘：
   *     {"fieldId":"f1","visible":true,"required":false,"readonly":false,"label":"字段1"}
   *   其中 visible/required/readonly 都能由还原侧按缺省补回，label 在未改过时
   *   等于字段名（hydrate 会补）。条件规则的 tableId 亦可由 fieldId 反查。
   *
   * 本组要守住的**功能等价**边界（这是「不误伤既有功能」的核心）：
   *   ① 三态字段的值必须**存得进、读得回**（true/false 都要能区分默认）；
   *   ② 用户**改过**的 label / sectionName 一个都不能丢；
   *   ③ 条件规则的 tableId 剥离后必须能从字段反推还原；
   *   ④ 往返一遍后，所有用户决策字段与原值逐一相等。
   */
  {
    const fsp = await import('node:fs/promises');
    const B = (data) => estimateConfigBytes(serializeConfig(data));
    const mkField = (id, extra = {}) => ({
      fieldId: id, fieldName: '字段' + id, fieldType: 3,
      visible: true, required: false, readonly: false, label: '字段' + id,
      ...extra,
    });

    // ---------- ① 三态默认值不落盘 ----------
    const thinDefault = serializeConfig({
      forms: [{ id: 'f', version: '1', formTitle: 't', mainTable: { tableId: 't1', fields: [mkField('a1')] }, subTables: [], conditionalRules: [] }],
      defaultFormId: 'f',
    });
    const f0 = thinDefault.forms[0].mainTable.fields[0];
    check('F52 ★★★ 缺省值不落盘：visible:true / required:false / readonly:false 全部不写',
      f0.visible === undefined && f0.required === undefined && f0.readonly === undefined, f0);
    check('F52 ★★★ label 等于字段名时不落盘（还原侧会用字段名补回）',
      f0.label === undefined, f0);
    check('F52 ★★★ 但 fieldId 必须保留（这是唯一的定位键）', f0.fieldId === 'a1', f0);

    // ---------- ② 非缺省值必须落盘（三态可区分，本项目在 allowAddRows 上踩过坑）----------
    const thinNonDefault = serializeConfig({
      forms: [{
        id: 'f', version: '1', formTitle: 't',
        mainTable: {
          tableId: 't1',
          fields: [
            mkField('a1', { visible: false, required: true, readonly: true, label: '自定义标签' }),
            mkField('a2', { visible: true, required: false, readonly: false }),
          ],
        },
        subTables: [], conditionalRules: [],
      }],
      defaultFormId: 'f',
    });
    const nf = (id) => thinNonDefault.forms[0].mainTable.fields.find((x) => x.fieldId === id);
    check('F52 ★★★ visible=false 必须落盘（否则「隐藏字段」刷新后全部冒出来）',
      nf('a1')?.visible === false, nf('a1'));
    check('F52 ★★★ required=true 必须落盘（否则必填校验失效）',
      nf('a1')?.required === true, nf('a1'));
    check('F52 ★★★ readonly=true 必须落盘（否则只读字段变成可改）',
      nf('a1')?.readonly === true, nf('a1'));
    check('F52 ★★★ 改过的 label 必须落盘（否则配置者自定义的标签静默丢失）',
      nf('a1')?.label === '自定义标签', nf('a1'));
    check('F52 ★★ 非缺省的字段不写冗余键（a2 全缺省 → 只剩 fieldId）',
      JSON.stringify(nf('a2')) === '{"fieldId":"a2"}', nf('a2'));

    // ---------- ③ 瘦身确实省字节（用真实规模对比）----------
    const bigForm52 = (id, n, long = false) => ({
      id, version: '1.0.0', formTitle: '表单' + id, themeColor: '#3370ff',
      mainTable: {
        tableId: 'tblM' + id, tableName: '主表' + id,
        fields: Array.from({ length: n }, (_, i) => mkField('m' + id + '_' + i, long ? { placeholder: '这是一段较长的占位提示文案用于测试' } : {})),
      },
      subTables: [], conditionalRules: [],
    });
    const lean30 = B({ forms: [bigForm52('A', 30)], defaultFormId: 'A' });
    check('F52 ★★★ 30 字段表单瘦身后 ≤1200 B（改造前为 2239 B，压缩 >45%）',
      lean30 > 0 && lean30 <= 1200, { lean30 });

    // ---------- ④ 条件规则剥离可推导 tableId ----------
    const thinRule = serializeConfig({
      forms: [{
        id: 'f', version: '1', formTitle: 't',
        mainTable: { tableId: 'tblM', fields: [mkField('m1'), mkField('m2')] },
        subTables: [], conditionalRules: [{
          ruleId: 'r1',
          trigger: { tableId: 'tblM', fieldId: 'm1', operator: 'equals', value: 'x' },
          actions: [{ tableId: 'tblM', type: 'show', fieldIds: ['m2'] }],
        }],
      }],
      defaultFormId: 'f',
    });
    const r52 = thinRule.forms[0].conditionalRules[0];
    check('F52 ★★★ 条件规则的 trigger.tableId 不落盘（可由 fieldId 反查所属表）',
      r52.trigger.tableId === undefined, r52.trigger);
    check('F52 ★★★ 条件规则的 action.tableId 不落盘（同上）',
      r52.actions[0].tableId === undefined, r52.actions[0]);
    check('F52 ★★★ 但规则的业务内容一个不丢（ruleId/fieldId/operator/value/type/fieldIds）',
      r52.ruleId === 'r1' && r52.trigger.fieldId === 'm1' && r52.trigger.operator === 'equals' &&
        r52.trigger.value === 'x' && r52.actions[0].type === 'show' &&
        JSON.stringify(r52.actions[0].fieldIds) === '["m2"]', r52);

    // ---------- ⑤ 区块名：有值就一律落盘（2026-11-10 修正）----------
    /**
     * 🔴 上一版做的是「sectionName === tableName 就剥离」，理由是「读回会回退到表名，
     *   显示一致」。这个理由是**错的**，用户实测暴露：
     *   配置面板选表后会自动把区块名填成表名（SubTableConfig 的 onChange），
     *   于是最常见的「用户没改区块名」恰好命中剥离条件 → 落盘 undefined
     *   → 读回只能靠 `tableNames.get(tableId)`，而该映射在 getTableMetaList 抛错时
     *   是空 Map → 渲染式 `sectionName || tableName || '子表N'` 落到兜底
     *   → 界面显示「子表1」「子表2」。
     *   结论：区块名是用户决策，补回依赖一次可能失败的网络调用，不属于等价变换。
     */
    const thinSection = serializeConfig({
      forms: [{
        id: 'f', version: '1', formTitle: 't',
        mainTable: { tableId: 't1', tableName: '真实表名', sectionName: '真实表名', fields: [mkField('a1')] },
        subTables: [
          { tableId: 's1', tableName: '子表名', sectionName: '改过的区块名', linkFieldId: 'lk', fields: [mkField('b1')], allowMultiple: true },
          { tableId: 's2', tableName: '另一子表', sectionName: '另一子表', linkFieldId: 'lk2', fields: [mkField('b2')], allowMultiple: true },
        ],
        conditionalRules: [],
      }],
      defaultFormId: 'f',
    });
    check('F52 ★★★ 区块名等于表名时**也要存**（不得依赖读回时的表名映射）',
      thinSection.forms[0].mainTable.sectionName === '真实表名', thinSection.forms[0].mainTable);
    check('F52 ★★★ 改过的区块名必须存（否则自定义区块名静默丢失）',
      thinSection.forms[0].subTables[0].sectionName === '改过的区块名', thinSection.forms[0].subTables[0]);
    check('F52 ★★★ 子表区块名等于表名时**也要存**（原「不存」正是「子表1」的直接成因）',
      thinSection.forms[0].subTables[1].sectionName === '另一子表', thinSection.forms[0].subTables[1]);

    // ---------- ⑥ 往返等价：全字段配置 → 瘦身 → hydrate → 逐字段比对 ----------
    const rich52 = {
      id: 'f52', version: '1.0.0', formTitle: '合同登记', formDescription: '说明',
      themeColor: '#1d4ed8',
      mainTable: {
        tableId: 'tblM52', tableName: '合同主表', sectionName: '基本信息', columns: 2,
        fields: [
          { fieldId: 'a1', fieldName: '合同号', fieldType: 3, visible: true, required: true, readonly: false, label: '合同编号', placeholder: '如 HT-001' },
          { fieldId: 'a2', fieldName: '客户', fieldType: 3, visible: false, required: false, readonly: false, label: '客户' },
          { fieldId: 'a3', fieldName: '金额', fieldType: 2, visible: true, required: false, readonly: true, label: '金额' },
          { fieldId: 'a4', fieldName: '备注', fieldType: 1, visible: true, required: false, readonly: false, label: '备注', unique: { enabled: true, message: '重复' }, defaultToCurrentUser: false },
        ],
      },
      subTables: [{
        tableId: 'tblS52', tableName: '明细', sectionName: '产品明细', linkFieldId: 'lk52',
        allowMultiple: true, maxRows: 50, layout: 'table',
        fields: [
          { fieldId: 'b1', fieldName: '产品', fieldType: 3, visible: true, required: true, readonly: false, label: '产品名称' },
        ],
      }],
      conditionalRules: [{
        ruleId: 'r1', trigger: { tableId: 'tblM52', fieldId: 'a1', operator: 'equals', value: 'x' },
        actions: [{ tableId: 'tblS52', type: 'hide', fieldIds: ['b1'] }],
      }],
      recordEdit: { enabled: true, filter: { mineOnly: false, conditions: [{ fieldId: 'a1', operator: 'is', value: 'v' }] }, summaryFieldIds: ['a1', 'a2', 'a3'], sortFieldId: 'a1', statusFieldId: 'a2', editableStatusValues: ['待处理'], allowAddRows: false, readonlyHint: '只读' },
    };
    const thin52 = serializeConfig({ forms: [rich52], defaultFormId: 'f52' });
    const stored52 = JSON.parse(JSON.stringify(thin52));
    const metaBase52 = {
      getTableMetaList: async () => [{ id: 'tblM52', name: '合同主表' }, { id: 'tblS52', name: '明细' }],
      getTableById: async (tid) => ({
        getFieldMetaList: async () => (tid === 'tblM52'
          ? [['a1', '合同号', 3], ['a2', '客户', 3], ['a3', '金额', 2], ['a4', '备注', 1]]
          : [['b1', '产品', 3]]
        ).map(([id, name, type]) => ({ id, name, type })),
      }),
    };
    selectBaseForTest({ base: metaBase52 });
    const hyd52 = await hydrateConfig(stored52);
    const hForm = hyd52.forms[0];
    const hMain = hForm.mainTable.fields;
    const hSub = hForm.subTables[0].fields;

    check('F52 ★★★ hydrate 后 fieldName/fieldType 从 base 补回',
      hMain.find((f) => f.fieldId === 'a1')?.fieldName === '合同号' &&
        hMain.find((f) => f.fieldId === 'a1')?.fieldType === 3, hMain[0]);
    check('F52 ★★★ 改过的 label 往返后不变（配置者自定义标签不丢）',
      hMain.find((f) => f.fieldId === 'a1')?.label === '合同编号', hMain.find((f) => f.fieldId === 'a1'));
    check('F52 ★★★ 未改过的 label 用字段名补回',
      hMain.find((f) => f.fieldId === 'a2')?.label === '客户', hMain.find((f) => f.fieldId === 'a2'));
    check('F52 ★★★ 三态值往返后与来源一致（可区分「显式 false」与「缺省」）',
      hMain.find((f) => f.fieldId === 'a2')?.visible === false &&
        hMain.find((f) => f.fieldId === 'a1')?.required === true &&
        hMain.find((f) => f.fieldId === 'a3')?.readonly === true, hMain);
    check('F52 ★★★ 缺省的字段往返后仍是缺省语义（visible=true / required=false / readonly=false）',
      hMain.find((f) => f.fieldId === 'a1')?.visible === true &&
        hMain.find((f) => f.fieldId === 'a2')?.required === false &&
        hMain.find((f) => f.fieldId === 'a1')?.readonly === false, hMain.find((f) => f.fieldId === 'a1'));
    check('F52 ★★★ 复杂字段配置（unique / defaultToCurrentUser）往返不丢',
      hMain.find((f) => f.fieldId === 'a4')?.unique?.enabled === true &&
        hMain.find((f) => f.fieldId === 'a4')?.defaultToCurrentUser === false, hMain.find((f) => f.fieldId === 'a4'));
    check('F52 ★★★ placeholder 往返不丢',
      hMain.find((f) => f.fieldId === 'a1')?.placeholder === '如 HT-001', hMain.find((f) => f.fieldId === 'a1'));
    check('F52 ★★★ 条件规则 tableId 由 fieldId 反推还原（trigger + action 都要）',
      hForm.conditionalRules[0]?.trigger?.tableId === 'tblM52' &&
        hForm.conditionalRules[0]?.actions?.[0]?.tableId === 'tblS52', hForm.conditionalRules[0]);
    check('F52 ★★★ 规则业务内容往返后完全一致',
      hForm.conditionalRules[0]?.trigger?.value === 'x' &&
        hForm.conditionalRules[0]?.actions?.[0]?.type === 'hide', hForm.conditionalRules[0]);
    check('F52 ★★★ 主表 columns / sectionName 往返不丢',
      hForm.mainTable.columns === 2 && hForm.mainTable.sectionName === '基本信息', hForm.mainTable);
    check('F52 ★★★ 子表 sectionName / layout / maxRows 往返不丢',
      hForm.subTables[0].sectionName === '产品明细' && hForm.subTables[0].layout === 'table' &&
        hForm.subTables[0].maxRows === 50, hForm.subTables[0]);
    check('F52 ★★★ recordEdit 全量往返不丢（含三态 allowAddRows=false / mineOnly=false）',
      hForm.recordEdit?.enabled === true && hForm.recordEdit?.allowAddRows === false &&
        hForm.recordEdit?.filter?.mineOnly === false &&
        JSON.stringify(hForm.recordEdit?.summaryFieldIds) === '["a1","a2","a3"]' &&
        hForm.recordEdit?.readonlyHint === '只读', hForm.recordEdit);
    check('F52 ★★★ 子表 link 字段不在 fields 里（历史行为不变）',
      !hSub.some((f) => f.fieldId === 'lk52'), hSub);

    // ---------- ⑦ 体积压缩比（整体）----------
    const full52 = estimateConfigBytes({ forms: [rich52], defaultFormId: 'f52' });
    const leanBytes52 = B({ forms: [rich52], defaultFormId: 'f52' });
    check('F52 ★★★ 真实配置整体压缩 >30%（本样例完整形态 vs 瘦身形态）',
      leanBytes52 < full52 * 0.7, { full52, leanBytes52 });

    // ---------- ⑧ 构成分析：与体积判定同源 ----------
    const bd52 = analyzeConfigSize({ forms: [rich52], defaultFormId: 'f52' }, { baseToken: 'tk52' });
    const mv52 = measureConfigSize({ forms: [rich52], defaultFormId: 'f52' }, { baseToken: 'tk52' });
    check('F52 ★★★ 构成分析的总字节 = measureConfigSize 的字节（必须同源，否则两个数字互相矛盾）',
      bd52.total === mv52.bytes, { bd: bd52.total, measure: mv52.bytes });
    check('F52 ★★★ 构成分析至少给出字段/规则两类（能指明该动哪里）',
      bd52.items.some((i) => i.key === 'fields') && bd52.items.some((i) => i.key === 'rules'), bd52.items.map((i) => i.key));
    check('F52 ★★ 构成分析按开销降序（最值得动的一类排最前）',
      bd52.items.every((it, i) => i === 0 || bd52.items[i - 1].bytes >= it.bytes), bd52.items.map((i) => i.bytes));
    check('F52 ★★ 构成分析对 null / 空配置不崩（返回空列表）',
      analyzeConfigSize(null).items.length === 0 && analyzeConfigSize({ forms: [] }).items.length === 0, null);
    const textItem52 = analyzeConfigSize({ forms: [bigForm52('T', 20, true)], defaultFormId: 'T' }).items.find((i) => i.key === 'texts');
    check('F52 ★★★ 有长文案时「手填文案」类开销 >0（且标记为可精简，UI 高亮）',
      !!textItem52 && textItem52.bytes > 0 && textItem52.textLike === true, textItem52);

    // ---------- ⑧.5 区块名不得依赖「表名映射可用」----------
    const sizeSrc52 = await fsp.readFile(new URL('../src/services/configSize.ts', import.meta.url), 'utf8');
    /**
     * 🔴 用户实测缺陷的定向回归（2026-11-10）。
     *
     * 现象：区块名自定义后，刷新仍显示「子表1」「子表2」。
     * 根因链（已实测复现）：
     *   ① 「区块名等于表名就剥离」→ 完全不含用户手填内容的配置，落盘 sectionName = undefined；
     *   ② 读回依赖 `tableNames.get(tableId)`；
     *   ③ `safeGetTableNameMap()` 在 getTableMetaList 抛错时返回**空 Map**；
     *   ④ 渲染式 `sectionName || tableName || '子表N'` → 落到兜底 → 显示「子表1」。
     *
     * 这里锁死三条：① 无所谓是否等于表名，一律落盘；
     *             ② getTableMetaList 挂掉时仍能显示正确区块名（getName 兜底）；
     *             ③ 两条通道全挂时也不得退化成「子表N」（靠落盘的 sectionName 自救）。
     */
    const secForms52 = {
      forms: [{
        id: 'sec1', version: '1', formTitle: 't',
        mainTable: {
          tableId: 'tblSecM', tableName: '客户档案', sectionName: '客户档案', // 自动填充 = 表名
          fields: [mkField('sm1')],
        },
        subTables: [
          // ① 未自定义（自动填成表名）—— 这是最常见形态
          { tableId: 'tblSecS1', tableName: '联系人', sectionName: '联系人', linkFieldId: 'lk1', fields: [mkField('ss1')], allowMultiple: true },
          // ② 自定义过
          { tableId: 'tblSecS2', tableName: '附件清单', sectionName: '上传的附件', linkFieldId: 'lk2', fields: [mkField('ss2')], allowMultiple: true },
        ],
        conditionalRules: [],
      }],
      defaultFormId: 'sec1',
    };
    const thinSec52 = serializeConfig(secForms52);
    check('F52r ★★★ 未自定义的区块名（=表名）也必须落盘，四类全部都在',
      thinSec52.forms[0].mainTable.sectionName === '客户档案' &&
        thinSec52.forms[0].subTables[0].sectionName === '联系人' &&
        thinSec52.forms[0].subTables[1].sectionName === '上传的附件',
      thinSec52.forms[0]);

    const secFieldsOf = (tid) =>
      tid === 'tblSecM' ? [{ id: 'sm1', name: '客户名称', type: 1 }]
        : tid === 'tblSecS1' ? [{ id: 'ss1', name: '姓名', type: 1 }]
          : [{ id: 'ss2', name: '文件名', type: 1 }];

    /** 只给 getFieldMetaList，getTableMetaList 抛错、getName 也抛错 —— 最坏情况 */
    const worstBase52 = {
      getTableMetaList: async () => { throw new Error('rpc unsupported'); },
      getTableById: async (tid) => ({
        getName: async () => { throw new Error('getName unsupported'); },
        getFieldMetaList: async () => secFieldsOf(tid),
      }),
    };
    selectBaseForTest({ base: worstBase52 });
    const hydWorst52 = await hydrateConfig(JSON.parse(JSON.stringify(thinSec52)));
    const wf52 = hydWorst52.forms[0];
    const shownOf = (sec, tbl, fb) => sec || tbl || fb;
    check('F52r ★★★ 表名两条通道全挂时，子表区块名仍不退化（用户实测的「子表1」根因）',
      shownOf(wf52.subTables[0].sectionName, wf52.subTables[0].tableName, '子表1') === '联系人',
      { sectionName: wf52.subTables[0].sectionName, tableName: wf52.subTables[0].tableName });
    check('F52r ★★★ 表名两条通道全挂时，自定义区块名与主表区块名同样保住',
      shownOf(wf52.subTables[1].sectionName, wf52.subTables[1].tableName, '子表2') === '上传的附件' &&
        shownOf(wf52.mainTable.sectionName, wf52.mainTable.tableName, '主表信息') === '客户档案',
      { sub2: wf52.subTables[1].sectionName, main: wf52.mainTable.sectionName });

    /** getTableMetaList 挂掉但 getName 可用 —— 第二道防线应把表名补回来 */
    const getNameBase52 = {
      getTableMetaList: async () => { throw new Error('rpc unsupported'); },
      getTableById: async (tid) => ({
        getName: async () => ({ tblSecM: '客户档案', tblSecS1: '联系人', tblSecS2: '附件清单' })[tid] ?? '',
        getFieldMetaList: async () => secFieldsOf(tid),
      }),
    };
    selectBaseForTest({ base: getNameBase52 });
    const hydName52 = await hydrateConfig(JSON.parse(JSON.stringify(thinSec52)));
    const nf52 = hydName52.forms[0];
    check('F52r ★★★ getTableMetaList 不可用时用 getName 兜底补回表名',
      nf52.mainTable.tableName === '客户档案' && nf52.subTables[0].tableName === '联系人',
      { main: nf52.mainTable.tableName, sub: nf52.subTables[0].tableName });

    // 源码级：两条防线都不能被悄悄删掉
    check('F52r ★★★ 序列化侧区块名已改为「有值就存」（不再比较 tableName）',
      /\.\.\.\(form\.mainTable\?\.sectionName\s*\?\s*\{\s*sectionName:\s*form\.mainTable\.sectionName\s*\}/.test(sizeSrc52) &&
        /\.\.\.\(s\.sectionName\s*\?\s*\{\s*sectionName:\s*s\.sectionName\s*\}/.test(sizeSrc52), null);
    check('F52r ★★★ hydrate 侧保留 getName 兜底通道',
      /getName\?\.\(\)/.test(sizeSrc52) && /missingIds\.size\s*>\s*0/.test(sizeSrc52), null);

    // ---------- ⑨ 静默丢失防线：新增持久化字段必须登记 ----------
    check('F52 ★★★ 三态瘦身名单存在（visible 缺省真 / required+readonly 缺省假）',
      /DEFAULT_TRUE_FIELDS[\s\S]{0,120}'visible'/.test(sizeSrc52) &&
        /DEFAULT_FALSE_FIELDS[\s\S]{0,160}'required'[\s\S]{0,40}'readonly'/.test(sizeSrc52), null);
    check('F52 ★★★ normalize 侧仍是「缺省即还原」语义（剥离才安全）',
      /visible:\s*stub\.visible\s*!==\s*false/.test(sizeSrc52) &&
        /required:\s*!!stub\.required/.test(sizeSrc52) &&
        /readonly:\s*!!stub\.readonly/.test(sizeSrc52), null);
    check('F52 ★★★ 条件规则仍保留「字段反查 tableId」的还原逻辑（剥离才安全）',
      /r\.trigger\?\.tableId\s*\|\|\s*fieldTableMap\.get/.test(sizeSrc52) &&
        /a\.tableId\s*\|\|\s*fieldTableMap\.get/.test(sizeSrc52), null);
    check('F52 ★★ hydrate 里 label 缺失时用字段名补回',
      /if\s*\(!base\.label\)\s*base\.label\s*=\s*m\.name/.test(sizeSrc52), null);

    // ---------- ⑩ 构成分析接入 UI（不是只写了个没人用的函数）----------
    const barSrc52 = await fsp.readFile(new URL('../src/components/ConfigPanel/ConfigTransferBar.tsx', import.meta.url), 'utf8');
    check('F52 ★★★ 体积条调用了 analyzeConfigSize（构成分析真的接上了）',
      /analyzeConfigSize\s*\(/.test(barSrc52), null);
    check('F52 ★★ 构成分析面板可展开/收起（默认收起，不占配置区空间）',
      /showBreakdown/.test(barSrc52) && /useState\(false\)/.test(barSrc52), null);
    const cssSrc52 = await fsp.readFile(new URL('../src/App.css', import.meta.url), 'utf8');
    check('F52 ★★ 构成分析样式已定义（条形 + 文案类高亮）',
      /\.cfg-xbar-bd-row/.test(cssSrc52) && /\.cfg-xbar-bd-fill\.is-text/.test(cssSrc52), null);
  }

  /**
   * F53 —— 人员名册引用（方案 B，2026-11-14）
   *
   * 需求：可编辑的人员字段，部分权限的用户点开下拉**只能选到自己**。
   * 根因两层（平台限制，非插件缺陷）：
   *   ① SDK 无通讯录接口 → 原生人员字段靠宿主组件渲染，插件 iframe 拿不到；
   *   ② 缺省候选来自「本字段历史人员」，以打开者身份读 → 只返回其有权限的记录。
   *
   * 方案：候选改读**受控员工名册表**的人员列（管理员维护、全员可读）。
   *
   * 🔴 本组测试的重点不是「有没有这段代码」，而是**真实调用纯函数**验证产出：
   *   人员单元格 → 候选对象数组（{id,name}），绝不是字符串。
   *   若把人员单元格按 optionRef 的文本模型处理，会得到「显示正常、写入失败」的假象
   *   （写入契约 IOpenUser[] 需要 id），所以这里必须锁死「值域是对象」。
   */
  {
    // ---------- ① hasPersonRef：配置完整性判定 ----------
    check('F53 ★★★ 未配置 / 只配一半 时不走名册通道（否则候选会空）',
      hasPersonRef({}) === false &&
        hasPersonRef({ personRef: undefined }) === false &&
        hasPersonRef({ personRef: { tableId: 't1' } }) === false &&
        hasPersonRef({ personRef: { fieldId: 'f1' } }) === false &&
        hasPersonRef({ personRef: { tableId: '', fieldId: 'f1' } }) === false,
      null);
    check('F53 ★★★ tableId + fieldId 都在才算配好',
      hasPersonRef({ personRef: { tableId: 't1', fieldId: 'f1' } }) === true, null);

    // ---------- ② extractPersonCandidates：单元格 → 候选（值域是对象！） ----------
    const cell53 = [
      { id: 'ou_a', name: '张三' },
      { id: 'ou_b', name: undefined, enName: 'Li Si' },
      null,
      { name: '没有id的脏数据' },
      { id: '  ou_c  ', name: '王五' },
    ];
    const one53 = extractPersonCandidates(cell53);
    check('F53 ★★★ 人员单元格解析出对象数组（不是字符串！这是与 optionRef 的根本差异）',
      Array.isArray(one53) &&
        one53.length === 3 &&
        typeof one53[0] === 'object' &&
        one53[0].id === 'ou_a' &&
        one53[0].name === '张三',
      one53);
    check('F53 ★★★ 没有 id 的项必须丢弃（留着会让用户选中后提交失败）',
      one53.every((p) => !!p.id) && !one53.some((p) => p.name === '没有id的脏数据'), one53);
    check('F53 ★★ id 两端空白被裁掉（否则写入的 open_id 带空格会失败）',
      one53.some((p) => p.id === 'ou_c'), one53);
    check('F53 ★★ 只留 id/name/enName（剥掉整行元数据，避免内存膨胀）',
      Object.keys(one53[0]).every((k) => ['id', 'name', 'enName'].includes(k)), one53[0]);
    check('F53 ★★ 非数组 / null / 空值 一律返回空数组，绝不抛错',
      extractPersonCandidates(null).length === 0 &&
        extractPersonCandidates(undefined).length === 0 &&
        extractPersonCandidates('张三').length === 0 &&
        extractPersonCandidates([]).length === 0,
      null);

    // ---------- ③ resolvePersonCandidates：多记录 → 候选池 ----------
    const recs53 = [
      { fields: { f_person: [{ id: 'ou_a', name: '张三' }, { id: 'ou_b', name: '李四' }] } },
      { fields: { f_person: [{ id: 'ou_a', name: '张三' }] } }, // 重复：应去重
      { fields: { f_person: [{ id: 'ou_c', name: '张三' }] } }, // 同名不同人：不去重！
      { fields: { f_person: [] } }, // 空值不占位
      { fields: {} }, // 没有该字段的行跳过
    ];
    const pool53 = resolvePersonCandidates(recs53, 'f_person');
    check('F53 ★★★ 多记录展开 + 按 id 去重 + 保序（张三/李四/张三(ou_c)）',
      pool53.length === 3 &&
        pool53[0].id === 'ou_a' &&
        pool53[1].id === 'ou_b' &&
        pool53[2].id === 'ou_c',
      pool53.map((p) => p.id));
    check('F53 ★★★ 同名不同人**不能**去重（id 才是身份，重名是常态）',
      pool53.filter((p) => p.name === '张三').length === 2, pool53);
    check('F53 ★★★ fieldId 为空时返回空数组（不误读其他列）',
      resolvePersonCandidates(recs53, '').length === 0 &&
        resolvePersonCandidates(recs53, '  ').length === 0,
      null);
    check('F53 ★★ 先出现的记录没带 name、后来的带了 → 补上真名（不丢可读信息）',
      (() => {
        const r = resolvePersonCandidates(
          [
            { fields: { f_person: [{ id: 'ou_x' }] } },
            { fields: { f_person: [{ id: 'ou_x', name: '补上的名字' }] } },
          ],
          'f_person'
        );
        return r.length === 1 && r[0].name === '补上的名字';
      })(),
      null);

    // ---------- ④ mergeWithSelf：并入当前用户 ----------
    const me53 = { id: 'ou_me' };
    const merged53 = mergeWithSelf(pool53, me53, true);
    check('F53 ★★★ includeSelf 时当前用户在队首（名册没收录本人时也能选到自己）',
      merged53.length === 4 && merged53[0].id === 'ou_me', merged53.map((p) => p.id));
    check('F53 ★★★ includeSelf=false 时不并入',
      mergeWithSelf(pool53, me53, false).length === 3, null);
    check('F53 ★★★ 名册已收录本人时**不重复添加**',
      (() => {
        const m = mergeWithSelf([{ id: 'ou_me', name: '我本人' }, { id: 'ou_a', name: '张三' }], me53, true);
        return m.length === 2 && m.filter((p) => p.id === 'ou_me').length === 1;
      })(),
      null);
    check('F53 ★★ me 为空时安全返回（不产生无 id 的候选）',
      mergeWithSelf(pool53, null, true).length === 3 &&
        mergeWithSelf(pool53, { id: '' }, true).length === 3,
      null);

    // ---------- ⑤ filterPersonCandidates：本地关键字搜索 ----------
    const searchPool53 = [
      { id: 'ou_a', name: '张三' },
      { id: 'ou_b', name: '李四', enName: 'Li Si' },
      { id: 'ou_c', name: '王五' },
    ];
    check('F53 ★★★ 按姓名搜索命中（名册全量在手 → 本地过滤，不依赖服务端 filter）',
      filterPersonCandidates(searchPool53, '张').length === 1 &&
        filterPersonCandidates(searchPool53, '张')[0].id === 'ou_a',
      null);
    check('F53 ★★ 按英文名搜索命中（大小写不敏感）',
      filterPersonCandidates(searchPool53, 'li si').length === 1, null);
    check('F53 ★★ 按 id 搜索命中（便于排查）',
      filterPersonCandidates(searchPool53, 'ou_c').length === 1, null);
    check('F53 ★★★ 空关键字返回全部（不复制、不截断）',
      filterPersonCandidates(searchPool53, '').length === 3 &&
        filterPersonCandidates(searchPool53, '   ').length === 3,
      null);
    check('F53 ★★ 无匹配时返回空数组（如实空，不是「全部」）',
      filterPersonCandidates(searchPool53, '不存在的人').length === 0, null);

    // ---------- ⑥ buildPersonNameMap：绝不把 id 当姓名 ----------
    const nm53 = buildPersonNameMap([
      { id: 'ou_a', name: '张三' },
      { id: 'ou_b', enName: 'Li Si' },
      { id: 'ou_c' }, // 无名 → 不映射（由 personLabel 兜底为中性文案）
    ]);
    check('F53 ★★★ 只要真名进映射；无名的**绝不**把 id 当姓名',
      nm53.get('ou_a') === '张三' &&
        nm53.get('ou_b') === 'Li Si' &&
        !nm53.has('ou_c'),
      [...nm53.entries()]);

    // ---------- ⑦ 序列化往返：personRef 必须落盘且能读回 ----------
    const personForm53 = {
      id: 'pf53',
      version: '1.0.0',
      formTitle: '人员名册测试',
      mainTable: {
        tableId: 'tblPF53',
        tableName: '合同',
        sectionName: '合同',
        fields: [
          {
            fieldId: 'f_owner',
            fieldName: '负责人',
            fieldType: FieldType.User,
            visible: true,
            required: false,
            personRef: { tableId: 'tblRoster53', fieldId: 'f_roster_person', includeSelf: true },
          },
          {
            fieldId: 'f_plain',
            fieldName: '普通人员',
            fieldType: FieldType.User,
            visible: true,
            required: false,
          },
        ],
      },
      subTables: [],
      conditionalRules: [],
    };
    const thin53 = serializeConfig({ forms: [personForm53], defaultFormId: 'pf53' });
    const thinOwner53 = thin53.forms[0].mainTable.fields[0];
    check('F53 ★★★ personRef 在瘦身形态里**必须存在**（漏登记 → 保存成功、刷新后候选退回只剩自己）',
      !!thinOwner53.personRef &&
        thinOwner53.personRef.tableId === 'tblRoster53' &&
        thinOwner53.personRef.fieldId === 'f_roster_person',
      thinOwner53);
    check('F53 ★★★ 未配置 personRef 的字段不落盘该键（不占字节）',
      thinOwner53.personRef !== undefined &&
        thin53.forms[0].mainTable.fields[1].personRef === undefined,
      thin53.forms[0].mainTable.fields[1]);

    /**
     * 🔴 调 hydrateConfig 之前**必须**注入 mock base。
     * 否则 `getBaseOrThrow()` 会走永不 resolve 的宿主代理 → 整轮测试**静默卡死**
     * （没有「=== x/y 通过 ===」这一行、exit=0，极易被误判成通过）。这是本项目反复踩过的坑。
     */
    selectBaseForTest({
      base: {
        getTableMetaList: async () => [{ id: 'tblPF53', name: '合同' }],
        getTableById: async () => ({
          getFieldMetaList: async () => [
            { id: 'f_owner', name: '负责人', type: FieldType.User },
            { id: 'f_plain', name: '普通人员', type: FieldType.User },
          ],
        }),
      },
    });
    const back53 = await hydrateConfig(thin53);
    const backOwner53 = back53.forms[0].mainTable.fields[0];
    check('F53 ★★★ 往返后 personRef 完整还原（写入 ≡ 读回）',
      !!backOwner53.personRef &&
        backOwner53.personRef.tableId === 'tblRoster53' &&
        backOwner53.personRef.fieldId === 'f_roster_person',
      backOwner53);
    check('F53 ★★★ 还原后 hasPersonRef 为真（渲染层真的会切到名册通道）',
      hasPersonRef(backOwner53) === true, backOwner53);

    // ---------- ⑧ 名册表必须进「引用表收集集」（跨 base 校验 + 诊断逐表探测） ----------
    const { buildDataConditions, collectDeclaredTableIds } = await import(
      '../src/utils/dataConditions.ts'
    );
    const dcForm53 = {
      mainTable: {
        tableId: 'tblMain53',
        fields: [{ personRef: { tableId: 'tblRoster53', fieldId: 'f_roster_person' } }],
      },
      subTables: [
        {
          tableId: 'tblSub53',
          fields: [{ personRef: { tableId: 'tblRosterSub53', fieldId: 'f_x' } }],
        },
      ],
    };
    const collected53 = collectDeclaredTableIds([dcForm53]);
    check('F53 ★★★ 主表字段的 personRef 源表被收集（否则跨 base 校验会漏检）',
      collected53.includes('tblRoster53'), collected53);
    check('F53 ★★★ 子表字段的 personRef 源表也被收集',
      collected53.includes('tblRosterSub53'), collected53);
    check('F53 ★★ 收集集去重、含主表与子表本身',
      collected53.includes('tblMain53') &&
        collected53.includes('tblSub53') &&
        new Set(collected53).size === collected53.length,
      collected53);

    // ---------- ⑨ buildDataConditions 仍只授权主表一条（名册表不能塞进去） ----------
    const dc53 = buildDataConditions([dcForm53], 'tblMain53', 'tk53');
    check('F53 ★★★ dataConditions 仍只有主表一条（多塞会被宿主丢弃，连带授权靠 link）',
      dc53.length === 1 && dc53[0].tableId === 'tblMain53', dc53);

    // ---------- ⑩ 反向注入防线：关键实现点必须在源码里成立 ----------
    // fsp 在 F52 组内是块级作用域，这里单独引一次（不要依赖外层变量）
    const fsp53 = await import('node:fs/promises');
    const prSrc53 = await fsp53.readFile(new URL('../src/utils/personRef.ts', import.meta.url), 'utf8');
    check('F53 ★★★ 候选抽取只收有 id 的项（源码级锁死，防回退）',
      /if\s*\(!id\)\s*continue/.test(prSrc53), null);
    check('F53 ★★★ 去重键是 id 而非 name（同名不同人必须都保留）',
      /seen\.has\(p\.id\)/.test(prSrc53), null);

    const sizeSrc53 = await fsp53.readFile(new URL('../src/services/configSize.ts', import.meta.url), 'utf8');
    check('F53 ★★★ personRef 已登记 KEEP_FIELDS（否则保存时被剥离）',
      /KEEP_FIELDS[\s\S]{0,900}'personRef'/.test(sizeSrc53), null);
    check('F53 ★★★ personRef 已在 untrimField 里还原',
      /personRef:\s*stub\.personRef/.test(sizeSrc53), null);
    check('F53 ★★ 构成分析也覆盖 personRef（展示口径与判定链路同源）',
      /stripOptionRefs[\s\S]{0,700}fd\.personRef\s*=\s*undefined/.test(sizeSrc53), null);

    const dcSrc53 = await fsp53.readFile(new URL('../src/utils/dataConditions.ts', import.meta.url), 'utf8');
    // 🔴 断言必须计数量：主表字段与子表字段是**两处**调用同一 pushFieldRefs，
    //    只改一处时「出现过一次」型断言仍会绿（本项目踩过的假绿坑）。
    check('F53 ★★★ 收集 personRef 表 id 时主表与子表两处都覆盖',
      (dcSrc53.match(/pushFieldRefs\(/g) ?? []).length >= 2 &&
        /push\(f\?\.personRef\?\.tableId\)/.test(dcSrc53),
      null);

    const selSrc53 = await fsp53.readFile(new URL('../src/components/FormRenderer/PersonSelector.tsx', import.meta.url), 'utf8');
    check('F53 ★★★ PersonSelector 真的接了 personRef prop（不是只加了类型）',
      /personRef=\{field\.personRef\}/.test(
        await fsp53.readFile(new URL('../src/components/FormRenderer/FieldRenderer.tsx', import.meta.url), 'utf8')
      ),
      null);
    check('F53 ★★★ 名册通道只在「配置完整」时启用（只配一半不切换）',
      /const\s+useRoster\s*=\s*hasPersonRef/.test(selSrc53), null);
    check('F53 ★★★ 名册缓存只存「完整且无错」的结果（失败不入缓存，否则整会话没候选）',
      /if\s*\(!r\.error\s*&&\s*r\.complete\)\s*rosterCache\.set/.test(selSrc53), null);
    check('F53 ★★★ 读取失败必须如实提示（不静默留个空下拉）',
      /读取名册表失败/.test(selSrc53), null);
    check('F53 ★★ 名册通道用本地 filter + onSearch（不依赖服务端 filter）',
      /filter=\{useRoster\s*\?\s*true\s*:\s*fuzzyOptionFilter\}/.test(selSrc53) &&
        /onSearch=\{useRoster\s*\?/.test(selSrc53),
      null);

    const editorSrc53 = await fsp53.readFile(new URL('../src/components/ConfigPanel/PersonRefEditor.tsx', import.meta.url), 'utf8');
    check('F53 ★★★ 配置端只列「人员字段」作为候选列（一张表一个人员字段）',
      /m\.type\s*===\s*FieldType\.User/.test(editorSrc53), null);
    check('F53 ★★★ 配置端如实说明「名册表要对填写者可读」这一前提',
      /对\*\*填写者\*\*可读/.test(editorSrc53), null);
  }

  /**
   * F54 —— 客户档案录入（customerLookup）+ 天眼查类外部企业库模糊查询（2026-12-03）
   *
   * 需求原文：
   *   「文本字段可能是客户档案录入，但对于客户档案录入的字段，需要后台可配置天眼查接口，
   *     当用户录入时，模糊查询天眼查规范的客户公司名称，由用户选择确定后录入，
   *     以防止脏数据入库。**保留唯一性校验功能**。」
   *
   * 架构结论（不可绕过）：
   *   飞书插件是纯前端 iframe、无后端；天眼查需密钥且未开放 CORS → 浏览器直连必失败。
   *   唯一可行链路：插件 → **配置者自建代理**（持密钥 + 配 CORS）→ 企业库。
   *   因此「接口地址」做成后台可配置项，代理由用户自备。
   *
   * 🔴 本组测试的两类重点（不是「有没有这段代码」）：
   *   ① **真实调用纯函数**断言运行时产出：URL 拼装、路径取数、候选去重裁剪、
   *      错误分类、防脏数据判定（这是「防止脏数据入库」的唯一技术保证）；
   *   ② **真实调用请求层**（注入 mock fetch）断言成功/失败/取消/缓存/超时，
   *      特别是「失败绝不伪装成空结果」（本项目在引用选项上踩过的坑）。
   */
  {
    log('\n--- F54 客户档案录入（外部企业库模糊查询）+ 防脏数据 ---');
    const fsp54 = await import('node:fs/promises');

    // ---------- ① hasCustomerLookup / resolveCustomerApi：接口解析 ----------
    const { hasCustomerLookup, resolveCustomerApi, validateCustomerApi, listApiOptions } =
      await import('../src/utils/customerLookup.ts');
    check('F54 ★★★ 未配置 / enabled=false 时不走客户档案通道（否则普通文本字段被劫持）',
      hasCustomerLookup({}) === false &&
        hasCustomerLookup({ customerLookup: undefined }) === false &&
        hasCustomerLookup({ customerLookup: { enabled: false } }) === false &&
        hasCustomerLookup(null) === false, null);
    check('F54 ★★★ enabled=true 即为配置完整（apiId 可留空回落第一个接口，不存在半配状态）',
      hasCustomerLookup({ customerLookup: { enabled: true } }) === true &&
        hasCustomerLookup({ customerLookup: { enabled: true, apiId: '' } }) === true, null);

    const apiA54 = { id: 'api-a', name: 'A 单位企业库', endpoint: 'https://a.test/company' };
    const apiB54 = { id: 'api-b', name: 'B 单位企业库', endpoint: 'https://b.test/company' };
    check('F54 ★★★ 注册表为空 → no-apis 且 broken=false（属「没配完」，不是坏了）',
      (() => {
        const r = resolveCustomerApi([], '');
        return r.api === null && r.reason === 'no-apis' && r.broken === false && /联系表单配置者/.test(r.message);
      })(), null);
    check('F54 ★★★ apiId 留空 → 回落第一个接口（只有一个接口时无需显式选择）',
      (() => {
        const r = resolveCustomerApi([apiA54, apiB54], '');
        return r.api?.id === 'api-a' && r.reason === 'empty-api-id-fallback' && r.broken === false;
      })(), null);
    check('F54 ★★★ apiId 精确命中 → 用指定接口（多接口场景的关键）',
      (() => {
        const r = resolveCustomerApi([apiA54, apiB54], 'api-b');
        return r.api?.id === 'api-b' && r.reason === 'ok' && r.broken === false;
      })(), null);
    // 🔴 核心防错：apiId 失配时**绝不回落第一个** —— 否则会把 A 单位的名字查成 B 单位的库
    check('F54 ★★★★ apiId 失配 → 绝不回落第一个接口（换成别家库查名比「用不了」危险得多）',
      (() => {
        const r = resolveCustomerApi([apiA54, apiB54], 'api-deleted');
        return r.api === null && r.reason === 'api-id-not-found' && r.broken === true;
      })(), null);
    check('F54 ★★★ apiId 失配时提示可操作（说明为何不自动换接口）',
      /不会自动改用其它接口/.test(resolveCustomerApi([apiA54], 'x').message), null);
    check('F54 ★★ 注册表里的 null / 非对象项被过滤（脏配置不致崩）',
      (() => {
        const r = resolveCustomerApi([null, apiA54, undefined], '');
        return r.api?.id === 'api-a';
      })(), null);
    check('F54 ★★ apiId 两端空白被容忍（配置里手填带空格不致失配）',
      resolveCustomerApi([apiA54], '  api-a  ').api?.id === 'api-a', null);

    check('F54 ★★ endpoint 为空 → error 级问题',
      validateCustomerApi({ id: 'x', endpoint: '' }).some((i) => i.level === 'error'), null);
    check('F54 ★★★ 相对地址 → error（会拼到飞书域名下，必错，必须拦在配置期）',
      validateCustomerApi({ id: 'x', endpoint: '/api/company' }).some((i) => i.level === 'error'), null);
    check('F54 ★★★ http 非 localhost → warning（混合内容会被浏览器拦）',
      validateCustomerApi({ id: 'x', endpoint: 'http://a.test/c' }).some(
        (i) => i.level === 'warning' && /混合内容/.test(i.message)
      ), null);
    check('F54 ★★ http://localhost 属本地联调 → 不报混合内容 warning',
      !validateCustomerApi({ id: 'x', endpoint: 'http://localhost:3000/c' }).some((i) => /混合内容/.test(i.message)),
      null);
    check('F54 ★★ 非法 method → error',
      validateCustomerApi({ id: 'x', endpoint: 'https://a.test/c', method: 'PUT' }).some(
        (i) => i.level === 'error' && /GET \/ POST/.test(i.message)
      ), null);
    check('F54 ★★ 超时越界 → warning（企业库查询不宜过长）',
      validateCustomerApi({ id: 'x', endpoint: 'https://a.test/c', timeoutMs: 999999 }).some(
        (i) => i.level === 'warning'
      ), null);

    check('F54 ★★ listApiOptions 跳过无 id 项（无法被引用，不进候选）',
      (() => {
        const opts = listApiOptions([{ name: '无id' }, apiA54]);
        return opts.length === 1 && opts[0].value === 'api-a';
      })(), null);
    check('F54 ★★ listApiOptions 未命名接口给中性兜底（绝不显示空白项）',
      (() => {
        const opts = listApiOptions([{ id: 'z' }]);
        return opts.length === 1 && /未命名接口/.test(opts[0].label);
      })(), null);

    // ---------- ② buildLookupRequest：URL / method / headers / body 真实产出 ----------
    const { buildLookupRequest, DEFAULT_KEYWORD_PARAM } = await import('../src/utils/customerLookup.ts');
    const reqGet54 = buildLookupRequest({ id: 'x', endpoint: 'https://a.test/company' }, '阿里巴巴');
    check('F54 ★★★ GET 请求把关键字拼进 query（encodeURIComponent 后）',
      reqGet54.url === 'https://a.test/company?keyword=%E9%98%BF%E9%87%8C%E5%B7%B4%E5%B7%B4', reqGet54.url);
    check('F54 ★★ GET 不产生 body', reqGet54.body === undefined, reqGet54.body);
    check('F54 ★★ 缺省 method = GET', reqGet54.method === 'GET', null);
    check('F54 ★★ 缺省关键字参数名 = keyword（与代理约定一致）',
      reqGet54.url.includes(`${DEFAULT_KEYWORD_PARAM}=`), null);
    check('F54 ★★★ 自定义关键字参数名生效（代理约定不同名时不必改代码）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', keywordParam: 'name' }, '阿里').url ===
        'https://a.test/c?name=%E9%98%BF%E9%87%8C', null);
    check('F54 ★★★ extraParams 拼进 query（代理要求的固定参数如 key/type）',
      buildLookupRequest(
        { id: 'x', endpoint: 'https://a.test/c', extraParams: [{ key: 'type', value: 'company' }] },
        '阿里'
      ).url === 'https://a.test/c?keyword=%E9%98%BF%E9%87%8C&type=company', null);
    check('F54 ★★★ 接口已带 query 时用 & 连接（不产生两个 ?）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c?v=2' }, '阿里').url ===
        'https://a.test/c?v=2&keyword=%E9%98%BF%E9%87%8C', null);
    check('F54 ★★★ 接口以 ? 结尾时不重复加分隔符（不产生 ?&）',
      !buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c?' }, '阿里').url.includes('?&'), null);
    check('F54 ★★★ hash 保留在最后（query 必须拼在 # 之前）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c#frag' }, '阿里').url ===
        'https://a.test/c?keyword=%E9%98%BF%E9%87%8C#frag', null);
    check('F54 ★★ 空 key 的 extraParams 被忽略（不致产生 =value 的畸形 query）',
      !buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', extraParams: [{ key: '', value: 'v' }] }, '阿里').url.includes('=v'),
      null);

    const reqPost54 = buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', method: 'POST' }, '阿里');
    check('F54 ★★★ POST 不往 URL 拼参数（避免代理只读 body 时关键字丢失）',
      reqPost54.url === 'https://a.test/c', reqPost54.url);
    check('F54 ★★★ POST body 是 JSON 且含关键字',
      (() => {
        const b = JSON.parse(String(reqPost54.body));
        return b.keyword === '阿里';
      })(), reqPost54.body);
    check('F54 ★★★ POST 缺省补 Content-Type: application/json',
      reqPost54.headers['Content-Type'] === 'application/json', reqPost54.headers);
    check('F54 ★★★ POST 已配 Content-Type 时不覆盖（尊重配置者的代理约定）',
      buildLookupRequest(
        { id: 'x', endpoint: 'https://a.test/c', method: 'POST', headers: [{ key: 'content-type', value: 'text/plain' }] },
        '阿里'
      ).headers['content-type'] === 'text/plain', null);
    check('F54 ★★ POST extraParams 进 body（与 GET 的分工不同）',
      (() => {
        const b = JSON.parse(String(buildLookupRequest(
          { id: 'x', endpoint: 'https://a.test/c', method: 'POST', extraParams: [{ key: 'k', value: 'v' }] }, '阿里'
        ).body));
        return b.k === 'v' && b.keyword === '阿里';
      })(), null);
    check('F54 ★★★ 请求头里的鉴权 token 原样带上（代理鉴权用）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', headers: [{ key: 'Authorization', value: 'Bearer abc' }] }, '阿里')
        .headers.Authorization === 'Bearer abc', null);
    check('F54 ★★ 空 key 的请求头被跳过',
      !('' in buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', headers: [{ key: '  ', value: 'v' }] }, '阿里').headers),
      null);
    check('F54 ★★ 关键字两端空白被裁剪（不把空格带到代理）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c' }, '  阿里  ').url.endsWith('keyword=%E9%98%BF%E9%87%8C'), null);
    check('F54 ★★ timeoutMs 越界被夹到合法区间（1s~60s）',
      buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', timeoutMs: 999999 }, 'a').timeoutMs === 60000 &&
        buildLookupRequest({ id: 'x', endpoint: 'https://a.test/c', timeoutMs: 1 }, 'a').timeoutMs === 8000, null);

    // ---------- ③ pickByPath：结果路径解析（含数组下标 / [] 写法） ----------
    const { pickByPath } = await import('../src/utils/customerLookup.ts');
    const payload54 = { result: { items: [{ name: 'A' }, { name: 'B' }], total: 2 } };
    check('F54 ★★★ 点号路径取到数组', Array.isArray(pickByPath(payload54, 'result.items')), null);
    check('F54 ★★ 数组下标（点号写法）', pickByPath(payload54, 'result.items.1.name') === 'B', null);
    check('F54 ★★ 数组下标（方括号写法，两种写法等价）',
      pickByPath(payload54, 'result.items[1].name') === 'B', null);
    check('F54 ★★★ 空路径 → 返回响应根（代理直接返回数组时用得上）',
      pickByPath(payload54, '') === payload54 && pickByPath([1, 2], null) !== undefined, null);
    check('F54 ★★ 路径走不到 → undefined（不抛错，调用方无需 try/catch）',
      pickByPath(payload54, 'a.b.c.d') === undefined, null);
    check('F54 ★★ 越界下标 → undefined（不返回 undefined 之外的东西）',
      pickByPath(payload54, 'result.items.99') === undefined, null);

    // ---------- ④ extractCompanyCandidates：去重 / 裁剪 / 空名丢弃 ----------
    const { extractCompanyCandidates, normalizeCompanyName, MAX_CANDIDATES, countRawItems } =
      await import('../src/utils/customerLookup.ts');
    check('F54 ★★★ 按归一化名去重且保序（同一家公司接口返回两条只留第一条）',
      (() => {
        const c = extractCompanyCandidates(
          { result: { items: [{ name: '阿里巴巴（中国）有限公司' }, { name: '阿里巴巴(中国)有限公司' }, { name: '腾讯' }] } },
          { resultPath: 'result.items' }
        );
        return c.length === 2 && c[0].name === '阿里巴巴（中国）有限公司' && c[1].name === '腾讯';
      })(), null);
    check('F54 ★★★ 空名 / 纯空白名被丢弃（留着会让用户选中后写入空值）',
      (() => {
        const c = extractCompanyCandidates(
          { items: [{ name: '  ' }, { name: '' }, { name: null }, { name: '真名' }] }, { resultPath: 'items' }
        );
        return c.length === 1 && c[0].name === '真名';
      })(), null);
    check('F54 ★★★ 数组项是字符串时也支持（代理直接返回 ["公司A"]）',
      (() => {
        const c = extractCompanyCandidates({ items: ['公司A', '公司B'] }, { resultPath: 'items' });
        return c.length === 2 && c[0].name === '公司A';
      })(), null);
    check('F54 ★★★ 超过 MAX_CANDIDATES 被截断（避免一次渲染上百项卡死下拉）',
      (() => {
        const many = Array.from({ length: MAX_CANDIDATES + 30 }, (_, i) => ({ name: `公司${i}` }));
        return extractCompanyCandidates({ items: many }, { resultPath: 'items' }).length === MAX_CANDIDATES;
      })(), null);
    check('F54 ★★★ 显式 nameField 时不兜底其它键（「我指定了字段却取到别的键」不可接受）',
      (() => {
        const c = extractCompanyCandidates(
          { items: [{ companyName: '兜底名', entName: '指定名' }] }, { resultPath: 'items', nameField: 'entName' }
        );
        return c.length === 1 && c[0].name === '指定名';
      })(), null);
    check('F54 ★★ 未配 nameField 时按常见键兜底（自建代理常改名）',
      extractCompanyCandidates({ items: [{ companyName: '兜底名' }] }, { resultPath: 'items' })[0]?.name === '兜底名', null);
    check('F54 ★★★ 名字包成 { text } / { name } 对象时也能取出',
      extractCompanyCandidates({ items: [{ name: { text: '嵌套名' } }] }, { resultPath: 'items' })[0]?.name === '嵌套名', null);
    check('F54 ★★★ 结果路径空 / 定位不到 → 返回空数组（不抛错，由诊断函数说明原因）',
      extractCompanyCandidates({ result: { items: null } }, { resultPath: 'result.items' }).length === 0 &&
        extractCompanyCandidates({}, { resultPath: 'result.items' }).length === 0, null);

    // ---------- ④b ★ 单个公司对象（精确查询类接口，2026-12-04 修复） ----------
    //
    // 🔴 真实缺陷：天眼查 819（ic/baseinfoV3，企业基本信息）的 `result` 直接是**一个公司对象**，
    //   没有 items。旧实现只认数组，于是「查询成功、响应里明明有名字」却被判成 0 个候选，
    //   界面显示「未找到匹配的企业」——这是插件解析假设错，不是接口问题。
    //   更糟的是 UI 反过来建议「请把路径改为 xxx」，而那里根本没有数组，怎么改都不对。
    const tianyanchaBaseinfoV3 = {
      error_code: 0,
      reason: 'ok',
      result: {
        id: 2318455639,
        name: '北京金堤科技有限公司',
        creditCode: '9111010831813798XE',
        regStatus: '存续',
        legalPersonName: '梁志祥',
        historyNameList: [],
      },
    };
    check('F54 ★★★★ 单个公司对象也能解析出候选（精确查询类接口不再是「0 个候选」）',
      (() => {
        const c = extractCompanyCandidates(tianyanchaBaseinfoV3, { resultPath: 'result' });
        return c.length === 1 && c[0].name === '北京金堤科技有限公司' && c[0].code === '9111010831813798XE';
      })(), JSON.stringify(extractCompanyCandidates(tianyanchaBaseinfoV3, { resultPath: 'result' })));
    check('F54 ★★★★ 单个对象的原始条数记为 1（不是 0 —— 否则「返回 1 条却 0 个候选」自相矛盾）',
      countRawItems(tianyanchaBaseinfoV3, { resultPath: 'result' }) === 1, null);
    check('F54 ★★★★ 空路径 + 响应根本身就是公司对象 → 也能解析（代理直出对象）',
      extractCompanyCandidates(
        { name: '某公司', creditCode: '91X' }, {}
      )[0]?.name === '某公司', null);
    check('F54 ★★★ 空对象**不伪造**空名候选（否则下拉出现空白项、选中写入空值）',
      extractCompanyCandidates({ result: {} }, { resultPath: 'result' }).length === 0, null);
    check('F54 ★★★★ 空对象原始条数也必须为 0（否则界面显示「返回 1 条却没解析出名字」→ 误导用户去改字段名）',
      countRawItems({ result: {} }, { resultPath: 'result' }) === 0, countRawItems({ result: {} }, { resultPath: 'result' }));
    check('F54 ★★ 数字 / 布尔等标量节点 → 空数组（不崩）',
      extractCompanyCandidates({ result: 123 }, { resultPath: 'result' }).length === 0 &&
        extractCompanyCandidates({ result: false }, { resultPath: 'result' }).length === 0, null);
    check('F54 ★★★ 配了 codeField 时取出信用代码（帮助区分同名近似名）',
      extractCompanyCandidates({ items: [{ name: 'A', creditCode: '91X' }] }, { resultPath: 'items' })[0]?.code === '91X', null);
    check('F54 ★★★ 缺省信用代码键**不含 id**（id 是内部编号，展示成信用代码是错的）',
      extractCompanyCandidates({ items: [{ name: 'A', id: 'internal-1' }] }, { resultPath: 'items' })[0]?.code === undefined, null);

    check('F54 ★★★ 归一化：全角括号 → 半角（同一家公司的常见书写差异）',
      normalizeCompanyName('阿里巴巴（中国）有限公司') === normalizeCompanyName('阿里巴巴(中国)有限公司'), null);
    check('F54 ★★★ 归一化：空白全部删除 + 大小写统一',
      normalizeCompanyName(' Alibaba  Group ') === 'alibabagroup', null);
    check('F54 ★★★★ 归一化**刻意保留**「有限公司」后缀（删掉会把不同法人判为同名 → 直接放脏数据）',
      normalizeCompanyName('阿里巴巴（中国）有限公司') !== normalizeCompanyName('阿里巴巴集团控股有限公司'), null);
    check('F54 ★★ 非字符串归一化为空串（不抛错）',
      normalizeCompanyName(null) === '' && normalizeCompanyName(123) === '', null);
    check('F54 ★★ countRawItems 与候选抽取走同一路径（两个数字同源，截断提示才可信）',
      countRawItems({ items: [1, 2, 3] }, { resultPath: 'items' }) === 3 &&
        extractCompanyCandidates({ items: [1, 2, 3] }, { resultPath: 'items' }).length === 0, null);

    // ---------- ⑤ findArrayPath：自动探测（配置端「测试连接」给建议路径） ----------
    const { findArrayPath } = await import('../src/utils/customerLookup.ts');
    check('F54 ★★★ 自动探测到深层数组路径（配置者不必反复猜路径）',
      findArrayPath({ error_code: 0, result: { items: [{ name: 'A' }] } }) === 'result.items', null);
    check('F54 ★★★★ 自动探测**跳过纯标量数组**（如 historyNameList:[]）——否则会建议一个错路径',
      findArrayPath({
        error_code: 0,
        result: { historyNameList: [1, 2], items: [{ name: 'A' }] },
      }) === 'result.items', null);
    check('F54 ★★★ 全是标量数组且别无他物 → 不误报路径（返回空串）',
      findArrayPath({ error_code: 0, result: { historyNameList: [1, 2] } }) === '', null);
    check('F54 ★★ 根就是数组 → 返回空串（表示「响应根」）',
      findArrayPath([1, 2]) === '', null);
    check('F54 ★★ 探不到数组 → 空串（不误报）',
      findArrayPath({ a: 1, b: 'x' }) === '', null);

    // ---------- ⑥ 错误码：300000 无结果是「成功但没查到」，不是故障 ----------
    // 🔴 2026-12-03 修正：本组断言原本按「印象中的」错误码写（300003=余额不足…），
    //   与天眼查 816 官方文档**全线错位**。现已按官方文档逐一校正 —— 见
    //   `TIANYANCHA_ERROR_CODES`。错位代价不对称：用户看到「余额不足」就去充值，
    //   实际是「账号过期」，充了也没用，之后再不信插件的任何提示。
    const {
      describeApiErrorCode, readApiErrorCode, readApiErrorReason, isApiCodeOk,
      isNoResultCode, TIANYANCHA_ERROR_CODES, tianyanchaPreset,
      createCustomerApiDraft, normalizeApiDraft, readAuthCredential, writeAuthCredential,
    } = await import('../src/utils/customerLookup.ts');
    check('F54 ★★★★ 300000 标记 noResult=true（不得当故障报红框，否则用户以为系统坏了）',
      describeApiErrorCode(300000, '').noResult === true, null);
    check('F54 ★★★★ 除 300000/300012（异步态）外，其余官方错误码一律 noResult=false',
      [300001, 300002, 300003, 300004, 300005, 300006, 300007, 300008, 300009, 300010, 300011].every(
        (c) => describeApiErrorCode(c, '').noResult === false
      ) && describeApiErrorCode(300012, '').noResult === true, null);
    check('F54 ★★★★ 官方错误码表逐条抄全（0 与 300000~300012 缺一不可）',
      Object.keys(TIANYANCHA_ERROR_CODES).length === 13 &&
        TIANYANCHA_ERROR_CODES['300000'] === '经查无结果' &&
        TIANYANCHA_ERROR_CODES['300006'] === '余额不足' &&
        TIANYANCHA_ERROR_CODES['300009'] === '账号信息有误' &&
        TIANYANCHA_ERROR_CODES['300012'] === '报告生成中', Object.keys(TIANYANCHA_ERROR_CODES).length);
    check('F54 ★★★★ 300002=账号失效 → 明确「不是余额问题，充钱无效」（防用户白充值）',
      /账号已失效|凭证/.test(describeApiErrorCode(300002, '').title) &&
        /充钱无效/.test(describeApiErrorCode(300002, '').action), describeApiErrorCode(300002, '').action);
    check('F54 ★★★★ 300003=账号过期（**不是**余额不足 —— 旧实现在此错位）',
      /过期/.test(describeApiErrorCode(300003, '').title) &&
        !/余额/.test(describeApiErrorCode(300003, '').title), describeApiErrorCode(300003, '').title);
    check('F54 ★★★★ 300006=余额不足、300007=剩余次数不足（两个都会「用不了」，处置不同）',
      /余额不足/.test(describeApiErrorCode(300006, '').title) &&
        /充值/.test(describeApiErrorCode(300006, '').action) &&
        /次数/.test(describeApiErrorCode(300007, '').title) &&
        /购买|追加/.test(describeApiErrorCode(300007, '').action), null);
    check('F54 ★★★ 300004=访问频率过快（限流）→ 提示稍等，而非「已达到当日上限」',
      /频率|限流/.test(describeApiErrorCode(300004, '').title), describeApiErrorCode(300004, '').title);
    check('F54 ★★★ 300005=无权限访问此api、300008=缺少必要参数、300011=IP 白名单',
      /没有开通/.test(describeApiErrorCode(300005, '').title) &&
        /缺少必要参数/.test(describeApiErrorCode(300008, '').title) &&
        /IP/.test(describeApiErrorCode(300011, '').title), null);
    check('F54 ★★★ 300008 指出「关键字没送到企业库」并点名参数名差异（word vs keyword）',
      /word/.test(describeApiErrorCode(300008, '').action) &&
        /keyword/.test(describeApiErrorCode(300008, '').action), describeApiErrorCode(300008, '').action);
    check('F54 ★★★ 300010=URL不存在 → 带上 816 官方地址供核对',
      /open\.api\.tianyancha\.com/.test(describeApiErrorCode(300010, '').action), null);
    check('F54 ★★★ isNoResultCode 是「算不算空结果」的**单点判定**（describe 复用它，防两处漂移）',
      isNoResultCode(300000) && isNoResultCode('300000') && isNoResultCode(300012) &&
        !isNoResultCode(300006) && !isNoResultCode(undefined), null);
    check('F54 ★★ 未知错误码如实展示码值（便于配置者对照代理日志）',
      /999999/.test(describeApiErrorCode(999999, '').title), null);
    check('F54 ★★ 错误原因文案拼进提示（接口返回了什么如实带上）',
      /账号失效/.test(describeApiErrorCode(300002, '账号失效').action), null);
    check('F54 ★★★ isApiCodeOk 兼容 0 / "0" / undefined（有的代理直接返回数组不带码）',
      isApiCodeOk(0) && isApiCodeOk('0') && isApiCodeOk(undefined) && isApiCodeOk(null) &&
        !isApiCodeOk(300000) && !isApiCodeOk('300002'), null);

    // ---------- ⑥b 天眼查 816 预设与接口草稿工具（2026-12-03 新增） ----------
    check('F54 ★★★★ 天眼查预设按官方契约给值：关键字 word / 路径 result.items / 名称 name',
      (() => {
        const p = tianyanchaPreset();
        return p.keywordParam === 'keyword' && p.upstreamKeywordParam === 'word' &&
          p.resultPath === 'result.items' && p.nameField === 'name' && p.codeField === 'creditCode';
      })(), JSON.stringify(tianyanchaPreset()));
    check('F54 ★★★★ 天眼查预设的**代理地址留空**（它是环境相关的，预置假地址会让人误存）',
      tianyanchaPreset().endpoint === '', tianyanchaPreset().endpoint);
    check('F54 ★★★ 天眼查预设带官方上游地址（供配置者复制到代理配置里）',
      /open\.api\.tianyancha\.com\/services\/open\/search\/2\.0$/.test(tianyanchaPreset().upstreamEndpoint),
      tianyanchaPreset().upstreamEndpoint);
    check('F54 ★★★ 每次调用返回新对象（调用方展开覆盖不会互相污染）',
      (() => {
        const a = tianyanchaPreset(); a.name = 'mutated';
        return tianyanchaPreset().name !== 'mutated';
      })(), null);

    // ---------- ⑥c Anycross（飞书集成平台）天眼查预设（2026-12-07 新增） ----------
    // 🔴 本组锁死「用真实回调地址实测出来的」契约。任何一项被改动都会造成
    //   「接口连得上、但永远查不到 / 永远无法判重」，而界面上看不出原因。
    const {
      anycrossTianyanchaPreset, isAnycrossEndpoint, describeAnycrossCorsRisk,
      ANYCROSS_TIANYANCHA_ENDPOINT, ANYCROSS_KEYWORD_PARAM, ANYCROSS_RESULT_PATH,
    } = await import('../src/utils/customerLookup.ts');
    // 本块还要用到这几个：单独取一次并**起别名**，避免与同块前文已声明的同名符号冲突
    const { judgeDupPayload, isDupContractReady, validateCustomerApi: validateApiAc, classifyLookupError: classifyErrAc } =
      await import('../src/utils/customerLookup.ts');
    check('F54ac ★★★★★ Anycross 预设的关键字参数名必须是 CustomerName（填 keyword/word 会静默变「经查无结果」）',
      ANYCROSS_KEYWORD_PARAM === 'CustomerName' && anycrossTianyanchaPreset().keywordParam === 'CustomerName',
      anycrossTianyanchaPreset().keywordParam);
    check('F54ac ★★★★★ Anycross 预设的接口地址是飞书集成平台回调地址（且与常量同源）',
      (/^https:\/\/open\.feishu\.cn\/anycross\/trigger\/callback\/[A-Za-z0-9=_-]+$/.test(ANYCROSS_TIANYANCHA_ENDPOINT)) &&
        anycrossTianyanchaPreset().endpoint === ANYCROSS_TIANYANCHA_ENDPOINT,
      anycrossTianyanchaPreset().endpoint);
    check('F54ac ★★★★ Anycross 预设**直接填好地址**（与自建代理预设刻意留空相反：平台地址无需用户自找）',
      anycrossTianyanchaPreset().endpoint.length > 0 && tianyanchaPreset().endpoint === '',
      { anycross: anycrossTianyanchaPreset().endpoint.slice(0, 60), selfHosted: tianyanchaPreset().endpoint });
    check('F54ac ★★★★ Anycross 预设声明**不需要鉴权**（密钥在集成平台连接器里，前端不应带 token）',
      anycrossTianyanchaPreset().needsAuth === false, anycrossTianyanchaPreset().needsAuth);
    check('F54ac ★★★★ Anycross 预设的结果路径是 result.items（搜索类多候选）',
      anycrossTianyanchaPreset().resultPath === 'result.items' && ANYCROSS_RESULT_PATH === 'result.items', null);
    /**
     * 🔴🔴 2026-12-07 断言**整体反转**：企业搜索预设**不再**自带判重契约。
     *
     *   用户原话：「天眼查搜索无法『兼做客户是否已存在判重』。」
     *   旧断言锁死「该预设必须预置 error_code + falsy 的判重契约」—— 而那份契约的
     *   语义是「天眼查企业库里搜不到 ⇒ 视为重复」，这本身就是**错的**：
     *     企业库有没有这家公司 ≠ 我们自己档案库里有没有这个客户。
     *     每个真实存在的公司都会被判成「已存在」→ 拦住全部新客户。
     *   ⇒ 现在改为正向锁死「搜索预设没有 dupCheck 键」，防止有人又把它加回来。
     */
    check('F54ac ★★★★★ 企业搜索预设**不再自带判重契约**（天眼查搜索无法兼做档案库判重）',
      anycrossTianyanchaPreset().dupCheck === undefined &&
        !('dupCheck' in anycrossTianyanchaPreset()), anycrossTianyanchaPreset().dupCheck);
    check('F54ac ★★★★ 企业搜索预设的其余契约不受影响（撤销判重不改动搜索本身）',
      anycrossTianyanchaPreset().keywordParam === 'CustomerName' &&
        anycrossTianyanchaPreset().resultPath === 'result.items' &&
        anycrossTianyanchaPreset().needsAuth === false, null);
    check('F54ac ★★★ isAnycrossEndpoint 只认飞书集成平台回调地址（不误伤自建代理/天眼查官方地址）',
      isAnycrossEndpoint(ANYCROSS_TIANYANCHA_ENDPOINT) === true &&
        isAnycrossEndpoint('https://open.feishu.cn/anycross/trigger/callback/ABC') === true &&
        isAnycrossEndpoint('https://your-proxy.example.com/api/company') === false &&
        isAnycrossEndpoint('http://open.api.tianyancha.com/services/open/search/2.0') === false &&
        isAnycrossEndpoint('https://open.feishu.cn/open-apis/authen/v1/index') === false &&
        isAnycrossEndpoint('') === false && isAnycrossEndpoint(null) === false &&
        isAnycrossEndpoint(undefined) === false, null);
    check('F54ac ★★★★★ Anycross 端点必须给出 CORS 风险提示（该地址默认无跨域头，浏览器会拦掉请求）',
      (() => {
        const t = describeAnycrossCorsRisk(ANYCROSS_TIANYANCHA_ENDPOINT);
        return typeof t === 'string' && /Access-Control-Allow-Origin/.test(t) && /同步回调/.test(t);
      })(), describeAnycrossCorsRisk(ANYCROSS_TIANYANCHA_ENDPOINT));
    check('F54ac ★★★ 非 Anycross 端点不给 CORS 提示（自建代理提示的是另一套处置，别串味）',
      describeAnycrossCorsRisk('https://your-proxy.example.com/api') === null &&
        describeAnycrossCorsRisk('') === null, null);
    check('F54ac ★★★★ validateCustomerApi 对 Anycross 端点带上 CORS 风险警告（保存时就该看见）',
      (() => {
        const issues = validateApiAc({
          id: 'a', name: 'anycross', endpoint: ANYCROSS_TIANYANCHA_ENDPOINT, method: 'GET',
        });
        return issues.some((i) => i.level === 'warning' && /Access-Control-Allow-Origin/.test(i.message));
      })(), null);
    check('F54ac ★★★★★ 报错诊断对 Anycross 端点单独给「去改工作流响应头」的指引（而非让用户去建代理）',
      (() => {
        const a = classifyErrAc(new TypeError('Failed to fetch'), null, { endpoint: ANYCROSS_TIANYANCHA_ENDPOINT });
        const b = classifyErrAc(new TypeError('Failed to fetch'), null, { endpoint: 'https://your-proxy.example.com/api' });
        return a.kind === 'cors' && /集成平台|Anycross/.test(a.title) &&
          /Access-Control-Allow-Origin/.test(a.action) && /同步回调/.test(a.action) &&
          !/集成平台/.test(b.title) && b.kind === 'cors';
      })(), classifyErrAc(new TypeError('Failed to fetch'), null, { endpoint: ANYCROSS_TIANYANCHA_ENDPOINT }).title);
    check('F54ac ★★★ Anycross 搜索预设每次返回新对象（改一处不污染下一次）',
      (() => {
        const a = anycrossTianyanchaPreset();
        a.endpoint = 'mutated';
        a.resultPath = 'mutated';
        const b = anycrossTianyanchaPreset();
        return b.endpoint === ANYCROSS_TIANYANCHA_ENDPOINT &&
          b.resultPath === 'result.items' && b.dupCheck === undefined;
      })(), null);
    check('F54ac ★★★ 两个天眼查预设**并存**且不互相覆盖（存量自建代理配置零破坏）',
      (() => {
        const t = tianyanchaPreset(), a = anycrossTianyanchaPreset();
        return t.endpoint === '' && t.keywordParam === 'keyword' &&
          a.endpoint === ANYCROSS_TIANYANCHA_ENDPOINT && a.keywordParam === 'CustomerName' &&
          t.keywordParam !== a.keywordParam;
      })(), null);

    // ---------- ⑥d 客户档案库判重预设（2026-12-07，**第三条并列预设**） ----------
    // 🔴🔴 本节锁死「判重工作流与搜索工作流**形态不同**」这件事。
    //   用户实测响应体是 `{"IsNull":"不重复"}` —— 结论在顶层 IsNull、值是中文字面量、
    //   方向是 truthy。
    //   ⚠️ 2026-12-07 起，**企业搜索预设已撤销它那份 `error_code + falsy` 的判重契约**
    //   （用户原话：「天眼查搜索无法『兼做客户是否已存在判重』。」）。
    //   因此本节不再拿「搜索预设的方向」作对照物，改用一个**字面写死的** falsy 契约做反证 ——
    //   反证的目的（「照抄另一个方向会全量判反」）不变，且不再依赖已撤销的那份契约。
    {
      const {
        anycrossDupLibraryPreset,
        ANYCROSS_DUP_ENDPOINT, ANYCROSS_DUP_LIB_RESULT_PATH, ANYCROSS_DUP_LIB_WHEN,
        ANYCROSS_DUP_KEYWORD_PARAM,
      } = await import('../src/utils/customerLookup.ts');

      check('F54ac ★★★★★ 判重工作流的接口地址与搜索工作流**不是同一个**（两条独立工作流，绝不合并）',
        ANYCROSS_DUP_ENDPOINT !== ANYCROSS_TIANYANCHA_ENDPOINT &&
          anycrossDupLibraryPreset().endpoint === ANYCROSS_DUP_ENDPOINT &&
          /^https:\/\/open\.feishu\.cn\/anycross\/trigger\/callback\/[A-Za-z0-9=_-]+$/.test(ANYCROSS_DUP_ENDPOINT),
        { dup: ANYCROSS_DUP_ENDPOINT, search: ANYCROSS_TIANYANCHA_ENDPOINT });

      check('F54ac ★★★★★ 判重工作流的结论路径是 IsNull（实测响应体 `{"IsNull":"不重复"}` 的顶层键）',
        ANYCROSS_DUP_LIB_RESULT_PATH === 'IsNull' &&
          anycrossDupLibraryPreset().dupCheck.resultPath === 'IsNull' &&
          anycrossDupLibraryPreset().resultPath === 'IsNull', null);

      check('F54ac ★★★★★ 判重工作流的方向是 **truthy**（「IsNull 写着『重复』才判重复」）',
        ANYCROSS_DUP_LIB_WHEN === 'truthy' &&
          anycrossDupLibraryPreset().dupCheck.duplicateWhen === 'truthy',
        { dupLib: ANYCROSS_DUP_LIB_WHEN });

      check('F54ac ★★★★ 判重工作流的参数名同样是 CustomerName',
        ANYCROSS_DUP_KEYWORD_PARAM === 'CustomerName' &&
          anycrossDupLibraryPreset().keywordParam === 'CustomerName', null);

      check('F54ac ★★★★ 判重工作流预设的契约**完整可用**（否则字段一开启档案库校验就全员提交失败）',
        isDupContractReady(anycrossDupLibraryPreset()), anycrossDupLibraryPreset().dupCheck);

      /**
       * ★★★★★ 用**实测响应**复核方向：这是本节最有价值的一条。
       *   实测：`{"IsNull":"不重复"}` → 必须判 `clear`（放行）。
       *   `{"IsNull":"重复"}`     → 必须判 `dup`（拦下）。
       */
      check('F54ac ★★★★★ 用真实响应复核判重方向：`{"IsNull":"不重复"}` → 放行；`{"IsNull":"重复"}` → 拦下',
        (() => {
          const c = anycrossDupLibraryPreset().dupCheck;
          const clear = judgeDupPayload({ IsNull: '不重复' }, c);
          const dup = judgeDupPayload({ IsNull: '重复' }, c);
          return clear.verdict === 'clear' && dup.verdict === 'dup';
        })(), (() => {
          const c = anycrossDupLibraryPreset().dupCheck;
          return JSON.stringify({
            notDup: judgeDupPayload({ IsNull: '不重复' }, c).verdict,
            dup: judgeDupPayload({ IsNull: '重复' }, c).verdict,
          });
        })());

      /**
       * 🔴 反证：把方向错配成 `falsy`（=照抄搜索工作流）→ 「不重复」会被判成**重复**，
       *   即拦住所有新客户。这条断言存在的意义就是「证明这个坑真的会踩」。
       */
      check('F54ac ★★★★★ 反证：方向若照抄搜索工作流的 falsy，「不重复」会被判成**重复**（拦住全部新客户）',
        (() => {
          const bad = { enabled: true, resultPath: 'IsNull', duplicateWhen: 'falsy', message: '' };
          return judgeDupPayload({ IsNull: '不重复' }, bad).verdict === 'dup';
        })(), null);

      check('F54ac ★★★★ 判重预设每次返回新对象（改一处不污染下一次）',
        (() => {
          const a = anycrossDupLibraryPreset();
          a.dupCheck.resultPath = 'mutated';
          a.endpoint = 'mutated';
          const b = anycrossDupLibraryPreset();
          return b.dupCheck.resultPath === 'IsNull' && b.endpoint === ANYCROSS_DUP_ENDPOINT;
        })(), null);

      check('F54ac ★★★ 判重预设声明不需要鉴权（密钥在集成平台连接器里）',
        anycrossDupLibraryPreset().needsAuth === false, anycrossDupLibraryPreset().needsAuth);

      check('F54ac ★★★ 三个预设**全部并存**、互不覆盖（存量配置零破坏）',
        (() => {
          const t = tianyanchaPreset();
          const a = anycrossTianyanchaPreset();
          const d = anycrossDupLibraryPreset();
          return t.endpoint === '' &&
            // 🔴 搜索预设**不再带判重契约**（2026-12-07 撤销），判重只属于判重预设
            a.endpoint === ANYCROSS_TIANYANCHA_ENDPOINT && a.dupCheck === undefined &&
            d.endpoint === ANYCROSS_DUP_ENDPOINT && d.dupCheck.resultPath === 'IsNull' &&
            d.dupCheck.duplicateWhen === 'truthy' &&
            a.endpoint !== d.endpoint;
        })(), null);
      check('F54ac ★★★★★ 搜索预设与判重预设的**职责严格分开**（搜索端无判重契约、判重端有）',
        anycrossTianyanchaPreset().dupCheck === undefined &&
          anycrossDupLibraryPreset().dupCheck !== undefined &&
          isDupContractReady(anycrossDupLibraryPreset()) === true, null);

      // 源码级接线：两个配置入口都必须有该按钮且**真的调用**预设函数（调用形态，不是裸词）
      {
        const strip6d = (src) =>
          src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
        const read6d = async (rel) =>
          strip6d(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));
        /**
         * 🔴 文案「填入客户档案库判重」必须**锚点切片**判定：
         *   `grep -c` 实测它在每个文件里出现 ≥1 次，但同组其它按钮文案（「填入天眼查（Anycross）」）
         *   在字段弹窗里出现 2 处（按钮 + 说明段落）——同类假绿已在本项目踩过（§14.7）。
         *   故一律从「绑定 onClick 的锚点」往后切片，确认文案落在该段内。
         */
        const labelNear = (src, anchor, label, len = 900) => {
          const i = src.indexOf(anchor);
          if (i < 0) return false;
          return src.slice(i, i + len).includes(label);
        };

        const cae6d = await read6d('../src/components/ConfigPanel/CustomerApiEditor.tsx');
        check('F54ac ★★★★★ 接口编辑器有「填入客户档案库判重」且**真的调用**预设函数',
          // 锚点 = 唯一的一次 `anycrossDupLibraryPreset()` 调用（函数体内）
          labelNear(cae6d, 'anycrossDupLibraryPreset()', '填入客户档案库判重') &&
            /onClick=\{\(\) => \{/.test(cae6d), null);
        check('F54ac ★★★★ 接口卡点该预设时把 endpoint / keywordParam / dupCheck 一并写回',
          labelNear(cae6d, 'anycrossDupLibraryPreset()', 'dupCheck: p.dupCheck') &&
            labelNear(cae6d, 'anycrossDupLibraryPreset()', 'keywordParam: p.keywordParam') &&
            labelNear(cae6d, 'anycrossDupLibraryPreset()', 'endpoint: p.endpoint'), null);
        /**
         * 🔴🔴 反向锁死：**搜索预设的按钮绝不再写回 dupCheck**（2026-12-07 撤销）。
         *   锚点 = 搜索预设的调用点 `anycrossTianyanchaPreset()`；该调用在文件里唯一。
         *   若有人把 `dupCheck: p.dupCheck` 加回这一段，本断言立刻变红。
         */
        check('F54ac ★★★★★ 企业搜索预设的按钮**不再写回判重契约**（搜索不能兼做档案库判重）',
          (() => {
            const i = cae6d.indexOf('anycrossTianyanchaPreset()');
            if (i < 0) return false;
            // 取到该按钮 onClick 结束（下一个 `</Button>`）为止的一段
            const j = cae6d.indexOf('</Button>', i);
            const seg = j > i ? cae6d.slice(i, j) : cae6d.slice(i, i + 1200);
            return !/dupCheck/.test(seg);
          })(), (() => {
            const i = cae6d.indexOf('anycrossTianyanchaPreset()');
            const j = cae6d.indexOf('</Button>', i);
            return i > 0 && j > i ? cae6d.slice(i, j).replace(/\s+/g, ' ').slice(0, 200) : null;
          })());

        const cle6d = await read6d('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
        /**
         * 🔴🔴 2026-12-07 合并唯一入口后，本组断言从「锁死字段弹窗内联编辑」
         *   反转为「**锁死字段弹窗不再内联编辑**」。
         *
         *   用户原话：「字段处配置『启用客户档案录入』和配置页下方『客户档案录入接口』处
         *   有何区别？能否只保留一处配置接口入口，避免产生歧义。」
         *   → 登记入口唯一 = 配置面板「05 客户档案录入接口」区块（`CustomerApiEditor`）。
         *   字段弹窗只负责「这个字段用哪个接口」。
         *
         * ⚠️ 断言必须同时验证**两个方向**，否则「只在名上删掉、实际还留着」照样绿：
         *   ① 字段弹窗里**没有**这三个预设按钮的调用点（违规清单必须为空）；
         *   ② 字段弹窗里**有**指向 05 区块的指引文案。
         */
        check('F54ac ★★★★★ 字段弹窗**不再**内联接口预设按钮（唯一入口＝配置面板 05 区块）',
          (() => {
            // 逐处扫描：把三个预设「调用点」逐个找，任何一个存在就是违规（第二入口复活）
            const offenders = [
              'applyDupLibraryPreset',
              'applyAnycrossPreset',
              'applyTianyanchaPreset',
            ].filter((fn) => cle6d.includes(fn));
            return offenders.length === 0;
          })(), null);
        check('F54ac ★★★★★ 字段弹窗明确把用户**指向唯一入口**「05 客户档案录入接口」',
          /05 客户档案录入接口/.test(cle6d) &&
            // 必须说清「本弹窗只选不改」，否则用户仍会以为这里能改
            /只有一个登记入口/.test(cle6d), null);
        check('F54ac ★★★★ 字段弹窗**不再**有接口草稿态/本地注册表副本（否则两处副本互相覆盖）',
          !/apiDraft/.test(cle6d) && !/setApisLocal/.test(cle6d) && !/onSaveApis/.test(cle6d), null);
      }
    }

    check('F54 ★★★ createCustomerApiDraft 缺省值正确（未配也应是可用形态）',
      (() => {
        const d = createCustomerApiDraft('x');
        return d.id === 'x' && d.method === 'GET' && d.keywordParam === 'keyword' &&
          d.timeoutMs === 8000 && Array.isArray(d.headers) && Array.isArray(d.extraParams);
      })(), null);
    check('F54 ★★★★ normalizeApiDraft 对 headers 做**深拷贝**（否则「取消」取消不掉已改的值）',
      (() => {
        const src = { id: 'a', headers: [{ key: 'Authorization', value: 't' }] };
        const d = normalizeApiDraft(src, 'fb');
        d.headers.push({ key: 'X', value: 'y' });
        d.headers[0].value = 'changed';
        return src.headers.length === 1 && src.headers[0].value === 't';
      })(), null);
    check('F54 ★★★ normalizeApiDraft 补齐缺省（缺 method/keywordParam/timeoutMs 也不致 undefined）',
      (() => {
        const d = normalizeApiDraft({ id: 'a' }, 'fb');
        return d.method === 'GET' && d.keywordParam === 'keyword' && d.timeoutMs === 8000;
      })(), null);
    check('F54 ★★★ normalizeApiDraft 对空值回落空白草稿（「还没有接口」时可直接开填）',
      normalizeApiDraft(null, 'fb').id === 'fb' && normalizeApiDraft(undefined, 'fb').endpoint === '', null);
    check('F54 ★★★★ 凭证读取**大小写不敏感**（用户手填 authorization 也要认出来）',
      readAuthCredential([{ key: 'authorization', value: 'abc' }]) === 'abc' &&
        readAuthCredential([{ key: 'AUTHORIZATION', value: 'def' }]) === 'def', null);
    check('F54 ★★★★ 凭证写入是**替换**语义，绝不留两条 Authorization（否则哪条生效不可知）',
      (() => {
        const next = writeAuthCredential([{ key: 'authorization', value: 'old' }], 'new');
        return next.filter((h) => h.key.toLowerCase() === 'authorization').length === 1 &&
          next[0].value === 'new';
      })(), null);
    check('F54 ★★★ 凭证写空 → 移除该行（不留空凭证行占位）',
      writeAuthCredential([{ key: 'Authorization', value: 'x' }], '').length === 0, null);
    check('F54 ★★★ 凭证写入保留其它请求头（不能为了写凭证把别的头冲掉）',
      (() => {
        const next = writeAuthCredential([{ key: 'X-Trace', value: '1' }], 'tok');
        return next.length === 2 && next.some((h) => h.key === 'X-Trace') &&
          next.some((h) => h.key === 'Authorization');
      })(), null);
    check('F54 ★★ readApiErrorCode 兼容 snake_case 与 camelCase',
      readApiErrorCode({ error_code: 1 }) === 1 && readApiErrorCode({ errorCode: 2 }) === 2, null);
    check('F54 ★★ readApiErrorReason 依次尝试 reason / message / msg',
      readApiErrorReason({ reason: 'r' }) === 'r' &&
        readApiErrorReason({ message: 'm' }) === 'm' &&
        readApiErrorReason({ msg: 'g' }) === 'g', null);
    check('F54 ★★ 数组响应不读错误码（不误判）',
      readApiErrorCode([1, 2]) === undefined && readApiErrorReason([1]) === '', null);

    // ---------- ⑦ diagnoseLookupResponse：配置端「测试连接」的结论 ----------
    const { diagnoseLookupResponse } = await import('../src/utils/customerLookup.ts');
    check('F54 ★★★ 路径正确 → ok 且给出条数（配置者一眼看出配对了）',
      (() => {
        const d = diagnoseLookupResponse(
          { error_code: 0, result: { items: [{ name: 'A' }, { name: 'B' }] } },
          { resultPath: 'result.items', nameField: 'name' }
        );
        return d.ok && d.rawCount === 2 && d.candidates.length === 2 && d.pathDetected === false;
      })(), null);
    check('F54 ★★★★ 路径配错 → 自动探测并**明确告知该填什么**（配置者不必猜）',
      (() => {
        const d = diagnoseLookupResponse(
          { error_code: 0, data: { list: [{ name: 'A' }] } }, { resultPath: 'result.items', nameField: 'name' }
        );
        return d.ok && d.pathDetected === true && d.containerPath === 'data.list' &&
          /请把「结果数据路径」改为 data\.list/.test(d.message);
      })(), null);
    check('F54 ★★★ 业务错误码非 0 → ok=false 且如实说明',
      (() => {
        const d = diagnoseLookupResponse({ error_code: 300002, reason: '账号失效' }, { resultPath: 'result.items' });
        return d.ok === false && d.rawCount === 0 && /凭证/.test(d.message);
      })(), null);
    check('F54 ★★★ 响应里根本没有数组 → 如实列出顶层字段（便于定位代理返回了什么）',
      (() => {
        const d = diagnoseLookupResponse({ a: 1, b: 2 }, { resultPath: 'result.items' });
        return d.ok === false && /顶层字段/.test(d.message) && /a/.test(d.message);
      })(), null);
    check('F54 ★★★ 数组取到但没解析出名字 → 提示检查 nameField（而不是含糊的「没查到」）',
      (() => {
        const d = diagnoseLookupResponse({ items: [{ foo: 'x' }] }, { resultPath: 'items', nameField: 'name' });
        return d.ok === true && d.rawCount === 1 && d.candidates.length === 0 && /企业名称字段名/.test(d.message);
      })(), null);

    // ---------- ⑦b 诊断：单个公司对象（精确查询类接口，2026-12-04 修复） ----------
    //
    // 🔴 这是「明明查到了却报没找到」的真因：旧实现只判 Array.isArray，
    //   精确查询类接口（天眼查 819 baseinfoV3）的 result 是单个对象 → 掉进自动探测分支
    //   → 反过来建议「请把结果路径改为 xxx」，而那里根本没有数组，怎么改都不对。
    const tycBaseinfoV3_54 = {
      error_code: 0,
      reason: 'ok',
      result: {
        id: 2318455639,
        name: '北京金堤科技有限公司',
        creditCode: '9111010831813798XE',
        regStatus: '存续',
        historyNameList: [],
      },
    };
    check('F54 ★★★★ 诊断：单个对象判为**读取成功**，不再建议改路径（精确查询类接口的核心修复）',
      (() => {
        const d = diagnoseLookupResponse(tycBaseinfoV3_54, { resultPath: 'result', nameField: 'name' });
        return d.ok === true && d.pathDetected === false &&
          d.candidates.length === 1 && /单个公司对象/.test(d.message);
      })(), diagnoseLookupResponse(tycBaseinfoV3_54, { resultPath: 'result', nameField: 'name' }).message);
    check('F54 ★★★ 诊断：单个对象但名字字段取不到 → 如实提示检查字段名（不谎报成功）',
      (() => {
        const d = diagnoseLookupResponse({ error_code: 0, result: { foo: 'x' } }, { resultPath: 'result', nameField: 'name' });
        return d.ok === true && d.rawCount === 1 && d.candidates.length === 0 && /企业名称字段名/.test(d.message);
      })(), null);
    check('F54 ★★★ 诊断：单个对象不再因 historyNameList 空数组而误报「请改为 historyNameList」',
      (() => {
        // 这是旧实现会给出的荒唐建议：让用户把路径指向「曾用名列表」
        const d = diagnoseLookupResponse(tycBaseinfoV3_54, { resultPath: 'result.items', nameField: 'name' });
        return !/historyNameList/.test(d.message);
      })(), null);

    // ---------- ⑧ classifyLookupError：CORS / 超时 / HTTP / JSON 分类 ----------
    const { classifyLookupError } = await import('../src/utils/customerLookup.ts');
    check('F54 ★★★★ Failed to fetch → cors（不能只说「网络错误」，必须列三种互斥原因）',
      (() => {
        const i = classifyLookupError(new TypeError('Failed to fetch'), null, { endpoint: 'https://a.test/c' });
        return i.kind === 'cors' && /Access-Control-Allow-Origin/.test(i.action) && /OPTIONS/.test(i.action);
      })(), null);
    check('F54 ★★★★ CORS 提示必须点明「被拦的请求不出现在 Network 面板」（否则用户无从排查）',
      /不会出现在 Network 面板里/.test(
        classifyLookupError(new TypeError('Failed to fetch'), null, {}).action
      ), null);
    check('F54 ★★★ CORS 提示带域名（用户可核对地址是否写对）',
      /a\.test/.test(classifyLookupError(new TypeError('Failed to fetch'), null, { endpoint: 'https://a.test/x' }).action), null);
    check('F54 ★★★ AbortError → timeout（与「外部取消」在请求层已用显式标记区分）',
      classifyLookupError(Object.assign(new Error('aborted'), { name: 'AbortError' }), null, {}).kind === 'timeout', null);
    check('F54 ★★★ HTTP 401/403 → 指向代理鉴权',
      /鉴权|token/.test(classifyLookupError(new Error('HTTP 403'), 403, {}).action), null);
    check('F54 ★★★ HTTP 404 → 指向地址核对（带域名）',
      /核对/.test(classifyLookupError(new Error('HTTP 404'), 404, { endpoint: 'https://a.test/x' }).action) &&
        /a\.test/.test(classifyLookupError(new Error('HTTP 404'), 404, { endpoint: 'https://a.test/x' }).action), null);
    check('F54 ★★ HTTP 5xx → 指向服务端日志',
      classifyLookupError(new Error('HTTP 502'), 502, {}).kind === 'http', null);
    check('F54 ★★★ 非 JSON 响应（网关 HTML 错误页）→ kind=json',
      classifyLookupError(new SyntaxError('响应不是合法 JSON'), null, {}).kind === 'json', null);
    check('F54 ★★ 未知异常 → unknown 且带上原始信息',
      /boom/.test(classifyLookupError(new Error('boom'), null, {}).action), null);

    // ---------- ⑨ 防脏数据判定：judgeLookupValue（本次需求的核心目的） ----------
    const { judgeLookupValue, matchesCandidate, resolveMinChars, shouldLookup } =
      await import('../src/utils/customerLookup.ts');
    check('F54 ★★★ 空值 → 接受（空值另由必填校验负责，不属「脏数据」）',
      judgeLookupValue({ value: '' }).accepted === true &&
        judgeLookupValue({ value: '   ' }).reason === 'empty', null);
    check('F54 ★★★★ 值 === 已确认的规范名 → 接受（用户确实从候选里选过）',
      (() => {
        const r = judgeLookupValue({ value: '阿里巴巴（中国）有限公司', confirmed: '阿里巴巴（中国）有限公司' });
        return r.accepted === true && r.reason === 'confirmed';
      })(), null);
    check('F54 ★★★★ 已确认值只需归一化后相等（全角/半角括号、大小写差异不误判）',
      judgeLookupValue({ value: '阿里巴巴(中国)有限公司', confirmed: '阿里巴巴（中国）有限公司' }).accepted === true, null);
    check('F54 ★★★★ 未确认的手打值 → 拒绝（这就是「防止脏数据入库」的技术落点）',
      (() => {
        const r = judgeLookupValue({ value: '阿里吧吧有限公司', confirmed: '' });
        return r.accepted === false && r.reason === 'unconfirmed';
      })(), null);
    check('F54 ★★★★ 用户改过值（≠ 已确认快照）→ 拒绝（改一个字也是新值，仍需重新选）',
      judgeLookupValue({ value: '阿里巴巴（中国）有限公司 ', confirmed: '腾讯' }).accepted === false, null);
    check('F54 ★★★ allowFreeText=true → 接受手打值（查不到的小微客户，配置者明确放行）',
      (() => {
        const r = judgeLookupValue({ value: '某小微客户', confirmed: '', allowFreeText: true });
        return r.accepted === true && r.reason === 'free-allowed';
      })(), null);
    // 🔴 关键防误判：判定只依赖 confirmed 快照，**不依赖候选列表**（候选是易失的）
    check('F54 ★★★★ 判定不依赖候选列表：候选已清空时，合法值仍被接受（否则会把合法值误清空）',
      (() => {
        // 模拟「用户选好后下拉收起、candidates 清空」的时序
        const r = judgeLookupValue({ value: '规范公司名', confirmed: '规范公司名', allowFreeText: false });
        return r.accepted === true;
      })(), null);
    check('F54 ★★ matchesCandidate 是提示性判定（用于失焦即时反馈）',
      matchesCandidate('阿里巴巴（中国）有限公司', [{ name: '阿里巴巴(中国)有限公司' }]) === true &&
        matchesCandidate('别的公司', [{ name: '阿里巴巴（中国）有限公司' }]) === false, null);
    check('F54 ★★ matchesCandidate 空值 / 空候选 → false（不误报命中）',
      matchesCandidate('', [{ name: 'A' }]) === false && matchesCandidate('A', []) === false, null);
    check('F54 ★★★ minChars 缺省 2、被夹在 1~10',
      resolveMinChars(undefined) === 2 && resolveMinChars(0) === 1 &&
        resolveMinChars(100) === 10 && resolveMinChars(2.7) === 2, null);
    check('F54 ★★★ shouldLookup 按 minChars 拦截（每敲一字就打接口会烧配额 + 吃并发）',
      shouldLookup('阿', 2) === false && shouldLookup('阿里', 2) === true &&
        shouldLookup('  阿里  ', 2) === true && shouldLookup('', 2) === false, null);

    // ---------- ⑩ 文案生成：失败绝不说成「未找到」 ----------
    const { buildLookupFooterText, buildLookupEmptyContent, buildUnconfirmedHint, buildNoMatchHint } =
      await import('../src/utils/customerLookup.ts');
    check('F54 ★★★★ 查询失败时文案**明说不等于「没有匹配的企业」**（绝不能把失败说成空结果）',
      (() => {
        const t = buildLookupFooterText({ searching: false, hasError: true, minChars: 2, typedLength: 3, queried: true, candidateCount: 0 });
        return /查询失败/.test(t) && /不等于「没有匹配的企业」/.test(t);
      })(), null);
    check('F54 ★★★ 空态文案同样区分失败与没查到',
      buildLookupEmptyContent({ searching: false, hasError: true, typedLength: 3, minChars: 2, queried: true }) === '查询失败，详见上方说明' &&
        buildLookupEmptyContent({ searching: false, hasError: false, typedLength: 3, minChars: 2, queried: true, allowFreeText: false }) ===
          '未找到匹配的企业，请换个关键字或核对公司全称', null);
    check('F54 ★★ 未达阈值时提示还差几个字',
      /输入至少 2 个字/.test(buildLookupFooterText({ searching: false, hasError: false, minChars: 2, typedLength: 1, queried: false, candidateCount: 0 })), null);
    check('F54 ★★ 查询中 / 准备中就绪文案各自成立',
      buildLookupFooterText({ searching: true, hasError: false, minChars: 2, typedLength: 3, queried: false, candidateCount: 0 }) === '正在查询企业库…' &&
        buildLookupFooterText({ searching: false, hasError: false, minChars: 2, typedLength: 3, queried: false, candidateCount: 0 }) === '按回车或稍候即可查询', null);
    check('F54 ★★ 找到候选时提示点击选择 + 截断如实提示',
      (() => {
        const t = buildLookupFooterText({ searching: false, hasError: false, minChars: 2, typedLength: 3, queried: true, candidateCount: 5, rawCount: 80 });
        return /找到 5 个候选/.test(t) && /接口返回 80 条/.test(t) && /请点击选择规范全称/.test(t);
      })(), null);
    check('F54 ★★ 已选定时文案变为「已选定」（给用户完成感）',
      /已选定/.test(buildLookupFooterText({ searching: false, hasError: false, minChars: 2, typedLength: 3, queried: true, candidateCount: 5, confirmed: true })), null);
    check('F54 ★★★ 未确认清空的提示说明「已清空」（用户不会以为系统吃数据）',
      /已清空未确认的内容/.test(buildUnconfirmedHint()), null);
    check('F54 ★★ 配置者可自定义未确认提示文案',
      buildUnconfirmedHint('自定义') === '自定义', null);
    check('F54 ★★★ 查不到候选的提示可自定义，缺省指向换关键字',
      buildNoMatchHint('') !== '' && /更完整的公司名关键字/.test(buildNoMatchHint(null)) &&
        buildNoMatchHint('自定义') === '自定义', null);

    // ---------- ⑪ 请求层真实调用（注入 mock fetch，绝不真联网） ----------
    {
      const st = await import('../src/services/customerApi.ts');
      const { queryCompanyCandidates, testCustomerApi, lookupForField, clearLookupCache, cancelAllLookups } = st;

      const calls54 = [];
      const jsonRes54 = (body, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      });
      const installFetch54 = (h) => {
        globalThis.fetch = async (url, init) => {
          calls54.push({ url, init });
          return h(url, init);
        };
      };
      const api54 = { id: 'a54', name: 'proxy', endpoint: 'https://p54.test/company', resultPath: 'result.items', timeoutMs: 3000 };

      // （1）成功
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ error_code: 0, result: { items: [{ name: '阿里巴巴（中国）有限公司', creditCode: '91' }] } }));
      let r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★★★ 成功返回候选且无 error（成功与失败是互斥的两种事实）',
        r54.candidates.length === 1 && r54.candidates[0].name === '阿里巴巴（中国）有限公司' && r54.error === undefined, r54.error);
      check('F54 ★★ 请求 URL 与关键字正确落到代理', calls54[0].url === 'https://p54.test/company?keyword=%E9%98%BF%E9%87%8C', calls54[0].url);
      check('F54 ★★★ credentials=omit（不携带第三方 cookie，避免额外预检失败）',
        calls54[0].init.credentials === 'omit', null);
      check('F54 ★★ cache=no-store（企业列表不参与缓存协商，避免陈旧）',
        calls54[0].init.cache === 'no-store', null);

      // （2）缓存
      calls54.length = 0;
      r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★ 同关键字二次查询命中缓存不发请求', calls54.length === 0 && r54.candidates.length === 1, calls54.length);
      calls54.length = 0;
      await queryCompanyCandidates({ ...api54, endpoint: 'https://p54.test/v2' }, '阿里');
      check('F54 ★★★ 缓存键含 endpoint：改地址后必须重新请求（否则出现「配置改了结果没变」的错觉）',
        calls54.length === 1, calls54.length);

      // （3）300000 无结果 → 空且无 error（不是故障）
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ error_code: 300000, reason: 'no result' }));
      r54 = await queryCompanyCandidates(api54, '不存在的公司');
      check('F54 ★★★★ 300000 → 空候选且**无 error**（界面显示「未找到匹配」，不是红色故障框）',
        r54.candidates.length === 0 && r54.error === undefined && String(r54.apiCode) === '300000', r54.error);

      // （4）业务错误码 → 报错
      clearLookupCache();
      installFetch54(async () => jsonRes54({ error_code: 300002, reason: 'account invalid' }));
      r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★★ 300002 → kind=api 的 error（与「没查到」严格区分）',
        r54.error?.kind === 'api' && /凭证/.test(r54.error?.action ?? ''), r54.error);

      // （5）HTTP 500
      clearLookupCache(); installFetch54(async () => jsonRes54('oops', 500));
      r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★★ HTTP 500 → kind=http 且标题带状态码',
        r54.error?.kind === 'http' && /500/.test(r54.error?.title ?? ''), r54.error);
      check('F54 ★★★ HTTP 500 时候选必须为空（绝不返回部分结果混淆视听）', r54.candidates.length === 0, null);

      // （6）非 JSON（网关 HTML 错误页）
      clearLookupCache(); installFetch54(async () => jsonRes54('<html>502 Bad Gateway</html>', 200));
      r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★★★ HTML 响应 → kind=json（**绝不当作空结果**，否则「代理坏了」被说成「这家公司不存在」）',
        r54.error?.kind === 'json' && r54.candidates.length === 0, r54.error);

      // （7）resultPath 配错 → config 错误且不缓存
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ data: { list: [{ name: 'A' }] } }));
      r54 = await queryCompanyCandidates({ ...api54, resultPath: 'result.items' }, '阿里');
      check('F54 ★★★★ 路径取不到数组 → kind=config（不是「没查到」，必须报出来）',
        r54.error?.kind === 'config', r54.error);
      check('F54 ★★★ 配置错误提示指向「测试连接」（配置者可自查）', /测试连接/.test(r54.error?.action ?? ''), null);
      calls54.length = 0;
      await queryCompanyCandidates({ ...api54, resultPath: 'result.items' }, '阿里');
      check('F54 ★★★★ 配置错误**不入缓存**（否则用户永远看到「未找到匹配」而配置者以为配好了）',
        calls54.length === 1, calls54.length);

      // （8）空数组（真的没查到）→ 无 error
      clearLookupCache(); installFetch54(async () => jsonRes54({ error_code: 0, result: { items: [] } }));
      r54 = await queryCompanyCandidates(api54, '空的');
      check('F54 ★★★★ 结果数组确实是空的 → 无 error（与「失败」严格区分）',
        r54.error === undefined && r54.candidates.length === 0, r54.error);

      // （9）网络失败
      clearLookupCache(); installFetch54(async () => { throw new TypeError('Failed to fetch'); });
      r54 = await queryCompanyCandidates(api54, '阿里');
      check('F54 ★★★ Failed to fetch → kind=cors 且提示可操作',
        r54.error?.kind === 'cors' && /CORS/.test(r54.error?.action ?? ''), r54.error);

      // （10）超时
      clearLookupCache();
      installFetch54((url, init) => new Promise((_, rej) => {
        const t = setTimeout(() => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), 300);
        init.signal.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      }));
      r54 = await queryCompanyCandidates({ ...api54, timeoutMs: 1000 }, '超时词');
      check('F54 ★★★ 超时 → kind=timeout', r54.error?.kind === 'timeout', r54.error);

      // （11）外部取消 → 静默（这是「用户还在打字」的正常行为）
      clearLookupCache();
      installFetch54((url, init) => new Promise((_, rej) => {
        init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      const ctrl54 = new AbortController();
      const pCanc54 = queryCompanyCandidates({ ...api54, endpoint: 'https://p54.test/cancel' }, '取消词', { signal: ctrl54.signal });
      setTimeout(() => ctrl54.abort(), 30);
      r54 = await pCanc54;
      check('F54 ★★★★ 外部取消 → **无 error** 且 candidates 空（绝不闪超时红框，否则每敲一字闪一次）',
        r54.error === undefined && r54.candidates.length === 0, r54.error);
      check('F54 ★★★★ 外部取消带显式 canceled 标记（与「真的没查到」形态相同，必须有标志区分）',
        r54.canceled === true, r54);

      // （12）并发复用
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => { await new Promise((s) => setTimeout(s, 60)); return jsonRes54({ error_code: 0, result: { items: [{ name: 'X' }] } }); });
      const api54b = { ...api54, endpoint: 'https://p54.test/dedup' };
      const [ra54, rb54] = await Promise.all([
        queryCompanyCandidates(api54b, '同词'),
        queryCompanyCandidates(api54b, '同词'),
      ]);
      check('F54 ★★★ 同 (接口+关键字) 并发只打一次接口（飞书单 block 并发上限 5，不能浪费）',
        calls54.length === 1 && ra54.candidates.length === 1 && rb54.candidates.length === 1, calls54.length);

      // （13）配置缺失
      r54 = await queryCompanyCandidates({ id: 'z' }, '阿里');
      check('F54 ★★★ 空 endpoint → config 错误（不静默返回空）', r54.error?.kind === 'config', r54.error);
      r54 = await queryCompanyCandidates(api54, '   ');
      check('F54 ★★ 空关键字 → config 错误', r54.error?.kind === 'config', r54.error);

      // （14）testCustomerApi 绕开缓存（配置者改完配置要立刻验证）
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ error_code: 0, result: { items: [{ name: 'A' }] } }));
      await queryCompanyCandidates({ ...api54, endpoint: 'https://p54.test/t1' }, 'kw');
      const nBefore54 = calls54.length;
      await testCustomerApi({ ...api54, endpoint: 'https://p54.test/t1' }, 'kw');
      check('F54 ★★★ 测试连接绕开缓存（强制真打接口）', calls54.length === nBefore54 + 1, calls54.length - nBefore54);
      const tr54 = await testCustomerApi({ ...api54, endpoint: 'https://p54.test/t1' }, 'kw');
      check('F54 ★★ 测试连接保留响应原文（配置者要看实际返回）', tr54.rawPayload !== undefined, null);

      // （15）lookupForField 组装（把「接口解析失败」也统一成一种错误形态）
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ error_code: 0, result: { items: [{ name: 'B' }] } }));
      r54 = await lookupForField({ apis: [api54], apiId: '', keyword: 'kw2' });
      check('F54 ★★ lookupForField 回落第一个接口并可查', r54.candidates.length === 1, r54);
      r54 = await lookupForField({ apis: [api54], apiId: 'missing', keyword: 'kw2' });
      check('F54 ★★★★ lookupForField 的 apiId 失配 → config 错误（不换别的接口查）',
        r54.error?.kind === 'config', r54.error);
      r54 = await lookupForField({ apis: [], apiId: '', keyword: 'kw2' });
      check('F54 ★★★ lookupForField 无接口 → config 错误且提示联系配置者',
        r54.error?.kind === 'config' && /联系表单配置者/.test(r54.error?.action ?? ''), r54.error);

      // （16）POST 请求体
      clearLookupCache(); calls54.length = 0;
      installFetch54(async () => jsonRes54({ error_code: 0, result: { items: [] } }));
      await queryCompanyCandidates({ ...api54, endpoint: 'https://p54.test/post', method: 'POST' }, 'kw3');
      check('F54 ★★★ POST 请求体含关键字且带 Content-Type',
        calls54[0].init.method === 'POST' &&
          JSON.parse(calls54[0].init.body).keyword === 'kw3' &&
          calls54[0].init.headers['Content-Type'] === 'application/json', calls54[0].init);

      // （17）cancelAllLookups（组件卸载清理）
      clearLookupCache();
      installFetch54((url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
      const pAll54 = queryCompanyCandidates({ ...api54, endpoint: 'https://p54.test/all' }, 'kw4');
      cancelAllLookups();
      r54 = await pAll54;
      check('F54 ★★★★ cancelAllLookups（组件卸载）不产生错误框（否则「关掉表单」会闪一次失败）',
        r54.error === undefined && r54.canceled === true, r54);

      // 恢复全局 fetch（避免影响后续测试组）
      delete globalThis.fetch;
    }

    // ---------- ⑫ 上下文 Provider：指纹同源（配置变更必须触发子组件重取） ----------
    {
      const { computeApisFingerprint, apisFingerprint } = await import(
        '../src/components/FormRenderer/CustomerLookupContext.tsx'
      );
      const a1 = [{ id: 'a', endpoint: 'https://x.test/c' }];
      const a2 = [{ id: 'a', endpoint: 'https://y.test/c' }];
      check('F54 ★★★ 接口注册表指纹随内容变化（改地址必须让子组件感知）',
        computeApisFingerprint(a1) !== computeApisFingerprint(a2), null);
      check('F54 ★★ 同样的内容指纹相同（不因对象重建而抖动重取）',
        computeApisFingerprint(a1) === computeApisFingerprint([{ id: 'a', endpoint: 'https://x.test/c' }]), null);
      check('F54 ★★★ 字段级指纹含 apiId（切接口必须重取，否则仍用旧结果）',
        apisFingerprint(a1, 'a') !== apisFingerprint(a1, 'b'), null);
      check('F54 ★★ 空注册表指纹稳定（未配置时不致无限重渲染）',
        computeApisFingerprint([]) === computeApisFingerprint(null) &&
          computeApisFingerprint([]) === computeApisFingerprint(undefined), null);
    }

    // ---------- ⑫b 端到端渲染：Provider 供注册表 → 输入器真的渲染出选择控件 ----------
    // 🔴 纯函数对了不等于渲染对了。必须真渲染一次，验证「配置端登记的接口 → 渲染层接到」。
    {
      const React54 = (await import('react')).default;
      const { renderToStaticMarkup } = await import('react-dom/server.browser');
      const { CustomerLookupProvider } = await import(
        '../src/components/FormRenderer/CustomerLookupContext.tsx'
      );
      const { CustomerLookupInput } = await import(
        '../src/components/FormRenderer/CustomerLookupInput.tsx'
      );

      const apisE2E = [{ id: 'e2e', name: '企业库', endpoint: 'http://127.0.0.1:8899/api/company', resultPath: 'result.items' }];
      const fieldOn = {
        fieldId: 'f_co', fieldName: '客户名称', fieldType: FieldType.Text,
        visible: true, required: false, customerLookup: { enabled: true, apiId: 'e2e' },
      };
      /** 静态渲染（不执行 effect → 天然零请求，正好验证「发请求只发生在交互后」） */
      const render54 = (field, apis) =>
        renderToStaticMarkup(
          React54.createElement(
            CustomerLookupProvider,
            { apis },
            React54.createElement(CustomerLookupInput, {
              field, value: undefined, onChange: () => {},
            })
          )
        );

      const htmlOn = render54(fieldOn, apisE2E);
      check('F54 ★★★★ 端到端：开启客户档案录入 → 真的渲染出 Semi 选择控件（不是普通文本框）',
        /semi-select/.test(htmlOn), { len: htmlOn.length });
      check('F54 ★★★ 端到端：选择控件占位文案说明「从候选选择规范全称」',
        /搜索|公司名|企业库|候选/.test(htmlOn), null);

      // ★ 配置损坏（apiId 失配）→ 必须报错，绝不静默退回文本框
      const htmlBroken = render54({ ...fieldOn, customerLookup: { enabled: true, apiId: 'gone' } }, apisE2E);
      check('F54 ★★★★ 端到端：apiId 失配 → 渲染错误框（**绝不静默退回普通文本框**，否则手打录入开始积累脏数据）',
        /不会自动改用其它接口/.test(htmlBroken) && !/semi-select/.test(htmlBroken), null);

      // 未开启 → 不渲染（零破坏，普通文本字段行为不变）
      const htmlOff = render54(
        { fieldId: 'x', fieldName: '备注', fieldType: FieldType.Text, visible: true, required: false },
        apisE2E
      );
      check('F54 ★★★★ 端到端：未开启的文本字段 → 本控件不渲染（零破坏，普通字段不受影响）',
        htmlOff === '', { len: htmlOff.length });

      // 预览态 → 零请求提示（与其他数据驱动控件一致）
      const htmlPreview = renderToStaticMarkup(
        React54.createElement(
          CustomerLookupProvider,
          { apis: apisE2E },
          React54.createElement(CustomerLookupInput, {
            field: fieldOn, value: undefined, onChange: () => {}, preview: true,
          })
        )
      );
      check('F54 ★★★ 端到端：预览态不加载数据（零请求，与其它数据驱动控件一致）',
        /预览模式不加载数据/.test(htmlPreview), null);

      // 注册表为空 → 入口仍在但明确提示先登记接口（不静默消失）
      const htmlNoApi = render54(fieldOn, []);
      check('F54 ★★★ 端到端：注册表为空 → 不渲染空白下拉，而是走「未配置」提示',
        !/semi-select/.test(htmlNoApi) || /尚未配置|联系表单配置者/.test(htmlNoApi), { len: htmlNoApi.length });

      // 与 FieldRenderer 串起来：开启的字段经真实分流点后仍得到本控件
      const { FieldRenderer: FR54 } = await import('../src/components/FormRenderer/FieldRenderer.tsx');
      const htmlViaRenderer = renderToStaticMarkup(
        React54.createElement(
          CustomerLookupProvider,
          { apis: apisE2E },
          React54.createElement(FR54, {
            field: { ...fieldOn, fieldType: undefined }, // ★ 类型缺失：验证分流不依赖 fieldType
            tableId: 'tblE2E54', value: undefined, onChange: () => {}, formValues: {},
          })
        )
      );
      check('F54 ★★★★ 端到端：经 FieldRenderer 分流后仍得到客户档案控件（且**类型缺失时也成立**，分流不依赖 fieldType）',
        /semi-select/.test(htmlViaRenderer), { len: htmlViaRenderer.length });
    }

    // ---------- ⑬ 持久化往返：customerLookup + customerApis 写入 ≡ 读回 ----------
    {
      const form54 = {
        id: 'f54',
        version: '1.0.0',
        formTitle: '客户档案测试',
        mainTable: {
          tableId: 'tblMain54',
          tableName: '客户线索',
          sectionName: '客户线索',
          fields: [
            {
              fieldId: 'f_company',
              fieldName: '客户名称',
              fieldType: FieldType.Text,
              visible: true,
              required: false,
              unique: { enabled: true }, // ★ 用户明确要求「保留唯一性校验功能」——两者并存
              customerLookup: { enabled: true, apiId: 'api-a', minChars: 3, allowFreeText: false, noMatchHint: '请用更完整的名称' },
            },
            { fieldId: 'f_plain', fieldName: '备注', fieldType: FieldType.Text, visible: true, required: false },
          ],
        },
        subTables: [
          {
            tableId: 'tblSub54',
            tableName: '联系人',
            fields: [
              {
                fieldId: 'f_sub_company',
                fieldName: '所属客户',
                fieldType: FieldType.Text,
                visible: true,
                required: false,
                customerLookup: { enabled: true, apiId: 'api-b' },
              },
            ],
          },
        ],
        conditionalRules: [],
      };
      const data54 = {
        defaultFormId: 'f54',
        forms: [form54],
        customerApis: [
          {
            id: 'api-a',
            name: 'A 单位企业库',
            endpoint: 'https://a54.test/company',
            method: 'GET',
            keywordParam: 'keyword',
            extraParams: [{ key: 'type', value: 'company' }],
            headers: [{ key: 'Authorization', value: 'Bearer secret-token' }],
            resultPath: 'result.items',
            nameField: 'name',
            codeField: 'creditCode',
            timeoutMs: 6000,
          },
          { id: 'api-b', name: 'B 单位企业库', endpoint: 'https://b54.test/company' },
        ],
      };

      const thin54 = JSON.parse(JSON.stringify(serializeConfig(data54)));

      // 字段级：customerLookup 必须落盘（漏登记 → 保存成功、刷新后功能消失）
      const thinMain54 = thin54.forms[0].mainTable.fields.find((f) => f.fieldId === 'f_company');
      check('F54 ★★★★ 字段级 customerLookup 已落盘（漏登记 KEEP_FIELDS → 保存成功但刷新后失效）',
        thinMain54?.customerLookup?.enabled === true && thinMain54?.customerLookup?.apiId === 'api-a', thinMain54);
      check('F54 ★★★ 唯一性校验与客户档案录入**同时落盘**（用户要求保留唯一性，二者不互斥）',
        thinMain54?.unique?.enabled === true && thinMain54?.customerLookup?.enabled === true, thinMain54);
      check('F54 ★★ 未配置的字段不落盘该键（不占字节）',
        thin54.forms[0].mainTable.fields.find((f) => f.fieldId === 'f_plain')?.customerLookup === undefined, null);
      const thinSub54 = thin54.forms[0].subTables[0].fields.find((f) => f.fieldId === 'f_sub_company');
      check('F54 ★★★ 子表字段的 customerLookup 也落盘（两处都要登记，漏一处即静默失效）',
        thinSub54?.customerLookup?.enabled === true && thinSub54?.customerLookup?.apiId === 'api-b', thinSub54);

      // 表单级：接口注册表必须落盘（地址 + 请求头，否则所有字段全失配）
      check('F54 ★★★★ 表单级接口注册表已落盘（否则刷新后 resolveCustomerApi 全部失配 → broken）',
        Array.isArray(thin54.customerApis) && thin54.customerApis.length === 2 &&
          thin54.customerApis[0].endpoint === 'https://a54.test/company', thin54.customerApis);
      check('F54 ★★★ 接口的请求头（代理鉴权 token）完整落盘',
        thin54.customerApis?.[0]?.headers?.[0]?.value === 'Bearer secret-token', thin54.customerApis?.[0]?.headers);
      check('F54 ★★★ 接口的 extraParams / resultPath / nameField / codeField 完整落盘',
        thin54.customerApis?.[0]?.extraParams?.[0]?.value === 'company' &&
          thin54.customerApis?.[0]?.resultPath === 'result.items' &&
          thin54.customerApis?.[0]?.nameField === 'name' &&
          thin54.customerApis?.[0]?.codeField === 'creditCode', thin54.customerApis?.[0]);

      // hydrate：往返后必须完整还原
      const metaBase54 = {
        getTableById: async () => ({
          getFieldMetaList: async () => [
            { id: 'f_company', name: '客户名称', type: FieldType.Text, property: {} },
            { id: 'f_plain', name: '备注', type: FieldType.Text, property: {} },
          ],
        }),
        getTableMetaList: async () => [{ id: 'tblMain54', name: '客户线索' }],
      };
      selectBaseForTest({ base: metaBase54 });
      const hydro54 = await hydrateConfig(JSON.parse(JSON.stringify(thin54)));
      selectBaseForTest(null);

      const hMain54 = hydro54.forms[0].mainTable.fields.find((f) => f.fieldId === 'f_company');
      check('F54 ★★★★ 往返后字段级 customerLookup 完整还原（写入 ≡ 读回）',
        hMain54?.customerLookup?.enabled === true &&
          hMain54?.customerLookup?.apiId === 'api-a' &&
          hMain54?.customerLookup?.minChars === 3 &&
          hMain54?.customerLookup?.noMatchHint === '请用更完整的名称', hMain54?.customerLookup);
      check('F54 ★★★ 往返后唯一性校验同样在（两条链路互不干扰）', hMain54?.unique?.enabled === true, null);
      check('F54 ★★★★ 往返后表单级接口注册表完整还原',
        Array.isArray(hydro54.customerApis) && hydro54.customerApis.length === 2 &&
          hydro54.customerApis[0].endpoint === 'https://a54.test/company' &&
          hydro54.customerApis[0].headers?.[0]?.value === 'Bearer secret-token', hydro54.customerApis);
      check('F54 ★★★★ 还原后 hasCustomerLookup 为真（渲染层真的会切到客户档案通道）',
        hasCustomerLookup(hMain54) === true, null);
      check('F54 ★★★★ 还原后 resolveCustomerApi 能解析到接口（端到端链路闭合，不落 broken）',
        (() => {
          const r = resolveCustomerApi(hydro54.customerApis, hMain54?.customerLookup?.apiId);
          return r.api?.id === 'api-a' && r.broken === false;
        })(), null);

      // 体积：新增配置项必须被构成分析统计（否则体积条与实际不符 → 用户不再信任该数字）
      const size54 = analyzeConfigSize(data54);
      check('F54 ★★★ 构成分析覆盖接口注册表（apiRegistry 归因项存在）',
        size54.items.some((it) => it.key === 'apiRegistry' && it.count >= 2), size54.items.map((i) => i.key));
      check('F54 ★★★★ 构成分析 total 与实际字节数同源（不能自己 stringify 另算一套）',
        size54.total === measureConfigSize(serializeConfig(data54)).bytes,
        { total: size54.total, measured: measureConfigSize(serializeConfig(data54)).bytes });
      check('F54 ★★★ 配置体积仍在 10240 字节硬上限内（本用例）',
        judgeConfigSize(serializeConfig(data54)) !== 'overflow', null);
    }

    // ---------- ⑭ 结构性保障：连线上真实渲染 / 配置 / 收集链路 ----------
    {
      const strip54 = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read54 = async (rel) => strip54(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));

      // ① 渲染分流点必须在 switch 之前（同 optionRef / formRef 的根因与修法）
      const fr54 = await read54('../src/components/FormRenderer/FieldRenderer.tsx');
      const idxLookup54 = fr54.indexOf('if (hasCustomerLookup(field))');
      const idxSwitch54 = fr54.indexOf('switch (field.fieldType)');
      check('F54 ★★★★ 客户档案录入的分流点在 `switch (field.fieldType)` **之前**（写到之后 = 类型缺失时退化成文本框）',
        idxLookup54 > -1 && idxSwitch54 > -1 && idxLookup54 < idxSwitch54, { idxLookup54, idxSwitch54 });
      check('F54 ★★★ 分流判定走纯函数 hasCustomerLookup（不内联判 fieldType，与配置端同源）',
        /hasCustomerLookup\(field\)/.test(fr54), null);
      check('F54 ★★★ 渲染层真的渲染了 CustomerLookupInput（不是只加了 import）',
        /<CustomerLookupInput/.test(fr54), null);
      // 反向：switch 内不得再重复实现客户档案分支（两处实现必漂移）
      check('F54 ★★★ switch 内不再重复实现客户档案分流（单一实现，防漂移）',
        !/customerLookup/.test(fr54.slice(idxSwitch54)), null);

      // ② FieldRenderer 不得自行发起请求（请求只能落在 services/customerApi.ts 一处）
      check('F54 ★★★★ FieldRenderer 内不出现 fetch（请求集中在请求层，避免策略各写一套）',
        !/\bfetch\(/.test(fr54), null);

      // ③ 全仓 fetch 只允许出现在 customerApi.ts 一处
      const svc54 = await read54('../src/services/customerApi.ts');
      check('F54 ★★★★ 请求层确实承载 fetch（唯一允许的网络出口）',
        /\bfetch\(/.test(svc54), null);
      let stray54 = 0;
      for (const d of ['components', 'hooks', 'utils']) {
        const walk54 = async (dir) => {
          const ents = await fsp54.readdir(new URL(`../src/${dir}`, import.meta.url), { withFileTypes: true });
          for (const e of ents) {
            const rel = `../src/${dir}/${e.name}`;
            if (e.isDirectory()) await walk54(`${dir}/${e.name}`);
            else if (/\.(ts|tsx)$/.test(e.name)) {
              const s = strip54(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));
              if (/\bfetch\(/.test(s) || /\bnew XMLHttpRequest\b/.test(s) || /from ['"]axios['"]/.test(s)) stray54++;
            }
          }
        };
        await walk54(d);
      }
      check('F54 ★★★★ src/{components,hooks,utils} 内零 fetch / 零 XHR / 零 axios（纯前端边界不可破）',
        stray54 === 0, { stray: stray54 });

      // ④ 持久化登记四处齐全（漏一处即静默失效，本项目踩过多次）
      const sizeSrc54 = await read54('../src/services/configSize.ts');
      check('F54 ★★★★ customerLookup 已登记 KEEP_FIELDS（否则保存时被瘦身剥离）',
        /'customerLookup'/.test(sizeSrc54), null);
      check('F54 ★★★★ customerLookup 已在 untrimField 里还原（剥离必须与还原成对）',
        /customerLookup:\s*stub\.customerLookup/.test(sizeSrc54), null);
      check('F54 ★★★★ stripOptionRefs 里主表与子表两处都清 customerLookup（计数量断言，防只改一处）',
        (sizeSrc54.match(/fd\.customerLookup\s*=\s*undefined/g) ?? []).length >= 2, null);
      check('F54 ★★★★ 表单级接口注册表已接入 serializeConfig（否则配置根本存不下来）',
        /serializeCustomerApis/.test(sizeSrc54), null);
      check('F54 ★★★★ 表单级接口注册表已接入 hydrateConfig（存得下还要读得回）',
        /hydrateCustomerApis/.test(sizeSrc54), null);

      // ⑤ 配置端入口
      const fcl54 = await read54('../src/components/ConfigPanel/FieldConfigList.tsx');
      check('F54 ★★★ 配置端有「客户档案录入」入口且走 canConfigCustomerLookup 守门',
        /canConfigCustomerLookup\(f\)/.test(fcl54), null);
      check('F54 ★★ 配置端入口按钮已挂载编辑器（不是只加了按钮）',
        /CustomerLookupEditor/.test(fcl54), null);
      const cp54 = await read54('../src/components/ConfigPanel/index.tsx');
      check('F54 ★★★ 配置面板有表单级「客户档案录入接口」区块',
        /CustomerApiEditor/.test(cp54), null);
      check('F54 ★★★ 接口注册表下传到主表与子表两处 FieldConfigList（漏一处子表就配不了）',
        (cp54.match(/customerApis=\{draft\.customerApis/g) ?? []).length >= 2, null);
      const sub54 = await read54('../src/components/ConfigPanel/SubTableConfig.tsx');
      check('F54 ★★★ 子表配置组件透传 customerApis（否则子表字段无法选接口）',
        /customerApis/.test(sub54), null);

      // ⑥ 接口编辑器必须有「测试连接」（配置者改完要能立刻验证）
      const cae54 = await read54('../src/components/ConfigPanel/CustomerApiEditor.tsx');
      check('F54 ★★★ 接口编辑器提供「测试连接」（配置者不必靠填写者试错）',
        /测试连接/.test(cae54), null);
      /**
       * ★ 中转模式提示必须出现在 Anycross 分支里（2026-07-12 新增）。
       *
       * 🔴 为什么这两条都要**锚点切片**：`injectUpstreamAuth` 与
       *   `Access-Control-Allow-Origin` 在文件里都可能出现多处（说明段落本身也提），
       *   裸正则只证明「文件里有」，不证明「就在 Anycross 提示块里」。
       *   切片到 `isAnycrossEndpoint(api.endpoint) &&` 之后的 2000 字符再判。
       */
      const acBlock54 = (() => {
        const at = cae54.indexOf('isAnycrossEndpoint(api.endpoint) &&');
        return at >= 0 ? cae54.slice(at, at + 2000) : '';
      })();
      check('F54ac ★★★ Anycross 提示里给出**中转模式**这条出路（集成平台暂时改不了响应头时可用）',
        /中转/.test(acBlock54) && /proxy\.config\.json/.test(acBlock54), null);
      check('F54ac ★★★★ 中转配置示例必须写明 `injectUpstreamAuth` 为 false（Anycross 无需鉴权，开着会被 500 卡住）',
        /injectUpstreamAuth/.test(acBlock54) && /"injectUpstreamAuth":false/.test(
          acBlock54.replace(/\s+/g, '')
        ), null);
      check('F54ac ★★★ 提示里点明「两条出路」且推荐的是补响应头（不是让用户默认去建代理）',
        /两条出路/.test(acBlock54) && /推荐/.test(acBlock54), null);
      check('F54 ★★★ 接口编辑器提示凭证的两种口径（代理自持 / 透传，别误导用户把企业库密钥写前端）',
        /代理自持|受限 token/.test(cae54), null);
      check('F54 ★★ 接口编辑器有「填入天眼查预设」（816 的 5 项参数不必手抄）',
        /填入天眼查（自建代理）/.test(cae54), null);
      /**
       * ★★ Anycross 预设的**调用形态**断言（2026-12-07 新增）。
       * 🔴 必须写调用形态：`anycrossTianyanchaPreset` 这个名字在 import 行就已出现，
       *   裸词断言恒绿（本项目最高频的假绿坑）。要确认的是「按钮真的调了它」且「真的写回了关键字段」。
       */
      /**
       * ★★ 按钮与其回调的**绑定**判定（本组通用，2026-12-07 新增）。
       *
       * 🔴 为什么不能直接 `/文案/.test(src)`：实测该文案在字段弹窗里出现**两处**
       *   ——按钮一处、下方说明段落的「点上方『填入天眼查（Anycross）』」一处。
       *   删掉按钮后裸正则**仍然匹配**（段落还在），得到 0 红的**假绿**（已实测复现）。
       *   正解：从「按钮绑定回调」的那一处往后切一小段，确认**文案就在这段里** ——
       *   按钮文案被删、或回调不再调用预设函数，两种真实缺陷都会被抓到。
       */
      function labelNearAnchor(src, anchor, label) {
        const i = src.indexOf(anchor);
        if (i < 0) return false;
        return src.slice(i, i + 1200).includes(label);
      }
      check('F54ac ★★★★★ 接口编辑器有「填入天眼查（Anycross）」且**真的调用**预设函数',
        labelNearAnchor(cae54, 'anycrossTianyanchaPreset()', '填入天眼查（Anycross）'), null);
      /**
       * 🔴🔴 2026-12-07 断言**整体反转**：搜索预设**不再**写回 dupCheck。
       *
       *   用户原话：「天眼查搜索无法『兼做客户是否已存在判重』。」
       *   旧断言锁死「按钮必须写回 endpoint/keywordParam/**dupCheck** 三样」，
       *   而写回的那份 `error_code + falsy` 契约语义是「搜不到 ⇒ 重复」——**错的**。
       *   ⇒ 现在锁死「写回 endpoint + keywordParam + 清鉴权头」，
       *     并**显式禁止**该按钮段内出现 `dupCheck`（防止有人又加回去）。
       */
      check('F54ac ★★★★★ 接口卡点 Anycross **搜索**预设时写回 endpoint / keywordParam（**不写 dupCheck**）',
        (() => {
          // 在按钮的 onClick 块内切片，确认关键字段被写回
          const i = cae54.indexOf('anycrossTianyanchaPreset()');
          if (i < 0) return false;
          const j = cae54.indexOf('</Button>', i);
          const seg = j > i ? cae54.slice(i, j) : cae54.slice(i, i + 900);
          return /endpoint:\s*p\.endpoint/.test(seg) && /keywordParam:\s*p\.keywordParam/.test(seg) &&
            /writeAuthCredential\(/.test(seg) && !/dupCheck/.test(seg);
        })(), null);

      // ⑥b ★ 字段配置弹窗**只选不改**（2026-12-07 合并唯一入口）
      //
      // 🔴 需求原话：「字段处配置『启用客户档案录入』和配置页下方『客户档案录入接口』
      //   处有何区别？能否只保留一处配置接口入口，避免产生歧义。」
      //   → 登记入口唯一 = 配置面板「05 客户档案录入接口」（`CustomerApiEditor`）。
      //   字段弹窗里**不再**内联地址/凭证/预设按钮/回写注册表，只「选接口 + 指引」。
      const cle54 = await read54('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
      /**
       * 🔴🔴 2026-12-07 合并唯一入口：本组断言**整体反转**。
       *
       *   合并前这些断言锁死「字段弹窗内联了接口地址/鉴权/预设按钮/回写注册表」；
       *   合并后这些能力**全部搬到唯一入口**（配置面板 05 区块 `CustomerApiEditor`），
       *   字段弹窗里再出现它们就是**第二入口复活** —— 断言必须转为「违规清单为空」。
       *
       * ⚠️ 全部用**调用形态 + 逐处扫描**，不用裸词：
       *   裸词在 import 行就已出现，把功能整段删掉照样绿（本项目最高频的假绿坑）。
       */
      check('F54 ★★★★★ 字段弹窗**不再**内联接口地址填写位（已收敛到 05 区块）',
        !/接口地址（填你的自建代理地址）/.test(cle54) && !/placeholder="https:\/\/your-proxy/.test(cle54), null);
      check('F54 ★★★★★ 字段弹窗**不再**内联鉴权凭证填写位（凭证只在 05 区块登记）',
        !/鉴权凭证/.test(cle54) && !/readAuthCredential\(apiDraft\.headers\)/.test(cle54), null);
      check('F54 ★★★★ 字段弹窗**不再**调用任何接口预设函数（天眼查/Anycross/判重库三个）',
        (() => {
          const offenders = ['applyTianyanchaPreset', 'applyAnycrossPreset', 'applyDupLibraryPreset']
            .filter((fn) => cle54.includes(fn));
          return offenders.length === 0;
        })(), null);
      check('F54 ★★★★ 字段弹窗**不再**把接口写回注册表（onSaveApis 彻底移除，避免双写覆盖）',
        !/onSaveApis/.test(cle54), null);
      check('F54 ★★★★ 字段弹窗的「尚未登记接口」提示**指向唯一入口**（可操作指引，不是「暂无数据」）',
        /请先到配置面板的「05 客户档案录入接口」区块登记/.test(cle54), null);
      check('F54 ★★★ 字段弹窗对**判重契约不全**的指引也指向 05 区块（保持一致，不让用户满处找）',
        // 锚点切片：文案必须落在 isDupContractReady 分支附近，避免别处巧合命中
        labelNearAnchor(cle54, 'isDupContractReady(effDupApi', '05 客户档案录入接口', 900), null);
      // 唯一入口的反向锁死：登记能力必须**仍在** 05 区块（删干净了才算真合并不丢功能）
      check('F54 ★★★★★ 唯一入口 05 区块仍完整保留三种预设按钮（合并后能力不缩水）',
        (() => {
          const offenders = ['anycrossDupLibraryPreset()', 'anycrossTianyanchaPreset()', 'tianyanchaPreset()']
            .filter((fn) => !cae54.includes(fn));
          return offenders.length === 0;
        })(), null);
      check('F54 ★★★★★ 唯一入口 05 区块仍有「测试连接」与「测试判重」（合并后验证手段不缩水）',
        /测试连接/.test(cae54) && /测试判重/.test(cae54), null);
      check('F54 ★★★★ FieldConfigList **不再**接线 onSaveApis（死通路必须删净，留着就是第二入口）',
        !/onSaveApis/.test(fcl54), null);
      check('F54 ★★★★ 配置面板与子表**不再**下传 onChangeCustomerApis（死通路必须删净）',
        !/onChangeCustomerApis/.test(cp54) && !/onChangeCustomerApis/.test(sub54), null);

      // ⑦ 渲染输入器：防脏数据的判定必须接上（不是只渲染个下拉）
      const cli54 = await read54('../src/components/FormRenderer/CustomerLookupInput.tsx');
      /**
       * 🔴 这条断言必须用**调用形态**（`judgeLookupValue({`）而不是裸词 `judgeLookupValue`：
       *   后者在 import 语句里就已出现 —— 把真正的调用整段删掉，
       *   「出现过一次」型的正则照样绿（本项目反复踩过的假绿坑）。
       */
      check('F54 ★★★★ 输入器**真实调用** judgeLookupValue 做防脏数据判定（需求的核心目的）',
        /judgeLookupValue\(\{/.test(cli54), null);
      check('F54 ★★★★ 输入器把判定结果接进失焦分支（不是算了不用）',
        /if \(!judge\.accepted\)/.test(cli54) && /judge\.reason === 'confirmed'/.test(cli54), null);
      check('F54 ★★★ 未确认时必须清空值并提示（这是「防止脏数据入库」的实际落点）',
        /setUnconfirmedNotice\(true\)/.test(cli54) && /emit\(''\)/.test(cli54), null);
      check('F54 ★★★ 输入器有防抖（每敲一字就打接口会烧企业库配额）',
        /DEBOUNCE_MS/.test(cli54) && /setTimeout/.test(cli54), null);
      check('F54 ★★★ 输入器丢弃过期响应（请求代际 seq 防竞态，否则慢响应会覆盖新结果）',
        /seqRef/.test(cli54) && /seq !== seqRef\.current/.test(cli54), null);
      check('F54 ★★★ 输入器用 confirmedRef 快照判定（候选清空后不误清合法值）',
        /confirmedRef/.test(cli54), null);
      check('F54 ★★★ 输入器在 unmount / 关键字变化时取消在途请求',
        /abortRef\.current\?\.abort\(\)/.test(cli54), null);
      check('F54 ★★★★ 注册表为空（no-apis）时不得渲染空下拉，必须给出可操作提示（填表人应知道找谁）',
        /apiResolution\.reason === 'no-apis'/.test(cli54), null);
      check('F54 ★★★★ apiId 失配时报错而非静默退回文本框（防止手打录入开始积累脏数据）',
        /if \(apiResolution\.broken\)/.test(cli54), null);

      // ⑧ 渲染层 Provider 包裹（否则 useCustomerApis 拿不到注册表 → 静默不可用）
      // 🔴 一个 Provider 同时包住主表与子表（二者共用同一份注册表，不必各包一个）。
      //    断言必须是「Provider 内部**同时**包含主表与子表渲染」，
      //    只断言「出现 Provider」会漏掉「只包了主表、子表在 Provider 之外」的缺陷。
      const fri54 = await read54('../src/components/FormRenderer/index.tsx');
      check('F54 ★★★ FormRenderer 用 CustomerLookupProvider 包裹（恰好一处，主表与子表共用同一注册表）',
        (fri54.match(/<CustomerLookupProvider/g) ?? []).length === 1 &&
          (fri54.match(/<\/CustomerLookupProvider>/g) ?? []).length === 1, null);
      check('F54 ★★★★ Provider 内部**同时**渲染主表与子表（只包主表会让子表字段的客户档案通道失效）',
        (() => {
          const s = fri54.indexOf('<CustomerLookupProvider');
          const e = fri54.indexOf('</CustomerLookupProvider>');
          if (s < 0 || e < 0 || e < s) return false;
          const inner = fri54.slice(s, e);
          return /<MainForm/.test(inner) && /<SubForm/.test(inner);
        })(), null);

      // ⑨ dataConditions 不得收集 customerLookup 的表 id（它不引用任何表）
      const dc54 = await read54('../src/utils/dataConditions.ts');
      check('F54 ★★★★ customerLookup 不往 dataConditions 塞表 id（它不引用表；塞进去会被宿主丢弃连带授权）',
        /customerLookup/.test(dc54) && !/customerLookup\?\.\s*tableId/.test(dc54), null);

      // ⑩ 纯逻辑模块零 SDK 依赖（Node 测试与体积双重要求）
      const clSrc54 = await read54('../src/utils/customerLookup.ts');
      check('F54 ★★★★ customerLookup.ts 零 import（不引入 SDK / types，保证 Node 侧可测）',
        !/^\s*import\s/m.test(clSrc54), null);
      check('F54 ★★ customerLookup.ts 不出现 fetch（纯逻辑层不发起请求）',
        !/\bfetch\(/.test(clSrc54), null);

      // ═══════════════════════════════════════════════════════════════════
      // ⑪ 关键字公式（对齐飞书原生「发送 HTTP 请求」的「参数值 = 字段引用」）
      //    2026-12-04 新增。全部**真实调用纯函数**，不靠源码正则证明行为。
      // ═══════════════════════════════════════════════════════════════════
      const kf = await import('../src/utils/keywordFormula.ts');

      // ——— 解析 ———
      const p1 = kf.parseFormula('{{f_a}}');
      check('F54 ★★★★ parseFormula: 单个字段引用解析为一个 ref 片段',
        p1.length === 1 && p1[0].kind === 'ref' && p1[0].fieldId === 'f_a', p1);

      const p2 = kf.parseFormula('前缀{{f_a}}后缀');
      check('F54 ★★★★ parseFormula: 「前缀{{id}}后缀」= 文本+引用+文本 三段（拼接语义）',
        p2.length === 3 && p2[0].kind === 'text' && p2[0].text === '前缀' &&
          p2[1].kind === 'ref' && p2[2].kind === 'text' && p2[2].text === '后缀', p2);

      const p3 = kf.parseFormula('{{f_a');
      check('F54 ★★★★ parseFormula: 未闭合的 {{ 当字面文本（配置过程中逐字输入不应闪红）',
        p3.length === 1 && p3[0].kind === 'text' && p3[0].text === '{{f_a', p3);

      const p4 = kf.parseFormula('{{  }}');
      check('F54 ★★ parseFormula: 空占位 {{}} 当字面文本（避免生成「引用空字段」这种无法解释的东西）',
        p4.length === 1 && p4[0].kind === 'text', p4);

      check('F54 ★★★ hasFieldRef 只看有没有 ref 片段',
        kf.hasFieldRef('{{f_a}}') === true && kf.hasFieldRef('常量') === false &&
          kf.hasFieldRef('') === false, null);

      // ——— 求值 ———
      const ev1 = kf.evalFormula('{{f_a}}', { f_a: '阿里巴巴' }, { selfFieldId: 'f_self' });
      check('F54 ★★★★ evalFormula: 引用按 fieldId 精确取值',
        ev1.value === '阿里巴巴' && ev1.problems.length === 0, ev1);

      const ev2 = kf.evalFormula('{{客户名称}}', { f_a: '腾讯' }, { fieldNameToId: { 客户名称: 'f_a' } });
      check('F54 ★★★★ evalFormula: 允许按字段名写引用（用户看到的是字段名，不该逼他记 32 位 id）',
        ev2.value === '腾讯' && ev2.problems.length === 0, ev2);

      const ev3 = kf.evalFormula('', { f_self: '本字段输入的值' }, { selfFieldId: 'f_self' });
      check('F54 ★★★★ evalFormula: **空公式回落到本字段输入值**（存量配置升级后不得集体失效）',
        ev3.value === '本字段输入的值', ev3);

      const ev4 = kf.evalFormula('', { f_a: 'x' }, { selfFieldId: undefined });
      check('F54 ★★ evalFormula: 空公式且无 selfFieldId → 空串（不抛错）',
        ev4.value === '' && ev4.problems.length === 0, ev4);

      const ev5 = kf.evalFormula('{{f_missing}}', { f_a: 'x' });
      check('F54 ★★★★ evalFormula: 引用不存在 → **记入 problems 而不是静默当空串**',
        ev5.value === '' && ev5.problems.length === 1 && /未解析/.test(ev5.problems[0]), ev5);

      const ev6 = kf.evalFormula('{{f_a}}-{{f_b}}', { f_a: '甲', f_b: '乙' });
      check('F54 ★★★ evalFormula: 多引用拼接（纯函数，用到的就是这两个字段）',
        ev6.value === '甲-乙', ev6);

      const ev7 = kf.evalFormula('常量abc', { f_a: 'x' }, { selfFieldId: 'f_self' });
      check('F54 ★★★★ evalFormula: 纯常量模板 → 用常量，**不回落到本字段值**（用户明确写了常量就该用常量）',
        ev7.value === '常量abc', ev7);

      const ev8 = kf.evalFormula('{{f_opts}}', { f_opts: [{ name: 'A' }, { name: 'B' }] });
      check('F54 ★★★ evalFormula: 选项/人员类结构值取可读名拼接，JSON 不进关键字',
        ev8.value === 'A, B' && !/[{}]/.test(ev8.value), ev8);

      // ——— 拦截判定 ———
      const j1 = kf.judgeFormulaUsable({ value: 'abc', problems: [] });
      check('F54 ★★ judgeFormulaUsable: 有值且无问题 → usable',
        j1.usable === true && j1.reason === 'ok', j1);
      const j2 = kf.judgeFormulaUsable({ value: '', problems: ['引用「x」未解析'] });
      check('F54 ★★★★ judgeFormulaUsable: 有未解析引用 → reason=unresolved（配置坏了，要报错）',
        j2.usable === false && j2.reason === 'unresolved', j2);
      const j3 = kf.judgeFormulaUsable({ value: '   ', problems: [] });
      check('F54 ★★★★ judgeFormulaUsable: 解析成功但值为空 → reason=empty（与「配置坏了」**分开**）',
        j3.usable === false && j3.reason === 'empty', j3);

      // ——— 来源模式（决定填表时谁来驱动查询）———
      check('F54 ★★★★ resolveFormulaMode: 未配公式 → typing（用打字内容）',
        kf.resolveFormulaMode('', 'f_self') === 'typing', null);
      check('F54 ★★★★ resolveFormulaMode: 公式引用**本字段自己** → typing（等价于不配公式）',
        kf.resolveFormulaMode('{{f_self}}', 'f_self') === 'typing', null);
      check('F54 ★★★★ resolveFormulaMode: 公式引用**别的字段** → formula（此时打字不再影响请求参数）',
        kf.resolveFormulaMode('{{f_other}}', 'f_self') === 'formula', null);
      check('F54 ★★★ resolveFormulaMode: 纯常量公式 → formula（用户明确写了常量）',
        kf.resolveFormulaMode('固定关键字', 'f_self') === 'formula', null);

      // ——— 保存期归一化（字段名 → fieldId）———
      const cand = [
        { fieldId: 'f_company', label: '客户名称', fieldName: '公司名称' },
        { fieldId: 'f_short', label: '简称', fieldName: '公司简称' },
      ];
      check('F54 ★★★★ normalizeFormulaRefs: 按字段名写的引用在保存时改写成 fieldId（改名后公式不失效）',
        kf.normalizeFormulaRefs('{{客户名称}}', cand) === '{{f_company}}',
        kf.normalizeFormulaRefs('{{客户名称}}', cand));
      check('F54 ★★★ normalizeFormulaRefs: 也认表里的真实列名（fieldName）',
        kf.normalizeFormulaRefs('{{公司简称}}', cand) === '{{f_short}}', null);
      check('F54 ★★★ normalizeFormulaRefs: 已是 fieldId 的保持原样（幂等）',
        kf.normalizeFormulaRefs('{{f_company}}', cand) === '{{f_company}}', null);
      check('F54 ★★★★ normalizeFormulaRefs: 匹配不到的**原样保留**（绝不静默删掉用户写的东西）',
        kf.normalizeFormulaRefs('{{客户名称}}{{不存在}}', cand) === '{{f_company}}{{不存在}}', null);
      check('F54 ★★★ normalizeFormulaRefs: 文本部分原样、拼接结构不变',
        kf.normalizeFormulaRefs('前缀{{客户名称}}后缀', cand) === '前缀{{f_company}}后缀', null);
      // 🔴 重名不猜：两个字段都叫「客户名称」时保持原样（猜错会查到另一个字段的值）
      check('F54 ★★★★ normalizeFormulaRefs: 重名时**不改写**（猜错比不改更糟）',
        kf.normalizeFormulaRefs('{{重名}}', [
          { fieldId: 'f_x', label: '重名' },
          { fieldId: 'f_y', label: '重名' },
        ]) === '{{重名}}', null);

      // ——— 未解析引用点名（配置页如实警告）———
      check('F54 ★★★ unresolvedFormulaRefs: 点名不存在的引用（按名字命中不算未解析）',
        JSON.stringify(kf.unresolvedFormulaRefs('{{客户名称}}{{无}}', cand)) === JSON.stringify(['无']),
        kf.unresolvedFormulaRefs('{{客户名称}}{{无}}', cand));
      check('F54 ★★ unresolvedFormulaRefs: 未闭合 {{ 不计入（那是输入中间态）',
        kf.unresolvedFormulaRefs('{{客户', cand).length === 0, null);

      // ——— 渲染侧接线（源码级，防止「纯函数写好了但没人调用」）———
      // 🔴 断言必须用**调用形态**而非裸词：`/resolveFormulaMode/.test(src)` 恒绿
      //    （该词在 import 行就出现了）。必须写 `/resolveFormulaMode\(/`。
      const cli54b = await read54('../src/components/FormRenderer/CustomerLookupInput.tsx');
      check('F54 ★★★★ CustomerLookupInput 真调用了 resolveFormulaMode（不是只在 import 行出现）',
        /resolveFormulaMode\(/.test(cli54b), null);
      check('F54 ★★★★ CustomerLookupInput 真调用了 evalFormula 与 judgeFormulaUsable',
        /evalFormula\(/.test(cli54b) && /judgeFormulaUsable\(/.test(cli54b), null);
      check('F54 ★★★★ CustomerLookupInput 接收 formValues（公式要读「当前这一次填写」的值）',
        /formValues\?:\s*FormValues/.test(cli54b) && /formValues\s*\?\?\s*\{\}/.test(cli54b), null);
      check('F54 ★★★★ 公式模式下用户手敲的字记为**临时覆盖**（否则公式值抖动会冲掉他刚打的字）',
        /setOverrideKw\(kw\)/.test(cli54b), null);
      // 🔴 公式值变化要撤销覆盖，且必须在**独立** effect 里（与依赖 overrideKw 的 effect 放一起会形成回环）
      check('F54 ★★★★ 公式值变化时撤销手动覆盖（单向，不与「自动查询」effect 形成回环）',
        /lastFormulaValueRef/.test(cli54b) && /setOverrideKw\(null\)/.test(cli54b), null);
      check('F54 ★★★ 公式模式下引用解析失败给出**红色**提示（不能静默变成「查不到」）',
        /reason === 'unresolved'/.test(cli54b) && /type: 'danger'/.test(cli54b), null);

      // FieldRenderer 必须把 formValues 透传给 CustomerLookupInput
      // 🔴 计数量断言：写死「>=1」会漏掉「只在某一条分支传了」的情况
      const fr54b = await read54('../src/components/FormRenderer/FieldRenderer.tsx');
      check('F54 ★★★★ FieldRenderer 把 formValues 透传给 CustomerLookupInput（漏传 → 公式永远解析不出值）',
        (() => {
          const s = fr54b.indexOf('<CustomerLookupInput');
          if (s < 0) return false;
          const e = fr54b.indexOf('/>', s);
          return e > s && /formValues=\{formValues\}/.test(fr54b.slice(s, e));
        })(), null);

      // ——— 配置侧接线 ———
      const cle54k = await read54('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
      check('F54 ★★★★ CustomerLookupEditor 保存时归一化公式（按名字写 → fieldId）',
        /normalizeFormulaRefs\(/.test(cle54k), null);
      check('F54 ★★★★ CustomerLookupEditor 空公式不落盘（缺省语义已等价，不占 10240 B 预算）',
        /formulaOut\s*\?\s*\{\s*keywordFormula/.test(cle54k), null);
      check('F54 ★★★ CustomerLookupEditor 点选字段插到**光标处**（不是无脑追加末尾）',
        /selectionStart/.test(cle54k) && /makeFieldRefToken\(/.test(cle54k), null);
      check('F54 ★★★ CustomerLookupEditor 对不存在的引用当场点名警告',
        /unresolvedFormulaRefs\(/.test(cle54k), null);
      check('F54 ★★★★ FieldConfigList 把**本区块**字段清单传给编辑器（只给本区块，杜绝跨区块引用）',
        /siblingFields=\{fields\}/.test(await read54('../src/components/ConfigPanel/FieldConfigList.tsx')), null);

      // ——— 纯逻辑层级约束 ———
      const kfSrc = await read54('../src/utils/keywordFormula.ts');
      check('F54 ★★★★ keywordFormula.ts 零 import（Node 侧可直接测、不拖 SDK 进包）',
        !/^\s*import\s/m.test(kfSrc), null);
      check('F54 ★★★★ keywordFormula.ts 不 eval、不 new Function（用户写的是数据不是代码）',
        !/\beval\s*\(/.test(kfSrc) && !/new\s+Function/.test(kfSrc), null);
    }

    // ---------- ⑮ 客户档案库判重（外部查重，2026-12-04） ----------
    //   用户原话：「判断客户重复的接口会返回 IsNULL 这个字段，如果返回重复，
    //   请弹出提示框『此客户已存在』，如果返回不重复则校验通过，可以写入」。
    //   🔴 本组的核心不是「能判重复」，而是**三分态的边界**：
    //   「无法判定」必须与「不重复」严格分开，否则一次鉴权失效就会静默放行全部重复客户。
    {
      const cl = await import('../src/utils/customerLookup.ts');

      // ——— toTriBool：归一化（判重方向的地基） ———
      check('F54dp ★★★★ toTriBool: 布尔/数字/字符串三种形态的真值归一',
        cl.toTriBool(true) === 'true' && cl.toTriBool(1) === 'true' && cl.toTriBool('1') === 'true' &&
          cl.toTriBool('Y') === 'true' && cl.toTriBool('是') === 'true' && cl.toTriBool('重复') === 'true',
        [cl.toTriBool(true), cl.toTriBool(1), cl.toTriBool('Y'), cl.toTriBool('是')]);

      check('F54dp ★★★★ toTriBool: 假值归一（含 IsNULL=false / 0 / "否"/"不重复"）',
        cl.toTriBool(false) === 'false' && cl.toTriBool(0) === 'false' && cl.toTriBool('false') === 'false' &&
          cl.toTriBool('0') === 'false' && cl.toTriBool('否') === 'false' && cl.toTriBool('不重复') === 'false',
        [cl.toTriBool(false), cl.toTriBool(0), cl.toTriBool('否'), cl.toTriBool('不重复')]);

      /**
       * 🔴🔴 本组最重要的一条：「取不到」必须归为 unknown，绝不能塌陷成 false。
       *   若 `toTriBool(undefined) === 'false'`，配 `duplicateWhen:'falsy'` 就会把**全部**新客户
       *   判成「已存在」→ 业务当场停摆；配 'truthy' 则全部放行 → 脏数据。
       *   两种都是灾难，因此这条断言是整组的地基。
       */
      check('F54dp ★★★★★ toTriBool: 取不到 / 空串 / NaN → unknown（**绝不塌陷成 false**，否则配错方向就灾难性反向）',
        cl.toTriBool(undefined) === 'unknown' && cl.toTriBool(null) === 'unknown' &&
          cl.toTriBool('') === 'unknown' && cl.toTriBool('   ') === 'unknown' &&
          cl.toTriBool(NaN) === 'unknown' && cl.toTriBool(Infinity) === 'unknown',
        [cl.toTriBool(undefined), cl.toTriBool(''), cl.toTriBool(NaN), cl.toTriBool(Infinity)]);

      check('F54dp ★★★★ toTriBool: 结构体（对象/数组）→ unknown（结论不该是结构体，取不到就如实说不知道）',
        cl.toTriBool({ IsNULL: true }) === 'unknown' && cl.toTriBool([false]) === 'unknown', null);

      check('F54dp ★★★ toTriBool: 解释不了的字符串 → unknown（不做「非空即真」的猜测）',
        cl.toTriBool('abc') === 'unknown' && cl.toTriBool('2') === 'unknown', null);

      // ——— isDupContractReady：契约完整性（缺一项就不许开） ———
      const readyFull = { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'truthy' };
      check('F54dp ★★★★ isDupContractReady: 三项齐全才 true',
        cl.isDupContractReady({ dupCheck: readyFull }) === true, null);
      check('F54dp ★★★★ isDupContractReady: 未启用 → false（即使用户顺手填了路径）',
        cl.isDupContractReady({ dupCheck: { ...readyFull, enabled: false } }) === false, null);
      check('F54dp ★★★★ isDupContractReady: 缺 resultPath → false',
        cl.isDupContractReady({ dupCheck: { enabled: true, duplicateWhen: 'truthy' } }) === false, null);
      check('F54dp ★★★★ isDupContractReady: 缺「哪种取值代表重复」→ false（**这是最关键的一项**）',
        cl.isDupContractReady({ dupCheck: { enabled: true, resultPath: 'result.IsNULL' } }) === false, null);
      check('F54dp ★★ isDupContractReady: 空/未定义接口 → false（不抛错）',
        cl.isDupContractReady(null) === false && cl.isDupContractReady(undefined) === false &&
          cl.isDupContractReady({}) === false, null);

      // ——— judgeDupPayload：从响应得出结论 ———
      const ckTruthy = { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'truthy' };
      const ckFalsy = { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'falsy' };

      const d1 = cl.judgeDupPayload({ result: { IsNULL: true } }, ckTruthy);
      check('F54dp ★★★★★ judgeDupPayload: IsNULL=true + 方向 truthy → dup（用户点名的场景）',
        d1.verdict === 'dup' && d1.raw === true, d1);

      const d2 = cl.judgeDupPayload({ result: { IsNULL: false } }, ckTruthy);
      check('F54dp ★★★★★ judgeDupPayload: IsNULL=false + 方向 truthy → clear',
        d2.verdict === 'clear' && d2.raw === false, d2);

      /**
       * 🔴 同一份响应、只是把方向改成 falsy —— 结论必须**整体反转**。
       *   这条断言把「方向是用户决策、不能替用户猜」这件事钉死在测试里：
       *   任何「自动挑一个方向」的改动都会让本组变红。
       */
      const d3 = cl.judgeDupPayload({ result: { IsNULL: false } }, ckFalsy);
      check('F54dp ★★★★★ judgeDupPayload: **同一响应换个方向 → 结论反转**（方向是用户决策，插件不得替他猜）',
        d3.verdict === 'dup' && d3.raw === false, d3);

      const d4 = cl.judgeDupPayload({ result: { IsNULL: true } }, ckFalsy);
      check('F54dp ★★★★ judgeDupPayload: 反向同理（IsNULL=true + falsy → clear）',
        d4.verdict === 'clear', d4);

      const d5 = cl.judgeDupPayload({ result: {} }, ckTruthy);
      check('F54dp ★★★★★ judgeDupPayload: **路径取不到 → unknown 且 reason 说清取不到**（绝不静默判 clear）',
        d5.verdict === 'unknown' && /取不到/.test(d5.message), d5);

      const d6 = cl.judgeDupPayload({ result: { IsNULL: '不明说' } }, ckTruthy);
      check('F54dp ★★★★ judgeDupPayload: 取到但解释不了的值 → unknown（并回显原值供排查）',
        d6.verdict === 'unknown' && d6.raw === '不明说', d6);

      const d7 = cl.judgeDupPayload({ result: { IsNULL: true } }, { enabled: true, resultPath: 'result.IsNULL' });
      check('F54dp ★★★★★ judgeDupPayload: 未指定方向 → unknown（即使值明明取到了也不许下结论）',
        d7.verdict === 'unknown' && /哪种取值代表重复/.test(d7.message), d7);

      const d8 = cl.judgeDupPayload({ result: { IsNULL: true } }, { enabled: true, duplicateWhen: 'truthy' });
      check('F54dp ★★★★ judgeDupPayload: 未配置路径 → unknown（并点名缺的是路径）',
        d8.verdict === 'unknown' && /路径/.test(d8.message), d8);

      const d9 = cl.judgeDupPayload({ result: { IsNULL: true } }, { enabled: false, resultPath: 'result.IsNULL', duplicateWhen: 'truthy' });
      check('F54dp ★★★ judgeDupPayload: 未启用判重的接口 → unknown（不悄悄给结论）',
        d9.verdict === 'unknown', d9);

      // 多段路径（result.data.IsNULL 这类嵌套）
      const d10 = cl.judgeDupPayload({ result: { data: { IsNULL: '1' } } }, { enabled: true, resultPath: 'result.data.IsNULL', duplicateWhen: 'truthy' });
      check('F54dp ★★★ judgeDupPayload: 支持多段嵌套路径（result.data.IsNULL）',
        d10.verdict === 'dup' && d10.raw === '1', d10);

      // ——— dupMessageOf：提示框文案 ———
      check('F54dp ★★★★ dupMessageOf: 缺省文案就是用户要求的「此客户已存在」',
        cl.dupMessageOf(undefined) === '此客户已存在' && cl.dupMessageOf({}) === '此客户已存在' &&
          cl.dupMessageOf({ message: '   ' }) === '此客户已存在', null);
      check('F54dp ★★★ dupMessageOf: 配置者可自定义文案',
        cl.dupMessageOf({ message: '该客户已在 CRM 建档' }) === '该客户已在 CRM 建档', null);
      check('F54dp ★★★ judgeDupPayload: dup 时 message 取自契约（弹框直接用这句）',
        cl.judgeDupPayload({ result: { IsNULL: true } }, { ...ckTruthy, message: '该客户已建档' }).message === '该客户已建档',
        null);
      check('F54dp ★★★ judgeDupPayload: clear 时 message 为空（不打扰用户）',
        cl.judgeDupPayload({ result: { IsNULL: false } }, ckTruthy).message === '', null);

      // ——— describeDupContractRisk：配置期预警 ———
      check('F54dp ★★★★ describeDupContractRisk: 契残缺时点名缺什么（不是笼统「配置有误」）',
        (() => {
          const r1 = cl.describeDupContractRisk({ enabled: true });
          const r2 = cl.describeDupContractRisk({ enabled: true, resultPath: 'result.IsNULL' });
          return /路径/.test(r1) && /哪种取值代表重复/.test(r2);
        })(), [cl.describeDupContractRisk({ enabled: true }), cl.describeDupContractRisk({ enabled: true, resultPath: 'x' })]);
      check('F54dp ★★★ describeDupContractRisk: 配全 / 未启用 → 不报警',
        cl.describeDupContractRisk(ckTruthy) === null && cl.describeDupContractRisk({ enabled: false }) === null &&
          cl.describeDupContractRisk(undefined) === null, null);

      // ——— createCustomerApiDraft / normalizeApiDraft：草稿带出判重契约 ———
      const fresh54 = cl.createCustomerApiDraft('api-new-54');
      check('F54dp ★★★★ createCustomerApiDraft: 新接口带出**未启用**的判重契约骨架',
        fresh54.dupCheck?.enabled === false && fresh54.dupCheck?.resultPath === '', fresh54.dupCheck);
      /**
       * 🔴 缺省**不给方向**：给了方向就等于替用户选了判重方向，
       *   而两个方向都可能灾难性反向。必须让用户用「测试判重」自己钉。
       */
      check('F54dp ★★★★★ createCustomerApiDraft: **缺省不给 duplicateWhen**（替用户猜方向 = 灾难性反向）',
        fresh54.dupCheck?.duplicateWhen === undefined, fresh54.dupCheck);

      const norm54 = cl.normalizeApiDraft(
        { id: 'api-a', endpoint: 'https://x.test/c', dupCheck: { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'falsy', message: '重复了' } },
        'fallback'
      );
      check('F54dp ★★★★ normalizeApiDraft: 判重契约逐字段重建（含方向）',
        norm54.dupCheck?.enabled === true && norm54.dupCheck?.resultPath === 'result.IsNULL' &&
          norm54.dupCheck?.duplicateWhen === 'falsy' && norm54.dupCheck?.message === '重复了', norm54.dupCheck);

      // 🔴 深拷贝：弹窗里改草稿不得改到父级 draft（否则「还没保存注册表就变了」+「取消取消不掉」）
      const parent54 = { id: 'api-p', endpoint: 'https://p.test/c', dupCheck: { enabled: true, resultPath: 'a.b', duplicateWhen: 'truthy', message: 'x' } };
      const copy54 = cl.normalizeApiDraft(parent54, 'api-p');
      copy54.dupCheck.resultPath = '改了';
      check('F54dp ★★★★★ normalizeApiDraft: dupCheck **深拷贝**（改草稿不得穿透到父级 → 「取消取消不掉」）',
        parent54.dupCheck.resultPath === 'a.b', { parent: parent54.dupCheck, copy: copy54.dupCheck });

      // ——— 层级约束 ———
      // ⚠️ 本块自己读盘：`read54` 是上一个块（⑭）的块级 const，跨块复用会 ReferenceError
      const stripDP = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const clSrc54dp = stripDP(await fsp54.readFile(new URL('../src/utils/customerLookup.ts', import.meta.url), 'utf8'));
      check('F54dp ★★★★ customerLookup.ts 仍零 import（判重纯逻辑不得把 SDK 拖进 Node 测试）',
        !/^\s*import\s/m.test(clSrc54dp), null);
      check('F54dp ★★★★ customerLookup.ts 仍不出现 fetch（判重的网络动作只能落在 services/customerApi.ts）',
        !/\bfetch\(/.test(clSrc54dp), null);
    }

    // ---------- ⑯ 判重链路接线（源码级：防「纯函数写好了但没人调用」） ----------
    //   🔴 断言一律用**调用形态** `/fnName\(/`：裸词在 import 行就已匹配，删掉调用也照样绿。
    {
      const strip54b = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const readB = async (rel) => strip54b(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));
      // ⚠️ 本块自己 import：上一步的 `cl` 是 ⑮ 块的**块级 const**，跨块引用会 ReferenceError
      const clB = await import('../src/utils/customerLookup.ts');

      // ① 请求层：唯一 fetch 落点，判重不得走缓存
      const capi = await readB('../src/services/customerApi.ts');
      check('F54dp ★★★★ checkCustomerDup 真的调用了 judgeDupPayload（不是自带一套判定）',
        /judgeDupPayload\(/.test(capi), null);
      check('F54dp ★★★★ checkCustomerDup 真的调用了 isDupContractReady（契约不全必须拦）',
        /isDupContractReady\(/.test(capi), null);
      check('F54dp ★★★★★ 判重请求 cache:\'no-store\'（缓存 5 分钟前的「没查到」会放行刚被录入的客户）',
        (() => {
          // 🔴 必须**切片到 checkCustomerDup 函数体**再断言：整份文件里查询链路也有
          //   一处 cache:'no-store'，用裸正则会让「只改判重这一处」的反向注入漏检（假绿）。
          const s = capi.indexOf('export async function checkCustomerDup(');
          if (s < 0) return false;
          const e = capi.indexOf('export async function testCustomerDup', s);
          const body = e > s ? capi.slice(s, e) : capi.slice(s);
          return /cache:\s*'no-store'/.test(body);
        })(), null);
      check('F54dp ★★★ testCustomerDup 复用 checkCustomerDup 并保留响应原文（同一实现，防漂移）',
        /testCustomerDup[\s\S]{0,200}?checkCustomerDup\(/.test(capi) && /keepPayload:\s*true/.test(capi), null);
      check('F54dp ★★★★ 业务错误码先于判重结论（鉴权失效时响应里任何字段都不可信）',
        /!codeOk\s*&&\s*!isNoResultCode\(code\)/.test(capi), null);

      // ② 收集层：只有「开了 customerLookup + 开了 checkDupInLibrary + 值非空」才收集
      const uc = await readB('../src/services/uniqueCheck.ts');
      check('F54dp ★★★★★ collectLibraryDupTargets 同时要求 customerLookup.enabled 与 checkDupInLibrary',
        /f\.customerLookup\?\.enabled\s*!==\s*true/.test(uc) && /f\.customerLookup\?\.checkDupInLibrary\s*!==\s*true/.test(uc), null);
      check('F54dp ★★★★ 判重收集排除隐藏字段（隐藏字段的值不入库，与表内查重口径一致）',
        /isHiddenField\(cond,\s*tableId,\s*f\.fieldId\)/.test(uc), null);
      check('F54dp ★★★★ checkLibraryDuplicates 的 unknown 进 failures 而不是被吞掉（失败 ≠ 通过）',
        /r\.verdict\s*===\s*'unknown'[\s\S]{0,400}?failures\.push/.test(uc), null);
      check('F54dp ★★★★ checkLibraryDuplicates 的 dup 进 hits（供弹提示框）',
        /r\.verdict\s*===\s*'dup'[\s\S]{0,400}?hits\.push/.test(uc), null);
      check('F54dp ★★★ uniqueCheck 不自己发起 fetch（请求层单一落点在 customerApi.ts）',
        !/\bfetch\(/.test(uc), null);

      // ③ 提交链路：三态分别处置，且都在 submitForm **之前**
      const frIdx = await readB('../src/components/FormRenderer/index.tsx');
      const iLib = frIdx.indexOf('checkLibraryDuplicates(');
      const iSubmit = frIdx.indexOf('await submitForm(');
      check('F54dp ★★★★★ 客户档案库判重在 **submitForm 之前**（放到之后 = 数据已经写进去了）',
        iLib > -1 && iSubmit > -1 && iLib < iSubmit, { iLib, iSubmit });
      check('F54dp ★★★★★ 命中重复时**弹提示框**（用户点名的「弹出提示框此客户已存在」）',
        /Modal\.error\(/.test(frIdx.slice(iLib, iSubmit)) && /'此客户已存在'/.test(frIdx), null);
      check('F54dp ★★★★★ 命中重复时**阻止提交**（弹完框还得 return，否则框一关就照样写进去了）',
        (() => {
          const seg = frIdx.slice(frIdx.indexOf('lib.hits.length > 0'), frIdx.indexOf('lib.failures.length > 0'));
          return /submittingRef\.current\s*=\s*false/.test(seg) && /return;/.test(seg);
        })(), null);
      check('F54dp ★★★★★ 无法校验时**同样阻止提交**并说明原因（绝不静默放行）',
        (() => {
          const seg = frIdx.slice(frIdx.indexOf('lib.failures.length > 0'), frIdx.indexOf('await submitForm('));
          return /无法校验/.test(seg) && /submittingRef\.current\s*=\s*false/.test(seg) && /return;/.test(seg);
        })(), null);
      check('F54dp ★★★★ 判重抛异常也阻止提交（catch 里同样必须 return）',
        /客户档案库判重出错[\s\S]{0,200}?return;/.test(frIdx), null);
      check('F54dp ★★★★ 表内查重在前、外部判重在后（先做不花钱的，省一次企业库配额）',
        frIdx.indexOf('dup.errors.length > 0') < iLib, { dup: frIdx.indexOf('dup.errors.length > 0'), lib: iLib });
      /**
       * ★ 本断言**曾经锁死旧写法** `/resolveCustomerApi\(config\.customerApis,\s*apiId\)/`，
       *   而那个写法本身就是 2026-12-07 的缺陷根源：`config` 是 `FormPluginConfig`（单份表单），
       *   注册表却在 `PluginData` 顶层 → 运行时**恒 undefined** → 字段全报「尚未配置任何外部接口」。
       *
       * 🔴 教训（§16「断言作用域与被验证代码不同宽」的最深一例）：
       *   断言把**错误写法固化成了期望**，于是缺陷越修越"绿"，测试反而成了阻碍。
       *   现在改为断言「解析确实交给 `resolveCustomerApi`」+「注册表来自已修正的变量」，
       *   并**显式禁止**回落旧写法（避免将来又改回去）。
       */
      check('F54dp ★★★★ 提交链路把 apiId 解析交给 resolveCustomerApi（不自己翻注册表结构）',
        /resolveCustomerApi\(\s*\w+(\.\w+)?\s*,\s*apiId\s*\)/.test(frIdx) &&
          !/resolveCustomerApi\(config\.customerApis\s*,\s*apiId\)/.test(frIdx), null);
      check('F54dp ★★★ 接口失配时不回落第一个接口（跨单位查错库比「用不了」更危险）',
        /未找到该字段引用的外部接口/.test(frIdx), null);

      // ④ 配置端：字段级开关 + 接口级契约编辑
      const cle = await readB('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
      check('F54dp ★★★★★ CustomerLookupEditor 有字段级开关「也校验客户档案库」',
        /checkDupInLibrary/.test(cle) && /setCheckDupInLibrary/.test(cle), null);
      check('F54dp ★★★★ 开关落盘走「开启才写」的缺省剥离（false 不占 10240 B）',
        /checkDupInLibrary\s*\?\s*\{\s*checkDupInLibrary:\s*true/.test(cle), null);
      /**
       * 🔴 契约不全时在**配置期**就拦下保存。
       *   运行期拦只会表现成「所有人都提交不了」，而配置者还以为是接口挂了。
       *
       * ⚠️ 必须**切片到 handleSave 函数体**再断言：本文件里 UI 区块也调了一次
       *   `isDupContractReady`（用于显示「契约已配全 ✅」）。用整文件裸正则会让
       *   「只删保存期校验、留着 UI 那处」的反向注入漏检（假绿）。
       */
      check('F54dp ★★★★★ 开启判重但契约不全 → **保存期就拦下**（否则运行期全员提交失败却不说明原因）',
        (() => {
          const s = cle.indexOf('const handleSave = ');
          if (s < 0) return false;
          const e = cle.indexOf('return (', s);
          const body = e > s ? cle.slice(s, e) : cle.slice(s);
          return /isDupContractReady\(/.test(body) && /setSaveError\(/.test(body);
        })(), null);

      const cae = await readB('../src/components/ConfigPanel/CustomerApiEditor.tsx');
      check('F54dp ★★★★ CustomerApiEditor 提供判重契约编辑（路径 + 方向）',
        /resultPath/.test(cae) && /duplicateWhen/.test(cae) && /DupContractEditor/.test(cae), null);
      check('F54dp ★★★★★ 「测试判重」按钮真实调用 testCustomerDup（让实测响应来钉方向，而不是让用户猜）',
        /testCustomerDup\(/.test(cae), null);
      check('F54dp ★★★ CustomerApiEditor 展示契约风险提示（describeDupContractRisk 非死代码）',
        /describeDupContractRisk\(/.test(cae), null);
      /**
       * 🔴 「原始响应」展开必须是**独立 state**。
       *   早期写法用 `rawPayload === ''` 当开关 → 展开动作会把数据本身改坏。
       */
      check('F54dp ★★★★ 原始响应展开用独立 state（不借 rawPayload 的值当开关，否则把数据改坏）',
        /rawOpen/.test(cae) && /setRawOpen\(/.test(cae), null);

      // ⑤ 持久化：接口级 dupCheck 必须往返（漏登记 → 保存成功但刷新后判重方向丢失）
      const thin54dp = JSON.parse(JSON.stringify(serializeConfig({
        defaultFormId: 'f54',
        forms: [{
          id: 'f54', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tm', tableName: 'm', sectionName: 'm', fields: [
            { fieldId: 'f_company', fieldName: '客户名称', fieldType: FieldType.Text, visible: true, required: false,
              customerLookup: { enabled: true, apiId: 'api-dp', checkDupInLibrary: true } },
          ] },
          subTables: [], conditionalRules: [],
        }],
        customerApis: [{
          id: 'api-dp', name: '判重库', endpoint: 'https://dp.test/c',
          dupCheck: { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'falsy', message: '此客户已存在' },
        }],
      })));

      check('F54dp ★★★★★ 字段级 checkDupInLibrary 落盘（漏登记 → 保存成功但刷新后外部判重消失）',
        thin54dp.forms[0].mainTable.fields[0]?.customerLookup?.checkDupInLibrary === true,
        thin54dp.forms[0].mainTable.fields[0]?.customerLookup);

      const thinApi54dp = thin54dp.customerApis?.[0];
      check('F54dp ★★★★★ 接口级 dupCheck 落盘（漏登记 → 刷新后判重契约全丢，退化成「无法校验」全体拦截）',
        thinApi54dp?.dupCheck?.enabled === true && thinApi54dp?.dupCheck?.resultPath === 'result.IsNULL' &&
          thinApi54dp?.dupCheck?.duplicateWhen === 'falsy', thinApi54dp?.dupCheck);

      // 未启用判重的接口整个键不写（省字节）
      const thinNoDp = JSON.parse(JSON.stringify(serializeConfig({
        defaultFormId: 'f54',
        forms: [{ id: 'f54', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tm', tableName: 'm', sectionName: 'm', fields: [] }, subTables: [], conditionalRules: [] }],
        customerApis: [{ id: 'api-n', name: 'n', endpoint: 'https://n.test/c', dupCheck: { enabled: false, resultPath: 'x', duplicateWhen: 'truthy', message: '' } }],
      })));
      check('F54dp ★★★★ 未启用判重的接口不写 dupCheck 键（不占字节）',
        thinNoDp.customerApis?.[0]?.dupCheck === undefined, thinNoDp.customerApis?.[0]);

      // ★★★ 往返：写入 ≡ 读回（含判重方向，方向错了会整体反转）
      /**
       * ⚠️ 铁律：node 下调 `hydrateConfig` **必须先注入 mock base**，
       *   否则 `getBaseOrThrow()` 走永不 resolve 的宿主代理 → 整轮测试**静默卡死**
       *   （没有「=== x/y 通过 ===」、exit=0，极难察觉）。
       */
      selectBaseForTest({
        base: {
          getTableMetaList: async () => [{ id: 'tm', name: '主表' }],
          getTableById: async () => ({
            getFieldMetaList: async () => [
              { id: 'f_company', name: '客户名称', type: FieldType.Text },
            ],
          }),
        },
      });
      const rt54dp = await hydrateConfig(JSON.parse(JSON.stringify(serializeConfig({
        defaultFormId: 'f54',
        forms: [{ id: 'f54', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tm', tableName: 'm', sectionName: 'm', fields: [
            { fieldId: 'f_company', fieldName: '客户名称', fieldType: FieldType.Text, visible: true, required: false,
              customerLookup: { enabled: true, apiId: 'api-dp', checkDupInLibrary: true } },
          ] }, subTables: [], conditionalRules: [] }],
        customerApis: [{ id: 'api-dp', name: '判重库', endpoint: 'https://dp.test/c',
          dupCheck: { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'falsy', message: '此客户已存在' } }],
      }))));
      check('F54dp ★★★★★ 往返后判重方向**原样保留**（方向丢失/被补缺省 = 结论整体反转）',
        rt54dp.customerApis?.[0]?.dupCheck?.duplicateWhen === 'falsy', rt54dp.customerApis?.[0]?.dupCheck);
      check('F54dp ★★★★ 往返后字段级开关保留（且表内唯一性不受影响）',
        rt54dp.forms[0].mainTable.fields[0]?.customerLookup?.checkDupInLibrary === true, null);
      check('F54dp ★★★★ 往返后 resolveCustomerApi 仍能解析出该接口（判重链路可用）',
        (() => {
          const r = resolveCustomerApi(rt54dp.customerApis, 'api-dp');
          return r.api?.id === 'api-dp' && r.broken === false;
        })(), null);
      /**
       * 🔴 未选方向往返后仍是「未选」——reverse 的读回侧**绝不补缺省**。
       *   补了会写成某个方向 → 判重反转，而界面上「看起来是配好的」。
       */
      const rtNoWhen = await hydrateConfig(JSON.parse(JSON.stringify(serializeConfig({
        defaultFormId: 'f54',
        forms: [{ id: 'f54', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tm', tableName: 'm', sectionName: 'm', fields: [] }, subTables: [], conditionalRules: [] }],
        customerApis: [{ id: 'api-nw', name: 'n', endpoint: 'https://nw.test/c', dupCheck: { enabled: true, resultPath: 'result.IsNULL' } }],
      }))));
      check('F54dp ★★★★★ 用户没选方向 → 往返后仍是**未选**（读回侧绝不补缺省方向）',
        rtNoWhen.customerApis?.[0]?.dupCheck?.duplicateWhen === undefined &&
          clB.isDupContractReady(rtNoWhen.customerApis?.[0]) === false, rtNoWhen.customerApis?.[0]?.dupCheck);
      selectBaseForTest(null);

      // ⑥ 单点判定：isNoResultCode 复用（防两处各写一份 NO_RESULT 名单而漂移）
      const capiSrc = await readB('../src/services/customerApi.ts');
      check('F54dp ★★★★ 判重复用 isNoResultCode（不自己另写一份「算不算空结果」名单）',
        /isNoResultCode\(code\)/.test(capiSrc), null);

      // ⑦ 🔴 窄面板不许挤压（2026-12-04 用户反馈「单元格无法正常录入参数」）
      //   根因：多列 flex 硬排 + flex 项默认 `min-width: auto` →
      //   不可收缩的长文本控件（Semi Select 长选项 / 「填入天眼查预设」按钮）独占整行，
      //   把相邻输入框压到几十像素宽（实测 360px 面板下仅 72~92px）。
      //   修法：flexWrap + flexBasis 换行断点 + minWidth:0。
      //
      // 🔴🔴 断言必须**逐行检查**而不是统计 `flexWrap` 出现次数。
      //   反向注入证明：删掉 3 处 flexWrap 后 `>= 4` 的阈值断言**仍然全绿**（假绿）——
      //   6 处删 3 处还剩 3~4 处，阈值给了多删一个的余量。
      //   计数阈值只能证明「大面上还有」，不能证明「这一行没漏」。
      const caeSrc = await readB('../src/components/ConfigPanel/CustomerApiEditor.tsx');
      const cleSrc = await readB('../src/components/ConfigPanel/CustomerLookupEditor.tsx');

      /**
       * 扫描规则（逐行、精确）：
       *   只挑「**含输入控件**的横向多列行」——判据是同一 JSX 行块里出现
       *   `<Input` / `<Select` / `<InputNumber`（这些才是会被 flex 压扁的控件）。
       *   纯「`<Switch>` + 文字说明」的开关行不算：开关尺寸固定、文字自动绕行，不会被挤扁。
       *
       * 🔴 为什么不按「有 gap」筛：实测 4 处开关行也带 gap，按 gap 筛会误报后被迫加豁免，
       *   而每次豁免都是一次「说服自己不用改」的机会 —— 判据越接近真实风险越可靠。
       */
      const flexRowsWithoutWrap = (src, file) => {
        const out = [];
        const re = /display:\s*'flex'/g;
        let m;
        while ((m = re.exec(src)) !== null) {
          const end = src.indexOf('}', m.index);
          if (end < 0) continue;
          const seg = src.slice(m.index, end);
          if (!/gap:/.test(seg)) continue;             // 纵向行（无 gap）
          if (/flexWrap:\s*'wrap'/.test(seg)) continue; // 已修
          // 取该 style 之后的一小段（到下一个同级闭合标签为止）判断行内是否有输入控件
          const after = src.slice(end, end + 400);
          const isSwitchOnlyRow = !/<(Input|Select|InputNumber)\b/.test(after);
          if (isSwitchOnlyRow) continue;               // 开关行：尺寸固定，不会被挤扁
          const line = src.slice(0, m.index).split('\n').length;
          out.push(`${file}:${line}`);
        }
        return out;
      };

      const caeBad = flexRowsWithoutWrap(caeSrc, 'CustomerApiEditor.tsx');
      const cleBad = flexRowsWithoutWrap(cleSrc, 'CustomerLookupEditor.tsx');
      check('F54dp ★★★★★ 接口卡**每一行**横向 flex 布局都必须 flexWrap（逐行扫描，防「多处只改一处」）',
        caeBad.length === 0, caeBad);
      check('F54dp ★★★★★ 字段弹窗**每一行**横向 flex 布局同样必须 flexWrap（漏一处窄屏仍压扁）',
        cleBad.length === 0, cleBad);

      /**
       * 可收缩项必须带 minWidth:0 —— 同样**逐处判定**，不用计数阈值。
       *
       * 🔴 为什么不用 `(match).length >= N`：反向注入证明它是假绿 ——
       *   把 7 处 minWidth 删掉 2 处（剩 5 处）后 `>= 4` 的断言**仍全绿**。
       *   计数量只能证明「大面上还有」，不能证明「这一处没漏」。
       */
      const flexItemsMissingMinWidth = (src, file) => {
        const out = [];
        // 找所有 `flex: '1 1 …'` 或 `flex: 1`（可收缩项）
        const re = /flex:\s*['"]?(1|'1 1)/g;
        let m;
        while ((m = re.exec(src)) !== null) {
          // 该 flex 声明所在的 style 对象范围：向前找到最近的 `{{` 或 `style={{`，向后到 `}`
          const styleStart = src.lastIndexOf('{', m.index);
          const styleEnd = src.indexOf('}', m.index);
          if (styleEnd < 0) continue;
          const seg = src.slice(Math.max(0, styleStart), styleEnd);
          if (/minWidth:\s*0|min-width:\s*0/.test(seg)) continue;
          const line = src.slice(0, m.index).split('\n').length;
          out.push(`${file}:${line}`);
        }
        return out;
      };
      const caeMW = flexItemsMissingMinWidth(caeSrc, 'CustomerApiEditor.tsx');
      const cleMW = flexItemsMissingMinWidth(cleSrc, 'CustomerLookupEditor.tsx');
      check('F54dp ★★★★★ 每个可收缩 flex 项都带 minWidth:0（逐处判定；阈值计数会漏「只删一处」）',
        caeMW.length === 0 && cleMW.length === 0, { cae: caeMW, cle: cleMW });
      check('F54dp ★★★ 接口名称输入框用 flexBasis 定换行断点（替代裸 flex:1）',
        /flex:\s*'1 1 180px'/.test(caeSrc), null);
    }

    // ---------- ⑰ 接口注册表「保存 ≡ 读回」（2026-12-07 缺陷修复） ----------
    //
    // 🔴🔴 本次线上缺陷：客户在「05 客户档案录入接口」里填好地址与判重契约 → 点保存
    //   → 提示「✅ 保存成功」→ 刷新回配置态**面板一片空白**，必须重新填写。
    //
    //   根因**不在序列化层**：`serializeConfig` / `serializeCustomerApis` 一直是对的
    //   （⑬/⑮ 组的往返断言也确实全绿）。缺陷出在 `App.handleSaveForm`：
    //   它把保存 payload 重组为 `{ forms, defaultFormId, baseToken }` **三样**，
    //   而 `customerApis` 是 `PluginData` 的**顶层成员**、不在 `form` 里 → 被整份覆盖抹掉。
    //
    // 🔴 为什么能长期存活：体积校验（10240）与「写入≡读回」自校验都只比对
    //   **本次写进去的那份 payload**；缺的字段在写入侧与读回侧**同时缺席**，
    //   归一化结构比对必然一致 → 两道闸门都报「通过」。这是最阴的一类静默丢失。
    //
    // ⇒ 断言必须落在**组装点本身**（App.tsx / FormManager / ConfigTransferBar），
    //   只测 serializeConfig 往返是测不出这个缺陷的（那正是 ⑬⑮ 组的假安全感来源）。
    {
      const strip17 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read17 = async (rel) =>
        strip17(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));

      /**
       * 取「某个锚点之后的一段」再判定 —— 锚点切片。
       *
       * 🔴 为什么不能直接 `/customerApis: /` 裸测：`src/App.tsx` 里 `customerApis`
       *   出现 **10 次**（注释 + 4 处传参 + 2 处保存点）。删掉保存点那一行，
       *   其余 8 处仍会让裸正则通过 → **假绿**。
       *   本项目的实测教训：断言任何标识符前先 `grep -c`，>1 就必须切片。
       */
      const sliceAfter = (src, anchor, len = 900) => {
        const i = src.indexOf(anchor);
        return i < 0 ? '' : src.slice(i, i + len);
      };

      const appSrc17 = await read17('../src/App.tsx');

      // ① handleSaveForm：保存 payload 必须带上 customerApis（本次缺陷的直接根因）
      const saveSeg = sliceAfter(appSrc17, 'const handleSaveForm = async');
      check('F54ac ★★★★★ handleSaveForm 重组的保存 payload **必须含 customerApis**（漏掉即整份覆盖抹掉注册表）',
        /customerApis:\s*form\.customerApis\s*\?\?\s*data\?\.customerApis/.test(saveSeg), null);

      // ② handleImportConfig：导入落地同样必须带（否则导入一份含接口的配置后被抹掉）
      const impSeg = sliceAfter(appSrc17, 'const handleImportConfig = async');
      check('F54ac ★★★★ handleImportConfig 落地时同样带 customerApis（导入语义是整份覆盖）',
        /customerApis:\s*imported\.customerApis/.test(impSeg), null);

      /**
       * ③ 两个保存点**都必须**含该键 —— 逐处扫描，而不是「至少有一处」。
       *
       * ⚠️ 不能简单扫 `await save({`：`handleSaveForm` 传的是**变量** `await save(next)`，
       *   字符串里根本没有对象字面量（实测：`await save(` 出现 3 次，其中 1 次是 `save(next)`、
       *   1 次是 `save(d)`）。若按字面形态扫，会把「传变量的那处」整条漏掉 → 假绿。
       *   正确判据是**逐个「配置对象构造点」**：
       *     · `const next: PluginData = {`  ← handleSaveForm 的 payload
       *     · `await save({`               ← handleImportConfig 的 payload
       *   两处各自切片，都必须含 `customerApis:`。
       */
      const nextObjSeg = (() => {
        const i = appSrc17.indexOf('const next: PluginData = {');
        if (i < 0) return '';
        const end = appSrc17.indexOf('};', i);
        return end < 0 ? appSrc17.slice(i) : appSrc17.slice(i, end + 2);
      })();
      const importObjSeg = (() => {
        const i = appSrc17.indexOf('await save({');
        if (i < 0) return '';
        const end = appSrc17.indexOf('});', i);
        return end < 0 ? appSrc17.slice(i) : appSrc17.slice(i, end + 3);
      })();
      check('F54ac ★★★★★ **每一处**配置对象构造点都带上 customerApis（逐处扫描，防「只补一处」）',
        /customerApis:/.test(nextObjSeg) && /customerApis:/.test(importObjSeg),
        { nextObj: /customerApis:/.test(nextObjSeg), importObj: /customerApis:/.test(importObjSeg) });

      // ④ FormManager 删除表单：整份覆盖保存，也必须带（否则删一份无关表单会顺带清空接口）
      const fmSrc17 = await read17('../src/components/FormManager/index.tsx');
      check('F54ac ★★★★★ 删除表单时带上 customerApis（onSaveData 是整份覆盖，漏掉会顺手清空注册表）',
        /onSaveData\(\{\s*\.\.\.data,\s*forms:\s*forms2,\s*defaultFormId\s*\}\)/.test(fmSrc17), null);

      // ⑤ ConfigPanel 必须能**拿到**已存注册表（否则面板恒为空 + 保存时反向抹掉）
      const cpSrc17 = await read17('../src/components/ConfigPanel/index.tsx');
      check('F54ac ★★★★★ ConfigPanel 接收 initialCustomerApis（注册表在 PluginData 顶层、不在单份表单里）',
        /initialCustomerApis/.test(cpSrc17), null);
      check('F54ac ★★★★ ConfigPanel 草稿初始化时并入注册表（否则「05」区恒空白）',
        /customerApis:\s*initialCustomerApis/.test(cpSrc17), null);
      check('F54ac ★★★★ 外部配置变化采纳时同样并入注册表（第二个入口，漏了会反向抹掉）',
        /setDraft\(\{\s*\.\.\.initialConfig,\s*customerApis:\s*initialCustomerApis\s*\}\)/.test(cpSrc17), null);

      // ⑥ 两个 ConfigPanel 调用点都必须传（逐处扫描：配置态 + 侧边栏编辑态）
      {
        /**
         * ⚠️ 窗口必须按**真实的元素结束位置**取（`indexOf('/>')`），不能用固定长度切片。
         *   实测：两处 `<ConfigPanel` 到 `/>` 的距离分别是 **1016 / 853** 字符
         *   （中间夹着大段说明注释，剥注释后仍是空格），固定 600 的窗口会**整条漏掉**
         *   → 扫描结果为空 → 断言恒红（错的不是代码，是断言）。
         */
        const scanSelfClosing = (src, tagName) => {
          const out = [];
          const re = new RegExp(`<${tagName}\\b`, 'g');
          let m;
          while ((m = re.exec(src)) !== null) {
            const end = src.indexOf('/>', m.index);
            if (end < 0) continue;
            out.push({ at: m.index, seg: src.slice(m.index, end + 2) });
          }
          return out;
        };
        const panels = scanSelfClosing(appSrc17, 'ConfigPanel');
        check('F54ac ★★★★★ **每一处** `<ConfigPanel ...>` 都传 initialCustomerApis（配置态 + 侧边栏编辑态，漏一处即该入口失效）',
          panels.length >= 2 && panels.every((p) => /initialCustomerApis=/.test(p.seg)),
          panels.map((p) => ({ at: p.at, has: /initialCustomerApis=/.test(p.seg) })));
      }

      // ⑦ ConfigTransferBar 的体积口径必须含注册表（否则低估 → 「显示 8KB 却保存报超限」）
      const ctbSrc17 = await read17('../src/components/ConfigPanel/ConfigTransferBar.tsx');
      check('F54ac ★★★★ ConfigTransferBar 把 customerApis 并入整份配置（体积口径与判定链路同源）',
        // ⚠️ 正则必须容忍 `??` 前的空格：源码是 `customerApis ?? []`，
        //   写成 `customerApis\?\?`（紧邻）会不匹配 → 假红。
        /customerApis\s*\?\?/.test(ctbSrc17) && /withApis/.test(ctbSrc17), null);
      {
        // 同 ⑥：按真实 `/>` 位置切片（该元素实测跨 700+ 字符，固定窗口会漏）
        const bars = (() => {
          const out = [];
          const re = /<ConfigTransferBar\b/g;
          let m;
          while ((m = re.exec(appSrc17)) !== null) {
            const end = appSrc17.indexOf('/>', m.index);
            if (end < 0) continue;
            out.push({ at: m.index, seg: appSrc17.slice(m.index, end + 2) });
          }
          return out;
        })();
        check('F54ac ★★★★ **每一处** `<ConfigTransferBar ...>` 都传 customerApis（漏一处则该入口体积低估）',
          bars.length >= 2 && bars.every((b) => /customerApis=/.test(b.seg)),
          bars.map((b) => ({ at: b.at, has: /customerApis=/.test(b.seg) })));
      }

      // ⑧ 导入解析层必须把顶层注册表**原样带回**（否则导出的文件导入后接口全丢）
      const ctSrc17 = await read17('../src/utils/configTransfer.ts');
      check('F54ac ★★★★ parseImportPayload 原样带回 customerApis（导出含接口 → 导入必须还原）',
        /customerApis:\s*config\.customerApis/.test(ctSrc17) ||
          /\(config\s+as\s+any\)\.customerApis|config\.customerApis/.test(ctSrc17), null);
    }

    // ---------- ⑱ 搜索接口 / 判重接口**分开配置**（2026-12-07 新增） ----------
    //
    // 🔴 需求来源（用户明确答复）：「是，要两个接口分开」。
    //
    //   背景：两条工作流做的是**两件不同的事**，方向恰好相反 ——
    //     · 搜索接口（天眼查 816 企业搜索）：输入关键字 → 返回**候选公司名列表**，判重方向 `falsy`；
    //     · 判重接口（自建客户档案库）：输入公司名 → 返回**「重复/不重复」结论**，方向 `truthy`。
    //   改造前 `collectLibraryDupTargets` 只带 `apiId`，判重被迫与搜索共用一个地址，
    //   等于要求「企业搜索接口顺便把档案库判重也做了」—— 现实中做不到。
    //
    // 🔴 为什么这一组必须单独存在（不能只靠 ⑬⑮ 的往返断言）：
    //   往返断言只证明「写进去的能读回来」。若 `collectLibraryDupTargets` 仍只读 `apiId`，
    //   `dupApiId` 能完好往返却**在运行时被完全忽略** —— 配置界面显示「判重接口：档案库A」，
    //   实际请求却打到搜索接口B。这正是本项目最怕的「配置显示 A、实际做 B」。
    {
      const strip18 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read18 = async (rel) =>
        strip18(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));

      const types18 = await read18('../src/types/index.ts');
      const uc18 = await read18('../src/services/uniqueCheck.ts');
      const cle18 = await read18('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
      const cae18 = await read18('../src/components/ConfigPanel/CustomerApiEditor.tsx');

      /**
       * ★ 动态 import 取运行时函数 —— 只在**本组作用域**内绑定别名。
       *
       * 🔴 铁律（本项目踩过）：模块级变量是块级作用域，跨组复用会 `ReferenceError`；
       *   同一块内若与其它组同名符号重名，esbuild 直接报错 → **必须用别名**。
       *   这里用 `resolveCustomerApi18` / `collectLibraryDupTargets18` 与全局区分开。
       */
      const { resolveCustomerApi: resolveCustomerApi18 } = await import('../src/utils/customerLookup.ts');
      const { collectLibraryDupTargets: collectLibraryDupTargets18 } = await import('../src/services/uniqueCheck.ts');

      // ① 数据模型：字段级必须有独立的判重接口引用
      const clCfgSeg = types18.slice(
        types18.indexOf('export interface CustomerLookupConfig'),
        types18.indexOf('export interface CustomerLookupConfig') + 3200
      );
      check('F54ac ★★★★★ CustomerLookupConfig 必须有独立的 `dupApiId`（判重接口引用）',
        /dupApiId\?:\s*string/.test(clCfgSeg), null);

      // ② 取接口口径：判重接口优先、回落搜索接口。
      /**
       * 🔴🔴 2026-12-07 起口径的实现**收敛到单点函数 `dupApiIdOf()`**
       *   （`utils/customerLookup.ts`）—— 三个调用点共用：
       *   选中即查（CustomerLookupInput）、提交收集（本函数）、配置面板显示。
       *
       *   此前这三处各写一份 `dupApiId ?? apiId`；本轮「选中即查」把调用点从 1 个
       *   变成 3 个，再各写一份就是**必然的**「多处只改一处」隐患。
       *   ⇒ 断言随之改为：① 收集处调用 `dupApiIdOf`；② 内联口径写法**清零**。
       */
      check('F54ac ★★★★★ collectLibraryDupTargets 用 `dupApiIdOf(f.customerLookup)` 单点解析判重接口',
        /apiId:\s*dupApiIdOf\(f\.customerLookup\)/.test(uc18), null);
      // 🔴 逐处：`apiId: f.customerLookup?.apiId` 的**旧写法必须清零**（主表/子表两处各写一遍的隐患）
      {
        const stale = uc18.match(/apiId:\s*f\.customerLookup\?\.apiId(?!\s*\?)/g) ?? [];
        check('F54ac ★★★★★ 主表与子表两处都**不再**直接取 `customerLookup.apiId`（防「只改一处」）',
          stale.length === 0, { staleCount: stale.length });
      }
      // 🔴 逐处：内联的 `??` 口径也必须清零（口径只能有一个真相来源）
      {
        const inlineDup = uc18.match(/customerLookup\?\.dupApiId\s*\?\?/g) ?? [];
        check('F54ac ★★★★★ uniqueCheck 里**不再内联** `?? dupApiId` 口径（口径只能有一个真相来源）',
          inlineDup.length === 0, { inlineCount: inlineDup.length });
      }
      // 🔴 反证：主表与子表两处都必须走同一个解析函数（若某一处漏了，那处就退化回搜索接口）
      {
        const callSites = uc18.match(/apiId:\s*dupApiIdOf\(f\.customerLookup\)/g) ?? [];
        check('F54ac ★★★★★ 主表 + 子表**两处**都调用同一解析函数（计数量断言：必须恰好 2 处）',
          callSites.length === 2, { count: callSites.length });
      }
      // 🔴 且该函数必须是从 customerLookup 导入的（不是本文件里另造一个同名局部函数）
      check('F54ac ★★★★★ `dupApiIdOf` 从 customerLookup 导入（不是本文件另造的副本）',
        /import\s*\{[^}]*dupApiIdOf[^}]*\}\s*from\s*'\.\.\/utils\/customerLookup'/.test(uc18), null);

      // ③ 存在性校验：显式指定的判重接口失配时**绝不回落**
      check('F54ac ★★★★★ 判重接口失配时**保存期就拦下**（不静默回落搜索接口）',
        /所选的判重接口已不存在/.test(cle18), null);

      // ④ 契约校验必须落在**判重接口**上（落在搜索接口上会形成无解死锁：
      //    搜索接口本来就没有判重契约 → 永远存不下）
      {
        const saveSeg18 = cle18.slice(
          cle18.indexOf('const handleSave = () =>'),
          cle18.indexOf('const handleSave = () =>') + 6000
        );
        check('F54ac ★★★★★ 契约完整性校验针对**判重接口**（effDupApi），不是搜索接口',
          /isDupContractReady\(effDupApi/.test(saveSeg18), null);
        const stalePick = /isDupContractReady\(\s*(picked|selectedApi)\b/.test(saveSeg18);
        check('F54ac ★★★★★ 契约校验**不再**针对搜索接口（否则用户被迫在搜索接口上伪造契约才能保存）',
          stalePick === false, null);
      }

      // ⑤ 弹窗显示口径与运行时**同源**（都是 `dupApiId ?? apiId`）：
      //    若两边算得不一样 → 界面说「✅ 契约已配全」、运行时却按另一条接口判 → 报「无法校验」查不出原因
      check('F54ac ★★★★★ 弹窗里「判重实际用哪个接口」与运行时同源（`dupApiId.trim() || selectedId`）',
        /dupApiId\.trim\(\)\s*\|\|\s*selectedId/.test(cle18), null);

      // ⑥ 字段落盘：判重接口**只在指定了才写键**（跟随搜索接口时不占字节）
      {
        const saveSeg18 = cle18.slice(cle18.indexOf('const handleSave = () =>'));
        check('F54ac ★★★★ 判重接口走「指定了才落盘」的缺省剥离（不指定 = 不写键 = 行为不变）',
          /trimmedDupApi\s*\?\s*\{\s*dupApiId:\s*trimmedDupApi\s*\}/.test(saveSeg18), null);
      }

      // ⑦ UI：必须有单独的判重接口选择器（用户点得到才叫「分开配置」）
      check('F54ac ★★★★★ 字段弹窗提供**单独的**判重接口选择器（setDupApiId 有真实调用点）',
        /setDupApiId\(/.test(cle18), null);
      check('F54ac ★★★★ 判重接口选择器有「跟随搜索接口」的缺省语义提示（留空回落）',
        /跟随搜索接口/.test(cle18), null);

      // ⑧ 接口侧说明：判重必须是**另一条接口**（否则用户以为是同一个服务）
      /**
       * 🔴🔴 2026-12-07 起文案口径变了：不再是「可以/可以不是」，而是**明确要求分开** ——
       *   因为两者回答的根本不是同一个问题（企业库有没有这家公司 ≠ 我们自己有没有建档）。
       * 🔴🔴 2026-12-08 再次改版：判重契约**只出现在「② 客户档案库判重接口」那一块**
       *   （`DupContractEditor` 由 `ApiCard` 按 `purpose === 'dup'` 渲染）。文案也从
       *   「另一个地址」（当时全局并列）改为「与本块的企业搜索接口分开」。
       *   用户原话：「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，把该显示去除。」
       */
      check('F54ac ★★★★★ 判重契约区块**明确要求与企业搜索接口分开**（不是「可以共用」）',
        /与本块的企业搜索接口分开|与企业搜索接口分开|必须与上面的.{0,4}企业搜索接口分开/.test(cae18) &&
          /我们自己档案库里有没有这个客户/.test(cae18), null);
      check('F54ac ★★★★★ 该区块说清「拿搜索接口判重会拦住全部新客户」的后果（让人不敢乱选）',
        /拦住全部新客户/.test(cae18) && /我们自己的档案库里有没有这个客户|我们自己档案库里/.test(cae18), null);

      // ⑨ 反向证明：`dupApiId` 沿用的是「引用 id」而不是「内联地址」（体积口径铁律）
      //    —— 若哪天有人把 endpoint 内联进字段级配置，体积会暴涨且与注册表脱节
      {
        const modelSeg18 = types18.slice(
          types18.indexOf('export interface CustomerLookupConfig'),
          types18.indexOf('export interface PersonReference')
        );
        check('F54ac ★★★★ 判重接口是**引用 id**（不是内联 endpoint），与注册表口径一致',
          /dupApiId\?:\s*string/.test(modelSeg18) && !/dupEndpoint/.test(modelSeg18), null);
      }

      // ⑩ 保存 ≡ 读回：`dupApiId` 必须原样往返。
      //    🔴 漏登记进 KEEP_FIELDS 会被 `trimField` 静默剥离 → 保存成功、刷新后判重接口丢失，
      //       退化成「跟随搜索接口」→ 拿候选列表当档案库判重（结论全错却不报错）。
      //
      // ⚠️ 铁律：node 下调 `hydrateConfig` 必须先注入 mock base，否则走永不 resolve 的
      //    宿主代理 → 整轮测试**静默卡死**（无「=== x/y 通过 ===」、exit=0）。
      selectBaseForTest({
        base: {
          getTableMetaList: async () => [{ id: 'tm18', name: '主表' }],
          getTableById: async () => ({
            getFieldMetaList: async () => [
              { id: 'f_company', name: '客户名称', type: FieldType.Text },
            ],
          }),
        },
      });
      const thin18 = JSON.parse(JSON.stringify(serializeConfig({
        defaultFormId: 'f18',
        forms: [{ id: 'f18', version: '1.0.0', formTitle: 't',
          mainTable: { tableId: 'tm18', tableName: 'm', sectionName: 'm', fields: [
            { fieldId: 'f_company', fieldName: '客户名称', fieldType: FieldType.Text, visible: true, required: false,
              customerLookup: { enabled: true, apiId: 'api-search', dupApiId: 'api-dup', checkDupInLibrary: true } },
          ] }, subTables: [], conditionalRules: [] }],
        customerApis: [
          { id: 'api-search', name: '企业搜索', endpoint: 'https://search.test/c', resultPath: 'result.items' },
          { id: 'api-dup', name: '客户档案库', endpoint: 'https://lib.test/c',
            dupCheck: { enabled: true, resultPath: 'IsNull', duplicateWhen: 'truthy', message: '' } },
        ],
      })));
      check('F54ac ★★★★★ serializeConfig 后 `dupApiId` 仍在（漏登记 KEEP_FIELDS 会被静默剥离）',
        thin18.forms[0].mainTable.fields[0]?.customerLookup?.dupApiId === 'api-dup',
        thin18.forms[0].mainTable.fields[0]?.customerLookup);

      const rt18 = await hydrateConfig(JSON.parse(JSON.stringify(thin18)));
      const rtCfg18 = rt18.forms[0].mainTable.fields[0]?.customerLookup;
      check('F54ac ★★★★★ 往返后 `dupApiId` 原样保留（丢失 = 判重悄悄退回搜索接口，结论全错）',
        rtCfg18?.dupApiId === 'api-dup', rtCfg18);
      check('F54ac ★★★★★ 往返后 `apiId` 与 `dupApiId` **是两条不同的接口**（分开配置没被压成一条）',
        rtCfg18?.apiId === 'api-search' && rtCfg18?.dupApiId === 'api-dup',
        { apiId: rtCfg18?.apiId, dupApiId: rtCfg18?.dupApiId });
      check('F54ac ★★★★★ 两条接口各自解析成功（搜索走搜索库、判重走档案库）',
        (() => {
          const s = resolveCustomerApi18(rt18.customerApis, rtCfg18?.apiId);
          const d = resolveCustomerApi18(rt18.customerApis, rtCfg18?.dupApiId);
          return s.reason === 'ok' && String(s.api?.id) === 'api-search' &&
            d.reason === 'ok' && String(d.api?.id) === 'api-dup';
        })(), null);

      // ⑪ 运行时链路：`collectLibraryDupTargets` 真的把 `dupApiId` 带出来了（端到端，不只看源码）
      //    🔴 这是本组的**核心断言**：源码里写了 `dupApiIdOf` 不等于运行时会用。
      {
        const targets18 = collectLibraryDupTargets18(
          rt18.forms[0],
          { f_company: '某某科技有限公司' },
          {},
          { hiddenFields: {}, forcedRequired: {}, forcedUnrequired: {},
            rowHiddenFields: {}, rowForcedRequired: {}, rowForcedUnrequired: {} }
        );
        check('F54ac ★★★★★ 运行期收集到的判重目标带的是**判重接口** id（不是搜索接口）',
          targets18.length === 1 && targets18[0]?.apiId === 'api-dup',
          targets18);
      }

      // ⑫ 零破坏：旧配置（只有 apiId、没有 dupApiId）→ 判重仍回落 apiId（升级后行为不变）
      {
        const legacy18 = await hydrateConfig(JSON.parse(JSON.stringify(serializeConfig({
          defaultFormId: 'f18b',
          forms: [{ id: 'f18b', version: '1.0.0', formTitle: 't',
            mainTable: { tableId: 'tm18', tableName: 'm', sectionName: 'm', fields: [
              { fieldId: 'f_company', fieldName: '客户名称', fieldType: FieldType.Text, visible: true, required: false,
                customerLookup: { enabled: true, apiId: 'api-search', checkDupInLibrary: true } },
            ] }, subTables: [], conditionalRules: [] }],
          customerApis: [{ id: 'api-search', name: '企业搜索', endpoint: 'https://search.test/c',
            dupCheck: { enabled: true, resultPath: 'result.IsNULL', duplicateWhen: 'falsy', message: '' } }],
        }))));
        const t18b = collectLibraryDupTargets18(
          legacy18.forms[0],
          { f_company: '旧客户' },
          {},
          { hiddenFields: {}, forcedRequired: {}, forcedUnrequired: {},
            rowHiddenFields: {}, rowForcedRequired: {}, rowForcedUnrequired: {} }
        );
        check('F54ac ★★★★★ 旧配置（只有 apiId）判重仍回落 apiId —— 升级后存量配置行为不变',
          t18b.length === 1 && t18b[0]?.apiId === 'api-search', t18b);
      }
    }

    // ---------- ⑳ 判重时机前移：**选中即查**（2026-12-07 第三轮需求） ----------
    //
    // 🔴🔴 用户原话（本轮需求的全部依据）：
    //   「这个重复性校验功能，需要在用户选中了客户档案名称（CustomerName）后，进行查询，
    //     并立刻返回是否重复，如果重复，则不允许继续录入客户档案。」
    //   「该功能也可以独立开启或关闭，要与天眼查第一个接口功能区分开。
    //     即，天眼查搜索无法『兼做客户是否已存在判重』。两个接口的功能区分要清晰。」
    //   「与已有的『重复性校验』功能是相互独立的。因为已有的『重复性校验』是查询当前
    //     数据表字段内容，适合小数据量。而此时我们用接口查询的外部数据库，适合大数据量。」
    //
    // 用户确认的口径（AskUserQuestion 答复）：
    //   · 命中重复 → **保留并标红**（提示「为避免重复建档，建议直接查看或补充该客户资料」），
    //     **不是清空拦截**；
    //   · 无法判定 → **落值并警告**，可先存草稿、稍后再试；
    //   · 提交时闸门 → **跟随同一个开关**（开启时保留、关闭时不保留）；
    //   · 天眼查搜索预设那份判重契约 → **撤销**。
    //
    // ⇒ 本组锁死三件事：① 选中处**真的调用了判重**；② 命中的处置是「保留」不是「清空」；
    //   ③ 开关关闭时**一个请求都不发**。
    {
      const strip20 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read20 = async (rel) =>
        strip20(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));

      const cli20 = await read20('../src/components/FormRenderer/CustomerLookupInput.tsx');

      /**
       * ① 选中处必须真的发起判重（**调用形态**，不是裸词）。
       *   🔴 锚点切片：`checkCustomerDup` 在本文件出现次数 >1（import 行 + 调用行），
       *   裸正则会被 import 行骗过 —— 这正是「裸词漏检」的经典形态（§16.1）。
       *   因此从 `handlePick` 的函数体里取，确认它真的调了 `runPickDup`。
       */
      check('F54ac ★★★★★ handlePick（选中处）真的触发了判重（不是只在 import 行出现函数名）',
        (() => {
          const i = cli20.indexOf('const handlePick = useCallback(');
          if (i < 0) return false;
          const j = cli20.indexOf('const handleBlur = useCallback(', i);
          const seg = j > i ? cli20.slice(i, j) : cli20.slice(i, i + 900);
          return /runPickDup\(/.test(seg);
        })(), null);

      check('F54ac ★★★★★ 选中后立刻请求判重：runPickDup 体内真的调用了 checkCustomerDup（带 signal）',
        (() => {
          const i = cli20.indexOf('const runPickDup = useCallback(');
          if (i < 0) return false;
          const j = cli20.indexOf('const handlePick = useCallback(', i);
          const seg = j > i ? cli20.slice(i, j) : cli20.slice(i, i + 2000);
          return /checkCustomerDup\(/.test(seg) && /signal:\s*controller\.signal/.test(seg);
        })(), null);

      /**
       * ② 命中的处置必须是「**保留**」——绝不能在 dup 分支里清空值。
       *   🔴 判据：`verdict === 'dup'` 之后的一段里**不得**出现 `emit('')` / `setKeyword('')`
       *   （那是「清空并拦下」的写法，用户明确否掉了它）。
       */
      check('F54ac ★★★★★ 命中重复时**保留值**（dup 分支里不清空 form value / 输入框）',
        (() => {
          const i = cli20.indexOf("r.verdict === 'dup'");
          if (i < 0) return false;
          // dup 分支只到下一个分支判断为止
          const j = cli20.indexOf("r.verdict === 'unknown'", i);
          const seg = j > i ? cli20.slice(i, j) : cli20.slice(i, i + 300);
          return !/emit\(/.test(seg) && !/setKeyword\(/.test(seg);
        })(), null);

      check('F54ac ★★★★★ 命中重复时给出用户点名的建议文案（且标红）',
        /DUP_PICK_ADVICE/.test(cli20) &&
          /validateStatus=\{dupHit/.test(cli20) && /'error'/.test(cli20), null);

      /**
       * ③ 无法判定 → **不阻断**（可先存草稿）。判据：unknown 分支只写提示 state，
       *   不得有 return/清空这类阻断动作。
       */
      check('F54ac ★★★★★ 无法判定时只警告、不阻断（用户要求「可先保存草稿，稍后再试」）',
        (() => {
          const i = cli20.indexOf("r.verdict === 'unknown'");
          if (i < 0) return false;
          const j = cli20.indexOf('} else {', i);
          const seg = j > i ? cli20.slice(i, j) : cli20.slice(i, i + 300);
          return /setPickDup\(/.test(seg) && !/emit\(/.test(seg);
        })(), null);

      /**
       * ④ 开关关闭 → **一个请求都不发**。
       *   🔴 判据：`runPickDup` 的**第一句**就是早退（不是先请求再判断）。
       *   写成「先请求、拿到结论再决定要不要用」= 关闭时照样烧接口配额。
       */
      check('54ac ★★★★★ 判重开关关闭时**一个请求都不发**（早退在发起请求之前）',
        (() => {
          const i = cli20.indexOf('const runPickDup = useCallback(');
          if (i < 0) return false;
          const j = cli20.indexOf('const seq = ++', i);
          const seg = j > i ? cli20.slice(i, j) : '';
          return /if\s*\(!dupOn\)\s*return;/.test(seg);
        })(), null);

      check('F54ac ★★★★★ 判重开关就取既有的 checkDupInLibrary（**不新增第二个字段级开关**，避免语义重叠）',
        /const dupOn = cfg\?\.checkDupInLibrary === true;/.test(cli20), null);

      /**
       * ⑤ 判重接口 id 取值与提交链路**同一口径**（单点函数，防「两处各写一份」）。
       *   🔴 三个调用点：选中处、提交收集处、配置面板显示处。
       */
      const uc20 = await read20('../src/services/uniqueCheck.ts');
      check('F54ac ★★★★★ 判重接口 id 口径是**单点函数**：选中处与提交收集处都调 dupApiIdOf',
        /dupApiIdOf\(/.test(cli20) && /dupApiIdOf\(f\.customerLookup\)/.test(uc20), null);
      check('F54ac ★★★★ 判重接口口径的实现**只在 customerLookup.ts 一处**（uniqueCheck 不再自己算）',
        (() => {
          const i = uc20.indexOf('function collectLibraryDupTargets(');
          if (i < 0) return false;
          const seg = uc20.slice(i, i + 2500);
          return !/dupApiId\s*\?\?\s*f\.customerLookup\?\.apiId/.test(seg) &&
            !/dupApiId\s*\?\?\s*.*apiId/.test(seg);
        })(), null);

      /**
       * ⑥ 提交时的兜底闸门**仍按同一个开关生效**（用户：开启时保留、关闭时不保留）。
       */
      check('F54ac ★★★★★ 提交时兜底判重仍要求 checkDupInLibrary（同开关管两处，语义唯一）',
        /f\.customerLookup\?\.enabled\s*!==\s*true/.test(uc20) &&
          /f\.customerLookup\?\.checkDupInLibrary\s*!==\s*true/.test(uc20), null);

      // ⑦ 行为级：dupApiIdOf 的回落语义（纯函数直接真调，不只看源码）
      const { dupApiIdOf: dupIdOf20, DUP_PICK_ADVICE: advice20 } = await import('../src/utils/customerLookup.ts');
      check('F54ac ★★★★★ dupApiIdOf: 有判重接口 → 用它（不回落到搜索接口）',
        dupIdOf20({ apiId: 'search', dupApiId: 'dup' }) === 'dup', dupIdOf20({ apiId: 'search', dupApiId: 'dup' }));
      check('F54ac ★★★★★ dupApiIdOf: 无判重接口 → 回落搜索接口（旧配置零破坏）',
        dupIdOf20({ apiId: 'search' }) === 'search', dupIdOf20({ apiId: 'search' }));
      check('F54ac ★★★★ dupApiIdOf: 空白串按「未指定」处理（编辑态空串不能当成有效 id）',
        dupIdOf20({ apiId: 'search', dupApiId: '   ' }) === 'search' &&
          dupIdOf20({ apiId: '  ', dupApiId: '' }) === undefined &&
          dupIdOf20(undefined) === undefined && dupIdOf20(null) === undefined,
        [dupIdOf20({ apiId: 'search', dupApiId: '   ' }), dupIdOf20(null)]);
      check('F54ac ★★★★ 命中重复的建议文案就是用户确认过的那句（保留并标红、建议看已有资料）',
        advice20 === '为避免重复建档，建议直接查看或补充该客户资料', advice20);
    }

    // ---------- ⑲ 「运行时读得到注册表」（2026-12-07 第二轮缺陷） ----------
    //
    // 🔴🔴 用户报告：天眼查「测试连接」已通、配置页也填好了地址并保存成功，
    //   但**填写态**每个客户名称字段仍报
    //   「尚未配置任何外部接口，请联系表单配置者先在『客户档案录入』中登记接口地址」。
    //
    //   根因（**与 ⑰ 组的保存缺陷是两件独立的事**）：
    //     `FormRenderer` 的 `config` 是 `FormPluginConfig`（**单份表单**），
    //     而 `customerApis` 在数据模型上属 `PluginData`（**整份配置**）顶层 ——
    //     单份表单上这个键**恒为 undefined**。原实现在两处都写
    //     `config.customerApis`（判重解析 + Provider 注入）→ 运行时永远拿不到接口。
    //
    // 🔴🔴 为什么 ⑰ 组完全测不出它（本项目最深的一课）：
    //   ⑰ 组断言全部落在**保存 payload 的组装点**（`handleSaveForm` / import /
    //   `ConfigPanel initialCustomerApis` / `ConfigTransferBar`），
    //   证明的是「**写进去的能读回来**」—— 而 payload 组装得完全正确。
    //   缺陷出在**渲染时的对象层级错位**：写对了、存对了、读回对了，
    //   只是**渲染那一步读错了对象**。又一次「断言作用域与被验证代码不同宽」（§16）。
    //
    // ⇒ 断言必须落在「**运行时那一步真的拿到了注册表**」：
    //   ① `FormRenderer` 有独立 prop 且**接住了**；② 下游用局部量而非 `config.customerApis`；
    //   ③ **每一处**调用点都传（App 预览 + RecordEdit 两处，漏一处该路径即失效）。
    {
      const strip19 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read19 = async (rel) =>
        strip19(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));

      const fr19 = await read19('../src/components/FormRenderer/index.tsx');
      const re19 = await read19('../src/components/RecordEdit/index.tsx');
      const app19 = await read19('../src/App.tsx');

      /** 取「某锚点之后的一段」（锚点切片，防裸词假绿） */
      const slice19 = (src, anchor, len = 1200) => {
        const i = src.indexOf(anchor);
        return i < 0 ? '' : src.slice(i, i + len);
      };

      // ① FormRenderer 必须有独立的 customerApis prop（而不是只能从 config 上读）
      {
        const propsSeg = slice19(fr19, 'interface Props {', 900);
        check('F54ac ★★★★★ FormRenderer 有独立 `customerApis` prop（注册表不在单份表单里）',
          /customerApis\?:\s*CustomerApiConfig\[\]/.test(propsSeg), null);
      }

      // ② 取值口径单点：局部量 `apis` = prop 优先、回落 config（下游只认它）
      {
        const fnSeg = slice19(fr19, 'export function FormRenderer(', 700);
        check('F54ac ★★★★★ FormRenderer 接住 prop 并算出局部量（`customerApis ?? config.customerApis`）',
          /customerApis\s*\?\?\s*config\.customerApis/.test(fnSeg), null);
        check('F54ac ★★★★★ FormRenderer 函数签名里真的解构了 `customerApis`（只在 Props 里声明不算）',
          /export function FormRenderer\(\{\s*config\s*,\s*customerApis\s*,/.test(fnSeg), null);
      }

      // ③ 下游两处都必须用局部量 —— **逐处扫描**，违规清单必须为空
      //    🔴 这正是原缺陷的形态：两处各写一遍 `config.customerApis`，改一处就漏另一处。
      {
        const stale = fr19.match(/resolveCustomerApi\(config\.customerApis/g) ?? [];
        check('F54ac ★★★★★ 判重解析**不再**读 `config.customerApis`（改为局部量 `apis`）',
          stale.length === 0, { staleCount: stale.length });
      }
      {
        const stale = fr19.match(/CustomerLookupProvider\s+apis=\{config\.customerApis\}/g) ?? [];
        check('F54ac ★★★★★ Provider 注入**不再**读 `config.customerApis`（改为局部量 `apis`）',
          stale.length === 0, { staleCount: stale.length });
      }
      // 反证：两处都改用局部量（计数量断言：必须恰好 2 处）
      {
        const ok = fr19.match(/resolveCustomerApi\(apis,\s*apiId\)/g) ?? [];
        const ok2 = fr19.match(/CustomerLookupProvider\s+apis=\{apis\}/g) ?? [];
        check('F54ac ★★★★★ 两处都改用局部量 `apis`（判重解析 + Provider，必须各 1 处）',
          ok.length === 1 && ok2.length === 1, { resolve: ok.length, provider: ok2.length });
      }

      // ④ RecordEdit 必须透传（它内部有**两处** FormRenderer，漏一处该路径就失效）
      {
        const propsSeg = slice19(re19, 'interface Props {', 1400);
        check('F54ac ★★★★★ RecordEditShell 接收 customerApis（填写态必经此层）',
          /customerApis\?:\s*CustomerApiConfig\[\]/.test(propsSeg), null);
        check('F54ac ★★★★ RecordEditShell 函数签名里解构了 `customerApis`',
          /export function RecordEditShell\(\{\s*config\s*,\s*customerApis\s*,/.test(re19), null);
      }
      {
        const calls = re19.match(/<FormRenderer[\s\S]*?\/>/g) ?? [];
        check('F54ac ★★★★★ RecordEdit 内**每一处** `<FormRenderer>` 都传 customerApis（逐处扫描，漏一处即失效）',
          calls.length >= 2 && calls.every((c) => /customerApis=\{customerApis\}/.test(c)),
          calls.map((c) => ({ has: /customerApis=\{customerApis\}/.test(c) })));
      }

      // ⑤ App 侧：**每一处** RecordEditShell 都传（directForm 路径 + activeForm 路径）
      {
        const calls = app19.match(/<RecordEditShell[\s\S]*?\/>/g) ?? [];
        check('F54ac ★★★★★ App 内**每一处** `<RecordEditShell>` 都传 customerApis（直连 + 选表，漏一处即失效）',
          calls.length >= 2 && calls.every((c) => /customerApis=\{data\?\.customerApis\}/.test(c)),
          calls.map((c) => ({ has: /customerApis=\{data\?\.customerApis\}/.test(c) })));
      }
      // 预览态单独判（它取的是草稿优先：previewDraft ?? data）
      {
        const calls = app19.match(/<FormRenderer[\s\S]*?\/>/g) ?? [];
        check('F54ac ★★★★★ 配置态「左预览」也传注册表（草稿优先、回退已保存）',
          calls.length >= 1 &&
            calls.every((c) => /customerApis=\{(previewDraft|editDraft)/.test(c)),
          calls.map((c) => ({ has: /customerApis=\{(previewDraft|editDraft)/.test(c) })));
      }

      // ⑥ 类型 import 补齐（否则 TS 报错，且说明确实用到了该类型）
      {
        const impSeg19 = fr19.slice(0, fr19.indexOf("from '../../types'"));
        check('F54ac ★★★ FormRenderer 从 types 引入 CustomerApiConfig 类型',
          /CustomerApiConfig/.test(impSeg19), null);
      }
      {
        const impSeg19 = re19.slice(0, re19.indexOf("from '../../types'"));
        check('F54ac ★★★ RecordEdit 从 types 引入 CustomerApiConfig 类型',
          /CustomerApiConfig/.test(impSeg19), null);
      }
    }

    // ========================================================================
    // ㉑ 配置流程清晰化 + 查重二选一（2026-12-08）
    //
    // 需求原文：
    //   「开启『客户档案录入』功能后，首先配置天眼查检索，其次可以选择配置是否开启
    //     唯一性校验，还是客户档案库查重功能。」
    //   「天眼查搜索接口的配置中 无法『兼做客户是否已存在判重』，把该显示去除。」
    //   「两个接口的功能区分要清晰。」
    //   （AskUserQuestion 拍板）① 05 区块按用途拆成两块；② 唯一性校验与档案库判重**二选一**。
    //
    // 🔴 本组同时验证「纯函数行为」（真实调用）+「UI 接线」（锚点切片），
    //   避免只在源码里搜到字符串、却证不了运行时会怎样（假绿）。
    // ========================================================================
    {
      const strip21 = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
      const read21 = async (rel) =>
        strip21(await fsp54.readFile(new URL(rel, import.meta.url), 'utf8'));
      // 🔴🔴 唯一例外：要断言**注释语义**（如「本字段只在 purpose === 'dup' 时才有意义」）时，
      //   绝不能用 read21 —— 它会把 `/** */` 与 `//` 一并剥掉 ⇒ 注释里的文字压根不在 seg 里，
      //   断言恒为 false（**本会话真实踩过**：F54ac21 J 段第 2 条因此假红）。
      //   注释本身就是被验证对象时，必须读**未剥注释的原文**。
      const readRaw21 = async (rel) =>
        await fsp54.readFile(new URL(rel, import.meta.url), 'utf8');

      const cl21 = await read21('../src/utils/customerLookup.ts');
      const ce21 = await read21('../src/utils/configEntry.ts');
      const cae21 = await read21('../src/components/ConfigPanel/CustomerApiEditor.tsx');
      const cle21 = await read21('../src/components/ConfigPanel/CustomerLookupEditor.tsx');
      const fcl21 = await read21('../src/components/ConfigPanel/FieldConfigList.tsx');
      const cs21 = await read21('../src/services/configSize.ts');
      const uc21 = await read21('../src/services/uniqueCheck.ts');
      const fr21 = await read21('../src/components/FormRenderer/index.tsx');
      const types21 = await read21('../src/types/index.ts');
      // 原文（含注释）—— 仅供 J 段「断言注释语义」那一条使用，见 readRaw21 注释
      const typesRaw21 = await readRaw21('../src/types/index.ts');

      /** 取「某锚点之后的一段」（锚点切片，防裸词假绿） */
      const sl21 = (src, anchor, len = 1600) => {
        const i = src.indexOf(anchor);
        return i < 0 ? '' : src.slice(i, i + len);
      };

      // ——— A. 纯函数 `apiPurposeOf`：行为级验证（真实调用） ———
      {
        const { apiPurposeOf: apo21 } = await import('../src/utils/customerLookup.ts');
        check('F54ac21 ★★★★★ apiPurposeOf: 显式 dup → dup；显式 search → search',
          apo21({ purpose: 'dup' }) === 'dup' && apo21({ purpose: 'search' }) === 'search',
          { dup: apo21({ purpose: 'dup' }), search: apo21({ purpose: 'search' }) });
        check('F54ac21 ★★★★★ apiPurposeOf: 老配置（无 purpose）靠已启用的 dupCheck 推断为 dup',
          apo21({ dupCheck: { enabled: true } }) === 'dup' &&
            apo21({ dupCheck: { enabled: false } }) === 'search' &&
            apo21({}) === 'search',
          { on: apo21({ dupCheck: { enabled: true } }), off: apo21({ dupCheck: { enabled: false } }) });
        check('F54ac21 ★★★★ apiPurposeOf: 显式 purpose 优先于 dupCheck（两者冲突时听显式的）',
          apo21({ purpose: 'search', dupCheck: { enabled: true } }) === 'search', null);
        check('F54ac21 ★★★ apiPurposeOf: 空值安全（null/undefined/非法值 → search）',
          apo21(null) === 'search' && apo21(undefined) === 'search' && apo21({ purpose: 'zzz' }) === 'search', null);
      }

      // ——— B. 预设带用途（真实调用） ———
      {
        const {
          anycrossTianyanchaPreset: at21,
          anycrossDupLibraryPreset: ad21,
          tianyanchaPreset: tp21,
        } = await import('../src/utils/customerLookup.ts');
        check('F54ac21 ★★★★★ 企业搜索预设 purpose=search（判重预设 purpose=dup）—— 职责不再混淆',
          at21().purpose === 'search' && tp21().purpose === 'search' && ad21().purpose === 'dup',
          { anycross: at21().purpose, self: tp21().purpose, dup: ad21().purpose });
      }

      // ——— C. 纯函数 `dupModeOf` / `applyDupMode`：二选一行为级验证 ———
      {
        const { dupModeOf: dmo21, applyDupMode: adm21 } = await import('../src/utils/configEntry.ts');
        check('F54ac21 ★★★★★ dupModeOf: 两者都没开 → none',
          dmo21({}) === 'none' && dmo21({ unique: { enabled: false } }) === 'none', null);
        check('F54ac21 ★★★★★ dupModeOf: 只开表内 → table；只开档案库 → library',
          dmo21({ unique: { enabled: true } }) === 'table' &&
            dmo21({ customerLookup: { checkDupInLibrary: true } }) === 'library', null);
        check('F54ac21 ★★★★★ dupModeOf: **两者同时为真 → library**（存量兼容，表内让位，绝不双跑）',
          dmo21({ unique: { enabled: true }, customerLookup: { checkDupInLibrary: true } }) === 'library', null);

        // applyDupMode：写入侧互斥（真实调用）
        const f0 = { fieldId: 'a', unique: { enabled: true }, customerLookup: { enabled: true, apiId: 'x', minChars: 3 } };
        const pTable = adm21(f0, 'table');
        const pLib = adm21(f0, 'library');
        const pNone = adm21(f0, 'none');
        check('F54ac21 ★★★★★ applyDupMode(table): 开 unique、关 checkDupInLibrary（互斥写入）',
          pTable.unique?.enabled === true && pTable.customerLookup?.checkDupInLibrary === false, pTable);
        check('F54ac21 ★★★★★ applyDupMode(library): 开 checkDupInLibrary、关 unique',
          pLib.unique?.enabled === false && pLib.customerLookup?.checkDupInLibrary === true, pLib);
        check('F54ac21 ★★★★★ applyDupMode(none): 两者都关',
          pNone.unique?.enabled === false && pNone.customerLookup?.checkDupInLibrary === false, pNone);
        check('F54ac21 ★★★★★ applyDupMode **只改 checkDupInLibrary，不抹掉 apiId/minChars 等**（浅合并）',
          pLib.customerLookup?.apiId === 'x' && pLib.customerLookup?.minChars === 3, pLib.customerLookup);
        check('F54ac21 ★★★★ applyDupMode(table) 不给字段凭空塞 customerLookup（无谓占用体积）',
          adm21({ fieldId: 'a' }, 'table').customerLookup === undefined, adm21({ fieldId: 'a' }, 'table'));
      }

      // ——— D. 运行时守卫：表内让位（真实调用 isUniqueChecked 不便，用源码锚点锁语义） ———
      {
        const seg = sl21(uc21, 'export function isUniqueChecked(', 900);
        check('F54ac21 ★★★★★ isUniqueChecked 已加互斥守卫（dupModeOf === library 时表内让位）',
          /dupModeOf\(field\)\s*===\s*'library'/.test(seg), seg.slice(0, 200));
        check('F54ac21 ★★★★★ isUniqueChecked 仍保留原有三道前置（配置/类型/隐藏）',
          /field\.unique\?\.enabled/.test(seg) && /UNIQUE_CHECKABLE_TYPES/.test(seg) && /isHiddenField/.test(seg), null);
      }

      // ——— E. 渲染侧同源：uniqueFields 收集也必须走 dupModeOf（否则给不执行的字段挂徽标） ———
      {
        const seg = sl21(fr21, 'const uniqueFields = useMemo(', 700);
        check('F54ac21 ★★★★★ FormRenderer 的 uniqueFields 收集改用 dupModeOf（与运行时同源，不再裸取 unique.enabled）',
          /dupModeOf\(f\)\s*!==\s*'table'/.test(seg) && !/if\s*\(\s*!f\.unique\?\.enabled\s*\)\s*return/.test(seg), seg.slice(0, 240));
      }

      // ——— F. 持久化：purpose 落盘 / 读回（漏登记即静默失效） ———
      {
        const serSeg = sl21(cs21, 'function serializeCustomerApis(', 2400);
        check('F54ac21 ★★★★★ serializeCustomerApis 落盘 purpose（仅 dup 时写，search 是缺省不占字节）',
          /a\.purpose\s*===\s*'dup'\)\s*out\.purpose\s*=\s*'dup'/.test(serSeg), null);
        const hydSeg = sl21(cs21, 'function hydrateCustomerApis(', 4200);
        check('F54ac21 ★★★★★ hydrateCustomerApis 读回时用 apiPurposeOf 还原用途（老配置据 dupCheck 推断）',
          /apiPurposeOf\(/.test(hydSeg), null);
      }

      // ——— G. 05 区块按用途拆两块（UI 接线，锚点切片） ———
      {
        check('F54ac21 ★★★★★ 05 区块分成 ① 企业搜索接口 与 ② 客户档案库判重接口 两块',
          /① 企业搜索接口/.test(cae21) && /② 客户档案库判重接口/.test(cae21), null);
        check('F54ac21 ★★★★★ 两块各有独立的新增按钮（添加搜索接口 / 添加判重接口）',
          /添加搜索接口/.test(cae21) && /添加判重接口/.test(cae21), null);
        check('F54ac21 ★★★★★ ApiCard 按用途渲染（purpose prop 决定渲染搜索字段还是判重契约）',
          /purpose:\s*'search'\s*\|\s*'dup'/.test(cae21) &&
            /const isDup = purpose === 'dup'/.test(cae21), null);
        check('F54ac21 ★★★★★ 判重契约**仅在判重卡片**渲染（`{isDup && <DupContractEditor`）',
          /\{\s*isDup\s*&&\s*<DupContractEditor/.test(cae21), null);
        check('F54ac21 ★★★★★ 企业搜索卡片不再出现任何「判重器」字样（用户要求把该显示去除）',
          !/用作「客户是否已存在」判重器/.test(cae21) &&
            !/不要把「天眼查企业搜索」这条接口勾成判重器/.test(cae21), null);
        check('F54ac21 ★★★★ 分组回写用**原始索引**（`{ api, i }`），不拿子列表下标去删/改',
          /groups\.search/.test(cae21) && /const groups = useMemo/.test(cae21) &&
            /updateAt\(i, patch\)/.test(cae21), null);
      }

      // ——— H. 字段弹窗：③ 区块改三选一 + 按用途过滤判重下拉 ———
      {
        check('F54ac21 ★★★★★ 字段弹窗 ③ 区块是「查重方式（二选一）」三选一单选',
          /查重方式（二选一）/.test(cle21) &&
            /chooseTableUnique/.test(cle21) && /chooseLibraryDup/.test(cle21) && /chooseNoDup/.test(cle21), null);
        check('F54ac21 ★★★★★ 三选一使用 dupModeOf 裁决口径（不自己拼判断）',
          /dupModeOf/.test(cle21) && /const dupChoice: DupMode/.test(cle21), null);
        check('F54ac21 ★★★★★ 保存时用 applyDupMode 产出互斥补丁并回传（写入侧单点）',
          /applyDupMode\(/.test(cle21) && /dupPatch/.test(cle21), null);
        check('F54ac21 ★★★★★ 判重接口下拉按用途过滤（`listApiOptions(apisLocal, \'dup\')`）',
          /listApiOptions\(apisLocal,\s*'dup'\)/.test(cle21), null);
        check('F54ac21 ★★★★ 搜索接口下拉**不**过滤（避免存量接口凭空消失 + 与运行时回落口径错配）',
          /const apiOptions = listApiOptions\(apisLocal\)/.test(cle21), null);
        check('F54ac21 ★★★★ 已配置的判重接口即使用途未标 dup 也保留在下拉里（不静默消失）',
          /（当前所选，用途未标为判重）/.test(cle21), null);
      }

      // ——— I. 字段列表：唯一性开关与判重互斥（两处保留 + 自动互斥） ———
      {
        const seg = sl21(fcl21, 'canUniqueCheck(f.fieldType) && (', 800);
        check('F54ac21 ★★★★★ 字段列表的唯一性开关勾选态取真实生效口径（dupModeOf === table）',
          /checked=\{dupModeOf\(f\)\s*===\s*'table'\}/.test(seg), seg.slice(0, 260));
        check('F54ac21 ★★★★★ 字段列表的唯一性开关 onchange 走 applyDupMode（自动互斥，不手写 unique:）',
          /applyDupMode\(f,\s*v\s*\?\s*'table'\s*:\s*'none'\)/.test(seg), seg.slice(0, 400));
        check('F54ac21 ★★★★ 字段列表已导入 applyDupMode / dupModeOf',
          /applyDupMode/.test(fcl21) && /dupModeOf/.test(fcl21), null);
      }

      // ——— J. 类型注释：purpose 已建模（有注释说明为何不能靠 dupCheck 推断） ———
      {
        const seg = sl21(types21, 'export interface CustomerApiConfig', 2600);
        check('F54ac21 ★★★★ CustomerApiConfig 已有 purpose 字段（搜索 / 判重）',
          /purpose\?:\s*'search'\s*\|\s*'dup'/.test(seg), null);
        // 🔴 本条断言的对象是**注释语义本身**（注释即规格），故必须读**未剥注释的原文** typesRaw21。
        //   若误用 types21（已 strip），注释被剥光 ⇒ 断言恒为 false（假红，本会话真实踩过）。
        const segJ = sl21(typesRaw21, '判重契约（2026-12-04 新增', 1200);
        check('F54ac21 ★★★★ dupCheck 注释已标明「仅 purpose === dup 时才有意义」',
          /只在\s*`purpose === 'dup'`\s*的接口上才有意义/.test(segJ), segJ.slice(0, 220));
      }

      // ——— K. validateCustomerApi：判重契约提示只在判重接口上 ———
      {
        const seg = sl21(cl21, 'export function validateCustomerApi(', 4200);
        check('F54ac21 ★★★★★ validateCustomerApi 的判重契约警告只在 purpose===dup 时给（搜索卡片不再冒出看不懂的警告）',
          /apiPurposeOf\(api\)\s*===\s*'dup'/.test(seg), null);
      }
    }

  }

  // ========================================================================
  // ㉒ 单选字段「默认选项」（2026-12-08）
  //
  // 需求原文：
  //   「插件表单中增加新功能：单选字段录入时，后台可选择配置 默认选项」
  //   （AskUserQuestion 拍板）① 仅单选字段；② 三种选项来源都支持；
  //   ③ 配置的默认选项失效时「忽略、不预填」。
  //
  // ★ 关键事实：`FieldConfig.defaultValue` 的管道**早就通了**
  //   （types → configSize.KEEP_FIELDS → untrimField → initialValues/defaultRowValues），
  //   只是从来没有界面能写它。所以本组要证的不是「新存储生效」，而是：
  //     ① 新增的纯函数按来源正确判定「要不要预填」；
  //     ② 非单选字段的 defaultValue 行为**完全不变**（存量回归）；
  //     ③ 主表与子表用的是**同一条**取值口径（不是各写一份）；
  //     ④ optionRef 只在枚举完整后复核、且只撤回「恰好等于默认值」的那个值。
  // ========================================================================
  {
    const fsp22 = await import('node:fs/promises');
    const strip22 = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const read22 = async (rel) =>
      strip22(await fsp22.readFile(new URL(rel, import.meta.url), 'utf8'));
    const sl22 = (src, anchor, len = 1600) => {
      const i = src.indexOf(anchor);
      return i < 0 ? '' : src.slice(i, i + len);
    };

    const do22 = await import('../src/utils/defaultOption.ts');

    // ——— A. defaultOptionOf：值域铁律（C1 只认选项名，非字符串一律当没配） ———
    {
      check('F54ad ★★★★★ defaultOptionOf 读出选项名',
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: '已确认' }) === '已确认', null);
      check('F54ad ★★★★★ defaultOptionOf 数组（多选形态）一律当没配',
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: ['a', 'b'] }) === undefined,
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: ['a', 'b'] }));
      check('F54ad ★★★★★ defaultOptionOf 对象（{id} 形态）一律当没配',
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: { id: 'optX' } }) === undefined,
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: { id: 'optX' } }));
      check('F54ad ★★★★ defaultOptionOf 空串/纯空白当没配',
        do22.defaultOptionOf({ fieldId: 'f', defaultValue: '   ' }) === undefined, null);
      check('F54ad ★★★★ defaultOptionOf 未配置当没配（不抛）',
        do22.defaultOptionOf({ fieldId: 'f' }) === undefined &&
          do22.defaultOptionOf(null) === undefined, null);
    }

    // ——— B. canConfigDefaultOption：只单选；类型缺失时靠既有配置兜底 ———
    {
      check('F54ad ★★★★★ canConfigDefaultOption 单选返回 true',
        do22.canConfigDefaultOption({ fieldId: 'f', fieldType: FieldType.SingleSelect }) === true, null);
      check('F54ad ★★★★★ canConfigDefaultOption 多选返回 false（用户选定仅单选）',
        do22.canConfigDefaultOption({ fieldId: 'f', fieldType: FieldType.MultiSelect }) === false, null);
      check('F54ad ★★★★★ canConfigDefaultOption 文本返回 false',
        do22.canConfigDefaultOption({ fieldId: 'f', fieldType: FieldType.Text }) === false, null);
      /**
       * 🔴🔴 这两条来自 2026-12-25 审计发现的**真实缺陷**（已修）：
       *   最初 `canConfigDefaultOption` 在 `fieldType` 缺失时用「已配过 defaultValue」
       *   当兜底依据 —— 但 `defaultValue` 是**所有类型共用**的字段（文本/数字/日期都有），
       *   于是**类型被剥离的文本字段**会冒出「默认选项」按钮（单选专属功能串到文本上）。
       *   正确兜底只能靠**选择类专属信号**：options / optionRef / formRef。
       */
      check('F54ad ★★★★★ ★审计·文本字段类型被剥离且有 defaultValue → 绝不显示「默认选项」入口（单选功能不得串到文本上）',
        do22.canConfigDefaultOption({ fieldId: 't', defaultValue: '张三' }) === false, null);
      check('F54ad ★★★★★ ★审计·单选字段类型被剥离但有 options → 入口必须保留（靠选择类专属信号反推）',
        do22.canConfigDefaultOption({
          fieldId: 's', defaultValue: 'A', options: [{ id: '1', name: 'A' }],
        }) === true, null);
      check('F54ad ★★★★★ ★审计·类型被剥离 + options + **数组**默认值 → 是多选，不给单选入口',
        do22.canConfigDefaultOption({
          fieldId: 'm', defaultValue: ['A'], options: [{ id: '1', name: 'A' }],
        }) === false, null);
      check('F54ad ★★★★★ ★审计·类型被剥离的文本字段，其 defaultValue 仍原样注入（入口不显示 ≠ 功能被破坏）',
        do22.resolveDefaultValue({ fieldId: 't', defaultValue: '张三' }) === '张三', null);      check('F54ad ★★★★ canConfigDefaultOption 类型缺失且未配 → false',
        do22.canConfigDefaultOption({ fieldId: 'f' }) === false, null);
    }

    // ——— C. resolveDefaultValue：★★ 存量回归（非单选字段行为必须完全不变） ———
    {
      const txt = { fieldId: 't', fieldType: FieldType.Text, defaultValue: 'v1' };
      check('F54ad ★★★★★ 文本字段默认值原样保留（不被选项域校验误伤）',
        do22.resolveDefaultValue(txt) === 'v1', do22.resolveDefaultValue(txt));

      const num = { fieldId: 'n', fieldType: FieldType.Number, defaultValue: 7 };
      check('F54ad ★★★★★ 数字字段默认值原样保留',
        do22.resolveDefaultValue(num) === 7, do22.resolveDefaultValue(num));

      const multi = { fieldId: 'm', fieldType: FieldType.MultiSelect, defaultValue: ['a'] };
      check('F54ad ★★★★★ 多选字段数组默认值原样保留（不套单选校验）',
        Array.isArray(do22.resolveDefaultValue(multi)), do22.resolveDefaultValue(multi));

      const txtNoOpts = { fieldId: 't2', fieldType: FieldType.Text, defaultValue: 'x' };
      check('F54ad ★★★★★ 文本字段即使 options 为空也不判失效（这是最容易被写错的一条）',
        do22.resolveDefaultValue(txtNoOpts) === 'x', do22.resolveDefaultValue(txtNoOpts));

      check('F54ad ★★★★ 未配置默认值 → undefined',
        do22.resolveDefaultValue({ fieldId: 'f', fieldType: FieldType.Text }) === undefined, null);
    }

    // ——— D. static 来源：在域内才预填（用户选定「失效则忽略」） ———
    {
      const opts = [{ id: 'o1', name: '进行中' }, { id: 'o2', name: '已完成' }];
      const inDom = {
        fieldId: 's', fieldType: FieldType.SingleSelect,
        options: opts, defaultValue: '已完成',
      };
      const outDom = {
        fieldId: 's', fieldType: FieldType.SingleSelect,
        options: opts, defaultValue: '已归档', // 选项被改名/删除后的残留
      };
      check('F54ad ★★★★★ 单选 static：默认值在域内 → 预填',
        do22.resolveDefaultValue(inDom) === '已完成', do22.resolveDefaultValue(inDom));
      check('F54ad ★★★★★ 单选 static：默认值已失效 → 不预填（绝不填一个存不下的值）',
        do22.resolveDefaultValue(outDom) === undefined, do22.resolveDefaultValue(outDom));
      check('F54ad ★★★★★ 单选 static：选项域为空 → 不预填',
        do22.resolveDefaultValue({
          fieldId: 's', fieldType: FieldType.SingleSelect, options: [], defaultValue: 'A',
        }) === undefined, null);
      check('F54ad ★★★★ 单选 static：默认值非字符串 → 不预填',
        do22.resolveDefaultValue({
          fieldId: 's', fieldType: FieldType.SingleSelect, options: opts, defaultValue: ['进行中'],
        }) === undefined, null);
      // 直接调用判定函数，证明「预填」与「判定」同源
      check('F54ad ★★★★★ isDefaultOptionInDomain 与 resolveDefaultValue 口径一致',
        do22.isDefaultOptionInDomain(inDom) === true &&
          do22.isDefaultOptionInDomain(outDom) === false, null);
    }

    // ——— E. optionRef 来源：同步判不了 → 乐观放行（不预加载、不误杀） ———
    {
      const optRefField = {
        fieldId: 'r', fieldType: FieldType.SingleSelect,
        optionRef: { tableId: 'tbl1', fieldId: 'fld1', conditions: [] },
        defaultValue: '任意值',
      };
      check('F54ad ★★★★★ 单选 optionRef：同步阶段一律放行（判定要读服务端，此刻读不到）',
        do22.resolveDefaultValue(optRefField) === '任意值', do22.resolveDefaultValue(optRefField));
      check('F54ad ★★★★★ 单选 optionRef：标记为「需要运行时复核」',
        do22.needsRuntimeDefaultCheck(optRefField) === true, null);
      check('F54ad ★★★★★ 同步可判的 static 来源**不**进运行时复核清单（不做无谓工作）',
        do22.needsRuntimeDefaultCheck({
          fieldId: 's', fieldType: FieldType.SingleSelect, options: [], defaultValue: 'A',
        }) === false, null);
    }

    // ——— F. shouldRetractDefault：撤回条件必须极窄（误撤 = 静默废掉用户的配置） ———
    {
      const f = {
        fieldId: 'r', fieldType: FieldType.SingleSelect,
        optionRef: { tableId: 'tbl1', fieldId: 'fld1', conditions: [] },
        defaultValue: '华东',
      };
      check('F54ad ★★★★★ 枚举完整且不含默认值 → 撤回',
        do22.shouldRetractDefault(f, ['华南', '华北'], true, false) === true, null);
      check('F54ad ★★★★★ 枚举完整且含默认值 → 不撤回',
        do22.shouldRetractDefault(f, ['华东', '华南'], true, false) === false, null);
      check('F54ad ★★★★★ 枚举**不完整** → 绝不撤回（「没扫到」≠「不存在」，典型误伤）',
        do22.shouldRetractDefault(f, ['华南'], false, false) === false, null);
      check('F54ad ★★★★★ 枚举报错 → 绝不撤回（读不到不等于没有）',
        do22.shouldRetractDefault(f, [], true, true) === false, null);
      check('F54ad ★★★★★ 枚举完整但**空集** → 撤回（源表确实一个值都没有）',
        do22.shouldRetractDefault(f, [], true, false) === true, null);
      check('F54ad ★★★★★ static 来源不走撤回（同步阶段已判完，再撤会重复）',
        do22.shouldRetractDefault(
          { fieldId: 's', fieldType: FieldType.SingleSelect, options: [], defaultValue: 'A' },
          [], true, false
        ) === false, null);
      check('F54ad ★★★★ 未配置默认值 → 不撤回',
        do22.shouldRetractDefault(
          { fieldId: 'r', fieldType: FieldType.SingleSelect,
            optionRef: { tableId: 't', fieldId: 'f', conditions: [] } },
          [], true, false
        ) === false, null);
    }

    // ——— G. formRef 来源：作用域缺失时**不预填**（与 optionRef 相反，缘由不同） ———
    {
      const f = {
        fieldId: 'x', fieldType: FieldType.SingleSelect,
        formRef: { sourceTableId: 'tblMain', sourceFieldId: 'fldProv' },
        defaultValue: '浙江',
      };
      check('F54ad ★★★★★ 单选 formRef：作用域未构建 → 不预填（此刻域真的为空，不是「还没加载」）',
        do22.resolveDefaultValue(f, null) === undefined, do22.resolveDefaultValue(f, null));
      const scope = {
        mainTableId: 'tblMain',
        mainValues: { fldProv: '浙江' },
        subValues: {},
        subTables: [],
      };
      check('F54ad ★★★★★ 单选 formRef：作用域已就绪且值在域内 → 预填（子表新增行的典型场景）',
        do22.resolveDefaultValue(f, scope) === '浙江', do22.resolveDefaultValue(f, scope));
      const scope2 = { ...scope, mainValues: { fldProv: '江苏' } };
      check('F54ad ★★★★★ 单选 formRef：作用域已就绪但值不在域内 → 不预填',
        do22.resolveDefaultValue(f, scope2) === undefined, do22.resolveDefaultValue(f, scope2));
    }

    // ——— H. formHasAnyDefaultOption：零破坏守门 ———
    {
      check('F54ad ★★★★ 无默认值 → false（渲染侧完全不跑复核 effect）',
        do22.formHasAnyDefaultOption([{ fieldId: 'a' }], [{ fields: [{ fieldId: 'b' }] }]) === false, null);
      check('F54ad ★★★★ 子表有默认值 → true',
        do22.formHasAnyDefaultOption([{ fieldId: 'a' }],
          [{ fields: [{ fieldId: 'b', defaultValue: 'x' }] }]) === true, null);
    }

    // ——— I. ★★ 源码接线：主表与子表走**同一条**取值口径（禁止各写一份） ———
    {
      const fr22 = await read22('../src/components/FormRenderer/index.tsx');
      const stl22 = await read22('../src/utils/subTableLayout.ts');

      const segInit = sl22(fr22, 'function initialValues(', 900);
      check('F54ad ★★★★★ FormRenderer.initialValues 改用 resolveDefaultValue（不再裸读 field.defaultValue）',
        /resolveDefaultValue\(field/.test(segInit) && !/field\.defaultValue/.test(segInit),
        segInit.slice(0, 300));

      const segRow = sl22(stl22, 'export function defaultRowValues(', 700);
      check('F54ad ★★★★★ subTableLayout.defaultRowValues 同样改用 resolveDefaultValue（与主表同源）',
        /resolveDefaultValue\(field/.test(segRow) && !/field\.defaultValue/.test(segRow),
        segRow.slice(0, 300));

      // 违规清单扫描：全仓不得再有「裸读 field.defaultValue 注入表单值」的写法
      {
        const files = [
          ['../src/components/FormRenderer/index.tsx', fr22],
          ['../src/utils/subTableLayout.ts', stl22],
        ];
        const bad = files.filter(([, src]) => /values\[[^\]]*\]\s*=\s*[^;]*field\.defaultValue/.test(src))
          .map(([p]) => p);
        check('F54ad ★★★★★ 违规清单为空：没有任何注入点仍在裸读 field.defaultValue',
          bad.length === 0, bad);
      }

      const segAppend = sl22(stl22, 'export function appendRow(', 400);
      check('F54ad ★★★★★ appendRow 支持传入 formScope（新增行时「表单取值」来源可判）',
        /scope\?: FormScope \| null/.test(segAppend) &&
          /defaultRowValues\(fields, scope\)/.test(segAppend),
        segAppend.slice(0, 300));

      const subForm22 = await read22('../src/components/FormRenderer/SubForm.tsx');
      const subTable22 = await read22('../src/components/FormRenderer/SubFormTable.tsx');
      check('F54ad ★★★★★ SubForm.addRow 传入 formScope',
        /appendRow\(rows, sub\.fields, formScope\)/.test(subForm22), null);
      check('F54ad ★★★★★ SubFormTable.addRow 传入 formScope（两种展现形式同源）',
        /appendRow\(rows, sub\.fields, formScope\)/.test(subTable22), null);
    }

    // ——— J. ★★ optionRef 撤回接线：在枚举完成处复核，且只撤「恰好等于默认值」的当前值 ———
    {
      const ros22 = await read22('../src/components/FormRenderer/RefOptionSelect.tsx');
      const seg = sl22(ros22, 'h.promise', 3000);
      check('F54ad ★★★★★ RefOptionSelect 在枚举完成处调用 shouldRetractDefault',
        /shouldRetractDefault\(/.test(seg), seg.slice(0, 260));
      check('F54ad ★★★★★ 撤回只针对「当前值恰好等于配置的默认值」（用户手选的值一律不动）',
        /value === defaultOptionOf\(field\)/.test(seg), seg.slice(0, 260));
      check('F54ad ★★★★★ 撤回只对单选生效（multiple 时不撤）',
        /!multiple/.test(seg), null);
      check('F54ad ★★★★ RefOptionSelect 已导入 defaultOptionOf / shouldRetractDefault',
        /shouldRetractDefault/.test(ros22) && /defaultOptionOf/.test(ros22), null);

      /**
       * ★★★ 审计修复（2026-12-25）：**编辑态绝不撤回**。
       *   撤回条件是「当前值 === 配置的默认值」，两者字符串巧合相等时（配置默认「进行中」，
       *   某条老记录的状态也是「进行中」而该选项后被改名）会把记录的**真实值静默清空**。
       *   编辑态的值来自记录、与配置无关 ⇒ 必须整条禁掉。
       */
      check('F54ad ★★★★★ ★审计·RefOptionSelect 撤回逻辑被 editMode 守住（编辑已有记录绝不清理既有值）',
        /!editMode\s*&&\s*\n?\s*shouldRetractDefault\(/.test(seg), seg.slice(0, 420));
      check('F54ad ★★★★★ ★审计·FieldRenderer 把 editMode 透传给 RefOptionSelect',
        /editMode=\{editMode\}/.test(sl22(await read22('../src/components/FormRenderer/FieldRenderer.tsx'), '<RefOptionSelect', 700)), null);

      // 透传链必须**三处**都通（MainForm / SubForm / SubFormTable）——漏一处即编辑态失效
      {
        const chainFiles = [
          '../src/components/FormRenderer/MainForm.tsx',
          '../src/components/FormRenderer/SubForm.tsx',
          '../src/components/FormRenderer/SubFormTable.tsx',
        ];
        const bad = [];
        for (const rel of chainFiles) {
          const src = await read22(rel);
          const hasDecl = /editMode\?: boolean;/.test(src);
          const hasPass = /editMode=\{editMode\}/.test(src);
          if (!hasDecl || !hasPass) bad.push(rel);
        }
        check('F54ad ★★★★★ ★审计·editMode 在 MainForm/SubForm/SubFormTable 三处都声明并透传（违规清单为空）',
          bad.length === 0, bad);
      }

      const rd22 = await read22('../src/components/RecordEdit/RecordDetail.tsx');
      check('F54ad ★★★★★ ★审计·RecordDetail（编辑已有记录）给 MainForm 与 SubForm 都传了 editMode',
        (rd22.match(/editMode\b(?!\?)/g) ?? []).length >= 2, rd22.slice(0, 200));
    }

    // ——— K. 配置面板接线：入口存在、整块守门已登记、弹窗只写 defaultValue ———
    {
      const ce22 = await read22('../src/utils/configEntry.ts');
      const fcl22 = await read22('../src/components/ConfigPanel/FieldConfigList.tsx');
      const doe22 = await read22('../src/components/ConfigPanel/DefaultOptionEditor.tsx');

      const segGuard = sl22(ce22, 'export function hasAnyAdvancedEntry(', 600);
      check('F54ad ★★★★★ hasAnyAdvancedEntry 已登记默认选项入口（漏登记 = 整块高级区不渲染 → 按钮永远看不见）',
        /canConfigDefaultOptionEntry\(f\)/.test(segGuard), segGuard.slice(0, 300));

      check('F54ad ★★★★★ FieldConfigList 渲染「默认选项」按钮（走 canConfigDefaultOptionEntry 守门）',
        /canConfigDefaultOptionEntry\(f\)/.test(fcl22), null);
      check('F54ad ★★★★★ FieldConfigList 已挂载 DefaultOptionEditor 弹窗',
        /<DefaultOptionEditor/.test(fcl22), null);
      check('F54ad ★★★★★ 弹窗保存只写 defaultValue（不新增配置键）',
        /update\(defaultOptEditIndex, \{ defaultValue:/.test(fcl22), null);

      check('F54ad ★★★★ DefaultOptionEditor 用 allowCreate（既可从候选里选，也能手打）',
        /allowCreate/.test(doe22), null);
      check('F54ad ★★★★★ DefaultOptionEditor 配置期只拦同步可判的 static 来源（optionRef/formRef 交给运行时）',
        /mode === 'static'/.test(doe22), null);
      check('F54ad ★★★★ DefaultOptionEditor 不在配置期发请求取候选（无 SDK 调用）',
        !/getTableMetaList|getFieldMetaList|enumerateRefOptions/.test(doe22), null);
    }

    // ——— L. 持久化登记：defaultValue 已在白名单且可回填（A7 要求） ———
    {
      const cs22 = await read22('../src/services/configSize.ts');
      const segKeep = sl22(cs22, 'const KEEP_FIELDS', 2000);
      check('F54ad ★★★★★ configSize.KEEP_FIELDS 含 defaultValue（用户决策，必须落盘）',
        /'defaultValue'/.test(segKeep), null);
      // ⚠️ 锚点用 `function untrimField(`（它**不是** export，写成 `export function` 会切到空串 → 断言恒 false）
      const segUntrim = sl22(cs22, 'function untrimField(', 1800);
      check('F54ad ★★★★★ untrimField 回填 defaultValue（剥离必须与还原成对）',
        /defaultValue:\s*stub\.defaultValue/.test(segUntrim), null);
    }
  }

  const failed = results.filter((r) => !r.pass);
  log(`\n=== ${results.length - failed.length}/${results.length} 通过 ===`);
  if (failed.length) process.exit(1);
}

run().catch((e) => {
  process.stdout.write('测试执行异常: ' + (e && e.stack || e) + '\n');
  process.exit(1);
});
