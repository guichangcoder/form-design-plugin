import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Select, Tag, Space, Typography } from '@douyinfe/semi-ui';
import { getTableStrict } from '../../services/appContext';
import { getCachedUserIdSync, loadCurrentUserId } from '../../utils/currentUser';
import { buildNameMap, resolvePersonLabel } from '../../utils/personLabel';
import { fuzzyOptionFilter } from './fuzzyOptionFilter';
import {
  hasPersonRef,
  mergeWithSelf,
  buildPersonNameMap,
  type PersonCandidate,
  type PersonRefLike,
} from '../../utils/personRef';
import { enumeratePersonRoster, type PersonRosterResult } from '../../services/tableRecordCache';

/** 飞书多维表格「人员」字段单元格结构（IOpenUser 子集，足够写入使用） */
export interface BitableUser {
  id: string;
  name?: string;
  enName?: string;
}

interface Props {
  value: BitableUser[];
  onChange: (v: BitableUser[]) => void;
  disabled?: boolean;
  /** 字段所在表 ID（用于读取该字段已有人员作为候选） */
  tableId: string;
  fieldId: string;
  /** 配置态预览：完全不加载数据 */
  preview?: boolean;
  /**
   * ★ 人员名册引用（可选）。配置后候选改为「读受控名册表的人员列」，
   * 不再受「本表记录可见范围」限制 —— 部分权限用户也能搜到全公司指定人员。
   * 缺省（undefined / 配置不完整）→ 行为与旧版**完全一致**。
   */
  personRef?: PersonRefLike | null;
}

interface Candidate extends BitableUser {
  _label: string;
}

/**
 * 名册候选的**会话内缓存**（键 = 名册表 + 人员字段）。
 *
 * 🔴 为什么缓存必须「只存成功事实」（本项目铁律）：
 *   若把失败/假空也写进缓存，该字段在本次会话内**永远没有候选**，
 *   连点刷新都救不回来（引用选项功能正是在这里踩过坑）。
 *   因此只缓存 `complete === true` 的结果；失败一律不进缓存，下次展开自动重试。
 *
 * 名册表由管理员维护、变动低频，缓存整个会话是合适的；
 * 用户改完名册表后重新打开表单即可拿到新数据。
 */
const rosterCache = new Map<string, PersonCandidate[]>();

/** 供外部（如测试或「重新加载」入口）清空名册缓存 */
export function clearPersonRosterCache(): void {
  rosterCache.clear();
}

/**
 * 人员字段选择器。
 *
 * 飞书 base 应用插件运行在 iframe 内，没有通讯录 OpenAPI（需后端 token），
 * 因此无法枚举全公司人员。两条候选通道：
 *
 * **① 缺省通道（未配置 personRef）**
 *   1) 从「本字段已有记录」中收集去重后的人员作为候选（团队型表格里人员会反复出现）；
 *   2) 始终提供「当前用户」选项（getUserId）。
 *
 *   ⚠️ 该通道的候选受**当前打开者的记录可见范围**限制：部分权限用户看到的历史人员
 *   可能只剩自己 —— 这正是用户实测「只能加自己」的现象。要突破它请用通道 ②。
 *
 * **② 名册通道（已配置 personRef，方案 B）**
 *   候选 = 读「受控员工名册表」的人员列（该表由管理员维护、全员可读），
 *   因此不再依赖本表记录的可见范围。名册表内容可控 → 一次性取回后
 *   **本地过滤**关键字即可全局搜索（不依赖服务端 filter，避免「宿主忽略 filter 导致搜不到」）。
 *
 * 写入两条通道完全一致：按 IOpenUser 结构传 { id, name? }，由飞书解析展示名。
 * 值域始终是 `{id,name}` 对象，**绝不是字符串** —— 人员字段的写入契约要求 `id`。
 */
export function PersonSelector({
  value,
  onChange,
  disabled,
  tableId,
  fieldId,
  preview,
  personRef,
}: Props) {
  /** 是否走名册通道：配置完整（tableId + fieldId 都在）才切换，只配一半不切。 */
  const useRoster = hasPersonRef({ personRef });

  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [opened, setOpened] = useState(false);
  /** 名册通道的搜索关键字（本地过滤；名册已全量在手，无需服务端） */
  const [keyword, setKeyword] = useState('');
  /** 名册通道的提示（截断 / 失败），如实展示，绝不静默 */
  const [rosterNote, setRosterNote] = useState('');
  const meRef = useRef<BitableUser | null>(null);
  /**
   * 当前用户 open_id（state 而非仅 ref）：用于把「默认值＝当前用户」填进来的
   * 无名人员标签显示成「我（当前用户）」，否则用户只会看到一个含义不明的「当前用户」。
   */
  const [meId, setMeId] = useState(() => getCachedUserIdSync());

  // 1) 打开即取「当前用户」（走全表单共享缓存：若 FormRenderer 已解析过，
  //    首帧就拿到 meId，直接显示「我（当前用户）」，不会先闪一串截断 open_id）
  useEffect(() => {
    if (preview) return;
    let alive = true;
    (async () => {
      try {
        const id = await loadCurrentUserId();
        if (id && alive) {
          meRef.current = { id, name: undefined };
          setMeId(id);
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      alive = false;
    };
  }, [preview]);

  /**
   * 2a) ★ 名册通道：下拉展开时读「受控名册表」的人员列。
   *
   * 与 2b 的分工很明确 —— 二选一，由 useRoster 决定，互不干扰。
   * 走缓存时同步出结果，避免重复翻页；未命中才真正发请求。
   */
  useEffect(() => {
    if (preview || !opened || !useRoster) return;
    const rid = personRef?.tableId ?? '';
    const rfid = personRef?.fieldId ?? '';
    if (!rid || !rfid) return;

    const cacheKey = `${rid}:${rfid}`;
    const cached = rosterCache.get(cacheKey);
    if (cached) {
      // 命中缓存：立即出候选（并保留「当前用户」）
      const withMe = mergeWithSelf(cached, meRef.current, personRef?.includeSelf !== false);
      setCandidates(withMe.map((c) => ({ ...c, _label: c.name || c.enName || c.id })));
      setRosterNote('');
      setLoading(false);
      return;
    }

    let alive = true;
    setLoading(true);
    setRosterNote('');
    const { cancel, promise } = enumeratePersonRoster(rid, rfid);
    promise
      .then((r: PersonRosterResult) => {
        if (!alive) return;
        const people = r.people ?? [];
        /**
         * 🔴 缓存准入：**只有「完整且无错」才缓存**。
         *   - 有 error       → 读失败，绝不缓存（否则整会话没有候选）
         *   - truncated      → 可能不全，不缓存（下次展开重试，也许这次能读全）
         *   - complete 且 0 人 → 名册真为空，可以缓存（这是「成功的事实」）
         */
        if (!r.error && r.complete) rosterCache.set(cacheKey, people);

        const withMe = mergeWithSelf(people, meRef.current, personRef?.includeSelf !== false);
        setCandidates(withMe.map((c) => ({ ...c, _label: c.name || c.enName || c.id })));
        setLoading(false);
        // 如实提示：失败 / 截断 / 名册为空，三种情况文案不同
        if (r.error) {
          setRosterNote(`读取名册表失败，暂只提供当前用户。请稍后重试；若持续失败，请检查名册表是否仍存在、以及当前账号是否还能打开它。`);
        } else if (r.truncated) {
          setRosterNote(`名册人数较多，已加载前 ${people.length} 人，可能不全。可输入关键字继续查找。`);
        } else if (people.length === 0) {
          setRosterNote('名册表中未读到人员（请确认该人员列已有数据，且当前账号有权限查看）。');
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setLoading(false);
        setRosterNote(`读取名册表出错：${(e as Error)?.message ?? String(e)}`);
      });
    return () => {
      alive = false;
      cancel();
    };
  }, [preview, opened, useRoster, personRef?.tableId, personRef?.fieldId, personRef?.includeSelf]);

  /**
   * 2b) ★ 缺省通道（无 personRef）：懒加载「本字段历史人员」（去重候选），
   *     避免打开表单就拉整列。行为与旧版**逐字一致**。
   */
  useEffect(() => {
    if (preview || !opened || useRoster) return;
    let alive = true;
    setLoading(true);
    (async () => {
      const list: Candidate[] = [];
      const seen = new Set<string>();
      const push = (u: BitableUser) => {
        if (u && u.id && !seen.has(u.id)) {
          seen.add(u.id);
          list.push({ ...u, _label: u.name || u.enName || u.id });
        }
      };

      // 读取本字段历史人员（去重）。
      // 只取最新的一页（200 行）即可覆盖团队常见人员：人员字段取值高度重复，
      // 首屏 1 次请求 ≈ 秒出；不再翻 5 页，避免「仅等加载就要等很久」。
      try {
        const table = await getTableStrict(tableId);
        const field: any = await table.getField(fieldId);
        const HEAD_ROWS = 200; // 与 SDK 单次上限一致，1 次请求
        const collect = (items: Array<{ value?: unknown }>) => {
          for (const item of items) {
            const v = item?.value;
            if (Array.isArray(v)) v.forEach((u) => push(u as BitableUser));
          }
        };
        if (typeof field.getFieldValueListByPage === 'function') {
          const res: any = await field.getFieldValueListByPage({ pageSize: HEAD_ROWS });
          collect((res?.fieldValues ?? []) as Array<{ value?: unknown }>);
        } else {
          // 旧宿主无分页接口：回退整列取值
          collect((await field.getFieldValueList()) as Array<{ value?: unknown }>);
        }
      } catch {
        /* 读取历史人员失败不影响选择器可用 */
      }

      // 2) 始终提供「当前用户」（不预置 name，让飞书按 open_id 解析真实名称）
      if (meRef.current) push(meRef.current);

      if (alive) {
        setCandidates(list);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [tableId, fieldId, opened, preview, useRoster]);

  /** 下拉展开时才加载（懒加载入口）；同时保证「当前用户」始终在候选里 */
  const ensureOpened = () => {
    if (opened) return;
    setOpened(true);
    if (meRef.current && !candidates.some((c) => c.id === meRef.current!.id)) {
      setCandidates((list) => [
        { id: meRef.current!.id, name: undefined, _label: '当前用户' },
        ...list,
      ]);
    }
  };

  /** id → 姓名映射（只收真名；逻辑在 utils/personLabel.ts，可被测试真实调用） */
  const baseLabelMap = useMemo(() => buildNameMap(value || [], candidates), [candidates, value]);

  /**
   * ★ 名册通道下，候选自带真名 → 用一个**合并后的**映射，
   *   让「已选人员的显示名」也能从名册拿名字（否则名册已有的名字显示不出来）。
   *   缺省通道下两者等价（候选即历史人员），合并无副作用。
   */
  const labelMap = useMemo(() => {
    if (!useRoster) return baseLabelMap;
    const merged = buildPersonNameMap(candidates);
    for (const [k, v] of baseLabelMap) merged.set(k, v);
    return merged;
  }, [useRoster, baseLabelMap, candidates]);

  /**
   * ★ 统一显示名（外层 Tag 与下拉框内已选值**共用**）。
   * 具体优先级与「绝不漏出裸 id」的成因见 utils/personLabel.ts（纯函数、有回归断言）。
   */
  const displayName = (id: string): string => resolvePersonLabel(id, labelMap, meId);

  const selectedIds = (value || []).map((u) => u.id);

  const apply = (ids: string[]) => {
    const pool = new Map<string, BitableUser>();
    // 优先用候选中的信息（当前用户候选无 name，避免写入“我（当前用户）”）
    candidates.forEach((u) => {
      if (u && u.id) pool.set(u.id, { id: u.id, name: u.name, enName: u.enName });
    });
    // value 兜底保留非候选人员（如被删字段中的历史人员）
    (value || []).forEach((u) => {
      if (u && u.id && !pool.has(u.id)) pool.set(u.id, { id: u.id, name: u.name, enName: u.enName });
    });
    onChange(ids.map((id) => pool.get(id)).filter(Boolean) as BitableUser[]);
  };

  /**
   * ★ 下拉选项列表。
   *
   * 名册通道：候选已全量在手 → 用**本地关键字过滤**（含 name/enName/id），
   *   与服务端 filter 无关，因此不会出现「宿主忽略 filter → 搜不到」。
   * 缺省通道：沿用 Semi 的 `filter`（fuzzyOptionFilter）+ 历史候选，行为不变。
   */
  const visibleOptions = useMemo(() => {
    if (!useRoster || !keyword.trim()) {
      return candidates.map((c) => ({ value: c.id, label: displayName(c.id) }));
    }
    const kw = keyword.trim().toLowerCase();
    return candidates
      .filter(
        (c) =>
          c.id.toLowerCase().includes(kw) ||
          (c.name ?? '').toLowerCase().includes(kw) ||
          (c.enName ?? '').toLowerCase().includes(kw)
      )
      .map((c) => ({ value: c.id, label: displayName(c.id) }));
    // displayName 依赖 labelMap/meId，均为 state/derived，此处按需重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useRoster, keyword, candidates, labelMap, meId]);

  return (
    <div>
      <Space wrap style={{ marginBottom: 8 }}>
        {(value || []).map((u) => (
          <Tag
            key={u.id}
            type="light"
            closable={!disabled}
            onClose={() => apply(selectedIds.filter((id) => id !== u.id))}
          >
            {displayName(u.id)}
          </Tag>
        ))}
        {(!value || value.length === 0) && (
          <Typography.Text type="tertiary">尚未选择人员</Typography.Text>
        )}
      </Space>
      <Select
        style={{ width: '100%' }}
        multiple
        // 名册通道：候选已全量在手 → 本地过滤（不依赖服务端）；缺省通道沿用模糊过滤
        filter={useRoster ? true : fuzzyOptionFilter}
        onSearch={useRoster ? (v: string) => setKeyword(v) : undefined}
        disabled={disabled}
        loading={loading}
        onDropdownVisibleChange={(v: boolean) => v && ensureOpened()}
        placeholder={
          opened
            ? useRoster
              ? '搜索并选择人员（来自名册表）'
              : '搜索并选择人员'
            : useRoster
              ? '点击展开以加载名册人员（下拉时才加载）'
              : '点击展开以加载人员列表（下拉时才加载）'
        }
        value={selectedIds}
        onChange={(ids) => apply((ids as string[]) ?? [])}
        optionList={visibleOptions}
        /**
         * ★ 下拉框内的已选值也必须走 displayName。否则 Semi 会回落到 optionList 的
         *   label ——「当前用户」候选的 label 是裸 open_id（SDK 无取姓名接口），
         *   于是出现「外层标签正常、框内是一串 ou_xxx」的割裂显示。
         *
         * ⚠️ Semi 多选契约：回调必须返回 `{ content, isRenderInTag }`，
         *    由 Semi 自己在外层包 Tag（含关闭按钮）。返回裸 ReactNode 会导致
         *    「Tag 套 Tag」+ 关闭按钮失效。
         */
        renderSelectedItem={(optionNode: Record<string, any>) => ({
          isRenderInTag: true,
          content: displayName(String(optionNode?.value ?? '')),
        })}
        emptyContent={
          loading
            ? '加载中…'
            : opened
              ? useRoster
                ? '未找到匹配人员（可换个关键字，或确认名册表中已有该成员）'
                : '暂无可选人员（填写后历史人员会自动出现）'
              : useRoster
                ? '点击展开后将加载名册人员（含「当前用户」）'
                : '点击展开后将加载人员（含「当前用户」）'
        }
      />
      {/* 名册通道的如实提示：失败 / 截断 / 名册为空 —— 绝不静默 */}
      {useRoster && rosterNote && (
        <Typography.Text
          type="warning"
          size="small"
          style={{ display: 'block', marginTop: 4 }}
        >
          {rosterNote}
        </Typography.Text>
      )}
    </div>
  );
}
