import { BadRequestException, Injectable } from '@nestjs/common';
import { MeetingStatus, Prisma } from '@prisma/client';
import type {
  ObjectionItemDto,
  ScorecardCriterionResultDto,
} from '../meetings/dto/aws-webhook.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const ALLOWED_COACHING_DAYS = [7, 30, 90] as const;
export type CoachingDaysWindow = (typeof ALLOWED_COACHING_DAYS)[number];

export interface CoachingTopPerformer {
  userId: string;
  name: string;
  avgScore: number;
  meetingsCount: number;
}

export interface CoachingKpis {
  totalMeetings: number;
  avgComplianceScore: number | null;
  avgScoreDelta: number | null;
  totalObjections: number;
  topPerformer: CoachingTopPerformer | null;
}

export interface SellerRankingItem {
  userId: string;
  name: string;
  email: string;
  meetingsCount: number;
  avgScore: number | null;
  previousAvgScore: number | null;
  trendDelta: number | null;
  objectionsCount: number;
  weakestCriterion: string | null;
}

export interface WeeklyEvolutionPoint {
  weekStart: string;
  weekLabel: string;
  avgScore: number | null;
  meetingsCount: number;
}

export interface TopObjectionItem {
  category: string;
  count: number;
  percentage: number;
  sampleMeetingId: string;
  sampleMeetingTitle: string;
  sampleTimestampSeconds: number | null;
}

export interface ScorecardGapItem {
  criterionTitle: string;
  missRate: number;
  avgScore: number;
  evaluatedCount: number;
}

export interface CoachingOverviewResponse {
  days: CoachingDaysWindow;
  playbookId: string | null;
  kpis: CoachingKpis;
  sellerRanking: SellerRankingItem[];
  weeklyEvolution: WeeklyEvolutionPoint[];
  topObjections: TopObjectionItem[];
  scorecardGaps: ScorecardGapItem[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function getMondayWeekStart(date: Date): { key: string; label: string } {
  const utc = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const day = utc.getUTCDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  utc.setUTCDate(utc.getUTCDate() + diffToMonday);

  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dayOfMonth = String(utc.getUTCDate()).padStart(2, '0');
  return {
    key: `${year}-${month}-${dayOfMonth}`,
    label: `${dayOfMonth}/${month}`,
  };
}

function parseObjectionsArray(raw: Prisma.JsonValue | null): ObjectionItemDto[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown as ObjectionItemDto[]).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof item.category === 'string' &&
      item.category.trim().length > 0,
  );
}

function parseScorecardArray(
  raw: Prisma.JsonValue | null,
): ScorecardCriterionResultDto[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown as ScorecardCriterionResultDto[]).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof item.title === 'string' &&
      item.title.trim().length > 0,
  );
}

@Injectable()
export class CoachingService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview(
    organizationId: string,
    options?: { days?: number; playbookId?: string; now?: Date },
  ): Promise<CoachingOverviewResponse> {
    const rawDays = options?.days ?? 30;
    if (!ALLOWED_COACHING_DAYS.includes(rawDays as CoachingDaysWindow)) {
      throw new BadRequestException(
        'Parâmetro days deve ser 7, 30 ou 90.',
      );
    }
    const days = rawDays as CoachingDaysWindow;
    const playbookId = options?.playbookId ?? null;

    const now = options?.now ?? new Date();
    const currentStart = new Date(now.getTime() - days * MS_PER_DAY);
    const previousStart = new Date(currentStart.getTime() - days * MS_PER_DAY);

    const rows = await this.prisma.meeting.findMany({
      where: {
        organizationId,
        status: MeetingStatus.COMPLETED,
        ...(playbookId ? { playbookId } : {}),
        createdAt: {
          gte: previousStart,
          lte: now,
        },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        title: true,
        userId: true,
        createdAt: true,
        scorecardResults: true,
        objections: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        complianceScore: {
          select: {
            score: true,
          },
        },
      },
    });

    const currentRows = rows.filter(
      (r) => r.createdAt.getTime() >= currentStart.getTime(),
    );
    const previousRows = rows.filter(
      (r) => r.createdAt.getTime() < currentStart.getTime(),
    );

    // 1. KPIs gerais & comparação com período anterior
    const currentScores = currentRows
      .map((r) => (r.complianceScore ? Number(r.complianceScore.score) : null))
      .filter((s): s is number => s !== null && Number.isFinite(s));

    const previousScores = previousRows
      .map((r) => (r.complianceScore ? Number(r.complianceScore.score) : null))
      .filter((s): s is number => s !== null && Number.isFinite(s));

    const avgComplianceScore =
      currentScores.length > 0
        ? round1(
            currentScores.reduce((acc, s) => acc + s, 0) / currentScores.length,
          )
        : null;

    const previousAvgComplianceScore =
      previousScores.length > 0
        ? round1(
            previousScores.reduce((acc, s) => acc + s, 0) /
              previousScores.length,
          )
        : null;

    const avgScoreDelta =
      avgComplianceScore !== null && previousAvgComplianceScore !== null
        ? round1(avgComplianceScore - previousAvgComplianceScore)
        : null;

    // 2. Médias do período anterior por vendedor
    const prevSellerScores = new Map<string, number[]>();
    for (const row of previousRows) {
      if (row.complianceScore) {
        const s = Number(row.complianceScore.score);
        if (Number.isFinite(s)) {
          const list = prevSellerScores.get(row.userId) ?? [];
          list.push(s);
          prevSellerScores.set(row.userId, list);
        }
      }
    }

    // 3. Agregações no período atual: vendedores, semanas, objeções e scorecard gaps
    interface SellerBucket {
      userId: string;
      name: string;
      email: string;
      meetingsCount: number;
      scores: number[];
      objectionsCount: number;
      criteriaStats: Map<
        string,
        { metCount: number; total: number; scoreSum: number }
      >;
    }

    const sellerBuckets = new Map<string, SellerBucket>();
    const weekBuckets = new Map<
      string,
      { weekStart: string; weekLabel: string; scores: number[]; count: number }
    >();
    const objectionBuckets = new Map<
      string,
      {
        category: string;
        count: number;
        sampleMeetingId: string;
        sampleMeetingTitle: string;
        sampleTimestampSeconds: number | null;
      }
    >();
    const globalCriteriaBuckets = new Map<
      string,
      { title: string; missed: number; total: number; scoreSum: number }
    >();

    let totalObjections = 0;

    for (const row of currentRows) {
      const score = row.complianceScore
        ? Number(row.complianceScore.score)
        : null;
      const validScore = score !== null && Number.isFinite(score) ? score : null;
      const objections = parseObjectionsArray(row.objections);
      const scorecard = parseScorecardArray(row.scorecardResults);

      totalObjections += objections.length;

      // Vendedor
      let seller = sellerBuckets.get(row.userId);
      if (!seller) {
        seller = {
          userId: row.user.id,
          name: row.user.name,
          email: row.user.email,
          meetingsCount: 0,
          scores: [],
          objectionsCount: 0,
          criteriaStats: new Map(),
        };
        sellerBuckets.set(row.userId, seller);
      }
      seller.meetingsCount += 1;
      if (validScore !== null) seller.scores.push(validScore);
      seller.objectionsCount += objections.length;

      // Semana
      const { key: weekKey, label: weekLabel } = getMondayWeekStart(
        row.createdAt,
      );
      let week = weekBuckets.get(weekKey);
      if (!week) {
        week = { weekStart: weekKey, weekLabel, scores: [], count: 0 };
        weekBuckets.set(weekKey, week);
      }
      week.count += 1;
      if (validScore !== null) week.scores.push(validScore);

      // Objeções
      for (const obj of objections) {
        const category = obj.category.trim();
        const ts =
          typeof obj.timestampSeconds === 'number' &&
          Number.isFinite(obj.timestampSeconds) &&
          obj.timestampSeconds >= 0
            ? Math.round(obj.timestampSeconds)
            : null;
        const existing = objectionBuckets.get(category);
        if (!existing) {
          objectionBuckets.set(category, {
            category,
            count: 1,
            sampleMeetingId: row.id,
            sampleMeetingTitle: row.title,
            sampleTimestampSeconds: ts,
          });
        } else {
          existing.count += 1;
          // Prefere manter um exemplo que tenha timestampSeconds clicável
          if (existing.sampleTimestampSeconds === null && ts !== null) {
            existing.sampleMeetingId = row.id;
            existing.sampleMeetingTitle = row.title;
            existing.sampleTimestampSeconds = ts;
          }
        }
      }

      // Scorecard (global + por vendedor)
      for (const crit of scorecard) {
        const title = crit.title.trim();
        const critScore = Number.isFinite(Number(crit.score))
          ? Number(crit.score)
          : 0;
        const isMet = Boolean(crit.met);

        const sellerCrit = seller.criteriaStats.get(title) ?? {
          metCount: 0,
          total: 0,
          scoreSum: 0,
        };
        sellerCrit.total += 1;
        if (isMet) sellerCrit.metCount += 1;
        sellerCrit.scoreSum += critScore;
        seller.criteriaStats.set(title, sellerCrit);

        const globalCrit = globalCriteriaBuckets.get(title) ?? {
          title,
          missed: 0,
          total: 0,
          scoreSum: 0,
        };
        globalCrit.total += 1;
        if (!isMet) globalCrit.missed += 1;
        globalCrit.scoreSum += critScore;
        globalCriteriaBuckets.set(title, globalCrit);
      }
    }

    const sellerRanking: SellerRankingItem[] = Array.from(
      sellerBuckets.values(),
    )
      .map((bucket) => {
        const avg =
          bucket.scores.length > 0
            ? round1(
                bucket.scores.reduce((a, b) => a + b, 0) / bucket.scores.length,
              )
            : null;

        const prevList = prevSellerScores.get(bucket.userId) ?? [];
        const previousAvg =
          prevList.length > 0
            ? round1(prevList.reduce((a, b) => a + b, 0) / prevList.length)
            : null;

        const trendDelta =
          avg !== null && previousAvg !== null
            ? round1(avg - previousAvg)
            : null;

        let weakestCriterion: string | null = null;
        let worstPassRate = Infinity;
        let worstAvgScore = Infinity;

        for (const [title, stats] of bucket.criteriaStats.entries()) {
          const passRate = stats.metCount / stats.total;
          const critAvg = stats.scoreSum / stats.total;
          if (
            passRate < worstPassRate ||
            (passRate === worstPassRate && critAvg < worstAvgScore)
          ) {
            worstPassRate = passRate;
            worstAvgScore = critAvg;
            weakestCriterion = title;
          }
        }

        return {
          userId: bucket.userId,
          name: bucket.name,
          email: bucket.email,
          meetingsCount: bucket.meetingsCount,
          avgScore: avg,
          previousAvgScore: previousAvg,
          trendDelta,
          objectionsCount: bucket.objectionsCount,
          weakestCriterion,
        };
      })
      .sort((a, b) => {
        const scoreA = a.avgScore ?? -1;
        const scoreB = b.avgScore ?? -1;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return b.meetingsCount - a.meetingsCount;
      });

    const topSeller = sellerRanking.find((s) => s.avgScore !== null) ?? null;
    const topPerformer: CoachingTopPerformer | null = topSeller
      ? {
          userId: topSeller.userId,
          name: topSeller.name,
          avgScore: topSeller.avgScore as number,
          meetingsCount: topSeller.meetingsCount,
        }
      : null;

    const weeklyEvolution: WeeklyEvolutionPoint[] = Array.from(
      weekBuckets.values(),
    )
      .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
      .map((w) => ({
        weekStart: w.weekStart,
        weekLabel: w.weekLabel,
        avgScore:
          w.scores.length > 0
            ? round1(w.scores.reduce((a, b) => a + b, 0) / w.scores.length)
            : null,
        meetingsCount: w.count,
      }));

    const topObjections: TopObjectionItem[] = Array.from(
      objectionBuckets.values(),
    )
      .sort((a, b) => b.count - a.count)
      .map((o) => ({
        category: o.category,
        count: o.count,
        percentage:
          totalObjections > 0 ? round1((o.count / totalObjections) * 100) : 0,
        sampleMeetingId: o.sampleMeetingId,
        sampleMeetingTitle: o.sampleMeetingTitle,
        sampleTimestampSeconds: o.sampleTimestampSeconds,
      }));

    const scorecardGaps: ScorecardGapItem[] = Array.from(
      globalCriteriaBuckets.values(),
    )
      .map((g) => ({
        criterionTitle: g.title,
        missRate: round1((g.missed / g.total) * 100),
        avgScore: round1(g.scoreSum / g.total),
        evaluatedCount: g.total,
      }))
      .sort((a, b) => {
        if (b.missRate !== a.missRate) return b.missRate - a.missRate;
        return a.avgScore - b.avgScore;
      });

    return {
      days,
      playbookId,
      kpis: {
        totalMeetings: currentRows.length,
        avgComplianceScore,
        avgScoreDelta,
        totalObjections,
        topPerformer,
      },
      sellerRanking,
      weeklyEvolution,
      topObjections,
      scorecardGaps,
    };
  }
}
