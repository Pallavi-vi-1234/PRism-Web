import type { Express, Request, Response } from 'express';
import { ReviewStore, ReviewStoreError } from './reviewStore';
import type { OrganizationInsightsFilters } from '../src/types';

const VALID_REPO_FILTER_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,140}$/;

export function registerOrganizationInsightsRoutes(
  app: Express,
  reviewStore: ReviewStore | null
): void {
  app.get('/api/v1/insights/organization', async (req: Request, res: Response) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable.',
      });
      return;
    }

    const rawRepo =
      typeof req.query.repo === 'string'
        ? req.query.repo
        : typeof req.query.repoFullName === 'string'
        ? req.query.repoFullName
        : '';
    const trimmedRepo = rawRepo.trim();

    if (trimmedRepo && trimmedRepo.toLowerCase() !== 'all' && !VALID_REPO_FILTER_RE.test(trimmedRepo)) {
      res.status(400).json({
        code: 'INVALID_INSIGHTS_FILTER',
        message: 'repo filter must be a valid owner/repository identifier.',
      });
      return;
    }

    if (
      (req.query.dateFrom !== undefined && typeof req.query.dateFrom !== 'string') ||
      (req.query.dateTo !== undefined && typeof req.query.dateTo !== 'string')
    ) {
      res.status(400).json({
        code: 'INVALID_INSIGHTS_FILTER',
        message: 'dateFrom and dateTo query parameters must be single YYYY-MM-DD strings.',
      });
      return;
    }

    const filters: OrganizationInsightsFilters = {
      repoFullName:
        trimmedRepo && trimmedRepo.toLowerCase() !== 'all' ? trimmedRepo : undefined,
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
    };

    try {
      const insights = await reviewStore.getOrganizationInsights(filters);
      res.json(insights);
    } catch (err) {
      if (err instanceof ReviewStoreError) {
        res.status(err.statusCode).json({
          code: err.code,
          message: err.message,
        });
        return;
      }
      res.status(500).json({
        code: 'DATABASE_ERROR',
        message: 'Failed to aggregate organization security and quality insights.',
      });
    }
  });
}
