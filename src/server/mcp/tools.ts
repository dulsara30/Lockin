import { z } from 'zod';
import { generateKeyBetween } from 'fractional-indexing';
import { ToolDef, ToolError } from '@/lib/mcp/protocol';
import { calculateMissionHealth } from '@/lib/planning';
import { checkRateLimit } from '@/lib/ratelimit';
import { EXPORT_FORMATS, renderExport } from '@/lib/export/runway-export';
import {
  parseChecklistToPlan,
  parseJsonTemplate,
  parseMarkdownTemplate,
  planSchema,
  ParsedPlan,
} from '@/lib/templates/parser';
import {
  generateDailyBriefWithGemini,
  generatePlanWithGemini,
  replanMissionWithGemini,
} from '@/lib/ai/gemini';
import {
  createMission,
  getMissionById,
  getMissions,
  updateMission,
  archiveMission,
} from '@/server/dal/missions';
import {
  createRunway,
  deleteRunway,
  getRunwayById,
  getRunwayByMission,
  getRunwaysByMission,
  markDayFailed,
  startDay,
  syncMissionToRunway,
  updateRunway,
  switchActiveRunway,
} from '@/server/dal/runways';
import {
  createStep,
  deleteStep,
  getAllSteps,
  getStepById,
  getStepsByMission,
  getStepsByRunway,
  reorderStep,
  rolloverSteps,
  updateStep,
} from '@/server/dal/steps';
import { getTodayDashboardData } from '@/server/dal/today';
import { getInsightsData } from '@/server/dal/insights';
import { getTemplateById, getTemplates, saveMissionAsTemplate } from '@/server/dal/templates';
import { getUserSettings } from '@/server/dal/settings';
import { checkAiUsage } from '@/server/dal/aiUsage';
import { getTimeLogsByStep, startTimeLog, stopTimeLog } from '@/server/dal/timeLogs';
import { findTransferTarget, transferOwnership } from '@/server/dal/transfer';
import {
  addMember,
  listMembers,
  removeMember,
  updateMemberRole,
  getSharedMissions,
  getMemberCounts,
  leaveMission,
} from '@/server/dal/members';
import { getUserProfile } from '@/server/dal/mcp';
import { requireMissionAccess, requireRunwayAccess, requireStepAccess } from '@/server/dal/access';
import { loadExportDoc } from '@/server/export/runway-doc';
import {
  Schedule,
  clampedDayIndex,
  dateForDay,
  dayStateFor,
  endOn as scheduleEndOn,
  isYmd,
} from '@/lib/calendar';
import {
  getRunwayCalendar,
  getScheduleContext,
  postponeRunway,
  runwaySchedule,
  scheduleStatus,
  setRunwayWorkingDays,
  shiftRunway,
  skipRunwayDates,
  startRunway,
} from '@/server/dal/schedule';
import {
  checkDayNotInPast,
  checkDayStartable,
  remainingWorkingDays,
  replanSchedule,
  resolveNewSchedule,
  scheduleDates,
  scheduleError,
} from '@/server/services/schedule';
import { updateUserSettings } from '@/server/dal/settings';
import { normalizeNotes } from '@/lib/notes';

/**
 * MCP tool catalog. Every tool acts as the single configured user and goes through the
 * same access layer as the web app (owner / editor / viewer), so MCP can never do more
 * than that user can do in the UI.
 *
 * Deliberately NOT exposed (hard deny): deleting missions or users, account / session /
 * credential changes, API-key (BYOK) management, whole-account data export, and any raw
 * database access or schema change.
 */

const id = z.string().regex(/^[a-f0-9]{24}$/i, 'must be a 24-character hex id');
const dayIndex = z.number().int().min(0).max(29);
const priority = z.enum(['low', 'medium', 'high']);
const status = z.enum(['todo', 'doing', 'done', 'blocked', 'skipped']);
const checklist = z
  .array(z.object({ text: z.string().trim().min(1).max(300), done: z.boolean().default(false) }))
  .max(50);

/** Strip internal ownership fields and normalize ObjectIds/Dates to JSON. */
function clean<T>(value: T): unknown {
  return JSON.parse(
    JSON.stringify(value, (k, v) =>
      k === 'userId' || k === '__v' || k === 'ownerId' ? undefined : v
    )
  );
}

const MS_DAY = 24 * 60 * 60 * 1000;

const notesField = z
  .string()
  .max(10_000)
  .describe(
    'Markdown notes. Use "- " for bullets, "1." for numbered lists, a blank line between paragraphs, **bold** and ## headings. Never use the "•" character (it is converted for you, but lists render best as real Markdown).'
  );

/** Calendar facts of a runway for read tools (dates are null while unscheduled). */
async function calendarOf(
  userId: string,
  runway: {
    dayCount: number;
    startOn?: string | null;
    startDate?: Date | null;
    workingWeekdays?: number[] | null;
    skipDates?: string[] | null;
  }
) {
  const ctx = await getScheduleContext(userId);
  const schedule: Schedule = runwaySchedule(runway, ctx.tz);
  const state = dayStateFor(schedule, runway.dayCount, ctx.today);
  const dateOf = (d: number) => (schedule.startOn ? dateForDay(schedule, d) : null);
  return {
    ctx,
    schedule,
    state,
    dateOf,
    summary: {
      status: scheduleStatus(state),
      startOn: schedule.startOn,
      endOn: scheduleEndOn(schedule, runway.dayCount),
      workingWeekdays: schedule.workingWeekdays,
      skipDates: schedule.skipDates,
      timezone: ctx.tz,
      today: state,
    },
  };
}

/** Turns a schedule operation outcome into tool output (or a safe error). */
function scheduleResult(res: Awaited<ReturnType<typeof startRunway>>): {
  applied: boolean;
  calendar: unknown;
} {
  if (!res.ok) throw new ToolError(scheduleError(res.errors));
  return { applied: res.applied, calendar: res.calendar };
}

/** A real calendar date as YYYY-MM-DD. */
const ymdString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01')
  .refine(isYmd, 'Not a real calendar date');

const scheduleInput = {
  startOn: ymdString.optional().describe('Start date YYYY-MM-DD (not in the past)'),
  endOn: ymdString.optional().describe('End date YYYY-MM-DD'),
  workingWeekdays: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .optional()
    .describe('Working weekdays, 0=Sunday..6=Saturday. Defaults to the user setting.'),
  skipDates: z.array(ymdString).max(60).optional(),
};

/** Owner check plus the typed-title confirmation used before transferring ownership. */
async function requireTitleMatch(userId: string, missionId: string, confirmTitle: string) {
  await requireMissionAccess(userId, missionId, 'owner');
  const mission = await getMissionById(userId, missionId);
  if (!mission) throw new ToolError('Mission not found');
  if (confirmTitle !== mission.title) {
    throw new ToolError(
      'The typed title does not match this mission. Ask the user to type the mission title exactly.'
    );
  }
  return mission;
}

async function persistPlan(
  actorId: string,
  plan: ParsedPlan,
  opts: {
    missionId?: string;
    color?: string;
    runwayTitle?: string;
    replan?: boolean;
    startOn?: string;
    endOn?: string;
    workingWeekdays?: number[];
    skipDates?: string[];
  }
) {
  let ownerId = actorId;
  let missionId: string;
  let schedule;
  if (opts.replan && opts.missionId) {
    // A replan is a NEW version that starts today (or its future start): never in the past
    const acc = await requireMissionAccess(actorId, opts.missionId, 'editor');
    schedule = await replanSchedule(
      actorId,
      await getRunwayByMission(acc.ownerId, opts.missionId),
      plan.dayCount
    );
  } else {
    schedule = await resolveNewSchedule(actorId, {
      dayCount: plan.dayCount,
      startOn: opts.startOn,
      endOn: opts.endOn,
      workingWeekdays: opts.workingWeekdays,
      skipDates: opts.skipDates,
    });
  }
  if (!schedule.ok) throw new ToolError(scheduleError(schedule.errors));
  const sv = schedule.value;

  if (opts.missionId) {
    const access = await requireMissionAccess(actorId, opts.missionId, 'editor');
    ownerId = access.ownerId;
    const existing = await getMissionById(ownerId, opts.missionId);
    if (!existing) throw new ToolError('Mission not found');
    missionId = opts.missionId;
  } else {
    const m = await createMission(actorId, {
      title: plan.title,
      description: plan.description || '',
      color: opts.color || '#7C5CFF',
      priority: plan.priority,
      tags: plan.tags,
      ...scheduleDates(sv),
      dayCount: sv.dayCount,
    });
    missionId = m._id.toString();
  }

  const versions = opts.replan ? await getRunwaysByMission(ownerId, missionId) : [];
  const nextVersion = versions.length ? Math.max(...versions.map((r) => r.version || 1)) + 1 : 1;
  const runway = await createRunway(ownerId, {
    missionId,
    title: opts.replan
      ? `${plan.title || 'Pipeline'} (v${nextVersion})`
      : opts.runwayTitle || `${plan.title} Runway`,
    description: plan.description || '',
    dayCount: sv.dayCount,
    startOn: sv.startOn,
    endOn: sv.endOn,
    workingWeekdays: sv.workingWeekdays,
    skipDates: sv.skipDates,
    hoursPerDay: plan.hoursPerDay,
    ...(opts.replan ? { version: nextVersion, isOriginal: false } : {}),
  });
  const runwayId = runway._id.toString();

  let stepCount = 0;
  for (const day of plan.days) {
    let prev: string | null = null;
    for (const s of day.steps) {
      const order = generateKeyBetween(prev, null);
      prev = order;
      await createStep(ownerId, {
        missionId,
        runwayId,
        dayIndex: day.dayIndex,
        order,
        title: s.title,
        notes: normalizeNotes(s.notes || ''),
        estimateMin: s.estimateMin,
        status: 'todo',
        checklist: (s.checklist || []).map((c) => ({ text: c.text, done: c.done })),
      });
      stepCount++;
    }
  }
  return { missionId, runwayId, stepCount };
}

const planInput = planSchema.describe(
  'Plan in Lockin format: {title, dayCount, hoursPerDay, priority, tags, days:[{dayIndex, steps:[{title, estimateMin, priority, notes, checklist}]}]}'
);

export const tools: ToolDef[] = [
  // ------------------------------------------------------------------ READ
  {
    name: 'whoami',
    title: 'Who am I',
    description: 'Returns the Lockin account this MCP server acts as.',
    tier: 'read',
    input: z.object({}),
    async run(_a, { userId }) {
      return clean(await getUserProfile(userId));
    },
  },
  {
    name: 'list_missions',
    title: 'List missions',
    description:
      'Lists missions you own and missions shared with you, with role and progress. Use scope to filter.',
    tier: 'read',
    input: z.object({
      scope: z.enum(['all', 'mine', 'shared']).default('all'),
      includeArchived: z.boolean().default(false),
    }),
    async run({ scope, includeArchived }, { userId }) {
      const out: unknown[] = [];
      if (scope !== 'shared') {
        const [missions, steps, counts] = await Promise.all([
          getMissions(userId, { includeArchived }),
          getAllSteps(userId),
          getMemberCounts(userId),
        ]);
        for (const m of missions) {
          const mid = m._id.toString();
          const ms = steps.filter((s) => s.missionId.toString() === mid);
          out.push({
            id: mid,
            title: m.title,
            description: m.description,
            priority: m.priority,
            status: m.status,
            archived: m.archived,
            deadline: m.deadline,
            dayCount: m.dayCount,
            role: 'owner',
            members: counts.get(mid) || 0,
            steps: ms.length,
            stepsDone: ms.filter((s) => s.status === 'done').length,
          });
        }
      }
      if (scope !== 'mine') {
        for (const s of await getSharedMissions(userId)) {
          const m = s.mission as Record<string, unknown> & { _id: { toString(): string } };
          out.push({
            id: m._id.toString(),
            title: m.title,
            description: m.description,
            priority: m.priority,
            status: m.status,
            deadline: m.deadline,
            dayCount: m.dayCount,
            role: s.role,
            sharedBy: s.ownerName,
            steps: s.stepCount,
            stepsDone: s.completedStepCount,
          });
        }
      }
      return out;
    },
  },
  {
    name: 'get_mission',
    title: 'Get mission',
    description: 'Mission details with runway versions, progress, health and members.',
    tier: 'read',
    input: z.object({ missionId: id }),
    async run({ missionId }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'viewer');
      const o = access.ownerId;
      const [mission, runways, active, members, settings] = await Promise.all([
        getMissionById(o, missionId),
        getRunwaysByMission(o, missionId),
        getRunwayByMission(o, missionId),
        listMembers(o, missionId),
        getUserSettings(userId),
      ]);
      if (!mission) throw new ToolError('Mission not found');
      const steps = active ? await getStepsByRunway(o, active._id.toString()) : [];
      const cal = active ? await calendarOf(userId, active) : null;
      const dayNow =
        active && cal ? clampedDayIndex(cal.schedule, active.dayCount, cal.ctx.today) : 0;
      // Capacity is what the runway was planned with, else the user's setting
      const hoursPerDay = active?.hoursPerDay || settings.workHoursPerDay || 4;
      const health = active
        ? calculateMissionHealth({
            steps: steps.map((s) => ({
              estimateMin: s.estimateMin,
              status: s.status,
              dayIndex: s.dayIndex,
            })),
            dayCount: active.dayCount,
            currentDayIndex: dayNow,
            dailyCapacityMin: hoursPerDay * 60,
          })
        : null;
      return {
        role: access.role,
        mission: clean(mission),
        runways: runways.map((r) => ({
          id: r._id.toString(),
          title: r.title,
          version: r.version,
          isActive: r.isActive,
          dayCount: r.dayCount,
        })),
        health,
        capacity: active
          ? {
              hoursPerDay,
              dayCount: active.dayCount,
              totalHours: hoursPerDay * active.dayCount,
              hoursPerDaySource: active.hoursPerDay
                ? 'runway'
                : 'user settings (set it with update_runway)',
              missionDayCountInSync: mission.dayCount === active.dayCount,
              today:
                cal && cal.state.state === 'working'
                  ? { ...cal.state, date: cal.dateOf(cal.state.dayIndex) }
                  : (cal?.state ?? null),
            }
          : null,
        schedule: cal?.summary ?? null,
        members: members.map((m) => ({
          userId: m.userId,
          name: m.name,
          email: m.email,
          role: m.role,
        })),
      };
    },
  },
  {
    name: 'get_runway',
    title: 'Get runway',
    description: 'All days with every step (ids, status, estimates, checklist) for a runway.',
    tier: 'read',
    input: z.object({ runwayId: id }),
    async run({ runwayId }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'viewer');
      const [runway, steps] = await Promise.all([
        getRunwayById(access.ownerId, runwayId),
        getStepsByRunway(access.ownerId, runwayId),
      ]);
      if (!runway) throw new ToolError('Runway not found');
      const cal = await calendarOf(userId, runway);
      return {
        runway: clean(runway),
        schedule: cal.summary,
        days: Array.from({ length: runway.dayCount }, (_, d) => ({
          dayIndex: d,
          date: cal.dateOf(d),
          steps: clean(steps.filter((s) => s.dayIndex === d)),
        })),
      };
    },
  },
  {
    name: 'get_day',
    title: 'Get day',
    description: 'Date and steps of a single day (0-based dayIndex) in a runway.',
    tier: 'read',
    input: z.object({ runwayId: id, dayIndex }),
    async run({ runwayId, dayIndex: d }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'viewer');
      const [runway, steps, settings] = await Promise.all([
        getRunwayById(access.ownerId, runwayId),
        getStepsByRunway(access.ownerId, runwayId),
        getUserSettings(userId),
      ]);
      if (!runway) throw new ToolError('Runway not found');
      if (d >= runway.dayCount) throw new ToolError('Day not found');
      const cal = await calendarOf(userId, runway);
      return {
        dayIndex: d,
        date: cal.dateOf(d),
        schedule: cal.summary,
        steps: clean(steps.filter((s) => s.dayIndex === d)),
      };
    },
  },
  {
    name: 'get_step',
    title: 'Get step',
    description: 'Full details of one step.',
    tier: 'read',
    input: z.object({ stepId: id }),
    async run({ stepId }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'viewer');
      return clean(await getStepById(access.ownerId, stepId));
    },
  },
  {
    name: 'get_today',
    title: 'Get today',
    description: "Today's steps across your active missions, next-up step and streak.",
    tier: 'read',
    input: z.object({}),
    async run(_a, { userId }) {
      return clean(await getTodayDashboardData(userId));
    },
  },
  {
    name: 'get_insights',
    title: 'Get insights',
    description: 'Completion rate, streaks, planned vs actual hours and drag alerts.',
    tier: 'read',
    input: z.object({ missionId: id.optional() }),
    async run({ missionId }, { userId }) {
      let owner = userId;
      if (missionId) owner = (await requireMissionAccess(userId, missionId, 'viewer')).ownerId;
      return clean(await getInsightsData(owner, missionId));
    },
  },
  {
    name: 'list_members',
    title: 'List members',
    description: 'Who has access to a mission and with which role.',
    tier: 'read',
    input: z.object({ missionId: id }),
    async run({ missionId }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'viewer');
      return await listMembers(access.ownerId, missionId);
    },
  },
  {
    name: 'list_templates',
    title: 'List templates',
    description: 'Saved mission templates.',
    tier: 'read',
    input: z.object({}),
    async run(_a, { userId }) {
      const templates = await getTemplates(userId);
      return templates.map((t) => ({
        id: t._id.toString(),
        name: t.name,
        description: t.description,
        dayCount: t.structure?.dayCount,
      }));
    },
  },
  {
    name: 'get_settings',
    title: 'Get settings',
    description: 'Planning settings (work hours, capacity, timezone). Never returns API keys.',
    tier: 'read',
    input: z.object({}),
    async run(_a, { userId }) {
      return await getUserSettings(userId);
    },
  },
  {
    name: 'get_ai_usage',
    title: 'Get AI usage',
    description: "Today's AI call usage and remaining quota.",
    tier: 'read',
    input: z.object({}),
    async run(_a, { userId }) {
      const settings = await getUserSettings(userId);
      return await checkAiUsage(userId, settings.hasCustomGeminiKey);
    },
  },
  {
    name: 'export_runway',
    title: 'Export runway',
    description:
      'Exports a whole runway, or one day, as json, md, csv, xlsx or pdf (xlsx/pdf are base64).',
    tier: 'read',
    input: z.object({
      runwayId: id,
      format: z.enum(EXPORT_FORMATS),
      dayIndex: dayIndex.optional(),
    }),
    async run({ runwayId, format, dayIndex: d }, { userId }) {
      return renderExport(await loadExportDoc(userId, runwayId, d), format);
    },
  },
  {
    name: 'parse_template',
    title: 'Parse template',
    description:
      'Parses a Markdown / JSON template or a plain checklist into a plan WITHOUT saving it (no AI, no cost).',
    tier: 'read',
    input: z.object({
      content: z.string().min(5).max(100_000),
      format: z.enum(['markdown', 'json', 'checklist']),
      days: z.number().int().min(1).max(30).optional(),
      hoursPerDay: z.number().int().min(1).max(16).optional(),
    }),
    async run({ content, format, days, hoursPerDay }) {
      try {
        if (format === 'markdown') return parseMarkdownTemplate(content);
        if (format === 'json') return parseJsonTemplate(content);
        return parseChecklistToPlan(content, { dayCount: days, hoursPerDay });
      } catch (e) {
        throw new ToolError(
          `Could not parse template: ${e instanceof Error ? e.message : 'invalid'}`
        );
      }
    },
  },
  {
    name: 'generate_plan',
    title: 'Generate plan with AI',
    description:
      'Turns a brain dump into a day-by-day plan using Gemini. Returns a preview only; call save_plan to persist. Uses your daily AI quota.',
    tier: 'read',
    openWorld: true,
    input: z.object({
      prompt: z.string().min(5).max(5000),
      days: z.number().int().min(1).max(30).default(5),
      hoursPerDay: z.number().int().min(1).max(16).default(4),
      priority: priority.default('medium'),
    }),
    async run(args, { userId }) {
      try {
        return await generatePlanWithGemini({ userId, ...args });
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : 'AI plan generation failed');
      }
    },
  },
  {
    name: 'replan_preview',
    title: 'Re-plan preview (AI)',
    description:
      'Re-balances the unfinished steps of the ACTIVE runway across the working days still ahead (past days are never used) and checks feasibility. Preview only; apply_replan saves it as a NEW runway version (v1 stays as history). May use AI quota (falls back offline).',
    tier: 'read',
    openWorld: true,
    input: z.object({ missionId: id, hoursPerDay: z.number().int().min(1).max(16).default(4) }),
    async run({ missionId, hoursPerDay }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'editor');
      const o = access.ownerId;
      const [mission, runway] = await Promise.all([
        getMissionById(o, missionId),
        getRunwayByMission(o, missionId),
      ]);
      // Only the ACTIVE runway's unfinished work is re-planned; older versions are history
      const steps = runway ? await getStepsByRunway(o, runway._id.toString()) : [];
      const open = steps.filter((s) => s.status !== 'done' && s.status !== 'skipped');
      if (open.length === 0) throw new ToolError('No incomplete steps to re-plan.');

      // Working days still ahead; past days never count
      const ctx = await getScheduleContext(userId);
      const daysLeft = Math.max(1, remainingWorkingDays(runway, ctx, mission?.dayCount ?? 5));
      const totalMin = open.reduce((a, s) => a + s.estimateMin, 0);
      const capacity = daysLeft * hoursPerDay * 60;
      const plan = await replanMissionWithGemini({
        userId,
        missionTitle: mission?.title ? `${mission.title} Re-plan` : 'Re-planned Pipeline',
        remainingDays: Math.max(2, Math.ceil(totalMin / (hoursPerDay * 60))),
        hoursPerDay,
        steps: open.map((s) => ({
          title: s.title,
          estimateMin: s.estimateMin,
          priority: 'medium' as const,
          notes: s.notes,
          checklist: s.checklist?.map((c) => ({ text: c.text, done: c.done })),
        })),
      });
      return {
        feasibility: {
          isFeasible: totalMin <= capacity,
          daysLeft,
          remainingMinutes: totalMin,
          availableMinutes: capacity,
          extraDaysNeeded: Math.ceil(Math.max(0, totalMin - capacity) / (hoursPerDay * 60)),
        },
        plan,
      };
    },
  },

  // ----------------------------------------------------------------- WRITE
  {
    name: 'create_mission',
    title: 'Create mission',
    description:
      'Creates a mission. Give a duration (dayCount working days) to schedule later, or a start date, or both start and end dates. Dates cannot be in the past (strict mode). Add a runway with create_runway or save_plan.',
    tier: 'write',
    input: z.object({
      title: z.string().trim().min(1).max(120),
      description: z.string().trim().max(2000).default(''),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
      dayCount: z.number().int().min(1).max(30).optional().describe('Duration in working days'),
      ...scheduleInput,
      color: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .default('#7C5CFF'),
      tags: z.array(z.string().trim().max(40)).max(20).default([]),
    }),
    async run(a, { userId }) {
      const schedule = await resolveNewSchedule(userId, a);
      if (!schedule.ok) throw new ToolError(scheduleError(schedule.errors));
      const { title, description, priority, color, tags } = a;
      const m = await createMission(userId, {
        title,
        description,
        priority,
        color,
        tags,
        dayCount: schedule.value.dayCount,
        ...scheduleDates(schedule.value),
      });
      return { mission: clean(m), schedule: schedule.value };
    },
  },
  {
    name: 'update_mission',
    title: 'Update mission',
    description:
      'Edits mission fields or marks it active/completed. The timeline (duration, dates, working days) is changed on the runway with schedule tools. Archiving is a separate critical tool.',
    tier: 'write',
    input: z.object({
      missionId: id,
      title: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(2000).optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
      color: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .optional(),
      tags: z.array(z.string().trim().max(40)).max(20).optional(),
      status: z.enum(['active', 'completed']).optional(),
    }),
    async run({ missionId, ...changes }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'editor');
      const updated = await updateMission(access.ownerId, missionId, changes);
      if (!updated) throw new ToolError('Mission not found');
      return clean(updated);
    },
  },
  {
    name: 'create_runway',
    title: 'Create runway',
    description:
      'Creates an empty runway (new version) under a mission. Give a duration (dayCount working days) to start later, or a start date, or both start and end dates. Dates cannot be in the past.',
    tier: 'write',
    input: z.object({
      missionId: id,
      title: z.string().trim().min(1).max(120),
      dayCount: z.number().int().min(1).max(30).optional().describe('Duration in working days'),
      ...scheduleInput,
    }),
    async run({ missionId, title, ...sched }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'editor');
      const schedule = await resolveNewSchedule(userId, sched);
      if (!schedule.ok) throw new ToolError(scheduleError(schedule.errors));
      const v = schedule.value;
      const runway = await createRunway(access.ownerId, {
        missionId,
        title,
        dayCount: v.dayCount,
        startOn: v.startOn,
        endOn: v.endOn,
        workingWeekdays: v.workingWeekdays,
        skipDates: v.skipDates,
      });
      return { runway: clean(runway), schedule: v };
    },
  },
  {
    name: 'update_runway',
    title: 'Update runway',
    description:
      'Edits a runway: title and hoursPerDay (the daily capacity used for health). Also re-aligns the mission dayCount and deadline to the active runway.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      title: z.string().trim().min(1).max(120).optional(),
      hoursPerDay: z.number().int().min(1).max(24).optional(),
    }),
    async run({ runwayId, ...changes }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const updated = await updateRunway(access.ownerId, runwayId, changes);
      if (!updated) throw new ToolError('Runway not found');
      const synced = await syncMissionToRunway(access.ownerId, access.missionId);
      return {
        runway: clean(updated),
        missionTimeline: synced ? { dayCount: synced.dayCount, deadline: synced.deadline } : null,
      };
    },
  },
  {
    name: 'create_step',
    title: 'Create step',
    description: 'Adds a step to a day (0-based) of a mission, appended at the end of that day.',
    tier: 'write',
    input: z.object({
      missionId: id,
      runwayId: id.optional(),
      dayIndex,
      title: z.string().trim().min(1).max(200),
      notes: notesField.default(''),
      estimateMin: z.number().int().min(0).max(1440).default(30),
      checklist: checklist.default([]),
    }),
    async run(a, { userId }) {
      const access = await requireMissionAccess(userId, a.missionId, 'editor');
      if (a.runwayId) {
        const runway = await getRunwayById(access.ownerId, a.runwayId);
        if (!runway || runway.missionId.toString() !== a.missionId) {
          throw new ToolError('Runway not found');
        }
      }
      const past = await checkDayNotInPast(userId, access.ownerId, a.runwayId, a.dayIndex);
      if (past) throw new ToolError(past);
      return clean(await createStep(access.ownerId, { ...a, notes: normalizeNotes(a.notes) }));
    },
  },
  {
    name: 'update_step',
    title: 'Update step',
    description:
      'Edits a step: title, notes, estimate, status (todo/doing/done/blocked/skipped), checklist.',
    tier: 'write',
    input: z.object({
      stepId: id,
      title: z.string().trim().min(1).max(200).optional(),
      notes: notesField.optional(),
      estimateMin: z.number().int().min(0).max(1440).optional(),
      actualMin: z.number().int().min(0).max(100_000).optional(),
      status: status.optional(),
      checklist: checklist.optional(),
    }),
    async run({ stepId, ...changes }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      const updated = await updateStep(access.ownerId, stepId, {
        ...changes,
        ...(changes.notes !== undefined ? { notes: normalizeNotes(changes.notes) } : {}),
      });
      if (!updated) throw new ToolError('Step not found');
      return clean(updated);
    },
  },
  {
    name: 'append_step_notes',
    title: 'Append to step notes',
    description:
      'Adds Markdown to the end of a step notes (keeps existing notes). Shown with rich formatting in the app: use real lists, bold and headings.',
    tier: 'write',
    input: z.object({ stepId: id, markdown: z.string().min(1).max(5000) }),
    async run({ stepId, markdown }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      const step = await getStepById(access.ownerId, stepId);
      if (!step) throw new ToolError('Step not found');
      const existing = step.notes ? `${step.notes.trimEnd()}\n\n` : '';
      const next = normalizeNotes(existing + markdown);
      if (next.length > 10_000) throw new ToolError('Notes would exceed 10,000 characters.');
      const updated = await updateStep(access.ownerId, stepId, { notes: next });
      return { success: true, notes: updated?.notes };
    },
  },
  {
    name: 'move_step',
    title: 'Move step',
    description: 'Moves a step to another day (0-based), at the start or end of that day.',
    tier: 'write',
    input: z.object({ stepId: id, dayIndex, position: z.enum(['start', 'end']).default('end') }),
    async run({ stepId, dayIndex: d, position }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      const o = access.ownerId;
      const step = await getStepById(o, stepId);
      if (!step) throw new ToolError('Step not found');
      const past = await checkDayNotInPast(userId, o, step.runwayId?.toString(), d, step.dayIndex);
      if (past) throw new ToolError(past);
      const siblings = (
        step.runwayId
          ? await getStepsByRunway(o, step.runwayId.toString())
          : await getStepsByMission(o, access.stepMissionId)
      )
        .filter((s) => s.dayIndex === d && s._id.toString() !== stepId)
        .sort((a, b) => a.order.localeCompare(b.order));
      const order =
        position === 'start'
          ? generateKeyBetween(null, siblings[0]?.order ?? null)
          : generateKeyBetween(siblings[siblings.length - 1]?.order ?? null, null);
      return clean(await reorderStep(o, stepId, d, order));
    },
  },
  {
    name: 'rollover_steps',
    title: 'Roll over steps',
    description: 'Moves the given unfinished steps of a mission to another day.',
    tier: 'write',
    input: z.object({ missionId: id, stepIds: z.array(id).min(1).max(100), toDay: dayIndex }),
    async run({ missionId, stepIds, toDay }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'editor');
      const runway = await getRunwayByMission(access.ownerId, missionId);
      const past = await checkDayNotInPast(userId, access.ownerId, runway?._id.toString(), toDay);
      if (past) throw new ToolError(past);
      return await rolloverSteps(
        access.ownerId,
        missionId,
        stepIds.map((i: string) => ({ id: i, toDay }))
      );
    },
  },
  {
    name: 'start_day',
    title: 'Start day clock',
    description:
      'Starts the 24-hour commitment clock for a day of a runway. The runway must be started, and a day cannot be started before its own date.',
    tier: 'write',
    input: z.object({ runwayId: id, dayIndex }),
    async run({ runwayId, dayIndex: d }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const blocked = await checkDayStartable(userId, access.ownerId, runwayId, d);
      if (blocked) throw new ToolError(blocked);
      const r = await startDay(access.ownerId, runwayId, d);
      if (!r) throw new ToolError('Runway not found');
      return { success: true };
    },
  },
  {
    name: 'get_calendar',
    title: 'Get runway calendar',
    description:
      'Calendar of a runway: status (unscheduled, upcoming, running, ended), start and end dates, working weekdays, skipped (rest) dates, today, and every day with its date and whether it is locked (past or underway).',
    tier: 'read',
    input: z.object({ runwayId: id }),
    async run({ runwayId }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'viewer');
      const ctx = await getScheduleContext(userId);
      const cal = await getRunwayCalendar(access.ownerId, runwayId, ctx);
      if (!cal) throw new ToolError('Runway not found');
      return cal;
    },
  },
  {
    name: 'start_runway',
    title: 'Start runway',
    description:
      'Starts an UNSCHEDULED runway: Day 1 becomes today (or startOn, which cannot be in the past) and every other date and the end date are computed from the working days. Use dryRun to preview.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      startOn: scheduleInput.startOn,
      dryRun: z.boolean().optional(),
    }),
    async run({ runwayId, startOn, dryRun }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const ctx = await getScheduleContext(userId);
      return scheduleResult(await startRunway(access.ownerId, runwayId, ctx, startOn, dryRun));
    },
  },
  {
    name: 'shift_runway',
    title: 'Shift runway',
    description:
      'Moves the WHOLE runway to a new start date (not in the past). Only allowed while no day is past or underway; otherwise use postpone_from_day. Use dryRun to preview.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      startOn: ymdString,
      dryRun: z.boolean().optional(),
    }),
    async run({ runwayId, startOn, dryRun }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const ctx = await getScheduleContext(userId);
      return scheduleResult(await shiftRunway(access.ownerId, runwayId, ctx, startOn, dryRun));
    },
  },
  {
    name: 'postpone_from_day',
    title: 'Postpone from a day',
    description:
      'Pushes a day (0-based) and every later day forward by N working days, leaving a gap of rest days. Tasks stay on the same day numbers; only dates move. Days already past or underway cannot be postponed. Use dryRun to preview.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      fromDay: dayIndex,
      days: z.number().int().min(1).max(30),
      dryRun: z.boolean().optional(),
    }),
    async run({ runwayId, fromDay, days, dryRun }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const ctx = await getScheduleContext(userId);
      return scheduleResult(
        await postponeRunway(access.ownerId, runwayId, ctx, fromDay, days, dryRun)
      );
    },
  },
  {
    name: 'set_working_days',
    title: 'Set working days',
    description:
      'Sets which weekdays this runway works (0=Sunday..6=Saturday). Dates of days already past or underway must not change. Use dryRun to preview.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      dryRun: z.boolean().optional(),
    }),
    async run({ runwayId, weekdays, dryRun }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const ctx = await getScheduleContext(userId);
      return scheduleResult(
        await setRunwayWorkingDays(access.ownerId, runwayId, ctx, weekdays, dryRun)
      );
    },
  },
  {
    name: 'skip_dates',
    title: 'Skip or restore dates',
    description:
      'Marks calendar dates as rest days (add) or makes them working days again (remove). Later days move accordingly; steps stay on their day numbers. Use dryRun to preview.',
    tier: 'write',
    input: z.object({
      runwayId: id,
      add: z.array(ymdString).max(60).default([]),
      remove: z.array(ymdString).max(60).default([]),
      dryRun: z.boolean().optional(),
    }),
    async run({ runwayId, add, remove, dryRun }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const ctx = await getScheduleContext(userId);
      return scheduleResult(
        await skipRunwayDates(access.ownerId, runwayId, ctx, add, remove, dryRun)
      );
    },
  },
  {
    name: 'update_settings',
    title: 'Update settings',
    description:
      'Changes your preferences: default working weekdays (0=Sunday..6=Saturday), hours per day, timezone, week start, hours per weekday, theme, accent color and density. Strict mode (no past dates), API keys and account data can only be changed in the app.',
    tier: 'write',
    input: z.object({
      workingWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
      workHoursPerDay: z.number().int().min(1).max(24).optional(),
      timezone: z.string().min(1).max(64).optional(),
      weekStart: z.union([z.literal(0), z.literal(1), z.literal(6)]).optional(),
      capacityByWeekday: z.record(z.number().min(0).max(24)).optional(),
      theme: z.enum(['dark', 'light', 'system']).optional(),
      accent: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .optional(),
      density: z.enum(['compact', 'comfortable']).optional(),
    }),
    async run(changes, { userId }) {
      if (changes.timezone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: changes.timezone });
        } catch {
          throw new ToolError('Unknown timezone. Use an IANA name such as Asia/Colombo.');
        }
      }
      const updated = await updateUserSettings(userId, changes);
      return {
        workingWeekdays: updated.workingWeekdays,
        workHoursPerDay: updated.workHoursPerDay,
        timezone: updated.timezone,
        weekStart: updated.weekStart,
        capacityByWeekday: updated.capacityByWeekday,
        theme: updated.theme,
        accent: updated.accent,
        density: updated.density,
        strictSchedule: updated.strictSchedule,
      };
    },
  },
  {
    name: 'mark_day_failed',
    title: 'Mark day as missed',
    description:
      'Flags a day of a runway as missed (its 24-hour window passed with unfinished tasks). Use replan_preview afterwards to rebalance.',
    tier: 'write',
    input: z.object({ runwayId: id, dayIndex }),
    async run({ runwayId, dayIndex: d }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const r = await markDayFailed(access.ownerId, runwayId, d);
      if (!r) throw new ToolError('Runway not found');
      return { success: true };
    },
  },
  {
    name: 'get_step_time_logs',
    title: 'Get step time logs',
    description: 'Your recent time log sessions on a step (most recent first).',
    tier: 'read',
    input: z.object({ stepId: id }),
    async run({ stepId }, { userId }) {
      await requireStepAccess(userId, stepId, 'viewer');
      return clean(await getTimeLogsByStep(userId, stepId));
    },
  },
  {
    name: 'get_daily_brief',
    title: 'Get daily brief (AI)',
    description:
      "A short AI-written briefing of today's plan. Uses your daily AI quota (falls back to a plain summary).",
    tier: 'read',
    openWorld: true,
    input: z.object({}),
    async run(_a, { userId }) {
      const today = await getTodayDashboardData(userId);
      const brief = await generateDailyBriefWithGemini({
        userId,
        totalSteps: today.todaySteps.length,
        completedSteps: today.todaySteps.filter((s) => s.status === 'done').length,
        overdueSteps: 0,
        nextStepTitle: today.nextUpStep?.title,
      });
      return { brief };
    },
  },
  {
    name: 'switch_active_runway',
    title: 'Switch active runway',
    description: 'Makes another runway version the active one for a mission.',
    tier: 'write',
    input: z.object({ missionId: id, runwayId: id }),
    async run({ missionId, runwayId }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'editor');
      const r = await getRunwayById(access.ownerId, runwayId);
      if (!r || r.missionId.toString() !== missionId) throw new ToolError('Runway not found');
      await switchActiveRunway(access.ownerId, missionId, runwayId);
      return { success: true };
    },
  },
  {
    name: 'log_time',
    title: 'Log time on a step',
    description: 'Records minutes worked on a step (adds to its actual time).',
    tier: 'write',
    input: z.object({ stepId: id, minutes: z.number().int().min(1).max(1440) }),
    async run({ stepId, minutes }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      const log = await startTimeLog(userId, stepId, access.stepMissionId);
      await stopTimeLog(userId, log._id.toString(), minutes * 60, access.ownerId);
      return { success: true, minutes };
    },
  },
  {
    name: 'save_plan',
    title: 'Save plan',
    description:
      'Persists a plan (from generate_plan, parse_template or hand-written) as a new mission + runway, or as a new runway under missionId. The plan length is the duration; add startOn to schedule it, otherwise it is saved unscheduled and started later with start_runway.',
    tier: 'write',
    input: z.object({
      plan: planInput,
      missionId: id.optional(),
      color: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .optional(),
      runwayTitle: z.string().trim().max(120).optional(),
      ...scheduleInput,
    }),
    async run({ plan, ...opts }, { userId }) {
      return await persistPlan(userId, plan, opts);
    },
  },
  {
    name: 'apply_replan',
    title: 'Apply re-plan',
    description:
      'Saves a re-plan as a NEW runway version (the previous version is preserved and can be switched back to).',
    tier: 'write',
    input: z.object({ missionId: id, plan: planInput }),
    async run({ missionId, plan }, { userId }) {
      return await persistPlan(userId, plan, { missionId, replan: true });
    },
  },
  {
    name: 'deploy_template',
    title: 'Deploy template',
    description: 'Creates a new mission + runway from a saved template.',
    tier: 'write',
    input: z.object({ templateId: id }),
    async run({ templateId }, { userId }) {
      const t = await getTemplateById(userId, templateId);
      if (!t) throw new ToolError('Template not found');
      return await persistPlan(userId, planSchema.parse(t.structure), {});
    },
  },
  {
    name: 'save_mission_as_template',
    title: 'Save mission as template',
    description: 'Saves one of YOUR missions as a reusable template.',
    tier: 'write',
    input: z.object({ missionId: id, name: z.string().trim().min(1).max(120) }),
    async run({ missionId, name }, { userId }) {
      try {
        return clean(await saveMissionAsTemplate(userId, missionId, name));
      } catch {
        throw new ToolError('Mission not found');
      }
    },
  },

  // -------------------------------------------------------------- CRITICAL
  {
    name: 'delete_step',
    title: 'Delete step',
    description: 'Permanently deletes a step.',
    tier: 'critical',
    input: z.object({ stepId: id }),
    async preview({ stepId }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      const s = await getStepById(access.ownerId, stepId);
      return `Will permanently delete the step "${s?.title}" (Day ${(s?.dayIndex ?? 0) + 1}, ${s?.estimateMin}m, status ${s?.status}). This cannot be undone.`;
    },
    async run({ stepId }, { userId }) {
      const access = await requireStepAccess(userId, stepId, 'editor');
      await deleteStep(access.ownerId, stepId);
      return { success: true };
    },
  },
  {
    name: 'delete_runway',
    title: 'Delete runway',
    description: 'Permanently deletes a runway version and ALL of its steps.',
    tier: 'critical',
    input: z.object({ runwayId: id }),
    async preview({ runwayId }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      const [r, steps] = await Promise.all([
        getRunwayById(access.ownerId, runwayId),
        getStepsByRunway(access.ownerId, runwayId),
      ]);
      return `Will permanently delete runway "${r?.title}" (v${r?.version}) and its ${steps.length} step(s). This cannot be undone.`;
    },
    async run({ runwayId }, { userId }) {
      const access = await requireRunwayAccess(userId, runwayId, 'editor');
      await deleteRunway(access.ownerId, runwayId);
      return { success: true };
    },
  },
  {
    name: 'archive_mission',
    title: 'Archive / restore mission',
    description: 'Archives a mission you own (or restores it with archived=false). Owner only.',
    tier: 'critical',
    input: z.object({ missionId: id, archived: z.boolean().default(true) }),
    async preview({ missionId, archived }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      const m = await getMissionById(userId, missionId);
      return `Will ${archived ? 'archive' : 'restore'} the mission "${m?.title}". Collaborators ${archived ? 'will no longer see it in lists' : 'will see it again'}.`;
    },
    async run({ missionId, archived }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      await archiveMission(userId, missionId, archived);
      return { success: true };
    },
  },
  {
    name: 'add_member',
    title: 'Share mission',
    description: 'Gives an existing Lockin user viewer or editor access to a mission you own.',
    tier: 'critical',
    input: z.object({
      missionId: id,
      email: z.string().trim().max(254).email(),
      role: z.enum(['viewer', 'editor']),
    }),
    async preview({ missionId, email, role }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      const m = await getMissionById(userId, missionId);
      return `Will share "${m?.title}" with ${email.toLowerCase()} as ${role === 'editor' ? 'EDITOR (can change everything except sharing/deleting)' : 'viewer (read-only)'}.`;
    },
    async run({ missionId, email, role }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      const limit = await checkRateLimit(`share:${userId}`, 20, 3600);
      if (!limit.success) throw new ToolError('Too many invitations. Try again later.');
      try {
        await addMember(userId, missionId, email.toLowerCase(), role, userId);
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : 'Could not share');
      }
      return { success: true };
    },
  },
  {
    name: 'update_member_role',
    title: 'Change member role',
    description: 'Changes a collaborator role (viewer/editor) on a mission you own.',
    tier: 'critical',
    input: z.object({
      missionId: id,
      memberUserId: z.string().min(1).max(64),
      role: z.enum(['viewer', 'editor']),
    }),
    async preview({ missionId, memberUserId, role }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      const m = (await listMembers(userId, missionId)).find((x) => x.userId === memberUserId);
      return `Will change ${m?.name ?? memberUserId} (${m?.email ?? 'unknown'}) from ${m?.role} to ${role}.`;
    },
    async run({ missionId, memberUserId, role }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      try {
        await updateMemberRole(userId, missionId, memberUserId, role, userId);
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : 'Could not update role');
      }
      return { success: true };
    },
  },
  {
    name: 'remove_member',
    title: 'Remove member',
    description: 'Revokes a collaborator access to a mission you own, effective immediately.',
    tier: 'critical',
    input: z.object({ missionId: id, memberUserId: z.string().min(1).max(64) }),
    async preview({ missionId, memberUserId }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      const m = (await listMembers(userId, missionId)).find((x) => x.userId === memberUserId);
      return `Will remove ${m?.name ?? memberUserId} (${m?.email ?? 'unknown'}) from the mission; they lose access immediately.`;
    },
    async run({ missionId, memberUserId }, { userId }) {
      await requireMissionAccess(userId, missionId, 'owner');
      try {
        await removeMember(userId, missionId, memberUserId, userId);
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : 'Could not remove member');
      }
      return { success: true };
    },
  },
  {
    name: 'transfer_ownership',
    title: 'Transfer mission ownership',
    description:
      'TRANSFERS OWNERSHIP of a mission you own to another existing Lockin user (by email). This IS how ownership is transferred: do not substitute add_member. They become the owner and you become an editor; you cannot undo it yourself. Needs two confirmations: the user types the exact mission title (confirmTitle), then approves the preview.',
    tier: 'critical',
    input: z.object({
      missionId: id,
      email: z.string().trim().max(254).email(),
      confirmTitle: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe(
          'The exact mission title, typed by the user to confirm. Ask the user to type it; never fill it in yourself.'
        ),
    }),
    async preview({ missionId, email, confirmTitle }, { userId }) {
      const mission = await requireTitleMatch(userId, missionId, confirmTitle);
      const target = await findTransferTarget(userId, email);
      return `Will transfer the mission "${mission.title}" with all its runways, steps and history to ${target.name} (${target.email}). They become the OWNER (can share, archive, delete and transfer it); you become an editor and can no longer manage sharing, archive or delete it. Only the new owner can give it back.`;
    },
    async run({ missionId, email, confirmTitle }, { userId }) {
      await requireTitleMatch(userId, missionId, confirmTitle);
      const limit = await checkRateLimit(`transfer:${userId}`, 5, 3600);
      if (!limit.success) throw new ToolError('Too many transfer attempts. Try again later.');
      const target = await transferOwnership(userId, missionId, email.toLowerCase());
      return {
        success: true,
        newOwner: { name: target.name, email: target.email },
        yourRole: 'editor',
      };
    },
  },
  {
    name: 'leave_mission',
    title: 'Leave a shared mission',
    description:
      'Removes YOUR OWN access to a mission someone shared with you. Owners cannot leave.',
    tier: 'critical',
    input: z.object({ missionId: id }),
    async preview({ missionId }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'viewer');
      if (access.role === 'owner') throw new ToolError('Owners cannot leave their own mission.');
      const m = await getMissionById(access.ownerId, missionId);
      return `Will remove your access to "${m?.title}". You will not see it again unless the owner shares it with you.`;
    },
    async run({ missionId }, { userId }) {
      const access = await requireMissionAccess(userId, missionId, 'viewer');
      if (access.role === 'owner') throw new ToolError('Owners cannot leave their own mission.');
      await leaveMission(userId, missionId);
      return { success: true };
    },
  },
];
