import React, { createContext, useContext, useMemo } from 'react';
import type { CustomerApiLike } from '../../utils/customerLookup';

/**
 * 「客户档案录入」的**表单级接口注册表**上下文。
 *
 * 🔴 为什么用 Context 而不是把 `customerApis` 一路 prop 传下去（照 LinkLabelContext 的先例）：
 *   需要用它的入口至少有 4 处（主表 MainForm / 子表 SubForm / 子表表格 SubFormTable / 预览），
 *   而 `customerApis` 是**表单级**配置，与「哪一行、哪个字段」毫无关系。
 *   逐层透传会让 MainForm / SubForm / SubFormTable 为了一个与自己无关的参数
 *   全部改动 props 签名；Context 只加一条隐式依赖，且**未包 Provider 时自动降级**
 *   （注册表为空 → 字段渲染层判定「接口不可用」并如实提示，不会崩、不会静默变文本框）。
 *
 * 🔴 `version` 的作用：注册表在配置态会被实时编辑（配置者改了地址/参数），
 *   而数组引用可能被上游 memo 稳定住。用一个自增版本号保证消费方的
 *   `useMemo` / 请求 key 能感知到「配置变了，得重查」。
 */

export interface CustomerLookupCtx {
  /** 表单级接口注册表（未配置时为空数组） */
  apis: CustomerApiLike[];
  /**
   * 注册表**内容指纹**（配置变更 → 指纹变化）。供消费方的 useMemo 与请求 key 使用。
   * 🔴 用完整指纹而不是自增数字：自增数字在「Provider 重挂载」时会归零，
   *   导致消费方以为配置没变而**复用旧结果**（配置改了却查的还是老接口）。
   *   字符串指纹是内容的纯函数，重挂载后依然相同/相异得正确。
   */
  version: string;
}

const EMPTY: CustomerApiLike[] = [];
const Ctx = createContext<CustomerLookupCtx>({ apis: EMPTY, version: '' });

/** 读取接口注册表（无 Provider 时返回空表，调用方据此判「接口不可用」） */
export function useCustomerApis(): CustomerLookupCtx {
  return useContext(Ctx);
}

/** 供外部（测试 / 特殊场景）读取默认值 */
export const CUSTOMER_LOOKUP_EMPTY: CustomerLookupCtx = { apis: EMPTY, version: '' };

/**
 * 计算注册表的内容指纹 —— **导出的纯函数**（Provider 与测试共用，保证同源）。
 * 只含会被请求用到的字段：改这些才需要重查；改 name（纯展示名）不算配置变更。
 */
export function computeApisFingerprint(apis?: CustomerApiLike[] | null): string {
  return JSON.stringify(
    (apis ?? []).map((a) => [
      a?.id ?? '',
      a?.endpoint ?? '',
      a?.method ?? 'GET',
      a?.keywordParam ?? '',
      (a?.extraParams ?? []).map((p) => `${p?.key ?? ''}=${p?.value ?? ''}`),
      (a?.headers ?? []).map((h) => `${h?.key ?? ''}=${h?.value ?? ''}`),
      a?.resultPath ?? '',
      a?.nameField ?? '',
      a?.codeField ?? '',
      a?.timeoutMs ?? '',
    ])
  );
}

export function CustomerLookupProvider({
  apis,
  children,
}: {
  apis?: CustomerApiLike[] | null;
  children: React.ReactNode;
}) {
  /**
   * 用「内容指纹」而不是数组引用做依赖：
   * 上游每次 render 都可能 new 一个新数组（例如 `config.customerApis ?? []`），
   * 直接依赖引用会让 Provider value 每次都变 → 所有消费方无意义重渲染。
   */
  const fingerprint = useMemo(() => computeApisFingerprint(apis), [apis]);

  const list = useMemo(() => apis ?? EMPTY, [apis]);

  /** value 只在「内容真的变了」时重建；version 即指纹本身 */
  const value = useMemo<CustomerLookupCtx>(
    () => ({ apis: list, version: fingerprint }),
    [list, fingerprint]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * 计算某个字段**实际生效**的接口指纹，供请求去重 key 使用。
 * 纯函数，测试可直接调用。
 *
 * 与 `computeApisFingerprint` 的差异：这里只取该字段会用到的**那一个**接口，
 * 于是「别的接口改了名」不会导致本字段重查（减少无意义请求）。
 */
export function apisFingerprint(apis: CustomerApiLike[] | null | undefined, apiId?: string | null): string {
  const list = apis ?? [];
  const want = typeof apiId === 'string' ? apiId.trim() : '';
  const target = want ? list.find((a) => String(a?.id ?? '').trim() === want) : list[0];
  if (!target) return `${want}|(none)`;
  return [
    target.id ?? '',
    target.endpoint ?? '',
    target.method ?? 'GET',
    target.keywordParam ?? '',
    (target.extraParams ?? []).map((p) => `${p?.key ?? ''}=${p?.value ?? ''}`).join(','),
    target.resultPath ?? '',
    target.nameField ?? '',
    target.codeField ?? '',
  ].join('|');
}
