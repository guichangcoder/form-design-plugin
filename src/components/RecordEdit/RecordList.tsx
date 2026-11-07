import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Typography, Tag, Spin, Empty } from '@douyinfe/semi-ui';
import { IconRefresh, IconChevronRight } from '@douyinfe/semi-icons';
import { FormPluginConfig, RecordEditConfig } from '../../types';
import { fetchRecordList, guessEditableByStatus, RecordListItem } from '../../services/recordQuery';
import { loadCurrentUserId } from '../../utils/currentUser';
import { classifySdkError } from '../../utils/permError';
import { formatListDetailLine } from '../../utils/recordListDisplay';
import { toast } from '../../utils/toast';

/**
 * 「我的记录」列表。
 *
 * 🔴 权限说明（UI 上必须诚实表达）：
 * 列表里显示什么记录，**完全由多维表格原生的「可阅读的记录范围」决定** ——
 * SDK 以当前打开者身份读，服务端只返回他有权限的记录。插件不做任何提权。
 *
 * 关于「可编辑 / 只读」徽标：
 * 插件**拿不到**可靠的记录级权限查询接口（SDK 1.0.2 的 getPermission 无 RPC 通道），
 * 因此这里显示的徽标只有两种来源，且都不冒充权限判断：
 *   1. 本会话内用户实际成功保存过 → 记为「可编辑」；
 *   2. 配置了状态字段 + 可编辑状态值 → 按状态**提示性**推算。
 * 真实结论永远在保存那一刻由原生裁决（见 recordUpdateService）。
 */

interface Props {
  config: FormPluginConfig;
  cfg: RecordEditConfig;
  /** 打开某条记录（进入详情/编辑） */
  onOpen: (recordId: string) => void;
  /** 本会话内已确认可编辑的记录（用户成功保存过） */
  sessionEditable?: Set<string>;
  /** 本会话内已被原生拒绝的记录（用户保存被拒过） */
  sessionReadonly?: Set<string>;
}

/** 会话内的列表缓存：切回列表页不重新拉一遍（用户已滚到很后面时不至于丢位置） */
interface ListState {
  items: RecordListItem[];
  hasMore: boolean;
  /** SDK 的 PageToken 是 number，不是字符串 */
  pageToken?: number;
}

export function RecordList({
  config,
  cfg,
  onOpen,
  sessionEditable,
  sessionReadonly,
}: Props) {
  const [state, setState] = useState<ListState>({ items: [], hasMore: false });
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<{ title: string; action: string } | null>(null);
  const [keyword, setKeyword] = useState('');
  const [onlyEditable, setOnlyEditable] = useState(false);
  const [userId, setUserId] = useState('');
  const [idReady, setIdReady] = useState(false);

  /** 防重入：分页加载中不允许再次触发 */
  const busyRef = useRef(false);
  /** 已卸载标记：避免慢请求回来后 setState 到已卸载组件 */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 取当前用户 ID（mineOnly 条件需要它；复用共享缓存，不发第二次请求）
  useEffect(() => {
    let alive = true;
    loadCurrentUserId()
      .then((id) => {
        if (!alive) return;
        setUserId(id || '');
        setIdReady(true);
      })
      .catch(() => {
        if (alive) setIdReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** 首次加载 / 刷新：从第一页开始 */
  const load = useCallback(
    async (reset = true) => {
      if (busyRef.current) return;
      if (!idReady) return;
      busyRef.current = true;
      setError(null);
      if (reset) setLoading(true);
      else setLoadingMore(true);
      try {
        const token = reset ? undefined : state.pageToken;
        const r = await fetchRecordList(config, cfg, userId, token);
        if (!aliveRef.current) return;
        if (!r.ok) {
          // 失败**不清空**已有列表：否则用户刷新一次失败就什么都看不到
          setError({ title: r.error ?? '加载失败', action: r.action ?? '请稍后重试' });
          if (reset) setState({ items: [], hasMore: false });
          return;
        }
        setState((prev) => ({
          items: reset ? r.items : [...prev.items, ...r.items],
          hasMore: r.hasMore,
          pageToken: r.pageToken,
        }));
      } catch (e) {
        if (!aliveRef.current) return;
        const c = classifySdkError(e, '我的记录');
        setError({ title: c.title, action: c.action });
      } finally {
        busyRef.current = false;
        if (aliveRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    // state.pageToken 参与依赖：翻页必须拿到最新游标
    [config, cfg, userId, idReady, state.pageToken]
  );

  // 身份就绪后自动首屏加载（配置变化时也重新加载）
  useEffect(() => {
    if (!idReady) return;
    setState({ items: [], hasMore: false });
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idReady, config.id, cfg.enabled]);

  /** 记录的可编辑徽标结论 */
  const badgeOf = useCallback(
    (item: RecordListItem): { text: string; color: 'green' | 'red' | 'grey' } => {
      if (sessionEditable?.has(item.recordId)) return { text: '可编辑', color: 'green' };
      if (sessionReadonly?.has(item.recordId)) return { text: '只读', color: 'red' };
      const g = guessEditableByStatus(item.statusText, cfg);
      if (g === 'editable') return { text: '可编辑', color: 'green' };
      if (g === 'readonly') return { text: '只读', color: 'grey' };
      /**
       * 判断不了就不给结论 —— 不猜权限。
       *
       * 🔴 文案从「未知」改为「打开查看」（2026-11-06 用户反馈）：
       *   原词读起来像「系统出错了 / 数据异常」，会让人以为插件有问题。
       *   实际含义是「插件拿不到记录级权限查询接口（SDK 1.0.2 无 RPC 通道），
       *   真实可编辑性只能在打开并保存那一刻由原生裁决」—— 那就直接把
       *   **下一步该做什么**告诉用户，而不是给一个含糊的状态词。
       */
      return { text: '打开查看', color: 'grey' };
    },
    [cfg, sessionEditable, sessionReadonly]
  );

  /** 关键字过滤（本地，仅作用于已加载的数据；不假装能搜到未加载的） */
  const visible = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    let list = state.items;
    if (onlyEditable) {
      const values = cfg.editableStatusValues ?? [];
      if (values.length > 0) {
        list = list.filter((x) => values.includes(x.statusText));
      }
    }
    if (!kw) return list;
    return list.filter((x) => {
      /**
       * 搜索范围 = 标题 + 明细行（**字段名与值都参与匹配**）+ 状态标签。
       * 字段名也算进来是有意的：用户输入「合同号」时，即使没有一条记录的值里
       * 含这三个字，也能把「有合同号这一列」的记录筛出来 —— 更符合直觉。
       */
      const hay = [
        x.primaryText,
        ...x.detailFields.map((d) => `${d.label} ${d.text}`),
        x.statusText,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(kw);
    });
  }, [state.items, keyword, onlyEditable, cfg.editableStatusValues]);

  /** 关键字是否可能漏掉未加载的记录 —— 如实提示，不误导用户 */
  const searchMayMiss = !!keyword.trim() && state.hasMore;

  return (
    <div className="record-list">
      <div className="record-list-head">
        <div className="record-list-title">
          我的记录
          <Typography.Text type="tertiary" size="small" style={{ marginLeft: 8, fontWeight: 400 }}>
            {state.items.length > 0 ? `已加载 ${state.items.length} 条` : ''}
          </Typography.Text>
        </div>
        <div className="record-list-tools">
          <Input
            size="small"
            placeholder="在已加载的记录里搜索"
            value={keyword}
            onChange={setKeyword}
            style={{ width: 180 }}
            showClear
          />
          {(cfg.editableStatusValues ?? []).length > 0 && (
            <Button
              size="small"
              theme={onlyEditable ? 'solid' : 'borderless'}
              type={onlyEditable ? 'primary' : 'tertiary'}
              onClick={() => setOnlyEditable((v) => !v)}
              title="仅按状态字段筛选，不代表真实权限"
            >
              只看可编辑
            </Button>
          )}
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={loading}
            onClick={() => {
              setState({ items: [], hasMore: false });
              void load(true);
            }}
          >
            刷新
          </Button>
        </div>
      </div>

      {searchMayMiss && (
        <div className="record-list-note">
          还有更多记录未加载，当前搜索只在已加载的 {state.items.length} 条里匹配。请先点「加载更多」或使用更精确的搜索。
        </div>
      )}

      {error && (
        <div className="record-list-error">
          <div className="rle-title">⚠️ {error.title}</div>
          <div className="rle-action">{error.action}</div>
        </div>
      )}

      {loading && state.items.length === 0 ? (
        <div className="record-list-loading">
          <Spin size="middle" />
          <span style={{ marginLeft: 10, color: '#6b7280', fontSize: 13 }}>正在加载你的记录…</span>
        </div>
      ) : visible.length === 0 && !error ? (
        <Empty
          title="还没有提交过记录"
          description={
            cfg.filter?.mineOnly === false
              ? '当前范围内没有可查看的记录'
              : '你提交的记录会出现在这里，之后可以回来修改'
          }
          style={{ padding: '40px 0' }}
        />
      ) : (
        <div className="record-card-list">
          {visible.map((item) => {
            const badge = badgeOf(item);
            return (
              <button
                key={item.recordId}
                type="button"
                className="record-card"
                onClick={() => {
                  if (!item.recordId) {
                    toast('该记录缺少 ID，无法打开', 'error');
                    return;
                  }
                  onOpen(item.recordId);
                }}
              >
                <div className="rc-main">
                  <div className="rc-title-line">
                    <span className="rc-title">{item.primaryText}</span>
                    <Tag size="small" color={badge.color} className="rc-badge">
                      {badge.text}
                    </Tag>
                    {item.statusText && (
                      <span className="rc-status">{item.statusText}</span>
                    )}
                  </div>
                  {/*
                    明细行：显示前 N 个字段（带字段名）。
                    ★ 带字段名是必须的：不带名字时用户只看到「否」「2026-11-06」，
                      根本不知道这是哪个字段的值。
                    ★ 去重由 recordQuery 的 pickListDetailFields 完成（排除主字段与
                      状态字段），这里只管渲染 —— 老配置把主字段选成摘要字段时
                      也不会再重复三次。
                  */}
                  {item.detailFields.length > 0 && (
                    <div
                      className="rc-summary"
                      // 明细行是 nowrap + 省略号；3 个「字段名：值」很容易超宽被截断，悬浮给全量
                      title={formatListDetailLine(item.detailFields)}
                    >
                      {item.detailFields.map((d, i) => (
                        <span key={d.fieldId}>
                          {i > 0 && <span className="rc-summary-sep"> · </span>}
                          <span className="rc-summary-label">{d.label}</span>
                          <span className="rc-summary-colon">：</span>
                          <span className="rc-summary-value">{d.text}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  {/*
                    时间展示：优先「创建于」，取不到创建时间才退回「最后更新」。
                    列表本身按创建时间倒序（用户要求「刚录入的排最上面」），
                    所以这里显示创建时间才与排序依据一致，不会让人困惑
                    「为什么时间看起来乱序」。
                  */}
                  {item.createdAt > 0 ? (
                    <div className="rc-meta">
                      创建于 {new Date(item.createdAt).toLocaleString()}
                    </div>
                  ) : item.modifiedAt > 0 ? (
                    <div className="rc-meta">
                      最后更新 {new Date(item.modifiedAt).toLocaleString()}
                    </div>
                  ) : null}
                </div>
                <span className="rc-arrow">
                  <IconChevronRight />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {state.hasMore && (
        <div className="record-list-more">
          <Button loading={loadingMore} onClick={() => void load(false)}>
            加载更多
          </Button>
        </div>
      )}

      {/*
        底部说明：把「权限由谁决定」直接写在界面上。
        用户反馈问题时能一眼看到，避免误以为插件在偷偷限制他。
      */}
      <div className="record-list-foot">
        <Typography.Text type="tertiary" size="small" style={{ lineHeight: 1.7 }}>
          这里只显示你在多维表格中<strong>有权查看</strong>的记录；能否修改由多维表格的权限规则决定，
          一旦权限收回，记录会自动变为只读。
        </Typography.Text>
      </div>
    </div>
  );
}