/**
 * 交付检查 (Delivery Checks)
 *
 * 推送前对工作项分支的全部改动做确定性检查，不依赖模型：
 * - 路径越界：配置了 allowedPaths 时，改动必须落在允许的路径内；
 * - 受保护路径：默认 .github/workflows 等 CI 配置，改动一律需要人工批准；
 * - 敏感文件：.env、私钥、证书等；
 * - 疑似密钥：新增行中匹配常见凭证格式的内容。
 * 每条发现都成为一条「交付」越界请求；管理员批准后，同样的发现不再拦截。
 */
import type { AddedLine, ChangedFile } from './git-workspace.js';

/** 一条检查发现 */
export interface DeliveryFinding {
  kind: 'path-outside' | 'protected-path' | 'sensitive-file' | 'secret';
  /** 越界请求的事项摘要；也是「已批准」匹配的依据，因此要稳定、不含密钥原文 */
  subject: string;
  /** 给管理员看的说明 */
  detail: string;
}

/** 检查规则 */
export interface DeliveryRules {
  allowedPaths?: readonly string[];
  protectedPaths: readonly string[];
}

/**
 * 路径通配：** 匹配任意层级（含零层），* 匹配单段内任意字符，其余字符按字面匹配。
 * 例如 src/** 匹配 src/a.ts、src/x/y.ts；.github/workflows/** 匹配其下所有文件。
 */
export function pathMatches(path: string, pattern: string): boolean {
  let regex = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*' && pattern[i + 1] === '*') {
      // "**/" 可以匹配零层目录
      if (pattern[i + 2] === '/') {
        regex += '(?:.*/)?';
        i += 2;
      } else {
        regex += '.*';
        i += 1;
      }
    } else if (char === '*') {
      regex += '[^/]*';
    } else {
      regex += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${regex}$`).test(path);
}

/** 敏感文件：环境变量文件、私钥与证书 */
const SENSITIVE_FILES = [
  { pattern: /(^|\/)\.env(\.[^/]*)?$/i, label: '环境变量文件' },
  { pattern: /(^|\/)(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.docker\/config\.json|\.aws\/credentials)$/i, label: '凭证配置文件' },
  { pattern: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/, label: 'SSH 私钥' },
  { pattern: /\.(pem|key|p12|pfx)$/i, label: '私钥或证书' },
];
/** 允许的示例文件：.env.example 之类不算敏感文件 */
const SENSITIVE_FILE_EXCEPTIONS = [/(^|\/)\.env\.(example|sample|template)$/i];

/** 路径是否为敏感文件；返回其说明（如「环境变量文件」），不是则返回 undefined */
export function sensitiveFileLabel(path: string): string | undefined {
  if (SENSITIVE_FILE_EXCEPTIONS.some(rule => rule.test(path))) return undefined;
  return SENSITIVE_FILES.find(rule => rule.pattern.test(path))?.label;
}

/** 常见凭证格式；只匹配高置信度的形态，避免把普通代码当成密钥 */
const SECRET_PATTERNS = [
  { pattern: /AKIA[0-9A-Z]{16}/, label: 'AWS Access Key' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, label: 'GitHub Token' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/, label: 'GitHub Token' },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/, label: 'Anthropic API Key' },
  { pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, label: 'OpenAI API Key' },
  { pattern: /\bnpm_[A-Za-z0-9]{20,}\b/, label: 'npm Token' },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, label: 'Slack Token' },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, label: 'Google API Key' },
  { pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, label: '私钥' },
  { pattern: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*['"][^'"\s]{12,}['"]/i, label: '硬编码凭证' },
];

/**
 * 检查改动，返回全部发现（同一文件同一类只报一次，疑似密钥按行报告）。
 * @param approved 已批准的事项摘要；命中的发现不再返回
 */
export function checkDelivery(
  files: readonly ChangedFile[],
  added: readonly AddedLine[],
  rules: DeliveryRules,
  approved: ReadonlySet<string> = new Set(),
): DeliveryFinding[] {
  const findings: DeliveryFinding[] = [];
  const push = (finding: DeliveryFinding) => {
    if (!approved.has(finding.subject) && !findings.some(existing => existing.subject === finding.subject)) findings.push(finding);
  };

  for (const file of files) {
    if (rules.allowedPaths && !rules.allowedPaths.some(pattern => pathMatches(file.path, pattern))) {
      push({ kind: 'path-outside', subject: `路径越界：${file.path}`, detail: `改动的文件不在允许的路径（${rules.allowedPaths.join('、')}）内` });
    }
    if (rules.protectedPaths.some(pattern => pathMatches(file.path, pattern))) {
      push({ kind: 'protected-path', subject: `改动 CI 配置：${file.path}`, detail: '受保护路径（默认为 CI 配置）的改动需要人工批准后才能推送' });
    }
    const sensitive = sensitiveFileLabel(file.path);
    if (sensitive && file.status !== 'D') {
      push({ kind: 'sensitive-file', subject: `敏感文件：${file.path}`, detail: `${sensitive}不应提交到仓库` });
    }
  }

  for (const line of added) {
    for (const rule of SECRET_PATTERNS) {
      if (!rule.pattern.test(line.text)) continue;
      push({
        kind: 'secret',
        subject: `疑似密钥：${line.path}:${line.line}（${rule.label}）`,
        detail: `新增行疑似包含${rule.label}：${maskSecrets(line.text)}`,
      });
      break;
    }
  }
  return findings;
}

/** 把一行中疑似密钥的部分打码后再展示，只保留前 4 个字符 */
export function maskSecrets(text: string): string {
  let masked = text.trim().slice(0, 200);
  for (const rule of SECRET_PATTERNS) {
    masked = masked.replace(new RegExp(rule.pattern.source, rule.pattern.flags.includes('i') ? 'gi' : 'g'), match => `${match.slice(0, 4)}****`);
  }
  return masked;
}

/** 代码工具需要保留多行及行号；逐行掩码，不能把整个文件截为 200 字符。 */
export function maskCodeSecrets(text: string): string {
  return text.split('\n').map(line => {
    let masked = line;
    for (const rule of SECRET_PATTERNS) masked = masked.replace(new RegExp(rule.pattern.source, rule.pattern.flags.includes('i') ? 'gi' : 'g'), match => `${match.slice(0, 4)}****`);
    return masked;
  }).join('\n');
}
