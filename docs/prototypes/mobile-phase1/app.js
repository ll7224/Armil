(function () {
  "use strict";

  const SQUIRCLE =
    "M383.41 100H640.59C722.19 100 763 100 806.92 113.89C854.88 131.34 892.66 169.12 910.11 217.08C924 261 924 301.81 924 383.41V640.59C924 722.19 924 763 910.11 806.92C892.66 854.88 854.88 892.66 806.92 910.11C763 924 722.19 924 640.59 924H383.41C301.81 924 261 924 217.08 910.11C169.12 892.66 131.34 854.88 113.89 806.92C100 763 100 722.19 100 640.59V383.41C100 301.81 100 261 113.89 217.08C131.34 169.12 169.12 131.34 217.08 113.89C261 100 301.81 100 383.41 100Z";

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeBrandName(raw) {
    return String(raw || "")
      .replace(/[^A-Za-z0-9 ._-]/g, "")
      .slice(0, 24);
  }

  /* Strict Reicon 18x18 stroke-width 1.5 inside 24x24 box */
  function ri(paths) {
    return `<span class="ri-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg></span>`;
  }

  const RI = {
    down: ri('<path d="M6 9l6 6 6-6"/>'),
    left: ri('<path d="M15 18l-6-6 6-6"/>'),
    right: ri('<path d="M9 18l6-6-6-6"/>'),
    slide: ri('<path d="M8 7l-4 5 4 5M16 7l4 5-4 5M5 12h14"/>'),
    plus: ri('<path d="M12 5v14M5 12h14"/>'),
    check: ri('<path d="M5 13l4 4L19 7"/>'),
    x: ri('<path d="M6 6l12 12M18 6L6 18"/>'),
    target: ri('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'),
    clip: ri('<path d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-2.8-2.8l8.3-8.2"/>'),
    slash: ri('<path d="M16 5L8 19"/>'),
    send: ri('<path d="M12 19V5M6 11l6-6 6 6"/>'),
    stop: ri('<rect x="7" y="7" width="10" height="10" rx="2"/>'),
    sliders: ri('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),
    camera: ri('<path d="M4 8h3l2-2h6l2 2h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/><circle cx="12" cy="13" r="3"/>'),
    host: ri('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
    signal: ri('<path d="M4 18v-3M9 18v-6M14 18v-9M19 18v-12"/>'),
    battery: ri('<rect x="3" y="7" width="16" height="10" rx="2"/><path d="M21 10v4"/>'),
    branch: ri('<circle cx="6" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><path d="M6 8v8M18 8c0 4-6 4-12 4"/>')
  };

  /* Four-Level Keystone Joint SVG System */
  const KEYSTONE = {
    level1(dark, withSquircle = true) {
      const bg = dark ? "#1C1C1E" : "#F5F5F7";
      const border = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      const ink = dark ? "#F5F5F7" : "#181818";
      const accent = dark ? "#6EB2FF" : "#1F5FAE";
      return `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        ${withSquircle ? `<path d="${SQUIRCLE}" fill="${bg}" stroke="${border}" stroke-width="4"/>` : ""}
        <path fill="${ink}" d="M224 448H424V576H224ZM600 448H800V576H600Z"/>
        <path fill="${accent}" d="M448 224H576V800H448Z"/>
      </svg>`;
    },
    level2(dark, withSquircle = true) {
      const bg = dark ? "#1C1C1E" : "#F5F5F7";
      const border = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      const ink = dark ? "#F5F5F7" : "#181818";
      const accent = dark ? "#6EB2FF" : "#1F5FAE";
      return `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        ${withSquircle ? `<path d="${SQUIRCLE}" fill="${bg}" stroke="${border}" stroke-width="4"/>` : ""}
        <path fill="${ink}" d="M448 224H576V424H448ZM448 600H576V800H448ZM224 448H424V576H224ZM600 448H800V576H600Z"/>
        <path fill="${accent}" d="M448 448H576V576H448Z"/>
      </svg>`;
    },
    level3(dark, lifted = false, withSquircle = true) {
      const bg = dark ? "#1C1C1E" : "#F5F5F7";
      const border = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      const m1 = dark ? "#C7C7CC" : "#2C2C2E";
      const m2 = dark ? "#F5F5F7" : "#5A5A5F";
      const m3 = dark ? "#8E8E93" : "#161617";
      const cLeft = dark ? "#6EB2FF" : "#1F5FAE";
      const cRight = dark ? "#3C86DA" : "#163F73";
      const cTop = dark ? "#B5D8FF" : "#5A8FD6";
      const cls = lifted ? "luban-level3-svg is-tenon-lifted" : "luban-level3-svg";
      return `<svg class="${cls}" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        ${withSquircle ? `<path d="${SQUIRCLE}" fill="${bg}" stroke="${border}" stroke-width="4"/>` : ""}
        <g>
          <path fill="${m1}" d="M269.5 484L318 512L415 456L269.5 372Z"/>
          <path fill="${m2}" d="M366.5 316L269.5 372L415 456L415 344Z"/>
          <path fill="${m3}" d="M706 512L754.5 484L754.5 372L609 456Z"/>
          <path fill="${m2}" d="M657.5 316L609 344L609 456L754.5 372Z"/>
        </g>
        <g class="tenon-key-group" stroke="${bg}" stroke-width="10" stroke-linejoin="round" paint-order="stroke">
          <path fill="${cLeft}" d="M415 736L512 792L512 344L415 288Z"/>
          <path fill="${cRight}" d="M609 736L609 288L512 344L512 792Z"/>
          <path fill="${cTop}" d="M512 232L415 288L512 344L609 288Z"/>
        </g>
        <g stroke="${bg}" stroke-width="10" stroke-linejoin="round" paint-order="stroke">
          <path fill="${m1}" d="M657.5 708L657.5 596L512 512L512 624Z"/>
          <path fill="${m3}" d="M754.5 652L754.5 540L657.5 596L657.5 708Z"/>
          <path fill="${m2}" d="M609 456L512 512L657.5 596L754.5 540Z"/>
          <path fill="${m1}" d="M269.5 652L366.5 708L366.5 596L269.5 540Z"/>
          <path fill="${m3}" d="M512 624L512 512L366.5 596L366.5 708Z"/>
          <path fill="${m2}" d="M269.5 540L366.5 596L512 512L415 456Z"/>
        </g>
      </svg>`;
    },
    level4(dark) {
      const bg = dark ? "#1C1C1E" : "#F5F5F7";
      const border = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      const m1 = dark ? "#C7C7CC" : "#2C2C2E";
      const m2 = dark ? "#F5F5F7" : "#5A5A5F";
      const m3 = dark ? "#8E8E93" : "#161617";
      const cLeft = dark ? "#6EB2FF" : "#1F5FAE";
      const cRight = dark ? "#3C86DA" : "#163F73";
      const cTop = dark ? "#B5D8FF" : "#5A8FD6";
      return `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        <path d="${SQUIRCLE}" fill="${bg}" stroke="${border}" stroke-width="4"/>
        <path fill="${m1}" d="M606.5 784.7L606.5 675.6L464.8 593.8L464.8 702.9ZM228.6 566.5L275.8 593.8L275.8 539.3L323 512L228.6 457.5Z"/>
        <path fill="${m3}" d="M606.5 675.6L606.5 784.7L701 730.2L701 621.1Z"/>
        <path fill="${m2}" d="M701 621.1L606.5 566.5L559.2 593.8L512 566.5L464.8 593.8L606.5 675.6ZM323 402.9L228.6 457.5L323 512L370.3 484.7L370.3 430.2Z"/>
        <path fill="${m3}" d="M795.4 675.6L795.4 566.5L701 621.1L701 730.2Z"/>
        <path fill="${m2}" d="M701 621.1L795.4 566.5L653.7 484.7L653.7 539.3L606.5 566.5ZM323 402.9L370.3 430.2L370.3 375.6Z"/>
        <path fill="${m1}" d="M275.8 539.3L275.8 648.4L370.3 702.9L370.3 593.8Z"/>
        <path fill="${m3}" d="M370.3 702.9L464.8 648.4L464.8 593.8L512 566.5L512 512L370.3 593.8ZM701 512L748.2 484.7L748.2 375.6L653.7 430.2L653.7 484.7Z"/>
        <path fill="${m2}" d="M653.7 321.1L653.7 430.2L748.2 375.6ZM275.8 539.3L370.3 593.8L512 512L417.5 457.5Z"/>
        <path fill="${m1}" d="M275.8 757.5L370.3 812L370.3 702.9L275.8 648.4Z"/>
        <path fill="${m3}" d="M370.3 702.9L370.3 812L512 730.2L464.8 702.9L464.8 648.4ZM701 512L748.2 539.3L748.2 484.7Z"/>
        <path fill="${m1}" d="M464.8 375.6L370.3 321.1L370.3 484.7L417.5 457.5L464.8 484.7ZM417.5 784.7L464.8 812L464.8 757.5Z"/>
        <path fill="${m3}" d="M559.2 757.5L512 730.2L464.8 757.5L464.8 812Z"/>
        <path fill="${m2}" d="M464.8 266.5L370.3 321.1L464.8 375.6Z"/>
        <path fill="${cLeft}" d="M464.8 484.7L512 512L512 566.5L559.2 593.8L559.2 321.1L464.8 266.5Z"/>
        <path fill="${cRight}" d="M653.7 266.5L559.2 321.1L559.2 593.8L653.7 539.3Z"/>
        <path fill="${cTop}" d="M559.2 212L464.8 266.5L559.2 321.1L653.7 266.5Z"/>
        <path d="M512 730.2L559.2 757.5M323 402.9L370.3 430.2M370.3 430.2L370.3 375.6M464.8 430.2L464.8 375.6M701 512L748.2 539.3M701 512L748.2 484.7M653.7 593.8L701 621.1M370.3 702.9L417.5 675.6M464.8 757.5L512 730.2M417.5 784.7L464.8 757.5M275.8 593.8L275.8 539.3M653.7 375.6L653.7 321.1M464.8 702.9L512 730.2M370.3 484.7L370.3 430.2M370.3 484.7L417.5 457.5M653.7 484.7L701 512M653.7 539.3L653.7 484.7M323 512L370.3 484.7M275.8 539.3L323 512M653.7 430.2L653.7 375.6M653.7 484.7L653.7 430.2M464.8 321.1L464.8 266.5M464.8 702.9L464.8 648.4M606.5 566.5L653.7 593.8M606.5 566.5L653.7 539.3M701 730.2L701 675.6M417.5 457.5L464.8 484.7M275.8 648.4L323 675.6M417.5 675.6L464.8 648.4M464.8 484.7L464.8 430.2M464.8 593.8L512 566.5M512 566.5L559.2 593.8M464.8 648.4L464.8 593.8M559.2 593.8L606.5 566.5M701 675.6L701 621.1M464.8 484.7L512 512M512 566.5L512 512M323 675.6L370.3 702.9M464.8 375.6L464.8 321.1" stroke="${bg}" stroke-width="12" stroke-linecap="round" fill="none"/>
      </svg>`;
    }
  };

  const BRANDS = {
    armil: {
      id: "armil",
      name: "Armil",
      phonetic: "/ˈɑːr.mɪl/",
      recommended: true,
      riskLevel: "low",
      riskZh: "低风险 · GitHub / App Store / npm 三平台无同名（商标与域名未查）",
      riskEn: "Low Risk · Clean on GitHub, App Store & npm (trademarks/domains unchecked)",
      rootZh: "拉丁 armilla（精密浑仪枢环）· 全球开发者零文化门槛",
      rootEn: "Latin armilla (armillary gimbal ring)",
      storyZh: "5 个字母短促易记，面向全球开源开发者无任何文化前置门槛，直观表达精密机械中枢。",
      storyEn: "Crisp 5-letter engineering mark evoking a precision mechanical gimbal aligning parallel Mac agent worktrees.",
      scheme: "armil:// (+ agent-os://)"
    },
    pintle: {
      id: "pintle",
      name: "Pintle",
      phonetic: "/ˈpɪn.təl/",
      recommended: false,
      riskLevel: "low",
      riskZh: "低风险 · GitHub 与 AI 工具赛道无同名",
      riskEn: "Low Risk · Clean across GitHub & developer tooling",
      rootZh: "古典工程词汇「主心销 / 舵枢销」",
      rootEn: "Precision hinge / rudder pivot pin",
      storyZh: "直接呼应三轴心榫图标中央的青色立柱。",
      storyEn: "The central vertical pin around which a rudder pivots — matching the vertical cobalt keystone.",
      scheme: "pintle:// (+ agent-os://)"
    },
    crux: {
      id: "crux",
      name: "Crux",
      phonetic: "/krʌks/",
      recommended: false,
      riskLevel: "mid",
      riskZh: "中高撞名 · GitHub 有 redbadger/crux，npm 已占",
      riskEn: "Med-High Collision · redbadger/crux on GitHub, npm taken",
      rootZh: "拉丁「核心节点 / 决断要害」",
      rootEn: "Latin decisive pivot point",
      storyZh: "语义锋利，但开源社区同名较多。",
      storyEn: "Direct for human-in-the-loop control, though crowded in open-source registries.",
      scheme: "crux:// (+ agent-os://)"
    }
  };

  /* Exact Core Permission Modes (src/task-center/permission.ts:7) */
  const PERMISSION_MODES = ["default", "auto", "bypassPermissions"];
  const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

  /* Local Agents & Per-Model Supported Efforts (aligned with src/task-center/session-model.ts) */
  const AGENTS = {
    "local-claude": {
      id: "local-claude",
      engine: "claude-code",
      label: "Claude Code",
      short: "Claude",
      switchTiming: "immediate",
      accounts: ["Claude Max · Primary", "Anthropic API Key"],
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high", "max"], defaultEffort: "high", tagZh: "旗舰", tagEn: "Flagship" },
        { id: "claude-sonnet-5-0", label: "Sonnet 5.0", efforts: ["low", "medium", "high"], defaultEffort: "high", tagZh: "均衡", tagEn: "Balanced" },
        { id: "claude-haiku-4-5", label: "Haiku 4.5", efforts: [], defaultEffort: "default", tagZh: "快速", tagEn: "Fast" }
      ]
    },
    "local-codex": {
      id: "local-codex",
      engine: "codex",
      label: "Codex",
      short: "Codex",
      switchTiming: "next-turn",
      accounts: ["ChatGPT Pro · Primary", "OpenAI API Key"],
      models: [
        { id: "gpt-5.4-codex", label: "GPT-5.4 Codex", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", tagZh: "主力", tagEn: "Primary" },
        { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", efforts: ["low", "medium", "high"], defaultEffort: "medium", tagZh: "稳定", tagEn: "Stable" },
        { id: "o4-mini", label: "o4-mini", efforts: ["low", "medium", "high"], defaultEffort: "medium", tagZh: "轻量", tagEn: "Light" }
      ]
    },
    "local-agy": {
      id: "local-agy",
      engine: "agy",
      label: "Antigravity (agy)",
      short: "agy",
      switchTiming: "immediate",
      accounts: ["ACP Local · Primary"],
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["medium", "high", "xhigh"], defaultEffort: "high", tagZh: "ACP", tagEn: "ACP" },
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high", tagZh: "ACP", tagEn: "ACP" }
      ]
    }
  };

  const PROJECTS = ["agent-os", "billing-core", "ios-client"];

  const DIFF_FILES = [
    {
      file: "src/task-center/auth.ts",
      short: "auth.ts",
      stat: "+64 / -12",
      rows: [
        { ln: "18", s: " ", c: "export class AdminTokenStore {" },
        { ln: "19", s: "-", c: "  issue(): string {" },
        { ln: "19", s: "+", c: "  issueDevice(label: string, kind: 'desktop' | 'mobile') {" },
        { ln: "20", s: "+", c: "    const token = 'aos_' + randomBytes(32).toString('base64url');" },
        { ln: "21", s: "+", c: "    this.insertDeviceToken(label, kind, hashToken(token));" },
        { ln: "22", s: " ", c: "    return token;" },
        { ln: "23", s: " ", c: "  }" }
      ]
    },
    {
      file: "src/task-center/cockpit-push.ts",
      short: "cockpit-push.ts",
      stat: "+58 / -4",
      rows: [
        { ln: "42", s: " ", c: "export function sendPushAlert(alert: CockpitAlert, host: HostState) {" },
        { ln: "43", s: "+", c: "  if (host.desktopActiveSec < 60) return 'suppressed';" },
        { ln: "44", s: "+", c: "  const body = redactSummary(alert);" },
        { ln: "45", s: "+", c: "  return postRelay({ title: alert.title, body, url: alert.deepLink });" },
        { ln: "46", s: " ", c: "}" }
      ]
    },
    {
      file: "src/task-center/keep-awake.ts",
      short: "keep-awake.ts",
      stat: "+26 / -15",
      rows: [
        { ln: "11", s: " ", c: "export function spawnKeepAwake() {" },
        { ln: "12", s: "-", c: "  return spawn('caffeinate', ['-d']);" },
        { ln: "12", s: "+", c: "  return spawn('caffeinate', ['-i', '-s']);" },
        { ln: "13", s: " ", c: "}" }
      ]
    }
  ];

  function adaptEffortForModel(curEffort, modelMeta) {
    const supported = modelMeta.efforts || [];
    if (!supported.length) return "default";
    if (supported.includes(curEffort)) return curEffort;
    const rank = EFFORT_RANK[curEffort];
    if (rank !== undefined) {
      for (let i = supported.length - 1; i >= 0; i--) {
        if ((EFFORT_RANK[supported[i]] ?? 99) <= rank) return supported[i];
      }
    }
    return modelMeta.defaultEffort || supported[0];
  }

  function createInitialSessions() {
    return [
      {
        id: "e7b3",
        attempt: 2,
        project: "agent-os",
        agentId: "local-claude",
        model: "claude-opus-5-5",
        effort: "high",
        perm: "default",
        workspace: "Worktree",
        accountIdx: 0,
        status: "needs_approval", // needs_approval | needs_question | running | ready_review | accepted
        wait: "3m",
        titleZh: "多设备令牌与脱敏推送",
        titleEn: "Per-device tokens & push relay",
        cmd: "pnpm test tests/device-auth.test.mjs",
        summaryZh: "已完成 device_tokens 独立吊销与桌面活跃 60s 抑制，请求运行单测。",
        summaryEn: "Added device_tokens revocation and 60s desktop mute. Ready to run unit tests.",
        goalActive: true,
        goalPaused: false,
        goalSec: 868,
        goalObjective: "Finish device auth & pass unit tests",
        collabVerify: true,
        diffStat: "+148 / -31",
        approvalState: "pending", // pending | approved | denied | none
        pendingSwitch: null,
        accepted: false,
        appliedToLocal: false,
        turns: [
          {
            round: 1,
            collapsed: true,
            titleZh: "第 1 轮 · 读取 3 个核心文件",
            titleEn: "Round 1 · Read 3 core files",
            detailZh: "检查 auth.ts、notifier.ts 与 notifications.ts，确定多设备令牌表结构与桌面活跃抑制边界。",
            detailEn: "Inspected auth.ts, notifier.ts, and notifications.ts for token storage and push suppression."
          },
          {
            round: 2,
            collapsed: true,
            titleZh: "第 2 轮 · 修改 auth.ts & cockpit-push.ts",
            titleEn: "Round 2 · Edited auth.ts & cockpit-push.ts",
            detailZh: "新增 device_tokens 表与独立吊销接口；推送默认脱敏并附带 armil://task/e7b3 深链接。",
            detailEn: "Added device_tokens table with revoke endpoint; push alerts default to redacted payload."
          }
        ],
        events: [] // unified chronological timeline: { kind: 'user' | 'agent' | 'receipt' | 'error', textZh, textEn, text, at }
      },
      {
        id: "91c4",
        attempt: 1,
        project: "agent-os",
        agentId: "local-codex",
        model: "gpt-5.4-codex",
        effort: "high",
        perm: "auto",
        workspace: "Worktree",
        accountIdx: 0,
        status: "needs_question",
        wait: "1m",
        titleZh: "旧单令牌升级迁移确认",
        titleEn: "Legacy token migration",
        cmd: "",
        summaryZh: "发现现有 admin_tokens 表存有 1 条桌面令牌记录，请确认升级策略。",
        summaryEn: "Found 1 existing desktop row in admin_tokens. Confirm migration policy.",
        questions: [
          {
            qZh: "1/2 · 现有桌面单令牌如何迁移？",
            qEn: "1/2 · How should the existing desktop token migrate?",
            options: [
              { zh: "自动迁移为主桌面设备（推荐）", en: "Auto-migrate as primary desktop (Recommended)" },
              { zh: "强制重新签发全部令牌", en: "Require fresh re-issue for all devices" }
            ],
            selected: 0,
            custom: ""
          },
          {
            qZh: "2/2 · 旧令牌吊销宽限期？",
            qEn: "2/2 · Legacy token grace period?",
            options: [
              { zh: "5 分钟平滑切换（推荐）", en: "5-minute grace window (Recommended)" },
              { zh: "立即失效", en: "Revoke immediately" }
            ],
            selected: 0,
            custom: ""
          }
        ],
        questionStep: 0,
        questionPending: true,
        goalActive: false,
        goalPaused: false,
        goalSec: 0,
        goalObjective: "",
        collabVerify: false,
        diffStat: "+42 / -8",
        approvalState: "none",
        pendingSwitch: null,
        accepted: false,
        appliedToLocal: false,
        turns: [
          {
            round: 1,
            collapsed: true,
            titleZh: "第 1 轮 · 扫描 SQLite 迁移脚本",
            titleEn: "Round 1 · Scanned SQLite migrations",
            detailZh: "确认旧版 admin_tokens 单行主键约束与现有 Keychain 令牌读取逻辑。",
            detailEn: "Verified legacy admin_tokens primary key and macOS Keychain lookup."
          }
        ],
        events: []
      },
      {
        id: "8d02",
        attempt: 1,
        project: "ios-client",
        agentId: "local-agy",
        model: "gemini-4-neon",
        effort: "high",
        perm: "auto",
        workspace: "Local",
        accountIdx: 0,
        status: "ready_review",
        wait: "4m",
        titleZh: "OpenAPI 快照与 Swift DTO 校验",
        titleEn: "OpenAPI snapshot & Swift DTOs",
        cmd: "swift test --filter ContractTests",
        summaryZh: "63 个驾驶舱接口字段全部对齐，单测已通过，等待验收。",
        summaryEn: "All 63 cockpit API fields verified against Swift Codable DTOs. Ready to accept.",
        goalActive: false,
        goalPaused: false,
        goalSec: 0,
        goalObjective: "",
        collabVerify: false,
        diffStat: "+148 / -31",
        approvalState: "none",
        pendingSwitch: null,
        accepted: false,
        appliedToLocal: false,
        turns: [
          {
            round: 1,
            collapsed: true,
            titleZh: "第 1 轮 · 生成 OpenAPI 3.1 契约",
            titleEn: "Round 1 · Generated OpenAPI 3.1 contract",
            detailZh: "导出静态 schema 并完成 Swift Codable 单测。",
            detailEn: "Exported static schema and passed Swift Codable unit tests."
          }
        ],
        events: []
      },
      {
        id: "4a10",
        attempt: 3,
        project: "billing-core",
        agentId: "local-codex",
        model: "gpt-5.4-codex",
        effort: "xhigh",
        perm: "auto",
        workspace: "Worktree",
        accountIdx: 0,
        status: "running",
        wait: "06:12",
        titleZh: "对账批处理幂等性回归修复",
        titleEn: "Settlement batch idempotency fix",
        cmd: "pytest tests/test_settlement_idempotency.py",
        summaryZh: "正在 Worktree 中运行 18 项对账集成测试（第 4 轮）。",
        summaryEn: "Running 18 settlement integration tests in isolated worktree (round 4).",
        goalActive: true,
        goalPaused: false,
        goalSec: 372,
        goalObjective: "Pass all 18 idempotency tests",
        collabVerify: false,
        diffStat: "+92 / -19",
        approvalState: "none",
        pendingSwitch: null,
        accepted: false,
        appliedToLocal: false,
        turns: [
          {
            round: 1,
            collapsed: true,
            titleZh: "第 1–3 轮 · 修复重复入账竞态",
            titleEn: "Rounds 1–3 · Fixed duplicate ledger race",
            detailZh: "为 batch_id 加上唯一约束并重试事务冲突，前 15 项测试已通过。",
            detailEn: "Added unique constraint on batch_id; 15 of 18 tests passing."
          }
        ],
        events: []
      }
    ];
  }

  function makePhoneState(preset) {
    const base = {
      screen: "launch", // launch | wake | queue | chat | diff | host
      overlay: "", // "" | model | controls | sessions | new | files
      launchMode: "cold", // cold | first
      launchPhase: "probing", // probing | ready | offline
      launchDropRun: false,
      onboardingStep: "welcome", // welcome | scan | manual
      manualUrl: "https://mac-studio.ts.net",
      activeSessionId: "e7b3",
      queueIdx: 0,
      diffFileIdx: 0,
      slashOpen: false,
      attachedFile: "",
      draftText: "",
      draftFocused: false,
      railArmedKey: "",
      pendingDenySid: "",
      denyReason: "",
      pendingConfirm: "", // "" | "bypass" | "interrupt" | "apply" | "agy-goal" | "push-full"
      inlineError: "",
      goalDraftObjective: "",
      shouldScrollStream: false,
      newTask: {
        project: "agent-os",
        agentId: "local-claude",
        model: "claude-opus-5-5",
        workspace: "Local",
        perm: "auto",
        goal: false,
        goalObjective: "",
        prompt: ""
      },
      sessions: createInitialSessions()
    };
    return Object.assign(base, preset || {});
  }

  const params = new URLSearchParams(window.location.search);
  const prefersReduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const VALID_SCENES = new Set([
    "launch",
    "onboarding",
    "queue",
    "question",
    "chat",
    "model",
    "models",
    "controls",
    "sessions",
    "diff",
    "new",
    "host",
    "wake"
  ]);
  const rawSceneParam = params.get("scene");
  const initialScene = VALID_SCENES.has(rawSceneParam) ? rawSceneParam : "launch";
  const initialLayout = params.get("layout") === "flow" ? "flow" : "interactive";

  const state = {
    studioTab: params.get("tab") === "brand" ? "brand" : "prototype",
    layout: initialLayout,
    appearance: params.get("theme") === "dark" ? "dark" : "light",
    lang: params.get("lang") === "en" ? "en" : "zh",
    brandId: BRANDS[params.get("brand")] ? params.get("brand") : "armil",
    customBrandName: "",
    showExpiry: params.get("expiry") === "1",
    holdLaunch: params.get("hold") === "1",
    linkState: ["online", "offline", "conflict"].includes(params.get("link")) ? params.get("link") : "online",
    reduceMotion: params.has("motion") ? params.get("motion") === "reduce" : prefersReduced,
    iconTenonLifted: false,
    activeSceneBtn: initialScene,
    host: {
      endpoint: "https://mac-studio.ts.net",
      latency: "14ms",
      keepAwake: true,
      pushRedacted: true,
      pushProvider: "APNs / ntfy / Bark",
      deviceLabel: "mobile:iPhone"
    },
    apiLogs:
      initialScene === "launch"
        ? []
        : [
            {
              at: "20:08:12",
              method: "GET",
              status: 200,
              path: "/api/v1/cockpit?history=summary",
              detailZh: "Tailscale P2P 直连同步 4 个本机会话（3 项待处理）",
              detailEn: "Synced 4 local Mac sessions over Tailscale P2P (3 actionable)"
            }
          ],
    phones: {
      main: makePhoneState(),
      f1: makePhoneState({ screen: "queue", overlay: "", queueIdx: 0, activeSessionId: "e7b3" }),
      f2: makePhoneState({ screen: "chat", overlay: "", activeSessionId: "e7b3" }),
      f3: makePhoneState({ screen: "chat", overlay: "model", activeSessionId: "e7b3" }),
      f4: makePhoneState({ screen: "diff", overlay: "", activeSessionId: "8d02", diffFileIdx: 0 })
    }
  };

  const railArmTimers = {};
  const launchProbeTimers = {};
  const launchAutoTimers = {};
  const manualSecrets = {};

  function clearLaunchTimers(pid) {
    if (launchProbeTimers[pid]) {
      clearTimeout(launchProbeTimers[pid]);
      launchProbeTimers[pid] = null;
    }
    if (launchAutoTimers[pid]) {
      clearTimeout(launchAutoTimers[pid]);
      launchAutoTimers[pid] = null;
    }
  }

  function clearManualSecret(pid) {
    manualSecrets[pid] = "";
  }

  function parseHostEndpoint(raw) {
    const trimmed = (raw || "").trim();
    if (!trimmed) return null;
    let u;
    try {
      u = new URL(trimmed);
    } catch (_) {
      return null;
    }
    const isHttps = u.protocol === "https:";
    const isLocalHttp =
      u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
    if (!isHttps && !isLocalHttp) return null;
    if (u.username || u.password) return null;
    if (u.search || u.hash) return null;
    if (u.pathname && u.pathname !== "/") return null;
    if (!u.hostname || !/^[a-z0-9.-]+$/i.test(u.hostname)) return null;
    return u.origin;
  }

  function startColdLaunch(pid, opts) {
    const cfg = opts || {};
    const p = state.phones[pid];
    clearLaunchTimers(pid);
    clearManualSecret(pid);
    p.screen = "launch";
    p.overlay = "";
    p.launchMode = "cold";
    p.launchPhase = "probing";
    p.launchDropRun = true;
    p.inlineError = "";
    if (pid === "main") state.activeSceneBtn = "launch";
    if (!cfg.skipRender) render();

    launchProbeTimers[pid] = setTimeout(() => {
      launchProbeTimers[pid] = null;
      if (p.screen !== "launch" || p.launchMode !== "cold") return;

      if (state.linkState === "offline") {
        p.launchPhase = "offline";
        logMacApi(
          pid,
          "ERR",
          "/api/v1/health",
          "家机连接超时：Mac 离线或休眠中",
          "Health probe timeout: Mac offline or sleeping",
          503
        );
        render();
        return;
      }

      logMacApi(
        pid,
        "GET",
        "/api/v1/health",
        `家机连通 (${state.host.latency} · TLS P2P)`,
        `Host reachable (${state.host.latency} · TLS P2P)`,
        200
      );

      if (cfg.simulate401) {
        logMacApi(
          pid,
          "ERR",
          "/api/v1/cockpit?history=summary",
          "401 设备令牌已吊销：已清空钥匙串并转入重新配对",
          "401 Device token revoked: cleared Keychain, routing to pair",
          401
        );
        p.launchMode = "first";
        p.onboardingStep = "welcome";
        p.launchPhase = "ready";
        p.inlineError = t(
          "401 该设备令牌已在 Mac 端吊销，已清除钥匙串，请重新配对",
          "401 Device token revoked on Mac — Keychain cleared, pair again"
        );
        if (pid === "main") state.activeSceneBtn = "onboarding";
        render();
        return;
      }

      const pendingCount = pendingQueueItems(p).length;
      p.launchPhase = "ready";
      logMacApi(
        pid,
        "GET",
        "/api/v1/cockpit?history=summary",
        `钥匙串令牌核验通过，同步 ${pendingCount} 项待办`,
        `Keychain token verified, synced ${pendingCount} actionable items`,
        200
      );
      render();

      if (!state.holdLaunch) {
        launchAutoTimers[pid] = setTimeout(() => {
          launchAutoTimers[pid] = null;
          if (p.screen !== "launch" || p.launchMode !== "cold" || state.linkState === "offline" || state.holdLaunch) {
            return;
          }
          p.screen = "queue";
          p.overlay = "";
          if (pid === "main") state.activeSceneBtn = "queue";
          render();
        }, state.reduceMotion ? 450 : 700);
      }
    }, state.reduceMotion ? 10 : 480);
  }

  function applySceneToMain(scene, opts) {
    const cfg = opts || {};
    const p = state.phones.main;
    clearLaunchTimers("main");
    clearManualSecret("main");
    p.slashOpen = false;
    p.draftFocused = false;
    p.pendingConfirm = "";
    p.pendingDenySid = "";
    p.inlineError = "";
    if (scene === "onboarding") {
      p.screen = "launch";
      p.overlay = "";
      p.launchMode = "first";
      p.launchPhase = "ready";
      p.onboardingStep = "welcome";
      p.launchDropRun = false;
      state.activeSceneBtn = "onboarding";
    } else if (scene === "queue") {
      p.screen = "queue";
      p.overlay = "";
      p.queueIdx = 0;
      p.activeSessionId = "e7b3";
      state.activeSceneBtn = "queue";
    } else if (scene === "question") {
      p.screen = "queue";
      p.overlay = "";
      p.queueIdx = 1;
      p.activeSessionId = "91c4";
      state.activeSceneBtn = "question";
    } else if (scene === "chat") {
      p.screen = "chat";
      p.overlay = "";
      p.activeSessionId = "e7b3";
      state.activeSceneBtn = "chat";
    } else if (scene === "model" || scene === "models") {
      p.screen = "chat";
      p.overlay = "model";
      p.activeSessionId = "e7b3";
      state.activeSceneBtn = "model";
    } else if (scene === "controls") {
      p.screen = "chat";
      p.overlay = "controls";
      p.activeSessionId = "e7b3";
      state.activeSceneBtn = "chat";
    } else if (scene === "sessions") {
      p.screen = "queue";
      p.overlay = "sessions";
      state.activeSceneBtn = "queue";
    } else if (scene === "diff") {
      p.screen = "diff";
      p.overlay = "";
      p.activeSessionId = "8d02";
      p.diffFileIdx = 0;
      state.activeSceneBtn = "diff";
    } else if (scene === "new") {
      p.screen = "queue";
      p.overlay = "new";
      state.activeSceneBtn = "new";
    } else if (scene === "host") {
      p.screen = "host";
      p.overlay = "";
      state.activeSceneBtn = "host";
    } else if (scene === "wake") {
      p.screen = "wake";
      p.overlay = "";
      state.activeSceneBtn = "wake";
    } else {
      startColdLaunch("main", { skipRender: cfg.skipRender });
    }
  }

  applySceneToMain(initialScene, { skipRender: true });

  function t(zh, en) {
    return state.lang === "en" ? en : zh;
  }

  function currentBrand() {
    const b = BRANDS[state.brandId] || BRANDS.armil;
    const rawName = state.customBrandName.trim() || b.name;
    return { ...b, displayName: rawName, safeName: escapeHtml(rawName) };
  }

  function fmtTimer(sec) {
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function nowClock() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function logMacApi(pid, method, path, detailZh, detailEn, status = 200) {
    if (pid !== "main") return;
    state.apiLogs.unshift({ at: nowClock(), method, status, path, detailZh, detailEn });
    if (state.apiLogs.length > 6) state.apiLogs.pop();
  }

  function getSession(p, id) {
    return p.sessions.find((s) => s.id === (id || p.activeSessionId)) || p.sessions[0];
  }

  function agentMeta(agentId) {
    return AGENTS[agentId] || AGENTS["local-claude"];
  }

  function modelMeta(agentId, modelId) {
    const ag = agentMeta(agentId);
    return ag.models.find((m) => m.id === modelId) || ag.models[0];
  }

  /* Exact Core Accept Guard (src/task-center/local-executor.ts:4551) */
  function canAcceptSession(s) {
    const goalBlocks = s.goalActive && !s.goalPaused;
    return (
      s.status === "ready_review" &&
      !s.accepted &&
      s.approvalState !== "pending" &&
      !s.questionPending &&
      !goalBlocks
    );
  }

  function acceptBlockReason(s) {
    if (s.accepted) return t("已验收", "Already accepted");
    if (s.status === "interrupted") return t("会话已中断，不可验收", "Interrupted · Cannot accept");
    if (s.approvalState === "pending") return t("存在待批准命令", "Pending tool approval");
    if (s.questionPending) return t("存在待回答提问", "Pending structured question");
    if (s.goalActive && !s.goalPaused) return t("目标模式运行中", "Goal Mode active");
    if (s.status === "running") return t("当前轮运行中", "Turn still running");
    return t("暂不可验收", "Not ready to accept");
  }

  /* Needs-You Queue: Approvals + Questions + Ready to Accept + Interrupted */
  function pendingQueueItems(p) {
    return p.sessions.filter(
      (s) =>
        (s.status === "needs_approval" && s.approvalState === "pending") ||
        (s.status === "needs_question" && s.questionPending) ||
        s.status === "interrupted" ||
        canAcceptSession(s)
    );
  }

  function checkLinkGuard(pid, s, path) {
    const p = state.phones[pid];
    if (state.linkState === "offline") {
      p.inlineError = t("家机 Mac 离线或休眠中，已暂停写入", "Home Mac offline · Reconnecting");
      logMacApi(pid, "ERR", path, "连接超时：家机未响应", "Timeout: Home Mac unreachable", 503);
      return false;
    }
    if (state.linkState === "conflict") {
      p.inlineError = t("409 冲突：该事项已在 Mac 桌面端处理，请刷新状态", "409 Conflict: Already decided on Mac desktop");
      if (s) {
        s.events.push({
          kind: "error",
          at: nowClock(),
          textZh: "409 冲突 · 桌面端已抢先处理，已拒绝重复提交",
          textEn: "409 Conflict · Already decided on Mac desktop"
        });
      }
      logMacApi(pid, "409", path, "409 冲突：对象版本已变更", "409 Conflict: Stale state", 409);
      return false;
    }
    p.inlineError = "";
    return true;
  }

  function checkPairGuard(pid, path) {
    const p = state.phones[pid];
    if (state.linkState === "offline") {
      p.inlineError = t(
        "无法连接该家机，请确认 Mac 已开机并接入同一 Tailscale 组网",
        "Cannot reach host — check Mac power and Tailscale connection"
      );
      logMacApi(pid, "ERR", path, "配对连接超时：无法访问家机地址", "Pairing timeout: host unreachable", 503);
      return false;
    }
    if (state.linkState === "conflict") {
      p.inlineError = t(
        "配对码已过期或已被使用，请在 Mac 桌面端刷新二维码",
        "Pairing code expired or already used — generate a new code on Mac"
      );
      logMacApi(pid, "409", path, "配对失败：一次性配对码已过期或已被使用", "409 Pairing failed: code expired or already used", 409);
      return false;
    }
    p.inlineError = "";
    return true;
  }

  function pushEvent(p, s, ev) {
    s.events.push(ev);
    p.shouldScrollStream = true;
  }

  /* ==========================================================================
     COMMON IPHONE CHROME
     ========================================================================== */
  function renderSafeTop() {
    return `<div class="ios-safe-top">
      <span>20:08</span>
      <div class="dynamic-island"></div>
      <div class="status-cluster">${RI.signal}${RI.battery}</div>
    </div>`;
  }

  function renderTopBanners(pid, opts) {
    const includeHost = !opts || opts.includeHost !== false;
    const out = [];
    if (includeHost) {
      if (state.linkState === "offline") {
        out.push(`<div class="status-banner is-alert">
          <span>${t("Mac 离线 · 重连中…", "Mac offline · Reconnecting…")}</span>
          <button type="button" class="banner-action-btn" data-act="set-link-online" data-p="${pid}">${t("重试", "Retry")}</button>
        </div>`);
      } else if (state.linkState === "conflict") {
        out.push(`<div class="status-banner is-alert">
          <span>${t("409 状态冲突 · 桌面端已变更", "409 Conflict · Updated on Mac")}</span>
          <button type="button" class="banner-action-btn" data-act="set-link-online" data-p="${pid}">${t("刷新", "Sync")}</button>
        </div>`);
      }
    }
    if (state.showExpiry) {
      out.push(`<div class="status-banner">
        <span>${t("免费自签剩 2 天到期", "Free signing: 2d left")}</span>
        <button type="button" class="banner-action-btn" data-act="go-screen" data-p="${pid}" data-screen="host">${t("续签", "Renew")}</button>
      </div>`);
    }
    return out.join("");
  }

  /* ==========================================================================
     CENTER-ORIGIN BIDIRECTIONAL SLIDE-TO-CONFIRM RAIL
     ========================================================================== */
  function renderConfirmRail(pid, opts) {
    const p = state.phones[pid];
    const leftKey = `${opts.kind}:${opts.sessionId}:left`;
    const rightKey = `${opts.kind}:${opts.sessionId}:right`;
    const isLeftArmed = p.railArmedKey === leftKey;
    const isRightArmed = p.railArmedKey === rightKey;
    const leftText = isLeftArmed ? t("再按确认", "Press again") : opts.leftLabel;
    const rightText = isRightArmed ? t("再按确认", "Press again") : opts.rightLabel;
    const rightCls = opts.kind === "accept" ? "rail-pole is-accept" : "rail-pole is-approve";
    const offline = state.linkState === "offline";
    const disabledAttr = offline ? 'aria-disabled="true"' : "";

    return `<div
      class="confirm-rail ${isLeftArmed || isRightArmed ? "is-armed" : ""}"
      data-rail="${pid}"
      data-rail-kind="${opts.kind}"
      data-rail-sid="${escapeHtml(opts.sessionId)}"
      tabindex="${offline ? "-1" : "0"}"
      role="slider"
      aria-label="${escapeHtml(opts.ariaLabel)}"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow="50"
      ${disabledAttr}
    >
      <span class="rail-pole">${escapeHtml(leftText)}</span>
      <div class="rail-knob" data-rail-knob="${pid}" style="left:calc(50% - 24px)">
        ${RI.slide}
      </div>
      <span class="${rightCls}">${escapeHtml(rightText)}</span>
    </div>`;
  }

  /* ==========================================================================
     STRUCTURED QUESTION CARD (SHARED BY QUEUE & CHAT — NEUTRAL STYLE)
     ========================================================================== */
  function renderStructuredQuestionCard(pid, s, compact) {
    const qList = s.questions || [];
    const qIdx = Math.min(s.questionStep || 0, Math.max(0, qList.length - 1));
    const q = qList[qIdx];
    if (!q) return "";
    const offline = state.linkState === "offline";

    const optionsHtml = q.options
      .map((opt, oi) => {
        const sel = !q.custom.trim() && q.selected === oi;
        return `<button
          type="button"
          class="option-btn ${sel ? "is-selected" : ""}"
          aria-pressed="${sel ? "true" : "false"}"
          data-act="pick-q-option"
          data-p="${pid}"
          data-sid="${s.id}"
          data-qidx="${qIdx}"
          data-oidx="${oi}"
          ${offline ? "disabled" : ""}
        >
          <span>${escapeHtml(t(opt.zh, opt.en))}</span>
          ${sel ? RI.check : ""}
        </button>`;
      })
      .join("");

    const isLast = qIdx >= qList.length - 1;

    return `<div class="stack-col-sm">
      <div class="row-between">
        <span class="t-14-m">${escapeHtml(t(q.qZh, q.qEn))}</span>
        ${
          qList.length > 1
            ? `<button type="button" class="strip-btn" data-act="step-question" data-p="${pid}" data-sid="${s.id}">${
                isLast ? t("上一题", "Prev") : t("下一题", "Next")
              }</button>`
            : ""
        }
      </div>
      <div class="option-list">${optionsHtml}</div>
      <input
        type="text"
        class="custom-answer-input"
        data-custom-answer="${pid}"
        data-sid="${s.id}"
        data-qidx="${qIdx}"
        placeholder="${t("或输入自定义回答…", "Or type a custom answer...")}"
        value="${escapeHtml(q.custom)}"
        ${offline ? "disabled" : ""}
      />
      <div class="row-gap">
        ${
          compact
            ? ""
            : `<button type="button" class="btn-flat" data-act="open-session" data-p="${pid}" data-sid="${s.id}">${t("对话", "Chat")}</button>`
        }
        <button type="button" class="btn-flat" data-act="skip-question" data-p="${pid}" data-sid="${s.id}" ${offline ? "disabled" : ""}>
          ${t("跳过", "Skip")}
        </button>
        <button type="button" class="btn-primary" style="flex:1" data-act="submit-question" data-p="${pid}" data-sid="${s.id}" ${offline ? "disabled" : ""}>
          ${RI.send}<span>${t("提交回答", "Submit")}</span>
        </button>
      </div>
    </div>`;
  }

  /* ==========================================================================
     SCREEN: LAUNCH SCREEN & FIRST-RUN ONBOARDING (COLD SPLASH + PAIR)
     ========================================================================== */
  function renderLaunch(pid) {
    const p = state.phones[pid];
    const brand = currentBrand();
    const dark = state.appearance === "dark";
    const pendingCount = pendingQueueItems(p).length;
    const isCold = p.launchMode === "cold";
    const offline = state.linkState === "offline";

    if (isCold) {
      const hostName = escapeHtml(state.host.endpoint.replace(/^https?:\/\//i, ""));
      const isOfflineLaunch = offline || p.launchPhase === "offline";
      const statusChip = isOfflineLaunch
        ? `<span class="tag-stop t-mono">${t("Mac 离线 · 重连中", "Mac offline · Reconnecting")}</span>`
        : p.launchPhase === "probing"
        ? `<span class="tag-neutral t-mono">${t(`握手 · ${hostName}…`, `Connecting · ${hostName}…`)}</span>`
        : `<span class="tag-accent t-mono">TLS P2P · ${escapeHtml(state.host.latency)} · ${pendingCount} ${t("待处理", "pending")}</span>`;

      const offlineActions = isOfflineLaunch
        ? `<div class="launch-bottom-anchor">
            <button type="button" class="btn-primary btn-full" data-act="retry-launch" data-p="${pid}">
              <span>${t("重试连接", "Retry Connection")}</span>
            </button>
            <button type="button" class="btn-flat btn-full" data-act="enter-workspace-offline" data-p="${pid}">
              <span>${t("查看离线缓存", "View Cached Queue")}</span>
            </button>
          </div>`
        : "";

      return `
        ${renderSafeTop()}
        <div class="launch-banners-overlay">${renderTopBanners(pid)}</div>
        <div class="launch-cold-stage">
          <div class="launch-center-anchor">
            <div class="launch-mark" data-launch-mark="${pid}">
              ${KEYSTONE.level3(dark, false, true)}
            </div>
          </div>
          <div class="launch-meta-anchor">
            <h2 class="launch-wordmark">${brand.safeName}</h2>
            ${statusChip}
          </div>
          ${offlineActions}
        </div>
      `;
    }

    /* First-Run Onboarding: Welcome -> Scan QR / Manual Pair (No host banners before pairing) */
    const compactHero = `<div class="launch-hero is-compact">
      <div class="launch-mark is-sm">${KEYSTONE.level4(dark)}</div>
      <h2 class="launch-wordmark">${brand.safeName}</h2>
    </div>`;

    if (p.onboardingStep === "scan") {
      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid, { includeHost: false })}
        <div class="launch-shell">
          ${compactHero}
          <div class="launch-body">
            ${p.inlineError ? `<div class="system-receipt is-err"><span>${escapeHtml(p.inlineError)}</span></div>` : ""}
            <div class="scanner-box">
              ${RI.camera}
              <span class="t-14-m">${t("对准 Mac 桌面端配对二维码", "Point at Mac Desktop QR Code")}</span>
              <span class="t-14">${t("配对码 2 分钟有效 · 阶段 2 桌面端出码", "2-min one-time code · Mac desktop (Phase 2)")}</span>
            </div>
          </div>
          <div class="stack-col-sm">
            <button type="button" class="btn-primary btn-full" data-act="complete-pair-qr" data-p="${pid}">
              ${RI.check}<span>${t("模拟扫码完成配对", "Simulate QR Pair")}</span>
            </button>
            <button type="button" class="btn-flat btn-full" data-act="onboarding-step" data-p="${pid}" data-step="welcome">
              <span>${t("返回", "Back")}</span>
            </button>
          </div>
        </div>
      `;
    }

    if (p.onboardingStep === "manual") {
      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid, { includeHost: false })}
        <div class="launch-shell">
          ${compactHero}
          <form class="launch-form" data-manual-pair-form="${pid}" novalidate>
            <div class="launch-body">
              ${p.inlineError ? `<div class="system-receipt is-err"><span>${escapeHtml(p.inlineError)}</span></div>` : ""}
              <div class="sheet-section">
                <label class="t-14" for="manualUrl-${pid}">${t("家机地址", "Host Endpoint")}</label>
                <input
                  id="manualUrl-${pid}"
                  type="url"
                  inputmode="url"
                  autocapitalize="none"
                  autocorrect="off"
                  spellcheck="false"
                  autocomplete="off"
                  class="custom-answer-input t-mono"
                  data-manual-url="${pid}"
                  placeholder="https://mac-studio.ts.net"
                  value="${escapeHtml(p.manualUrl)}"
                />
              </div>
              <div class="sheet-section">
                <label class="t-14" for="manualCode-${pid}">${t("一次性配对码", "One-Time Pairing Code")}</label>
                <input
                  id="manualCode-${pid}"
                  type="password"
                  autocapitalize="none"
                  autocorrect="off"
                  spellcheck="false"
                  autocomplete="one-time-code"
                  class="custom-answer-input t-mono"
                  data-manual-code="${pid}"
                  placeholder="${t("6–32 位配对码", "6–32 char pairing code")}"
                />
              </div>
            </div>
            <div class="stack-col-sm">
              <button type="submit" class="btn-primary btn-full">
                ${RI.check}<span>${t("配对并存入钥匙串", "Pair & Save to Keychain")}</span>
              </button>
              <button type="button" class="btn-flat btn-full" data-act="onboarding-step" data-p="${pid}" data-step="welcome">
                <span>${t("返回", "Back")}</span>
              </button>
            </div>
          </form>
        </div>
      `;
    }

    return `
      ${renderSafeTop()}
      ${renderTopBanners(pid, { includeHost: false })}
      <div class="launch-shell">
        ${compactHero}
        <div class="launch-body">
          ${p.inlineError ? `<div class="system-receipt is-err"><span>${escapeHtml(p.inlineError)}</span></div>` : ""}
          <div class="launch-step-row">
            <span class="launch-step-num">1</span>
            <div class="launch-step-text">
              <span class="t-14-m">Tailscale</span>
              <span class="t-14">${t("与家机 Mac 接入同一私有组网", "Join the same private tailnet as your Mac")}</span>
            </div>
          </div>
          <div class="launch-step-row">
            <span class="launch-step-num">2</span>
            <div class="launch-step-text">
              <span class="t-14-m">Mac Core</span>
              <span class="t-14">${t("在 Mac 桌面端生成 2 分钟一次性配对码", "Generate a 2-min one-time pairing code on Mac")}</span>
            </div>
          </div>
          <div class="launch-step-row">
            <span class="launch-step-num">3</span>
            <div class="launch-step-text">
              <span class="t-14-m">Keychain</span>
              <span class="t-14">${t("独立设备令牌存入钥匙串，可随时吊销", "Per-device token stored in iOS Keychain")}</span>
            </div>
          </div>
        </div>
        <div class="stack-col-sm">
          <button type="button" class="btn-primary btn-full" data-act="onboarding-step" data-p="${pid}" data-step="scan">
            ${RI.camera}<span>${t("扫描 Mac 二维码", "Scan Mac QR Code")}</span>
          </button>
          <button type="button" class="btn-flat btn-full" data-act="onboarding-step" data-p="${pid}" data-step="manual">
            <span>${t("手动输入地址与配对码", "Pair Manually")}</span>
          </button>
        </div>
      </div>
    `;
  }

  /* ==========================================================================
     SCREEN: LOCK-SCREEN PUSH WAKE
     ========================================================================== */
  function renderWake(pid) {
    const brand = currentBrand();
    const dark = state.appearance === "dark";
    return `
      ${renderSafeTop()}
      <div class="wake-overlay">
        <div class="wake-clock">
          <span class="wake-date">${t("12月7日 星期一", "Monday, Dec 7")}</span>
          <span class="wake-time">20:08</span>
        </div>

        <button type="button" class="push-banner" data-act="go-screen" data-p="${pid}" data-screen="queue">
          <div class="push-banner-top">
            <span class="push-app-id">
              <span class="push-mini-mark">${KEYSTONE.level2(dark, true)}</span>
              <span>${brand.safeName}</span>
            </span>
            <span>${t("现在", "now")}</span>
          </div>
          <p class="t-16-m">${t("#e7b3 · Claude Code 等待批准", "#e7b3 · Claude Code awaits approval")}</p>
          <p class="t-14">${t("agent-os · 命令执行请求", "agent-os · Command request")}</p>
        </button>
      </div>
    `;
  }

  /* ==========================================================================
     SCREEN: QUEUE (FOCUS STACK — APPROVALS, QUESTIONS, READY TO ACCEPT)
     ========================================================================== */
  function renderQueue(pid) {
    const p = state.phones[pid];
    const brand = currentBrand();
    const pending = pendingQueueItems(p);
    const activeCount = p.sessions.filter((s) => !s.accepted).length;

    const topStrip = `<div class="top-strip">
      <button type="button" class="strip-btn" data-act="open-overlay" data-p="${pid}" data-overlay="sessions">
        <span>${brand.safeName} · ${activeCount}</span>
        ${RI.down}
      </button>
      <div class="top-cluster">
        <button type="button" class="strip-btn is-icon" data-act="open-overlay" data-p="${pid}" data-overlay="new" aria-label="${t("新建任务", "New Task")}" ${state.linkState === "offline" ? "disabled" : ""}>
          ${RI.plus}
        </button>
        <button type="button" class="strip-btn is-icon" data-act="go-screen" data-p="${pid}" data-screen="host" aria-label="${t("家机状态", "Mac Host")}">
          ${RI.host}
        </button>
      </div>
    </div>`;

    if (pending.length === 0) {
      const remaining = p.sessions.filter((s) => !s.accepted);
      const listHtml = remaining
        .map((s) => {
          const ag = agentMeta(s.agentId);
          const m = modelMeta(s.agentId, s.model);
          return `<button type="button" class="session-row-btn" data-act="open-session" data-p="${pid}" data-sid="${s.id}">
            <div class="session-row-meta">
              <span class="t-14-m">${escapeHtml(t(s.titleZh, s.titleEn))}</span>
              <span class="t-14 t-mono">${escapeHtml(ag.short)} · ${escapeHtml(m.label)}</span>
            </div>
            <span class="tag-accent">${s.status === "running" ? t("运行中", "Running") : t("就绪", "Ready")}</span>
          </button>`;
        })
        .join("");

      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid)}
        <div class="app-shell">
          ${topStrip}
          <div class="focus-stack-area">
            <div class="focus-sheet">
              <div class="stack-col">
                <div class="row-between">
                  <span class="tag-accent">${RI.check}<span>${t("待处理 0", "0 Pending")}</span></span>
                  <span class="t-14 t-mono">Mac · ${escapeHtml(state.host.latency)}</span>
                </div>
                <div class="stack-col-sm">${listHtml}</div>
              </div>
              <button type="button" class="btn-primary btn-full" data-act="open-overlay" data-p="${pid}" data-overlay="new" ${state.linkState === "offline" ? "disabled" : ""}>
                ${RI.plus}<span>${t("新建任务", "New Task")}</span>
              </button>
            </div>
          </div>
        </div>
      `;
    }

    const idx = ((p.queueIdx % pending.length) + pending.length) % pending.length;
    const cur = pending[idx];
    const ag = agentMeta(cur.agentId);
    const m = modelMeta(cur.agentId, cur.model);
    const remainingEdges = Math.min(2, pending.length - 1);

    const edgesHtml =
      remainingEdges > 0
        ? `<div class="stack-edges">
            <div class="stack-edge-line"></div>
            ${remainingEdges > 1 ? '<div class="stack-edge-line is-second"></div>' : ""}
          </div>`
        : "";

    const navHeader = `<div class="row-gap">
      <span class="t-14 t-mono">${idx + 1}/${pending.length}</span>
      ${
        pending.length > 1
          ? `<button type="button" class="strip-btn is-icon" data-act="cycle-queue" data-p="${pid}" aria-label="${t("下一项", "Next item")}">${RI.right}</button>`
          : ""
      }
    </div>`;

    /* Structured Question Leaf (Neutral Accent, NOT Stop Red) */
    if (cur.status === "needs_question" && cur.questionPending) {
      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid)}
        <div class="app-shell">
          ${topStrip}
          <div class="focus-stack-area">
            <div class="focus-sheet">
              <div class="stack-col">
                <div class="row-between">
                  <span class="tag-neutral">${t("待回答", "Question")} · ${escapeHtml(cur.wait)}</span>
                  ${navHeader}
                </div>
                <div class="row-between">
                  <span class="t-14 t-mono">${escapeHtml(ag.short)} · ${escapeHtml(m.label)}</span>
                  <span class="t-14 t-mono">${escapeHtml(cur.project)} #${escapeHtml(cur.id)}</span>
                </div>
                <h2 class="t-18">${escapeHtml(t(cur.titleZh, cur.titleEn))}</h2>
                ${renderStructuredQuestionCard(pid, cur, false)}
              </div>
            </div>
            ${edgesHtml}
          </div>
        </div>
      `;
    }

    /* Interrupted Leaf (Cannot be accepted; resume via Chat follow-up) */
    if (cur.status === "interrupted") {
      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid)}
        <div class="app-shell">
          ${topStrip}
          <div class="focus-stack-area">
            <div class="focus-sheet">
              <div class="stack-col">
                <div class="row-between">
                  <span class="tag-neutral">${t("已中断", "Interrupted")}</span>
                  ${navHeader}
                </div>
                <div class="row-between">
                  <span class="t-14 t-mono">${escapeHtml(ag.short)} · ${escapeHtml(m.label)}</span>
                  <span class="t-14 t-mono">${escapeHtml(cur.project)} #${escapeHtml(cur.id)}</span>
                </div>
                <h2 class="t-18">${escapeHtml(t(cur.titleZh, cur.titleEn))}</h2>
                <p class="t-16">${escapeHtml(t("当前轮已中断，发送新指令即可在原上下文继续。", "Turn was interrupted. Send a follow-up in Chat to resume."))}</p>
              </div>
              <button type="button" class="btn-primary btn-full" data-act="open-session" data-p="${pid}" data-sid="${cur.id}">
                <span>${t("进入对话继续", "Resume in Chat")}</span>
              </button>
            </div>
            ${edgesHtml}
          </div>
        </div>
      `;
    }

    /* Ready-to-Review / Accept Leaf (#8d02) */
    if (canAcceptSession(cur)) {
      return `
        ${renderSafeTop()}
        ${renderTopBanners(pid)}
        <div class="app-shell">
          ${topStrip}
          <div class="focus-stack-area">
            <div class="focus-sheet">
              <div class="stack-col">
                <div class="row-between">
                  <span class="tag-accent">${t("待验收", "Review")} · ${escapeHtml(cur.wait)}</span>
                  ${navHeader}
                </div>
                <div class="row-between">
                  <span class="t-14 t-mono">${escapeHtml(ag.short)} · ${escapeHtml(m.label)}</span>
                  <span class="t-14 t-mono">${escapeHtml(cur.project)} #${escapeHtml(cur.id)}</span>
                </div>
                <h2 class="t-18">${escapeHtml(t(cur.titleZh, cur.titleEn))}</h2>
                <p class="t-16">${escapeHtml(t(cur.summaryZh, cur.summaryEn))}</p>
                <div class="cmd-surface">${escapeHtml(cur.diffStat)} · ${escapeHtml(cur.workspace)}</div>
              </div>

              <div class="row-gap">
                <button type="button" class="btn-flat" style="flex:1" data-act="open-diff" data-p="${pid}" data-sid="${cur.id}">
                  <span>${t("审阅 Diff", "Inspect Diff")}</span>
                </button>
                <button type="button" class="btn-flat" data-act="open-session" data-p="${pid}" data-sid="${cur.id}">
                  <span>${t("对话", "Chat")}</span>
                </button>
              </div>
            </div>
            ${edgesHtml}
          </div>

          ${renderConfirmRail(pid, {
            kind: "accept",
            sessionId: cur.id,
            leftLabel: t("← 追问", "← Follow up"),
            rightLabel: t("右滑验收 →", "Slide to accept →"),
            ariaLabel: t("左滑追问或右滑验收", "Slide left to follow up or right to accept")
          })}
        </div>
      `;
    }

    /* Tool Approval Focus Leaf */
    const denyPrompt =
      p.pendingDenySid === cur.id
        ? `<div class="inline-confirm">
            <input
              type="text"
              class="custom-answer-input"
              data-deny-reason="${pid}"
              placeholder="${t("可选：说明拒绝原因给 Agent…", "Optional reason for denying...")}"
              value="${escapeHtml(p.denyReason)}"
            />
            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="cancel-deny" data-p="${pid}">${t("取消", "Cancel")}</button>
              <button type="button" class="btn-stop" style="flex:1" data-act="confirm-deny" data-p="${pid}" data-sid="${cur.id}">${t("确认拒绝", "Confirm Deny")}</button>
            </div>
          </div>`
        : renderConfirmRail(pid, {
            kind: "approve",
            sessionId: cur.id,
            leftLabel: t("← 拒绝", "← Deny"),
            rightLabel: t("滑到底批准 →", "Slide to approve →"),
            ariaLabel: t("滑动批准或拒绝", "Slide to approve or deny")
          });

    return `
      ${renderSafeTop()}
      ${renderTopBanners(pid)}
      <div class="app-shell">
        ${topStrip}
        <div class="focus-stack-area">
          <div class="focus-sheet">
            <div class="stack-col">
              <div class="row-between">
                <span class="tag-stop">${t("待批准", "Approval")} · ${escapeHtml(cur.wait)}</span>
                ${navHeader}
              </div>
              <div class="row-between">
                <span class="t-14 t-mono">${escapeHtml(ag.short)} · ${escapeHtml(m.label)}</span>
                <span class="t-14 t-mono">${escapeHtml(cur.project)} #${escapeHtml(cur.id)}</span>
              </div>
              <h2 class="t-18">${escapeHtml(t(cur.titleZh, cur.titleEn))}</h2>
              <div class="cmd-surface">${escapeHtml(cur.cmd)}</div>
              <p class="t-16">${escapeHtml(t(cur.summaryZh, cur.summaryEn))}</p>
            </div>

            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="open-session" data-p="${pid}" data-sid="${cur.id}">
                <span>${t("对话与换模", "Open Chat")}</span>
              </button>
              <button type="button" class="btn-flat" data-act="open-diff" data-p="${pid}" data-sid="${cur.id}">
                <span class="t-mono">${escapeHtml(cur.diffStat)}</span>
              </button>
            </div>
          </div>
          ${edgesHtml}
        </div>

        ${denyPrompt}
      </div>
    `;
  }

  /* ==========================================================================
     SCREEN: LIVE SESSION CHAT (SINGLE-LAYER STREAM, SEPARATE INTERRUPT & SEND)
     ========================================================================== */
  function renderChat(pid) {
    const p = state.phones[pid];
    const s = getSession(p);
    const ag = agentMeta(s.agentId);
    const m = modelMeta(s.agentId, s.model);
    const readOnly = s.accepted || state.linkState === "offline";

    const foldedTurnsHtml = s.turns
      .map((turn, idx) => {
        const isOpen = !turn.collapsed;
        return `
          <button type="button" class="turn-crease-btn" aria-expanded="${isOpen ? "true" : "false"}" data-act="toggle-turn" data-p="${pid}" data-sid="${s.id}" data-idx="${idx}">
            <span>${escapeHtml(t(turn.titleZh, turn.titleEn))}</span>
            <span class="t-mono">${isOpen ? "−" : "+"}</span>
          </button>
          ${isOpen ? `<div class="turn-detail">${escapeHtml(t(turn.detailZh, turn.detailEn))}</div>` : ""}
        `;
      })
      .join("");

    /* Unified Chronological Events (Messages + System Receipts + Errors) */
    const eventsHtml = s.events
      .map((ev) => {
        if (ev.kind === "receipt" || ev.kind === "error") {
          return `<div class="system-receipt ${ev.kind === "error" ? "is-err" : ""}">
            <span>${escapeHtml(ev.text || t(ev.textZh, ev.textEn))}</span>
            <span class="t-mono">${escapeHtml(ev.at)}</span>
          </div>`;
        }
        const isUser = ev.kind === "user";
        return `<div class="turn-block ${isUser ? "is-user" : ""}">
          <div class="row-between">
            <span class="t-14-m">${isUser ? t("你", "You") : `${escapeHtml(ag.short)} · ${escapeHtml(m.label)}`}</span>
            <span class="t-14 t-mono">${escapeHtml(ev.at)}</span>
          </div>
          <p class="t-16">${escapeHtml(ev.text || t(ev.textZh, ev.textEn))}</p>
        </div>`;
      })
      .join("");

    const statusBadge =
      s.status === "needs_approval" && s.approvalState === "pending"
        ? `<span class="tag-stop">${t("待批准 · Bash", "Approval · Bash")}</span>`
        : s.questionPending
        ? `<span class="tag-neutral">${t("待回答", "Question")}</span>`
        : s.status === "running"
        ? `<span class="tag-accent">${t("运行中", "Running")}</span>`
        : s.status === "interrupted"
        ? `<span class="tag-neutral">${t("已中断", "Interrupted")}</span>`
        : s.accepted
        ? `<span class="tag-accent">${t("已验收 · 只读", "Accepted · Read-only")}</span>`
        : `<span class="tag-accent">${t("待验收", "Ready")}</span>`;

    const queuedSwitchHtml = s.pendingSwitch
      ? `<div class="system-receipt">
          <span>${t(`本轮结束后交接 → ${agentMeta(s.pendingSwitch).short}`, `Handoff queued → ${agentMeta(s.pendingSwitch).short}`)}</span>
          <button type="button" class="banner-action-btn" data-act="cancel-handoff" data-p="${pid}" data-sid="${s.id}">${t("取消", "Cancel")}</button>
        </div>`
      : "";

    const goalDockHtml = s.goalActive
      ? `<div class="goal-dock">
          <div class="row-gap">
            ${RI.target}
            <span>${s.goalPaused ? t("目标暂停", "Goal paused") : t("目标", "Goal")} · <span class="t-mono live-goal-timer" data-timer-sid="${s.id}">${fmtTimer(s.goalSec)}</span></span>
          </div>
          <button type="button" class="goal-dock-action" data-act="toggle-goal-pause" data-p="${pid}" data-sid="${s.id}" ${readOnly ? "disabled" : ""}>
            ${ag.engine === "codex" ? (s.goalPaused ? t("恢复", "Resume") : t("暂停", "Pause")) : t("管理", "Manage")}
          </button>
        </div>`
      : "";

    const interruptConfirmHtml =
      p.pendingConfirm === "interrupt" && s.status === "running"
        ? `<div class="inline-confirm">
            <span class="t-14-m">${t("确认打断 Mac 上正在运行的本轮？", "Interrupt the active turn on Mac?")}</span>
            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("取消", "Cancel")}</button>
              <button type="button" class="btn-stop" style="flex:1" data-act="confirm-interrupt" data-p="${pid}" data-sid="${s.id}">${t("确认打断", "Interrupt")}</button>
            </div>
          </div>`
        : "";

    const denyConfirmHtml =
      p.pendingDenySid === s.id
        ? `<div class="inline-confirm">
            <input
              type="text"
              class="custom-answer-input"
              data-deny-reason="${pid}"
              placeholder="${t("可选：说明拒绝原因给 Agent…", "Optional reason for denying...")}"
              value="${escapeHtml(p.denyReason)}"
            />
            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="cancel-deny" data-p="${pid}">${t("取消", "Cancel")}</button>
              <button type="button" class="btn-stop" style="flex:1" data-act="confirm-deny" data-p="${pid}" data-sid="${s.id}">${t("确认拒绝", "Confirm Deny")}</button>
            </div>
          </div>`
        : "";

    const pendingApprovalRail =
      s.status === "needs_approval" && s.approvalState === "pending" && !p.pendingDenySid
        ? renderConfirmRail(pid, {
            kind: "approve",
            sessionId: s.id,
            leftLabel: t("← 拒绝", "← Deny"),
            rightLabel: t("滑到底批准 →", "Slide to approve →"),
            ariaLabel: t("滑动批准或拒绝命令", "Slide to approve or deny command")
          })
        : "";

    const slashTrayHtml =
      p.slashOpen && !readOnly
        ? `<div class="slash-tray">
            <button type="button" class="slash-chip" data-act="run-slash" data-p="${pid}" data-cmd="/model">/model</button>
            <button type="button" class="slash-chip" data-act="run-slash" data-p="${pid}" data-cmd="/compact">/compact</button>
            <button type="button" class="slash-chip" data-act="run-slash" data-p="${pid}" data-cmd="/goal">/goal</button>
            <button type="button" class="slash-chip" data-act="run-slash" data-p="${pid}" data-cmd="/collab-verify">/collab-verify</button>
          </div>`
        : "";

    const attachRowHtml = p.attachedFile
      ? `<div class="attachment-chip-row">
          <button type="button" class="attachment-chip" data-act="toggle-attach" data-p="${pid}">
            ${RI.clip}<span>${escapeHtml(p.attachedFile)}</span>${RI.x}
          </button>
        </div>`
      : "";

    return `
      ${renderSafeTop()}
      ${renderTopBanners(pid)}
      <div class="app-shell">
        <div class="top-strip">
          <button type="button" class="strip-btn is-ghost" data-act="go-screen" data-p="${pid}" data-screen="queue">
            ${RI.left}<span>${t("队列", "Queue")}</span>
          </button>
          <span class="t-14-m t-mono">${escapeHtml(s.project)} #${escapeHtml(s.id)}</span>
          <div class="top-cluster">
            ${
              s.status === "running"
                ? `<button type="button" class="strip-btn is-stop is-icon" data-act="arm-interrupt" data-p="${pid}" aria-label="${t("打断当前轮", "Interrupt Turn")}">${RI.stop}</button>`
                : ""
            }
            <button type="button" class="strip-btn" data-act="open-diff" data-p="${pid}" data-sid="${s.id}">
              <span class="t-mono">Diff</span>
            </button>
          </div>
        </div>

        <div class="control-strip">
          <button type="button" class="control-pill" data-act="open-overlay" data-p="${pid}" data-overlay="model" ${readOnly ? "disabled" : ""}>
            <span class="control-pill-text">${escapeHtml(ag.short)} · ${escapeHtml(m.label)} · ${escapeHtml(s.effort)}</span>
            ${RI.down}
          </button>
          <button type="button" class="control-pill is-compact" data-act="open-overlay" data-p="${pid}" data-overlay="controls" aria-label="${t("会话控制", "Session Controls")}" ${readOnly ? "disabled" : ""}>
            ${RI.sliders}<span>${escapeHtml(s.perm)}</span>
          </button>
        </div>

        <div class="stream-scroll" data-stream="${pid}">
          ${foldedTurnsHtml}
          <div class="turn-block">
            <div class="row-between">
              ${statusBadge}
              <span class="t-14 t-mono">${escapeHtml(s.workspace)}</span>
            </div>
            <p class="t-16">${escapeHtml(t(s.summaryZh, s.summaryEn))}</p>
            ${s.cmd ? `<div class="cmd-surface">${escapeHtml(s.cmd)}</div>` : ""}
            ${s.questionPending ? renderStructuredQuestionCard(pid, s, true) : ""}
          </div>
          ${queuedSwitchHtml}
          ${eventsHtml}
        </div>

        ${goalDockHtml}
        ${interruptConfirmHtml}
        ${denyConfirmHtml}
        ${pendingApprovalRail}

        ${
          s.accepted
            ? `<div class="confirmed-bar">
                <span class="tag-accent">${RI.check}<span>${t("已验收 · 输入已关闭", "Accepted · Read-only")}</span></span>
                <button type="button" class="btn-flat" data-act="go-screen" data-p="${pid}" data-screen="queue">${t("回队列", "Queue")}</button>
              </div>`
            : `<div class="composer-area">
                ${slashTrayHtml}
                ${attachRowHtml}
                <div class="compose-bar">
                  <button type="button" class="compose-icon-btn ${p.slashOpen ? "is-active" : ""}" data-act="toggle-slash" data-p="${pid}" aria-label="${t("快捷指令", "Slash Commands")}" ${readOnly ? "disabled" : ""}>
                    ${RI.slash}
                  </button>
                  <button type="button" class="compose-icon-btn ${p.attachedFile ? "is-active" : ""}" data-act="toggle-attach" data-p="${pid}" aria-label="${t("添加附件", "Attach File")}" ${readOnly ? "disabled" : ""}>
                    ${RI.clip}
                  </button>
                  <textarea
                    rows="1"
                    class="compose-field ${p.draftFocused ? "is-focused" : ""}"
                    data-compose-input="${pid}"
                    placeholder="${s.status === "running" ? t("追加要求到当前会话…", "Queue follow-up...") : t("发指令给家机 Agent…", "Message Mac agent...")}"
                    ${readOnly ? "disabled" : ""}
                  >${escapeHtml(p.draftText)}</textarea>
                  <button type="button" class="compose-icon-btn is-send" data-act="send-chat" data-p="${pid}" data-sid="${s.id}" aria-label="${t("发送", "Send")}" ${readOnly ? "disabled" : ""}>
                    ${RI.send}
                  </button>
                </div>
              </div>`
        }
      </div>
    `;
  }

  /* ==========================================================================
     SCREEN: VERTICAL UNIFIED DIFF & WORKTREE REVIEW (CORE canAccept GUARD)
     ========================================================================== */
  function renderDiff(pid) {
    const p = state.phones[pid];
    const s = getSession(p);
    const file = DIFF_FILES[p.diffFileIdx % DIFF_FILES.length];
    const isWorktree = s.workspace === "Worktree";
    const acceptable = canAcceptSession(s);

    let bottomAction = "";
    if (s.accepted) {
      bottomAction = `<div class="confirmed-bar">
        <span class="tag-accent">${RI.check}<span>${t("已验收", "Accepted")}</span></span>
        ${
          isWorktree
            ? `<button type="button" class="btn-flat" data-act="arm-apply" data-p="${pid}" ${s.appliedToLocal || s.status === "running" || state.linkState === "offline" ? "disabled" : ""}>
                <span>${s.appliedToLocal ? t("已应用回本地", "Applied") : t("应用回本地", "Apply Local")}</span>
              </button>`
            : `<span class="t-14 t-mono">Local</span>`
        }
      </div>`;
    } else if (acceptable) {
      bottomAction = renderConfirmRail(pid, {
        kind: "accept",
        sessionId: s.id,
        leftLabel: t("← 追问", "← Follow up"),
        rightLabel: t("右滑验收 →", "Slide to accept →"),
        ariaLabel: t("左滑追问或右滑验收", "Slide left to follow up or right to accept")
      });
    } else {
      bottomAction = `<div class="confirmed-bar">
        <span class="t-14">${escapeHtml(acceptBlockReason(s))}</span>
        <button type="button" class="btn-flat" data-act="open-session" data-p="${pid}" data-sid="${s.id}">${t("回对话处理", "Resolve")}</button>
      </div>`;
    }

    const applyConfirm =
      p.pendingConfirm === "apply" && isWorktree && !s.appliedToLocal
        ? `<div class="inline-confirm">
            <span class="t-14-m">${t("确认将 Worktree 改动写入家机主仓库？", "Write worktree diff into local Mac repo?")}</span>
            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("取消", "Cancel")}</button>
              <button type="button" class="btn-primary" style="flex:1" data-act="confirm-apply" data-p="${pid}" data-sid="${s.id}">${t("确认应用", "Apply")}</button>
            </div>
          </div>`
        : "";

    return `
      ${renderSafeTop()}
      ${renderTopBanners(pid)}
      <div class="app-shell">
        <div class="top-strip">
          <button type="button" class="strip-btn is-ghost" data-act="go-screen" data-p="${pid}" data-screen="chat">
            ${RI.left}<span>#${escapeHtml(s.id)}</span>
          </button>
          <button type="button" class="strip-btn" data-act="open-overlay" data-p="${pid}" data-overlay="files">
            <span class="t-mono">${(p.diffFileIdx % DIFF_FILES.length) + 1}/${DIFF_FILES.length} · ${escapeHtml(file.short)}</span>
            ${RI.down}
          </button>
        </div>

        <div class="stream-scroll">
          <div class="row-between">
            <span class="t-14-m t-mono">${escapeHtml(file.file)}</span>
            <span class="tag-accent t-mono">${escapeHtml(file.stat)}</span>
          </div>
          <div class="diff-block">
            <div class="diff-head">
              <span>${escapeHtml(s.workspace)}</span>
              <span>${isWorktree ? "HEAD..worktree" : t("本地工作区", "Local tree")}</span>
            </div>
            ${file.rows
              .map(
                (r) => `<div class="diff-row ${r.s === "+" ? "is-add" : r.s === "-" ? "is-del" : ""}">
                  <span class="diff-num">${r.ln}</span><span>${r.s}</span><span class="diff-text">${escapeHtml(r.c)}</span>
                </div>`
              )
              .join("")}
          </div>
          <div class="row-gap">
            <button type="button" class="btn-flat" style="flex:1" data-act="next-diff-file" data-p="${pid}">
              <span>${t("下一个文件", "Next File")}</span>
            </button>
            <button type="button" class="btn-flat" data-act="open-overlay" data-p="${pid}" data-overlay="files">
              ${RI.branch}<span>${t("文件列表", "Files")}</span>
            </button>
          </div>
        </div>

        ${applyConfirm}
        ${bottomAction}
      </div>
    `;
  }

  /* ==========================================================================
     SCREEN: HOME MAC HOST & SCAN MAC QR PAIRING (ZERO LIST DIVIDERS)
     ========================================================================== */
  function renderHost(pid) {
    const p = state.phones[pid];
    const brand = currentBrand();
    const dark = state.appearance === "dark";

    const pushConfirm =
      p.pendingConfirm === "push-full"
        ? `<div class="inline-confirm">
            <span class="t-14-m">${t("确认允许消息正文经第三方推送服务转发？", "Send unredacted text via third-party push relay?")}</span>
            <div class="row-gap">
              <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("保持脱敏", "Keep Redacted")}</button>
              <button type="button" class="btn-stop" style="flex:1" data-act="confirm-push-full" data-p="${pid}">${t("开启全文", "Allow Full")}</button>
            </div>
          </div>`
        : "";

    return `
      ${renderSafeTop()}
      ${renderTopBanners(pid)}
      <div class="app-shell">
        <div class="top-strip">
          <button type="button" class="strip-btn is-ghost" data-act="go-screen" data-p="${pid}" data-screen="queue">
            ${RI.left}<span>${t("队列", "Queue")}</span>
          </button>
          <span class="tag-accent">TLS P2P · ${escapeHtml(state.host.latency)}</span>
        </div>

        <div class="stream-scroll">
          <div class="stack-col-sm" style="text-align:center">
            <div class="host-icon-wrap">${KEYSTONE.level3(dark, false, true)}</div>
            <h2 class="t-18">${brand.safeName} · ${escapeHtml(state.host.endpoint.replace(/^https?:\/\//i, ""))}</h2>
          </div>

          <div class="scanner-box">
            ${RI.camera}
            <span class="t-14-m">${t("扫描 Mac 桌面端配对二维码", "Scan QR Code on Mac Desktop")}</span>
            <span class="t-14">${t("配对码 2 分钟有效 · 令牌存 iOS 钥匙串", "2-min pairing code · Stored in iOS Keychain")}</span>
          </div>

          <div class="stack-col-sm">
            <div class="host-row">
              <span>${t("家机防休眠", "Keep-Awake")}</span>
              <button type="button" class="strip-btn ${state.host.keepAwake ? "is-accent" : ""}" data-act="toggle-awake" data-p="${pid}">
                <span class="t-mono">${state.host.keepAwake ? "AC · caffeinate" : t("关闭", "Off")}</span>
              </button>
            </div>
            <div class="host-row">
              <span>${t("本机引擎", "Local Agents")}</span>
              <span class="t-mono">Claude · Codex · agy</span>
            </div>
            <div class="host-row">
              <span>${t("推送通道", "Push Relay")}</span>
              <span class="t-mono">${escapeHtml(state.host.pushProvider)}</span>
            </div>
            <div class="host-row">
              <span>${t("推送隐私", "Push Privacy")}</span>
              <button type="button" class="strip-btn ${state.host.pushRedacted ? "is-accent" : ""}" data-act="toggle-push-privacy" data-p="${pid}">
                <span>${state.host.pushRedacted ? t("脱敏 · 桌面活跃静默", "Redacted · 60s mute") : t("全文预览", "Full Preview")}</span>
              </button>
            </div>
          </div>
        </div>

        ${pushConfirm}
      </div>
    `;
  }

  /* ==========================================================================
     BOTTOM SHEETS (DIALOG ROLE · ESC CLOSE · INERT BACKGROUND)
     ========================================================================== */
  function renderOverlay(pid) {
    const p = state.phones[pid];
    if (!p.overlay) return "";
    const s = getSession(p);
    const ag = agentMeta(s.agentId);
    const curModel = modelMeta(s.agentId, s.model);
    const offline = state.linkState === "offline";

    if (p.overlay === "model") {
      const agentChips = Object.values(AGENTS)
        .map(
          (a) => `<button
            type="button"
            class="choice-chip ${a.id === s.agentId ? "is-selected" : ""}"
            aria-pressed="${a.id === s.agentId ? "true" : "false"}"
            data-act="handoff-agent"
            data-p="${pid}"
            data-sid="${s.id}"
            data-agent="${a.id}"
            ${offline || s.accepted ? "disabled" : ""}
          >
            <span>${escapeHtml(a.short)}</span>
          </button>`
        )
        .join("");

      const modelRows = ag.models
        .map((m) => {
          const sel = m.id === s.model;
          const timing =
            ag.switchTiming === "next-turn" && s.status === "running"
              ? t("下轮生效", "Next turn")
              : t(m.tagZh, m.tagEn);
          return `<button
            type="button"
            class="model-row-btn ${sel ? "is-selected" : ""}"
            role="radio"
            aria-checked="${sel ? "true" : "false"}"
            data-act="switch-model"
            data-p="${pid}"
            data-sid="${s.id}"
            data-model="${m.id}"
            ${offline || s.accepted ? "disabled" : ""}
          >
            <span class="t-mono">${escapeHtml(m.id)}</span>
            <span>${sel ? t("当前", "Active") : escapeHtml(timing)}</span>
          </button>`;
        })
        .join("");

      const supportedEfforts = curModel.efforts || [];
      const effortHtml = supportedEfforts.length
        ? `<div class="chip-grid">${supportedEfforts
            .map(
              (ef) => `<button
                type="button"
                class="choice-chip ${ef === s.effort ? "is-selected" : ""}"
                aria-pressed="${ef === s.effort ? "true" : "false"}"
                data-act="switch-effort"
                data-p="${pid}"
                data-sid="${s.id}"
                data-effort="${ef}"
                ${offline || s.accepted ? "disabled" : ""}
              >
                <span class="t-mono">${escapeHtml(ef)}</span>
              </button>`
            )
            .join("")}</div>`
        : `<span class="t-14 t-mono">${t("默认档位", "default")}</span>`;

      return `<div class="overlay-scrim" data-scrim="${pid}">
        <div class="overlay-sheet" role="dialog" aria-modal="true" aria-label="${t("模型与 Agent", "Model & Agent")}">
          <div class="row-between">
            <h3 class="t-18">${t("模型与 Agent", "Model & Agent")}</h3>
            <button type="button" class="btn-flat" data-close-overlay="${pid}">${t("完成", "Done")}</button>
          </div>

          ${p.inlineError ? `<div class="system-receipt is-err"><span>${escapeHtml(p.inlineError)}</span></div>` : ""}

          <div class="sheet-section">
            <span class="t-14">${t("Agent 交接", "Agent Handoff")}</span>
            <div class="chip-grid">${agentChips}</div>
          </div>

          <div class="sheet-section">
            <span class="t-14">${t("模型", "Model")}</span>
            <div class="stack-col-sm" role="radiogroup">${modelRows}</div>
          </div>

          <div class="sheet-section">
            <span class="t-14">${t("思考强度", "Reasoning Effort")}</span>
            ${effortHtml}
          </div>
        </div>
      </div>`;
    }

    if (p.overlay === "controls") {
      const permChips = PERMISSION_MODES.map((pm) => {
        const sel = pm === s.perm;
        const cls = sel ? (pm === "bypassPermissions" ? "is-danger-selected" : "is-selected") : "";
        const label =
          pm === "default"
            ? t("询问 default", "default")
            : pm === "auto"
            ? t("自动 auto", "auto")
            : t("全放开 bypass", "bypassPermissions");
        return `<button
          type="button"
          class="choice-chip ${cls}"
          aria-pressed="${sel ? "true" : "false"}"
          data-act="switch-perm"
          data-p="${pid}"
          data-sid="${s.id}"
          data-perm="${pm}"
          ${offline || s.accepted ? "disabled" : ""}
        >
          <span>${escapeHtml(label)}</span>
        </button>`;
      }).join("");

      const accountChips = ag.accounts
        .map(
          (ac, ai) => `<button
            type="button"
            class="choice-chip ${ai === s.accountIdx ? "is-selected" : ""}"
            aria-pressed="${ai === s.accountIdx ? "true" : "false"}"
            data-act="switch-account"
            data-p="${pid}"
            data-sid="${s.id}"
            data-idx="${ai}"
            ${offline || s.accepted ? "disabled" : ""}
          >
            <span>${escapeHtml(ac)}</span>
          </button>`
        )
        .join("");

      const bypassConfirm =
        p.pendingConfirm === "bypass"
          ? `<div class="inline-confirm">
              <span class="t-14-m">${t("确认开启 bypassPermissions？所有本机工具调用将不再询问。", "Enable bypassPermissions? Tool calls will execute without prompts.")}</span>
              <div class="row-gap">
                <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("取消", "Cancel")}</button>
                <button type="button" class="btn-stop" style="flex:1" data-act="confirm-bypass" data-p="${pid}" data-sid="${s.id}">${t("确认放开", "Enable Bypass")}</button>
              </div>
            </div>`
          : "";

      const agyGoalConfirm =
        p.pendingConfirm === "agy-goal"
          ? `<div class="inline-confirm">
              <span class="t-14-m">${t("确认打断 agy 当前轮并取消目标？", "Interrupt agy turn and clear Goal?")}</span>
              <div class="row-gap">
                <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("取消", "Cancel")}</button>
                <button type="button" class="btn-stop" style="flex:1" data-act="confirm-agy-goal" data-p="${pid}" data-sid="${s.id}">${t("确认清除", "Clear Goal")}</button>
              </div>
            </div>`
          : "";

      return `<div class="overlay-scrim" data-scrim="${pid}">
        <div class="overlay-sheet" role="dialog" aria-modal="true" aria-label="${t("会话控制", "Session Controls")}">
          <div class="row-between">
            <h3 class="t-18">${t("会话控制", "Session Controls")}</h3>
            <button type="button" class="btn-flat" data-close-overlay="${pid}">${t("完成", "Done")}</button>
          </div>

          ${p.inlineError ? `<div class="system-receipt is-err"><span>${escapeHtml(p.inlineError)}</span></div>` : ""}

          <div class="sheet-section">
            <span class="t-14">${t("权限模式", "Permission Mode")}</span>
            <div class="chip-grid">${permChips}</div>
            ${bypassConfirm}
          </div>

          <div class="sheet-section">
            <span class="t-14">${t("账号", "Account")}</span>
            <div class="chip-grid">${accountChips}</div>
          </div>

          <div class="sheet-section">
            <div class="row-between">
              <span class="t-14">${t("目标模式", "Goal Mode")}</span>
              ${
                s.goalActive
                  ? `<button type="button" class="strip-btn is-accent" data-act="clear-goal" data-p="${pid}" data-sid="${s.id}" ${offline || s.accepted ? "disabled" : ""}>${t("清除目标", "Clear Goal")}</button>`
                  : `<button type="button" class="strip-btn" data-act="enable-goal" data-p="${pid}" data-sid="${s.id}" ${offline || s.accepted ? "disabled" : ""}>${t("开启", "Enable")}</button>`
              }
            </div>
            ${
              !s.goalActive
                ? `<input
                    type="text"
                    class="custom-answer-input"
                    data-goal-obj="${pid}"
                    placeholder="${t("输入目标描述（必填）…", "Goal objective (required)...")}"
                    value="${escapeHtml(p.goalDraftObjective || s.goalObjective)}"
                  />`
                : `<span class="t-14-m">${escapeHtml(s.goalObjective)}</span>`
            }
            ${agyGoalConfirm}
          </div>

          <div class="host-row">
            <span>${t("只读交叉复核", "Cross-Review Verify")}</span>
            <button type="button" class="strip-btn ${s.collabVerify ? "is-accent" : ""}" aria-pressed="${s.collabVerify ? "true" : "false"}" data-act="toggle-collab" data-p="${pid}" data-sid="${s.id}" ${offline || s.accepted ? "disabled" : ""}>
              <span>${s.collabVerify ? t("开启", "On") : t("关闭", "Off")}</span>
            </button>
          </div>

          ${
            s.status === "running"
              ? p.pendingConfirm === "interrupt"
                ? `<div class="inline-confirm">
                    <span class="t-14-m">${t("确认打断 Mac 上正在运行的本轮？", "Interrupt the active turn on Mac?")}</span>
                    <div class="row-gap">
                      <button type="button" class="btn-flat" style="flex:1" data-act="clear-confirm" data-p="${pid}">${t("取消", "Cancel")}</button>
                      <button type="button" class="btn-stop" style="flex:1" data-act="confirm-interrupt" data-p="${pid}" data-sid="${s.id}">${t("确认打断", "Interrupt")}</button>
                    </div>
                  </div>`
                : `<button type="button" class="btn-stop btn-full" data-act="arm-interrupt" data-p="${pid}" ${offline ? "disabled" : ""}>
                    ${RI.stop}<span>${t("打断当前轮", "Interrupt Active Turn")}</span>
                  </button>`
              : ""
          }
        </div>
      </div>`;
    }

    if (p.overlay === "sessions") {
      const rows = p.sessions
        .map((item) => {
          const iAg = agentMeta(item.agentId);
          const iMod = modelMeta(item.agentId, item.model);
          const needsApproval = item.status === "needs_approval" && item.approvalState === "pending";
          const needsQ = item.status === "needs_question" && item.questionPending;
          const ready = canAcceptSession(item);
          const tagCls = needsApproval ? "tag-stop" : needsQ || item.status === "interrupted" ? "tag-neutral" : "tag-accent";
          const tagTxt = needsApproval
            ? t("批准", "Approve")
            : needsQ
            ? t("提问", "Ask")
            : item.status === "interrupted"
            ? t("已中断", "Interrupted")
            : ready
            ? t("验收", "Accept")
            : item.status === "running"
            ? t("运行", "Run")
            : t("已验", "Done");
          return `<button type="button" class="session-row-btn ${item.id === s.id ? "is-active" : ""}" data-act="open-session" data-p="${pid}" data-sid="${item.id}">
            <div class="session-row-meta">
              <span class="t-14-m">${escapeHtml(t(item.titleZh, item.titleEn))}</span>
              <span class="t-14 t-mono">${escapeHtml(item.project)} · ${escapeHtml(iAg.short)} · ${escapeHtml(iMod.label)}</span>
            </div>
            <span class="${tagCls}">${tagTxt}</span>
          </button>`;
        })
        .join("");

      return `<div class="overlay-scrim" data-scrim="${pid}">
        <div class="overlay-sheet" role="dialog" aria-modal="true" aria-label="${t("全部会话", "All Sessions")}">
          <div class="row-between">
            <h3 class="t-18">${t("全部会话", "All Sessions")}</h3>
            <button type="button" class="btn-flat" data-close-overlay="${pid}">${t("收起", "Close")}</button>
          </div>
          <div class="stack-col-sm">${rows}</div>
          <button type="button" class="btn-primary btn-full" data-act="open-overlay" data-p="${pid}" data-overlay="new" ${offline ? "disabled" : ""}>
            ${RI.plus}<span>${t("新建任务", "New Task")}</span>
          </button>
        </div>
      </div>`;
    }

    if (p.overlay === "new") {
      const nt = p.newTask;
      const nAg = agentMeta(nt.agentId);
      const projChips = PROJECTS.map(
        (pr) => `<button type="button" class="choice-chip ${pr === nt.project ? "is-selected" : ""}" aria-pressed="${pr === nt.project ? "true" : "false"}" data-act="new-set-project" data-p="${pid}" data-val="${pr}">
          <span class="t-mono">${escapeHtml(pr)}</span>
        </button>`
      ).join("");

      const agChips = Object.values(AGENTS)
        .map(
          (a) => `<button type="button" class="choice-chip ${a.id === nt.agentId ? "is-selected" : ""}" aria-pressed="${a.id === nt.agentId ? "true" : "false"}" data-act="new-set-agent" data-p="${pid}" data-val="${a.id}">
            <span>${escapeHtml(a.short)}</span>
          </button>`
        )
        .join("");

      const modChips = nAg.models
        .map(
          (m) => `<button type="button" class="choice-chip ${m.id === nt.model ? "is-selected" : ""}" aria-pressed="${m.id === nt.model ? "true" : "false"}" data-act="new-set-model" data-p="${pid}" data-val="${m.id}">
            <span>${escapeHtml(m.label)}</span>
          </button>`
        )
        .join("");

      return `<div class="overlay-scrim" data-scrim="${pid}">
        <div class="overlay-sheet" role="dialog" aria-modal="true" aria-label="${t("新建任务", "New Task")}">
          <div class="row-between">
            <h3 class="t-18">${t("新建任务", "New Task")}</h3>
            <button type="button" class="btn-flat" data-close-overlay="${pid}">${t("取消", "Cancel")}</button>
          </div>

          <div class="sheet-section">
            <span class="t-14">${t("本地项目", "Project")}</span>
            <div class="chip-grid">${projChips}</div>
          </div>

          <div class="sheet-section">
            <span class="t-14">${t("Agent 与模型", "Agent & Model")}</span>
            <div class="chip-grid">${agChips}</div>
            <div class="chip-grid">${modChips}</div>
          </div>

          <div class="row-between">
            <div class="row-gap">
              <button type="button" class="choice-chip ${nt.workspace === "Local" ? "is-selected" : ""}" aria-pressed="${nt.workspace === "Local" ? "true" : "false"}" data-act="new-set-ws" data-p="${pid}" data-val="Local">Local</button>
              <button type="button" class="choice-chip ${nt.workspace === "Worktree" ? "is-selected" : ""}" aria-pressed="${nt.workspace === "Worktree" ? "true" : "false"}" data-act="new-set-ws" data-p="${pid}" data-val="Worktree">Worktree</button>
            </div>
            <button type="button" class="choice-chip ${nt.goal ? "is-selected" : ""}" aria-pressed="${nt.goal ? "true" : "false"}" data-act="new-toggle-goal" data-p="${pid}">
              ${RI.target}<span>${t("目标", "Goal")}</span>
            </button>
          </div>

          <textarea
            rows="2"
            class="compose-field"
            data-new-prompt="${pid}"
            placeholder="${t("输入任务目标…", "Describe what your Mac should work on...")}"
          >${escapeHtml(nt.prompt)}</textarea>

          <button type="button" class="btn-primary btn-full" data-act="launch-new-task" data-p="${pid}" ${offline ? "disabled" : ""}>
            ${RI.send}<span>${t("发往 Mac 开工", "Start on Mac")}</span>
          </button>
        </div>
      </div>`;
    }

    if (p.overlay === "files") {
      const isWorktree = s.workspace === "Worktree";
      const fileRows = DIFF_FILES.map(
        (f, fi) => `<button type="button" class="model-row-btn ${fi === p.diffFileIdx ? "is-selected" : ""}" role="radio" aria-checked="${fi === p.diffFileIdx ? "true" : "false"}" data-act="pick-diff-file" data-p="${pid}" data-idx="${fi}">
          <span class="t-mono">${escapeHtml(f.short)}</span>
          <span class="t-mono">${escapeHtml(f.stat)}</span>
        </button>`
      ).join("");

      return `<div class="overlay-scrim" data-scrim="${pid}">
        <div class="overlay-sheet" role="dialog" aria-modal="true" aria-label="${t("改动文件", "Changed Files")}">
          <div class="row-between">
            <h3 class="t-18">${t("改动文件", "Changed Files")}</h3>
            <button type="button" class="btn-flat" data-close-overlay="${pid}">${t("收起", "Close")}</button>
          </div>
          <div class="stack-col-sm" role="radiogroup">${fileRows}</div>
          ${
            isWorktree
              ? `<button type="button" class="btn-primary btn-full" data-act="arm-apply" data-p="${pid}" ${s.appliedToLocal || s.status === "running" || offline ? "disabled" : ""}>
                  ${RI.branch}<span>${s.appliedToLocal ? t("已应用回本地", "Applied to Local") : s.status === "running" ? t("运行中暂不可应用", "Wait for turn to finish") : t("应用回本地主仓库", "Apply Worktree to Local")}</span>
                </button>`
              : `<span class="t-14 t-mono">${t("当前为 Local 工作区，改动已直接在主目录", "Local workspace — edits are already in repo")}</span>`
          }
        </div>
      </div>`;
    }

    return "";
  }

  function renderPhoneViewport(pid) {
    const p = state.phones[pid];
    let body = "";
    if (p.screen === "launch") body = renderLaunch(pid);
    else if (p.screen === "wake") body = renderWake(pid);
    else if (p.screen === "chat") body = renderChat(pid);
    else if (p.screen === "diff") body = renderDiff(pid);
    else if (p.screen === "host") body = renderHost(pid);
    else body = renderQueue(pid);
    const hasOverlay = Boolean(p.overlay);
    return `<div class="phone-main-layer" ${hasOverlay ? "inert" : ""}>${body}</div>${renderOverlay(pid)}`;
  }

  /* ==========================================================================
     COMPANION LIVE HOME MAC MIRROR (DESKTOP ONLY)
     ========================================================================== */
  function renderCompanionPanel() {
    const p = state.phones.main;
    const s = getSession(p);
    const ag = agentMeta(s.agentId);
    const pendingCount = pendingQueueItems(p).length;

    const logsHtml = state.apiLogs
      .map(
        (entry) => `<div class="api-log-row">
          <div class="api-log-top">
            <span><span class="api-method ${entry.status >= 400 ? "is-err" : ""}">${escapeHtml(entry.method)}</span> ${escapeHtml(entry.path)}</span>
            <span class="api-audit">${escapeHtml(entry.at)}</span>
          </div>
          <div class="api-detail">${escapeHtml(t(entry.detailZh, entry.detailEn))}</div>
        </div>`
      )
      .join("");

    return `<aside class="companion-panel" aria-label="Home Mac Live Telemetry">
      <div class="mirror-card">
        <div class="mirror-head">
          <h2 class="mirror-title">${t("家机实时镜像 · mac-studio", "Home Mac Live Mirror")}</h2>
          <span class="mirror-badge">${state.linkState === "online" ? `Tailscale · ${escapeHtml(state.host.latency)}` : state.linkState.toUpperCase()}</span>
        </div>
        <div class="mirror-kv-list">
          <div class="mirror-kv">
            <span class="mirror-key">${t("当前会话", "Session")}</span>
            <span class="mirror-val">${escapeHtml(s.project)} #${escapeHtml(s.id)} (attempt=${s.attempt})</span>
          </div>
          <div class="mirror-kv">
            <span class="mirror-key">${t("Agent / 模型 / 强度", "Agent / Model / Effort")}</span>
            <span class="mirror-val">${escapeHtml(ag.short)} · ${escapeHtml(s.model)} (${escapeHtml(s.effort)})</span>
          </div>
          <div class="mirror-kv">
            <span class="mirror-key">${t("权限 / 工作区 / 待处理", "Perm / Workspace / Pending")}</span>
            <span class="mirror-val">${escapeHtml(s.perm)} · ${escapeHtml(s.workspace)} · ${pendingCount}</span>
          </div>
        </div>
      </div>

      <div class="mirror-card">
        <div class="mirror-head">
          <h2 class="mirror-title">${t("首屏启动演示", "Launch Preview")}</h2>
          <label class="toggle-chip">
            <input type="checkbox" id="holdLaunchToggle" ${state.holdLaunch ? "checked" : ""} />
            <span>${t("停留首屏", "Hold Splash")}</span>
          </label>
        </div>
        <div class="launch-controls-row">
          <button type="button" class="pill-btn ${p.screen === "launch" && p.launchMode === "cold" ? "is-active" : ""}" aria-pressed="${p.screen === "launch" && p.launchMode === "cold" ? "true" : "false"}" data-act="replay-launch" data-p="main">
            ${t("重播冷启动", "Replay Cold Launch")}
          </button>
          <button type="button" class="pill-btn ${p.screen === "launch" && p.launchMode === "first" ? "is-active" : ""}" aria-pressed="${p.screen === "launch" && p.launchMode === "first" ? "true" : "false"}" data-jump-scene="onboarding">
            ${t("首次安装配对", "First-Run Pair")}
          </button>
          <button type="button" class="pill-btn" data-act="sim-launch-401" data-p="main">
            ${t("模拟 401 吊销", "Sim 401 Revoked")}
          </button>
        </div>
      </div>

      <div class="mirror-card">
        <div class="mirror-head">
          <h2 class="mirror-title">${t("核心流程直达", "Core Remote Flows")}</h2>
        </div>
        <div class="try-checklist">
          <button type="button" class="try-btn" data-jump-scene="launch">
            <span class="try-btn-title">${t("0. 首屏冷启动", "0. Cold Launch")}</span>
            <span class="try-btn-sub">${t("居中落榫 + 令牌核验自动进队列", "Centered drop + auth auto-enter")}</span>
          </button>
          <button type="button" class="try-btn" data-jump-scene="chat">
            <span class="try-btn-title">${t("1. 实时对话与换模", "1. Live Chat & Model")}</span>
            <span class="try-btn-sub">${t("多行输入、切模型与独立打断", "Multi-line, models & stop")}</span>
          </button>
          <button type="button" class="try-btn" data-jump-scene="queue">
            <span class="try-btn-title">${t("2. 待办叠层分流", "2. Focus Stack Queue")}</span>
            <span class="try-btn-sub">${t("批准 + 多题提问 + 待验收", "Approvals, questions & review")}</span>
          </button>
          <button type="button" class="try-btn" data-jump-scene="diff">
            <span class="try-btn-title">${t("3. 代码 Diff 与验收", "3. Diff & Accept")}</span>
            <span class="try-btn-sub">${t("对齐 Core canAccept 门禁", "Core canAccept guard & read-only")}</span>
          </button>
        </div>
      </div>

      <div class="mirror-card">
        <div class="mirror-head">
          <h2 class="mirror-title">${t("Core API 调用流", "Core API Log")}</h2>
          <span class="mirror-badge">${escapeHtml(state.host.deviceLabel)}</span>
        </div>
        <div class="api-log-list">${logsHtml}</div>
      </div>
    </aside>`;
  }

  /* ==========================================================================
     BRAND & FOUR-LEVEL KEYSTONE ICON STAGE
     ========================================================================== */
  function renderBrandStage() {
    const brand = currentBrand();
    const lifted = state.iconTenonLifted;

    const levels = [
      { title: t("Ⅰ 贯柱 · Beam", "I · Beam"), use: t("单轴字形", "Orthogonal glyph"), fn: (d) => KEYSTONE.level1(d, true) },
      { title: t("Ⅱ 十字芯 · Core", "II · Core"), use: t("16–32px 菜单栏", "16–32px Menu Bar"), fn: (d) => KEYSTONE.level2(d, true) },
      { title: t("Ⅲ 轴测心榫 · Keystone ★", "III · Keystone ★"), use: t("主 App 图标 · 3 层落榫", "Primary Icon · 3-Layer"), fn: (d) => KEYSTONE.level3(d, lifted, true) },
      { title: t("Ⅳ 六柱启合 · Six-Bar", "IV · Six-Bar"), use: t("启动页主视觉", "Launch Hero Mark"), fn: (d) => KEYSTONE.level4(d) }
    ];

    const levelCards = levels
      .map(
        (lv) => `<div class="luban-card">
          <div>
            <h3 class="t-18" style="color:#181818">${escapeHtml(lv.title)}</h3>
            <p class="t-14" style="color:#6a6a6a;margin-top:4px">${escapeHtml(lv.use)}</p>
          </div>
          <div class="luban-specimens">
            <div class="spec-col"><div style="width:76px;height:76px">${lv.fn(false)}</div><span>76pt</span></div>
            <div class="spec-col"><div style="width:32px;height:32px">${lv.fn(false)}</div><span>32pt</span></div>
            <div class="spec-col"><div style="width:16px;height:16px">${lv.fn(false)}</div><span>16pt</span></div>
            <div class="luban-dark-box">
              <div class="spec-col"><div style="width:60px;height:60px">${lv.fn(true)}</div><span>60</span></div>
              <div class="spec-col"><div style="width:24px;height:24px">${lv.fn(true)}</div><span>24</span></div>
            </div>
          </div>
        </div>`
      )
      .join("");

    const nameCards = Object.values(BRANDS)
      .map((b) => {
        const sel = b.id === state.brandId;
        return `<article class="name-card ${sel ? "is-selected" : ""}">
          <div class="brand-panel-head">
            <div>
              <div style="display:flex;align-items:baseline;gap:12px;flex-wrap:wrap">
                <h3 style="margin:0;font-size:18px;font-weight:700">${escapeHtml(b.name)}</h3>
                <span class="t-mono" style="color:#6a6a6a">${escapeHtml(b.phonetic)}</span>
                ${b.recommended ? `<span class="risk-chip is-low">${t("首推", "Top Pick")}</span>` : ""}
              </div>
              <p style="margin:4px 0 0;font-size:14px;font-weight:500;color:#6a6a6a">${escapeHtml(t(b.rootZh, b.rootEn))}</p>
            </div>
            <button type="button" class="pill-btn ${sel ? "is-active" : ""}" data-pick-brand="${b.id}">
              ${sel ? t("使用中", "Active") : t("预览", "Preview")}
            </button>
          </div>
          <p style="margin:0;font-size:14px;line-height:1.6;color:#181818">${escapeHtml(t(b.storyZh, b.storyEn))}</p>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid #e5e5e7">
            <span class="risk-chip ${b.riskLevel === "low" ? "is-low" : ""}">${escapeHtml(t(b.riskZh, b.riskEn))}</span>
            <span class="t-mono" style="color:#6a6a6a">${escapeHtml(b.scheme)}</span>
          </div>
        </article>`;
      })
      .join("");

    return `
      <section class="brand-panel">
        <div class="brand-panel-head">
          <h2 style="margin:0;font-size:18px;font-weight:600">${t("四级几何心榫图标体系", "Four-Level Keystone Icon System")}</h2>
          <button type="button" class="demo-play-btn" id="tenonLiftBtn" data-act="toggle-tenon-drop">
            <span id="tenonLiftBtnText">${lifted ? t("落榫锁合", "Drop Keystone") : t("提榫演示", "Lift Keystone")}</span>
          </button>
        </div>
        <div class="luban-levels-grid">${levelCards}</div>
      </section>

      <section class="brand-panel">
        <div class="brand-panel-head">
          <h2 style="margin:0;font-size:18px;font-weight:600">${t("英文品牌名候选", "English Brand Candidates")}</h2>
          <div style="display:flex;align-items:center;gap:8px">
            <input
              type="text"
              id="customBrandInput"
              class="custom-input"
              maxlength="24"
              placeholder="${t("自定义英文名…", "Custom name...")}"
              value="${escapeHtml(state.customBrandName)}"
            />
            <button type="button" class="pill-btn is-active" id="jumpBackBrandBtn" data-act="back-to-prototype">
              ${escapeHtml(t(`查看 ${brand.displayName}`, `View ${brand.displayName}`))}
            </button>
          </div>
        </div>
        <div class="names-grid">${nameCards}</div>
      </section>
    `;
  }

  /* ==========================================================================
     RENDER & TOOLBAR SYNC
     ========================================================================== */
  function updateToolbarHeader() {
    document.documentElement.lang = state.lang === "en" ? "en" : "zh-CN";
    document.body.classList.toggle("is-reduced-motion", state.reduceMotion);
    const brand = currentBrand();
    const dark = state.appearance === "dark";
    document.getElementById("headerBrandMark").innerHTML = KEYSTONE.level3(dark, false, true);
    document.getElementById("studioHeading").textContent = t(
      `${brand.displayName} · 远程 Mac 驾驶舱`,
      `${brand.displayName} · Remote Mac Cockpit`
    );

    document.getElementById("tabPrototype").textContent = t("交互原型", "Prototype");
    document.getElementById("tabBrand").textContent = t("品牌与图标", "Brand & Icon");
    document.getElementById("labelScenario").textContent = t("场景：", "Flow:");
    document.getElementById("labelExpiryToggle").textContent = t("7天续签", "7d Sign");
    document.getElementById("labelReduceMotion").textContent = t("减少动态", "Reduce motion");

    const layoutLabels = { interactive: t("单机交互", "Interactive"), flow: t("四屏总览", "4-Screen") };
    document.querySelectorAll("#layoutModeGroup [data-layout]").forEach((btn) => {
      const k = btn.getAttribute("data-layout");
      btn.textContent = layoutLabels[k];
      btn.classList.toggle("is-active", k === state.layout);
    });

    const sceneLabels = {
      launch: t("0 冷启动", "0 Launch"),
      onboarding: t("0b 配对", "0b Pair"),
      queue: t("1 待办", "1 Queue"),
      question: t("2 提问", "2 Question"),
      chat: t("3 对话", "3 Chat"),
      model: t("4 切模型", "4 Model"),
      diff: t("5 Diff 验收", "5 Diff"),
      new: t("6 新建", "6 New"),
      host: t("7 家机", "7 Host"),
      wake: t("8 通知", "8 Push")
    };
    document.querySelectorAll("#scenarioSwitcher [data-scene]").forEach((btn) => {
      const sc = btn.getAttribute("data-scene");
      btn.textContent = sceneLabels[sc];
      btn.classList.toggle("is-active", state.layout === "interactive" && sc === state.activeSceneBtn);
    });

    const linkLabels = {
      online: t("在线", "Online"),
      offline: t("休眠/断线", "Offline"),
      conflict: t("409 冲突", "409")
    };
    document.querySelectorAll("#linkStateGroup [data-link]").forEach((btn) => {
      const lk = btn.getAttribute("data-link");
      btn.textContent = linkLabels[lk];
      btn.classList.toggle("is-active", lk === state.linkState);
    });

    document.querySelectorAll(".studio-bar [data-studio-tab]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-studio-tab") === state.studioTab);
    });
    document.querySelectorAll("#themeGroup [data-appearance]").forEach((btn) => {
      const ap = btn.getAttribute("data-appearance");
      btn.textContent = ap === "light" ? t("浅色", "Light") : t("深色", "Dark");
      btn.classList.toggle("is-active", ap === state.appearance);
    });
    document.querySelectorAll("#langGroup [data-lang]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-lang") === state.lang);
    });

    document.getElementById("expiryToggle").checked = state.showExpiry;
    document.getElementById("reduceMotionToggle").checked = state.reduceMotion;
  }

  function renderPhoneCard(pid, title, tag) {
    const rmCls = state.reduceMotion ? "is-reduced-motion" : "";
    return `<article class="phone-column" data-phone-col="${pid}">
      ${
        title
          ? `<div class="phone-caption">
              <div class="phone-caption-top">
                <h2 class="phone-caption-title">${escapeHtml(title)}</h2>
                <span class="phone-caption-tag">${escapeHtml(tag)}</span>
              </div>
            </div>`
          : ""
      }
      <div class="phone-bezel">
        <div class="phone-screen ${rmCls}" data-phone="${pid}" data-screen-theme="${state.appearance}">
          <div class="phone-viewport" data-viewport="${pid}">
            ${renderPhoneViewport(pid)}
          </div>
        </div>
      </div>
    </article>`;
  }

  function render() {
    updateToolbarHeader();

    const protoStage = document.getElementById("prototypeStage");
    const brandStage = document.getElementById("brandStage");
    const subBar = document.getElementById("prototypeSubBar");
    const layoutGroup = document.getElementById("layoutModeGroup");

    if (state.studioTab === "brand") {
      protoStage.classList.add("is-hidden");
      subBar.classList.add("is-hidden");
      layoutGroup.classList.add("is-hidden");
      brandStage.classList.remove("is-hidden");
      brandStage.innerHTML = renderBrandStage();
      bindBrandInput();
      return;
    }

    brandStage.classList.add("is-hidden");
    protoStage.classList.remove("is-hidden");
    subBar.classList.remove("is-hidden");
    layoutGroup.classList.remove("is-hidden");

    /* Snapshot scroll positions of active chat/diff streams before re-render */
    const streamSnaps = {};
    document.querySelectorAll("[data-stream]").forEach((el) => {
      const spid = el.getAttribute("data-stream");
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
      streamSnaps[spid] = { top: el.scrollTop, atBottom };
    });

    if (state.layout === "interactive") {
      protoStage.innerHTML = `<div class="interactive-layout">
        ${renderPhoneCard("main", "", "")}
        ${renderCompanionPanel()}
      </div>`;
    } else {
      protoStage.innerHTML = `<div class="flow-grid">
        ${renderPhoneCard("f1", t("1 · Focus Stack 待办", "1 · Focus Stack Queue"), "Triage · Slide")}
        ${renderPhoneCard("f2", t("2 · 实时对话与输入", "2 · Live Chat"), "Chat · Goal")}
        ${renderPhoneCard("f3", t("3 · 模型与 Agent 切换", "3 · Model & Agent"), "Claude · Codex · agy")}
        ${renderPhoneCard("f4", t("4 · Diff 审阅与验收", "4 · Diff & Accept"), "canAccept Guard")}
      </div>`;
    }

    bindPhoneInteractions();

    /* One-shot Launch Tenon-Drop animation (respects reduceMotion) */
    Object.keys(state.phones).forEach((pid) => {
      const ph = state.phones[pid];
      if (!ph.launchDropRun) return;
      ph.launchDropRun = false;
      if (state.reduceMotion) return;
      const g = document.querySelector(`[data-launch-mark="${pid}"] .tenon-key-group`);
      if (g && typeof g.animate === "function") {
        const anim = g.animate(
          [{ transform: "translateY(-112px)" }, { transform: "translateY(0)" }],
          { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
        );
        if (document.timeline && typeof document.timeline.currentTime === "number") {
          anim.startTime = document.timeline.currentTime;
        }
      }
    });

    /* Restore stream scroll position (or stay pinned to bottom after new events) */
    Object.keys(state.phones).forEach((pid) => {
      const sc = document.querySelector(`[data-stream="${pid}"]`);
      if (!sc) return;
      const snap = streamSnaps[pid];
      if (state.phones[pid].shouldScrollStream || (snap && snap.atBottom && snap.top > 0)) {
        state.phones[pid].shouldScrollStream = false;
        sc.scrollTop = sc.scrollHeight;
      } else if (snap) {
        sc.scrollTop = snap.top;
      }
    });
  }

  function bindBrandInput() {
    const input = document.getElementById("customBrandInput");
    if (!input) return;
    input.addEventListener("input", (ev) => {
      const clean = sanitizeBrandName(ev.target.value);
      if (ev.target.value !== clean) ev.target.value = clean;
      state.customBrandName = clean;
      const cur = currentBrand();
      document.getElementById("studioHeading").textContent = t(
        `${cur.displayName} · 远程 Mac 驾驶舱`,
        `${cur.displayName} · Remote Mac Cockpit`
      );
      const jumpBtn = document.getElementById("jumpBackBrandBtn");
      if (jumpBtn) jumpBtn.textContent = t(`查看 ${cur.displayName}`, `View ${cur.displayName}`);
    });
  }

  /* ==========================================================================
     INTERACTIVE HANDLERS (RAIL DRAG · SCOPED 2s KEY GUARD · MULTI-LINE INPUT)
     ========================================================================== */
  function clearArmTimer(pid) {
    if (railArmTimers[pid]) {
      clearTimeout(railArmTimers[pid]);
      railArmTimers[pid] = null;
    }
    state.phones[pid].railArmedKey = "";
  }

  function executeRailDecision(pid, kind, sid, dir) {
    const p = state.phones[pid];
    const s = getSession(p, sid);
    clearArmTimer(pid);

    if (kind === "approve") {
      if (dir === "right") {
        if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/approvals/req_01?attempt=${s.attempt}`)) return render();
        s.approvalState = "approved";
        s.status = "running";
        pushEvent(p, s, {
          kind: "receipt",
          at: nowClock(),
          textZh: "已批准执行命令",
          textEn: "Approved command execution"
        });
        logMacApi(
          pid,
          "POST",
          `/api/v1/stages/stg_${s.id}/approvals/req_01?attempt=${s.attempt}`,
          `批准 #${s.id} 执行 (${s.cmd})`,
          `Approved #${s.id} (${s.cmd})`
        );
        render();
      } else {
        /* Left slide opens optional reject-reason confirm (Core supports denial message) */
        p.pendingDenySid = s.id;
        p.denyReason = "";
        render();
        const inp = document.querySelector(`[data-deny-reason="${pid}"]`);
        if (inp) inp.focus();
      }
      return;
    }

    if (kind === "accept") {
      if (dir === "right") {
        if (!canAcceptSession(s)) {
          p.inlineError = acceptBlockReason(s);
          return render();
        }
        if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/accept?attempt=${s.attempt}`)) return render();
        s.accepted = true;
        s.status = "accepted";
        pushEvent(p, s, {
          kind: "receipt",
          at: nowClock(),
          textZh: "已验收 · 会话转为只读",
          textEn: "Accepted · Session closed to read-only"
        });
        logMacApi(
          pid,
          "POST",
          `/api/v1/stages/stg_${s.id}/accept?attempt=${s.attempt}`,
          `已验收 #${s.id}${s.workspace === "Worktree" ? " 并冻结快照" : ""}`,
          `Accepted #${s.id}`
        );
        render();
      } else {
        const file = DIFF_FILES[p.diffFileIdx % DIFF_FILES.length];
        p.screen = "chat";
        p.activeSessionId = s.id;
        p.draftText = t(`关于 ${file.short}：`, `Regarding ${file.short}: `);
        p.draftFocused = true;
        if (pid === "main") state.activeSceneBtn = "chat";
        render();
        const inp = document.querySelector(`[data-compose-input="${pid}"]`);
        if (inp) inp.focus();
      }
    }
  }

  function bindPhoneInteractions() {
    /* Bidirectional Slide-to-Confirm Rails */
    document.querySelectorAll("[data-rail]").forEach((rail) => {
      const pid = rail.getAttribute("data-rail");
      const kind = rail.getAttribute("data-rail-kind");
      const sid = rail.getAttribute("data-rail-sid");
      const knob = rail.querySelector(`[data-rail-knob="${pid}"]`);
      if (!knob) return;

      let dragging = false;
      let pct = 50;

      knob.addEventListener("pointerdown", (e) => {
        if (state.linkState === "offline") return;
        dragging = true;
        pct = 50;
        knob.classList.add("is-dragging");
        try {
          knob.setPointerCapture(e.pointerId);
        } catch (_) {}
      });

      knob.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const rect = rail.getBoundingClientRect();
        pct = Math.max(8, Math.min(92, ((e.clientX - rect.left) / rect.width) * 100));
        knob.style.left = `calc(${pct}% - 24px)`;
        rail.setAttribute("aria-valuenow", String(Math.round(pct)));
      });

      const finish = () => {
        if (!dragging) return;
        dragging = false;
        knob.classList.remove("is-dragging");
        if (pct >= 84) {
          executeRailDecision(pid, kind, sid, "right");
        } else if (pct <= 16) {
          executeRailDecision(pid, kind, sid, "left");
        } else {
          knob.style.left = "calc(50% - 24px)";
          rail.setAttribute("aria-valuenow", "50");
        }
      };

      knob.addEventListener("pointerup", finish);
      knob.addEventListener("pointercancel", () => {
        dragging = false;
        knob.classList.remove("is-dragging");
        knob.style.left = "calc(50% - 24px)";
      });

      /* Scoped & auto-expiring 2s keyboard double-press confirmation */
      rail.addEventListener("keydown", (e) => {
        if (state.linkState === "offline") return;
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const dir = e.key === "ArrowRight" ? "right" : "left";
        const key = `${kind}:${sid}:${dir}`;
        const p = state.phones[pid];
        if (p.railArmedKey === key) {
          executeRailDecision(pid, kind, sid, dir);
        } else {
          clearArmTimer(pid);
          p.railArmedKey = key;
          railArmTimers[pid] = setTimeout(() => {
            p.railArmedKey = "";
            railArmTimers[pid] = null;
            render();
          }, 2000);
          render();
          const newRail = document.querySelector(`[data-rail="${pid}"]`);
          if (newRail) newRail.focus();
        }
      });
    });

    /* Multi-line Composer Input (Shift+Enter newline, Enter sends) */
    document.querySelectorAll("[data-compose-input]").forEach((inp) => {
      const pid = inp.getAttribute("data-compose-input");
      inp.addEventListener("input", (e) => {
        state.phones[pid].draftText = e.target.value;
      });
      inp.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendChatMessage(pid);
        }
      });
    });

    /* Custom Structured Question Answer Input */
    document.querySelectorAll("[data-custom-answer]").forEach((inp) => {
      const pid = inp.getAttribute("data-custom-answer");
      const sid = inp.getAttribute("data-sid");
      const qIdx = Number(inp.getAttribute("data-qidx") || 0);
      inp.addEventListener("input", (e) => {
        const s = getSession(state.phones[pid], sid);
        if (s.questions && s.questions[qIdx]) {
          s.questions[qIdx].custom = e.target.value;
        }
      });
    });

    /* Reject Reason Input */
    document.querySelectorAll("[data-deny-reason]").forEach((inp) => {
      const pid = inp.getAttribute("data-deny-reason");
      inp.addEventListener("input", (e) => {
        state.phones[pid].denyReason = e.target.value;
      });
    });

    /* Goal Objective Input */
    document.querySelectorAll("[data-goal-obj]").forEach((inp) => {
      const pid = inp.getAttribute("data-goal-obj");
      inp.addEventListener("input", (e) => {
        state.phones[pid].goalDraftObjective = e.target.value;
      });
    });

    /* Manual Pairing Endpoint & One-Time Pairing Code Inputs (Secret never written to HTML value attr) */
    document.querySelectorAll("[data-manual-url]").forEach((inp) => {
      const pid = inp.getAttribute("data-manual-url");
      inp.addEventListener("input", (e) => {
        state.phones[pid].manualUrl = e.target.value;
      });
    });
    document.querySelectorAll("[data-manual-code]").forEach((inp) => {
      const pid = inp.getAttribute("data-manual-code");
      if (manualSecrets[pid]) {
        inp.value = manualSecrets[pid];
      }
      inp.addEventListener("input", (e) => {
        manualSecrets[pid] = e.target.value;
      });
    });
    document.querySelectorAll("[data-manual-pair-form]").forEach((form) => {
      const pid = form.getAttribute("data-manual-pair-form");
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitManualPair(pid);
      });
      form.addEventListener("keydown", (e) => {
        if ((e.isComposing || e.keyCode === 229) && e.key === "Enter") {
          e.preventDefault();
        }
      });
    });

    /* New Task Prompt Input */
    document.querySelectorAll("[data-new-prompt]").forEach((inp) => {
      const pid = inp.getAttribute("data-new-prompt");
      inp.addEventListener("input", (e) => {
        state.phones[pid].newTask.prompt = e.target.value;
      });
    });
  }

  function submitManualPair(pid) {
    const p = state.phones[pid];
    const cleanOrigin = parseHostEndpoint(p.manualUrl);
    const code = (manualSecrets[pid] || "").trim();
    if (!cleanOrigin) {
      p.inlineError = t(
        "请输入纯 https:// 或本机地址（不含账号密码、路径或参数）",
        "Enter a clean https:// or localhost origin (no credentials, path, or query)"
      );
      render();
      const urlInp = document.querySelector(`[data-manual-url="${pid}"]`);
      if (urlInp) urlInp.focus();
      return;
    }
    if (!/^[A-Za-z0-9-]{6,32}$/.test(code)) {
      p.inlineError = t(
        "请输入 6–32 位一次性配对码（字母、数字或连字符）",
        "Enter a 6–32 char one-time pairing code (letters, digits, or -)"
      );
      render();
      const codeInp = document.querySelector(`[data-manual-code="${pid}"]`);
      if (codeInp) codeInp.focus();
      return;
    }
    if (!checkPairGuard(pid, "/api/v1/auth/pair (Phase 2)")) {
      render();
      return;
    }
    state.host.endpoint = cleanOrigin;
    p.manualUrl = cleanOrigin;
    clearManualSecret(pid);
    p.inlineError = "";
    p.launchMode = "cold";
    p.onboardingStep = "welcome";
    p.screen = "queue";
    if (pid === "main") state.activeSceneBtn = "queue";
    logMacApi(
      pid,
      "POST",
      "/api/v1/auth/pair (Phase 2)",
      `配对码 (••••) 换取 ${cleanOrigin} 独立设备令牌 (aos_••••) 并存钥匙串`,
      `Exchanged code (••••) at ${cleanOrigin} for device token (aos_••••) in Keychain`,
      200
    );
    logMacApi(
      pid,
      "GET",
      "/api/v1/cockpit?history=summary",
      `钥匙串令牌核验通过，同步 ${pendingQueueItems(p).length} 项待办`,
      `Verified Keychain token, synced ${pendingQueueItems(p).length} actionable items`,
      200
    );
    render();
  }

  function sendChatMessage(pid) {
    const p = state.phones[pid];
    const s = getSession(p);
    if (s.accepted) return;
    const raw = (p.draftText || "").trim();
    if (!raw && !p.attachedFile) return;
    if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/input?attempt=${s.attempt}`)) return render();

    const text = p.attachedFile
      ? `${raw || t("附上截图请排查", "Attached screenshot")} [${p.attachedFile}]`
      : raw;
    const at = nowClock();
    const ag = agentMeta(s.agentId);
    const m = modelMeta(s.agentId, s.model);

    pushEvent(p, s, { kind: "user", text, at });
    pushEvent(p, s, {
      kind: "agent",
      at,
      textZh: s.status === "running"
        ? `已追加到运行队列，${m.label} (${s.effort}) 将在当前步骤后处理。`
        : `已收到，由家机 ${ag.short} · ${m.label} (${s.effort}) 处理中。`,
      textEn: s.status === "running"
        ? `Queued follow-up for ${m.label} (${s.effort}) on Home Mac.`
        : `Received on Home Mac (${ag.short} · ${m.label} · ${s.effort}).`
    });
    /* Note: sending regular chat does NOT clear pending approval or structured question */
    if (s.approvalState !== "pending" && !s.questionPending) {
      s.status = "running";
    }
    p.draftText = "";
    p.attachedFile = "";
    p.slashOpen = false;
    p.draftFocused = false;
    logMacApi(
      pid,
      "POST",
      `/api/v1/stages/stg_${s.id}/input?attempt=${s.attempt}`,
      `已向 #${s.id} 追加指令：${text.slice(0, 32)}`,
      `Sent input to #${s.id}: ${text.slice(0, 32)}`
    );
    render();
  }

  /* Escape key closes active bottom sheet */
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    let closed = false;
    Object.values(state.phones).forEach((p) => {
      if (p.overlay) {
        p.overlay = "";
        p.pendingConfirm = "";
        p.inlineError = "";
        closed = true;
      }
    });
    if (closed) render();
  });

  /* ==========================================================================
     GLOBAL CLICK DELEGATION (STRICTLY SCOPED TOOLBAR SELECTORS)
     ========================================================================== */
  document.addEventListener("click", (e) => {
    const scrimPid = e.target.getAttribute && e.target.getAttribute("data-scrim");
    if (scrimPid && state.phones[scrimPid]) {
      state.phones[scrimPid].overlay = "";
      state.phones[scrimPid].pendingConfirm = "";
      state.phones[scrimPid].inlineError = "";
      if (scrimPid === "main" && state.activeSceneBtn === "model") state.activeSceneBtn = "chat";
      if (scrimPid === "main" && state.activeSceneBtn === "new") state.activeSceneBtn = "queue";
      return render();
    }
    const closeOv = e.target.closest("[data-close-overlay]");
    if (closeOv) {
      const pid = closeOv.getAttribute("data-close-overlay");
      if (state.phones[pid]) {
        state.phones[pid].overlay = "";
        state.phones[pid].pendingConfirm = "";
        state.phones[pid].inlineError = "";
        if (pid === "main" && state.activeSceneBtn === "model") state.activeSceneBtn = "chat";
        if (pid === "main" && state.activeSceneBtn === "new") state.activeSceneBtn = "queue";
      }
      return render();
    }

    const jumpSceneBtn = e.target.closest("[data-jump-scene]");
    if (jumpSceneBtn) {
      applySceneToMain(jumpSceneBtn.getAttribute("data-jump-scene"), { skipRender: true });
      return render();
    }

    /* Strictly scoped Studio Toolbar controls */
    const tabBtn = e.target.closest(".studio-bar [data-studio-tab]");
    if (tabBtn) {
      state.studioTab = tabBtn.getAttribute("data-studio-tab");
      return render();
    }
    const layoutBtn = e.target.closest("#layoutModeGroup [data-layout]");
    if (layoutBtn) {
      state.layout = layoutBtn.getAttribute("data-layout");
      return render();
    }
    const apBtn = e.target.closest("#themeGroup [data-appearance]");
    if (apBtn) {
      state.appearance = apBtn.getAttribute("data-appearance");
      return render();
    }
    const langBtn = e.target.closest("#langGroup [data-lang]");
    if (langBtn) {
      state.lang = langBtn.getAttribute("data-lang");
      return render();
    }
    const sceneBtn = e.target.closest("#scenarioSwitcher [data-scene]");
    if (sceneBtn) {
      state.layout = "interactive";
      applySceneToMain(sceneBtn.getAttribute("data-scene"), { skipRender: true });
      return render();
    }
    const linkBtn = e.target.closest("#linkStateGroup [data-link]");
    if (linkBtn) {
      state.linkState = linkBtn.getAttribute("data-link");
      state.phones.main.inlineError = "";
      const mp = state.phones.main;
      if (mp.screen === "launch" && mp.launchMode === "cold") {
        if (state.linkState === "offline") {
          clearLaunchTimers("main");
          mp.launchPhase = "offline";
        } else {
          startColdLaunch("main");
          return;
        }
      }
      return render();
    }
    const pickBrand = e.target.closest("[data-pick-brand]");
    if (pickBrand) {
      state.brandId = pickBrand.getAttribute("data-pick-brand");
      state.customBrandName = "";
      return render();
    }

    /* In-phone & Brand actions */
    const actEl = e.target.closest("[data-act]");
    if (!actEl || actEl.disabled) return;
    const act = actEl.getAttribute("data-act");
    const pid = actEl.getAttribute("data-p") || "main";

    if (act === "toggle-tenon-drop") {
      const prev = state.iconTenonLifted;
      state.iconTenonLifted = !state.iconTenonLifted;
      const fromY = prev ? -112 : 0;
      const toY = state.iconTenonLifted ? -112 : 0;
      document.querySelectorAll(".brand-stage .luban-level3-svg").forEach((svg) => {
        svg.classList.toggle("is-tenon-lifted", state.iconTenonLifted);
        const g = svg.querySelector(".tenon-key-group");
        if (g && typeof g.animate === "function" && !state.reduceMotion) {
          const anim = g.animate(
            [{ transform: `translateY(${fromY}px)` }, { transform: `translateY(${toY}px)` }],
            { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
          );
          if (document.timeline && typeof document.timeline.currentTime === "number") {
            anim.startTime = document.timeline.currentTime;
          }
        }
      });
      const txt = document.getElementById("tenonLiftBtnText");
      if (txt) txt.textContent = state.iconTenonLifted ? t("落榫锁合", "Drop Keystone") : t("提榫演示", "Lift Keystone");
      return;
    }

    if (act === "back-to-prototype") {
      state.studioTab = "prototype";
      return render();
    }

    const p = state.phones[pid];
    if (!p) return;
    const sid = actEl.getAttribute("data-sid") || p.activeSessionId;
    const s = getSession(p, sid);

    if (act === "replay-launch") {
      state.layout = "interactive";
      startColdLaunch(pid);
      return;
    } else if (act === "sim-launch-401") {
      state.layout = "interactive";
      startColdLaunch(pid, { simulate401: true });
      return;
    } else if (act === "retry-launch") {
      startColdLaunch(pid);
      return;
    } else if (act === "enter-workspace-offline") {
      clearLaunchTimers(pid);
      clearManualSecret(pid);
      p.screen = "queue";
      p.overlay = "";
      if (pid === "main") state.activeSceneBtn = "queue";
    } else if (act === "onboarding-step") {
      clearManualSecret(pid);
      p.onboardingStep = actEl.getAttribute("data-step") || "welcome";
      p.inlineError = "";
    } else if (act === "complete-pair-qr") {
      if (!checkPairGuard(pid, "/api/v1/auth/pair (Phase 2)")) return render();
      clearManualSecret(pid);
      p.inlineError = "";
      p.launchMode = "cold";
      p.onboardingStep = "welcome";
      p.screen = "queue";
      if (pid === "main") state.activeSceneBtn = "queue";
      logMacApi(
        pid,
        "POST",
        "/api/v1/auth/pair (Phase 2)",
        "扫码配对码换取独立设备令牌 (aos_••••) 并写入 iOS 钥匙串",
        "Paired via QR, saved per-device token (aos_••••) in Keychain",
        200
      );
      logMacApi(
        pid,
        "GET",
        "/api/v1/cockpit?history=summary",
        `钥匙串令牌核验通过，同步 ${pendingQueueItems(p).length} 项待办`,
        `Verified Keychain token, synced ${pendingQueueItems(p).length} actionable items`,
        200
      );
    } else if (act === "set-link-online") {
      state.linkState = "online";
      p.inlineError = "";
      if (p.screen === "launch" && p.launchMode === "cold") {
        startColdLaunch(pid);
        return;
      }
      logMacApi(pid, "GET", "/api/v1/cockpit?history=summary", "已重新同步家机最新快照", "Resynced Home Mac snapshot");
    } else if (act === "go-screen") {
      clearLaunchTimers(pid);
      clearManualSecret(pid);
      p.screen = actEl.getAttribute("data-screen") || "queue";
      p.overlay = "";
      p.pendingConfirm = "";
      p.pendingDenySid = "";
      clearArmTimer(pid);
      if (pid === "main") state.activeSceneBtn = p.screen;
    } else if (act === "open-overlay") {
      p.overlay = actEl.getAttribute("data-overlay") || "";
      p.pendingConfirm = "";
      p.inlineError = "";
      if (pid === "main" && (p.overlay === "model" || p.overlay === "new")) state.activeSceneBtn = p.overlay;
    } else if (act === "clear-confirm") {
      p.pendingConfirm = "";
    } else if (act === "cancel-deny") {
      p.pendingDenySid = "";
      p.denyReason = "";
    } else if (act === "confirm-deny") {
      if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/approvals/req_01?attempt=${s.attempt}`)) return render();
      const reason = (p.denyReason || "").trim();
      s.approvalState = "denied";
      s.status = "running";
      p.pendingDenySid = "";
      p.denyReason = "";
      pushEvent(p, s, {
        kind: "receipt",
        at: nowClock(),
        textZh: reason ? `已拒绝命令：${reason}` : "已拒绝命令",
        textEn: reason ? `Denied: ${reason}` : "Denied command"
      });
      logMacApi(
        pid,
        "POST",
        `/api/v1/stages/stg_${s.id}/approvals/req_01?attempt=${s.attempt}`,
        reason ? `拒绝 #${s.id}：${reason}` : `拒绝 #${s.id} 命令请求`,
        reason ? `Denied #${s.id}: ${reason}` : `Denied #${s.id} command`
      );
    } else if (act === "cycle-queue") {
      p.queueIdx += 1;
      clearArmTimer(pid);
      const pend = pendingQueueItems(p);
      if (pend.length) {
        p.activeSessionId = pend[((p.queueIdx % pend.length) + pend.length) % pend.length].id;
      }
    } else if (act === "pick-q-option") {
      const qIdx = Number(actEl.getAttribute("data-qidx") || 0);
      const oIdx = Number(actEl.getAttribute("data-oidx") || 0);
      if (s.questions && s.questions[qIdx]) {
        s.questions[qIdx].selected = oIdx;
        s.questions[qIdx].custom = "";
      }
    } else if (act === "step-question") {
      const len = (s.questions || []).length;
      if (len > 1) s.questionStep = ((s.questionStep || 0) + 1) % len;
    } else if (act === "skip-question" || act === "submit-question") {
      if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/approvals/q_01?attempt=${s.attempt}`)) return render();
      const skipped = act === "skip-question";
      const answers = (s.questions || []).map((q) => {
        if (skipped) return t("跳过", "Skipped");
        if (q.custom && q.custom.trim()) return q.custom.trim();
        const opt = q.options[q.selected || 0];
        return opt ? t(opt.zh, opt.en) : "";
      });
      s.questionPending = false;
      s.status = "running";
      pushEvent(p, s, {
        kind: "receipt",
        at: nowClock(),
        textZh: skipped ? "已跳过提问，继续推进" : `已提交回答：${answers.join(" / ")}`,
        textEn: skipped ? "Skipped question" : `Answered: ${answers.join(" / ")}`
      });
      logMacApi(
        pid,
        "POST",
        `/api/v1/stages/stg_${s.id}/approvals/q_01?attempt=${s.attempt}`,
        skipped ? `跳过 #${s.id} 提问` : `提交 #${s.id} 结构化回答 (${answers.length} 题)`,
        skipped ? `Skipped #${s.id} question` : `Submitted ${answers.length} structured answers for #${s.id}`
      );
    } else if (act === "open-session") {
      p.activeSessionId = sid;
      p.screen = "chat";
      p.overlay = "";
      p.pendingConfirm = "";
      p.pendingDenySid = "";
      clearArmTimer(pid);
      if (pid === "main") state.activeSceneBtn = "chat";
    } else if (act === "open-diff") {
      p.activeSessionId = sid;
      p.screen = "diff";
      p.overlay = "";
      p.pendingConfirm = "";
      clearArmTimer(pid);
      if (pid === "main") state.activeSceneBtn = "diff";
    } else if (act === "toggle-turn") {
      const idx = Number(actEl.getAttribute("data-idx") || 0);
      if (s.turns[idx]) s.turns[idx].collapsed = !s.turns[idx].collapsed;
    } else if (act === "toggle-slash") {
      p.slashOpen = !p.slashOpen;
    } else if (act === "toggle-attach") {
      p.attachedFile = p.attachedFile ? "" : "auth-trace.png";
    } else if (act === "run-slash") {
      const cmd = actEl.getAttribute("data-cmd") || "";
      p.slashOpen = false;
      if (cmd === "/model") {
        p.overlay = "model";
      } else if (cmd === "/goal") {
        p.overlay = "controls";
      } else if (cmd === "/compact") {
        if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/command?attempt=${s.attempt}`)) return render();
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已执行 /compact", textEn: "Ran /compact" });
        logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/command?attempt=${s.attempt}`, "执行 /compact 压缩上下文", `Ran /compact on #${s.id}`);
      } else if (cmd === "/collab-verify") {
        if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/collaboration`)) return render();
        s.collabVerify = true;
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已开启只读交叉复核", textEn: "Enabled cross-review verify" });
        logMacApi(pid, "PATCH", `/api/v1/stages/stg_${s.id}/collaboration`, "开启多引擎只读交叉复核", `Enabled verify on #${s.id}`);
      }
    } else if (act === "send-chat") {
      sendChatMessage(pid);
      return;
    } else if (act === "arm-interrupt") {
      p.pendingConfirm = "interrupt";
    } else if (act === "confirm-interrupt") {
      if (s.status !== "running") return;
      if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/interrupt?attempt=${s.attempt}`)) return render();
      s.status = "interrupted";
      p.pendingConfirm = "";
      p.overlay = "";
      pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已打断当前轮", textEn: "Interrupted active turn" });
      logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/interrupt?attempt=${s.attempt}`, `打断 #${s.id} 当前轮`, `Interrupted #${s.id}`);
    } else if (act === "handoff-agent") {
      const nextAgent = actEl.getAttribute("data-agent");
      if (!AGENTS[nextAgent] || nextAgent === s.agentId) return;
      /* Exact Core Handoff Guards (src/task-center/local-executor.ts:5209-5229) */
      if (s.accepted) {
        p.inlineError = t("会话已验收，不可交接", "Accepted session cannot be handed off");
      } else if (s.approvalState === "pending" || s.questionPending) {
        p.inlineError = t("存在待处理审批或提问，请先处理再交接", "Resolve pending approval or question before handoff");
      } else if (s.goalActive && !s.goalPaused) {
        p.inlineError = t("活跃目标模式运行中，请先暂停或清除目标", "Pause or clear active Goal before handoff");
      } else if (s.pendingSwitch) {
        p.inlineError = t("已有一条交接在等待本轮结束，请先取消", "A handoff is already queued — cancel it first");
      } else if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/switch?attempt=${s.attempt}`)) {
        p.inlineError = "";
        if (s.status === "running") {
          s.pendingSwitch = nextAgent;
          pushEvent(p, s, {
            kind: "receipt",
            at: nowClock(),
            textZh: `已排队交接 → ${AGENTS[nextAgent].short}（本轮结束后生效）`,
            textEn: `Handoff queued → ${AGENTS[nextAgent].short} (after current turn)`
          });
          logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/switch?attempt=${s.attempt}`, `排队交接至 ${nextAgent} (pending: true)`, `Queued handoff to ${nextAgent}`);
        } else {
          /* Preserve permissionMode; increment attempt; adopt target agent's default model & effort */
          const prevAttempt = s.attempt;
          s.agentId = nextAgent;
          s.attempt += 1;
          s.model = AGENTS[nextAgent].models[0].id;
          s.effort = AGENTS[nextAgent].models[0].defaultEffort;
          s.accountIdx = 0;
          pushEvent(p, s, {
            kind: "receipt",
            at: nowClock(),
            textZh: `已交接至 ${AGENTS[nextAgent].short} · ${s.model}（保留 ${s.perm} 权限）`,
            textEn: `Handed off to ${AGENTS[nextAgent].short} · ${s.model} (kept ${s.perm})`
          });
          logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/switch?attempt=${prevAttempt}`, `交接至 ${nextAgent} (attempt→${s.attempt})，沿用权限 ${s.perm}`, `Handed off to ${nextAgent} (attempt→${s.attempt})`);
        }
      }
    } else if (act === "cancel-handoff") {
      if (!checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/switch?attempt=${s.attempt}`)) return render();
      s.pendingSwitch = null;
      pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已取消排队交接", textEn: "Cancelled queued handoff" });
      logMacApi(pid, "DELETE", `/api/v1/stages/stg_${s.id}/switch?attempt=${s.attempt}`, "取消排队交接", "Cancelled queued handoff");
    } else if (act === "switch-model") {
      const nextModel = actEl.getAttribute("data-model");
      if (nextModel && checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/model?attempt=${s.attempt}`)) {
        const ag = agentMeta(s.agentId);
        const mInfo = modelMeta(s.agentId, nextModel);
        const adaptedEffort = adaptEffortForModel(s.effort, mInfo);
        s.model = nextModel;
        s.effort = adaptedEffort;
        const nextTurn = ag.switchTiming === "next-turn" && s.status === "running";
        pushEvent(p, s, {
          kind: "receipt",
          at: nowClock(),
          textZh: nextTurn ? `模型已排队 → ${nextModel} (${adaptedEffort})` : `模型 → ${nextModel} (${adaptedEffort})`,
          textEn: nextTurn ? `Model queued → ${nextModel} (${adaptedEffort})` : `Model → ${nextModel} (${adaptedEffort})`
        });
        logMacApi(
          pid,
          "POST",
          `/api/v1/stages/stg_${s.id}/model?attempt=${s.attempt}`,
          `切换模型至 ${nextModel}，强度适配为 ${adaptedEffort}`,
          `Model set to ${nextModel}, effort adapted to ${adaptedEffort}`
        );
      }
    } else if (act === "switch-effort") {
      const ef = actEl.getAttribute("data-effort");
      if (ef && checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/effort?attempt=${s.attempt}`)) {
        const ag = agentMeta(s.agentId);
        const nextTurn = ag.switchTiming === "next-turn" && s.status === "running";
        s.effort = ef;
        pushEvent(p, s, {
          kind: "receipt",
          at: nowClock(),
          textZh: nextTurn ? `思考强度已排队 → ${ef}（下轮生效）` : `思考强度 → ${ef}`,
          textEn: nextTurn ? `Effort queued → ${ef} (next turn)` : `Effort → ${ef}`
        });
        logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/effort?attempt=${s.attempt}`, `思考强度设为 ${ef}${nextTurn ? "（下轮生效）" : ""}`, `Set effort to ${ef}${nextTurn ? " (next turn)" : ""}`);
      }
    } else if (act === "switch-perm") {
      const pm = actEl.getAttribute("data-perm");
      if (pm === "bypassPermissions" && s.perm !== "bypassPermissions") {
        p.pendingConfirm = "bypass";
      } else if (pm && PERMISSION_MODES.includes(pm) && checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/permission-mode?attempt=${s.attempt}`)) {
        s.perm = pm;
        p.pendingConfirm = "";
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: `权限 → ${pm}`, textEn: `Permission → ${pm}` });
        logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/permission-mode?attempt=${s.attempt}`, `权限模式切换为 ${pm}`, `Set permission mode to ${pm}`);
      }
    } else if (act === "confirm-bypass") {
      if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/permission-mode?attempt=${s.attempt}`)) {
        s.perm = "bypassPermissions";
        p.pendingConfirm = "";
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "权限 → bypassPermissions", textEn: "Permission → bypassPermissions" });
        logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/permission-mode?attempt=${s.attempt}`, "确认开启 bypassPermissions", "Confirmed bypassPermissions");
      }
    } else if (act === "switch-account") {
      const ai = Number(actEl.getAttribute("data-idx") || 0);
      const ag = agentMeta(s.agentId);
      if (checkLinkGuard(pid, s, `/api/v1/cockpit/sessions/stg_${s.id}/switch-account`)) {
        s.accountIdx = ai;
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: `账号 → ${ag.accounts[ai]}`, textEn: `Account → ${ag.accounts[ai]}` });
        logMacApi(pid, "POST", `/api/v1/cockpit/sessions/stg_${s.id}/switch-account`, `切换账号为 ${ag.accounts[ai]}`, `Switched account to ${ag.accounts[ai]}`);
      }
    } else if (act === "enable-goal") {
      const obj = (p.goalDraftObjective || s.goalObjective || "").trim();
      if (!obj) {
        p.inlineError = t("开启目标模式必须填写目标描述", "Goal objective is required");
      } else if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}`)) {
        p.inlineError = "";
        s.goalActive = true;
        s.goalPaused = false;
        s.goalObjective = obj;
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: `目标模式已开启：${obj}`, textEn: `Goal started: ${obj}` });
        logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}`, `开启目标模式：${obj}`, `Started Goal: ${obj}`);
      }
    } else if (act === "clear-goal") {
      const ag = agentMeta(s.agentId);
      if (ag.engine === "agy" && s.status === "running") {
        p.pendingConfirm = "agy-goal";
      } else if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}`)) {
        s.goalActive = false;
        s.goalPaused = false;
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已清除目标模式", textEn: "Cleared Goal Mode" });
        logMacApi(pid, "DELETE", `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}`, "清除目标模式", "Cleared Goal Mode");
      }
    } else if (act === "confirm-agy-goal") {
      if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}&confirmInterrupt=true`)) {
        s.goalActive = false;
        s.goalPaused = false;
        s.status = "interrupted";
        p.pendingConfirm = "";
        pushEvent(p, s, { kind: "receipt", at: nowClock(), textZh: "已打断并清除 agy 目标", textEn: "Interrupted & cleared agy Goal" });
        logMacApi(pid, "DELETE", `/api/v1/stages/stg_${s.id}/goal?attempt=${s.attempt}&confirmInterrupt=true`, "二次确认清除 agy 目标", "Confirmed interrupt & clear agy Goal");
      }
    } else if (act === "toggle-goal-pause") {
      const ag = agentMeta(s.agentId);
      if (ag.engine === "codex") {
        const ep = s.goalPaused ? "resume" : "pause";
        if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/goal/${ep}?attempt=${s.attempt}`)) {
          s.goalPaused = !s.goalPaused;
          logMacApi(pid, "POST", `/api/v1/stages/stg_${s.id}/goal/${ep}?attempt=${s.attempt}`, s.goalPaused ? "暂停 Codex 目标" : "恢复 Codex 目标", s.goalPaused ? "Paused Codex Goal" : "Resumed Codex Goal");
        }
      } else {
        p.overlay = "controls";
      }
    } else if (act === "toggle-collab") {
      if (checkLinkGuard(pid, s, `/api/v1/stages/stg_${s.id}/collaboration`)) {
        s.collabVerify = !s.collabVerify;
        logMacApi(pid, "PATCH", `/api/v1/stages/stg_${s.id}/collaboration`, s.collabVerify ? "开启交叉复核" : "关闭交叉复核", s.collabVerify ? "Enabled verify" : "Disabled verify");
      }
    } else if (act === "next-diff-file") {
      p.diffFileIdx = (p.diffFileIdx + 1) % DIFF_FILES.length;
    } else if (act === "pick-diff-file") {
      p.diffFileIdx = Number(actEl.getAttribute("data-idx") || 0);
      p.overlay = "";
    } else if (act === "arm-apply") {
      if (s.status === "running") return;
      p.overlay = "";
      p.pendingConfirm = "apply";
    } else if (act === "confirm-apply") {
      if (s.workspace !== "Worktree" || s.appliedToLocal || s.status === "running") return;
      if (checkLinkGuard(pid, s, `/api/v1/cockpit/sessions/${s.id}/worktree/apply`)) {
        s.appliedToLocal = true;
        p.pendingConfirm = "";
        logMacApi(pid, "POST", `/api/v1/cockpit/sessions/${s.id}/worktree/apply`, `已将 #${s.id} 改动应用回本地主仓库`, `Applied #${s.id} worktree diff to local repo`);
      }
    } else if (act === "toggle-awake") {
      state.host.keepAwake = !state.host.keepAwake;
      logMacApi(pid, "PATCH", "/api/v1/host/keep-awake (Phase 2)", state.host.keepAwake ? "开启 caffeinate -i -s" : "关闭防休眠", state.host.keepAwake ? "Enabled caffeinate -i -s" : "Disabled keep-awake");
    } else if (act === "toggle-push-privacy") {
      if (state.host.pushRedacted) {
        p.pendingConfirm = "push-full";
      } else {
        state.host.pushRedacted = true;
        logMacApi(pid, "PATCH", "/api/v1/notifications/push (Phase 2)", "恢复推送内容脱敏", "Enabled push redaction");
      }
    } else if (act === "confirm-push-full") {
      state.host.pushRedacted = false;
      p.pendingConfirm = "";
      logMacApi(pid, "PATCH", "/api/v1/notifications/push (Phase 2)", "已确认开启全文推送预览", "Confirmed full push preview");
    } else if (act === "new-set-project") {
      p.newTask.project = actEl.getAttribute("data-val") || "agent-os";
    } else if (act === "new-set-agent") {
      const aid = actEl.getAttribute("data-val") || "local-claude";
      p.newTask.agentId = aid;
      p.newTask.model = agentMeta(aid).models[0].id;
    } else if (act === "new-set-model") {
      p.newTask.model = actEl.getAttribute("data-val") || p.newTask.model;
    } else if (act === "new-set-ws") {
      p.newTask.workspace = actEl.getAttribute("data-val") || "Local";
    } else if (act === "new-toggle-goal") {
      p.newTask.goal = !p.newTask.goal;
    } else if (act === "launch-new-task") {
      if (!checkLinkGuard(pid, null, "/api/v1/work-items")) return render();
      const nt = p.newTask;
      const newId = "c" + String(Math.floor(100 + Math.random() * 899));
      const prompt = (nt.prompt || "").trim() || t("修复刷新令牌并发竞态并补齐单测", "Fix token refresh race & add tests");
      const ag = agentMeta(nt.agentId);
      const mInfo = modelMeta(nt.agentId, nt.model);
      const created = {
        id: newId,
        attempt: 1,
        project: nt.project,
        agentId: nt.agentId,
        model: nt.model,
        effort: mInfo.defaultEffort,
        perm: nt.perm,
        workspace: nt.workspace,
        accountIdx: 0,
        status: "running",
        wait: "0:01",
        titleZh: prompt.slice(0, 26),
        titleEn: prompt.slice(0, 32),
        cmd: "",
        summaryZh: `已在 Mac 启动 ${ag.short} (${nt.model}) · ${nt.project} (${nt.workspace})。`,
        summaryEn: `Started ${ag.short} (${nt.model}) on Mac in ${nt.project} (${nt.workspace}).`,
        goalActive: nt.goal,
        goalPaused: false,
        goalSec: 0,
        goalObjective: nt.goal ? prompt.slice(0, 40) : "",
        collabVerify: false,
        diffStat: "+0 / -0",
        approvalState: "none",
        pendingSwitch: null,
        accepted: false,
        appliedToLocal: false,
        turns: [],
        events: [
          { kind: "receipt", at: nowClock(), textZh: "会话已创建", textEn: "Session created" },
          { kind: "user", at: nowClock(), text: prompt }
        ]
      };
      p.sessions.unshift(created);
      p.activeSessionId = newId;
      p.screen = "chat";
      p.overlay = "";
      p.newTask.prompt = "";
      if (pid === "main") state.activeSceneBtn = "chat";
      logMacApi(
        pid,
        "POST",
        "/api/v1/work-items",
        `已派发 #${newId} (${nt.project} · ${nt.agentId} · ${nt.model} · ${nt.workspace})`,
        `Launched #${newId} (${nt.project} · ${nt.agentId} · ${nt.model} · ${nt.workspace})`
      );
    }

    render();
  });

  document.getElementById("expiryToggle").addEventListener("change", (e) => {
    state.showExpiry = e.target.checked;
    render();
  });

  document.getElementById("reduceMotionToggle").addEventListener("change", (e) => {
    state.reduceMotion = e.target.checked;
    render();
  });

  document.addEventListener("change", (e) => {
    if (e.target && e.target.id === "holdLaunchToggle") {
      state.holdLaunch = e.target.checked;
      if (state.holdLaunch && launchAutoTimers.main) {
        clearTimeout(launchAutoTimers.main);
        launchAutoTimers.main = null;
      }
    }
  });

  /* Independent per-session Goal timers (update DOM in-place every 1s) */
  setInterval(() => {
    Object.values(state.phones).forEach((p) => {
      p.sessions.forEach((s) => {
        if (s.goalActive && !s.goalPaused) {
          s.goalSec += 1;
        }
      });
    });
    document.querySelectorAll(".live-goal-timer[data-timer-sid]").forEach((el) => {
      const sid = el.getAttribute("data-timer-sid");
      const phoneEl = el.closest("[data-phone]");
      const pid = phoneEl ? phoneEl.getAttribute("data-phone") : "main";
      const s = state.phones[pid] && getSession(state.phones[pid], sid);
      if (s) el.textContent = fmtTimer(s.goalSec);
    });
  }, 1000);

  render();
})();
