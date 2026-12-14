import { IsIn } from 'class-validator';
import { PAID_PLANS_ORDER, type PaidPlanCode } from '../plan-catalog.js';

export class CreateCheckoutSessionDto {
  @IsIn(PAID_PLANS_ORDER)
  plan: PaidPlanCode;
}
