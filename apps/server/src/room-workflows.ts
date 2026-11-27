import { globalRoomId, decisionDepths, projectFlags, roomProviders, type RoomDecision, type RoomNewProject, type Session } from '@mindeck/shared';
import { z } from 'zod';
import type { Store } from './store/db';

export const challengeKey = (roomId: string) => `room.${roomId}.independentChallenge`;
export function isIndependentChallenger(store: Store, session: Session) {
  return session.roomKind === 'advisor' && store.getState<{ sessionId: string }>(challengeKey(session.topicId ?? session.roomId ?? globalRoomId))?.sessionId === session.id;
}

const field = z.string().trim().max(4000);
const model = z.enum(roomProviders).optional();
export const roomReviewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['plan', 'code', 'simplify']), provider: model, focus: field.optional() }),
  z.strictObject({ kind: z.literal('decision'), question: field.min(1), options: field.optional(), constraints: field.optional(),
    depth: z.enum(decisionDepths).default('standard'), challenger: model }),
  z.strictObject({ kind: z.literal('new-project'), summary: field.min(1), mustHaves: field.optional(), nonGoals: field.optional(),
    flags: z.array(z.enum(projectFlags)).max(projectFlags.length).optional(), platforms: field.optional(), constraints: field.optional(),
    hasExistingDocs: z.boolean().optional(), reviewer: model }),
]);

export function decisionBrief(body: RoomDecision) {
  return [body.question, body.options && 'Options: ' + body.options, body.constraints && 'Constraints: ' + body.constraints].filter(Boolean).join('\n\n');
}

export const challengeInstructions = '独立反方首评。仅根据下列用户材料，质疑关键假设、预演失败、指出隐藏风险与遗漏选项。区分证据与猜测。直接在 Room 发言。';

export function decisionInstructions(depth: RoomDecision['depth'], independent = false) {
  return [
    depth === 'explore' ? '画出决策地图，列明可选路径、未知项和最便宜的验证办法，等待用户补充。' :
      (independent ? '结合独立反方的首评，明确保留未解决的异议。' : '自行作反方首评，列出假设、失败预演、隐藏风险与遗漏选项。') +
      '用表格逐项比较硬约束、用户结果、最坏后果、迁移和回滚成本、安全与运维、锁定风险。说明什么证据会推翻推荐。',
    depth === 'high-stakes' && '逐项写出重大风险的触发条件、影响、止损与验证手段，点明不可逆步骤。',
    '至少加入一个“不做 / 延后 / 小实验”选项。只给建议，等待用户裁决；不得自行拍板、派工执行或写盘。',
    '结尾提示“拍板后如需落盘 ADR 请告知”。仅在用户拍板并明确要求写盘时，记录 ADR：背景、裁决及理由、备选与异议、后果、推翻条件与复查时间。',
  ].filter(Boolean).join('\n');
}

export function projectBrief(b: RoomNewProject) {
  return ['New project', b.summary, b.mustHaves && 'Must-haves: ' + b.mustHaves, b.nonGoals && 'Out of scope: ' + b.nonGoals,
    b.flags?.length && 'Boundaries: ' + b.flags.join(', '), b.platforms && 'Platforms & references: ' + b.platforms,
    b.constraints && 'Constraints: ' + b.constraints, b.hasExistingDocs && 'Continue from existing docs / PRD',
    b.reviewer && 'Reviewer: ' + b.reviewer].filter(Boolean).join('\n\n');
}

export function projectInstructions(b: Pick<RoomNewProject, 'hasExistingDocs' | 'reviewer'>) {
  return [
    '主持 New project。每轮开头标明 [Stage N/5 · 阶段名]，结尾说清下一步等待用户确认什么。按 docs/、已确认标记和实跑结果断点续接，只补缺。',
    b.hasExistingDocs && '起步先派 room_dispatch(mode: scout) 检查已有 docs/、PRD 和实跑证据，收到结果后定位缺口。',
    'Stage 0 · Requirements：先讨论，不立即派 execute。只问未填项，每轮最多四个大白话问题。把目标、可观察验收标准与首版范围外写入 docs/prd.md，复杂项目可另写 docs/acceptance.md。硬门禁一：用户确认 PRD 后才进入选型。',
    'Stage 1 · Tech Stack：docs/stack.md 列版本、理由及弃选项。解决评审分歧，经用户确认才标记 Reviewed。',
    'Stage 2 · Data & Invariants：docs/invariants.md 列实体、归属权限、合法状态流转、金额/时间/身份表示。用反例检查，经用户确认才标记 Confirmed。硬门禁二：此前严禁建库或写数据库迁移；待定实体不得进入骨架。',
    b.reviewer && `选型与数据规则两关都请用户通过 Plan review 选择 ${b.reviewer}，取得其在 Room 的真实质疑，解决分歧后再请用户确认。`,
    'Stage 3 · Vertical Skeleton：room_dispatch(mode: execute) 打通一个已确认核心实体的页面、接口、真实库读写和 E2E 测试。有原型先确认设计变量，再截图比对。',
    'Stage 4 · Engineering Handoff：通过 execute 写 AGENTS.md，CLAUDE.md 引用它。记录实际版本、实跑命令与分层边界。Lead 通过项目 worker 写已确认文档，派工后等待回调。',
    'Stage 5 · Handoff Report：汇报实测结果、待定项、按依赖排序的前三个切片并停止；交由用户决定何时继续。',
  ].filter(Boolean).join('\n');
}
