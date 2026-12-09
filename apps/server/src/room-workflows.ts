import { globalRoomId, projectFlags, roomProviders, type RoomNewProject, type Session } from '@mindeck/shared';
import { z } from 'zod';
import type { Store } from './store/db';

export const batchKey = (topicId: string) => `room.${topicId}.reviewBatch`;
export function isBlindReviewer(store: Store, session: Session) {
  return session.roomKind === 'advisor' && store.getState<{ blindSessions: string[] }>(batchKey(session.topicId ?? session.roomId ?? globalRoomId))?.blindSessions.includes(session.id);
}

const field = z.string().trim().max(4000);
const model = z.enum(roomProviders).optional();
export const roomReviewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['code', 'simplify']), provider: model, focus: field.optional() }),
  z.strictObject({ kind: z.literal('review-decide'), question: field.optional(), focus: field.optional(), blind: z.boolean().optional(),
    reviewers: z.array(z.enum(roomProviders)).min(1).max(roomProviders.length).refine(ps => new Set(ps).size === ps.length) }),
  z.strictObject({ kind: z.literal('new-project'), summary: field.min(1), mustHaves: field.optional(), nonGoals: field.optional(),
    flags: z.array(z.enum(projectFlags)).max(projectFlags.length).optional(), platforms: field.optional(), constraints: field.optional(),
    hasExistingDocs: z.boolean().optional(), reviewer: model }),
]);

export function reviewPrompt(roomId: string) {
  return '对照用户原始目标和已定决策，指出核心硬伤、反例与隐含假设。不要只顺着原方案打补丁。给出一至两个更简或更稳的替代思路，区分事实与推断。本轮直接给出评审意见。'
    + (roomId === globalRoomId ? '' : '缺少源码证据时建议 Lead 派 scout 核实。');
}
export const synthesisPrompt = '综合本轮意见，不护短，逐条回应各家关键异议，区分共识与分歧，给出修订方案或供用户拍板的清晰选项。';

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
    b.reviewer && `选型与数据规则两关都请用户通过 Review & decide 选择 ${b.reviewer}，取得其在 Room 的真实质疑，解决分歧后再请用户确认。`,
    'Stage 3 · Vertical Skeleton：room_dispatch(mode: execute) 打通一个已确认核心实体的页面、接口、真实库读写和 E2E 测试。有原型先确认设计变量，再截图比对。',
    'Stage 4 · Engineering Handoff：通过 execute 写 AGENTS.md，CLAUDE.md 引用它。记录实际版本、实跑命令与分层边界。Lead 通过项目 worker 写已确认文档，派工后等待回调。',
    'Stage 5 · Handoff Report：汇报实测结果、待定项、按依赖排序的前三个切片并停止；交由用户决定何时继续。',
  ].filter(Boolean).join('\n');
}
