import React, { useEffect, useState } from 'react';
import { Modal, Select, Typography, Switch } from '@douyinfe/semi-ui';
import { FieldConfig, PersonReference } from '../../types';
import { FieldType } from '@lark-base-open/js-sdk';
import {
  FieldMetaLite,
  TableMetaLite,
  getFieldMetaList,
  getTableMetaList,
} from '../../services/baseService';

interface Props {
  visible: boolean;
  /** 正在编辑的字段（人员字段） */
  field: FieldConfig;
  onCancel: () => void;
  /** personRef 为 undefined 表示关闭名册引用，退回「历史人员」候选 */
  onSave: (personRef: PersonReference | undefined) => void;
}

/** 只有人员字段能作为名册的候选来源（一张表一个人员字段） */
const isUserFieldMeta = (m: FieldMetaLite) => m.type === FieldType.User;

/**
 * 人员名册引用编辑器（方案 B）。
 *
 * 背景：可编辑的人员字段，部分权限用户点开下拉**只能选到自己**。
 * 根因两层（都是平台限制，不是插件缺陷）：
 *   ① SDK 无通讯录接口，原生人员字段靠宿主通讯录组件渲染，插件 iframe 拿不到；
 *   ② 缺省候选来自「本字段历史人员」，以打开者身份读 → 只能看到其有权限的记录。
 *
 * 解法：把候选改为读一张**受控员工名册表**（管理员维护、全员可读）的人员列。
 * 名册表规模可控 → 一次性取回后本地过滤，关键字搜索**不受服务端 filter 影响**。
 *
 * ⚠️ 前置条件（必须让配置者知道）：名册表及其人员列要对**填写者**可读。
 *   插件一律以填写者本人身份读表，无权限的记录不会出现（与多维表格权限体系一致）。
 */
export function PersonRefEditor({ visible, field, onCancel, onSave }: Props) {
  const [enabled, setEnabled] = useState(false);
  const [tableId, setTableId] = useState('');
  const [fieldId, setFieldId] = useState('');
  const [includeSelf, setIncludeSelf] = useState(true);
  const [tables, setTables] = useState<TableMetaLite[]>([]);
  const [sourceFields, setSourceFields] = useState<FieldMetaLite[]>([]);
  const [saveError, setSaveError] = useState('');

  // 打开时用字段已有配置初始化
  useEffect(() => {
    if (!visible) return;
    const ref = field.personRef;
    setEnabled(!!ref);
    setTableId(ref?.tableId ?? '');
    setFieldId(ref?.fieldId ?? '');
    setIncludeSelf(ref?.includeSelf !== false);
    setSaveError('');
  }, [visible, field]);

  // 加载 base 内的表列表
  useEffect(() => {
    if (!visible) return;
    getTableMetaList()
      .then(setTables)
      .catch(() => setTables([]));
  }, [visible]);

  // 源表变化时加载其字段列表
  useEffect(() => {
    if (!visible || !tableId) {
      setSourceFields([]);
      return;
    }
    getFieldMetaList(tableId)
      .then(setSourceFields)
      .catch(() => setSourceFields([]));
  }, [visible, tableId]);

  /** 名册表里的人员字段（一张表一个人员字段 → 只列人员类型，避免选错列） */
  const userFields = sourceFields.filter(isUserFieldMeta);

  const handleSave = () => {
    if (!enabled) {
      onSave(undefined);
      return;
    }
    if (!tableId) {
      setSaveError('请选择名册表');
      return;
    }
    if (!fieldId) {
      setSaveError('请选择名册表中的人员字段');
      return;
    }
    onSave({ tableId, fieldId, includeSelf });
  };

  return (
    <Modal
      title={`人员名册引用 — ${field.label || field.fieldName}`}
      visible={visible}
      onCancel={onCancel}
      onOk={handleSave}
      okText="保存"
      cancelText="取消"
      width={560}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Switch checked={enabled} onChange={(v: boolean) => setEnabled(v)} />
        <Typography.Text strong>启用人员名册引用</Typography.Text>
      </div>
      {enabled ? (
        <>
          <div style={{ marginBottom: 12 }}>
            <div className="optionref-label">名册表（受控员工数据表，由管理员维护）</div>
            <Select
              style={{ width: '100%' }}
              filter
              placeholder="选择数据表"
              value={tableId || undefined}
              onChange={(v) => {
                setTableId(v as string);
                setFieldId('');
              }}
              optionList={tables.map((t) => ({ value: t.id, label: t.name }))}
            />
          </div>
          <div style={{ marginBottom: 12 }}>
            <div className="optionref-label">人员字段（该列的成员作为候选）</div>
            <Select
              style={{ width: '100%' }}
              filter
              placeholder={tableId ? '选择人员字段' : '请先选择名册表'}
              disabled={!tableId}
              value={fieldId || undefined}
              onChange={(v) => setFieldId(v as string)}
              optionList={userFields.map((f) => ({ value: f.id, label: f.name }))}
              emptyContent={
                tableId ? '该表没有人员字段，请换一张表' : '请先选择名册表'
              }
            />
            {tableId && sourceFields.length > 0 && userFields.length === 0 && (
              <Typography.Text
                type="warning"
                size="small"
                style={{ display: 'block', marginTop: 4 }}
              >
                ⓘ 该表中没有「人员」类型的字段。名册表的候选列必须是人员字段，
                请先在名册表里建一个人员列并填入成员。
              </Typography.Text>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <Switch
              size="small"
              checked={includeSelf}
              onChange={(v: boolean) => setIncludeSelf(v)}
            />
            <Typography.Text size="small">
              始终包含「当前用户」（建议开启：名册尚未收录本人时，填写者仍能选到自己）
            </Typography.Text>
          </div>
          <Typography.Text type="tertiary" size="small" style={{ display: 'block' }}>
            启用后，该人员字段的下拉候选改为**读名册表的人员列**，不再受「本表记录的
            可见范围」限制 —— 因此部分权限的用户也能搜到指定人员。
            <br />
            ⚡ 名册表内容一次性取回后**本地过滤**关键字，搜索**全局生效、不受服务端过滤影响**；
            下拉展开时才加载，不阻塞打开表单。
            <br />
            <br />
            ⚠️ 前提：名册表及其人员列要对**填写者**可读（插件一律以填写者本人身份读取，
            无权限的记录不会出现，与多维表格自身的权限体系一致）。
            <br />
            ⚠️ 名册表变更后，填写者重新打开表单即可拿到最新名单。
          </Typography.Text>
        </>
      ) : (
        <Typography.Text type="tertiary" size="small">
          未启用：候选来自**本字段的历史人员** + 当前用户。
          <br />
          该方式的候选受「当前打开者的记录可见范围」限制，部分权限用户可能只看到自己；
          若希望他们能搜到指定人员，请启用名册引用。
        </Typography.Text>
      )}
      {saveError && (
        <Typography.Text type="danger" size="small" style={{ display: 'block', marginTop: 8 }}>
          {saveError}
        </Typography.Text>
      )}
    </Modal>
  );
}
