import { IsIn } from 'class-validator';
import {
  CREDIT_PACK_KEYS,
  type CreditPackKey,
  PAID_PLANS_ORDER,
  type PaidPlanCode,
} from '../plan-catalog.js';

export class CreateCheckoutSessionDto {
  @IsIn(PAID_PLANS_ORDER)
  plan: PaidPlanCode;
}

export class CreateCreditPackCheckoutDto {
  @IsIn(CREDIT_PACK_KEYS)
  packKey: CreditPackKey;
}
