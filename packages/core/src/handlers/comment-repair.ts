import { badRequest } from '../error.js';
import type { WalineComment, WalineContext } from '../types.js';
import { requireAdmin } from '../utils/auth.js';
import type { CoreRuntime } from '../utils/runtime.js';
import { positiveInt, requiredString } from '../utils/validation.js';

interface RepairInput {
  url: string;
  offset?: number | string;
  limit?: number | string;
}

// Repairs the legacy reply graph of a single page. Broken replies are
// quarantined in place (hidden as `waiting` with a `quarantine` reason)
// instead of being deleted, and rid conflicts are arbitrated in favor of the
// parent comment's current root. Every read and write is scoped to the given
// URL, so cleaning one page can never touch another page's discussion.
// Batches are offset based: callers resume an interrupted run by passing the
// returned `nextOffset` until `done` is true.
export const createCommentRepairHandler = ({ models }: CoreRuntime) => {
  const quarantine = async (comment: WalineComment, url: string, reason: string): Promise<void> => {
    if (comment.status === 'waiting' && comment.quarantine === reason) return;

    await models.Comment.update(
      { status: 'waiting', quarantine: reason },
      { objectId: comment.objectId, url },
    );
  };

  return async (input: RepairInput, ctx: WalineContext) => {
    requireAdmin(ctx);
    const url = requiredString(input.url, 'url');
    const limit = positiveInt(input.limit, 50, 500);
    let offset = 0;

    if (input.offset !== undefined) {
      const parsed = Number(input.offset);

      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        badRequest({ field: 'offset', rule: 'nonNegativeInteger' });
      }
      offset = parsed;
    }

    const batch = await models.Comment.select(
      { url },
      {
        order: [
          { field: 'insertedAt', direction: 'asc' },
          { field: 'objectId', direction: 'asc' },
        ],
        limit,
        offset,
      },
    );
    const repaired: { objectId: WalineComment['objectId']; rid: string | number }[] = [];
    const quarantined: { objectId: WalineComment['objectId']; reason: string }[] = [];

    const classify = async (
      comment: WalineComment,
    ): Promise<{ reason?: string; rootId?: string | number }> => {
      if (comment.pid === undefined) return { reason: 'parent-missing' };

      const [parent] = await models.Comment.select({ objectId: comment.pid });

      if (!parent) return { reason: 'parent-missing' };
      if (parent.url !== url) return { reason: 'cross-page-parent' };

      const rootId = parent.rid ?? parent.objectId;

      if (String(rootId) === String(parent.objectId)) return { rootId };

      const [root] = await models.Comment.select({ objectId: rootId });

      if (!root) return { reason: 'root-missing' };
      if (root.url !== url) return { reason: 'cross-page-root' };

      return { rootId };
    };

    for (const comment of batch) {
      if (comment.pid === undefined && comment.rid === undefined) continue;

      const { reason, rootId } = await classify(comment);

      if (reason) {
        await quarantine(comment, url, reason);
        quarantined.push({ objectId: comment.objectId, reason });
        continue;
      }

      if (rootId !== undefined && String(comment.rid) !== String(rootId)) {
        await models.Comment.update({ rid: rootId }, { objectId: comment.objectId, url });
        repaired.push({ objectId: comment.objectId, rid: rootId });
      }
    }

    return {
      url,
      offset,
      limit,
      scanned: batch.length,
      done: batch.length < limit,
      nextOffset: offset + batch.length,
      repaired,
      quarantined,
    };
  };
};
