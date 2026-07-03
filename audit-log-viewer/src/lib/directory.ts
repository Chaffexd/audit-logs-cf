import type { PageAppSDK } from '@contentful/app-sdk';
import type { PlainClientAPI } from 'contentful-management';
import type { AuditEvent } from './events';

export interface Directory {
  users: Map<string, string>;
  spaces: Map<string, string>;
}

const PAGE = 100;

/**
 * Resolve actor ids → user names and space ids → space names via the CMA.
 * Both lookups are best-effort: a viewer without org-level permission just
 * keeps seeing raw ids.
 */
export async function fetchDirectory(sdk: PageAppSDK): Promise<Directory> {
  const users = new Map<string, string>();
  const spaces = new Map<string, string>();

  try {
    const space = await sdk.cma.space.get({});
    const organizationId = space.sys.organization.sys.id;
    if (organizationId) {
      // The app-sdk's PageAppSDK narrows `cma.user` to space-scoped methods
      // (getManyForSpace/getForSpace) only. getManyForOrganization is a real
      // contentful-management endpoint the token may still be entitled to
      // call — widen the type to reach it; runtime failures are caught below.
      const userClient = sdk.cma.user as unknown as PlainClientAPI['user'];
      for (let skip = 0; ; skip += PAGE) {
        const page = await userClient.getManyForOrganization({
          organizationId,
          query: { limit: PAGE, skip },
        });
        for (const u of page.items) {
          const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email;
          if (name) users.set(u.sys.id, name);
        }
        if (!Number.isFinite(page.total) || skip + PAGE >= page.total || skip >= 5000) break;
      }
    }
  } catch (err) {
    // no org-user permission — leave ids unresolved
    console.warn('[audit-log-viewer] user directory lookup failed:', err);
  }

  try {
    // Similarly, `cma.space` is narrowed to `get` only in the app-sdk types;
    // widen to reach `getMany` (org-scoped when no spaceId is given).
    const spaceClient = sdk.cma.space as unknown as PlainClientAPI['space'];
    const page = await spaceClient.getMany({ query: { limit: PAGE } });
    for (const s of page.items) spaces.set(s.sys.id, s.name);
  } catch (err) {
    console.warn('[audit-log-viewer] space directory lookup failed:', err);
  }

  return { users, spaces };
}

/** Overlay resolved names onto normalized events (pure). */
export function applyDirectory(events: AuditEvent[], dir: Directory): AuditEvent[] {
  if (dir.users.size === 0 && dir.spaces.size === 0) return events;
  return events.map((e) => ({
    ...e,
    actorName: (e.actorType === 'User' && dir.users.get(e.actorId)) || e.actorName,
    spaceName: dir.spaces.get(e.spaceId) || e.spaceName,
  }));
}
