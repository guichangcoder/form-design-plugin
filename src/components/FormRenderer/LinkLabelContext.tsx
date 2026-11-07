import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { FieldConfig, FormValues } from '../../types';
import { collectLinkIds, isLinkField, LinkLabelLookup } from '../../utils/linkLabel';
import { getCachedLinkLabel, resolveLinkLabels } from '../../services/linkLabelService';

/**
 * 关联字段显示文本的上下文。
 *
 * 🔴 为什么要有它（而不是把 labelOf 一路 prop 传下去）：
 *   只读渲染的入口至少有 4 处（MainForm / SubFormVertical / SubFormTable / 预览），
 *   每处都要拿到「recordId → 文本」的查询能力。逐层透传会让 MainForm、SubForm
 *   为了一个纯显示问题而改动所有中间层的 props 签名 —— 牵连太大。
 *   用 context 只加一条隐式依赖，且**未包 Provider 时自动降级**（lookup 返回 undefined，
 *   关联字段显示「无法显示名称」而不是裸 id）。
 *
 * 🔴 为什么批量在这一层做：
 *   `collectLinkIds` 把主表 + 所有子表行的关联 id 一次性按目标表去重收集，
 *   一次请求解决整屏 —— 而不是每个字段各自发请求（N 个字段 = N 次往返）。
 */

interface LinkLabelCtx {
  /** 查询某目标表某记录的显示文本（未解析到返回 undefined） */
  labelOf: LinkLabelLookup;
  /** 已解析但缺名字的项数（可用于顶部提示；0 表示全部正常） */
  unresolvedCount: number;
}

const EMPTY_LOOKUP: LinkLabelLookup = () => undefined;

const Ctx = createContext<LinkLabelCtx>({ labelOf: EMPTY_LOOKUP, unresolvedCount: 0 });

export function useLinkLabel(): LinkLabelCtx {
  return useContext(Ctx);
}

/** 便捷 hook：只要查询函数 */
export function useLinkLabelOf(): LinkLabelLookup {
  return useContext(Ctx).labelOf;
}

interface ProviderProps {
  /** 需要解析的字段（主表 + 各子表字段合在一起传即可） */
  fields: FieldConfig[];
  /** 需要扫描的行值（主表 1 行 + 各子表全部行） */
  rows: FormValues[];
  children: React.ReactNode;
}

/**
 * 收集 → 批量解析 → 触发一次重渲染。
 *
 * ⚠️ 依赖用「值指纹」而不是数组引用：`rows` 是每次 render 新建的数组，
 *    直接放进依赖会导致无限请求。指纹只含关联 id，用户改别的字段不会重跑。
 */
export function LinkLabelProvider({ fields, rows, children }: ProviderProps) {
  /** 解析完成后自增，逼消费方重新读取缓存 */
  const [version, setVersion] = useState(0);
  const [unresolvedCount, setUnresolvedCount] = useState(0);

  /** 只保留关联字段，减少无意义比较 */
  const linkFields = useMemo(() => fields.filter(isLinkField), [fields]);

  /**
   * 值指纹：目标表 + id 列表。
   * 只有它变了才需要重新解析（改文本字段、改选项都不影响标签）。
   */
  const fingerprint = useMemo(() => {
    const demands = collectLinkIds(linkFields, rows);
    return demands
      .map((d) => `${d.tableId}:${d.ids.slice().sort().join(',')}`)
      .sort()
      .join('|');
  }, [linkFields, rows]);

  useEffect(() => {
    if (!fingerprint) {
      setUnresolvedCount(0);
      return;
    }
    let alive = true;
    const demands = collectLinkIds(linkFields, rows);
    (async () => {
      let unresolved = 0;
      for (const d of demands) {
        const got = await resolveLinkLabels(d.tableId, d.ids);
        unresolved += d.ids.length - got.size;
      }
      if (!alive) return;
      setUnresolvedCount(unresolved);
      // 即使全解析失败也 bump：消费方需要重渲染才能从「加载中」变成「无法显示名称」
      setVersion((v) => v + 1);
    })();
    return () => {
      alive = false;
    };
    // 依赖 fingerprint 而非 rows：见上方注释
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint]);

  const value = useMemo<LinkLabelCtx>(
    () => ({
      /**
       * 直接从进程内缓存同步读。
       * 这里刻意**不触发**异步加载：渲染期发请求会导致「渲染 → setState → 再渲染」的回环，
       * 加载统一由上面的 effect 负责。
       */
      labelOf: (tableId: string, recordId: string) => getCachedLinkLabel(tableId, recordId),
      unresolvedCount,
    }),
    // version 变化 → 重新生成 labelOf 闭包 → 消费方重渲染读到新缓存
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [version, unresolvedCount]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}