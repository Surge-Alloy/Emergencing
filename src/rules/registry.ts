import type { RuleLanguage } from '../engine/types';
import { JsRuleCompiler } from './jsCompiler';
import type { RuleCompileResult, RuleCompilerPlugin } from './types';

export class RuleCompilerRegistry {
  private readonly plugins = new Map<RuleLanguage, RuleCompilerPlugin>();
  register(plugin: RuleCompilerPlugin): this { this.plugins.set(plugin.language, plugin); return this; }
  compile(language: RuleLanguage, source: string): RuleCompileResult {
    return this.plugins.get(language)?.compile(source) ?? { ok: false, params: [], error: '[COMPILER] 尚未注册该语言编译器' };
  }
}
export function createDefaultCompilerRegistry(): RuleCompilerRegistry {
  return new RuleCompilerRegistry().register(new JsRuleCompiler()).register({
    language: 'dsl',
    compile: () => ({ ok: false, params: [], error: '[DSL] 第二阶段接入专属规则语言 / 当前请切换至 [JS 规则]' }),
  });
}
