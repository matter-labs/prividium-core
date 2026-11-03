import type { JsonRpcParams } from '@repo/api-kit';
import { z } from 'zod/v4';

export type ParamsSchema = z.ZodType<JsonRpcParams | undefined>;

export const anyParams = z.array(z.unknown()).default(() => []);

export type AnyParams = typeof anyParams;

export const ignoredParams = z.unknown();

export type IgnoredParams = typeof ignoredParams;
