/**
 * 任务中心数据库 (SQLite via node:sqlite)
 *
 * - 开启 WAL：读写互不阻塞，管理 API 与调度器、命令行工具可同时访问；
 * - 迁移按版本号顺序执行，版本记录在 PRAGMA user_version；
 * - 已有数据时迁移前先 VACUUM INTO 备份一份完整副本。
 */
import { CoreLock } from './core-lock.js';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 只追加：已发布的迁移绝不修改，只能在后面追加新版本 */
function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string; run?: (db: DatabaseSync) => void }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE stage_tasks (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        seq INTEGER NOT NULL,
        stage_key TEXT NOT NULL,
        capability TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('blocked', 'ready', 'claimed', 'completed', 'failed')),
        owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, seq)
      );
      CREATE INDEX stage_tasks_claimable ON stage_tasks (status, lease_expires_at);
    `,
  },
  {
    version: 2,
    sql: `
      -- AUTOINCREMENT keeps seq monotonic even after old events are pruned.
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE admin_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
  },
  {
    version: 3,
    sql: `
      -- SQLite cannot alter CHECK constraints, so both tables are rebuilt to add needs_attention.
      CREATE TABLE work_items_v3 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'needs_attention', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO work_items_v3 SELECT * FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v3 RENAME TO work_items;
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE stage_tasks_v3 (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        seq INTEGER NOT NULL,
        stage_key TEXT NOT NULL,
        capability TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('blocked', 'ready', 'claimed', 'needs_attention', 'completed', 'failed')),
        owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        error TEXT,
        attention_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, seq)
      );
      INSERT INTO stage_tasks_v3 (id, work_item_id, seq, stage_key, capability, status, owner, lease_expires_at,
                                  attempts, result, error, created_at, updated_at)
        SELECT id, work_item_id, seq, stage_key, capability, status, owner, lease_expires_at,
               attempts, result, error, created_at, updated_at FROM stage_tasks;
      DROP TABLE stage_tasks;
      ALTER TABLE stage_tasks_v3 RENAME TO stage_tasks;
      CREATE INDEX stage_tasks_claimable ON stage_tasks (status, lease_expires_at);

      CREATE TABLE core_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner TEXT NOT NULL,
        pid INTEGER NOT NULL,
        hostname TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 4,
    sql: `
      -- 每次经模型代理的调用一行；金额以「微美元」整数存储，避免浮点累加误差。
      CREATE TABLE model_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        work_item_id TEXT,
        stage_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL,
        -- metered：按响应用量计费；estimated：连接中断等，按部分用量或预留额估算；unmeterable：成功响应却没有用量
        metering TEXT NOT NULL CHECK (metering IN ('metered', 'estimated', 'unmeterable')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX model_usage_project ON model_usage (project_id, id);

      -- 某项目某厂商出现无法计量的响应后被封禁，直到管理员确认解除。
      CREATE TABLE model_blocks (
        project_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, provider)
      );
    `,
  },
  {
    version: 5,
    sql: `
      -- 执行该阶段的 Agent，以及「没有合适 Agent」等等待原因（就绪但无法开始时展示给管理员）
      ALTER TABLE stage_tasks ADD COLUMN agent_id TEXT;
      ALTER TABLE stage_tasks ADD COLUMN waiting_reason TEXT;
      -- 分类 Agent 的结论（JSON），模型输出只作参考，模板由核心按规则确定
      ALTER TABLE work_items ADD COLUMN classification TEXT;
    `,
  },
  {
    version: 6,
    sql: `
      -- 越界请求：依赖代理拒绝的域名，或 Agent 主动申请；不会过期，等管理员批准或拒绝
      CREATE TABLE escalations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('network', 'agent')),
        -- network：被拒绝的主机名；agent：Agent 申请的事项摘要
        subject TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX escalations_status ON escalations (status, created_at);
      CREATE INDEX escalations_stage ON escalations (stage_id);

      -- 依赖代理拒绝的每个目标，按尝试汇总次数，供任务详情展示
      CREATE TABLE network_denials (
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        attempt INTEGER NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        count INTEGER NOT NULL,
        first_at TEXT NOT NULL,
        last_at TEXT NOT NULL,
        PRIMARY KEY (stage_id, attempt, host, port)
      );

      -- 批准网络越界请求后，对该工作项开放的主机
      CREATE TABLE network_grants (
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        host TEXT NOT NULL,
        escalation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (work_item_id, host)
      );
    `,
  },
  {
    version: 7,
    sql: `
      -- 越界请求新增 delivery 类（交付检查未通过）；SQLite 不能修改 CHECK 约束，因此重建表
      CREATE TABLE escalations_v7 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('network', 'agent', 'delivery')),
        subject TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      INSERT INTO escalations_v7 SELECT * FROM escalations;
      DROP TABLE escalations;
      ALTER TABLE escalations_v7 RENAME TO escalations;
      CREATE INDEX escalations_status ON escalations (status, created_at);
      CREATE INDEX escalations_stage ON escalations (stage_id);

      -- 对代码平台的写操作（推送、开 PR）；业务键为 工作项:阶段:尝试:操作，重启后先查询外部状态再决定是否补做
      CREATE TABLE external_operations (
        key TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        kind TEXT NOT NULL CHECK (kind IN ('push', 'pull_request')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
        -- 结果（JSON），例如推送的提交、PR 编号与地址
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- 工作项对应的草稿 PR（JSON：number、url、branch、headSha）
      ALTER TABLE work_items ADD COLUMN pull_request TEXT;
    `,
  },
  {
    version: 8,
    sql: `
      -- 越界请求新增 repair 类（自动修复达到上限，需人工决定是否继续）；重建表以修改 CHECK 约束
      CREATE TABLE escalations_v8 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('network', 'agent', 'delivery', 'repair')),
        subject TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      INSERT INTO escalations_v8 SELECT * FROM escalations;
      DROP TABLE escalations;
      ALTER TABLE escalations_v8 RENAME TO escalations;
      CREATE INDEX escalations_status ON escalations (status, created_at);
      CREATE INDEX escalations_stage ON escalations (stage_id);

      -- 已自动退回研发的次数（只计「测试 / CI 失败 → 退回研发」），人工批准继续后清零
      ALTER TABLE work_items ADD COLUMN repair_rounds INTEGER NOT NULL DEFAULT 0;
      -- 最近一次退回研发的原因，写进下一轮研发的提示词
      ALTER TABLE work_items ADD COLUMN rework_feedback TEXT;

      -- CI 结果：按（工作项, 提交）只记第一次得到的最终结论，重复收到的结果不会改写它
      CREATE TABLE ci_results (
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        sha TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('success', 'failure', 'none')),
        -- 各检查项（JSON 数组：name、conclusion、url）
        checks TEXT NOT NULL,
        preview_url TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (work_item_id, sha)
      );
    `,
  },
  {
    version: 9,
    sql: `
      -- 门禁审批：绑定对象版本（合并门禁即 PR 头提交）；对象变化后旧审批作废；不超时，一直等人决定
      CREATE TABLE gate_approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        gate TEXT NOT NULL CHECK (gate IN ('merge')),
        -- 审批对象（JSON），合并门禁为 { prNumber, prUrl, headSha }
        subject TEXT NOT NULL,
        -- 对象版本：对象变化（例如 PR 有新推送）时旧审批作废
        object_version TEXT NOT NULL,
        -- 证据（JSON）：CI 结论、测试结果、修复轮次等
        evidence TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'stopped', 'superseded')),
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX gate_approvals_stage ON gate_approvals (stage_id, created_at);
      CREATE INDEX gate_approvals_status ON gate_approvals (status, created_at);

      -- 外部操作新增 merge 类；重建表以修改 CHECK 约束
      CREATE TABLE external_operations_v9 (
        key TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        kind TEXT NOT NULL CHECK (kind IN ('push', 'pull_request', 'merge')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO external_operations_v9 SELECT * FROM external_operations;
      DROP TABLE external_operations;
      ALTER TABLE external_operations_v9 RENAME TO external_operations;
    `,
  },
  {
    version: 10,
    sql: `
      -- 门禁新增 release（发布）；外部操作新增 release（触发发布流水线）。SQLite 不能改 CHECK，重建两张表
      CREATE TABLE gate_approvals_v10 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        gate TEXT NOT NULL CHECK (gate IN ('merge', 'release')),
        subject TEXT NOT NULL,
        object_version TEXT NOT NULL,
        evidence TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'stopped', 'superseded')),
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      INSERT INTO gate_approvals_v10 SELECT * FROM gate_approvals;
      DROP TABLE gate_approvals;
      ALTER TABLE gate_approvals_v10 RENAME TO gate_approvals;
      CREATE INDEX gate_approvals_stage ON gate_approvals (stage_id, created_at);
      CREATE INDEX gate_approvals_status ON gate_approvals (status, created_at);

      CREATE TABLE external_operations_v10 (
        key TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        kind TEXT NOT NULL CHECK (kind IN ('push', 'pull_request', 'merge', 'release')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO external_operations_v10 SELECT * FROM external_operations;
      DROP TABLE external_operations;
      ALTER TABLE external_operations_v10 RENAME TO external_operations;
    `,
  },
  {
    version: 11,
    sql: `
      -- 门禁新增 plan（方案审核）。SQLite 不能改 CHECK，重建表
      CREATE TABLE gate_approvals_v11 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        gate TEXT NOT NULL CHECK (gate IN ('plan', 'merge', 'release')),
        subject TEXT NOT NULL,
        object_version TEXT NOT NULL,
        evidence TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'stopped', 'superseded')),
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      INSERT INTO gate_approvals_v11 SELECT * FROM gate_approvals;
      DROP TABLE gate_approvals;
      ALTER TABLE gate_approvals_v11 RENAME TO gate_approvals;
      CREATE INDEX gate_approvals_stage ON gate_approvals (stage_id, created_at);
      CREATE INDEX gate_approvals_status ON gate_approvals (status, created_at);

      -- 产品阶段产物：带版本的 Markdown 方案与澄清问题
      CREATE TABLE product_artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id),
        -- 产生该产物的尝试次数：只有当前尝试的产物能决定阶段去向
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('plan', 'clarification')),
        -- 同一工作项内按种类递增：方案第 N 版、第 N 轮澄清
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        -- 澄清问题与管理员的回答（JSON 字符串数组，一一对应）
        questions TEXT,
        answers TEXT,
        -- 方案恒为 submitted（去向看方案审核）；澄清为 pending / answered，被同阶段更新的产物取代时为 superseded
        status TEXT NOT NULL CHECK (status IN ('submitted', 'pending', 'answered', 'superseded')),
        created_at TEXT NOT NULL,
        answered_at TEXT,
        UNIQUE (work_item_id, kind, version)
      );
      CREATE INDEX product_artifacts_stage ON product_artifacts (stage_id, created_at);
      CREATE INDEX product_artifacts_status ON product_artifacts (kind, status);

      -- 管理员批准的方案（product_artifacts.id）；研发等后续阶段以它为输入
      ALTER TABLE work_items ADD COLUMN approved_plan_id TEXT;
    `,
  },
  {
    version: 12,
    sql: `
      -- Issue 候选：平台 + 仓库稳定 id + Issue 编号唯一，重复同步只更新同一行
      CREATE TABLE issue_candidates (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        -- owner/repo，仅用于展示（仓库改名后以 repo_id 为准）
        repo TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        labels TEXT NOT NULL,
        author TEXT NOT NULL,
        author_role TEXT NOT NULL,
        -- 来源授权：维护者创建或带可信标签（1 / 0）与说明
        source_authorized INTEGER NOT NULL,
        authorization_reason TEXT NOT NULL,
        issue_state TEXT NOT NULL CHECK (issue_state IN ('open', 'closed')),
        -- 源版本：标题、正文、标签与作者授权状态的摘要；变化即为新版本
        source_version TEXT NOT NULL,
        source_updated_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'suggested', 'admitted', 'rejected', 'closed')),
        -- 进入建议区的原因，或待评分卡住的原因
        reason TEXT,
        -- 管理员每要求重评一次 +1；同一源版本同一轮只评一次分
        score_round INTEGER NOT NULL DEFAULT 0,
        work_item_id TEXT REFERENCES work_items (id),
        decided_by TEXT,
        decision_note TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (platform, repo_id, issue_number)
      );
      CREATE INDEX issue_candidates_status ON issue_candidates (project_id, status, created_at);

      -- 评分记录：只追加；管理员的决定不改写评分
      CREATE TABLE candidate_scores (
        id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL REFERENCES issue_candidates (id),
        source_version TEXT NOT NULL,
        round INTEGER NOT NULL,
        score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
        verdict TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (candidate_id, source_version, round)
      );

      -- 每个项目的增量同步游标（最后处理的 Issue 更新时间）
      CREATE TABLE intake_cursors (
        project_id TEXT PRIMARY KEY,
        since TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- 工作项来源（JSON，Issue 准入时记录）与「来源已更新」标记时间
      ALTER TABLE work_items ADD COLUMN source TEXT;
      ALTER TABLE work_items ADD COLUMN source_updated_at TEXT;
    `,
  },
  {
    version: 13,
    sql: `
      -- 各项目的 Issue 准入状态：影子模式（只评分）或自动准入；阈值由管理员确认后写入
      CREATE TABLE intake_states (
        project_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('shadow', 'active')),
        -- 生效的自动准入阈值；影子模式下为空
        threshold INTEGER CHECK (threshold BETWEEN 0 AND 100),
        started_at TEXT NOT NULL,
        activated_at TEXT,
        -- admin：管理员确认；config：配置关闭了影子模式
        activated_by TEXT,
        -- 1 表示跳过影子模式直接使用配置阈值
        skipped INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 14,
    sql: `
      -- 工作项结束时间（清理按它计时）；被管理员停止或拒绝的时间与原因（据此关闭 PR、删除分支）
      ALTER TABLE work_items ADD COLUMN ended_at TEXT;
      ALTER TABLE work_items ADD COLUMN stopped_at TEXT;
      ALTER TABLE work_items ADD COLUMN stop_reason TEXT;
      UPDATE work_items SET ended_at = updated_at WHERE status IN ('completed', 'failed');

      -- 清理操作：业务键唯一（种类:工作项），到期后执行，执行本身幂等，重启后重放不会出错
      CREATE TABLE cleanup_tasks (
        key TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        kind TEXT NOT NULL CHECK (kind IN ('close_pr', 'delete_branch', 'remove_worktrees')),
        due_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        -- 执行进度与结果（JSON），例如已发过关闭说明
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX cleanup_tasks_due ON cleanup_tasks (status, due_at);

      -- 工作项的提交与 diff 摘要：worktree 删除后仍可查看，永久保存
      CREATE TABLE work_item_diffs (
        work_item_id TEXT PRIMARY KEY REFERENCES work_items (id),
        branch TEXT NOT NULL,
        base TEXT NOT NULL,
        head TEXT NOT NULL,
        commits TEXT NOT NULL,
        files TEXT NOT NULL,
        stat TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 15,
    sql: `
      -- 出站通知：业务键唯一（同一件事只通知一次），发送失败按次数重试
      CREATE TABLE notifications (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('decision', 'failed', 'budget', 'released')),
        project_id TEXT NOT NULL,
        work_item_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX notifications_pending ON notifications (status, next_attempt_at);

      -- 通知器已处理到的事件序号：重启后从这里继续，不重发也不漏发
      CREATE TABLE notifier_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 16,
    sql: `
      -- 持有锁的进程启动标识：同机 pid 被无关进程复用（重启电脑、容器内固定 PID 1）时据此识别旧核心已退出
      ALTER TABLE core_lock ADD COLUMN process_started TEXT;
    `,
  },
  {
    version: 17,
    sql: `
      -- 最近一次手动重试时的认领次数：自动重试上限只统计这之后的尝试
      ALTER TABLE stage_tasks ADD COLUMN retry_base INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 18,
    sql: `
      -- 最近一次预算拒绝的预留额及其归属；只用于该阶段的手动重试，不计入已发生费用
      ALTER TABLE stage_tasks ADD COLUMN retry_budget TEXT;
    `,
  },
  {
    version: 19,
    sql: `
      -- 工作项讨论区：管理员与产品经理 Agent 的多轮对话，按工作项内序号排列
      CREATE TABLE discussion_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'agent')),
        -- 回复的 Agent（仅 agent）
        agent_id TEXT,
        body TEXT NOT NULL,
        -- 回复过程中调用的只读工具摘要（JSON 数组，只含工具名与参数，不含读到的内容）
        tool_calls TEXT,
        -- 这条回复提交的方案（product_artifacts.id）
        artifact_id TEXT,
        -- 管理员消息等待回复的状态：pending 回复中 / replied 已回复 / failed 失败（可重试）
        reply_status TEXT CHECK (reply_status IN ('pending', 'replied', 'failed')),
        reply_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, seq)
      );
    `,
  },
  {
    version: 20,
    sql: `
      -- 项目总对话独立于工作项；既有工作项消息及其外键保持不变。
      CREATE TABLE project_discussion_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'agent')),
        agent_id TEXT,
        body TEXT NOT NULL,
        tool_calls TEXT,
        reply_status TEXT CHECK (reply_status IN ('pending', 'replied', 'failed')),
        reply_error TEXT,
        inspection INTEGER NOT NULL DEFAULT 0,
        inspection_commit TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, seq)
      );
      CREATE TABLE project_plans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        message_id TEXT NOT NULL REFERENCES project_discussion_messages(id),
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        tasks TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','changes_requested','superseded')),
        work_items TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        decision_note TEXT,
        UNIQUE(project_id, version)
      );
      ALTER TABLE work_items ADD COLUMN project_plan_id TEXT REFERENCES project_plans(id);
      ALTER TABLE work_items ADD COLUMN dependencies TEXT;
      CREATE TABLE project_suggestions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        message_id TEXT NOT NULL REFERENCES project_discussion_messages(id),
        commit_ref TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL,
        reason TEXT NOT NULL, acceptance TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('proposed','accepted','rejected')),
        work_item_id TEXT REFERENCES work_items(id), created_at TEXT NOT NULL, decided_at TEXT
      );
    `,
  },

  {
    version: 21,
    sql: `
      -- 管理员可将已修复的回环代理误报标记为无效，不产生网络授权。
      CREATE TABLE escalations_v21 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        stage_id TEXT NOT NULL REFERENCES stage_tasks (id), attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('network', 'agent', 'delivery', 'repair')),
        subject TEXT NOT NULL, detail TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'dismissed')),
        decision_note TEXT, created_at TEXT NOT NULL, decided_at TEXT
      );
      INSERT INTO escalations_v21 SELECT * FROM escalations;
      DROP TABLE escalations;
      ALTER TABLE escalations_v21 RENAME TO escalations;
      CREATE INDEX escalations_status ON escalations (status, created_at);
      CREATE INDEX escalations_stage ON escalations (stage_id);
    `,
  },

  { version: 22, sql: `ALTER TABLE stage_tasks ADD COLUMN retry_agent_id TEXT;` },
  { version: 23, sql: `ALTER TABLE model_usage ADD COLUMN connection_id TEXT; ALTER TABLE model_usage ADD COLUMN attempt INTEGER;` },

  {
    version: 24,
    sql: `
      -- 订阅计量（D20）：订阅调用的金额未知，cost_micros 为 NULL（不记作 0）；billing 区分按量与订阅。
      -- SQLite 不能直接去掉 NOT NULL，按原列重建；已有记录全部为按量调用，金额原样保留。
      CREATE TABLE model_usage_v24 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        work_item_id TEXT,
        stage_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER,
        metering TEXT NOT NULL CHECK (metering IN ('metered', 'estimated', 'unmeterable')),
        created_at TEXT NOT NULL,
        connection_id TEXT,
        attempt INTEGER,
        billing TEXT NOT NULL DEFAULT 'metered' CHECK (billing IN ('metered', 'subscription')),
        CHECK ((billing = 'metered') = (cost_micros IS NOT NULL))
      );
      INSERT INTO model_usage_v24 (id, project_id, work_item_id, stage_id, provider, model, status_code, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_micros, metering, created_at, connection_id, attempt)
      SELECT id, project_id, work_item_id, stage_id, provider, model, status_code, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_micros, metering, created_at, connection_id, attempt FROM model_usage;
      DROP TABLE model_usage;
      ALTER TABLE model_usage_v24 RENAME TO model_usage;
      CREATE INDEX model_usage_project ON model_usage (project_id, id);
    `,
  },

  {
    version: 25,
    sql: `
      -- 只统计不限额（D21）：费用按官方价折算，没有单价的调用 cost_micros 为 NULL；不再区分按量 / 订阅，去掉 billing 列。
      -- billing 列被 CHECK 引用，不能直接 DROP COLUMN，按原列重建；金额、用量与归属原样保留。
      -- model_blocks 与 stage_tasks.retry_budget 不再生效，保留以便审计历史。
      CREATE TABLE model_usage_v25 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        work_item_id TEXT,
        stage_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER,
        metering TEXT NOT NULL CHECK (metering IN ('metered', 'estimated', 'unmeterable')),
        created_at TEXT NOT NULL,
        connection_id TEXT,
        attempt INTEGER
      );
      INSERT INTO model_usage_v25 SELECT id, project_id, work_item_id, stage_id, provider, model, status_code, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_micros, metering, created_at, connection_id, attempt FROM model_usage;
      DROP TABLE model_usage;
      ALTER TABLE model_usage_v25 RENAME TO model_usage;
      CREATE INDEX model_usage_project ON model_usage (project_id, id);
      CREATE INDEX model_usage_attempt ON model_usage (stage_id, attempt);

      -- 执行异常提醒：每个阶段的每次尝试最多一条
      CREATE TABLE usage_alerts (
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        work_item_id TEXT,
        cost_micros INTEGER NOT NULL,
        tokens INTEGER NOT NULL,
        unpriced_calls INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (stage_id, attempt)
      );
    `,
  },


  // 发布时按阶段能力指定的执行 Agent（JSON：能力 → Agent id）；只用于各阶段的第一次认领（#90）
  { version: 26, sql: `ALTER TABLE work_items ADD COLUMN requested_agents TEXT;` },

  // 飞书入站（D22 / #104）：通知卡片的消息 id（操作后更新卡片）、澄清的作答人、入站事件登记（重复投递只处理一次）
  {
    version: 27,
    sql: `
      ALTER TABLE notifications ADD COLUMN channel_message_id TEXT;
      ALTER TABLE product_artifacts ADD COLUMN answered_by TEXT;
      CREATE TABLE inbound_events (
        event_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        open_id TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },

  // 澄清问题的单选选项（JSON，与问题一一对应，无选项为 null）与回答来源（recommended / option / custom）（#120）
  {
    version: 28,
    sql: `
      ALTER TABLE product_artifacts ADD COLUMN question_options TEXT;
      ALTER TABLE product_artifacts ADD COLUMN answer_kinds TEXT;
    `,
  },

  // 越界请求的决定人：桌面端为 admin，飞书为 feishu:<显示名>（D22 / #106）；旧记录为空
  { version: 29, sql: `ALTER TABLE escalations ADD COLUMN decided_by TEXT;` },

  // 工作项的发布人：在飞书发布的记为 feishu:<显示名>（#105）；桌面端发布与旧记录为空
  { version: 30, sql: `ALTER TABLE work_items ADD COLUMN published_by TEXT;` },

  // 远端机器（D24 / #110）：机器凭证与一次性加入码只存 SHA-256 哈希；projects 为 JSON 数组，NULL 表示全部项目；
  // status 为守护进程最近一次自检（JSON）
  {
    version: 31,
    sql: `
      CREATE TABLE worker_machines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        credential_hash TEXT NOT NULL UNIQUE,
        max_concurrency INTEGER NOT NULL,
        projects TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        last_seen_at TEXT,
        status TEXT
      );
      CREATE TABLE worker_join_codes (
        code_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        max_concurrency INTEGER NOT NULL,
        projects TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        machine_id TEXT
      );
    `,
  },

  // 归档已结束的任务：只是从看板收起，不改变状态与清理计时；为空表示未归档
  { version: 32, sql: `ALTER TABLE work_items ADD COLUMN archived_at TEXT;` },
  // PC-01: durable coordination inbox/actions; project attribution remains unchanged.
  { version: 33, sql: `
      ALTER TABLE work_items ADD COLUMN input_revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE work_items ADD COLUMN control_version INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE coordination_conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, agent_id TEXT NOT NULL,
        project_ids TEXT NOT NULL, work_item_ids TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE coordination_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL REFERENCES coordination_conversations(id),
        role TEXT NOT NULL CHECK(role IN ('admin','agent','system')), body TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'discuss' CHECK(intent IN ('discuss','delegate')),
        status TEXT NOT NULL CHECK(status IN ('queued','processing','replied','failed')),
        actor TEXT NOT NULL, client_key TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL,
        UNIQUE(conversation_id, client_key)
      );
      CREATE TABLE coordination_actions (
        message_id TEXT PRIMARY KEY REFERENCES coordination_messages(id),
        kind TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        result TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE coordination_receipts (
        conversation_id TEXT NOT NULL REFERENCES coordination_conversations(id),
        object_key TEXT NOT NULL, PRIMARY KEY(conversation_id, object_key)
      );
      CREATE TABLE model_usage_v33 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT,
        work_item_id TEXT,
        stage_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER,
        metering TEXT NOT NULL CHECK (metering IN ('metered', 'estimated', 'unmeterable')),
        created_at TEXT NOT NULL,
        connection_id TEXT,
        attempt INTEGER,
        scope TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('project','coordination')),
        conversation_id TEXT,
        message_id TEXT,
        CHECK ((scope = 'project' AND project_id IS NOT NULL) OR (scope = 'coordination' AND project_id IS NULL AND conversation_id IS NOT NULL AND message_id IS NOT NULL AND connection_id IS NOT NULL))
      );

      INSERT INTO model_usage_v33 (id,project_id,work_item_id,stage_id,provider,model,status_code,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_micros,metering,created_at,connection_id,attempt)
      SELECT id,project_id,work_item_id,stage_id,provider,model,status_code,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_micros,metering,created_at,connection_id,attempt FROM model_usage;
      DROP TABLE model_usage;
      ALTER TABLE model_usage_v33 RENAME TO model_usage;
      CREATE INDEX model_usage_project ON model_usage(project_id,id);
      CREATE INDEX model_usage_attempt ON model_usage(stage_id,attempt);
  ` },
  // PC-02（#143）：运行中纠正。指令先建立阻挡（控制版本 +1、暂停），确认旧执行退出后才载入新输入版本
  { version: 34, sql: `
      CREATE TABLE work_item_instructions (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        -- 调用方的幂等键：同键同内容返回原指令，同键不同内容冲突
        client_key TEXT NOT NULL,
        body TEXT NOT NULL,
        -- constraint：补充约束，确认退出后直接载入；replan：改变方案，确认退出后等管理员批准差异
        mode TEXT NOT NULL CHECK (mode IN ('constraint', 'replan')),
        actor TEXT NOT NULL,
        -- 本指令建立的控制版本；之前认领的尝试据此判为过期
        control_version INTEGER NOT NULL,
        -- 载入后的输入版本；应用前为空
        input_revision INTEGER,
        status TEXT NOT NULL CHECK (status IN ('pausing', 'awaiting_approval', 'applied', 'loaded', 'verified', 'rejected', 'superseded')),
        -- 被中止的尝试（没有在执行的尝试时为空）
        stopped_stage_id TEXT,
        stopped_attempt INTEGER,
        -- 最近一次没能确认旧执行退出的原因；确认后清除
        exit_error TEXT,
        exit_confirmed_at TEXT,
        -- 载入本指令的新尝试；已合并 / 已发布的任务改为修正任务时，载入的是修正任务
        target_work_item_id TEXT NOT NULL REFERENCES work_items(id),
        loaded_stage_id TEXT,
        loaded_attempt INTEGER,
        verified_note TEXT,
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, client_key)
      );
      CREATE INDEX work_item_instructions_target ON work_item_instructions (target_work_item_id, status);
      -- 正在应用的指令：非空时该任务不能被认领，旧尝试的结果也不能推进
      ALTER TABLE work_items ADD COLUMN paused_by_instruction TEXT;
      -- 纠正次数，与故障重试（retry_base / attempts）分开统计
      ALTER TABLE work_items ADD COLUMN correction_count INTEGER NOT NULL DEFAULT 0;
      -- 修正任务的来源：已合并 / 已发布后才收到纠正的原任务
      ALTER TABLE work_items ADD COLUMN corrects_work_item_id TEXT;
      -- 认领时依据的输入版本与控制版本；迁移前的认领为空，按初始版本 1 处理
      ALTER TABLE stage_tasks ADD COLUMN input_revision INTEGER;
      ALTER TABLE stage_tasks ADD COLUMN control_version INTEGER;
  ` },
  // PC-04（#145）：远端尝试的运行中纠正。停止命令持久化，守护进程确认容器停止后回执；
  // 回执只确认「这台机器上的这次尝试已停止」，与结果上传走不同的路径，不会让作废的结果重新有效
  { version: 35, sql: `
      CREATE TABLE remote_stop_requests (
        -- 尝试标识（阶段 id + 尝试号），与指派给守护进程的 key 相同
        attempt_key TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        -- 发出停止命令时工作项的控制版本；回执必须带同一版本
        control_version INTEGER NOT NULL,
        reason TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        confirmed_at TEXT,
        -- 回执（JSON）：未提交文件是否保留、保留在那台机器上的位置、分支头
        receipt TEXT
      );
      CREATE INDEX remote_stop_requests_machine ON remote_stop_requests (machine_id, confirmed_at);
      -- 旧执行实际停在哪里：远端未提交的文件留在那台机器上，不是核心副本
      ALTER TABLE work_item_instructions ADD COLUMN exit_location TEXT;
  ` },
  // PC-04（#145）：任务可绑定一台远端机器；绑定后 CLI 阶段只派给它，离线时等待，不退回本机或别的机器
  { version: 36, sql: `ALTER TABLE work_items ADD COLUMN machine_id TEXT;` },
  // PC-03（#144）：任务关系。context 把来源任务固定版本的结论交给目标（不阻止执行），
  // depends_on 让目标等来源完整完成；可以跨项目。旧的同项目 dependencies 数组语义不变
  { version: 37, sql: `
      CREATE TABLE work_item_relations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('context', 'depends_on')),
        source_work_item_id TEXT NOT NULL REFERENCES work_items(id),
        target_work_item_id TEXT NOT NULL REFERENCES work_items(id),
        reason TEXT NOT NULL,
        -- admin：管理员明确安排；coordination：总协调识别的技术依赖（须附依据）
        origin TEXT NOT NULL CHECK (origin IN ('admin', 'coordination')),
        evidence TEXT,
        actor TEXT NOT NULL,
        -- 调用方的幂等键（总协调为 coordination:<消息 id>）
        client_key TEXT UNIQUE,
        -- awaiting_decision：会改变目标、优先级或交付承诺，等管理员批准；生效前不阻止也不送达
        status TEXT NOT NULL CHECK (status IN ('awaiting_decision', 'active', 'rejected', 'removed')),
        decided_by TEXT,
        decision_note TEXT,
        -- context：来源结论的固定版本（来源任务完成后固定；目标载入后不再替换）
        pinned_stage_id TEXT,
        pinned_attempt INTEGER,
        pinned_digest TEXT,
        pinned_summary TEXT,
        pinned_at TEXT,
        -- 目标已载入后来源又产生了不同的结论：只标记，不替换
        source_changed_at TEXT,
        -- 已送达：目标的哪次尝试载入了哪个版本
        delivered_stage_id TEXT,
        delivered_attempt INTEGER,
        delivered_input_revision INTEGER,
        delivered_digest TEXT,
        delivered_at TEXT,
        -- 已采用：目标在结果里声明 CONTEXT_USED 的那次尝试与原文
        adopted_stage_id TEXT,
        adopted_attempt INTEGER,
        adopted_evidence TEXT,
        adopted_at TEXT,
        removed_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX work_item_relations_pair ON work_item_relations (kind, source_work_item_id, target_work_item_id)
        WHERE status IN ('awaiting_decision', 'active');
      CREATE INDEX work_item_relations_target ON work_item_relations (target_work_item_id, status);
      CREATE INDEX work_item_relations_source ON work_item_relations (source_work_item_id, status);
      -- 每次尝试的输入清单：输入版本与载入的资料固定版本（执行结果据此说明用了哪些输入）
      ALTER TABLE stage_tasks ADD COLUMN input_manifest TEXT;
  ` },
  // PC-05（#146）：持续跟进而不持续打扰。全局暂停持久化；关联任务失败或无具体决定的待人处理时，
  // 按「对话 + 对象键」只登记一次后台跟进（只读推荐，不执行写动作）；管理员消息可带介入标签
  { version: 38, sql: `
      CREATE TABLE coordination_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused_at TEXT,
        paused_by TEXT,
        pause_reason TEXT
      );
      CREATE TABLE coordination_followups (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES coordination_conversations(id),
        -- 与回流回执相同的对象键：同一对象同一状态只跟进一次（重启、重复事件、快照补齐都不重复）
        object_key TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        trigger TEXT NOT NULL CHECK (trigger IN ('failed', 'needs_attention')),
        -- merged：同一任务有更新的跟进时合并，不再单独推理
        status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'done', 'failed', 'merged')),
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (conversation_id, object_key)
      );
      CREATE INDEX coordination_followups_status ON coordination_followups (status, created_at);
      -- 管理员消息的介入标签：urge 催办、context 背景转述、approval 审批、intervention 故障介入、other 其他
      ALTER TABLE coordination_messages ADD COLUMN label TEXT CHECK (label IN ('urge', 'context', 'approval', 'intervention', 'other'));
      -- auto：由协调动作推断；admin：管理员标注
      ALTER TABLE coordination_messages ADD COLUMN label_source TEXT CHECK (label_source IN ('auto', 'admin'));
  ` },
  // 偃师大厅 L3：常驻的总管对话、每条消息的项目范围、写动作的提议卡（确认后才执行）
  { version: 39, sql: `
      ALTER TABLE coordination_state ADD COLUMN main_conversation_id TEXT REFERENCES coordination_conversations(id);
      ALTER TABLE coordination_messages ADD COLUMN scope_project_id TEXT;
      CREATE TABLE coordination_proposals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES coordination_conversations(id),
        -- 每条消息最多一个写动作，所以最多一张提议
        message_id TEXT NOT NULL UNIQUE REFERENCES coordination_messages(id),
        kind TEXT NOT NULL CHECK (kind IN ('publish', 'instruct', 'relate')),
        input TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'confirmed', 'declined', 'failed')),
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE INDEX coordination_proposals_conversation ON coordination_proposals (conversation_id, created_at);
  ` },
  // 偃师大厅 L4：总管对每组待决定事项的处理建议。version 是组内对象及其版本的摘要，
  // advised_version 是已写好的建议所对应的版本；两者不同即「总管还没看过最新版本」
  { version: 40, sql: `
      CREATE TABLE coordination_advice (
        group_key TEXT PRIMARY KEY CHECK (group_key IN ('merge-ready', 'merge', 'release', 'plan', 'clarification', 'escalation')),
        version TEXT NOT NULL,
        objects TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'done', 'failed')),
        advised_version TEXT,
        text TEXT,
        basis TEXT,
        ordering TEXT,
        error TEXT,
        updated_at TEXT NOT NULL
      );
  ` },
  // 偃师大厅 L7：审批规则（总管代办）。规则按项目逐条打开，默认全部关闭；锁定的类别不在规则表里。
  // 代办先登记为 scheduled，到 execute_at 再核对一次条件才执行，期间可以撤销；决定人记为 policy:<规则>
  { version: 41, sql: `
      CREATE TABLE approval_policies (
        project_id TEXT NOT NULL,
        rule TEXT NOT NULL CHECK (rule IN ('clarification', 'merge-low-risk', 'escalation-known-host', 'blocked-retry')),
        enabled INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (project_id, rule)
      );
      CREATE TABLE policy_actions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        rule TEXT NOT NULL,
        -- 对象及其版本：同一对象同一版本只代办一次（门禁含对象版本、澄清含轮次、受阻重试按阶段只一次）
        object_key TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL CHECK (action IN ('approve-gate', 'approve-escalation', 'retry', 'answer')),
        target_id TEXT NOT NULL,
        input TEXT,
        -- 命中的条件（给人看的文字）与当时的证据快照
        conditions TEXT NOT NULL,
        evidence TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'done', 'revoked', 'skipped')),
        execute_at TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE INDEX policy_actions_status ON policy_actions (status, execute_at);
      CREATE INDEX policy_actions_work_item ON policy_actions (work_item_id, created_at);
  ` },
  // PC-07 第二片：人直接接管一次执行。只对接管时的那次尝试有效（takeover_attempt = attempts 且仍在执行）；
  // 交还时清空。不改控制版本：接管的尝试仍是当前尝试，它交还后的结论照常推进
  { version: 42, sql: `
      ALTER TABLE stage_tasks ADD COLUMN takeover_by TEXT;
      ALTER TABLE stage_tasks ADD COLUMN takeover_at TEXT;
      ALTER TABLE stage_tasks ADD COLUMN takeover_attempt INTEGER;
  ` },
  // PC-07 第五片：接着上一次执行的会话。受阻时登记续接请求（续接哪次尝试、谁申请），认领时转成这次尝试的 resumed_from，
  // 同时把接管记到申请人名下；请求只用一次，之后的自动重跑是全新的会话
  { version: 43, sql: `
      ALTER TABLE stage_tasks ADD COLUMN resume_request_attempt INTEGER;
      ALTER TABLE stage_tasks ADD COLUMN resume_request_by TEXT;
      ALTER TABLE stage_tasks ADD COLUMN resumed_from INTEGER;
  ` },
  // 驾驶舱本机会话：新建时选择并固定该工作项的有效 Claude 权限模式；旧工作项保持 NULL。
  { version: 44, sql: `ALTER TABLE work_items ADD COLUMN permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk'));` },
  // 驾驶舱介入统计：以可幂等来源键记录人实际做过的事，与完整事件流分开查询。
  { version: 45, sql: `
      CREATE TABLE interventions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT REFERENCES stage_tasks(id),
        attempt INTEGER,
        agent_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('called', 'proactive', 'acceptance', 'handoff', 'escape')),
        subtype TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX interventions_project_time ON interventions(project_id, created_at);
      CREATE INDEX interventions_work_item ON interventions(work_item_id, created_at);
  ` },
  // 介入分类可手动更正：保留原记录，新增一条 supersedes 记录作为当前有效分类。
  { version: 46, sql: `
      ALTER TABLE interventions ADD COLUMN supersedes_id INTEGER REFERENCES interventions(id);
      CREATE INDEX interventions_supersedes ON interventions(supersedes_id);
  ` },
  // 驾驶舱接入 agy：权限模式由引擎决定，扩展旧 Claude-only CHECK 约束；数据列保持兼容。
  { version: 47, sql: `
      CREATE TABLE work_items_v47 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'needs_attention', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        classification TEXT,
        pull_request TEXT,
        repair_rounds INTEGER NOT NULL DEFAULT 0,
        rework_feedback TEXT,
        approved_plan_id TEXT,
        source TEXT,
        source_updated_at TEXT,
        ended_at TEXT,
        stopped_at TEXT,
        stop_reason TEXT,
        project_plan_id TEXT REFERENCES project_plans(id),
        dependencies TEXT,
        requested_agents TEXT,
        published_by TEXT,
        archived_at TEXT,
        input_revision INTEGER NOT NULL DEFAULT 1,
        control_version INTEGER NOT NULL DEFAULT 1,
        paused_by_instruction TEXT,
        correction_count INTEGER NOT NULL DEFAULT 0,
        corrects_work_item_id TEXT,
        machine_id TEXT,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk', 'accept-edits', 'plan'))
      );
      INSERT INTO work_items_v47 SELECT id, project_id, template, title, goal, background, status, created_at, updated_at,
        classification, pull_request, repair_rounds, rework_feedback, approved_plan_id, source, source_updated_at,
        ended_at, stopped_at, stop_reason, project_plan_id, dependencies, requested_agents, published_by, archived_at,
        input_revision, control_version, paused_by_instruction, correction_count, corrects_work_item_id, machine_id, permission_mode
        FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v47 RENAME TO work_items;
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE interventions_v47 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT REFERENCES stage_tasks(id),
        attempt INTEGER,
        agent_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('called', 'proactive', 'acceptance', 'handoff', 'escape')),
        subtype TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk', 'accept-edits', 'plan')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        supersedes_id INTEGER REFERENCES interventions_v47(id)
      );
      INSERT INTO interventions_v47 SELECT id, source_key, project_id, work_item_id, stage_id, attempt, agent_id, category, subtype, permission_mode, actor, reason, created_at, supersedes_id FROM interventions;
      DROP TABLE interventions;
      ALTER TABLE interventions_v47 RENAME TO interventions;
      CREATE INDEX interventions_project_time ON interventions(project_id, created_at);
      CREATE INDEX interventions_work_item ON interventions(work_item_id, created_at);
      CREATE INDEX interventions_supersedes ON interventions(supersedes_id);
  ` },
  // Codex 本机会话使用原生审批策略；只追加迁移，保留已有介入更正链与外键。
  { version: 48, sql: `
      CREATE TABLE work_items_v48 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'needs_attention', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        classification TEXT,
        pull_request TEXT,
        repair_rounds INTEGER NOT NULL DEFAULT 0,
        rework_feedback TEXT,
        approved_plan_id TEXT,
        source TEXT,
        source_updated_at TEXT,
        ended_at TEXT,
        stopped_at TEXT,
        stop_reason TEXT,
        project_plan_id TEXT REFERENCES project_plans(id),
        dependencies TEXT,
        requested_agents TEXT,
        published_by TEXT,
        archived_at TEXT,
        input_revision INTEGER NOT NULL DEFAULT 1,
        control_version INTEGER NOT NULL DEFAULT 1,
        paused_by_instruction TEXT,
        correction_count INTEGER NOT NULL DEFAULT 0,
        corrects_work_item_id TEXT,
        machine_id TEXT,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never'))
      );
      INSERT INTO work_items_v48 SELECT id, project_id, template, title, goal, background, status, created_at, updated_at,
        classification, pull_request, repair_rounds, rework_feedback, approved_plan_id, source, source_updated_at,
        ended_at, stopped_at, stop_reason, project_plan_id, dependencies, requested_agents, published_by, archived_at,
        input_revision, control_version, paused_by_instruction, correction_count, corrects_work_item_id, machine_id, permission_mode
        FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v48 RENAME TO work_items;
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE interventions_v48 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT REFERENCES stage_tasks(id),
        attempt INTEGER,
        agent_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('called', 'proactive', 'acceptance', 'handoff', 'escape')),
        subtype TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('auto', 'default', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        supersedes_id INTEGER REFERENCES interventions_v48(id)
      );
      INSERT INTO interventions_v48 SELECT id, source_key, project_id, work_item_id, stage_id, attempt, agent_id, category, subtype, permission_mode, actor, reason, created_at, supersedes_id FROM interventions;
      DROP TABLE interventions;
      ALTER TABLE interventions_v48 RENAME TO interventions;
      CREATE INDEX interventions_project_time ON interventions(project_id, created_at);
      CREATE INDEX interventions_work_item ON interventions(work_item_id, created_at);
      CREATE INDEX interventions_supersedes ON interventions(supersedes_id);
  ` },
  { version: 49, sql: `
      ALTER TABLE work_items ADD COLUMN session_source TEXT;
      CREATE UNIQUE INDEX work_items_session_handoff_request
        ON work_items(json_extract(session_source, '$.requestId')) WHERE session_source IS NOT NULL;
  ` },
  // 驾驶舱统一三档权限（default / auto / bypassPermissions），放宽 CHECK 约束并保留历史枚举兼容。
  { version: 50, sql: `
      CREATE TABLE work_items_v50 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'needs_attention', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        classification TEXT,
        pull_request TEXT,
        repair_rounds INTEGER NOT NULL DEFAULT 0,
        rework_feedback TEXT,
        approved_plan_id TEXT,
        source TEXT,
        source_updated_at TEXT,
        ended_at TEXT,
        stopped_at TEXT,
        stop_reason TEXT,
        project_plan_id TEXT REFERENCES project_plans(id),
        dependencies TEXT,
        requested_agents TEXT,
        published_by TEXT,
        archived_at TEXT,
        input_revision INTEGER NOT NULL DEFAULT 1,
        control_version INTEGER NOT NULL DEFAULT 1,
        paused_by_instruction TEXT,
        correction_count INTEGER NOT NULL DEFAULT 0,
        corrects_work_item_id TEXT,
        machine_id TEXT,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('default', 'auto', 'bypassPermissions', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never', 'untrusted')),
        session_source TEXT
      );
      INSERT INTO work_items_v50 SELECT id, project_id, template, title, goal, background, status, created_at, updated_at,
        classification, pull_request, repair_rounds, rework_feedback, approved_plan_id, source, source_updated_at,
        ended_at, stopped_at, stop_reason, project_plan_id, dependencies, requested_agents, published_by, archived_at,
        input_revision, control_version, paused_by_instruction, correction_count, corrects_work_item_id, machine_id, permission_mode,
        session_source
        FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v50 RENAME TO work_items;
      CREATE INDEX work_items_project ON work_items (project_id, created_at);
      CREATE UNIQUE INDEX work_items_session_handoff_request
        ON work_items(json_extract(session_source, '$.requestId')) WHERE session_source IS NOT NULL;

      CREATE TABLE interventions_v50 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT REFERENCES stage_tasks(id),
        attempt INTEGER,
        agent_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('called', 'proactive', 'acceptance', 'handoff', 'escape')),
        subtype TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('default', 'auto', 'bypassPermissions', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never', 'untrusted')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        supersedes_id INTEGER REFERENCES interventions_v50(id)
      );
      INSERT INTO interventions_v50 SELECT id, source_key, project_id, work_item_id, stage_id, attempt, agent_id, category, subtype, permission_mode, actor, reason, created_at, supersedes_id FROM interventions;
      DROP TABLE interventions;
      ALTER TABLE interventions_v50 RENAME TO interventions;
      CREATE INDEX interventions_project_time ON interventions(project_id, created_at);
      CREATE INDEX interventions_work_item ON interventions(work_item_id, created_at);
      CREATE INDEX interventions_supersedes ON interventions(supersedes_id);
  ` },
  // v51：本机驾驶舱会话可选初始模型（不设 CHECK，兼容自定义与新模型）
  { version: 51, sql: `ALTER TABLE work_items ADD COLUMN model TEXT;` },
  // v52：驾驶舱会话开始时带的附件（公开信息的 JSON 数组；内容在数据目录 attachments/ 里）
  { version: 52, sql: `ALTER TABLE work_items ADD COLUMN attachments TEXT;` },
  // v53：本机驾驶舱会话可选初始思考强度（low/medium/high/xhigh/max/ultra 等，空表示跟随模型默认）
  { version: 53, sql: `ALTER TABLE work_items ADD COLUMN effort TEXT;` },
  // v54：驾驶舱会话软删除标记（保留外键与事件审计一致；列表与介入统计排除已删除会话）
  { version: 54, sql: `ALTER TABLE work_items ADD COLUMN deleted_at TEXT;` },
  // v55：驾驶舱会话启动时显式引用的 Skill（JSON 数组，含 name/path/displayName/scope）
  { version: 55, sql: `ALTER TABLE work_items ADD COLUMN skills TEXT;` },
  // v56：本机驾驶舱会话工作区模式（local / worktree）、可选基准分支与工作区防淘汰锁定（WT-01）
  {
    version: 56,
    sql: `
      ALTER TABLE work_items ADD COLUMN workspace_mode TEXT;
      ALTER TABLE work_items ADD COLUMN workspace_base_ref TEXT;
      ALTER TABLE work_items ADD COLUMN worktree_pinned INTEGER NOT NULL DEFAULT 0;
    `,
  },
  // v57：驾驶舱本地优先项目注册表（LP-01）：支持热添加、别名重命名、排序、Worktree 钩子覆写与软移除/同路径恢复
  {
    version: 57,
    sql: `
      CREATE TABLE local_projects (
        id TEXT PRIMARY KEY,
        workspace_dir TEXT NOT NULL,
        canonical_dir TEXT NOT NULL,
        name TEXT NOT NULL,
        custom_name INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        worktree_setup_command TEXT,
        worktree_cleanup_command TEXT,
        source TEXT NOT NULL DEFAULT 'cockpit' CHECK (source IN ('cockpit', 'config')),
        hidden_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_local_projects_canonical_dir ON local_projects(canonical_dir);
      CREATE INDEX idx_local_projects_visible_order ON local_projects(hidden_at, sort_order, created_at);
    `,
  },
  // v58：驾驶舱引擎扫描、多账号池、项目级账号策略与会话级账号绑定（AP-01）
  {
    version: 58,
    sql: `
      CREATE TABLE local_engines (
        engine TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'builtin' CHECK (kind IN ('builtin', 'custom-acp')),
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        custom_command_json TEXT,
        custom_env_json TEXT,
        active_account_id TEXT,
        rotation_enabled INTEGER NOT NULL DEFAULT 0,
        rotation_strategy TEXT NOT NULL DEFAULT 'priority' CHECK (rotation_strategy IN ('priority', 'quota')),
        rotation_preempt_percent INTEGER,
        tos_acknowledged_at TEXT,
        last_detected_path TEXT,
        last_detected_version TEXT,
        last_scanned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE local_accounts (
        id TEXT PRIMARY KEY,
        engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('host_default', 'oauth', 'relay', 'api_key')),
        label TEXT NOT NULL,
        account_key TEXT,
        account_label TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        route_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (route_kind IN ('official', 'relay', 'api-key', 'unknown')),
        route_label TEXT,
        base_url TEXT,
        auth_mode TEXT,
        config_json TEXT,
        secret_ref TEXT,
        status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('unauthenticated', 'ready', 'cooling', 'auth_expired')),
        cooldown_until TEXT,
        cooldown_reason TEXT,
        last_error TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_local_accounts_engine_order ON local_accounts(engine, enabled, sort_order, created_at);

      CREATE TABLE local_project_account_policies (
        project_id TEXT NOT NULL,
        engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit', 'pin', 'allowlist')),
        allowed_account_ids_json TEXT,
        block_relays INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, engine)
      );

      ALTER TABLE work_items ADD COLUMN account_id TEXT;
      ALTER TABLE work_items ADD COLUMN account_pinned INTEGER NOT NULL DEFAULT 0;
    `,
  },
  { version: 59, sql: `ALTER TABLE local_accounts ADD COLUMN credential_slot TEXT;` },
  { version: 60, sql: `ALTER TABLE work_items ADD COLUMN goal_mode_json TEXT;` },
  // v61：驾驶舱三引擎自主协作与主从子会话编排（CD-01）
  {
    version: 61,
    sql: `
      ALTER TABLE work_items ADD COLUMN collaboration_json TEXT;
      ALTER TABLE work_items ADD COLUMN parent_work_item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE;
      CREATE INDEX idx_work_items_parent ON work_items(parent_work_item_id) WHERE parent_work_item_id IS NOT NULL;

      CREATE TABLE session_delegations (
        id TEXT PRIMARY KEY,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        parent_stage_id TEXT NOT NULL,
        parent_attempt INTEGER NOT NULL,
        parent_round_number INTEGER NOT NULL,
        chain_id TEXT NOT NULL,
        chain_seq INTEGER NOT NULL,
        depth INTEGER NOT NULL DEFAULT 1,
        child_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        child_stage_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        target_engine TEXT NOT NULL,
        target_model TEXT,
        effective_permission_mode TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('readonly', 'write')),
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        focus_files_json TEXT,
        include_parent_context INTEGER NOT NULL DEFAULT 0,
        continued_from_run INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_approval', 'rate_limited', 'completed', 'needs_clarification', 'failed', 'cancelled')),
        delivered_to_parent INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT,
        before_tree TEXT,
        after_tree TEXT,
        changed_files_count INTEGER NOT NULL DEFAULT 0,
        readonly_breach_json TEXT,
        conclusion TEXT,
        error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        client_request_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        long_run_reminded_at TEXT,
        UNIQUE(parent_stage_id, client_request_id)
      );
      CREATE INDEX idx_session_delegations_parent ON session_delegations(parent_work_item_id, created_at);
      CREATE INDEX idx_session_delegations_child ON session_delegations(child_work_item_id);
      CREATE INDEX idx_session_delegations_active ON session_delegations(status)
        WHERE status IN ('queued', 'running', 'waiting_approval', 'rate_limited');

      CREATE TABLE session_collaboration_chains (
        chain_id TEXT PRIMARY KEY,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        used_count INTEGER NOT NULL DEFAULT 0,
        max_limit INTEGER NOT NULL DEFAULT 6,
        auto_resume_paused INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_session_collab_chains_parent ON session_collaboration_chains(parent_work_item_id, created_at);

      CREATE TABLE interventions_v61 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id),
        stage_id TEXT REFERENCES stage_tasks(id),
        attempt INTEGER,
        agent_id TEXT,
        category TEXT NOT NULL CHECK (category IN ('called', 'proactive', 'acceptance', 'handoff', 'escape', 'auto_delegation')),
        subtype TEXT NOT NULL,
        permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('default', 'auto', 'bypassPermissions', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never', 'untrusted')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        supersedes_id INTEGER REFERENCES interventions_v61(id)
      );
      INSERT INTO interventions_v61 SELECT id, source_key, project_id, work_item_id, stage_id, attempt, agent_id, category, subtype, permission_mode, actor, reason, created_at, supersedes_id FROM interventions;
      DROP TABLE interventions;
      ALTER TABLE interventions_v61 RENAME TO interventions;
      CREATE INDEX interventions_project_time ON interventions(project_id, created_at);
      CREATE INDEX interventions_work_item ON interventions(work_item_id, created_at);
      CREATE INDEX interventions_supersedes ON interventions(supersedes_id);
    `,
  },
  {
    version: 62,
    sql: `
      CREATE TABLE session_delegations_v62 (
        id TEXT PRIMARY KEY,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        parent_stage_id TEXT NOT NULL,
        parent_attempt INTEGER NOT NULL,
        parent_round_number INTEGER NOT NULL,
        chain_id TEXT NOT NULL,
        chain_seq INTEGER NOT NULL,
        depth INTEGER NOT NULL DEFAULT 1,
        child_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        child_stage_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        target_engine TEXT NOT NULL,
        target_model TEXT,
        effective_permission_mode TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('readonly', 'write')),
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        focus_files_json TEXT,
        include_parent_context INTEGER NOT NULL DEFAULT 0,
        continued_from_run INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed', 'completed', 'needs_clarification', 'failed', 'cancelled')),
        delivered_to_parent INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT,
        before_tree TEXT,
        after_tree TEXT,
        changed_files_count INTEGER NOT NULL DEFAULT 0,
        readonly_breach_json TEXT,
        readonly_verification TEXT,
        conclusion TEXT,
        error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        client_request_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        long_run_reminded_at TEXT,
        UNIQUE(parent_stage_id, client_request_id)
      );
      INSERT INTO session_delegations_v62 (
        id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number,
        chain_id, chain_seq, depth, child_work_item_id, child_stage_id,
        target_agent_id, target_engine, target_model, effective_permission_mode, mode,
        title, instruction, focus_files_json, include_parent_context, continued_from_run,
        status, delivered_to_parent, delivered_at, before_tree, after_tree,
        changed_files_count, readonly_breach_json, conclusion, error, consecutive_failures,
        client_request_id, created_at, started_at, finished_at, long_run_reminded_at
      )
      SELECT
        id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number,
        chain_id, chain_seq, depth, child_work_item_id, child_stage_id,
        target_agent_id, target_engine, target_model, effective_permission_mode, mode,
        title, instruction, focus_files_json, include_parent_context, continued_from_run,
        status, delivered_to_parent, delivered_at, before_tree, after_tree,
        changed_files_count, readonly_breach_json, conclusion, error, consecutive_failures,
        client_request_id, created_at, started_at, finished_at, long_run_reminded_at
      FROM session_delegations;
      DROP TABLE session_delegations;
      ALTER TABLE session_delegations_v62 RENAME TO session_delegations;
      CREATE INDEX idx_session_delegations_parent ON session_delegations(parent_work_item_id, created_at);
      CREATE INDEX idx_session_delegations_child ON session_delegations(child_work_item_id);
      CREATE INDEX idx_session_delegations_active ON session_delegations(status)
        WHERE status IN ('queued', 'running', 'waiting_approval', 'rate_limited', 'stop_unconfirmed');

      CREATE TABLE session_delegation_deliveries (
        batch_key TEXT PRIMARY KEY,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        parent_stage_id TEXT NOT NULL,
        delegation_ids_json TEXT NOT NULL,
        callback_message TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')) DEFAULT 'pending',
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX idx_session_delegation_deliveries_pending
        ON session_delegation_deliveries(parent_work_item_id, created_at)
        WHERE status = 'pending';
    `,
  },
  // v63：移动端伴侣多设备令牌、一次性配对码与家机移动端设置表（M-CORE-01/02/04）
  {
    version: 63,
    sql: `
      CREATE TABLE device_tokens (
        id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'other')),
        app_version TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX idx_device_tokens_active ON device_tokens(revoked_at, created_at);

      CREATE TABLE pairing_challenges (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        endpoint_hint TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_device_id TEXT
      );
      CREATE INDEX idx_pairing_challenges_expires ON pairing_challenges(expires_at);

      CREATE TABLE mobile_host_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // v64：高频查询组合与局部索引（会话分页、阶段归属、委派反查、介入统计、事件类型、候选评分）
    version: 64,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_stage_tasks_work_item_seq
        ON stage_tasks (work_item_id, seq);
      CREATE INDEX IF NOT EXISTS idx_work_items_session_active
        ON work_items (project_id, created_at, id)
        WHERE template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL AND archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_work_items_session_archived
        ON work_items (project_id, archived_at DESC, updated_at DESC, created_at DESC, id DESC)
        WHERE template = 'session' AND parent_work_item_id IS NULL AND deleted_at IS NULL AND archived_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_work_items_parent_live
        ON work_items (parent_work_item_id, created_at, id)
        WHERE parent_work_item_id IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_work_items_paused
        ON work_items (id)
        WHERE paused_by_instruction IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_session_delegations_child_stage
        ON session_delegations (child_stage_id);
      CREATE INDEX IF NOT EXISTS idx_session_delegations_undelivered
        ON session_delegations (parent_work_item_id, created_at)
        WHERE delivered_to_parent = 0;
      CREATE INDEX IF NOT EXISTS idx_interventions_project_created
        ON interventions (project_id, created_at, category);
      CREATE INDEX IF NOT EXISTS idx_interventions_work_item_created
        ON interventions (work_item_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_interventions_supersedes
        ON interventions (supersedes_id)
        WHERE supersedes_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_events_type_seq
        ON events (type, seq);
      CREATE INDEX IF NOT EXISTS idx_candidate_scores_latest
        ON candidate_scores (candidate_id, created_at DESC);
    `,
  },
  {
    // v65：自主协作 2.0 增量列（自主可写启动前确认状态/理由 + 按需自主介入原因）（CD2-03 / CD2-05）
    version: 65,
    sql: `
      ALTER TABLE session_delegations ADD COLUMN start_approval_status TEXT
        CHECK (start_approval_status IS NULL OR start_approval_status IN ('pending', 'approved', 'denied'));
      ALTER TABLE session_delegations ADD COLUMN start_approval_reason TEXT;
      ALTER TABLE session_delegations ADD COLUMN trigger_reason TEXT;
    `,
  },
  // v66：本机驾驶舱会话可选初始速度档位（Codex priority/ultrafast、Claude fast，空表示标准/默认）
  { version: 66, sql: `ALTER TABLE work_items ADD COLUMN service_tier TEXT;` },
  // v67：开放式多 Agent 平台地基（MA-01：local_engines 协议/排序/自定义档案/模型偏好 + env_profile 账号 + 协作分工预设表）
  {
    version: 67,
    sql: `
      CREATE TABLE local_engines_v67 (
        engine TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'builtin-preset'
          CHECK (kind IN ('native', 'builtin', 'builtin-preset', 'acp-preset', 'acp-registry', 'custom-acp', 'custom', 'pi-rpc')),
        protocol TEXT NOT NULL DEFAULT 'acp'
          CHECK (protocol IN ('claude-stream', 'codex-rpc', 'acp', 'pi-rpc')),
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 100,
        custom_command_json TEXT,
        custom_env_json TEXT,
        spec_json TEXT,
        model_prefs_json TEXT,
        active_account_id TEXT,
        rotation_enabled INTEGER NOT NULL DEFAULT 0,
        rotation_strategy TEXT NOT NULL DEFAULT 'priority' CHECK (rotation_strategy IN ('priority', 'quota')),
        rotation_preempt_percent INTEGER,
        tos_acknowledged_at TEXT,
        last_detected_path TEXT,
        last_detected_version TEXT,
        last_scanned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO local_engines_v67 (
        engine, kind, protocol, display_name, enabled, sort_order,
        custom_command_json, custom_env_json, active_account_id,
        rotation_enabled, rotation_strategy, rotation_preempt_percent,
        tos_acknowledged_at, last_detected_path, last_detected_version,
        last_scanned_at, created_at, updated_at
      )
      SELECT
        engine,
        CASE WHEN engine IN ('claude-code', 'codex', 'agy') THEN 'native' ELSE kind END,
        CASE engine
          WHEN 'claude-code' THEN 'claude-stream'
          WHEN 'codex' THEN 'codex-rpc'
          ELSE 'acp'
        END,
        display_name,
        enabled,
        CASE engine WHEN 'claude-code' THEN 10 WHEN 'codex' THEN 20 WHEN 'agy' THEN 30 ELSE 100 END,
        custom_command_json,
        custom_env_json,
        active_account_id,
        rotation_enabled,
        rotation_strategy,
        rotation_preempt_percent,
        tos_acknowledged_at,
        last_detected_path,
        last_detected_version,
        last_scanned_at,
        created_at,
        updated_at
      FROM local_engines;

      DROP TABLE local_engines;
      ALTER TABLE local_engines_v67 RENAME TO local_engines;

      CREATE TABLE local_accounts_v67 (
        id TEXT PRIMARY KEY,
        engine TEXT NOT NULL REFERENCES local_engines(engine) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('host_default', 'oauth', 'relay', 'api_key', 'env_profile')),
        label TEXT NOT NULL,
        account_key TEXT,
        account_label TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        route_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (route_kind IN ('official', 'relay', 'api-key', 'unknown')),
        route_label TEXT,
        base_url TEXT,
        auth_mode TEXT,
        config_json TEXT,
        secret_ref TEXT,
        status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('unauthenticated', 'ready', 'cooling', 'auth_expired')),
        cooldown_until TEXT,
        cooldown_reason TEXT,
        last_error TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        credential_slot TEXT
      );

      INSERT INTO local_accounts_v67 (
        id, engine, kind, label, account_key, account_label, sort_order, enabled,
        route_kind, route_label, base_url, auth_mode, config_json, secret_ref,
        status, cooldown_until, cooldown_reason, last_error, last_used_at,
        created_at, updated_at, credential_slot
      )
      SELECT
        id, engine, kind, label, account_key, account_label, sort_order, enabled,
        route_kind, route_label, base_url, auth_mode, config_json, secret_ref,
        status, cooldown_until, cooldown_reason, last_error, last_used_at,
        created_at, updated_at, credential_slot
      FROM local_accounts;

      DROP TABLE local_accounts;
      ALTER TABLE local_accounts_v67 RENAME TO local_accounts;
      CREATE INDEX idx_local_accounts_engine_order ON local_accounts(engine, enabled, sort_order, created_at);

      CREATE TABLE collaboration_presets (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        strategy TEXT NOT NULL CHECK (strategy IN ('auto', 'verify', 'dual_review')),
        default_scope TEXT NOT NULL DEFAULT 'turn' CHECK (default_scope IN ('turn', 'session')),
        reviewers_json TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  // v68：当前协作工作轮的调用回执。旧记录保持 NULL，绝不按今天的模型或账号配置回填。
  {
    version: 68,
    sql: `
      ALTER TABLE session_delegations ADD COLUMN execution_json TEXT;
      ALTER TABLE session_delegations ADD COLUMN fault_kind TEXT;
    `,
  },
  // v69：稳定任务指针、已归档的工作轮/尝试和幂等干预记录。旧调用不合成证据。
  {
    version: 69,
    sql: `
      ALTER TABLE session_delegations ADD COLUMN task_json TEXT;
      ALTER TABLE session_collaboration_chains ADD COLUMN directive_json TEXT;
      CREATE TABLE collaboration_attempts (
        delegation_id TEXT NOT NULL REFERENCES session_delegations(id) ON DELETE CASCADE,
        run_no INTEGER NOT NULL, attempt_no INTEGER NOT NULL, chain_id TEXT NOT NULL,
        record_json TEXT NOT NULL, PRIMARY KEY (delegation_id, run_no, attempt_no)
      );
      CREATE INDEX collaboration_attempts_chain ON collaboration_attempts(chain_id);
      CREATE TABLE collaboration_controls (
        delegation_id TEXT NOT NULL REFERENCES session_delegations(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
        command_json TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY (delegation_id, request_id)
      );
    `,
  },
  {
    // v70：自主协作全局/项目默认策略表（跨项目、跨端、快照转交统一继承）
    version: 70,
    sql: `
      CREATE TABLE collaboration_defaults (
        scope TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // v71：驾驶舱运行中引导队列与接力控制状态表（MF-01）
    version: 71,
    sql: `
      CREATE TABLE session_queued_inputs (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL REFERENCES stage_tasks(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        attachments_json TEXT,
        skills_json TEXT,
        actor TEXT NOT NULL DEFAULT 'admin',
        client_message_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued', 'steering', 'dispatched', 'cancelled')),
        dispatch_mode TEXT NOT NULL DEFAULT 'queue'
          CHECK (dispatch_mode IN ('queue', 'steer', 'interrupt_redirect')),
        pause_reason TEXT,
        last_error TEXT,
        dispatched_attempt INTEGER,
        dispatched_seq INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_session_queued_inputs_active
        ON session_queued_inputs (stage_id, sort_order, created_at)
        WHERE status IN ('queued', 'steering');

      CREATE UNIQUE INDEX idx_session_queued_inputs_client_idem
        ON session_queued_inputs (stage_id, client_message_id)
        WHERE client_message_id IS NOT NULL AND status != 'cancelled';

      CREATE TABLE session_queue_state (
        stage_id TEXT PRIMARY KEY REFERENCES stage_tasks(id) ON DELETE CASCADE,
        paused_reason TEXT
          CHECK (paused_reason IS NULL OR paused_reason IN ('approval', 'error', 'interrupted', 'switch_pending', 'manual')),
        redirect_queue_id TEXT,
        redirect_started_at TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // v72：多主机远端桌面设备令牌（扩展 platform='macos'、scope 作用域与表级联合约束，MH-CORE-01）
    version: 72,
    sql: `
      CREATE TABLE device_tokens_v72 (
        id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'macos', 'other')),
        scope TEXT NOT NULL DEFAULT 'mobile_cockpit'
          CHECK (scope IN ('mobile_cockpit', 'remote_desktop')),
        app_version TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT,
        CHECK (
          (scope = 'remote_desktop' AND platform = 'macos')
          OR
          (scope = 'mobile_cockpit' AND platform IN ('ios', 'android', 'other'))
        )
      );

      INSERT INTO device_tokens_v72 (
        id, device_name, platform, scope, app_version, token_hash, created_at, last_seen_at, revoked_at
      )
      SELECT
        id, device_name, platform, 'mobile_cockpit', app_version, token_hash, created_at, last_seen_at, revoked_at
      FROM device_tokens;

      DROP TABLE device_tokens;
      ALTER TABLE device_tokens_v72 RENAME TO device_tokens;
      CREATE INDEX idx_device_tokens_active ON device_tokens(revoked_at, created_at);

      ALTER TABLE pairing_challenges
        ADD COLUMN scope TEXT NOT NULL DEFAULT 'mobile_cockpit'
          CHECK (scope IN ('mobile_cockpit', 'remote_desktop'));
    `,
  },
  {
    // v73：自主协作 v4 全流程闭环方案、进度与交付报告持久化表（按协作链归一，级联清理）
    version: 73,
    sql: `
      CREATE TABLE IF NOT EXISTS session_collaboration_lifecycles (
        chain_id TEXT PRIMARY KEY REFERENCES session_collaboration_chains(chain_id) ON DELETE CASCADE,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        phase TEXT NOT NULL CHECK (phase IN ('analyze', 'awaiting_plan_approval', 'execute', 'verify', 'delivered')),
        plan_json TEXT,
        delivery_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_session_collab_lifecycles_parent
        ON session_collaboration_lifecycles(parent_work_item_id, updated_at DESC);
    `,
  },
  {
    // v74：24 小时无人值守异步会话队列、项目路由规则与出站 Webhook 持久化表（支柱 3）
    version: 74,
    sql: `
      CREATE TABLE IF NOT EXISTS intake_queue_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused INTEGER NOT NULL DEFAULT 0,
        max_concurrent_sessions INTEGER NOT NULL DEFAULT 2,
        max_concurrent_per_project INTEGER NOT NULL DEFAULT 1,
        default_workspace_mode TEXT NOT NULL DEFAULT 'worktree'
          CHECK (default_workspace_mode IN ('worktree', 'local')),
        default_lifecycle_mode TEXT NOT NULL DEFAULT 'full_cycle'
          CHECK (default_lifecycle_mode IN ('full_cycle', 'standard')),
        default_delivery_action TEXT NOT NULL DEFAULT 'commit_branch'
          CHECK (default_delivery_action IN ('ready_for_review', 'commit_branch')),
        default_plan_approval_policy TEXT NOT NULL DEFAULT 'auto_unless_high_risk'
          CHECK (default_plan_approval_policy IN ('auto_unless_high_risk', 'always_ask')),
        auto_keep_awake INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS intake_routing_rules (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        match_kind TEXT NOT NULL CHECK (match_kind IN ('channel_group', 'repo', 'keyword', 'channel')),
        match_value TEXT NOT NULL,
        project_id TEXT NOT NULL,
        agent_id TEXT,
        workspace_mode TEXT CHECK (workspace_mode IS NULL OR workspace_mode IN ('worktree', 'local')),
        lifecycle_mode TEXT CHECK (lifecycle_mode IS NULL OR lifecycle_mode IN ('full_cycle', 'standard')),
        delivery_action TEXT CHECK (delivery_action IS NULL OR delivery_action IN ('ready_for_review', 'commit_branch')),
        plan_approval_policy TEXT CHECK (plan_approval_policy IS NULL OR plan_approval_policy IN ('auto_unless_high_risk', 'always_ask')),
        priority INTEGER NOT NULL DEFAULT 100,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_intake_routing_rules_order
        ON intake_routing_rules(enabled, priority, created_at);

      CREATE TABLE IF NOT EXISTS session_intake_queue (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT,
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('needs_routing', 'queued', 'running', 'awaiting_human', 'completed', 'failed', 'cancelled')),
        priority TEXT NOT NULL DEFAULT 'normal'
          CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
        priority_rank INTEGER NOT NULL DEFAULT 20,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        project_id TEXT,
        project_hint TEXT,
        agent_id TEXT,
        model TEXT,
        effort TEXT,
        workspace_mode TEXT CHECK (workspace_mode IS NULL OR workspace_mode IN ('worktree', 'local')),
        workspace_base_ref TEXT,
        collaboration_json TEXT,
        source_json TEXT,
        work_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
        stage_id TEXT REFERENCES stage_tasks(id) ON DELETE SET NULL,
        result_summary TEXT,
        delivery_json TEXT,
        last_error TEXT,
        created_by TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL,
        dispatched_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_intake_queue_idem
        ON session_intake_queue(idempotency_key)
        WHERE idempotency_key IS NOT NULL AND status != 'cancelled';

      CREATE INDEX IF NOT EXISTS idx_session_intake_queue_dispatch
        ON session_intake_queue(status, priority_rank, created_at);

      CREATE INDEX IF NOT EXISTS idx_session_intake_queue_work_item
        ON session_intake_queue(work_item_id)
        WHERE work_item_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS outbound_webhooks (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL DEFAULT '',
        events_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        event_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
        http_status INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        latency_ms INTEGER,
        error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbound_webhook_deliveries_recent
        ON outbound_webhook_deliveries(created_at DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_webhook_deliveries_dedup
        ON outbound_webhook_deliveries(webhook_id, event_key)
        WHERE status = 'delivered';
    `,
  },
  {
    // v75：无人值守队列调用主体权限封顶约束表 + 出站 Webhook 独立原子去重表（P0-02 / P1-07）
    version: 75,
    sql: `
      CREATE TABLE IF NOT EXISTS session_intake_auth_constraints (
        queue_item_id TEXT PRIMARY KEY REFERENCES session_intake_queue(id) ON DELETE CASCADE,
        actor_kind TEXT NOT NULL DEFAULT 'admin' CHECK (actor_kind IN ('admin', 'device')),
        actor_scope TEXT CHECK (actor_scope IS NULL OR actor_scope IN ('mobile_cockpit', 'remote_desktop')),
        requested_permission_mode TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbound_webhook_dedup (
        webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('in_flight', 'delivered')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (webhook_id, event_key)
      );

      CREATE INDEX IF NOT EXISTS idx_outbound_webhook_dedup_updated
        ON outbound_webhook_dedup(updated_at DESC);
    `,
  },
  {
    // v76：驾驶舱自主协作 v5 本机协作大脑、路由画像、规则库、慢循环变异与 Dream Mode 账本
    version: 76,
    sql: `
      CREATE TABLE IF NOT EXISTS collab_brain_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        adaptive_routing_enabled INTEGER NOT NULL DEFAULT 1,
        fast_loop_enabled INTEGER NOT NULL DEFAULT 1,
        dream_enabled INTEGER NOT NULL DEFAULT 0,
        slow_loop_auto_canary INTEGER NOT NULL DEFAULT 1,
        reflector_route_mode TEXT NOT NULL DEFAULT 'auto_cheapest'
          CHECK (reflector_route_mode IN ('auto_cheapest', 'pinned')),
        reflector_agent_id TEXT,
        reflector_model TEXT,
        reflector_effort TEXT,
        daily_max_runs INTEGER NOT NULL DEFAULT 3,
        daily_token_budget INTEGER NOT NULL DEFAULT 60000,
        idle_minutes INTEGER NOT NULL DEFAULT 10,
        min_episodes_per_dream INTEGER NOT NULL DEFAULT 8,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS collab_episodes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        chain_id TEXT,
        round_number INTEGER NOT NULL,
        primary_engine TEXT NOT NULL,
        task_kind TEXT NOT NULL,
        features_json TEXT NOT NULL,
        routed_tier TEXT NOT NULL CHECK (routed_tier IN ('L0', 'L1', 'L2', 'L3')),
        manual_override INTEGER NOT NULL DEFAULT 0,
        applied_rule_ids_json TEXT,
        delegations_count INTEGER NOT NULL DEFAULT 0,
        adopted_findings_count INTEGER NOT NULL DEFAULT 0,
        rejected_findings_count INTEGER NOT NULL DEFAULT 0,
        cancelled_or_waived_count INTEGER NOT NULL DEFAULT 0,
        manual_dispatch_count INTEGER NOT NULL DEFAULT 0,
        rework_rounds INTEGER NOT NULL DEFAULT 0,
        total_delegation_ms INTEGER NOT NULL DEFAULT 0,
        total_delegation_tokens INTEGER NOT NULL DEFAULT 0,
        correction_excerpt TEXT,
        outcome_label TEXT CHECK (outcome_label IS NULL OR outcome_label IN ('tp', 'tn', 'fp', 'fn', 'mixed', 'neutral')),
        reward_score REAL,
        dream_processed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_episodes_pending
        ON collab_episodes(dream_processed_at, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_collab_episodes_project
        ON collab_episodes(project_id, task_kind, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_collab_episodes_chain
        ON collab_episodes(chain_id);

      CREATE TABLE IF NOT EXISTS collab_route_stats (
        stat_key TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        task_kind TEXT NOT NULL DEFAULT '*',
        engine TEXT NOT NULL,
        model TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT '',
        sample_count INTEGER NOT NULL DEFAULT 0,
        ewma_hit_rate REAL NOT NULL DEFAULT 0.5,
        ewma_reliability REAL NOT NULL DEFAULT 1.0,
        ewma_latency_ms REAL NOT NULL DEFAULT 0,
        auth_block_streak INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_route_stats_lookup
        ON collab_route_stats(scope, project_id, engine, model);

      CREATE TABLE IF NOT EXISTS collab_brain_rules (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK (source IN ('seed', 'dream', 'user', 'imported')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pinned', 'deprecated', 'deleted')),
        task_kinds_json TEXT NOT NULL,
        path_patterns_json TEXT,
        action_kind TEXT NOT NULL CHECK (action_kind IN ('tier_floor', 'tier_cap', 'prefer_route', 'avoid_route', 'prompt_hint')),
        action_payload_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.6,
        evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
        hit_count INTEGER NOT NULL DEFAULT 0,
        positive_hits INTEGER NOT NULL DEFAULT 0,
        negative_hits INTEGER NOT NULL DEFAULT 0,
        last_hit_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_brain_rules_active
        ON collab_brain_rules(scope, project_id, status, confidence DESC);

      CREATE TABLE IF NOT EXISTS collab_policy_mutations (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        parent_version INTEGER,
        target_kind TEXT NOT NULL CHECK (target_kind IN ('router_weights', 'turn_directive_template', 'child_brief_template', 'preset_suggestion')),
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('candidate', 'pending_review', 'canary', 'active', 'rolled_back', 'rejected')),
        rationale TEXT NOT NULL,
        patch_json TEXT NOT NULL,
        replay_report_json TEXT,
        canary_budget INTEGER NOT NULL DEFAULT 10,
        canary_samples INTEGER NOT NULL DEFAULT 0,
        canary_metrics_json TEXT,
        dream_run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_policy_mutations_status
        ON collab_policy_mutations(target_kind, scope, project_id, status);

      CREATE TABLE IF NOT EXISTS collab_dream_runs (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL CHECK (trigger IN ('idle_batch', 'high_signal', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
        engine TEXT,
        model TEXT,
        effort TEXT,
        episodes_analyzed INTEGER NOT NULL DEFAULT 0,
        rules_added INTEGER NOT NULL DEFAULT 0,
        rules_updated INTEGER NOT NULL DEFAULT 0,
        rules_deprecated INTEGER NOT NULL DEFAULT 0,
        mutations_proposed INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        duration_ms INTEGER,
        summary TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
    `,
  },
  {
    // v77：主 Agent 自主决策链路持久化表（记录复杂度研判、选人依据、策略选择与闭环决策节点，供驾驶舱可视化）
    version: 77,
    sql: `
      CREATE TABLE IF NOT EXISTS session_collaboration_decisions (
        id TEXT PRIMARY KEY,
        chain_id TEXT NOT NULL,
        parent_work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        round_number INTEGER NOT NULL DEFAULT 1,
        seq INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('assess', 'plan', 'delegate', 'execute', 'verify', 'deliver', 'skip')),
        decision TEXT NOT NULL,
        complexity TEXT CHECK (complexity IS NULL OR complexity IN ('simple', 'moderate', 'complex')),
        rationale TEXT NOT NULL,
        agent_choices_json TEXT,
        evidence_json TEXT,
        delegation_id TEXT,
        source TEXT NOT NULL DEFAULT 'model' CHECK (source IN ('model', 'auto')),
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_session_collab_decisions_parent
        ON session_collaboration_decisions(parent_work_item_id, created_at ASC, seq ASC);

      CREATE INDEX IF NOT EXISTS idx_session_collab_decisions_chain
        ON session_collaboration_decisions(chain_id, seq ASC);
    `,
  },
  {
    // v78：Dream 复用 Agent 接入中心的订阅账号，保留原有仅本地设置。
    version: 78,
    sql: `
      ALTER TABLE collab_brain_settings ADD COLUMN dream_use_subscriptions INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE collab_brain_settings ADD COLUMN reflector_account_id TEXT;
      ALTER TABLE collab_dream_runs ADD COLUMN account_id TEXT;
      -- 旧核心开启 Dream 时承诺仅在本地整理，升级不能视为同意消耗订阅。
      UPDATE collab_brain_settings SET dream_use_subscriptions = 0 WHERE dream_enabled = 1;
    `,
  },
  {
    // v79：本机管家的外观与显式只读范围；不授予会话控制能力。
    version: 79,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
        display_name TEXT NOT NULL DEFAULT '管家',
        icon_id TEXT NOT NULL DEFAULT 'bow'
      );
      INSERT OR IGNORE INTO steward_settings (id) VALUES (1);
      CREATE TABLE IF NOT EXISTS steward_grants (
        project_id TEXT PRIMARY KEY NOT NULL,
        canonical_dir TEXT NOT NULL
      );
    `,
  },
  {
    // v80：把 v79 的行无损迁入 read，授权代次不复用。升级不产生外发或托管权。
    version: 80,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_access (
        generation INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL, canonical_dir TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK(purpose IN ('read','manage','outbound')),
        UNIQUE(project_id, purpose)
      );
      INSERT OR IGNORE INTO steward_access(project_id,canonical_dir,purpose)
        SELECT project_id,canonical_dir,'read' FROM steward_grants;
      DELETE FROM steward_grants;
      CREATE TABLE IF NOT EXISTS steward_route (
        id INTEGER PRIMARY KEY CHECK(id=1), account_id TEXT NOT NULL, model TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, binding TEXT NOT NULL, consent TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS steward_mandates (
        id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, work_item_id TEXT NOT NULL, stage_id TEXT NOT NULL,
        generation INTEGER NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('tracking','paused','released')),
        reason TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS steward_one_controller ON steward_mandates(work_item_id)
        WHERE state <> 'released';
      CREATE INDEX IF NOT EXISTS steward_active_stage ON steward_mandates(stage_id)
        WHERE state='tracking';
      CREATE TABLE IF NOT EXISTS steward_contracts (
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id), revision INTEGER NOT NULL,
        original TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(mandate_id,revision)
      );
      CREATE TABLE IF NOT EXISTS steward_controls (
        request_id TEXT PRIMARY KEY NOT NULL, mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        request TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS steward_actions (
        action_key TEXT PRIMARY KEY NOT NULL, mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        epoch INTEGER NOT NULL, revision INTEGER NOT NULL, attempt INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','sent','cancelled'))
      );
      CREATE TRIGGER IF NOT EXISTS steward_epoch_invalidates AFTER UPDATE OF epoch ON steward_mandates
      BEGIN
        UPDATE steward_actions SET state='cancelled' WHERE mandate_id=NEW.id AND state='pending';
      END;
      CREATE TRIGGER IF NOT EXISTS steward_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read','manage')
      BEGIN
        UPDATE steward_mandates SET state='released', reason='授权已撤回', epoch=epoch+1,
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id=OLD.project_id AND state<>'released';
      END;
      CREATE TABLE IF NOT EXISTS steward_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL UNIQUE, original TEXT NOT NULL,
        project_id TEXT, scope TEXT NOT NULL, mode TEXT NOT NULL, draft TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('local','pending','answered','unavailable','unknown','revoked')),
        reply TEXT, day TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_daily_calls ON steward_messages(day) WHERE day IS NOT NULL;
    `,
  },
  {
    // v81：ST-06 受信检查定义、按约定版本固定的逐条要求、不可变回执与受控引用；回执直存 SQLite 且内嵌定义快照，不设检查外键防撤权回滚。
    version: 81,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_checks (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        canonical_dir TEXT NOT NULL,
        access_generation INTEGER NOT NULL,
        name TEXT NOT NULL,
        adapter TEXT NOT NULL CHECK(adapter IN ('node_test')),
        isolation_level TEXT NOT NULL CHECK(isolation_level IN ('isolated_blackbox', 'in_process')),
        definition_version INTEGER NOT NULL DEFAULT 1,
        definition_hash TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        baseline_hashes_json TEXT NOT NULL,
        baseline_contents_json TEXT NOT NULL,
        baseline_source TEXT NOT NULL CHECK(baseline_source IN ('git_ref', 'working_tree')),
        baseline_ref TEXT,
        pinned_at TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_checks_project ON steward_checks(project_id) WHERE enabled = 1;

      CREATE TABLE IF NOT EXISTS steward_requirements (
        id TEXT PRIMARY KEY NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        mandate_revision INTEGER NOT NULL,
        sort_order INTEGER NOT NULL,
        label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('objective', 'subjective')),
        check_id TEXT,
        case_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_req_mandate_rev ON steward_requirements(mandate_id, mandate_revision, sort_order);

      CREATE TABLE IF NOT EXISTS steward_evidence (
        id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        access_generation INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        artifact_version TEXT NOT NULL,
        workspace_tree TEXT NOT NULL,
        snapshot_ref TEXT,
        artifact_hashes_json TEXT NOT NULL,
        ignored_notice TEXT NOT NULL,
        check_id TEXT NOT NULL,
        check_definition_version INTEGER NOT NULL,
        definition_hash TEXT NOT NULL,
        definition_snapshot_json TEXT NOT NULL,
        adapter TEXT NOT NULL,
        isolation_level TEXT NOT NULL CHECK(isolation_level IN ('isolated_blackbox', 'in_process')),
        state TEXT NOT NULL CHECK(state IN ('running', 'completed', 'interrupted', 'aborted')),
        recorded_verdict TEXT NOT NULL CHECK(recorded_verdict IN ('running', 'verified', 'passed_in_process', 'failed', 'incomplete', 'check_changed', 'unavailable', 'interrupted', 'aborted')),
        failure_kind TEXT,
        summary TEXT NOT NULL,
        exit_code INTEGER,
        timed_out INTEGER NOT NULL DEFAULT 0 CHECK(timed_out IN (0, 1)),
        passed_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        todo_count INTEGER NOT NULL DEFAULT 0,
        cases_json TEXT NOT NULL,
        changed_files_json TEXT,
        receipt_json TEXT NOT NULL,
        receipt_sha256 TEXT NOT NULL,
        runner_pid INTEGER,
        runner_started_at TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS steward_evidence_mandate ON steward_evidence(mandate_id, created_at DESC, id);
      CREATE INDEX IF NOT EXISTS steward_evidence_running ON steward_evidence(state) WHERE state = 'running';

      CREATE TABLE IF NOT EXISTS steward_evidence_refs (
        ref_id TEXT PRIMARY KEY NOT NULL,
        evidence_id TEXT NOT NULL REFERENCES steward_evidence(id),
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        access_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        artifact_version TEXT NOT NULL,
        workspace_tree TEXT NOT NULL,
        snapshot_ref TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('receipt', 'check_file')),
        label TEXT NOT NULL,
        rel_path TEXT,
        expected_sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_refs_evidence ON steward_evidence_refs(evidence_id);

      CREATE TRIGGER IF NOT EXISTS steward_checks_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read', 'manage')
      BEGIN
        DELETE FROM steward_checks WHERE project_id = OLD.project_id;
      END;
    `,
  },
  {
    // v82：直派授权独立换代。先记动作，再入队；仅成功建会话的动作进入托管。
    version: 82,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_dispatch_access (
        generation INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL UNIQUE, canonical_dir TEXT NOT NULL,
        allowed_engines_json TEXT NOT NULL, allowed_webhooks_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS steward_dispatches (
        action_key TEXT PRIMARY KEY NOT NULL,
        client_message_id TEXT NOT NULL, project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL, manage_generation INTEGER NOT NULL, dispatch_generation INTEGER NOT NULL,
        request_fingerprint TEXT NOT NULL, title TEXT NOT NULL, original TEXT NOT NULL, goal TEXT NOT NULL,
        shared_json TEXT NOT NULL DEFAULT '[]', requested_engine TEXT, requested_agent_id TEXT,
        excluded_engines_json TEXT NOT NULL DEFAULT '[]',
        workspace_mode TEXT NOT NULL DEFAULT 'worktree' CHECK(workspace_mode IN ('worktree','local')),
        state TEXT NOT NULL CHECK(state IN ('pending','queued','dispatched','reused','blocked','cancelled','failed')),
        reason TEXT NOT NULL DEFAULT '', queue_item_id TEXT, work_item_id TEXT, stage_id TEXT, mandate_id TEXT,
        reused_action_key TEXT, request_id TEXT UNIQUE, request_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_dispatch_match ON steward_dispatches(project_id,dispatch_generation,request_fingerprint);
      CREATE INDEX IF NOT EXISTS steward_dispatch_message ON steward_dispatches(client_message_id,created_at);
      CREATE INDEX IF NOT EXISTS steward_dispatch_recent ON steward_dispatches(created_at DESC);
      CREATE INDEX IF NOT EXISTS steward_dispatch_queue_key ON session_intake_queue(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS steward_dispatch_queue_item ON steward_dispatches(queue_item_id) WHERE queue_item_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS steward_dispatch_work ON steward_dispatches(work_item_id) WHERE work_item_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS steward_dispatch_pending ON steward_dispatches(state) WHERE state IN ('pending','queued');

      CREATE TRIGGER IF NOT EXISTS steward_dispatch_scope_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read','manage')
      BEGIN
        DELETE FROM steward_dispatch_access WHERE project_id=OLD.project_id;
      END;
      CREATE TRIGGER IF NOT EXISTS steward_dispatch_revoked AFTER DELETE ON steward_dispatch_access
      BEGIN
        UPDATE session_intake_queue SET status='cancelled', last_error='派发授权已撤回',
          finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE dispatched_at IS NULL AND status IN ('queued','needs_routing')
            AND (id IN (SELECT queue_item_id FROM steward_dispatches
                   WHERE project_id=OLD.project_id AND state IN ('pending','queued'))
              OR idempotency_key IN (SELECT action_key FROM steward_dispatches
                   WHERE project_id=OLD.project_id AND state IN ('pending','queued') AND queue_item_id IS NULL));
        UPDATE steward_dispatches SET state='cancelled', reason='派发授权已撤回',
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id=OLD.project_id AND state IN ('pending','queued');
      END;
    `,
  },
  {
    // v83：ST-05 普通询问约定已定答案与逐项送达回执；绝不存第二份审批结论，撤权与释放直接清理。
    version: 83,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_settled_answers (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        manage_generation INTEGER NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        mandate_revision INTEGER NOT NULL,
        topic_key TEXT NOT NULL,
        question_summary TEXT NOT NULL,
        answer_text TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('contract', 'user_answer')),
        source_quote TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(mandate_id, mandate_revision, topic_key)
      );
      CREATE INDEX IF NOT EXISTS steward_settled_mandate ON steward_settled_answers(mandate_id, mandate_revision);

      CREATE TABLE IF NOT EXISTS steward_decision_deliveries (
        id TEXT PRIMARY KEY NOT NULL,
        batch_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        identity_key TEXT NOT NULL,
        decision_kind TEXT NOT NULL CHECK(decision_kind IN ('question', 'text_question', 'child_question')),
        mode TEXT NOT NULL CHECK(mode IN ('auto_settled', 'batch_user')),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        mandate_id TEXT,
        mandate_epoch INTEGER,
        mandate_revision INTEGER,
        topic_key TEXT,
        answer_preview TEXT NOT NULL,
        source_quote TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('delivered', 'skipped_stale', 'skipped_unauthorized', 'no_slot', 'failed')),
        reason TEXT NOT NULL DEFAULT '',
        input_seq INTEGER,
        request_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(request_id, identity_key)
      );
      CREATE INDEX IF NOT EXISTS steward_decision_deliveries_recent ON steward_decision_deliveries(created_at DESC, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS steward_auto_answer_once ON steward_decision_deliveries(mandate_id, mandate_revision, topic_key)
        WHERE mode = 'auto_settled' AND status = 'delivered' AND mandate_id IS NOT NULL AND topic_key IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS steward_settled_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read', 'manage')
      BEGIN
        DELETE FROM steward_settled_answers WHERE project_id = OLD.project_id;
        DELETE FROM steward_decision_deliveries WHERE project_id = OLD.project_id;
      END;
      CREATE TRIGGER IF NOT EXISTS steward_settled_mandate_released AFTER UPDATE OF state ON steward_mandates
      WHEN NEW.state = 'released'
      BEGIN
        DELETE FROM steward_settled_answers WHERE mandate_id = NEW.id;
      END;
    `,
  },
  {
    // v84：ST-07 定向补证与有上限自动返工 + 共享容量续办占位（不篡改 session_intake_queue 历史；保留不可变审计链并按 access_generation 隔离可见性）。
    version: 84,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_continuation_slots (
        work_item_id TEXT PRIMARY KEY NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        action_key TEXT NOT NULL UNIQUE,
        epoch INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved', 'active')) DEFAULT 'reserved',
        acquired_at TEXT NOT NULL,
        activated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS steward_continuation_slots_project ON steward_continuation_slots(project_id, state);

      CREATE TABLE IF NOT EXISTS steward_reworks (
        id TEXT PRIMARY KEY NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        access_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        attempt_index INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        action_key TEXT NOT NULL UNIQUE,
        client_message_id TEXT NOT NULL UNIQUE,
        request_id TEXT,
        mode TEXT NOT NULL CHECK(mode IN ('supplement_evidence', 'fix')),
        slot_source TEXT NOT NULL CHECK(slot_source IN ('continuation_slot', 'queue_promoted')) DEFAULT 'continuation_slot',
        queue_item_id TEXT,
        target_summary TEXT NOT NULL,
        target_requirements_json TEXT NOT NULL,
        preserved_constraints_json TEXT NOT NULL,
        failure_fingerprint TEXT NOT NULL,
        evidence_fingerprint TEXT NOT NULL,
        artifact_version TEXT NOT NULL,
        per_check_versions_json TEXT NOT NULL DEFAULT '{}',
        triggered_evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        prompt_text TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending', 'sent', 'settled', 'cancelled', 'failed')),
        input_seq INTEGER,
        settled_round_number INTEGER,
        settled_artifact_version TEXT,
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS steward_reworks_active_attempt ON steward_reworks(mandate_id, mandate_revision, attempt_index)
        WHERE state IN ('pending', 'sent', 'settled');
      CREATE INDEX IF NOT EXISTS steward_reworks_mandate_recent ON steward_reworks(mandate_id, mandate_revision, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS steward_reworks_request_id ON steward_reworks(request_id) WHERE request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS steward_rework_status (
        mandate_id TEXT PRIMARY KEY NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        access_generation INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        artifact_version TEXT NOT NULL DEFAULT '',
        per_check_versions_json TEXT NOT NULL DEFAULT '{}',
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        rework_count_used INTEGER NOT NULL DEFAULT 0,
        max_reworks INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL CHECK(status IN ('idle', 'needs_verification', 'reworking', 'ready_for_accept', 'stopped_same_failure', 'stopped_max_attempts', 'blocked')),
        blocked_reason TEXT NOT NULL DEFAULT '',
        remaining_gaps_json TEXT NOT NULL DEFAULT '[]',
        attempted_summary_json TEXT NOT NULL DEFAULT '[]',
        failure_fingerprint TEXT NOT NULL DEFAULT '',
        recommendation TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      -- 关键防超限：撤权与托管状态变更只删除尚未写入 inbox 的 reserved 占位，绝不删仍在跑物理进程的 active 占位！
      CREATE TRIGGER IF NOT EXISTS steward_rework_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read', 'manage')
      BEGIN
        DELETE FROM steward_continuation_slots WHERE project_id = OLD.project_id AND state = 'reserved';
        UPDATE steward_reworks SET state = 'cancelled', error = '项目授权已撤回',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id = OLD.project_id AND state = 'pending';
      END;
      CREATE TRIGGER IF NOT EXISTS steward_rework_mandate_changed AFTER UPDATE OF state, epoch ON steward_mandates
      WHEN NEW.state <> 'tracking' OR NEW.epoch > OLD.epoch
      BEGIN
        DELETE FROM steward_continuation_slots WHERE mandate_id = NEW.id AND state = 'reserved';
        UPDATE steward_reworks SET state = 'cancelled', error = '托管状态或控制代次已变化',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE mandate_id = NEW.id AND state = 'pending' AND (NEW.state <> 'tracking' OR epoch < NEW.epoch);
      END;
    `,
  },
  {
    version: 85,
    run: db => ensureColumn(db, 'steward_decision_deliveries', 'manage_generation', 'INTEGER'),
    sql: `
      CREATE TABLE IF NOT EXISTS steward_accept_access (
        generation INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL UNIQUE,
        canonical_dir TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steward_acceptances (
        id TEXT PRIMARY KEY NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        manage_generation INTEGER NOT NULL,
        accept_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        action_key TEXT NOT NULL UNIQUE,
        request_id TEXT,
        actor TEXT NOT NULL CHECK(actor IN ('steward', 'human', 'external')),
        outcome TEXT NOT NULL CHECK(outcome IN ('pending', 'accepted', 'completed', 'human_accepted', 'blocked', 'failed', 'cancelled')),
        artifact_version TEXT NOT NULL DEFAULT '',
        per_check_versions_json TEXT NOT NULL DEFAULT '{}',
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        preserved_summary_json TEXT NOT NULL DEFAULT '{}',
        blocked_reason TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS steward_acceptances_one_active ON steward_acceptances(work_item_id, stage_id, attempt)
        WHERE outcome IN ('pending', 'accepted', 'completed', 'human_accepted');
      CREATE UNIQUE INDEX IF NOT EXISTS steward_acceptances_request_id ON steward_acceptances(request_id)
        WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS steward_acceptances_mandate ON steward_acceptances(mandate_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS steward_acceptances_stage_attempt ON steward_acceptances(stage_id, attempt, outcome);

      -- 撤销读/管授权时级联撤销代验授权，并仅取消尚未落盘的 pending 代验与动作（绝不抹除已发出 accepted 或 completed 历史依据）
      CREATE TRIGGER IF NOT EXISTS steward_accept_access_cascade AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read', 'manage')
      BEGIN
        DELETE FROM steward_accept_access WHERE project_id = OLD.project_id;
        UPDATE steward_actions SET state = 'cancelled'
          WHERE state = 'pending' AND action_key IN (
            SELECT action_key FROM steward_acceptances WHERE project_id = OLD.project_id AND outcome = 'pending'
          );
        UPDATE steward_acceptances SET outcome = 'cancelled', error = '项目授权已撤回',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id = OLD.project_id AND outcome = 'pending';
      END;

      -- 单独取消代验授权时，同步取消该项目的 pending 代验及关联 pending 动作
      CREATE TRIGGER IF NOT EXISTS steward_accept_access_lost AFTER DELETE ON steward_accept_access
      BEGIN
        UPDATE steward_actions SET state = 'cancelled'
          WHERE state = 'pending' AND action_key IN (
            SELECT action_key FROM steward_acceptances WHERE project_id = OLD.project_id AND outcome = 'pending'
          );
        UPDATE steward_acceptances SET outcome = 'cancelled', error = '项目代验授权已撤回',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id = OLD.project_id AND outcome = 'pending';
      END;

      -- 托管状态或控制代次变化时仅取消 pending，绝不取消已发出的 accepted（等待退出落定）
      CREATE TRIGGER IF NOT EXISTS steward_accept_mandate_changed AFTER UPDATE OF state, epoch ON steward_mandates
      WHEN NEW.state <> 'tracking' OR NEW.epoch > OLD.epoch
      BEGIN
        UPDATE steward_actions SET state = 'cancelled'
          WHERE state = 'pending' AND action_key IN (
            SELECT action_key FROM steward_acceptances WHERE mandate_id = NEW.id AND outcome = 'pending'
              AND (NEW.state <> 'tracking' OR mandate_epoch < NEW.epoch)
          );
        UPDATE steward_acceptances SET outcome = 'cancelled', error = '托管状态或控制代次已变化',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE mandate_id = NEW.id AND outcome = 'pending'
            AND (NEW.state <> 'tracking' OR mandate_epoch < NEW.epoch);
      END;
    `,
  },
  {
    version: 86,
    run: db => ensureColumn(db, 'work_items', 'session_origin', 'TEXT'),
    sql: `
      CREATE TABLE IF NOT EXISTS steward_memories (
        id TEXT PRIMARY KEY NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        host_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('project', 'mandate', 'personal')),
        kind TEXT NOT NULL CHECK(kind IN ('decision', 'correction', 'preference', 'constraint')),
        status TEXT NOT NULL CHECK(status IN ('discussion', 'example', 'confirmed', 'rejected', 'superseded')),
        project_id TEXT,
        canonical_dir TEXT,
        read_generation INTEGER,
        mandate_id TEXT,
        title TEXT NOT NULL CHECK(length(title) >= 1 AND length(title) <= 200),
        content TEXT NOT NULL CHECK(length(content) >= 1 AND length(content) <= 1200),
        source_label TEXT NOT NULL CHECK(length(source_label) >= 1 AND length(source_label) <= 200),
        source_work_item_id TEXT,
        source_fingerprint TEXT NOT NULL,
        shared_enabled INTEGER NOT NULL CHECK(shared_enabled IN (0, 1)) DEFAULT 1,
        expires_at_ms INTEGER,
        superseded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(
          (scope = 'personal' AND project_id IS NULL AND canonical_dir IS NULL AND read_generation IS NULL AND mandate_id IS NULL)
          OR (scope = 'project' AND project_id IS NOT NULL AND canonical_dir IS NOT NULL AND read_generation IS NOT NULL AND mandate_id IS NULL)
          OR (scope = 'mandate' AND project_id IS NOT NULL AND canonical_dir IS NOT NULL AND read_generation IS NOT NULL AND mandate_id IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS steward_memories_active_idx
        ON steward_memories(host_id, scope, project_id, read_generation, updated_at DESC)
        WHERE status = 'confirmed' AND shared_enabled = 1;
      CREATE INDEX IF NOT EXISTS steward_memories_host_updated
        ON steward_memories(host_id, updated_at DESC, id DESC);

      -- 仅存哈希指纹的遗忘墓碑表（绝不保留标题/正文/来源明文），防止重复导入复活已删记忆
      CREATE TABLE IF NOT EXISTS steward_memory_tombstones (
        host_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        source_fingerprint_sha256 TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY (host_id, scope, project_id, source_fingerprint_sha256)
      );

      -- 撤销项目 read 授权时立即硬删对应 project/mandate 记忆（personal 不因单项目撤权被删，但绝不注入未授权项目）
      CREATE TRIGGER IF NOT EXISTS steward_memories_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose = 'read'
      BEGIN
        DELETE FROM steward_memories WHERE project_id = OLD.project_id;
      END;

      -- 托管释放时同步清理绑定该 mandate 的事项约束记忆
      CREATE TRIGGER IF NOT EXISTS steward_memories_mandate_released AFTER UPDATE OF state ON steward_mandates
      WHEN NEW.state = 'released'
      BEGIN
        DELETE FROM steward_memories WHERE mandate_id = NEW.id;
      END;
    `,
  },
  {
    // v87：ST-09 成果审阅、样例与局部对比、不可变版本与反馈账本，并为续办占位表区分 owner_kind 防止返工/成果反馈互杀
    version: 87,
    run: db => ensureColumn(db, 'steward_continuation_slots', 'owner_kind', "TEXT NOT NULL DEFAULT 'rework'"),
    sql: `
      CREATE TABLE IF NOT EXISTS steward_results (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        manage_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        result_seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('sample', 'deliverable')),
        title TEXT NOT NULL CHECK(length(title) >= 1 AND length(title) <= 200),
        summary TEXT NOT NULL CHECK(length(summary) <= 2000),
        artifact_version TEXT NOT NULL,
        workspace_tree TEXT NOT NULL DEFAULT '',
        snapshot_ref TEXT,
        artifact_hashes_json TEXT NOT NULL DEFAULT '{}',
        ignored_notice TEXT NOT NULL DEFAULT '',
        base_result_id TEXT REFERENCES steward_results(id),
        base_artifact_version TEXT,
        kept_against_result_id TEXT REFERENCES steward_results(id),
        items_json TEXT NOT NULL DEFAULT '[]',
        changes_json TEXT NOT NULL DEFAULT '[]',
        regressions_json TEXT NOT NULL DEFAULT '[]',
        preview_refs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(mandate_id, result_seq)
      );
      CREATE INDEX IF NOT EXISTS steward_results_mandate_seq
        ON steward_results(host_id, mandate_id, result_seq DESC);
      CREATE INDEX IF NOT EXISTS steward_results_project_recent
        ON steward_results(host_id, project_id, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS steward_result_feedback (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        mandate_id TEXT NOT NULL REFERENCES steward_mandates(id),
        project_id TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        manage_generation INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        round_number INTEGER NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        result_id TEXT NOT NULL REFERENCES steward_results(id),
        result_seq INTEGER NOT NULL,
        artifact_version TEXT NOT NULL,
        base_result_id TEXT,
        base_artifact_version TEXT,
        anchor_id TEXT,
        anchor_label TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL CHECK(action IN ('revise', 'keep')),
        feedback_text TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL UNIQUE,
        action_key TEXT NOT NULL UNIQUE,
        client_message_id TEXT,
        delivery_status TEXT NOT NULL CHECK(delivery_status IN ('not_applicable', 'pending', 'sent', 'settled', 'blocked', 'cancelled', 'failed')),
        slot_source TEXT CHECK(slot_source IS NULL OR slot_source IN ('continuation_slot', 'queue_promoted')),
        queue_item_id TEXT,
        input_seq INTEGER,
        request_json TEXT NOT NULL DEFAULT '{}',
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS steward_result_feedback_one_pending
        ON steward_result_feedback(work_item_id)
        WHERE delivery_status = 'pending';
      CREATE UNIQUE INDEX IF NOT EXISTS steward_result_feedback_keep_once
        ON steward_result_feedback(result_id)
        WHERE action = 'keep';
      CREATE INDEX IF NOT EXISTS steward_result_feedback_mandate_recent
        ON steward_result_feedback(host_id, mandate_id, created_at DESC, id DESC);

      -- 撤回读/管授权时仅删 result_feedback 所属 reserved 占位与取消 pending 反馈，绝不删 active 占位或返工占位
      CREATE TRIGGER IF NOT EXISTS steward_results_access_lost AFTER DELETE ON steward_access
      WHEN OLD.purpose IN ('read', 'manage')
      BEGIN
        DELETE FROM steward_continuation_slots WHERE project_id = OLD.project_id AND state = 'reserved' AND owner_kind = 'result_feedback';
        UPDATE steward_actions SET state = 'cancelled'
          WHERE state = 'pending' AND action_key IN (
            SELECT action_key FROM steward_result_feedback WHERE project_id = OLD.project_id AND delivery_status = 'pending'
          );
        UPDATE steward_result_feedback SET delivery_status = 'cancelled', error = '项目授权已撤回',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id = OLD.project_id AND delivery_status = 'pending';
      END;

      CREATE TRIGGER IF NOT EXISTS steward_results_mandate_changed AFTER UPDATE OF state, epoch, revision ON steward_mandates
      WHEN NEW.state <> 'tracking' OR NEW.epoch > OLD.epoch OR NEW.revision > OLD.revision
      BEGIN
        DELETE FROM steward_continuation_slots WHERE mandate_id = NEW.id AND state = 'reserved' AND owner_kind = 'result_feedback';
        UPDATE steward_actions SET state = 'cancelled'
          WHERE state = 'pending' AND action_key IN (
            SELECT action_key FROM steward_result_feedback WHERE mandate_id = NEW.id AND delivery_status = 'pending'
              AND (NEW.state <> 'tracking' OR mandate_epoch < NEW.epoch OR mandate_revision < NEW.revision)
          );
        UPDATE steward_result_feedback SET delivery_status = 'cancelled', error = '托管状态或约定代次已变化',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE mandate_id = NEW.id AND delivery_status = 'pending'
            AND (NEW.state <> 'tracking' OR mandate_epoch < NEW.epoch OR mandate_revision < NEW.revision);
      END;
    `,
  },
  {
    // v88：ST-11 安静不等于失联——持久化事件游标、健康降级、专注静默窗口与分通道去重表（按 host_id + dedup_key + channel 隔离）
    version: 88,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_attention_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        last_event_seq INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT NOT NULL,
        health_status TEXT NOT NULL CHECK(health_status IN ('ok', 'model_failed', 'quota_exhausted', 'sleep_recovered', 'stale')) DEFAULT 'ok',
        health_detail TEXT NOT NULL DEFAULT '',
        focus_until TEXT,
        focus_reason TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steward_attention_seen (
        host_id TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        channel TEXT NOT NULL CHECK(channel IN ('steward', 'desktop_native', 'push_relay')),
        work_item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        notified_at TEXT NOT NULL,
        PRIMARY KEY (host_id, dedup_key, channel)
      );
      CREATE INDEX IF NOT EXISTS steward_attention_seen_notified
        ON steward_attention_seen(host_id, channel, notified_at DESC);
    `,
  },
  {
    // v89：ST-13 可追溯的历史学习与遗忘——独立于 Dream Mode 的增量学习配置、预算、游标、来源版本、带冲突/有效期条目与防复活墓碑
    version: 89,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_learning_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        project_ids_json TEXT NOT NULL DEFAULT '[]',
        daily_item_budget INTEGER NOT NULL DEFAULT 40,
        daily_char_budget INTEGER NOT NULL DEFAULT 80000,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steward_learning_usage (
        day TEXT PRIMARY KEY NOT NULL,
        items_scanned INTEGER NOT NULL DEFAULT 0,
        chars_scanned INTEGER NOT NULL DEFAULT 0,
        runs_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steward_learning_cursors (
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('session', 'doc', 'code_change', 'feedback')),
        cursor_value TEXT NOT NULL DEFAULT '',
        items_processed INTEGER NOT NULL DEFAULT 0,
        last_item_id TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (host_id, project_id, source_kind)
      );

      CREATE TABLE IF NOT EXISTS steward_learning_sources (
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('session', 'doc', 'code_change', 'feedback')),
        source_id TEXT NOT NULL,
        source_version TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (host_id, project_id, source_kind, source_id)
      );

      CREATE TABLE IF NOT EXISTS steward_learning_items (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        canonical_dir TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('session', 'doc', 'code_change', 'feedback')),
        source_id TEXT NOT NULL,
        source_version TEXT NOT NULL,
        source_label TEXT NOT NULL,
        source_excerpt TEXT NOT NULL DEFAULT '',
        topic_key TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('project', 'personal')) DEFAULT 'project',
        status TEXT NOT NULL CHECK(status IN ('proposed', 'confirmed', 'rejected', 'superseded', 'expired')) DEFAULT 'proposed',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        conflicts_with_json TEXT NOT NULL DEFAULT '[]',
        superseded_by TEXT,
        promoted_memory_id TEXT,
        expires_at_ms INTEGER,
        learned_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_learning_items_scope
        ON steward_learning_items(host_id, project_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS steward_learning_items_topic
        ON steward_learning_items(host_id, project_id, topic_key);
      CREATE INDEX IF NOT EXISTS steward_learning_items_source
        ON steward_learning_items(host_id, project_id, source_kind, source_id);

      CREATE TABLE IF NOT EXISTS steward_learning_tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        source_hash TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT 'forgotten',
        created_at TEXT NOT NULL,
        UNIQUE(host_id, project_id, fingerprint, source_hash)
      );
      CREATE INDEX IF NOT EXISTS steward_learning_tombstones_lookup
        ON steward_learning_tombstones(host_id, project_id, fingerprint, source_hash);
    `,
  },
  {
    // v90：ST-14 一次纠偏、多项工作各自落地——项目级纠偏指令与逐目标投递/生效/跳过/人工接手台账
    version: 90,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_directives (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        canonical_dir TEXT NOT NULL,
        manage_generation INTEGER NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'revoked', 'expired')) DEFAULT 'active',
        raw_text TEXT NOT NULL,
        scope_summary TEXT NOT NULL,
        allowed_work_kinds_json TEXT NOT NULL DEFAULT '[]',
        blocked_work_kinds_json TEXT NOT NULL DEFAULT '[]',
        expires_at_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_directives_project
        ON steward_directives(host_id, project_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS steward_directive_targets (
        id TEXT PRIMARY KEY NOT NULL,
        directive_id TEXT NOT NULL REFERENCES steward_directives(id) ON DELETE CASCADE,
        directive_version INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        target_kind TEXT NOT NULL CHECK(target_kind IN ('mandate', 'dispatch')),
        target_id TEXT NOT NULL,
        work_item_id TEXT,
        stage_id TEXT,
        mandate_epoch INTEGER,
        work_kind TEXT NOT NULL,
        impact TEXT NOT NULL CHECK(impact IN ('affected_block', 'affected_notify', 'unaffected')),
        delivery_status TEXT NOT NULL CHECK(delivery_status IN ('pending', 'applied', 'blocked_target', 'skipped_unaffected', 'skipped_human_owned', 'needs_human', 'failed', 'superseded')),
        client_message_id TEXT NOT NULL UNIQUE,
        detail TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        UNIQUE(directive_id, directive_version, target_kind, target_id)
      );
      CREATE INDEX IF NOT EXISTS steward_directive_targets_directive
        ON steward_directive_targets(directive_id, directive_version, delivery_status);
    `,
  },
  {
    // v91：ST-15 把人的判断容量计入调度——人类注意力/并发/额度策略与多目标准入/样例先行/释放调度队列
    version: 91,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_capacity_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        max_global_active INTEGER NOT NULL DEFAULT 3,
        max_project_active INTEGER NOT NULL DEFAULT 2,
        max_pending_human_decisions INTEGER NOT NULL DEFAULT 4,
        max_pending_subjective_reviews INTEGER NOT NULL DEFAULT 2,
        reserve_slots_for_manual INTEGER NOT NULL DEFAULT 1,
        daily_dispatch_budget INTEGER NOT NULL DEFAULT 20,
        max_retries_per_goal INTEGER NOT NULL DEFAULT 2,
        unknown_quota_behavior TEXT NOT NULL CHECK(unknown_quota_behavior IN ('conservative', 'pause')) DEFAULT 'conservative',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steward_capacity_queue (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        canonical_dir TEXT NOT NULL,
        action_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        scope_fingerprint TEXT NOT NULL,
        style_group_key TEXT NOT NULL DEFAULT '',
        verification_mode TEXT NOT NULL CHECK(verification_mode IN ('auto_verifiable', 'subjective_sample')) DEFAULT 'auto_verifiable',
        priority_rank INTEGER NOT NULL DEFAULT 50,
        explicit_user_priority INTEGER NOT NULL DEFAULT 0 CHECK (explicit_user_priority IN (0, 1)),
        urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
        state TEXT NOT NULL CHECK(state IN ('pending', 'admitted', 'admitted_pilot', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused', 'released', 'cancelled', 'reused')) DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT '',
        reuse_ref TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_capacity_queue_state
        ON steward_capacity_queue(host_id, state, explicit_user_priority DESC, priority_rank DESC, created_at ASC);
      CREATE INDEX IF NOT EXISTS steward_capacity_queue_style
        ON steward_capacity_queue(host_id, project_id, style_group_key, state);
    `,
  },
  {
    // v92：ST-16 长期托管，但不为了忙而制造工作——项目级长期职责、事件去重审计与复用/越界建议表
    version: 92,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_charters (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL UNIQUE,
        canonical_dir TEXT NOT NULL,
        read_generation INTEGER NOT NULL,
        manage_generation INTEGER NOT NULL,
        dispatch_generation INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK(state IN ('active', 'paused', 'revoked', 'expired')) DEFAULT 'active',
        scope_summary TEXT NOT NULL,
        allowed_work_kinds_json TEXT NOT NULL DEFAULT '["stability"]',
        excluded_work_kinds_json TEXT NOT NULL DEFAULT '["new_feature"]',
        priority INTEGER NOT NULL DEFAULT 50,
        max_dispatches_per_day INTEGER NOT NULL DEFAULT 3,
        max_active_goals INTEGER NOT NULL DEFAULT 1,
        expires_at_ms INTEGER,
        exit_conditions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_charters_state
        ON steward_charters(host_id, state, priority DESC);

      CREATE TABLE IF NOT EXISTS steward_charter_events (
        id TEXT PRIMARY KEY NOT NULL,
        charter_id TEXT NOT NULL REFERENCES steward_charters(id) ON DELETE CASCADE,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        event_key TEXT NOT NULL UNIQUE,
        event_kind TEXT NOT NULL CHECK(event_kind IN ('idle_tick', 'regression', 'duplicate_work', 'out_of_scope_opportunity', 'manual_session_event', 'goal_completed')),
        fingerprint TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        decision TEXT NOT NULL CHECK(decision IN ('dispatched', 'suggest_reuse', 'suggest_only', 'dedup_skip', 'noop', 'skipped_manual_session', 'blocked_budget', 'blocked_directive', 'blocked_capacity', 'blocked_expired', 'blocked_revoked', 'blocked_paused', 'blocked_active_cap')),
        dispatch_action_key TEXT,
        work_item_id TEXT,
        model_calls INTEGER NOT NULL DEFAULT 0,
        critical INTEGER NOT NULL DEFAULT 0 CHECK (critical IN (0, 1)),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_charter_events_charter
        ON steward_charter_events(charter_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS steward_charter_events_fp
        ON steward_charter_events(charter_id, fingerprint, decision);

      CREATE TABLE IF NOT EXISTS steward_charter_suggestions (
        id TEXT PRIMARY KEY NOT NULL,
        charter_id TEXT NOT NULL REFERENCES steward_charters(id) ON DELETE CASCADE,
        host_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('reuse', 'out_of_scope')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        reuse_ref TEXT,
        status TEXT NOT NULL CHECK(status IN ('open', 'accepted', 'dismissed')) DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_charter_suggestions_charter
        ON steward_charter_suggestions(charter_id, status, created_at DESC);
    `,
  },
  {
    // v93：ST-17 可选的跨端成果视图——按设备显式对象级授权与跨端单次消费防重放台账
    version: 93,
    sql: `
      CREATE TABLE IF NOT EXISTS steward_companion_grants (
        device_id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('mobile_cockpit', 'remote_desktop')),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        allowed_project_ids_json TEXT NOT NULL DEFAULT '[]',
        allow_decisions INTEGER NOT NULL DEFAULT 1 CHECK (allow_decisions IN (0, 1)),
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS steward_companion_grants_host
        ON steward_companion_grants(host_id, enabled);

      CREATE TABLE IF NOT EXISTS steward_companion_decisions (
        id TEXT PRIMARY KEY NOT NULL,
        host_id TEXT NOT NULL,
        result_id TEXT NOT NULL,
        result_seq INTEGER NOT NULL,
        artifact_version TEXT NOT NULL,
        mandate_id TEXT NOT NULL,
        mandate_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL CHECK(action IN ('keep', 'revise')),
        actor TEXT NOT NULL,
        actor_scope TEXT NOT NULL CHECK(actor_scope IN ('local_admin', 'remote_desktop', 'mobile_cockpit')),
        feedback_id TEXT,
        request_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('applied', 'superseded')) DEFAULT 'applied',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS steward_companion_decisions_once
        ON steward_companion_decisions(result_id, artifact_version)
        WHERE status = 'applied';
      CREATE INDEX IF NOT EXISTS steward_companion_decisions_recent
        ON steward_companion_decisions(host_id, created_at DESC);
    `,
  },
];

/** 当前代码期望的结构版本 */
export const LATEST_SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;

export interface OpenDatabaseResult {
  db: DatabaseSync;
  /** 本次执行了迁移且原库有数据时，迁移前备份的路径 */
  backupPath?: string;
}

/**
 * 打开（必要时创建）数据库并迁移到最新版本。
 * 每个迁移在独立事务内确认旧核心已退出、执行结构写入并检查外键，失败则回滚该版本。
 * currentOnly 给在线令牌命令使用：只打开已存在且版本匹配的库。
 */
export function openDatabase(path: string, options: { currentOnly?: boolean; leaseMs?: number } = {}): OpenDatabaseResult {
  if (options.currentOnly && !existsSync(path)) throw new Error('数据库不存在，请先启动核心');
  mkdirSync(dirname(path), { recursive: true });
  /** 打开前文件是否已有内容；空库首次初始化不需要备份 */
  const hadData = existsSync(path) && statSync(path).size > 0;
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000; PRAGMA mmap_size=268435456');
    const version = () => Number(db.prepare('PRAGMA user_version').get()!.user_version);
    const current = version();
    if (current > LATEST_SCHEMA_VERSION || (options.currentOnly && current !== LATEST_SCHEMA_VERSION)) {
      throw new Error(`数据库 v${current} 与当前程序 v${LATEST_SCHEMA_VERSION} 不兼容`);
    }
    if (options.currentOnly) return { db };
    const noWriter = () => {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_lock'").get()) {
        new CoreLock(db, 'migration', options.leaseMs ?? Infinity).assertAvailable();
      }
    };
    const pending = MIGRATIONS.filter(migration => migration.version > current);
    if (pending.length) noWriter();
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    if (!pending.length) return { db };

    let backupPath: string | undefined;
    if (hadData) {
      backupPath = join(dirname(path), `backup-v${current}-${Date.now()}.db`);
      db.prepare('VACUUM INTO ?').run(backupPath);
    }
    // 重建表需要暂时关闭外键；该 PRAGMA 在事务内无效，所以在事务外开关。
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      for (const migration of pending) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const lockedVersion = version();
          if (lockedVersion > LATEST_SCHEMA_VERSION) throw new Error(`数据库已升级到 v${lockedVersion}`);
          if (lockedVersion < migration.version) {
            noWriter();
            migration.run?.(db);
            db.exec(migration.sql);
            const violations = db.prepare('PRAGMA foreign_key_check').all();
            if (violations.length > 0) throw new Error(`外键校验失败: ${JSON.stringify(violations.slice(0, 3))}`);
            db.exec(`PRAGMA user_version = ${migration.version}`);
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw new Error(`数据库迁移 v${migration.version} 失败：${(error as Error).message}`, { cause: error });
        }
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
    return { db, backupPath };
  } catch (error) { db.close(); throw error; }
}
