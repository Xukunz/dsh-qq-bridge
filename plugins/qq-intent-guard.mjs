// 只用于qq-intent的agent作用域；若被误装到全局，restrict先抛错，不能安装全局deny。
export const name = 'qq-intent-guard';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.restrict({ allow: [] });
  ctx.tools.guard(() => '意图判别阶段不允许执行任何工具');
  ctx.tools.presentAs('native');
}
