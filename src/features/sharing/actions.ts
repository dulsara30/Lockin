'use server';

import { revalidatePath } from 'next/cache';
import { auth } from '@/lib/auth';
import { checkRateLimit } from '@/lib/ratelimit';
import { requireMissionAccess, AccessError } from '@/server/dal/access';
import { getMissionById } from '@/server/dal/missions';
import { transferOwnership } from '@/server/dal/transfer';
import {
  addMember,
  leaveMission,
  listMembers,
  removeMember,
  updateMemberRole,
} from '@/server/dal/members';
import {
  addMemberSchema,
  removeMemberSchema,
  updateMemberRoleSchema,
  transferOwnershipSchema,
  AddMemberInput,
} from './schemas';

async function getRequiredUserId(): Promise<string> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) throw new Error('Unauthorized');
  return userId;
}

/** Only expose messages we deliberately wrote; hide anything unexpected. */
function toError(error: unknown) {
  const known =
    error instanceof AccessError ||
    (error instanceof Error && error.name === 'ToolError') ||
    (error instanceof Error &&
      /^(No Lockin account|You already own|A mission can be shared|That person already|Member not found|Mission not found|Unauthorized)/.test(
        error.message
      ));
  return {
    success: false as const,
    error: known && error instanceof Error ? error.message : 'Something went wrong',
  };
}

function refresh(missionId: string) {
  revalidatePath('/missions');
  revalidatePath(`/missions/${missionId}`);
  revalidatePath('/runway');
}

export async function actionListMembers(missionId: string) {
  try {
    const userId = await getRequiredUserId();
    const access = await requireMissionAccess(userId, missionId, 'viewer');
    const members = await listMembers(access.ownerId, missionId);
    return { success: true as const, data: members, role: access.role };
  } catch (error) {
    return toError(error);
  }
}

export async function actionAddMember(raw: AddMemberInput) {
  try {
    const userId = await getRequiredUserId();
    const parsed = addMemberSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false as const, error: parsed.error.issues[0]?.message || 'Invalid input' };
    }
    const { missionId, email, role } = parsed.data;

    // Only the owner can share; throttle to blunt account enumeration and spam
    await requireMissionAccess(userId, missionId, 'owner');
    const limit = await checkRateLimit(`share:${userId}`, 20, 3600);
    if (!limit.success) {
      return { success: false as const, error: 'Too many invitations. Try again later.' };
    }

    await addMember(userId, missionId, email, role, userId);
    refresh(missionId);
    return { success: true as const };
  } catch (error) {
    return toError(error);
  }
}

export async function actionUpdateMemberRole(raw: unknown) {
  try {
    const userId = await getRequiredUserId();
    const parsed = updateMemberRoleSchema.safeParse(raw);
    if (!parsed.success) return { success: false as const, error: 'Invalid input' };
    const { missionId, memberUserId, role } = parsed.data;

    await requireMissionAccess(userId, missionId, 'owner');
    await updateMemberRole(userId, missionId, memberUserId, role, userId);
    refresh(missionId);
    return { success: true as const };
  } catch (error) {
    return toError(error);
  }
}

export async function actionRemoveMember(raw: unknown) {
  try {
    const userId = await getRequiredUserId();
    const parsed = removeMemberSchema.safeParse(raw);
    if (!parsed.success) return { success: false as const, error: 'Invalid input' };
    const { missionId, memberUserId } = parsed.data;

    await requireMissionAccess(userId, missionId, 'owner');
    await removeMember(userId, missionId, memberUserId, userId);
    refresh(missionId);
    return { success: true as const };
  } catch (error) {
    return toError(error);
  }
}

/** A collaborator removes their own access. Owners cannot leave (they delete or transfer). */
export async function actionLeaveMission(missionId: string) {
  try {
    const userId = await getRequiredUserId();
    const access = await requireMissionAccess(userId, missionId, 'viewer');
    if (access.role === 'owner') {
      return { success: false as const, error: 'Owners cannot leave their own mission.' };
    }
    await leaveMission(userId, missionId);
    refresh(missionId);
    return { success: true as const };
  } catch (error) {
    return toError(error);
  }
}

/**
 * Hands the mission to another existing Lockin user. The current owner becomes an editor.
 * Owner only; the title must be retyped to confirm.
 */
export async function actionTransferOwnership(raw: unknown) {
  try {
    const userId = await getRequiredUserId();
    const parsed = transferOwnershipSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false as const, error: parsed.error.issues[0]?.message || 'Invalid input' };
    }
    const { missionId, email, confirmTitle } = parsed.data;

    await requireMissionAccess(userId, missionId, 'owner');
    const mission = await getMissionById(userId, missionId);
    if (!mission) return { success: false as const, error: 'Mission not found' };
    if (confirmTitle !== mission.title) {
      return {
        success: false as const,
        error: 'The title you typed does not match this mission.',
      };
    }

    const limit = await checkRateLimit(`transfer:${userId}`, 5, 3600);
    if (!limit.success) {
      return { success: false as const, error: 'Too many transfer attempts. Try again later.' };
    }

    const target = await transferOwnership(userId, missionId, email);
    refresh(missionId);
    revalidatePath('/today');
    revalidatePath('/insights');
    return { success: true as const, newOwner: { name: target.name, email: target.email } };
  } catch (error) {
    return toError(error);
  }
}
