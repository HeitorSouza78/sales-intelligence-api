import { HttpException, HttpStatus } from '@nestjs/common';
import type { CanonicalPlanCode, PaidPlanCode } from './plan-catalog.js';

export type PlanLimitErrorCode =
  | 'TRIAL_EXPIRED'
  | 'QUOTA_EXCEEDED'
  | 'FEATURE_NOT_IN_PLAN'
  | 'SEAT_LIMIT_REACHED'
  | 'COST_CAP_EXCEEDED'
  | 'ORG_PAUSED';

export interface PlanLimitErrorPayload {
  statusCode: number;
  code: PlanLimitErrorCode;
  message: string;
  currentPlan: CanonicalPlanCode;
  requiredPlan?: PaidPlanCode;
  upgradeUrl: string;
}

export class PlanLimitException extends HttpException {
  constructor(params: {
    code: PlanLimitErrorCode;
    message: string;
    currentPlan: CanonicalPlanCode;
    requiredPlan?: PaidPlanCode;
  }) {
    const payload: PlanLimitErrorPayload = {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      code: params.code,
      message: params.message,
      currentPlan: params.currentPlan,
      ...(params.requiredPlan ? { requiredPlan: params.requiredPlan } : {}),
      upgradeUrl: '/billing',
    };
    super(payload, HttpStatus.PAYMENT_REQUIRED);
  }
}
