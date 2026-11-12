import { z } from 'zod/v4';
import type { FastifyServer } from '#build-app';
import { type EventPermissionVerifier, RULES_FINGERPRINT } from '#chains/evm/rpc/event-permission-verifier';
import { TargetTypes } from '#db/schema';
import { ForbiddenError, InvalidInputError } from '#utils/error-types';
import { addressSchema } from '#utils/schemas/address';
import { ErrorResponseSchema } from '#utils/schemas/fastify-common';
import { EventPermissionRulesResponseSchema } from './schemas/check';

type Deps = {
    eventVerifier: EventPermissionVerifier;
};

export function checkRoutes(server: FastifyServer, { eventVerifier }: Deps) {
    server.get(
        '/event-permission-rules',
        {
            config: { allowApplicationSession: true },
            schema: {
                description: 'Get event permission rules for the current user',
                tags: ['check', 'events', 'logs'],
                querystring: z.object({ contractAddress: addressSchema.optional() }),
                response: {
                    200: EventPermissionRulesResponseSchema,
                    400: ErrorResponseSchema,
                    401: ErrorResponseSchema,
                    403: ErrorResponseSchema
                }
            }
        },
        async (req, reply) => {
            switch (req.auth.type) {
                case TargetTypes.enum.user: {
                    const { contractAddress } = req.query;
                    // A dApp gets one contract's rules, never the user's rules for every contract.
                    if (req.auth.oauthClientId && !contractAddress)
                        throw new InvalidInputError('contractAddress is required for an application session');
                    const rules = await eventVerifier.getRules(req.auth.currentUser().id);
                    return reply.send({
                        fingerprint: RULES_FINGERPRINT,
                        rules: contractAddress
                            ? rules.filter(
                                  (rule) => rule.contractAddress.toLowerCase() === contractAddress.toLowerCase()
                              )
                            : rules
                    });
                }
                default:
                    throw new ForbiddenError('Unsupported auth type');
            }
        }
    );
}
