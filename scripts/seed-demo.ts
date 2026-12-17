import postgres, {type Sql} from "postgres";
import {Config} from "@/config";
import {PasswordUtil} from "@shared/password";
import {addDays} from "@shared/dates";
import {CONFIDENCE_LEVELS, REPLY_TYPES, SENTIMENTS} from "@shared/audience";
import {encrypt} from "@shared/crypto";
import {estimateCostMicroUsd, PLAN_V1} from "@/modules/billing/plan-catalog";

const sql = postgres({
    host: Config.database.host,
    port: Config.database.port,
    user: Config.database.user,
    password: Config.database.password,
    database: Config.database.name,
    max: 1,
});

const DEMO_TENANT_ID = "00000000-0000-4000-8000-000000000001";
const DEMO_ACCOUNT_ID = "act_demo_funnellens";
const DEMO_USER_EMAIL = "demo@funnellens.test";
const DEMO_WA_SESSION_ID = "00000000-0000-4000-8000-000000000010";
const DEMO_WA_PHONE = "6281234567890";
/** Fixed billing organization of the demo workspace, so `deleteDemoRows` can find it without a lookup. */
const DEMO_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000003";
const DEMO_SUBSCRIPTION_ACTIVE_ID = "00000000-0000-4000-8000-000000000004";
const DEMO_SUBSCRIPTION_CANCELED_ID = "00000000-0000-4000-8000-000000000005";
const DEMO_BILLING_EMAIL = "billing@funnellens.test";

/**
 * Rows per insert statement. Big enough to amortise the round trip, small enough that a statement
 * never carries more than a few thousand bind parameters.
 */
const CHUNK_SIZE = 500;

export type SeedScale = "parity" | "bulk";

export interface SeedOptions {
    scale?: SeedScale;
}

export async function seedDemo(client = sql, options: SeedOptions = {}): Promise<void> {
    const scale = options.scale ?? "bulk";
    console.log(`[db:seed] Seeding "${scale}" demo dataset into tenant "${DEMO_TENANT_ID}" and account "${DEMO_ACCOUNT_ID}"...`);

    const {userId} = await ensureDemoWorkspace(client);
    await deleteDemoRows(client);
    await seedSourceEvidence(client, userId);

    if (scale === "bulk") {
        await seedBulkDataset(client, userId);
        return;
    }

    await seedParityDataset(client);
}

/** Inserts `rows` in `size`-sized statements, so no single statement grows with the dataset. */
async function insertChunked<T>(insert: (rows: T[]) => Promise<unknown>, rows: T[], size = CHUNK_SIZE): Promise<void> {
    for (let i = 0; i < rows.length; i += size) {
        await insert(rows.slice(i, i + size));
    }
}

/** Same batching, for statements that `returning` ids the caller needs. */
async function insertReturningChunked<T, R>(
    insert: (rows: T[]) => Promise<R[]>,
    rows: T[],
    size = CHUNK_SIZE
): Promise<R[]> {
    const returned: R[] = [];
    for (let i = 0; i < rows.length; i += size) {
        returned.push(...await insert(rows.slice(i, i + size)));
    }
    return returned;
}

/**
 * Sections 1-3 of the original seed: the tenant, the demo admin, and the ad account every other row
 * hangs off. Shared by both scales and idempotent, so re-running never duplicates them.
 */
async function ensureDemoWorkspace(client: Sql): Promise<{userId: string}> {
    // 1. Ensure demo tenant
    await client`
        insert into tenants (id, name, address)
        values (${DEMO_TENANT_ID}, 'FunnelLens Demo Workspace', 'Jakarta, Indonesia')
        on conflict (id) do nothing
    `;

    // 2. Ensure demo admin user
    const hash = await PasswordUtil.hash("demo123456");
    await client`
        insert into users (id, full_name, email, hash_password, role, verified_at, tenant_id)
        values (
            '00000000-0000-4000-8000-000000000002',
            'Demo Admin',
            ${DEMO_USER_EMAIL},
            ${hash},
            'ADMIN',
            now(),
            ${DEMO_TENANT_ID}
        )
        on conflict (email) do nothing
    `;

    // The admin may already exist under another id, so the Meta connection binds to whatever row
    // actually holds the demo email instead of the id we would have inserted.
    const [demoUser] = await client`
        select id from users where email = ${DEMO_USER_EMAIL} limit 1
    `;

    // 3. Ensure demo ad account
    await client`
        insert into ad_accounts (
            id, tenant_id, name, currency, currency_offset, timezone_name, is_selected, created_at, updated_at
        )
        values (
            ${DEMO_ACCOUNT_ID},
            ${DEMO_TENANT_ID},
            'Demo Ad Account',
            'IDR',
            100,
            'Asia/Jakarta',
            true,
            now(),
            now()
        )
        on conflict (id) do update set
            currency = 'IDR',
            currency_offset = 100,
            timezone_name = 'Asia/Jakarta',
            is_selected = true,
            tenant_id = ${DEMO_TENANT_ID}
    `;

    return {userId: demoUser.id};
}

/**
 * Removes every row either scale owns, children first. Order is forced by the schema: `deletion_audit`
 * and `export_audit` hold `NO ACTION` user references, `leads.wa_phone_id` has no cascade, and
 * `conversation_messages` points at ads and creatives. `plan_versions` is global and never deleted.
 */
async function deleteDemoRows(client: Sql): Promise<void> {
    await client`
        delete from insight_review_history where insight_review_id in (
            select id from insight_reviews where tenant_id = ${DEMO_TENANT_ID}
        )
    `;
    await client`delete from insight_reviews where tenant_id = ${DEMO_TENANT_ID}`;
    await client`
        delete from ad_insight_actions where insight_daily_id in (
            select id from ad_insights_daily where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`delete from ad_insights_breakdown_daily where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from ad_insights_daily where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`
        delete from conversation_messages where lead_id in (
            select id from leads where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`
        delete from lead_milestones where lead_id in (
            select id from leads where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`
        delete from lead_assessments where lead_id in (
            select id from leads where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`delete from leads where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from tracking_health_daily where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from pixel_sources where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from insight_alerts where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from explanations where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from ads where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from ad_sets where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from campaigns where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`
        delete from creative_tags where creative_id in (
            select id from ad_creatives where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`delete from ad_creatives where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from recorded_orders where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from purchase_reconciliation where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from deletion_audit where tenant_id = ${DEMO_TENANT_ID}`;
    await client`delete from export_audit where tenant_id = ${DEMO_TENANT_ID}`;
    await client`
        delete from insight_sync_staging where run_id in (
            select id from sync_runs where account_id = ${DEMO_ACCOUNT_ID}
        )
    `;
    await client`delete from sync_cursors where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from sync_runs where account_id = ${DEMO_ACCOUNT_ID}`;
    await client`delete from creative_analysis_versions where workspace_id = ${DEMO_TENANT_ID}`;
    await client`delete from cost_ledger where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`
        delete from reservation_allocations where reservation_id in (
            select id from quota_reservations where organization_id = ${DEMO_ORGANIZATION_ID}
        )
    `;
    await client`delete from quota_reservations where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`delete from usage_ledger where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`delete from quota_grants where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`delete from subscription_addons where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`delete from subscriptions where organization_id = ${DEMO_ORGANIZATION_ID}`;
    await client`delete from daily_refresh_state where workspace_id = ${DEMO_TENANT_ID}`;
    await client`delete from meta_connection where tenant_id = ${DEMO_TENANT_ID}`;
    await client`delete from wa_phone where tenant_id = ${DEMO_TENANT_ID}`;
    await client`delete from wa_session where tenant_id = ${DEMO_TENANT_ID}`;
    await client`
        delete from refresh_tokens where user_id in (
            select id from users where tenant_id = ${DEMO_TENANT_ID}
        )
    `;
    await client`
        delete from user_tokens where user_id in (
            select id from users where tenant_id = ${DEMO_TENANT_ID}
        )
    `;
    await client`
        delete from users where tenant_id = ${DEMO_TENANT_ID} and email <> ${DEMO_USER_EMAIL}
    `;
    // Dropping the organization unlinks the tenant, so billing auto-provisions again on the next
    // request exactly as it does on a fresh workspace.
    await client`delete from organizations where id = ${DEMO_ORGANIZATION_ID}`;
}

async function seedParityDataset(client: Sql): Promise<void> {
    // 5. Campaigns (3 campaigns: Prospecting (wa), Retargeting (wa), Website Checkout (web))
    const campProspecting = "camp_demo_prospecting";
    const campRetargeting = "camp_demo_retargeting";
    const campWeb = "camp_demo_web";

    await client`
        insert into campaigns (id, account_id, name, objective, status)
        values
            (${campProspecting}, ${DEMO_ACCOUNT_ID}, 'Prospecting', 'OUTCOME_LEADS', 'ACTIVE'),
            (${campRetargeting}, ${DEMO_ACCOUNT_ID}, 'Retargeting', 'OUTCOME_LEADS', 'ACTIVE'),
            (${campWeb}, ${DEMO_ACCOUNT_ID}, 'Website Checkout', 'OUTCOME_SALES', 'ACTIVE')
    `;

    // Ad sets
    const adsetProspecting = "adset_demo_prospecting";
    const adsetRetargeting = "adset_demo_retargeting";
    const adsetWeb = "adset_demo_web";

    await client`
        insert into ad_sets (id, account_id, campaign_id, name, status, objective_group)
        values
            (${adsetProspecting}, ${DEMO_ACCOUNT_ID}, ${campProspecting}, 'Prospecting AdSet', 'ACTIVE', 'wa'),
            (${adsetRetargeting}, ${DEMO_ACCOUNT_ID}, ${campRetargeting}, 'Retargeting AdSet', 'ACTIVE', 'wa'),
            (${adsetWeb}, ${DEMO_ACCOUNT_ID}, ${campWeb}, 'Website Checkout AdSet', 'ACTIVE', 'web')
    `;

    // 11 Creatives & 11 Ads (1-to-1)
    // 5 in Prospecting (cr_demo_01..05), 3 in Retargeting (cr_demo_06..08), 3 in Website (cr_demo_09..11)
    // cr_demo_01 is cr_price_c / fatigue creative with dropping CTR
    const creatives = [
        {id: "cr_demo_01", name: "cr_price_c", type: "VIDEO", len: 30, adset: adsetProspecting, camp: campProspecting},
        {id: "cr_demo_02", name: "cr_benefit_hook", type: "VIDEO", len: 15, adset: adsetProspecting, camp: campProspecting},
        {id: "cr_demo_03", name: "cr_social_proof", type: "IMAGE", len: null, adset: adsetProspecting, camp: campProspecting},
        {id: "cr_demo_04", name: "cr_ugc_review", type: "VIDEO", len: 45, adset: adsetProspecting, camp: campProspecting},
        {id: "cr_demo_05", name: "cr_promo_banner", type: "IMAGE", len: null, adset: adsetProspecting, camp: campProspecting},
        {id: "cr_demo_06", name: "cr_retarget_reminder", type: "IMAGE", len: null, adset: adsetRetargeting, camp: campRetargeting},
        {id: "cr_demo_07", name: "cr_retarget_discount", type: "IMAGE", len: null, adset: adsetRetargeting, camp: campRetargeting},
        {id: "cr_demo_08", name: "cr_retarget_testimonial", type: "VIDEO", len: 20, adset: adsetRetargeting, camp: campRetargeting},
        {id: "cr_demo_09", name: "cr_web_catalog", type: "IMAGE", len: null, adset: adsetWeb, camp: campWeb},
        {id: "cr_demo_10", name: "cr_web_showcase", type: "VIDEO", len: 25, adset: adsetWeb, camp: campWeb},
        {id: "cr_demo_11", name: "cr_web_offer", type: "IMAGE", len: null, adset: adsetWeb, camp: campWeb},
    ];

    for (const cr of creatives) {
        await client`
            insert into ad_creatives (id, account_id, name, object_type, video_length_seconds)
            values (${cr.id}, ${DEMO_ACCOUNT_ID}, ${cr.name}, ${cr.type}, ${cr.len})
        `;
        const adId = `ad_${cr.id}`;
        await client`
            insert into ads (id, account_id, campaign_id, adset_id, creative_id, name, status)
            values (${adId}, ${DEMO_ACCOUNT_ID}, ${cr.camp}, ${cr.adset}, ${cr.id}, ${'Ad ' + cr.name}, 'ACTIVE')
        `;
    }

    // 6. 63 days ad_insights_daily (ending 2026-11-25)
    // 63 days: from 2026-09-24 to 2026-11-25.
    // 11 ads * 63 days = 693 rows.
    const dates: string[] = [];
    for (let i = 62; i >= 0; i--) {
        dates.push(addDays("2026-11-25", -i));
    }

    // Build batch insertions
    interface DailyInsightRow {
        adId: string;
        campId: string;
        adsetId: string;
        date: string;
        spendMinor: number;
        impressions: number;
        clicks: number;
        inlineLinkClicks: number;
        ctr: number;
        reach: number;
        frequency: number;
        actions: {action_type: string; count: number; value_minor?: number}[];
    }

    const dailyRows: DailyInsightRow[] = [];

    dates.forEach((date, dayIdx) => {
        creatives.forEach((cr) => {
            const adId = `ad_${cr.id}`;
            const isWa = cr.camp === campProspecting || cr.camp === campRetargeting;
            
            let impressions = 1000;
            let clicks = 50;
            let inlineLinkClicks = 40;
            let spendMinor = 50000;
            let reach = 800;

            if (cr.id === "cr_demo_01") {
                // cr_price_c: decaying CTR from ~0.06 down to ~0.02
                // dayIdx 0 -> 60 clicks, dayIdx 62 -> 15 clicks
                clicks = Math.max(15, Math.round(60 - (dayIdx * 45) / 62));
                inlineLinkClicks = Math.round(clicks * 0.8);
            }

            const ctr = clicks / impressions;
            const frequency = impressions / reach;

            const actions: {action_type: string; count: number; value_minor?: number}[] = [];
            if (isWa) {
                // ~2 conversations per ad per day
                actions.push({
                    action_type: "onsite_conversion.messaging_conversation_started_7d",
                    count: 2,
                });
            } else {
                // Web campaign
                actions.push(
                    {action_type: "landing_page_view", count: 30},
                    {action_type: "view_content", count: 25},
                    {action_type: "add_to_cart", count: 10},
                    {action_type: "purchase", count: 3, value_minor: 300000}
                );
            }

            dailyRows.push({
                adId,
                campId: cr.camp,
                adsetId: cr.adset,
                date,
                spendMinor,
                impressions,
                clicks,
                inlineLinkClicks,
                ctr,
                reach,
                frequency,
                actions,
            });
        });
    });

    // Insert ad_insights_daily in chunks
    for (let i = 0; i < dailyRows.length; i += CHUNK_SIZE) {
        const slice = dailyRows.slice(i, i + CHUNK_SIZE);
        const inserted = await client`
            insert into ad_insights_daily ${client(
                slice.map((r) => ({
                    account_id: DEMO_ACCOUNT_ID,
                    level: "ad",
                    entity_id: r.adId,
                    campaign_id: r.campId,
                    adset_id: r.adsetId,
                    ad_id: r.adId,
                    date: r.date,
                    attribution_window: "7d_click",
                    currency: "IDR",
                    currency_offset: 100,
                    spend_minor: r.spendMinor,
                    impressions: r.impressions,
                    reach: r.reach,
                    frequency: r.frequency,
                    clicks: r.clicks,
                    inline_link_clicks: r.inlineLinkClicks,
                    ctr: r.ctr,
                }))
            )}
            returning id, ad_id, date
        `;

        // Map inserted id with actions
        const actionRows: {insight_daily_id: number; action_type: string; count: number; value_minor?: number}[] = [];
        inserted.forEach((ins) => {
            const insDateStr = ins.date instanceof Date ? ins.date.toISOString().slice(0, 10) : String(ins.date).slice(0, 10);
            const original = slice.find((r) => r.adId === ins.ad_id && r.date === insDateStr);
            if (original) {
                original.actions.forEach((act) => {
                    actionRows.push({
                        insight_daily_id: Number(ins.id),
                        action_type: act.action_type,
                        count: act.count,
                        value_minor: act.value_minor,
                    });
                });
            }
        });

        if (actionRows.length > 0) {
            await client`
                insert into ad_insight_actions ${client(
                    actionRows.map((a) => ({
                        insight_daily_id: a.insight_daily_id,
                        action_type: a.action_type,
                        count: a.count,
                        value_minor: a.value_minor ?? null,
                    }))
                )}
            `;
        }
    }

    // 7. 8 Leads in leads: 3 HOT, 3 WARM, 2 COLD
    // 4 leads with first_replied_at, 4 without (first_replied_at null).
    // The 4 leads with reply should produce median reply interval of exactly 24 minutes (1440 seconds).
    // Delays: 18 min (1080s), 22 min (1320s), 26 min (1560s), 30 min (1800s).
    // Median of [1080, 1320, 1560, 1800] in Postgres percentile_cont(0.5) is (1320 + 1560)/2 = 1440 seconds!
    const replyDelaysSeconds = [1080, 1320, 1560, 1800]; // 4 leads with reply

    const leadsData = [
        // 3 HOT
        {name: "Lead Demo 1 (Hot)", temp: "HOT", stage: "QUALIFIED", hasReply: true, delay: replyDelaysSeconds[0]},
        {name: "Lead Demo 2 (Hot)", temp: "HOT", stage: "CLOSING", hasReply: true, delay: replyDelaysSeconds[1]},
        {name: "Lead Demo 3 (Hot)", temp: "HOT", stage: "CHAT_STARTED", hasReply: false, delay: 0},
        // 3 WARM
        {name: "Lead Demo 4 (Warm)", temp: "WARM", stage: "REPLIED", hasReply: true, delay: replyDelaysSeconds[2]},
        {name: "Lead Demo 5 (Warm)", temp: "WARM", stage: "REPLIED", hasReply: true, delay: replyDelaysSeconds[3]},
        {name: "Lead Demo 6 (Warm)", temp: "WARM", stage: "CHAT_STARTED", hasReply: false, delay: 0},
        // 2 COLD
        {name: "Lead Demo 7 (Cold)", temp: "COLD", stage: "CHAT_STARTED", hasReply: false, delay: 0},
        {name: "Lead Demo 8 (Cold)", temp: "COLD", stage: "CHAT_STARTED", hasReply: false, delay: 0},
    ];

    const insertedLeads: {id: number; temp: string; name: string; hasReply: boolean; delay: number; seenAt: Date; repliedAt: Date | null}[] = [];

    for (let i = 0; i < leadsData.length; i++) {
        const item = leadsData[i];
        const seenAt = new Date("2026-11-20T10:00:00.000Z");
        seenAt.setHours(seenAt.getHours() + i);
        const repliedAt = item.hasReply ? new Date(seenAt.getTime() + item.delay * 1000) : null;
        const phone = `62812000000${i + 1}`;
        const phoneMasked = `62812****00${i + 1}`;
        const adId = `ad_${creatives[i % 5].id}`;
        const crId = creatives[i % 5].id;

        const [lead] = await client`
            insert into leads (
                account_id, external_id, name, phone_masked, campaign_id, adset_id, ad_id, creative_id,
                temperature, stage, first_seen_at, first_replied_at, qualified_at, created_at, updated_at
            )
            values (
                ${DEMO_ACCOUNT_ID},
                ${'ext_lead_' + (i + 1)},
                ${item.name},
                ${phoneMasked},
                ${campProspecting},
                ${adsetProspecting},
                ${adId},
                ${crId},
                ${item.temp},
                ${item.stage},
                ${seenAt},
                ${repliedAt},
                ${item.stage === "QUALIFIED" || item.stage === "CLOSING" ? seenAt : null},
                ${seenAt},
                now()
            )
            returning id
        `;

        insertedLeads.push({
            id: lead.id,
            temp: item.temp,
            name: item.name,
            hasReply: item.hasReply,
            delay: item.delay,
            seenAt,
            repliedAt,
        });
    }

    // 8. Lead Assessments (1 per lead, applied = true, rule_version = 'seed-v1') & Milestones for WARM/HOT
    for (const lead of insertedLeads) {
        await client`
            insert into lead_assessments (
                lead_id, level, confidence, reason, event_at, applied, rule_version, created_at
            )
            values (
                ${lead.id},
                ${lead.temp},
                'tinggi',
                'Seed assessment rule match',
                ${lead.seenAt},
                true,
                'seed-v1',
                ${lead.seenAt}
            )
        `;

        if (lead.temp === "WARM") {
            await client`
                insert into lead_milestones (lead_id, level, first_at)
                values (${lead.id}, 'WARM', ${lead.seenAt})
            `;
        } else if (lead.temp === "HOT") {
            await client`
                insert into lead_milestones (lead_id, level, first_at)
                values
                    (${lead.id}, 'WARM', ${lead.seenAt}),
                    (${lead.id}, 'HOT', ${lead.seenAt})
            `;
        }
    }

    // 9. Conversation messages (INBOUND + OUTBOUND pairs per lead)
    // Must cover all 7 REPLY_TYPES:
    // "Komitmen", "Tanya lanjut", "Keberatan", "Menunda", "Menolak", "Pengakuan netral", "Di luar topik"
    // And for timed responses, the response_seconds for the first measured response should match lead delay (median 1440s).
    for (let i = 0; i < insertedLeads.length; i++) {
        const lead = insertedLeads[i];
        const replyType = REPLY_TYPES[i % REPLY_TYPES.length];
        const wamidIn = `wamid_in_demo_${lead.id}`;
        const wamidOut = `wamid_out_demo_${lead.id}`;

        const inboundTime = lead.seenAt;
        const outboundTime = lead.repliedAt ?? new Date(lead.seenAt.getTime() + 3600 * 1000);
        const respSec = lead.hasReply ? lead.delay : null;

        await client`
            insert into conversation_messages (
                lead_id, wamid, direction, sender_role, body, sent_at,
                replied_at, pair_method, response_seconds, response_type, sentiment
            )
            values (
                ${lead.id},
                ${wamidIn},
                'INBOUND',
                'LEAD',
                ${'Halo ' + replyType},
                ${inboundTime},
                ${lead.hasReply ? outboundTime : null},
                ${lead.hasReply ? 'reply' : null},
                ${respSec},
                ${replyType},
                'positif'
            )
        `;

        if (lead.hasReply) {
            await client`
                insert into conversation_messages (
                    lead_id, wamid, context_wamid, direction, sender_role, body, sent_at
                )
                values (
                    ${lead.id},
                    ${wamidOut},
                    ${wamidIn},
                    'OUTBOUND',
                    'CS',
                    'Halo, ada yang bisa kami bantu?',
                    ${outboundTime}
                )
            `;
        }
    }

    // 10. Breakdown daily: 14 last days for 3 combinations of publisher_platform / platform_position / impression_device
    // Combinations:
    // 1: facebook / feed / all
    // 2: instagram / feed / all
    // 3: instagram / story / all
    const last14Days = dates.slice(-14);
    const breakdownCombos = [
        {platform: "facebook", pos: "feed", dev: "all", hash: "fb_feed_all"},
        {platform: "instagram", pos: "feed", dev: "all", hash: "ig_feed_all"},
        {platform: "instagram", pos: "story", dev: "all", hash: "ig_story_all"},
    ];

    const breakdownRows: any[] = [];
    last14Days.forEach((date) => {
        creatives.slice(0, 5).forEach((cr) => {
            const adId = `ad_${cr.id}`;
            breakdownCombos.forEach((combo) => {
                breakdownRows.push({
                    account_id: DEMO_ACCOUNT_ID,
                    level: "ad",
                    entity_id: adId,
                    campaign_id: cr.camp,
                    adset_id: cr.adset,
                    ad_id: adId,
                    date,
                    attribution_window: "7d_click",
                    publisher_platform: combo.platform,
                    platform_position: combo.pos,
                    impression_device: combo.dev,
                    breakdown_hash: combo.hash,
                    spend_minor: 10000,
                    impressions: 200,
                    clicks: 10,
                    inline_link_clicks: 8,
                });
            });
        });
    });

    for (let i = 0; i < breakdownRows.length; i += CHUNK_SIZE) {
        await client`
            insert into ad_insights_breakdown_daily ${client(breakdownRows.slice(i, i + CHUNK_SIZE))}
        `;
    }

    // 11. Pixel source + tracking_health_daily (4 events on 2026-11-25)
    await client`
        insert into pixel_sources (id, account_id, pixel_id, name, capi_configured, emq_avg, last_synced_at)
        values (
            'pix_demo_source',
            ${DEMO_ACCOUNT_ID},
            '123456789012345',
            'Demo Website Pixel',
            true,
            8.50,
            '2026-11-25T12:00:00.000Z'
        )
    `;

    const trackingEvents = ["PageView", "ViewContent", "AddToCart", "Purchase"];
    for (const eventName of trackingEvents) {
        await client`
            insert into tracking_health_daily (
                account_id, date, event_name, browser_count, server_count, dedup_rate, match_quality, status
            )
            values (
                ${DEMO_ACCOUNT_ID},
                '2026-11-25',
                ${eventName},
                100,
                98,
                0.98,
                8.50,
                'NORMAL'
            )
        `;
    }

    // 12. Insight Alerts: 5 rows (3 ACTIVE - one CRITICAL, 1 DONE, 1 SNOOZED)
    await client`
        insert into insight_alerts (
            account_id, rule_key, level, title, entity_type, entity_id, status, confidence, detected_at, updated_at
        )
        values
            (
                ${DEMO_ACCOUNT_ID},
                'critical_drop_conversion',
                'CRITICAL',
                'Konversi Mengalami Penurunan Signifikan',
                'account',
                '',
                'ACTIVE',
                'tinggi',
                now(),
                now()
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'creative_fatigue',
                'WARNING',
                'Kreatif cr_price_c Terindikasi Fatigue',
                'ad',
                'ad_cr_demo_01',
                'ACTIVE',
                'sedang',
                now(),
                now()
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'tracking_emq',
                'WARNING',
                'EMQ Pixel Perlu Perhatian',
                'account',
                '',
                'ACTIVE',
                'sedang',
                now(),
                now()
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'resolved_warning',
                'WARNING',
                'Peringatan Telah Diselesaikan',
                'account',
                '',
                'DONE',
                'sedang',
                now(),
                now()
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'snoozed_alert',
                'INFO',
                'Alert Ditunda Sementara',
                'account',
                '',
                'SNOOZED',
                'rendah',
                now(),
                now()
            )
    `;

    // Mark resolved_at for DONE and snoozed_until for SNOOZED
    await client`
        update insight_alerts
        set resolved_at = now()
        where account_id = ${DEMO_ACCOUNT_ID} and status = 'DONE'
    `;
    await client`
        update insight_alerts
        set snoozed_until = now() + interval '24 hours'
        where account_id = ${DEMO_ACCOUNT_ID} and status = 'SNOOZED'
    `;

    console.log("[db:seed] ✓ Dataset parity demo berhasil dibuat.");
}

/**
 * Section 13 of the original seed: the sync runs, Meta connection, WhatsApp session and phone that
 * make both sources report "connected". Shared by both scales, so it runs before the dataset.
 */
async function seedSourceEvidence(client: Sql, userId: string): Promise<void> {
    // 13. Source evidence: sync runs, Meta connection, WhatsApp session + phone.
    // `/api/sources` reports "connected" only from a stored credential plus completed evidence, so the
    // demo workspace needs both halves of each pair. Timestamps are relative to `now()` to keep the
    // workspace looking alive whenever the seed is re-run; the failed run predates the last success, so
    // it stays history instead of surfacing as a current error.
    await client`
        insert into sync_runs (
            account_id, resource, started_at, finished_at, status, rows_upserted, rows_skipped,
            range_since, range_until, error
        )
        values
            (
                ${DEMO_ACCOUNT_ID},
                'master',
                now() - interval '2 hours',
                now() - interval '110 minutes',
                'SUCCESS',
                28,
                0,
                null,
                null,
                null
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'insights',
                now() - interval '1 hour',
                now() - interval '50 minutes',
                'SUCCESS',
                693,
                0,
                '2026-09-24',
                '2026-11-25',
                null
            ),
            (
                ${DEMO_ACCOUNT_ID},
                'insights',
                now() - interval '2 days',
                now() - interval '2 days' + interval '4 minutes',
                'FAILED',
                null,
                null,
                '2026-09-24',
                '2026-11-25',
                'Meta Graph API rate limit (code 17)'
            )
    `;

    // Mirrors what `AdAccountRepository.recordSyncOutcome` writes after a run.
    await client`
        update ad_accounts
        set last_sync_at = now() - interval '50 minutes', last_sync_error = null
        where id = ${DEMO_ACCOUNT_ID}
    `;

    // The token is stored exactly like the OAuth callback stores it: AES-256-GCM ciphertext, so every
    // read through `MetaConnectionRepository` decrypts to the placeholder below.
    await client`
        insert into meta_connection (
            user_id, tenant_id, meta_user_id, meta_user_name, access_token, refresh_token,
            token_refreshed_at, scopes, expires_at
        )
        values (
            ${userId},
            ${DEMO_TENANT_ID},
            'demo_meta_user_1001',
            'Demo Meta User',
            ${encrypt("demo-meta-access-token")},
            null,
            now(),
            ${["ads_read", "ads_management", "business_management", "read_insights"]},
            now() + interval '60 days'
        )
    `;

    await client`
        insert into wa_session (id, tenant_id, name, phone_number, phone_name, status)
        values (
            ${DEMO_WA_SESSION_ID},
            ${DEMO_TENANT_ID},
            'Demo WhatsApp Session',
            ${DEMO_WA_PHONE},
            'FunnelLens Demo',
            'ready'
        )
    `;

    await client`
        insert into wa_phone (tenant_id, account_id, session_id, channel, phone, phone_name)
        values (
            ${DEMO_TENANT_ID},
            ${DEMO_ACCOUNT_ID},
            ${DEMO_WA_SESSION_ID},
            'OPENWA',
            ${DEMO_WA_PHONE},
            'FunnelLens Demo'
        )
    `;

    console.log("[db:seed] ✓ Dataset parity demo berhasil dibuat.");
}

const BULK = {
    campaignsPerGroup: 8,
    adSetsPerCampaign: 2,
    creativesPerCampaign: 20,
    insightDays: 730,
    breakdownDays: 90,
    leads: 10_000,
    alerts: 240,
    viewers: 20,
    pixelSources: 6,
    syncRuns: 88,
    stagingRows: 10_000,
    reservations: 500,
    usageEvents: 1_000,
    costRows: 600,
    deletionAudits: 200,
    exportAudits: 300,
} as const;

/** Same anchor as the parity dataset: the bulk window is reproducible, never "today". */
const BULK_UNTIL = "2026-11-25";
const BULK_SINCE = addDays(BULK_UNTIL, -(BULK.insightDays - 1));

interface BulkGroup {
    key: string;
    name: string;
    objective: string;
    channel: "wa" | "web";
}

const BULK_GROUPS: BulkGroup[] = [
    {key: "wa_prospecting", name: "Prospecting", objective: "OUTCOME_LEADS", channel: "wa"},
    {key: "wa_retargeting", name: "Retargeting", objective: "OUTCOME_LEADS", channel: "wa"},
    {key: "web_checkout", name: "Website Checkout", objective: "OUTCOME_SALES", channel: "web"},
];

const BULK_CAMPAIGN_ANGLES = ["UGC", "Promo", "Problem-Solution", "Social Proof", "Tutorial", "Seasonal", "Bundle", "Testimonial"] as const;
const BULK_CREATIVE_NAMES = [
    "Review pelanggan", "Demo produk", "Unboxing", "Before-after", "Cara pakai", "Testimoni", "Perbandingan",
    "Promo bundling", "Cerita kreator", "FAQ produk", "Daily routine", "Social proof", "Limited offer",
    "Tutorial singkat", "Katalog produk", "Problem-solution", "Live selling", "Tips ahli", "Promo musiman",
    "UGC experience",
] as const;
const BULK_LEAD_FIRST_NAMES = ["Ayu", "Budi", "Citra", "Dimas", "Eka", "Fitri", "Gilang", "Hana", "Indra", "Joko", "Kartika", "Laras", "Made", "Nadia", "Putra", "Rani"] as const;
const BULK_LEAD_LAST_NAMES = ["Saputra", "Pratama", "Wijaya", "Lestari", "Permata", "Santoso", "Putri", "Nugraha", "Hidayat", "Kusuma", "Ananda", "Utami"] as const;
const BULK_LEAD_MESSAGES = [
    "Halo, saya mau tanya produknya", "Bisa minta info harga?", "Apakah masih ada promo?", "Saya tertarik dengan produk ini",
    "Boleh kirim detail dan cara pesan?", "Ada pilihan warna lain?", "Kalau beli beberapa ada diskon?",
    "Saya lihat iklannya, mau konsultasi dulu", "Pengirimannya ke luar kota bisa?", "Mau pesan, stoknya tersedia?",
] as const;
const BULK_EXPLANATION_METRICS = ["CTR", "ROAS", "CPA", "frekuensi", "konversi", "biaya per hasil"] as const;

function randomInt(min: number, max: number): number {
    return min + Math.floor(Math.random() * (max - min + 1));
}

function randomFloat(min: number, max: number): number {
    return min + Math.random() * (max - min);
}

function pick<T>(values: readonly T[]): T {
    return values[randomInt(0, values.length - 1)];
}

const BULK_ALERT_RULES = [
    "creative_fatigue",
    "critical_drop_conversion",
    "tracking_emq",
    "audience_drop",
    "pacing_overspend",
    "lp_conversion_drop",
    "creative_win",
    "frequency_high",
] as const;

const BULK_TRACKING_EVENTS = [
    "PageView",
    "ViewContent",
    "AddToCart",
    "InitiateCheckout",
    "AddPaymentInfo",
    "Purchase",
    "Lead",
    "CompleteRegistration",
] as const;

const BULK_TAG_TYPES = ["hook", "tone", "format", "audience", "offer", "cta"] as const;

const BULK_TAG_VALUES: Record<(typeof BULK_TAG_TYPES)[number], string[]> = {
    hook: ["harga", "manfaat", "sosial", "ugc"],
    tone: ["santai", "profesional"],
    format: ["video", "gambar"],
    audience: ["luas", "retargeting"],
    offer: ["diskon", "gratis_ongkir"],
    cta: ["chat", "beli"],
};

const BULK_BREAKDOWNS = [
    {platform: "facebook", position: "feed", device: "all"},
    {platform: "instagram", position: "feed", device: "all"},
    {platform: "instagram", position: "story", device: "all"},
    {platform: "facebook", position: "story", device: "all"},
    {platform: "audience_network", position: "native", device: "all"},
    {platform: "messenger", position: "messenger", device: "all"},
] as const;

function leadTemperature(): "HOT" | "WARM" | "COLD" {
    const percentile = randomInt(1, 100);
    return percentile <= 30 ? "HOT" : percentile <= 70 ? "WARM" : "COLD";
}

function leadStage(temperature: "HOT" | "WARM" | "COLD", hasReply: boolean): "CLOSING" | "QUALIFIED" | "REPLIED" | "CHAT_STARTED" {
    if (!hasReply) return "CHAT_STARTED";
    if (temperature === "HOT") return randomInt(1, 100) <= 65 ? "CLOSING" : "QUALIFIED";
    return "REPLIED";
}


/**
 * Fills every table the demo touches with a varied multi-year dataset: 24 campaigns, 480 ads,
 * 730 days of insights, 10 000 leads, billing history and audits. Counts stay stable; generated
 * attributes vary on every run, and no table is ever held in memory at once.
 */
async function seedBulkDataset(client: Sql, userId: string): Promise<void> {
    const startedAt = Date.now();
    const now = Date.now();
    const hoursAgo = (hours: number): Date => new Date(now - hours * 3_600_000);
    const daysAgo = (days: number): Date => new Date(now - days * 86_400_000);

    // 1. Dimensions: 24 campaigns, 48 ad sets, 480 creatives and one ad per creative.
    interface BulkCreative {
        id: string;
        adId: string;
        campaignId: string;
        adSetId: string;
        groupIndex: number;
        campaignIndex: number;
        creativeIndex: number;
        channel: "wa" | "web";
    }

    const bulkCampaigns: Record<string, unknown>[] = [];
    const bulkAdSets: Record<string, unknown>[] = [];
    const bulkCreativeRows: Record<string, unknown>[] = [];
    const bulkAds: Record<string, unknown>[] = [];
    const bulkCreatives: BulkCreative[] = [];

    BULK_GROUPS.forEach((group, groupIndex) => {
        for (let c = 0; c < BULK.campaignsPerGroup; c++) {
            const campaignId = `camp_bulk_${group.key}_${c}`;
            bulkCampaigns.push({
                id: campaignId,
                account_id: DEMO_ACCOUNT_ID,
                name: `${group.name} ${c + 1} ${pick(BULK_CAMPAIGN_ANGLES)}`,
                objective: group.objective,
                status: "ACTIVE",
            });

            for (let s = 0; s < BULK.adSetsPerCampaign; s++) {
                bulkAdSets.push({
                    id: `adset_bulk_${group.key}_${c}_${s}`,
                    account_id: DEMO_ACCOUNT_ID,
                    campaign_id: campaignId,
                    name: `${group.name} ${c + 1} AdSet ${s + 1}`,
                    status: "ACTIVE",
                    objective_group: group.channel,
                });
            }

            for (let k = 0; k < BULK.creativesPerCampaign; k++) {
                const creativeId = `cr_bulk_${group.key}_${c}_${k}`;
                const adId = `ad_${creativeId}`;
                const adSetId = `adset_bulk_${group.key}_${c}_${randomInt(0, BULK.adSetsPerCampaign - 1)}`;
                const isVideo = randomInt(1, 100) <= 65;

                bulkCreatives.push({
                    id: creativeId,
                    adId,
                    campaignId,
                    adSetId,
                    groupIndex,
                    campaignIndex: c,
                    creativeIndex: k,
                    channel: group.channel,
                });
                bulkCreativeRows.push({
                    id: creativeId,
                    account_id: DEMO_ACCOUNT_ID,
                    name: `${pick(BULK_CREATIVE_NAMES)} ${c + 1}-${k + 1}`,
                    object_type: isVideo ? "VIDEO" : "IMAGE",
                    video_length_seconds: isVideo ? pick([6, 10, 15, 20, 30, 45, 60, 90, 120]) : null,
                });
                bulkAds.push({
                    id: adId,
                    account_id: DEMO_ACCOUNT_ID,
                    campaign_id: campaignId,
                    adset_id: adSetId,
                    creative_id: creativeId,
                    name: `${pick(BULK_CAMPAIGN_ANGLES)} ${group.name} ${c + 1}-${k + 1}`,
                    status: "ACTIVE",
                });
            }
        }
    });

    await insertChunked((rows) => client`insert into campaigns ${client(rows)}`, bulkCampaigns);
    await insertChunked((rows) => client`insert into ad_sets ${client(rows)}`, bulkAdSets);
    await insertChunked((rows) => client`insert into ad_creatives ${client(rows)}`, bulkCreativeRows);
    await insertChunked((rows) => client`insert into ads ${client(rows)}`, bulkAds);

    // 2. ad_insights_daily + ad_insight_actions, one day at a time. The action rows are matched through
    //    a per-day map: scanning the day's 480 rows per inserted id would cost ~168M comparisons.
    let insightRows = 0;
    let actionRows = 0;

    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const insights: Record<string, unknown>[] = [];
        const actionsByAd = new Map<string, {action_type: string; count: number; value_minor: number | null}[]>();

        for (const creative of bulkCreatives) {
            const impressions = randomInt(500, 30_000);
            const clicks = Math.max(1, Math.round(impressions * randomFloat(0.002, 0.14)));
            const reach = Math.max(1, Math.round(impressions / randomFloat(1.1, 2.8)));

            insights.push({
                account_id: DEMO_ACCOUNT_ID,
                level: "ad",
                entity_id: creative.adId,
                campaign_id: creative.campaignId,
                adset_id: creative.adSetId,
                ad_id: creative.adId,
                date,
                attribution_window: "7d_click",
                currency: "IDR",
                currency_offset: 100,
                spend_minor: Math.round((impressions / 1_000) * randomInt(25_000, 120_000)),
                impressions,
                reach,
                frequency: impressions / reach,
                clicks,
                inline_link_clicks: Math.min(clicks, Math.round(clicks * randomFloat(0.55, 0.98))),
                ctr: clicks / impressions,
            });

            actionsByAd.set(
                creative.adId,
                creative.channel === "wa"
                    ? [{
                        action_type: "onsite_conversion.messaging_conversation_started_7d",
                        count: Math.max(1, Math.round(clicks * randomFloat(0.08, 0.35))),
                        value_minor: null,
                    }]
                    : (() => {
                        const landingViews = Math.max(1, Math.round(clicks * randomFloat(0.6, 0.98)));
                        const contentViews = Math.max(1, Math.round(landingViews * randomFloat(0.55, 0.9)));
                        const addToCarts = Math.max(1, Math.round(contentViews * randomFloat(0.1, 0.4)));
                        return [
                            {action_type: "landing_page_view", count: landingViews, value_minor: null},
                            {action_type: "view_content", count: contentViews, value_minor: null},
                            {action_type: "add_to_cart", count: addToCarts, value_minor: null},
                            {action_type: "purchase", count: Math.max(1, Math.round(addToCarts * randomFloat(0.15, 0.5))), value_minor: randomInt(100_000, 2_000_000)},
                        ];
                    })()
            );
        }

        const inserted = await client`
            insert into ad_insights_daily ${client(insights)}
            returning id, ad_id
        ` as unknown as {id: string; ad_id: string}[];

        const actionsForDay = inserted.flatMap((row) =>
            (actionsByAd.get(row.ad_id) ?? []).map((action) => ({
                insight_daily_id: Number(row.id),
                action_type: action.action_type,
                count: action.count,
                value_minor: action.value_minor,
            }))
        );

        await insertChunked((rows) => client`insert into ad_insight_actions ${client(rows)}`, actionsForDay);

        insightRows += inserted.length;
        actionRows += actionsForDay.length;
    }

    // 3. ad_insights_breakdown_daily: the last 90 days across six placements.
    for (let dayIdx = BULK.insightDays - BULK.breakdownDays; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const breakdowns: Record<string, unknown>[] = [];

        for (const creative of bulkCreatives) {
            for (const breakdown of BULK_BREAKDOWNS) {
                const impressions = randomInt(20, 5_000);
                const clicks = Math.round(impressions * randomFloat(0.005, 0.15));
                breakdowns.push({
                    account_id: DEMO_ACCOUNT_ID,
                    level: "ad",
                    entity_id: creative.adId,
                    campaign_id: creative.campaignId,
                    adset_id: creative.adSetId,
                    ad_id: creative.adId,
                    date,
                    attribution_window: "7d_click",
                    publisher_platform: breakdown.platform,
                    platform_position: breakdown.position,
                    impression_device: breakdown.device,
                    breakdown_hash: `${breakdown.platform}_${breakdown.position}_${breakdown.device}`,
                    spend_minor: randomInt(1_000, 250_000),
                    impressions,
                    clicks,
                    inline_link_clicks: Math.min(clicks, Math.round(clicks * randomFloat(0.5, 0.95))),
                });
            }
        }

        await insertChunked((rows) => client`insert into ad_insights_breakdown_daily ${client(rows)}`, breakdowns);
    }

    // 4. leads with their messages, assessments and milestones, one batch at a time.
    const leadBase = new Date("2026-11-20T10:00:00.000Z").getTime();
    const waCreatives = bulkCreatives.filter((creative) => creative.channel === "wa");
    let leadCount = 0;
    let messageCount = 0;
    let assessmentCount = 0;
    let milestoneCount = 0;

    for (let start = 0; start < BULK.leads; start += CHUNK_SIZE) {
        const batch: Record<string, unknown>[] = [];
        const leadDetails = new Map<number, {
            hasReply: boolean;
            temperature: "HOT" | "WARM" | "COLD";
            delaySeconds: number;
            replyType: (typeof REPLY_TYPES)[number];
            sentiment: (typeof SENTIMENTS)[number];
            confidence: (typeof CONFIDENCE_LEVELS)[number];
            firstMessage: string;
            reassess: boolean;
        }>();

        for (let i = start; i < Math.min(start + CHUNK_SIZE, BULK.leads); i++) {
            const creative = pick(waCreatives);
            const seenAt = new Date(leadBase + i * 60_000);
            const details = {
                hasReply: randomInt(1, 100) <= 60,
                temperature: leadTemperature(),
                delaySeconds: randomInt(15, 86_400),
                replyType: pick(REPLY_TYPES),
                sentiment: pick(SENTIMENTS),
                confidence: pick(CONFIDENCE_LEVELS),
                firstMessage: pick(BULK_LEAD_MESSAGES),
                reassess: randomInt(1, 100) <= 45,
            };
            leadDetails.set(i, details);

            batch.push({
                account_id: DEMO_ACCOUNT_ID,
                external_id: `ext_bulk_${i}`,
                name: `${pick(BULK_LEAD_FIRST_NAMES)} ${pick(BULK_LEAD_LAST_NAMES)} #${i + 1}`,
                phone_masked: `628${randomInt(11, 99)}****${String(i).padStart(4, "0")}`,
                campaign_id: creative.campaignId,
                adset_id: creative.adSetId,
                ad_id: creative.adId,
                creative_id: creative.id,
                temperature: details.temperature,
                stage: leadStage(details.temperature, details.hasReply),
                sentiment: details.sentiment,
                first_message: details.firstMessage,
                first_seen_at: seenAt,
                first_replied_at: details.hasReply ? new Date(seenAt.getTime() + details.delaySeconds * 1000) : null,
                qualified_at: details.temperature === "HOT" && details.hasReply ? seenAt : null,
                created_at: seenAt,
                updated_at: seenAt,
                attribution_method: "ctwa_referral",
                attribution_confidence: "sedang",
                ctwa_clid: `clid_bulk_${i}`,
            });
        }

        const inserted = await client`
            insert into leads ${client(batch)}
            returning id, external_id
        ` as unknown as {id: string; external_id: string}[];

        const messages: Record<string, unknown>[] = [];
        const assessments: Record<string, unknown>[] = [];
        const milestones: Record<string, unknown>[] = [];

        for (const row of inserted) {
            const i = Number(row.external_id.slice("ext_bulk_".length));
            const leadId = Number(row.id);
            const details = leadDetails.get(i)!;
            const {temperature, hasReply, delaySeconds, replyType, sentiment} = details;
            const seenAt = new Date(leadBase + i * 60_000);
            const repliedAt = hasReply ? new Date(seenAt.getTime() + delaySeconds * 1000) : null;

            messages.push({
                lead_id: leadId,
                wamid: `wamid_bulk_in_${i}`,
                direction: "INBOUND",
                sender_role: "LEAD",
                body: details.firstMessage,
                sent_at: seenAt,
                replied_at: repliedAt,
                pair_method: hasReply ? "reply" : null,
                response_seconds: hasReply ? delaySeconds : null,
                response_type: replyType,
                sentiment,
            });

            // Every row of a batch carries the same keys: postgres.js rejects a batch whose rows
            // disagree on shape, so an absent value is spelled `null`, never omitted.
            if (repliedAt !== null) {
                messages.push({
                    lead_id: leadId,
                    wamid: `wamid_bulk_out_${i}`,
                    context_wamid: `wamid_bulk_in_${i}`,
                    direction: "OUTBOUND",
                    sender_role: "CS",
                    body: "Halo, ada yang bisa kami bantu?",
                    sent_at: repliedAt,
                    replied_at: null,
                    pair_method: null,
                    response_seconds: null,
                    response_type: null,
                    sentiment: null,
                });
            }

            assessments.push({
                lead_id: leadId,
                level: temperature,
                prior_level: null,
                confidence: details.confidence,
                reason: "Seed assessment rule match",
                event_at: seenAt,
                applied: true,
                rule_version: "seed-v1",
                created_at: seenAt,
                mood: sentiment,
            });

            // Some engaged leads carry a follow-up assessment to show level history.
            if (details.reassess && temperature !== "COLD") {
                assessments.push({
                    lead_id: leadId,
                    level: temperature,
                    prior_level: "COLD",
                    confidence: details.confidence,
                    reason: "Seed assessment rule match",
                    event_at: new Date(seenAt.getTime() + 86_400_000),
                    applied: true,
                    rule_version: "seed-v1",
                    created_at: seenAt,
                    mood: sentiment,
                });
            }

            if (temperature === "HOT") {
                milestones.push({lead_id: leadId, level: "WARM", first_at: seenAt});
                milestones.push({lead_id: leadId, level: "HOT", first_at: seenAt});
            } else if (temperature === "WARM") {
                milestones.push({lead_id: leadId, level: "WARM", first_at: seenAt});
            }
        }

        await insertChunked((rows) => client`insert into conversation_messages ${client(rows)}`, messages);
        await insertChunked((rows) => client`insert into lead_assessments ${client(rows)}`, assessments);
        await insertChunked((rows) => client`insert into lead_milestones ${client(rows)}`, milestones);

        leadCount += inserted.length;
        messageCount += messages.length;
        assessmentCount += assessments.length;
        milestoneCount += milestones.length;
    }

    // 5. The 20 viewer accounts. Inserted before the reviews so a review can be attributed to one of them.
    const viewerHash = await PasswordUtil.hash("demo123456");
    await insertChunked(
        (rows) => client`insert into users ${client(rows)}`,
        Array.from({length: BULK.viewers}, (_, n) => ({
            full_name: `Demo Viewer ${n + 1}`,
            email: `demo+viewer${n + 1}@funnellens.test`,
            hash_password: viewerHash,
            role: "VIEWER",
            verified_at: hoursAgo(1),
            tenant_id: DEMO_TENANT_ID,
        }))
    );

    // 6. insight_alerts, plus one admin review per alert and one review by the first viewer for the
    //    newest 120. `entity_id` carries the index so the (account, rule_key, entity_id) key never collides.
    const alertRows = Array.from({length: BULK.alerts}, (_, i) => {
        const status = pick(["ACTIVE", "DONE", "SNOOZED"] as const);
        const ruleKey = pick(BULK_ALERT_RULES);
        const detectedAt = daysAgo(randomInt(0, 90));

        return {
            account_id: DEMO_ACCOUNT_ID,
            rule_key: ruleKey,
            level: pick(["CRITICAL", "WARNING", "INFO"] as const),
            title: `${ruleKey} pada entitas ${i}`,
            entity_type: "ad",
            entity_id: `bulk_entity_${i}`,
            status,
            confidence: "sedang",
            detected_at: detectedAt,
            updated_at: detectedAt,
            resolved_at: status === "DONE" ? detectedAt : null,
            snoozed_until: status === "SNOOZED" ? new Date(now + 86_400_000) : null,
        };
    });

    const insertedAlerts = await client`
        insert into insight_alerts ${client(alertRows)}
        returning id, entity_id
    ` as unknown as {id: string; entity_id: string}[];

    const alertIdByEntity = new Map(insertedAlerts.map((row) => [row.entity_id, Number(row.id)]));
    const alertIds = Array.from({length: BULK.alerts}, (_, i) => alertIdByEntity.get(`bulk_entity_${i}`)!);

    const [firstViewer] = await client`
        select id from users
        where tenant_id = ${DEMO_TENANT_ID} and email like 'demo+viewer%@funnellens.test'
        order by email
        limit 1
    `;

    const reviewStatuses = ["active", "read", "done"] as const;
    const reviewRows: Record<string, unknown>[] = alertIds.map((alertId) => ({
        tenant_id: DEMO_TENANT_ID,
        user_id: userId,
        alert_id: alertId,
        status: pick(reviewStatuses),
            updated_at: daysAgo(randomInt(0, 90)),
    }));

    for (let i = 0; i < Math.min(120, alertIds.length); i++) {
        reviewRows.push({
            tenant_id: DEMO_TENANT_ID,
            user_id: firstViewer.id,
            alert_id: alertIds[i],
            status: i % 2 === 0 ? "read" : "active",
            updated_at: daysAgo(i % 30),
        });
    }

    const insertedReviews = await insertReturningChunked(
        async (rows) => await client`
            insert into insight_reviews ${client(rows)}
            returning id, user_id, status
        ` as unknown as {id: string; user_id: string; status: string}[],
        reviewRows
    );

    await insertChunked(
        (rows) => client`insert into insight_review_history ${client(rows)}`,
        insertedReviews.map((review) => ({
            insight_review_id: Number(review.id),
            from_status: null,
            to_status: review.status,
            changed_by: review.user_id,
            changed_at: daysAgo(0),
        }))
    );

    // 7. creative_tags: six per creative, one value per type.
    const tagRows: Record<string, unknown>[] = [];
    const tagValuesByCreative = new Map<string, string[]>();
    for (const creative of bulkCreatives) {
        const creativeTags: string[] = [];
        BULK_TAG_TYPES.forEach((tagType) => {
            const tagValue = pick(BULK_TAG_VALUES[tagType]);
            creativeTags.push(tagValue);
            tagRows.push({
                creative_id: creative.id,
                tag_type: tagType,
                tag_value: tagValue,
                source: "ai",
                confidence: randomFloat(0.55, 0.99),
            });
        });
        tagValuesByCreative.set(creative.id, creativeTags);
    }
    await insertChunked((rows) => client`insert into creative_tags ${client(rows)}`, tagRows);

    // 8. explanations: one per creative and one per campaign.
    const explanationRows: Record<string, unknown>[] = [];
    let explanationSeq = 0;
    const addExplanation = (context: "creative" | "campaign", entityId: string): void => {
        explanationSeq += 1;
        explanationRows.push({
            tenant_id: DEMO_TENANT_ID,
            account_id: DEMO_ACCOUNT_ID,
            context,
            entity_type: context,
            entity_id: entityId,
            filter_hash: `fh_${explanationSeq}`,
            snapshot_id: `snap_${explanationSeq}`,
            evidence_hash: `ev_${explanationSeq}`,
            rule_version: "seed-v1",
            prompt_version: "v1",
            model: "gemini-2.5-flash",
            state: "READY",
            source: "seed",
            text: `${entityId}: ${pick(BULK_EXPLANATION_METRICS)} ${pick(["meningkat", "stabil", "perlu dipantau", "menurun"] as const)} dibanding periode sebelumnya.`,
            facts: {metric: pick(BULK_EXPLANATION_METRICS), value: randomFloat(0.005, 8)},
            evidence_ids: [],
        });
    };
    bulkCreatives.forEach((creative) => addExplanation("creative", creative.id));
    bulkCampaigns.forEach((campaign) => addExplanation("campaign", String(campaign.id)));
    await insertChunked((rows) => client`insert into explanations ${client(rows)}`, explanationRows);

    // 9. tracking_health_daily across every event, plus the pixel sources feeding it.
    const trackingRows: Record<string, unknown>[] = [];
    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const browserCount = randomInt(10, 10_000);

        for (const eventName of BULK_TRACKING_EVENTS) {
            trackingRows.push({
                account_id: DEMO_ACCOUNT_ID,
                date,
                event_name: eventName,
                browser_count: browserCount,
                server_count: randomInt(0, Math.round(browserCount * 1.2)),
                dedup_rate: randomFloat(0.5, 1),
                match_quality: randomFloat(3, 10),
                status: "NORMAL",
            });
        }
    }
    await insertChunked((rows) => client`insert into tracking_health_daily ${client(rows)}`, trackingRows);

    await insertChunked(
        (rows) => client`insert into pixel_sources ${client(rows)}`,
        Array.from({length: BULK.pixelSources}, (_, n) => ({
            id: `pix_bulk_${n}`,
            account_id: DEMO_ACCOUNT_ID,
            pixel_id: `123456789012345${n}`,
            name: `Bulk Website Pixel ${n + 1}`,
            capi_configured: randomInt(0, 1) === 1,
            emq_avg: randomFloat(3, 10),
            last_synced_at: hoursAgo(randomInt(1, 72)),
        }))
    );

    // 10. recorded_orders and their reconciliation against Meta purchases, same 730 days.
    const orderRows: Record<string, unknown>[] = [];
    const reconciliationRows: Record<string, unknown>[] = [];

    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const orders = randomInt(5, 100);
        const metaPurchases = Math.max(0, orders + randomInt(-12, 12));
        const averageOrderValue = randomInt(100_000, 2_000_000);
        const difference = metaPurchases - orders;

        orderRows.push({account_id: DEMO_ACCOUNT_ID, date, orders, revenue_minor: orders * averageOrderValue});
        reconciliationRows.push({
            account_id: DEMO_ACCOUNT_ID,
            date,
            meta_purchases: metaPurchases,
            recorded_orders: orders,
            difference,
            reason: difference === 0 ? null : "atribusi_meta_vs_order",
        });
    }

    await insertChunked((rows) => client`insert into recorded_orders ${client(rows)}`, orderRows);
    await insertChunked((rows) => client`insert into purchase_reconciliation ${client(rows)}`, reconciliationRows);

    // 11. Sync history: 88 finished runs, one RUNNING insights run that owns the staging rows, and the
    //     cursors that make a resumed sync demonstrable. Every failure is older than the newest success,
    //     so `/api/sources` reports history instead of a current error.
    const syncRunRows: Record<string, unknown>[] = Array.from({length: BULK.syncRuns}, (_, d) => {
        const resource = d < 3 ? (["insights", "master", "pixels"] as const)[d] : pick(["insights", "master", "pixels"] as const);
        const failed = d >= 3 && randomInt(1, 10) <= 2;
        const startedAt = daysAgo(d + 3);

        return {
            account_id: DEMO_ACCOUNT_ID,
            resource,
            started_at: startedAt,
            finished_at: new Date(startedAt.getTime() + 300_000),
            status: failed ? "FAILED" : "SUCCESS",
            rows_upserted: failed ? null : randomInt(0, 5_000),
            rows_skipped: failed ? null : randomInt(0, 250),
            range_since: resource === "insights" ? BULK_SINCE : null,
            range_until: resource === "insights" ? BULK_UNTIL : null,
            error: failed ? "Meta Graph API rate limit (code 17)" : null,
        };
    });
    await insertChunked((rows) => client`insert into sync_runs ${client(rows)}`, syncRunRows);

    const [runningRun] = await client`
        insert into sync_runs (account_id, resource, started_at, status, range_since, range_until)
        values (${DEMO_ACCOUNT_ID}, 'insights', now() - interval '5 minutes', 'RUNNING', ${BULK_SINCE}, ${BULK_UNTIL})
        returning id
    `;

    await insertChunked(
        (rows) => client`insert into insight_sync_staging ${client(rows)}`,
        Array.from({length: BULK.stagingRows}, (_, i) => ({
            run_id: Number(runningRun.id),
            row_index: i,
            kind: pick(["insight", "action"] as const),
            payload: {
                adId: pick(bulkCreatives).adId,
                date: addDays(BULK_UNTIL, -randomInt(0, BULK.insightDays - 1)),
                spendMinor: randomInt(1_000, 1_000_000),
                impressions: randomInt(100, 50_000),
            },
        }))
    );

    await insertChunked(
        (rows) => client`insert into sync_cursors ${client(rows)}`,
        ["master-campaigns", "master-adsets", "insights"].map((resource) => ({
            account_id: DEMO_ACCOUNT_ID,
            resource,
            cursor: JSON.stringify({next: "https://graph.facebook.com/v21.0/demo?after=bulk", pages: 3}),
        }))
    );

    // 12. Extra WhatsApp sessions and credential history. Every refresh token is already revoked: the
    //     dataset documents the auth flow without leaving a live credential behind.
    const extraSessionStatuses = ["ready", "disconnected", "qr_ready"] as const;
    await insertChunked(
        (rows) => client`insert into wa_session ${client(rows)}`,
        extraSessionStatuses.map((status, n) => ({
            id: `00000000-0000-4000-8000-00000000001${n + 1}`,
            tenant_id: DEMO_TENANT_ID,
            name: `Bulk WhatsApp Session ${n + 2}`,
            phone_number: `628123456789${n + 1}`,
            phone_name: `FunnelLens Bulk ${n + 2}`,
            status,
        }))
    );

    await insertChunked(
        (rows) => client`insert into wa_phone ${client(rows)}`,
        extraSessionStatuses.map((_, n) => ({
            tenant_id: DEMO_TENANT_ID,
            account_id: DEMO_ACCOUNT_ID,
            session_id: `00000000-0000-4000-8000-00000000001${n + 1}`,
            channel: "OPENWA",
            phone: `628123456789${n + 1}`,
            phone_name: `FunnelLens Bulk ${n + 2}`,
        }))
    );

    await insertChunked(
        (rows) => client`insert into refresh_tokens ${client(rows)}`,
        Array.from({length: 40}, (_, i) => ({
            token: `demo-refresh-${i}`,
            user_id: userId,
            expires_at: new Date(now + 30 * 86_400_000),
            revoked_at: hoursAgo(1),
        }))
    );

    await insertChunked(
        (rows) => client`insert into user_tokens ${client(rows)}`,
        Array.from({length: 40}, (_, i) => ({
            code: String(100_000 + i),
            type: i % 2 === 0 ? "EMAIL_VERIFICATION" : "PASSWORD_RESET",
            expires_at: new Date(now + 86_400_000),
            used_at: hoursAgo(1),
            user_id: userId,
        }))
    );

    // 13. Billing: the demo organization, plan versions taken from the runtime catalog so entitlements
    //     can never drift, an ACTIVE GROWTH subscription, grants, reservations and the ledgers.
    await client`
        insert into organizations (id, name, billing_email)
        values (${DEMO_ORGANIZATION_ID}, 'FunnelLens Demo Organization', ${DEMO_BILLING_EMAIL})
        on conflict (id) do update set
            name = excluded.name,
            billing_email = excluded.billing_email
    `;
    await client`
        update tenants set organization_id = ${DEMO_ORGANIZATION_ID} where id = ${DEMO_TENANT_ID}
    `;

    for (const planCode of ["STARTER", "GROWTH", "AGENCY"] as const) {
        const spec = PLAN_V1[planCode];
        await client`
            insert into plan_versions (plan_code, version, price_idr, entitlements)
            select ${planCode}, 'v1', ${spec.priceIdr}, ${client.json({
                workspaces: spec.workspaces,
                audienceUnits: spec.audienceUnits,
                creativeSlots: spec.creativeSlots,
                multiClient: spec.multiClient,
                maxDailyLogicalCallsPerWorkspace: spec.maxDailyLogicalCallsPerWorkspace,
            })}
            where not exists (
                select 1 from plan_versions where plan_code = ${planCode} and version = 'v1'
            )
        `;
    }

    const planVersions = await client`
        select id, plan_code from plan_versions
        where version = 'v1' and plan_code in ('STARTER', 'GROWTH')
    ` as unknown as {id: string; plan_code: string}[];

    const growthPlanVersionId = planVersions.find((row) => row.plan_code === "GROWTH")!.id;
    const starterPlanVersionId = planVersions.find((row) => row.plan_code === "STARTER")!.id;

    await client`
        insert into subscriptions (id, organization_id, plan_version_id, state, period_start, period_end)
        values
            (
                ${DEMO_SUBSCRIPTION_ACTIVE_ID},
                ${DEMO_ORGANIZATION_ID},
                ${growthPlanVersionId},
                'ACTIVE',
                now() - interval '10 days',
                now() + interval '20 days'
            ),
            (
                ${DEMO_SUBSCRIPTION_CANCELED_ID},
                ${DEMO_ORGANIZATION_ID},
                ${starterPlanVersionId},
                'CANCELED',
                now() - interval '90 days',
                now() - interval '60 days'
            )
        on conflict (id) do update set
            plan_version_id = excluded.plan_version_id,
            state = excluded.state,
            period_start = excluded.period_start,
            period_end = excluded.period_end
    `;

    const grantSpecs = [
        {
            key: "demo:aud:included",
            resource: "AUDIENCE_UNIT",
            total: PLAN_V1.GROWTH.audienceUnits,
            consumed: 800,
            reserved: 30,
            revoked: 0,
            source: "INCLUDED",
            subscriptionId: DEMO_SUBSCRIPTION_ACTIVE_ID,
        },
        {
            key: "demo:aud:topup",
            resource: "AUDIENCE_UNIT",
            total: 1_000,
            consumed: 400,
            reserved: 0,
            revoked: 0,
            source: "TOPUP",
            subscriptionId: null,
        },
        {
            key: "demo:cr:included",
            resource: "CREATIVE_SLOT",
            total: PLAN_V1.GROWTH.creativeSlots,
            consumed: 8,
            reserved: 0,
            revoked: 0,
            source: "INCLUDED",
            subscriptionId: DEMO_SUBSCRIPTION_ACTIVE_ID,
        },
        {
            key: "demo:cr:addon",
            resource: "CREATIVE_SLOT",
            total: 10,
            consumed: 2,
            reserved: 0,
            revoked: 0,
            source: "ADDON",
            subscriptionId: null,
        },
    ];

    const grantIds = new Map<string, string>();
    for (const grant of grantSpecs) {
        const [row] = await client`
            insert into quota_grants (
                organization_id, resource, grant_key, total, consumed, reserved, revoked,
                starts_at, expires_at, source, subscription_id
            )
            values (
                ${DEMO_ORGANIZATION_ID},
                ${grant.resource},
                ${grant.key},
                ${grant.total},
                ${grant.consumed},
                ${grant.reserved},
                ${grant.revoked},
                now() - interval '10 days',
                now() + interval '20 days',
                ${grant.source},
                ${grant.subscriptionId}
            )
            on conflict (grant_key) do update set
                total = excluded.total,
                consumed = excluded.consumed,
                reserved = excluded.reserved,
                revoked = excluded.revoked,
                starts_at = excluded.starts_at,
                expires_at = excluded.expires_at,
                source = excluded.source,
                subscription_id = excluded.subscription_id
            returning id
        `;
        grantIds.set(grant.key, row.id);
    }

    const reservationStates = ["PENDING", "DISPATCHED", "SETTLED", "RELEASED"] as const;
    const reservationDetails = new Map<number, {state: (typeof reservationStates)[number]; reservedUnits: number}>();
    const reservationRows = Array.from({length: BULK.reservations}, (_, i) => {
        const state = pick(reservationStates);
        const reservedUnits = randomInt(1, 10);
        const createdAt = daysAgo(randomInt(0, 90));
        reservationDetails.set(i, {state, reservedUnits});

        return {
            organization_id: DEMO_ORGANIZATION_ID,
            workspace_id: DEMO_TENANT_ID,
            resource: "AUDIENCE_UNIT",
            logical_job_id: `demo:job:${i}`,
            state,
            reserved_units: reservedUnits,
            settled_units: state === "SETTLED" ? reservedUnits : 0,
            lease_expires_at: new Date(now + 3_600_000),
            dispatched_at: state === "PENDING" ? null : createdAt,
            settled_at: state === "SETTLED" ? new Date(createdAt.getTime() + 60_000) : null,
            created_at: createdAt,
        };
    });

    const insertedReservations = await client`
        insert into quota_reservations ${client(reservationRows)}
        returning id, logical_job_id
    ` as unknown as {id: string; logical_job_id: string}[];

    await insertChunked(
        (rows) => client`insert into reservation_allocations ${client(rows)}`,
        insertedReservations.map((reservation) => {
            const i = Number(reservation.logical_job_id.slice("demo:job:".length));
            const {state, reservedUnits} = reservationDetails.get(i)!;
            return {
                reservation_id: reservation.id,
                grant_id: grantIds.get("demo:aud:included")!,
                reserved_qty: reservedUnits,
                settled_qty: state === "SETTLED" ? reservedUnits : 0,
            };
        })
    );

    const usageTypes = ["GRANT", "RESERVE", "CONSUME", "RELEASE", "REVOKE", "EXPIRE"] as const;
    await insertChunked(
        (rows) => client`insert into usage_ledger ${client(rows)}`,
        Array.from({length: BULK.usageEvents}, (_, i) => ({
            event_key: `demo:usage:${i}`,
            organization_id: DEMO_ORGANIZATION_ID,
            workspace_id: DEMO_TENANT_ID,
            resource: pick(["AUDIENCE_UNIT", "CREATIVE_SLOT"] as const),
            type: pick(usageTypes),
            quantity: randomInt(1, 20),
            reason: `Seed usage event ${i}: ${pick(["campaign sync", "manual adjustment", "creative analysis", "lead processing"] as const)}`,
            created_at: daysAgo(randomInt(0, 90)),
        }))
    );

    await insertChunked(
        (rows) => client`insert into subscription_addons ${client(rows)}`,
        [
            {sku: "AUDIENCE_TOPUP", amountIdr: 59_000, ref: "demo:pay:1"},
            {sku: "AGENCY_WORKSPACE", amountIdr: 99_000, ref: "demo:pay:2"},
        ].map((addon) => ({
            organization_id: DEMO_ORGANIZATION_ID,
            subscription_id: DEMO_SUBSCRIPTION_ACTIVE_ID,
            sku: addon.sku,
            quantity: 1,
            active_from: daysAgo(10),
            active_to: new Date(now + 20 * 86_400_000),
            verified_payment_ref: addon.ref,
            amount_idr: addon.amountIdr,
            state: "ACTIVE",
        }))
    );

    await insertChunked(
        (rows) => client`insert into cost_ledger ${client(rows)}`,
        Array.from({length: BULK.costRows}, (_, i) => {
            const inputTokens = randomInt(100, 20_000);
            const outputTokens = randomInt(50, 5_000);
            const failed = randomInt(1, 100) <= 12;

            return {
                organization_id: DEMO_ORGANIZATION_ID,
                workspace_id: DEMO_TENANT_ID,
                logical_job_id: `demo:ai:${i}`,
                model_id: "gemini-2.5-flash",
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                status: failed ? "FAILED" : "SUCCESS",
                cost_microusd: estimateCostMicroUsd(inputTokens, outputTokens),
                latency_ms: randomInt(100, 15_000),
                error_message: failed ? "Provider timeout" : null,
                created_at: daysAgo(i % 30),
            };
        })
    );

    await insertChunked(
        (rows) => client`insert into creative_analysis_versions ${client(rows)}`,
        bulkCreatives.map((creative) => ({
            workspace_id: DEMO_TENANT_ID,
            content_fingerprint: `fp:${creative.id}`,
            analysis_type: "creative",
            policy_version: "v1",
            result_ref: {
                tags: tagValuesByCreative.get(creative.id)!,
            },
        }))
    );

    await insertChunked(
        (rows) => client`
            insert into daily_refresh_state ${client(rows)}
            on conflict (workspace_id, kind) do update set
                cycle_start_at = excluded.cycle_start_at,
                next_eligible_at = excluded.next_eligible_at,
                last_success_at = excluded.last_success_at
        `,
        ["ADS_METRICS", "LP_EVENTS"].map((kind) => ({
            workspace_id: DEMO_TENANT_ID,
            kind,
            cycle_start_at: daysAgo(1),
            next_eligible_at: new Date(now + 23 * 3_600_000),
            last_success_at: daysAgo(1),
        }))
    );

    // 14. Audits: deletions and exports the demo admin performed.
    await insertChunked(
        (rows) => client`insert into deletion_audit ${client(rows)}`,
        Array.from({length: BULK.deletionAudits}, (_, i) => ({
            tenant_id: DEMO_TENANT_ID,
            user_id: userId,
            lead_id: 900_000 + i,
            reason: "permintaan_penghapusan",
            created_at: daysAgo(i % 30),
        }))
    );

    const exportReports = ["creatives", "audience", "summary", "alerts"] as const;
    await insertChunked(
        (rows) => client`insert into export_audit ${client(rows)}`,
        Array.from({length: BULK.exportAudits}, () => ({
            tenant_id: DEMO_TENANT_ID,
            user_id: userId,
            report: pick(exportReports),
            filter: {since: addDays(BULK_UNTIL, -randomInt(7, 180)), until: BULK_UNTIL},
            row_count: randomInt(0, 100_000),
            created_at: daysAgo(randomInt(0, 90)),
        }))
    );

    console.log(
        `[db:seed] ✓ Bulk demo dataset: ${bulkCampaigns.length} campaigns, ${bulkAds.length} ads, `
        + `${insightRows.toLocaleString("id-ID")} insights, ${actionRows.toLocaleString("id-ID")} actions, `
        + `${leadCount.toLocaleString("id-ID")} leads (≈1,38 juta baris) `
        + `[${messageCount} messages, ${assessmentCount} assessments, ${milestoneCount} milestones] `
        + `in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
    );
}

const BULK = {
    campaignsPerGroup: 8,
    adSetsPerCampaign: 2,
    creativesPerCampaign: 20,
    insightDays: 730,
    breakdownDays: 90,
    leads: 10_000,
    alerts: 240,
    viewers: 20,
    pixelSources: 6,
    syncRuns: 88,
    stagingRows: 10_000,
    reservations: 500,
    usageEvents: 1_000,
    costRows: 600,
    deletionAudits: 200,
    exportAudits: 300,
} as const;

/** Same anchor as the parity dataset: the bulk window is reproducible, never "today". */
const BULK_UNTIL = "2026-11-25";
const BULK_SINCE = addDays(BULK_UNTIL, -(BULK.insightDays - 1));

interface BulkGroup {
    key: string;
    name: string;
    objective: string;
    channel: "wa" | "web";
}

const BULK_GROUPS: BulkGroup[] = [
    {key: "wa_prospecting", name: "Prospecting", objective: "OUTCOME_LEADS", channel: "wa"},
    {key: "wa_retargeting", name: "Retargeting", objective: "OUTCOME_LEADS", channel: "wa"},
    {key: "web_checkout", name: "Website Checkout", objective: "OUTCOME_SALES", channel: "web"},
];

const BULK_ALERT_RULES = [
    "creative_fatigue",
    "critical_drop_conversion",
    "tracking_emq",
    "audience_drop",
    "pacing_overspend",
    "lp_conversion_drop",
    "creative_win",
    "frequency_high",
] as const;

const BULK_TRACKING_EVENTS = [
    "PageView",
    "ViewContent",
    "AddToCart",
    "InitiateCheckout",
    "AddPaymentInfo",
    "Purchase",
    "Lead",
    "CompleteRegistration",
] as const;

const BULK_TAG_TYPES = ["hook", "tone", "format", "audience", "offer", "cta"] as const;

const BULK_TAG_VALUES: Record<(typeof BULK_TAG_TYPES)[number], string[]> = {
    hook: ["harga", "manfaat", "sosial", "ugc"],
    tone: ["santai", "profesional"],
    format: ["video", "gambar"],
    audience: ["luas", "retargeting"],
    offer: ["diskon", "gratis_ongkir"],
    cta: ["chat", "beli"],
};

const BULK_BREAKDOWNS = [
    {platform: "facebook", position: "feed", device: "all"},
    {platform: "instagram", position: "feed", device: "all"},
    {platform: "instagram", position: "story", device: "all"},
    {platform: "facebook", position: "story", device: "all"},
    {platform: "audience_network", position: "native", device: "all"},
    {platform: "messenger", position: "messenger", device: "all"},
] as const;

/** 30% HOT, 40% WARM, 30% COLD — the shape every dashboard reads its distribution from. */
function leadTemperature(i: number): "HOT" | "WARM" | "COLD" {
    if (i % 10 < 3) return "HOT";
    return i % 10 < 7 ? "WARM" : "COLD";
}

function leadStage(i: number): "CLOSING" | "QUALIFIED" | "REPLIED" | "CHAT_STARTED" {
    const temperature = leadTemperature(i);
    if (temperature === "HOT") return i % 2 === 1 ? "CLOSING" : "QUALIFIED";
    return temperature === "WARM" ? "REPLIED" : "CHAT_STARTED";
}

/** 900..2699 seconds, spread across every response bucket without ever being random. */
function leadDelaySeconds(i: number): number {
    return 900 + ((i * 37) % 1800);
}

/**
 * Fills every table the demo touches with a deterministic multi-year dataset: 24 campaigns, 480 ads,
 * 730 days of insights, 10 000 leads, billing history and audits. Every value derives from the loop
 * index, so two runs produce the same numbers, and no table is ever held in memory at once.
 */
async function seedBulkDataset(client: Sql, userId: string): Promise<void> {
    const startedAt = Date.now();
    const now = Date.now();
    const hoursAgo = (hours: number): Date => new Date(now - hours * 3_600_000);
    const daysAgo = (days: number): Date => new Date(now - days * 86_400_000);

    // 1. Dimensions: 24 campaigns, 48 ad sets, 480 creatives and one ad per creative.
    interface BulkCreative {
        id: string;
        adId: string;
        campaignId: string;
        adSetId: string;
        groupIndex: number;
        campaignIndex: number;
        creativeIndex: number;
        channel: "wa" | "web";
    }

    const bulkCampaigns: Record<string, unknown>[] = [];
    const bulkAdSets: Record<string, unknown>[] = [];
    const bulkCreativeRows: Record<string, unknown>[] = [];
    const bulkAds: Record<string, unknown>[] = [];
    const bulkCreatives: BulkCreative[] = [];

    BULK_GROUPS.forEach((group, groupIndex) => {
        for (let c = 0; c < BULK.campaignsPerGroup; c++) {
            const campaignId = `camp_bulk_${group.key}_${c}`;
            bulkCampaigns.push({
                id: campaignId,
                account_id: DEMO_ACCOUNT_ID,
                name: `${group.name} ${c + 1}`,
                objective: group.objective,
                status: "ACTIVE",
            });

            for (let s = 0; s < BULK.adSetsPerCampaign; s++) {
                bulkAdSets.push({
                    id: `adset_bulk_${group.key}_${c}_${s}`,
                    account_id: DEMO_ACCOUNT_ID,
                    campaign_id: campaignId,
                    name: `${group.name} ${c + 1} AdSet ${s + 1}`,
                    status: "ACTIVE",
                    objective_group: group.channel,
                });
            }

            for (let k = 0; k < BULK.creativesPerCampaign; k++) {
                const creativeId = `cr_bulk_${group.key}_${c}_${k}`;
                const adId = `ad_${creativeId}`;
                const adSetId = `adset_bulk_${group.key}_${c}_${k % BULK.adSetsPerCampaign}`;
                const isVideo = k % 4 !== 0;

                bulkCreatives.push({
                    id: creativeId,
                    adId,
                    campaignId,
                    adSetId,
                    groupIndex,
                    campaignIndex: c,
                    creativeIndex: k,
                    channel: group.channel,
                });
                bulkCreativeRows.push({
                    id: creativeId,
                    account_id: DEMO_ACCOUNT_ID,
                    name: `cr_bulk_${k + 1}`,
                    object_type: isVideo ? "VIDEO" : "IMAGE",
                    video_length_seconds: isVideo ? 15 + (k % 3) * 5 : null,
                });
                bulkAds.push({
                    id: adId,
                    account_id: DEMO_ACCOUNT_ID,
                    campaign_id: campaignId,
                    adset_id: adSetId,
                    creative_id: creativeId,
                    name: `Ad ${creativeId}`,
                    status: "ACTIVE",
                });
            }
        }
    });

    await insertChunked((rows) => client`insert into campaigns ${client(rows)}`, bulkCampaigns);
    await insertChunked((rows) => client`insert into ad_sets ${client(rows)}`, bulkAdSets);
    await insertChunked((rows) => client`insert into ad_creatives ${client(rows)}`, bulkCreativeRows);
    await insertChunked((rows) => client`insert into ads ${client(rows)}`, bulkAds);

    // 2. ad_insights_daily + ad_insight_actions, one day at a time. The action rows are matched through
    //    a per-day map: scanning the day's 480 rows per inserted id would cost ~168M comparisons.
    let insightRows = 0;
    let actionRows = 0;

    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const insights: Record<string, unknown>[] = [];
        const actionsByAd = new Map<string, {action_type: string; count: number; value_minor: number | null}[]>();

        for (const creative of bulkCreatives) {
            const seed = dayIdx * 31 + creative.creativeIndex * 7 + creative.campaignIndex * 13 + creative.groupIndex * 101;
            const impressions = 800 + (seed % 700);
            const clicks = Math.max(1, Math.round(impressions * (0.015 + (creative.creativeIndex % 5) * 0.006)));
            const reach = Math.round(impressions * 0.78);

            insights.push({
                account_id: DEMO_ACCOUNT_ID,
                level: "ad",
                entity_id: creative.adId,
                campaign_id: creative.campaignId,
                adset_id: creative.adSetId,
                ad_id: creative.adId,
                date,
                attribution_window: "7d_click",
                currency: "IDR",
                currency_offset: 100,
                spend_minor: 35_000 + (seed % 55_000),
                impressions,
                reach,
                frequency: impressions / reach,
                clicks,
                inline_link_clicks: Math.round(clicks * 0.8),
                ctr: clicks / impressions,
            });

            actionsByAd.set(
                creative.adId,
                creative.channel === "wa"
                    ? [{
                        action_type: "onsite_conversion.messaging_conversation_started_7d",
                        count: 1 + (seed % 3),
                        value_minor: null,
                    }]
                    : [
                        {action_type: "landing_page_view", count: 18 + (seed % 12), value_minor: null},
                        {action_type: "view_content", count: 14 + (seed % 9), value_minor: null},
                        {action_type: "add_to_cart", count: 5 + (seed % 6), value_minor: null},
                        {action_type: "purchase", count: 2 + (seed % 3), value_minor: 250_000},
                    ]
            );
        }

        const inserted = await client`
            insert into ad_insights_daily ${client(insights)}
            returning id, ad_id
        ` as unknown as {id: string; ad_id: string}[];

        const actionsForDay = inserted.flatMap((row) =>
            (actionsByAd.get(row.ad_id) ?? []).map((action) => ({
                insight_daily_id: Number(row.id),
                action_type: action.action_type,
                count: action.count,
                value_minor: action.value_minor,
            }))
        );

        await insertChunked((rows) => client`insert into ad_insight_actions ${client(rows)}`, actionsForDay);

        insightRows += inserted.length;
        actionRows += actionsForDay.length;
    }

    // 3. ad_insights_breakdown_daily: the last 90 days across six placements.
    for (let dayIdx = BULK.insightDays - BULK.breakdownDays; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const breakdowns: Record<string, unknown>[] = [];

        for (const creative of bulkCreatives) {
            for (const breakdown of BULK_BREAKDOWNS) {
                const seed = dayIdx * 17 + creative.creativeIndex * 11 + creative.campaignIndex * 5 + creative.groupIndex * 29;
                breakdowns.push({
                    account_id: DEMO_ACCOUNT_ID,
                    level: "ad",
                    entity_id: creative.adId,
                    campaign_id: creative.campaignId,
                    adset_id: creative.adSetId,
                    ad_id: creative.adId,
                    date,
                    attribution_window: "7d_click",
                    publisher_platform: breakdown.platform,
                    platform_position: breakdown.position,
                    impression_device: breakdown.device,
                    breakdown_hash: `${breakdown.platform}_${breakdown.position}_${breakdown.device}`,
                    spend_minor: 8_000,
                    impressions: 150 + (seed % 100),
                    clicks: 8 + (seed % 7),
                    inline_link_clicks: 6 + (seed % 5),
                });
            }
        }

        await insertChunked((rows) => client`insert into ad_insights_breakdown_daily ${client(rows)}`, breakdowns);
    }

    // 4. leads with their messages, assessments and milestones, one batch at a time.
    const leadBase = new Date("2026-11-20T10:00:00.000Z").getTime();
    const waCreatives = bulkCreatives.filter((creative) => creative.channel === "wa");
    let leadCount = 0;
    let messageCount = 0;
    let assessmentCount = 0;
    let milestoneCount = 0;

    for (let start = 0; start < BULK.leads; start += CHUNK_SIZE) {
        const batch: Record<string, unknown>[] = [];

        for (let i = start; i < Math.min(start + CHUNK_SIZE, BULK.leads); i++) {
            const creative = waCreatives[i % waCreatives.length];
            const seenAt = new Date(leadBase + i * 60_000);
            const hasReply = i % 10 < 6;
            const temperature = leadTemperature(i);

            batch.push({
                account_id: DEMO_ACCOUNT_ID,
                external_id: `ext_bulk_${i}`,
                name: `Bulk Lead ${i + 1}`,
                phone_masked: `62812****${String(i).padStart(4, "0")}`,
                campaign_id: creative.campaignId,
                adset_id: creative.adSetId,
                ad_id: creative.adId,
                creative_id: creative.id,
                temperature,
                stage: leadStage(i),
                sentiment: SENTIMENTS[i % SENTIMENTS.length],
                first_message: `Halo ${REPLY_TYPES[i % REPLY_TYPES.length]}`,
                first_seen_at: seenAt,
                first_replied_at: hasReply ? new Date(seenAt.getTime() + leadDelaySeconds(i) * 1000) : null,
                qualified_at: temperature === "HOT" ? seenAt : null,
                created_at: seenAt,
                updated_at: seenAt,
                attribution_method: "ctwa_referral",
                attribution_confidence: "sedang",
                ctwa_clid: `clid_bulk_${i}`,
            });
        }

        const inserted = await client`
            insert into leads ${client(batch)}
            returning id, external_id
        ` as unknown as {id: string; external_id: string}[];

        const messages: Record<string, unknown>[] = [];
        const assessments: Record<string, unknown>[] = [];
        const milestones: Record<string, unknown>[] = [];

        for (const row of inserted) {
            const i = Number(row.external_id.slice("ext_bulk_".length));
            const leadId = Number(row.id);
            const temperature = leadTemperature(i);
            const seenAt = new Date(leadBase + i * 60_000);
            const hasReply = i % 10 < 6;
            const delaySeconds = leadDelaySeconds(i);
            const repliedAt = hasReply ? new Date(seenAt.getTime() + delaySeconds * 1000) : null;
            const replyType = REPLY_TYPES[i % REPLY_TYPES.length];
            const sentiment = SENTIMENTS[i % SENTIMENTS.length];

            messages.push({
                lead_id: leadId,
                wamid: `wamid_bulk_in_${i}`,
                direction: "INBOUND",
                sender_role: "LEAD",
                body: `Halo ${replyType}`,
                sent_at: seenAt,
                replied_at: repliedAt,
                pair_method: hasReply ? "reply" : null,
                response_seconds: hasReply ? delaySeconds : null,
                response_type: replyType,
                sentiment,
            });

            // Every row of a batch carries the same keys: postgres.js rejects a batch whose rows
            // disagree on shape, so an absent value is spelled `null`, never omitted.
            if (repliedAt !== null) {
                messages.push({
                    lead_id: leadId,
                    wamid: `wamid_bulk_out_${i}`,
                    context_wamid: `wamid_bulk_in_${i}`,
                    direction: "OUTBOUND",
                    sender_role: "CS",
                    body: "Halo, ada yang bisa kami bantu?",
                    sent_at: repliedAt,
                    replied_at: null,
                    pair_method: null,
                    response_seconds: null,
                    response_type: null,
                    sentiment: null,
                });
            }

            assessments.push({
                lead_id: leadId,
                level: temperature,
                prior_level: null,
                confidence: CONFIDENCE_LEVELS[i % CONFIDENCE_LEVELS.length],
                reason: "Seed assessment rule match",
                event_at: seenAt,
                applied: true,
                rule_version: "seed-v1",
                created_at: seenAt,
                mood: sentiment,
            });

            // Every even lead also carries the re-assessment that moved it out of COLD.
            if (i % 2 === 0) {
                assessments.push({
                    lead_id: leadId,
                    level: temperature,
                    prior_level: "COLD",
                    confidence: CONFIDENCE_LEVELS[i % CONFIDENCE_LEVELS.length],
                    reason: "Seed assessment rule match",
                    event_at: new Date(seenAt.getTime() + 86_400_000),
                    applied: true,
                    rule_version: "seed-v1",
                    created_at: seenAt,
                    mood: sentiment,
                });
            }

            if (temperature === "HOT") {
                milestones.push({lead_id: leadId, level: "WARM", first_at: seenAt});
                milestones.push({lead_id: leadId, level: "HOT", first_at: seenAt});
            } else if (temperature === "WARM") {
                milestones.push({lead_id: leadId, level: "WARM", first_at: seenAt});
            }
        }

        await insertChunked((rows) => client`insert into conversation_messages ${client(rows)}`, messages);
        await insertChunked((rows) => client`insert into lead_assessments ${client(rows)}`, assessments);
        await insertChunked((rows) => client`insert into lead_milestones ${client(rows)}`, milestones);

        leadCount += inserted.length;
        messageCount += messages.length;
        assessmentCount += assessments.length;
        milestoneCount += milestones.length;
    }

    // 5. The 20 viewer accounts. Inserted before the reviews so a review can be attributed to one of them.
    const viewerHash = await PasswordUtil.hash("demo123456");
    await insertChunked(
        (rows) => client`insert into users ${client(rows)}`,
        Array.from({length: BULK.viewers}, (_, n) => ({
            full_name: `Demo Viewer ${n + 1}`,
            email: `demo+viewer${n + 1}@funnellens.test`,
            hash_password: viewerHash,
            role: "VIEWER",
            verified_at: hoursAgo(1),
            tenant_id: DEMO_TENANT_ID,
        }))
    );

    // 6. insight_alerts, plus one admin review per alert and one review by the first viewer for the
    //    newest 120. `entity_id` carries the index so the (account, rule_key, entity_id) key never collides.
    const alertRows = Array.from({length: BULK.alerts}, (_, i) => {
        const status = i % 10 < 6 ? "ACTIVE" : i % 10 < 8 ? "DONE" : "SNOOZED";
        const ruleKey = BULK_ALERT_RULES[i % BULK_ALERT_RULES.length];
        const detectedAt = daysAgo(i % 30);

        return {
            account_id: DEMO_ACCOUNT_ID,
            rule_key: ruleKey,
            level: (["CRITICAL", "WARNING", "INFO"] as const)[i % 3],
            title: `${ruleKey} pada entitas ${i}`,
            entity_type: "ad",
            entity_id: `bulk_entity_${i}`,
            status,
            confidence: "sedang",
            detected_at: detectedAt,
            updated_at: detectedAt,
            resolved_at: status === "DONE" ? detectedAt : null,
            snoozed_until: status === "SNOOZED" ? new Date(now + 86_400_000) : null,
        };
    });

    const insertedAlerts = await client`
        insert into insight_alerts ${client(alertRows)}
        returning id, entity_id
    ` as unknown as {id: string; entity_id: string}[];

    const alertIdByEntity = new Map(insertedAlerts.map((row) => [row.entity_id, Number(row.id)]));
    const alertIds = Array.from({length: BULK.alerts}, (_, i) => alertIdByEntity.get(`bulk_entity_${i}`)!);

    const [firstViewer] = await client`
        select id from users
        where tenant_id = ${DEMO_TENANT_ID} and email like 'demo+viewer%@funnellens.test'
        order by email
        limit 1
    `;

    const reviewStatuses = ["active", "read", "done"] as const;
    const reviewRows: Record<string, unknown>[] = alertIds.map((alertId, i) => ({
        tenant_id: DEMO_TENANT_ID,
        user_id: userId,
        alert_id: alertId,
        status: reviewStatuses[i % reviewStatuses.length],
        updated_at: daysAgo(i % 30),
    }));

    for (let i = 0; i < Math.min(120, alertIds.length); i++) {
        reviewRows.push({
            tenant_id: DEMO_TENANT_ID,
            user_id: firstViewer.id,
            alert_id: alertIds[i],
            status: i % 2 === 0 ? "read" : "active",
            updated_at: daysAgo(i % 30),
        });
    }

    const insertedReviews = await insertReturningChunked(
        async (rows) => await client`
            insert into insight_reviews ${client(rows)}
            returning id, user_id, status
        ` as unknown as {id: string; user_id: string; status: string}[],
        reviewRows
    );

    await insertChunked(
        (rows) => client`insert into insight_review_history ${client(rows)}`,
        insertedReviews.map((review) => ({
            insight_review_id: Number(review.id),
            from_status: null,
            to_status: review.status,
            changed_by: review.user_id,
            changed_at: daysAgo(0),
        }))
    );

    // 7. creative_tags: six per creative, one value per type.
    const tagRows: Record<string, unknown>[] = [];
    for (const creative of bulkCreatives) {
        BULK_TAG_TYPES.forEach((tagType, t) => {
            const values = BULK_TAG_VALUES[tagType];
            tagRows.push({
                creative_id: creative.id,
                tag_type: tagType,
                tag_value: values[creative.creativeIndex % values.length],
                source: "ai",
                confidence: t % 2 === 0 ? 0.9 : 0.8,
            });
        });
    }
    await insertChunked((rows) => client`insert into creative_tags ${client(rows)}`, tagRows);

    // 8. explanations: one per creative and one per campaign.
    const explanationRows: Record<string, unknown>[] = [];
    let explanationSeq = 0;
    const addExplanation = (context: "creative" | "campaign", entityId: string): void => {
        explanationSeq += 1;
        explanationRows.push({
            tenant_id: DEMO_TENANT_ID,
            account_id: DEMO_ACCOUNT_ID,
            context,
            entity_type: context,
            entity_id: entityId,
            filter_hash: `fh_${explanationSeq}`,
            snapshot_id: `snap_${explanationSeq}`,
            evidence_hash: `ev_${explanationSeq}`,
            rule_version: "seed-v1",
            prompt_version: "v1",
            model: "gemini-2.5-flash",
            state: "READY",
            source: "seed",
            text: `Penjelasan seed untuk ${entityId}`,
            facts: {metric: "ctr", value: 0.03},
            evidence_ids: [],
        });
    };
    bulkCreatives.forEach((creative) => addExplanation("creative", creative.id));
    bulkCampaigns.forEach((campaign) => addExplanation("campaign", String(campaign.id)));
    await insertChunked((rows) => client`insert into explanations ${client(rows)}`, explanationRows);

    // 9. tracking_health_daily across every event, plus the pixel sources feeding it.
    const trackingRows: Record<string, unknown>[] = [];
    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const browserCount = 100 + (dayIdx % 50);

        for (const eventName of BULK_TRACKING_EVENTS) {
            trackingRows.push({
                account_id: DEMO_ACCOUNT_ID,
                date,
                event_name: eventName,
                browser_count: browserCount,
                server_count: browserCount - 2,
                dedup_rate: 0.97,
                match_quality: 8.5,
                status: "NORMAL",
            });
        }
    }
    await insertChunked((rows) => client`insert into tracking_health_daily ${client(rows)}`, trackingRows);

    await insertChunked(
        (rows) => client`insert into pixel_sources ${client(rows)}`,
        Array.from({length: BULK.pixelSources}, (_, n) => ({
            id: `pix_bulk_${n}`,
            account_id: DEMO_ACCOUNT_ID,
            pixel_id: `123456789012345${n}`,
            name: `Bulk Website Pixel ${n + 1}`,
            capi_configured: true,
            emq_avg: 8.5,
            last_synced_at: hoursAgo(2),
        }))
    );

    // 10. recorded_orders and their reconciliation against Meta purchases, same 730 days.
    const orderRows: Record<string, unknown>[] = [];
    const reconciliationRows: Record<string, unknown>[] = [];

    for (let dayIdx = 0; dayIdx < BULK.insightDays; dayIdx++) {
        const date = addDays(BULK_SINCE, dayIdx);
        const orders = 20 + (dayIdx % 15);
        const metaPurchases = orders + ((dayIdx % 7) - 3);
        const difference = metaPurchases - orders;

        orderRows.push({account_id: DEMO_ACCOUNT_ID, date, orders, revenue_minor: orders * 250_000});
        reconciliationRows.push({
            account_id: DEMO_ACCOUNT_ID,
            date,
            meta_purchases: metaPurchases,
            recorded_orders: orders,
            difference,
            reason: difference === 0 ? null : "atribusi_meta_vs_order",
        });
    }

    await insertChunked((rows) => client`insert into recorded_orders ${client(rows)}`, orderRows);
    await insertChunked((rows) => client`insert into purchase_reconciliation ${client(rows)}`, reconciliationRows);

    // 11. Sync history: 88 finished runs, one RUNNING insights run that owns the staging rows, and the
    //     cursors that make a resumed sync demonstrable. Every failure is older than the newest success,
    //     so `/api/sources` reports history instead of a current error.
    const syncRunRows: Record<string, unknown>[] = Array.from({length: BULK.syncRuns}, (_, d) => {
        const resource = ["insights", "master", "pixels"][d % 3];
        const failed = resource === "pixels";
        const startedAt = daysAgo(d + 3);

        return {
            account_id: DEMO_ACCOUNT_ID,
            resource,
            started_at: startedAt,
            finished_at: new Date(startedAt.getTime() + 300_000),
            status: failed ? "FAILED" : "SUCCESS",
            rows_upserted: failed ? null : 500 + d,
            rows_skipped: failed ? null : d % 4,
            range_since: resource === "insights" ? BULK_SINCE : null,
            range_until: resource === "insights" ? BULK_UNTIL : null,
            error: failed ? "Meta Graph API rate limit (code 17)" : null,
        };
    });
    await insertChunked((rows) => client`insert into sync_runs ${client(rows)}`, syncRunRows);

    const [runningRun] = await client`
        insert into sync_runs (account_id, resource, started_at, status, range_since, range_until)
        values (${DEMO_ACCOUNT_ID}, 'insights', now() - interval '5 minutes', 'RUNNING', ${BULK_SINCE}, ${BULK_UNTIL})
        returning id
    `;

    await insertChunked(
        (rows) => client`insert into insight_sync_staging ${client(rows)}`,
        Array.from({length: BULK.stagingRows}, (_, i) => ({
            run_id: Number(runningRun.id),
            row_index: i,
            kind: i % 2 === 0 ? "insight" : "action",
            payload: {
                adId: bulkCreatives[i % bulkCreatives.length].adId,
                date: addDays(BULK_UNTIL, -(i % BULK.insightDays)),
                spendMinor: 1_000 + i,
                impressions: 100,
            },
        }))
    );

    await insertChunked(
        (rows) => client`insert into sync_cursors ${client(rows)}`,
        ["master-campaigns", "master-adsets", "insights"].map((resource) => ({
            account_id: DEMO_ACCOUNT_ID,
            resource,
            cursor: JSON.stringify({next: "https://graph.facebook.com/v21.0/demo?after=bulk", pages: 3}),
        }))
    );

    // 12. Extra WhatsApp sessions and credential history. Every refresh token is already revoked: the
    //     dataset documents the auth flow without leaving a live credential behind.
    const extraSessionStatuses = ["ready", "disconnected", "qr_ready"] as const;
    await insertChunked(
        (rows) => client`insert into wa_session ${client(rows)}`,
        extraSessionStatuses.map((status, n) => ({
            id: `00000000-0000-4000-8000-00000000001${n + 1}`,
            tenant_id: DEMO_TENANT_ID,
            name: `Bulk WhatsApp Session ${n + 2}`,
            phone_number: `628123456789${n + 1}`,
            phone_name: `FunnelLens Bulk ${n + 2}`,
            status,
        }))
    );

    await insertChunked(
        (rows) => client`insert into wa_phone ${client(rows)}`,
        extraSessionStatuses.map((_, n) => ({
            tenant_id: DEMO_TENANT_ID,
            account_id: DEMO_ACCOUNT_ID,
            session_id: `00000000-0000-4000-8000-00000000001${n + 1}`,
            channel: "OPENWA",
            phone: `628123456789${n + 1}`,
            phone_name: `FunnelLens Bulk ${n + 2}`,
        }))
    );

    await insertChunked(
        (rows) => client`insert into refresh_tokens ${client(rows)}`,
        Array.from({length: 40}, (_, i) => ({
            token: `demo-refresh-${i}`,
            user_id: userId,
            expires_at: new Date(now + 30 * 86_400_000),
            revoked_at: hoursAgo(1),
        }))
    );

    await insertChunked(
        (rows) => client`insert into user_tokens ${client(rows)}`,
        Array.from({length: 40}, (_, i) => ({
            code: String(100_000 + i),
            type: i % 2 === 0 ? "EMAIL_VERIFICATION" : "PASSWORD_RESET",
            expires_at: new Date(now + 86_400_000),
            used_at: hoursAgo(1),
            user_id: userId,
        }))
    );

    // 13. Billing: the demo organization, plan versions taken from the runtime catalog so entitlements
    //     can never drift, an ACTIVE GROWTH subscription, grants, reservations and the ledgers.
    await client`
        insert into organizations (id, name, billing_email)
        values (${DEMO_ORGANIZATION_ID}, 'FunnelLens Demo Organization', ${DEMO_BILLING_EMAIL})
        on conflict (id) do update set
            name = excluded.name,
            billing_email = excluded.billing_email
    `;
    await client`
        update tenants set organization_id = ${DEMO_ORGANIZATION_ID} where id = ${DEMO_TENANT_ID}
    `;

    for (const planCode of ["STARTER", "GROWTH", "AGENCY"] as const) {
        const spec = PLAN_V1[planCode];
        await client`
            insert into plan_versions (plan_code, version, price_idr, entitlements)
            select ${planCode}, 'v1', ${spec.priceIdr}, ${client.json({
                workspaces: spec.workspaces,
                audienceUnits: spec.audienceUnits,
                creativeSlots: spec.creativeSlots,
                multiClient: spec.multiClient,
                maxDailyLogicalCallsPerWorkspace: spec.maxDailyLogicalCallsPerWorkspace,
            })}
            where not exists (
                select 1 from plan_versions where plan_code = ${planCode} and version = 'v1'
            )
        `;
    }

    const planVersions = await client`
        select id, plan_code from plan_versions
        where version = 'v1' and plan_code in ('STARTER', 'GROWTH')
    ` as unknown as {id: string; plan_code: string}[];

    const growthPlanVersionId = planVersions.find((row) => row.plan_code === "GROWTH")!.id;
    const starterPlanVersionId = planVersions.find((row) => row.plan_code === "STARTER")!.id;

    await client`
        insert into subscriptions (id, organization_id, plan_version_id, state, period_start, period_end)
        values
            (
                ${DEMO_SUBSCRIPTION_ACTIVE_ID},
                ${DEMO_ORGANIZATION_ID},
                ${growthPlanVersionId},
                'ACTIVE',
                now() - interval '10 days',
                now() + interval '20 days'
            ),
            (
                ${DEMO_SUBSCRIPTION_CANCELED_ID},
                ${DEMO_ORGANIZATION_ID},
                ${starterPlanVersionId},
                'CANCELED',
                now() - interval '90 days',
                now() - interval '60 days'
            )
        on conflict (id) do update set
            plan_version_id = excluded.plan_version_id,
            state = excluded.state,
            period_start = excluded.period_start,
            period_end = excluded.period_end
    `;

    const grantSpecs = [
        {
            key: "demo:aud:included",
            resource: "AUDIENCE_UNIT",
            total: PLAN_V1.GROWTH.audienceUnits,
            consumed: 800,
            reserved: 30,
            revoked: 0,
            source: "INCLUDED",
            subscriptionId: DEMO_SUBSCRIPTION_ACTIVE_ID,
        },
        {
            key: "demo:aud:topup",
            resource: "AUDIENCE_UNIT",
            total: 1_000,
            consumed: 400,
            reserved: 0,
            revoked: 0,
            source: "TOPUP",
            subscriptionId: null,
        },
        {
            key: "demo:cr:included",
            resource: "CREATIVE_SLOT",
            total: PLAN_V1.GROWTH.creativeSlots,
            consumed: 8,
            reserved: 0,
            revoked: 0,
            source: "INCLUDED",
            subscriptionId: DEMO_SUBSCRIPTION_ACTIVE_ID,
        },
        {
            key: "demo:cr:addon",
            resource: "CREATIVE_SLOT",
            total: 10,
            consumed: 2,
            reserved: 0,
            revoked: 0,
            source: "ADDON",
            subscriptionId: null,
        },
    ];

    const grantIds = new Map<string, string>();
    for (const grant of grantSpecs) {
        const [row] = await client`
            insert into quota_grants (
                organization_id, resource, grant_key, total, consumed, reserved, revoked,
                starts_at, expires_at, source, subscription_id
            )
            values (
                ${DEMO_ORGANIZATION_ID},
                ${grant.resource},
                ${grant.key},
                ${grant.total},
                ${grant.consumed},
                ${grant.reserved},
                ${grant.revoked},
                now() - interval '10 days',
                now() + interval '20 days',
                ${grant.source},
                ${grant.subscriptionId}
            )
            on conflict (grant_key) do update set
                total = excluded.total,
                consumed = excluded.consumed,
                reserved = excluded.reserved,
                revoked = excluded.revoked,
                starts_at = excluded.starts_at,
                expires_at = excluded.expires_at,
                source = excluded.source,
                subscription_id = excluded.subscription_id
            returning id
        `;
        grantIds.set(grant.key, row.id);
    }

    const reservationStates = ["PENDING", "DISPATCHED", "SETTLED", "RELEASED"] as const;
    const reservationRows = Array.from({length: BULK.reservations}, (_, i) => {
        const state = reservationStates[i % reservationStates.length];
        const reservedUnits = 1 + (i % 3);
        const createdAt = daysAgo(i % 20);

        return {
            organization_id: DEMO_ORGANIZATION_ID,
            workspace_id: DEMO_TENANT_ID,
            resource: "AUDIENCE_UNIT",
            logical_job_id: `demo:job:${i}`,
            state,
            reserved_units: reservedUnits,
            settled_units: state === "SETTLED" ? reservedUnits : 0,
            lease_expires_at: new Date(now + 3_600_000),
            dispatched_at: state === "PENDING" ? null : createdAt,
            settled_at: state === "SETTLED" ? new Date(createdAt.getTime() + 60_000) : null,
            created_at: createdAt,
        };
    });

    const insertedReservations = await client`
        insert into quota_reservations ${client(reservationRows)}
        returning id, logical_job_id
    ` as unknown as {id: string; logical_job_id: string}[];

    await insertChunked(
        (rows) => client`insert into reservation_allocations ${client(rows)}`,
        insertedReservations.map((reservation) => {
            const i = Number(reservation.logical_job_id.slice("demo:job:".length));
            const reservedQty = 1 + (i % 3);
            return {
                reservation_id: reservation.id,
                grant_id: grantIds.get("demo:aud:included")!,
                reserved_qty: reservedQty,
                settled_qty: reservationStates[i % reservationStates.length] === "SETTLED" ? reservedQty : 0,
            };
        })
    );

    const usageTypes = ["GRANT", "RESERVE", "CONSUME", "RELEASE", "REVOKE", "EXPIRE"] as const;
    await insertChunked(
        (rows) => client`insert into usage_ledger ${client(rows)}`,
        Array.from({length: BULK.usageEvents}, (_, i) => ({
            event_key: `demo:usage:${i}`,
            organization_id: DEMO_ORGANIZATION_ID,
            workspace_id: DEMO_TENANT_ID,
            resource: i % 2 === 0 ? "AUDIENCE_UNIT" : "CREATIVE_SLOT",
            type: usageTypes[i % usageTypes.length],
            quantity: 1 + (i % 3),
            reason: `Seed usage event ${i}`,
            created_at: daysAgo(i % 30),
        }))
    );

    await insertChunked(
        (rows) => client`insert into subscription_addons ${client(rows)}`,
        [
            {sku: "AUDIENCE_TOPUP", amountIdr: 59_000, ref: "demo:pay:1"},
            {sku: "AGENCY_WORKSPACE", amountIdr: 99_000, ref: "demo:pay:2"},
        ].map((addon) => ({
            organization_id: DEMO_ORGANIZATION_ID,
            subscription_id: DEMO_SUBSCRIPTION_ACTIVE_ID,
            sku: addon.sku,
            quantity: 1,
            active_from: daysAgo(10),
            active_to: new Date(now + 20 * 86_400_000),
            verified_payment_ref: addon.ref,
            amount_idr: addon.amountIdr,
            state: "ACTIVE",
        }))
    );

    await insertChunked(
        (rows) => client`insert into cost_ledger ${client(rows)}`,
        Array.from({length: BULK.costRows}, (_, i) => {
            const inputTokens = 1_000 + (i % 2_000);
            const outputTokens = 200 + (i % 400);
            const failed = i % 10 === 0;

            return {
                organization_id: DEMO_ORGANIZATION_ID,
                workspace_id: DEMO_TENANT_ID,
                logical_job_id: `demo:ai:${i}`,
                model_id: "gemini-2.5-flash",
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                status: failed ? "FAILED" : "SUCCESS",
                cost_microusd: estimateCostMicroUsd(inputTokens, outputTokens),
                latency_ms: 800 + (i % 2_000),
                error_message: failed ? "Provider timeout" : null,
                created_at: daysAgo(i % 30),
            };
        })
    );

    await insertChunked(
        (rows) => client`insert into creative_analysis_versions ${client(rows)}`,
        bulkCreatives.map((creative) => ({
            workspace_id: DEMO_TENANT_ID,
            content_fingerprint: `fp:${creative.id}`,
            analysis_type: "creative",
            policy_version: "v1",
            result_ref: {
                tags: BULK_TAG_TYPES.map(
                    (tagType) => BULK_TAG_VALUES[tagType][creative.creativeIndex % BULK_TAG_VALUES[tagType].length]
                ),
            },
        }))
    );

    await insertChunked(
        (rows) => client`
            insert into daily_refresh_state ${client(rows)}
            on conflict (workspace_id, kind) do update set
                cycle_start_at = excluded.cycle_start_at,
                next_eligible_at = excluded.next_eligible_at,
                last_success_at = excluded.last_success_at
        `,
        ["ADS_METRICS", "LP_EVENTS"].map((kind) => ({
            workspace_id: DEMO_TENANT_ID,
            kind,
            cycle_start_at: daysAgo(1),
            next_eligible_at: new Date(now + 23 * 3_600_000),
            last_success_at: daysAgo(1),
        }))
    );

    // 14. Audits: deletions and exports the demo admin performed.
    await insertChunked(
        (rows) => client`insert into deletion_audit ${client(rows)}`,
        Array.from({length: BULK.deletionAudits}, (_, i) => ({
            tenant_id: DEMO_TENANT_ID,
            user_id: userId,
            lead_id: 900_000 + i,
            reason: "permintaan_penghapusan",
            created_at: daysAgo(i % 30),
        }))
    );

    const exportReports = ["creatives", "audience", "summary", "alerts"] as const;
    await insertChunked(
        (rows) => client`insert into export_audit ${client(rows)}`,
        Array.from({length: BULK.exportAudits}, (_, i) => ({
            tenant_id: DEMO_TENANT_ID,
            user_id: userId,
            report: exportReports[i % exportReports.length],
            filter: {since: "2026-10-27", until: BULK_UNTIL},
            row_count: 100 + i,
            created_at: daysAgo(i % 30),
        }))
    );

    console.log(
        `[db:seed] ✓ Bulk demo dataset: ${bulkCampaigns.length} campaigns, ${bulkAds.length} ads, `
        + `${insightRows.toLocaleString("id-ID")} insights, ${actionRows.toLocaleString("id-ID")} actions, `
        + `${leadCount.toLocaleString("id-ID")} leads (≈1,38 juta baris) `
        + `[${messageCount} messages, ${assessmentCount} assessments, ${milestoneCount} milestones] `
        + `in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
    );
}

async function run() {
    try {
        await seedDemo();
    } catch (error) {
        console.error("[db:seed] Gagal melakukan seed data demo:", error);
        process.exit(1);
    } finally {
        await sql.end();
    }
}

// When invoked directly from CLI
if (import.meta.main) {
    run();
}
