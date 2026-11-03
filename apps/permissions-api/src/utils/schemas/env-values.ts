import { z } from 'zod/v4';

export const commaSeparatedString = z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.string().trim().array().min(1));

export const booleanFromString = z.enum(['true', 'false']).transform((value) => value === 'true');
