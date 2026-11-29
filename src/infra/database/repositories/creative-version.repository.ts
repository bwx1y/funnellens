import {DatabaseRepository} from "./base.repository";
import {and, eq} from "drizzle-orm";
import {CreativeVersionEntity} from "@db/schema/billing/creative-version.entity";

export class CreativeVersionRepository extends DatabaseRepository {
    async findExisting(workspaceId: string, contentFingerprint: string, analysisType: string, policyVersion = "v1") {
        return await this.database.query.CreativeVersionEntity.findFirst({
            where: and(
                eq(CreativeVersionEntity.workspaceId, workspaceId),
                eq(CreativeVersionEntity.contentFingerprint, contentFingerprint),
                eq(CreativeVersionEntity.analysisType, analysisType),
                eq(CreativeVersionEntity.policyVersion, policyVersion)
            ),
        });
    }

    async save(data: {
        workspaceId: string;
        contentFingerprint: string;
        analysisType: string;
        policyVersion?: string;
        creativeId?: string;
        resultRef: Record<string, unknown>;
    }) {
        const [saved] = await this.database.insert(CreativeVersionEntity).values({
            workspaceId: data.workspaceId,
            contentFingerprint: data.contentFingerprint,
            analysisType: data.analysisType,
            policyVersion: data.policyVersion ?? "v1",
            creativeId: data.creativeId,
            resultRef: data.resultRef,
        }).onConflictDoUpdate({
            target: [
                CreativeVersionEntity.workspaceId,
                CreativeVersionEntity.contentFingerprint,
                CreativeVersionEntity.analysisType,
                CreativeVersionEntity.policyVersion,
            ],
            set: {
                resultRef: data.resultRef,
                createdAt: new Date(),
            },
        }).returning();

        return saved;
    }
}
