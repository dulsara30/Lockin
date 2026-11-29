import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { User } from '@/server/models/User';
import { Mission } from '@/server/models/Mission';
import { Runway } from '@/server/models/Runway';
import { Step } from '@/server/models/Step';
import { Activity } from '@/server/models/Activity';
import { MissionMember } from '@/server/models/MissionMember';

export class TransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError'; // user-safe message (shown as is by the web actions and MCP)
  }
}

export interface TransferTarget {
  userId: string;
  name: string;
  email: string;
}

/** Looks up the registered Lockin user a mission may be transferred to (never the owner). */
export async function findTransferTarget(ownerId: string, email: string): Promise<TransferTarget> {
  if (!ownerId) throw new Error('Security Error: userId is required');
  await connectDB();
  const user = await User.findOne({ email: email.trim().toLowerCase() })
    .select('name email')
    .lean();
  if (!user) {
    throw new TransferError(
      'No Lockin account found for that email. Ownership can only be transferred to someone who already uses Lockin.'
    );
  }
  const userId = user._id.toString();
  if (userId === ownerId) throw new TransferError('You already own this mission.');
  return { userId, name: user.name || user.email.split('@')[0], email: user.email };
}

/**
 * Transfers a mission to another existing user, atomically.
 *
 * Everything under a mission lives in its owner's tenant (userId), so the transfer re-keys the
 * mission, its runways, steps and activity to the new owner. The previous owner becomes an
 * editor, the new owner's own membership grant is removed (owners have no grant), and the
 * other members stay members of the mission under the new owner.
 */
export async function transferOwnership(
  ownerId: string,
  missionId: string,
  newOwnerEmail: string
): Promise<TransferTarget> {
  if (!ownerId) throw new Error('Security Error: userId is required');
  if (!mongoose.isValidObjectId(missionId)) throw new TransferError('Mission not found');
  await connectDB();

  const target = await findTransferTarget(ownerId, newOwnerEmail);
  const previousOwner = await User.findOne({ _id: ownerId }).select('email').lean();
  if (!previousOwner) throw new TransferError('Mission not found');

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Re-verify ownership inside the transaction (guards against concurrent changes)
      const mission = await Mission.findOne({ _id: missionId, userId: ownerId }).session(session);
      if (!mission) throw new TransferError('Mission not found');

      await Mission.updateOne(
        { _id: missionId, userId: ownerId },
        { $set: { userId: target.userId } },
        { session }
      );
      await Runway.updateMany(
        { missionId, userId: ownerId },
        { $set: { userId: target.userId } },
        { session }
      );
      await Step.updateMany(
        { missionId, userId: ownerId },
        { $set: { userId: target.userId } },
        { session }
      );
      await Activity.updateMany(
        { missionId, userId: ownerId },
        { $set: { userId: target.userId } },
        { session }
      );

      // Membership: the new owner needs no grant; other members now belong to the new owner;
      // the previous owner stays on the mission as an editor.
      await MissionMember.deleteOne({ missionId, userId: target.userId }, { session });
      await MissionMember.updateMany(
        { missionId, ownerId },
        { $set: { ownerId: target.userId } },
        { session }
      );
      await MissionMember.create(
        [
          {
            missionId,
            ownerId: target.userId,
            userId: ownerId,
            email: previousOwner.email,
            role: 'editor',
            invitedBy: ownerId,
          },
        ],
        { session }
      );

      await Activity.create(
        [
          {
            userId: target.userId,
            type: 'ownership_transferred',
            missionId,
            metadata: { from: ownerId, to: target.userId, toEmail: target.email },
            at: new Date(),
          },
        ],
        { session }
      );
    });
  } finally {
    await session.endSession();
  }

  return target;
}
