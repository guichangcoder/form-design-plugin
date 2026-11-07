import { useCallback, useState } from 'react';
import { IconPlus, IconList } from '@douyinfe/semi-icons';
import { FormPluginConfig } from '../../types';
import { FormRenderer } from '../FormRenderer';
import { RecordList } from './RecordList';
import { RecordDetail } from './RecordDetail';

/**
 * 「提交后可编辑」的容器：在原有「新建表单」之上叠加「我的记录」页签。
 *
 * 🔴 零破坏原则：
 * `recordEdit.enabled` 为 false（含所有旧配置）时，本组件**根本不参与渲染** ——
 * 由 App 直接渲染原来的 FormRenderer，填写路径一行代码不变。
 *
 * 会话记忆（sessionEditable / sessionReadonly）：
 * 插件拿不到可靠的记录级权限查询接口，因此用「用户实际保存的成功/失败」来记忆结论。
 * 这只影响列表徽标与「编辑」按钮的初始可用性，真实裁决仍在每次保存时由原生完成。
 * 记忆是**进程内**的（组件 state），刷新即失效 —— 这是刻意的：
 * 权限可能随时被管理员改动，长期缓存会误导用户。
 */

interface Props {
  config: FormPluginConfig;
  onBackToConfig?: () => void;
  metaStale?: boolean;
  onReloadMeta?: () => void;
  baseToken?: string;
}

type Tab = 'create' | 'mine';

export function RecordEditShell({
  config,
  onBackToConfig,
  metaStale,
  onReloadMeta,
  baseToken,
}: Props) {
  const cfg = config.recordEdit;
  const enabled = !!cfg?.enabled;

  /**
   * 页签默认值：
   * - 启用「我的记录」且有配置时，默认进「新建」——
   *   这是表单主用途；用户要改自己的记录才切过去（避免打乱既有习惯）。
   */
  const [tab, setTab] = useState<Tab>('create');

  /** 打开中的记录 ID（null = 在列表/新建视图） */
  const [openRecordId, setOpenRecordId] = useState<string | null>(null);

  /** 会话内已确认可编辑的记录 */
  const [sessionEditable, setSessionEditable] = useState<Set<string>>(new Set());
  /** 会话内已被原生拒绝的记录 */
  const [sessionReadonly, setSessionReadonly] = useState<Set<string>>(new Set());

  /**
   * ★ 新建成功后的联动（重要）：用户刚提交完，最想看到的是「刚才那条在哪」。
   * FormRenderer 内部自己处理提交，这里无法直接拿到回调 —— 用一个「切到我的记录」的
   * 轻量入口即可：提交成功的 toast 已经告知成功，用户点页签就能看到最新记录
   * （列表按最后更新时间倒序，刚提交的排第一）。
   */

  const handleOpen = useCallback((recordId: string) => {
    setOpenRecordId(recordId);
  }, []);

  const handleBackToList = useCallback(() => {
    setOpenRecordId(null);
  }, []);

  const handlePermissionDenied = useCallback((recordId: string) => {
    setSessionReadonly((prev) => {
      const next = new Set(prev);
      next.add(recordId);
      return next;
    });
    setSessionEditable((prev) => {
      if (!prev.has(recordId)) return prev;
      const next = new Set(prev);
      next.delete(recordId);
      return next;
    });
  }, []);

  const handleSaved = useCallback((recordId: string) => {
    setSessionEditable((prev) => {
      const next = new Set(prev);
      next.add(recordId);
      return next;
    });
    setSessionReadonly((prev) => {
      if (!prev.has(recordId)) return prev;
      const next = new Set(prev);
      next.delete(recordId);
      return next;
    });
  }, []);

  // 未启用 → 渲染原样（理论上 App 不会走到这里，双保险）
  if (!enabled || !cfg) {
    return (
      <FormRenderer
        config={config}
        onBackToConfig={onBackToConfig}
        metaStale={metaStale}
        onReloadMeta={onReloadMeta}
        baseToken={baseToken}
      />
    );
  }

  // 详情视图：占满整个区域（不显示页签，避免用户在编辑中误切走）
  if (openRecordId && tab === 'mine') {
    return (
      <RecordDetail
        config={config}
        recordId={openRecordId}
        baseToken={baseToken}
        onBack={handleBackToList}
        onPermissionDenied={handlePermissionDenied}
        onSaved={handleSaved}
      />
    );
  }

  return (
    <div className="re-shell">
      {/* 页签条 */}
      <div className="re-tabs">
        <button
          type="button"
          className={`re-tab ${tab === 'create' ? 'active' : ''}`}
          onClick={() => {
            setTab('create');
            setOpenRecordId(null);
          }}
        >
          <IconPlus size="small" />
          <span>新建</span>
        </button>
        <button
          type="button"
          className={`re-tab ${tab === 'mine' ? 'active' : ''}`}
          onClick={() => {
            setTab('mine');
            setOpenRecordId(null);
          }}
        >
          <IconList size="small" />
          <span>我的记录</span>
        </button>
      </div>

      {tab === 'create' && (
        <FormRenderer
          config={config}
          onBackToConfig={onBackToConfig}
          metaStale={metaStale}
          onReloadMeta={onReloadMeta}
          baseToken={baseToken}
        />
      )}

      {tab === 'mine' && (
        <RecordList
          config={config}
          cfg={cfg}
          onOpen={handleOpen}
          sessionEditable={sessionEditable}
          sessionReadonly={sessionReadonly}
        />
      )}
    </div>
  );
}