import { basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';

// 只解析可枚举的字面量。未知值保留原表达式交给权限检查，绝不执行 shell 或读取宿主环境变量。
const MAX_VALUES = 64;
const MAX_PATH = 4096;
const VARIABLE = /\$\{TMPDIR:-\/tmp\}|\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))|\$\((dirname|basename|echo)\s+"?\$([A-Za-z_]\w*)"?\s*(\|\s*tr\s+\/\s+_)?\)/g;

/** 每层 shell 持有独立副本。保留候选集合，不能把未知路径或整个循环揉成一个“安全”占位符。 */
export class ShellValues {
  private readonly known: Map<string, readonly string[]>;
  private readonly loops: string[] = [];

  constructor(home: string, parent?: ShellValues) {
    this.known = parent ? new Map(parent.known) : new Map([['HOME', [home]], ['TMPDIR', [tmpdir().replace(/\/+$/, '')]]]);
  }

  bind(name: string, values: readonly string[]): void {
    if (values.length > 0 && values.length <= MAX_VALUES && values.every(v => v.length <= MAX_PATH && !/[\x00\r\n`$]/.test(v.replace(/\$\$/g, '')))) {
      this.known.set(name, values);
    } else this.forget(name);
  }

  forget(name: string): void {
    this.known.delete(name);
  }

  enterLoop(name: string, values: readonly string[]): void {
    this.loops.push(name);
    this.bind(name, values);
  }

  leaveLoop(): void {
    const name = this.loops.pop();
    if (name) this.forget(name);
  }

  isLiteralLoop(name: string): boolean {
    return this.loops.includes(name) && this.known.has(name);
  }

  expand(text: string, cwd: string): string[] {
    if (!text.includes('$') || text.length > MAX_PATH) return [text];
    let paths = [''];
    let offset = 0;
    for (const m of text.matchAll(VARIABLE)) {
      const name = m[1] ?? m[2] ?? m[4] ?? 'TMPDIR';
      const values = name === 'PWD' ? [cwd] : this.known.get(name);
      if (!values || (m[3] === 'echo') !== Boolean(m[5])) continue;
      if (paths.length * values.length > MAX_VALUES) return [text];
      const before = text.slice(offset, m.index);
      const parts = values.map(value => {
        if (m[3] === 'dirname') return dirname(value);
        if (m[3] === 'basename') return basename(value);
        if (m[3] === 'echo') return value.replaceAll('/', '_');
        return value;
      });
      paths = paths.flatMap(p => parts.map(part => p + before + part));
      if (paths.some(p => p.length > MAX_PATH)) return [text];
      offset = m.index! + m[0].length;
    }
    return paths.map(p => p + text.slice(offset));
  }

  scalar(text: string, cwd: string): string {
    const paths = this.expand(text, cwd);
    return paths.length === 1 ? paths[0] : text;
  }
}
