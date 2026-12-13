export const labels = {
  en: {
    suggestions: 'Grammar suggestion', review: 'Review corrections', next: 'Next',
    settings: 'Grammar settings',
    tokenUsage: 'Token usage · Last check', noCheck: 'Usage appears after a grammar check.', noUsage: 'No usage reported.',
    cacheHit: 'Cache hit rate', uncachedInput: 'Uncached input', cachedInput: 'Cached input',
    cacheWrite: 'Cache write', output: 'Output', contextUsed: 'Context used',
    checking: 'Checking grammar…', issues: 'Grammar issues found. Select an underlined word to review.',
    model: 'Grammar model (required)', choose: 'Select a model…',
    effort: 'Thinking effort', modelDefault: 'Model default', effortUnavailable: 'Unavailable',
    effortRecovery: 'Choose Model default or another available thinking effort.',
    effortOff: 'Off', effortMinimal: 'Minimal', effortLow: 'Low', effortMedium: 'Medium',
    effortHigh: 'High', effortXHigh: 'Extra high', effortMax: 'Maximum',
    automatic: 'Check automatically', delay: 'Typing pause', seconds: 's',
    rewrites: 'Show rewrites', applyRewrite: 'Apply rewrite', occurrence: 'Occurrence',
    previous: 'Previous', rewrite: 'Rewrite', acceptAll: 'Accept all', acceptRewrites: 'Accept all remaining rewrites',
    partial: 'Editing stopped. Some changes may already be applied. Check the draft before continuing.',
    whyRewrite: 'Why this rewrite?', grammar: 'Grammar', clarity: 'Clarity', delivery: 'Delivery',
    missing: 'Your saved model is unavailable. Choose another model.',
    noModels: 'No text models available. Configure a provider in DSH, then reopen this popup.',
    loading: 'Loading models…', loadFailed: 'Could not load models. Reopen settings to retry.', readOnly: 'Grammar settings are read-only.',
    saveFailed: 'Could not save changes. Checking is paused. Try changing the setting again.',
    long: 'Check a shorter draft (up to 12,000 characters).',
    failed: 'Check failed. Verify your model and provider or try again.',
    invalid: 'The model returned no usable result. Try again or choose another model.',
    editor: 'Cannot read this draft safely. Try again in the plain message composer.',
    stale: 'The draft changed. Check it again.', clean: 'No grammar issues found.', done: 'No suggestions left.',
    accepted: 'All suggestions accepted.', accept: 'Accept', remove: 'Delete marked text', dismiss: 'Dismiss',
  },
  zh: {
    suggestions: '修改建议', review: '查看修改建议', next: '下一条',
    settings: '语法设置',
    tokenUsage: 'Token 用量 · 上次检查', noCheck: '检查语法后显示用量。', noUsage: '本次未返回用量。',
    cacheHit: '缓存命中率', uncachedInput: '未缓存输入', cachedInput: '缓存输入',
    cacheWrite: '缓存写入', output: '输出', contextUsed: '上下文已用',
    checking: '正在检查语法…', issues: '发现语法问题，点击带下划线的文字查看建议。',
    model: '语法检查模型（必选）', choose: '选择模型…',
    effort: '思考强度', modelDefault: '模型默认', effortUnavailable: '不可用',
    effortRecovery: '请选择“模型默认”或其他可用的思考强度。',
    effortOff: '关闭', effortMinimal: '极低', effortLow: '低', effortMedium: '中',
    effortHigh: '高', effortXHigh: '极高', effortMax: '最高',
    automatic: '自动检查', delay: '停止输入后等待', seconds: '秒', missing: '已保存的模型不可用，请重新选择。',
    rewrites: '显示改写建议', applyRewrite: '应用改写', occurrence: '出现位置',
    previous: '上一条', rewrite: '改写建议', acceptAll: '全部接受', acceptRewrites: '接受所有剩余改写建议',
    partial: '修改已停止，部分更改可能已生效。请先检查草稿。',
    whyRewrite: '为什么这样改？', grammar: '语法', clarity: '清晰度', delivery: '语气',
    noModels: '没有可用的文本模型。请先在 DSH 中配置服务商，再重新打开此弹窗。',
    loading: '正在加载模型…', loadFailed: '无法加载模型，请重新打开设置以重试。', readOnly: '语法设置为只读。',
    saveFailed: '无法保存更改，已暂停检查。请再次尝试更改设置。',
    long: '请缩短草稿（最多 12,000 个字符）。',
    failed: '检查失败。请确认模型及服务商设置，或重试。', invalid: '模型返回的结果不可用，请重试或更换模型。',
    editor: '无法安全读取此草稿，请在普通消息输入框中重试。', stale: '草稿已更改，请重新检查。',
    clean: '未发现语法问题。', done: '没有待处理的建议。', accepted: '已接受所有建议。', accept: '接受',
    remove: '删除标记的文本', dismiss: '忽略',
  },
};

export type Label = keyof typeof labels.en;
export type Translate = (key: Label) => string;

const effortLabels = new Map<string, Label>([
  ['off', 'effortOff'], ['none', 'effortOff'], ['minimal', 'effortMinimal'], ['low', 'effortLow'],
  ['medium', 'effortMedium'], ['high', 'effortHigh'], ['xhigh', 'effortXHigh'], ['max', 'effortMax'],
]);
export function effortLabel(t: Translate, effort: { id: string; name: string }) {
  const key = effortLabels.get(effort.id);
  return key ? t(key) : effort.name || effort.id;
}
