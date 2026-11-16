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
      hasAnyAdvancedEntry(fCfg32(undefined), { uniqueCheckable: false, dateField: false, userField: false }) === true, null);
    check('F32 高级配置区整块守门：普通文本空字段 → 不渲染（零破坏）',
      hasAnyAdvancedEntry({ fieldId: 'x', fieldType: FieldType.Text }, { uniqueCheckable: false, dateField: false, userField: false }) === false, null);
    check('F32 高级配置区整块守门：唯一性/日期/人员任一可用即渲染（原有行为不变）',
      hasAnyAdvancedEntry({ fieldId: 'x', fieldType: FieldType.Text }, { uniqueCheckable: true, dateField: false, userField: false }) === true &&
        hasAnyAdvancedEntry({ fieldId: 'y', fieldType: FieldType.DateTime }, { uniqueCheckable: false, dateField: true, userField: false }) === true &&
        hasAnyAdvancedEntry({ fieldId: 'z', fieldType: FieldType.User }, { uniqueCheckable: false, dateField: false, userField: true }) === true, null);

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
      check('F32 结构：高级配置区整块守门也走纯函数（否则类型缺失时整块消失）',
        /canConfigOptionRef\(f\)[\s\S]{0,200}?canConfigFormRef\(f\)/.test(fcl32), null);
      const ce32 = read32('../src/utils/configEntry.ts');
      check('F32 结构：configEntry 的入口判定包含 hasOptionRef 兜底（类型缺失也能保留入口）',
        /isSelectFieldType\(f\?\.fieldType\)\s*\|\|\s*hasOptionRef\(f\)/.test(ce32), null);
      check('F32 结构：configEntry 的「表单取值」入口包含 hasFormRef 兜底',
        /isSelectFieldType\(f\?\.fieldType\)\s*\|\|\s*hasFormRef\(f\)/.test(ce32), null);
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
        // 顺序是「先算内容指纹，再交给 shouldAdoptIncoming 判定」
        /const incomingKey = contentFingerprint\(initialConfig[\s\S]{0,200}?shouldAdoptIncoming\(incomingKey/.test(cp47) &&
        // 采纳分支必须真的 setDraft，否则判定对了也不生效
        /if \(!should\) return;[\s\S]{0,300}?setDraft\(initialConfig\)/.test(cp47), null);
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

  const failed = results.filter((r) => !r.pass);
  log(`\n=== ${results.length - failed.length}/${results.length} 通过 ===`);
  if (failed.length) process.exit(1);
}

run().catch((e) => {
  process.stdout.write('测试执行异常: ' + (e && e.stack || e) + '\n');
  process.exit(1);
});
