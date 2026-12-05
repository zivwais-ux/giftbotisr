import { recordEvent } from "./conversation-repository.js";
import type { Database } from "./database.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Link previews and crawlers fetch URLs without a person clicking; they are redirected but not counted. */
const NON_HUMAN_UA = /whatsapp|facebookexternalhit|facebookexternalua|facebot|bot\b|crawler|spider|preview|curl|wget/i;

export function isNonHumanUserAgent(userAgent: string | undefined): boolean {
  return !userAgent || NON_HUMAN_UA.test(userAgent);
}

interface ClickTarget {
  url: string;
  productId: string;
  storeId: string;
  sessionId: string;
  conversationId: string | null;
  userId: string | null;
}

export async function findClickTarget(db: Database, itemId: string): Promise<ClickTarget | undefined> {
  const { rows } = await db.query<{
    url: string;
    product_id: string;
    store_id: string;
    session_id: string;
    conversation_id: string | null;
    user_id: string | null;
  }>(
    `select coalesce(p.affiliate_url, p.product_url) as url, p.id as product_id, p.store_id,
            i.session_id, s.conversation_id, s.user_id
     from public.recommendation_items i
     join public.products p on p.id = i.product_id
     join public.recommendation_sessions s on s.id = i.session_id
     where i.id = $1`,
    [itemId],
  );
  const r = rows[0];
  if (!r) return undefined;
  return {
    url: r.url,
    productId: r.product_id,
    storeId: r.store_id,
    sessionId: r.session_id,
    conversationId: r.conversation_id,
    userId: r.user_id,
  };
}

/**
 * Resolves a tracking link to its destination and counts the click.
 * Returns undefined for an unknown id. A failure to record never blocks the redirect.
 */
export async function handleClick(
  db: Database,
  itemId: string,
  userAgent: string | undefined,
  now: Date = new Date(),
): Promise<string | undefined> {
  if (!UUID_RE.test(itemId)) return undefined;
  const target = await findClickTarget(db, itemId);
  if (!target) return undefined;
  if (!isNonHumanUserAgent(userAgent)) {
    try {
      await recordEvent(db, {
        type: "link_clicked",
        userId: target.userId ?? undefined,
        conversationId: target.conversationId ?? undefined,
        sessionId: target.sessionId,
        recommendationItemId: itemId,
        properties: { product_id: target.productId, store_id: target.storeId },
        occurredAt: now,
      });
    } catch {
      // The user still gets to the product.
    }
  }
  return target.url;
}

export interface ClickReportRow {
  store: string;
  product: string;
  shown: number;
  clicks: number;
}

/** Per product: how often it was shown and clicked since `since`. For reports to partner stores. */
export async function clickReport(db: Database, since: Date): Promise<ClickReportRow[]> {
  const { rows } = await db.query<{ store: string; product: string; shown: string; clicks: string }>(
    `select st.name as store, p.name as product,
            count(distinct i.id) as shown,
            count(e.id) as clicks
     from public.recommendation_items i
     join public.products p on p.id = i.product_id
     join public.stores st on st.id = p.store_id
     left join public.analytics_events e
       on e.recommendation_item_id = i.id and e.event_type = 'link_clicked' and e.occurred_at >= $1
     where i.created_at >= $1
     group by st.name, p.name
     order by clicks desc, shown desc`,
    [since],
  );
  return rows.map((r) => ({ store: r.store, product: r.product, shown: Number(r.shown), clicks: Number(r.clicks) }));
}
