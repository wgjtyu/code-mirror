-- ADR-0166 阶段 2：会话表承载多个后端，物理表名与语义对齐。
-- 历史迁移保持原样；本迁移在 033 之后执行。
ALTER TABLE pi_sessions RENAME TO coding_sessions;
