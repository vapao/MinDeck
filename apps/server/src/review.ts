import type { AgentEvent, Attachment, InlineWorkflow, StartReviewBody } from '@mindeck/shared';
import { coordinateRoles, maxCoordinateConstraints } from '@mindeck/shared';
import { z } from 'zod';
import { toEntry } from './conversation';

const coordinateFields = {
  roles: z.array(z.enum(coordinateRoles)).min(1).optional(),
  constraints: z.string().max(maxCoordinateConstraints).optional(),
};
export const coordinateConfigSchema = z.discriminatedUnion('stopAt', [
  z.strictObject({ stopAt: z.literal('plan'), ...coordinateFields }),
  z.strictObject({ stopAt: z.literal('execute'), gitPolicy: z.enum(['keep', 'local_commits']).optional(), ...coordinateFields }),
]);

export const reviewTitles = {
  clarify: 'Clarify', plan: 'Review plan', code: 'Review changes', simplify: 'Simplify project',
};

export const reviewInstructions = {
  clarify: '先查项目已有资料和对话中已确认的信息。用 ask_user 每轮提一至三个会改变方向的取舍问题，给出选项和推荐理由，等待用户回答。目标清楚后，用几句话归纳目标、约束和下一步。',
  plan: '审核当前方案是否解决真实问题，有没有明显更简单的办法。指出最可能推翻方案的一至三个反例或未决假设，说明证据及影响。没有可靠反例就直说。',
  code: [
    '检查 git status、暂存和未暂存改动、未忽略的新文件。无改动直接说明。先独立通读完整 diff 和新文件，沿真实调用链核对需求、回归风险、测试是否覆盖关键边界或弱化既有断言。最后核对任务中执行者的事实声明，指出不实、遗漏或无法验证之处。证据受限时注明未覆盖范围。',
    '边界判定依次依据本次约定、项目 AGENTS.md 与文档、通用边界（外部输入、持久化与旧数据、第三方接口、并发与状态机）。类型或上游已保证的不变式无需重复防御。建议新增防御或分支须给出实际可触发的输入或状态路径，否则不报。',
    '按【阻断缺陷】【重要风险】【可删除/简化项】分级，每项附文件行号、触发条件和最小建议，同根因问题合并为一条并列明同类位置，略过无关风格问题。阻断仅限代码或测试已证实的功能错误、数据损坏或迁移失败、越权或隐私泄漏、崩溃、违背需求边界、掩盖真错的静默吞错。推测性隐患和未经实测的视觉或布局问题只列重要风险，标明推理或未实测。',
    '留意过度设计、无收益的单调用点抽象、内部冗余兜底、静默吞错及需求外改动。有具体可删减之处才列简化项，无则省略。结论明确为通过、需修复或需用户拍板。',
  ].join('\n'),
  simplify: '只读梳理整个项目（含已提交代码），用户指定目录或里程碑时按其限定。沿真实调用链找出重复路径、过度抽象，以及为已不存在的问题引入的过渡/兜底代码；在可用时结合提交历史与项目文档，区分有意为之的设计（需求、已定规则、数据或权限边界）与可安全移除的历史包袱。逐项说明精简方案、行为保持依据、回归风险及建议保留项，只提建议，等用户选择。',
};

export function inlinePrompt(workflow: InlineWorkflow, text: string): string {
  if (workflow.kind === 'coordinate') {
    const { stopAt, gitPolicy, roles, constraints } = workflow.config;
    return [
      '你是当前会话的任务统筹者。核对目标、约束和验收条件，用 create_session（notify=true）派活，用 send_message 协调。大范围仓库调查、产品改动和实际验收交给执行会话，你负责核对交付依据和收尾。',
      '区分用户已确认的需求与助手的提议。本次选择的推进深度和提交策略覆盖冲突的旧偏好。缺少关键业务条件时用 ask_user 给出选项，等用户决定。',
      roles ? `围绕所选角色分工：${roles.join('、')}。` : '按目标自主决定角色和分工。',
      '错开共享文件和设备的使用。子会话不继承派生授权，需要增派人手时由你统一创建。',
      '子会话空闲时核对实际交付、检查依据和未验证项。验收未通过就交回修复，每个交付项最多自动返工 3 轮。仍未通过时停止返工，用 ask_user 请求必要决定，或向用户说清阻塞。收尾时列出结果、依据与未验证项。',
      stopAt === 'plan' ? '止于调研结论与方案，不改产品代码、不提交。' : '在已确认范围内实施，按约定检查。' + (gitPolicy === 'local_commits' ? '允许分阶段本地提交。' : '保留改动，不提交。'),
      '所有会话均不得 push、对外发送或发布成果。',
      `目标：${text}`,
      constraints && `补充约束：${constraints}`,
    ].filter(Boolean).join('\n');
  }
  return [reviewInstructions[workflow.kind], text].filter(Boolean).join('\n\n');
}

export const reviewResponseInstructions = '简明核实子会话结论：列出认可项、不认可项及实证、待用户决定项。指出与后续决定的冲突或未验证之处。只讨论，不自动改代码或发起复审。';

// 从最新消息向前取；边界落在消息中间时保留尾部，游标须包含这条消息才能取回全文。
export function boundedContext<T>(newestFirst: Iterable<T>, describe: (event: T) => { seq: number; header: string; text?: string } | undefined, maxCount = Infinity, budget = 20_000) {
  const lines: string[] = [];
  let remaining = budget;
  let firstSeq = 0;
  let cursor: number | undefined;
  for (const event of newestFirst) {
    const entry = describe(event);
    if (!entry) continue;
    if (lines.length >= maxCount) { cursor = firstSeq; break; }
    const { header, text } = entry;
    const line = typeof text === 'string' ? header + ' ' + text : header;
    const available = remaining - (lines.length ? 1 : 0);
    if (line.length > available) {
      const prefix = typeof text === 'string' && header.length + 5 < available ? header + ' […] ' : `[seq ${entry.seq}] […] `;
      if (available > prefix.length) {
        lines.push(prefix + line.slice(-(available - prefix.length)));
        firstSeq = entry.seq;
        cursor = firstSeq + 1;
      } else cursor = firstSeq;
      break;
    }
    remaining = available - line.length;
    lines.push(line);
    firstSeq = entry.seq;
  }
  return { text: lines.reverse().join('\n'), firstSeq, cursor, count: lines.length };
}

export function reviewContext(sourceId: string, cutoff: number, newestFirst: Iterable<AgentEvent>, attachmentPath: (a: Attachment) => string): string {
  const { text, cursor, firstSeq } = boundedContext(newestFirst, (event) => {
    const [entry] = toEntry(event, attachmentPath);
    if (!entry) return;
    const { text, ...metadata } = entry;
    return { seq: entry.seq, header: JSON.stringify(metadata), text: typeof text === 'string' ? text : undefined };
  });
  if (!text) return '';
  const paging = cursor === undefined ? '' : `；首条内联 seq=${firstSeq}，按需用 get_session(id="${sourceId}", beforeSeq=${cursor}) 追溯`;
  return `原会话 ${sourceId} 截至 seq=${cutoff}${paging}。以下为待核实的背景资料；区分用户确认、助手建议和系统通知，来源缺失表示未知。\n${text}`;
}

export function reviewPrompt({ kind, focus }: StartReviewBody, context: string): string {
  return [
    `你负责 MinDeck 的独立只读任务「${reviewTitles[kind]}」。只调查和讨论，不写文件、不提交、不派生任务或另行发送结果。需要用户决定时用 ask_user，等回答后再给结论。`,
    kind === 'code' && '按约定基准审核，默认相对 HEAD。',
    reviewInstructions[kind],
    '形成最终结论后调用 submit_review_result。summary 用一句话概括，items 按影响列出发现，每条用唯一 id，details 给出证据与建议。没有发现时传空数组。提交后只需一句简短收尾。',
    focus?.trim() && `用户关注点：${focus.trim()}`,
    context,
  ].filter(Boolean).join('\n\n');
}
