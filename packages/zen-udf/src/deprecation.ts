/**
 * deprecation 遥测（7.1.1，8.0.0 删除批前置 §12.1）：deprecated API 首次调用
 * 一次性 warn——迁移窗口的运行时可审计性（G1 门的动态证据：grep 静态普查的
 * 盲区 = 动态调用/间接依赖/隐藏消费点，遥测兜底）。module-level Set 去重
 * （进程生命周期一次性）。8.0.0 删除本文件随批退役。
 */

const warned = new Set<string>();

export const warnDeprecatedOnce = (api: string, migrateTo: string): void => {
  if (warned.has(api)) return;
  warned.add(api);
  console.warn(`[zen-udf] ${api} deprecated (since 7.1.0) — migrate to ${migrateTo}`);
};

/** 测试专用：清空去重集合（遥测语义断言需要干净态；生产勿用） */
export const __resetDeprecationWarnings = (): void => {
  warned.clear();
};
