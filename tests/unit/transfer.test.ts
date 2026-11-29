import { describe, it, expect, vi, beforeEach } from 'vitest';

const OWNER = 'a'.repeat(24);
const NEW_OWNER = 'b'.repeat(24);
const MISSION = 'c'.repeat(24);

const h = vi.hoisted(() => {
  const calls: { model: string; op: string; args: unknown[] }[] = [];
  const rec =
    (model: string, op: string, result: unknown = { modifiedCount: 1 }) =>
    async (...args: unknown[]) => {
      calls.push({ model, op, args });
      return result;
    };
  const state = {
    users: {} as Record<string, { _id: string; email: string; name?: string }>,
    missionExists: true,
  };
  return { calls, rec, state };
});

vi.mock('@/lib/db', () => ({ connectDB: async () => undefined }));
vi.mock('mongoose', async (orig) => {
  const actual = await orig<typeof import('mongoose')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      startSession: async () => ({
        withTransaction: async (fn: () => Promise<void>) => fn(),
        endSession: async () => undefined,
      }),
    },
  };
});
vi.mock('@/server/models/User', () => ({
  User: {
    findOne: (q: { email?: string; _id?: string }) => ({
      select: () => ({
        lean: async () =>
          q.email
            ? (Object.values(h.state.users).find((u) => u.email === q.email) ?? null)
            : (h.state.users[q._id as string] ?? null),
      }),
    }),
  },
}));
vi.mock('@/server/models/Mission', () => ({
  Mission: {
    findOne: () => ({ session: async () => (h.state.missionExists ? { _id: MISSION } : null) }),
    updateOne: h.rec('Mission', 'updateOne'),
  },
}));
vi.mock('@/server/models/Runway', () => ({
  Runway: { updateMany: h.rec('Runway', 'updateMany') },
}));
vi.mock('@/server/models/Step', () => ({ Step: { updateMany: h.rec('Step', 'updateMany') } }));
vi.mock('@/server/models/Activity', () => ({
  Activity: { updateMany: h.rec('Activity', 'updateMany'), create: h.rec('Activity', 'create') },
}));
vi.mock('@/server/models/MissionMember', () => ({
  MissionMember: {
    deleteOne: h.rec('MissionMember', 'deleteOne'),
    updateMany: h.rec('MissionMember', 'updateMany'),
    create: h.rec('MissionMember', 'create'),
  },
}));

import { transferOwnership } from '@/server/dal/transfer';

beforeEach(() => {
  h.calls.length = 0;
  h.state.missionExists = true;
  h.state.users = {
    [OWNER]: { _id: OWNER, email: 'old@x.io', name: 'Old Owner' },
    [NEW_OWNER]: { _id: NEW_OWNER, email: 'new@x.io', name: 'New Owner' },
  };
});

const find = (model: string, op: string) => h.calls.find((c) => c.model === model && c.op === op);

describe('transferOwnership', () => {
  it('re-keys the mission tree to the new owner and makes the old owner an editor', async () => {
    const target = await transferOwnership(OWNER, MISSION, 'NEW@x.io');
    expect(target).toMatchObject({ userId: NEW_OWNER, email: 'new@x.io' });

    for (const model of ['Runway', 'Step', 'Activity']) {
      const c = find(model, 'updateMany')!;
      expect(c.args[0]).toMatchObject({ missionId: MISSION, userId: OWNER });
      expect(c.args[1]).toEqual({ $set: { userId: NEW_OWNER } });
    }
    expect(find('Mission', 'updateOne')!.args[1]).toEqual({ $set: { userId: NEW_OWNER } });

    // New owner's own grant removed; other members move under the new owner
    expect(find('MissionMember', 'deleteOne')!.args[0]).toEqual({
      missionId: MISSION,
      userId: NEW_OWNER,
    });
    expect(find('MissionMember', 'updateMany')!.args).toEqual([
      { missionId: MISSION, ownerId: OWNER },
      { $set: { ownerId: NEW_OWNER } },
      expect.anything(),
    ]);
    const created = (find('MissionMember', 'create')!.args[0] as Record<string, unknown>[])[0];
    expect(created).toMatchObject({
      missionId: MISSION,
      ownerId: NEW_OWNER,
      userId: OWNER,
      role: 'editor',
    });
    expect(find('Activity', 'create')).toBeTruthy();
  });

  it('only transfers to someone who already uses Lockin', async () => {
    await expect(transferOwnership(OWNER, MISSION, 'stranger@x.io')).rejects.toThrow(
      /already uses Lockin/
    );
    expect(h.calls).toHaveLength(0); // nothing was written
  });

  it('refuses to transfer to yourself', async () => {
    await expect(transferOwnership(OWNER, MISSION, 'old@x.io')).rejects.toThrow(
      /already own this mission/
    );
    expect(h.calls).toHaveLength(0);
  });

  it('fails without writing when the mission is not owned by the caller any more', async () => {
    h.state.missionExists = false;
    await expect(transferOwnership(OWNER, MISSION, 'new@x.io')).rejects.toThrow(/not found/);
    expect(h.calls.filter((c) => c.op !== 'create')).toHaveLength(0);
  });

  it('rejects malformed mission ids', async () => {
    await expect(transferOwnership(OWNER, 'nope', 'new@x.io')).rejects.toThrow(/not found/);
  });
});
